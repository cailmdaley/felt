package shuttle

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// AgentRecord holds the configuration for one agent harness.
//
// An agent is either a *base* agent (carries cli/wrapper/model and the axis
// constraint metadata) or an *alias* record (carries AliasOf and optional Axes
// and Env overlays). An alias resolves to its base agent's harness configuration.
type AgentRecord struct {
	ID                    string   `json:"id"`
	CLI                   string   `json:"cli,omitempty"`
	Wrapper               string   `json:"wrapper,omitempty"`
	Provider              string   `json:"provider,omitempty"`
	Model                 string   `json:"model,omitempty"`
	ExtraFlags            string   `json:"extra_flags,omitempty"`
	DeveloperInstructions string   `json:"developer_instructions,omitempty"`
	Env                   AgentEnv `json:"env,omitempty"`
	RequiresModel         bool     `json:"requires_model,omitempty"`
	// Axis constraint metadata (base agents only). EffortLevels is the literal
	// set of effort tokens this harness/model accepts — rendered through to the
	// CLI verbatim, so each harness/model's native vocabulary lives here (Claude:
	// …xhigh,max; Codex varies through max/ultra; Copilot Sonnet caps at high). Empty =
	// effort axis unsupported. DefaultEffort is applied when a fiber omits
	// effort (preserves the pi `:level` suffix behaviour). ChromeCapable gates
	// the chrome axis.
	EffortLevels  []string `json:"effort_levels,omitempty"`
	DefaultEffort string   `json:"default_effort,omitempty"`
	ChromeCapable bool     `json:"chrome_capable,omitempty"`
	CostClass     string   `json:"cost_class,omitempty"`
	// LeadOnly marks an agent that holds judgment at the top of a family: a
	// thread cut under it without --agent runs on ThreadAgent, or on the
	// registry's default when ThreadAgent is empty. Set on a base agent, it
	// covers that agent's aliases too.
	LeadOnly    bool   `json:"lead_only,omitempty"`
	ThreadAgent string `json:"thread_agent,omitempty"`
	// Alias record fields. AliasOf names the base agent; Axes is the overlay
	// applied on resolution.
	AliasOf string   `json:"alias_of,omitempty"`
	Axes    *Axes    `json:"axes,omitempty"`
	Aliases []string `json:"aliases"`
	Default bool     `json:"default"`
	// Source is provenance, set by the loader and never read from JSON (a user
	// file that carries one has it stripped): "builtin" for a record from the
	// embedded set, "user" for one from the user registry. Emitted by
	// `shuttle agents [--json]` so "did my file load?" is one command.
	// Deliberately absent from ResolvedAgent — dispatch does not care where a
	// record came from.
	Source string `json:"source,omitempty"`
	// DefaultEffortSource is "override" when DefaultEffort comes from the user
	// file's `overrides` block rather than the record itself; empty otherwise.
	// Loader-assigned provenance, like Source.
	DefaultEffortSource string `json:"default_effort_source,omitempty"`
}

// AgentEnv contains worker process environment overrides.
type AgentEnv map[string]string

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// UnmarshalJSON validates names and string values before a registry is loaded.
func (e *AgentEnv) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("env must be a string-to-string map: %w", err)
	}
	if raw == nil {
		return fmt.Errorf("env must be a string-to-string map")
	}
	values := make(AgentEnv, len(raw))
	for key, value := range raw {
		if !envName.MatchString(key) {
			return fmt.Errorf("invalid env variable name %q", key)
		}
		var text string
		if string(value) == "null" {
			return fmt.Errorf("env variable %q must be a string", key)
		}
		if err := json.Unmarshal(value, &text); err != nil {
			return fmt.Errorf("env variable %q must be a string: %w", key, err)
		}
		if strings.ContainsRune(text, '\x00') {
			return fmt.Errorf("env variable %q contains NUL", key)
		}
		values[key] = text
	}
	*e = values
	return nil
}

// Axes carries the orthogonal per-fiber dispatch axes beyond base agent: effort
// (a token from the base agent's EffortLevels), and three the claude harness
// alone has: chrome, ultracode (Claude Code's standing opt-in to multi-agent
// workflows, which holds beside any effort) and headless (`-p` print mode). Used both as an
// alias record's overlay and as the resolved effective axes. Headless has no
// shuttle:-block field — a fiber opts into print mode by naming a `*-headless`
// alias agent, so it only ever arrives via the overlay.
type Axes struct {
	Effort    string `json:"effort,omitempty"`
	Chrome    bool   `json:"chrome,omitempty"`
	Ultracode bool   `json:"ultracode,omitempty"`
	Headless  bool   `json:"headless,omitempty"`
}

