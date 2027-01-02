package shuttlecli

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// The general verbs: arm (make a fiber run, from whatever state it is in),
// set (one door for a constitution's fields) and take (make this live session
// a fiber's worker). Each is a front over the narrow writers it chooses
// between, which keep their own validation, locking and owner routing; the
// daemon's /api/v1/lifecycle route still names those writers, so a host on
// this CLI and a host on an older one drive each other unchanged.

// renamed hides a verb whose job a general verb or flag now does. It still
// runs, and says once on stderr what replaced it, except when the daemon
// shells it (the daemon's stderr merges into what it reads).
func (a *app) renamed(cmd *cobra.Command, replacement string) *cobra.Command {
	cmd.Hidden = true
	prev := cmd.PreRunE
	cmd.PreRunE = func(c *cobra.Command, args []string) error {
		if a.env.Getenv("SHUTTLE_DAEMON_CALL") == "" {
			fmt.Fprintf(a.env.Stderr, "note: `%s` is now `%s`\n", c.CommandPath(), replacement)
		}
		if prev != nil {
			return prev(c, args)
		}
		return nil
	}
	return cmd
}

// delegate runs a narrow writer with args and flags, as if typed after
// `shuttle`. Persistent flags (-C, --json, --fiber-path) live on the app and
// carry over by themselves.
func delegate(parent, cmd *cobra.Command, args []string, flags ...string) error {
	(&cobra.Command{Use: "shuttle"}).AddCommand(cmd)
	cmd.SetContext(parent.Context())
	if err := cmd.ParseFlags(flags); err != nil {
		return err
	}
	return cmd.RunE(cmd, args)
}

// ---- arm --------------------------------------------------------------------

