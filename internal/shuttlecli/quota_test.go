package shuttlecli

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/quota"
	"github.com/cailmdaley/felt/internal/sysenv"
)

const agyUsageFixture = `{
  "conversation_id": "",
  "status": "SUCCESS",
  "response": "Gemini Models\tWeekly Limit Remaining\t13%\t2026-12-19T21:51:21Z\n",
  "command": {
    "name": "usage",
    "data": {
      "groups": [
        {
          "name": "Gemini Models",
          "description": "Models within this group: Gemini Neon, Gemini Carbon",
          "buckets": [
            {
              "id": "gemini-weekly",
              "name": "Weekly Limit Remaining",
              "window": "weekly",
              "remaining_fraction": 0.12830080091953278,
              "reset_time": "2026-12-19T21:51:21Z"
            },
            {
              "id": "gemini-5h",
              "name": "Five Hour Limit Remaining",
              "window": "5h",
              "remaining_fraction": 0.8120296597480774,
              "reset_time": "2026-12-19T19:33:15Z"
            }
          ]
        },
        {
          "name": "Claude and GPT models",
          "description": "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          "buckets": [
            {
              "id": "3p-weekly",
              "name": "Weekly Limit Remaining",
              "window": "weekly",
              "remaining_fraction": 0.3422521948814392,
              "reset_time": "2026-12-26T05:47:42Z"
            },
            {
              "id": "3p-5h",
              "name": "Five Hour Limit Remaining",
              "window": "5h",
              "remaining_fraction": 1
            }
          ]
        }
      ]
    }
  }
}`

const claudeUsageFixture = `{
  "five_hour": null,
  "seven_day": {
    "utilization": 90.0,
    "utilization_precise": 89.9,
    "resets_at": "2026-12-20T01:00:00+00:00"
  },
  "limits": [
    {
      "kind": "weekly_all",
      "group": "weekly",
      "percent": 90,
      "percent_precise": 89.9,
      "resets_at": "2026-12-20T01:00:00+00:00",
      "scope": null
    },
    {
      "kind": "weekly_scoped",
      "group": "weekly",
      "percent": 80,
      "percent_precise": 79.7,
      "resets_at": "2026-12-20T01:00:00+00:00",
      "scope": {"model": {"display_name": "Fable"}},
      "scope_key": "fable"
    }
  ]
}`

const copilotUsageFixture = `{
  "copilot_plan": "individual",
  "quota_reset_date_utc": "2027-01-01T00:00:00.000Z",
  "quota_snapshots": {
    "premium_interactions": {
      "remaining": 150,
      "entitlement": 1500,
      "credits_used": 1350,
      "percent_remaining": 10.0,
      "unlimited": false
    }
  }
}`

func writeFakeExecutable(t *testing.T, dir, name, script string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func runQuotaCmd(t *testing.T, a *app, args ...string) (string, string, int) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	a.env.Stdout = &stdout
	a.env.Stderr = &stderr
	root := a.rootCmd()
	root.SetArgs(append([]string{"quota"}, args...))
	code := exitCode(a.env, root.Execute())
	return stdout.String(), stderr.String(), code
}

