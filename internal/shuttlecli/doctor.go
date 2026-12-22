package shuttlecli

import (
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/spf13/cobra"
)

type receiptStatus string

const (
	receiptHealthy  receiptStatus = "healthy"
	receiptMissing  receiptStatus = "missing"
	receiptStale    receiptStatus = "stale"
	receiptMismatch receiptStatus = "mismatch"
	receiptPartial  receiptStatus = "partial"
	receiptBooting  receiptStatus = "booting"
)

type DoctorReceipt struct {
	Schema              int                        `json:"schema"`
	Status              receiptStatus              `json:"status"`
	Repair              string                     `json:"repair,omitempty"`
	Daemon              ReceiptDaemon              `json:"daemon"`
	Host                ReceiptHost                `json:"host"`
	ShuttleBinary       ReceiptShuttleBinary       `json:"shuttle_binary"`
	TmuxServer          *ReceiptTmuxServer         `json:"tmux_server,omitempty"`
	PendingContext      []messaging.PendingContext `json:"pending_context,omitempty"`
	PendingContextError string                     `json:"pending_context_error,omitempty"`
	Rex                 *ReceiptRex                `json:"rex,omitempty"`
	// Unreadable is every fiber file in this host's stores that no listing can
	// read, so the board and dispatch skip it.
	Unreadable []felt.Unreadable `json:"unreadable,omitempty"`
}

type ReceiptDaemon struct {
	URL                string              `json:"url"`
	Status             receiptStatus       `json:"status"`
	Repair             string              `json:"repair,omitempty"`
	Expected           any                 `json:"expected,omitempty"`
	Observed           any                 `json:"observed,omitempty"`
	Contract           bool                `json:"contract_ok"`
	ContractError      string              `json:"contract_error,omitempty"`
	ReconciliationHold string              `json:"reconciliation_hold,omitempty"`
	BootHold           *ReceiptBootHold    `json:"boot_hold,omitempty"`
	Ready              *bool               `json:"ready,omitempty"`
	Listen             string              `json:"listen,omitempty"`
	HostClass          string              `json:"host_class,omitempty"`
	PeerGate           string              `json:"peer_gate,omitempty"`
	PeerGateUID        *int                `json:"peer_gate_uid,omitempty"`
	PeerGateUIDSource  string              `json:"peer_gate_uid_source,omitempty"`
	Identity           *ReceiptIdentity    `json:"identity,omitempty"`
	TailnetDial        *ReceiptTailnetDial `json:"tailnet_dial,omitempty"`
	Discovery          *daemonDiscovery    `json:"discovery,omitempty"`
	Stores             []ReceiptStore      `json:"stores,omitempty"`
	StoreSync          *ReceiptStoreSync   `json:"store_sync,omitempty"`
	RexEndpoint        *rexEndpoint        `json:"rex_endpoint,omitempty"`
}

// ReceiptStore is one store the daemon watches and whether its notes may start
// work; Listed is false for one reached only through a mount. AllowedSigners,
// when non-empty, names the OpenSSH allowed_signers file gating execution.
type ReceiptStore struct {
	Path             string `json:"path"`
	StartsWork       bool   `json:"starts_work"`
	Listed           bool   `json:"listed"`
	AllowedSigners   string `json:"allowed_signers,omitempty"`
	AllowedSignersOK *bool  `json:"allowed_signers_ok,omitempty"`
}

// ReceiptIdentity is the daemon's report of whether it tells callers apart:
// "on" with a people file, "off" without one, "invalid" when the file cannot
// be read as an owner and trusted people.
type ReceiptIdentity struct {
	Checking   string `json:"checking"`
	PeopleFile string `json:"people_file"`
	Trusted    *int   `json:"trusted,omitempty"`
	Error      string `json:"error,omitempty"`
}

type ReceiptStoreSync struct {
	Enabled   *bool                  `json:"enabled,omitempty"`
	State     string                 `json:"state,omitempty"`
	LastRunAt string                 `json:"last_run_at,omitempty"`
	Error     string                 `json:"error,omitempty"`
	Repos     []ReceiptStoreSyncRepo `json:"repos,omitempty"`
}

