// Package shuttle owns the schema and behavior for the optional `shuttle:`
// facet a fiber can carry. Felt stores the facet as opaque frontmatter; Shuttle
// interprets and validates it for CLI and daemon operations.
package shuttle

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/harness"
	"github.com/robfig/cron/v3"
	"gopkg.in/yaml.v3"
)

// cronParser is the shared 5-field standard cron parser. cron.Parser is an
// immutable value built from a field bitmask, so one instance serves every call.
var cronParser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)

// ---- Types -----------------------------------------------------------------

// ThreadParent pins a thread's creation lineage independently of archive mirrors.
// Host is a routing hint; UID is the immutable recipient identity.
type ThreadParent struct {
	UID  string `json:"uid" yaml:"uid"`
	Host string `json:"host" yaml:"host"`
	Slug string `json:"slug" yaml:"slug"`
	Name string `json:"name" yaml:"name"`
	// AskedBy is the session that ran `shuttle thread`. Only that asker is
	// woken by the thread's close or ask; a thread nobody asked for publishes
	// context that wakes no one.
	AskedBy *ThreadAsker `json:"asked_by,omitempty" yaml:"asked_by,omitempty"`
}

// ThreadAsker names the session that asked for a thread, and the constitution
// that session was working when it asked. When that constitution is the
// thread's orchestrator, its current worker is woken, so a successor inherits
// what was asked for; any other asker is messaged as the session it was.
type ThreadAsker struct {
	Session string `json:"session" yaml:"session"`
	Fiber   string `json:"fiber,omitempty" yaml:"fiber,omitempty"`
}

// Block is the in-memory representation of a Shuttle facet. There is no
// enabled flag: a fiber is shuttle-managed iff it carries this block, and it
// dispatches iff its status is "active". Lifecycle is status plus tempered,
// uniform across kinds. A closed thread without a verdict is its
// orchestrator's to review unless Review marks it for the human.
type Block struct {
	ThreadParent *ThreadParent `json:"thread_parent,omitempty" yaml:"thread_parent,omitempty"`
	Kind         string        `json:"kind" yaml:"kind"`
	Host         string        `json:"host,omitempty" yaml:"host,omitempty"`
	ProjectDir   string        `json:"project_dir,omitempty" yaml:"project_dir,omitempty"`
	// Agent is the agent somebody set. Empty leaves the choice to Shuttle at
	// each fresh launch (AgentRegistry.Choose).
	Agent string `json:"agent,omitempty" yaml:"agent,omitempty"`
	// Ran is the agent of the last launch, `runtime.agent`, filled by BlockOf.
	Ran string `json:"-" yaml:"-"`
	// Surface preserves the legacy execution-surface field on stored fibers.
	// Shuttle execution always uses the host's terminal backend.
	Surface string `json:"surface,omitempty" yaml:"surface,omitempty"`
	// Orthogonal dispatch axes layered on top of Agent (the base id). Effort is
	// a token validated against the resolved base agent's allowed set; Chrome and
	// Ultracode are claude-only. All optional — omitted means the
	// harness/registry default.
	Effort    string    `json:"effort,omitempty" yaml:"effort,omitempty"`
	Chrome    bool      `json:"chrome,omitempty" yaml:"chrome,omitempty"`
	Ultracode bool      `json:"ultracode,omitempty" yaml:"ultracode,omitempty"`
	// Swarm launches the worker in Antigravity's native /swarm coordinator mode,
	// prepending `/swarm ` to the launch prompt and defaulting an unset agent
	// to agy-neon at xhigh effort.
	Swarm     bool      `json:"swarm,omitempty" yaml:"swarm,omitempty"`
	Schedule  *Schedule `json:"schedule,omitempty" yaml:"schedule,omitempty"`
	Pulse     *Pulse    `json:"pulse,omitempty" yaml:"pulse,omitempty"`
	Ask       *Ask      `json:"ask,omitempty" yaml:"ask,omitempty"`
	// Review is an orchestrator's mark sending a closed thread to the human's
	// review (`shuttle close --review`). Reopening clears it.
	Review *Review `json:"review,omitempty" yaml:"review,omitempty"`
	// Role is the constitution's role, `<office>` or `<office>/<person>`. It
	// lives in the fiber's top-level `role:`; BlockOf fills it from there (see
	// BlockOf) and SetConfig writes it back there.
	Role string `json:"role,omitempty" yaml:"role,omitempty"`
	// Channel declares the board channel a constitution speaks in: those
	// sharing a value, case aside, speak in one channel, which the board writes
	// as this value lowercased with hyphens for spaces. It is independent of
	// Role and of the fiber's place in the tree; a thread inherits its
	// ancestor's, and a constitution with none speaks in the board's catch-all.
	Channel string `json:"channel,omitempty" yaml:"channel,omitempty"`
	// Seat places a resting constitution in the board's Roles band.
	// A seat requires a role and does not change the lifecycle.
	Seat bool `json:"seat,omitempty" yaml:"seat,omitempty"`
	// BlockedOn names what a resting constitution waits for: a fiber's uid, or
	// free text. It orders nothing; its orchestrator hears when that fiber closes.
	BlockedOn string `json:"blocked_on,omitempty" yaml:"blocked_on,omitempty"`
	// Change names the change the constitution's Change page bakes. Without
	// it, the change is project_dir's checked-out branch against the remote's
	// default branch.
	Change *ChangeSpec `json:"change,omitempty" yaml:"change,omitempty"`
}

