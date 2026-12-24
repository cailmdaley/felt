package shuttlecli

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
)

const autoRegistry = `{"version":1,"auto":{"agents":["claude-opus","agy-neon"],"talk":"pi-neon"},"agents":[
  {"id":"claude-opus","cli":"claude","model":"opus","effort_levels":["low","medium","high","xhigh","max"],"default_effort":"medium","chrome_capable":true,"default":true},
  {"id":"agy-neon","cli":"antigravity","model":"gemini-4-neon","effort_levels":["low","medium","high","xhigh"],"default_effort":"medium"},
  {"id":"pi-neon","cli":"pi","provider":"google-ai-ultra","model":"gemini-4-neon","effort_levels":["low","medium","high","xhigh"],"default_effort":"high"}
]}`

// quotaReading is a `shuttle quota --json` report: the share of the week left
// to each subscription, and the hours to its reset.
func quotaReading(claudeLeft, claudeHours, neonLeft, neonHours, neonFiveHour float64) string {
	at := func(hours float64) string {
		return time.Now().UTC().Add(time.Duration(hours * float64(time.Hour))).Format(time.RFC3339)
	}
	return fmt.Sprintf(`{"claude":{"windows":[{"id":"seven_day","window":"weekly","remaining_percent":%f,"resets_at":%q},
	  {"id":"weekly_scoped_fable","window":"weekly","remaining_percent":0,"resets_at":%q,"scope":"fable"}]},
	  "antigravity":{"groups":[{"key":"gemini","windows":[{"window":"weekly","remaining_percent":%f,"resets_at":%q},
	  {"window":"5h","remaining_percent":%f,"resets_at":%q}]}]}}`,
		claudeLeft, at(claudeHours), at(claudeHours), neonLeft, at(neonHours), neonFiveHour, at(2))
}

func choose(t *testing.T, env *sysenv.Env, args ...string) []*shuttle.ResolvedAgent {
	t.Helper()
	stdout, stderr, err := runAgents(t, env, append([]string{"agents", "choose", "--json"}, args...)...)
	if err != nil {
		t.Fatalf("choose %v: %v %s", args, err, stderr)
	}
	var choice shuttle.Choice
	if err := json.Unmarshal([]byte(stdout), &choice); err != nil {
		t.Fatal(err)
	}
	return choice.Agents
}

func TestChooseSpendsWhatIsLeft(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	userRegistry(t, env, autoRegistry)
	for _, tc := range []struct {
		name, reading string
		args          []string
		want          string
	}{
		{"more left on Claude", quotaReading(80, 84, 40, 84, 100), nil, "claude-opus agy-neon"},
		{"less left, but it resets tonight", quotaReading(60, 120, 30, 10, 100), nil, "agy-neon claude-opus"},
		{"nothing readable", `{}`, nil, "claude-opus agy-neon"},
		{"a report of another shape", `{"claude":{"windows":"none"},"antigravity":{"groups":[{"key":"gemini","windows":[{"window":"weekly","remaining_percent":1}]}]}}`, nil, "claude-opus agy-neon"},
		{"the week is used up", quotaReading(3, 2, 10, 160, 100), nil, "agy-neon claude-opus"},
		{"the five hours are used up", quotaReading(20, 160, 90, 20, 1), nil, "claude-opus agy-neon"},
		{"a window that has reset since", quotaReading(50, 84, 0, -1, 100), nil, "claude-opus agy-neon"},
		{"handoff from Claude", quotaReading(60, 84, 40, 84, 100), []string{"--after", "claude-opus"}, "agy-neon claude-opus"},
		{"handoff from Neon in Pi", quotaReading(40, 84, 60, 84, 100), []string{"--after", "pi-neon"}, "claude-opus agy-neon"},
		{"handoff to a clearly scarcer one", quotaReading(80, 84, 30, 84, 100), []string{"--after", "claude-opus"}, "claude-opus agy-neon"},
		{"handoff to a used-up one", quotaReading(10, 160, 4, 20, 100), []string{"--after", "claude-opus"}, "claude-opus agy-neon"},
		{"talking", quotaReading(60, 84, 40, 84, 100), []string{"--talk"}, "pi-neon claude-opus agy-neon"},
		{"talking, Antigravity used up", quotaReading(60, 84, 0, 84, 100), []string{"--talk"}, "pi-neon claude-opus agy-neon"},
		{"talking, Claude about to reset", quotaReading(60, 20, 90, 20, 100), []string{"--talk"}, "claude-opus pi-neon agy-neon"},
		{"talking, Neon in Pi did not begin", quotaReading(40, 84, 60, 84, 100), []string{"--talk", "--avoid", "pi-neon"}, "agy-neon claude-opus pi-neon"},
		{"talked to, handed off by Neon", quotaReading(50, 84, 50, 84, 100), []string{"--talk", "--after", "pi-neon"}, "claude-opus pi-neon agy-neon"},
		{"talked to, handed off by Claude", quotaReading(50, 84, 50, 84, 100), []string{"--talk", "--after", "claude-opus"}, "pi-neon agy-neon claude-opus"},
		{"one that did not begin", quotaReading(10, 160, 90, 20, 100), []string{"--avoid", "agy-neon"}, "claude-opus agy-neon"},
		{"a switch only Claude has", quotaReading(10, 160, 90, 20, 100), []string{"--chrome"}, "claude-opus"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got []string
			for _, agent := range choose(t, env, append(tc.args, "--reading", tc.reading)...) {
				got = append(got, agent.ID)
			}
			if strings.Join(got, " ") != tc.want {
				t.Fatalf("ranked %v, want %s", got, tc.want)
			}
		})
	}
}

