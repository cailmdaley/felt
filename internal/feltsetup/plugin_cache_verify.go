package feltsetup

// A zero exit status from a native CLI is a claim, not proof. Before a
// promotion commits — and with it discards the last known-good `previous`
// copy — the cache the harness reports as loaded must carry the same sealed
// generation marker and payload digest as the promoted current. Verification
// runs inside the install callback, so a failure rolls the filesystem back
// and restores the prior native state like any other rejected candidate.

import (
	"encoding/json"
	"fmt"
	"path/filepath"
)

const claudeUserScope = "user"

// findClaudeUserPlugin selects the user-scope entry for ref from
// `claude plugin list --json`. Claude emits one entry per scope (user,
// project, local, managed); felt setup manages user scope, so stale project or
// local entries must not shadow it. An entry with an empty scope is accepted
// as a fallback when no explicit user-scope entry is present.
func findClaudeUserPlugin(plugins []receiptInstalledPlugin, ref string) (receiptInstalledPlugin, bool) {
	var unscoped *receiptInstalledPlugin
	for i := range plugins {
		p := &plugins[i]
		if p.PluginID != ref && p.ID != ref {
			continue
		}
		switch p.Scope {
		case claudeUserScope:
			return *p, true
		case "":
			if unscoped == nil {
				unscoped = p
			}
		}
	}
	if unscoped != nil {
		return *unscoped, true
	}
	return receiptInstalledPlugin{}, false
}

// verifyClaudeLoadedGeneration checks the user-scope cache
// `claude plugin list --json` reports as installed against the promoted
// generation at current.
func (a *app) verifyClaudeLoadedGeneration(current string) error {
	expected, present, err := promotedGenerationForVerify(current)
	if err != nil || !present {
		return err
	}
	out, err := a.claudePluginCommand("list", "--json").Output()
	if err != nil {
		return fmt.Errorf("verifying Claude cache: claude plugin list: %w", err)
	}
	var plugins []receiptInstalledPlugin
	if err := json.Unmarshal(out, &plugins); err != nil {
		return fmt.Errorf("verifying Claude cache: decoding plugin list: %w", err)
	}
	ref := "felt@" + marketplaceName
	plugin, ok := findClaudeUserPlugin(plugins, ref)
	if !ok {
		return fmt.Errorf("verifying Claude cache: plugin list does not report %s as installed in user scope", ref)
	}
	if !plugin.Enabled {
		// Enabled-ness is a user preference stored in settings.json that
		// survives uninstall+install; refusing here would make setup
		// permanently impossible for a deliberately disabled plugin, and
		// silently flipping the preference would be worse. Verify the
		// materialized bytes, and say loudly that nothing loads until the
		// user re-enables.
		fmt.Fprintf(a.env.Stdout, "⚠ %s is installed but disabled; the verified plugin will not load until you run `claude plugin enable %s`\n", ref, ref)
	}
	if plugin.InstallPath == "" {
		return fmt.Errorf("verifying Claude cache: plugin list reports %s without an install path", ref)
	}
	return verifyLoadedGeneration("claude", expected, plugin.InstallPath)
}

// verifyCodexLoadedGeneration checks the installed plugin and its versioned cache.
func (a *app) verifyCodexLoadedGeneration(current string) error {
	return a.verifyCodexLoadedBundle(current, "felt")
}

func (a *app) verifyCodexLoadedBundle(current, name string) error {
	ref := name + "@" + marketplaceName
	_, present, err := promotedGenerationForVerify(current)
	if err != nil || !present {
		return err
	}
	out, err := a.runCodexCLIQuiet("plugin", "list", "--json")
	if err != nil {
		return fmt.Errorf("verifying Codex cache: codex plugin list: %w", err)
	}
	var document struct {
		Installed []receiptInstalledPlugin `json:"installed"`
	}
	if err := json.Unmarshal([]byte(out), &document); err != nil {
		return fmt.Errorf("verifying Codex cache: decoding plugin list: %w", err)
	}
	for _, plugin := range document.Installed {
		if plugin.PluginID != ref && plugin.ID != ref {
			continue
		}
		if !plugin.Enabled {
			// Same call as the Claude path: a disable is user preference, not
			// a materialization failure; verify the bytes and surface the gap.
			fmt.Fprintf(a.env.Stdout, "⚠ %s is installed but disabled; the verified plugin will not load until you re-enable it in Codex\n", ref)
		}
		_, err := a.verifiedCodexBundleRoot(name)
		return err
	}
	return fmt.Errorf("verifying Codex cache: plugin list does not report %s as installed", ref)
}

// promotedGenerationForVerify reads the sealed marker for a promoted path.
// A missing marker identifies an unsealed source, not a verified cache.
// Install verification skips such sources; Claude recovery requires a marker
// before discarding its reconciliation journal. Every staged candidate is sealed
// before promotion, so a fresh install always verifies.
func promotedGenerationForVerify(current string) (pluginGenerationIdentity, bool, error) {
	root := filepath.Join(current, "claude-plugin")
	if !isRegularFile(filepath.Join(current, pluginGenerationMarkerName)) {
		return pluginGenerationIdentity{}, false, nil
	}
	expected, err := validatePluginGeneration(root)
	if err != nil {
		return pluginGenerationIdentity{}, false, fmt.Errorf("verifying promoted generation at %s: %w", root, err)
	}
	return expected, true, nil
}

func verifyLoadedGeneration(harness string, expected pluginGenerationIdentity, loadedPath string) error {
	digest, err := pluginPayloadDigest(loadedPath)
	if err != nil {
		return fmt.Errorf("verifying %s cache at %s: %w", harness, loadedPath, err)
	}
	if digest != expected.PayloadSHA256 {
		return fmt.Errorf("verifying %s cache at %s: payload digest %s disagrees with promoted %s", harness, loadedPath, digest, expected.PayloadSHA256)
	}
	return nil
}
