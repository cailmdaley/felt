package transcriptsearch

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/cailmdaley/felt/internal/transcriptindex"
	_ "modernc.org/sqlite"
)

const shardSchema = `
CREATE TABLE IF NOT EXISTS files (
 id INTEGER PRIMARY KEY,
 host TEXT NOT NULL,
 path TEXT NOT NULL UNIQUE,
 harness TEXT NOT NULL,
 session TEXT NOT NULL,
 project TEXT NOT NULL,
 title TEXT NOT NULL DEFAULT '',
 subagent TEXT NOT NULL DEFAULT '',
 messages INTEGER NOT NULL DEFAULT 0,
 min_timestamp TEXT NOT NULL DEFAULT '',
 max_timestamp TEXT NOT NULL DEFAULT '',
 updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY,
 file_id INTEGER NOT NULL,
 line INTEGER NOT NULL,
 seq INTEGER NOT NULL DEFAULT 0,
 timestamp TEXT NOT NULL,
 role TEXT NOT NULL,
 text TEXT NOT NULL,
 UNIQUE(file_id, line, seq)
);
CREATE INDEX IF NOT EXISTS messages_file ON messages(file_id);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
 text,
 content='messages',
 content_rowid='id',
 tokenize="unicode61 remove_diacritics 2 tokenchars '_'"
);
CREATE TRIGGER IF NOT EXISTS messages_insert AFTER INSERT ON messages BEGIN
 INSERT INTO search(rowid, text) VALUES(new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_delete AFTER DELETE ON messages BEGIN
 INSERT INTO search(search, rowid, text) VALUES('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_update AFTER UPDATE ON messages BEGIN
 INSERT INTO search(search, rowid, text) VALUES('delete', old.id, old.text);
 INSERT INTO search(rowid, text) VALUES(new.id, new.text);
END;
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version=1;
`

// StoreManifest is the <dir>/manifest.json index of hosts and shards.
type StoreManifest struct {
	Version   int                      `json:"version"`
	StoreID   string                   `json:"store_id,omitempty"`
	UpdatedAt string                   `json:"updated_at,omitempty"`
	Hosts     map[string]*HostManifest `json:"hosts"`
}

// HostManifest tracks one host's shards and aggregate counts.
type HostManifest struct {
	Host      string                    `json:"host"`
	Sessions  int64                     `json:"sessions"`
	Messages  int64                     `json:"messages"`
	UpdatedAt string                    `json:"updated_at,omitempty"`
	Shards    map[string]*ShardManifest `json:"shards"`
}

// ShardManifest describes one <host>/<month>.sqlite shard file.
type ShardManifest struct {
	Month        string `json:"month"`
	File         string `json:"file"`
	Sessions     int64  `json:"sessions"`
	Messages     int64  `json:"messages"`
	MinTimestamp string `json:"min_timestamp,omitempty"`
	MaxTimestamp string `json:"max_timestamp,omitempty"`
	UpdatedAt    string `json:"updated_at,omitempty"`
}

// ShardStore is Shuttle's built-in central sharded SQLite FTS5 store.
// It implements Backend, Pusher, and Shower.
type ShardStore struct {
	name string
	dir  string
	mu   sync.RWMutex
	now  func() time.Time
}

// NewShardStore creates a handle to a sharded store directory.
func NewShardStore(name, dir string) *ShardStore {
	if strings.TrimSpace(name) == "" {
		name = "store"
	}
	return &ShardStore{
		name: name,
		dir:  dir,
		now:  func() time.Time { return time.Now().UTC() },
	}
}

func (s *ShardStore) Name() string { return s.name }
func (s *ShardStore) Dir() string  { return s.dir }

func (s *ShardStore) manifestPath() string {
	return filepath.Join(s.dir, "manifest.json")
}

func (s *ShardStore) shardRelPath(host, month string) string {
	return filepath.ToSlash(filepath.Join("shards", host, month+".sqlite"))
}

func (s *ShardStore) shardAbsPath(rel string) string {
	return filepath.Join(s.dir, filepath.FromSlash(rel))
}

