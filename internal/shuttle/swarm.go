package shuttle

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// SwarmDir returns the on-disk Antigravity native-swarm directory for a
// coordinator conversation under brainRoot.
func SwarmDir(brainRoot, sessionUUID string) string {
	return filepath.Join(brainRoot, sessionUUID, ".system_generated", "swarm")
}

// SwarmMeta is the contents of swarm.json.
type SwarmMeta struct {
	Version   int    `json:"version"`
	Backend   string `json:"backend"`
	SwarmID   string `json:"swarm_id"`
	CreatedAt string `json:"created_at"`
}

// SwarmGoal is plan.json's goal block.
type SwarmGoal struct {
	Title string `json:"title"`
	Line  string `json:"line"`
}

// SwarmThread is one outcome group in plan.json.
type SwarmThread struct {
	ID    string   `json:"id"`
	Title string   `json:"title"`
	Goal  string   `json:"goal"`
	Tasks []string `json:"tasks"`
}

// SwarmPlan is the optional plan.json written by a swarm coordinator.
type SwarmPlan struct {
	Goal    *SwarmGoal        `json:"goal,omitempty"`
	Tasks   map[string]string `json:"tasks,omitempty"`
	Threads []SwarmThread     `json:"threads,omitempty"`
}

// SwarmWorker is one member of the swarm with its derived status and task.
type SwarmWorker struct {
	Name           string             `json:"name"`
	Role           string             `json:"role"`
	Status         string             `json:"status"` // working | waiting | done | stopped | killed
	Model          string             `json:"model,omitempty"`
	Task           string             `json:"task,omitempty"`
	WorkspaceMode  string             `json:"workspace_mode,omitempty"`
	Workspace      string             `json:"workspace,omitempty"`
	ConversationID string             `json:"conversation_id,omitempty"`
	WakeMode       string             `json:"wake_mode,omitempty"`
	Phase          string             `json:"phase,omitempty"`
	Killed         bool               `json:"killed,omitempty"`
	Done           bool               `json:"done,omitempty"`
	LastSeq        int                `json:"last_seq,omitempty"`
	Git            *SwarmWorkspaceGit `json:"git,omitempty"`
}

// SwarmWorkspaceGit summarizes a worker worktree's local git state.
type SwarmWorkspaceGit struct {
	Branch      string   `json:"branch,omitempty"`
	Head        string   `json:"head,omitempty"`
	BaseRef     string   `json:"base_ref,omitempty"`
	Commits     []string `json:"commits,omitempty"`
	CommitCount int      `json:"commit_count"`
	DirtyCount  int      `json:"dirty_count"`
}

// SwarmPost is one message from board.jsonl.
type SwarmPost struct {
	Seq     int    `json:"seq"`
	Agent   string `json:"agent"`
	Text    string `json:"text"`
	Time    string `json:"time"`
	Kind    string `json:"kind,omitempty"`
	Channel string `json:"channel,omitempty"`
	Done    bool   `json:"done,omitempty"`
}

// SwarmSummary is the compact live view stamped onto runtime.swarm and
// returned at the top of GET /api/v1/swarm.
type SwarmSummary struct {
	SwarmID      string        `json:"swarm_id"`
	Title        string        `json:"title,omitempty"`
	Goal         *SwarmGoal    `json:"goal,omitempty"`
	CreatedAt    string        `json:"created_at,omitempty"`
	WorkerCount  int           `json:"worker_count"`
	WorkingCount int           `json:"working_count"`
	WaitingCount int           `json:"waiting_count"`
	DoneCount    int           `json:"done_count"`
	StoppedCount int           `json:"stopped_count"`
	KilledCount  int           `json:"killed_count"`
	LastSeq      int           `json:"last_seq"`
	PostCount    int           `json:"post_count"`
	Workers      []SwarmWorker `json:"workers"`
	RecentPosts  []SwarmPost   `json:"recent_posts,omitempty"`
}

// SwarmDoneReport is one [done] post extracted by CollectSwarm.
type SwarmDoneReport struct {
	Seq     int    `json:"seq"`
	Agent   string `json:"agent"`
	Time    string `json:"time"`
	Summary string `json:"summary"`
	Text    string `json:"text"`
}

