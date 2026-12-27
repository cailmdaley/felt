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
	Posts       []findPostHit           `json:"posts"`
	PostsTotal  int                     `json:"posts_total"`
	Transcripts []transcriptSearchHit   `json:"transcripts"`
	Scope       *transcriptsearch.Scope `json:"scope,omitempty"`
	Index       *transcriptindex.Stats  `json:"index,omitempty"`
	Errors      []string                `json:"errors"`
}

func (a *app) findCmd() *cobra.Command {
	var fq feltcli.FindQuery
	var tq transcriptQuery
	var channelFilter string
	var onlyFibers, onlyTranscripts, onlyPosts, noPosts bool
	var fiberFilters, sessionFilters []string
	cmd := &cobra.Command{
		Use:   "find <query...>",
		Short: "Search fibers, board posts, and session transcripts together",
		Long: `find answers "does this exist, was this discussed, where did we put X" in one
call. It runs felt find over the whole store, searches board posts (both
directions, posts from other people's fleets included, answered or not), and
runs a transcript search over the configured search backend (this host's
Claude, Codex, Pi and Antigravity sessions by default, or the fleet-wide
index when configured in ~/.config/shuttle/search.json).

The fiber half takes felt find's flags and ranking. The posts slice searches
post text, sender, recipient, channel, and attached file names and captions.
The transcript half searches the same words, grouped by session, leaving out
the calling session.

--fibers searches fibers alone, as felt find does. --posts searches board
posts alone (and allows omitting words when filtering with --person,
--channel, --since, or --fiber). --transcripts searches sessions alone.`,
		Example: `  shuttle find "fish recipe"
  shuttle find covariance --since 30d
  shuttle find --posts --person calum --since 7d
  shuttle find --posts "christmas card"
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
				if err := refuseFlags(cmd, "filters board posts, and --transcripts searches sessions alone", "channel"); err != nil {
					return err
				}
			}
			if onlyPosts {
				postExcluded := make([]string, 0, len(fiberFilters))
				for _, f := range fiberFilters {
					if f != "person" {
						postExcluded = append(postExcluded, f)
					}
				}
				if err := refuseFlags(cmd, "filters fibers, and --posts searches board posts alone", postExcluded...); err != nil {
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
			pq := boardPostQuery{
				Query:   fq.Query,
				Person:  fq.Person,
				Channel: channelFilter,
				Since:   tq.Since,
				Fiber:   tq.Fiber,
				Limit:   fq.Limit,
			}
			if pq.Limit <= 0 {
				pq.Limit = 15
			}
			if onlyPosts {
				if strings.TrimSpace(pq.Query) == "" && strings.TrimSpace(pq.Person) == "" && strings.TrimSpace(pq.Channel) == "" && strings.TrimSpace(pq.Since) == "" && strings.TrimSpace(pq.Fiber) == "" {
					return fmt.Errorf("find --posts needs words or a filter (--person, --channel, --since, --fiber)")
				}
				if _, err := parseTranscriptSince(pq.Since, a.eventNow()); err != nil {
					return err
				}
				postsRes, err := a.searchBoardPosts(pq)
				if err != nil {
					return err
				}
				if a.json {
					return a.outputJSON(findResult{
						Query:       fq.Query,
						Fibers:      []feltcli.FindHit{},
						Posts:       postsRes.Posts,
						PostsTotal:  postsRes.PostsTotal,
						Transcripts: []transcriptSearchHit{},
						Errors:      []string{},
					})
				}
				if len(postsRes.Posts) == 0 {
					fmt.Fprintf(a.env.Stdout, "No board posts matching %q\n", strings.TrimSpace(fq.Query))
					return nil
				}
				writePostHits(a.env.Stdout, postsRes.Posts)
				return nil
			}
			if strings.TrimSpace(tq.Query) == "" && (onlyTranscripts || tq.Since != "") {
				return fmt.Errorf("find needs words to search for; `shuttle sessions --since 4h [--host <host>]` lists recent sessions")
			}
			if onlyTranscripts {
				return a.printTranscriptSearch(cmd, tq)
			}
			searchTranscripts := strings.TrimSpace(fq.Query) != "" && !fq.Regex && !onlyFibers
			searchPosts := !noPosts && !onlyFibers && !fq.Regex && (strings.TrimSpace(fq.Query) != "" || strings.TrimSpace(fq.Person) != "" || strings.TrimSpace(channelFilter) != "")
			if !searchTranscripts {
				if err := refuseFlags(cmd, "filters sessions, and this search (--fibers, -r, or no words) covers fibers alone", sessionFilters...); err != nil {
					return err
				}
			}
			if onlyFibers {
				if err := refuseFlags(cmd, "filters board posts, and --fibers searches fibers alone", "channel"); err != nil {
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
			doneTranscripts := make(chan struct{})
			if searchTranscripts {
				go func() {
					defer close(doneTranscripts)
					ctx, cancel := context.WithTimeout(cmd.Context(), 2*time.Minute)
					defer cancel()
					transcripts, transcriptErr = a.searchTranscripts(ctx, tq)
				}()
			} else {
				close(doneTranscripts)
			}

			var postsRes boardPostSearchResult
			var postsErr error
			donePosts := make(chan struct{})
			if searchPosts {
				go func() {
					defer close(donePosts)
					postsRes, postsErr = a.searchBoardPosts(pq)
				}()
			} else {
				close(donePosts)
			}

			fibers, fiberErr := feltcli.Find(a.env, a.dir, fq, a.json)
			<-doneTranscripts
			<-donePosts

			if fiberErr != nil && (transcriptErr != nil || !searchTranscripts) && (postsErr != nil || !searchPosts) {
				return errors.Join(fiberErr, transcriptErr, postsErr)
			}

			result := findResult{
				Query:       fq.Query,
				Fibers:      []feltcli.FindHit{},
				Posts:       []findPostHit{},
				Transcripts: []transcriptSearchHit{},
				Errors:      []string{},
			}
			if fiberErr != nil {
				result.Errors = append(result.Errors, "fibers: "+fiberErr.Error())
			} else {
				result.Fibers = fibers.Hits()
			}
			if postsErr != nil {
				result.Errors = append(result.Errors, "posts: "+postsErr.Error())
			} else if searchPosts {
				result.Posts = postsRes.Posts
				result.PostsTotal = postsRes.PostsTotal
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
			if searchPosts && postsErr == nil && len(result.Posts) > 0 {
				if fiberErr == nil {
					fmt.Fprintln(out)
				}
				fmt.Fprintln(out, "── posts ──")
				fmt.Fprintln(out)
				writePostHits(out, result.Posts)
			}
			if !searchTranscripts || transcriptErr != nil {
				return nil
			}
			if fiberErr == nil || len(result.Posts) > 0 {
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
	cmd.Flags().Lookup("limit").Usage = "Cap on fibers printed from the enclosing store, board posts, and sessions (0 = fibers uncapped, 15 posts, 100 sessions)"
	addTranscriptFilterFlags(cmd, &tq, "sessions: ")
	sessionFilters = flagNames(cmd, append(fiberFilters, "limit")...)
	cmd.Flags().StringVar(&channelFilter, "channel", "", "posts: filter board posts by channel name")
	cmd.Flags().BoolVar(&onlyFibers, "fibers", false, "Search fibers alone")
	cmd.Flags().BoolVar(&onlyTranscripts, "transcripts", false, "Search session transcripts alone")
	cmd.Flags().BoolVar(&onlyPosts, "posts", false, "Search board posts alone")
	cmd.Flags().BoolVar(&noPosts, "no-posts", false, "Skip board posts (used by the daemon's /api/v1/find)")
	_ = cmd.Flags().MarkHidden("no-posts")
	cmd.MarkFlagsMutuallyExclusive("fibers", "transcripts", "posts")
	return cmd
}
