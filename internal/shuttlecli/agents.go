package shuttlecli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/atomicfile"
	"github.com/cailmdaley/felt/internal/quota"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// shuttle agents — the registry surface. Shuttle owns the agent registry (the
// single source of truth); these verbs expose it so the networked daemon keeps
// zero registry knowledge of its own:
//
//   - `shuttle agents [--json]`  → the full registry (every record + its
//     axis-constraint metadata). The daemon's GET /api/v1/agents passes the JSON
//     through to the browser's agent picker, which reads effort_levels /
//     chrome_capable / default to build its constrained controls.
//   - `shuttle agents resolve <name> [--effort E] [--chrome] [--ultracode]` → the single
//     effective ResolvedAgent (base record + applied axes), the byte-identical
//     shape `shuttle show -j` emits under shuttle.resolved.agent. The daemon's
//     capture/stash path — the one resolution with no fiber on disk to carry a
//     resolved sub-key — shells this instead of re-implementing the registry.
//   - `shuttle agents init` → seed the user registry file, so extending the
//     built-in set is a file to edit rather than a format to look up.
//   - `shuttle agents effort <agent> <level>|--reset` → set or clear one
//     agent's default_effort override in that file. shuttle is the only structured
//     writer of the grammar; the daemon's POST /api/v1/agents/effort shells it.
//
// The registry is the embedded built-ins with the user registry layered on top
// ($SHUTTLE_AGENTS_FILE, else ~/.config/shuttle/agents.json). Reads touch no felt
// store, so no -C / --store context is required.

// listedAgent is one record of `shuttle agents --json`: the record and the
// model it launches on this host, named with its version for the pickers.
type listedAgent struct {
	shuttle.AgentRecord
	ModelName string `json:"model_name,omitempty"`
}

