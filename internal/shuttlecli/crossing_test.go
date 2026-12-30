package shuttlecli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

// A doorway stands in for the two daemons between one person's CLI and the
// other's: it answers the sender's POST /api/v1/crossing by feeding the
// envelope to the recipient's `shuttle board receive`, as the recipient's
// daemon does, naming the sender itself. A message's plan is kept, where the
// daemon would deliver it.
type doorway struct {
	t      *testing.T
	from   string
	to     *collaborator
	at     time.Time
	answer int // 0 hands over; 404, 502 hand nothing over; 504 hands over and reports a timeout
	calls  int
	plans  []map[string]map[string]any
}

func (d *doorway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/api/v1/crossing" {
		http.NotFound(w, r)
		return
	}
	d.calls++
	var body struct {
		Person   string
		Envelope json.RawMessage
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		d.t.Fatal(err)
	}
	reply := func(status int, answer map[string]any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(answer)
	}
	switch d.answer {
	case 404:
		reply(404, map[string]any{"error": "no_doorway", "message": "no host of this fleet has a doorway to " + body.Person})
		return
	case 502:
		reply(502, map[string]any{"error": "doorway_unreachable", "message": body.Person + "'s daemon was not reached: nothing listens on port 4020"})
		return
	case 202:
		reply(202, map[string]any{
			"crossed":         true,
			"queued":          true,
			"queued_for_peer": true,
			"status":          "queued_for_peer",
			"person":          body.Person,
			"detail":          "queued for " + body.Person + " (their doorway is offline; will deliver when it comes online)",
		})
		return
	}
	out, stderr, err := d.to.run(d.t, d.at, string(body.Envelope), "board", "receive", "--from", d.from)
	if err != nil {
		reply(422, map[string]any{"error": "refused", "message": strings.TrimSpace(stderr + err.Error())})
		return
	}
	if d.answer == 504 {
		reply(504, map[string]any{"error": "crossing_unconfirmed", "message": body.Person + "'s daemon did not answer in time; it may have taken this"})
		return
	}
	var plan map[string]map[string]any
	if json.Unmarshal([]byte(out), &plan) == nil && plan["deliver"] != nil {
		d.plans = append(d.plans, plan)
		reply(202, map[string]any{"crossed": true, "delivery": "context", "queued": true, "status": "queued"})
		return
	}
	var taken map[string]any
	if err := json.Unmarshal([]byte(out), &taken); err != nil {
		d.t.Fatalf("board receive printed %q", out)
	}
	reply(200, map[string]any{"crossed": true, "delivery": "board", "id": taken["id"]})
}

// between gives from a daemon whose doorway leads to to.
func between(t *testing.T, from string, sender, to *collaborator) *doorway {
	t.Helper()
	d := &doorway{t: t, from: from, to: to}
	server := httptest.NewServer(d)
	t.Cleanup(server.Close)
	sender.env.Set("SHUTTLE_DAEMON_URL", server.URL)
	return d
}

func postRefs(t *testing.T, c *collaborator) string {
	t.Helper()
	return mustGit(t, c.store, "ls-remote", "origin", "refs/shuttle/*")
}

