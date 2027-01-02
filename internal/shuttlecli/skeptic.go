package shuttlecli

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/quota"
	"github.com/cailmdaley/felt/internal/shuttle"
)

const (
	skepticDefaultTimeout = 95 * time.Second
	skepticQuotaTimeout   = 12 * time.Second
	skepticSafeMinPercent = 20.0
	skepticMaxHTMLBytes   = 8 << 20
	skepticMaxBodyChars   = 6000
	skepticMaxPageChars   = 12000
	skepticMaxHoles       = 3
	skepticMaxHoleChars   = 400
	skepticMaxAltChars    = 520
)

const skepticJSONSchema = `{"type":"object","properties":{"verdict":{"type":"string","enum":["solid","caveat","recheck"]},"holes":{"type":"array","items":{"type":"string"},"maxItems":3},"alternative":{"type":"string"}},"required":["verdict","holes","alternative"]}`

const skepticPromptHeader = `You are a hostile, independent cold-read skeptic auditing one work item. You have no loyalty to the author and no prior context beyond the dossier below.

Hunt for epistemic cracks: unverified jumps, missing control or subset checks, post-hoc adjustments after a failure, conflated causes, silent assumptions, or conclusions stronger than the numbers support.

Return ONLY valid JSON with these exact keys (no markdown fences, no commentary):
{
  "verdict": "solid" | "caveat" | "recheck",
  "holes": ["up to 3 sharp, concrete, one-sentence challenges naming the exact assumption, subset, or missing test"],
  "alternative": "one concrete sentence naming the strongest alternative explanation or next falsifier"
}

Verdict rules:
- "solid": claims match the evidence shown, controls hold, and no obvious confound or leap remains (holes may list 0-1 minor caveat).
- "caveat": conclusion probably holds, but rests on an unverified assumption, narrower subset, or arguable methodological choice the reader must notice.
- "recheck": material gap, self-contradiction, post-hoc change after failure, or missing control that could overturn the headline claim.

--- DOSSIER ---
`

// skepticResult is the structured output of `shuttle skeptic <fiber> --json`
// and the shape cached under ~/.shuttle/skeptic/<uid>.json.
type skepticResult struct {
	Fiber       string   `json:"fiber"`
	UID         string   `json:"uid"`
	Verdict     string   `json:"verdict"`
	Holes       []string `json:"holes"`
	Alternative string   `json:"alternative"`
	Challenger  string   `json:"challenger"`
	ContentHash string   `json:"content_hash"`
	At          int64    `json:"at"`
	Cached      bool     `json:"cached"`
}

type skepticParsed struct {
	Verdict     string   `json:"verdict"`
	Holes       []string `json:"holes"`
	Alternative string   `json:"alternative"`
}

func (a *app) skepticCmd() *cobra.Command {
	var agentFlag string
	var force bool
	var noRecord bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "skeptic <fiber>",
		Short: "Run an on-demand cross-family cold-read critique of a fiber",
		Long: `Run a fresh-context, tool-less model cold read of a fiber's outcome,
body, tried/asks lines, and tapestry page to surface unverified jumps,
hidden assumptions, and the strongest alternative explanation.

Unless --agent is given, Shuttle picks an installed agent from the opposite
model family with healthy subscription headroom so a low-quota family is not
drained. Results are cached by content hash under ~/.shuttle/skeptic/<uid>.json
and persisted as a non-blocking "skeptic" record on the family board unless
--no-record is passed.`,
		Example: `  shuttle skeptic my-analysis
  shuttle skeptic my-analysis --force --json
  shuttle skeptic my-analysis --agent agy-neon --no-record`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			res, err := a.runSkeptic(cmd.Context(), args[0], skepticOptions{
				Agent:    strings.TrimSpace(agentFlag),
				Force:    force,
				NoRecord: noRecord,
				Timeout:  timeout,
			})
			if err != nil {
				return err
			}
			if a.json {
				return a.outputJSON(res)
			}
			a.printSkepticResult(res)
			return nil
		},
	}
	cmd.Flags().StringVar(&agentFlag, "agent", "", "Override the challenger agent id (default: auto cross-family with headroom)")
	cmd.Flags().BoolVar(&force, "force", false, "Ignore cached verdict for this content hash and re-run")
	cmd.Flags().BoolVar(&noRecord, "no-record", false, "Print the verdict without appending a board record or updating cache")
	cmd.Flags().DurationVar(&timeout, "timeout", skepticDefaultTimeout, "Maximum time for the cold-read model call")
	return cmd
}

