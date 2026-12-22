package feltsetup

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"
)

// The Antigravity CLI (agy) loads a native plugin from any directory under
// ~/.gemini/config/plugins/ that holds a plugin.json: its hooks.json at the
// plugin root, its skills/ beside it. felt owns plugins/felt/ and nothing
// else there. Each promoted generation carries the plugin at
// antigravityBundleDir, and setup copies it into place.

const antigravityBundleDir = "antigravity"

// antigravityHookEvents are the agy events Shuttle follows. SessionStart,
// PreInvocation and Stop take a flat list of handlers; the tool events take
// handler groups with a matcher.
var antigravityHookEvents = []string{"SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"}

// antigravityPluginFiles are what the plugin copies from the felt plugin
// source: the agy hook shim, the script it sources, and the skills.
var antigravityPluginFiles = []string{"hooks/agy.sh", "hooks/shuttle-bin.sh", "skills"}

func pluginSourceVersion(pluginDir string) string {
	var meta struct {
		Version string `json:"version"`
	}
	data, err := os.ReadFile(filepath.Join(pluginDir, ".claude-plugin", "plugin.json"))
	if err != nil || json.Unmarshal(data, &meta) != nil {
		return ""
	}
	return meta.Version
}

func (a *app) setupAntigravityCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "antigravity",
		Short: "Install the felt plugin for the Antigravity CLI (agy)",
		Long: `Writes felt's native plugin for Google's Antigravity CLI (agy) to
~/.gemini/config/plugins/felt/: plugin.json, hooks.json that runs
` + "`shuttle hook antigravity`" + ` on the events Shuttle follows, and the felt
and shuttle skills. The source is chosen as for felt setup claude; felt
promotes it to a local generation, which the other harnesses carrying felt
follow, and copies that generation's agy plugin into place. agy loads it at
its next start. Re-running replaces it. --uninstall removes the directory.`,
		RunE: func(cmd *cobra.Command, args []string) error {
			if uninstall, _ := cmd.Flags().GetBool("uninstall"); uninstall {
				dir, err := a.antigravityPluginDir()
				if err != nil {
					return err
				}
				if err := removeAntigravityPluginDir(dir); err != nil {
					return err
				}
				fmt.Fprintf(a.env.Stdout, "✓ Removed %s\n", dir)
				return nil
			}
			source, _ := cmd.Flags().GetString("source")
			resolved, err := a.resolveSetupSource(source)
			if err != nil {
				return err
			}
			return a.setupFromGeneration(resolved, a.installAntigravityPlugin)
		},
	}
	command.Flags().Bool("uninstall", false, "Remove the felt plugin from agy")
	command.Flags().String("source", "", "Path to felt repo checkout or plugin directory")
	return command
}

func (a *app) antigravityPluginDir() (string, error) {
	return a.homePath(".gemini", "config", "plugins", "felt")
}

// materializeAntigravityPlugin assembles agy's plugin at dir from the shared
// plugin directory.
func materializeAntigravityPlugin(dir, pluginDir string) error {
	// A source from before the agy shim existed would install hooks that run
	// nothing, and agy may read a failed tool hook as a refusal.
	if _, err := os.Stat(filepath.Join(pluginDir, "hooks", "agy.sh")); err != nil {
		return fmt.Errorf("%s has no hooks/agy.sh; pass --source <a felt checkout that has it>", pluginDir)
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(dir, "hooks"), 0o755); err != nil {
		return err
	}
	for _, path := range antigravityPluginFiles {
		if err := copyTree(filepath.Join(pluginDir, path), filepath.Join(dir, path)); err != nil {
			return err
		}
	}
	manifest := map[string]string{
		"$schema":     "https://antigravity.google/schemas/v1/plugin.json",
		"name":        "felt",
		"displayName": "Felt",
		"description": "felt and Shuttle for Antigravity: the felt and shuttle skills, and hooks that report this session to Shuttle and deliver its messages.",
	}
	if version := pluginSourceVersion(pluginDir); version != "" {
		manifest["version"] = version
	}
	// The shim bounds shuttle at five seconds, inside this timeout (seconds).
	hook := func(command string) []map[string]any {
		return []map[string]any{{"type": "command", "command": command, "timeout": 10}}
	}
	events := map[string]any{}
	for _, event := range antigravityHookEvents {
		if event == "PreToolUse" || event == "PostToolUse" {
			events[event] = []map[string]any{{"matcher": "*", "hooks": hook("./hooks/agy.sh tool")}}
		} else {
			events[event] = hook("./hooks/agy.sh")
		}
	}
	for name, value := range map[string]any{"plugin.json": manifest, "hooks.json": map[string]any{"felt-shuttle": events}} {
		data, err := json.MarshalIndent(value, "", "  ")
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, name), append(data, '\n'), 0o644); err != nil {
			return err
		}
	}
	return nil
}

