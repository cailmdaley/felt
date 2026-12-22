package shuttlecli

// Session provenance is a client-side composition of the daemon's ledgers and
// transcript file surface. The daemon owns session identity and host routing;
// shuttle filters the composite ledger and materializes remote transcript bytes.
// Transcript search uses a separate local, rebuildable index over native JSONL.

import (
	"encoding/json"
	"fmt"

	"net/url"
	"os"
	"path/filepath"

	"sort"

	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/atomicfile"
	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/shuttle"
)

const (
	sessionsCompositePath     = "/api/v1/sessions/composite"
	transcriptPath            = "/api/v1/transcript"
	transcriptTransferTimeout = 5 * time.Minute
)

// TranscriptReceipt is the daemon's explicit availability and resolution
// result. SourcePath is the native path on the host named by Host. The
// daemon's raw endpoint supplies exact bytes, with byte_count and sha256
// receipts used to verify the transfer before caching.
type TranscriptReceipt struct {
	Session      string `json:"session,omitempty"`
	Availability string `json:"availability"`
	SourcePath   string `json:"source_path,omitempty"`
	Host         string `json:"host,omitempty"`
	Harness      string `json:"harness,omitempty"`
	SHA256       string `json:"sha256,omitempty"`
	ByteCount    int64  `json:"byte_count,omitempty"`
}

// SessionProvenance mirrors the composite session ledger while leaving the
// transcript receipt beside (rather than inside) the machine pairing.
type SessionProvenance struct {
	Fiber     string `json:"fiber,omitempty"`
	FiberID   string `json:"fiber_id,omitempty"`
	FiberPath string `json:"fiber_path,omitempty"`
	UID       string `json:"uid,omitempty"`
	Session   string `json:"session"`
	ThreadID  string `json:"thread_id,omitempty"`
	Address   string `json:"address,omitempty"`
	Harness   string `json:"harness,omitempty"`
	Host      string `json:"host,omitempty"`
	Tmux      string `json:"tmux,omitempty"`
	// Role, Agent and Model record launch-time settings, not session authorship.
	// They are not reconstructed from the fiber's current configuration.
	Role string `json:"role,omitempty"`
	// Collaboration retains opaque historical ledger provenance.
	Collaboration json.RawMessage   `json:"collaboration,omitempty"`
	Agent         string            `json:"agent,omitempty"`
	Model         string            `json:"model,omitempty"`
	At            int64             `json:"at,omitempty"`
	Kind          string            `json:"kind,omitempty"`
	Origin        string            `json:"origin,omitempty"`
	Stale         bool              `json:"stale,omitempty"`
	Events        []SessionEvent    `json:"events,omitempty"`
	Transcript    TranscriptReceipt `json:"transcript,omitempty"`
}

type SessionEvent struct {
	At            int64           `json:"at,omitempty"`
	Kind          string          `json:"kind,omitempty"`
	Fiber         string          `json:"fiber,omitempty"`
	Tmux          string          `json:"tmux,omitempty"`
	Role          string          `json:"role,omitempty"`
	Collaboration json.RawMessage `json:"collaboration,omitempty"`
	Agent         string          `json:"agent,omitempty"`
	Model         string          `json:"model,omitempty"`
}

func (s SessionProvenance) fiber() string {
	if s.Fiber != "" {
		return s.Fiber
	}
	return s.FiberID
}

func (s SessionProvenance) nativeSessionID() string {
	if s.ThreadID != "" {
		return s.ThreadID
	}
	return s.Session
}

type sessionLedgerResponse struct {
	Host    string              `json:"host,omitempty"`
	Records []SessionProvenance `json:"records"`
	Origins map[string]any      `json:"origins,omitempty"`
}

func (a *app) fetchSessionLedger() (*sessionLedgerResponse, error) {
	return a.readSessionLedger(sessionsCompositePath)
}

// fetchSessionLedgerNoWait reads the ledger as the daemon holds it, without
// waiting on remotes whose copy is past the freshness gate: enough to name the
// fibers of search hits, and it keeps their fetch out of every search.
func (a *app) fetchSessionLedgerNoWait() (*sessionLedgerResponse, error) {
	return a.readSessionLedger(sessionsCompositePath + "?wait=0")
}

func (a *app) readSessionLedger(path string) (*sessionLedgerResponse, error) {
	endpoint, err := a.daemonEndpoint(path)
	if err != nil {
		return nil, err
	}
	ledger, err := getDaemonJSON[sessionLedgerResponse](a, endpoint, "parsing session ledger")
	if err != nil {
		if daemonclient.Unreachable(err) {
			return nil, fmt.Errorf("reading session provenance: %w (start the daemon with `make start` or set SHUTTLE_DAEMON_URL)", err)
		}
		return nil, err
	}
	return &ledger, nil
}