type skepticOptions struct {
	Agent    string
	Force    bool
	NoRecord bool
	Timeout  time.Duration
}

func (a *app) runSkeptic(ctx context.Context, query string, opts skepticOptions) (skepticResult, error) {
	if opts.Timeout <= 0 {
		opts.Timeout = skepticDefaultTimeout
	}
	fiber, err := a.resolveOwnedFiber(query)
	if err != nil {
		return skepticResult{}, err
	}
	dossier, contentHash := a.buildSkepticDossier(fiber)

	if !opts.Force && !opts.NoRecord {
		if cached, ok := a.loadSkepticCache(fiber.UID, contentHash); ok {
			if opts.Agent == "" || strings.EqualFold(cached.Challenger, opts.Agent) {
				cached.Fiber = fiber.ID
				cached.UID = fiber.UID
				cached.Cached = true
				return cached, nil
			}
		}
	}

	runCtx, cancel := context.WithTimeout(ctx, opts.Timeout)
	defer cancel()

	candidates, err := a.rankSkepticAgents(runCtx, fiber.Felt, opts.Agent)
	if err != nil {
		return skepticResult{}, err
	}

	var rec shuttle.AgentRecord
	var parsed skepticParsed
	var failures []string
	for _, cand := range candidates {
		remaining := opts.Timeout
		if deadline, ok := runCtx.Deadline(); ok {
			remaining = time.Until(deadline)
		}
		if remaining <= 0 || runCtx.Err() != nil {
			failures = append(failures, fmt.Sprintf("skeptic budget (%s) exhausted before trying %s", opts.Timeout, cand.ID))
			break
		}
		p, runErr := a.invokeSkepticModel(runCtx, cand, skepticPromptHeader+dossier, remaining)
		if runErr == nil {
			rec, parsed, failures = cand, p, nil
			break
		}
		failures = append(failures, runErr.Error())
		if opts.Agent != "" || runCtx.Err() != nil {
			break
		}
	}
	if len(failures) > 0 {
		return skepticResult{}, errors.New(strings.Join(failures, "; "))
	}

	res := skepticResult{
		Fiber:       fiber.ID,
		UID:         fiber.UID,
		Verdict:     parsed.Verdict,
		Holes:       parsed.Holes,
		Alternative: parsed.Alternative,
		Challenger:  rec.ID,
		ContentHash: contentHash,
		At:          a.eventNow().UnixMilli(),
		Cached:      false,
	}

	if !opts.NoRecord {
		record := boardRecord{
			Kind:    "skeptic",
			Fiber:   fiber.UID,
			By:      &boardParty{Label: rec.ID},
			Verdict: res.Verdict,
			Text:    skepticSummaryText(res),
			Skeptic: &boardSkeptic{
				Verdict:     res.Verdict,
				Holes:       res.Holes,
				Alternative: res.Alternative,
				Challenger:  res.Challenger,
				ContentHash: res.ContentHash,
			},
		}
		if err := a.appendBoard(record); err != nil && !a.json {
			fmt.Fprintf(a.env.Stderr, "warning: could not record skeptic verdict on board: %v\n", err)
		}
		_ = a.saveSkepticCache(fiber.UID, res)
	}
	return res, nil
}

