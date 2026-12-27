package shuttle

import (
	"os"
	"path/filepath"
	"testing"
)

func TestModelName(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	home := t.TempDir()
	env.Set("CLAUDE_CONFIG_DIR", home)
	env.Set("CODEX_HOME", t.TempDir())
	catalogs := filepath.Join(home, "cache", "model-catalog")
	if err := os.MkdirAll(catalogs, 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(catalogs, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Claude Code 2.1.348's catalog: the newer Opus is on offer, and the alias
	// launches the older one.
	write("account-b-cc.json", `{"fetchedAt":200,"catalog":{"config":{
	  "provider_alias_targets":{"opus":{"default":"claude-opus-5-6"}},
	  "models":[
	    {"id":"claude-opus-5-5","section":"main","runtime":{"family":"opus"}},
	    {"id":"claude-opus-5-6","section":"main","runtime":{"family":"opus"}},
	    {"id":"claude-haiku-4-5-20251001","section":"main","runtime":{"family":"haiku"}},
	    {"id":"claude-sonnet-5","section":"overflow","runtime":{"family":"sonnet"}}]}}}`)
	write("account-a-cc.json", `{"fetchedAt":100,"catalog":{"config":{"models":[
	    {"id":"claude-opus-5","section":"main","runtime":{"family":"opus"}}]}}}`)
	write("account-b-cc.badges.json", `{"fetchedAt":300,"catalog":{"config":{"models":[]}}}`)

	reg, err := LoadAgentRegistry(env)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		rec  AgentRecord
		want string
	}{
		{AgentRecord{CLI: "claude", Model: "opus"}, "Opus 5.5"},
		{AgentRecord{CLI: "claude", Model: "haiku"}, "Haiku 4.5"},
		{AgentRecord{CLI: "claude", Model: "sonnet"}, "sonnet"},
		{AgentRecord{CLI: "antigravity", Model: "claude-opus-5-5"}, "Opus 5.5"},
		{AgentRecord{CLI: "antigravity", Model: "gemini-3.8-flash"}, "Gemini 3.8 Flash"},
		{AgentRecord{CLI: "pi", Model: "claude-sonnet-5.6"}, "Sonnet 5.6"},
		{AgentRecord{CLI: "pi", Model: "z-ai/glm-5.3-flash"}, "GLM 5.3 Flash"},
		{AgentRecord{CLI: "codex", Model: "gpt-6.1-sol"}, "GPT 6.1 Sol"},
		{AgentRecord{CLI: "codex", Model: "gpt-sol"}, "gpt-sol"},
		{AgentRecord{CLI: "pi", Model: "moonshotai/kimi-latest"}, "moonshotai/kimi-latest"},
		{AgentRecord{CLI: "other"}, ""},
	}
	for _, c := range cases {
		if got := reg.ModelName(c.rec); got != c.want {
			t.Errorf("%s %q = %q, want %q", c.rec.CLI, c.rec.Model, got, c.want)
		}
	}
	if got := reg.NewResolvedAgent(AgentRecord{CLI: "claude", Model: "opus"}, Axes{}); got.Model != "opus" || got.ModelName != "Opus 5.5" {
		t.Errorf("resolved: model %q, name %q", got.Model, got.ModelName)
	}
}