// Whatever the reading, the ranking holds every candidate once, a used-up
// subscription never leads one that is not, and a set effort is kept.
func TestChooseHoldsForAnyReading(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	userRegistry(t, env, autoRegistry)
	seed := rand.Uint64()
	t.Logf("seed %d", seed)
	rng := rand.New(rand.NewPCG(seed, 0))
	for range 150 {
		claude, neon, five := rng.Float64()*100, rng.Float64()*100, rng.Float64()*100
		effort := []string{"low", "medium", "high", "xhigh", "max"}[rng.IntN(5)]
		args := []string{"--effort", effort, "--reading", quotaReading(claude, 1+rng.Float64()*166, neon, 1+rng.Float64()*166, five)}
		if rng.IntN(2) == 0 {
			args = append(args, "--after", []string{"claude-opus", "agy-neon", "pi-neon", "gone"}[rng.IntN(4)])
		}
		want := []string{"agy-neon", "claude-opus"}
		if rng.IntN(2) == 0 {
			args, want = append(args, "--talk"), append(want, "pi-neon")
		}
		agents := choose(t, env, args...)
		var got []string
		for _, a := range agents {
			got = append(got, a.ID)
		}
		if slices.Sort(got); !slices.Equal(got, want) {
			t.Fatalf("%v: ranked %v", args, agents)
		}
		usedUp := func(a *shuttle.ResolvedAgent) bool {
			switch a.CLI {
			case "claude":
				return claude <= 5
			case "antigravity":
				return min(neon, five) <= 5
			}
			return false
		}
		if usedUp(agents[0]) && !usedUp(agents[1]) {
			t.Fatalf("%v: %s leads and is used up", args, agents[0].ID)
		}
		for _, a := range agents {
			level := effort
			if effort == "max" && a.CLI != "claude" {
				level = "xhigh"
			}
			if a.Effort != level {
				t.Fatalf("%s runs at %q, want %q", a.ID, a.Effort, level)
			}
		}
	}
}

// Without an auto entry a block that names no agent runs the default one.
func TestChooseWithoutAutoIsTheDefault(t *testing.T) {
	t.Parallel()
	agents := choose(t, testEnv(t), "--talk", "--after", "claude-opus", "--reading", `{}`)
	if len(agents) != 1 || agents[0].ID != "claude-opus" {
		t.Fatalf("ranked %v", agents)
	}
}

// A block nobody set an agent on reads as the agent it last ran, so a crash
// resumes in that harness; setting one ends the choice, and clearing it hands
// the choice back without losing what ran.
func TestAnUnsetAgentReadsAsTheOneThatRan(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	userRegistry(t, env, autoRegistry)
	env.Set("SHUTTLE_HOST", "testhost")
	dir, storage := newStore(t)
	block := oneshot()
	block["agent"], block["effort"] = "agy-neon", "high"
	block["host"] = "testhost"
	seedShuttleRole(t, storage, "work", felt.StatusActive, block, nil)

	resolved := func() (agent string, chosen bool, effort string) {
		stdout, _, err := executeIn(t, env, dir, "show", "work", "--json")
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Shuttle struct {
				Resolved struct{ Agent shuttle.ResolvedAgent }
			}
		}
		if err := json.Unmarshal([]byte(stdout), &doc); err != nil {
			t.Fatal(err)
		}
		a := doc.Shuttle.Resolved.Agent
		return a.ID, a.Chosen, a.Effort
	}
	run := func(args ...string) {
		t.Helper()
		if _, stderr, err := executeIn(t, env, dir, args...); err != nil {
			t.Fatalf("%v: %v %s", args, err, stderr)
		}
	}
	if id, chosen, _ := resolved(); id != "agy-neon" || chosen {
		t.Fatalf("set: %s chosen=%v", id, chosen)
	}
	run("set", "work", "agent=", "--local")
	b, _, _ := shuttle.BlockOf(mustRead(t, storage, "work"))
	if id, chosen, effort := resolved(); b.Agent != "" || id != "agy-neon" || !chosen || effort != "high" {
		t.Fatalf("cleared: block %q, %s chosen=%v effort=%s", b.Agent, id, chosen, effort)
	}
	run("mark-runtime", "work", "--agent", "claude-opus")
	run("set", "work", "effort=max", "--local")
	if id, _, effort := resolved(); id != "claude-opus" || effort != "max" {
		t.Fatalf("after a Claude launch: %s at %s", id, effort)
	}
	if _, _, err := executeIn(t, env, dir, "set", "work", "effort=enormous", "--local"); err == nil {
		t.Fatal("an effort no agent accepts was written")
	}
}

func TestAThreadLeavesItsAgentToShuttle(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, storage := newStore(t)
	block := oneshot()
	block["agent"], block["effort"] = "claude-fable", "high"
	seedShuttleRole(t, storage, "lead", felt.StatusActive, block, nil)
	for want, args := range map[string][]string{"": nil, "claude-fable": {"--agent", "claude-fable"}} {
		stdout, _, err := executeIn(t, env, dir, slices.Concat([]string{"thread", "lead", "Look into " + want + " it", "--draft"}, args)...)
		if err != nil {
			t.Fatal(err)
		}
		child, _, err := shuttle.BlockOf(mustRead(t, storage, strings.TrimSpace(stdout)))
		if err != nil || child.Agent != want || child.Effort != "" {
			t.Errorf("thread agent %q effort %q, want %q and none (%v)", child.Agent, child.Effort, want, err)
		}
	}
}