// Axes are the dispatch axes the block declares.
func (b *Block) Axes() Axes {
	return Axes{Effort: b.Effort, Chrome: b.Chrome, Ultracode: b.Ultracode}
}

// ChangeSpec names a constitution's change: the checkout holding it, the
// branch view's base, and the GitHub PRs it follows.
type ChangeSpec struct {
	// Repo is a checkout relative to project_dir; empty is project_dir itself.
	Repo string `json:"repo,omitempty" yaml:"repo,omitempty"`
	// Base is the branch view's base; empty is the remote's default branch.
	Base string `json:"base,omitempty" yaml:"base,omitempty"`
	// PRs replace the branch view; the first is the change opened by default.
	PRs []int `json:"prs,omitempty" yaml:"prs,omitempty"`
}

// Ask is a worker's outstanding question to the human.
type Ask struct {
	Text string `json:"text" yaml:"text"`
	At   string `json:"at" yaml:"at"`
}

// Review is the mark that sends a closed thread to the human: why it is
// worth their look, and when it was marked.
type Review struct {
	Note string `json:"note" yaml:"note"`
	At   string `json:"at" yaml:"at"`
}

// Schedule holds the recurrence definition for a standing constitution.
type Schedule struct {
	Expr string `json:"expr" yaml:"expr"`
	TZ   string `json:"tz" yaml:"tz"`
}

// UnmarshalYAML accepts the canonical `tz` field as well as the legacy
// `timezone` alias used by pre-CLI standing-role frontmatter. Pre-CLI blocks
// also carried `kind: cron` on the schedule itself; we silently drop it (the
// outer `kind:` field on Block carries the role kind in the new schema).
// Output always uses `tz` so the legacy alias is rewritten on the next save.
func (s *Schedule) UnmarshalYAML(value *yaml.Node) error {
	var aux struct {
		Expr     string `yaml:"expr"`
		TZ       string `yaml:"tz"`
		Timezone string `yaml:"timezone"`
		Kind     string `yaml:"kind"` // legacy: ignored
	}
	if err := value.Decode(&aux); err != nil {
		return err
	}
	s.Expr = aux.Expr
	s.TZ = aux.TZ
	if s.TZ == "" {
		s.TZ = aux.Timezone
	}
	return nil
}

// ValidKinds enumerates the allowed kind values.
//
//   - oneshot  — dispatched on the next poll whenever status is active. A
//     constitution at rest is `status: open` (in Resting when it also carries
//     `horizon: stashed`); a human or a worker's `shuttle rest` puts it there.
//   - standing — recurring; the cron `schedule` decides when the poller
//     dispatches, and a human accept re-arms it after each run.
var ValidKinds = []string{"oneshot", "standing"}

