package shuttlecli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"gopkg.in/yaml.v3"
)

type statusOwnerRead struct {
	Running      bool
	Session      string
	PulseRuntime *PulseEntry
	RuntimeKnown bool
	Fiber        *felt.Felt
	Stale        bool
	Source       string
	Error        string
}

// Owner document reads are separate from local readers used by daemon polling.
func (a *app) readStatusOwner(f *felt.Felt, localFallback bool, feed *statusFeed) (statusOwnerRead, error) {
	result := statusOwnerRead{Fiber: f, Source: "local"}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil {
		return result, err
	}
	if !ok {
		return result, nil
	}
	own, err := a.resolveOwnHost("")
	if err != nil {
		return result, err
	}
	if block.Host == "" || block.Host == own {
		if block.Pulse != nil {
			if feed == nil {
				feed, _ = a.fetchStatusFeed()
			}
			result.PulseRuntime = pulseRuntimeForFiber(feed, own, f.UID, f.ID, block.Pulse)
		}
		return result, nil
	}
	if localFallback {
		if source, reason, away := feed.ownerAway(block.Host); away {
			result.Stale, result.Source, result.Error = true, source, reason
			a.useLastServed(&result, block.Host, feed)
			return result, nil
		}
	}
	id := f.UID
	if id == "" {
		id = f.ID
	}
	segments := strings.Split(id, "/")
	for i := range segments {
		segments[i] = url.PathEscape(segments[i])
	}
	endpoint, err := a.daemonEndpoint("/api/v1/fibers/" + strings.Join(segments, "/"))
	if err != nil {
		return result, err
	}
	endpoint += "?" + url.Values{"origin": {block.Host}}.Encode()
	body, err := a.getDaemon(endpoint, daemonReadTimeout)
	if err != nil {
		var status daemonclient.StatusError
		if localFallback && errors.As(err, &status) && strings.Contains(status.Body, "unknown origin") {
			result.Stale = true
			result.Source = "unresolvable"
			result.Error = err.Error()
			feed.markAway(block.Host, result)
			return result, nil
		}
		if localFallback && ownerReadUnavailable(err, block.Host) {
			result.Stale = true
			result.Source = "local_fallback"
			result.Error = err.Error()
			feed.markAway(block.Host, result)
			a.useLastServed(&result, block.Host, feed)
			return result, nil
		}
		return result, err
	}
	var response struct {
		Fibers []struct {
			Fiber map[string]any `json:"fiber"`
		} `json:"fibers"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		return result, fmt.Errorf("decoding owner %s: %w", block.Host, err)
	}
	if len(response.Fibers) != 1 {
		return result, fmt.Errorf("owner %s returned %d fibers for %s", block.Host, len(response.Fibers), id)
	}
	remote, err := statusDocument(response.Fibers[0].Fiber)
	if err != nil {
		return result, err
	}
	remoteBlock, ok, err := shuttle.BlockOf(remote)
	if err != nil || !ok || remoteBlock.Host != block.Host {
		return result, fmt.Errorf("owner %s returned an unverified document for %s", block.Host, id)
	}
	if f.UID != "" && !remote.MatchesUID(f.UID) {
		return result, fmt.Errorf("owner %s returned a different UID for %s", block.Host, id)
	}
	result.Fiber = remote
	result.Source = "owner"
	if feed == nil {
		feed, _ = a.fetchStatusFeed()
	}
	if feed != nil {
		origin, known := feed.Origins[block.Host]
		if known && !origin.Stale && (origin.Cache.State == "" || origin.Cache.State == "fresh") {
			result.RuntimeKnown = true
			for _, row := range feed.Fibers {
				if row.Origin == block.Host && (row.Fiber["uid"] == remote.UID || row.Fiber["id"] == remote.UID || row.Fiber["slug"] == remote.ID) {
					result.Running = len(row.Runtime) > 0
					result.Session, _ = row.Runtime["tmux_session"].(string)
					result.PulseRuntime = pulseRuntime(row.Pulse, remoteBlock.Pulse)
					break
				}
			}
		}
	}
	return result, nil
}

// useLastServed puts an unavailable owner's last served document in place of
// the local Git copy, unless Git carries a later change of state. A close the
// owner never committed is known only from its feed.
func (a *app) useLastServed(read *statusOwnerRead, host string, feed *statusFeed) {
	if read.Source != "local_fallback" {
		return
	}
	if feed == nil {
		feed, _ = a.fetchStatusFeed()
	}
	if feed == nil {
		return
	}
	f := read.Fiber
	for _, row := range feed.Fibers {
		if row.Origin != host || !(f.UID != "" && (row.Fiber["uid"] == f.UID || row.Fiber["id"] == f.UID)) {
			continue
		}
		served, err := statusDocument(row.Fiber)
		if err != nil || lastActed(served).Before(lastActed(f)) {
			return
		}
		if block, ok, err := shuttle.BlockOf(served); err != nil || !ok || block.Host != host {
			return
		}
		read.Fiber, read.Source = served, "owner_cache"
		return
	}
}

// lastActed is when a constitution last changed state, by the stamps its
// document carries.
func lastActed(f *felt.Felt) time.Time {
	var last time.Time
	stamps := []time.Time{}
	for _, at := range []*time.Time{f.ClosedAt, f.OutcomeAt} {
		if at != nil {
			stamps = append(stamps, *at)
		}
	}
	for _, key := range []string{"dispatched_at", "handed_off_at", "orchestrator_acted_at"} {
		stamps = append(stamps, shuttle.RuntimeTime(f, key))
	}
	for _, at := range stamps {
		if at.After(last) {
			last = at
		}
	}
	return last
}

func ownerReadUnavailable(err error, owner string) bool {
	if daemonclient.Unreachable(err) || daemonclient.ResponseLost(err) {
		return true
	}
	if _, ok := ownerForwardFailure(err, owner); ok {
		return true
	}
	var status daemonclient.StatusError
	return errors.As(err, &status) && (status.Status == 502 || status.Status == 503 || status.Status == 504)
}

func statusDocument(data map[string]any) (*felt.Felt, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	f := &felt.Felt{}
	if err := json.Unmarshal(raw, f); err != nil {
		return nil, fmt.Errorf("decoding owner document: %w", err)
	}
	if f.UID == "" && felt.LooksLikeUID(f.ID) {
		f.UID = f.ID
	}
	if slug, ok := data["slug"].(string); ok && slug != "" {
		f.ID = slug
	}
	f.ExtraFields = map[string]*yaml.Node{}
	for key, value := range data {
		if felt.IsNativeFrontmatterKey(key) || key == "slug" || key == "uid" || key == "path" || key == "body" || key == "body_start_line" {
			continue
		}
		var node yaml.Node
		if err := node.Encode(value); err != nil {
			return nil, err
		}
		f.ExtraFields[key] = &node
		f.ExtraFieldOrder = append(f.ExtraFieldOrder, key)
	}
	return f, nil
}

func (a *app) statusRemoteRow(entry shuttleEntry, feed *statusFeed) (FiberStatus, error) {
	f := entry.Fiber
	if f != nil {
		copy := *f
		f = &copy
		f.ID = entry.FiberID
	}
	if f == nil {
		f = &felt.Felt{ID: entry.FiberID, UID: entry.UID, Status: entry.Status, ExtraFields: map[string]*yaml.Node{}}
	}
	if err := shuttle.SetConfig(f, entry.Block); err != nil {
		return FiberStatus{}, err
	}
	var read statusOwnerRead
	if origin, known := feed.Origins[entry.Block.Host]; known && !origin.Stale && (origin.Cache.State == "" || origin.Cache.State == "fresh") {
		for _, row := range feed.Fibers {
			if row.Origin == entry.Block.Host && (row.Fiber["uid"] == entry.UID || row.Fiber["id"] == entry.UID || row.Fiber["slug"] == entry.FiberID) {
				remote, err := statusDocument(row.Fiber)
				if err != nil {
					return FiberStatus{}, err
				}
				read = statusOwnerRead{Fiber: remote, Source: "owner", RuntimeKnown: true, Running: len(row.Runtime) > 0, PulseRuntime: pulseRuntime(row.Pulse, entry.Block.Pulse)}
				read.Session, _ = row.Runtime["tmux_session"].(string)
				break
			}
		}
		// A fresh owner feed's absence overrides a lingering archive copy.
		if read.Fiber == nil {
			return FiberStatus{}, nil
		}
	} else {
		var err error
		read, err = a.readStatusOwner(f, true, feed)
		if err != nil {
			return FiberStatus{}, err
		}
	}
	block, ok, err := shuttle.BlockOf(read.Fiber)
	if err != nil {
		return FiberStatus{}, err
	}
	if !ok || block.Host != entry.Block.Host {
		return FiberStatus{}, fmt.Errorf("owner feed does not own %s", entry.FiberID)
	}
	row := FiberStatus{FiberID: read.Fiber.ID, Origin: block.Host, Kind: block.Kind, Agent: block.Agent, State: computeState(block, read.Fiber.Status, read.Running), Running: read.Running, Session: read.Session, Pulse: block.Pulse, PulseRuntime: read.PulseRuntime, Stale: read.Stale, Source: read.Source, ReadError: read.Error}
	if read.Source == "unresolvable" {
		row.State = "unresolvable: " + block.Host
	}
	if read.Fiber.Status == felt.StatusActive && !read.RuntimeKnown && !read.Stale {
		row.State = "active (worker unknown)"
	}
	if horizonStashed(read.Fiber) && !read.Running && read.Source != "unresolvable" {
		row.State = "resting"
	}
	return row, nil
}

type statusFeed struct {
	Host   string `json:"host"`
	Fibers []struct {
		Origin  string         `json:"origin"`
		Fiber   map[string]any `json:"fiber"`
		Runtime map[string]any `json:"runtime"`
		Pulse   map[string]any `json:"pulse"`
	} `json:"fibers"`
	Origins map[string]struct {
		Stale     bool `json:"stale"`
		LastError any  `json:"last_error"`
		Cache     struct {
			State string `json:"state"`
		} `json:"cache"`
	} `json:"origins"`
	// away holds the owners that did not answer while this feed was in use, so
	// a listing asks each of them once rather than once per fiber.
	away map[string]statusOwnerRead
}

// ownerAway reports an owner that cannot answer, and what its rows then read:
// one the daemon's own polling fails to reach, or one marked by markAway.
func (feed *statusFeed) ownerAway(host string) (source, reason string, away bool) {
	if feed == nil {
		return "", "", false
	}
	if read, ok := feed.away[host]; ok {
		return read.Source, read.Error, true
	}
	if origin := feed.Origins[host]; origin.Stale && origin.LastError != nil {
		return "local_fallback", fmt.Sprintf("owner %s unreachable: %v", host, origin.LastError), true
	}
	return "", "", false
}

func (feed *statusFeed) markAway(host string, read statusOwnerRead) {
	if feed == nil {
		return
	}
	if feed.away == nil {
		feed.away = map[string]statusOwnerRead{}
	}
	feed.away[host] = read
}

func pulseRuntimeForFiber(feed *statusFeed, origin, uid, slug string, config *shuttle.Pulse) *PulseEntry {
	if feed == nil {
		return nil
	}
	for _, row := range feed.Fibers {
		if row.Origin == origin && (row.Fiber["uid"] == uid || row.Fiber["id"] == uid || row.Fiber["slug"] == slug) {
			return pulseRuntime(row.Pulse, config)
		}
	}
	return nil
}

func pulseRuntime(raw map[string]any, config *shuttle.Pulse) *PulseEntry {
	state, _ := raw["state"].(string)
	if state == "" {
		return nil
	}
	entry := &PulseEntry{State: state}
	if config != nil {
		entry.Every, entry.Window = config.Every, config.Window
	}
	if value, ok := raw["next_tick"].(string); ok && value != "" {
		entry.NextTick = &value
	}
	if value, ok := raw["last_tick"].(string); ok && value != "" {
		entry.LastTick = &value
	}
	return entry
}

func (a *app) fetchStatusFeed() (*statusFeed, error) {
	endpoint, err := a.daemonEndpoint("/api/v1/fibers/composite")
	if err != nil {
		return nil, err
	}
	feed, err := getDaemonJSON[statusFeed](a, endpoint, "parsing owner status inventory")
	return &feed, err
}

// Inventory rows come from owners, including constitutions absent from this
// archive. Local mirrors are considered only for unavailable owner feeds.
func (a *app) ownerInventoryRows(only string) ([]FiberStatus, error) {
	feed, err := a.fetchStatusFeed()
	if err != nil {
		return nil, err
	}
	own, err := a.resolveOwnHost("")
	if err != nil {
		return nil, err
	}
	rows := []FiberStatus{}
	seen := map[string]bool{}
	var disagreements []FiberStatus
	for _, entry := range feed.Fibers {
		if only != "" && entry.Origin != only {
			continue
		}
		f, err := statusDocument(entry.Fiber)
		if err != nil {
			return nil, err
		}
		block, ok, err := shuttle.BlockOf(f)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		if block.Host != entry.Origin && !(block.Host == "" && entry.Origin == own) {
			// The owner or an archive fallback may supply this document.
			disagreements = append(disagreements, FiberStatus{FiberID: f.ID, Origin: block.Host, Kind: block.Kind, Agent: block.Agent, State: "ownership disagreement", Stale: true, Source: "inventory", ReadError: fmt.Sprintf("inventory origin %q does not own fiber (host %q)", entry.Origin, block.Host)})
			continue
		}
		key := entry.Origin + ":" + f.ID
		origin := entry.Origin
		if origin == own {
			origin = ""
		}
		originInfo, known := feed.Origins[entry.Origin]
		stale := !known || originInfo.Stale || (originInfo.Cache.State != "" && originInfo.Cache.State != "fresh")
		running := len(entry.Runtime) > 0 && !stale
		row := FiberStatus{FiberID: f.ID, Origin: origin, Kind: block.Kind, Agent: block.Agent, Pulse: block.Pulse, PulseRuntime: pulseRuntime(entry.Pulse, block.Pulse), Running: running, State: computeState(block, f.Status, running), Stale: stale, Source: "owner"}
		row.Session, _ = entry.Runtime["tmux_session"].(string)
		if horizonStashed(f) && !running {
			row.State = "resting"
		}
		if stale {
			row.Source = "owner_cache"
		}
		rows = append(rows, row)
		seen[key] = true
	}
	stores, storeErr := a.shuttleStores()
	var entries []shuttleEntry
	if storeErr == nil {
		entries, _ = a.listShuttleFibersAcrossStores(stores)
	}
	for _, entry := range entries {
		host := entry.Block.Host
		if host == "" || host == own || (only != "" && host != only) || seen[host+":"+entry.FiberID] {
			continue
		}
		origin, known := feed.Origins[host]
		if known && !origin.Stale && (origin.Cache.State == "" || origin.Cache.State == "fresh") {
			continue
		}
		row, err := a.statusRemoteRow(entry, feed)
		if err != nil {
			return nil, err
		}
		rows = append(rows, row)
		seen[host+":"+entry.FiberID] = true
	}
	for _, row := range disagreements {
		key := row.Origin + ":" + row.FiberID
		if row.Origin == "" {
			key = own + ":" + row.FiberID
		}
		if !seen[key] && (only == "" || only == row.Origin) {
			rows = append(rows, row)
			seen[key] = true
		}
	}
	return rows, nil
}
