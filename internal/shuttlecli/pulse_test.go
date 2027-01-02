package shuttlecli

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPulseCommandFormatsFourLines(t *testing.T) {
	t.Parallel()
	payload := `{
		"host": "hub-a",
		"checked_at": 1800000000000,
		"hosts": {"up": 6, "total": 7, "skewed": ["node-b"], "unreachable": ["node-c"]},
		"workers": {"working": 39, "idle": 13, "blocked": 1, "awaiting_review": 12, "orchestrator_review": 4},
		"attention": {"asks": 1, "waiting": 11, "human_6h": 24, "total_6h": 545},
		"fuel": {
			"claude": {"status": "ok", "remaining_pct": 19.0},
			"antigravity": {"status": "ok", "remaining_pct": 83.0},
			"copilot": {"status": "unauthenticated"}
		}
	}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/pulse" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	}))
	defer srv.Close()

	env := testEnv(t)
	env.Set("SHUTTLE_DAEMON_URL", srv.URL)

	out, stderr, err := executeIn(t, env, t.TempDir(), "pulse")
	if err != nil {
		t.Fatalf("pulse: %v %s", err, stderr)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 4 {
		t.Fatalf("want 4 lines, got %d:\n%s", len(lines), out)
	}
	for _, want := range []string{
		"6/7 up (1 down: node-c; 1 skewed: node-b)",
		"39 working · 13 idle · 1 blocked · 12 awaiting review (4 orch)",
		"1 ask · 11 waiting · 24/545 human signal (6h)",
		"claude 19% · antigravity 83% · copilot unauthenticated",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("pulse output missing %q:\n%s", want, out)
		}
	}

	raw, stderr, err := executeIn(t, env, t.TempDir(), "pulse", "--json")
	if err != nil {
		t.Fatalf("pulse --json: %v %s", err, stderr)
	}
	if !strings.Contains(raw, `"awaiting_review": 12`) {
		t.Fatalf("unexpected json: %s", raw)
	}
}

func TestFormatPulseFuelParsesRealQuotaReportSchema(t *testing.T) {
	t.Parallel()
	fuel := map[string]any{
		"claude": map[string]any{
			"status":        "low",
			"authenticated": true,
			"windows": []any{
				map[string]any{"id": "five_hour", "remaining_percent": 44.0},
				map[string]any{"id": "seven_day", "remaining_percent": 19.0},
				map[string]any{"id": "seven_day_opus", "scope": "opus", "remaining_percent": 5.0},
			},
		},
		"antigravity": map[string]any{
			"status":        "ok",
			"authenticated": true,
			"groups": []any{
				map[string]any{"key": "claude_gpt", "windows": []any{map[string]any{"remaining_percent": 11.0}}},
				map[string]any{"key": "gemini", "windows": []any{map[string]any{"remaining_percent": 83.0}}},
			},
		},
		"copilot": map[string]any{
			"status":            "ok",
			"authenticated":     true,
			"remaining_percent": 72.0,
		},
	}
	got := formatPulseFuel(fuel)
	want := "claude 19% · antigravity 83% · copilot 72%"
	if got != want {
		t.Fatalf("formatPulseFuel = %q, want %q", got, want)
	}
}