func (s *ShardStore) loadManifestLocked() (*StoreManifest, error) {
	m := &StoreManifest{Version: ProtocolVersion, Hosts: map[string]*HostManifest{}}
	data, err := os.ReadFile(s.manifestPath())
	if err != nil {
		if os.IsNotExist(err) {
			return m, nil
		}
		return nil, fmt.Errorf("reading store manifest: %w", err)
	}
	if err := json.Unmarshal(data, m); err != nil {
		return nil, fmt.Errorf("parsing %s: %w", s.manifestPath(), err)
	}
	if m.Hosts == nil {
		m.Hosts = map[string]*HostManifest{}
	}
	for _, h := range m.Hosts {
		if h.Shards == nil {
			h.Shards = map[string]*ShardManifest{}
		}
	}
	return m, nil
}

func (s *ShardStore) saveManifestLocked(m *StoreManifest) error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(s.dir, ".manifest-*.json.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, s.manifestPath())
}

func openShardDB(path string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return nil, err
	}
	_ = f.Close()
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.Chmod(path+suffix, 0o600); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	fail := func(err error) (*sql.DB, error) { db.Close(); return nil, err }
	if _, err := db.Exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-32768;`); err != nil {
		return fail(err)
	}
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return fail(err)
	}
	if version > 1 {
		return fail(fmt.Errorf("shard schema version %d is newer than this CLI", version))
	}
	if _, err := db.Exec(shardSchema); err != nil {
		return fail(err)
	}
	return db, nil
}

func openShardDBReadOnly(path string) (*sql.DB, error) {
	if _, err := os.Stat(path); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`PRAGMA busy_timeout=10000; PRAGMA query_only=ON; PRAGMA cache_size=-16384;`); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// Scope returns the coverage of every host in the store's manifest.
func (s *ShardStore) Scope(ctx context.Context) (Scope, error) {
	s.mu.RLock()
	m, err := s.loadManifestLocked()
	s.mu.RUnlock()
	if err != nil {
		return Scope{}, err
	}
	return s.scopeFromManifest(m), nil
}

func (s *ShardStore) scopeFromManifest(m *StoreManifest) Scope {
	hosts := make([]HostScope, 0, len(m.Hosts))
	for _, hm := range m.Hosts {
		hosts = append(hosts, HostScope{
			Host:      hm.Host,
			Sessions:  hm.Sessions,
			Messages:  hm.Messages,
			UpdatedAt: hm.UpdatedAt,
		})
	}
	sort.Slice(hosts, func(i, j int) bool { return hosts[i].Host < hosts[j].Host })
	return Scope{
		Backend: s.name,
		Kind:    "fleet",
		Hosts:   hosts,
	}
}

// Push applies an idempotent delta batch to the host's monthly shards and
// updates manifest.json.
func (s *ShardStore) Push(ctx context.Context, batch PushBatch) (PushAck, error) {
	if err := ValidateHostSegment(batch.Host); err != nil {
		return PushAck{}, err
	}
	type monthWork struct {
		files   []PushFile
		deletes []PushDelete
	}
	byMonth := map[string]*monthWork{}
	ensure := func(month string) (*monthWork, error) {
		if month == "" {
			month = "undated"
		}
		if err := ValidateMonthKey(month); err != nil {
			return nil, err
		}
		w, ok := byMonth[month]
		if !ok {
			w = &monthWork{}
			byMonth[month] = w
		}
		return w, nil
	}
	for _, f := range batch.Files {
		if strings.TrimSpace(f.Path) == "" {
			return PushAck{}, fmt.Errorf("push file missing path")
		}
		if f.Mode != "replace" && f.Mode != "append" {
			return PushAck{}, fmt.Errorf("push file %q: invalid mode %q (want replace or append)", f.Path, f.Mode)
		}
		month := f.Month
		if month == "" && len(f.Messages) > 0 {
			month = MonthFromTimestamp(f.Messages[0].Timestamp)
		}
		w, err := ensure(month)
		if err != nil {
			return PushAck{}, err
		}
		f.Month = month
		if f.Month == "" {
			f.Month = "undated"
		}
		w.files = append(w.files, f)
	}
	for _, d := range batch.Deletes {
		if strings.TrimSpace(d.Path) == "" {
			return PushAck{}, fmt.Errorf("push delete missing path")
		}
		w, err := ensure(d.Month)
		if err != nil {
			return PushAck{}, err
		}
		w.deletes = append(w.deletes, d)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	unlock, err := acquireFileLock(filepath.Join(s.dir, ".store.lock"))
	if err != nil {
		return PushAck{}, fmt.Errorf("locking store %s: %w", s.dir, err)
	}
	defer unlock()

	manifest, err := s.loadManifestLocked()
	if err != nil {
		return PushAck{}, err
	}
	if manifest.StoreID == "" {
		var rnd [8]byte
		_, _ = rand.Read(rnd[:])
		manifest.StoreID = hex.EncodeToString(rnd[:])
	}
	nowStr := s.now().Format(time.RFC3339)

	ack := PushAck{
		Protocol:  ProtocolVersion,
		Host:      batch.Host,
		StoreID:   manifest.StoreID,
		UpdatedAt: nowStr,
		Errors:    []string{},
	}

	months := make([]string, 0, len(byMonth))
	for m := range byMonth {
		months = append(months, m)
	}
	sort.Strings(months)

	hm, ok := manifest.Hosts[batch.Host]
	if !ok {
		hm = &HostManifest{Host: batch.Host, Shards: map[string]*ShardManifest{}}
		manifest.Hosts[batch.Host] = hm
	}

	for _, month := range months {
		if err := ctx.Err(); err != nil {
			return PushAck{}, err
		}
		work := byMonth[month]
		rel := s.shardRelPath(batch.Host, month)
		abs := s.shardAbsPath(rel)
		db, err := openShardDB(abs)
		if err != nil {
			return PushAck{}, fmt.Errorf("opening shard %s: %w", rel, err)
		}
		summary, accFiles, accMsgs, delFiles, err := applyShardWork(ctx, db, batch.Host, nowStr, work.files, work.deletes)
		closeErr := db.Close()
		if err != nil {
			return PushAck{}, fmt.Errorf("applying shard %s: %w", rel, err)
		}
		if closeErr != nil {
			return PushAck{}, fmt.Errorf("closing shard %s: %w", rel, closeErr)
		}
		ack.AcceptedFiles += accFiles
		ack.AcceptedMessages += accMsgs
		ack.DeletedFiles += delFiles

		summary.Month = month
		summary.File = rel
		summary.UpdatedAt = nowStr
		hm.Shards[month] = summary
	}

	// Recompute host aggregates across all shards.
	var totalSessions, totalMessages int64
	for _, sm := range hm.Shards {
		totalSessions += sm.Sessions
		totalMessages += sm.Messages
	}
	hm.Sessions = totalSessions
	hm.Messages = totalMessages
	hm.UpdatedAt = nowStr
	manifest.UpdatedAt = nowStr

	if err := s.saveManifestLocked(manifest); err != nil {
		return PushAck{}, fmt.Errorf("saving store manifest: %w", err)
	}
	return ack, nil
}

func applyShardWork(ctx context.Context, db *sql.DB, host, nowStr string, files []PushFile, deletes []PushDelete) (*ShardManifest, int, int, int, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, 0, 0, 0, err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return nil, 0, 0, 0, err
	}
	defer conn.ExecContext(context.Background(), "ROLLBACK")

	upsertMsg, err := conn.PrepareContext(ctx, `
