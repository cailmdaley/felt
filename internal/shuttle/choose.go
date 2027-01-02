package shuttle

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/quota"
)

// Which agent runs a block that names none. A block that names an agent always
// runs it; one that does not leaves the choice to Shuttle, which makes it again
// at each fresh launch from what is left of the subscriptions, and records it
// as `runtime.agent` so a crashed session resumes in the harness it ran in.

// setAuto records the agents Shuttle chooses among. A name the registry lacks
// is a warning: a host may restrict its registry to what it has installed.
func (r *AgentRegistry) setAuto(auto autoAgents) {
	known := func(name string) bool {
		if _, ok := r.Find(name); ok {
			return true
		}
		r.warnings = append(r.warnings, fmt.Sprintf("auto names unknown agent %q", name))
		return false
	}
	for _, name := range auto.Agents {
		if known(name) {
			r.auto.Agents = append(r.auto.Agents, name)
		}
	}
	if auto.Talk != "" && known(auto.Talk) {
		r.auto.Talk = auto.Talk
	}
	for _, name := range r.autoNames() {
		for i := range r.agents {
			if strings.EqualFold(r.agents[i].ID, name) {
				r.agents[i].Auto = true
			}
		}
	}
}

// autoNames are the agents Shuttle may choose, the talking one last.
func (r *AgentRegistry) autoNames() []string {
	names := slices.Clone(r.auto.Agents)
	if r.auto.Talk != "" && !slices.Contains(names, r.auto.Talk) {
		names = append(names, r.auto.Talk)
	}
	return names
}

// Chooses reports whether Shuttle picks b's agent at each fresh launch.
// Swarm constitutions pin to Antigravity rather than rotating across families.
func (r *AgentRegistry) Chooses(b *Block) bool {
	return b.Agent == "" && !b.Swarm && len(r.autoNames()) > 0
}

// DefaultSwarmAgent returns the preferred Antigravity agent for native /swarm
// launches ("agy-neon" when registered, else the first Antigravity agent).
func (r *AgentRegistry) DefaultSwarmAgent() string {
	if rec, ok := r.Find("agy-neon"); ok && rec.CLI == "antigravity" {
		return rec.ID
	}
	return r.AgentOf("antigravity")
}

// DefaultSwarmEffort returns "xhigh" when name supports it, else its highest
// allowed effort level, or "" when the agent has no effort axis.
func (r *AgentRegistry) DefaultSwarmEffort(name string) string {
	rec, _, err := r.Resolve(name, Axes{})
	if err != nil || len(rec.EffortLevels) == 0 {
		return ""
	}
	if slices.Contains(rec.EffortLevels, "xhigh") {
		return "xhigh"
	}
	return rec.EffortLevels[len(rec.EffortLevels)-1]
}

// ResolveBlockAgent is the agent b runs and its effective axes: the one it
// names, else the Antigravity swarm default when b.Swarm is set, else the one
// it last ran, else the first Shuttle could choose. The axes of a block that
// names none must suit at least one of those.
func (r *AgentRegistry) ResolveBlockAgent(b *Block) (AgentRecord, Axes, error) {
	if b.Agent != "" {
		return r.Resolve(b.Agent, b.Axes())
	}
	if b.Swarm {
		name := r.DefaultSwarmAgent()
		if name == "" {
			return AgentRecord{}, Axes{}, fmt.Errorf("swarm mode requires an antigravity agent, and the registry defines none")
		}
		axes := b.Axes()
		if axes.Effort == "" {
			axes.Effort = r.DefaultSwarmEffort(name)
		}
		return r.Resolve(name, axes)
	}
	var names []string
	if _, ok := r.Find(b.Ran); ok && b.Ran != "" {
		names = append(names, b.Ran)
	}
	def, err := r.Default()
	if err != nil {
		return AgentRecord{}, Axes{}, err
	}
	allowed := r.autoOr([]string{def.ID})
	if err := r.effortKnown(b.Effort, allowed); err != nil {
		return AgentRecord{}, Axes{}, err
	}
	for _, name := range append(names, allowed...) {
		if rec, axes, err := r.resolveFitted(name, b.Axes()); err == nil {
			return rec, axes, nil
		}
	}
	return r.Resolve(def.ID, b.Axes())
}

// effortKnown refuses an effort none of names accepts.
func (r *AgentRegistry) effortKnown(effort string, names []string) error {
	if effort == "" {
		return nil
	}
	for _, name := range names {
		if _, _, err := r.Resolve(name, Axes{Effort: effort}); err == nil {
			return nil
		}
	}
	return fmt.Errorf("effort %q not allowed for any agent Shuttle may choose (%s)", effort, strings.Join(names, ", "))
}

// effortOrder ranks the harnesses' effort words, lowest first.
var effortOrder = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}

// resolveFitted resolves name with axes set for no particular agent: an effort
// it lacks becomes its nearest lower level, else its lowest. A switch it lacks
// is still an error.
func (r *AgentRegistry) resolveFitted(name string, axes Axes) (AgentRecord, Axes, error) {
	base, _, err := r.Resolve(name, Axes{})
	if err != nil {
		return AgentRecord{}, Axes{}, err
	}
	if axes.Effort != "" && !slices.Contains(base.EffortLevels, axes.Effort) {
		want, fitted := slices.Index(effortOrder, axes.Effort), ""
		for _, level := range base.EffortLevels {
			if fitted == "" || slices.Index(effortOrder, level) <= want {
				fitted = level
			}
		}
		axes.Effort = fitted
	}
	return r.Resolve(name, axes)
}

