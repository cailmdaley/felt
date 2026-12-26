package shuttlecli

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"time"

	"github.com/spf13/cobra"
)

// drawPageTimeout bounds one page: Chrome takes about a second for it.
const drawPageTimeout = 20 * time.Second

// drawnHolder is where the daemon's sdk/drawn.html leaves what a page drew.
var drawnHolder = regexp.MustCompile(`<pre id="drawn">([A-Za-z0-9+/=]+)</pre>`)

// drawPageCmd is what the daemon runs for a page a phone asks to see
// (Shuttle.PageDrawings).
func (a *app) drawPageCmd() *cobra.Command {
	return &cobra.Command{
		Use: "draw-page <url>", Hidden: true, Args: cobra.ExactArgs(1),
		Short: "Print the drawing that the daemon's sdk/drawn.html makes of a page",
		Long: `Open <url>, a page of the local daemon's sdk/drawn.html, in headless Chrome and
print the drawing it leaves there: {"light": …, "dark": …} as JSON.`,
		RunE: func(cmd *cobra.Command, args []string) error {
			drawing, err := a.drawPage(args[0])
			if err != nil {
				return err
			}
			_, err = a.env.Stdout.Write(append(drawing, '\n'))
			return err
		},
	}
}

func (a *app) drawPage(address string) ([]byte, error) {
	tmp, err := os.MkdirTemp("", "shuttle-draw-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	ctx, cancel := context.WithTimeout(context.Background(), drawPageTimeout)
	defer cancel()
	// The frames' own time runs along with the window's only in one process.
	cmd, err := a.headlessChrome(ctx, tmp, 900, 700, "--disable-features=IsolateSandboxedIframes", "--virtual-time-budget=8000", "--dump-dom", address)
	if err != nil {
		return nil, err
	}
	var complaints bytes.Buffer
	cmd.Stderr = &complaints
	page, runErr := cmd.Output()
	held := drawnHolder.FindSubmatch(page)
	if held == nil {
		return nil, fmt.Errorf("the page drew nothing: %s", failureLine(runErr, complaints.Bytes()))
	}
	drawing, err := base64.StdEncoding.DecodeString(string(held[1]))
	if err != nil {
		return nil, fmt.Errorf("the page's drawing does not decode: %w", err)
	}
	var looks map[string]struct {
		Failed string `json:"failed"`
	}
	if err := json.Unmarshal(drawing, &looks); err != nil {
		return nil, fmt.Errorf("the page's drawing is not JSON: %w", err)
	}
	if light, ok := looks["light"]; !ok || light.Failed != "" {
		return nil, errors.New("the page could not be drawn: " + oneLine(light.Failed))
	}
	return drawing, nil
}
