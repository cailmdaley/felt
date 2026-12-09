package shuttlecli

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	mathrand "math/rand"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"runtime"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/cailmdaley/felt/internal/clistreams"
	"github.com/cailmdaley/felt/internal/feltcli"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/progstatus"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/spf13/cobra"
)

// Version is the release version main stamps with SetVersionInfo before any
// command runs; versionLine is the root's --version text built from it.
var (
	Version     = "dev"
	versionLine string
)

// releaseDownloadBase is where release archives are published, one directory
// per tag.
var releaseDownloadBase = "https://github.com/cailmdaley/felt/releases/download"

func SetVersionInfo(v, commit, date string) {
	Version = v
	if commit == "none" {
		commit = vcsRevision()
	}
	switch {
	case commit == "":
		versionLine = v
	case date == "unknown":
		versionLine = fmt.Sprintf("%s (%s)", v, commit)
	default:
		versionLine = fmt.Sprintf("%s (%s, built %s)", v, commit, date)
	}
}

func vcsRevision() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return ""
	}
	revision, dirty := "", false
	for _, setting := range info.Settings {
		switch setting.Key {
		case "vcs.revision":
			revision = setting.Value
		case "vcs.modified":
			dirty = setting.Value == "true"
		}
	}
	if len(revision) > 12 {
		revision = revision[:12]
	}
	if revision != "" && dirty {
		revision += "-dirty"
	}
	return revision
}

const (
	groupWork    = "work"
	groupMore    = "more"
	groupOperate = "operate"
)

const rootLong = `Shuttle runs agent work written down as felt fibers. A fiber with a
shuttle: block is a constitution its owning host's daemon can dispatch; without
one it is a note. Writes validate before touching disk and work offline; a
fiber another host owns routes to that host's daemon.

The worker's loop:
  shuttle find "<words>"              fibers and session transcripts
  shuttle thread <parent> "<ask>"     a child constitution, armed
  shuttle arm <fiber>                 make it run, from any state
  shuttle set <fiber> key=value       its agent, host, schedule, role, ...
  shuttle message <fiber> "..."       reach its worker
  shuttle close --post "<conclusion>" done; handoff, ask or rest otherwise`

// app is one shuttle invocation: the process surface it runs against, the
// root's persistent flags, and the machine probes and clocks its commands
// call. Commands read env vars, the home and working directories,
// executables and the standard streams through a.env, never through package
// os; tests replace a probe on their own app.
type app struct {
	// eventsLockWait bounds how long an event append waits for the stream's
	// rotation lock before dropping its line.
	eventsLockWait time.Duration
	// sentCopyLockWait bounds how long a send waits for the copy store's
	// lock before recording itself without copies (sent_copies.go).
	sentCopyLockWait time.Duration
	// hookCopyBudget is the deadline a SendUserFile hook's copies are taken
	// by, lock wait included.
	hookCopyBudget time.Duration

	env           *sysenv.Env
	json          bool   // --json
	dir           string // -C
	fiberPathHint string // --fiber-path

	// osHostname is os.Hostname, the last tier of resolveOwnHost.
	osHostname func() (string, error)
	// hostGOOS is runtime.GOOS: the host platform for terminals and supervisors.
	hostGOOS string
	// terminals holds the host's observation/stop backends, resolved lazily.
	terminals          []terminalBackend
	rexTailnetListener func() bool
	rexTitleHelper     func() string
	// detectTmuxOrigin reports which launchd coalition owns the tmux server.
	detectTmuxOrigin func() tmuxOriginReport
	// loginEnvCapture is the login-shell capture installDaemonSupervisor uses.
	loginEnvCapture func() loginEnv
	// daemonLifecycleOwnerCheck refuses a daemon port another process owns.
	daemonLifecycleOwnerCheck func(hostSettings) error
	// execDaemonRelease replaces this process with the daemon release;
	// runDaemonReleaseVersion runs its version command.
	execDaemonRelease       func(path string, args ...string) error
	runDaemonReleaseVersion func(path string) error
	// daemonSignalPID signals the daemon owner daemon stop targets;
	// daemonPause is the wait between its checks.
	daemonSignalPID func(pid int, signal syscall.Signal) error
	daemonPause     func(time.Duration)
	// daemonLifecycleTimeout bounds the local lifecycle POST (resume, accept,
	// rest); it outlasts the Poller call that serves it (daemonPostTimeout).
	daemonLifecycleTimeout time.Duration
	// eventNow and eventRand stamp and break ties between hook events.
	boardEntropy      io.Reader
	eventNow          func() time.Time
	eventRand         func() int
	eventReceiverPID  func() int
	eventProcessBirth func(int) string
	// programStatusTTY resolves the receiver's tty; programStatusWrite attempts
	// one nonblocking report. The default writer refuses isolated environments.
	programStatusTTY   func(int) string
	programStatusWrite func(string, []byte) error
	// httpProxy picks the proxy for a daemon request that is not the local
	// socket: net/http's ProxyFromEnvironment.
	httpProxy func(*http.Request) (*url.URL, error)
	// versionProbeTimeout bounds each `shuttle --version` the binary receipt
	// runs against a candidate executable.
	versionProbeTimeout time.Duration
	// version is this CLI's release version (Version); releaseDownloadBase
	// is where `shuttle daemon upgrade` fetches the matching daemon archive.
	version             string
	releaseDownloadBase string
}