const (
	antigravityStagingPrefix = ".felt-antigravity-staging-"
	antigravityRetiredPrefix = ".felt-antigravity-old-"
)

// antigravityTempParent returns the directory above ~/.gemini/config/plugins/
// so staging and retired copies share the same filesystem for atomic rename
// without sitting inside plugins/, where agy scans every subdirectory.
func antigravityTempParent(dir string) string {
	return filepath.Dir(filepath.Dir(dir))
}

func sweepAntigravityTempDirs(parent string) {
	entries, err := os.ReadDir(parent)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, antigravityRetiredPrefix) || strings.HasPrefix(name, antigravityStagingPrefix) {
			_ = os.RemoveAll(filepath.Join(parent, name))
		}
	}
}

// removeAntigravityPluginDir moves dir outside plugins/ before removing it so
// open hook files on NFS (which trigger silly-rename .nfs* entries that make
// rmdir fail with ENOTEMPTY) do not block uninstall or rollback.
func removeAntigravityPluginDir(dir string) error {
	if _, err := os.Lstat(dir); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	parent := antigravityTempParent(dir)
	sweepAntigravityTempDirs(parent)
	retired, err := reserveAntigravityTempPath(parent, antigravityRetiredPrefix)
	if err != nil {
		return err
	}
	if err := os.Rename(dir, retired); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	_ = os.RemoveAll(retired)
	return nil
}

func reserveAntigravityTempPath(parent, prefix string) (string, error) {
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return "", err
	}
	tmp, err := os.MkdirTemp(parent, prefix+"*")
	if err != nil {
		return "", err
	}
	if err := os.Remove(tmp); err != nil {
		return "", err
	}
	return tmp, nil
}

// installAntigravityPlugin copies the agy plugin of the generation promoted
// at current into place beside agy's other plugins and swaps it in, so agy
// never loads a half-written one. Staging and retirement happen in the parent
// of plugins/ so agy never scans them and NFS silly-renames on open hook
// files cannot fail the swap.
func (a *app) installAntigravityPlugin(current string) error {
	expected, present, err := promotedGenerationForVerify(current)
	if err != nil {
		return err
	}
	if !present || expected.AntigravityPayloadSHA256 == "" {
		return fmt.Errorf("the generation at %s carries no agy plugin; rerun felt setup antigravity", current)
	}
	dir, err := a.antigravityPluginDir()
	if err != nil {
		return err
	}
	pluginsDir := filepath.Dir(dir)
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return err
	}
	tempParent := antigravityTempParent(dir)
	sweepAntigravityTempDirs(tempParent)

	staging, err := os.MkdirTemp(tempParent, antigravityStagingPrefix+"*")
	if err != nil {
		return err
	}
	if err := os.Chmod(staging, 0o755); err != nil {
		_ = os.RemoveAll(staging)
		return err
	}
	if err := copyTree(filepath.Join(current, antigravityBundleDir), staging); err != nil {
		_ = os.RemoveAll(staging)
		return err
	}

	var retired string
	if _, err := os.Lstat(dir); err == nil {
		retired, err = reserveAntigravityTempPath(tempParent, antigravityRetiredPrefix)
		if err != nil {
			_ = os.RemoveAll(staging)
			return err
		}
		if err := os.Rename(dir, retired); err != nil {
			_ = os.RemoveAll(staging)
			return err
		}
	} else if !os.IsNotExist(err) {
		_ = os.RemoveAll(staging)
		return err
	}

	if err := os.Rename(staging, dir); err != nil {
		if retired != "" {
			_ = os.Rename(retired, dir)
		}
		_ = os.RemoveAll(staging)
		return err
	}
	if retired != "" {
		// Best-effort cleanup: on NFS an open hook file leaves a .nfs*
		// silly-rename entry until the process exits; sweepAntigravityTempDirs
		// collects it on the next run.
		_ = os.RemoveAll(retired)
	}
	fmt.Fprintf(a.env.Stdout, "✓ Installed the felt plugin for agy at %s\n", dir)
	return nil
}

// verifyAntigravityPlugin checks that agy's felt plugin is the copy the
// generation promoted at current carries.
func (a *app) verifyAntigravityPlugin(current string) error {
	expected, present, err := promotedGenerationForVerify(current)
	if err != nil || !present {
		return err
	}
	dir, err := a.antigravityPluginDir()
	if err != nil {
		return err
	}
	return verifyAntigravityGeneration(expected, dir)
}