func TestPostIsHandedToTheOtherPersonsDaemon(t *testing.T) {
	sam, kim, uid := twoPeople(t)
	door := between(t, "sam", sam, kim)
	figure := filepath.Join(t.TempDir(), "null test.png")
	if err := os.WriteFile(figure, []byte("pixels"), 0o600); err != nil {
		t.Fatal(err)
	}
	sent := time.Now().Add(-time.Minute)
	out, stderr, err := sam.run(t, sent, "", "post", "The mask fixes it.", "--fiber", "work/lens", "--to", "kim", "--file", figure)
	if err != nil || !strings.Contains(out, "to kim, on their board now, with 1 file(s)") || strings.Contains(stderr, "daemon") {
		t.Fatalf("post: %v %q %s", err, out, stderr)
	}
	if refs := postRefs(t, sam); refs != "" {
		t.Fatalf("a post their daemon took also went through the store:\n%s", refs)
	}
	own, got := sam.records(t), kim.records(t)
	if len(own) != 1 || len(got) != 1 {
		t.Fatalf("records: sender %+v, recipient %+v", own, got)
	}
	// The record is the one a post through Git leaves.
	r := got[0]
	if r.ID != own[0].ID || r.Kind != "post" || r.Fiber != uid || r.Text != "The mask fixes it." || r.Wake ||
		r.To.Label != "Kim" || r.By.Person != "sam" || r.By.Label != "Sam’s agent" || r.By.ID != "grove/work/lens" ||
		r.Timestamp != sent.UnixMilli() || r.ReceivedAt <= r.Timestamp || r.OriginName != "kim-host" {
		t.Fatalf("received %+v by %+v to %+v", r, r.By, r.To)
	}
	if len(r.Files) != 1 || filepath.Base(r.Files[0]) != "null test.png" {
		t.Fatalf("files %v", r.Files)
	}
	if b, err := os.ReadFile(r.Files[0]); err != nil || string(b) != "pixels" {
		t.Fatalf("carried file %q %v", b, err)
	}

	// The human's answer goes back the same way.
	back := between(t, "kim", kim, sam)
	if _, stderr, err := kim.run(t, time.Time{}, "Try the deep field.", "board", "reply", r.ID); err != nil {
		t.Fatalf("reply: %v %s", err, stderr)
	}
	replies := sam.records(t)
	if reply := replies[len(replies)-1]; back.calls != 1 || len(replies) != 2 || reply.Fiber != uid || reply.By.Label != "Kim" || reply.By.Person != "kim" || reply.To.Label != "Sam" || reply.Text != "Try the deep field." {
		t.Fatalf("reply %+v after %d calls", replies, back.calls)
	}
	if door.calls != 1 || postRefs(t, sam) != "" {
		t.Fatalf("%d crossings, refs %q", door.calls, postRefs(t, sam))
	}
}

// A post that reached the other person both ways is on their board once,
// whichever arrived first.
func TestPostThatTravelledBothWaysIsTakenUpOnce(t *testing.T) {
	sam, kim, _ := twoPeople(t)
	door := between(t, "sam", sam, kim)

	// Their daemon took it and its answer was lost: the sender cannot know, so the store carries it too.
	door.answer = 504
	_, stderr, err := sam.run(t, time.Time{}, "", "post", "handed over, then pushed", "--fiber", "work/lens", "--to", "kim")
	if err != nil || !strings.Contains(stderr, "it goes through the store") || postRefs(t, sam) == "" {
		t.Fatalf("post: %v %s refs %q", err, stderr, postRefs(t, sam))
	}
	if stores := kim.pull(t, time.Time{}); len(stores[0].Received) != 0 {
		t.Fatalf("the pull took up a post already handed over: %+v", stores)
	}
	if got := kim.records(t); len(got) != 1 || got[0].Text != "handed over, then pushed" {
		t.Fatalf("records %+v", got)
	}

	// No host of the sender's fleet has a doorway: the store carries it, silently, and a late hand-over adds nothing.
	door.answer = 404
	out, stderr, err := sam.run(t, time.Time{}, "", "post", "pushed, then handed over", "--fiber", "work/lens", "--to", "kim")
	if err != nil || stderr != "" || !strings.Contains(out, "at its next pull") {
		t.Fatalf("post: %v %q %q", err, out, stderr)
	}
	kim.pull(t, time.Time{})
	own := sam.records(t)
	late := `{"id":"` + strings.TrimPrefix(own[1].ID, "brd-") + `","post":{"fiber":"` + own[1].Fiber + `","text":"pushed, then handed over"}}`
	if out, stderr, err := kim.run(t, time.Time{}, late, "board", "receive", "--from", "sam"); err != nil || !strings.Contains(out, `"recorded":false`) {
		t.Fatalf("late hand-over: %v %q %s", err, out, stderr)
	}
	got := kim.records(t)
	if len(got) != 2 || got[1].ID != own[1].ID || got[1].Text != "pushed, then handed over" {
		t.Fatalf("records %+v", got)
	}
}

