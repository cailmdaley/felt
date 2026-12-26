package shuttlecli

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// The glance test: a headless browser screenshots the first screen of a
// fiber's page at desktop width, and the model host.json's "glance" key names
// reads it with no other context, saying what the page is, where the work
// stands and what it asks of its reader. A worker's own close and ask print
// those answers; nothing is decided on them.

const (
	glanceWidth  = 1440
	glanceHeight = 900
	// glanceTimeout bounds the screenshot and the model together, well inside
	// a harness's default tool timeout.
	glanceTimeout = 90 * time.Second
	glanceMaxText = 1500
)

const glancePrompt = `This is a screenshot of the first screen of a web page, shown to you with no other context. Answer in exactly three lines, one short sentence each:
What it is: <what this page is about>
Where it stands: <the state of the work it describes>
What the reader must do: <what it asks of its reader, or "nothing">`

// glance is one run of the test on a page.
type glance struct {
	Agent string
	Page  string
	// Answer is the model's three lines; Skipped says why there are none.
	Answer  string
	Skipped string
	// sum is the page's content hash, for glanceSeen.
	sum string
}

// glanceAgent is the configured glance model, "" when the glance is off.
func (a *app) glanceAgent() (string, error) { return shuttle.HostGlance(a.env) }

// glanceWorkerPage is the companion page of a worker's own fiber, or "" when
// the glance does not apply: it is off, the caller is not f's worker, the
// daemon is replaying the verb, or there is no page.
func (a *app) glanceWorkerPage(f *felt.Felt) string {
	if a.env.Getenv("SHUTTLE_DAEMON_CALL") != "" || f == nil || f.Path == "" {
		return ""
	}
	if agent, err := a.glanceAgent(); err == nil && agent == "" {
		return ""
	}
	if !a.isOwnFiber(f) && !a.dispatchedHere(f) {
		return ""
	}
	return felt.CompanionPath(filepath.Dir(f.Path))
}

// runGlance runs the test on the page of the fiber with this uid. Every
// failure becomes Skipped: the glance never stands between a worker and its
// verb.
func (a *app) runGlance(uid, page string) glance {
	g := glance{Page: page}
	agent, err := a.glanceAgent()
	if err != nil {
		g.Skipped = err.Error()
		return g
	}
	g.Agent = agent
	data, err := os.ReadFile(page)
	if err != nil {
		g.Skipped = err.Error()
		return g
	}
	sum := sha256.Sum256(data)
	g.sum = hex.EncodeToString(sum[:])
	tmp, err := os.MkdirTemp("", "shuttle-glance-")
	if err != nil {
		g.Skipped = err.Error()
		return g
	}
	defer os.RemoveAll(tmp)
	ctx, cancel := context.WithTimeout(context.Background(), glanceTimeout)
	defer cancel()
	shot, err := a.screenshotFirstScreen(ctx, page, tmp)
	if err != nil {
		g.Skipped = err.Error()
		return g
	}
	answer, err := a.askGlanceModel(ctx, agent, shot, tmp)
	if err != nil {
		g.Skipped = err.Error()
		return g
	}
	g.Answer = answer
	if path, err := a.glanceRecordPath(uid); err == nil && os.MkdirAll(filepath.Dir(path), 0o700) == nil {
		_ = os.WriteFile(path, []byte(g.sum+"\n"), 0o600)
	}
	return g
}

// printGlance writes the result where the worker reads its verb's output.
func (a *app) printGlance(g glance) {
	w := a.env.Stdout
	if g.Answer == "" {
		fmt.Fprintf(w, "glance skipped: %s\n", oneLine(g.Skipped))
		return
	}
	fmt.Fprintf(w, "glance: %s read the first screen of %s (%d×%d) with no other context:\n", g.Agent, filepath.Base(g.Page), glanceWidth, glanceHeight)
	for _, line := range strings.Split(g.Answer, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			fmt.Fprintf(w, "  %s\n", line)
		}
	}
	fmt.Fprintln(w, "  If a line is wrong, the human will misread the page the same way: fix its first screen.")
}

// glanceSeen reports whether the page as it stands now has had its glance.
func (a *app) glanceSeen(f *felt.Felt, page string) bool {
	data, err := os.ReadFile(page)
	if err != nil {
		return false
	}
	path, err := a.glanceRecordPath(f.UID)
	if err != nil {
		return false
	}
	recorded, err := os.ReadFile(path)
	sum := sha256.Sum256(data)
	return err == nil && strings.TrimSpace(string(recorded)) == hex.EncodeToString(sum[:])
}

// glanceRecordPath holds the content hash of the page a fiber's last glance read.
func (a *app) glanceRecordPath(uid string) (string, error) {
	dir, err := shuttle.DataDir(a.env)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "glance", uid), nil
}

// chromeCandidates are tried in order: names on PATH, then macOS app bundles.
// playwrightBrowsers follow them.
var chromeCandidates = []string{
	"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
}