// fetchTranscriptReceipt asks the daemon to resolve a harness-native path. A
// receipt is JSON; bytes are fetched separately through the native transcript
// raw endpoint so this command never requires a transcript encoding.
func (a *app) fetchTranscriptReceipt(session, host string) (TranscriptReceipt, error) {
	endpoint, err := a.daemonEndpoint(transcriptPath)
	if err != nil {
		return TranscriptReceipt{}, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return TranscriptReceipt{}, err
	}
	q := u.Query()
	q.Set("session", session)
	if host != "" {
		q.Set("host", host)
	}
	u.RawQuery = q.Encode()
	receipt, err := getDaemonJSON[TranscriptReceipt](a, u.String(), fmt.Sprintf("parsing transcript receipt for %s", session))
	if err != nil {
		return TranscriptReceipt{}, err
	}
	if receipt.Session == "" {
		receipt.Session = session
	}
	return receipt, nil
}

func (a *app) enrichSessionReceipt(s SessionProvenance) SessionProvenance {
	if s.Transcript.Availability != "" {
		return s
	}
	receipt, err := a.fetchTranscriptReceipt(s.Session, s.Host)
	if err != nil {
		// A ledger row is still valuable when a remote is down. Keep the
		// distinction explicit rather than collapsing it into "missing".
		s.Transcript = TranscriptReceipt{
			Session:      s.Session,
			Availability: "host_unreachable",
			Host:         s.Host,
			Harness:      s.Harness,
		}
		return s
	}
	if receipt.Host == "" {
		receipt.Host = s.Host
	}
	if receipt.Harness == "" {
		receipt.Harness = s.Harness
	}
	s.Transcript = receipt
	return s
}

// resolveProvenanceRows addresses a fiber once, then follows its intrinsic UID
// through the ledger. Fiber paths are historical strings: a rename must not
// strand old session rows. A ledger row can be the only address available for
// a remote fiber, so it is considered before the local felt view.
func (a *app) resolveProvenanceRows(query string, records []SessionProvenance) (string, []SessionProvenance, *felt.Felt, error) {
	uid := ""
	for _, row := range records {
		if row.fiber() == query && row.UID != "" {
			uid = row.UID
			break
		}
	}
	var addressed *felt.Felt
	if uid == "" {
		uid = a.compositeFiberUID(query)
	}
	if uid == "" {
		if f, err := a.shuttleAddressFiber(query); err == nil {
			addressed = f
			uid = f.UID
		}
	}
	if uid == "" {
		return "", nil, addressed, fmt.Errorf("no fiber UID found for %q", query)
	}
	return uid, filterProvenanceRows(uid, records), addressed, nil
}

// filterProvenanceRows selects and dedupes the ledger rows for one intrinsic
// UID, folding dispatch/resume duplicates into ordered lifecycle events.
func filterProvenanceRows(uid string, records []SessionProvenance) []SessionProvenance {
	seen := map[string]bool{}
	rows := make([]SessionProvenance, 0)
	for _, row := range records {
		if row.UID != uid {
			continue
		}
		key := provenanceSessionKey(row)
		if seen[key] {
			for i := range rows {
				if provenanceSessionKey(rows[i]) == key {
					rows[i].Events = append(rows[i].Events, sessionEvent(row))
					break
				}
			}
			continue
		}
		seen[key] = true
		row.Events = []SessionEvent{sessionEvent(row)}
		rows = append(rows, row)
	}
	for i := range rows {
		sort.SliceStable(rows[i].Events, func(a, b int) bool { return rows[i].Events[a].At < rows[i].Events[b].At })
	}
	return rows
}

func provenanceSessionKey(row SessionProvenance) string {
	native := row.ThreadID
	if native == "" {
		native = row.Session
	}
	return row.Host + "\x00" + harness.Normalize(row.Harness) + "\x00" + native
}

func provenanceAddress(row SessionProvenance) string {
	address, err := messaging.FormatAddress(row.Host, row.Harness, row.nativeSessionID())
	if err != nil {
		return ""
	}
	return address
}

func sessionEvent(row SessionProvenance) SessionEvent {
	return SessionEvent{
		At:            row.At,
		Kind:          row.Kind,
		Fiber:         row.fiber(),
		Tmux:          row.Tmux,
		Role:          row.Role,
		Collaboration: row.Collaboration,
		Agent:         row.Agent,
		Model:         row.Model,
	}
}

// compositeFiberRow is one entry of GET /api/v1/fibers/composite. Transport or
// parse failure yields no rows, which every caller already treats as "no match".
type compositeFiberRow struct {
	Path   string         `json:"path"`
	Origin string         `json:"origin,omitempty"`
	Fiber  map[string]any `json:"fiber"`
}

