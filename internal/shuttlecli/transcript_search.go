package shuttlecli

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/transcriptindex"
	"github.com/cailmdaley/felt/internal/transcriptsearch"
	"github.com/mattn/go-isatty"
	"github.com/spf13/cobra"
)

type transcriptSearchResult struct {
	Query  string                 `json:"query"`
	Scope  transcriptsearch.Scope `json:"scope"`
	Index  transcriptindex.Stats  `json:"index"`
	Hits   []transcriptSearchHit  `json:"hits"`
	Errors []string               `json:"errors"`
}

// transcriptSearchHit is one session's best message, with what a reader needs
// to tell the session apart and the address `shuttle show` opens it at.
type transcriptSearchHit struct {
	transcriptindex.Hit
	Host     string            `json:"host,omitempty"`
	Address  string            `json:"address"`
	Title    string            `json:"title,omitempty"`
	Subagent string            `json:"subagent,omitempty"`
	Fibers   []transcriptFiber `json:"fibers"`
}
type transcriptFiber struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type indexPushReceipt struct {
	Target       string `json:"target"`
	Batches      int    `json:"batches"`
	FilesSent    int    `json:"files_sent"`
	MessagesSent int    `json:"messages_sent"`
	FilesDeleted int    `json:"files_deleted"`
	UpToDate     bool   `json:"up_to_date"`
	Error        string `json:"error,omitempty"`
}

func (a *app) transcriptIndexCmd() *cobra.Command {
	var rebuild, noPush bool
	var file, kind string
	cmd := &cobra.Command{Use: "index", Short: "Build or update the local transcript search index", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		if cmd.Flags().Changed("file") && file == "" {
			return fmt.Errorf("--file must name a transcript")
		}
		if file == "" && kind != "" {
			return fmt.Errorf("--harness is only valid with --file")
		}
		path, err := transcriptindex.DefaultPath(a.env)
		if err != nil {
			return err
		}
		idx, err := transcriptindex.Open(path)
		if err != nil {
			return err
		}
		defer idx.Close()
		ctx := cmd.Context()
		var problems []string
		if file != "" {
			if !harness.Known(kind) {
				return fmt.Errorf("--file requires --harness, one of %s", harness.Names())
			}
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, 2*time.Minute)
			defer cancel()
			if err := idx.IndexFile(ctx, file, kind); err != nil {
				return err
			}
		} else {
			roots, err := transcriptindex.Roots(a.env)
			if err != nil {
				return err
			}
			problems, err = idx.CatchUp(ctx, roots, rebuild)
			if err != nil {
				return err
			}
		}

		// When push is configured and this is a full catch-up (not hook --file
		// mode), push incremental deltas after indexing. Push failures never fail
		// local indexing so offline hosts stay healthy and catch up later.
		var pushReceipt *indexPushReceipt
		if file == "" && !noPush {
			pushReceipt = a.maybePushAfterIndex(ctx, idx)
		}

		s, err := idx.Stats(ctx)
		if err != nil {
			return err
		}
		if problems == nil {
			problems = []string{}
		}
		if a.json {
			return a.outputJSON(struct {
				Index  transcriptindex.Stats `json:"index"`
				Push   *indexPushReceipt     `json:"push,omitempty"`
				Errors []string              `json:"errors"`
			}{s, pushReceipt, problems})
		}
		for _, problem := range problems {
			fmt.Fprintln(a.env.Stderr, "warning:", problem)
		}
		if pushReceipt != nil && pushReceipt.Error != "" {
			fmt.Fprintf(a.env.Stderr, "warning: push to %s failed (will retry later): %s\n", pushReceipt.Target, pushReceipt.Error)
		}
		fmt.Fprintf(a.env.Stdout, "Indexed %d sessions, %d messages (%s)\n", s.Sessions, s.Messages, s.Path)
		if pushReceipt != nil && pushReceipt.Error == "" && (pushReceipt.MessagesSent > 0 || pushReceipt.FilesDeleted > 0) {
			fmt.Fprintf(a.env.Stdout, "Pushed %d messages, %d deletes to %s\n", pushReceipt.MessagesSent, pushReceipt.FilesDeleted, pushReceipt.Target)
		}
		return nil
	}}
	cmd.Flags().BoolVar(&rebuild, "rebuild", false, "discard and rebuild the index")
	cmd.Flags().BoolVar(&noPush, "no-push", false, "skip incremental push even when configured in search.json")
	cmd.Flags().StringVar(&file, "file", "", "index one transcript file")
	cmd.Flags().StringVar(&kind, "harness", "", "transcript harness")
	_ = cmd.Flags().MarkHidden("file")
	_ = cmd.Flags().MarkHidden("harness")
	return cmd
}

