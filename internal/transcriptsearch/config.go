package transcriptsearch

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
)

const (
	DefaultBackendName    = "local"
	DefaultHTTPTimeout    = 30 * time.Second
	DefaultExecTimeout    = 90 * time.Second
	DefaultPushTimeout    = 120 * time.Second
	DefaultPushBatchSize  = 2000
	PluginBinaryPrefix    = "shuttle-search-"
	ConfigEnvVar          = "SHUTTLE_SEARCH_CONFIG_FILE"
	BackendOverrideEnvVar = "SHUTTLE_SEARCH_BACKEND"
	BackendsDirEnvVar     = "SHUTTLE_SEARCH_BACKENDS_DIR"
	PushStateFileEnvVar   = "SHUTTLE_TRANSCRIPT_PUSH_STATE"
)

// Config is the per-user ~/.config/shuttle/search.json document.
type Config struct {
	Version  int                      `json:"version,omitempty"`
	Backend  string                   `json:"backend,omitempty"`
	Backends map[string]BackendConfig `json:"backends,omitempty"`
	Push     *PushConfig              `json:"push,omitempty"`
	// Path is the resolved file path this config was loaded from (may not exist).
	Path string `json:"-"`
}

// BackendConfig defines one named search/push backend.
type BackendConfig struct {
	Type            string            `json:"type"` // "local", "store", "http", "exec"
	URL             string            `json:"url,omitempty"`
	Dir             string            `json:"dir,omitempty"`
	Command         []string          `json:"command,omitempty"`
	BearerTokenEnv  string            `json:"bearer_token_env,omitempty"`
	BearerTokenFile string            `json:"bearer_token_file,omitempty"`
	TailscaleSocket string            `json:"tailscale_socket,omitempty"`
	HTTPSProxy      string            `json:"https_proxy,omitempty"`
	TimeoutSeconds  int               `json:"timeout_seconds,omitempty"`
	Env             map[string]string `json:"env,omitempty"`
	Options         map[string]any    `json:"options,omitempty"`
}

// PushConfig configures incremental push from this host to a target backend.
type PushConfig struct {
	Enabled        *bool  `json:"enabled,omitempty"`
	Target         string `json:"target,omitempty"`
	BatchMessages  int    `json:"batch_messages,omitempty"`
	TimeoutSeconds int    `json:"timeout_seconds,omitempty"`
}

// PushEnabled reports whether incremental push is configured and enabled.
func (c Config) PushEnabled() bool {
	if c.Push == nil || strings.TrimSpace(c.Push.Target) == "" {
		return false
	}
	if c.Push.Enabled != nil && !*c.Push.Enabled {
		return false
	}
	return true
}

