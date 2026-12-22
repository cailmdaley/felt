package shuttlecli

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/spf13/cobra"
)

func (a *app) shuttleSayCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "say [<text> | --held | --play | --next | --stop]",
		Short: "Speak a line aloud on the human's speaker, in your role's voice",
		Long: `Queue one line on the spoken outbox. The daemon routes it to the host
whose speaker you can hear, renders it with pocket-tts in the voice of the calling worker's
role (the charter's voice: field, else dylan_thomas), and plays it after any
lines already queued. Playback holds while the human is talking, and while no
speaker can be heard. A line still waiting after ten minutes is dropped
(speech_minutes in the voice settings).

Speak only inside a conversation the human is having with you by voice, and then
speak the whole reply as several short, interruptible lines; the card keeps the
exact wording. Never unprompted.

A worker is identified from its session; --fiber names the speaker from a
terminal, and --voice overrides the voice for this line.`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if on, _ := cmd.Flags().GetBool("voices"); on {
				if len(args) != 0 {
					return fmt.Errorf("--voices takes no text")
				}
				if err := refuseFlags(cmd, "is for a spoken line, and --voices speaks none", "fiber", "voice"); err != nil {
					return err
				}
				return delegate(cmd, a.shuttleVoicesCmd(), nil)
			}
			for _, flag := range []string{"held", "play", "next", "stop"} {
				if on, _ := cmd.Flags().GetBool(flag); on {
					if len(args) != 0 || cmd.Flags().Changed("fiber") || cmd.Flags().Changed("voice") {
						return fmt.Errorf("speaker controls cannot be combined with text, --fiber or --voice")
					}
					return a.speakerControl(cmd)
				}
			}
			if len(args) != 1 {
				return fmt.Errorf("provide text or --held, --play, --next, --stop")
			}
			fiber, _ := cmd.Flags().GetString("fiber")
			voice, _ := cmd.Flags().GetString("voice")
			request := map[string]any{"text": args[0]}
			if fiber = strings.TrimSpace(fiber); fiber == "" {
				f, err := a.currentWorkerFiber()
				if err != nil {
					return fmt.Errorf("%w (or pass --fiber)", err)
				}
				fiber = f.UID
				if fiber == "" {
					fiber = f.ID
				}
			}
			request["fiber_id"] = fiber
			if voice = strings.TrimSpace(voice); voice != "" {
				request["voice"] = voice
			}
			body, err := a.postLocal("/api/v1/speak", request)
			if err != nil {
				return err
			}
			if a.json {
				a.printDaemonBody(body)
				return nil
			}
			var answer struct {
				Voice    string `json:"voice"`
				Ahead    int    `json:"ahead"`
				Held     bool   `json:"held"`
				Heard    *bool  `json:"heard"`
				Recorder string `json:"recorder"`
			}
			if err := json.Unmarshal(body, &answer); err != nil {
				return fmt.Errorf("decoding speak answer: %w", err)
			}
			when := "next"
			if answer.Held {
				when = "held until its card is in view"
			} else if answer.Heard != nil && !*answer.Heard {
				when = "held until someone can hear its speaker"
			} else if answer.Ahead > 0 {
				when = fmt.Sprintf("after %d queued", answer.Ahead)
			}
			fmt.Fprintf(a.env.Stdout, "Speaking on %s as %s, %s\n", answer.Recorder, answer.Voice, when)
			return nil
		},
	}
	cmd.Flags().String("fiber", "", "Fiber whose role's voice speaks (default: the calling worker)")
	cmd.Flags().String("voice", "", "Voice for this line: a bank voice or a pocket-tts built-in")
	cmd.Flags().Bool("held", false, "List spoken lines held for cards out of view")
	cmd.Flags().Bool("play", false, "Play the held lines of the card waiting longest")
	cmd.Flags().Bool("next", false, "Play the next card's held lines")
	cmd.Flags().Bool("voices", false, "List the voices it can speak in, and the roles holding them")
	cmd.Flags().Bool("stop", false, "Close spoken playback and leave the rest held")
	cmd.MarkFlagsMutuallyExclusive("voices", "held", "play", "next", "stop")
	return cmd
}

