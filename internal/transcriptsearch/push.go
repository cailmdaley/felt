package transcriptsearch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/cailmdaley/felt/internal/transcriptindex"
)

// PushStateDocument persists per-target incremental push checkpoints on disk.
type PushStateDocument struct {
	Version  int                                 `json:"version"`
	StoreIDs map[string]string                   `json:"store_ids,omitempty"`
	Targets  map[string]map[string]FilePushState `json:"targets"`
}

// FilePushState records what has already been acknowledged by a push target for
// one local transcript file.
type FilePushState struct {
	Identity string `json:"identity"`
	Tail     string `json:"tail"`
	Offset   int64  `json:"offset"`
	LastLine int64  `json:"last_line"`
	Session  string `json:"session"`
	Harness  string `json:"harness"`
	Project  string `json:"project"`
	Month    string `json:"month"`
	PushedAt string `json:"pushed_at,omitempty"`
}

// PushOptions controls PushIncremental.
type PushOptions struct {
	StatePath     string
	BatchMessages int
	MaxBatchBytes int
	Reset         bool
	Now           func() time.Time
	// TitleFor optionally extracts a session/file title from the local transcript.
	TitleFor func(path string) string
	// SubagentFor optionally extracts a subagent description from local metadata.
	SubagentFor func(path string) string
}

// PushReport summarizes one incremental push run.
type PushReport struct {
	Target       string   `json:"target"`
	Host         string   `json:"host"`
	Batches      int      `json:"batches"`
	FilesSent    int      `json:"files_sent"`
	MessagesSent int      `json:"messages_sent"`
	FilesDeleted int      `json:"files_deleted"`
	UpToDate     bool     `json:"up_to_date"`
	UpdatedAt    string   `json:"updated_at,omitempty"`
	Errors       []string `json:"errors"`
}

func loadPushState(path string) (*PushStateDocument, error) {
	doc := &PushStateDocument{
		Version:  ProtocolVersion,
		StoreIDs: map[string]string{},
		Targets:  map[string]map[string]FilePushState{},
	}
	if path == "" {
		return doc, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return doc, nil
		}
		return nil, fmt.Errorf("reading push state %s: %w", path, err)
	}
	if err := json.Unmarshal(data, doc); err != nil {
		return nil, fmt.Errorf("parsing push state %s: %w", path, err)
	}
	if doc.StoreIDs == nil {
		doc.StoreIDs = map[string]string{}
	}
	if doc.Targets == nil {
		doc.Targets = map[string]map[string]FilePushState{}
	}
	return doc, nil
}

func savePushState(path string, doc *PushStateDocument) error {
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), ".push-state-*.json.tmp")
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
	return os.Rename(tmpPath, path)
}

// fileFingerprintAt mirrors transcriptindex's prefix+checkpoint-tail hash so
// incremental push detects in-place file rewrites even when SQLite reuses rowids.
func fileFingerprintAt(path string, offset int64) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	n := int64(256)
	if offset < n {
		n = offset
	}
	b := make([]byte, n)
	if n > 0 {
		if _, err := f.ReadAt(b, offset-n); err != nil {
			return "", err
		}
	}
	h := sha256.New()
	_, _ = h.Write(b)
	if n > 0 {
		if _, err := f.ReadAt(b, 0); err != nil {
			return "", err
		}
	}
	_, _ = h.Write(b)
	return hex.EncodeToString(h.Sum(nil)), nil
}