// SwarmBlocker is a non-done post raising a blocker, stall, or open question.
type SwarmBlocker struct {
	Seq   int    `json:"seq"`
	Agent string `json:"agent"`
	Time  string `json:"time"`
	Text  string `json:"text"`
}

// SwarmCollection aggregates a swarm's completed outputs, worktree commits,
// pending workers, and open blockers for integration into its parent thread.
type SwarmCollection struct {
	Title       string            `json:"title,omitempty"`
	Goal        *SwarmGoal        `json:"goal,omitempty"`
	Done        []SwarmDoneReport `json:"done"`
	Workspaces  []SwarmWorker     `json:"workspaces,omitempty"`
	Pending     []SwarmWorker     `json:"pending,omitempty"`
	Blockers    []SwarmBlocker    `json:"blockers,omitempty"`
	Screenshots []string          `json:"screenshots,omitempty"`
}

// SwarmState is the full parsed on-disk state of one Antigravity swarm.
type SwarmState struct {
	SessionUUID string           `json:"session_uuid"`
	Active      bool             `json:"active"`
	Summary     SwarmSummary     `json:"swarm"`
	Plan        *SwarmPlan       `json:"plan,omitempty"`
	Workers     []SwarmWorker    `json:"workers"`
	Posts       []SwarmPost      `json:"posts"`
	Collection  *SwarmCollection `json:"collection,omitempty"`
}

// SwarmReadOptions controls ReadSwarm filtering and git inspection.
type SwarmReadOptions struct {
	SinceSeq   int
	Limit      int
	Collect    bool
	InspectGit bool
}

// ErrNoSwarm reports that a conversation directory has no active swarm.
var ErrNoSwarm = errors.New("no swarm found for session")

var (
	doneMarkerRe    = regexp.MustCompile(`(?i)^(?:\s*@[a-z0-9_#-]+(?:\s+@[a-z0-9_#-]+)*\s+)?\[done\](?:\s|$)`)
	blockerMarkerRe = regexp.MustCompile(`(?i)\[(?:stall|blocked|blocker)\]|\bblocked\b|\bblocker\b|\bquota\b`)
	screenshotRe    = regexp.MustCompile(`(?m)^Screenshot:\s*(.+)$`)
)

// IsDonePost reports whether text begins with a swarm completion marker
// (`[done]` or `@target [done]`).
func IsDonePost(text string) bool {
	return doneMarkerRe.MatchString(strings.TrimSpace(text))
}

// IsSupportWorker reports whether name is an automated swarm support role
// (monitor or narrator) rather than a deliverable-owning worker.
func IsSupportWorker(name string) bool {
	return name == "monitor" || strings.HasPrefix(name, "monitor-") ||
		name == "narrator" || strings.HasPrefix(name, "narrator-")
}

type rawMembersFile struct {
	Title   string                     `json:"title"`
	Members map[string]rawSwarmMember  `json:"members"`
}

type rawSwarmMember struct {
	ConversationID string `json:"conversation_id"`
	Role           string `json:"role"`
	DesiredState   string `json:"desired_state"`
	Phase          string `json:"phase"`
	WakeMode       string `json:"wake_mode"`
	Killed         bool   `json:"killed"`
	Model          string `json:"model"`
	AppliedModel   string `json:"applied_model"`
	WorkspaceMode  string `json:"workspace_mode"`
	Workspace      string `json:"workspace"`
	LastReadSeq    int    `json:"last_read_seq"`
}

type rawBoardPost struct {
	Seq     int    `json:"seq"`
	Agent   string `json:"agent"`
	Text    string `json:"text"`
	Time    string `json:"time"`
	Kind    string `json:"kind"`
	Channel string `json:"channel"`
}