func TestShuttleQuotaLiveFixtures(t *testing.T) {
	t.Parallel()

	home := t.TempDir()
	binDir := t.TempDir()

	// Seed Claude credentials.
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{
		"claudeAiOauth": {
			"accessToken": "test-claude-token",
			"subscriptionType": "max",
			"rateLimitTier": "default_claude_max_20x"
		}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Seed Pi Copilot credentials.
	piDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(piDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(piDir, "auth.json"), []byte(`{
		"github-copilot": {"type": "oauth", "refresh": "gho_test_token"}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Seed Antigravity onboarding + fake agy binary.
	agyCache := filepath.Join(home, ".gemini", "antigravity-cli", "cache")
	if err := os.MkdirAll(agyCache, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agyCache, "onboarding.json"), []byte(`{"onboardingComplete":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	fixtureFile := filepath.Join(t.TempDir(), "agy-usage.json")
	if err := os.WriteFile(fixtureFile, []byte(agyUsageFixture), 0o644); err != nil {
		t.Fatal(err)
	}
	writeFakeExecutable(t, binDir, "agy", `if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then cat "`+fixtureFile+`"; exit 0; fi; exit 2`)

	var claudeAuthHeader, claudeBetaHeader, copilotAuthHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/oauth/usage":
			claudeAuthHeader = r.Header.Get("Authorization")
			claudeBetaHeader = r.Header.Get("anthropic-beta")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(claudeUsageFixture))
		case "/copilot_internal/user":
			copilotAuthHeader = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(copilotUsageFixture))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	env := sysenv.New(home, []string{
		"HOME=" + home,
		"PATH=" + binDir + ":/usr/bin:/bin",
		"SHUTTLE_HOST=workstation",
	})
	now := time.Date(2026, 12, 19, 17, 40, 0, 0, time.UTC)

	makeApp := func() *app {
		a := newApp(env)
		a.eventNow = func() time.Time { return now }
		a.quota.HTTP = srv.Client()
		a.quota.ClaudeURL = srv.URL + "/api/oauth/usage"
		a.quota.CopilotURL = srv.URL + "/copilot_internal/user"
		return a
	}

	// 1. JSON output.
	jsonOut, stderr, code := runQuotaCmd(t, makeApp(), "--json")
	if code != 0 || stderr != "" {
		t.Fatalf("shuttle quota --json failed: code=%d stderr=%q", code, stderr)
	}
	if claudeAuthHeader != "Bearer test-claude-token" {
		t.Errorf("claude Authorization header = %q", claudeAuthHeader)
	}
	if claudeBetaHeader != "oauth-2025-04-20" {
		t.Errorf("claude anthropic-beta header = %q", claudeBetaHeader)
	}
	if copilotAuthHeader != "token gho_test_token" {
		t.Errorf("copilot Authorization header = %q", copilotAuthHeader)
	}

	var report quota.Report
	if err := json.Unmarshal([]byte(jsonOut), &report); err != nil {
		t.Fatalf("unmarshal report: %v\n%s", err, jsonOut)
	}
	if report.Host != "workstation" {
		t.Errorf("host = %q, want workstation", report.Host)
	}
	if report.CheckedAt != "2026-12-19T17:40:00Z" {
		t.Errorf("checked_at = %q", report.CheckedAt)
	}

	// Claude assertions.
	if report.Claude == nil || report.Claude.Status != "low" || !report.Claude.Authenticated || report.Claude.Plan != "max_20x" {
		t.Fatalf("unexpected claude quota: %+v", report.Claude)
	}
	if len(report.Claude.Windows) != 2 {
		t.Fatalf("want 2 deduped claude windows (seven_day + scoped fable), got %d: %+v", len(report.Claude.Windows), report.Claude.Windows)
	}
	if *report.Claude.Windows[0].UsedPercent != 89.9 || *report.Claude.Windows[0].RemainingPercent != 10.1 {
		t.Errorf("seven_day percentages = used:%v rem:%v", *report.Claude.Windows[0].UsedPercent, *report.Claude.Windows[0].RemainingPercent)
	}
	if report.Claude.Windows[0].ResetsAt != "2026-12-20T01:00:00Z" {
		t.Errorf("seven_day resets_at = %q", report.Claude.Windows[0].ResetsAt)
	}
	if report.Claude.Windows[1].Scope != "fable" {
		t.Errorf("second claude window scope = %q, want fable", report.Claude.Windows[1].Scope)
	}

	// Antigravity assertions.
	if report.Antigravity == nil || report.Antigravity.Status != "low" || !report.Antigravity.Authenticated {
		t.Fatalf("unexpected antigravity quota: %+v", report.Antigravity)
	}
	if len(report.Antigravity.Groups) != 2 {
		t.Fatalf("want 2 agy groups, got %d", len(report.Antigravity.Groups))
	}
	gem := report.Antigravity.Groups[0]
	if gem.Key != "gemini" || gem.Status != "low" || len(gem.Windows) != 2 {
		t.Fatalf("unexpected gemini group: %+v", gem)
	}
	if *gem.Windows[0].RemainingPercent != 12.8 || gem.Windows[0].ResetsAt != "2026-12-19T21:51:21Z" {
		t.Errorf("gemini-weekly = %+v", gem.Windows[0])
	}
	if *gem.Windows[1].RemainingPercent != 81.2 || gem.Windows[1].ResetsAt != "2026-12-19T19:33:15Z" {
		t.Errorf("gemini-5h = %+v", gem.Windows[1])
	}
	tp := report.Antigravity.Groups[1]
	if tp.Key != "claude_gpt" || tp.Status != "ok" || len(tp.Windows) != 2 {
		t.Fatalf("unexpected claude_gpt group: %+v", tp)
	}
	if *tp.Windows[0].RemainingPercent != 34.2 || tp.Windows[0].ResetsAt != "2026-12-26T05:47:42Z" {
		t.Errorf("3p-weekly = %+v", tp.Windows[0])
	}
	if *tp.Windows[1].RemainingPercent != 100 || tp.Windows[1].ResetsAt != "" {
		t.Errorf("3p-5h = %+v", tp.Windows[1])
	}

	// Copilot assertions.
	if report.Copilot == nil || report.Copilot.Status != "low" || !report.Copilot.Authenticated || report.Copilot.Plan != "individual" {
		t.Fatalf("unexpected copilot quota: %+v", report.Copilot)
	}
	if *report.Copilot.Remaining != 150 || *report.Copilot.Entitlement != 1500 || *report.Copilot.RemainingPercent != 10 {
		t.Errorf("copilot counts = %+v", report.Copilot)
	}

	// 2. Human-readable output.
	textOut, stderr, code := runQuotaCmd(t, makeApp())
	if code != 0 || stderr != "" {
		t.Fatalf("shuttle quota text failed: code=%d stderr=%q", code, stderr)
	}
	for _, want := range []string{
		"Subscription quotas on workstation (2026-12-19 17:40Z)",
		"Claude Max",
		"max_20x",
		"weekly 10% left (90% used, resets 2026-12-20T01:00Z, in 7h20m)",
		"Agy · Gemini",
		"weekly 13% left (resets 2026-12-19T21:51Z, in 4h11m)",
		"5h 81% left (resets 2026-12-19T19:33Z, in 1h53m)",
		"Agy · Claude/GPT",
		"weekly 34% left (resets 2026-12-26T05:47Z, in 6d12h)",
		"5h 100% left",
		"GitHub Copilot",
		"150/1500 premium left (10.0%)",
	} {
		if !strings.Contains(textOut, want) {
			t.Errorf("human output missing %q\nfull output:\n%s", want, textOut)
		}
	}
}

func TestShuttleQuotaMissingAndNoNetwork(t *testing.T) {
	t.Parallel()

	// Empty home, empty PATH -> everything missing/unauthenticated, exits 0.
	home := t.TempDir()
	env := sysenv.New(home, []string{
		"HOME=" + home,
		"PATH=" + t.TempDir(),
		"SHUTTLE_HOST=bare-host",
	})
	a := newApp(env)
	out, stderr, code := runQuotaCmd(t, a, "--json")
	if code != 0 || stderr != "" {
		t.Fatalf("bare host failed: code=%d stderr=%q", code, stderr)
	}
	var report quota.Report
	if err := json.Unmarshal([]byte(out), &report); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if report.Claude.Status != "unauthenticated" || report.Claude.Authenticated {
		t.Errorf("claude = %+v", report.Claude)
	}
	if report.Antigravity.Status != "unavailable" || report.Antigravity.Authenticated {
		t.Errorf("antigravity = %+v", report.Antigravity)
	}
	if report.Copilot.Status != "unauthenticated" || report.Copilot.Authenticated {
		t.Errorf("copilot = %+v", report.Copilot)
	}

	// With credentials + --no-network -> zero network/CLI calls, status offline.
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"tok","subscriptionType":"max"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".pi", "agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".pi", "agent", "auth.json"), []byte(`{"github-copilot":{"access":"tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".gemini", "antigravity-cli", "cache"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".gemini", "antigravity-cli", "cache", "onboarding.json"), []byte(`{"onboardingComplete":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	binDir := t.TempDir()
	writeFakeExecutable(t, binDir, "agy", "echo should not run >&2; exit 99")

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	envOffline := sysenv.New(home, []string{"HOME=" + home, "PATH=" + binDir, "SHUTTLE_HOST=offline-host"})
	a2 := newApp(envOffline)
	a2.quota.HTTP = srv.Client()
	a2.quota.ClaudeURL = srv.URL + "/claude"
	a2.quota.CopilotURL = srv.URL + "/copilot"

	out2, stderr2, code2 := runQuotaCmd(t, a2, "--no-network", "--json")
	if code2 != 0 || stderr2 != "" {
		t.Fatalf("--no-network failed: code=%d stderr=%q", code2, stderr2)
	}
	if hits.Load() != 0 {
		t.Fatalf("--no-network made %d HTTP requests", hits.Load())
	}
	var offlineReport quota.Report
	if err := json.Unmarshal([]byte(out2), &offlineReport); err != nil {
		t.Fatalf("unmarshal offline: %v", err)
	}
	if offlineReport.Claude.Status != "offline" || offlineReport.Antigravity.Status != "offline" || offlineReport.Copilot.Status != "offline" {
		t.Fatalf("want all offline, got claude=%s agy=%s copilot=%s",
			offlineReport.Claude.Status, offlineReport.Antigravity.Status, offlineReport.Copilot.Status)
	}
}

func TestShuttleQuotaErrorAndEdgeStates(t *testing.T) {
	t.Parallel()

	home := t.TempDir()
	binDir := t.TempDir()

	// Claude credentials via macOS Keychain fallback (no .credentials.json on disk).
	writeFakeExecutable(t, binDir, "security", `printf '{"claudeAiOauth":{"accessToken":"keychain-tok","rateLimitTier":"default_claude_pro"}}'`)
	// Antigravity returns unauthenticated error.
	writeFakeExecutable(t, binDir, "agy", `echo "Error: user is not logged in" >&2; exit 1`)
	// Copilot credentials present.
	if err := os.MkdirAll(filepath.Join(home, ".pi", "agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".pi", "agent", "auth.json"), []byte(`{"github-copilot":{"refresh":"gho_x"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/claude":
			// Primary weekly is ok (20% used), scoped model limit is 100% used -> overall Claude stays ok.
			_, _ = w.Write([]byte(`{
				"seven_day": {"utilization": 20.0, "resets_at": "2026-12-25T00:00:00Z"},
				"limits": [{"kind": "weekly_scoped", "group": "weekly", "percent": 100, "scope_key": "special"}]
			}`))
		case "/copilot":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("upstream down"))
		}
	}))
	t.Cleanup(srv.Close)

	env := sysenv.New(home, []string{"HOME=" + home, "PATH=" + binDir + ":/usr/bin:/bin", "SHUTTLE_HOST=edge-host"})
	a := newApp(env)
	a.hostGOOS = "darwin"
	a.quota.HTTP = srv.Client()
	a.quota.ClaudeURL = srv.URL + "/claude"
	a.quota.CopilotURL = srv.URL + "/copilot"

	out, _, code := runQuotaCmd(t, a, "--json")
	if code != 0 {
		t.Fatalf("unexpected non-zero exit %d", code)
	}
	var report quota.Report
	if err := json.Unmarshal([]byte(out), &report); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if report.Claude.Status != "ok" || report.Claude.Plan != "pro" {
		t.Errorf("keychain claude = %+v, want ok/pro", report.Claude)
	}
	if report.Antigravity.Status != "unauthenticated" || report.Antigravity.Authenticated {
		t.Errorf("agy unauth = %+v", report.Antigravity)
	}
	if report.Copilot.Status != "error" || !strings.Contains(report.Copilot.Error, "HTTP 503") {
		t.Errorf("copilot error = %+v", report.Copilot)
	}
}
