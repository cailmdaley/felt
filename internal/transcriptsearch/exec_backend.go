package transcriptsearch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// ExecOptions configures an ExecBackend plugin runner.
type ExecOptions struct {
	Timeout  time.Duration
	ExtraEnv map[string]string
	Options  map[string]any
	Env      *sysenv.Env
}

// ExecBackend runs an external plugin command speaking Protocol v1 on stdin/stdout:
// `<command...> search|push|scope|show`.
type ExecBackend struct {
	name     string
	command  []string
	timeout  time.Duration
	extraEnv map[string]string
	options  map[string]any
	env      *sysenv.Env
}

// NewExecBackend constructs an ExecBackend.
func NewExecBackend(name string, command []string, opts ExecOptions) *ExecBackend {
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = DefaultExecTimeout
	}
	return &ExecBackend{
		name:     name,
		command:  append([]string(nil), command...),
		timeout:  timeout,
		extraEnv: opts.ExtraEnv,
		options:  opts.Options,
		env:      opts.Env,
	}
}

func (e *ExecBackend) Name() string { return e.name }

func (e *ExecBackend) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	req.Protocol = ProtocolVersion
	req.Config = e.options
	var resp SearchResponse
	if err := e.invoke(ctx, "search", req, &resp); err != nil {
		return SearchResponse{}, err
	}
	if resp.Hits == nil {
		resp.Hits = []Hit{}
	}
	if resp.Errors == nil {
		resp.Errors = []string{}
	}
	if resp.Scope.Backend == "" {
		resp.Scope.Backend = e.name
	}
	if resp.Scope.Kind == "" {
		resp.Scope.Kind = "fleet"
	}
	if resp.Scope.Hosts == nil {
		resp.Scope.Hosts = []HostScope{}
	}
	return resp, nil
}

func (e *ExecBackend) Scope(ctx context.Context) (Scope, error) {
	req := ScopeRequest{Protocol: ProtocolVersion, Config: e.options}
	var scope Scope
	if err := e.invoke(ctx, "scope", req, &scope); err != nil {
		return Scope{}, err
	}
	if scope.Backend == "" {
		scope.Backend = e.name
	}
	if scope.Kind == "" {
		scope.Kind = "fleet"
	}
	if scope.Hosts == nil {
		scope.Hosts = []HostScope{}
	}
	return scope, nil
}

func (e *ExecBackend) Push(ctx context.Context, batch PushBatch) (PushAck, error) {
	batch.Protocol = ProtocolVersion
	batch.Config = e.options
	var ack PushAck
	if err := e.invoke(ctx, "push", batch, &ack); err != nil {
		return PushAck{}, err
	}
	if ack.Errors == nil {
		ack.Errors = []string{}
	}
	return ack, nil
}

func (e *ExecBackend) Show(ctx context.Context, req ShowRequest) (ShowResponse, error) {
	req.Protocol = ProtocolVersion
	req.Config = e.options
	var resp ShowResponse
	if err := e.invoke(ctx, "show", req, &resp); err != nil {
		return ShowResponse{}, err
	}
	if resp.Messages == nil {
		resp.Messages = []ShowMessage{}
	}
	return resp, nil
}

func (e *ExecBackend) invoke(ctx context.Context, verb string, in, out any) error {
	if len(e.command) == 0 {
		return fmt.Errorf("search backend %q: empty command", e.name)
	}
	payload, err := json.Marshal(in)
	if err != nil {
		return err
	}
	runCtx, cancel := context.WithTimeout(ctx, e.timeout)
	defer cancel()

	env := e.env
	if env == nil {
		env = sysenv.OS()
	}
	args := append(append([]string(nil), e.command[1:]...), verb)
	cmd := env.CommandContext(runCtx, e.command[0], args...)
	cmd.Stdin = bytes.NewReader(payload)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.Env = e.processEnv(env)

	if err := cmd.Run(); err != nil {
		if runCtx.Err() == context.DeadlineExceeded {
			return fmt.Errorf("search backend %q (%s) timed out after %s", e.name, verb, e.timeout)
		}
		errMsg := strings.TrimSpace(stderr.String())
		if len(errMsg) > 1000 {
			errMsg = strings.ToValidUTF8(errMsg[:1000], "") + "…"
		}
		if errMsg != "" {
			return fmt.Errorf("search backend %q (%s) failed: %s", e.name, verb, errMsg)
		}
		return fmt.Errorf("search backend %q (%s) failed: %w", e.name, verb, err)
	}
	raw := bytes.TrimSpace(stdout.Bytes())
	if len(raw) == 0 {
		return fmt.Errorf("search backend %q (%s) produced empty stdout", e.name, verb)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("search backend %q (%s) returned invalid JSON: %w", e.name, verb, err)
	}
	return nil
}

func (e *ExecBackend) processEnv(env *sysenv.Env) []string {
	base := env.Environ()
	if len(e.extraEnv) == 0 {
		return base
	}
	merged := make([]string, 0, len(base)+len(e.extraEnv))
	for _, kv := range base {
		k, _, ok := strings.Cut(kv, "=")
		if ok {
			if _, overridden := e.extraEnv[k]; overridden {
				continue
			}
		}
		merged = append(merged, kv)
	}
	for k, v := range e.extraEnv {
		merged = append(merged, k+"="+v)
	}
	return merged
}
