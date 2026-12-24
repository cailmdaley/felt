package shuttlecli

import (
	"context"
	"io"

	"github.com/cailmdaley/felt/internal/quota"
	"github.com/spf13/cobra"
)

func (a *app) shuttleQuotaCmd() *cobra.Command {
	var noNetwork bool
	cmd := &cobra.Command{
		Use:   "quota",
		Short: "Report live subscription headroom across installed harnesses",
		Long: `Report live subscription headroom across the active harnesses installed on
this host: Claude Max (OAuth usage API), Antigravity (agy usage --json), and
GitHub Copilot (Pi auth credentials).

Each provider is probed concurrently; missing binaries, missing credentials, or
unreachable endpoints are reported cleanly without failing the command.
Pass --json for structured output or --no-network to inspect local auth only.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			report := a.collectQuota(cmd.Context(), noNetwork)
			if a.json {
				return a.outputJSON(report)
			}
			_, err := io.WriteString(a.env.Stdout, quota.Format(report, a.eventNow().UTC()))
			return err
		},
	}
	cmd.Flags().BoolVar(&noNetwork, "no-network", false, "Skip live network and CLI usage probes; check local credentials only")
	return cmd
}

// collectQuota reads every subscription from this host.
func (a *app) collectQuota(ctx context.Context, noNetwork bool) *quota.Report {
	prober := a.quota
	prober.Env, prober.GOOS, prober.Proxy = a.env, a.hostGOOS, a.httpProxy
	return prober.Collect(ctx, a.quotaHost(), a.eventNow(), noNetwork)
}

// quotaHost names this host, or the machine when no Shuttle host is configured.
func (a *app) quotaHost() string {
	host, err := a.resolveOwnHost("")
	if err != nil {
		if raw, herr := a.osHostname(); herr == nil {
			host = normalizeHostname(raw)
		}
	}
	return host
}