func (a *app) shuttleAgentsCmd() *cobra.Command {
	var agentsSourceFilter string
	shuttleAgentsCmd := &cobra.Command{
		Use:   "agents",
		Short: "List the agent registry Shuttle owns (the single source of truth)",
		Long: `Print the effective agent registry — every base agent and alias with its
axis-constraint metadata (effort_levels, default_effort, chrome_capable).

The registry is the built-in set with the user registry layered on top
($SHUTTLE_AGENTS_FILE, else ~/.config/shuttle/agents.json). The table marks each
record — * default, u user-provided, blank built-in — and closes with a footer
on stderr naming what loaded from where. --source filters to one layer.

The user file defaults to builtins: "merge". Set builtins: "restrict" in its
envelope to make the listed records the complete registry for one host. Its
"overrides" block patches one field of any resolved agent (see ` + "`agents effort`" + `);
the table marks an overridden default as default=<level>(override).

The file's "auto" entry lists the agents Shuttle chooses among for a fiber whose
block names none (marked auto; see ` + "`agents choose`" + `). Without it such a fiber
runs the default agent.

Beside the model a record names, the table gives the one it launches on this
host with its version (model_name in the JSON): what Claude Code's or Codex's own
catalog says an alias runs, or the alias where no catalog does.

--json emits the bare array the daemon's GET /api/v1/agents serves to the
browser's agent picker, and nothing else: no footer, no warnings, either
stream.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			switch agentsSourceFilter {
			case "", shuttle.SourceBuiltin, shuttle.SourceUser:
			default:
				return fmt.Errorf("--source must be %q or %q, got %q",
					shuttle.SourceBuiltin, shuttle.SourceUser, agentsSourceFilter)
			}

			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return fmt.Errorf("loading agent registry: %w", err)
			}

			records := reg.Records()
			if agentsSourceFilter != "" {
				filtered := make([]shuttle.AgentRecord, 0, len(records))
				for _, rec := range records {
					if rec.Source == agentsSourceFilter {
						filtered = append(filtered, rec)
					}
				}
				records = filtered
			}

			// --json is a machine surface and stays silent apart from the array. Not
			// merely "stdout stays clean": the daemon shells this verb through
			// Shuttle.CLI.run, which always sets stderr_to_stdout (daemon/lib/shuttle/cli.ex),
			// so a footer on stderr would land inside the bytes it hands to
			// Jason.decode and empty the browser's agent picker. Provenance and
			// warnings are for a person reading a terminal — they ride the table.
			if a.json {
				listed := make([]listedAgent, len(records))
				for i, rec := range records {
					listed[i] = listedAgent{AgentRecord: rec, ModelName: reg.ModelName(rec)}
				}
				return a.outputJSON(listed)
			}
			for _, w := range reg.Warnings() {
				fmt.Fprintf(cmd.ErrOrStderr(), "warning: %s\n", w)
			}
			for _, rec := range records {
				if rec.IsAlias() {
					fmt.Fprintf(a.env.Stdout, "%s %-22s → %s%s\n", sourceMarker(rec), rec.ID, rec.AliasOf, formatAlias(rec))
					continue
				}
				fmt.Fprintf(a.env.Stdout, "%s %-22s %-11s %-17s %-17s%s\n", sourceMarker(rec), rec.ID, rec.CLI, rec.Model, reg.ModelName(rec), formatConstraints(rec))
			}
			fmt.Fprintln(cmd.ErrOrStderr(), a.registryFooter(reg))
			return nil
		},
	}
	shuttleAgentsCmd.Flags().StringVar(&agentsSourceFilter, "source", "",
		"Show only records from one layer: builtin | user")
	shuttleAgentsCmd.AddCommand(a.shuttleAgentsResolveCmd())
	shuttleAgentsCmd.AddCommand(a.shuttleAgentsChooseCmd())
	shuttleAgentsCmd.AddCommand(a.shuttleAgentsInitCmd())
	shuttleAgentsCmd.AddCommand(a.shuttleAgentsEffortCmd())
	return shuttleAgentsCmd
}

func (a *app) shuttleAgentsResolveCmd() *cobra.Command {
	var axes shuttle.Axes
	shuttleAgentsResolveCmd := &cobra.Command{
		Use:   "resolve <agent>",
		Short: "Resolve an agent name + axes to its effective record",
		Long: `Resolve an agent name and the requested axes (effort, chrome, ultracode) to the
effective record the daemon launches: base cli/wrapper/model/extra_flags plus
the post-overlay effort/chrome/ultracode/headless. The output shape is identical to
` + "`shuttle show -j`" + `'s shuttle.resolved.agent.

Errors (non-zero exit) on an unknown agent, a dangling alias, or an axis the
agent does not support — so a caller can distinguish a constraint violation
from a successful resolve.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return fmt.Errorf("loading agent registry: %w", err)
			}
			rec, effective, err := reg.Resolve(args[0], axes)
			if err != nil {
				return err
			}
			resolved := reg.NewResolvedAgent(rec, effective)
			if a.json {
				return a.outputJSON(resolved)
			}
			fmt.Fprintf(a.env.Stdout, "id:          %s\n", resolved.ID)
			fmt.Fprintf(a.env.Stdout, "cli:         %s\n", resolved.CLI)
			fmt.Fprintf(a.env.Stdout, "wrapper:     %s\n", resolved.Wrapper)
			if resolved.Provider != "" {
				fmt.Fprintf(a.env.Stdout, "provider:    %s\n", resolved.Provider)
			}
			if resolved.Model != "" {
				fmt.Fprintf(a.env.Stdout, "model:       %s\n", resolved.Model)
			}
			if resolved.Effort != "" {
				fmt.Fprintf(a.env.Stdout, "effort:      %s\n", resolved.Effort)
			}
			fmt.Fprintf(a.env.Stdout, "chrome:      %t\n", resolved.Chrome)
			fmt.Fprintf(a.env.Stdout, "ultracode:   %t\n", resolved.Ultracode)
			fmt.Fprintf(a.env.Stdout, "headless:    %t\n", resolved.Headless)
			if resolved.ExtraFlags != "" {
				fmt.Fprintf(a.env.Stdout, "extra_flags: %s\n", resolved.ExtraFlags)
			}
			return nil
		},
	}
	shuttleAgentsResolveCmd.Flags().StringVar(&axes.Effort, "effort", "",
		"Effort axis token (validated against the agent's effort_levels)")
	shuttleAgentsResolveCmd.Flags().BoolVar(&axes.Chrome, "chrome", false,
		"Enable the chrome axis (claude harness only)")
	shuttleAgentsResolveCmd.Flags().BoolVar(&axes.Ultracode, "ultracode", false,
		"Enable the ultracode axis (claude harness only)")
	return shuttleAgentsResolveCmd
}

