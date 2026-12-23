package shuttle

import (
	"slices"
	"testing"
)

// TestBuiltinRegistry_IsComplete pins the maintained default fleet. The point
// is that a fresh install is useful without copying an operator's agents.json.
func TestBuiltinRegistry_IsComplete(t *testing.T) {
	t.Parallel()
	reg, err := LoadBuiltinAgentRegistry()
	if err != nil {
		t.Fatalf("LoadBuiltinAgentRegistry: %v", err)
	}

	want := []string{
		"claude-sonnet", "claude-opus", "claude-haiku", "claude-fable",
		"codex-astra", "codex-sol", "codex-terra", "codex-luna",
		"pi-luna", "pi-openai-luna", "pi-openai-terra", "pi-openai-sol", "pi-haiku", "pi-sonnet", "pi-opus", "pi-fable",
		"pi-grok", "pi-gemini-flash",
		"pi-kimi", "pi-deepseek-flash", "pi-glm-flash", "pi-union-alpha",
		"agy-neon", "agy-argon", "agy-flash",
	}
	if got := reg.IDs(); !slices.Equal(got, want) {
		t.Fatalf("built-in ids = %v, want %v", got, want)
	}

	for _, a := range reg.Records() {
		if a.Source != SourceBuiltin {
			t.Fatalf("record %q has source %q, want %q", a.ID, a.Source, SourceBuiltin)
		}
	}
	if _, ok := reg.Find("human"); ok {
		t.Fatal("human must not be a shipped agent")
	}
	for _, id := range []string{"claude-sonnet-headless", "claude-opus-headless", "claude-fable-headless", "claude-haiku-headless"} {
		if _, ok := reg.Find(id); ok {
			t.Fatalf("%s must not be a shipped agent", id)
		}
	}

	def, err := reg.Default()
	if err != nil {
		t.Fatalf("Default: %v", err)
	}
	if def.ID != "claude-opus" {
		t.Fatalf("default = %q, want claude-opus", def.ID)
	}

	// Exactly one default, or Default() is picking arbitrarily.
	defaults := 0
	for _, a := range reg.Records() {
		if a.Default {
			defaults++
		}
	}
	if defaults != 1 {
		t.Fatalf("%d built-ins marked default, want exactly 1", defaults)
	}
}

func TestBuiltinRegistry_PiRefreshRoles(t *testing.T) {
	t.Parallel()
	reg, err := LoadBuiltinAgentRegistry()
	if err != nil {
		t.Fatalf("LoadBuiltinAgentRegistry: %v", err)
	}

	want := map[string]struct{ provider, model string }{
		"pi-luna":        {provider: "github-copilot", model: "gpt-luna"},
		"pi-openai-luna": {provider: "openai-codex", model: "gpt-luna"},
		"pi-union-alpha": {provider: "openrouter", model: "stealth/union-alpha"},
		"pi-haiku":       {provider: "anthropic", model: "claude-haiku-5-5"},
		"pi-sonnet":      {provider: "anthropic", model: "claude-sonnet-5-5"},
		"pi-opus":        {provider: "anthropic", model: "claude-opus-5-5"},
		"pi-fable":       {provider: "anthropic", model: "claude-fable-5-2"},
	}
	for id, expected := range want {
		got, ok := reg.Find(id)
		if !ok {
			t.Fatalf("missing refreshed Pi role %q", id)
		}
		if got.CLI != "pi" || got.Provider != expected.provider || got.Model != expected.model {
			t.Errorf("%s = cli=%q provider=%q model=%q, want pi/%s/%s", id, got.CLI, got.Provider, got.Model, expected.provider, expected.model)
		}
	}
}

func TestBuiltinRegistry_ChromeAxisIsReachable(t *testing.T) {
	t.Parallel()
	reg, err := LoadBuiltinAgentRegistry()
	if err != nil {
		t.Fatalf("LoadBuiltinAgentRegistry: %v", err)
	}
	base, axes, err := reg.Resolve("claude-opus", Axes{Chrome: true})
	if err != nil {
		t.Fatalf("Resolve(claude-opus, chrome=true): %v", err)
	}
	if base.ID != "claude-opus" || !axes.Chrome {
		t.Fatalf("resolved %+v / %+v, want claude-opus with chrome", base, axes)
	}
}

// TestBuiltinRegistry_WrapperDefaultsToCLI: the record format lets `wrapper` be
// omitted, and the loader fills it with the harness's binary (internal/harness),
// which is `cli` itself except for Antigravity's `agy`. The daemon reads wrapper
// to build the launch command, so an empty one would dispatch nothing.
func TestBuiltinRegistry_WrapperDefaultsToCLI(t *testing.T) {
	t.Parallel()
	reg, err := LoadBuiltinAgentRegistry()
	if err != nil {
		t.Fatalf("LoadBuiltinAgentRegistry: %v", err)
	}
	for _, a := range reg.Records() {
		if a.IsAlias() {
			continue
		}
		want := map[string]string{"claude": "claude", "codex": "codex", "pi": "pi", "antigravity": "agy"}[a.CLI]
		if a.Wrapper != want {
			t.Fatalf("%s: wrapper = %q, want %q", a.ID, a.Wrapper, want)
		}
	}
}

// TestFleetFixtureParses guards the axis tests' fixture (which retains
// headless aliases as an internal -p test fixture) against bit-rot.
func TestFleetFixtureParses(t *testing.T) {
	t.Parallel()
	reg := loadReg(t)
	if len(reg.Records()) != 18 {
		t.Fatalf("fleet fixture has %d records, want 18", len(reg.Records()))
	}
	if _, ok := reg.Find("human"); ok {
		t.Fatal("fleet fixture must not carry the removed human agent")
	}
}