// compositeFiberRows is best-effort enrichment: every caller runs after the
// same command fetched the session ledger, which has already failed loud on an
// unresolvable daemon listener.
func (a *app) compositeFiberRows() []compositeFiberRow {
	endpoint, err := a.daemonEndpoint("/api/v1/fibers/composite")
	if err != nil {
		return nil
	}
	response, err := getDaemonJSON[struct {
		Fibers []compositeFiberRow `json:"fibers"`
	}](a, endpoint, "parsing composite fibers")
	if err != nil {
		return nil
	}
	return response.Fibers
}

// identityPending reports a shuttle block that has been dispatched but has not
// yet recorded the session UUID that pairs it with a harness session, reading
// the nested shuttle.runtime sub-map every writer emits.
func identityPending(block map[string]any) bool {
	runtime, _ := block["runtime"].(map[string]any)
	dispatched := shuttle.RuntimeTimestamp(runtime["dispatched_at"])
	session, _ := runtime["session_uuid"].(string)
	return !dispatched.IsZero() && strings.TrimSpace(session) == ""
}

func (a *app) compositeFiberUID(query string) string {
	for _, row := range a.compositeFiberRows() {
		id, _ := row.Fiber["id"].(string)
		slug, _ := row.Fiber["slug"].(string)
		uid, _ := row.Fiber["uid"].(string)
		if uid == "" {
			uid = id
		}
		if row.Path == query || id == query || slug == query {
			return uid
		}
	}
	return ""
}

func (a *app) compositeFiberRuntimePending(query string) bool {
	for _, row := range a.compositeFiberRows() {
		slug, _ := row.Fiber["slug"].(string)
		id, _ := row.Fiber["id"].(string)
		if slug != query && id != query {
			continue
		}
		shuttleBlock, _ := row.Fiber["shuttle"].(map[string]any)
		return identityPending(shuttleBlock)
	}
	return false
}

func runtimeDispatched(f *felt.Felt) bool {
	if f == nil || f.ExtraFields == nil {
		return false
	}
	node, ok := f.ExtraFields["shuttle"]
	if !ok || node == nil {
		return false
	}
	var block map[string]any
	if err := node.Decode(&block); err != nil {
		return false
	}
	return identityPending(block)
}

func addIdentityPending(query, uid string, rows []SessionProvenance, addressed *felt.Felt) []SessionProvenance {
	if !runtimeDispatched(addressed) {
		return rows
	}
	return append(rows, SessionProvenance{
		Fiber: query,
		UID:   uid,
		Kind:  "identity_pending",
		Transcript: TranscriptReceipt{
			Availability: "identity_pending",
		},
	})
}

func applyOriginFreshness(rows []SessionProvenance, origins map[string]any) []SessionProvenance {
	for i := range rows {
		if raw, ok := origins[rows[i].Host].(map[string]any); ok {
			rows[i].Origin = rows[i].Host
			rows[i].Stale, _ = raw["stale"].(bool)
		}
	}
	return rows
}

// sessionOwner is the reverse-lookup result: from a session UUID or commit SHA
// back to the owning fiber and its disposition, drawn from the ledgers and the
// composite fiber feed — never from raw transcript text.
type sessionOwner struct {
	Query    string `json:"query"`
	Commit   string `json:"commit,omitempty"`
	Session  string `json:"session,omitempty"`
	Fiber    string `json:"fiber"`
	UID      string `json:"uid"`
	Status   string `json:"status,omitempty"`
	Tempered bool   `json:"tempered,omitempty"`
}

// commitSession joins a commit SHA (prefix accepted) to its recorded session
// through the composite commit ledger. "Not recorded" is the honest answer for
// commits made before the hook existed or outside a harness session — it is a
// coverage boundary, not proof the commit has no session.
func (a *app) commitSession(sha string) (string, error) {
	endpoint, err := a.daemonEndpoint("/api/v1/commits/composite")
	if err != nil {
		return "", err
	}
	response, err := getDaemonJSON[struct {
		Records []struct {
			SHA     string `json:"sha"`
			Session string `json:"session"`
		} `json:"records"`
	}](a, endpoint, "parsing commit ledger")
	if err != nil {
		return "", err
	}
	needle := strings.ToLower(sha)
	matches := map[string]string{}
	for _, row := range response.Records {
		if strings.HasPrefix(strings.ToLower(row.SHA), needle) && row.Session != "" {
			matches[strings.ToLower(row.SHA)] = row.Session
		}
	}
	if len(matches) > 1 {
		shas := make([]string, 0, len(matches))
		for s := range matches {
			shas = append(shas, s[:12])
		}
		sort.Strings(shas)
		return "", fmt.Errorf("commit prefix %s is ambiguous in the commit ledger (%s); use a longer prefix", sha, strings.Join(shas, ", "))
	}
	for _, session := range matches {
		return session, nil
	}
	return "", fmt.Errorf("commit %s is not recorded in the commit ledger (commits before the hook existed, or outside a harness session, are not covered)", sha)
}

