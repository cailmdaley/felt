package shuttlecli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

const maxLaunchMessageBytes = 64 << 10

type unknownOwnerError struct{ error }

// routeOwnerForCommand returns a remote owner only when the fiber's explicit
// shuttle.host differs from this host and names a remote in the resolved
// fleet: remotes.json or a tailnet peer the local daemon discovered. An
// unknown or malformed fleet entry must fail before an origin-routed endpoint
// can degrade the request to this daemon's local mirror.
//
// Under --local nothing routes: the daemon shells every routing verb with it,
// so a daemon-run verb only ever writes a fiber this host owns, and a
// remote-owned one is refused with ownerMismatchError rather than sent back
// through the daemon.
func (a *app) routeOwnerForCommand(cmd *cobra.Command, args []string, blockHost string) (string, error) {
	owner := strings.TrimSpace(blockHost)
	if owner == "" {
		return "", nil
	}
	own, source, err := a.resolveOwnHostSourced("")
	if err != nil {
		return "", fmt.Errorf("cannot verify fiber %s ownership: %w", args[0], err)
	}
	if owner == own {
		return "", nil
	}
	if localOnly(cmd) {
		return "", ownerMismatchError{fiber: args[0], owner: owner, own: own, source: source, hostFile: a.hostConfigFilePath()}
	}

	// The file answers first, so a configured owner costs no daemon read.
	doc, err := a.loadRemotesFile()
	if err != nil {
		return "", ownerRouteRefusal(cmd, args, owner, fmt.Sprintf("cannot read the configured fleet: %v", err))
	}
	for _, remote := range a.resolveRemotes(doc, nil) {
		if remote.Name == owner {
			return owner, nil
		}
	}
	path, _ := a.shuttleRemotesPath()
	reason := fmt.Sprintf("host %q is neither an enabled remote in %s nor a discovered tailnet peer", owner, path)
	discoveryFailed := false
	if doc.discoverEnabled() {
		discovery, err := a.fetchDaemonDiscovery()
		if err != nil {
			discoveryFailed = true
			reason += fmt.Sprintf(" (discovered peers unknown: %v)", err)
		} else {
			for _, remote := range a.admitDiscovered(doc, discovery.Peers) {
				if remote.Name == owner {
					return owner, nil
				}
			}
		}
	}
	refusal := ownerRouteRefusal(cmd, args, owner, reason)
	if !discoveryFailed {
		return "", unknownOwnerError{refusal}
	}
	return "", refusal
}

// localFlagUsage is the one description of --local on every verb that can
// route to an owning daemon.
const localFlagUsage = "Write the document here and never route through a daemon; a fiber another host owns is refused"

// localOnly reports whether cmd runs with --local set.
func localOnly(cmd *cobra.Command) bool {
	flag := cmd.Flags().Lookup("local")
	return flag != nil && flag.Value.String() == "true"
}

func ownerRouteRefusal(cmd *cobra.Command, args []string, owner, reason string) error {
	command := directOwnerCommand(cmd, args)
	return fmt.Errorf("cannot route to owning host %q: %s. Run `%s` on that host, or configure it with `shuttle remotes add %s --url <url>` or edit shuttle.host in the fiber", owner, reason, command, owner)
}

// directOwnerCommand gives the operator an actionable fallback without
// echoing launch-message text into an error or terminal log.
func directOwnerCommand(cmd *cobra.Command, args []string) string {
	parts := strings.Fields(cmd.CommandPath())
	for _, arg := range args {
		parts = append(parts, shellQuote(arg))
	}
	var flags []string
	cmd.Flags().Visit(func(flag *pflag.Flag) {
		if flag.Name == "help" || flag.Name == "json" || flag.Name == "store" {
			return
		}
		if flag.Name == "message" {
			flags = append(flags, "--message '[launch directive omitted]'")
			return
		}
		if flag.Name == "message-file" {
			if flag.Value.String() != flag.DefValue {
				flags = append(flags, "--message-file "+shellQuote(flag.Value.String()))
			}
			return
		}
		if flag.Value.String() == flag.DefValue {
			return
		}
		if flag.Value.Type() == "bool" {
			flags = append(flags, fmt.Sprintf("--%s=%s", flag.Name, flag.Value.String()))
			return
		}
		flags = append(flags, "--"+flag.Name+" "+shellQuote(flag.Value.String()))
	})
	sort.Strings(flags)
	return strings.Join(append(parts, flags...), " ")
}