// buildSkepticDossier assembles the bounded plain-text evidence packet for a
// fiber and returns it alongside its SHA-256 hex digest.
func (a *app) buildSkepticDossier(fiber ownedFiber) (string, string) {
	var b strings.Builder
	f := fiber.Felt
	fmt.Fprintf(&b, "Fiber: %s\n", f.ID)
	if f.Name != "" {
		fmt.Fprintf(&b, "Title: %s\n", f.Name)
	}
	if f.Status != "" {
		fmt.Fprintf(&b, "Status: %s\n", f.Status)
	}
	if f.Role != "" {
		fmt.Fprintf(&b, "Role: %s\n", f.Role)
	}
	if block, ok, err := shuttle.BlockOf(f); err == nil && ok {
		if author := cmp.Or(strings.TrimSpace(block.Ran), strings.TrimSpace(block.Agent)); author != "" {
			fmt.Fprintf(&b, "Author agent: %s\n", author)
		}
		if block.Ask != nil && strings.TrimSpace(block.Ask.Text) != "" {
			fmt.Fprintf(&b, "Outstanding ask: %s\n", strings.TrimSpace(block.Ask.Text))
		}
	}
	if strings.TrimSpace(f.Outcome) != "" {
		fmt.Fprintf(&b, "\n## Outcome\n%s\n", strings.TrimSpace(f.Outcome))
	}
	if tried := f.Tried(); len(tried) > 0 {
		b.WriteString("\n## Tried\n")
		for _, item := range tried {
			fmt.Fprintf(&b, "- [%s] Q: %s | What: %s", item.Answered, item.Question, item.What)
			if item.How != "" {
				fmt.Fprintf(&b, " | Result: %s", item.How)
			}
			b.WriteByte('\n')
		}
	}
	if asks := f.Asks(); len(asks) > 0 {
		b.WriteString("\n## Open Asks\n")
		for _, q := range asks {
			fmt.Fprintf(&b, "- %s\n", q)
		}
	}
	body := strings.TrimSpace(f.Body)
	if body == "" && fiber.Path != "" {
		if raw, err := os.ReadFile(fiber.Path); err == nil {
			if full, parseErr := felt.Parse(f.ID, raw); parseErr == nil {
				body = strings.TrimSpace(full.Body)
			}
		}
	}
	if body != "" {
		fmt.Fprintf(&b, "\n## Fiber Body\n%s\n", trimDossierText(body, skepticMaxBodyChars))
	}
	if pageText := readTapestryText(fiber); pageText != "" {
		fmt.Fprintf(&b, "\n## Tapestry Page Text\n%s\n", trimDossierText(pageText, skepticMaxPageChars))
	}
	dossier := b.String()
	sum := sha256.Sum256([]byte(dossier))
	return dossier, hex.EncodeToString(sum[:])
}

func readTapestryText(fiber ownedFiber) string {
	if fiber.Path == "" {
		return ""
	}
	pagePath := felt.CompanionPath(filepath.Dir(fiber.Path))
	if pagePath == "" {
		return ""
	}
	fh, err := os.Open(pagePath)
	if err != nil {
		return ""
	}
	defer fh.Close()
	raw, err := io.ReadAll(io.LimitReader(fh, skepticMaxHTMLBytes))
	if err != nil || len(raw) == 0 {
		return ""
	}
	return stripHTMLToText(string(raw))
}