func sessionTitleForPush(ctx context.Context, idx *transcriptindex.Index) func(string) string {
	return func(path string) string {
		if t := claudeTitle(path); t != "" {
			return t
		}
		if idx != nil {
			if m, err := idx.FirstMessage(ctx, path, "user"); err == nil {
				return clip(firstLine(m.Text), 90)
			}
		}
		return ""
	}
}

func (a *app) maybePushAfterIndex(ctx context.Context, idx *transcriptindex.Index) *indexPushReceipt {
	cfg, err := transcriptsearch.LoadConfig(a.env)
	if err != nil {
		return &indexPushReceipt{Target: "configured", Error: err.Error()}
	}
	if !cfg.PushEnabled() {
		return nil
	}
	pusher, target, err := transcriptsearch.ResolvePushTarget(a.env, cfg, "")
	if err != nil {
		return &indexPushReceipt{Target: cfg.Push.Target, Error: err.Error()}
	}
	if pusher == nil {
		return nil
	}
	host, err := a.resolveOwnHost("")
	if err != nil {
		return &indexPushReceipt{Target: target, Error: err.Error()}
	}
	statePath, err := transcriptsearch.PushStateFile(a.env)
	if err != nil {
		return &indexPushReceipt{Target: target, Error: err.Error()}
	}
	timeout := transcriptsearch.DefaultPushTimeout
	if cfg.Push != nil && cfg.Push.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.Push.TimeoutSeconds) * time.Second
	}
	pushCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	batchSize := 0
	if cfg.Push != nil {
		batchSize = cfg.Push.BatchMessages
	}
	rep, err := transcriptsearch.PushIncremental(pushCtx, idx, host, target, pusher, transcriptsearch.PushOptions{
		StatePath:     statePath,
		BatchMessages: batchSize,
		Now:           a.eventNow,
		TitleFor:      sessionTitleForPush(pushCtx, idx),
		SubagentFor:   subagentDescription,
	})
	receipt := &indexPushReceipt{
		Target:       target,
		Batches:      rep.Batches,
		FilesSent:    rep.FilesSent,
		MessagesSent: rep.MessagesSent,
		FilesDeleted: rep.FilesDeleted,
		UpToDate:     rep.UpToDate,
	}
	if err != nil {
		receipt.Error = err.Error()
	}
	return receipt
}

// transcriptQuery is one search over the configured transcript search backend,
// as `shuttle transcript search` and `shuttle find` take it.
type transcriptQuery struct {
	Query           string
	Hosts           []string
	Sessions        []string
	ExcludeSessions []string
	Fiber           string
	Since           string
	Project         string
	Harness         string
	Backend         string
	Limit           int
	NoIndex         bool
	IncludeSelf     bool
	PerMessage      bool
}

func (a *app) transcriptSearchCmd() *cobra.Command {
	q := transcriptQuery{}
	cmd := &cobra.Command{
		Use:   "search <query...>",
		Short: "Search harness transcripts by relevance",
		Long:  "Search harness transcripts by relevance across the configured search backend (local host by default, or fleet-wide when configured in ~/.config/shuttle/search.json). Returns each session's best message and matching-message count, plus the scope covered. Use --per-message for individual messages. The limit counts sessions by default. shuttle find runs this search alongside a fiber search.",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			q.Query = strings.Join(args, " ")
			return a.printTranscriptSearch(cmd, q)
		},
	}
	addTranscriptFilterFlags(cmd, &q, "")
	cmd.Flags().IntVarP(&q.Limit, "limit", "n", 20, "maximum sessions (messages with --per-message)")
	return cmd
}