INSERT INTO messages(file_id, line, seq, timestamp, role, text)
VALUES(?, ?, ?, ?, ?, ?)
ON CONFLICT(file_id, line, seq) DO UPDATE SET
  timestamp = excluded.timestamp,
  role = excluded.role,
  text = excluded.text`)
	if err != nil {
		return nil, 0, 0, 0, err
	}
	defer upsertMsg.Close()

	accFiles := 0
	accMsgs := 0
	for _, f := range files {
		var fileID int64
		err := conn.QueryRowContext(ctx, `SELECT id FROM files WHERE path = ?`, f.Path).Scan(&fileID)
		if errors.Is(err, sql.ErrNoRows) {
			res, e := conn.ExecContext(ctx,
				`INSERT INTO files(host, path, harness, session, project, title, subagent, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
				host, f.Path, f.Harness, f.Session, f.Project, f.Title, f.Subagent, nowStr,
			)
			if e != nil {
				return nil, 0, 0, 0, e
			}
			fileID, err = res.LastInsertId()
			if err != nil {
				return nil, 0, 0, 0, err
			}
		} else if err != nil {
			return nil, 0, 0, 0, err
		} else {
			if _, err := conn.ExecContext(ctx,
				`UPDATE files SET host=?, harness=?, session=?, project=?, title=CASE WHEN ?!='' THEN ? ELSE title END, subagent=CASE WHEN ?!='' THEN ? ELSE subagent END, updated_at=? WHERE id=?`,
				host, f.Harness, f.Session, f.Project, f.Title, f.Title, f.Subagent, f.Subagent, nowStr, fileID,
			); err != nil {
				return nil, 0, 0, 0, err
			}
		}

		if f.Mode == "replace" {
			if _, err := conn.ExecContext(ctx, `DELETE FROM messages WHERE file_id = ?`, fileID); err != nil {
				return nil, 0, 0, 0, err
			}
		}

		for _, m := range f.Messages {
			if _, err := upsertMsg.ExecContext(ctx, fileID, m.Line, m.Seq, m.Timestamp, m.Role, m.Text); err != nil {
				return nil, 0, 0, 0, err
			}
			accMsgs++
		}

		if _, err := conn.ExecContext(ctx, `
UPDATE files SET
  messages = (SELECT count(*) FROM messages WHERE file_id = ?),
  min_timestamp = coalesce((SELECT min(timestamp) FROM messages WHERE file_id = ? AND timestamp != ''), ''),
  max_timestamp = coalesce((SELECT max(timestamp) FROM messages WHERE file_id = ? AND timestamp != ''), ''),
  updated_at = ?
WHERE id = ?`, fileID, fileID, fileID, nowStr, fileID); err != nil {
			return nil, 0, 0, 0, err
		}
		accFiles++
	}

	delFiles := 0
	for _, d := range deletes {
		var fileID int64
		err := conn.QueryRowContext(ctx, `SELECT id FROM files WHERE path = ?`, d.Path).Scan(&fileID)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, 0, 0, 0, err
		}
		if _, err := conn.ExecContext(ctx, `DELETE FROM messages WHERE file_id = ?`, fileID); err != nil {
			return nil, 0, 0, 0, err
		}
		if _, err := conn.ExecContext(ctx, `DELETE FROM files WHERE id = ?`, fileID); err != nil {
			return nil, 0, 0, 0, err
		}
		delFiles++
	}

	if _, err := conn.ExecContext(ctx, `INSERT INTO state(key, value) VALUES('updated_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, nowStr); err != nil {
		return nil, 0, 0, 0, err
	}

	summary := &ShardManifest{}
	if err := conn.QueryRowContext(ctx, `
SELECT count(DISTINCT session), coalesce(sum(messages), 0),
       coalesce(min(CASE WHEN min_timestamp != '' THEN min_timestamp END), ''),
       coalesce(max(CASE WHEN max_timestamp != '' THEN max_timestamp END), '')
FROM files WHERE session != '' AND messages > 0`).Scan(
		&summary.Sessions, &summary.Messages, &summary.MinTimestamp, &summary.MaxTimestamp,
	); err != nil {
		return nil, 0, 0, 0, err
	}

	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return nil, 0, 0, 0, err
	}
	return summary, accFiles, accMsgs, delFiles, nil
}

// Search queries matching shards in the store, pruning by host and since
// timestamp before opening any SQLite database.
func (s *ShardStore) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	s.mu.RLock()
	manifest, err := s.loadManifestLocked()
	s.mu.RUnlock()
	if err != nil {
		return SearchResponse{}, err
	}

	scope := s.scopeFromManifest(manifest)
	scope.LocalHost = req.LocalHost
	resp := SearchResponse{
		Protocol: ProtocolVersion,
		Scope:    scope,
		Hits:     []Hit{},
		Errors:   []string{},
	}

	match := transcriptindex.LiteralQuery(req.Query)
	if match == "" {
		return resp, nil
	}
	limit := req.Limit
	if limit == 0 {
		limit = 20
	}
	if limit < 0 {
		return SearchResponse{}, fmt.Errorf("limit must be positive")
	}

	hostFilter := map[string]bool{}
	for _, h := range req.Hosts {
		if h = strings.TrimSpace(h); h != "" {
			hostFilter[h] = true
		}
	}

	var sinceTime time.Time
	hasSince := false
	if req.Since != "" {
		if t, err := time.Parse(time.RFC3339Nano, req.Since); err == nil {
			sinceTime = t.UTC()
			hasSince = true
		}
	}

	type shardTarget struct {
		host string
		abs  string
		rel  string
	}
	var targets []shardTarget
	hostNames := make([]string, 0, len(manifest.Hosts))
	for name := range manifest.Hosts {
		hostNames = append(hostNames, name)
	}
	sort.Strings(hostNames)

	for _, hostName := range hostNames {
		if len(hostFilter) > 0 && !hostFilter[hostName] {
			continue
		}
		hm := manifest.Hosts[hostName]
		monthNames := make([]string, 0, len(hm.Shards))
		for m := range hm.Shards {
			monthNames = append(monthNames, m)
		}
		sort.Strings(monthNames)
		for _, month := range monthNames {
			sm := hm.Shards[month]
			if sm.Messages == 0 {
				continue
			}
			if hasSince && sm.MaxTimestamp != "" {
				if maxT, err := time.Parse(time.RFC3339Nano, sm.MaxTimestamp); err == nil && maxT.Before(sinceTime) {
					continue
				}
			}
			targets = append(targets, shardTarget{
				host: hostName,
				rel:  sm.File,
				abs:  s.shardAbsPath(sm.File),
			})
		}
	}

	type scoredHit struct {
		hit          Hit
		sessionScore float64
	}
	var all []scoredHit
	for _, target := range targets {
		if err := ctx.Err(); err != nil {
			return SearchResponse{}, err
		}
		db, err := openShardDBReadOnly(target.abs)
		if err != nil {
			if os.IsNotExist(err) {
				resp.Errors = append(resp.Errors, fmt.Sprintf("shard %s missing on disk", target.rel))
				continue
			}
			resp.Errors = append(resp.Errors, fmt.Sprintf("shard %s: %v", target.rel, err))
			continue
		}
		shardHits, err := queryShard(ctx, db, target.host, match, req, limit)
		_ = db.Close()
		if err != nil {
			resp.Errors = append(resp.Errors, fmt.Sprintf("shard %s: %v", target.rel, err))
			continue
		}
		for _, sh := range shardHits {
			all = append(all, scoredHit{hit: sh.hit, sessionScore: sh.sessionScore})
		}
	}

	if req.PerMessage {
		sort.Slice(all, func(i, j int) bool {
			if all[i].hit.Score != all[j].hit.Score {
				return all[i].hit.Score > all[j].hit.Score
			}
			if all[i].hit.Timestamp != all[j].hit.Timestamp {
				return all[i].hit.Timestamp > all[j].hit.Timestamp
			}
			if all[i].hit.Host != all[j].hit.Host {
				return all[i].hit.Host < all[j].hit.Host
			}
			return all[i].hit.Line < all[j].hit.Line
		})
		if len(all) > limit {
			all = all[:limit]
		}
		for _, sh := range all {
			resp.Hits = append(resp.Hits, sh.hit)
		}
		return resp, nil
	}

	// Merge per-session hits across shards for the same (host, session).
	type sessionKey struct{ host, session string }
	merged := map[sessionKey]*scoredHit{}
	for _, sh := range all {
		key := sessionKey{sh.hit.Host, sh.hit.Session}
		existing, ok := merged[key]
		if !ok {
			copySH := sh
			merged[key] = &copySH
			continue
		}
		existing.hit.Matches += sh.hit.Matches
		if sh.sessionScore > existing.sessionScore {
			existing.sessionScore = sh.sessionScore
		}
		// Prefer main-thread representative over subagent, then higher message score.
		existingMain := !transcriptindex.IsSubagentPath(existing.hit.Path)
		candMain := !transcriptindex.IsSubagentPath(sh.hit.Path)
		replace := false
		if candMain && !existingMain {
			replace = true
		} else if candMain == existingMain && sh.hit.Score > existing.hit.Score {
			replace = true
		}
		if replace {
			matches := existing.hit.Matches
			score := existing.sessionScore
			existing.hit = sh.hit
			existing.hit.Matches = matches
			existing.sessionScore = score
		}
	}

	grouped := make([]*scoredHit, 0, len(merged))
	for _, sh := range merged {
		grouped = append(grouped, sh)
	}
	sort.Slice(grouped, func(i, j int) bool {
		if grouped[i].sessionScore != grouped[j].sessionScore {
			return grouped[i].sessionScore > grouped[j].sessionScore
		}
		if grouped[i].hit.Timestamp != grouped[j].hit.Timestamp {
			return grouped[i].hit.Timestamp > grouped[j].hit.Timestamp
		}
		if grouped[i].hit.Host != grouped[j].hit.Host {
			return grouped[i].hit.Host < grouped[j].hit.Host
		}
		return grouped[i].hit.Session < grouped[j].hit.Session
	})
	if len(grouped) > limit {
		grouped = grouped[:limit]
	}
	for _, sh := range grouped {
		resp.Hits = append(resp.Hits, sh.hit)
	}
	return resp, nil
}

type shardQueryHit struct {
	hit          Hit
	sessionScore float64
}

func queryShard(ctx context.Context, db *sql.DB, host, match string, req SearchRequest, limit int) ([]shardQueryHit, error) {
	const role = `CASE
 WHEN substr(m.text,1,28)='[external_agent_tool_result]' THEN 'tool_result'
 WHEN substr(m.text,1,26)='[external_agent_tool_call:' THEN 'tool_call'
 ELSE m.role END`
	query := `SELECT f.session,f.harness,f.project,f.path,f.title,f.subagent,m.line,m.timestamp,` + role + ` AS role,
 -bm25(search) * CASE WHEN (` + role + `) IN ('user','assistant') THEN 1.5 ELSE 1.0 END AS score,
 snippet(search,0,'«','»','…',40) AS snippet,m.id AS message_id
 FROM search JOIN messages m ON m.id=search.rowid JOIN files f ON f.id=m.file_id WHERE search MATCH ?`
	args := []any{match}
	if len(req.Sessions) > 0 {
		query += " AND f.session IN (" + strings.TrimSuffix(strings.Repeat("?,", len(req.Sessions)), ",") + ")"
		for _, sess := range req.Sessions {
			args = append(args, sess)
		}
	}
	if len(req.ExcludeSessions) > 0 {
		query += " AND f.session NOT IN (" + strings.TrimSuffix(strings.Repeat("?,", len(req.ExcludeSessions)), ",") + ")"
		for _, sess := range req.ExcludeSessions {
			args = append(args, sess)
		}
	}
	if req.Since != "" {
		query += " AND julianday(m.timestamp)>=julianday(?)"
		args = append(args, req.Since)
	}
	if req.Project != "" {
		query += " AND substr(f.project,1,length(?))=?"
		args = append(args, req.Project, req.Project)
	}
	if req.Harness != "" {
		query += " AND f.harness=?"
		args = append(args, req.Harness)
	}
	if req.PerMessage {
		query = "SELECT session,harness,project,path,title,subagent,line,timestamp,role,score,snippet,1 AS matches,score AS session_score FROM (" + query + ") ORDER BY score DESC,message_id LIMIT ?"
	} else {
		query = `WITH matched AS MATERIALIZED (` + query + `), ranked AS (
 SELECT *, count(*) OVER (PARTITION BY session) AS matches,
 max(score) OVER (PARTITION BY session) AS session_score,
 row_number() OVER (PARTITION BY session ORDER BY instr(path,'/subagents/')=0 DESC,score DESC,message_id) AS position
 FROM matched)
 SELECT session,harness,project,path,title,subagent,line,timestamp,role,score,snippet,matches,session_score
 FROM ranked WHERE position=1 ORDER BY session_score DESC,message_id LIMIT ?`
	}
	args = append(args, limit)
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []shardQueryHit
	for rows.Next() {
		var sh shardQueryHit
		sh.hit.Host = host
		if err := rows.Scan(
			&sh.hit.Session, &sh.hit.Harness, &sh.hit.Project, &sh.hit.Path,
			&sh.hit.Title, &sh.hit.Subagent, &sh.hit.Line, &sh.hit.Timestamp,
			&sh.hit.Role, &sh.hit.Score, &sh.hit.Snippet, &sh.hit.Matches, &sh.sessionScore,
		); err != nil {
			return nil, err
		}
		out = append(out, sh)
	}
	return out, rows.Err()
}

// Show resolves a session (and optional subagent key) inside the store and
// returns its metadata and ordered messages.
func (s *ShardStore) Show(ctx context.Context, req ShowRequest) (ShowResponse, error) {
	if strings.TrimSpace(req.Session) == "" {
		return ShowResponse{}, fmt.Errorf("session prefix is required")
	}
	s.mu.RLock()
	manifest, err := s.loadManifestLocked()
	s.mu.RUnlock()
	if err != nil {
		return ShowResponse{}, err
	}

	type candidate struct {
		file  ShowFile
		shard string
	}
	sessions := map[string]bool{}
	var matches []candidate

	hostNames := make([]string, 0, len(manifest.Hosts))
	for name := range manifest.Hosts {
		if req.Host != "" && name != req.Host {
			continue
		}
		hostNames = append(hostNames, name)
	}
	sort.Strings(hostNames)

	for _, hostName := range hostNames {
		hm := manifest.Hosts[hostName]
		monthNames := make([]string, 0, len(hm.Shards))
		for m := range hm.Shards {
			monthNames = append(monthNames, m)
		}
		sort.Strings(monthNames)
		for _, month := range monthNames {
			sm := hm.Shards[month]
			abs := s.shardAbsPath(sm.File)
			db, err := openShardDBReadOnly(abs)
			if err != nil {
				continue
			}
			rows, err := db.QueryContext(ctx,
				`SELECT path, session, harness, project, title, subagent FROM files WHERE session != '' AND substr(session,1,length(?))=? ORDER BY session, path`,
				req.Session, req.Session,
			)
			if err == nil {
				for rows.Next() {
					var f ShowFile
					f.Host = hostName
					if err := rows.Scan(&f.Path, &f.Session, &f.Harness, &f.Project, &f.Title, &f.Subagent); err == nil {
						sessions[hostName+":"+f.Session] = true
						if transcriptindex.AgentKey(f.Path) == req.Agent {
							matches = append(matches, candidate{file: f, shard: abs})
						}
					}
				}
				rows.Close()
			}
			_ = db.Close()
		}
	}

	if len(sessions) > 1 {
		names := make([]string, 0, len(sessions))
		for k := range sessions {
			names = append(names, k)
		}
		sort.Strings(names)
		return ShowResponse{}, fmt.Errorf("session %q is ambiguous: %s", req.Session, strings.Join(names, ", "))
	}
	if len(matches) == 0 {
		if req.Agent != "" && len(sessions) == 1 {
			return ShowResponse{}, fmt.Errorf("session %s has no subagent %q", req.Session, req.Agent)
		}
		if req.Host != "" {
			return ShowResponse{}, fmt.Errorf("no indexed session %q on host %s in backend %s", req.Session, req.Host, s.name)
		}
		return ShowResponse{}, fmt.Errorf("no indexed session %q in backend %s", req.Session, s.name)
	}

	chosen := matches[len(matches)-1]
	db, err := openShardDBReadOnly(chosen.shard)
	if err != nil {
		return ShowResponse{}, err
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, `
SELECT m.line, m.timestamp, m.role, m.text
FROM messages m JOIN files f ON f.id = m.file_id
WHERE f.path = ?
ORDER BY m.line, m.seq, m.id`, chosen.file.Path)
	if err != nil {
		return ShowResponse{}, err
	}
	defer rows.Close()
	msgs := []ShowMessage{}
	for rows.Next() {
		var m ShowMessage
		if err := rows.Scan(&m.Line, &m.Timestamp, &m.Role, &m.Text); err != nil {
			return ShowResponse{}, err
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return ShowResponse{}, err
	}
	return ShowResponse{
		Protocol: ProtocolVersion,
		File:     chosen.file,
		Messages: msgs,
	}, nil
}