func verifyAntigravityGeneration(expected pluginGenerationIdentity, dir string) error {
	if expected.AntigravityPayloadSHA256 == "" {
		return fmt.Errorf("the promoted generation carries no agy plugin; rerun felt setup antigravity")
	}
	digest, err := pluginPayloadDigest(dir)
	if err != nil {
		return fmt.Errorf("verifying antigravity plugin at %s: %w", dir, err)
	}
	if digest != expected.AntigravityPayloadSHA256 {
		return fmt.Errorf("verifying antigravity plugin at %s: payload digest %s disagrees with promoted %s", dir, digest, expected.AntigravityPayloadSHA256)
	}
	return nil
}

// collectAntigravityBundle reports felt's agy plugin where its directory
// holds one: confirmed by `agy plugin list --json`, or from the directory,
// which is what agy loads, where agy is not on PATH.
func (a *app) collectAntigravityBundle() []ReceiptBundle {
	dir, err := a.antigravityPluginDir()
	if err != nil {
		return nil
	}
	if !isRegularFile(filepath.Join(dir, "plugin.json")) {
		return nil
	}
	bundle := ReceiptBundle{Name: "felt", Harness: "antigravity", Path: dir, Enabled: true, Status: receiptHealthy}
	if _, err := a.env.LookPath("agy"); err == nil {
		out, err := a.harnessList([]string{"AGY_CLI_DISABLE_AUTO_UPDATE=true"}, "agy", "plugin", "list", "--json")
		var plugins []struct {
			Name    string `json:"name"`
			Enabled bool   `json:"enabled"`
			Path    string `json:"path"`
		}
		if err != nil || json.Unmarshal(out, &plugins) != nil {
			return []ReceiptBundle{{Harness: "antigravity", Enabled: true, Inspection: inspectionUnknown, Evidence: "agy plugin list unavailable", Status: receiptPartial, Repair: "repair `agy plugin list --json`, then rerun `felt setup antigravity`"}}
		}
		for _, plugin := range plugins {
			if plugin.Name != "felt" {
				continue
			}
			if !plugin.Enabled {
				return nil
			}
			bundle.Path, bundle.Inspection, bundle.Evidence = plugin.Path, inspectionConfirmed, "agy plugin list"
			return []ReceiptBundle{antigravityBundleFiles(bundle)}
		}
		return nil
	}
	bundle.Inspection, bundle.Evidence = inspectionConfigured, "plugin directory"
	return []ReceiptBundle{antigravityBundleFiles(bundle)}
}

func antigravityBundleFiles(b ReceiptBundle) ReceiptBundle {
	if !skillFilesCompatible(b.Path) {
		b.Status, b.Repair = receiptMissing, "restore the felt and shuttle skill files with `felt setup antigravity`"
	}
	return b
}

// antigravityHooksCompatible reports whether an agy plugin runs felt's shim
// on the events Shuttle follows.
func antigravityHooksCompatible(root string) bool {
	for _, name := range []string{"agy.sh", "shuttle-bin.sh"} {
		if !executableFile(filepath.Join(root, "hooks", name)) {
			return false
		}
	}
	doc, err := readJSONFile[map[string]map[string]any](filepath.Join(root, "hooks.json"))
	if err != nil {
		return false
	}
	for _, event := range antigravityHookEvents {
		if !hookValueContains(doc["felt-shuttle"][event], "agy.sh") {
			return false
		}
	}
	return true
}

var antigravityHarness = pluginHarness{
	name:    "antigravity",
	bundles: (*app).collectAntigravityBundle,
	install: (*app).installAntigravityPlugin,
	hooks:   antigravityHooksCompatible,
	verify: func(active pluginGenerationIdentity, bundle ReceiptBundle, _ string) (pluginGenerationIdentity, error) {
		return active, verifyAntigravityGeneration(active, bundle.Path)
	},
	capture: func(a *app, intent *pluginNativeIntent) error {
		dir, err := a.antigravityPluginDir()
		if err != nil {
			return err
		}
		installed := isRegularFile(filepath.Join(dir, "plugin.json"))
		intent.Antigravity = &installed
		return nil
	},
	follow: func(a *app, current string, intent *pluginNativeIntent) error {
		if intent.Antigravity == nil || !*intent.Antigravity || a.verifyAntigravityPlugin(current) == nil {
			return nil
		}
		return a.installAntigravityPlugin(current)
	},
	reconcile: func(a *app, current string, intent *pluginNativeIntent) error {
		if intent.Antigravity == nil {
			return nil
		}
		if *intent.Antigravity {
			// A restored generation sealed before generations carried agy's
			// plugin has none to restore, so the copy agy has stays.
			if expected, present, err := promotedGenerationForVerify(current); err != nil || !present || expected.AntigravityPayloadSHA256 == "" {
				return err
			}
			if a.verifyAntigravityPlugin(current) == nil {
				return nil
			}
			return a.installAntigravityPlugin(current)
		}
		dir, err := a.antigravityPluginDir()
		if err != nil {
			return err
		}
		return removeAntigravityPluginDir(dir)
	},
}
