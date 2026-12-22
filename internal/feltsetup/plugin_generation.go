package feltsetup

// Provenance belongs to the promoted marketplace, outside every plugin root.
// Harness caches are verified directly against its payload digest; copying
// release identity into a plugin would invalidate Codex's content approval.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/cailmdaley/felt/internal/atomicfile"
)

const pluginGenerationMarkerName = ".felt-generation.json"

type pluginGenerationIdentity struct {
	Schema             int               `json:"schema"`
	SourceKind         string            `json:"source_kind"`
	Source             string            `json:"source"`
	RequestedRef       string            `json:"requested_ref,omitempty"`
	ResolvedCommit     string            `json:"resolved_commit,omitempty"`
	PluginVersion      string            `json:"plugin_version"`
	FeltBuild          string            `json:"felt_build"`
	PayloadSHA256      string            `json:"payload_sha256"`
	CodexPayloadSHA256 map[string]string `json:"codex_payload_sha256,omitempty"`
	// AntigravityPayloadSHA256 is the digest of the generation's agy plugin,
	// which agy loads as a copy.
	AntigravityPayloadSHA256 string `json:"antigravity_payload_sha256,omitempty"`
}

func (a *app) localPluginGeneration(source, candidate string) (pluginGenerationIdentity, error) {
	abs, err := a.env.Abs(source)
	if err != nil {
		return pluginGenerationIdentity{}, fmt.Errorf("resolving local plugin source: %w", err)
	}
	commit := a.gitResolvedCommit(abs)
	return a.buildPluginGeneration("local", abs, "", commit, candidate)
}

func (a *app) remotePluginGeneration(source, checkout, candidate string) (pluginGenerationIdentity, error) {
	ref, err := parseRemoteMarketplaceRef(source)
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	commit := a.gitResolvedCommit(checkout)
	if commit == "" {
		return pluginGenerationIdentity{}, fmt.Errorf("resolving acquired marketplace commit for %q", source)
	}
	return a.buildPluginGeneration("github", ref.repository, ref.ref, commit, candidate)
}

func (a *app) buildPluginGeneration(kind, source, requestedRef, commit, candidate string) (pluginGenerationIdentity, error) {
	if err := materializeCodexBundles(candidate); err != nil {
		return pluginGenerationIdentity{}, err
	}
	codexDigests := map[string]string{}
	for _, name := range codexBundleNames {
		digest, err := pluginPayloadDigest(codexBundleSource(candidate, name))
		if err != nil {
			return pluginGenerationIdentity{}, err
		}
		codexDigests[name] = digest
	}
	if err := materializeAntigravityPlugin(filepath.Join(candidate, antigravityBundleDir), filepath.Join(candidate, "claude-plugin")); err != nil {
		return pluginGenerationIdentity{}, err
	}
	antigravityDigest, err := pluginPayloadDigest(filepath.Join(candidate, antigravityBundleDir))
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	manifest, err := readJSONFile[pluginManifest](filepath.Join(candidate, "claude-plugin", ".claude-plugin", "plugin.json"))
	if err != nil {
		return pluginGenerationIdentity{}, fmt.Errorf("reading promoted plugin version: %w", err)
	}
	digest, err := pluginPayloadDigest(filepath.Join(candidate, "claude-plugin"))
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	return pluginGenerationIdentity{
		Schema:             1,
		SourceKind:         kind,
		Source:             source,
		RequestedRef:       requestedRef,
		ResolvedCommit:     commit,
		PluginVersion:      manifest.Version,
		FeltBuild:          a.feltBuildIdentity(),
		PayloadSHA256:      digest,
		CodexPayloadSHA256: codexDigests,

		AntigravityPayloadSHA256: antigravityDigest,
	}, nil
}

func (a *app) feltBuildIdentity() string {
	if strings.TrimSpace(a.displayVersion) != "" {
		return a.displayVersion
	}
	return a.version
}

func sealPluginGeneration(candidate string, identity pluginGenerationIdentity) error {
	if err := writePluginGeneration(candidate, identity); err != nil {
		return err
	}
	if _, err := validatePluginGeneration(filepath.Join(candidate, "claude-plugin")); err != nil {
		return fmt.Errorf("validating sealed plugin generation: %w", err)
	}
	return nil
}

func writePluginGeneration(candidate string, identity pluginGenerationIdentity) error {
	data, err := json.MarshalIndent(identity, "", "  ")
	if err != nil {
		return fmt.Errorf("encoding plugin generation: %w", err)
	}
	data = append(data, '\n')
	path := filepath.Join(candidate, pluginGenerationMarkerName)
	// The marker is what recovery and the receipt trust after a crash, so its
	// write must be atomic and durable.
	if err := atomicfile.Write(path, data, 0o644); err != nil {
		return fmt.Errorf("writing plugin generation marker: %w", err)
	}
	return nil
}