func shellQuote(value string) string {
	if value != "" && strings.IndexFunc(value, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("_./:@+-", r))
	}) == -1 {
		return value
	}
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

// remoteRouteError maps the local-daemon-to-owner hop separately from a local
// daemon connection failure. A forwarding failure can happen after the owner
// accepted the request, so it must never be reported as a safe-to-repeat
// failure.
func remoteRouteError(cmd *cobra.Command, args []string, owner string, err error) error {
	var preflight ownerPreflightError
	if errors.As(err, &preflight) {
		return err
	}
	var moved movedDraftError
	if errors.As(err, &moved) {
		return err
	}
	command := directOwnerCommand(cmd, args)
	if detail, ok := ownerForwardFailure(err, owner); ok {
		return fmt.Errorf("owning host %q is unreachable (forward failed: %s); the action may have been applied. Check the fiber on %q before retrying. Run `%s` there if needed", owner, detail, owner, command)
	}

	var statusErr daemonclient.StatusError
	if errors.As(err, &statusErr) {
		if statusErr.Status == httpStatusBadGateway && dispatchAppLaunchUncertain(statusErr.Body) {
			return fmt.Errorf("owning daemon %q responded, but the conversation or turn may already exist; inspect it before retrying: %s", owner, statusErr.Body)
		}
		if strings.Contains(statusErr.Body, "fiber ") && strings.Contains(statusErr.Body, "is owned by host") {
			return ownerRouteRefusal(cmd, args, owner,
				fmt.Sprintf("the local daemon did not route this origin (its remote configuration may be stale): %s", statusErr.Body))
		}
		if statusErr.Status >= 500 {
			return fmt.Errorf("owning daemon %q responded with HTTP %d: %s; the action may have been applied. Check the fiber before retrying", owner, statusErr.Status, statusErr.Body)
		}
		return err
	}

	var refused *daemonclient.OwnerCheckError
	if errors.As(err, &refused) {
		return fmt.Errorf("cannot route to owning host %q: %w. `shuttle doctor` says how to clear the port; or run `%s` on %q", owner, err, command, owner)
	}
	var created ownerCreateResponseError
	if !errors.As(err, &created) && !daemonclient.MayHaveReached(err) {
		return ownerRouteRefusal(cmd, args, owner,
			fmt.Sprintf("the local shuttle daemon is unreachable: %v; it did not receive the request", err))
	}
	return fmt.Errorf("could not confirm routing to owning host %q through the local shuttle daemon: %v; the action may have been applied. Check the fiber on %q before retrying. Run `%s` there if needed", owner, err, owner, command)
}

const httpStatusBadGateway = 502

func ownerForwardFailure(err error, owner string) (string, bool) {
	var statusErr daemonclient.StatusError
	if !errors.As(err, &statusErr) || statusErr.Status != httpStatusBadGateway {
		return "", false
	}
	body := strings.TrimSpace(statusErr.Body)
	if strings.HasPrefix(body, "forward to "+owner+" failed:") {
		return strings.TrimSpace(strings.TrimPrefix(body, "forward to "+owner+" failed:")), true
	}
	var response struct {
		Reason string `json:"reason"`
		Origin string `json:"origin"`
		Error  string `json:"error"`
	}
	if json.Unmarshal([]byte(body), &response) == nil && response.Reason == "forward_failed" && (response.Origin == "" || response.Origin == owner) {
		return response.Error, true
	}
	if strings.Contains(strings.ToLower(body), "stale origin") || strings.Contains(body, "socket_closed_remotely") {
		return body, true
	}
	return "", false
}

