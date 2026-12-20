package shuttlecli

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
	"github.com/oklog/ulid/v2"
)

// A collaborator is one person's side of a shared store: their checkout, the
// store their Shuttle is configured with, and their event stream.
type collaborator struct {
	env    *sysenv.Env
	store  string // the shared checkout
	config string // the configured store: the checkout, or one that mounts it
	sink   string
}

func (c *collaborator) run(t *testing.T, at time.Time, stdin string, args ...string) (string, string, error) {
	t.Helper()
	a := newApp(c.env)
	if !at.IsZero() {
		a.eventNow = func() time.Time { return at }
	}
	streams := sysenvtest.Capture(c.env)
	c.env.Stdin = strings.NewReader(stdin)
	root := a.rootCmd()
	a.dir = c.config
	root.SetArgs(args)
	err := root.Execute()
	return streams.Stdout.String(), streams.Stderr.String(), err
}

func (c *collaborator) pull(t *testing.T, at time.Time) []pulledStore {
	t.Helper()
	out, stderr, err := c.run(t, at, "", "board", "pull")
	if err != nil {
		t.Fatalf("pull: %v %s", err, stderr)
	}
	var answer struct{ Stores []pulledStore }
	if err := json.Unmarshal([]byte(out), &answer); err != nil {
		t.Fatal(err)
	}
	for _, store := range answer.Stores {
		if store.Error != "" {
			t.Fatalf("pull: %s", store.Error)
		}
	}
	return answer.Stores
}

