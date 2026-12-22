package feltsetup

// The setup receipt reports Felt's executable, plugin bundles, hooks, and
// promoted generation without changing installed state.

import (
	"cmp"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/clistreams"
)

type receiptStatus string

const (
	receiptHealthy  receiptStatus = "healthy"
	receiptMissing  receiptStatus = "missing"
	receiptStale    receiptStatus = "stale"
	receiptMismatch receiptStatus = "mismatch"
	receiptPartial  receiptStatus = "partial"
)

// receiptInspection says how a bundle's enablement was established, so a
// consumer can act on a bundle without parsing its evidence text.
type receiptInspection string

const (
	// The harness's own plugin list reported the bundle.
	inspectionConfirmed receiptInspection = "confirmed"
	// The harness's config and cache describe the bundle, but its plugin list
	// is absent or does not report felt.
	inspectionConfigured receiptInspection = "configured"
	// The plugin list failed or the config could not be read, so whether
	// felt is enabled there is not known.
	inspectionUnknown receiptInspection = "unknown"
)

// RuntimeReceipt is intentionally compact and stable enough for installers to
// consume.  Paths are included as evidence: a version without the path cannot
// distinguish the active cache from a source checkout which merely happens to
// contain a matching manifest.
type RuntimeReceipt struct {
	Schema     int                      `json:"schema"`
	Status     receiptStatus            `json:"status"`
	Repair     string                   `json:"repair,omitempty"`
	Felt       ReceiptComponent         `json:"felt"`
	Bundles    []ReceiptBundle          `json:"bundles"`
	Harnesses  []ReceiptHarness         `json:"harnesses"`
	Hooks      ReceiptComponent         `json:"hooks"`
	Generation ReceiptGenerationReceipt `json:"generation"`
}

type ReceiptComponent struct {
	Status  receiptStatus `json:"status"`
	Repair  string        `json:"repair,omitempty"`
	Path    string        `json:"path,omitempty"`
	Version string        `json:"version,omitempty"`
	// Build is the executable's full `--version` identity, including the
	// source revision a local build carries.
	Build string `json:"build,omitempty"`
	// Shadowed lists other felt executables on PATH whose build differs from
	// the resolved one; any entry makes the component a mismatch.
	Shadowed []ReceiptFeltCopy `json:"shadowed,omitempty"`
	// CodexTrust accounts for Codex hook trust on the hooks component.
	CodexTrust *ReceiptCodexTrust `json:"codex_trust,omitempty"`
}

// ReceiptHarness is the unique deployment selection for a harness. Bundle
// activation remains separate so diagnostics do not duplicate setup work.
type ReceiptHarness struct {
	Harness    string            `json:"harness"`
	Enabled    bool              `json:"enabled"`
	Inspection receiptInspection `json:"inspection"`
	Repair     string            `json:"repair,omitempty"`
}

func receiptHarnesses(bundles []ReceiptBundle) []ReceiptHarness {
	var harnesses []ReceiptHarness
	positions := map[string]int{}
	for _, bundle := range bundles {
		index, ok := positions[bundle.Harness]
		if !ok {
			index = len(harnesses)
			positions[bundle.Harness] = index
			harnesses = append(harnesses, ReceiptHarness{Harness: bundle.Harness, Inspection: inspectionConfirmed})
		}
		h := &harnesses[index]
		h.Enabled = h.Enabled || bundle.Enabled
		if bundle.Inspection == inspectionUnknown || bundle.Inspection == "" {
			h.Inspection = inspectionUnknown
		} else if bundle.Inspection == inspectionConfigured && h.Inspection != inspectionUnknown {
			h.Inspection = inspectionConfigured
		}
		if h.Repair == "" {
			h.Repair = bundle.Repair
		}
	}
	return harnesses
}

type ReceiptFeltCopy struct {
	Path  string `json:"path"`
	Build string `json:"build"`
}

type ReceiptBundle struct {
	Name    string `json:"name,omitempty"`
	Harness string `json:"harness"`
	Source  string `json:"source,omitempty"`
	Path    string `json:"path,omitempty"`
	Version string `json:"version,omitempty"`
	Enabled bool   `json:"active"`
	// Inspection is how Enabled was established.
	Inspection receiptInspection `json:"inspection"`
	Evidence   string            `json:"evidence,omitempty"`
	Status     receiptStatus     `json:"status"`
	Repair     string            `json:"repair,omitempty"`
}

