package shuttlecli

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/messaging"
)

// ----------------------------------------------------------------------------
// `shuttle hook event` — the host-local activity stream
// ----------------------------------------------------------------------------
//
// Appends one JSONL line per harness hook event to the stream the shuttle
// daemon tails (see events.go for the path and the write gate).
// EventStream decodes each line once and feeds pure projections:
//
//   - daemon/lib/shuttle/waiting_tracker.ex — `type`, `sessionId`, `timestamp`,
//     `harness`, `tool`, `id`, `notificationKind` and `backgroundTasks` drive
//     explicit per-session turn state.
//   - daemon/lib/shuttle/session_binding.ex — `sessionId`, `harness`,
//     `receiverPid` and `receiverBirth` identify receiver succession.
//   - daemon/lib/shuttle/sent_files.ex — `tool == "SendUserFile"`, `toolInput.files`,
//     `copies`, `sessionId`, `cwd`, `timestamp`, `tmuxSession`; deduped by path.
//
// Activity also consumes event timestamps, types and machine-prompt flags.
// Origin and terminal names provide context for operators and artifacts.
//
// Recording is silent and never blocks a tool call. The command also offers
// queued peer context on supported Claude and Codex hooks through runEventAndMessageHook.

func (a *app) hookEventCmd() *cobra.Command {
	hookEventCmd := &cobra.Command{
		Use:   "event",
		Short: "Record one harness hook event on the host-local activity stream",
		Long: `Reads any hook payload from stdin and appends one JSON line to the
host-local event stream (SHUTTLE_EVENTS_FILE, else $SHUTTLE_DATA_DIR/events.jsonl,
else ~/.shuttle/events.jsonl). The shuttle daemon tails that stream to rank
in-flight workers by idle time and to render the sent-files trail on each card.

Writes only when the stream's parent directory already exists — the daemon's
state directory is the opt-in. An explicit SHUTTLE_EVENTS_FILE overrides that
and creates the directory; SHUTTLE_EVENTS=off disables recording outright.

The payload's harness field names the harness running the hook; when it is
absent, SHUTTLE_HOOK_HARNESS does (the plugin's event.sh sets it), and
otherwise the transcript path and payload fields decide.

Exits 0 on every path, including malformed input. Supported Claude and Codex hooks
offer queued peer messages as additionalContext; Stop never continues a turn.
Unoffered automatic Claude mail has a durable native-wake fallback.
SHUTTLE_MESSAGES=off disables mailbox registration and delivery.

Inside tmux, Claude and Pi hooks also send terminal program status (OSC 7501).
Direct terminals use the harness's native reporter; Codex hooks never emit status.
SHUTTLE_PROGRAM_STATUS=off (or 0) disables status independently of event recording
and peer messages.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return a.runEventAndMessageHook(a.env.Stdin, a.env.Stdout)
		},
	}
	return hookEventCmd
}

// eventTypes maps harness hook names to the snake_case `type` the Elixir
// readers switch on. An unlisted name records nothing — the stream carries
// activity, not every envelope the harness invents.
var eventTypes = map[string]string{
	"PreToolUse":       "pre_tool_use",
	"PostToolUse":      "post_tool_use",
	"Stop":             "stop",
	"StopFailure":      "stop",
	"SubagentStop":     "subagent_stop",
	"SessionStart":     "session_start",
	"SessionEnd":       "session_end",
	"UserPromptSubmit": "user_prompt_submit",
	"Notification":     "notification",
}

// eventMaxLineBytes bounds one encoded line. Past it, `toolInput` is replaced
// by the file paths it carried plus a `truncated` marker — a Write of a large
// file would otherwise park the whole body in the stream. Readers keep working: WaitingTracker
// never looks at toolInput, and SentFiles needs only `files`, which survives.
const eventMaxLineBytes = 8 << 10

type eventHookInput struct {
	HookEventName  string `json:"hook_event_name"`
	Harness        string `json:"harness"`
	SessionID      string `json:"session_id"`
	CWD            string `json:"cwd"`
	TranscriptPath string `json:"transcript_path"`
	// Set on a Claude subagent's hooks, which carry its parent's session_id.
	AgentID      string `json:"agent_id"`
	ToolName     string `json:"tool_name"`
	Prompt       string `json:"prompt"`
	Model        string `json:"model"`
	NativeSocket string `json:"native_socket"`
	NativePID    int    `json:"native_pid"`
	// Notification's own discriminator: `idle_prompt`, `permission_prompt`,
	// `elicitation_dialog`, … The harness says WHY it is notifying, and only
	// `idle_prompt` means "nobody has typed in a while" rather than "I am
	// blocked on you".
	NotificationType string `json:"notification_type"`
	// Message is notification display text, decoded only for terminal status.
	Message string `json:"message"`
	// Stop's and SubagentStop's own account of what they are leaving running:
	// the harness's whole background-task registry, not only detached Bash. A
	// turn that ends with work outstanding is not idle — it is waiting on
	// itself. Held RAW and counted tolerantly: this is the only
	// shape-constrained field on the payload, and a harness that reshapes it
	// must not take every `stop` line off the stream with it.
	BackgroundTasks json.RawMessage `json:"background_tasks"`
	// Claude's Stop lists the session's own crons apart from its tasks.
	SessionCrons json.RawMessage `json:"session_crons"`
	ToolInput    json.RawMessage `json:"tool_input"`
	ToolResponse json.RawMessage `json:"tool_response"`
}

// eventLine is the wire shape, in wire order. Field set and names are pinned
// by internal/shuttlecli/testdata/events_golden.jsonl, which the Elixir readers parse in
// daemon/test/shuttle/events_parity_test.exs — change either side and that test fails.
type eventLine struct {
	ID            string `json:"id"`
	Timestamp     int64  `json:"timestamp"`
	Type          string `json:"type"`
	SessionID     string `json:"sessionId"`
	CWD           string `json:"cwd"`
	TmuxSession   string `json:"tmuxSession"`
	Harness       string `json:"harness"`
	OriginName    string `json:"originName"`
	ReceiverPID   int    `json:"receiverPid,omitempty"`
	ReceiverBirth string `json:"receiverBirth,omitempty"`
	// Machine marks a prompt the harness injected rather than one a person
	// typed — see machinePrompt. Omitted when false.
	Machine bool `json:"machine,omitempty"`
	// NotificationKind carries the harness's `notification_type` through. The
	// idle timeout and a permission request arrive as the same event `type`,
	// and this is the only thing that tells them apart.
	NotificationKind string `json:"notificationKind,omitempty"`
	// BackgroundTasks is how much work a `stop` or `subagent_stop` left
	// running — see countBackgroundTasks. Omitted when zero.
	BackgroundTasks int `json:"backgroundTasks,omitempty"`
	// SessionCrons is how many timers of its own the session holds at a `stop`.
	// Such a session is at rest, and will start its next turn by itself.
	SessionCrons int             `json:"sessionCrons,omitempty"`
	Tool         string          `json:"tool,omitempty"`
	ToolInput    json.RawMessage `json:"toolInput,omitempty"`
	// Copies names, for each sent file the sender could copy, its copy's
	// basename in the host's copy store (sent_copies.go). Carried by every
	// send: `file_sent` lines and a harness's SendUserFile tool call.
	Copies map[string]string `json:"copies,omitempty"`
}

// machinePromptPrefixes are the wrappers the harness puts around a prompt it
// injects itself: a finished task's notification, another session's message, a
// system notice. Each fires UserPromptSubmit exactly as a person typing does.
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

// machinePrompt reports whether a prompt was injected rather than typed.
//
// This is the ONLY place the question can be answered: the daemon receives an
// event with no prompt text in it, and a daemon that sniffed content to guess
// would be inventing a fact it cannot know. So the writer decides and the
// reader trusts the flag (daemon/lib/shuttle/activity.ex buckets a flagged prompt as
// agent activity instead of as your attention).
func machinePrompt(prompt string) bool {
	trimmed := strings.TrimLeft(prompt, " \t\r\n")
	for _, prefix := range machinePromptPrefixes {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

// countBackgroundTasks counts what a turn is leaving running. The harness has
// already filtered the registry to entries that are running or pending, so the
// length is the answer — including the kinds that are alive by design for the
// session's whole life (an MCP monitor, an in-process teammate). Those ARE
// something the session is waiting on, and the reader's own bound is what keeps
// a long-lived one from silencing a lane; a list of harness-internal type names
// here would drift with every kind Claude Code adds, for no coverage the bound
// does not already give.
//
// TOLERANT BY CONSTRUCTION. Every unexpected shape — an object instead of an
// array, a bare count, an entry that is not an object — yields zero rather than
// an error, because the caller's error path drops the WHOLE LINE. A harness
// that reshapes this key would otherwise take every `stop` off the stream, and
// a stream with no stops reads as a fleet that never finishes a turn.
func countBackgroundTasks(raw json.RawMessage) int {
	if len(bytes.TrimSpace(raw)) == 0 {
		return 0
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		return 0
	}
	return len(entries)
}

// recordEvent appends a decoded event to the activity stream. An unknown event
// name, a disabled stream or an unwritable file records nothing, silently.
func (a *app) recordEvent(input eventHookInput) {
	line, ok := a.renderEvent(input)
	if !ok {
		return
	}
	path, enabled := a.eventsSink()
	if !enabled {
		return
	}
	_ = a.appendEventLine(path, line)
}

// renderEvent builds the newline-terminated JSONL line for an event, or
// ok=false when the event records nothing.
func (a *app) renderEvent(input eventHookInput) (string, bool) {
	eventType, known := eventTypes[input.HookEventName]
	if input.AgentID != "" && input.ToolName == "SendUserFile" && a.messageHookHarness(input) == "claude" {
		eventType = "file_sent"
	}
	if !known {
		return "", false
	}

	sessionID := input.SessionID
	if sessionID == "" {
		sessionID = "unknown"
	}
	timestamp := a.eventNow().UnixMilli()
	origin, err := a.resolveOwnHost("")
	if err != nil {
		origin = ""
	}

	line := eventLine{
		ID:         sessionID + "-" + strconv.FormatInt(timestamp, 10) + "-" + strconv.Itoa(a.eventRand()),
		Timestamp:  timestamp,
		Type:       eventType,
		SessionID:  sessionID,
		CWD:        input.CWD,
		Harness:    a.harnessFor(input.TranscriptPath),
		OriginName: origin,
	}
	if harness.Known(input.Harness) {
		line.Harness = harness.LedgerName(input.Harness)
	}
	line.TmuxSession = a.hookTmuxSession(line.Harness, input.SessionID)
	pid := input.NativePID
	if line.Harness != "pi" {
		pid = a.eventReceiverPID()
	}
	if birth := a.eventProcessBirth(pid); pid > 0 && birth != "" {
		line.ReceiverPID, line.ReceiverBirth = pid, birth
	}
	if eventType == "user_prompt_submit" && machinePrompt(input.Prompt) {
		line.Machine = true
	}
	if eventType == "notification" {
		line.NotificationKind = input.NotificationType
	}
	if eventType == "stop" || eventType == "subagent_stop" {
		line.BackgroundTasks = countBackgroundTasks(input.BackgroundTasks)
		line.SessionCrons = countBackgroundTasks(input.SessionCrons)
	}
	if input.ToolName != "" {
		line.Tool = input.ToolName
		// PreToolUse is the event's one copy of the payload. PostToolUse still
		// carries the tool name (which closes activity spans), but repeating the
		// whole input doubles sensitive paths/content in the shared stream and
		// makes a cross-harness event count look like two tool observations.
		if eventType != "post_tool_use" {
			line.ToolInput = normalizeToolInput(input.ToolInput)
			if input.ToolName == "SendUserFile" {
				line.Copies = a.copyToolFiles(input)
			}
		}
	}

	encoded, err := encodeJSONLine(line)
	if err != nil {
		return "", false
	}
	// An oversized send gives up its copies before its caption; its files are
	// still served from their originals.
	if len(encoded) > eventMaxLineBytes && line.Copies != nil {
		line.Copies = nil
		encoded, err = encodeJSONLine(line)
		if err != nil {
			return "", false
		}
	}
	if len(encoded) > eventMaxLineBytes && line.ToolInput != nil {
		line.ToolInput = trimToolInput(line.ToolInput)
		encoded, err = encodeJSONLine(line)
		if err != nil {
			return "", false
		}
	}
	return encoded, true
}

// encodeJSONLine renders one compact, newline-terminated line with `<>&` left
// alone (Go escapes them by default; jq did not, and both the event stream and
// the commit ledger are read by humans as often as by the daemon).
func encodeJSONLine[T any](v T) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return buf.String(), nil
}

// normalizeToolInput passes `tool_input` through, adding the normalized
// `file_path` key the sent-files reader and the raw-stream reader both expect.
// The precedence — file_path, path, filePath, files[0] — is the one the bash
// hook expressed in jq; it is load-bearing and must not drift.
//
// A payload with no `tool_input` records `null`, matching jq's `.tool_input //
// null`: the field's presence tracks the tool's, not the input's.
func normalizeToolInput(raw json.RawMessage) json.RawMessage {
	if len(bytes.TrimSpace(raw)) == 0 {
		return json.RawMessage("null")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		// Not an object (null, array, scalar) — nothing to normalize against.
		return raw
	}
	fp := extractFilePath(obj)
	if fp == "" {
		return raw
	}
	encoded, _ := json.Marshal(fp)
	obj["file_path"] = encoded
	merged, _ := json.Marshal(obj)
	return merged
}

// extractFilePath resolves the first non-empty string among file_path, path,
// filePath, and files[0]. Empty string means "no usable path".
func extractFilePath(obj map[string]json.RawMessage) string {
	for _, key := range []string{"file_path", "path", "filePath"} {
		var s string
		if err := json.Unmarshal(obj[key], &s); err == nil && s != "" {
			return s
		}
	}
	var files []json.RawMessage
	if err := json.Unmarshal(obj["files"], &files); err == nil && len(files) > 0 {
		var s string
		if err := json.Unmarshal(files[0], &s); err == nil && s != "" {
			return s
		}
	}
	return ""
}

// trimToolInput reduces an oversized tool input to what a reader actually
// consumes — `files` (SentFiles) and the normalized `file_path` — plus
// `truncated: true` so nobody mistakes the remainder for the whole payload.
func trimToolInput(raw json.RawMessage) json.RawMessage {
	trimmed := map[string]json.RawMessage{"truncated": json.RawMessage("true")}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err == nil && obj != nil {
		if v, ok := obj["files"]; ok {
			trimmed["files"] = v
		}
		if v, ok := obj["file_path"]; ok {
			trimmed["file_path"] = v
		}
	}
	out, _ := json.Marshal(trimmed)
	return out
}

// currentTmuxSession names the worker terminal the caller runs inside — the
// carrier of the fiber ULID for dispatched CLI workers. It provides artifact
// and terminal context; turn phases join only by harness session UUID.
func (a *app) currentTmuxSession() string {
	return a.tmuxSessionOf(a.currentSession())
}

// hookTmuxSession is currentTmuxSession for a hook, whose payload names the
// session it fires for. Where the harness exports a session id, the payload's
// session is the one to bind: the exported ids may be a parent harness's.
func (a *app) hookTmuxSession(name, session string) string {
	if _, id := a.harnessSessionFromEnv(); id == "" {
		return a.tmuxSessionOf("", "")
	}
	return a.tmuxSessionOf(harness.Normalize(name), session)
}

// tmuxSessionOf names the terminal of a native session, or of the caller when
// it has none. Native sessions use their current ledger binding, never an
// inherited pane. Without native identity, a pane's live name takes precedence
// over dispatch environment. The environment-only fallback cannot detect
// reassignment.
func (a *app) tmuxSessionOf(harness, id string) string {
	if id != "" {
		host, err := a.resolveOwnHost("")
		if err != nil {
			return ""
		}
		row, err := currentSessionBinding(messaging.Address{Host: host, Harness: harness, ID: id}, a.sessionLedgerRows(id))
		if err != nil || row == nil {
			return ""
		}
		return row.Tmux
	}
	if a.env.Getenv("TMUX") != "" || a.env.Getenv("REX_BLOCK") != "" {
		ref, err := a.currentTerminal()
		if err != nil {
			return ""
		}
		return ref.Name
	}
	return strings.TrimSpace(a.env.Getenv("SHUTTLE_TMUX_SESSION"))
}
