package shuttlecli

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

func TestDrawPagePrintsWhatThePageDrew(t *testing.T) {
	t.Parallel()
	drawn := func(json string) string {
		return `<html><body><pre id="drawn">` + base64.StdEncoding.EncodeToString([]byte(json)) + `</pre></body></html>`
	}
	for name, c := range map[string]struct{ page, out, err string }{
		"a drawing":      {page: drawn(`{"light":{"w":390,"ops":[["set","κ"]]},"dark":{"w":390}}`), out: `{"light":{"w":390,"ops":[["set","κ"]]},"dark":{"w":390}}`},
		"a failed page":  {page: drawn(`{"light":{"failed":"no canvas"},"dark":{"w":390}}`), err: "the page could not be drawn: no canvas"},
		"an empty page":  {page: `<html></html>`, err: "the page drew nothing"},
		"a broken frame": {page: drawn(`{"light":`), err: "is not JSON"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			env.Set("DRAWN", c.page)
			// Chrome says a good deal of its own on stderr.
			sysenvtest.FakeCommand(t, env, "google-chrome", `#!/bin/sh
echo "ERROR: no D-Bus here" >&2
for last in "$@"; do :; done
[ "$last" = "http://localhost:4000/sdk/drawn.html?page=x" ] && printf '%s' "$DRAWN"
`)
			out, err := runIn(t, env, t.TempDir(), "draw-page", "http://localhost:4000/sdk/drawn.html?page=x")
			if c.err != "" {
				if err == nil || !strings.Contains(err.Error(), c.err) {
					t.Fatalf("want %q, got %v\n%s", c.err, err, out)
				}
				return
			}
			if err != nil || strings.TrimSpace(out) != c.out {
				t.Fatalf("got %v\n%s", err, out)
			}
		})
	}
}