func (a *app) findChrome() (string, error) {
	for _, name := range chromeCandidates {
		if path, err := a.env.LookPath(name); err == nil {
			return path, nil
		}
	}
	for _, path := range a.playwrightBrowsers() {
		if path, err := a.env.LookPath(path); err == nil {
			return path, nil
		}
	}
	return "", errors.New("no Chrome or Chromium found for the screenshot (looked for google-chrome, chromium, the macOS app and Playwright's cache; `npx playwright-core install chromium` installs one)")
}

// playwrightBrowsers lists the Chromium builds in Playwright's cache, its
// headless shells included, the newest revision first.
func (a *app) playwrightBrowsers() []string {
	roots := []string{a.env.Getenv("PLAYWRIGHT_BROWSERS_PATH")}
	if roots[0] == "" {
		home, err := a.env.UserHomeDir()
		if err != nil {
			return nil
		}
		cache := cmp.Or(a.env.Getenv("XDG_CACHE_HOME"), filepath.Join(home, ".cache"))
		roots = []string{filepath.Join(cache, "ms-playwright"), filepath.Join(home, "Library", "Caches", "ms-playwright")}
	}
	var found []string
	for _, root := range roots {
		for _, build := range []string{
			"chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell",
			"chromium_headless_shell-*/chrome-*/headless_shell",
			"chromium-*/chrome-linux*/chrome",
			"chromium-*/chrome-mac*/*.app/Contents/MacOS/*",
		} {
			paths, _ := filepath.Glob(filepath.Join(root, build))
			found = append(found, paths...)
		}
	}
	revision := func(path string) int {
		n, _ := strconv.Atoi(playwrightRevision.FindStringSubmatch(path)[1])
		return n
	}
	slices.SortStableFunc(found, func(x, y string) int { return revision(y) - revision(x) })
	return found
}

var playwrightRevision = regexp.MustCompile(`chromium(?:_headless_shell)?-(\d*)`)

// chromeSandboxBlocked reports whether this Linux refuses the user namespaces
// Chrome's sandbox needs, as bin/shared-browser decides it. The page shown is a
// worker's own, from this host's store.
func chromeSandboxBlocked() bool {
	for path, blocked := range map[string]string{
		"/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1",
		"/proc/sys/kernel/unprivileged_userns_clone":             "0",
	} {
		if data, err := os.ReadFile(path); err == nil && strings.TrimSpace(string(data)) == blocked {
			return true
		}
	}
	return false
}

// headlessChrome is Chrome with a window of this size and a profile of its own
// under tmp, told what to do by args.
func (a *app) headlessChrome(ctx context.Context, tmp string, width, height int, args ...string) (*exec.Cmd, error) {
	chrome, err := a.findChrome()
	if err != nil {
		return nil, err
	}
	flags := []string{
		"--headless", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
		"--user-data-dir=" + filepath.Join(tmp, "profile"),
		fmt.Sprintf("--window-size=%d,%d", width, height),
	}
	if chromeSandboxBlocked() {
		flags = append(flags, "--no-sandbox")
	}
	return a.env.CommandContext(ctx, chrome, append(flags, args...)...), nil
}

// screenshotFirstScreen renders page at desktop width in headless Chrome and
// returns the PNG's path.
func (a *app) screenshotFirstScreen(ctx context.Context, page, tmp string) (string, error) {
	abs, err := filepath.Abs(page)
	if err != nil {
		return "", err
	}
	shot := filepath.Join(tmp, "first-screen.png")
	cmd, err := a.headlessChrome(ctx, tmp, glanceWidth, glanceHeight, "--virtual-time-budget=3000", "--screenshot="+shot, (&url.URL{Scheme: "file", Path: abs}).String())
	if err != nil {
		return "", err
	}
	out, runErr := cmd.CombinedOutput()
	if info, err := os.Stat(shot); err == nil && info.Size() > 0 {
		return shot, nil
	}
	return "", fmt.Errorf("headless Chrome made no screenshot: %s", failureLine(runErr, out))
}