// IsAlias reports whether this record is an alias (resolves to another agent).
func (a AgentRecord) IsAlias() bool { return a.AliasOf != "" }

// AgentRegistry is the loaded registry of agents: the embedded built-in layer
// with the user layer (if any) folded on top. userPath/builtinsMode/
// builtinCount describe how it was assembled — `shuttle agents` reports
// them so a misplaced config file is a one-command diagnosis.
type AgentRegistry struct {
	agents       []AgentRecord
	userPath     string
	builtinsMode string
	builtinCount int
	warnings     []string
	// env locates the model catalogs a bare model family resolves against;
	// nil for the built-in layer alone, which resolves no family.
	env *sysenv.Env
}

// LoadAgentRegistry returns the effective agent registry: the built-ins
// embedded at compile time, with the user registry ($SHUTTLE_AGENTS_FILE, else
// ~/.config/shuttle/agents.json) folded on top. A missing user file is normal — the
// built-ins stand alone. A present but unreadable or malformed one is fatal, and
// the error names the path: a typo must not look like "my agents vanished".
//
// The registry keeps env: resolving an agent reads the host CLIs' model
// catalogs through it (see resolveModelFamily).
func LoadAgentRegistry(env *sysenv.Env) (*AgentRegistry, error) {
	builtins, err := LoadBuiltinAgentRegistry()
	if err != nil {
		return nil, err
	}
	reg, err := layerUserAgents(env, builtins)
	if err != nil {
		return nil, err
	}
	reg.env = env
	return reg, nil
}

// LoadBuiltinAgentRegistry returns only the embedded built-in registry, with no
// filesystem access: a bare model family passes through unresolved. Tests and
// the `agents init` seed use it to stay hermetic.
func LoadBuiltinAgentRegistry() (*AgentRegistry, error) {
	agents, err := parseAgentRecords(embeddedAgentJSON, "the embedded agents.builtin.json")
	if err != nil {
		return nil, err
	}
	for i := range agents {
		agents[i].Source = SourceBuiltin
	}
	return &AgentRegistry{agents: agents, builtinsMode: BuiltinsMerge, builtinCount: len(agents)}, nil
}

// Warnings returns the non-fatal problems found while loading (duplicate
// defaults, dangling aliases, unknown fields). They are for a person reading a
// terminal: `shuttle agents` prints them in table mode only, because the
// daemon shells the --json form with stderr folded into stdout.
func (r *AgentRegistry) Warnings() []string { return r.warnings }

// UserPath is the user registry path that was folded in, or "" when none was
// found. UserAgentsPath() reports where one would have been read from.
func (r *AgentRegistry) UserPath() string { return r.userPath }

// BuiltinsMode is the user file's `builtins` setting ("merge" or "restrict").
// "merge" when there is no user file.
func (r *AgentRegistry) BuiltinsMode() string { return r.builtinsMode }

// BuiltinCount is the size of the built-in layer before the fold.
func (r *AgentRegistry) BuiltinCount() int { return r.builtinCount }

// NotAnAgent is the refusal for a name that is neither an agent id nor an
// alias in r, or nil when r knows it. Every write naming an agent, and the
// status that flags a block, says it this way.
func (r *AgentRegistry) NotAnAgent(name string) error {
	if _, ok := r.Find(name); ok {
		return nil
	}
	return fmt.Errorf("%s is not an agent; `shuttle agents` lists them", name)
}

// Find returns the agent with the given ID or alias.
func (r *AgentRegistry) Find(nameOrAlias string) (AgentRecord, bool) {
	lower := strings.ToLower(nameOrAlias)
	// Exact ID match first.
	for _, a := range r.agents {
		if strings.ToLower(a.ID) == lower {
			return a, true
		}
	}
	// Alias match.
	for _, a := range r.agents {
		for _, alias := range a.Aliases {
			if strings.ToLower(alias) == lower {
				return a, true
			}
		}
	}
	return AgentRecord{}, false
}