// ReceiptGenerationReceipt is the receipt-side view of the promoted source
// and the copies which the native harnesses report as loaded.  The marker is
// deliberately read-only here: plugin_generation.go owns writing it during
// promotion.  Keeping the check in the receipt means a cache path is never
// treated as healthy merely because its manifest version happens to match.
type ReceiptGenerationReceipt struct {
	PendingPromotion bool                       `json:"pending_promotion,omitempty"`
	Status           receiptStatus              `json:"status"`
	Repair           string                     `json:"repair,omitempty"`
	ActivePath       string                     `json:"active_path,omitempty"`
	Active           *pluginGenerationIdentity  `json:"active,omitempty"`
	Harnesses        []ReceiptHarnessGeneration `json:"harnesses,omitempty"`
}

type ReceiptHarnessGeneration struct {
	Name       string                    `json:"name,omitempty"`
	Harness    string                    `json:"harness"`
	Path       string                    `json:"path,omitempty"`
	Status     receiptStatus             `json:"status"`
	Repair     string                    `json:"repair,omitempty"`
	Generation *pluginGenerationIdentity `json:"generation,omitempty"`
}

type receiptClaudeSettings struct {
	EnabledPlugins         map[string]bool           `json:"enabledPlugins"`
	ExtraKnownMarketplaces map[string]map[string]any `json:"extraKnownMarketplaces"`
}

type receiptPluginSource struct {
	Source string `json:"source"`
	Path   string `json:"path"`
}

type receiptInstalledPlugin struct {
	PluginID        string              `json:"pluginId"`
	ID              string              `json:"id"`
	Name            string              `json:"name"`
	MarketplaceName string              `json:"marketplaceName"`
	Version         string              `json:"version"`
	Scope           string              `json:"scope"`
	Enabled         bool                `json:"enabled"`
	InstallPath     string              `json:"installPath"`
	Source          receiptPluginSource `json:"source"`
	Marketplace     receiptPluginSource `json:"marketplaceSource"`
}