func (a *app) shuttleAgentsChooseCmd() *cobra.Command {
	var launch shuttle.Launch
	var reading string
	cmd := &cobra.Command{
		Use:   "choose",
		Short: "Rank the agents Shuttle would run for a fiber that names none",
		Long: `Rank the registry's "auto" agents by what is left of the subscription each
spends, best first:

  "auto": { "agents": ["claude-opus", "agy-neon"], "talk": "pi-neon" }

An allowance is measured as the share left over the share of its week left, so
one that resets soon is spent first; one with 5% or less of any window left
goes last. --after names the agent whose work the launch takes over: an agent of
another family is then preferred, unless it is at under half the pace.
--talk is a session the human talks to: the "talk" agent joins the ranking ahead
of its own family and is preferred the same way when --after is absent. --avoid puts an agent that just failed to begin last.

An --effort an agent lacks becomes its nearest lower level; an agent without a
switch asked for is left out. --reading takes a ` + "`shuttle quota --json`" + ` report
({} for none, which counts every allowance as on pace); without it the
subscriptions are read live.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return fmt.Errorf("loading agent registry: %w", err)
			}
			report := &quota.Report{}
			if reading == "" {
				report = a.collectQuota(cmd.Context(), false)
			} else if err := json.Unmarshal([]byte(reading), report); err != nil && !errors.As(err, new(*json.UnmarshalTypeError)) {
				// A field of the wrong type reads as absent: another host's
				// version may have written it, and a launch waits on the answer.
				return fmt.Errorf("--reading: %w", err)
			}
			choice, err := reg.Choose(launch, report, a.eventNow())
			if err != nil {
				return err
			}
			if a.json {
				return a.outputJSON(choice)
			}
			for _, agent := range choice.Agents {
				fmt.Fprintf(a.env.Stdout, "%-22s %-12s %s\n", agent.ID, agent.CLI, agent.Effort)
			}
			fmt.Fprintln(a.env.Stderr, choice.Why)
			return nil
		},
	}
	cmd.Flags().StringVar(&launch.Axes.Effort, "effort", "", "Effort the fiber sets")
	cmd.Flags().BoolVar(&launch.Axes.Chrome, "chrome", false, "The fiber asks for the browser")
	cmd.Flags().BoolVar(&launch.Axes.Ultracode, "ultracode", false, "The fiber asks for ultracode")
	cmd.Flags().StringVar(&launch.After, "after", "", "Agent whose work this launch takes over")
	cmd.Flags().StringVar(&launch.Avoid, "avoid", "", "Agent that just failed to begin")
	cmd.Flags().BoolVar(&launch.Talk, "talk", false, "The human talks to this session")
	cmd.Flags().StringVar(&reading, "reading", "", "Quota report as JSON (default: read live)")
	return cmd
}

func (a *app) shuttleAgentsInitCmd() *cobra.Command {
	var agentsInitPath string
	var agentsInitForce bool
	shuttleAgentsInitCmd := &cobra.Command{
		Use:   "init",
		Short: "Write a user agent registry seeded from the built-ins",
		Long: `Seed the user agent registry with the built-in records, then edit it.

Writes $SHUTTLE_AGENTS_FILE (else ~/.config/shuttle/agents.json), or --path. Refuses
to overwrite an existing file without --force. The seeded file works every
field across several harnesses — edit it in place.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			path := a.env.Resolve(agentsInitPath)
			if path == "" {
				p, err := shuttle.UserAgentsPath(a.env)
				if err != nil {
					return err
				}
				path = p
			}
			if _, err := os.Stat(path); err == nil && !agentsInitForce {
				return fmt.Errorf("%s already exists (use --force to overwrite)", path)
			}

			builtins, err := shuttle.LoadBuiltinAgentRegistry()
			if err != nil {
				return fmt.Errorf("loading built-in agent registry: %w", err)
			}
			// Provenance is the loader's, not the file's — a seeded record must not
			// claim to be a built-in once it lives in the user layer.
			records := append([]shuttle.AgentRecord{}, builtins.Records()...)
			for i := range records {
				records[i].Source = ""
			}
			payload, err := json.MarshalIndent(map[string]any{
				"version":  1,
				"builtins": shuttle.BuiltinsMerge,
				"agents":   records,
			}, "", "  ")
			if err != nil {
				return fmt.Errorf("encoding agent registry: %w", err)
			}

			if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
				return fmt.Errorf("creating %s: %w", filepath.Dir(path), err)
			}
			if err := atomicfile.Write(path, append(payload, '\n'), 0644); err != nil {
				return fmt.Errorf("writing %s: %w", path, err)
			}
			fmt.Fprintln(a.env.Stdout, path)
			return nil
		},
	}
	shuttleAgentsInitCmd.Flags().StringVar(&agentsInitPath, "path", "",
		"Write to this path instead of the default user registry location")
	shuttleAgentsInitCmd.Flags().BoolVar(&agentsInitForce, "force", false,
		"Overwrite an existing file")
	return shuttleAgentsInitCmd
}