func (a *app) armCmd() *cobra.Command {
	var projectDir, agent, host, schedule, tz string
	var draft, carry, local bool
	cmd := &cobra.Command{
		Use:   "arm <fiber>",
		Short: "Make a fiber run, from whatever state it is in",
		Long: `Arms the fiber (status: active) so its owning daemon dispatches it, choosing
by what it finds:

  no shuttle: block   adds one, born on this host (or --host) and armed;
                      --schedule makes it standing, on a cron schedule
  a draft or resting  arms it; a standing constitution resumes its schedule
                      from its next tick
  armed               re-arms it; a standing run waiting on review concludes
  closed              clears the verdict and arms it again

--draft stops short of arming: a new block lands in Drafts, and a closed fiber
reopens there. A new block needs --project-dir, the worker's directory (an
existing directory on the owning host); on an existing block --project-dir
sets it in the same step. --agent and --schedule on an existing block are
written first, as 'shuttle set' writes them; moving it to another host is
'shuttle set <fiber> host=<host>'.

A fiber another host owns is judged by the owner's copy, since this host's
Git mirror may predate a close or a reopen there; the change routes to that
host's daemon, which applies it to its own copy, and the mirror is never
written.`,
		Example: `  shuttle arm analysis/scratch --project-dir "$PWD"
  shuttle arm digest --schedule "0 9 * * 1-5" --tz Europe/Paris --project-dir "$PWD"
  shuttle arm analysis/scratch --draft --project-dir "$PWD"
  shuttle arm analysis/scratch                     # reopen, resume or re-arm`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			fiber := args[0]
			f, _, err := a.shuttleResolveFiber(fiber, false)
			if err != nil {
				return err
			}
			block, installed, err := shuttle.BlockOf(f)
			if err != nil {
				return err
			}
			changed := cmd.Flags().Changed
			if changed("tz") && !changed("schedule") && !installed {
				return fmt.Errorf("--tz needs --schedule")
			}

			if carry {
				if draft {
					return fmt.Errorf("--carry sends this host's copy with a launch, and --draft launches nothing")
				}
				if err := a.refuseUnsentCarry(cmd, fiber); err != nil {
					return err
				}
			}
			localFlag := func(flags []string) []string { return appendBool(flags, local, "--local") }

			if !installed {
				if changed("schedule") {
					if draft {
						return fmt.Errorf("a standing constitution is born armed; arm it, then `shuttle pause %s` to hold it", fiber)
					}
					flags := []string{"--schedule", schedule, "--project-dir", projectDir}
					flags = appendFlag(flags, changed("tz"), "--tz", tz)
					flags = appendFlag(flags, agent != "", "--model", agent)
					flags = appendFlag(flags, host != "", "--host", host)
					return delegate(cmd, a.repeatCmd(), args, localFlag(flags)...)
				}
				var flags []string
				flags = appendFlag(flags, changed("project-dir"), "--project-dir", projectDir)
				flags = appendFlag(flags, agent != "", "--model", agent)
				flags = appendFlag(flags, host != "", "--host", host)
				// install refuses a closed fiber; a draft install reopens it,
				// and arming follows.
				closed := f.Status == felt.StatusClosed
				if draft || closed {
					flags = append(flags, "--disabled")
				}
				if err := delegate(cmd, a.installCmd(), args, localFlag(flags)...); err != nil || draft {
					return err
				}
				if closed {
					return delegate(cmd, a.resumeCmd(), args, localFlag(nil)...)
				}
				// A daemon's first start holds launches, so this is where
				// someone's first task would wait without a word.
				if owner, err := a.resolveOwnHost(host); err == nil && !local && a.ownerBootQuarantine(owner) {
					a.printBootHold(owner, fiber)
				}
				return nil
			}

			if host != "" && host != block.Host {
				return fmt.Errorf("%s belongs to %s; `shuttle set %s host=%s` moves it", fiber, block.Host, fiber, host)
			}
			if agent != "" {
				if err := delegate(cmd, a.setAgentCmd(), []string{fiber, agent}, localFlag(nil)...); err != nil {
					return err
				}
			}
			if changed("schedule") || changed("tz") {
				reshape := []string{fiber}
				if block.Kind != "standing" {
					reshape = append(reshape, "standing")
				}
				flags := appendFlag(nil, changed("schedule"), "--schedule", schedule)
				flags = appendFlag(flags, changed("tz"), "--tz", tz)
				if err := delegate(cmd, a.reshapeCmd(), reshape, localFlag(flags)...); err != nil {
					return err
				}
			}

			status := f.Status
			if !local {
				status = a.ownerStatus(f)
			}
			switch {
			case status == felt.StatusClosed:
				flags := appendFlag(nil, changed("project-dir"), "--project-dir", projectDir)
				flags = appendBool(flags, draft, "--as-draft")
				flags = appendBool(flags, carry, "--carry")
				return delegate(cmd, a.reopenCmd(), args, localFlag(flags)...)
			case draft && status == felt.StatusActive:
				return fmt.Errorf("%s is armed; `shuttle pause %s` makes it a draft", fiber, fiber)
			case draft:
				if changed("project-dir") {
					if err := delegate(cmd, a.setAgentCmd(), args, localFlag([]string{"--project-dir", projectDir})...); err != nil {
						return err
					}
				}
				fmt.Fprintf(a.env.Stdout, "%s is a draft (status: %s)\n", fiber, shuttleNonEmpty(status, "unset"))
				return nil
			default:
				flags := appendFlag(nil, changed("project-dir"), "--project-dir", projectDir)
				flags = appendBool(flags, carry, "--carry")
				return delegate(cmd, a.resumeCmd(), args, localFlag(flags)...)
			}
		},
	}
	cmd.Flags().StringVar(&projectDir, "project-dir", "", "Worker cwd, an existing directory on the owning host (stored absolute); required for a new block unless --draft")
	cmd.Flags().StringVar(&agent, "agent", "", "Agent id from 'shuttle agents' (default: the registry default)")
	cmd.Flags().StringVar(&host, "host", "", "Owning daemon for a new block (default: this host)")
	cmd.Flags().StringVarP(&schedule, "schedule", "s", "", "Cron schedule (5-field) that makes it standing")
	cmd.Flags().StringVarP(&tz, "tz", "z", "UTC", "IANA timezone for --schedule")
	cmd.Flags().BoolVar(&draft, "draft", false, "Stop short of arming: land in Drafts (status: open)")
	cmd.Flags().BoolVar(&carry, "carry", false, carryFlagUsage)
	cmd.Flags().BoolVar(&local, "local", false, localFlagUsage)
	return cmd
}

