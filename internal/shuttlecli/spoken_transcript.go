package shuttlecli

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

func (a *app) listenCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "listen",
		Short: "Read the day's spoken transcript, with the card each line went to",
		Long: `Read the day's spoken transcript from the recorder through the local daemon.
Filter by date, card, recorder, or inclusive spoken time; --json returns the
complete response. Each voice batch points to its place with --since.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error { return a.spokenTranscript(cmd) },
	}
	addSpokenTranscriptFlags(cmd)
	return cmd
}

func addSpokenTranscriptFlags(cmd *cobra.Command) {
	cmd.Flags().String("date", "", "Recorder-local date (YYYY-MM-DD; default today)")
	cmd.Flags().String("fiber", "", "Card ID, path or slug")
	cmd.Flags().String("since", "", "Inclusive recorder-local time (HH:MM[:SS])")
	cmd.Flags().String("recorder", "", "Recorder host (default: local daemon)")
}

func (a *app) spokenTranscript(cmd *cobra.Command) error {
	query := url.Values{}
	for _, flag := range []string{"date", "fiber", "since", "recorder"} {
		if cmd.Flags().Changed(flag) {
			value, _ := cmd.Flags().GetString(flag)
			query.Set(flag, value)
		}
	}
	endpoint, err := a.daemonEndpoint("/api/v1/voice/transcript")
	if err != nil {
		return err
	}
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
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
		Rows []struct {
			Time      time.Time `json:"t"`
			Speaker   string    `json:"speaker"`
			Text      string    `json:"text"`
			FiberID   string    `json:"fiber_id"`
			Slug      string    `json:"slug"`
			Held      bool      `json:"held"`
			Recovered bool      `json:"recovered"`
		} `json:"rows"`
	}
	if err := json.Unmarshal(body, &answer); err != nil {
		return fmt.Errorf("decoding spoken transcript: %w", err)
	}
	lineBreaks := strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ")
	for _, row := range answer.Rows {
		card := "—"
		if row.Slug != "" {
			card = row.Slug[strings.LastIndex(row.Slug, "/")+1:]
		} else if row.FiberID != "" {
			card = row.FiberID[strings.LastIndex(row.FiberID, "/")+1:]
		}
		// Speech that reached nobody is held or recovered, drawn as the board draws it.
		arrow := "→ " + card
		if row.Recovered {
			arrow = "⇢ " + card + " (recovered)"
		} else if row.Held {
			arrow = "⇢ " + card + " (held)"
		}
		text := lineBreaks.Replace(row.Text)
		fmt.Fprintf(a.env.Stdout, "%s %s %s: %s\n", row.Time.Format("15:04:05"), row.Speaker, arrow, text)
	}
	return nil
}