func dispatchAppLaunchUncertain(body string) bool {
	var response struct {
		Reason string `json:"reason"`
	}
	return json.Unmarshal([]byte(body), &response) == nil && response.Reason == "app_launch_failed"
}

func ownerFiberMissing(err error, owner string) bool {
	var preflight ownerPreflightError
	if errors.As(err, &preflight) {
		return false
	}
	var response daemonclient.StatusError
	if !errors.As(err, &response) || response.Status != 404 {
		return false
	}
	var missing struct {
		Code string `json:"error_code"`
		Host string `json:"host"`
	}
	return json.Unmarshal([]byte(response.Body), &missing) == nil && missing.Code == "fiber_not_found" && missing.Host == owner
}

// fiberAddress carries intrinsic identity across hosts, independent of store views.
func fiberAddress(f *felt.Felt) string {
	if f.UID != "" {
		return f.UID
	}
	return fiberPathHint(f)
}

func fiberPathHint(f *felt.Felt) string {
	if rel, err := feltStoreRelativePath(f.Path); err == nil {
		if id, err := fiberIDFromStorePath(rel); err == nil {
			return id
		}
	}
	return f.ID
}

func (a *app) postOwnerLifecycle(action, owner string, fiber *felt.Felt, fields map[string]any) (string, error) {
	if action == "resume" {
		if _, changesProject := fields["project_dir"]; changesProject {
			if err := a.requireOwnerNamespaceContract(owner); err != nil {
				return "", ownerPreflightError{err}
			}
		}
	}
	payload := map[string]any{"action": action, "fiber": fiberAddress(fiber), "origin": owner, "fiber_path": fiberPathHint(fiber)}
	for key, value := range fields {
		payload[key] = value
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encoding lifecycle request: %w", err)
	}
	endpoint, err := a.daemonEndpoint("/api/v1/lifecycle")
	if err != nil {
		return "", err
	}
	response, err := a.postRouted(owner, endpoint, body)
	if err != nil {
		return "", err
	}
	return string(response), nil
}

// postOwnerFiberCreate sends a complete fiber document through the local
// daemon's owner-routed create endpoint. The destination daemon owns placement
// and validates any armed project_dir against its own filesystem.
func (a *app) postOwnerFiberCreate(owner string, payload map[string]any) ([]byte, error) {
	if err := a.requireOwnerNamespaceContract(owner); err != nil {
		return nil, ownerPreflightError{err}
	}
	payload["origin"] = owner
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encoding fiber create request: %w", err)
	}
	endpoint, err := a.daemonEndpoint("/api/v1/fiber/create")
	if err != nil {
		return nil, err
	}
	return a.postRouted(owner, endpoint, body)
}

// ownerPreflightError is a read-only refusal, not a failed mutation POST.
// Keep its phase when routing errors or deciding whether a draft may transfer.
type ownerPreflightError struct{ err error }

func (e ownerPreflightError) Error() string {
	return fmt.Sprintf("%v; the guarded write request was not sent", e.err)
}
func (e ownerPreflightError) Unwrap() error { return e.err }

const ownerNamespaceContractLevel = 31

// Namespace creation and resume's project-dir patch require the owner's
// protocol, not the hub's build or an archived peer report.
func (a *app) requireOwnerNamespaceContract(owner string) error {
	endpoint, err := a.daemonEndpoint("/api/v1/version")
	if err != nil {
		return err
	}
	body, err := a.getDaemon(endpoint+"?origin="+url.QueryEscape(owner), daemonPostTimeout)
	if err != nil {
		return fmt.Errorf("checking namespace contract on owner %q: %w", owner, err)
	}
	var version struct {
		Host     string `json:"host"`
		Level    int    `json:"contract_level"`
		Contract struct {
			Expected int `json:"expected"`
		} `json:"contract"`
	}
	if err := json.Unmarshal(body, &version); err != nil {
		return fmt.Errorf("cannot verify namespace contract on owner %q; deploy it before cross-host writes: %w", owner, err)
	}
	if version.Level == 0 {
		version.Level = version.Contract.Expected
	}
	if version.Host != owner || version.Level < ownerNamespaceContractLevel {
		return fmt.Errorf("owner %q requires contract level %d for cross-host namespace writes (reported host %q, level %d); deploy the owner and routing daemon before retrying", owner, ownerNamespaceContractLevel, version.Host, version.Level)
	}
	return nil
}