// printTranscriptSearch runs q against the transcript search backend and
// prints its scope line and hits, or the whole result with --json.
func (a *app) printTranscriptSearch(cmd *cobra.Command, q transcriptQuery) error {
	ctx, cancel := context.WithTimeout(cmd.Context(), 2*time.Minute)
	defer cancel()
	result, err := a.searchTranscripts(ctx, q)
	if err != nil {
		return err
	}
	if a.json {
		return a.outputJSON(result)
	}
	for _, problem := range result.Errors {
		fmt.Fprintln(a.env.Stderr, "warning:", problem)
	}
	scopeLine := transcriptsearch.FormatScopeLine(result.Scope, a.eventNow())
	if len(result.Hits) == 0 {
		writeNoSessions(a.env.Stdout, q.Query, scopeLine)
		return nil
	}
	fmt.Fprintf(a.env.Stdout, "%s\n\n", scopeLine)
	writeTranscriptHits(a.env.Stdout, result.Hits, result.Scope)
	return nil
}

// writeNoSessions says that no session matched, the likely reason when the
// query has several words, and what was searched.
func writeNoSessions(w io.Writer, query, scopeLine string) {
	hint := ""
	if len(strings.Fields(query)) > 1 {
		hint = ": one message must hold every word, so try fewer, or OR between alternatives"
	}
	fmt.Fprintf(w, "No sessions matching %q%s (%s)\n", query, hint, scopeLine)
}

// addTranscriptFilterFlags binds the session filters shared by `shuttle
// transcript search` and `shuttle find`, each usage prefixed with prefix.
func addTranscriptFilterFlags(cmd *cobra.Command, q *transcriptQuery, prefix string) {
	f := cmd.Flags()
	f.StringArrayVar(&q.Hosts, "host", nil, prefix+"restrict to host ID (repeatable)")
	f.StringArrayVar(&q.Sessions, "session", nil, prefix+"restrict to a session: its ID, a prefix of it, or an address search printed (repeatable)")
	f.StringArrayVar(&q.ExcludeSessions, "exclude-session", nil, prefix+"exclude a session, named as for --session, even with --include-self (repeatable)")
	f.BoolVar(&q.IncludeSelf, "include-self", false, prefix+"disable automatic exclusion of the calling harness session")
	f.StringVar(&q.Fiber, "fiber", "", prefix+"restrict to sessions linked to this fiber")
	f.StringVar(&q.Since, "since", "", prefix+"restrict by age (30d, 12h, YYYY-MM-DD or RFC3339)")
	f.StringVar(&q.Project, "project", "", prefix+"project path prefix")
	f.StringVar(&q.Harness, "harness", "", prefix+"harness ("+harness.Names()+")")
	f.StringVar(&q.Backend, "backend", "", prefix+"search backend override (default from ~/.config/shuttle/search.json, else local)")
	f.BoolVar(&q.PerMessage, "per-message", false, prefix+"return individual messages instead of grouping by session")
	f.BoolVar(&q.NoIndex, "no-index", false, prefix+"search without checking for new local transcript content")
}

// searchTranscripts runs q against the configured transcript search backend
// (local SQLite by default, or a configured fleet/plugin backend) and labels
// each hit with its scope and linked fibers.
func (a *app) searchTranscripts(ctx context.Context, q transcriptQuery) (transcriptSearchResult, error) {
	var none transcriptSearchResult
	if q.Limit < 1 {
		return none, fmt.Errorf("--limit must be positive")
	}
	if q.Harness != "" && !harness.Known(q.Harness) {
		return none, fmt.Errorf("--harness must be one of %s", harness.Names())
	}
	sinceValue, err := parseTranscriptSince(q.Since, a.eventNow())
	if err != nil {
		return none, err
	}
	if q.Sessions, err = sessionFilterIDs("session", q.Sessions); err != nil {
		return none, err
	}
	if q.ExcludeSessions, err = sessionFilterIDs("exclude-session", q.ExcludeSessions); err != nil {
		return none, err
	}
	cfg, err := transcriptsearch.LoadConfig(a.env)
	if err != nil {
		return none, err
	}
	backendName := cfg.EffectiveBackendName(a.env, q.Backend)
	backend, isLocal, err := transcriptsearch.ResolveBackend(a.env, cfg, backendName)
	if err != nil {
		return none, err
	}
	localHost, _ := a.resolveOwnHost("")
	if !isLocal {
		return a.searchTranscriptsRemote(ctx, q, sinceValue, localHost, backend)
	}
	return a.searchTranscriptsLocal(ctx, q, sinceValue, localHost)
}

