package shuttlecli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/transcriptindex"
	"github.com/cailmdaley/felt/internal/transcriptsearch"
	"github.com/spf13/cobra"
)

func (a *app) transcriptPushCmd() *cobra.Command {
	var target string
	var reset, ifConfigured, noIndex bool
	var batchMessages int
	cmd := &cobra.Command{
		Use:   "push",
		Short: "Push incremental transcript deltas to the configured central store",
		Long: `Push new, changed, and deleted messages from this host's local transcript
index to the central search backend configured under "push" in
~/.config/shuttle/search.json (or named with --target).

Checkpoints are saved after every acknowledged batch so offline hosts (such as
a laptop) catch up cleanly once reconnected, and retries are idempotent.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cfg, err := transcriptsearch.LoadConfig(a.env)
			if err != nil {
				return err
			}
			pusher, targetName, err := transcriptsearch.ResolvePushTarget(a.env, cfg, target)
			if err != nil {
				return err
			}
			if pusher == nil {
				if ifConfigured {
					if a.json {
						return a.outputJSON(map[string]any{"configured": false, "up_to_date": true})
					}
					return nil
				}
				return fmt.Errorf("no push target configured in %s (set push.target or pass --target <backend>)", cfg.Path)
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
			if !noIndex {
				ready, err := idx.Ready(ctx)
				if err != nil {
					return err
				}
				if ready {
					roots, err := transcriptindex.Roots(a.env)
					if err != nil {
						return err
					}
					problems, err := idx.CatchUp(ctx, roots, false)
					if err != nil {
						return err
					}
					if !a.json {
						for _, p := range problems {
							fmt.Fprintln(a.env.Stderr, "warning:", p)
						}
					}
				}
			}

			host, err := a.resolveOwnHost("")
			if err != nil {
				return err
			}
			statePath, err := transcriptsearch.PushStateFile(a.env)
			if err != nil {
				return err
			}
			if batchMessages <= 0 && cfg.Push != nil {
				batchMessages = cfg.Push.BatchMessages
			}
			timeout := transcriptsearch.DefaultPushTimeout
			if cfg.Push != nil && cfg.Push.TimeoutSeconds > 0 {
				timeout = time.Duration(cfg.Push.TimeoutSeconds) * time.Second
			}
			pushCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()

			report, err := transcriptsearch.PushIncremental(pushCtx, idx, host, targetName, pusher, transcriptsearch.PushOptions{
				StatePath:     statePath,
				BatchMessages: batchMessages,
				Reset:         reset,
				Now:           a.eventNow,
				TitleFor:      sessionTitleForPush(pushCtx, idx),
				SubagentFor:   subagentDescription,
			})
			if err != nil {
				return err
			}
			if a.json {
				return a.outputJSON(report)
			}
			if report.Batches == 0 {
				fmt.Fprintf(a.env.Stdout, "Up to date with %s (host %s)\n", report.Target, report.Host)
				return nil
			}
			fmt.Fprintf(a.env.Stdout, "Pushed %d files (%d messages, %d deletes) in %d batch(es) to %s (host %s)\n",
				report.FilesSent, report.MessagesSent, report.FilesDeleted, report.Batches, report.Target, report.Host)
			return nil
		},
	}
	cmd.Flags().StringVar(&target, "target", "", "push target backend name (overrides push.target in search.json)")
	cmd.Flags().BoolVar(&reset, "reset", false, "discard saved push checkpoint for this target and re-push everything")
	cmd.Flags().BoolVar(&ifConfigured, "if-configured", false, "exit cleanly without error when no push target is configured")
	cmd.Flags().BoolVar(&noIndex, "no-index", false, "skip local catch-up before pushing")
	cmd.Flags().IntVar(&batchMessages, "batch", 0, "messages per push batch (default 2000)")
	return cmd
}

func (a *app) transcriptScopeCmd() *cobra.Command {
	var backendOverride string
	cmd := &cobra.Command{
		Use:   "scope",
		Short: "Show which hosts and index freshness the active search backend covers",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cfg, err := transcriptsearch.LoadConfig(a.env)
			if err != nil {
				return err
			}
			backendName := cfg.EffectiveBackendName(a.env, backendOverride)
			backend, isLocal, err := transcriptsearch.ResolveBackend(a.env, cfg, backendName)
			if err != nil {
				return err
			}
			localHost, _ := a.resolveOwnHost("")
			ctx, cancel := context.WithTimeout(cmd.Context(), time.Minute)
			defer cancel()

			var scope transcriptsearch.Scope
			if isLocal {
				path, err := transcriptindex.DefaultPath(a.env)
				if err != nil {
					return err
				}
				idx, err := transcriptindex.Open(path)
				if err != nil {
					return err
				}
				defer idx.Close()
				stats, err := idx.Stats(ctx)
				if err != nil {
					return err
				}
				scope = transcriptsearch.Scope{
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
			} else {
				scope, err = backend.Scope(ctx)
				if err != nil {
					return err
				}
				if scope.Backend == "" {
					scope.Backend = backend.Name()
				}
				if scope.Kind == "" {
					scope.Kind = "fleet"
				}
				scope.LocalHost = localHost
			}
			if a.json {
				return a.outputJSON(scope)
			}
			fmt.Fprintln(a.env.Stdout, transcriptsearch.FormatScopeLine(scope, a.eventNow()))
			for _, h := range scope.Hosts {
				fmt.Fprintf(a.env.Stdout, "  %-24s %6d sessions  %8d messages  %s\n", h.Host, h.Sessions, h.Messages, h.UpdatedAt)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&backendOverride, "backend", "", "search backend override")
	return cmd
}

func (a *app) transcriptServeCmd() *cobra.Command {
	var dir, backendName, listen, tokenEnv, tokenFile string
	cmd := &cobra.Command{
		Use:   "serve",
		Short: "Serve the Protocol v1 transcript search and push HTTP API",
		Long: `Serve the Protocol v1 HTTP API (/v1/search, /v1/push, /v1/scope, /v1/show, /v1/health).

Use --dir to host a self-contained sharded SQLite FTS5 central store (for a
dedicated server or workstation). Use --backend to expose any configured
backend (including an exec plugin) as an HTTP front door for peer hosts.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if (dir == "" && backendName == "") || (dir != "" && backendName != "") {
				return fmt.Errorf("specify exactly one of --dir or --backend")
			}
			var backend transcriptsearch.Backend
			if dir != "" {
				expanded, err := shuttle.ExpandUserPath(a.env, dir)
				if err != nil {
					return err
				}
				backend = transcriptsearch.NewShardStore("central", expanded)
			} else {
				cfg, err := transcriptsearch.LoadConfig(a.env)
				if err != nil {
					return err
				}
				b, isLocal, err := transcriptsearch.ResolveBackend(a.env, cfg, backendName)
				if err != nil {
					return err
				}
				if isLocal {
					return fmt.Errorf("cannot serve the local backend directly; use --dir for a central shard store or name an exec/store/http backend")
				}
				backend = b
			}

			token := ""
			if tokenEnv != "" {
				token = strings.TrimSpace(a.env.Getenv(tokenEnv))
			}
			if token == "" && tokenFile != "" {
				p, err := shuttle.ExpandUserPath(a.env, tokenFile)
				if err != nil {
					return err
				}
				data, err := os.ReadFile(p)
				if err != nil {
					return fmt.Errorf("reading --token-file %s: %w", p, err)
				}
				token = strings.TrimSpace(string(data))
			}

			var ln net.Listener
			var err error
			if strings.HasPrefix(listen, "unix://") {
				sockPath := strings.TrimPrefix(listen, "unix://")
				sockDir := filepath.Dir(sockPath)
				if err := os.MkdirAll(sockDir, 0o700); err != nil {
					return err
				}
				if err := os.Chmod(sockDir, 0o700); err != nil {
					return fmt.Errorf("securing socket dir %s: %w", sockDir, err)
				}
				_ = os.Remove(sockPath)
				ln, err = net.Listen("unix", sockPath)
				if err == nil {
					if chmodErr := os.Chmod(sockPath, 0o600); chmodErr != nil {
						_ = ln.Close()
						return fmt.Errorf("securing socket %s: %w", sockPath, chmodErr)
					}
				}
			} else {
				addr := strings.TrimPrefix(listen, "tcp://")
				hostPart, _, splitErr := net.SplitHostPort(addr)
				if splitErr != nil {
					return fmt.Errorf("invalid listen address %q: %w", listen, splitErr)
				}
				if token == "" && hostPart != "127.0.0.1" && hostPart != "localhost" && hostPart != "::1" {
					return fmt.Errorf("refusing to serve transcripts on non-loopback address %s without a bearer token (--token-env or --token-file)", addr)
				}
				ln, err = net.Listen("tcp", addr)
			}
			if err != nil {
				return fmt.Errorf("listening on %s: %w", listen, err)
			}
			defer ln.Close()

			srv := &http.Server{
				Handler:           transcriptsearch.NewServer(backend, transcriptsearch.ServerOptions{BearerToken: token}),
				ReadHeaderTimeout: 10 * time.Second,
			}
			fmt.Fprintf(a.env.Stdout, "Serving transcript search backend %q on %s\n", backend.Name(), ln.Addr())

			ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			go func() {
				<-ctx.Done()
				shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = srv.Shutdown(shutCtx)
			}()
			if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				return err
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&dir, "dir", "", "directory for the sharded SQLite FTS5 central store")
	cmd.Flags().StringVar(&backendName, "backend", "", "configured backend name to expose over HTTP")
	cmd.Flags().StringVar(&listen, "listen", "127.0.0.1:4747", "listen address (host:port, tcp://host:port, or unix:///path)")
	cmd.Flags().StringVar(&tokenEnv, "token-env", "", "environment variable holding optional bearer auth token")
	cmd.Flags().StringVar(&tokenFile, "token-file", "", "file holding optional bearer auth token")
	return cmd
}