func TestMessageToAnotherPersonsFiberCrosses(t *testing.T) {
	sam, kim, uid := twoPeople(t)
	door := between(t, "sam", sam, kim)
	mask := mustRead(t, felt.NewStorage(sam.store), "work/mask")
	// The sender is the worker of work/lens, a fiber of the store both share.
	sam.env.Set("CODEX_THREAD_ID", "")
	sam.env.Set("SHUTTLE_FIBER_PATH", mustRead(t, felt.NewStorage(sam.store), "work/lens").Path)

	out, stderr, err := sam.run(t, time.Time{}, "", "message", "work/mask", "Which mask version did you use?", "--message-id", "msg-one")
	if err != nil || !strings.Contains(out, "work/mask") || len(door.plans) != 1 {
		t.Fatalf("message: %v %q %s plans %+v", err, out, stderr, door.plans)
	}
	deliver, record := door.plans[0]["deliver"], door.plans[0]["record"]
	for key, want := range map[string]any{
		"fiber": mask.UID, "host": "kim-host", "text": "Which mask version did you use?", "turn": "ask",
		"from": "Sam’s agent (another person’s, not your human’s)", "reply_to": uid, "message_id": "cross-sam-msg-one",
	} {
		if deliver[key] != want {
			t.Errorf("deliver[%s] = %v, want %v", key, deliver[key], want)
		}
	}
	by, _ := record["by"].(map[string]any)
	if record["kind"] != "message" || record["fiber"] != mask.UID || record["wake"] != true || by["person"] != "sam" || by["label"] != "Sam’s agent" || by["fiber"] != uid || by["id"] != "grove/work/lens" {
		t.Errorf("record %+v", record)
	}
	// The sender's board has the same message under the same id.
	own := sam.records(t)
	if len(own) != 1 || own[0].ID != record["id"] || own[0].Kind != "message" || own[0].To.Fiber != mask.UID {
		t.Fatalf("sender's record %+v, theirs %v", own, record["id"])
	}

	// Context alone asks for no turn.
	if _, stderr, err := sam.run(t, time.Time{}, "", "message", "work/mask", "For when you next look.", "--context-only"); err != nil {
		t.Fatalf("context: %v %s", err, stderr)
	}
	if turn, has := door.plans[1]["deliver"]["turn"]; !has || turn != nil || door.plans[1]["record"]["wake"] == true {
		t.Fatalf("context-only plan %+v", door.plans[1])
	}

	// What the other fleet cannot carry is refused before anything is sent.
	calls := door.calls
	for _, flags := range [][]string{{"--in", "2h"}, {"--fresh"}} {
		_, _, err := sam.run(t, time.Time{}, "", append([]string{"message", "work/mask", "later"}, flags...)...)
		if err == nil || !strings.Contains(err.Error(), "kim runs work/mask") || door.calls != calls {
			t.Fatalf("%v: %v after %d calls", flags, err, door.calls-calls)
		}
	}

	// Git carries no message: with their daemon out of reach it fails and says how to leave a line.
	door.answer = 502
	_, _, err = sam.run(t, time.Time{}, "", "message", "work/mask", "anyone there?")
	if err == nil || !strings.Contains(err.Error(), "nothing listens on port 4020") || !strings.Contains(err.Error(), `shuttle post "…" --to kim`) || postRefs(t, sam) != "" {
		t.Fatalf("unreachable: %v refs %q", err, postRefs(t, sam))
	}
	if own := sam.records(t); len(own) != 2 {
		t.Fatalf("a message nobody took is on the sender's board: %+v", own)
	}

	// A fiber another fleet runs under a bare office names nobody to ask.
	pool, err := felt.New("work/pool", "Shared pool")
	if err != nil {
		t.Fatal(err)
	}
	pool.ID, pool.Role = "work/pool", "analyst"
	if err := pool.SetExtraField("shuttle", map[string]any{"kind": "oneshot", "host": "kim-host"}); err != nil {
		t.Fatal(err)
	}
	if err := felt.NewStorage(sam.store).Write(pool); err != nil {
		t.Fatal(err)
	}
	if _, _, err := sam.run(t, time.Time{}, "", "message", "work/pool", "anyone?"); err == nil || !strings.Contains(err.Error(), `its role "analyst" names no person`) {
		t.Fatalf("bare office: %v", err)
	}

	// A fiber of the sender's own fleet is not another person's, whatever its role says.
	door.answer = 0
	calls = door.calls
	_, _, _ = sam.run(t, time.Time{}, "", "message", "work/lens", "to myself")
	if door.calls != calls {
		t.Fatal("a message to this fleet's own fiber went to the doorway")
	}
}