// PushIncremental diffs the local SQLite transcript index against the saved
// checkpoint for targetName and streams bounded, idempotent PushBatches to
// pusher. The checkpoint is persisted after each acknowledged batch, so an
// offline or interrupted host resumes cleanly on the next run.
func PushIncremental(ctx context.Context, idx *transcriptindex.Index, host, targetName string, pusher Pusher, opts PushOptions) (PushReport, error) {
	if err := ValidateHostSegment(host); err != nil {
		return PushReport{}, err
	}
	if opts.StatePath != "" {
		unlock, err := acquireFileLock(opts.StatePath + ".lock")
		if err != nil {
			return PushReport{}, fmt.Errorf("locking push state %s: %w", opts.StatePath, err)
		}
		defer unlock()
	}

	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	batchMsgs := opts.BatchMessages
	if batchMsgs <= 0 {
		batchMsgs = DefaultPushBatchSize
	}
	maxBytes := opts.MaxBatchBytes
	if maxBytes <= 0 {
		maxBytes = 4 << 20
	}

	stateDoc, err := loadPushState(opts.StatePath)
	if err != nil {
		return PushReport{}, err
	}
	if opts.Reset {
		delete(stateDoc.Targets, targetName)
		delete(stateDoc.StoreIDs, targetName)
		if err := savePushState(opts.StatePath, stateDoc); err != nil {
			return PushReport{}, err
		}
	}
	targetState, ok := stateDoc.Targets[targetName]
	if !ok {
		targetState = map[string]FilePushState{}
		stateDoc.Targets[targetName] = targetState
	}

	files, err := idx.ListFiles(ctx)
	if err != nil {
		return PushReport{}, err
	}

	report := PushReport{
		Target: targetName,
		Host:   host,
		Errors: []string{},
	}

	// Determine pruned files (previously pushed, no longer in local index).
	currentPaths := make(map[string]bool, len(files))
	for _, f := range files {
		currentPaths[f.Path] = true
	}
	var pendingDeletes []PushDelete
	for path, prev := range targetState {
		if !currentPaths[path] {
			month := prev.Month
			if month == "" {
				month = "undated"
			}
			pendingDeletes = append(pendingDeletes, PushDelete{
				Path:    path,
				Session: prev.Session,
				Month:   month,
			})
		}
	}
	sort.Slice(pendingDeletes, func(i, j int) bool { return pendingDeletes[i].Path < pendingDeletes[j].Path })

	type pendingFile struct {
		file      transcriptindex.IndexedFile
		mode      string // "replace" or "append"
		afterLine int64  // JSONL line cursor to read after (0 for replace)
		month     string
		oldMonth  string // non-empty when the file moved shard months
	}
	var work []pendingFile
	for _, f := range files {
		month := MonthFromTimestamp(f.FirstTimestamp)
		prev, existed := targetState[f.Path]
		if existed &&
			prev.Identity == f.Identity &&
			prev.Tail == f.Tail &&
			prev.Offset == f.Offset &&
			prev.LastLine == f.Line &&
			prev.Month == month {
			continue
		}
		// Detect whether bytes [0..prev.Offset) on disk are untouched so we can
		// send an append delta instead of a full replace. Checking the file's
		// prefix+checkpoint-tail fingerprint catches in-place rewrites and
		// index rebuilds even when SQLite reuses rowids.
		isAppend := false
		if existed &&
			prev.Identity == f.Identity &&
			prev.Offset > 0 &&
			prev.Offset <= f.Offset &&
			prev.LastLine <= f.Line &&
			prev.Month == month &&
			prev.Tail != "" {
			if fp, fpErr := fileFingerprintAt(f.Path, prev.Offset); fpErr == nil && fp == prev.Tail {
				isAppend = true
			}
		}
		if isAppend {
			work = append(work, pendingFile{file: f, mode: "append", afterLine: prev.LastLine, month: month})
		} else {
			oldMonth := ""
			if existed && prev.Month != "" && prev.Month != month {
				oldMonth = prev.Month
			}
			work = append(work, pendingFile{file: f, mode: "replace", afterLine: 0, month: month, oldMonth: oldMonth})
		}
	}

	if len(work) == 0 && len(pendingDeletes) == 0 {
		if err := savePushState(opts.StatePath, stateDoc); err != nil {
			return PushReport{}, err
		}
		report.UpToDate = true
		return report, nil
	}

	// Accumulate and flush bounded batches, checkpointing after every ACK.
	type batchUpdate struct {
		path    string
		state   FilePushState
		deleted bool
	}
	var curFiles []PushFile
	var curDeletes []PushDelete
	var curUpdates []batchUpdate
	curMsgs := 0
	curBytes := 0
	sentUniqueFiles := map[string]bool{}
	storeMismatchWarned := false

	flush := func() error {
		if len(curFiles) == 0 && len(curDeletes) == 0 {
			return nil
		}
		nowStr := nowFn().Format(time.RFC3339)
		batch := PushBatch{
			Protocol: ProtocolVersion,
			Host:     host,
			SentAt:   nowStr,
			Files:    curFiles,
			Deletes:  curDeletes,
		}
		ack, err := pusher.Push(ctx, batch)
		if err != nil {
			return err
		}
		if ack.StoreID != "" {
			prevID := stateDoc.StoreIDs[targetName]
			if prevID != "" && prevID != ack.StoreID && !storeMismatchWarned {
				storeMismatchWarned = true
				report.Errors = append(report.Errors,
					fmt.Sprintf("central store %q identity changed (%s -> %s); run `shuttle transcript push --reset` to backfill prior history", targetName, prevID, ack.StoreID))
			}
			stateDoc.StoreIDs[targetName] = ack.StoreID
		}
		report.Batches++
		for _, cf := range curFiles {
			sentUniqueFiles[cf.Path] = true
		}
		report.FilesSent = len(sentUniqueFiles)
		report.MessagesSent += ack.AcceptedMessages
		report.FilesDeleted += ack.DeletedFiles
		report.UpdatedAt = ack.UpdatedAt
		report.Errors = append(report.Errors, ack.Errors...)

		for _, u := range curUpdates {
			if u.deleted {
				delete(targetState, u.path)
			} else {
				u.state.PushedAt = nowStr
				targetState[u.path] = u.state
			}
		}
		if err := savePushState(opts.StatePath, stateDoc); err != nil {
			return err
		}
		curFiles = nil
		curDeletes = nil
		curUpdates = nil
		curMsgs = 0
		curBytes = 0
		return nil
	}

	for _, pf := range work {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		msgs, err := idx.MessagesAfterLine(ctx, pf.file.ID, pf.afterLine)
		if err != nil {
			return report, err
		}
		if len(msgs) == 0 && pf.mode == "append" {
			// File grew with only non-indexed JSONL lines; advance local
			// checkpoint metadata without sending an empty network batch.
			prev := targetState[pf.file.Path]
			prev.Tail = pf.file.Tail
			prev.Offset = pf.file.Offset
			prev.LastLine = pf.file.Line
			targetState[pf.file.Path] = prev
			continue
		}
		title := ""
		if opts.TitleFor != nil {
			title = opts.TitleFor(pf.file.Path)
		}
		subagent := ""
		if opts.SubagentFor != nil {
			subagent = opts.SubagentFor(pf.file.Path)
		}

		// Convert to PushMessages with per-line seq numbers, then chunk on line boundaries.
		type taggedMsg struct {
			msg PushMessage
		}
		tagged := make([]taggedMsg, 0, len(msgs))
		var lastLine int64 = -1
		seq := 0
		for _, m := range msgs {
			if m.Line == lastLine {
				seq++
			} else {
				lastLine = m.Line
				seq = 0
			}
			tagged = append(tagged, taggedMsg{
				msg: PushMessage{
					Line:      m.Line,
					Seq:       seq,
					Timestamp: m.Timestamp,
					Role:      m.Role,
					Text:      m.Text,
				},
			})
		}

		if len(tagged) == 0 {
			// Replace with zero messages: still send once so empty/cleared file updates.
			if pf.oldMonth != "" {
				curDeletes = append(curDeletes, PushDelete{
					Path:    pf.file.Path,
					Session: pf.file.Session,
					Month:   pf.oldMonth,
				})
			}
			curFiles = append(curFiles, PushFile{
				Mode:     pf.mode,
				Path:     pf.file.Path,
				Session:  pf.file.Session,
				Harness:  pf.file.Harness,
				Project:  pf.file.Project,
				Month:    pf.month,
				Title:    title,
				Subagent: subagent,
				Messages: []PushMessage{},
			})
			curUpdates = append(curUpdates, batchUpdate{
				path: pf.file.Path,
				state: FilePushState{
					Identity: pf.file.Identity,
					Tail:     pf.file.Tail,
					Offset:   pf.file.Offset,
					LastLine: pf.file.Line,
					Session:  pf.file.Session,
					Harness:  pf.file.Harness,
					Project:  pf.file.Project,
					Month:    pf.month,
				},
			})
			continue
		}

		mode := pf.mode
		oldMonthDelete := pf.oldMonth
		pos := 0
		for pos < len(tagged) {
			if curMsgs > 0 && (curMsgs >= batchMsgs || curBytes >= maxBytes) {
				if err := flush(); err != nil {
					return report, err
				}
			}
			start := pos
			chunkBytes := 0
			for pos < len(tagged) {
				// Always include all messages sharing the same JSONL line together
				// so checkpoints always fall on exact line boundaries.
				lineNo := tagged[pos].msg.Line
				lineEnd := pos
				lineBytes := 0
				for lineEnd < len(tagged) && tagged[lineEnd].msg.Line == lineNo {
					lineBytes += len(tagged[lineEnd].msg.Text) + 128
					lineEnd++
				}
				if pos > start && (curMsgs+(lineEnd-start) > batchMsgs || curBytes+chunkBytes+lineBytes > maxBytes) {
					break
				}
				chunkBytes += lineBytes
				pos = lineEnd
				if curMsgs+(pos-start) >= batchMsgs || curBytes+chunkBytes >= maxBytes {
					break
				}
			}

			chunk := make([]PushMessage, pos-start)
			for i := start; i < pos; i++ {
				chunk[i-start] = tagged[i].msg
			}
			// If this file moved shard months, delete the old shard copy in the
			// exact same batch as the first replace chunk (without marking the
			// path deleted in the local checkpoint!).
			if oldMonthDelete != "" {
				curDeletes = append(curDeletes, PushDelete{
					Path:    pf.file.Path,
					Session: pf.file.Session,
					Month:   oldMonthDelete,
				})
				oldMonthDelete = ""
			}
			curFiles = append(curFiles, PushFile{
				Mode:     mode,
				Path:     pf.file.Path,
				Session:  pf.file.Session,
				Harness:  pf.file.Harness,
				Project:  pf.file.Project,
				Month:    pf.month,
				Title:    title,
				Subagent: subagent,
				Messages: chunk,
			})
			curMsgs += len(chunk)
			curBytes += chunkBytes

			isComplete := pos == len(tagged)
			st := FilePushState{
				Identity: pf.file.Identity,
				LastLine: tagged[pos-1].msg.Line,
				Session:  pf.file.Session,
				Harness:  pf.file.Harness,
				Project:  pf.file.Project,
				Month:    pf.month,
			}
			if isComplete {
				st.Tail = pf.file.Tail
				st.Offset = pf.file.Offset
				st.LastLine = pf.file.Line
			}
			curUpdates = append(curUpdates, batchUpdate{path: pf.file.Path, state: st})

			// Subsequent chunks of the same file are appends.
			mode = "append"
			if !isComplete {
				if err := flush(); err != nil {
					return report, err
				}
			}
		}
	}

	if len(pendingDeletes) > 0 {
		for _, d := range pendingDeletes {
			curDeletes = append(curDeletes, d)
			curUpdates = append(curUpdates, batchUpdate{path: d.Path, deleted: true})
		}
	}

	if err := flush(); err != nil {
		return report, err
	}
	if err := savePushState(opts.StatePath, stateDoc); err != nil {
		return report, err
	}
	report.UpToDate = true
	return report, nil
}