// ReadSwarm reads and parses an Antigravity native swarm directory from disk.
func ReadSwarm(env *sysenv.Env, brainRoot, sessionUUID string, opts SwarmReadOptions) (*SwarmState, error) {
	if strings.TrimSpace(sessionUUID) == "" {
		return nil, ErrNoSwarm
	}
	dir := SwarmDir(brainRoot, sessionUUID)
	membersBytes, err := os.ReadFile(filepath.Join(dir, "members.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNoSwarm
		}
		return nil, fmt.Errorf("reading swarm members.json: %w", err)
	}
	var membersFile rawMembersFile
	if err := json.Unmarshal(membersBytes, &membersFile); err != nil {
		return nil, fmt.Errorf("parsing swarm members.json: %w", err)
	}

	var meta SwarmMeta
	if data, err := os.ReadFile(filepath.Join(dir, "swarm.json")); err == nil {
		_ = json.Unmarshal(data, &meta)
	}
	if meta.SwarmID == "" {
		meta.SwarmID = sessionUUID
	}

	var plan *SwarmPlan
	if data, err := os.ReadFile(filepath.Join(dir, "plan.json")); err == nil {
		var p SwarmPlan
		if json.Unmarshal(data, &p) == nil {
			plan = &p
		}
	}

	allPosts, err := readBoardJSONL(filepath.Join(dir, "board.jsonl"))
	if err != nil {
		return nil, err
	}

	// Track each agent's latest non-brief post and whether they posted [done].
	doneByAgent := map[string]int{}
	lastSeqByAgent := map[string]int{}
	lastSeq := 0
	for _, post := range allPosts {
		if post.Seq > lastSeq {
			lastSeq = post.Seq
		}
		if post.Kind != "brief" {
			lastSeqByAgent[post.Agent] = post.Seq
			if post.Done {
				doneByAgent[post.Agent] = post.Seq
			}
		}
	}

	names := make([]string, 0, len(membersFile.Members))
	for name := range membersFile.Members {
		names = append(names, name)
	}
	slices.Sort(names)

	summary := SwarmSummary{
		SwarmID:   meta.SwarmID,
		Title:     membersFile.Title,
		CreatedAt: meta.CreatedAt,
		LastSeq:   lastSeq,
		PostCount: len(allPosts),
	}
	if plan != nil && plan.Goal != nil {
		summary.Goal = plan.Goal
		if summary.Title == "" {
			summary.Title = plan.Goal.Title
		}
	}

	workers := make([]SwarmWorker, 0, len(names))
	for _, name := range names {
		raw := membersFile.Members[name]
		done := doneByAgent[name] > 0
		status := deriveWorkerStatus(raw, done)
		model := raw.Model
		if model == "" {
			model = raw.AppliedModel
		}
		task := ""
		if plan != nil && plan.Tasks != nil {
			task = plan.Tasks[name]
		}
		w := SwarmWorker{
			Name:           name,
			Role:           raw.Role,
			Status:         status,
			Model:          model,
			Task:           task,
			WorkspaceMode:  raw.WorkspaceMode,
			Workspace:      raw.Workspace,
			ConversationID: raw.ConversationID,
			WakeMode:       raw.WakeMode,
			Phase:          raw.Phase,
			Killed:         raw.Killed,
			Done:           done,
			LastSeq:        lastSeqByAgent[name],
		}
		if opts.InspectGit && w.Workspace != "" && env != nil {
			w.Git = inspectWorkspaceGit(env, w.Workspace)
		}
		workers = append(workers, w)

		if raw.Role != "coordinator" {
			summary.WorkerCount++
			switch status {
			case "working":
				summary.WorkingCount++
			case "waiting":
				summary.WaitingCount++
			case "done":
				summary.DoneCount++
			case "stopped":
				summary.StoppedCount++
			case "killed":
				summary.KilledCount++
			}
		}
	}
	summary.Workers = workers
	summary.RecentPosts = recentCompactPosts(allPosts, 6)

	filtered := filterPosts(allPosts, opts.SinceSeq, opts.Limit)

	state := &SwarmState{
		SessionUUID: sessionUUID,
		Active:      true,
		Summary:     summary,
		Plan:        plan,
		Workers:     workers,
		Posts:       filtered,
	}
	if opts.Collect {
		state.Collection = CollectSwarm(state, allPosts)
	}
	return state, nil
}