var (
	reHTMLDropBlocks = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>|<style\b[^>]*>.*?</style>|<svg\b[^>]*>.*?</svg>|<noscript\b[^>]*>.*?</noscript>|<!--.*?-->`)
	reHTMLBlockEnd   = regexp.MustCompile(`(?i)</?(?:p|div|h[1-6]|li|tr|section|article|header|footer|br|hr|blockquote|pre|dt|dd)\b[^>]*>`)
	reHTMLCellEnd    = regexp.MustCompile(`(?i)</t[dh]\b[^>]*>`)
	reHTMLAnyTag     = regexp.MustCompile(`<[^>]+>`)
	reMultiSpaces    = regexp.MustCompile(`[ \t\r\f\v]+`)
	reMultiNewlines  = regexp.MustCompile(`\n{3,}`)
)

// stripHTMLToText removes scripts, styles, inline SVGs, and tags from an HTML
// companion page, leaving readable prose and numeric tables.
func stripHTMLToText(src string) string {
	s := reHTMLDropBlocks.ReplaceAllString(src, " ")
	s = reHTMLCellEnd.ReplaceAllString(s, " | ")
	s = reHTMLBlockEnd.ReplaceAllString(s, "\n")
	s = reHTMLAnyTag.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(reMultiSpaces.ReplaceAllString(line, " "))
		if line != "" {
			out = append(out, line)
		}
	}
	return strings.TrimSpace(reMultiNewlines.ReplaceAllString(strings.Join(out, "\n"), "\n\n"))
}

// trimDossierText keeps both the opening claim and the closing findings/caveats
// when a section exceeds maxChars.
func trimDossierText(s string, maxChars int) string {
	if len(s) <= maxChars {
		return s
	}
	head := maxChars * 2 / 3
	tail := maxChars - head - 32
	if tail < 0 {
		tail = 0
	}
	return strings.TrimSpace(s[:head]) + "\n\n[... truncated ...]\n\n" + strings.TrimSpace(s[len(s)-tail:])
}

// chooseSkepticAgent picks the top challenger model: explicit --agent when given,
// else an installed opposite-family agent with healthy subscription headroom.
func (a *app) chooseSkepticAgent(ctx context.Context, f *felt.Felt, override string) (shuttle.AgentRecord, error) {
	ranked, err := a.rankSkepticAgents(ctx, f, override)
	if err != nil {
		return shuttle.AgentRecord{}, err
	}
	return ranked[0], nil
}

// rankSkepticAgents returns installed challenger candidates ordered best-first,
// preferring measured authenticated opposite-family agents with healthy quota.
func (a *app) rankSkepticAgents(ctx context.Context, f *felt.Felt, override string) ([]shuttle.AgentRecord, error) {
	reg, err := shuttle.LoadAgentRegistry(a.env)
	if err != nil {
		return nil, fmt.Errorf("loading agent registry: %w", err)
	}
	if override != "" {
		rec, _, err := reg.Resolve(override, shuttle.Axes{})
		if err != nil {
			return nil, fmt.Errorf("skeptic agent: %w", err)
		}
		if !skepticCLISupported(rec.CLI) {
			return nil, fmt.Errorf("skeptic agent %s uses unsupported cli %q", rec.ID, rec.CLI)
		}
		bin := skepticBinary(a.env, rec)
		if _, err := a.env.LookPath(bin); err != nil {
			return nil, fmt.Errorf("skeptic agent %s binary %q not found on PATH", rec.ID, bin)
		}
		return []shuttle.AgentRecord{rec}, nil
	}

	authorFamily := inferAuthorFamily(reg, f)
	var report *quota.Report
	if a.env.Getenv("SHUTTLE_SKEPTIC_NO_QUOTA") == "" {
		qCtx, cancel := context.WithTimeout(ctx, skepticQuotaTimeout)
		report = a.collectQuota(qCtx, false)
		cancel()
	}

	type candidate struct {
		rec         shuttle.AgentRecord
		crossFamily bool
		measured    bool
		tier        int
		costRank    int
		pace        float64
		minRem      float64
	}
	now := a.eventNow()
	var candidates []candidate
	var skippedLow []string
	for _, rec := range reg.Records() {
		if rec.IsAlias() || !skepticCLISupported(rec.CLI) {
			continue
		}
		if _, err := a.env.LookPath(skepticBinary(a.env, rec)); err != nil {
			continue
		}
		if !skepticProviderAvailable(report, rec) {
			continue
		}
		hr := report.Headroom(rec.CLI, rec.Provider, rec.Model, now)
		if hr.UsedUp {
			skippedLow = append(skippedLow, rec.ID)
			continue
		}
		minRem, hasMin := skepticMinRemaining(report, rec, now)
		if !hasMin {
			minRem = 50
		}
		family := skepticModelFamily(rec.CLI, rec.Model)
		cross := authorFamily != "" && family != authorFamily
		safe := minRem >= skepticSafeMinPercent
		tier := 3
		switch {
		case cross && safe:
			tier = 0
		case !cross && safe:
			tier = 1
		case cross:
			tier = 2
		}
		candidates = append(candidates, candidate{
			rec:         rec,
			crossFamily: cross,
			measured:    hasMin,
			tier:        tier,
			costRank:    skepticCostRank(rec.CostClass),
			pace:        hr.Pace,
			minRem:      minRem,
		})
	}
	if len(candidates) == 0 {
		if len(skippedLow) > 0 {
			return nil, fmt.Errorf("no skeptic agent has safe headroom (skipped low quota: %s; pass --agent <id> to override)", strings.Join(skippedLow, ", "))
		}
		return nil, errors.New("no installed, authenticated skeptic agent has remaining quota (pass --agent <id> to override)")
	}
	slices.SortStableFunc(candidates, func(x, y candidate) int {
		measuredCmp := 0
		if x.measured != y.measured {
			if x.measured {
				measuredCmp = -1
			} else {
				measuredCmp = 1
			}
		}
		return cmp.Or(
			cmp.Compare(x.tier, y.tier),
			measuredCmp,
			cmp.Compare(x.costRank, y.costRank),
			cmp.Compare(y.minRem, x.minRem),
			cmp.Compare(y.pace, x.pace),
			cmp.Compare(x.rec.ID, y.rec.ID),
		)
	})
	limit := min(len(candidates), 3)
	out := make([]shuttle.AgentRecord, limit)
	for i := 0; i < limit; i++ {
		out[i] = candidates[i].rec
	}
	return out, nil
}

func skepticCLISupported(cli string) bool {
	switch cli {
	case "antigravity", "claude", "codex", "pi":
		return true
	default:
		return false
	}
}

func skepticBinary(env interface{ Getenv(string) string }, rec shuttle.AgentRecord) string {
	switch rec.CLI {
	case "antigravity":
		if bin := strings.TrimSpace(env.Getenv("SHUTTLE_AGY_BIN")); bin != "" {
			return bin
		}
		return cmp.Or(rec.Wrapper, "agy")
	case "claude", "codex", "pi":
		return cmp.Or(rec.Wrapper, rec.CLI)
	default:
		return rec.CLI
	}
}

func skepticCostRank(costClass string) int {
	switch strings.ToLower(strings.TrimSpace(costClass)) {
	case "standard":
		return 0
	case "premium":
		return 1
	case "economy":
		return 2
	default:
		return 3
	}
}

func inferAuthorFamily(reg *shuttle.AgentRegistry, f *felt.Felt) string {
	if f == nil {
		return ""
	}
	if block, ok, err := shuttle.BlockOf(f); err == nil && ok {
		for _, candidate := range []string{block.Ran, block.Agent} {
			candidate = strings.TrimSpace(candidate)
			if candidate == "" {
				continue
			}
			if rec, _, err := reg.Resolve(candidate, shuttle.Axes{}); err == nil {
				return skepticModelFamily(rec.CLI, rec.Model)
			}
			if fam := skepticModelFamily("", candidate); fam != "" {
				return fam
			}
		}
	}
	// Fallback: inspect outcome attribution line when no runtime agent is stamped.
	lower := strings.ToLower(f.Outcome)
	switch {
	case strings.Contains(lower, "gemini") || strings.Contains(lower, "neon"):
		return "gemini"
	case strings.Contains(lower, "claude") || strings.Contains(lower, "opus") || strings.Contains(lower, "sonnet") || strings.Contains(lower, "fable"):
		return "claude"
	case strings.Contains(lower, "codex") || strings.Contains(lower, "gpt-"):
		return "openai"
	default:
		return ""
	}
}

func skepticModelFamily(cli, model string) string {
	m := strings.ToLower(strings.TrimSpace(model))
	c := strings.ToLower(strings.TrimSpace(cli))
	switch {
	case c == "claude" || strings.Contains(m, "claude") || m == "opus" || m == "sonnet" || m == "haiku" || m == "fable":
		return "claude"
	case strings.Contains(m, "gemini") || strings.Contains(m, "neon") || strings.Contains(m, "carbon") || strings.Contains(m, "argon") || strings.Contains(m, "helium") || strings.Contains(m, "flash"):
		return "gemini"
	case c == "codex" || strings.Contains(m, "gpt") || strings.Contains(m, "codex"):
		return "openai"
	default:
		return c
	}
}

func skepticProviderAvailable(report *quota.Report, rec shuttle.AgentRecord) bool {
	if report == nil {
		return true
	}
	switch {
	case rec.CLI == "claude" && report.Claude != nil:
		if !report.Claude.Authenticated || report.Claude.Status == "exhausted" || report.Claude.Status == "unavailable" {
			return false
		}
	case rec.CLI == "antigravity" && report.Antigravity != nil:
		if !report.Antigravity.Authenticated || report.Antigravity.Status == "unavailable" {
			return false
		}
		key := "claude_gpt"
		if strings.HasPrefix(strings.ToLower(rec.Model), "gemini") {
			key = "gemini"
		}
		for _, g := range report.Antigravity.Groups {
			if g.Key == key && g.Status == "exhausted" {
				return false
			}
		}
	case rec.Provider == "github-copilot" && report.Copilot != nil:
		if !report.Copilot.Authenticated || report.Copilot.Status == "exhausted" || report.Copilot.Status == "unavailable" {
			return false
		}
	}
	return true
}

func skepticMinRemaining(report *quota.Report, rec shuttle.AgentRecord, now time.Time) (float64, bool) {
	if report == nil {
		return 0, false
	}
	var windows []quota.Window
	model := strings.ToLower(rec.Model)
	switch {
	case rec.CLI == "claude" && report.Claude != nil:
		for _, w := range report.Claude.Windows {
			if w.Scope == "" || strings.Contains(model, strings.ToLower(w.Scope)) {
				windows = append(windows, w)
			}
		}
	case rec.CLI == "antigravity" && report.Antigravity != nil:
		key := "claude_gpt"
		if strings.HasPrefix(model, "gemini") {
			key = "gemini"
		}
		for _, g := range report.Antigravity.Groups {
			if g.Key == key {
				windows = g.Windows
			}
		}
	case rec.Provider == "github-copilot" && report.Copilot != nil && report.Copilot.RemainingPercent != nil:
		windows = []quota.Window{{Window: "monthly", RemainingPercent: report.Copilot.RemainingPercent, ResetsAt: report.Copilot.ResetsAt}}
	}
	minRem := 100.0
	found := false
	for _, w := range windows {
		if w.RemainingPercent == nil {
			continue
		}
		if resets, err := time.Parse(time.RFC3339, w.ResetsAt); err == nil && !resets.After(now) {
			continue
		}
		if !found || *w.RemainingPercent < minRem {
			minRem, found = *w.RemainingPercent, true
		}
	}
	return minRem, found
}

// invokeSkepticModel runs one ephemeral, hook-less cold-read pass on rec's CLI.
func (a *app) invokeSkepticModel(ctx context.Context, rec shuttle.AgentRecord, prompt string, timeout time.Duration) (skepticParsed, error) {
	tmp, err := os.MkdirTemp("", "shuttle-skeptic-")
	if err != nil {
		return skepticParsed{}, err
	}
	defer os.RemoveAll(tmp)

	var cmd *exec.Cmd
	var stdin []byte
	answerFile := ""
	bin := skepticBinary(a.env, rec)

	switch rec.CLI {
	case "antigravity":
		model := skepticAgyModel(rec)
		secs := max(10, int(timeout.Seconds())-5)
		args := []string{
			"--disable-slash-commands",
			"--output-format", "json",
			"--print-timeout", fmt.Sprintf("%ds", secs),
			"--json-schema", skepticJSONSchema,
		}
		if model != "" {
			args = append(args, "--model", model)
		}
		args = append(args, "-p="+prompt)
		cmd = a.env.CommandContext(ctx, bin, args...)

	case "claude":
		stdin, err = claudeTextMessage(prompt)
		if err != nil {
			return skepticParsed{}, err
		}
		args := []string{
			"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
			"--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--tools", "",
			"--settings", `{"disableAllHooks":true}`,
		}
		if rec.Model != "" {
			args = append(args, "--model", rec.Model)
		}
		cmd = a.env.CommandContext(ctx, bin, args...)

	case "codex":
		answerFile = filepath.Join(tmp, "answer.txt")
		args := []string{
			"exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", tmp,
			"-c", "features.hooks=false", "-c", "features.plugin_hooks=false",
			"-o", answerFile,
		}
		if rec.Model != "" {
			args = append(args, "-m", rec.Model)
		}
		cmd = a.env.CommandContext(ctx, bin, append(args, "--", prompt)...)

	case "pi":
		args := []string{
			"-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills",
			"--no-context-files", "--no-prompt-templates",
		}
		if rec.Provider != "" {
			args = append(args, "--provider", rec.Provider)
		}
		if rec.Model != "" {
			args = append(args, "--model", rec.Model)
		}
		cmd = a.env.CommandContext(ctx, bin, append(args, prompt)...)

	default:
		return skepticParsed{}, fmt.Errorf("skeptic cannot drive cli %q", rec.CLI)
	}

	cmd.Dir = tmp
	cmd.Env = glanceChildEnv(a.env.Environ(), rec.Env)
	cmd.WaitDelay = 250 * time.Millisecond
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr

	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return skepticParsed{}, fmt.Errorf("%s did not answer within %s", rec.ID, timeout)
		}
		detail := failureLine(err, stderr.Bytes())
		if detail == "" {
			detail = failureLine(err, stdout.Bytes())
		}
		return skepticParsed{}, fmt.Errorf("%s failed: %s", rec.ID, detail)
	}

	raw := stdout.String()
	switch {
	case rec.CLI == "antigravity":
		parsed, ok, err := parseAgySkepticOutput(stdout.Bytes())
		if err != nil {
			return skepticParsed{}, fmt.Errorf("%s: %w", rec.ID, err)
		}
		if ok {
			return normalizeSkepticParsed(parsed)
		}
	case rec.CLI == "claude":
		raw, err = claudeResult(stdout.Bytes())
		if err != nil {
			return skepticParsed{}, fmt.Errorf("%s: %w", rec.ID, err)
		}
	case answerFile != "":
		data, err := os.ReadFile(answerFile)
		if err != nil {
			return skepticParsed{}, fmt.Errorf("%s wrote no answer: %w", rec.ID, err)
		}
		raw = string(data)
	}

	parsed, err := parseSkepticJSON(raw)
	if err != nil {
		return skepticParsed{}, fmt.Errorf("%s returned invalid skeptic JSON: %w", rec.ID, err)
	}
	return normalizeSkepticParsed(parsed)
}

func skepticAgyModel(rec shuttle.AgentRecord) string {
	model := strings.TrimSpace(rec.Model)
	if model == "" || len(rec.EffortLevels) == 0 {
		return model
	}
	for _, level := range rec.EffortLevels {
		if strings.HasSuffix(model, "-"+level) {
			return model
		}
	}
	effort := ""
	switch {
	case slices.Contains(rec.EffortLevels, "medium"):
		effort = "medium"
	case rec.DefaultEffort != "" && slices.Contains(rec.EffortLevels, rec.DefaultEffort):
		effort = rec.DefaultEffort
	default:
		effort = rec.EffortLevels[0]
	}
	return model + "-" + effort
}

func claudeTextMessage(prompt string) ([]byte, error) {
	message := map[string]any{
		"type": "user",
		"message": map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "text", "text": prompt},
			},
		},
	}
	data, err := json.Marshal(message)
	return append(data, '\n'), err
}

func parseAgySkepticOutput(data []byte) (skepticParsed, bool, error) {
	var env struct {
		Status           string          `json:"status"`
		Error            string          `json:"error"`
		Response         string          `json:"response"`
		StructuredOutput json.RawMessage `json:"structured_output"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(data), &env); err != nil {
		return skepticParsed{}, false, nil
	}
	if env.Status == "" && len(env.StructuredOutput) == 0 && env.Response == "" {
		return skepticParsed{}, false, nil
	}
	if env.Status != "" && !strings.EqualFold(env.Status, "SUCCESS") {
		return skepticParsed{}, true, fmt.Errorf("status %s: %s", env.Status, oneLine(env.Error))
	}
	if len(env.StructuredOutput) > 0 && string(env.StructuredOutput) != "null" {
		var p skepticParsed
		if err := json.Unmarshal(env.StructuredOutput, &p); err == nil && p.Verdict != "" {
			return p, true, nil
		}
	}
	if strings.TrimSpace(env.Response) != "" {
		p, err := parseSkepticJSON(env.Response)
		return p, true, err
	}
	return skepticParsed{}, true, errors.New("empty response from antigravity")
}

