package transcriptindex

import (
	"context"
)

// IndexedFile is the incremental-sync view of one row in the local files table.
type IndexedFile struct {
	ID             int64
	Path           string
	Harness        string
	Identity       string
	Size           int64
	Mtime          int64
	Offset         int64
	Line           int64
	Tail           string
	Session        string
	Project        string
	Messages       int64
	MinMessageID   int64
	MaxMessageID   int64
	FirstTimestamp string
}

// IndexedMessage is one row from the local messages table, carrying its row id
// so incremental push can resume at an exact checkpoint.
type IndexedMessage struct {
	ID        int64
	Line      int64
	Timestamp string
	Role      string
	Text      string
}

// ListFiles returns every indexed file with a non-empty session alongside its
// message-id bounds and earliest non-empty timestamp.
func (i *Index) ListFiles(ctx context.Context) ([]IndexedFile, error) {
	rows, err := i.db.QueryContext(ctx, `
SELECT f.id, f.path, f.harness, f.identity, f.size, f.mtime, f.offset, f.line, f.tail,
       f.session, f.project, f.messages,
       coalesce(min(m.id), 0), coalesce(max(m.id), 0),
       coalesce(min(CASE WHEN m.timestamp != '' THEN m.timestamp END), '')
FROM files f
LEFT JOIN messages m ON m.file_id = f.id
WHERE f.session != ''
GROUP BY f.id
ORDER BY f.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []IndexedFile
	for rows.Next() {
		var f IndexedFile
		if err := rows.Scan(
			&f.ID, &f.Path, &f.Harness, &f.Identity, &f.Size, &f.Mtime, &f.Offset, &f.Line, &f.Tail,
			&f.Session, &f.Project, &f.Messages, &f.MinMessageID, &f.MaxMessageID, &f.FirstTimestamp,
		); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// MessagesAfterLine returns indexed messages for fileID with line > afterLine
// in transcript order. Because checkpoints always land on complete JSONL line
// boundaries, resuming by line number is independent of SQLite rowids.
func (i *Index) MessagesAfterLine(ctx context.Context, fileID, afterLine int64) ([]IndexedMessage, error) {
	rows, err := i.db.QueryContext(ctx, `
SELECT id, line, timestamp, role, text
FROM messages
WHERE file_id = ? AND line > ?
ORDER BY line, id`, fileID, afterLine)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []IndexedMessage
	for rows.Next() {
		var m IndexedMessage
		if err := rows.Scan(&m.ID, &m.Line, &m.Timestamp, &m.Role, &m.Text); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
