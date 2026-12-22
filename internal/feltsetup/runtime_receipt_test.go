package feltsetup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

func TestCombineReceiptStatusRejectsFalseHealthy(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name       string
		felt       receiptStatus
		bundle     []ReceiptBundle
		hooks      receiptStatus
		generation receiptStatus
		want       receiptStatus
	}{
		{"healthy", receiptHealthy, []ReceiptBundle{{Status: receiptHealthy}}, receiptHealthy, receiptHealthy, receiptHealthy},
		{"missing", receiptMissing, nil, receiptMissing, receiptHealthy, receiptMissing},
		{"partial", receiptHealthy, []ReceiptBundle{{Status: receiptHealthy}}, receiptHealthy, receiptMissing, receiptPartial},
		{"stale", receiptHealthy, []ReceiptBundle{{Status: receiptStale}}, receiptHealthy, receiptHealthy, receiptStale},
		{"mismatch", receiptHealthy, []ReceiptBundle{{Status: receiptHealthy}}, receiptMismatch, receiptHealthy, receiptMismatch},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, _ := combineReceiptStatus(tt.felt, tt.bundle, tt.hooks, tt.generation)
			if got != tt.want {
				t.Fatalf("status = %q, want %q", got, tt.want)
			}
			if tt.want != receiptHealthy && got == receiptHealthy {
				t.Fatal("incomplete runtime was reported healthy")
			}
		})
	}
}