func parseSkepticJSON(raw string) (skepticParsed, error) {
	s := strings.TrimSpace(raw)
	// Strip optional markdown fences before locating the JSON object.
	if strings.HasPrefix(s, "```") {
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			s = s[nl+1:]
		}
		if end := strings.LastIndex(s, "```"); end >= 0 {
			s = s[:end]
		}
		s = strings.TrimSpace(s)
	}
	start := strings.IndexByte(s, '{')
	end := strings.LastIndexByte(s, '}')
	if start < 0 || end <= start {
		return skepticParsed{}, fmt.Errorf("no JSON object in output (%s)", oneLine(raw))
	}
	var p skepticParsed
	if err := json.Unmarshal([]byte(s[start:end+1]), &p); err != nil {
		return skepticParsed{}, err
	}
	return p, nil
}

func normalizeSkepticParsed(p skepticParsed) (skepticParsed, error) {
	v := strings.ToLower(strings.TrimSpace(p.Verdict))
	switch v {
	case "solid", "caveat", "recheck":
	case "re-check":
		v = "recheck"
	default:
		return skepticParsed{}, fmt.Errorf("unknown verdict %q (want solid, caveat, or recheck)", p.Verdict)
	}
	holes := make([]string, 0, min(len(p.Holes), skepticMaxHoles))
	for _, h := range p.Holes {
		h = strings.TrimSpace(strings.Join(strings.Fields(h), " "))
		if h == "" {
			continue
		}
		if len(h) > skepticMaxHoleChars {
			h = clip(h, skepticMaxHoleChars)
		}
		holes = append(holes, h)
		if len(holes) >= skepticMaxHoles {
			break
		}
	}
	alt := strings.TrimSpace(strings.Join(strings.Fields(p.Alternative), " "))
	if len(alt) > skepticMaxAltChars {
		alt = clip(alt, skepticMaxAltChars)
	}
	return skepticParsed{
		Verdict:     v,
		Holes:       holes,
		Alternative: alt,
	}, nil
}