// ValidRole reports whether role is `<office>` or `<office>/<person>`, each a
// slug.
func ValidRole(role string) bool { return felt.ValidRole(role) }

// OfficeOf is a role's office, its first segment: the slug of its charter.
func OfficeOf(role string) string {
	office, _, _ := strings.Cut(role, "/")
	return office
}

// PersonOf is the person responsible under a role, its last segment.
func PersonOf(role string) string { return felt.RolePerson(role) }

// ---- Validation ------------------------------------------------------------

// ValidationError collects field-level errors.
type ValidationError struct {
	Field   string
	Message string
}

func (e ValidationError) Error() string {
	return fmt.Sprintf("%s: %s", e.Field, e.Message)
}

// ValidationErrors is a slice of validation errors.
type ValidationErrors []ValidationError

func (errs ValidationErrors) Error() string {
	msgs := make([]string, len(errs))
	for i, e := range errs {
		msgs[i] = e.Error()
	}
	return strings.Join(msgs, "\n")
}

// Validate checks a Block for correctness. Returns nil when valid.
// Accepts an Agents registry for agent-name validation; may be nil to skip.
func Validate(b *Block, agents *AgentRegistry) ValidationErrors {
	var errs ValidationErrors
	add := func(field, msg string) {
		errs = append(errs, ValidationError{Field: field, Message: msg})
	}

	if b.Ask != nil {
		if strings.TrimSpace(b.Ask.Text) == "" || strings.ContainsAny(b.Ask.Text, "\r\n") {
			add("ask.text", "must be a non-empty single line")
		}
		if _, err := time.Parse(time.RFC3339Nano, b.Ask.At); err != nil {
			add("ask.at", "must be an RFC3339 timestamp")
		}
	}

	if b.Review != nil {
		if strings.TrimSpace(b.Review.Note) == "" {
			add("review.note", "must be non-empty")
		}
		if _, err := time.Parse(time.RFC3339Nano, b.Review.At); err != nil {
			add("review.at", "must be an RFC3339 timestamp")
		}
	}

	if strings.ContainsAny(b.BlockedOn, "\r\n") {
		add("blocked_on", "must be a single line")
	}

	if !slices.Contains(ValidKinds, b.Kind) {
		add("kind", fmt.Sprintf("must be one of %v, got %q", ValidKinds, b.Kind))
	}

	if agents != nil && (b.Agent != "" || b.Axes() != Axes{}) {
		// Resolve the agent together with the block's axes, surfacing
		// unknown-agent, dangling-alias, and axis-constraint violations in one shot.
		if _, _, err := agents.ResolveBlockAgent(b); err != nil {
			add("agent", err.Error())
		}
	}

	if b.Swarm && agents != nil {
		rec, _, err := agents.ResolveBlockAgent(b)
		if err != nil {
			if b.Agent == "" && b.Axes() == (Axes{}) {
				add("swarm", err.Error())
			}
		} else if rec.CLI != "antigravity" {
			add("swarm", fmt.Sprintf("requires an antigravity agent (e.g. agy-neon), got %q (%s)", rec.ID, rec.CLI))
		}
	}

	if b.Role != "" && !ValidRole(b.Role) {
		add("role", fmt.Sprintf("must be <office> or <office>/<person>, each a slug, got %q", b.Role))
	}
	if b.Seat && b.Role == "" {
		add("seat", "requires a role")
	}

	if c := b.Change; c != nil {
		if c.Repo != "" && !filepath.IsLocal(c.Repo) {
			add("change.repo", fmt.Sprintf("must be a path inside project_dir, got %q", c.Repo))
		}
		for i, pr := range c.PRs {
			if pr < 1 {
				add(fmt.Sprintf("change.prs[%d]", i), fmt.Sprintf("must be a positive PR number, got %d", pr))
			}
		}
	}

	if b.Kind == "standing" {
		if b.Pulse != nil {
			add("pulse", "only valid for kind=oneshot")
		}
		if b.Schedule == nil {
			add("schedule", "required for kind=standing")
		} else {
			if _, err := cronParser.Parse(b.Schedule.Expr); err != nil {
				add("schedule.expr", fmt.Sprintf("invalid cron expression %q: %v", b.Schedule.Expr, err))
			}
			if b.Schedule.TZ == "" {
				add("schedule.tz", "required")
			} else if _, err := time.LoadLocation(b.Schedule.TZ); err != nil {
				add("schedule.tz", fmt.Sprintf("unknown timezone %q: %v", b.Schedule.TZ, err))
			}
		}
	}
	if b.Pulse != nil {
		for _, e := range validatePulse(b.Pulse) {
			add(e.Field, e.Message)
		}
		if agents != nil {
			rec, _, err := agents.ResolveBlockAgent(b)
			if f, known := harness.Lookup(rec.CLI); err == nil && known && !f.IdleSignal {
				add("pulse", "requires an agent whose harness reports idle (idle-only wake support)")
			}
		}
	}

	return errs
}