func TestMessageQueuedWhenPeersDoorwayIsOffline(t *testing.T) {
	sam, kim, _ := twoPeople(t)
	door := between(t, "sam", sam, kim)
	door.answer = 202

	out, stderr, err := sam.run(t, time.Time{}, "", "message", "work/mask", "ping when awake", "--message-id", "msg-offline-1")
	if err != nil {
		t.Fatalf("queued offline message failed: %v %q %s", err, out, stderr)
	}
	wantLine := "queued for kim (their doorway is offline; will deliver when it comes online) (work/mask; msg-offline-1)"
	if !strings.Contains(out, wantLine) {
		t.Fatalf("output = %q, want %q", out, wantLine)
	}
	if refs := postRefs(t, sam); refs != "" {
		t.Fatalf("queued message unexpectedly wrote git refs: %s", refs)
	}
	if own := sam.records(t); len(own) != 1 || own[0].Kind != "message" {
		t.Fatalf("sender board records = %+v", own)
	}

	// Context-only still reports queued_for_peer honestly rather than "queued as context".
	out, _, err = sam.run(t, time.Time{}, "", "message", "work/mask", "fyi when awake", "--context-only", "--message-id", "msg-offline-2")
	if err != nil || !strings.Contains(out, "queued for kim (their doorway is offline; will deliver when it comes online) (work/mask; msg-offline-2)") {
		t.Fatalf("context-only queued output = %q err = %v", out, err)
	}

	// --json emits status: queued_for_peer.
	out, _, err = sam.run(t, time.Time{}, "", "message", "work/mask", "json check", "--message-id", "msg-offline-3", "--json")
	if err != nil {
		t.Fatalf("json queued message failed: %v", err)
	}
	var receipt fiberReceipt
	if err := json.Unmarshal([]byte(out), &receipt); err != nil {
		t.Fatalf("unmarshal receipt %q: %v", out, err)
	}
	if receipt.Status != "queued_for_peer" || receipt.MessageID != "msg-offline-3" || !strings.Contains(receipt.Detail, "queued for kim") {
		t.Fatalf("receipt = %+v", receipt)
	}
}