func (a *app) postOwnerDispatch(owner string, fiber *felt.Felt, fields map[string]any) ([]byte, error) {
	payload := map[string]any{"fiber_id": fiberAddress(fiber), "origin": owner}
	for key, value := range fields {
		payload[key] = value
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encoding dispatch request: %w", err)
	}
	endpoint, err := a.daemonEndpoint("/api/v1/dispatch")
	if err != nil {
		return nil, err
	}
	return a.postRouted(owner, endpoint, body)
}

// postRouted sends a write the local daemon forwards to owner. It waits out the
// whole forwarding ladder (daemonRoutedPostTimeout), and says on stderr what it
// is waiting for once the wait is long enough to look like a hang.
func (a *app) postRouted(owner, endpoint string, body []byte) ([]byte, error) {
	notice := time.AfterFunc(routedWaitNotice, func() {
		fmt.Fprintf(a.env.Stderr, "waiting for %s's daemon (up to %s)…\n", owner, daemonRoutedPostTimeout)
	})
	defer notice.Stop()
	return a.postDaemon(endpoint, body, daemonRoutedPostTimeout)
}

// routedWaitNotice is how long a routed write runs before the CLI says what it
// is waiting for. Ordinary routed writes answer well within it.
const routedWaitNotice = 3 * time.Second

// draftFieldActions write a constitution's fields and nothing else, so on a
// draft its owner has never received they belong in this host's copy.
var draftFieldActions = []string{"set-agent", "reshape", "role", "seat", "channel", "set-outcome"}

// forwardLifecycleAction sends action to the owner and reports whether it
// handled it. False leaves the write to the caller, here: this host owns the
// fiber, or holds the only copy of a draft that arming will hand over.
func (a *app) forwardLifecycleAction(cmd *cobra.Command, args []string, owner, action string, fiber *felt.Felt, fields map[string]any) (bool, error) {
	if owner == "" {
		return false, nil
	}
	output, err := a.postOwnerLifecycle(action, owner, fiber, fields)
	if err != nil {
		if fiber.Status == felt.StatusOpen && slices.Contains(draftFieldActions, action) && ownerFiberMissing(err, owner) {
			if _, statErr := os.Stat(fiber.Path); statErr == nil {
				return false, nil
			}
		}
		routeErr := remoteRouteError(cmd, args, owner, err)
		if _, unreachable := ownerForwardFailure(err, owner); unreachable {
			if own, _, ownErr := a.resolveOwnHostSourced(""); ownErr == nil {
				routeErr = fmt.Errorf("%w. If %s stays down, `shuttle set %s host=%s` takes the fiber over (an active one starts here); then repeat the command", routeErr, owner, shellQuote(fiberAddress(fiber)), own)
			}
		}
		return true, routeErr
	}
	a.printDaemonBody([]byte(output))
	return true, nil
}

func (a *app) forwardDispatch(cmd *cobra.Command, args []string, owner string, fiber *felt.Felt, fields map[string]any) (bool, error) {
	if owner == "" {
		return false, nil
	}
	body, err := a.postOwnerDispatch(owner, fiber, fields)
	if err != nil {
		return true, remoteRouteError(cmd, args, owner, err)
	}
	a.printDispatchBody(body)
	return true, nil
}

// carryFlagUsage is the one description of --carry on the verbs that carry
// this host's document to a remote owner.
const carryFlagUsage = "Send this host's version of the constitution even when the owner holds its own"

