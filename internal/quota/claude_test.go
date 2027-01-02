package quota

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

func TestProbeClaudeExpiredAccessTokenWithValidRefreshTokenStaysAuthenticated(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired."}}`))
	}))
	t.Cleanup(srv.Close)

	makeProber := func(t *testing.T, credsJSON string) *Prober {
		t.Helper()
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(credsJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		env := sysenv.New(dir, []string{"CLAUDE_CONFIG_DIR=" + dir, "HOME=" + dir})
		return &Prober{Env: env, GOOS: "linux", HTTP: srv.Client(), ClaudeURL: srv.URL}
	}

	t.Run("valid refresh token reports error with authenticated=true", func(t *testing.T) {
		t.Parallel()
		p := makeProber(t, `{
			"claudeAiOauth": {
				"accessToken": "expired-access",
				"refreshToken": "valid-refresh",
				"expiresAt": 1798874352580,
				"refreshTokenExpiresAt": 1800584706488,
				"rateLimitTier": "default_claude_max_20x",
				"subscriptionType": "max"
			}
		}`)
		got := p.probeClaude(context.Background(), now, false)
		if !got.Authenticated || got.Status != "error" || !strings.Contains(got.Error, "refresh token valid") {
			t.Fatalf("got = %+v, want authenticated=true status=error mentioning refresh token valid", got)
		}
		if got.Plan != "max_20x" {
			t.Fatalf("plan = %q, want max_20x", got.Plan)
		}
	})

	t.Run("expired refresh token still reports unauthenticated", func(t *testing.T) {
		t.Parallel()
		p := makeProber(t, `{
			"claudeAiOauth": {
				"accessToken": "expired-access",
				"refreshToken": "expired-refresh",
				"expiresAt": 1798874352580,
				"refreshTokenExpiresAt": 1798874352580,
				"subscriptionType": "max"
			}
		}`)
		got := p.probeClaude(context.Background(), now, false)
		if got.Authenticated || got.Status != "unauthenticated" {
			t.Fatalf("got = %+v, want authenticated=false status=unauthenticated", got)
		}
	})

	t.Run("no refresh token still reports unauthenticated", func(t *testing.T) {
		t.Parallel()
		p := makeProber(t, `{
			"claudeAiOauth": {
				"accessToken": "expired-access",
				"expiresAt": 1798874352580,
				"subscriptionType": "max"
			}
		}`)
		got := p.probeClaude(context.Background(), now, false)
		if got.Authenticated || got.Status != "unauthenticated" {
			t.Fatalf("got = %+v, want authenticated=false status=unauthenticated", got)
		}
	})
}