// askGlanceModel shows the screenshot to agentID's model in one print-mode
// call of its CLI, with tools, hooks and session state off, and returns the
// answer. The CLI may still load its user-level instructions file.
func (a *app) askGlanceModel(ctx context.Context, agentID, shot, tmp string) (string, error) {
	registry, err := shuttle.LoadAgentRegistry(a.env)
	if err != nil {
		return "", err
	}
	rec, _, err := registry.Resolve(agentID, shuttle.Axes{})
	if err != nil {
		return "", fmt.Errorf("glance agent: %w", err)
	}

	var cmd *exec.Cmd
	var stdin []byte
	answerFile := ""
	switch rec.CLI {
	case "claude":
		png, err := os.ReadFile(shot)
		if err != nil {
			return "", err
		}
		stdin, err = claudeImageMessage(png, glancePrompt)
		if err != nil {
			return "", err
		}
		args := []string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
			"--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--tools", "",
			"--settings", `{"disableAllHooks":true}`}
		if rec.Model != "" {
			args = append(args, "--model", rec.Model)
		}
		cmd = a.env.CommandContext(ctx, "claude", args...)
	case "codex":
		answerFile = filepath.Join(tmp, "answer.txt")
		args := []string{"exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", tmp,
			"-c", "features.hooks=false", "-c", "features.plugin_hooks=false",
			"-i", shot, "-o", answerFile}
		if rec.Model != "" {
			args = append(args, "-m", rec.Model)
		}
		cmd = a.env.CommandContext(ctx, "codex", append(args, "--", glancePrompt)...)
	case "pi":
		args := []string{"-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills",
			"--no-context-files", "--no-prompt-templates"}
		if rec.Provider != "" {
			args = append(args, "--provider", rec.Provider)
		}
		if rec.Model != "" {
			args = append(args, "--model", rec.Model)
		}
		cmd = a.env.CommandContext(ctx, "pi", append(args, "@"+shot, glancePrompt)...)
	default:
		return "", fmt.Errorf("glance agent %s runs on %q, which the glance cannot drive; name a claude, codex or pi agent (shuttle host glance <agent>)", rec.ID, rec.CLI)
	}
	cmd.Dir = tmp
	cmd.Env = glanceChildEnv(a.env.Environ(), rec.Env)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("%s did not answer within %s", rec.ID, glanceTimeout)
		}
		return "", fmt.Errorf("%s failed: %s", rec.ID, failureLine(err, stderr.Bytes()))
	}
	answer := stdout.String()
	switch {
	case rec.CLI == "claude":
		answer, err = claudeResult(stdout.Bytes())
		if err != nil {
			return "", fmt.Errorf("%s: %w", rec.ID, err)
		}
	case answerFile != "":
		data, err := os.ReadFile(answerFile)
		if err != nil {
			return "", fmt.Errorf("%s wrote no answer: %w", rec.ID, err)
		}
		answer = string(data)
	}
	answer = strings.TrimSpace(answer)
	if answer == "" {
		return "", fmt.Errorf("%s gave an empty answer", rec.ID)
	}
	if len(answer) > glanceMaxText {
		answer = answer[:glanceMaxText] + "…"
	}
	return answer, nil
}

// glanceChildEnv is the caller's environment without the variables that tie a
// process to this worker, its terminal or its harness session, so the model's
// CLI runs as nobody's worker, plus the agent record's own variables.
func glanceChildEnv(environ []string, overlay shuttle.AgentEnv) []string {
	out := make([]string, 0, len(environ)+len(overlay))
	for _, kv := range environ {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "SHUTTLE_") || strings.HasPrefix(name, "TMUX") || strings.HasPrefix(name, "REX_") || name == "CLAUDECODE" {
			continue
		}
		if slices.ContainsFunc(harnessSessionEnv, func(e struct{ key, harness string }) bool { return e.key == name }) {
			continue
		}
		if _, overridden := overlay[name]; overridden {
			continue
		}
		out = append(out, kv)
	}
	for name, value := range overlay {
		out = append(out, name+"="+value)
	}
	return out
}

// claudeImageMessage is one stream-json user message carrying the PNG and the prompt.
func claudeImageMessage(png []byte, prompt string) ([]byte, error) {
	message := map[string]any{
		"type": "user",
		"message": map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "image", "source": map[string]any{
					"type": "base64", "media_type": "image/png", "data": base64.StdEncoding.EncodeToString(png)}},
				map[string]any{"type": "text", "text": prompt},
			},
		},
	}
	data, err := json.Marshal(message)
	return append(data, '\n'), err
}

// claudeResult is the text of the result line in claude's stream-json output.
func claudeResult(stream []byte) (string, error) {
	dec := json.NewDecoder(bytes.NewReader(stream))
	for {
		var line struct {
			Type    string `json:"type"`
			Result  string `json:"result"`
			IsError bool   `json:"is_error"`
		}
		if err := dec.Decode(&line); err != nil {
			if errors.Is(err, io.EOF) {
				return "", errors.New("no result in its output")
			}
			return "", fmt.Errorf("reading its output: %w", err)
		}
		if line.Type != "result" {
			continue
		}
		if line.IsError {
			return "", fmt.Errorf("error: %s", oneLine(line.Result))
		}
		return line.Result, nil
	}
}

// failureLine is the last line a failed command printed, where CLIs put the
// error, else the error itself.
func failureLine(err error, out []byte) string {
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	text := strings.TrimSpace(lines[len(lines)-1])
	if text == "" && err != nil {
		text = err.Error()
	}
	return oneLine(text)
}

func oneLine(text string) string {
	return clip(strings.Join(strings.Fields(text), " "), 240)
}