// ownerStatus is f's status on its owning host. A fiber another host owns is
// read there; an owner that cannot be read leaves this copy's status.
func (a *app) ownerStatus(f *felt.Felt) string {
	read, err := a.readStatusOwner(f, true, &statusFeed{})
	if err != nil {
		return f.Status
	}
	return read.Fiber.Status
}

func appendFlag(flags []string, when bool, name, value string) []string {
	if when {
		return append(flags, name, value)
	}
	return flags
}

func appendBool(flags []string, when bool, name string) []string {
	if when {
		return append(flags, name)
	}
	return flags
}

// refuseFlags refuses the first of names the caller set, on a path that would
// not read it; why completes "--<name> ...".
func refuseFlags(cmd *cobra.Command, why string, names ...string) error {
	for _, name := range names {
		if cmd.Flags().Changed(name) {
			return fmt.Errorf("--%s %s", name, why)
		}
	}
	return nil
}

// flagNames lists the flags cmd defines so far, except those named.
func flagNames(cmd *cobra.Command, except ...string) []string {
	var names []string
	cmd.Flags().VisitAll(func(flag *pflag.Flag) {
		if !slices.Contains(except, flag.Name) {
			names = append(names, flag.Name)
		}
	})
	return names
}

// ---- set --------------------------------------------------------------------

// setKeys are the fields `shuttle set` writes, in the order it writes them:
// host last, since moving a constitution hands it to another daemon.
var setKeys = []string{"agent", "effort", "chrome", "ultracode", "swarm", "project_dir", "kind", "schedule", "tz", "role", "seat", "channel", "outcome", "host"}