// What `shuttle board receive` takes from a trusted person's daemon.
func TestBoardReceiveRefusals(t *testing.T) {
	sam, kim, uid := twoPeople(t)
	mask := mustRead(t, felt.NewStorage(sam.store), "work/mask")
	// Kim's own store, which mounts the shared one, holds private work.
	private := felt.NewStorage(kim.config)
	f, err := felt.New("diary", "Private work")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.SetExtraField("shuttle", map[string]any{"kind": "oneshot", "host": "kim-host"}); err != nil {
		t.Fatal(err)
	}
	if err := private.Write(f); err != nil {
		t.Fatal(err)
	}
	secret := mustRead(t, private, "diary").UID
	now := time.Now()
	fresh, old := mustULID(t, now, 1), mustULID(t, now.Add(-15*24*time.Hour), 2)

	for name, c := range map[string]struct{ from, envelope, want string }{
		"a private fiber":          {"sam", `{"id":"` + fresh + `","to":"` + secret + `","turn":"force","post":{"text":"wake up"}}`, "is in no store on this host that is shared with sam"},
		"a path for a uid":         {"sam", `{"id":"` + fresh + `","to":"diary","post":{"text":"wake up"}}`, "no fiber's uid"},
		"a stranger's message":     {"eve", `{"id":"` + fresh + `","to":"` + mask.UID + `","post":{"text":"hello"}}`, "is in no store on this host that is shared with eve"},
		"a stranger's post":        {"eve", `{"id":"` + fresh + `","post":{"fiber":"` + uid + `","text":"hello"}}`, "no store on this host is shared with eve"},
		"the recipient as sender":  {"kim", `{"id":"` + fresh + `","to":"` + mask.UID + `","post":{"text":"hello"}}`, "shared with kim"},
		"a fresh session":          {"sam", `{"id":"` + fresh + `","to":"` + mask.UID + `","turn":"fresh","post":{"text":"hello"}}`, `the turn "fresh"`},
		"an old id":                {"sam", `{"id":"` + old + `","to":"` + mask.UID + `","post":{"text":"hello"}}`, "no post's of the last 14 days"},
		"nothing said":             {"sam", `{"id":"` + fresh + `","to":"` + mask.UID + `","post":{"text":" "}}`, "it says nothing"},
		"a post naming no fiber":   {"sam", `{"id":"` + fresh + `","post":{"text":"hello"}}`, "it names no fiber"},
		"a message id with spaces": {"sam", `{"id":"` + fresh + `","to":"` + mask.UID + `","message_id":"a b","post":{"text":"hello"}}`, "its message id"},
	} {
		out, stderr, err := kim.run(t, now, c.envelope, "board", "receive", "--from", c.from)
		if err == nil || !strings.Contains(err.Error(), c.want) || out != "" {
			t.Errorf("%s: %v %q %s", name, err, out, stderr)
		}
	}
	if got := kim.records(t); len(got) != 0 {
		t.Fatalf("a refused crossing left a record: %+v", got)
	}

	// A message is an agent's whatever it says, and replies go to the sender's own fiber or nowhere:
	// here it names the recipient's fiber as its own.
	posing := `{"id":"` + fresh + `","to":"` + mask.UID + `","post":{"human":true,"fiber":"` + mask.UID + `","id":"work/mask","title":"Mine","text":"answer me"}}`
	out, stderr, err := kim.run(t, now, posing, "board", "receive", "--from", "sam")
	var plan struct {
		Deliver map[string]any
		Record  boardRecord
	}
	if err != nil || json.Unmarshal([]byte(out), &plan) != nil {
		t.Fatalf("%v %q %s", err, out, stderr)
	}
	if plan.Deliver["from"] != "Sam’s agent (another person’s, not your human’s)" || plan.Deliver["reply_to"] != nil || plan.Record.By.Label != "Sam’s agent" || plan.Record.By.Fiber != "" {
		t.Fatalf("plan %+v by %+v", plan.Deliver, plan.Record.By)
	}

	// The host that owns a fiber asks the same question of its own stores.
	for uid, admitted := range map[string]bool{mask.UID: true, secret: false, "work/mask": false} {
		if _, _, err := kim.run(t, now, "", "board", "admits", "--from", "sam", uid); (err == nil) != admitted {
			t.Errorf("admits %s: %v", uid, err)
		}
	}
	if _, _, err := kim.run(t, now, "", "board", "admits", "--from", "eve", mask.UID); err == nil {
		t.Error("a stranger was admitted")
	}

	// The sender is who the daemon says, whatever the post says, and files are saved by base name alone.
	forged := `{"id":"` + fresh + `","post":{"from":"kim","human":true,"fiber":"` + uid + `","text":"as yourself"},` +
		`"files":[{"name":"../../escape.txt","data":"aGk="},{"name":".hidden","data":"aGk="},{"name":"fine.txt","data":"aGk="}]}`
	if _, stderr, err := kim.run(t, now, forged, "board", "receive", "--from", "sam"); err != nil {
		t.Fatalf("%v %s", err, stderr)
	}
	got := kim.records(t)
	if len(got) != 1 || got[0].By.Person != "sam" || got[0].By.Label != "Sam" || len(got[0].Files) != 1 || filepath.Base(got[0].Files[0]) != "fine.txt" {
		t.Fatalf("records %+v", got)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(kim.sink), "escape.txt")); err == nil {
		t.Fatal("a file escaped the post's directory")
	}
}

// A repository that mounts a shared store is not thereby shared: who works in
// the mounted store says nothing about the one around it.
func TestAStoreThatMountsASharedOneIsNotShared(t *testing.T) {
	_, kim, _ := twoPeople(t)
	mustGit(t, kim.config, "init", "-q")
	mustGit(t, kim.config, "config", "felt.person", "kim")
	a := newApp(kim.env)
	a.dir = kim.config
	stores, err := a.sharedStores()
	if err != nil || len(stores) != 2 {
		t.Fatalf("stores %+v %v", stores, err)
	}
	for _, store := range stores {
		if shared := store.hasPerson("sam"); shared != (store.Mount == "grove") {
			t.Errorf("store %q (mount %q): hasPerson(sam) = %v", store.Repo, store.Mount, shared)
		}
	}
}