type ReceiptStoreSyncRepo struct {
	Path        string `json:"path"`
	Status      string `json:"status"`
	Upstream    string `json:"upstream,omitempty"`
	Ahead       *int   `json:"ahead,omitempty"`
	Behind      *int   `json:"behind,omitempty"`
	PreviousSHA string `json:"previous_sha,omitempty"`
	SHA         string `json:"sha,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

type ReceiptBootHold struct {
	Stage  string `json:"stage"`
	Reason string `json:"reason"`
}

type ReceiptTailnetDial struct {
	Configured   bool                   `json:"configured"`
	Socket       string                 `json:"socket,omitempty"`
	SocketSource string                 `json:"socket_source,omitempty"`
	Bridges      []ReceiptTailnetBridge `json:"bridges"`
}

type ReceiptTailnetBridge struct {
	Name       string `json:"name"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Socket     string `json:"socket"`
	Status     string `json:"status"`
	ErrorStage string `json:"error_stage,omitempty"`
	Error      string `json:"error,omitempty"`
}

type ReceiptTmuxServer struct {
	Status    receiptStatus `json:"status"`
	Repair    string        `json:"repair,omitempty"`
	Origin    string        `json:"origin"`
	ServerPID string        `json:"server_pid,omitempty"`
	Coalition string        `json:"coalition,omitempty"`
	RootedBy  string        `json:"rooted_by,omitempty"`
}

type ReceiptRex struct {
	Status          receiptStatus     `json:"status"`
	Repair          string            `json:"repair,omitempty"`
	Warning         string            `json:"warning,omitempty"`
	Reachable       bool              `json:"reachable"`
	Version         string            `json:"version,omitempty"`
	Privacy         map[string]string `json:"privacy"`
	ResponsiblePath string            `json:"responsible_path,omitempty"`
	TailnetListener *bool             `json:"tailnet_listener,omitempty"`
	TailscaleState  string            `json:"tailscale_state,omitempty"`
	TailscaleURL    string            `json:"tailscale_url,omitempty"`
	AppClient       bool              `json:"app_client"`
	TitleHelper     string            `json:"title_helper,omitempty"`
	Endpoint        *rexEndpoint      `json:"endpoint,omitempty"`
}