func (a *app) shuttleAgentsEffortCmd() *cobra.Command {
	var agentsEffortReset bool
	shuttleAgentsEffortCmd := &cobra.Command{
		Use:   "effort <agent> [<level> | --reset]",
		Short: "Set or clear an agent's default effort in the user registry",
		Long: `Set the default effort of any agent — built-in or user — without copying
its record into the user file. Writes an entry in the file's "overrides" block:

  "overrides": { "claude-opus": { "default_effort": "high" } }

An alias resolves to its base agent, and the override is keyed by that id. The
level must be one of the agent's effort_levels. --reset removes the override.
Every other key and record in the file is kept, in order. A missing file is
created; a bare-array file is rewritten in the object form.`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			level := ""
			if len(args) == 2 {
				level = args[1]
			}
			if (level == "") == !agentsEffortReset {
				return fmt.Errorf("give exactly one of <level> or --reset")
			}
			path, id, changed, err := shuttle.SetEffortOverride(a.env, args[0], level)
			if err != nil {
				return err
			}
			switch {
			case !changed:
				fmt.Fprintf(a.env.Stdout, "%s: no override in %s\n", id, path)
			case level == "":
				fmt.Fprintf(a.env.Stdout, "%s: override removed from %s\n", id, path)
			default:
				fmt.Fprintf(a.env.Stdout, "%s: default_effort %s in %s\n", id, level, path)
			}
			return nil
		},
	}
	shuttleAgentsEffortCmd.Flags().BoolVar(&agentsEffortReset, "reset", false,
		"Remove the agent's default_effort override")
	return shuttleAgentsEffortCmd
}

// sourceMarker is the table's leading column: `*` the default agent, `u` a
// user-provided record, blank a built-in.
func sourceMarker(a shuttle.AgentRecord) string {
	switch {
	case a.Default:
		return "*"
	case a.Source == shuttle.SourceUser:
		return "u"
	default:
		return " "
	}
}

// registryFooter states what loaded from where — the answer to "did my file
// load?" without a second command. Stderr, so --json stdout stays parseable.
func (a *app) registryFooter(reg *shuttle.AgentRegistry) string {
	total := len(reg.Records())
	if reg.UserPath() == "" {
		path, err := shuttle.UserAgentsPath(a.env)
		if err != nil {
			path = "~/.config/shuttle/agents.json"
		}
		return fmt.Sprintf("registry: %d builtin, no user file at %s → %d agents",
			reg.BuiltinCount(), path, total)
	}
	user := 0
	for _, rec := range reg.Records() {
		if rec.Source == shuttle.SourceUser {
			user++
		}
	}
	return fmt.Sprintf("registry: %d builtin + %d from %s (builtins: %s) → %d agents",
		reg.BuiltinCount(), user, reg.UserPath(), reg.BuiltinsMode(), total)
}

func formatConstraints(a shuttle.AgentRecord) string {
	var parts []string
	if len(a.EffortLevels) > 0 {
		parts = append(parts, "effort="+strings.Join(a.EffortLevels, ","))
	}
	if a.DefaultEffortSource == shuttle.DefaultEffortOverride {
		parts = append(parts, "default="+a.DefaultEffort+"(override)")
	}
	if a.ChromeCapable {
		parts = append(parts, "chrome")
	}
	if a.Auto {
		parts = append(parts, "auto")
	}
	if len(parts) == 0 {
		return ""
	}
	return "  [" + strings.Join(parts, " ") + "]"
}

func formatAlias(a shuttle.AgentRecord) string {
	var parts []string
	if a.Axes != nil {
		if a.Axes.Effort != "" {
			parts = append(parts, "effort="+a.Axes.Effort)
		}
		if a.Axes.Chrome {
			parts = append(parts, "chrome")
		}
		if a.Axes.Ultracode {
			parts = append(parts, "ultracode")
		}
		if a.Axes.Headless {
			parts = append(parts, "headless")
		}
	}
	if a.Auto {
		parts = append(parts, "auto")
	}
	if len(parts) == 0 {
		return ""
	}
	return "  +[" + strings.Join(parts, " ") + "]"
}