func skepticSummaryText(res skepticResult) string {
	var parts []string
	parts = append(parts, fmt.Sprintf("[%s] (%s)", res.Verdict, res.Challenger))
	if len(res.Holes) > 0 {
		parts = append(parts, res.Holes[0])
	}
	if res.Alternative != "" {
		parts = append(parts, "Alternative: "+res.Alternative)
	}
	return strings.Join(parts, " — ")
}

func (a *app) skepticCachePath(uid string) (string, error) {
	dir, err := shuttle.DataDir(a.env)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "skeptic", uid+".json"), nil
}

func (a *app) loadSkepticCache(uid, contentHash string) (skepticResult, bool) {
	path, err := a.skepticCachePath(uid)
	if err != nil {
		return skepticResult{}, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return skepticResult{}, false
	}
	var cached skepticResult
	if err := json.Unmarshal(data, &cached); err != nil {
		return skepticResult{}, false
	}
	if cached.ContentHash != contentHash || cached.Verdict == "" {
		return skepticResult{}, false
	}
	return cached, true
}

func (a *app) saveSkepticCache(uid string, res skepticResult) error {
	path, err := a.skepticCachePath(uid)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

func (a *app) printSkepticResult(res skepticResult) {
	w := a.env.Stdout
	suffix := ""
	if res.Cached {
		suffix = " (cached)"
	}
	fmt.Fprintf(w, "skeptic: %s [%s] challenger=%s%s\n", res.Fiber, res.Verdict, res.Challenger, suffix)
	if len(res.Holes) > 0 {
		fmt.Fprintln(w, "Holes:")
		for i, h := range res.Holes {
			fmt.Fprintf(w, "  %d. %s\n", i+1, h)
		}
	}
	if res.Alternative != "" {
		fmt.Fprintf(w, "Alternative:\n  %s\n", res.Alternative)
	}
}