func (a *app) transcriptStoreCmd() *cobra.Command {
	storeCmd := &cobra.Command{
		Use:   "store",
		Short: "Operate directly on a local sharded SQLite FTS5 store directory",
	}

	var applyDir string
	applyCmd := &cobra.Command{
		Use:   "apply",
		Short: "Apply a Protocol v1 PushBatch from stdin into a shard store directory",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if applyDir == "" {
				return fmt.Errorf("--dir is required")
			}
			expanded, err := shuttle.ExpandUserPath(a.env, applyDir)
			if err != nil {
				return err
			}
			raw, err := io.ReadAll(a.env.Stdin)
			if err != nil {
				return err
			}
			var batch transcriptsearch.PushBatch
			if err := json.Unmarshal(raw, &batch); err != nil {
				return fmt.Errorf("decoding PushBatch: %w", err)
			}
			ack, err := transcriptsearch.NewShardStore("store", expanded).Push(cmd.Context(), batch)
			if err != nil {
				return err
			}
			return a.outputJSON(ack)
		},
	}
	applyCmd.Flags().StringVar(&applyDir, "dir", "", "shard store directory")

	var queryDir string
	queryCmd := &cobra.Command{
		Use:   "query",
		Short: "Run a Protocol v1 SearchRequest from stdin against a shard store directory",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if queryDir == "" {
				return fmt.Errorf("--dir is required")
			}
			expanded, err := shuttle.ExpandUserPath(a.env, queryDir)
			if err != nil {
				return err
			}
			raw, err := io.ReadAll(a.env.Stdin)
			if err != nil {
				return err
			}
			var req transcriptsearch.SearchRequest
			if err := json.Unmarshal(raw, &req); err != nil {
				return fmt.Errorf("decoding SearchRequest: %w", err)
			}
			resp, err := transcriptsearch.NewShardStore("store", expanded).Search(cmd.Context(), req)
			if err != nil {
				return err
			}
			return a.outputJSON(resp)
		},
	}
	queryCmd.Flags().StringVar(&queryDir, "dir", "", "shard store directory")

	storeCmd.AddCommand(applyCmd, queryCmd)
	return storeCmd
}
