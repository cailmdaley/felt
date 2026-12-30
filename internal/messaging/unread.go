package messaging

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/sysenv"
)

// UnreadLine is a line the human typed while a session was mid-turn, which the
// harness queued and the model has not replied since taking in. Text is empty when the
// harness queued a message without recording its text, as Claude Code does for
// one with an image or from Remote Control.
type UnreadLine struct {
	ID   string
	At   time.Time
	Text string
}

// machinePromptPrefixes are the wrappers around a prompt no person typed: a
// finished task's notification, another session's message, a system notice.
// Each fires UserPromptSubmit and enters the queue exactly as typing does.
//
// PREFIXES, not a search. An injected prompt is a wrapper around its payload,
// so the marker is always at the front; matching anywhere in the text would
// demote a real message that quoted one of these.
var machinePromptPrefixes = []string{
	"[from ",
	// The header another session's message carries in queued mail and resumed
	// transcripts written before `[from `.
	"[Shuttle message ",
	"<task-notification",
	"<teammate-message",
	"<cross-session-message",
	// Claude Code's subagent hand-back.
	"<agent-message",
	"Another Claude session sent a message:",
	"[SYSTEM NOTIFICATION",
	"<system-notification",
	// The dispatcher's own preamble. All three variants (fiber, ad-hoc role,
	// scheduled role — daemon/lib/shuttle/dispatcher.ex) open with this clause, so the
	// shared head is the anchor rather than any one of the three.
	"The orchestration system Shuttle dispatched you",
	// A slash command expands into as many as three prompt submissions. The
	// `<command-name>` one IS the human's act and stays attention; these two are
	// the harness's wrappers around it, and counting them made one keystroke
	// draw three spines.
	"<local-command-caveat",
	"<local-command-stdout",
	// An interrupt is a human ACT but not a human MESSAGE: there are no words
	// behind it for a tooltip to show, and a spine is a mark that says "you
	// spoke here".
	"[Request interrupted",
	// The /loop skill's injected tick.
	"# Autonomous loop tick",
	// Dispatch and capture entrypoints, including prefixes in stored transcripts.
	"Shuttle resumed your previous session",
	"Shuttle capture session.",
	"You are a Shuttle worker.",
	"You are a Shuttle capture worker.",
}

// MachinePrompt reports whether a prompt was injected rather than typed.
func MachinePrompt(prompt string) bool {
	trimmed := strings.TrimLeft(prompt, " \t\r\n")
	return slices.ContainsFunc(machinePromptPrefixes, func(prefix string) bool {
		return strings.HasPrefix(trimmed, prefix)
	})
}

// UnreadLines reads which of the human's lines a session's own records show
// queued and no model reply followed, oldest first. Lines older than the inbox's
// retention are left out, since the inbox no longer knows whether it carried
// them. Codex and Pi keep their queues out of their transcripts, so a session
// of theirs answers none.
func UnreadLines(env *sysenv.Env, harnessName, id string) ([]UnreadLine, error) {
	root, err := harness.TranscriptRoot(env, harnessName)
	if err != nil {
		return nil, err
	}
	var lines []UnreadLine
	switch harnessName {
	case "claude":
		lines, err = unreadClaude(root, id)
	case "antigravity":
		lines, err = unreadAntigravity(root, id)
	}
	cutoff := time.Now().Add(-mailboxRetention)
	lines = slices.DeleteFunc(lines, func(l UnreadLine) bool { return l.At.Before(cutoff) || MachinePrompt(l.Text) })
	for i, l := range lines {
		lines[i].ID = fmt.Sprintf("unread-%x", sha256.Sum256([]byte(id+"\x00"+l.At.UTC().Format(time.RFC3339Nano)+"\x00"+l.Text)))
	}
	return lines, err
}