func newApp(env *sysenv.Env) *app {
	a := &app{
		env:                       env,
		osHostname:                os.Hostname,
		hostGOOS:                  runtime.GOOS,
		daemonLifecycleOwnerCheck: checkResolvedDaemonPortOwner,
		daemonSignalPID:           signalDaemonPID,
		daemonPause:               time.Sleep,
		eventsLockWait:            30 * time.Second,
		sentCopyLockWait:          sentCopyLockWait,
		hookCopyBudget:            hookCopyBudget,
		daemonLifecycleTimeout:    daemonPostTimeout,
		boardEntropy:              rand.Reader,
		eventNow:                  time.Now,
		eventReceiverPID:          messaging.HookReceiverPID,
		eventProcessBirth:         messaging.ProcessBirthToken,
		eventRand:                 func() int { return mathrand.Intn(32768) },
		httpProxy:                 http.ProxyFromEnvironment,
		versionProbeTimeout:       3 * time.Second,
		version:                   Version,
		releaseDownloadBase:       releaseDownloadBase,
	}
	a.programStatusTTY = func(pid int) string { return messaging.ProcessTTY(pid, a.env.EUID()) }
	a.programStatusWrite = func(path string, b []byte) error {
		if !a.env.Live() {
			return errors.New("terminal program status requires a live environment")
		}
		return progstatus.Write(path, b)
	}
	a.rexTailnetListener = func() bool { return probeRexTailnetListener("http://127.0.0.1:7297/") }
	a.rexTitleHelper = func() string { return probeRexTitleHelper(a.env) }
	a.detectTmuxOrigin = a.probeTmuxOrigin
	a.loginEnvCapture = a.captureLoginEnv
	a.execDaemonRelease = a.execRelease
	a.runDaemonReleaseVersion = a.runReleaseVersion
	return a
}

// NewRootCmd builds a fresh shuttle command tree bound to env.
func NewRootCmd(env *sysenv.Env) *cobra.Command { return newApp(env).rootCmd() }

