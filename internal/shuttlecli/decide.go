package shuttlecli

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/spf13/cobra"
)

type decideBatchInput struct {
	Fiber     string          `json:"fiber"`
	Decisions []boardDecision `json:"decisions"`
}

func validDecisionKind(kind string) bool {
	switch kind {
	case "", "choice", "taste", "comment", "challenge", "hold":
		return true
	default:
		return false
	}
}

func validDecisionMode(mode string) bool {
	return mode == "" || mode == "default-go" || mode == "hold"
}

func decisionSummaryText(d boardDecision) string {
	if d.Choice == "" {
		return fmt.Sprintf("cleared %s", d.ID)
	}
	label := d.Label
	if label == "" {
		label = d.Choice
	}
	var parts []string
	switch d.Kind {
	case "comment":
		parts = append(parts, fmt.Sprintf("comment on %s", d.ID))
	case "challenge":
		parts = append(parts, fmt.Sprintf("challenge %s: %s", d.ID, label))
	case "hold":
		parts = append(parts, fmt.Sprintf("hold %s: %s", d.ID, label))
	default:
		parts = append(parts, fmt.Sprintf("%s = %s", d.ID, label))
	}
	if d.Value != "" && d.Value != d.Choice && d.Value != label {
		parts = append(parts, fmt.Sprintf("(%s)", d.Value))
	}
	if d.Note != "" {
		parts = append(parts, "— "+d.Note)
	}
	return strings.Join(parts, " ")
}

func (a *app) resolveDecisionFiberUID(ref string) string {
	ref = strings.TrimSpace(ref)
	if ref == "" || isSessionULID(ref) {
		return ref
	}
	if f, _, _, err := a.shuttleResolveFiberRef(ref, false); err == nil && f != nil && f.UID != "" {
		return f.UID
	}
	return ref
}

func (a *app) recordLocalDecisions(fiberRef string, items []boardDecision) (string, []boardRecord, error) {
	uid := a.resolveDecisionFiberUID(fiberRef)
	if uid == "" {
		return "", nil, fmt.Errorf("fiber is required")
	}
	if len(items) == 0 {
		return "", nil, fmt.Errorf("at least one decision is required")
	}
	written := make([]boardRecord, 0, len(items))
	by := a.humanParty()
	for _, raw := range items {
		d := raw
		d.ID = strings.TrimSpace(d.ID)
		d.Choice = strings.TrimSpace(d.Choice)
		d.Label = strings.TrimSpace(d.Label)
		d.Value = strings.TrimSpace(d.Value)
		d.Note = strings.TrimSpace(d.Note)
		d.Kind = strings.TrimSpace(d.Kind)
		d.Mode = strings.TrimSpace(d.Mode)
		if d.ID == "" {
			return "", nil, fmt.Errorf("decision id is required")
		}
		if !validDecisionKind(d.Kind) {
			return "", nil, fmt.Errorf("decision %q has invalid kind %q (want choice, taste, comment, challenge, or hold)", d.ID, d.Kind)
		}
		if d.Kind == "" {
			d.Kind = "choice"
		}
		if !validDecisionMode(d.Mode) {
			return "", nil, fmt.Errorf("decision %q has invalid mode %q (want default-go or hold)", d.ID, d.Mode)
		}
		copyD := d
		rec := boardRecord{
			Kind:     "decision",
			Fiber:    uid,
			By:       by,
			Decision: &copyD,
			Text:     decisionSummaryText(copyD),
		}
		if err := a.appendBoard(rec); err != nil {
			return "", nil, err
		}
		written = append(written, rec)
	}
	return uid, written, nil
}

