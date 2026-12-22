package feltsetup

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// These tests prove the trust boundary the promotion commit rests on: a
// native CLI's zero exit status is not evidence, only directly verified
// payload bytes are. The fakes behave like the
// real CLIs — they copy the registered source's payload into a private cache;
// Codex reports the source while Claude reports its cache — and the tamper modes
// make them lie the specific ways a real harness can: serving a stale cache,
// altering the payload, or adding release metadata to the hashed root.

func assertRefusedBeforeCommit(t *testing.T, f *remoteSetupFixture, err error, wantGeneration string, wantPendingReconciliation bool) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), "last known-good preserved") {
		t.Fatalf("unverified cache error = %v, want refused promotion", err)
	}
	if !strings.Contains(err.Error(), "cache") {
		t.Fatalf("refusal does not name the cache boundary: %v", err)
	}
	if got := f.currentGeneration(t); got != wantGeneration {
		t.Fatalf("refused promotion replaced current generation with %q, want %q", got, wantGeneration)
	}
	runtimeDir := filepath.Join(f.home, ".felt", pluginRuntimeDirName)
	journal, statErr := readJSONFile[pluginPromotionJournal](filepath.Join(runtimeDir, pluginJournalName))
	if wantPendingReconciliation {
		if statErr != nil || journal.Phase != "pending_reconciliation" || journal.Native == nil {
			t.Fatalf("unverified native rollback must retain recovery intent: %#v (%v)", journal, statErr)
		}
	} else if !os.IsNotExist(statErr) {
		t.Fatalf("verified rollback left a pending journal: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(runtimeDir, pluginPreviousName)); !os.IsNotExist(statErr) {
		t.Fatalf("refused promotion left a parked previous copy: %v", statErr)
	}
}

func TestSetupRefusesCommitOnUnverifiedNativeCache(t *testing.T) {
	t.Parallel()
	for _, h := range nativeHarnesses {
		for _, tamper := range []string{"stale", "alter", "release-metadata"} {
			t.Run(h.name+"/"+tamper, func(t *testing.T) {
				t.Parallel()
				f := newRemoteSetupFixture(t, h.name)
				if err := h.install(f.a, f.remote); err != nil {
					t.Fatalf("baseline remote %s setup: %v", h.name, err)
				}
				if got := f.currentGeneration(t); got != "one" {
					t.Fatalf("baseline generation = %q, want one", got)
				}

				f.setGeneration(t, "poisoned-"+tamper)
				f.env.Set("FAKE_NATIVE_TAMPER", tamper)
				err := h.install(f.a, f.remote+"#"+tamper)
				// Alter/metadata modes corrupt every native install, including
				// rollback. Such a rollback must retain its recovery journal.
				assertRefusedBeforeCommit(t, f, err, "one", tamper != "stale")
				if h.name == "codex" && tamper != "stale" && !strings.Contains(err.Error(), "verifying restored Codex") {
					t.Fatalf("rollback did not diagnose its unverified cache: %v", err)
				}

				// With the lie removed the same source promotes and verifies
				// cleanly after the refusal.
				f.env.Unset("FAKE_NATIVE_TAMPER")
				f.setGeneration(t, "honest")
				if err := h.install(f.a, f.remote+"#honest"); err != nil {
					t.Fatalf("honest retry after refused %s cache: %v", tamper, err)
				}
				if got := f.currentGeneration(t); got != "honest" {
					t.Fatalf("post-retry generation = %q, want honest", got)
				}
				if _, err := os.Stat(filepath.Join(f.home, ".felt", pluginRuntimeDirName, pluginJournalName)); !os.IsNotExist(err) {
					t.Fatalf("honest retry left pending recovery: %v", err)
				}
			})
		}
	}
}