// refuseUnsentCarry refuses --carry where the verb would send no copy: this
// host owns the fiber, or holds no copy of it that carries a shuttle: block.
func (a *app) refuseUnsentCarry(cmd *cobra.Command, query string) error {
	f, st, _, err := a.shuttleResolveFiberRef(query, true)
	if err != nil {
		return fmt.Errorf("--carry sends this host's copy of the fiber: %w", err)
	}
	if st == nil {
		return fmt.Errorf("--carry sends this host's copy of the fiber, and this host holds none of %s", query)
	}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("--carry sends this host's copy to the fiber's owner, and %s has no shuttle: block to name one", query)
	}
	owner, err := a.routeOwnerForCommand(cmd, []string{query}, block.Host)
	if err != nil {
		return err
	}
	if owner == "" {
		return fmt.Errorf("--carry sends this host's copy to the fiber's owner, and this host owns %s: leave it out", query)
	}
	return nil
}

// carryDocument adds this host's copy of f to a remote resume or dispatch, so
// the owner judges the constitution the caller sees: the owner adopts it unless
// its own copy already holds the constitution, and carry insists.
func carryDocument(fields map[string]any, f *felt.Felt, carry bool) error {
	document, err := os.ReadFile(f.Path)
	if err != nil {
		return fmt.Errorf("reading %s to carry it to its owner: %w", f.ID, err)
	}
	fields["document"] = string(document)
	if carry {
		fields["carry"] = true
	}
	return nil
}

// printDispatchBody prints what the owner said of a carried document on its
// own line, then the dispatch response.
func (a *app) printDispatchBody(body []byte) {
	var reply struct {
		Carried string `json:"carried"`
	}
	if json.Unmarshal(body, &reply) == nil && reply.Carried != "" {
		fmt.Fprintln(a.env.Stdout, reply.Carried)
	}
	a.printDaemonBody(body)
}

// readLaunchMessage implements the same bounded multiline input convention as
// `shuttle message`: one text source, either --message or --message-file.
func (a *app) readLaunchMessage(cmd *cobra.Command, message, messageFile string) (text string, supplied bool, err error) {
	messageSet := cmd.Flags().Changed("message")
	fileSet := cmd.Flags().Changed("message-file")
	if messageSet && fileSet {
		return "", false, fmt.Errorf("--message and --message-file are mutually exclusive")
	}
	if messageSet {
		if len([]byte(message)) > maxLaunchMessageBytes {
			return "", false, fmt.Errorf("launch message exceeds %d bytes", maxLaunchMessageBytes)
		}
		return message, true, nil
	}
	if !fileSet {
		return "", false, nil
	}
	var reader io.Reader = cmd.InOrStdin()
	if messageFile != "-" {
		file, openErr := os.Open(a.env.Resolve(messageFile))
		if openErr != nil {
			return "", false, fmt.Errorf("reading message file: %w", openErr)
		}
		defer file.Close()
		reader = file
	}
	data, readErr := io.ReadAll(io.LimitReader(reader, maxLaunchMessageBytes+1))
	if readErr != nil {
		return "", false, fmt.Errorf("reading launch message: %w", readErr)
	}
	if len(data) > maxLaunchMessageBytes {
		return "", false, fmt.Errorf("launch message exceeds %d bytes", maxLaunchMessageBytes)
	}
	return string(data), true, nil
}

// ownerBootQuarantine reads the owning daemon's fresh composite snapshot.
// A snapshot in quarantine means an ordinary resume may
// remain pending until the operator releases that host; force-dispatch paths do
// not use this warning because they bypass the quarantine.
func (a *app) ownerBootQuarantine(owner string) bool {
	composite, err := a.fetchComposite()
	if err != nil {
		return false
	}
	snapshot := a.ownerSnapshot(composite, owner)
	return snapshot != nil && snapshot.BootQuarantine
}
