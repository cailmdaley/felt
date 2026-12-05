package shuttlecli

import (
	"errors"
	"fmt"

	"github.com/cailmdaley/felt/internal/shuttle"
)

// terminalBackend observes and closes terminals; only the daemon launches them.
type terminalBackend interface {
	ID() string
	Has(name string) (bool, error)
	Kill(name string) error
	LiveWorkers() (map[string]bool, error)
}

type terminalRef struct {
	Backend, Name, NativeSession, NativePane string
}

func (a *app) terminalBackends() ([]terminalBackend, error) {
	if a.terminals != nil {
		return a.terminals, nil
	}
	primary, err := shuttle.HostTerminal(a.env)
	if err != nil {
		var configErr shuttle.HostConfigError
		if errors.As(err, &configErr) && configErr.Kind == shuttle.HostErrBadTerminal {
			return nil, err
		}
		fmt.Fprintf(a.env.Stderr, "warning: cannot read terminal backend: %v; observing tmux only\n", err)
		primary = "tmux"
	}
	backends := []terminalBackend{}
	if primary == "rex" {
		backends = append(backends, &rexTerminal{a: a})
	}
	if _, err := a.env.LookPath("tmux"); err == nil {
		backends = append(backends, &tmuxTerminal{a: a})
	}
	a.terminals = backends
	return backends, nil
}

func (a *app) terminalHolder(name string) (terminalBackend, error) {
	backends, err := a.terminalBackends()
	if err != nil {
		return nil, err
	}
	var uncertain error
	for _, backend := range backends {
		present, err := backend.Has(name)
		if present {
			return backend, nil
		}
		if err != nil {
			uncertain = err
		}
	}
	return nil, uncertain
}

func (a *app) terminalSessionExists(name string) (bool, error) {
	holder, err := a.terminalHolder(name)
	return holder != nil, err
}

func (a *app) killTerminalSession(name string) error {
	holder, err := a.terminalHolder(name)
	if err != nil {
		return err
	}
	if holder == nil {
		return fmt.Errorf("no live terminal %q", name)
	}
	return holder.Kill(name)
}

func (a *app) liveTerminalSessions() (map[string]bool, error) {
	live := map[string]bool{}
	backends, err := a.terminalBackends()
	if err != nil {
		return nil, err
	}
	var failures []error
	for _, backend := range backends {
		names, err := backend.LiveWorkers()
		if err != nil {
			failures = append(failures, fmt.Errorf("%s listing: %w", backend.ID(), err))
		}
		for name, present := range names {
			if present {
				live[name] = true
			}
		}
	}
	return live, errors.Join(failures...)
}

// currentTerminalPane reads exact native coordinates without a backend probe.
func (a *app) currentTerminalPane() string {
	if a.env.Getenv("TMUX") != "" {
		return a.env.Getenv("TMUX_PANE")
	}
	if bid := a.env.Getenv("REX_BLOCK"); validRexBlock(bid) {
		return bid
	}
	return ""
}

// currentTerminal uses the live pane before inherited Rex context. A tmux
// server forked from a Rex block can pass its REX_* variables to every pane.
// A Rex terminal is named by REX_BLOCK; Rex before 0.1.0-preview.23 also sets
// REX_SESSION. The session comes from the binding index, so hooks never need a
// Rex process; an unbound terminal carries REX_SESSION or no session.
func (a *app) currentTerminal() (terminalRef, error) {
	if a.env.Getenv("TMUX") != "" {
		name, err := a.tmuxCurrentSession()
		return terminalRef{Backend: "tmux", Name: name, NativeSession: name, NativePane: a.env.Getenv("TMUX_PANE")}, err
	}
	sid, bid := a.env.Getenv("REX_SESSION"), a.env.Getenv("REX_BLOCK")
	if bid == "" {
		return terminalRef{}, fmt.Errorf("this terminal is outside tmux and Rex")
	}
	ref := terminalRef{Backend: "rex", NativeSession: sid, NativePane: bid}
	if !validRexBlock(bid) || sid != "" && !validRexSession(sid) {
		return ref, fmt.Errorf("invalid Rex session or block reference")
	}
	doc, err := (&rexTerminal{a: a}).bindings()
	if err != nil {
		return ref, err
	}
	for name, binding := range doc.Bindings {
		if binding.BlockID == bid && (sid == "" || binding.SessionID == sid) {
			if ref.Name != "" {
				ref.Name, ref.NativeSession = "", sid
				return ref, fmt.Errorf("ambiguous Rex terminal binding")
			}
			ref.Name, ref.NativeSession = name, binding.SessionID
		}
	}
	return ref, nil
}

// currentNativeTerminal is the existing terminal a claim or adoption records.
// A human-born Rex terminal has native IDs but no worker binding, and a damaged
// index must not hide them; one without REX_SESSION asks Rex for its session.
func (a *app) currentNativeTerminal() (string, string, error) {
	ref, err := a.currentTerminal()
	if ref.Backend == "rex" && ref.NativeSession == "" && validRexBlock(ref.NativePane) {
		sid, rexErr := (&rexTerminal{a: a}).sessionOfBlock(ref.NativePane)
		if rexErr != nil {
			return "", "", errors.Join(err, rexErr)
		}
		ref.NativeSession = sid
	}
	if err != nil && !(ref.Backend == "rex" && validRexRef(ref.NativeSession, ref.NativePane)) {
		return "", "", err
	}
	return ref.NativeSession, ref.NativePane, nil
}
