package shuttlecli

import (
	"errors"
	"fmt"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

func (a *app) threadCmd() *cobra.Command {
	var host, agent, projectDir, role, slug string
	var disabled, take, swarm bool
	cmd := &cobra.Command{
		Use:   `thread <parent> "<ask>"`,
		Short: "Create a child constitution under a parent, armed",
		Long: `Create a thread under a constitution and print its new fiber id.
The ask becomes its name and lede, followed by empty Desired State and Status
sections. Host, project_dir and role inherit from the parent unless explicitly
overridden. The agent does not: without --agent, Shuttle chooses one at each
launch (` + "`shuttle agents choose`" + `). Threads are armed (status: active) unless --draft.

The calling session is recorded as the one that asked. The thread's close or
ask wakes that asker alone: the parent's worker when the parent's own session
asked, otherwise the asking session itself, while the parent receives context.
Run from a shell, or with --take, nobody asked, and results arrive as context.

Changing --host requires an explicit --project-dir, even for a draft: paths on
different machines are not interchangeable. Inherited paths are kept verbatim;
explicit paths are validated by the owning daemon for remote threads, never
against this machine. If that daemon cannot be reached, creation keeps the path
verbatim and prints a warning. Runtime, schedule, seat and legacy execution
surface do not inherit. Invalid selections never create or arm a child.

--take creates the thread as a draft, then moves your live session into it
through its owning daemon. The source is armed for a fresh worker. If migration
fails, the child stays a draft. --take cannot be combined with --draft or a
host different from the caller's.

--json prints an object with the new id and uid. An armed thread for a remote
host is created by that host's daemon, which dispatches it on its next poll. A
remote draft made with --draft stays in this store while you write it;
` + "`shuttle arm`" + ` moves it to its owner, which creates and arms it.`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			if take && disabled {
				return fmt.Errorf("--take and --draft are incompatible")
			}
			var source *felt.Felt
			if take {
				var err error
				source, err = a.currentWorkerFiber()
				if err != nil {
					return fmt.Errorf("--take requires an identifiable live worker: %w", err)
				}
			}
			ask := strings.TrimSpace(args[1])
			if ask == "" {
				return fmt.Errorf("ask must not be empty")
			}
			parent, st, err := a.shuttleResolveFiber(args[0], true)
			if err != nil {
				return err
			}
			remoteParent := st == nil
			var unlock func() error
			if !remoteParent {
				parent, unlock, err = lockAndReloadFiber(st, parent)
				if err != nil {
					return err
				}
			} else {
				root, rootErr := felt.ProjectRoot(a.env, a.dir)
				if rootErr != nil {
					return rootErr
				}
				st = felt.NewStorage(root)
			}
			defer func() {
				if unlock != nil {
					unlock()
				}
			}()
			// New paths and thread-parent references use the enclosing namespace,
			// never the sender's project-relative view.
			st = felt.NamespaceStorage(st)
			if !remoteParent {
				canonical, canonicalErr := a.canonicalFiberRef(parent.Path)
				if canonicalErr != nil {
					return canonicalErr
				}
				parent.ID, st = canonical.ID, canonical.Storage
			}
			inherited, ok, err := shuttle.BlockOf(parent)
			if err != nil {
				return err
			}
			if !ok {
				return fmt.Errorf("parent %s has no shuttle: block", parent.ID)
			}
			block := &shuttle.Block{ThreadParent: &shuttle.ThreadParent{UID: parent.UID, Host: inherited.Host, Slug: parent.ID, Name: parent.Name}, Kind: "oneshot", Host: inherited.Host, ProjectDir: inherited.ProjectDir, Role: inherited.Role, Channel: inherited.Channel, Agent: agent, Swarm: swarm}
			if cmd.Flags().Changed("host") {
				block.Host = host
				if host != inherited.Host && !cmd.Flags().Changed("project-dir") {
					return fmt.Errorf("changing host requires --project-dir; the parent's path belongs to %s", inherited.Host)
				}
			}
			if !take {
				block.ThreadParent.AskedBy = a.threadAsker()
			}
			if take {
				own, err := a.resolveOwnHost("")
				if err != nil {
					return err
				}
				if block.Host != own {
					return fmt.Errorf("--take requires the caller's host %q, not %q", own, block.Host)
				}
			}
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return err
			}
			if swarm && block.Agent == "" {
				if def := reg.DefaultSwarmAgent(); def != "" {
					block.Agent = def
					block.Effort = reg.DefaultSwarmEffort(def)
				}
			}
			if cmd.Flags().Changed("role") {
				if !shuttle.ValidRole(role) {
					return fmt.Errorf("--role must be <office> or <office>/<person>, each a slug, got %q", role)
				}
				block.Role = role
			}
			if cmd.Flags().Changed("project-dir") {
				block.ProjectDir, err = a.resolveThreadProjectDir(cmd, args, block.Host, projectDir)
				if err != nil {
					return err
				}
			}
			if !disabled && block.ProjectDir == "" {
				return fmt.Errorf("armed thread requires --project-dir or a parent project_dir")
			}
			if errs := shuttle.Validate(block, reg); len(errs) > 0 {
				return a.printShuttleValidationErrors(errs)
			}
			if !cmd.Flags().Changed("slug") {
				slug, err = felt.GenerateID(ask)
			}
			if err != nil {
				return err
			}
			if err := felt.CheckSlug(slug); err != nil {
				return fmt.Errorf("--slug: %w", err)
			}
			child, err := felt.New(parent.ID+"/"+slug, ask)
			if err != nil {
				return err
			}
			owner := ""
			if !disabled {
				owner, err = a.routeOwnerForCommand(cmd, args, block.Host)
				if err != nil {
					return err
				}
			}
			var childUnlock func() error
			if owner == "" {
				childUnlock, err = st.LockFiber(child.ID)
				if err != nil {
					return err
				}
				if err := st.CheckAvailableID(child.ID); err != nil {
					childUnlock()
					return err
				}
			}
			defer func() {
				if childUnlock != nil {
					childUnlock()
				}
			}()
			child.Body = ask + "\n\n## Desired State\n\n## Status\n"
			child.AddTag("constitution")
			child.Status = felt.StatusActive
			if disabled || take {
				child.Status = felt.StatusOpen
			}
			if cmd.Flags().Changed("role") {
				block.Role = felt.QualifyRole(block.Role, st.Path(child.ID))
			}
			if err := shuttle.SetConfig(child, block); err != nil {
				return err
			}
			if owner != "" {
				// The owner mints the identity and confirms the same write contract
				// as an install or draft transfer.
				child.UID = ""
				if _, err := a.createRemoteFiberWithPath(owner, child, block); err != nil {
					return remoteRouteError(cmd, args, owner, err)
				}
			} else {
				child.Touch(child.CreatedAt)
				st.StampRole(child)
				if err := a.writeFiber(st, child); err != nil {
					return err
				}
			}
			if take {
				child.Path = st.Path(child.ID)
				// The daemon must acquire both document locks during migration.
				childUnlock()
				childUnlock = nil
				unlock()
				unlock = nil
				if _, err := a.migrateWorker(cmd, source, child, false, false); err != nil {
					var uncertain migrationUnconfirmed
					if errors.As(err, &uncertain) {
						return fmt.Errorf("thread %s was created; its assignment is unconfirmed, inspect it before retrying: %w", child.ID, err)
					}
					return fmt.Errorf("thread %s was created but remains a draft; migration failed: %w", child.ID, err)
				}
			}
			if a.json {
				return a.outputJSON(map[string]string{"id": child.ID, "uid": child.UID})
			}
			fmt.Fprintf(a.env.Stderr, "Thread UID: %s %s\n", child.ID, child.UID)
			fmt.Fprintln(a.env.Stdout, child.ID)
			return nil
		},
	}
	cmd.Flags().StringVar(&host, "host", "", "Owning daemon (default: parent's host)")
	cmd.Flags().StringVar(&agent, "agent", "", "Agent id (default: Shuttle chooses at each launch)")
	cmd.Flags().StringVar(&projectDir, "project-dir", "", "Worker cwd; required when changing host")
	cmd.Flags().StringVar(&role, "role", "", "Role: <office> or <office>/<person> (default: parent's role; a bare office takes this checkout's felt.person)")
	cmd.Flags().StringVar(&slug, "slug", "", "Child slug (default: derived from ask)")
	cmd.Flags().BoolVar(&take, "take", false, "Move your live session into the thread and launch a fresh source worker")
	cmd.Flags().BoolVar(&swarm, "swarm", false, "Launch in Antigravity native /swarm coordinator mode (defaults agent to agy-neon at xhigh)")
	cmd.Flags().BoolVar(&disabled, "draft", false, "Create a draft instead of arming it")
	cmd.Flags().BoolVar(&disabled, "disabled", false, "Create a draft instead of arming it (--draft)")
	_ = cmd.Flags().MarkHidden("disabled")
	return cmd
}

// threadAsker is the calling session and the constitution it works, or nil
// when no agent session runs the command (a human's shell, the daemon).
func (a *app) threadAsker() *shuttle.ThreadAsker {
	session := a.messageCaller()
	if session == "" {
		return nil
	}
	asker := &shuttle.ThreadAsker{Session: session}
	if f, err := a.currentWorkerFiber(); err == nil && f != nil {
		asker.Fiber = f.UID
	}
	return asker
}
