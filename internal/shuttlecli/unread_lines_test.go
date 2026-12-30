package shuttlecli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/sysenv"
)

func writeJSONLines(t *testing.T, path string, rows ...map[string]any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, row := range rows {
		line, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(append(line, '\n'))
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
}

func queueRow(operation, content string) map[string]any {
	row := map[string]any{"type": "queue-operation", "operation": operation, "timestamp": time.Now().UTC().Format(time.RFC3339Nano)}
	if content != "" {
		row["content"] = content
	}
	return row
}

// carried is what the fiber's inbox holds after its worker's session ends.
func carried(t *testing.T, env *sysenv.Env, dir, harness, id string) []string {
	t.Helper()
	address := fmt.Sprintf("shuttle://host/%s/%s", harness, id)
	for _, args := range [][]string{{"w:" + id, address}, {"", "-"}, {"w:" + id, address}, {"", "-"}} {
		if out, err := runIn(t, env, dir, append([]string{"context-mailbox", "receiver", "fiber:x"}, args...)...); err != nil {
			t.Fatalf("receiver: %v\n%s", err, out)
		}
	}
	entries, err := messaging.PendingEntries(env, "fiber:x")
	if err != nil {
		t.Fatal(err)
	}
	texts := []string{}
	for _, e := range entries {
		texts = append(texts, e.Text)
	}
	return texts
}

func TestUnreadLinesCarriedWhenAWorkerEnds(t *testing.T) {
	t.Parallel()
	user := func(content any) map[string]any {
		return map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": content}}
	}
	reply := map[string]any{"type": "assistant", "message": map[string]any{"role": "assistant"}}
	old := queueRow("enqueue", "last month's line")
	old["timestamp"] = time.Now().Add(-30 * 24 * time.Hour).UTC().Format(time.RFC3339Nano)
	notice := "<task-notification>done</task-notification>"
	for name, c := range map[string]struct {
		rows []map[string]any
		want []string
	}{
		"queued at the end":            {[]map[string]any{reply, queueRow("enqueue", "why?")}, []string{"why?"}},
		"said twice, read once":        {[]map[string]any{queueRow("enqueue", "yes"), queueRow("remove", "yes"), reply, queueRow("enqueue", "yes")}, []string{"yes"}},
		"absorbed as the session ends": {[]map[string]any{reply, queueRow("enqueue", "why?"), queueRow("remove", "why?"), queueRow("enqueue", notice)}, []string{"why?"}},
		"dequeued after a notice":      {[]map[string]any{queueRow("enqueue", notice), queueRow("enqueue", "hi"), queueRow("dequeue", ""), user([]any{map[string]any{"type": "text", "text": "hi"}}), reply}, nil},
		"a command read as a wrapper":  {[]map[string]any{queueRow("enqueue", notice), queueRow("enqueue", "/goal x"), queueRow("dequeue", ""), user("<command-name>/goal</command-name>"), reply}, nil},
		"taken back into the editor":   {[]map[string]any{queueRow("enqueue", "draft"), queueRow("popAll", "draft")}, nil},
		"past the inbox's retention":   {[]map[string]any{old}, nil},
		"queued without its text":      {[]map[string]any{queueRow("enqueue", "")}, []string{"(The transcript records that a message was queued, but not its text, as for one sent from the Claude app or with an image. If it may matter, ask the human what it said.)"}},
		"queued without text, absorbed and answered": {[]map[string]any{queueRow("enqueue", ""), queueRow("remove", "sent from app"), reply}, nil},
		"queued without text, absorbed as session ends": {[]map[string]any{reply, queueRow("enqueue", ""), queueRow("remove", "sent from app")}, []string{"sent from app"}},
		"only machine lines":           {[]map[string]any{queueRow("enqueue", notice), queueRow("enqueue", "[from shuttle]\nx")}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			env.Set("SHUTTLE_HOST", "host")
			root := t.TempDir()
			env.Set("SHUTTLE_CLAUDE_PROJECTS_DIR", root)
			dir, _ := newStore(t)
			writeJSONLines(t, filepath.Join(root, "-work", "s1.jsonl"), c.rows...)
			if got := carried(t, env, dir, "claude", "s1"); strings.Join(got, "|") != strings.Join(c.want, "|") {
				t.Fatalf("carried %q, want %q", got, c.want)
			}
		})
	}
	t.Run("antigravity", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		env.Set("SHUTTLE_HOST", "host")
		root := t.TempDir()
		env.Set("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", filepath.Join(root, "brain"))
		dir, _ := newStore(t)
		now := time.Now()
		long := strings.Repeat("a pasted log ", 1000)
		typed := func(at time.Time, conversation, text string) map[string]any {
			return map[string]any{"display": text, "timestamp": at.UnixMilli(), "conversationId": conversation}
		}
		writeJSONLines(t, filepath.Join(root, "history.jsonl"),
			typed(now.Add(-time.Hour), "s1", "yes"), typed(now.Add(-time.Hour), "s1", long[:8<<10-3]+"…"), typed(now, "s1", "/usage"), typed(now, "s2", "elsewhere"),
			typed(now, "s1", "[from shuttle]\nx"), typed(now, "s1", "yes"))
		writeJSONLines(t, filepath.Join(root, "brain", "s1", ".system_generated", "logs", "transcript_full.jsonl"),
			map[string]any{"type": "USER_INPUT", "created_at": now.Add(-time.Hour).UTC().Format(time.RFC3339), "content": "<USER_REQUEST>\nyes\n" + long + "\n</USER_REQUEST>"},
			map[string]any{"type": "PLANNER_RESPONSE", "created_at": now.Add(-time.Hour).UTC().Format(time.RFC3339)})
		if got := carried(t, env, dir, "antigravity", "s1"); strings.Join(got, "|") != "yes" {
			t.Fatalf("carried %q", got)
		}
	})

	t.Run("antigravity >12 KB cut line restored from offered record", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		env.Set("SHUTTLE_HOST", "host")
		root := t.TempDir()
		env.Set("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", filepath.Join(root, "brain"))
		dir, st := newStore(t)
		seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
		f := mustRead(t, st, "work")
		key := messaging.FiberKey(f.UID)
		now := time.Now()
		// >12 KB dictated human message with distinct head and tail past 8 KiB.
		large := "HEAD-12KB: " + strings.Repeat("dictated feedback paragraph. ", 450) + "TAIL-12KB-MARKER"
		if len(large) <= 12<<10 {
			t.Fatalf("test message too short: %d", len(large))
		}
		// Record it in the fiber inbox's offered/ as Delivery.human does on paste.
		if created, _, err := messaging.BeginRecord(env, key, "cmsg-large-1", "human", large); err != nil || !created {
			t.Fatalf("BeginRecord: %v %v", created, err)
		}
		if err := messaging.SettleRecord(env, key, "cmsg-large-1", "delivered"); err != nil {
			t.Fatal(err)
		}
		// agy truncates history.jsonl display to 8 KiB ending in UTF-8 ellipsis.
		cutDisplay := large[:8<<10-3] + "…"
		writeJSONLines(t, filepath.Join(root, "history.jsonl"),
			map[string]any{"display": cutDisplay, "timestamp": now.UnixMilli(), "conversationId": "agy-s1"})
		writeJSONLines(t, filepath.Join(root, "brain", "agy-s1", ".system_generated", "logs", "transcript_full.jsonl"),
			map[string]any{"type": "USER_INPUT", "created_at": now.Add(-time.Minute).UTC().Format(time.RFC3339), "content": "<USER_REQUEST>\nYou are a Shuttle worker.\n</USER_REQUEST>"})

		// 1) TakeUnreadLines (used by shuttle close refusal) restores the full >12 KB text.
		taken, err := messaging.TakeUnreadLines(env, key, "antigravity", "agy-s1")
		if err != nil || len(taken) != 1 {
			t.Fatalf("TakeUnreadLines: %+v %v", taken, err)
		}
		if taken[0].Text != large {
			t.Fatalf("TakeUnreadLines lost tail: len=%d want=%d hasTail=%v", len(taken[0].Text), len(large), strings.Contains(taken[0].Text, "TAIL-12KB-MARKER"))
		}

		// 2) Receiver transition (handoff/exit) on a second fiber carries the full >12 KB text.
		key2 := "fiber:carry-large"
		if created, _, err := messaging.BeginRecord(env, key2, "cmsg-large-2", "human", large); err != nil || !created {
			t.Fatalf("BeginRecord 2: %v %v", created, err)
		}
		if err := messaging.SettleRecord(env, key2, "cmsg-large-2", "delivered"); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{{"w:agy-s1", "shuttle://host/antigravity/agy-s1"}, {"", "-"}} {
			if out, err := runIn(t, env, dir, append([]string{"context-mailbox", "receiver", key2}, args...)...); err != nil {
				t.Fatalf("receiver: %v\n%s", err, out)
			}
		}
		entries, err := messaging.PendingEntries(env, key2)
		if err != nil || len(entries) != 1 || entries[0].Text != large {
			t.Fatalf("carried pending entry = %+v %v", entries, err)
		}
	})
}