func (a *app) searchTranscriptsLocal(ctx context.Context, q transcriptQuery, sinceValue, localHost string) (transcriptSearchResult, error) {
	var none transcriptSearchResult
	path, err := transcriptindex.DefaultPath(a.env)
	if err != nil {
		return none, err
	}
	idx, err := transcriptindex.Open(path)
	if err != nil {
		return none, err
	}
	defer idx.Close()
	stats, err := idx.Stats(ctx)
	if err != nil {
		return none, err
	}
	errorsList := []string{}
	ready, err := idx.Ready(ctx)
	if err != nil {
		return none, err
	}
	if !ready && stats.UpdatedAt == "" && stats.Messages == 0 {
		return none, fmt.Errorf("transcript search index is empty; the daemon builds it in the background when available; if no daemon is running, run `shuttle transcript index`")
	}
	if !q.NoIndex {
		if !ready {
			return none, fmt.Errorf("transcript search index has no completed scan; the daemon builds it in the background when available; if no daemon is running, run `shuttle transcript index`")
		}
		roots, e := transcriptindex.Roots(a.env)
		if e != nil {
			return none, e
		}
		problems, catchErr := idx.CatchUp(ctx, roots, false)
		errorsList = append(errorsList, problems...)
		if catchErr != nil {
			return none, catchErr
		}
		if stats, err = idx.Stats(ctx); err != nil {
			return none, err
		}
	}

	scope := transcriptsearch.Scope{
		Backend:   transcriptsearch.DefaultBackendName,
		Kind:      "local",
		LocalHost: localHost,
		Hosts: []transcriptsearch.HostScope{{
			Host:      localHost,
			Sessions:  stats.Sessions,
			Messages:  stats.Messages,
			UpdatedAt: stats.UpdatedAt,
		}},
	}

	// If --host was supplied on a local-only backend and does not include this
	// host, fail closed with zero hits and a clear scope note.
	if len(q.Hosts) > 0 && !hostListContains(q.Hosts, localHost) {
		scope.Note = fmt.Sprintf("filtered to host %s, but local backend only covers %s", strings.Join(q.Hosts, ","), localHost)
		return transcriptSearchResult{
			Query:  q.Query,
			Scope:  scope,
			Index:  stats,
			Hits:   []transcriptSearchHit{},
			Errors: errorsList,
		}, nil
	}

	labels, ledgerErr := a.newSessionLabels(idx)
	if ledgerErr != nil {
		errorsList = append(errorsList, "session ledger unavailable: "+ledgerErr.Error())
	}
	selected, fiberErrs := a.resolveSelectedSessions(q, labels.ledger, ledgerErr)
	errorsList = append(errorsList, fiberErrs...)

	excluded := append([]string(nil), q.ExcludeSessions...)
	if !q.IncludeSelf {
		if _, session := a.currentSession(); session != "" {
			excluded = append(excluded, session)
		}
	}
	hits, err := idx.Search(ctx, q.Query, transcriptindex.Options{
		Sessions:        selected,
		ExcludeSessions: excluded,
		Since:           sinceValue,
		Project:         q.Project,
		Harness:         q.Harness,
		Limit:           q.Limit,
		PerMessage:      q.PerMessage,
	})
	if err != nil {
		return none, err
	}
	result := transcriptSearchResult{Query: q.Query, Scope: scope, Index: stats, Hits: []transcriptSearchHit{}, Errors: errorsList}
	for _, hit := range hits {
		labelled := transcriptSearchHit{
			Hit:      hit,
			Host:     localHost,
			Address:  addressOf(hit.Path, hit.Session, hit.Line),
			Subagent: subagentDescription(hit.Path),
			Fibers:   labels.fibers(hit.Session),
		}
		labelled.Title = labels.title(ctx, hit.Session, len(labelled.Fibers) > 0)
		result.Hits = append(result.Hits, labelled)
	}
	return result, nil
}