func (a *app) doctorCmd() *cobra.Command {
	var store, identity bool
	var daemonURLs []string
	doctorCmd := &cobra.Command{
		Use:   "doctor",
		Short: "Check Shuttle's binary, daemon, host, and runtime health",
		Long: `Reports the running shuttle binary and hook resolution alongside the daemon
contract and host configuration, including listener and socket evidence. Use
felt setup receipt for plugin installation health.

--store checks this store's shuttle: blocks against Shuttle's schema and
reports host-name drift. --identity checks the fiber-identity invariants
across the local daemon's and every remote's feeds (--daemon-url for another
set): ULID uids, document id equal to uid, one slug per uid, and a host on
every open constitution.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(daemonURLs) > 0 && !identity {
				return fmt.Errorf("--daemon-url goes with --identity")
			}
			if store {
				return delegate(cmd, a.shuttleCheckCmd(), nil)
			}
			if identity {
				var flags []string
				for _, u := range daemonURLs {
					flags = append(flags, "--daemon-url", u)
				}
				return delegate(cmd, a.validateIdentityCmd(), nil, flags...)
			}
			receipt := a.collectDoctorReceipt()
			if a.json {
				if err := a.outputJSON(receipt); err != nil {
					return err
				}
			} else {
				fmt.Fprintf(a.env.Stdout, "shuttle %s\ndaemon: %s\n", receipt.Status, receipt.Daemon.Status)
				if receipt.Daemon.ContractError != "" {
					fmt.Fprintf(a.env.Stdout, "contract check: could not run (%s); the daemon keeps its last verdict and retries\n", receipt.Daemon.ContractError)
				}
				a.printShuttleBinaryReceipt(receipt.ShuttleBinary)
				a.printHostReceipt(receipt.Host)
				a.printIdentityReceipt(receipt.Daemon.Identity)
				a.printTailnetDialReceipt(receipt.Daemon.TailnetDial)
				a.printDiscoveryReceipt(receipt.Daemon.Discovery)
				a.printStoresReceipt(receipt.Daemon.Stores)
				a.printStoreSyncReceipt(receipt.Daemon.StoreSync)
				a.printTmuxServerReceipt(receipt.TmuxServer)
				a.printRexReceipt(receipt.Rex)
				a.printPendingContextReceipt(receipt)
				for _, u := range receipt.Unreadable {
					fmt.Fprintf(a.env.Stdout, "warning: fiber %s cannot be read, so listings, the board and dispatch skip it: %s\n  %s\n", u.ID, u.Error, u.Path)
				}
				if receipt.Repair != "" {
					fmt.Fprintf(a.env.Stdout, "repair: %s\n", receipt.Repair)
				}
			}
			if receipt.Status != receiptHealthy {
				return fmt.Errorf("Shuttle doctor is %s", receipt.Status)
			}
			return nil
		},
	}
	doctorCmd.Flags().BoolVar(&store, "store", false, "Check this store's shuttle: blocks")
	doctorCmd.Flags().BoolVar(&identity, "identity", false, "Check fiber-identity invariants across daemon feeds")
	doctorCmd.Flags().StringArrayVar(&daemonURLs, "daemon-url", nil, "With --identity: a daemon base URL to check (repeatable)")
	doctorCmd.MarkFlagsMutuallyExclusive("store", "identity")
	return doctorCmd
}

func (a *app) printShuttleBinaryReceipt(binary ReceiptShuttleBinary) {
	fmt.Fprintf(a.env.Stdout, "shuttle binary: %s (build %s)\n", binary.ResolvedPath, binary.Build)
	for _, executable := range binary.Executables {
		label := "other"
		if executable.Shadowing {
			label = "shadowing"
		}
		if executable.Error != "" {
			fmt.Fprintf(a.env.Stdout, "  %s shuttle: %s (%s)\n", label, executable.Path, executable.Error)
			continue
		}
		fmt.Fprintf(a.env.Stdout, "  %s shuttle: %s (build %s)\n", label, executable.Path, executable.Build)
	}
	if binary.HookResolution == "" {
		fmt.Fprintln(a.env.Stdout, "hooks/shuttle-bin.sh: no shuttle executable found")
		return
	}
	fmt.Fprintf(a.env.Stdout, "hooks/shuttle-bin.sh: selects %s (this binary: %t)\n", binary.HookResolution, binary.HooksWouldPickIt)
}

func (a *app) collectDoctorReceipt() DoctorReceipt {
	receipt := DoctorReceipt{Schema: 1}
	receipt.ShuttleBinary = a.collectShuttleBinaryReceipt()
	receipt.Daemon = a.collectDaemonReceipt()
	receipt.Host = a.collectHostReceiptWhenReady(receipt.Daemon)
	receipt.TmuxServer = a.collectTmuxServerReceipt()
	receipt.Rex = a.collectRexReceipt()
	if receipt.Rex != nil {
		receipt.Rex.Endpoint = receipt.Daemon.RexEndpoint
	}
	pending, err := messaging.OverdueFiberContext(a.env, time.Now(), 10*time.Minute)
	receipt.PendingContext = pending
	if err != nil {
		receipt.PendingContextError = err.Error()
	}
	receipt.Unreadable = a.collectUnreadable()
	statuses := []receiptStatus{receipt.Daemon.Status, receipt.Host.Status}
	if receipt.TmuxServer != nil {
		statuses = append(statuses, receipt.TmuxServer.Status)
	}
	if receipt.Rex != nil {
		statuses = append(statuses, receipt.Rex.Status)
	}
	receipt.Status, receipt.Repair = combineDoctorReceiptStatus(statuses...)
	if receipt.Daemon.Status != receiptHealthy && receipt.Daemon.Status == receipt.Status && receipt.Daemon.Repair != "" {
		receipt.Repair = receipt.Daemon.Repair
	}
	foldDoctorRepair(&receipt, receipt.Host.Status, receipt.Host.Repair)
	if receipt.TmuxServer != nil {
		foldDoctorRepair(&receipt, receipt.TmuxServer.Status, receipt.TmuxServer.Repair)
	}
	if receipt.Rex != nil {
		foldDoctorRepair(&receipt, receipt.Rex.Status, receipt.Rex.Repair)
	}
	return receipt
}

// collectUnreadable walks each store this host serves, once per physical
// file however many stores reach it.
func (a *app) collectUnreadable() []felt.Unreadable {
	stores, err := a.shuttleStores()
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	var all []felt.Unreadable
	for _, store := range stores {
		found, err := felt.NewStorage(store).FindUnreadable()
		if err != nil {
			continue
		}
		for _, u := range found {
			if !seen[u.Path] {
				seen[u.Path] = true
				all = append(all, u)
			}
		}
	}
	return all
}

func (a *app) printPendingContextReceipt(receipt DoctorReceipt) {
	if receipt.PendingContextError != "" {
		fmt.Fprintf(a.env.Stdout, "warning: cannot inspect pending fiber context: %s\n", receipt.PendingContextError)
	}
	for _, pending := range receipt.PendingContext {
		fmt.Fprintf(a.env.Stdout, "warning: fiber context %s pending for %d minutes (mailbox %s", pending.MessageID, pending.AgeSeconds/60, pending.Mailbox)
		if pending.AttemptAddress != "" {
			fmt.Fprintf(a.env.Stdout, ", pinned to %s", pending.AttemptAddress)
		}
		if pending.PossibleRepeat {
			fmt.Fprint(a.env.Stdout, ", possible repeat")
		}
		fmt.Fprintln(a.env.Stdout, ")")
	}
}

func combineDoctorReceiptStatus(statuses ...receiptStatus) (receiptStatus, string) {
	for _, status := range statuses {
		if status == receiptBooting {
			return receiptBooting, "Shuttle daemon is still booting; retry when /api/v1/version reports ready:true"
		}
	}
	for _, status := range []receiptStatus{receiptMismatch, receiptStale} {
		for _, got := range statuses {
			if got == status {
				return status, "repair the Shuttle daemon or host configuration, then rerun `shuttle doctor`"
			}
		}
	}
	for _, status := range statuses {
		if status == receiptPartial {
			return receiptPartial, "complete Shuttle host configuration, then rerun `shuttle doctor`"
		}
	}
	for _, status := range statuses {
		if status == receiptMissing {
			return receiptMissing, "start Shuttle and rerun `shuttle doctor`"
		}
	}
	return receiptHealthy, ""
}

func foldDoctorRepair(receipt *DoctorReceipt, status receiptStatus, repair string) {
	if status == receiptHealthy || status != receipt.Status || repair == "" {
		return
	}
	switch {
	case receipt.Repair == "" || receipt.Repair == doctorReceiptRepair(receipt.Status):
		receipt.Repair = repair
	case strings.Contains(receipt.Repair, repair):
	default:
		receipt.Repair += "; also: " + repair
	}
}

func doctorReceiptRepair(status receiptStatus) string {
	switch status {
	case receiptBooting:
		return "Shuttle daemon is still booting; retry when /api/v1/version reports ready:true"
	case receiptMissing:
		return "start Shuttle and rerun `shuttle doctor`"
	case receiptPartial:
		return "complete Shuttle host configuration, then rerun `shuttle doctor`"
	default:
		return "repair the Shuttle daemon or host configuration, then rerun `shuttle doctor`"
	}
}

func (a *app) printHostReceipt(host ReceiptHost) {
	if host.Class != "" {
		fmt.Fprintf(a.env.Stdout, "host %s (%s)\n", host.Class, host.Listen)
	}
	if host.TailscaleSocket != "" {
		fmt.Fprintf(a.env.Stdout, "tailscale LocalAPI socket: %s (%s)", host.TailscaleSocket, host.TailscaleSocketSource)
		if host.TailnetSocketEvidence != nil {
			evidence := host.TailnetSocketEvidence
			fmt.Fprintf(a.env.Stdout, " (unix=%t, owner_ok=%t, private=%t", evidence.Socket, evidence.OwnerOK, evidence.Private)
			if evidence.Mode != "" {
				fmt.Fprintf(a.env.Stdout, ", mode=%s", evidence.Mode)
			}
			fmt.Fprint(a.env.Stdout, ")")
		}
		fmt.Fprintln(a.env.Stdout)
	}
	for _, problem := range host.Problems {
		fmt.Fprintf(a.env.Stdout, "  host: %s\n", problem)
	}
}

func (a *app) printTailnetDialReceipt(dial *ReceiptTailnetDial) {
	if dial == nil || !dial.Configured {
		return
	}
	ready := 0
	for _, bridge := range dial.Bridges {
		if bridge.Status == "ready" {
			ready++
		}
	}
	fmt.Fprintf(a.env.Stdout, "tailnet dial: %d/%d remote bridges ready\n", ready, len(dial.Bridges))
	for _, bridge := range dial.Bridges {
		if bridge.Status == "ready" {
			continue
		}
		fmt.Fprintf(a.env.Stdout, "  remote %s (%s:%d): %s", bridge.Name, bridge.Host, bridge.Port, bridge.Status)
		if bridge.ErrorStage != "" {
			fmt.Fprintf(a.env.Stdout, " at %s", bridge.ErrorStage)
		}
		if bridge.Error != "" {
			fmt.Fprintf(a.env.Stdout, ": %s", bridge.Error)
		}
		fmt.Fprintln(a.env.Stdout)
	}
}

// printIdentityReceipt says whether the daemon tells callers apart and where
// its people file is.
func (a *app) printIdentityReceipt(identity *ReceiptIdentity) {
	if identity == nil {
		return
	}
	switch identity.Checking {
	case "on":
		trusted := 0
		if identity.Trusted != nil {
			trusted = *identity.Trusted
		}
		fmt.Fprintf(a.env.Stdout, "identity: on, %d trusted in %s\n", trusted, identity.PeopleFile)
	case "off":
		fmt.Fprintf(a.env.Stdout, "identity: off (no %s): every caller the listener admits is the owner\n", identity.PeopleFile)
	default:
		fmt.Fprintf(a.env.Stdout, "identity: %s (%s)\n", identity.Checking, identity.Error)
	}
}

// printDiscoveryReceipt reports the daemon's tailnet peer discovery. A failed
// or unavailable discovery is a warning, not a doctor failure: the daemon
// still serves the fleet file's remotes, and a host off the tailnet is a
// correct host.
func (a *app) printDiscoveryReceipt(discovery *daemonDiscovery) {
	if discovery == nil {
		return
	}
	switch discovery.State {
	case "ok":
		names := make([]string, 0, len(discovery.Peers))
		for _, peer := range discovery.Peers {
			names = append(names, peer.Name)
		}
		fmt.Fprintf(a.env.Stdout, "tailnet discovery via %s: %d peer(s)", discovery.Via, len(names))
		if len(names) > 0 {
			fmt.Fprintf(a.env.Stdout, " (%s)", strings.Join(names, ", "))
		}
		fmt.Fprintln(a.env.Stdout)
	case "pending":
		fmt.Fprintln(a.env.Stdout, "tailnet discovery: first round still running")
	case "disabled":
		fmt.Fprintf(a.env.Stdout, "tailnet discovery: off (%s)\n", discovery.Error)
	default:
		if len(discovery.Peers) > 0 {
			fmt.Fprintf(a.env.Stdout, "warning: tailnet discovery unavailable (%s); retaining %d recent peer(s)\n", discovery.Error, len(discovery.Peers))
		} else {
			fmt.Fprintf(a.env.Stdout, "warning: tailnet discovery unavailable (%s); this host is running on remotes.json alone\n", discovery.Error)
		}
	}
}

// printStoresReceipt says of each store the daemon watches whether its notes may
// start work.
func (a *app) printStoresReceipt(stores []ReceiptStore) {
	for _, store := range stores {
		mark := "notes start work"
		switch {
		case !store.StartsWork && store.Listed:
			mark = "notes only"
		case !store.StartsWork:
			mark = "notes only (mounted, not listed)"
		case store.AllowedSigners != "":
			if store.AllowedSignersOK != nil && !*store.AllowedSignersOK {
				mark = fmt.Sprintf("notes start work (signed commits: %s — UNREADABLE/INVALID, blocking execution)", store.AllowedSigners)
			} else {
				mark = fmt.Sprintf("notes start work (signed commits: %s)", store.AllowedSigners)
			}
		}
		fmt.Fprintf(a.env.Stdout, "store %s: %s\n", store.Path, mark)
	}
}

// printStoreSyncReceipt surfaces stale, dirty, diverged, or failed store repos
// reported by the daemon's Shuttle.StoreSync pass as warnings.
func (a *app) printStoreSyncReceipt(sync *ReceiptStoreSync) {
	if sync == nil {
		return
	}
	if sync.Error != "" {
		fmt.Fprintf(a.env.Stdout, "warning: store sync pass failed: %s\n", sync.Error)
	}
	for _, repo := range sync.Repos {
		switch repo.Status {
		case "stale_dirty", "stale_diverged", "fetch_failed", "no_upstream", "error":
			detail := repo.Reason
			if detail == "" {
				detail = repo.Status
			}
			if repo.Status == "stale_dirty" && repo.Behind != nil && *repo.Behind > 0 {
				fmt.Fprintf(a.env.Stdout, "warning: store %s is %s (%d behind upstream): %s\n", repo.Path, repo.Status, *repo.Behind, detail)
			} else {
				fmt.Fprintf(a.env.Stdout, "warning: store %s is %s: %s\n", repo.Path, repo.Status, detail)
			}
		}
	}
}

func (a *app) collectHostReceiptWhenReady(daemon ReceiptDaemon) ReceiptHost {
	if daemon.Ready != nil && !*daemon.Ready {
		return ReceiptHost{Status: daemon.Status, Repair: daemon.Repair}
	}
	return a.collectHostReceipt(daemon)
}

func (a *app) collectDaemonReceipt() ReceiptDaemon {
	base, err := a.daemon().URL()
	if err != nil {
		return ReceiptDaemon{Status: receiptMismatch, Repair: hostFileRepair(err)}
	}
	d := ReceiptDaemon{URL: base, Status: receiptMissing, Repair: "start the Shuttle daemon, then rerun `shuttle doctor --json`"}
	data, err := a.getDaemon(strings.TrimRight(base, "/")+"/api/v1/version", daemonReadTimeout)
	if err != nil {
		return daemonReceiptOnTransportError(d, err)
	}
	var response struct {
		Listen             string              `json:"listen"`
		HostClass          string              `json:"host_class"`
		PeerGate           string              `json:"peer_gate"`
		PeerGateUID        *int                `json:"peer_gate_uid"`
		PeerGateUIDSource  string              `json:"peer_gate_uid_source"`
		Identity           *ReceiptIdentity    `json:"identity"`
		TailnetDial        *ReceiptTailnetDial `json:"tailnet_dial"`
		Discovery          *daemonDiscovery    `json:"discovery"`
		Stores             []ReceiptStore      `json:"stores"`
		StoreSync          *ReceiptStoreSync   `json:"store_sync"`
		RexEndpoint        *rexEndpoint        `json:"rex_endpoint"`
		Ready              *bool               `json:"ready"`
		ReconciliationHold string              `json:"reconciliation_hold"`
		BootHold           *ReceiptBootHold    `json:"boot_hold"`
		ReleasePath        string              `json:"release_path"`
		Contract           struct {
			Expected json.RawMessage `json:"expected"`
			Observed json.RawMessage `json:"observed"`
			OK       *bool           `json:"ok"`
			Error    string          `json:"error"`
		} `json:"contract"`
	}
	decodeErr := json.Unmarshal(data, &response)
	d.Listen, d.HostClass, d.PeerGate = response.Listen, response.HostClass, response.PeerGate
	d.PeerGateUID, d.PeerGateUIDSource = response.PeerGateUID, response.PeerGateUIDSource
	d.TailnetDial, d.Ready = response.TailnetDial, response.Ready
	d.Identity = response.Identity
	d.Discovery = response.Discovery
	d.Stores = response.Stores
	d.StoreSync = response.StoreSync
	d.RexEndpoint = response.RexEndpoint
	d.ReconciliationHold = response.ReconciliationHold
	d.BootHold = response.BootHold
	if decodeErr != nil {
		d.Status, d.Repair = receiptMismatch, "upgrade or restart Shuttle so /api/v1/version exposes the contract receipt"
		return d
	}
	if d.BootHold != nil && d.BootHold.Reason != "booting" {
		d.Status = receiptMismatch
		d.Repair = fmt.Sprintf("Poller boot holds every launch at %s: %s; repair the capture state and restart the daemon; daemon release cannot clear this hold", d.BootHold.Stage, d.BootHold.Reason)
		return d
	}
	if response.Ready != nil && !*response.Ready {
		d.Status, d.Repair = receiptBooting, doctorReceiptRepair(receiptBooting)
		return d
	}
	if len(response.Contract.Expected) == 0 || len(response.Contract.Observed) == 0 {
		d.Status, d.Repair = receiptMismatch, "upgrade or restart Shuttle so /api/v1/version exposes the contract receipt"
		return d
	}
	d.Expected, d.Observed = receiptJSONValue(response.Contract.Expected), receiptJSONValue(response.Contract.Observed)
	if response.Contract.OK != nil {
		d.Contract = *response.Contract.OK
	}
	d.ContractError = response.Contract.Error
	if d.Contract && fmt.Sprint(d.Expected) == fmt.Sprint(d.Observed) {
		d.Status, d.Repair = receiptHealthy, ""
	} else if d.Contract && d.Observed == nil {
		d.Status = receiptMismatch
		d.Repair = "the daemon's shuttle contract check has not run yet (" + d.ContractError + "); it retries every 30 seconds, so check that shuttle runs on the daemon's PATH and the host is not out of processes"
	} else {
		d.Status, d.Repair = receiptMismatch, "restart or upgrade the daemon and shuttle together so their contract levels match"
	}
	// A daemon checks the CLI on its PATH when it starts; one left running
	// across a CLI upgrade passed that check against the CLI it replaced.
	if fmt.Sprint(d.Expected) != fmt.Sprint(ShuttleContractLevel) {
		d.Status = receiptMismatch
		d.Repair = fmt.Sprintf("the daemon was built for CLI contract %v and this shuttle is contract %d: until they match, %s; bring it level with `%s`", d.Expected, ShuttleContractLevel, contractSkewEffect, levelCommand(a.releaseDir(response.ReleasePath)))
	}
	if d.ReconciliationHold != "" {
		d.Status = receiptMismatch
		d.Repair = "migration recovery holds every launch: " + d.ReconciliationHold + "; inspect the named journal and follow docs/reference/api.md worker migration recovery; daemon release cannot clear this hold"
	}
	if d.Identity != nil && d.Identity.Checking == "invalid" {
		d.Status = receiptMismatch
		d.Repair = "the people file cannot be read, so every caller that arrives through a proxy is refused: " + d.Identity.Error
	}
	return d
}

func daemonReceiptOnTransportError(daemon ReceiptDaemon, err error) ReceiptDaemon {
	var statusErr daemonclient.StatusError
	if errors.As(err, &statusErr) {
		if _, reason, ok := statusErr.Refusal(); ok {
			daemon.Status, daemon.Repair = receiptMismatch, "the daemon is running and refused this caller: "+reason
			return daemon
		}
	}
	var ownerErr *daemonclient.OwnerCheckError
	if errors.As(err, &ownerErr) {
		switch {
		case ownerErr.Foreign:
			daemon.Repair = fmt.Sprintf("stop the process holding %s (uid %d), then restart the daemon", ownerErr.Address, ownerErr.UID)
		case ownerErr.Pending:
			daemon.Repair = fmt.Sprintf("the listener did not accept within %d s; retry, and if it persists inspect what holds %s", int(daemonclient.AcceptWait/time.Second), ownerErr.Address)
		default:
			daemon.Repair = ownerErr.Error()
		}
		daemon.Status = receiptMismatch
	}
	return daemon
}

func receiptJSONValue(raw json.RawMessage) any {
	var value any
	if json.Unmarshal(raw, &value) == nil {
		if number, ok := value.(float64); ok && number == float64(int(number)) {
			return int(number)
		}
		return value
	}
	return string(raw)
}

func (a *app) collectTmuxServerReceipt() *ReceiptTmuxServer {
	if runtime.GOOS != "darwin" {
		return nil
	}
	report := a.detectTmuxOrigin()
	receipt := &ReceiptTmuxServer{
		Status: receiptHealthy, Origin: report.Origin,
		ServerPID: report.ServerPID, Coalition: report.Coalition, RootedBy: report.RootedBy,
	}
	if report.Origin == tmuxOriginDaemonBorn {
		receipt.Status, receipt.Repair = receiptMismatch, tmuxOriginRepair
	}
	return receipt
}

// printTmuxServerReceipt names the app the running tmux server is charged to,
// then the remedy when that app is the daemon or the advisory when it is
// neither the daemon nor an intended terminal app.
func (a *app) printTmuxServerReceipt(rec *ReceiptTmuxServer) {
	if rec == nil {
		return
	}
	switch rec.Origin {
	case tmuxOriginAbsent:
		fmt.Fprintln(a.env.Stdout, "tmux server: not running")
	case tmuxOriginUnknown:
		fmt.Fprintf(a.env.Stdout, "tmux server: pid %s, rooting app unknown\n", rec.ServerPID)
	case tmuxOriginDaemonBorn:
		fmt.Fprintf(a.env.Stdout, "tmux server: pid %s, rooted by %s — %s\n", rec.ServerPID, rec.RootedBy, rec.Repair)
	default:
		fmt.Fprintf(a.env.Stdout, "tmux server: pid %s, rooted by %s\n", rec.ServerPID, rec.RootedBy)
	}
}
