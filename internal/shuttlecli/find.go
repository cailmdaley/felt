package shuttlecli

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/feltcli"
	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/transcriptindex"
	"github.com/cailmdaley/felt/internal/transcriptsearch"
	"github.com/spf13/cobra"
)

// findResult is `shuttle find --json`: felt find's fiber hits, then
// transcript search's session hits, with the scope covered and whatever kept
// either half short.
type findResult struct {
	Query       string                  `json:"query"`
	Fibers      []feltcli.FindHit       `json:"fibers"`
	Transcripts []transcriptSearchHit   `json:"transcripts"`
	Scope       *transcriptsearch.Scope `json:"scope,omitempty"`
	Index       *transcriptindex.Stats  `json:"index,omitempty"`
	Errors      []string                `json:"errors"`
}

func (a *app) findCmd() *cobra.Command {
	var fq feltcli.FindQuery
	var tq transcriptQuery
	var onlyFibers, onlyTranscripts bool
	var fiberFilters, sessionFilters []string
	cmd := &cobra.Command{
		Use:   "find <query...>",
		Short: "Search fibers and session transcripts together",
		Long: `find answers "does this exist, was this discussed, where did we put X" in one
call. It runs felt find over the whole store, then a transcript search over
the configured search backend (this host's Claude, Codex, Pi and
Antigravity sessions by default, or the fleet-wide index when configured in
~/.config/shuttle/search.json), and prints the fibers first and the sessions
after alongside the scope covered.

The fiber half takes felt find's flags and ranking. The transcript half
searches the same words, grouped by session, leaving out the calling session.
It covers what was said and what was done: user and assistant messages rank
first, and tool calls (first 2 KB: commands, paths, written content) and tool
results (first 4 KB) are searched too. Each session prints the address
shuttle show opens it at. The transcript half is skipped for a regex (-r) or
a query-less filter (-t, --has-field).
The session filters are transcript search's (--fiber, --session, --host,
--since, ...); they narrow the sessions, not the fibers.
--limit caps both the enclosing store's fiber block and the session count.
A half that fails is reported and the other still prints.

--fibers searches fibers alone, as felt find does. --transcripts searches
sessions alone (20 by default); --per-message lists individual messages.`,
		Example: `  shuttle find "fish recipe"
  shuttle find covariance --since 30d
  shuttle find "kappa map" --fiber cmbx/spt-collaborator-mocks
  shuttle find covariance --host cluster-a --project /work/sky
  shuttle find --transcripts "deploy lock" --per-message
  shuttle find -t decision quarantine --json`,
		Args: cobra.ArbitraryArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if onlyTranscripts {
				if err := refuseFlags(cmd, "filters fibers, and --transcripts searches sessions alone", fiberFilters...); err != nil {
					return err
				}
			}
			fq.Query = strings.Join(args, " ")
			fq.Changed(cmd)
			tq.Query, tq.Limit = fq.Query, fq.Limit
			if tq.Limit <= 0 {
				tq.Limit = 100
				if onlyTranscripts {
					tq.Limit = 20
				}
			}
			if strings.TrimSpace(tq.Query) == "" && (onlyTranscripts || tq.Since != "") {
				return fmt.Errorf("find needs words to search for; `shuttle sessions --since 4h [--host <host>]` lists recent sessions")
			}
			if onlyTranscripts {
				return a.printTranscriptSearch(cmd, tq)
			}
			searchTranscripts := strings.TrimSpace(fq.Query) != "" && !fq.Regex && !onlyFibers
			if !searchTranscripts {
				if err := refuseFlags(cmd, "filters sessions, and this search (--fibers, -r, or no words) covers fibers alone", sessionFilters...); err != nil {
					return err
				}
			}
			if tq.Harness != "" && !harness.Known(tq.Harness) {
				return fmt.Errorf("--harness must be one of %s", harness.Names())
			}
			if _, err := parseTranscriptSince(tq.Since, a.eventNow()); err != nil {
				return err
			}

			var transcripts transcriptSearchResult
			var transcriptErr error
			done := make(chan struct{})
			if searchTranscripts {
				go func() {
					defer close(done)
					ctx, cancel := context.WithTimeout(cmd.Context(), 2*time.Minute)
					defer cancel()
					transcripts, transcriptErr = a.searchTranscripts(ctx, tq)
				}()
			} else {
				close(done)
			}
			fibers, fiberErr := feltcli.Find(a.env, a.dir, fq, a.json)
			<-done

			if fiberErr != nil && (transcriptErr != nil || !searchTranscripts) {
				return errors.Join(fiberErr, transcriptErr)
			}

			result := findResult{Query: fq.Query, Fibers: []feltcli.FindHit{}, Transcripts: []transcriptSearchHit{}, Errors: []string{}}
			if fiberErr != nil {
				result.Errors = append(result.Errors, "fibers: "+fiberErr.Error())
			} else {
				result.Fibers = fibers.Hits()
			}
			if transcriptErr != nil {
				result.Errors = append(result.Errors, "transcripts: "+transcriptErr.Error())
			} else if searchTranscripts {
				result.Transcripts = transcripts.Hits
				result.Scope = &transcripts.Scope
				result.Index = &transcripts.Index
				for _, problem := range transcripts.Errors {
					result.Errors = append(result.Errors, "transcripts: "+problem)
				}
			}

			if a.json {
				felts := make([]*felt.Felt, len(result.Fibers))
				for i, hit := range result.Fibers {
					felts[i] = hit.Felt
				}
				if err := a.resolveShuttleJSON(felts...); err != nil {
					return err
				}
				return a.outputJSON(result)
			}
			for _, problem := range result.Errors {
				fmt.Fprintln(a.env.Stderr, "warning:", problem)
			}
			out := a.env.Stdout
			if fiberErr == nil {
				fibers.Write(out)
			}
			if !searchTranscripts || transcriptErr != nil {
				return nil
			}
			if fiberErr == nil {
				fmt.Fprintln(out)
			}
			scopeLine := transcriptsearch.FormatScopeLine(transcripts.Scope, a.eventNow())
			if len(result.Transcripts) == 0 {
				writeNoSessions(out, fq.Query, scopeLine)
				return nil
			}
			fmt.Fprintln(out, "── sessions ──")
			fmt.Fprintln(out, scopeLine)
			fmt.Fprintln(out)
			writeTranscriptHits(out, result.Transcripts, transcripts.Scope)
			return nil
		},
	}
	feltcli.AddFindFlags(cmd, &fq)
	fiberFilters = flagNames(cmd, "limit")
	cmd.Flags().Lookup("limit").Usage = "Cap on fibers printed from the enclosing store and on sessions (0 = fibers uncapped, 100 sessions)"
	addTranscriptFilterFlags(cmd, &tq, "sessions: ")
	sessionFilters = flagNames(cmd, append(fiberFilters, "limit")...)
	cmd.Flags().BoolVar(&onlyFibers, "fibers", false, "Search fibers alone")
	cmd.Flags().BoolVar(&onlyTranscripts, "transcripts", false, "Search session transcripts alone")
	cmd.MarkFlagsMutuallyExclusive("fibers", "transcripts")
	return cmd
}