// TestClaudeSetupRecoversStaleUpdateCacheViaReinstall proves the ordinary
// dev-loop case is not bricked: `claude plugin update` on an unchanged
// version legitimately keeps the old versioned cache, and setup converges by
// falling back to uninstall+install — which re-copies — before verifying.
func TestClaudeUnchangedCacheStillPrunesDirectHooks(t *testing.T) {
	t.Parallel()
	f := newRemoteSetupFixture(t, "claude")
	if err := f.a.installPluginViaCLI(f.remote); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.home, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	settings := `{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"/loom/hooks/shuttle-hook.sh"},{"type":"command","command":"keep-me"}]}]}}`
	if err := os.WriteFile(path, []byte(settings), 0644); err != nil {
		t.Fatal(err)
	}
	if err := f.a.installPluginViaCLI(f.remote); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "/hooks/shuttle-hook.sh") || !strings.Contains(string(data), "keep-me") {
		t.Fatalf("unchanged plugin skipped hook migration: %s", data)
	}
}

func TestClaudeSetupRecoversStaleUpdateCacheViaReinstall(t *testing.T) {
	t.Parallel()
	f := newRemoteSetupFixture(t, "claude")
	if err := f.a.installPluginViaCLI(f.remote); err != nil {
		t.Fatalf("baseline remote Claude setup: %v", err)
	}
	baseline, err := os.ReadFile(f.nativeLog)
	if err != nil {
		t.Fatal(err)
	}
	f.setGeneration(t, "refreshed")
	f.env.Set("FAKE_NATIVE_TAMPER", "stale-update")
	if err := f.a.installPluginViaCLI(f.remote + "#refreshed"); err != nil {
		t.Fatalf("stale-update promotion did not converge via reinstall: %v", err)
	}
	if got := f.currentGeneration(t); got != "refreshed" {
		t.Fatalf("post-reinstall generation = %q, want refreshed", got)
	}
	log, err := os.ReadFile(f.nativeLog)
	if err != nil {
		t.Fatal(err)
	}
	// Only the second setup's log lines count: the baseline already logged a
	// plain install, so an unscoped assertion would pass without any fallback.
	delta := strings.TrimPrefix(string(log), string(baseline))
	if !strings.Contains(delta, "plugin uninstall") || !strings.Contains(delta, "plugin install") {
		t.Fatalf("convergence did not go through uninstall+install:\n%s", delta)
	}
}

func TestFindClaudeUserPlugin(t *testing.T) {
	t.Parallel()
	ref := "felt@" + marketplaceName
	cases := []struct {
		name     string
		plugins  []receiptInstalledPlugin
		wantOK   bool
		wantPath string
	}{
		{
			name: "stale project entry before user entry picks user",
			plugins: []receiptInstalledPlugin{
				{ID: ref, Scope: "project", InstallPath: "/cache/2.1.2", Enabled: true},
				{ID: ref, Scope: "user", InstallPath: "/cache/2.2.0", Enabled: true},
			},
			wantOK:   true,
			wantPath: "/cache/2.2.0",
		},
		{
			name: "local entry before user entry picks user",
			plugins: []receiptInstalledPlugin{
				{ID: ref, Scope: "local", InstallPath: "/cache/local", Enabled: true},
				{ID: ref, Scope: "user", InstallPath: "/cache/user", Enabled: true},
			},
			wantOK:   true,
			wantPath: "/cache/user",
		},
		{
			name: "user entry before project entry picks user",
			plugins: []receiptInstalledPlugin{
				{ID: ref, Scope: "user", InstallPath: "/cache/user", Enabled: true},
				{ID: ref, Scope: "project", InstallPath: "/cache/project", Enabled: true},
			},
			wantOK:   true,
			wantPath: "/cache/user",
		},
		{
			name: "only project and local entries returns false",
			plugins: []receiptInstalledPlugin{
				{ID: ref, Scope: "project", InstallPath: "/cache/project", Enabled: true},
				{ID: ref, Scope: "local", InstallPath: "/cache/local", Enabled: true},
			},
			wantOK: false,
		},
		{
			name: "unscoped legacy entry accepted when no user entry exists",
			plugins: []receiptInstalledPlugin{
				{ID: ref, InstallPath: "/cache/legacy", Enabled: true},
			},
			wantOK:   true,
			wantPath: "/cache/legacy",
		},
		{
			name: "explicit user scope wins over unscoped entry",
			plugins: []receiptInstalledPlugin{
				{ID: ref, InstallPath: "/cache/legacy", Enabled: true},
				{ID: ref, Scope: "user", InstallPath: "/cache/user", Enabled: true},
			},
			wantOK:   true,
			wantPath: "/cache/user",
		},
		{
			name: "matches pluginId field as well as id",
			plugins: []receiptInstalledPlugin{
				{PluginID: ref, Scope: "user", InstallPath: "/cache/plugin-id", Enabled: true},
			},
			wantOK:   true,
			wantPath: "/cache/plugin-id",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, ok := findClaudeUserPlugin(tc.plugins, ref)
			if ok != tc.wantOK {
				t.Fatalf("findClaudeUserPlugin ok = %v, want %v (got %#v)", ok, tc.wantOK, got)
			}
			if ok && got.InstallPath != tc.wantPath {
				t.Fatalf("findClaudeUserPlugin InstallPath = %q, want %q", got.InstallPath, tc.wantPath)
			}
		})
	}
}