func readPluginGeneration(pluginRoot string) (pluginGenerationIdentity, error) {
	path := filepath.Join(filepath.Dir(pluginRoot), pluginGenerationMarkerName)
	identity, err := readJSONFile[pluginGenerationIdentity](path)
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	if identity.Schema != 1 || identity.SourceKind == "" || identity.Source == "" ||
		identity.PluginVersion == "" || identity.FeltBuild == "" || identity.PayloadSHA256 == "" {
		return pluginGenerationIdentity{}, fmt.Errorf("incomplete plugin generation marker %q", path)
	}
	if identity.SourceKind == "github" && identity.ResolvedCommit == "" {
		return pluginGenerationIdentity{}, fmt.Errorf("remote plugin generation marker %q has no resolved commit", path)
	}
	return identity, nil
}

func validatePluginGeneration(pluginRoot string) (pluginGenerationIdentity, error) {
	identity, err := readPluginGeneration(pluginRoot)
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	digest, err := pluginPayloadDigest(pluginRoot)
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	if digest != identity.PayloadSHA256 {
		return pluginGenerationIdentity{}, fmt.Errorf("plugin payload digest %s disagrees with generation marker %s", digest, identity.PayloadSHA256)
	}
	manifest, err := readJSONFile[pluginManifest](filepath.Join(pluginRoot, ".claude-plugin", "plugin.json"))
	if err != nil {
		return pluginGenerationIdentity{}, err
	}
	if manifest.Version != identity.PluginVersion {
		return pluginGenerationIdentity{}, fmt.Errorf("plugin manifest version %q disagrees with generation marker %q", manifest.Version, identity.PluginVersion)
	}
	for name, digest := range identity.CodexPayloadSHA256 {
		actual, err := pluginPayloadDigest(codexBundleSource(filepath.Dir(pluginRoot), name))
		if err != nil {
			return pluginGenerationIdentity{}, err
		}
		if actual != digest {
			return pluginGenerationIdentity{}, fmt.Errorf("%s bundle payload digest disagrees with external provenance", name)
		}
	}
	if identity.AntigravityPayloadSHA256 != "" {
		actual, err := pluginPayloadDigest(filepath.Join(filepath.Dir(pluginRoot), antigravityBundleDir))
		if err != nil {
			return pluginGenerationIdentity{}, err
		}
		if actual != identity.AntigravityPayloadSHA256 {
			return pluginGenerationIdentity{}, fmt.Errorf("antigravity plugin payload digest disagrees with external provenance")
		}
	}
	return identity, nil
}

func (a *app) gitResolvedCommit(root string) string {
	out, err := a.env.Command("git", "-C", root, "rev-parse", "--verify", "HEAD^{commit}").Output()
	if err != nil {
		return ""
	}
	commit := strings.TrimSpace(string(out))
	if len(commit) != 40 && len(commit) != 64 {
		return ""
	}
	for _, r := range commit {
		if !strings.ContainsRune("0123456789abcdefABCDEF", r) {
			return ""
		}
	}
	return strings.ToLower(commit)
}

// pluginPayloadDigest hashes relative paths, entry types, executable file mode,
// and file contents, including empty directories. Release provenance is forbidden.
func pluginPayloadDigest(root string) (string, error) {
	var paths []string
	err := filepath.Walk(root, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return fmt.Errorf("unsupported plugin payload entry %q", path)
		}
		// Codex hashes the entire root, including unrelated metadata and
		// temporary files. Nothing release-specific may enter that boundary.
		if base := filepath.Base(path); base == pluginGenerationMarkerName || atomicfile.IsTemp(base, pluginGenerationMarkerName) || strings.HasPrefix(base, ".felt-generation-") {
			return fmt.Errorf("release metadata is forbidden inside plugin payload: %s", path)
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		paths = append(paths, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return "", fmt.Errorf("walking plugin payload for digest: %w", err)
	}
	sort.Strings(paths)
	h := sha256.New()
	for _, rel := range paths {
		path := filepath.Join(root, filepath.FromSlash(rel))
		info, err := os.Stat(path)
		if err != nil {
			return "", err
		}
		if info.IsDir() {
			fmt.Fprintf(h, "%s\x00dir\x00", rel)
			continue
		}
		fmt.Fprintf(h, "%s\x00file\x00%03o\x00", rel, info.Mode().Perm()&0o111)
		file, err := os.Open(path)
		if err != nil {
			return "", err
		}
		_, copyErr := io.Copy(h, file)
		closeErr := file.Close()
		if copyErr != nil {
			return "", copyErr
		}
		if closeErr != nil {
			return "", closeErr
		}
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