func (a *app) setCmd() *cobra.Command {
	var local bool
	cmd := &cobra.Command{
		Use:   "set <fiber> [key=value ...]",
		Short: "Read or write a constitution's fields",
		Long: `Writes a constitution's fields, each through the writer that validates it and
routes it to the owning host. With no pairs, prints every settable field and
its current value.

  agent=<id>              the agent that runs it (see 'shuttle agents')
  effort=<level>          the agent's effort; empty for its default
  chrome=true|false       a Claude worker's browser
  ultracode=true|false    Claude Code's ultracode, beside any effort (Claude only)
  swarm=true|false        Antigravity native /swarm coordinator mode
  project_dir=<dir>       the worker's directory on the owning host
  kind=oneshot|standing   standing needs a schedule
  schedule="<cron>"       a standing constitution's schedule (5-field)
  tz=<zone>               the schedule's IANA timezone
  role=<office>[/<person>]  who answers for it; empty clears role and seat.
                          A missing charter is a fiber: felt add roles/<office>
  seat=true|false         a resting seat of its role, in the board's Roles band
  channel=<name>          the board channel it speaks in; empty clears
  outcome=<text>          the card's headline
  host=<host>             move it to that host's daemon (project_dir with it)

Fields apply to the next launch, and no field but host= starts or stops a worker:
moving an active fiber stops its worker on the old host, and the new host
starts one.
Each group of fields is its own write, so a refusal leaves the ones before it
written.`,
		Example: `  shuttle set analysis/scratch
  shuttle set analysis/scratch agent=claude-sonnet effort=high
  shuttle set digest schedule="0 7 * * *" tz=Europe/Paris
  shuttle set analysis/scratch host=cluster project_dir=/work/analysis`,
		Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			fiber := args[0]
			values := map[string]string{}
			for _, pair := range args[1:] {
				key, value, ok := strings.Cut(pair, "=")
				key = strings.ReplaceAll(strings.TrimSpace(key), "-", "_")
				if !ok || !slices.Contains(setKeys, key) {
					return fmt.Errorf("%q is not key=value with a key among %s", pair, strings.Join(setKeys, ", "))
				}
				if _, dup := values[key]; dup {
					return fmt.Errorf("%s is set twice", key)
				}
				values[key] = value
			}
			if len(values) == 0 {
				return a.printSettable(fiber)
			}
			has := func(key string) bool { _, ok := values[key]; return ok }
			withLocal := func(flags ...string) []string { return appendBool(flags, local, "--local") }
			for _, key := range []string{"chrome", "ultracode", "swarm", "seat"} {
				if has(key) {
					if _, err := strconv.ParseBool(values[key]); err != nil {
						return fmt.Errorf("%s must be true or false, got %q", key, values[key])
					}
				}
			}

			if has("agent") || has("effort") || has("chrome") || has("ultracode") || has("swarm") || (has("project_dir") && !has("host")) {
				target := []string{fiber}
				if has("agent") {
					target = append(target, values["agent"])
				}
				flags := appendFlag(nil, has("effort"), "--effort", values["effort"])
				flags = appendBool(flags, has("chrome"), "--chrome="+values["chrome"])
				flags = appendBool(flags, has("ultracode"), "--ultracode="+values["ultracode"])
				flags = appendBool(flags, has("swarm"), "--swarm="+values["swarm"])
				flags = appendFlag(flags, has("project_dir") && !has("host"), "--project-dir", values["project_dir"])
				if err := delegate(cmd, a.setAgentCmd(), target, withLocal(flags...)...); err != nil {
					return err
				}
			}
			if has("kind") || has("schedule") || has("tz") {
				target := []string{fiber}
				if has("kind") {
					target = append(target, values["kind"])
				}
				flags := appendFlag(nil, has("schedule"), "--schedule", values["schedule"])
				flags = appendFlag(flags, has("tz"), "--tz", values["tz"])
				if err := delegate(cmd, a.reshapeCmd(), target, withLocal(flags...)...); err != nil {
					return err
				}
			}
			if has("role") {
				role := strings.TrimSpace(values["role"])
				target, flags := []string{fiber, role}, withLocal()
				if role == "" {
					target, flags = []string{fiber}, withLocal("--clear")
				}
				if err := delegate(cmd, a.roleCmd(), target, flags...); err != nil {
					return err
				}
			}
			if has("seat") {
				on, _ := strconv.ParseBool(values["seat"])
				if err := delegate(cmd, a.seatCmd(), []string{fiber}, withLocal(appendBool(nil, !on, "--clear")...)...); err != nil {
					return err
				}
			}
			if has("channel") {
				name := strings.TrimSpace(values["channel"])
				target, flags := []string{fiber, name}, withLocal()
				if name == "" {
					target, flags = []string{fiber}, withLocal("--clear")
				}
				if err := delegate(cmd, a.channelCmd(), target, flags...); err != nil {
					return err
				}
			}
			if has("outcome") {
				if err := delegate(cmd, a.setOutcomeCmd(), []string{fiber}, withLocal("--outcome", values["outcome"])...); err != nil {
					return err
				}
			}
			if has("host") {
				flags := appendFlag(nil, has("project_dir"), "--project-dir", values["project_dir"])
				if err := delegate(cmd, a.setHostCmd(), []string{fiber, values["host"]}, withLocal(flags...)...); err != nil {
					return err
				}
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&local, "local", false, localFlagUsage)
	return cmd
}

// printSettable prints every field set writes, with the value it holds now.
func (a *app) printSettable(query string) error {
	f, _, err := a.shuttleResolveFiber(query, false)
	if err != nil {
		return err
	}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("fiber %s has no shuttle: block; `shuttle arm %s --project-dir <dir>` adds one", query, query)
	}
	values := map[string]any{
		"agent": block.Agent, "effort": block.Effort, "chrome": block.Chrome, "ultracode": block.Ultracode,
		"swarm": block.Swarm,
		"project_dir": block.ProjectDir, "kind": block.Kind, "role": block.Role,
		"seat": block.Seat, "channel": block.Channel, "outcome": f.Outcome, "host": block.Host,
		"schedule": "", "tz": "",
	}
	if block.Schedule != nil {
		values["schedule"], values["tz"] = block.Schedule.Expr, block.Schedule.TZ
	}
	if a.json {
		return a.outputJSON(values)
	}
	for _, key := range []string{"kind", "agent", "effort", "chrome", "ultracode", "swarm", "host", "project_dir", "schedule", "tz", "role", "seat", "channel", "outcome"} {
		value := fmt.Sprint(values[key])
		if key == "outcome" {
			value = strings.SplitN(value, "\n", 2)[0]
		}
		fmt.Fprintf(a.env.Stdout, "%-12s %s\n", key, value)
	}
	return nil
}