// A Launch is what Shuttle knows about a fresh launch whose agent it chooses.
type Launch struct {
	// Axes are the ones the block sets.
	Axes Axes
	// After is the agent that ran before, whose work the launch takes over. The
	// other family is preferred, for a second mind on the same work.
	After string
	// Avoid is an agent that just failed to begin; it comes last.
	Avoid string
	// Talk is true for a session the human talks to.
	Talk bool
}

// family is who made the model name runs, whichever harness and subscription
// carry it. An unknown agent is a family of its own.
func (r *AgentRegistry) family(name string) string {
	rec, _, err := r.Resolve(name, Axes{})
	if err != nil {
		return name
	}
	switch model := strings.ToLower(rec.Model); {
	case rec.CLI == "claude" || strings.Contains(model, "claude"):
		return "claude"
	case strings.HasPrefix(model, "gemini"):
		return "gemini"
	}
	return rec.CLI + "/" + rec.Provider
}

// favor is how strongly a preference outweighs headroom: the preferred agent
// runs unless its subscription is at less than half the other's pace.
const favor = 2

// Choice is Shuttle's ranking for one launch.
type Choice struct {
	// Agents are resolved for launch, best first. The later ones stand by for a
	// harness that cannot start.
	Agents []*ResolvedAgent `json:"agents"`
	// Why gives each agent's standing, for the log.
	Why string `json:"why"`
}

// Choose ranks the agents Shuttle may run for l by what report says is left of
// each subscription. A nil or partial report never fails the choice.
func (r *AgentRegistry) Choose(l Launch, report *quota.Report, now time.Time) (*Choice, error) {
	names := slices.Clone(r.auto.Agents)
	if len(names) == 0 {
		def, err := r.Default()
		if err != nil {
			return nil, err
		}
		names = []string{def.ID}
	}
	headroom := func(name string) quota.Headroom {
		rec, _, err := r.Resolve(name, Axes{})
		if err != nil {
			return quota.Headroom{Pace: 1}
		}
		return report.Headroom(rec.CLI, rec.Provider, rec.Model, now)
	}
	talk := ""
	if l.Talk && r.auto.Talk != "" {
		talk = r.auto.Talk
		// First, so that it leads where the weights tie.
		names = append([]string{talk}, slices.DeleteFunc(names, func(name string) bool { return name == talk })...)
	}
	if err := r.effortKnown(l.Axes.Effort, r.autoOr(names)); err != nil {
		return nil, err
	}

	type candidate struct {
		agent  *ResolvedAgent
		left   quota.Headroom
		weight float64
	}
	weigh := func(name string) float64 {
		weight := headroom(name).Pace
		if l.After != "" && r.family(name) != r.family(l.After) || l.After == "" && name == talk {
			weight *= favor
		}
		return weight
	}
	var ranked []candidate
	var refused error
	for _, name := range names {
		rec, axes, err := r.resolveFitted(name, l.Axes)
		if err != nil {
			refused = cmp.Or(refused, err)
			continue
		}
		c := candidate{agent: r.NewResolvedAgent(rec, axes), left: headroom(name), weight: weigh(name)}
		c.agent.Chosen = true
		if talk != "" && r.family(name) == r.family(talk) {
			// The talking agent is how its family runs; the others stand by.
			c.weight = min(c.weight, weigh(talk))
		}
		ranked = append(ranked, c)
	}
	if len(ranked) == 0 {
		return nil, refused
	}
	last := func(c candidate) int {
		switch {
		case strings.EqualFold(c.agent.ID, l.Avoid):
			return 2
		case c.left.UsedUp:
			return 1
		}
		return 0
	}
	slices.SortStableFunc(ranked, func(a, b candidate) int {
		return cmp.Or(cmp.Compare(last(a), last(b)), cmp.Compare(b.weight, a.weight))
	})

	choice := &Choice{}
	var why []string
	for _, c := range ranked {
		choice.Agents = append(choice.Agents, c.agent)
		standing := fmt.Sprintf("%s at %.2f of an even pace", c.agent.ID, c.left.Pace)
		if c.left.UsedUp {
			standing = c.agent.ID + " used up"
		}
		why = append(why, standing)
	}
	choice.Why = strings.Join(why, ", ")
	return choice, nil
}

// autoOr is every agent Shuttle may choose, or names when none is listed.
func (r *AgentRegistry) autoOr(names []string) []string {
	if auto := r.autoNames(); len(auto) > 0 {
		return auto
	}
	return names
}

// AgentOf is the agent a live session of harness counts as when its block names
// none: the first Shuttle could have chosen on that harness, else the first
// base agent on it, else "".
func (r *AgentRegistry) AgentOf(harness string) string {
	for _, name := range append(r.autoNames(), r.IDs()...) {
		if rec, ok := r.Find(name); ok && rec.CLI == harness {
			return rec.ID
		}
	}
	return ""
}