func (a *app) shuttleVoicesCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "voices",
		Short: "List the voices shuttle say can speak in, and the roles holding them",
		Long: `List the voice bank and pocket-tts built-ins on the host that speaks, each
with the role whose charter names it in voice:. Unclaimed voices carry no role.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			endpoint, err := a.daemonEndpoint("/api/v1/speak/voices")
			if err != nil {
				return err
			}
			body, err := a.getDaemon(endpoint, daemonRoutedPostTimeout)
			if err != nil {
				return err
			}
			if a.json {
				a.printDaemonBody(body)
				return nil
			}
			var answer struct {
				Voices []struct {
					Name string `json:"name"`
					Kind string `json:"kind"`
					Role string `json:"role"`
				} `json:"voices"`
			}
			if err := json.Unmarshal(body, &answer); err != nil {
				return fmt.Errorf("decoding voices: %w", err)
			}
			for _, v := range answer.Voices {
				line := fmt.Sprintf("%-16s %-8s", v.Name, v.Kind)
				if v.Role != "" {
					line += " roles/" + v.Role
				}
				fmt.Fprintln(a.env.Stdout, strings.TrimRight(line, " "))
			}
			return nil
		},
	}
}

func (a *app) speakerControl(cmd *cobra.Command) error {
	var actions []string
	for _, action := range []string{"play", "next", "stop"} {
		if on, _ := cmd.Flags().GetBool(action); on {
			actions = append(actions, action)
		}
	}
	var body []byte
	var err error
	switch len(actions) {
	case 0:
		var endpoint string
		if endpoint, err = a.daemonEndpoint("/api/v1/speak"); err == nil {
			body, err = a.getDaemon(endpoint, daemonRoutedPostTimeout)
		}
	case 1:
		body, err = a.postLocal("/api/v1/speak", map[string]any{"inbox": actions[0]})
	default:
		return fmt.Errorf("--play, --next and --stop are exclusive")
	}
	if err != nil {
		return err
	}
	if a.json {
		a.printDaemonBody(body)
		return nil
	}
	var answer struct {
		Held []struct {
			Name  string `json:"name"`
			N     int    `json:"n"`
			First string `json:"first"`
		} `json:"held"`
		Inbox struct {
			Playing bool `json:"playing"`
			Card    *struct {
				Name string `json:"name"`
			} `json:"card"`
		} `json:"inbox"`
	}
	if err := json.Unmarshal(body, &answer); err != nil {
		return fmt.Errorf("decoding speaker state: %w", err)
	}
	if answer.Inbox.Playing && answer.Inbox.Card != nil {
		fmt.Fprintf(a.env.Stdout, "Inbox on %s\n", answer.Inbox.Card.Name)
	} else if len(answer.Held) == 0 {
		fmt.Fprintln(a.env.Stdout, "Nothing held")
	}
	for _, card := range answer.Held {
		fmt.Fprintf(a.env.Stdout, "%s (%d): %s\n", card.Name, card.N, firstWords(card.First, 8))
	}
	return nil
}

// postLocal sends a JSON request through the local daemon, which routes it.
func (a *app) postLocal(path string, request map[string]any) ([]byte, error) {
	payload, err := json.Marshal(request)
	if err != nil {
		return nil, fmt.Errorf("encoding request: %w", err)
	}
	endpoint, err := a.daemonEndpoint(path)
	if err != nil {
		return nil, err
	}
	return a.postDaemon(endpoint, payload, daemonRoutedPostTimeout)
}

// firstWords is the first n words of text, marked when cut.
func firstWords(text string, n int) string {
	words := strings.Fields(text)
	if len(words) <= n {
		return strings.Join(words, " ")
	}
	return strings.Join(words[:n], " ") + " …"
}