// ---- take -------------------------------------------------------------------

func (a *app) takeCmd() *cobra.Command {
	var from, projectDir, agent, role string
	var rest, draft bool
	terminalFlags := []string{"session-uuid", "rex-session", "rex-block", "tmux-session", "tmux-pane"}
	terminal := map[string]*string{}
	for _, name := range terminalFlags {
		terminal[name] = new(string)
	}
	cmd := &cobra.Command{
		Use:   "take <fiber> [title]",
		Short: "Make this live session the fiber's worker",
		Long: `Binds the conversation you are in to a fiber, without ending it or copying
its context:

  you are a fiber's worker   your session moves to <fiber>, which must carry a
                             shuttle: block and have no live worker; the fiber
                             you held gets a fresh worker from its Status
                             (--rest leaves it Resting, --draft in Drafts)
  you are no fiber's worker  <fiber> is created (titled [title]) when missing,
                             given a block on this host when it has none, and
                             armed with your session as its worker

Both fibers must belong to this host. A claim the daemon cannot confirm leaves
the fiber an unarmed draft, so no second worker launches for it.`,
		Example: `  shuttle take analysis/scratch "Scratch analysis"
  shuttle take analysis/follow-up --rest`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			// A session works a fiber only while that fiber is armed: one whose
			// fiber was closed or put down is free to take another.
			worker := from != ""
			if !worker {
				held, err := a.currentWorkerFiber()
				worker = err == nil && held.Status == felt.StatusActive
			}
			if worker {
				if len(args) > 1 || projectDir != "" || agent != "" || role != "" {
					return fmt.Errorf("you are already a worker: take moves your session to an existing constitution, so [title], --project-dir, --agent and --role do not apply (`shuttle arm %s --draft` gives it a block first)", args[0])
				}
				if err := refuseFlags(cmd, "names a session to bind, and a worker's take moves its own", terminalFlags...); err != nil {
					return err
				}
				flags := appendFlag(nil, from != "", "--from", from)
				flags = appendBool(flags, rest, "--rest")
				flags = appendBool(flags, draft, "--disabled")
				return delegate(cmd, a.migrateCmd(), args[:1], flags...)
			}
			if rest || draft {
				return fmt.Errorf("--rest and --draft say what happens to the fiber you leave; this session works no fiber")
			}
			flags := appendFlag(nil, projectDir != "", "--project-dir", projectDir)
			flags = appendFlag(flags, agent != "", "--agent", agent)
			flags = appendFlag(flags, role != "", "--role", role)
			for _, name := range terminalFlags {
				flags = appendFlag(flags, *terminal[name] != "", "--"+name, *terminal[name])
			}
			return delegate(cmd, a.adoptCmd(), args, flags...)
		},
	}
	cmd.Flags().StringVar(&from, "from", "", "The fiber your session works now (default: detected)")
	cmd.Flags().BoolVar(&rest, "rest", false, "Leave the fiber you held Resting instead of starting a fresh worker on it")
	cmd.Flags().BoolVar(&draft, "draft", false, "Leave the fiber you held in Drafts instead of starting a fresh worker on it")
	cmd.Flags().StringVar(&projectDir, "project-dir", "", "Worker directory for a new block (default: the current directory)")
	cmd.Flags().StringVar(&agent, "agent", "", "Agent id for a new block (default: the registry default)")
	cmd.Flags().StringVar(&role, "role", "", "Role to assign before arming: <office> or <office>/<person>")
	for name, value := range terminal {
		cmd.Flags().StringVar(value, name, "", "The session's own "+name+" (default: detected)")
		if name != "session-uuid" {
			_ = cmd.Flags().MarkHidden(name)
		}
	}
	cmd.MarkFlagsMutuallyExclusive("rest", "draft")
	return cmd
}