// Resolve expands a fiber's agent name + block-declared axes into the base
// agent and the effective axes, validating against the base agent's
// constraints. declared holds the axes the shuttle: block sets, zero where it
// sets none; an alias record's Axes are overlaid beneath them (block wins). Returns a descriptive error when the name is unknown, an alias dangles,
// or an axis violates a constraint.
func (r *AgentRegistry) Resolve(name string, declared Axes) (AgentRecord, Axes, error) {
	rec, ok := r.Find(name)
	if !ok {
		return AgentRecord{}, Axes{}, r.NotAnAgent(name)
	}

	// Overlay alias axes beneath block axes (block wins).
	var overlay Axes
	if rec.IsAlias() {
		base, ok := r.Find(rec.AliasOf)
		if !ok {
			return AgentRecord{}, Axes{}, fmt.Errorf("agent %q aliases unknown base %q", rec.ID, rec.AliasOf)
		}
		if rec.Axes != nil {
			overlay = *rec.Axes
		}
		// Persist the selected alias so capture and resume can reapply all
		// overlays when resolving the recorded launch identity.
		base.ID = rec.ID
		if len(rec.Env) > 0 {
			base.Env = maps.Clone(base.Env)
			if base.Env == nil {
				base.Env = make(AgentEnv)
			}
			maps.Copy(base.Env, rec.Env)
		}
		rec = base
	}

	eff := Axes{
		Effort:    cmp.Or(declared.Effort, overlay.Effort, rec.DefaultEffort),
		Chrome:    declared.Chrome || overlay.Chrome,
		Ultracode: declared.Ultracode || overlay.Ultracode,
		// Headless rides the overlay only — there is no block field for it.
		Headless: overlay.Headless,
	}
	if err := r.validateAxes(rec, eff); err != nil {
		return AgentRecord{}, Axes{}, err
	}
	return rec, eff, nil
}

// validateAxes checks effective axes against a base agent's constraints.
func (r *AgentRegistry) validateAxes(base AgentRecord, eff Axes) error {
	if eff.Effort != "" {
		if len(base.EffortLevels) == 0 {
			return fmt.Errorf("agent %q does not support an effort axis", base.ID)
		}
		if !slices.Contains(base.EffortLevels, eff.Effort) {
			return fmt.Errorf("effort %q not allowed for agent %q (allowed: %s)", eff.Effort, base.ID, strings.Join(base.EffortLevels, ", "))
		}
	}
	if eff.Chrome && !base.ChromeCapable {
		return fmt.Errorf("chrome not supported by agent %q (claude harness only)", base.ID)
	}
	if eff.Ultracode && base.CLI != "claude" {
		return fmt.Errorf("ultracode not supported by agent %q (claude harness only); ultracode=false turns it off", base.ID)
	}
	if eff.Headless && base.CLI != "claude" {
		return fmt.Errorf("headless (-p print mode) not supported by agent %q (claude harness only)", base.ID)
	}
	return nil
}

// Records returns all agent records (for API exposure of constraint metadata).
func (r *AgentRegistry) Records() []AgentRecord { return r.agents }

// Default returns the registry's default agent, or an error if none is marked.
func (r *AgentRegistry) Default() (AgentRecord, error) {
	for _, a := range r.agents {
		if a.Default {
			return a, nil
		}
	}
	if len(r.agents) > 0 {
		return r.agents[0], nil
	}
	return AgentRecord{}, fmt.Errorf("agent registry is empty")
}

// Lead reports whether name is lead-only — set on its own record or on the base
// an alias names — and the thread_agent it hands threads to: the alias's, else
// the base's.
func (r *AgentRegistry) Lead(name string) (leadOnly bool, threadAgent string) {
	rec, ok := r.Find(name)
	if !ok {
		return false, ""
	}
	leadOnly, threadAgent = rec.LeadOnly, rec.ThreadAgent
	if rec.IsAlias() {
		if base, ok := r.Find(rec.AliasOf); ok {
			leadOnly = leadOnly || base.LeadOnly
			if threadAgent == "" {
				threadAgent = base.ThreadAgent
			}
		}
	}
	return leadOnly, threadAgent
}

// ThreadAgent is the agent a thread cut under parent defaults to. An unnamed
// parent runs the registry default, and is judged as that agent. A lead-only
// parent hands its threads to its thread_agent, else to the default agent when
// that is not lead-only, else to the first base agent that is not. Any other
// parent, known or not, passes through unchanged.
func (r *AgentRegistry) ThreadAgent(parent string) (string, error) {
	effective := parent
	if effective == "" {
		def, err := r.Default()
		if err != nil {
			return parent, nil
		}
		effective = def.ID
	}
	leadOnly, next := r.Lead(effective)
	if !leadOnly {
		return parent, nil
	}
	if next != "" {
		return next, nil
	}
	if def, err := r.Default(); err == nil {
		if lead, _ := r.Lead(def.ID); !lead {
			return def.ID, nil
		}
	}
	for _, rec := range r.agents {
		if lead, _ := r.Lead(rec.ID); !rec.IsAlias() && !lead {
			return rec.ID, nil
		}
	}
	return "", fmt.Errorf("agent %q is lead-only and no agent that is not could take its threads; set its thread_agent or pass --agent", effective)
}

// IDs returns all agent IDs in the registry.
func (r *AgentRegistry) IDs() []string {
	ids := make([]string, len(r.agents))
	for i, a := range r.agents {
		ids[i] = a.ID
	}
	return ids
}
