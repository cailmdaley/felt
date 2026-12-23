package shuttle

import (
	"path/filepath"
	"strings"
	"testing"
)

// loadReg loads the fleet fixture — a registry wide enough to exercise every
// axis shape (a harness with no effort axis, one that caps below claude's, a
// chrome axis, a headless alias, an alias-of-alias base). These tests are about
// axis *logic*, not about which agents felt ships, so they read a fixture rather
// than the built-ins; trimming the shipped set must not touch them.
func loadReg(t *testing.T) *AgentRegistry {
	t.Helper()
	reg, err := loadAgentRegistryFromFile(filepath.Join("testdata", "agents.fleet.json"))
	if err != nil {
		t.Fatalf("loading fleet fixture: %v", err)
	}
	return reg
}

func TestResolve_BareClaudeUsesRegistryDefaultEffort(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	base, eff, err := reg.Resolve("claude-opus", Axes{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if base.ID != "claude-opus" {
		t.Fatalf("base = %q, want claude-opus", base.ID)
	}
	// claude-opus's registry default_effort is medium.
	if eff.Effort != "medium" || eff.Chrome {
		t.Fatalf("expected effort=medium and chrome=false, got %+v", eff)
	}
}

func TestResolve_ClaudeEffortValid(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	_, eff, err := reg.Resolve("claude-opus", Axes{Effort: "xhigh"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if eff.Effort != "xhigh" {
		t.Fatalf("effort = %q, want xhigh", eff.Effort)
	}
}

func TestResolve_EffortOutOfRange(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	// Copilot Grok caps at high; xhigh must be rejected.
	_, _, err := reg.Resolve("pi-grok", Axes{Effort: "xhigh"})
	if err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Fatalf("expected effort-out-of-range error, got: %v", err)
	}
}

func TestResolve_PiDefaultEffort(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	_, eff, err := reg.Resolve("pi-luna", Axes{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if eff.Effort != "max" {
		t.Fatalf("pi-luna default effort = %q, want max", eff.Effort)
	}
}

func TestResolve_EffortUnsupported(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	// openrouter pi agents have no effort axis.
	_, _, err := reg.Resolve("pi-kimi", Axes{Effort: "high"})
	if err == nil || !strings.Contains(err.Error(), "does not support an effort") {
		t.Fatalf("expected effort-unsupported error, got: %v", err)
	}
}

func TestResolve_ChromeOnNonClaudeRejected(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	_, _, err := reg.Resolve("codex-sol", Axes{Chrome: true})
	if err == nil || !strings.Contains(err.Error(), "chrome not supported") {
		t.Fatalf("expected chrome-unsupported error, got: %v", err)
	}
}

func TestResolve_ChromeAxisExpands(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	base, eff, err := reg.Resolve("claude-opus", Axes{Chrome: true})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if base.ID != "claude-opus" {
		t.Fatalf("base = %q, want claude-opus", base.ID)
	}
	if !eff.Chrome {
		t.Fatalf("expected chrome:true from block axis, got %+v", eff)
	}
}

func TestResolve_UltracodeHoldsBesideMaxAndIsClaudeOnly(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	_, eff, err := reg.Resolve("claude-opus", Axes{Effort: "max", Ultracode: true})
	if err != nil {
		t.Fatal(err)
	}
	if want := (Axes{Effort: "max", Ultracode: true}); eff != want {
		t.Fatalf("effective axes = %+v, want %+v", eff, want)
	}
	for _, id := range []string{"codex-sol", "pi-luna"} {
		if _, _, err := reg.Resolve(id, Axes{Ultracode: true}); err == nil || !strings.Contains(err.Error(), "ultracode not supported") {
			t.Fatalf("%s: expected ultracode-unsupported error, got: %v", id, err)
		}
	}
}

func TestResolve_HeadlessAliasExpands(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	base, eff, err := reg.Resolve("claude-haiku-headless", Axes{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if base.ID != "claude-haiku-headless" {
		t.Fatalf("alias identity = %q, want claude-haiku-headless", base.ID)
	}
	if !eff.Headless {
		t.Fatalf("expected headless:true from alias overlay, got %+v", eff)
	}
	// Headless composes with effort declared on the block.
	_, eff2, err := reg.Resolve("claude-opus-headless", Axes{Effort: "max"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !eff2.Headless || eff2.Effort != "max" {
		t.Fatalf("expected headless:true effort:max, got %+v", eff2)
	}
}

// Note: headless rejection on a non-claude harness is unreachable through the
// public API — headless has no shuttle:-block field, so it only ever arrives
// via a claude-base alias overlay. The validateAxes guard is symmetric
// defense-in-depth (mirroring the Elixir side's white-box test) for any future
// non-claude `*-headless` alias slipped into the registry.

func TestResolve_UnknownAgent(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	_, _, err := reg.Resolve("nope", Axes{})
	if err == nil || err.Error() != "nope is not an agent; `shuttle agents` lists them" {
		t.Fatalf("expected the not-an-agent refusal, got: %v", err)
	}
}

func TestValidate_AxesIntegration(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	// chrome on codex via the full Block validation path.
	b := &Block{Kind: "oneshot", ProjectDir: "/tmp/p", Host: "h", Agent: "codex-sol", Chrome: true}
	errs := Validate(b, reg)
	if len(errs) == 0 {
		t.Fatalf("expected validation error for chrome on codex")
	}
	// valid composition passes.
	b2 := &Block{Kind: "oneshot", ProjectDir: "/tmp/p", Host: "h", Agent: "claude-sonnet", Effort: "high", Chrome: true}
	if errs := Validate(b2, reg); len(errs) != 0 {
		t.Fatalf("expected valid, got: %v", errs)
	}
}

func TestValidate_IgnoresLegacySurface(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	for _, surface := range []string{"app", "cli", "old-value"} {
		if errs := Validate(&Block{Kind: "oneshot", ProjectDir: "/tmp/p", Host: "h", Agent: "claude-opus", Surface: surface}, reg); len(errs) != 0 {
			t.Fatalf("legacy surface %q should be ignored, got: %v", surface, errs)
		}
	}
}

func TestChromeCapableAgentIsABase(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	for _, rec := range reg.Records() {
		if !rec.IsAlias() && rec.ID == "claude-opus" {
			return
		}
	}
	t.Fatal("base records omitted chrome-capable claude-opus")
}