func (a *app) decideCmd() *cobra.Command {
	var label, value, note, kind, mode, origin, batchJSON string
	var isDefault, clear, deliver, delivered, clearAsk, local bool
	cmd := &cobra.Command{
		Use:   "decide <fiber> <decision-id> [choice]",
		Short: "Record a human's choice, comment, hold, or challenge on a fiber",
		Long: `Records a reversible structured decision on a fiber in the fleet board ledger
(events.jsonl), hydrating across devices and tapestries. Pass --deliver to also
send a formatted summary to the fiber's worker (and clear an open ask unless
--clear-ask=false). Pass --clear to remove an earlier choice for <decision-id>.`,
		Args: func(cmd *cobra.Command, args []string) error {
			if batchJSON != "" {
				return cobra.NoArgs(cmd, args)
			}
			if clear {
				return cobra.ExactArgs(2)(cmd, args)
			}
			return cobra.ExactArgs(3)(cmd, args)
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			if batchJSON != "" {
				if !local {
					return fmt.Errorf("--batch requires --local")
				}
				var input decideBatchInput
				if err := json.Unmarshal([]byte(batchJSON), &input); err != nil {
					return fmt.Errorf("parsing --batch: %w", err)
				}
				uid, written, err := a.recordLocalDecisions(input.Fiber, input.Decisions)
				if err != nil {
					return err
				}
				if a.json {
					return a.outputJSON(map[string]any{
						"ok":       true,
						"fiber":    uid,
						"recorded": len(written),
					})
				}
				fmt.Fprintf(a.env.Stdout, "recorded %d decision(s) on %s\n", len(written), uid)
				return nil
			}
			choice := ""
			if !clear {
				choice = strings.TrimSpace(args[2])
				if choice == "" {
					return fmt.Errorf("choice is required (or pass --clear)")
				}
			}
			if !validDecisionKind(strings.TrimSpace(kind)) {
				return fmt.Errorf("invalid --kind %q (want choice, taste, comment, challenge, or hold)", kind)
			}
			if !validDecisionMode(strings.TrimSpace(mode)) {
				return fmt.Errorf("invalid --mode %q (want default-go or hold)", mode)
			}
			d := boardDecision{
				ID:        strings.TrimSpace(args[1]),
				Choice:    choice,
				Label:     strings.TrimSpace(label),
				Value:     strings.TrimSpace(value),
				Default:   isDefault,
				Note:      strings.TrimSpace(note),
				Kind:      strings.TrimSpace(kind),
				Mode:      strings.TrimSpace(mode),
				Delivered: delivered,
			}
			if d.Kind == "" {
				d.Kind = "choice"
			}
			if local {
				uid, _, err := a.recordLocalDecisions(args[0], []boardDecision{d})
				if err != nil {
					return err
				}
				if a.json {
					return a.outputJSON(map[string]any{"ok": true, "fiber": uid, "decision": d})
				}
				fmt.Fprintf(a.env.Stdout, "recorded %s on %s\n", decisionSummaryText(d), args[0])
				return nil
			}
			payload := map[string]any{
				"fiber_id":  args[0],
				"decisions": []boardDecision{d},
				"deliver":   deliver,
				"clear_ask": clearAsk,
			}
			if strings.TrimSpace(origin) != "" {
				payload["origin"] = strings.TrimSpace(origin)
			}
			endpoint, err := a.daemonEndpoint("/api/v1/decide")
			if err != nil {
				return err
			}
			encoded, err := json.Marshal(payload)
			if err != nil {
				return err
			}
			body, err := a.postDaemon(endpoint, encoded, daemonPostTimeout)
			if err != nil {
				return err
			}
			if a.json {
				_, err = a.env.Stdout.Write(body)
				return err
			}
			fmt.Fprintf(a.env.Stdout, "recorded %s on %s\n", decisionSummaryText(d), args[0])
			return nil
		},
	}
	cmd.Flags().StringVar(&label, "label", "", "Human-readable label for the chosen option")
	cmd.Flags().StringVar(&value, "value", "", "Optional scalar or slider value")
	cmd.Flags().StringVar(&note, "note", "", "Optional note or caveat attached to the decision")
	cmd.Flags().StringVar(&kind, "kind", "choice", "Decision kind: choice, taste, comment, challenge, or hold")
	cmd.Flags().StringVar(&mode, "mode", "", "Decision mode: default-go or hold")
	cmd.Flags().BoolVar(&isDefault, "default", false, "Mark that this matches the running default")
	cmd.Flags().BoolVar(&clear, "clear", false, "Clear any earlier decision for <decision-id>")
	cmd.Flags().BoolVar(&deliver, "deliver", false, "Deliver the formatted decision to the fiber's worker")
	cmd.Flags().BoolVar(&clearAsk, "clear-ask", true, "Clear an open ask when delivering (default true)")
	cmd.Flags().StringVar(&origin, "origin", "", "Owning host for remote delivery")
	cmd.Flags().BoolVar(&local, "local", false, "Append directly to local events.jsonl without contacting the daemon")
	cmd.Flags().BoolVar(&delivered, "delivered", false, "Mark decision as delivered (daemon-internal)")
	_ = cmd.Flags().MarkHidden("delivered")
	cmd.Flags().StringVar(&batchJSON, "batch", "", "JSON batch for local recording (daemon-internal)")
	_ = cmd.Flags().MarkHidden("batch")
	return cmd
}