// TestClaudeSetupIgnoresStaleNonUserScopeEntries regresses the multi-scope
// `claude plugin list --json` failure where a stale project-scoped entry
// precedes the user-scoped entry and previously caused verification to hash
// the project cache and reject valid user-scope promotions.
func TestClaudeSetupIgnoresStaleNonUserScopeEntries(t *testing.T) {
	t.Parallel()
	pluginRef := "felt@" + marketplaceName

	t.Run("project-only entry installs user scope and receipt verifies user cache", func(t *testing.T) {
		t.Parallel()
		f := newRemoteSetupFixture(t, "claude")
		feltBin := fakeCommand(t, f.env, "felt", "printf 'felt version dev\\n'\n")
		f.env.Set("FELT_BIN", feltBin)
		staleProject := filepath.Join(f.remotePayload(t, "stale-project"), "claude-plugin")
		f.env.Set("FAKE_CLAUDE_STALE_PROJECT_CACHE", staleProject)

		if err := f.a.installPluginViaCLI(f.remote); err != nil {
			t.Fatalf("installPluginViaCLI with project-only entry: %v", err)
		}
		if got := f.currentGeneration(t); got != "one" {
			t.Fatalf("generation = %q, want one", got)
		}
		log, err := os.ReadFile(f.nativeLog)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(log), "plugin install "+pluginRef+" --scope user") {
			t.Fatalf("expected user-scope install when only project entry exists, got:\n%s", log)
		}
		if strings.Contains(string(log), "plugin update ") {
			t.Fatalf("unexpected update when user scope was absent:\n%s", log)
		}

		// Upgrade with both stale project entry (first) and user entry (second):
		// must update user scope cleanly without uninstall+install fallback or rollback.
		baseline := string(log)
		f.setGeneration(t, "two")
		if err := f.a.installPluginViaCLI(f.remote + "#two"); err != nil {
			t.Fatalf("upgrade with stale project entry before user entry: %v", err)
		}
		if got := f.currentGeneration(t); got != "two" {
			t.Fatalf("post-upgrade generation = %q, want two", got)
		}
		afterLog, err := os.ReadFile(f.nativeLog)
		if err != nil {
			t.Fatal(err)
		}
		delta := strings.TrimPrefix(string(afterLog), baseline)
		if !strings.Contains(delta, "plugin update "+pluginRef+" --scope user") {
			t.Fatalf("expected user-scope update, got:\n%s", delta)
		}
		if strings.Contains(delta, "plugin uninstall") {
			t.Fatalf("stale project entry triggered unnecessary uninstall+install retry:\n%s", delta)
		}

		// Runtime receipt must also inspect the user cache, not the stale project cache.
		receipt := f.a.collectRuntimeReceipt()
		if receipt.Status != receiptHealthy {
			t.Fatalf("receipt.Status = %q (repair: %s, generation: %#v), want healthy", receipt.Status, receipt.Repair, receipt.Generation)
		}
		wantCache := filepath.Join(f.stateDir, "cache")
		if len(receipt.Bundles) != 1 || receipt.Bundles[0].Path != wantCache {
			t.Fatalf("receipt Claude bundle = %#v, want path %q", receipt.Bundles, wantCache)
		}
	})

	t.Run("matching project cache never hides a tampered user cache", func(t *testing.T) {
		t.Parallel()
		f := newRemoteSetupFixture(t, "claude")
		if err := f.a.installPluginViaCLI(f.remote); err != nil {
			t.Fatalf("baseline install: %v", err)
		}
		f.setGeneration(t, "tampered-user")
		// Even when the project-scoped entry points at bytes that match the
		// promoted generation, a tampered user cache must still be refused.
		matchingProject := filepath.Join(f.remotePayload(t, "tampered-user"), "claude-plugin")
		f.env.Set("FAKE_CLAUDE_STALE_PROJECT_CACHE", matchingProject)
		f.env.Set("FAKE_NATIVE_TAMPER", "stale")

		err := f.a.installPluginViaCLI(f.remote + "#tampered-user")
		assertRefusedBeforeCommit(t, f, err, "one", false)
	})
}