func (a *app) searchTranscriptsRemote(ctx context.Context, q transcriptQuery, sinceValue, localHost string, backend transcriptsearch.Backend) (transcriptSearchResult, error) {
	var none transcriptSearchResult
	errorsList := []string{}
	labels, ledgerErr := a.newSessionLabels(nil)
	if ledgerErr != nil {
		errorsList = append(errorsList, "session ledger unavailable: "+ledgerErr.Error())
	}
	selected, fiberErrs := a.resolveSelectedSessions(q, labels.ledger, ledgerErr)
	errorsList = append(errorsList, fiberErrs...)

	excluded := append([]string(nil), q.ExcludeSessions...)
	if !q.IncludeSelf {
		if _, session := a.currentSession(); session != "" {
			excluded = append(excluded, session)
		}
	}

	// If --fiber resolved to zero sessions (or failed closed), skip the remote
	// round-trip and return empty hits with the backend's scope.
	if selected != nil && len(selected) == 0 {
		scope, _ := backend.Scope(ctx)
		if scope.Backend == "" {
			scope.Backend = backend.Name()
		}
		if scope.Kind == "" {
			scope.Kind = "fleet"
		}
		scope.LocalHost = localHost
		return transcriptSearchResult{
			Query:  q.Query,
			Scope:  scope,
			Index:  aggregateStatsFromScope(scope),
			Hits:   []transcriptSearchHit{},
			Errors: errorsList,
		}, nil
	}

	resp, err := backend.Search(ctx, transcriptsearch.SearchRequest{
		Protocol:        transcriptsearch.ProtocolVersion,
		Query:           q.Query,
		Hosts:           q.Hosts,
		Sessions:        selected,
		ExcludeSessions: excluded,
		Since:           sinceValue,
		Project:         q.Project,
		Harness:         q.Harness,
		Limit:           q.Limit,
		PerMessage:      q.PerMessage,
		LocalHost:       localHost,
	})
	if err != nil {
		return none, err
	}
	if resp.Scope.Backend == "" {
		resp.Scope.Backend = backend.Name()
	}
	if resp.Scope.Kind == "" {
		resp.Scope.Kind = "fleet"
	}
	resp.Scope.LocalHost = localHost
	errorsList = append(errorsList, resp.Errors...)

	result := transcriptSearchResult{
		Query:  q.Query,
		Scope:  resp.Scope,
		Index:  aggregateStatsFromScope(resp.Scope),
		Hits:   []transcriptSearchHit{},
		Errors: errorsList,
	}
	for _, h := range resp.Hits {
		hit := transcriptindex.Hit{
			Session:   h.Session,
			Harness:   h.Harness,
			Project:   h.Project,
			Path:      h.Path,
			Line:      h.Line,
			Timestamp: h.Timestamp,
			Role:      h.Role,
			Score:     h.Score,
			Snippet:   h.Snippet,
			Matches:   h.Matches,
		}
		title := h.Title
		subagent := h.Subagent
		if h.Host == localHost && h.Path != "" {
			if subagent == "" {
				subagent = subagentDescription(h.Path)
			}
			if title == "" {
				title = claudeTitle(h.Path)
			}
		}
		labelled := transcriptSearchHit{
			Hit:      hit,
			Host:     h.Host,
			Address:  addressOfHost(h.Path, h.Session, h.Host, localHost, h.Line),
			Title:    title,
			Subagent: subagent,
			Fibers:   labels.fibers(h.Session),
		}
		result.Hits = append(result.Hits, labelled)
	}
	return result, nil
}

func (a *app) resolveSelectedSessions(q transcriptQuery, ledger *sessionLedgerResponse, ledgerErr error) ([]string, []string) {
	var errs []string
	if q.Fiber != "" {
		selected := []string{}
		if ledgerErr == nil && ledger != nil {
			_, rows, _, resolveErr := a.resolveProvenanceRows(q.Fiber, ledger.Records)
			if resolveErr != nil {
				errs = append(errs, "fiber filter unavailable: "+resolveErr.Error())
			} else {
				for _, row := range rows {
					if len(q.Sessions) > 0 && !hasAnyPrefix(row.Session, q.Sessions) && !hasAnyPrefix(row.ThreadID, q.Sessions) {
						continue
					}
					selected = append(selected, row.Session)
					if row.ThreadID != "" {
						selected = append(selected, row.ThreadID)
					}
				}
			}
		}
		return selected, errs
	}
	if len(q.Sessions) > 0 {
		return q.Sessions, nil
	}
	return nil, nil
}