func TestBundleFromManifestRejectsWrongAndStaleBundles(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	a := testApp(t, env)
	a.version = "1.2.3"

	root := t.TempDir()
	manifest := filepath.Join(root, ".claude-plugin", "plugin.json")
	if err := os.MkdirAll(filepath.Dir(manifest), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, skill := range []string{"felt", "shuttle"} {
		if err := os.MkdirAll(filepath.Join(root, "skills", skill), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "skills", skill, "SKILL.md"), []byte("skill\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write := func(contents string) ReceiptBundle {
		t.Helper()
		if err := os.WriteFile(manifest, []byte(contents), 0o644); err != nil {
			t.Fatal(err)
		}
		return a.bundleFromManifest("claude", manifest, "/source")
	}
	if got := write(`{"name":"felt","version":"1.2.3"}`); got.Status != receiptHealthy {
		t.Fatalf("matching bundle = %#v, want healthy", got)
	}
	if got := write(`{"name":"felt","version":"1.2.2"}`); got.Status != receiptStale {
		t.Fatalf("stale bundle = %#v, want stale", got)
	}
	if got := write(`{"name":"other","version":"1.2.3"}`); got.Status != receiptMismatch {
		t.Fatalf("wrong plugin = %#v, want mismatch", got)
	}
	if got := write(`not-json`); got.Status != receiptMismatch {
		t.Fatalf("malformed manifest = %#v, want mismatch", got)
	}
}

func TestCollectFeltReceiptUsesResolvedExecutable(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	bin := fakeCommand(t, env, "felt", "printf '9.8.7 (abc, built now)\\n'\n")
	env.Set("FELT_BIN", bin)
	env.Set("PATH", filepath.Dir(bin))
	got := testApp(t, env).collectFeltReceipt()
	if got.Status != receiptHealthy || got.Path != bin || got.Version != "9.8.7" || got.Build != "9.8.7 (abc, built now)" {
		t.Fatalf("resolved executable receipt = %#v", got)
	}
}

func TestCollectFeltReceiptFlagsShadowedStaleCopy(t *testing.T) {
	t.Parallel()
	fresh, stale, twin := t.TempDir(), t.TempDir(), t.TempDir()
	write := func(dir, build string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "felt"), []byte("#!/bin/sh\nprintf 'felt version "+build+"\\n'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write(stale, "dev (0123456789ab)")
	write(fresh, "dev (3e5bcef70529)")
	write(twin, "dev (3e5bcef70529)")
	env, _ := testEnv(t)
	env.Set("FELT_BIN", "")
	a := testApp(t, env)

	env.Set("PATH", strings.Join([]string{stale, fresh, twin}, string(os.PathListSeparator)))
	got := a.collectFeltReceipt()
	if got.Status != receiptMismatch || got.Path != filepath.Join(stale, "felt") {
		t.Fatalf("shadowing receipt = %#v, want mismatch resolved to the first copy", got)
	}
	if len(got.Shadowed) != 2 || !strings.Contains(got.Repair, "remove the stale copy") {
		t.Fatalf("shadowing receipt = %#v, want both differing copies named", got)
	}

	// Identical builds on PATH are redundant, not skewed.
	env.Set("PATH", strings.Join([]string{fresh, twin}, string(os.PathListSeparator)))
	if got := a.collectFeltReceipt(); got.Status != receiptHealthy || len(got.Shadowed) != 0 {
		t.Fatalf("identical copies receipt = %#v, want healthy", got)
	}
}

func TestFeltBuildMatchesVersionSeparatesLocalRevisions(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		marker, build string
		want          bool
	}{
		{"dev (3e5bcef70529)", "dev (3e5bcef70529)", true},
		{"dev (3e5bcef70529)", "dev (0123456789ab)", false},
		{"dev", "dev (3e5bcef70529)", true},
		{"1.2.3 (abc, built now)", "1.2.3", true},
		{"1.2.3", "1.2.4", false},
	} {
		if got := feltBuildMatchesVersion(tt.marker, tt.build); got != tt.want {
			t.Errorf("feltBuildMatchesVersion(%q, %q) = %v, want %v", tt.marker, tt.build, got, tt.want)
		}
	}
}

func TestCollectCodexBundleRejectsUnverifiedCache(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	a := testApp(t, env)
	a.version = "dev"
	home := homeOf(t, env)
	source := filepath.Join(home, "source", "claude-plugin")
	if err := os.MkdirAll(filepath.Join(source, ".codex-plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, skill := range []string{"felt", "shuttle"} {
		if err := os.MkdirAll(filepath.Join(source, "skills", skill), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(source, "skills", skill, "SKILL.md"), []byte("skill\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(source, ".codex-plugin", "plugin.json"), []byte(`{"name":"felt","version":"1.1.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(home, ".codex", "plugins", "cache", marketplaceName, "felt", "1.0.0", ".codex-plugin")
	if err := os.MkdirAll(cache, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cache, "plugin.json"), []byte(`{"name":"felt","version":"1.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	list := filepath.Join(home, "plugin-list.json")
	listJSON := `{"installed":[{"pluginId":"felt@cailmdaley-felt","name":"felt","marketplaceName":"cailmdaley-felt","version":"1.1.0","installed":true,"enabled":true,"source":{"source":"local","path":"` + source + `"},"marketplaceSource":{"sourceType":"local","source":"` + filepath.Dir(filepath.Dir(source)) + `"}}]}`
	if err := os.WriteFile(list, []byte(listJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeCommand(t, env, "codex", "cat \"$RECEIPT_PLUGIN_LIST\"\n")
	env.Set("RECEIPT_PLUGIN_LIST", list)

	bundles := a.collectCodexBundle()
	if len(bundles) != 1 {
		t.Fatalf("bundles = %#v, want one active bundle", bundles)
	}
	if bundles[0].Status != receiptMismatch {
		t.Fatalf("unverified cache reported as %#v", bundles[0])
	}
}

func TestCollectCodexBundleOmitsIntentionalSingleHarnessInstall(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	fakeCommand(t, env, "codex", "printf '%s\\n' '{\"installed\":[]}'\n")
	if bundles := testApp(t, env).collectCodexBundle(); len(bundles) != 0 {
		t.Fatalf("unconfigured Codex without Felt = %#v, want omitted", bundles)
	}
}

func TestCollectCodexBundleReportsConfiguredButAbsentInstall(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	configDir := filepath.Join(homeOf(t, env), ".codex")
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		t.Fatal(err)
	}
	config := `[plugins."felt@cailmdaley-felt"]
enabled = true
`
	if err := os.WriteFile(filepath.Join(configDir, "config.toml"), []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeCommand(t, env, "codex", "printf '%s\\n' '{\"installed\":[]}'\n")
	bundles := testApp(t, env).collectCodexBundle()
	if len(bundles) != 1 || bundles[0].Status != receiptMissing {
		t.Fatalf("configured but absent Codex Felt = %#v, want one missing bundle", bundles)
	}
}

func TestHookFilesCompatibleRequiresBothRuntimeBoundaries(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	hooks := filepath.Join(root, "hooks")
	if err := os.MkdirAll(hooks, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"session.sh", "remind.sh", "touch.sh", "event.sh", "felt-bin.sh", "shuttle-bin.sh"} {
		if err := os.WriteFile(filepath.Join(hooks, name), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	manifest := `{"hooks":{"SessionStart":[{"hooks":[{"command":"${PLUGIN_ROOT}/hooks/session.sh"},{"command":"${PLUGIN_ROOT}/hooks/event.sh"}]}],"PreToolUse":[{"hooks":[{"command":"${PLUGIN_ROOT}/hooks/remind.sh"},{"command":"${PLUGIN_ROOT}/hooks/event.sh"}]}],"PostToolUse":[{"hooks":[{"command":"${PLUGIN_ROOT}/hooks/touch.sh"},{"command":"${PLUGIN_ROOT}/hooks/commit.sh"},{"command":"${PLUGIN_ROOT}/hooks/event.sh"}]}]}}`
	manifestPath := filepath.Join(hooks, "hooks.json")
	if err := os.WriteFile(manifestPath, []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if !hookFilesCompatible(root) {
		t.Fatal("complete Felt and Shuttle hook bundle was rejected")
	}
	if err := os.Remove(filepath.Join(hooks, "shuttle-bin.sh")); err != nil {
		t.Fatal(err)
	}
	if hookFilesCompatible(root) {
		t.Fatal("missing Shuttle resolver was reported compatible")
	}
	if err := os.WriteFile(filepath.Join(hooks, "shuttle-bin.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	withoutCommit := strings.Replace(manifest, `,{"command":"${PLUGIN_ROOT}/hooks/commit.sh"}`, "", 1)
	if err := os.WriteFile(manifestPath, []byte(withoutCommit), 0o644); err != nil {
		t.Fatal(err)
	}
	if !hookFilesCompatible(root) {
		t.Fatal("PostToolUse manifest without the retired commit hook was rejected")
	}
}

func TestCollectGenerationReceiptRejectsPendingPromotion(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	a := testApp(t, env)
	home := homeOf(t, env)
	runtimeDir := filepath.Join(home, ".felt", pluginRuntimeDirName)
	if err := os.MkdirAll(runtimeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runtimeDir, pluginJournalName), []byte(`{"phase":"swapped"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	got := a.collectGenerationReceipt(nil, ReceiptComponent{})
	if got.Status != receiptPartial {
		t.Fatalf("pending promotion receipt = %#v, want partial", got)
	}
	if !strings.Contains(got.Repair, "pending plugin promotion") {
		t.Fatalf("pending promotion repair = %q, want actionable journal repair", got.Repair)
	}
	status, _ := combineReceiptStatus(receiptHealthy, []ReceiptBundle{{Status: receiptHealthy}}, receiptHealthy, receiptHealthy, got.Status)
	if status == receiptHealthy {
		t.Fatal("pending promotion was allowed to produce a healthy overall receipt")
	}
}

func TestReceiptJSONEmitsOneDeploymentRowPerHarness(t *testing.T) {
	t.Parallel()
	f := newRemoteSetupFixture(t, "codex")
	if err := f.a.installCodexPluginViaCLI(f.remote); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(f.a.collectRuntimeReceipt())
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(encoded, &doc); err != nil {
		t.Fatal(err)
	}
	rows := map[string]int{}
	var walk func(any)
	walk = func(value any) {
		switch node := value.(type) {
		case map[string]any:
			if on, _ := node["enabled"].(bool); on {
				if h, _ := node["harness"].(string); h != "" {
					rows[h]++
				}
			}
			for _, child := range node {
				walk(child)
			}
		case []any:
			for _, child := range node {
				walk(child)
			}
		}
	}
	walk(doc)
	if rows["codex"] != 1 {
		t.Fatalf("deployment sees %d Codex entries, want one: %s", rows["codex"], encoded)
	}
	bundles := doc["bundles"].([]any)
	if len(bundles) != 2 {
		t.Fatalf("deduplication lost bundle diagnostics: %s", encoded)
	}
	for _, entry := range bundles {
		if entry.(map[string]any)["active"] != true {
			t.Fatalf("bundle enablement lost: %s", encoded)
		}
	}
}

func TestPendingPromotionRepairOutranksHookTrustRepair(t *testing.T) {
	t.Parallel()
	f := newRemoteSetupFixture(t, "codex")
	if err := f.a.installCodexPluginViaCLI(f.remote); err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(f.home, ".felt", pluginRuntimeDirName, pluginJournalName)
	if err := os.WriteFile(journal, []byte(`{"phase":"swapped"}`), 0600); err != nil {
		t.Fatal(err)
	}
	receipt := f.a.collectRuntimeReceipt()
	if !strings.Contains(receipt.Repair, "felt setup codex`") || strings.Contains(receipt.Repair, "--trust-hooks") {
		t.Fatalf("pending promotion has non-recovering repair: %+v", receipt)
	}
}

func TestCollectGenerationReceiptRejectsSameVersionDifferentDigest(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	a := testApp(t, env)
	home := homeOf(t, env)
	runtimeDir := filepath.Join(home, ".felt", pluginRuntimeDirName)
	activeRoot := filepath.Join(runtimeDir, pluginCurrentName, "claude-plugin")
	loadedRoot := filepath.Join(home, "loaded", "felt")
	for _, root := range []string{activeRoot, loadedRoot} {
		if err := os.MkdirAll(root, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(root, ".claude-plugin"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, ".claude-plugin", "plugin.json"), []byte(`{"name":"felt","version":"1.2.3"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "payload.txt"), []byte("same payload\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	active := pluginGenerationIdentity{
		Schema: 1, SourceKind: "github", Source: marketplaceRepo,
		RequestedRef: "main", ResolvedCommit: strings.Repeat("a", 40),
		PluginVersion: "1.2.3", FeltBuild: "1.2.3 (build-a)",
	}
	digest, err := pluginPayloadDigest(activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.PayloadSHA256 = digest
	if err := os.WriteFile(filepath.Join(loadedRoot, "payload.txt"), []byte("different payload\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	loaded := active
	loaded.PayloadSHA256, err = pluginPayloadDigest(loadedRoot)
	if err != nil {
		t.Fatal(err)
	}
	writeMarker := func(root string, identity pluginGenerationIdentity) {
		t.Helper()
		data, err := json.Marshal(identity)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(filepath.Dir(root), pluginGenerationMarkerName), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeMarker(activeRoot, active)
	writeMarker(loadedRoot, loaded)

	got := a.collectGenerationReceipt([]ReceiptBundle{{Harness: "codex", Path: loadedRoot, Enabled: true, Status: receiptHealthy}}, ReceiptComponent{})
	if got.Status != receiptMismatch {
		t.Fatalf("generation disagreement receipt = %#v, want mismatch", got)
	}
	if !strings.Contains(got.Repair, "payload digest") || !strings.Contains(got.Repair, "setup") {
		t.Fatalf("generation disagreement repair = %q, want digest and setup guidance", got.Repair)
	}
}

func TestCollectGenerationReceiptBindsFeltBuildToResolvedExecutable(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	a := testApp(t, env)
	home := homeOf(t, env)
	runtimeDir := filepath.Join(home, ".felt", pluginRuntimeDirName)
	activeRoot := filepath.Join(runtimeDir, pluginCurrentName, "claude-plugin")
	if err := os.MkdirAll(filepath.Join(activeRoot, ".claude-plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(activeRoot, ".claude-plugin", "plugin.json"), []byte(`{"name":"felt","version":"1.2.3"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	identity := pluginGenerationIdentity{
		Schema: 1, SourceKind: "local", Source: "/src",
		PluginVersion: "1.2.3", FeltBuild: "1.2.3",
	}
	digest, err := pluginPayloadDigest(activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	identity.PayloadSHA256 = digest
	data, err := json.Marshal(identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(activeRoot), pluginGenerationMarkerName), data, 0o644); err != nil {
		t.Fatal(err)
	}

	// The same marker read by an executable of another build must not read as
	// healthy: felt_build is bound to the executable the receipt resolved.
	got := a.collectGenerationReceipt(nil, ReceiptComponent{Path: "/resolved/felt", Version: "9.9.9"})
	if got.Status != receiptMismatch {
		t.Fatalf("felt_build skew receipt = %#v, want mismatch", got)
	}
	if !strings.Contains(got.Repair, "sealed by felt") || !strings.Contains(got.Repair, "9.9.9") {
		t.Fatalf("felt_build skew repair = %q, want executable binding guidance", got.Repair)
	}

	// A matching executable is not a mismatch.
	got = a.collectGenerationReceipt(nil, ReceiptComponent{Path: "/resolved/felt", Version: "1.2.3"})
	if got.Status == receiptMismatch {
		t.Fatalf("matching felt_build reported mismatch: %#v", got)
	}
}

// TestReceiptBundleInspectionSaysHowEnablementWasEstablished pins the
// "inspection" field that bin/shuttle-deploy reads to tell a bundle the
// harness confirmed from one whose enablement is unknown.
func TestReceiptBundleInspectionSaysHowEnablementWasEstablished(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		bin     map[string]string // fake harness CLIs on PATH
		files   map[string]string // files under HOME
		collect func(*app) []ReceiptBundle
		want    receiptInspection
	}{
		{
			name:    "codex plugin list reports felt",
			bin:     map[string]string{"codex": `printf '%s\n' '{"installed":[{"pluginId":"felt@cailmdaley-felt","name":"felt","marketplaceName":"cailmdaley-felt","version":"1.0.0","enabled":true}]}'`},
			collect: (*app).collectCodexBundle,
			want:    inspectionConfirmed,
		},
		{
			name:    "codex plugin list fails",
			bin:     map[string]string{"codex": "exit 1"},
			collect: (*app).collectCodexBundle,
			want:    inspectionUnknown,
		},
		{
			name:    "codex config cannot be parsed",
			files:   map[string]string{".codex/config.toml": "[plugins\n"},
			collect: (*app).collectCodexBundle,
			want:    inspectionUnknown,
		},
		{
			name:    "codex config enables felt that its list omits",
			bin:     map[string]string{"codex": `printf '%s\n' '{"installed":[]}'`},
			files:   map[string]string{".codex/config.toml": "[plugins.\"felt@cailmdaley-felt\"]\nenabled = true\n"},
			collect: (*app).collectCodexBundle,
			want:    inspectionConfigured,
		},
		{
			name:    "claude plugin list reports felt",
			bin:     map[string]string{"claude": `printf '%s\n' '[{"id":"felt@cailmdaley-felt","version":"1.0.0","enabled":true}]'`},
			collect: (*app).collectClaudeBundle,
			want:    inspectionConfirmed,
		},
		{
			name:    "claude plugin list fails",
			bin:     map[string]string{"claude": "exit 1"},
			collect: (*app).collectClaudeBundle,
			want:    inspectionUnknown,
		},
		{
			name:    "claude settings cannot be parsed",
			files:   map[string]string{".claude/settings.json": "{"},
			collect: (*app).collectClaudeBundle,
			want:    inspectionUnknown,
		},
		{
			name:    "claude settings enable felt without the claude CLI",
			files:   map[string]string{".claude/settings.json": `{"enabledPlugins":{"felt@cailmdaley-felt":true}}`},
			collect: (*app).collectClaudeBundle,
			want:    inspectionConfigured,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			env, _ := testEnv(t)
			home := homeOf(t, env)
			for rel, contents := range c.files {
				path := filepath.Join(home, rel)
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			for name, body := range c.bin {
				fakeCommand(t, env, name, body+"\n")
			}
			sysenvtest.OnlyPath(env)

			bundles := c.collect(testApp(t, env))
			if len(bundles) != 1 {
				t.Fatalf("bundles = %#v, want one", bundles)
			}
			if bundles[0].Inspection != c.want {
				t.Fatalf("inspection = %q, want %q (bundle %#v)", bundles[0].Inspection, c.want, bundles[0])
			}
			data, err := json.Marshal(bundles[0])
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(data), `"inspection":"`+string(c.want)+`"`) {
				t.Fatalf("bundle JSON %s lacks the inspection field", data)
			}
		})
	}
}

func TestCollectClaudeBundleSelectsUserScope(t *testing.T) {
	t.Parallel()

	t.Run("prefers user scope over earlier project entry", func(t *testing.T) {
		t.Parallel()
		env, _ := testEnv(t)
		fakeCommand(t, env, "claude", `printf '%s\n' '[{"id":"felt@cailmdaley-felt","scope":"project","version":"2.1.2","enabled":true,"installPath":"/stale/2.1.2"},{"id":"felt@cailmdaley-felt","scope":"user","version":"2.2.0","enabled":true,"installPath":"/active/2.2.0"}]'`+"\n")
		sysenvtest.OnlyPath(env)

		bundles := testApp(t, env).collectClaudeBundle()
		if len(bundles) != 1 {
			t.Fatalf("bundles = %#v, want one", bundles)
		}
		if bundles[0].Path != "/active/2.2.0" || bundles[0].Version != "2.2.0" {
			t.Fatalf("bundle = %#v, want user scope path /active/2.2.0 version 2.2.0", bundles[0])
		}
	})

	t.Run("ignores project-only entry when user settings do not enable felt", func(t *testing.T) {
		t.Parallel()
		env, _ := testEnv(t)
		fakeCommand(t, env, "claude", `printf '%s\n' '[{"id":"felt@cailmdaley-felt","scope":"project","version":"2.1.2","enabled":true,"installPath":"/stale/2.1.2"}]'`+"\n")
		sysenvtest.OnlyPath(env)

		if bundles := testApp(t, env).collectClaudeBundle(); len(bundles) != 0 {
			t.Fatalf("bundles = %#v, want none", bundles)
		}
	})
}