// unreadClaude replays the transcript's queue-operation rows. A `remove` names
// the content a running turn absorbed. A `dequeue` names nothing: what it took
// is the user row that follows, or, when the text changed on the way in (a
// slash command), the oldest typed line, which Claude Code takes ahead of
// notifications. Taking a line in only puts it before the next model call, so
// it stays unread until the model replies: typing during a command moves the
// command to the background and absorbs the line at once, and the session can
// end there.
func unreadClaude(root, id string) ([]UnreadLine, error) {
	paths, err := filepath.Glob(filepath.Join(root, "*", id+".jsonl"))
	if err != nil {
		return nil, err
	}
	var queue, taken []UnreadLine
	take := func(match func(UnreadLine) bool) bool {
		i := slices.IndexFunc(queue, match)
		if i >= 0 {
			taken = append(taken, queue[i])
			queue = slices.Delete(queue, i, i+1)
		}
		return i >= 0
	}
	typed := func(l UnreadLine) bool { return !MachinePrompt(l.Text) }
	for _, path := range paths {
		dequeued := 0
		err := eachLine(path, func(line []byte) {
			if !bytes.Contains(line, []byte(`"queue-operation"`)) && (dequeued+len(taken) == 0 || !bytes.Contains(line, []byte(`"message"`))) {
				return
			}
			var row struct {
				Type        string    `json:"type"`
				Operation   string    `json:"operation"`
				Content     string    `json:"content"`
				Timestamp   time.Time `json:"timestamp"`
				IsSidechain bool      `json:"isSidechain"`
				IsAPIError  bool      `json:"isApiErrorMessage"`
				Message     struct {
					Model   string          `json:"model"`
					Content json.RawMessage `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal(line, &row) != nil || row.IsSidechain {
				return
			}
			switch row.Type + "/" + row.Operation {
			case "queue-operation/enqueue":
				queue = append(queue, UnreadLine{At: row.Timestamp, Text: row.Content})
			case "queue-operation/remove":
				if !take(func(l UnreadLine) bool { return l.Text == row.Content }) {
					if i := slices.IndexFunc(queue, func(l UnreadLine) bool { return l.Text == "" }); i >= 0 {
						l := queue[i]
						if row.Content != "" {
							l.Text = row.Content
						}
						taken = append(taken, l)
						queue = slices.Delete(queue, i, i+1)
					}
				}
			case "queue-operation/dequeue":
				dequeued++
			case "queue-operation/popAll":
				// The human took the queue back into the editor.
				queue = slices.DeleteFunc(queue, typed)
			case "user/":
				text := messageText(row.Message.Content)
				if dequeued > 0 && text != "" && take(func(l UnreadLine) bool { return strings.TrimSpace(l.Text) == text }) {
					dequeued--
				}
			case "assistant/":
				if row.IsAPIError || row.Message.Model == "<synthetic>" {
					return
				}
				for ; dequeued > 0; dequeued-- {
					if !take(typed) {
						take(func(UnreadLine) bool { return true })
					}
				}
				taken = nil
			}
		})
		if err != nil {
			return nil, err
		}
	}
	lines := append(taken, queue...)
	slices.SortStableFunc(lines, func(a, b UnreadLine) int { return a.At.Compare(b.At) })
	return lines, nil
}

// messageText is a transcript message's text, given as a string or as blocks.
func messageText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return strings.TrimSpace(text)
	}
	var blocks []struct {
		Text string `json:"text"`
	}
	_ = json.Unmarshal(raw, &blocks)
	var parts []string
	for _, b := range blocks {
		if b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

const agyCutNotice = "\n(agy keeps only the first 8 KiB of a line, so the rest is missing here; ask the human for it.)"

// unreadAntigravity compares agy's prompt history, written as each line is
// submitted, with the conversation's transcript, which a queued line enters
// only when its turn starts, and is read once the model responds. agy's own slash commands never enter it.
func unreadAntigravity(root, id string) ([]UnreadLine, error) {
	var typed []UnreadLine
	err := eachLine(filepath.Join(filepath.Dir(root), "history.jsonl"), func(line []byte) {
		var row struct {
			Display      string `json:"display"`
			Timestamp    int64  `json:"timestamp"`
			Conversation string `json:"conversationId"`
		}
		if bytes.Contains(line, []byte(id)) && json.Unmarshal(line, &row) == nil && row.Conversation == id &&
			strings.TrimSpace(row.Display) != "" && !strings.HasPrefix(row.Display, "/") {
			typed = append(typed, UnreadLine{At: time.UnixMilli(row.Timestamp), Text: row.Display})
		}
	})
	if errors.Is(err, os.ErrNotExist) || err != nil || len(typed) == 0 {
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		return nil, err
	}
	// agy cuts a line's history to 8 KiB, ending it with an ellipsis.
	cut := func(s string) string {
		if len(s) >= 8<<10 {
			return strings.TrimSuffix(s, "…")
		}
		return s
	}
	flat := func(s string) string { return strings.Join(strings.Fields(s), " ") }
	logs := filepath.Join(root, id, ".system_generated", "logs")
	transcript := filepath.Join(logs, "transcript_full.jsonl")
	if _, err := os.Stat(transcript); errors.Is(err, os.ErrNotExist) {
		transcript = filepath.Join(logs, "transcript.jsonl")
	}
	var taken []UnreadLine
	err = eachLine(transcript, func(line []byte) {
		if !bytes.Contains(line, []byte(`"USER_INPUT"`)) && !bytes.Contains(line, []byte(`"PLANNER_RESPONSE"`)) {
			return
		}
		var step struct {
			Type      string    `json:"type"`
			Content   string    `json:"content"`
			CreatedAt time.Time `json:"created_at"`
		}
		if json.Unmarshal(line, &step) != nil {
			return
		}
		if step.Type == "PLANNER_RESPONSE" {
			taken = nil
		}
		if step.Type != "USER_INPUT" {
			return
		}
		content := flat(step.Content)
		// Lines queued together enter as one step. created_at is in whole
		// seconds and can precede the history's stamp by several.
		typed = slices.DeleteFunc(typed, func(l UnreadLine) bool {
			in := !step.CreatedAt.Add(10*time.Second).Before(l.At) && strings.Contains(content, flat(cut(l.Text)))
			if in {
				taken = append(taken, l)
			}
			return in
		})
	})
	lines := append(taken, typed...)
	for i, l := range lines {
		if cut(l.Text) != l.Text {
			lines[i].Text += agyCutNotice
		}
	}
	return lines, err
}

// eachLine calls fn with each complete line of a file, however long.
func eachLine(path string, fn func([]byte)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := r.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		fn(line)
	}
}

// recoverCutAntigravityLine restores the full text of an unread line that agy
// cut at 8 KiB in history.jsonl when the fiber inbox already holds the full
// human/voice record that Shuttle pasted into the worker.
func recoverCutAntigravityLine(env *sysenv.Env, fiber string, l UnreadLine) UnreadLine {
	if !strings.HasSuffix(l.Text, agyCutNotice) {
		return l
	}
	prefix := strings.TrimSuffix(strings.TrimSuffix(l.Text, agyCutNotice), "…")
	if prefix == "" {
		return l
	}
	offered := filepath.Join(mailboxDir(env, "fiber", fiber), "offered")
	files, err := os.ReadDir(offered)
	if err != nil {
		return l
	}
	const maxDelta = 5 * time.Minute
	bestText := ""
	bestDelta := maxDelta + time.Nanosecond
	for _, file := range files {
		if file.IsDir() || !strings.HasSuffix(file.Name(), ".json") {
			continue
		}
		e, err := readFiberMailboxEntry(filepath.Join(offered, file.Name()))
		if err != nil || (e.Disposition != "delivered" && e.Disposition != "unknown") || strings.HasPrefix(e.Request.MessageID, "unread-") {
			continue
		}
		if e.Wishes.Source != "human" && e.Wishes.Source != "voice" {
			continue
		}
		if len(e.Request.Text) <= len(prefix) || !strings.HasPrefix(e.Request.Text, prefix) {
			continue
		}
		delta := time.Unix(0, e.QueuedAt).Sub(l.At)
		if delta < 0 {
			delta = -delta
		}
		if delta <= maxDelta && delta < bestDelta {
			bestDelta, bestText = delta, e.Request.Text
		}
	}
	if bestText != "" {
		l.Text = bestText
	}
	return l
}

// TakeUnreadLines answers the unread lines of a live session that no caller
// has taken for this fiber, and records each as delivered in the fiber's
// inbox, so that it is shown once and never carried to the next worker.
func TakeUnreadLines(env *sysenv.Env, fiber, harnessName, id string) ([]UnreadLine, error) {
	lines, err := UnreadLines(env, harnessName, id)
	if err != nil {
		return nil, err
	}
	var taken []UnreadLine
	for _, l := range lines {
		l = recoverCutAntigravityLine(env, fiber, l)
		created, _, err := BeginRecord(env, fiber, l.ID, "human", l.Text)
		if err != nil {
			return taken, err
		}
		if created {
			taken = append(taken, l)
			if err := SettleRecord(env, fiber, l.ID, "delivered"); err != nil {
				return taken, err
			}
		}
	}
	return taken, nil
}

// carryUnreadLines puts the unread lines of a fiber's ended worker in the
// fiber's inbox for its next one. The line's id makes a repeat a no-op.
func carryUnreadLines(env *sysenv.Env, fiber string, from Address) error {
	lines, err := UnreadLines(env, from.Harness, from.ID)
	errs := []error{err}
	for _, l := range lines {
		l = recoverCutAntigravityLine(env, fiber, l)
		text := boundedInboxText(l.Text)
		if text == "" {
			text = "(The transcript records that a message was queued, but not its text, as for one sent from the Claude app or with an image. If it may matter, ask the human what it said.)"
		}
		errs = append(errs, Enqueue(env, InboxEntry{
			Address: fiber,
			Request: Request{
				MessageID: l.ID,
				From:      fmt.Sprintf("the human, typed to this fiber's previous session %s at %s; it ended without reading this", from.ID, l.At.UTC().Format("2006-01-02 15:04:05 UTC")),
				Text:      text,
			},
			Wishes:  Wishes{Source: "human", Turn: "ask"},
			Derived: true,
		}))
	}
	return errors.Join(errs...)
}