func validatePulse(p *Pulse) ValidationErrors {
	var errs ValidationErrors
	add := func(field, message string) { errs = append(errs, ValidationError{Field: field, Message: message}) }
	if _, err := p.Interval(); err != nil {
		add("pulse.every", err.Error())
	}
	if w := p.Window; w != nil {
		if !clockPattern.MatchString(w.Start) || !clockPattern.MatchString(w.End) {
			add("pulse.window", "start and end must use HH:MM")
		} else if w.Start == w.End {
			add("pulse.window", "start and end must differ")
		}
		if _, err := time.LoadLocation(w.TZ); w.TZ == "" || w.TZ == "Local" || err != nil {
			add("pulse.window.tz", fmt.Sprintf("must name an IANA timezone, got %q", w.TZ))
		}
	}
	return errs
}

// NextOccurrence returns the next scheduled time after `after`, using the
// cron expression and IANA timezone from the schedule.
func NextOccurrence(s *Schedule, after time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(s.TZ)
	if err != nil {
		return time.Time{}, fmt.Errorf("loading timezone %q: %w", s.TZ, err)
	}

	sched, err := cronParser.Parse(s.Expr)
	if err != nil {
		return time.Time{}, fmt.Errorf("parsing cron %q: %w", s.Expr, err)
	}

	// cron library works in the location of the time passed to Next().
	// Convert after to the target timezone so the schedule fires at local wall time.
	localAfter := after.In(loc)
	next := sched.Next(localAfter)
	return next, nil
}

// PrevOccurrence returns the most recent scheduled time at or before `before`,
// using the cron expression and IANA timezone from the schedule. It is the
// backward complement to NextOccurrence — robfig/cron exposes only forward
// Next — and exists for the daemon's catch-up dispatch decision: "did a tick
// fire since the role was last serviced?" reduces to "is PrevOccurrence(now)
// strictly after last_serviced?", a pure timestamp comparison the daemon makes
// from felt's resolved JSON without re-parsing cron.
//
// Walks forward with Next from the start of a window that doubles, up to 366
// days, until one holds an occurrence, so a rare schedule costs a few steps.
// Returns an error if no occurrence is found within that year (an
// effectively-impossible schedule, e.g. one whose next real fire is years out);
// callers emitting prev_due treat that as "omit prev_due", not a hard failure.
func PrevOccurrence(s *Schedule, before time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(s.TZ)
	if err != nil {
		return time.Time{}, fmt.Errorf("loading timezone %q: %w", s.TZ, err)
	}

	sched, err := cronParser.Parse(s.Expr)
	if err != nil {
		return time.Time{}, fmt.Errorf("parsing cron %q: %w", s.Expr, err)
	}

	// Work in loc to mirror NextOccurrence.
	const year = 366 * 24 * time.Hour
	end := before.In(loc)
	for window := time.Hour; ; window = min(2*window, year) {
		var last time.Time
		for next := sched.Next(end.Add(-window)); !next.IsZero() && !next.After(end); next = sched.Next(next) {
			last = next
		}
		if !last.IsZero() {
			return last, nil
		}
		if window == year {
			break
		}
	}

	return time.Time{}, fmt.Errorf("no occurrence of %q within one year before %v", s.Expr, before)
}