// sessionOwningFiber finds ledger rows by transcript or Codex App thread id
// and returns the most recent fiber path plus the intrinsic UID.
func sessionOwningFiber(records []SessionProvenance, session string) (string, string, error) {
	fiber, uid := "", ""
	var at int64 = -1
	for _, row := range records {
		if row.Session != session && row.ThreadID != session {
			continue
		}
		if row.At >= at {
			at = row.At
			if row.fiber() != "" {
				fiber = row.fiber()
			}
			if row.UID != "" {
				uid = row.UID
			}
		}
	}
	if fiber == "" && uid == "" {
		return "", "", fmt.Errorf("session %s is not recorded in the session ledger (sessions before the ledger existed, or never paired with a fiber, are not covered)", session)
	}
	return fiber, uid, nil
}

// fiberDisposition reads status and the human verdict from the composite fiber
// feed. Absence of the fiber (e.g. deleted) leaves both zero-valued.
func (a *app) fiberDisposition(uid string) (string, bool) {
	for _, row := range a.compositeFiberRows() {
		id, _ := row.Fiber["id"].(string)
		rowUID, _ := row.Fiber["uid"].(string)
		if rowUID == "" {
			rowUID = id
		}
		if rowUID != uid {
			continue
		}
		status, _ := row.Fiber["status"].(string)
		tempered, _ := row.Fiber["tempered"].(bool)
		return status, tempered
	}
	return "", false
}

// transcriptManifest is the small local manifest written beside materialized
// transcripts: enough for an agent to pick a file and know its provenance
// without another daemon round-trip.
type transcriptManifest struct {
	Fiber    string                   `json:"fiber"`
	UID      string                   `json:"uid"`
	Sessions []transcriptManifestItem `json:"sessions"`
}

type transcriptManifestItem struct {
	Session      string         `json:"session"`
	Host         string         `json:"host,omitempty"`
	Harness      string         `json:"harness,omitempty"`
	Availability string         `json:"availability"`
	SourcePath   string         `json:"source_path,omitempty"`
	LocalPath    string         `json:"local_path,omitempty"`
	ByteCount    int64          `json:"byte_count,omitempty"`
	SHA256       string         `json:"sha256,omitempty"`
	Events       []SessionEvent `json:"events,omitempty"`
	Error        string         `json:"error,omitempty"`
}

// materializeFiberTranscripts resolves every available transcript to an
// ordinary local file (native path when local, verified cache copy when
// remote) and writes manifest.json into dir. Unavailable sessions stay in the
// manifest with their explicit availability — unavailable is never absent.
func (a *app) materializeFiberTranscripts(fiber, uid string, rows []SessionProvenance, dir string) (string, error) {
	if dir == "" {
		cache, err := a.transcriptCacheDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(cache, "fibers", uid)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("creating manifest directory: %w", err)
	}
	manifest := transcriptManifest{Fiber: fiber, UID: uid}
	for _, row := range rows {
		item := transcriptManifestItem{
			Session:      row.Session,
			Host:         row.Transcript.Host,
			Harness:      row.Transcript.Harness,
			Availability: row.Transcript.Availability,
			SourcePath:   row.Transcript.SourcePath,
			ByteCount:    row.Transcript.ByteCount,
			SHA256:       row.Transcript.SHA256,
			Events:       row.Events,
		}
		if item.Host == "" {
			item.Host = row.Host
		}
		if item.Harness == "" {
			item.Harness = row.Harness
		}
		switch row.Transcript.Availability {
		case "available_local":
			item.LocalPath = row.Transcript.SourcePath
			if item.LocalPath == "" {
				// Mirror the transcript command's guard: local-without-a-path
				// must read as an error, never as a silent absence.
				item.Error = "available_local but daemon returned no native path"
			}
		case "available_remote":
			path, err := a.fetchRemoteTranscript(row.Transcript)
			if err != nil {
				// A failed transfer is a distinct condition from an
				// unreachable host: keep the availability, record why the
				// local copy is missing.
				item.Error = err.Error()
			} else {
				item.LocalPath = path
			}
		}
		manifest.Sessions = append(manifest.Sessions, item)
	}
	payload, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, "manifest.json")
	if err := atomicfile.Write(path, append(payload, '\n'), 0o600); err != nil {
		return "", fmt.Errorf("writing manifest: %w", err)
	}
	return path, nil
}