func TestVerifyClaudeLoadedGenerationRespectsUserScope(t *testing.T) {
	t.Parallel()
	pluginRef := "felt@" + marketplaceName

	t.Run("project-only matching cache is rejected", func(t *testing.T) {
		t.Parallel()
		f := newRemoteSetupFixture(t, "claude")
		if err := f.a.installPluginViaCLI(f.remote); err != nil {
			t.Fatal(err)
		}
		current := filepath.Join(f.home, ".felt", pluginRuntimeDirName, pluginCurrentName)
		// Replace claude with a stub returning only a project-scoped entry whose
		// path matches the promoted bytes exactly.
		fakeClaudeOnPath(t, f.env, `[{"id":"`+pluginRef+`","scope":"project","enabled":true,"installPath":"`+filepath.Join(current, "claude-plugin")+`"}]`)
		err := f.a.verifyClaudeLoadedGeneration(current)
		if err == nil || !strings.Contains(err.Error(), "user scope") {
			t.Fatalf("verifyClaudeLoadedGeneration(project-only) = %v, want user-scope refusal", err)
		}
	})

	t.Run("disabled user entry beats enabled project entry", func(t *testing.T) {
		t.Parallel()
		f := newRemoteSetupFixture(t, "claude")
		if err := f.a.installPluginViaCLI(f.remote); err != nil {
			t.Fatal(err)
		}
		current := filepath.Join(f.home, ".felt", pluginRuntimeDirName, pluginCurrentName)
		staleProject := filepath.Join(f.remotePayload(t, "stale-project"), "claude-plugin")
		fakeClaudeOnPath(t, f.env, `[`+
			`{"id":"`+pluginRef+`","scope":"project","enabled":true,"installPath":"`+staleProject+`"},`+
			`{"id":"`+pluginRef+`","scope":"user","enabled":false,"installPath":"`+filepath.Join(current, "claude-plugin")+`"}`+
			`]`)
		if err := f.a.verifyClaudeLoadedGeneration(current); err != nil {
			t.Fatalf("verifyClaudeLoadedGeneration(disabled user) = %v, want nil", err)
		}
		if bundles := f.a.collectClaudeBundle(); len(bundles) != 0 {
			t.Fatalf("collectClaudeBundle(disabled user + enabled project) = %#v, want empty", bundles)
		}
	})
}