func (c *collaborator) records(t *testing.T) []boardRecord {
	t.Helper()
	if _, err := os.Stat(c.sink); os.IsNotExist(err) {
		return nil
	}
	return readBoardRecords(t, c.sink)
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com"}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// twoPeople sets up one bare remote cloned by Sam, whose Shuttle is
// configured with the clone, and by Kim, who mounts it in a store of their own.
func twoPeople(t *testing.T) (sam, kim *collaborator, uid string) {
	t.Helper()
	base := t.TempDir()
	bare := filepath.Join(base, "grove.git")
	mustGit(t, base, "init", "-q", "--bare", "--initial-branch=main", bare)
	person := func(name string) *collaborator {
		dir := filepath.Join(base, name)
		store := filepath.Join(dir, "grove")
		mustGit(t, base, "clone", "-q", bare, store)
		for key, value := range map[string]string{"felt.person": name, "user.name": name, "user.email": name + "@example.com"} {
			mustGit(t, store, "config", key, value)
		}
		env := testEnv(t)
		data := filepath.Join(dir, "data")
		if err := os.MkdirAll(data, 0o755); err != nil {
			t.Fatal(err)
		}
		env.Set("SHUTTLE_DATA_DIR", data)
		env.Set("SHUTTLE_EVENTS", "")
		env.Set("SHUTTLE_EVENTS_FILE", filepath.Join(data, "events.jsonl"))
		env.Set("SHUTTLE_HOST", name+"-host")
		env.Set("SHUTTLE_HUMAN", strings.ToUpper(name[:1])+name[1:])
		env.Set("CODEX_THREAD_ID", "session-"+name)
		env.Set("SHUTTLE_STORES", store)
		return &collaborator{env: env, store: store, config: store, sink: filepath.Join(data, "events.jsonl")}
	}
	sam = person("sam")
	st := felt.NewStorage(sam.store)
	if err := os.MkdirAll(st.Root(), 0o755); err != nil {
		t.Fatal(err)
	}
	for id, role := range map[string]string{"roles/sam": "", "roles/kim": "", "roles/analyst": "", "work/lens": "analyst/sam", "work/mask": "analyst/kim"} {
		f, err := felt.New(id, "Fiber "+id)
		if err != nil {
			t.Fatal(err)
		}
		f.ID, f.Role = id, role
		// Each person's fleet runs their own work.
		if person, ok := strings.CutPrefix(role, "analyst/"); ok {
			if err := f.SetExtraField("shuttle", map[string]any{"kind": "oneshot", "host": person + "-host"}); err != nil {
				t.Fatal(err)
			}
		}
		if err := st.Write(f); err != nil {
			t.Fatal(err)
		}
	}
	uid = mustRead(t, st, "work/lens").UID
	mustGit(t, sam.store, "add", "-A")
	mustGit(t, sam.store, "commit", "-qm", "grove")
	mustGit(t, sam.store, "push", "-q", "-u", "origin", "HEAD:main")
	kim = person("kim")
	kim.config = filepath.Join(filepath.Dir(kim.store), "home")
	if err := os.MkdirAll(filepath.Join(kim.config, ".felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(kim.store, ".felt"), filepath.Join(kim.config, ".felt", "grove")); err != nil {
		t.Fatal(err)
	}
	kim.env.Set("SHUTTLE_STORES", kim.config)
	return sam, kim, uid
}

func TestPostCrossesToAnotherPersonAndBack(t *testing.T) {
	sam, kim, uid := twoPeople(t)
	figure := filepath.Join(t.TempDir(), "null test.png")
	if err := os.WriteFile(figure, []byte("pixels"), 0o600); err != nil {
		t.Fatal(err)
	}
	// An unrelated dirty file must neither stop the post nor travel with it.
	if err := os.WriteFile(filepath.Join(sam.store, ".felt", "dirty.txt"), []byte("draft"), 0o600); err != nil {
		t.Fatal(err)
	}
	head := mustGit(t, sam.store, "rev-parse", "HEAD")
	sent := time.Now().Add(-10 * time.Minute)
	out, stderr, err := sam.run(t, sent, "", "post", "The mask fixes it.", "--fiber", "work/lens", "--to", "Kim", "--file", figure)
	if err != nil || stderr != "" || !strings.Contains(out, "to kim") {
		t.Fatalf("post: %v %q %q", err, out, stderr)
	}
	if mustGit(t, sam.store, "rev-parse", "HEAD") != head || mustGit(t, sam.store, "status", "--porcelain") != "?? .felt/dirty.txt" {
		t.Fatal("posting moved the sender's branch or working tree")
	}
	own := sam.records(t)
	if len(own) != 1 || own[0].To == nil || own[0].To.Person != "kim" || own[0].To.Label != "" || own[0].Files[0] != figure {
		t.Fatalf("sender's record %+v", own)
	}

	if stores := kim.pull(t, time.Time{}); len(stores) != 1 || len(stores[0].Received) != 1 {
		t.Fatalf("pulled %+v", stores)
	}
	kim.pull(t, time.Time{})
	got := kim.records(t)
	if len(got) != 1 {
		t.Fatalf("a second pull recorded again: %+v", got)
	}
	r := got[0]
	if r.ID != own[0].ID || r.Kind != "post" || r.Fiber != uid || r.Text != "The mask fixes it." || r.Wake ||
		r.To.Label != "Kim" || r.By.Person != "sam" || r.By.Label != "Sam’s agent" || r.By.ID != "grove/work/lens" ||
		r.Timestamp != sent.UnixMilli() || r.ReceivedAt <= r.Timestamp || r.OriginName != "kim-host" {
		t.Fatalf("received %+v by %+v to %+v", r, r.By, r.To)
	}
	if len(r.Files) != 1 || strings.Contains(r.Files[0], filepath.Dir(figure)) || filepath.Base(r.Files[0]) != "null test.png" {
		t.Fatalf("files %v", r.Files)
	}
	if b, err := os.ReadFile(r.Files[0]); err != nil || string(b) != "pixels" {
		t.Fatalf("carried file %q %v", b, err)
	}

	if _, stderr, err := kim.run(t, time.Time{}, "Try the deep field.", "board", "reply", r.ID); err != nil {
		t.Fatalf("reply: %v %s", err, stderr)
	}
	sam.pull(t, time.Time{})
	back := sam.records(t)
	if reply := back[len(back)-1]; len(back) != 2 || reply.Fiber != uid || reply.By.Label != "Kim" || reply.By.Person != "kim" || reply.To.Label != "Sam" || reply.Text != "Try the deep field." {
		t.Fatalf("reply %+v", back)
	}
	if mine := kim.records(t); mine[len(mine)-1].Kind != "human" || mine[len(mine)-1].To.Person != "sam" {
		t.Fatalf("replier's record %+v", mine)
	}

	// A text longer than a board line arrives cut, with the whole of it as a file.
	long := strings.Repeat("Dictated at length. ", 300)
	if _, stderr, err := kim.run(t, time.Time{}, long, "board", "reply", r.ID); err != nil {
		t.Fatalf("long reply: %v %s", err, stderr)
	}
	sam.pull(t, time.Time{})
	back = sam.records(t)
	last := back[len(back)-1]
	if !strings.HasSuffix(last.Text, "…") || len(last.Files) != 1 {
		t.Fatalf("long reply %+v", last)
	}
	if b, err := os.ReadFile(last.Files[0]); err != nil || string(b) != strings.TrimSpace(long) {
		t.Fatalf("whole reply: %d bytes, %v", len(b), err)
	}
}

func TestPostAddressesTheHumanByTheirNameInASharedStore(t *testing.T) {
	_, kim, _ := twoPeople(t)
	private, err := felt.New("diary", "Diary")
	if err != nil {
		t.Fatal(err)
	}
	if err := felt.NewStorage(kim.config).Write(private); err != nil {
		t.Fatal(err)
	}
	kim.env.Set("SHUTTLE_HUMAN", "Kimberley Z")
	for _, fiber := range []string{"grove/work/mask", "diary"} {
		if _, stderr, err := kim.run(t, time.Time{}, "", "post", "words", "--fiber", fiber, "--to", "kim"); err != nil {
			t.Fatalf("%s: %v %s", fiber, err, stderr)
		}
	}
	for _, r := range kim.records(t) {
		if r.To.Label != "Kimberley Z" || r.To.Fiber != "" || r.To.Person != "" {
			t.Fatalf("to %+v", r.To)
		}
	}
}

func TestPostFromACheckoutThatNamesNobody(t *testing.T) {
	sam, _, _ := twoPeople(t)
	mustGit(t, sam.store, "config", "--unset", "felt.person")
	if _, _, err := sam.run(t, time.Time{}, "", "post", "words", "--fiber", "work/lens", "--to", "kim"); err == nil || !strings.Contains(err.Error(), "config felt.person") {
		t.Errorf("a person there: %v", err)
	}
	// Nobody shares this store, so a bare name is a fiber's, a charter's included.
	if _, stderr, err := sam.run(t, time.Time{}, "", "post", "words", "--fiber", "work/lens", "--to", "analyst"); err != nil {
		t.Errorf("a charter: %v %s", err, stderr)
	}
}

func TestPostToAnotherPersonRefusals(t *testing.T) {
	sam, kim, _ := twoPeople(t)
	big := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(big, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(big, personPostMaxBytes+1); err != nil {
		t.Fatal(err)
	}
	named := filepath.Join(t.TempDir(), strings.Repeat("n", 240)+".png")
	if err := os.WriteFile(named, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	private, err := felt.New("diary", "Diary")
	if err != nil {
		t.Fatal(err)
	}
	if err := felt.NewStorage(kim.config).Write(private); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		who  *collaborator
		args []string
		want string
	}{
		{sam, []string{"--fiber", "work/lens", "--to", "kim", "--wake"}, "only your own human"},
		{sam, []string{"--fiber", "work/lens", "--to", "kim", "--file", big}, "20 MB"},
		{sam, []string{"--fiber", "work/lens", "--to", "kim", "--file", filepath.Dir(big)}, "not a regular file"},
		{sam, []string{"--fiber", "work/lens", "--to", "kim", "--file", named}, "names of at most"},
		{sam, []string{"--fiber", "work/lens", "--to", ""}, "names nobody"},
		{sam, []string{"--fiber", "work/lens", "--to", "alex"}, "another person of this fiber's store"},
		{sam, []string{"--fiber", "work/lens", "--to", "analyst"}, "nobody by that name"},
		{kim, []string{"--fiber", "diary", "--to", "sam"}, "--fiber"},
	} {
		if _, _, err := tc.who.run(t, time.Time{}, "", append([]string{"post", "words"}, tc.args...)...); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%v: %v, want %q", tc.args, err, tc.want)
		}
	}
	mustGit(t, sam.store, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone"))
	if _, _, err := sam.run(t, time.Time{}, "", "post", "words", "--fiber", "work/lens", "--to", "kim"); err == nil || !strings.Contains(err.Error(), "nothing was posted") {
		t.Errorf("unreachable remote: %v", err)
	}
	if records := append(sam.records(t), kim.records(t)...); len(records) != 0 {
		t.Fatalf("a refused post was recorded: %+v", records)
	}
	// An office is not a person: its charter is addressed by its id, as any fiber is.
	if _, stderr, err := sam.run(t, time.Time{}, "", "post", "words", "--fiber", "work/lens", "--to", "roles/analyst"); err != nil {
		t.Fatalf("%v %s", err, stderr)
	}
	if r := sam.records(t); len(r) != 1 || r[0].To.Fiber == "" || r[0].To.Person != "" {
		t.Fatalf("%+v", r)
	}
}

// Anyone who can push to the store can write a ref here by hand.
func TestPullTakesOnlyWordsAndFilesFromAForgedPost(t *testing.T) {
	sam, kim, uid := twoPeople(t)
	push := func(id, envelope, file string) {
		t.Helper()
		tree := t.TempDir()
		mustGit(t, tree, "init", "-q")
		if err := os.WriteFile(filepath.Join(tree, "post.json"), []byte(envelope), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(tree, "files"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(file, filepath.Join(tree, "files", "link")); err != nil {
			t.Fatal(err)
		}
		mustGit(t, tree, "add", "-A")
		mustGit(t, tree, "commit", "-qm", "x")
		mustGit(t, tree, "push", "-q", mustGit(t, sam.store, "remote", "get-url", "origin"), "HEAD:refs/shuttle/posts/kim/"+id)
	}
	now := time.Now()
	ids := []string{mustULID(t, now, 1), mustULID(t, now, 2), mustULID(t, now, 3), mustULID(t, now.Add(-15*24*time.Hour), 4), "7ZZZZZZZZZZZZZZZZZZZZZZZZZ"}
	push(ids[0], `{"from":"sam","name":"Kim","human":true,"fiber":"`+uid+`","text":"hi","kind":"closed","verdict":"tempered","wake":true,"to":{"session":"shuttle://kim-host/claude/x"}}`, "/etc/hostname")
	push(ids[1], `{"from":"kim","fiber":"`+uid+`","text":"as yourself"}`, "x")
	push(ids[2], `not json`, "x")
	push(ids[3], `{"from":"sam","fiber":"`+uid+`","text":"too old"}`, "x")
	push(ids[4], `{"from":"sam","fiber":"`+uid+`","text":"from the far future"}`, "x")
	kim.pull(t, now)
	got := kim.records(t)
	if len(got) != 1 || got[0].Kind != "post" || got[0].Verdict != "" || got[0].Wake || got[0].To.Session != "" || got[0].To.Label != "Kim" || got[0].By.Label != "Sam" {
		t.Fatalf("records %+v", got)
	}
	if len(got[0].Files) != 0 {
		t.Fatalf("a carried link was taken as a file: %v", got[0].Files)
	}
	if left := mustGit(t, kim.store, "ls-remote", "origin", "refs/shuttle/*"); strings.Contains(left, ids[3]) || strings.Contains(left, ids[4]) {
		t.Fatalf("an expired post stays on the remote:\n%s", left)
	}
}

// A post this host cannot save waits for the next pull.
func TestPullTakesUpLaterAPostItCannotSave(t *testing.T) {
	sam, kim, _ := twoPeople(t)
	figure := filepath.Join(t.TempDir(), "figure.png")
	if err := os.WriteFile(figure, []byte("pixels"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for i, args := range [][]string{{"post", "first", "--file", figure}, {"post", "second"}} {
		if _, stderr, err := sam.run(t, now.Add(time.Duration(i-5)*time.Minute), "", append(args, "--fiber", "work/lens", "--to", "kim")...); err != nil {
			t.Fatalf("%v %s", err, stderr)
		}
	}
	blocked := filepath.Join(filepath.Dir(kim.sink), receivedPostsDir)
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	out, _, err := kim.run(t, now, "", "board", "pull")
	if got := kim.records(t); err != nil || strings.Count(out, "not a directory") != 2 || len(got) != 0 {
		t.Fatalf("%v %s %+v", err, out, got)
	}
	if err := os.Remove(blocked); err != nil {
		t.Fatal(err)
	}
	kim.pull(t, now)
	kim.pull(t, now)
	if got := kim.records(t); len(got) != 2 || got[0].Text != "first" || len(got[0].Files) != 1 || got[1].Text != "second" {
		t.Fatalf("%+v", got)
	}
}

func mustULID(t *testing.T, at time.Time, n byte) string {
	t.Helper()
	id, err := ulid.New(ulid.Timestamp(at), bytes.NewReader(bytes.Repeat([]byte{n}, 10)))
	if err != nil {
		t.Fatal(err)
	}
	return id.String()
}
