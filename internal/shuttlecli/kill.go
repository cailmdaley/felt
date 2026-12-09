package shuttlecli

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/spf13/cobra"
)

func (a *app) killCmd() *cobra.Command {
	var host string
	cmd := &cobra.Command{
		Use:   "kill <fiber|terminal>",
		Short: "Stop a worker without changing its lifecycle",
		Long: `Stop the fiber's live worker through the daemon that owns it. It writes no
status, outcome or verdict: a fiber that is still active stays armed, so its
daemon may launch a fresh worker. Use rest or close to settle it instead.

The fiber resolves from any directory and must match exactly. A fiber with no
worker is reported and is not an error. --json prints the daemon's answer,
{fiber_id, killed, session}.

A worker terminal's name, as shuttle status --workers lists it, stops that terminal instead:
the way to end a worker with no fiber, such as a capture-1a2b3c4d that never
claimed one. --host names the host it runs on (default: this host). Only a
terminal Shuttle launched is stopped; --json prints {terminal, killed, session}.`,
		Example: `  shuttle kill work/reports
  shuttle kill capture-1a2b3c4d --host narval`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if isLaunchedTerminalName(args[0]) {
				return a.killTerminal(cmd, args, host)
			}
			if host != "" {
				return errors.New("--host applies to a worker terminal; a fiber's kill routes to its owner")
			}
			fiber, err := a.resolveOwnedFiber(args[0])
			if err != nil {
				return err
			}
			owner, err := a.routeOwnerForCommand(cmd, args, fiber.Host)
			if err != nil {
				return err
			}
			body, err := a.postToOwner(cmd, args, owner, "/api/v1/kill", map[string]any{
				"fiber_id": fiber.UID, "origin": fiber.Host,
			})
			if err != nil {
				return err
			}
			if a.json {
				a.printDaemonBody(body)
				return nil
			}
			var reply struct {
				Killed  bool   `json:"killed"`
				Session string `json:"session"`
			}
			if err := json.Unmarshal(body, &reply); err != nil {
				return fmt.Errorf("parsing kill response: %w", err)
			}
			if !reply.Killed {
				fmt.Fprintf(a.env.Stdout, "%s has no live worker on %s\n", fiber.ID, fiber.Host)
				return nil
			}
			fmt.Fprintf(a.env.Stdout, "killed %s (%s on %s)\n", reply.Session, fiber.ID, fiber.Host)
			return nil
		},
	}
	cmd.Flags().StringVar(&host, "host", "", "Host a worker terminal runs on (default: this host)")
	return cmd
}

// killTerminal stops the worker terminal args[0] names on host ("" for this
// one) through that host's daemon.
func (a *app) killTerminal(cmd *cobra.Command, args []string, host string) error {
	target := strings.TrimSpace(host)
	if target == "" {
		own, err := a.resolveOwnHost("")
		if err != nil {
			return err
		}
		target = own
	}
	owner, err := a.routeOwnerForCommand(cmd, args, target)
	if err != nil {
		return err
	}
	body, err := a.postToOwner(cmd, args, owner, "/api/v1/kill", map[string]any{
		"terminal": args[0], "origin": target,
	})
	if err != nil {
		return err
	}
	if a.json {
		a.printDaemonBody(body)
		return nil
	}
	var reply struct {
		Killed  bool   `json:"killed"`
		Session string `json:"session"`
	}
	if err := json.Unmarshal(body, &reply); err != nil {
		return fmt.Errorf("parsing kill response: %w", err)
	}
	if !reply.Killed {
		fmt.Fprintf(a.env.Stdout, "%s is not a live worker terminal on %s\n", args[0], target)
		return nil
	}
	fmt.Fprintf(a.env.Stdout, "killed %s on %s\n", reply.Session, target)
	return nil
}

// postToOwner posts payload to path on the local daemon, which routes it by
// the payload's origin; owner is routeOwnerForCommand's answer, "" for this
// host. args name the action in an error's advice.
func (a *app) postToOwner(cmd *cobra.Command, args []string, owner, path string, payload map[string]any) ([]byte, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	endpoint, err := a.daemonEndpoint(path)
	if err != nil {
		return nil, err
	}
	if owner == "" {
		return a.postDaemon(endpoint, body, daemonPostTimeout)
	}
	reply, err := a.postRouted(owner, endpoint, body)
	if err != nil {
		return nil, remoteRouteError(cmd, args, owner, err)
	}
	return reply, nil
}
