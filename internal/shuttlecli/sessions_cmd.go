package shuttlecli

// Session provenance is a client-side composition of the daemon's ledgers and
// transcript file surface. The daemon owns session identity and host routing;
// shuttle filters the composite ledger and materializes remote transcript bytes.
// Transcript search uses a separate local, rebuildable index over native JSONL.

import (
	"crypto/sha256"
	"encoding/hex"

	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/cailmdaley/felt/internal/atomicfile"
	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/harness"

	"github.com/spf13/cobra"
)

func (a *app) shuttleSessionsCmd() *cobra.Command {
	var sessionsDiscovery sessionsDiscoveryOptions
	var sessionsCommitSHA string
	var sessionsMaterialize bool
	var sessionsDir string
	shuttleSessionsCmd := &cobra.Command{
		Use:   "sessions [fiber|session-uuid]",
		Short: "Discover addressable sessions or inspect a fiber's session history",
		Long: `With no argument, discovers addressable sessions across Shuttle's configured
fleet. Use --host or --harness to filter, and pass a returned address to
'shuttle message'. Discovery gaps report unavailable hosts or transports.

With --since, lists every Claude, Codex, Pi and Antigravity session on one host with a
transcript message since that time, live or ended, newest first: its last
activity, whether it is live, its harness, its address (shuttle show opens it
on that host), and the fibers it worked on. --since takes what shuttle find
--since takes (30d, 12h, an ISO date, or an RFC3339 time). It reads this host's
transcript index, or another host's through --host, which asks that host's
daemon; --harness narrows it.

With a fiber or session argument, reads Shuttle's composite session ledger and reports the sessions that
belong to a fiber UID, including historical fiber paths, host, harness, and explicit transcript
availability. It does not read or search transcript content; use the native
harness jq/rg recipes on the path returned by 'shuttle transcript'; use
shuttle find --transcripts for cross-session full-text search.

Reverse lookup: pass a session UUID instead of a fiber, or --commit <sha>, to
resolve the owning fiber and its disposition from the ledgers, then list that
fiber's sessions.

--materialize resolves every available transcript to an ordinary local file
(native path locally, verified cache copy for remote hosts) and writes a
manifest.json carrying session, host, harness, lineage events, source path,
and availability.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 0 && sessionsCommitSHA == "" {
				if sessionsMaterialize || sessionsDir != "" {
					return fmt.Errorf("--materialize and --dir require a fiber, session UUID, or --commit <sha>")
				}
				if sessionsDiscovery.since != "" {
					return a.runRecentSessions(cmd.Context(), &sessionsDiscovery)
				}
				return a.runShuttleSessionDiscovery(cmd.Context(), &sessionsDiscovery)
			}
			if sessionsDiscovery.local || sessionsDiscovery.host != "" || sessionsDiscovery.harness != "" || sessionsDiscovery.since != "" {
				return fmt.Errorf("--local, --host, --harness, and --since apply only to no-argument session discovery")
			}
			if sessionsDir != "" && !sessionsMaterialize {
				return fmt.Errorf("--dir goes with --materialize")
			}
			ledger, err := a.fetchSessionLedger()
			if err != nil {
				return err
			}
			query := ""
			if len(args) == 1 {
				query = args[0]
			}
			var owner *sessionOwner
			if sessionsCommitSHA != "" {
				session, err := a.commitSession(sessionsCommitSHA)
				if err != nil {
					return err
				}
				fiber, uid, err := sessionOwningFiber(ledger.Records, session)
				if err != nil {
					return err
				}
				owner = &sessionOwner{Query: query, Commit: sessionsCommitSHA, Session: session, Fiber: fiber, UID: uid}
				query = fiber
			} else if sessionUUIDPattern.MatchString(query) {
				fiber, uid, err := sessionOwningFiber(ledger.Records, query)
				if err != nil {
					return err
				}
				owner = &sessionOwner{Query: query, Session: query, Fiber: fiber, UID: uid}
				query = fiber
			}
			var uid string
			var rows []SessionProvenance
			var addressed *felt.Felt
			if owner != nil {
				owner.Status, owner.Tempered = a.fiberDisposition(owner.UID)
				if owner.UID != "" {
					// The ledger already told us the intrinsic UID; filter on it
					// directly rather than round-tripping through the fiber path,
					// which could resolve a different (renamed/reused/empty) fiber.
					uid = owner.UID
					rows = filterProvenanceRows(uid, ledger.Records)
					if query == "" {
						query = uid
					}
				}
			}
			if uid == "" {
				uid, rows, addressed, err = a.resolveProvenanceRows(query, ledger.Records)
				if err != nil {
					return err
				}
			}
			rows = addIdentityPending(query, uid, rows, addressed)
			if a.compositeFiberRuntimePending(query) {
				pending := true
				for _, row := range rows {
					if row.Kind == "identity_pending" {
						pending = false
						break
					}
				}
				if pending {
					rows = append(rows, SessionProvenance{Fiber: query, UID: uid, Kind: "identity_pending", Transcript: TranscriptReceipt{Availability: "identity_pending"}})
				}
			}
			rows = applyOriginFreshness(rows, ledger.Origins)
			for i := range rows {
				rows[i] = a.enrichSessionReceipt(rows[i])
				rows[i].Address = provenanceAddress(rows[i])
			}
			sort.SliceStable(rows, func(i, j int) bool {
				if rows[i].At != rows[j].At {
					return rows[i].At < rows[j].At
				}
				return rows[i].Session < rows[j].Session
			})
			manifestPath := ""
			if sessionsMaterialize {
				manifestPath, err = a.materializeFiberTranscripts(query, uid, rows, a.env.Resolve(sessionsDir))
				if err != nil {
					return err
				}
			}
			if a.json {
				if owner != nil || manifestPath != "" {
					return a.outputJSON(map[string]any{
						"owner":    owner,
						"manifest": manifestPath,
						"sessions": rows,
					})
				}
				return a.outputJSON(rows)
			}
			if owner != nil {
				disposition := owner.Status
				if disposition == "" {
					disposition = "unknown"
				}
				if owner.Tempered {
					disposition += " (tempered)"
				}
				fmt.Fprintf(a.env.Stdout, "owner: %s  uid: %s  disposition: %s\n", owner.Fiber, owner.UID, disposition)
			}
			if manifestPath != "" {
				fmt.Fprintf(a.env.Stdout, "manifest: %s\n", manifestPath)
			}
			if len(rows) == 0 {
				fmt.Fprintf(a.env.Stdout, "no recorded Shuttle sessions for %s\n", query)
				return nil
			}
			fmt.Fprintf(a.env.Stdout, "%-38s %-16s %-16s %-64s %-14s %-18s %s\n", "SESSION", "HOST", "HARNESS", "ADDRESS", "KIND", "AVAILABILITY", "FIBER")
			for _, row := range rows {
				fiberName := row.fiber()
				if row.Stale {
					fiberName += " [stale]"
				}
				harness := harness.Normalize(row.Harness)
				fmt.Fprintf(a.env.Stdout, "%-38s %-16s %-16s %-64s %-14s %-18s %s\n", row.Session, row.Host, harness, row.Address, row.Kind, row.Transcript.Availability, fiberName)
			}
			return nil
		},
	}
	shuttleSessionsCmd.Flags().BoolVar(&sessionsDiscovery.local, "local", false, "query this host's native harness adapters directly")
	_ = shuttleSessionsCmd.Flags().MarkHidden("local")
	shuttleSessionsCmd.Flags().StringVar(&sessionsDiscovery.host, "host", "", "limit session discovery to one host")
	shuttleSessionsCmd.Flags().StringVar(&sessionsDiscovery.harness, "harness", "", "limit session discovery to one harness")
	shuttleSessionsCmd.Flags().StringVar(&sessionsDiscovery.since, "since", "", "list this host's (or --host's) sessions active since a time, ended ones included (30d, 12h, YYYY-MM-DD or RFC3339)")
	shuttleSessionsCmd.Flags().StringVar(&sessionsCommitSHA, "commit", "", "reverse lookup: resolve a commit SHA (prefix accepted) to its owning fiber via the commit ledger")
	shuttleSessionsCmd.Flags().BoolVar(&sessionsMaterialize, "materialize", false, "resolve every available transcript to an ordinary local file and write manifest.json")
	shuttleSessionsCmd.Flags().StringVar(&sessionsDir, "dir", "", "directory for the materialized manifest.json (default: the felt transcript cache, keyed by fiber UID); remote transcript copies always land in the shared felt cache")
	return shuttleSessionsCmd
}

func (a *app) transcriptCacheDir() (string, error) {
	if dir := strings.TrimSpace(a.env.Getenv("SHUTTLE_TRANSCRIPT_CACHE_DIR")); dir != "" {
		return dir, nil
	}
	base, err := a.env.CacheDir()
	if err != nil {
		return "", fmt.Errorf("locating transcript cache: %w", err)
	}
	return filepath.Join(base, "felt", "transcripts"), nil
}

func (a *app) transcriptCachePath(session string) (string, string, error) {
	dir, err := a.transcriptCacheDir()
	if err != nil {
		return "", "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", "", fmt.Errorf("creating transcript cache: %w", err)
	}
	// Keep the readable session id in the filename while appending a digest so
	// unusual IDs cannot escape the cache directory or collide after sanitising.
	name := strings.NewReplacer("/", "_", "\\", "_", "..", "_").Replace(session)
	if name == "" {
		name = "session"
	}
	digest := sha256.Sum256([]byte(session))
	dest := filepath.Join(dir, name+"-"+hex.EncodeToString(digest[:6])+".jsonl")
	return dir, dest, nil
}

func (a *app) fetchRemoteTranscript(receipt TranscriptReceipt) (string, error) {
	endpoint, err := a.daemonEndpoint("/api/v1/transcript/raw")
	if err != nil {
		return "", err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("session", receipt.Session)
	if receipt.Host != "" {
		q.Set("host", receipt.Host)
	}
	u.RawQuery = q.Encode()
	resp, err := a.daemon().Open(u.String(), transcriptTransferTimeout)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(resp.Body)
		return "", daemonclient.StatusError{URL: u.String(), Status: resp.StatusCode, Body: strings.TrimSpace(string(body))}
	}
	_, dest, err := a.transcriptCachePath(receipt.Session)
	if err != nil {
		return "", err
	}
	tmp, err := atomicfile.Create(dest, 0o600)
	if err != nil {
		return "", fmt.Errorf("creating transcript cache temp file: %w", err)
	}
	defer tmp.Abort()
	hasher := sha256.New()
	count, err := io.Copy(io.MultiWriter(tmp, hasher), resp.Body)
	if err != nil {
		return "", fmt.Errorf("streaming transcript response: %w", err)
	}
	// The raw response headers describe this exact byte snapshot. Prefer them
	// over the earlier metadata receipt because a live transcript can grow
	// between the two requests. Zero is a valid, complete transcript size, so
	// track header presence separately from its numeric value.
	wantBytes, haveBytes := int64(0), false
	if header := resp.Header.Get("X-Transcript-Byte-Count"); header != "" {
		parsed, parseErr := strconv.ParseInt(strings.TrimSpace(header), 10, 64)
		if parseErr != nil || parsed < 0 {
			return "", fmt.Errorf("transcript %s: invalid byte-count receipt %q", receipt.Session, header)
		}
		wantBytes, haveBytes = parsed, true
	} else if receipt.ByteCount > 0 {
		wantBytes, haveBytes = receipt.ByteCount, true
	}
	if !haveBytes {
		return "", fmt.Errorf("transcript %s: daemon omitted byte_count", receipt.Session)
	}
	if count != wantBytes {
		return "", fmt.Errorf("transcript %s: byte count %d does not match daemon receipt %d", receipt.Session, count, wantBytes)
	}
	wantHash := strings.ToLower(strings.TrimSpace(resp.Header.Get("X-Transcript-SHA256")))
	if wantHash == "" {
		wantHash = strings.ToLower(strings.TrimSpace(receipt.SHA256))
	}
	if wantHash == "" {
		return "", fmt.Errorf("transcript %s: daemon omitted sha256", receipt.Session)
	}
	if hex.EncodeToString(hasher.Sum(nil)) != wantHash {
		return "", fmt.Errorf("transcript %s: sha256 does not match daemon receipt", receipt.Session)
	}
	if err := tmp.Commit(); err != nil {
		return "", fmt.Errorf("installing transcript cache: %w", err)
	}
	return dest, nil
}

func (a *app) transcriptHost(session string) (string, error) {
	ledger, err := a.fetchSessionLedger()
	if err != nil {
		return "", err
	}
	hosts := map[string]bool{}
	for _, row := range ledger.Records {
		if row.Session == session && row.Host != "" {
			hosts[row.Host] = true
		}
	}
	if len(hosts) > 1 {
		values := make([]string, 0, len(hosts))
		for host := range hosts {
			values = append(values, host)
		}
		sort.Strings(values)
		return "", fmt.Errorf("session %s is recorded on multiple hosts (%s); specify an unambiguous session lineage", session, strings.Join(values, ", "))
	}
	for host := range hosts {
		return host, nil
	}
	return "", nil
}

var sessionUUIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type transcriptCommandResult struct {
	Session      string `json:"session"`
	Availability string `json:"availability"`
	Host         string `json:"host,omitempty"`
	Harness      string `json:"harness,omitempty"`
	SourcePath   string `json:"source_path,omitempty"`
	LocalPath    string `json:"local_path,omitempty"`
	ByteCount    int64  `json:"byte_count,omitempty"`
	SHA256       string `json:"sha256,omitempty"`
}

func transcriptResult(receipt TranscriptReceipt, localPath string) transcriptCommandResult {
	return transcriptCommandResult{
		Session: receipt.Session, Availability: receipt.Availability,
		Host: receipt.Host, Harness: receipt.Harness,
		SourcePath: receipt.SourcePath, LocalPath: localPath,
		ByteCount: receipt.ByteCount, SHA256: receipt.SHA256,
	}
}

func (a *app) shuttleTranscriptCmd() *cobra.Command {
	var hostFlag string
	shuttleTranscriptCmd := &cobra.Command{
		Use:   "transcript [session-id[@host]]",
		Short: "Session transcripts: a session's file, and the search index",
		Long: `With a session ID, print that session's native transcript path, materializing a
remote transcript into the local cache, for jq, rg or tail. Pass --host <name>
or <session-id>@<host> to resolve a session on a remote host that is not in the
Shuttle dispatch ledger. shuttle show <session> reads the conversation; shuttle
find searches it.

The subcommands keep the transcript search index and its backends.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 0 {
				if cmd.Flags().Changed("host") {
					return fmt.Errorf("--host requires a session ID")
				}
				if a.env.Getenv("SHUTTLE_DAEMON_CALL") == "" {
					fmt.Fprintln(a.env.Stderr, "note: the spoken transcript is now `shuttle listen`")
				}
				return a.spokenTranscript(cmd)
			}
			if err := refuseFlags(cmd, "is for the spoken transcript, not a session ID", "date", "fiber", "since", "recorder"); err != nil {
				return err
			}
			sessionArg, inlineHost, hasAt := strings.Cut(args[0], "@")
			inlineHost = strings.TrimSpace(inlineHost)
			if hasAt && inlineHost == "" {
				return fmt.Errorf("invalid session ID %q: empty host after @", args[0])
			}
			if !sessionUUIDPattern.MatchString(sessionArg) {
				return fmt.Errorf("invalid session ID %q: expected a UUID", args[0])
			}
			host := strings.TrimSpace(hostFlag)
			if inlineHost != "" {
				if host != "" && host != inlineHost {
					return fmt.Errorf("conflicting hosts: --host %q vs @%s", host, inlineHost)
				}
				host = inlineHost
			}
			if host == "" {
				var err error
				host, err = a.transcriptHost(sessionArg)
				if err != nil {
					return err
				}
			}
			receipt, err := a.fetchTranscriptReceipt(sessionArg, host)
			if err != nil {
				return err
			}
			if receipt.Session == "" {
				receipt.Session = sessionArg
			}
			if a.json {
				return a.runTranscriptJSON(receipt)
			}
			switch receipt.Availability {
			case "available_local":
				path := receipt.SourcePath
				if path == "" {
					return fmt.Errorf("transcript %s is available_local but daemon returned no native path", sessionArg)
				}
				fmt.Fprintln(a.env.Stdout, path)
				return nil
			case "available_remote":
				path, err := a.fetchRemoteTranscript(receipt)
				if err != nil {
					return fmt.Errorf("transferring transcript %s from %s: %w", sessionArg, receipt.Host, err)
				}
				fmt.Fprintln(a.env.Stdout, path)
				return nil
			case "identity_pending", "host_unreachable", "transcript_missing":
				return fmt.Errorf("transcript %s: %s", sessionArg, receipt.Availability)
			default:
				if receipt.Availability == "" {
					return fmt.Errorf("transcript %s: daemon returned no availability state", sessionArg)
				}
				return fmt.Errorf("transcript %s: %s", sessionArg, receipt.Availability)
			}
		},
	}
	shuttleTranscriptCmd.Flags().StringVar(&hostFlag, "host", "", "Remote host that owns the session (bypasses the Shuttle dispatch ledger)")
	addSpokenTranscriptFlags(shuttleTranscriptCmd)
	for _, flag := range []string{"date", "fiber", "since", "recorder"} {
		_ = shuttleTranscriptCmd.Flags().MarkHidden(flag)
	}
	shuttleTranscriptCmd.AddCommand(
		a.renamed(a.transcriptSearchCmd(), "shuttle find --transcripts"),
		a.transcriptIndexCmd(),
		a.transcriptPushCmd(),
		a.transcriptScopeCmd(),
		a.transcriptServeCmd(),
		a.transcriptStoreCmd(),
	)
	return shuttleTranscriptCmd
}

func (a *app) runTranscriptJSON(receipt TranscriptReceipt) error {
	if receipt.Availability != "available_remote" {
		localPath := ""
		if receipt.Availability == "available_local" {
			localPath = receipt.SourcePath
		}
		return a.outputJSON(transcriptResult(receipt, localPath))
	}
	path, err := a.fetchRemoteTranscript(receipt)
	if err != nil {
		return err
	}
	// JSON consumers receive both the resolution receipt and the materialized
	// ordinary path; source_path remains the authoritative native location.
	return a.outputJSON(transcriptResult(receipt, path))
}