func deriveWorkerStatus(raw rawSwarmMember, postedDone bool) string {
	if raw.Killed {
		return "killed"
	}
	if raw.Phase != "" && !strings.EqualFold(raw.Phase, "RUNNING") {
		return "stopped"
	}
	if strings.EqualFold(raw.WakeMode, "working") {
		return "working"
	}
	if postedDone && raw.Role != "coordinator" {
		return "done"
	}
	return "waiting"
}

func readBoardJSONL(path string) ([]SwarmPost, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return []SwarmPost{}, nil
		}
		return nil, fmt.Errorf("reading swarm board.jsonl: %w", err)
	}
	defer f.Close()

	posts := []SwarmPost{}
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var raw rawBoardPost
		if err := json.Unmarshal([]byte(line), &raw); err != nil {
			continue
		}
		done := raw.Kind != "brief" && IsDonePost(raw.Text)
		posts = append(posts, SwarmPost{
			Seq:     raw.Seq,
			Agent:   raw.Agent,
			Text:    raw.Text,
			Time:    raw.Time,
			Kind:    raw.Kind,
			Channel: raw.Channel,
			Done:    done,
		})
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("scanning swarm board.jsonl: %w", err)
	}
	return posts, nil
}

func filterPosts(all []SwarmPost, sinceSeq, limit int) []SwarmPost {
	out := make([]SwarmPost, 0, len(all))
	for _, p := range all {
		if p.Seq > sinceSeq {
			out = append(out, p)
		}
	}
	if limit > 0 && len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

func recentCompactPosts(all []SwarmPost, limit int) []SwarmPost {
	nonBrief := make([]SwarmPost, 0, len(all))
	for _, p := range all {
		if p.Kind != "brief" {
			nonBrief = append(nonBrief, p)
		}
	}
	source := nonBrief
	if len(source) == 0 {
		source = all
	}
	if len(source) > limit {
		source = source[len(source)-limit:]
	}
	out := make([]SwarmPost, len(source))
	for i, p := range source {
		out[i] = p
		out[i].Text = truncateRunes(strings.TrimSpace(p.Text), 240)
	}
	return out
}

func truncateRunes(s string, max int) string {
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return strings.TrimSpace(string(runes[:max-1])) + "…"
}

// CollectSwarm extracts [done] reports, worker worktree commits, pending
// workers, open questions/blockers, and screenshot flags from a swarm.
func CollectSwarm(state *SwarmState, allPosts []SwarmPost) *SwarmCollection {
	col := &SwarmCollection{
		Title: state.Summary.Title,
		Goal:  state.Summary.Goal,
		Done:  []SwarmDoneReport{},
	}
	latestDoneSeq := map[string]int{}
	for _, p := range allPosts {
		if p.Kind == "brief" {
			continue
		}
		for _, m := range screenshotRe.FindAllStringSubmatch(p.Text, -1) {
			if len(m) > 1 {
				col.Screenshots = append(col.Screenshots, strings.TrimSpace(m[1]))
			}
		}
		if p.Done {
			latestDoneSeq[p.Agent] = p.Seq
			col.Done = append(col.Done, SwarmDoneReport{
				Seq:     p.Seq,
				Agent:   p.Agent,
				Time:    p.Time,
				Summary: doneSummaryLine(p.Text),
				Text:    p.Text,
			})
		}
	}
	for _, p := range allPosts {
		if p.Kind == "brief" || p.Done {
			continue
		}
		if latestDoneSeq[p.Agent] > p.Seq {
			continue
		}
		trimmed := strings.TrimSpace(p.Text)
		if blockerMarkerRe.MatchString(trimmed) || (strings.Contains(trimmed, "@coordinator") && strings.Contains(trimmed, "?")) {
			col.Blockers = append(col.Blockers, SwarmBlocker{
				Seq:   p.Seq,
				Agent: p.Agent,
				Time:  p.Time,
				Text:  truncateRunes(trimmed, 300),
			})
		}
	}
	for _, w := range state.Workers {
		if w.Workspace != "" {
			col.Workspaces = append(col.Workspaces, w)
		}
		if w.Role != "coordinator" && !IsSupportWorker(w.Name) && !w.Done && w.Status != "killed" {
			col.Pending = append(col.Pending, w)
		}
	}
	return col
}

func doneSummaryLine(text string) string {
	first, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	return truncateRunes(first, 200)
}

// inspectWorkspaceGit reads branch, HEAD, commits ahead of origin/main (or main),
// and dirty file count for a worker worktree. Returns nil when dir is missing
// or not a git checkout.
func inspectWorkspaceGit(env *sysenv.Env, dir string) *SwarmWorkspaceGit {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return nil
	}
	runGit := func(args ...string) (string, error) {
		cmd := env.Command("git", append([]string{"-C", dir}, args...)...)
		out, err := cmd.Output()
		return strings.TrimSpace(string(out)), err
	}
	branch, err := runGit("rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return nil
	}
	head, _ := runGit("rev-parse", "--short", "HEAD")
	statusOut, _ := runGit("status", "--porcelain")
	dirty := 0
	if statusOut != "" {
		dirty = len(strings.Split(statusOut, "\n"))
	}

	baseRef := ""
	for _, candidate := range []string{"origin/main", "main", "origin/master", "master"} {
		if _, err := runGit("rev-parse", "--verify", "--quiet", candidate); err == nil {
			baseRef = candidate
			break
		}
	}
	var commits []string
	if baseRef != "" {
		if logOut, err := runGit("log", "--oneline", baseRef+"..HEAD"); err == nil && logOut != "" {
			commits = strings.Split(logOut, "\n")
		}
	}
	return &SwarmWorkspaceGit{
		Branch:      branch,
		Head:        head,
		BaseRef:     baseRef,
		Commits:     commits,
		CommitCount: len(commits),
		DirtyCount:  dirty,
	}
}