// EffectiveBackendName resolves the active backend name from explicit flag,
// environment override, config file, or default ("local").
func (c Config) EffectiveBackendName(env *sysenv.Env, flagOverride string) string {
	if v := strings.TrimSpace(flagOverride); v != "" {
		return v
	}
	if env != nil {
		if v := strings.TrimSpace(env.Getenv(BackendOverrideEnvVar)); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(c.Backend); v != "" {
		return v
	}
	return DefaultBackendName
}

// ConfigFile is $SHUTTLE_SEARCH_CONFIG_FILE, else ~/.config/shuttle/search.json.
func ConfigFile(env *sysenv.Env) (string, error) {
	return shuttle.ConfigPath(env, ConfigEnvVar, "search.json")
}

// BackendsDir is $SHUTTLE_SEARCH_BACKENDS_DIR, else ~/.config/shuttle/search-backends.
func BackendsDir(env *sysenv.Env) (string, error) {
	return shuttle.ConfigPath(env, BackendsDirEnvVar, "search-backends")
}

// PushStateFile is $SHUTTLE_TRANSCRIPT_PUSH_STATE, else $XDG_CACHE_HOME/felt/transcript-push-state.json.
func PushStateFile(env *sysenv.Env) (string, error) {
	if p := strings.TrimSpace(env.Getenv(PushStateFileEnvVar)); p != "" {
		return shuttle.ExpandUserPath(env, p)
	}
	base, err := env.CacheDir()
	if err != nil {
		return "", err
	}
	return env.Resolve(filepath.Join(base, "felt", "transcript-push-state.json")), nil
}

var (
	validBackendName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	validEnvKey      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// LoadConfig reads and validates search.json. A missing file returns the
// default local-only Config with no error; a malformed file fails with its path.
func LoadConfig(env *sysenv.Env) (Config, error) {
	path, err := ConfigFile(env)
	if err != nil {
		return Config{}, err
	}
	cfg := Config{
		Version:  ProtocolVersion,
		Backend:  DefaultBackendName,
		Backends: map[string]BackendConfig{},
		Path:     path,
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return Config{}, fmt.Errorf("reading %s: %w", path, err)
	}
	if !utf8.Valid(data) {
		return Config{}, fmt.Errorf("parsing %s: not valid UTF-8", path)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("parsing %s: %w", path, err)
	}
	cfg.Path = path
	if cfg.Version == 0 {
		cfg.Version = ProtocolVersion
	}
	if cfg.Version > ProtocolVersion {
		return Config{}, fmt.Errorf("%s: unsupported version %d (max %d)", path, cfg.Version, ProtocolVersion)
	}
	if cfg.Backends == nil {
		cfg.Backends = map[string]BackendConfig{}
	}
	if strings.TrimSpace(cfg.Backend) == "" {
		cfg.Backend = DefaultBackendName
	}
	if !validBackendName.MatchString(cfg.Backend) {
		return Config{}, fmt.Errorf("%s: invalid backend name %q", path, cfg.Backend)
	}
	for name, b := range cfg.Backends {
		if !validBackendName.MatchString(name) {
			return Config{}, fmt.Errorf("%s: invalid backend name %q", path, name)
		}
		if err := validateBackendConfig(path, name, b); err != nil {
			return Config{}, err
		}
	}
	if cfg.Push != nil {
		if cfg.Push.BatchMessages < 0 {
			return Config{}, fmt.Errorf("%s: push.batch_messages must be non-negative", path)
		}
		if cfg.Push.TimeoutSeconds < 0 {
			return Config{}, fmt.Errorf("%s: push.timeout_seconds must be non-negative", path)
		}
		if t := strings.TrimSpace(cfg.Push.Target); t != "" && !validBackendName.MatchString(t) {
			return Config{}, fmt.Errorf("%s: invalid push.target %q", path, t)
		}
	}
	return cfg, nil
}

func validateBackendConfig(path, name string, b BackendConfig) error {
	if b.TimeoutSeconds < 0 {
		return fmt.Errorf("%s: backend %q: timeout_seconds must be non-negative", path, name)
	}
	for k, v := range b.Env {
		if !validEnvKey.MatchString(k) {
			return fmt.Errorf("%s: backend %q: invalid env key %q", path, name, k)
		}
		if strings.ContainsRune(v, 0) {
			return fmt.Errorf("%s: backend %q: env %q contains NUL byte", path, name, k)
		}
	}
	switch b.Type {
	case "local":
		return nil
	case "store":
		if strings.TrimSpace(b.Dir) == "" {
			return fmt.Errorf("%s: backend %q (type store) requires \"dir\"", path, name)
		}
		return nil
	case "http":
		u := strings.TrimSpace(b.URL)
		if u == "" {
			return fmt.Errorf("%s: backend %q (type http) requires \"url\"", path, name)
		}
		if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") && !strings.HasPrefix(u, "unix://") {
			return fmt.Errorf("%s: backend %q: url %q must start with http://, https://, or unix://", path, name, u)
		}
		if b.BearerTokenEnv != "" && !validEnvKey.MatchString(b.BearerTokenEnv) {
			return fmt.Errorf("%s: backend %q: invalid bearer_token_env %q", path, name, b.BearerTokenEnv)
		}
		if strings.TrimSpace(b.TailscaleSocket) != "" || strings.TrimSpace(b.HTTPSProxy) != "" {
			if _, _, err := parseDialPair(strings.TrimSpace(b.TailscaleSocket), strings.TrimSpace(b.HTTPSProxy)); err != nil {
				return fmt.Errorf("%s: backend %q: %w", path, name, err)
			}
		}
		return nil
	case "exec":
		if len(b.Command) == 0 || strings.TrimSpace(b.Command[0]) == "" {
			return fmt.Errorf("%s: backend %q (type exec) requires non-empty \"command\"", path, name)
		}
		return nil
	default:
		return fmt.Errorf("%s: backend %q: unsupported type %q (want local, store, http, or exec)", path, name, b.Type)
	}
}

// ResolveBackend returns the named Backend, or nil with isLocal=true when the
// built-in local SQLite index should answer directly.
func ResolveBackend(env *sysenv.Env, cfg Config, name string) (backend Backend, isLocal bool, err error) {
	name = strings.TrimSpace(name)
	if name == "" {
		name = DefaultBackendName
	}
	if !validBackendName.MatchString(name) {
		return nil, false, fmt.Errorf("invalid search backend name %q", name)
	}
	bcfg, ok := cfg.Backends[name]
	if !ok {
		if name == DefaultBackendName {
			return nil, true, nil
		}
		// Auto-discover executable plugin shuttle-search-<name>.
		pluginPath, found := discoverPluginBinary(env, name)
		if !found {
			return nil, false, fmt.Errorf("unknown search backend %q: configure it in %s or install %s%s in search-backends/ or PATH", name, cfg.Path, PluginBinaryPrefix, name)
		}
		return NewExecBackend(name, []string{pluginPath}, ExecOptions{
			Timeout: DefaultExecTimeout,
			Env:     env,
		}), false, nil
	}
	return buildConfiguredBackend(env, name, bcfg)
}

func buildConfiguredBackend(env *sysenv.Env, name string, bcfg BackendConfig) (Backend, bool, error) {
	switch bcfg.Type {
	case "local":
		return nil, true, nil
	case "store":
		dir, err := shuttle.ExpandUserPath(env, bcfg.Dir)
		if err != nil {
			return nil, false, fmt.Errorf("backend %q dir: %w", name, err)
		}
		return NewShardStore(name, dir), false, nil
	case "http":
		timeout := DefaultHTTPTimeout
		if bcfg.TimeoutSeconds > 0 {
			timeout = time.Duration(bcfg.TimeoutSeconds) * time.Second
		}
		token, err := resolveBearerToken(env, bcfg.BearerTokenEnv, bcfg.BearerTokenFile)
		if err != nil {
			return nil, false, fmt.Errorf("backend %q auth: %w", name, err)
		}
		tsSock, proxyURL, err := resolveHTTPDialSettings(env, bcfg.URL, bcfg, runtime.GOOS, os.Geteuid())
		if err != nil {
			return nil, false, fmt.Errorf("backend %q dial: %w", name, err)
		}
		client, err := NewHTTPBackend(name, bcfg.URL, HTTPOptions{
			BearerToken:     token,
			Timeout:         timeout,
			TailscaleSocket: tsSock,
			HTTPSProxy:      proxyURL,
		})
		if err != nil {
			return nil, false, fmt.Errorf("backend %q: %w", name, err)
		}
		return client, false, nil
	case "exec":
		timeout := DefaultExecTimeout
		if bcfg.TimeoutSeconds > 0 {
			timeout = time.Duration(bcfg.TimeoutSeconds) * time.Second
		}
		cmd := append([]string(nil), bcfg.Command...)
		if strings.HasPrefix(cmd[0], "~/") || cmd[0] == "~" {
			expanded, err := shuttle.ExpandUserPath(env, cmd[0])
			if err != nil {
				return nil, false, fmt.Errorf("backend %q command: %w", name, err)
			}
			cmd[0] = expanded
		}
		return NewExecBackend(name, cmd, ExecOptions{
			Timeout:  timeout,
			ExtraEnv: bcfg.Env,
			Options:  bcfg.Options,
			Env:      env,
		}), false, nil
	default:
		return nil, false, fmt.Errorf("backend %q: unsupported type %q", name, bcfg.Type)
	}
}

// ResolvePushTarget resolves the Pusher configured by push.target (or an explicit
// target override). Returns (nil, "", nil) if push is not configured/enabled and
// targetOverride is empty.
func ResolvePushTarget(env *sysenv.Env, cfg Config, targetOverride string) (Pusher, string, error) {
	target := strings.TrimSpace(targetOverride)
	if target == "" {
		if !cfg.PushEnabled() {
			return nil, "", nil
		}
		target = strings.TrimSpace(cfg.Push.Target)
	}
	backend, isLocal, err := ResolveBackend(env, cfg, target)
	if err != nil {
		return nil, "", err
	}
	if isLocal {
		return nil, "", fmt.Errorf("push target %q resolves to the local index; configure a remote store, http, or exec backend", target)
	}
	pusher, ok := backend.(Pusher)
	if !ok {
		return nil, "", fmt.Errorf("search backend %q does not support push", target)
	}
	return pusher, target, nil
}

func discoverPluginBinary(env *sysenv.Env, name string) (string, bool) {
	if env == nil {
		env = sysenv.OS()
	}
	binary := PluginBinaryPrefix + name
	if dir, err := BackendsDir(env); err == nil {
		candidate := filepath.Join(dir, binary)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate, true
		}
	}
	if p, err := env.LookPath(binary); err == nil {
		return p, true
	}
	return "", false
}

func resolveBearerToken(env *sysenv.Env, envKey, filePath string) (string, error) {
	if envKey != "" {
		if v := strings.TrimSpace(env.Getenv(envKey)); v != "" {
			return v, nil
		}
	}
	if strings.TrimSpace(filePath) != "" {
		p, err := shuttle.ExpandUserPath(env, filePath)
		if err != nil {
			return "", err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return "", fmt.Errorf("reading bearer_token_file %s: %w", p, err)
		}
		if v := strings.TrimSpace(string(data)); v != "" {
			return v, nil
		}
	}
	return "", nil
}