// A worker leaving its own fiber with a line unread is shown it and stays;
// the same command then leaves, and the line is not carried as well.
func TestUnreadLineHoldsCloseAndRestOnce(t *testing.T) {
	t.Parallel()
	for _, verb := range []string{"close", "rest"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			env.Set("SHUTTLE_HOST", "host")
			root := t.TempDir()
			env.Set("SHUTTLE_CLAUDE_PROJECTS_DIR", root)
			dir, st := newStore(t)
			seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
			f := mustRead(t, st, "work")
			env.Set("CLAUDE_CODE_SESSION_ID", "s1")
			writeMessageIdentityLedger(t, env, []SessionProvenance{{Kind: "dispatch", Host: "host", Harness: "claude-code", Session: "s1", Fiber: f.ID, UID: f.UID, FiberPath: f.Path, At: 1}})
			writeJSONLines(t, filepath.Join(root, "-work", "s1.jsonl"), queueRow("enqueue", "wait, one more thing"))
			args := []string{verb}
			if verb == "rest" {
				args = append(args, "--local")
			}
			out, err := runIn(t, env, dir, args...)
			if err == nil || !strings.Contains(err.Error(), "wait, one more thing") {
				t.Fatalf("want the line, got %v\n%s", err, out)
			}
			if got := mustRead(t, st, "work"); got.Status != felt.StatusActive {
				t.Fatalf("held %s left status %s", verb, got.Status)
			}
			if out, err := runIn(t, env, dir, args...); err != nil {
				t.Fatalf("second %s: %v\n%s", verb, err, out)
			}
			key := messaging.FiberKey(f.UID)
			for _, args := range [][]string{{"w:s1", "shuttle://host/claude/s1"}, {"", "-"}} {
				if out, err := runIn(t, env, dir, append([]string{"context-mailbox", "receiver", key}, args...)...); err != nil {
					t.Fatalf("receiver: %v\n%s", err, out)
				}
			}
			if entries, err := messaging.PendingEntries(env, key); err != nil || len(entries) != 0 {
				t.Fatalf("a line already shown was carried: %+v %v", entries, err)
			}
		})
	}
}