// FormatCollectionMarkdown renders a SwarmCollection as concise Markdown ready
// to paste into a fiber's Status section or send to a parent orchestrator.
func FormatCollectionMarkdown(col *SwarmCollection) string {
	var b strings.Builder
	title := col.Title
	if title == "" {
		title = "Swarm Collection"
	}
	fmt.Fprintf(&b, "## %s\n", title)
	if col.Goal != nil && col.Goal.Line != "" {
		fmt.Fprintf(&b, "%s\n", col.Goal.Line)
	}
	b.WriteString("\n### Completed (`[done]`)\n")
	if len(col.Done) == 0 {
		b.WriteString("- (none yet)\n")
	} else {
		for _, d := range col.Done {
			fmt.Fprintf(&b, "- **%s** (#%d, %s): %s\n", d.Agent, d.Seq, d.Time, d.Summary)
		}
	}
	if len(col.Workspaces) > 0 {
		b.WriteString("\n### Worktrees & Branches\n")
		for _, w := range col.Workspaces {
			if w.Git != nil {
				fmt.Fprintf(&b, "- **%s** (`%s` @ `%s`, +%d commits", w.Name, w.Git.Branch, w.Git.Head, w.Git.CommitCount)
				if w.Git.DirtyCount > 0 {
					fmt.Fprintf(&b, ", %d dirty", w.Git.DirtyCount)
				}
				fmt.Fprintf(&b, "): `%s`\n", w.Workspace)
				for _, c := range w.Git.Commits {
					fmt.Fprintf(&b, "  - %s\n", c)
				}
			} else {
				fmt.Fprintf(&b, "- **%s** (%s): `%s`\n", w.Name, w.Status, w.Workspace)
			}
		}
	}
	if len(col.Pending) > 0 {
		b.WriteString("\n### In Progress / Pending\n")
		for _, w := range col.Pending {
			line := fmt.Sprintf("- **%s** (%s)", w.Name, w.Status)
			if w.Task != "" {
				line += " — " + w.Task
			}
			b.WriteString(line + "\n")
		}
	}
	if len(col.Blockers) > 0 {
		b.WriteString("\n### Open Questions & Blockers\n")
		for _, bl := range col.Blockers {
			fmt.Fprintf(&b, "- **%s** (#%d, %s): %s\n", bl.Agent, bl.Seq, bl.Time, bl.Text)
		}
	}
	if len(col.Screenshots) > 0 {
		b.WriteString("\n### Screenshots\n")
		for _, s := range col.Screenshots {
			fmt.Fprintf(&b, "- %s\n", s)
		}
	}
	return b.String()
}