func (a *app) rootCmd() *cobra.Command {
	root := &cobra.Command{
		Use:     "shuttle",
		Short:   "Agent dispatch, orchestration, and host operations",
		Long:    rootLong,
		Version: versionLine,
		CompletionOptions: cobra.CompletionOptions{
			HiddenDefaultCmd: true,
		},
		SilenceErrors: true,
		PersistentPreRunE: func(cmd *cobra.Command, args []string) error {
			if err := cmd.ValidateRequiredFlags(); err != nil {
				return err
			}
			if err := cmd.ValidateFlagGroups(); err != nil {
				return err
			}
			cmd.SilenceUsage = true
			return nil
		},
	}
	root.AddGroup(
		&cobra.Group{ID: groupWork, Title: "Work:"},
		&cobra.Group{ID: groupMore, Title: "More:"},
		&cobra.Group{ID: groupOperate, Title: "Operate:"},
	)
	root.SetHelpCommandGroupID(groupOperate)
	root.PersistentFlags().BoolVarP(&a.json, "json", "j", false, "Output in JSON format")
	root.PersistentFlags().StringVar(&a.fiberPathHint, "fiber-path", "", "Exact namespace path for a resolved write (verified against its UID when present)")
	root.PersistentFlags().StringVarP(&a.dir, "store", "C", "", "Felt store root (directory containing .felt/)")
	in := func(group string, commands ...*cobra.Command) {
		for _, command := range commands {
			command.GroupID = group
			root.AddCommand(command)
		}
	}
	in(groupWork,
		a.findCmd(),
		a.wrapShowForFiles(a.wrapShowForTranscripts(feltcli.NewShowCmd(a.env, a.shuttleViewOptions()))),
		a.statusCmd(),
		a.boardCmd(),
		a.threadsCmd(),
		a.shuttleSessionsCmd(),
		a.threadCmd(),
		a.armCmd(),
		a.setCmd(),
		a.closeCmd(),
		a.askCmd(),
		a.shuttleHandoffCmd(),
		a.restCmd(),
		a.shuttleMessageCmd(),
		a.postCmd(),
		a.shuttleSendFileCmd(),
	)
	in(groupMore,
		a.pauseCmd(),
		a.takeCmd(),
		a.shuttleInboxCmd(),
		a.shuttleSayCmd(),
		a.listenCmd(),
		a.shuttleMeetingCmd(),
		a.shuttleAgentsCmd(),
		a.changeCmd(),
		a.captureCmd(),
		a.shuttleDispatchCmd(),
		a.killCmd(),
	)
	in(groupOperate,
		a.shuttleDaemonCmd(),
		a.shuttleHostCmd(),
		a.remotesCmd(),
		a.doctorCmd(),
		a.shuttleVersionCmd(),
		a.attachCmd(),
		a.uninstallShuttleCmd(),
		a.shuttleTranscriptCmd(),
		a.channelsCmd(),
	)
	// Renamed verbs: hidden, still working, each naming what replaced it.
	for _, command := range []*cobra.Command{
		a.renamed(a.installCmd(), "shuttle arm"),
		a.renamed(a.repeatCmd(), "shuttle arm --schedule"),
		a.renamed(a.resumeCmd(), "shuttle arm"),
		a.renamed(a.reopenCmd(), "shuttle arm"),
		a.renamed(a.setAgentCmd(), "shuttle set <fiber> agent=… effort=… chrome=… project_dir=…"),
		a.renamed(a.setHostCmd(), "shuttle set <fiber> host=…"),
		a.renamed(a.setOutcomeCmd(), "shuttle set <fiber> outcome=…"),
		a.renamed(a.reshapeCmd(), "shuttle set <fiber> kind=… schedule=… tz=…"),
		a.renamed(a.roleCmd(), "shuttle set <fiber> role=…"),
		a.renamed(a.seatCmd(), "shuttle set <fiber> seat=true|false"),
		a.renamed(a.channelCmd(), "shuttle set <fiber> channel=…"),
		a.renamed(a.adoptCmd(), "shuttle take"),
		a.renamed(a.claimCmd(), "shuttle take"),
		a.renamed(a.migrateCmd(), "shuttle take"),
		a.renamed(a.psCmd(), "shuttle status --workers"),
		a.renamed(a.tapestryCmd(), "shuttle status <fiber>"),
		a.renamed(a.shuttleSnapshotCmd(), "shuttle daemon snapshot"),
		a.renamed(a.remoteControlCmd(), "shuttle daemon remote-control"),
		a.renamed(a.rexSetupCmd(), "shuttle host rex-setup"),
		a.renamed(a.shuttleCheckCmd(), "shuttle doctor --store"),
		a.renamed(a.validateIdentityCmd(), "shuttle doctor --identity"),
		a.renamed(a.shuttleVoicesCmd(), "shuttle say --voices"),
		a.renamed(a.shuttleSentFilesCmd(), "shuttle board --files"),
		a.renamed(feltcli.NewRolesCmd(a.env, a.shuttleViewOptions()), "felt roles"),
		a.renamed(feltcli.NewLsCmd(a.env, a.shuttleViewOptions()), "felt ls"),
	} {
		command.GroupID = ""
		root.AddCommand(command)
	}
	// Plumbing the daemon and harness hooks call.
	for _, command := range []*cobra.Command{
		a.migrateDocumentsCmd(),
		a.standingTransitionCmd(),
		a.patchDocumentCmd(),
		a.shuttleContractCmd(),
		a.processIdentityCmd(),
		a.scanChangesCmd(),
		a.scanSubstoresCmd(),
		a.contextMailboxCmd(),
		a.threadSignalCurrentCmd(),
		a.hookCmd(),
		a.markRuntimeCmd(),
		a.idleWatchCmd(),
		a.resolveDirCmd(),
	} {
		command.Hidden, command.GroupID = true, ""
		root.AddCommand(command)
	}
	clistreams.Bind(root, a.env.Stdin, a.env.Stdout, a.env.Stderr)
	return root
}

// Execute runs the shuttle binary. Every process that can deliver an entry
// asking for an idle notice (a send, a fiber hook's claim, a consume) starts
// the notice's watcher.
func Execute() {
	env := sysenv.OS()
	messaging.SpawnIdleWatcher = newApp(env).spawnIdleWatcher
	os.Exit(Run(env, os.Args[1:]))
}

// Run executes one shuttle invocation with args in env and returns its exit
// code, printing a failure to env's stderr.
func Run(env *sysenv.Env, args []string) int {
	root := NewRootCmd(env)
	if args == nil {
		args = []string{}
	}
	root.SetArgs(args)
	return exitCode(env, root.Execute())
}

func exitCode(env *sysenv.Env, err error) int {
	if err == nil {
		return 0
	}
	fmt.Fprintln(env.Stderr, err)
	var exitErr *cliExitError
	if errors.As(err, &exitErr) {
		return exitErr.code
	}
	return 1
}

type cliExitError struct {
	code int
	err  error
}

func (e *cliExitError) Error() string { return e.err.Error() }
func (e *cliExitError) Unwrap() error { return e.err }

func init() {
	cobra.EnableTraverseRunHooks = true
	cobra.EnableCommandSorting = false // help lists verbs in the order root.go reads them
}

func (a *app) outputJSON(data interface{}) error {
	enc := json.NewEncoder(a.env.Stdout)
	enc.SetIndent("", "  ")
	if v := reflect.ValueOf(data); v.Kind() == reflect.Slice && v.IsNil() {
		data = reflect.MakeSlice(v.Type(), 0, 0).Interface()
	}
	return enc.Encode(data)
}