// sessionFilterIDs reads --session values: an id or prefix as given, an address
// (<session>[/<agent>][@<host>][:<line>]) as its session.
func sessionFilterIDs(flag string, values []string) ([]string, error) {
	var ids []string
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			return nil, fmt.Errorf("--%s needs a session ID", flag)
		}
		if addr, ok := parseTranscriptAddress(value); ok {
			value = addr.Session
		}
		ids = append(ids, value)
	}
	return ids, nil
}

func hasAnyPrefix(s string, prefixes []string) bool {
	return slices.ContainsFunc(prefixes, func(p string) bool { return strings.HasPrefix(s, p) })
}

func hostListContains(hosts []string, want string) bool {
	for _, h := range hosts {
		if strings.TrimSpace(h) == want {
			return true
		}
	}
	return false
}

func aggregateStatsFromScope(s transcriptsearch.Scope) transcriptindex.Stats {
	stats := transcriptindex.Stats{Path: s.Backend}
	for _, h := range s.Hosts {
		stats.Sessions += h.Sessions
		stats.Messages += h.Messages
		if h.UpdatedAt > stats.UpdatedAt {
			stats.UpdatedAt = h.UpdatedAt
		}
	}
	return stats
}

// writeTranscriptHits prints each session as its date and name, the matching
// passage, and the command that opens it there.
func writeTranscriptHits(w io.Writer, hits []transcriptSearchHit, scope transcriptsearch.Scope) {
	showHost := scope.Kind == "fleet" || len(scope.Hosts) > 1
	for n, hit := range hits {
		if n > 0 {
			fmt.Fprintln(w)
		}
		head := []string{}
		if t := formatTranscriptTime(hit.Timestamp); t != "" {
			head = append(head, t[:10])
		}
		if label := sessionLabel(hit.Fibers, hit.Title); label != "" {
			head = append(head, label)
		}
		if hit.Project != "" {
			head = append(head, "· "+filepath.Base(hit.Project))
		}
		if hit.Host != "" && (showHost || (scope.LocalHost != "" && hit.Host != scope.LocalHost)) {
			head = append(head, "· @"+hit.Host)
		}
		fmt.Fprintln(w, strings.Join(head, "  "))
		fmt.Fprintf(w, "  %s\n", displaySnippet(w, strings.Join(strings.Fields(hit.Snippet), " ")))
		open := "  → shuttle show " + hit.Address
		if hit.Subagent != "" {
			open += "   (in subagent: " + hit.Subagent + ")"
		}
		fmt.Fprintln(w, open)
	}
}

func displaySnippet(w io.Writer, snippet string) string {
	f, ok := w.(*os.File)
	if !ok {
		return snippet
	}
	if !isatty.IsTerminal(uintptr(f.Fd())) {
		return snippet
	}
	for {
		start := strings.Index(snippet, "«")
		if start < 0 {
			return snippet
		}
		endRel := strings.Index(snippet[start+len("«"):], "»")
		if endRel < 0 {
			return snippet
		}
		end := start + len("«") + endRel
		snippet = snippet[:start] + "\x1b[1m" + snippet[start+len("«"):end] + "\x1b[0m" + snippet[end+len("»"):]
	}
}

func parseTranscriptSince(value string, now time.Time) (string, error) {
	if value == "" {
		return "", nil
	}
	if at, err := time.Parse(time.RFC3339, value); err == nil {
		return at.UTC().Format(time.RFC3339), nil
	}
	if day, err := time.Parse("2006-01-02", value); err == nil {
		return day.UTC().Format(time.RFC3339), nil
	}
	if strings.HasSuffix(value, "d") {
		days, err := strconv.ParseUint(strings.TrimSuffix(value, "d"), 10, 32)
		if err != nil || days == 0 || days > 106751 {
			return "", fmt.Errorf("invalid --since %q", value)
		}
		return now.Add(-time.Duration(days) * 24 * time.Hour).UTC().Format(time.RFC3339), nil
	}
	duration, err := time.ParseDuration(value)
	if err != nil || duration <= 0 {
		return "", fmt.Errorf("--since must be a duration such as 30d or 12h, an ISO date, or an RFC3339 time")
	}
	return now.Add(-duration).UTC().Format(time.RFC3339), nil
}

func shortSession(s string) string {
	if len(s) > 8 {
		return s[:8]
	}
	return s
}
func fiberNames(fs []transcriptFiber) []string {
	out := []string{}
	for _, f := range fs {
		out = append(out, f.Name)
	}
	return out
}