// setupReceiptCmd reports Felt's installed executable, plugin bundles, hooks,
// and promoted generation without inspecting Shuttle's host or daemon state.
func (a *app) setupReceiptCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "receipt",
		Short: "Report whether Felt's installed pieces are present and compatible",
		Long: `Reports the Felt executable, enabled plugin bundles, hooks, and promoted
plugin generation. It exits non-zero unless every enabled component is present
and compatible and exactly one Felt build is on PATH. -j prints the
machine-readable receipt.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			receipt := a.collectRuntimeReceipt()
			// The root's persistent --json.
			if asJSON, _ := cmd.Flags().GetBool("json"); asJSON {
				if err := clistreams.WriteJSON(a.env.Stdout, receipt); err != nil {
					return err
				}
			} else {
				fmt.Fprintf(a.env.Stdout, "runtime %s\n", receipt.Status)
				fmt.Fprintf(a.env.Stdout, "felt: %s\n", receipt.Felt.Status)
				for _, bundle := range receipt.Bundles {
					fmt.Fprintf(a.env.Stdout, "%s plugin: %s", bundle.Harness, bundle.Status)
					if bundle.Name != "" {
						fmt.Fprintf(a.env.Stdout, " (%s)", bundle.Name)
					}
					fmt.Fprintln(a.env.Stdout)
				}
				fmt.Fprintf(a.env.Stdout, "hooks: %s\n", receipt.Hooks.Status)
				if trust := receipt.Hooks.CodexTrust; trust != nil {
					fmt.Fprintf(a.env.Stdout, "codex hook trust: %s\n", trust.State)
					if trust.Note != "" {
						fmt.Fprintf(a.env.Stdout, "note: %s\n", trust.Note)
					}
				}
				fmt.Fprintf(a.env.Stdout, "generation: %s\n", receipt.Generation.Status)
				if receipt.Repair != "" {
					fmt.Fprintf(a.env.Stdout, "repair: %s\n", receipt.Repair)
				}
			}
			if receipt.Status != receiptHealthy {
				return fmt.Errorf("runtime receipt is %s", receipt.Status)
			}
			return nil
		},
	}
	return command
}

func (a *app) collectRuntimeReceipt() RuntimeReceipt {
	r := RuntimeReceipt{Schema: 2}
	r.Felt = a.collectFeltReceipt()
	for _, h := range pluginHarnesses {
		r.Bundles = append(r.Bundles, h.bundles(a)...)
	}
	r.Harnesses = receiptHarnesses(r.Bundles)
	r.Hooks = a.collectHookReceipt(r.Bundles)
	r.Generation = a.collectGenerationReceipt(r.Bundles, r.Felt)
	r.Status, r.Repair = combineReceiptStatus(r.Felt.Status, r.Bundles, r.Hooks.Status, r.Generation.Status)
	if r.Felt.Status != receiptHealthy && r.Felt.Status == r.Status && r.Felt.Repair != "" {
		r.Repair = r.Felt.Repair
	}
	if r.Hooks.Status != receiptHealthy && r.Hooks.Status == r.Status && r.Hooks.Repair != "" {
		r.Repair = r.Hooks.Repair
	}
	if r.Generation.PendingPromotion || (r.Generation.Status != receiptHealthy && r.Generation.Status == r.Status) {
		r.Repair = r.Generation.Repair
	}
	return r
}

func (a *app) collectFeltReceipt() ReceiptComponent {
	path := a.resolveReceiptFelt()
	if path == "" {
		return ReceiptComponent{Status: receiptMissing, Repair: "install felt or put it on PATH (the hooks probe PATH and ~/.local/bin/felt)"}
	}
	build := a.receiptExecutableBuild(path)
	if build == "" {
		return ReceiptComponent{Status: receiptMismatch, Path: path, Repair: "run the resolved felt executable with --version; replace a non-felt or unreadable binary"}
	}
	r := ReceiptComponent{Status: receiptHealthy, Path: path, Version: strings.Fields(build)[0], Build: build}
	for _, other := range a.feltExecutablesOnPath() {
		if sameExecutable(other, path) {
			continue
		}
		if otherBuild := a.receiptExecutableBuild(other); otherBuild != build {
			r.Shadowed = append(r.Shadowed, ReceiptFeltCopy{Path: other, Build: otherBuild})
		}
	}
	if len(r.Shadowed) > 0 {
		copies := make([]string, len(r.Shadowed))
		for i, c := range r.Shadowed {
			copies[i] = fmt.Sprintf("%s (%q)", c.Path, c.Build)
		}
		r.Status = receiptMismatch
		r.Repair = fmt.Sprintf("felt resolves to %s (%q) but PATH also holds %s; which one a shell, hook, or worker runs depends on its PATH order — remove the stale copy so one felt remains (make cli-install installs to ~/.local/bin)", path, build, strings.Join(copies, ", "))
	}
	return r
}

func (a *app) resolveReceiptFelt() string {
	if p := a.env.Getenv("FELT_BIN"); p != "" && executableFile(p) {
		return p
	}
	if p, err := a.env.LookPath("felt"); err == nil && executableFile(p) {
		return p
	}
	home, _ := a.env.UserHomeDir()
	for _, p := range []string{filepath.Join(home, ".local", "bin", "felt"), "/opt/homebrew/bin/felt", "/usr/local/bin/felt"} {
		if executableFile(p) {
			return p
		}
	}
	return ""
}

// feltExecutablesOnPath lists every felt executable reachable through PATH,
// in PATH order, one entry per distinct file.
func (a *app) feltExecutablesOnPath() []string {
	var out []string
	for _, dir := range filepath.SplitList(a.env.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, "felt")
		if !executableFile(candidate) || slices.ContainsFunc(out, func(seen string) bool { return sameExecutable(seen, candidate) }) {
			continue
		}
		out = append(out, candidate)
	}
	return out
}

func sameExecutable(a, b string) bool {
	ai, errA := os.Stat(a)
	bi, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(ai, bi)
}

func executableFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode()&0o111 != 0
}

// receiptExecutableBuild is the identity an executable prints for --version
// ("dev (3e5bcef70529)", "1.2.3 (abc, built …)"), without the "felt version"
// prefix, or "" when it prints nothing usable.
func (a *app) receiptExecutableBuild(path string) string {
	out, err := a.env.Command(path, "--version").Output()
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(strings.SplitN(string(out), "\n", 2)[0])
	return strings.TrimSpace(strings.TrimPrefix(line, "felt version"))
}

func (a *app) collectCodexBundle() []ReceiptBundle {
	if _, err := a.env.LookPath("codex"); err == nil {
		out, err := a.env.Command("codex", "plugin", "list", "--json").Output()
		if err == nil {
			var response struct {
				Installed []receiptInstalledPlugin `json:"installed"`
			}
			if json.Unmarshal(out, &response) == nil {
				if bundles, found := a.codexBundlesFromList(response.Installed); found {
					return bundles
				}
				// A host may intentionally use only Claude (or only Codex). The
				// authoritative list omitting Felt is therefore not itself a
				// failure; consult local wiring only to catch an interrupted or
				// orphaned Felt setup.
				return a.collectCodexBundleFallback()
			}
		}
		// A present CLI whose structured output cannot be read is not safe to
		// interpret as a healthy cache; make the degraded boundary visible.
		return []ReceiptBundle{{Harness: "codex", Enabled: true, Inspection: inspectionUnknown, Evidence: "codex plugin list unavailable", Status: receiptPartial, Repair: "upgrade Codex or repair its plugin list, then rerun `felt setup codex`"}}
	}
	return a.collectCodexBundleFallback()
}

func (a *app) collectCodexBundleFallback() []ReceiptBundle {
	var bundles []ReceiptBundle
	for _, name := range codexBundleNames {
		bundles = append(bundles, a.collectCodexBundleFallbackNamed(name)...)
	}
	return bundles
}

func (a *app) collectCodexBundleFallbackNamed(name string) []ReceiptBundle {
	home, _ := a.env.UserHomeDir()
	cfg, err := a.readCodexConfig()
	if err != nil {
		if name != "felt" {
			return nil
		}
		return []ReceiptBundle{{Harness: "codex", Enabled: true, Inspection: inspectionUnknown, Status: receiptMismatch, Repair: "repair ~/.codex/config.toml, then rerun `felt setup codex`"}}
	}
	plugins, _ := cfg["plugins"].(map[string]interface{})
	enabled, configured := false, false
	if value, ok := plugins[name+"@"+marketplaceName]; ok {
		configured = true
		if plugin, ok := value.(map[string]interface{}); ok {
			enabled, _ = plugin["enabled"].(bool)
		}
	}
	root := filepath.Join(home, ".codex", "plugins", "cache", marketplaceName, name)
	manifestPaths, _ := filepath.Glob(filepath.Join(root, "*", ".codex-plugin", "plugin.json"))
	if !enabled && len(manifestPaths) == 0 {
		return nil // Codex is not part of this host's enabled installation.
	}
	if !enabled {
		return []ReceiptBundle{{Harness: "codex", Path: root, Enabled: false, Inspection: inspectionConfigured, Status: receiptPartial, Repair: "remove the orphaned Codex cache or enable it with `felt setup codex`"}}
	}
	if len(manifestPaths) != 1 {
		return []ReceiptBundle{{Harness: "codex", Path: root, Enabled: true, Inspection: inspectionConfigured, Status: receiptMissing, Repair: "run `felt setup codex` to materialize exactly one active plugin cache"}}
	}
	b := a.bundleFromManifest("codex", manifestPaths[0], codexSource(cfg))
	b.Name = name
	b.Evidence = "config/cache fallback"
	b.Inspection = inspectionConfigured
	if b.Status == receiptHealthy {
		b.Status = receiptPartial
		b.Repair = "install Codex so the active plugin source can be verified, then rerun the receipt"
	}
	if !configured {
		b.Status = receiptPartial
		b.Repair = "restore the Codex marketplace/plugin entry with `felt setup codex`"
	}
	return []ReceiptBundle{b}
}

func codexSource(cfg map[string]interface{}) string {
	markets, _ := cfg["marketplaces"].(map[string]interface{})
	m, _ := markets[marketplaceName].(map[string]interface{})
	if source, _ := m["source"].(string); source != "" {
		return source
	}
	return ""
}

func (a *app) collectClaudeBundle() []ReceiptBundle {
	if _, err := a.env.LookPath("claude"); err == nil {
		out, err := a.claudePluginCommand("list", "--json").Output()
		if err == nil {
			var plugins []receiptInstalledPlugin
			if json.Unmarshal(out, &plugins) == nil {
				if plugin, ok := findClaudeUserPlugin(plugins, "felt@"+marketplaceName); ok {
					if !plugin.Enabled {
						return nil
					}
					bundle := a.bundleFromActivePlugin("claude", plugin)
					if bundle.Source == "" {
						bundle.Source = a.claudeConfiguredSource()
					}
					return []ReceiptBundle{bundle}
				}
				// No Felt user-scope entry is a valid single-harness installation
				// when there is no local Felt wiring to recover. The fallback
				// distinguishes that state from an enabled-but-missing cache.
				return a.collectClaudeBundleFallback()
			}
		}
		return []ReceiptBundle{{Harness: "claude", Enabled: true, Inspection: inspectionUnknown, Evidence: "claude plugin list unavailable", Status: receiptPartial, Repair: "upgrade Claude Code or repair its plugin list, then rerun `felt setup claude`"}}
	}
	return a.collectClaudeBundleFallback()
}

func (a *app) bundleFromActivePlugin(harness string, plugin receiptInstalledPlugin) ReceiptBundle {
	root := plugin.Source.Path
	if harness == "claude" {
		root = plugin.InstallPath
	}
	if root == "" {
		return ReceiptBundle{Harness: harness, Version: plugin.Version, Enabled: plugin.Enabled, Inspection: inspectionConfirmed, Evidence: harness + " plugin list", Status: receiptMissing, Repair: "run the matching felt setup command to restore the active plugin path"}
	}
	manifest := filepath.Join(root, ".codex-plugin", "plugin.json")
	if harness == "claude" {
		manifest = filepath.Join(root, ".claude-plugin", "plugin.json")
	}
	b := a.bundleFromManifest(harness, manifest, plugin.Marketplace.Source)
	b.Path = root
	b.Version = plugin.Version
	b.Evidence = harness + " plugin list"
	b.Inspection = inspectionConfirmed
	if b.Status == receiptHealthy && plugin.Version == "" {
		b.Status, b.Repair = receiptMismatch, "the harness did not report a plugin version; reinstall the felt plugin"
	}
	if b.Status == receiptHealthy && plugin.Version != "" {
		if manifestVersion := readPluginVersion(manifest); manifestVersion != plugin.Version {
			b.Status, b.Repair = receiptMismatch, "the harness and plugin manifest disagree; reinstall the felt plugin"
		}
	}
	if harness == "claude" && b.Status == receiptHealthy {
		if dup := a.marketplaceSkillLinks(true); len(dup) > 0 {
			b.Status, b.Repair = receiptMismatch, "~/.claude/skills also links "+strings.Join(dup, ", ")+", so Claude Code lists them twice; run `felt setup claude`"
		}
	}
	return b
}

func (a *app) collectClaudeBundleFallback() []ReceiptBundle {
	home, _ := a.env.UserHomeDir()
	settings, err := readJSONFile[receiptClaudeSettings](filepath.Join(home, ".claude", "settings.json"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return []ReceiptBundle{{Harness: "claude", Enabled: true, Inspection: inspectionUnknown, Status: receiptMismatch, Repair: "repair ~/.claude/settings.json, then rerun `felt setup claude`"}}
	}
	if !settings.EnabledPlugins["felt@"+marketplaceName] {
		return nil
	}
	root := a.claudeMarketplaceClonePath()
	manifest := filepath.Join(root, "claude-plugin", ".claude-plugin", "plugin.json")
	if _, err := os.Stat(manifest); err != nil {
		return []ReceiptBundle{{Harness: "claude", Enabled: true, Inspection: inspectionConfigured, Path: root, Status: receiptMissing, Repair: "run `felt setup claude` to restore the enabled marketplace clone"}}
	}
	source := claudeConfiguredSourceFrom(settings)
	b := a.bundleFromManifest("claude", manifest, source)
	b.Evidence = "settings/cache fallback"
	b.Inspection = inspectionConfigured
	if b.Status == receiptHealthy {
		b.Status = receiptPartial
		b.Repair = "install Claude Code so the active plugin path can be verified, then rerun the receipt"
	}
	return []ReceiptBundle{b}
}

func (a *app) claudeConfiguredSource() string {
	home, _ := a.env.UserHomeDir()
	settings, err := readJSONFile[receiptClaudeSettings](filepath.Join(home, ".claude", "settings.json"))
	if err != nil {
		return ""
	}
	return claudeConfiguredSourceFrom(settings)
}

func claudeConfiguredSourceFrom(settings receiptClaudeSettings) string {
	m := settings.ExtraKnownMarketplaces[marketplaceName]
	if s, _ := m["source"].(map[string]any); s != nil {
		kind, _ := s["source"].(string)
		if kind == "directory" {
			v, _ := s["path"].(string)
			return v
		}
		if repo, _ := s["repo"].(string); repo != "" {
			return kind + ":" + repo
		}
	}
	return ""
}

func readPluginVersion(path string) string {
	manifest, err := readJSONFile[pluginManifest](path)
	if err != nil {
		return ""
	}
	return manifest.Version
}

func (a *app) bundleFromManifest(harness, path, source string) ReceiptBundle {
	pluginRoot := filepath.Dir(filepath.Dir(path))
	b := ReceiptBundle{Harness: harness, Path: pluginRoot, Source: source, Enabled: true}
	data, err := os.ReadFile(path)
	if err != nil {
		b.Status, b.Repair = receiptMissing, "restore the plugin manifest with the matching setup command"
		return b
	}
	var manifest pluginManifest
	if err := json.Unmarshal(data, &manifest); err != nil || (manifest.Name != "felt" && !(harness == "codex" && manifest.Name == "felt-skills")) || manifest.Version == "" {
		b.Status, b.Repair = receiptMismatch, "install the felt plugin again; its manifest is malformed or belongs to another plugin"
		return b
	}
	b.Name = manifest.Name
	b.Version = manifest.Version
	b.Status = receiptHealthy
	if harness == "codex" && manifest.Name == "felt" && manifest.Hooks != "" && manifest.Skills == "" {
		if !hookFilesCompatible(pluginRoot) {
			b.Status, b.Repair = receiptMissing, "restore the hook bundle with `felt setup codex`"
		}
		return b
	}
	if !skillFilesCompatible(pluginRoot) {
		b.Status, b.Repair = receiptMissing, "restore the felt and shuttle skill files with the matching setup command"
		return b
	}
	if harness != "codex" && a.version != "dev" && a.version != "" && manifest.Version != a.version {
		b.Status, b.Repair = receiptStale, fmt.Sprintf("plugin %s is stale for felt %s; rerun `felt setup %s`", manifest.Version, a.version, harness)
	}
	return b
}

func (a *app) collectHookReceipt(bundles []ReceiptBundle) ReceiptComponent {
	if len(bundles) == 0 {
		return ReceiptComponent{Status: receiptMissing, Repair: "install felt's plugin in a harness with `felt setup claude`, `codex`, `pi` or `antigravity`"}
	}
	var codexTrust *ReceiptCodexTrust
	hookBundlePresent := false
	for _, b := range bundles {
		if b.Status != receiptHealthy {
			return ReceiptComponent{Status: b.Status, Repair: b.Repair}
		}
		if b.Harness == "codex" && b.Name == "felt-skills" {
			continue
		}
		hookBundlePresent = true
		root := b.Path
		if h, _ := pluginHarnessNamed(b.Harness); !h.hooks(root) {
			return ReceiptComponent{Status: receiptMismatch, Path: root, Repair: fmt.Sprintf("rerun `felt setup %s` to restore Felt and Shuttle hook files and their wiring", b.Harness)}
		}
		if b.Harness == "codex" {
			trust := a.codexHookTrust(false)
			codexTrust = trust.receipt()
			if repair := trust.repair(); repair != "" {
				return ReceiptComponent{Status: receiptMismatch, Path: root, Repair: repair, CodexTrust: codexTrust}
			}
		}
	}
	if !hookBundlePresent {
		return ReceiptComponent{Status: receiptMissing, Repair: "enable the felt hook bundle with `felt setup codex`"}
	}
	return ReceiptComponent{Status: receiptHealthy, CodexTrust: codexTrust}
}

func hookFilesCompatible(pluginRoot string) bool {
	hooks := filepath.Join(pluginRoot, "hooks")
	for _, name := range []string{"hooks.json", "session.sh", "remind.sh", "touch.sh", "event.sh", "felt-bin.sh", "shuttle-bin.sh"} {
		path := filepath.Join(hooks, name)
		if _, err := os.Stat(path); err != nil {
			return false
		}
		if name != "hooks.json" && !executableFile(path) {
			return false
		}
	}
	doc, err := readJSONFile[map[string]any](filepath.Join(hooks, "hooks.json"))
	if err != nil {
		return false
	}
	hookDoc, ok := doc["hooks"].(map[string]any)
	if !ok {
		return false
	}
	session, sessionOK := hookDoc["SessionStart"].([]any)
	pretool, pretoolOK := hookDoc["PreToolUse"].([]any)
	posttool, posttoolOK := hookDoc["PostToolUse"].([]any)
	return sessionOK && pretoolOK && posttoolOK &&
		hookCommandPresent(session, "session.sh") &&
		hookCommandPresent(pretool, "remind.sh") &&
		hookCommandPresent(posttool, "touch.sh") &&
		hookValueContains(hookDoc, "event.sh")
}

func skillFilesCompatible(pluginRoot string) bool {
	for _, name := range []string{"felt/SKILL.md", "shuttle/SKILL.md"} {
		if _, err := os.Stat(filepath.Join(pluginRoot, "skills", name)); err != nil {
			return false
		}
	}
	return true
}

func hookCommandPresent(values []any, suffix string) bool {
	for _, value := range values {
		if hookValueContains(value, suffix) {
			return true
		}
	}
	return false
}

func hookValueContains(value any, suffix string) bool {
	switch value := value.(type) {
	case string:
		return strings.Contains(value, suffix)
	case []any:
		for _, child := range value {
			if hookValueContains(child, suffix) {
				return true
			}
		}
	case map[string]any:
		for _, child := range value {
			if hookValueContains(child, suffix) {
				return true
			}
		}
	}
	return false
}

// collectGenerationReceipt reads external provenance and verifies every
// enabled harness cache directly against the promoted payload digest.
func (a *app) collectGenerationReceipt(bundles []ReceiptBundle, felt ReceiptComponent) ReceiptGenerationReceipt {
	receipt := ReceiptGenerationReceipt{Status: receiptHealthy}
	runtimeDir, err := a.pluginRuntimeDir()
	if err != nil {
		return ReceiptGenerationReceipt{Status: receiptPartial, Repair: fmt.Sprintf("cannot locate the promoted runtime: %v; repair ~/.felt/plugin-runtime and rerun the receipt", err)}
	}
	journalPath := filepath.Join(runtimeDir, pluginJournalName)
	if _, err := os.Stat(journalPath); err == nil {
		return ReceiptGenerationReceipt{
			PendingPromotion: true,
			Status:           receiptPartial,
			Repair:           fmt.Sprintf("run `felt setup codex` (or `felt setup claude` for a Claude-only installation) to finish or recover the pending plugin promotion at %s, then rerun `felt setup receipt --json`", journalPath),
		}
	} else if !os.IsNotExist(err) {
		return ReceiptGenerationReceipt{Status: receiptPartial, Repair: fmt.Sprintf("cannot inspect pending plugin promotion %s: %v", journalPath, err)}
	}

	current := filepath.Join(runtimeDir, pluginCurrentName)
	activeRoot := filepath.Join(current, "claude-plugin")
	receipt.ActivePath = activeRoot
	active, activePresent, activeErr := readPluginGenerationMarker(activeRoot)
	if activeErr != nil {
		return ReceiptGenerationReceipt{Status: receiptPartial, ActivePath: activeRoot, Repair: activeErr.Error()}
	}
	// The marker's felt_build must describe the executable this receipt is
	// diagnosing, not merely agree with a copy of itself in a harness cache.
	// The mismatch is recorded but returned only after the harness loop so a
	// build-skewed receipt still carries its per-harness diagnostics.
	buildSkew := ""
	if activePresent {
		receipt.Active = &active
		if identity := cmp.Or(felt.Build, felt.Version); identity != "" && !feltBuildMatchesVersion(active.FeltBuild, identity) {
			buildSkew = fmt.Sprintf("the promoted generation was sealed by felt %q but the resolved executable %s reports %q; rerun the matching felt setup command with that felt", active.FeltBuild, felt.Path, identity)
		}
	}

	harnessCount := 0
	for _, bundle := range bundles {
		if !bundle.Enabled || bundle.Path == "" {
			continue
		}
		harnessCount++
		check := ReceiptHarnessGeneration{Name: bundle.Name, Harness: bundle.Harness, Path: bundle.Path, Status: receiptHealthy}
		if activePresent {
			h, _ := pluginHarnessNamed(bundle.Harness)
			expected, err := h.verify(active, bundle, current)
			if err != nil {
				check.Status, check.Repair = receiptMismatch, fmt.Sprintf("%v; rerun `felt setup %s`", err, bundle.Harness)
				receipt.Harnesses = append(receipt.Harnesses, check)
				return generationReceiptWithHarnesses(receipt, receiptMismatch, joinReceiptRepairs(check.Repair, buildSkew))
			}
			check.Generation = &expected
		}
		receipt.Harnesses = append(receipt.Harnesses, check)

	}
	if buildSkew != "" {
		return generationReceiptWithHarnesses(receipt, receiptMismatch, buildSkew)
	}
	if !activePresent && (harnessCount > 0 || directoryExists(filepath.Join(runtimeDir, pluginCurrentName))) {
		return generationReceiptWithHarnesses(receipt, receiptPartial,
			fmt.Sprintf("the active promoted runtime at %s has no %s marker; rerun the matching felt setup command", activeRoot, pluginGenerationMarkerName))
	}
	if activePresent && harnessCount == 0 {
		return generationReceiptWithHarnesses(receipt, receiptPartial,
			fmt.Sprintf("the promoted runtime has %s but no enabled harness reports it loaded; rerun the matching felt setup command", pluginGenerationMarkerName))
	}
	return receipt
}

// feltBuildMatchesVersion compares a generation marker's felt_build against
// the build identity the resolved executable prints. The version fields must
// agree; when both sides also carry build metadata ("dev (3e5bcef70529)"), the
// metadata must agree too, so two local builds of different revisions — both
// "dev" — are told apart. A side without metadata binds on version alone.
func feltBuildMatchesVersion(feltBuild, build string) bool {
	marker, resolved := strings.Fields(feltBuild), strings.Fields(build)
	if len(marker) == 0 || len(resolved) == 0 || marker[0] != resolved[0] {
		return false
	}
	return len(marker) == 1 || len(resolved) == 1 || strings.Join(marker, " ") == strings.Join(resolved, " ")
}

// joinReceiptRepairs concatenates two repair lines so a harness-level failure
// does not silently drop a concurrent felt_build skew (the receipt carries a
// single Repair string).
func joinReceiptRepairs(primary, secondary string) string {
	if secondary == "" {
		return primary
	}
	return primary + "; also: " + secondary
}

func generationReceiptWithHarnesses(receipt ReceiptGenerationReceipt, status receiptStatus, repair string) ReceiptGenerationReceipt {
	receipt.Status, receipt.Repair = status, repair
	return receipt
}

func readPluginGenerationMarker(pluginRoot string) (pluginGenerationIdentity, bool, error) {
	path := filepath.Join(filepath.Dir(pluginRoot), pluginGenerationMarkerName)
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return pluginGenerationIdentity{}, false, nil
	} else if err != nil {
		return pluginGenerationIdentity{}, true, fmt.Errorf("cannot inspect %s: %v; rerun the matching felt setup command", path, err)
	}
	identity, err := validatePluginGeneration(pluginRoot)
	if err != nil {
		return pluginGenerationIdentity{}, true, fmt.Errorf("invalid active generation at %s: %v; rerun the matching felt setup command", path, err)
	}
	return identity, true, nil
}

func directoryExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func combineReceiptStatus(felt receiptStatus, bundles []ReceiptBundle, hooks receiptStatus, extra ...receiptStatus) (receiptStatus, string) {
	statuses := []receiptStatus{felt, hooks}
	for _, bundle := range bundles {
		statuses = append(statuses, bundle.Status)
	}
	for _, status := range extra {
		if status != receiptHealthy {
			statuses = append(statuses, status)
		}
	}
	for _, status := range []receiptStatus{receiptMismatch, receiptStale} {
		for _, got := range statuses {
			if got == status {
				if status == receiptStale {
					return status, "rerun the matching Felt setup command to refresh the stale plugin bundle"
				}
				return status, "repair the mismatched Felt executable, plugin, or hook, then rerun the receipt"
			}
		}
	}
	hasHealthy, hasMissing := false, false
	for _, status := range statuses {
		hasHealthy = hasHealthy || status == receiptHealthy
		hasMissing = hasMissing || status == receiptMissing
		if status == receiptPartial {
			return receiptPartial, "complete the partially installed Felt runtime, then rerun the receipt"
		}
	}
	if hasMissing && hasHealthy {
		return receiptPartial, "complete the missing Felt runtime component, then rerun the receipt"
	}
	if hasMissing {
		return receiptMissing, "install the missing Felt component, then rerun the receipt"
	}
	return receiptHealthy, ""
}
