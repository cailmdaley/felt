package shuttlecli

import (
	"encoding/json"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	lua "github.com/yuin/gopher-lua"
)

// rexApp runs daemon/share/rex/shuttle.lua against a stand-in for Rex's `rex`
// table: the daemon's answers are canned by path, and the human's by order.
type rexApp struct {
	t       *testing.T
	state   *lua.LState
	actions map[string]*lua.LFunction
	// replies maps a daemon path, without its query, to its JSON answer, after
	// its status when that isn't 200 ("502 {…}"), or to curl's exit ("curl 28").
	replies map[string]string
	// human answers each prompt in turn; one past the end cancels it.
	human   []func(prompt rexPrompt) any
	prompts []rexPrompt
	calls   []daemonCall
	execs   [][]string
}

type rexPrompt struct {
	kind string
	spec map[string]any
}

// titles lists the rows of a pick, top to bottom.
func (p rexPrompt) titles() []string {
	var titles []string
	rows, _ := p.spec["items"].([]any)
	for _, row := range rows {
		titles = append(titles, row.(map[string]any)["title"].(string))
	}
	return titles
}

// row finds a pick's row by its title.
func (p rexPrompt) row(title string) map[string]any {
	rows, _ := p.spec["items"].([]any)
	for _, row := range rows {
		if item := row.(map[string]any); item["title"] == title {
			return item
		}
	}
	return nil
}

type daemonCall struct {
	path  string
	query url.Values
	body  map[string]any
}

// tap chooses the row with this title; typed enters words of the human's own.
func tap(title string) func(rexPrompt) any {
	return func(p rexPrompt) any {
		if row := p.row(title); row != nil {
			return row["id"]
		}
		return fmt.Errorf("no row %q among %q", title, p.titles())
	}
}

func typed(text string) func(rexPrompt) any {
	return func(p rexPrompt) any {
		if p.kind == "input" {
			return text
		}
		return map[string]any{"text": text}
	}
}

func newRexApp(t *testing.T, replies map[string]string) *rexApp {
	t.Helper()
	app := &rexApp{t: t, state: lua.NewState(), actions: map[string]*lua.LFunction{}, replies: replies}
	t.Cleanup(app.state.Close)
	L := app.state

	fns := func(table map[string]lua.LGFunction) *lua.LTable { return L.SetFuncs(L.NewTable(), table) }
	rex := fns(map[string]lua.LGFunction{
		"exec": app.exec,
		"bind": func(*lua.LState) int { return 0 },
		"action": func(L *lua.LState) int {
			def := L.CheckTable(1)
			app.actions[def.RawGetString("name").String()] = def.RawGetString("run").(*lua.LFunction)
			return 0
		},
	})
	rex.RawSetString("json", fns(map[string]lua.LGFunction{
		"encode": func(L *lua.LState) int {
			text, err := json.Marshal(fromLua(L.CheckAny(1)))
			if err != nil {
				L.RaiseError("encode: %v", err)
			}
			L.Push(lua.LString(text))
			return 1
		},
		"decode": func(L *lua.LState) int {
			var value any
			if err := json.Unmarshal([]byte(L.CheckString(1)), &value); err != nil {
				L.RaiseError("decode: %v", err)
			}
			L.Push(toLua(L, value))
			return 1
		},
	}))
	rex.RawSetString("ui", fns(map[string]lua.LGFunction{
		"pick":  func(L *lua.LState) int { return app.prompt(L, "pick") },
		"input": func(L *lua.LState) int { return app.prompt(L, "input") },
	}))
	rex.RawSetString("session", fns(map[string]lua.LGFunction{
		"view": func(L *lua.LState) int {
			L.Push(toLua(L, map[string]any{"window_id": "window:1"}))
			return 1
		},
	}))
	L.SetGlobal("rex", rex)

	if err := L.DoFile(filepath.Join("..", "..", "daemon", "share", "rex", "shuttle.lua")); err != nil {
		t.Fatal(err)
	}
	setup := L.Get(-1).(*lua.LTable).RawGetString("setup")
	if err := L.CallByParam(lua.P{Fn: setup, Protect: true}, L.NewTable()); err != nil {
		t.Fatal(err)
	}
	return app
}

// run performs an action as the phone, with the human answering in order.
func (app *rexApp) run(action string, human ...func(rexPrompt) any) error {
	app.t.Helper()
	run := app.actions[action]
	if run == nil {
		app.t.Fatalf("no action %q", action)
	}
	app.human, app.prompts, app.calls, app.execs = human, nil, nil, nil
	ctx := toLua(app.state, map[string]any{"client_id": "client:phone", "session_id": "session:1", "origin": "palette"})
	err := app.state.CallByParam(lua.P{Fn: run, Protect: true}, ctx, app.state.NewTable())
	if len(app.human) > 0 {
		app.t.Fatalf("%s: %d answers were never asked for (error %v)", action, len(app.human), err)
	}
	return err
}

// sent returns the bodies posted to a daemon path.
func (app *rexApp) sent(path string) []map[string]any {
	var bodies []map[string]any
	for _, call := range app.calls {
		if call.path == path && call.body != nil {
			bodies = append(bodies, call.body)
		}
	}
	return bodies
}

func (app *rexApp) prompt(L *lua.LState, kind string) int {
	prompt := rexPrompt{kind: kind, spec: fromLua(L.CheckTable(1)).(map[string]any)}
	app.prompts = append(app.prompts, prompt)
	if len(app.human) == 0 {
		L.Push(lua.LNil)
		L.Push(lua.LString("cancelled"))
		return 2
	}
	answer := app.human[0](prompt)
	app.human = app.human[1:]
	if err, failed := answer.(error); failed {
		app.t.Errorf("prompt %q: %v", prompt.spec["title"], err)
		L.RaiseError("%v", err)
	}
	L.Push(toLua(L, answer))
	return 1
}

func (app *rexApp) exec(L *lua.LState) int {
	var argv []string
	for _, arg := range fromLua(L.CheckTable(1)).([]any) {
		argv = append(argv, arg.(string))
	}
	app.execs = append(app.execs, argv)
	result := map[string]any{"ok": true, "stdout": "", "stderr": ""}
	if argv[0] == "curl" {
		target, err := url.Parse(argv[len(argv)-1])
		if err != nil {
			app.t.Fatal(err)
		}
		call := daemonCall{path: target.Path, query: target.Query()}
		for i, arg := range argv {
			if arg == "-d" {
				if err := json.Unmarshal([]byte(argv[i+1]), &call.body); err != nil {
					app.t.Fatal(err)
				}
			}
		}
		app.calls = append(app.calls, call)
		reply, known := app.replies[target.Path]
		if !known {
			reply = `404 {}`
		}
		var exit float64
		if _, err := fmt.Sscanf(reply, "curl %g", &exit); err == nil {
			result["ok"], result["code"], result["stderr"] = false, exit, "curl: failed"
		} else if status, body, cut := strings.Cut(reply, " "); cut && len(status) == 3 {
			result["stdout"] = body + "\n" + status
		} else {
			result["stdout"] = reply + "\n200"
		}
	}
	L.Push(toLua(L, result))
	return 1
}

func toLua(L *lua.LState, value any) lua.LValue {
	switch v := value.(type) {
	case string:
		return lua.LString(v)
	case bool:
		return lua.LBool(v)
	case float64:
		return lua.LNumber(v)
	case []any:
		table := L.NewTable()
		for _, item := range v {
			table.Append(toLua(L, item))
		}
		return table
	case map[string]any:
		table := L.NewTable()
		for key, item := range v {
			table.RawSetString(key, toLua(L, item))
		}
		return table
	default:
		return lua.LNil
	}
}

func fromLua(value lua.LValue) any {
	switch v := value.(type) {
	case lua.LString:
		return string(v)
	case lua.LBool:
		return bool(v)
	case lua.LNumber:
		return float64(v)
	case *lua.LTable:
		if v.Len() > 0 {
			var list []any
			for i := 1; i <= v.Len(); i++ {
				list = append(list, fromLua(v.RawGetInt(i)))
			}
			return list
		}
		object := map[string]any{}
		v.ForEach(func(key, item lua.LValue) { object[key.String()] = fromLua(item) })
		return object
	default:
		return nil
	}
}

const phonePalette = `{"items":[
  {"id":"map","kind":"map","title":"Fleet Map"},
  {"id":"t1","kind":"thread","title":"Harvest notes","fiber_id":"01HARVEST","origin":"barn"}
]}`

func TestRexPluginMovesTheAppThatAsked(t *testing.T) {
	t.Parallel()
	app := newRexApp(t, map[string]string{
		"/api/v1/palette": phonePalette,
		"/api/v1/go":      `{"went":true,"place":"live"}`,
		"/api/v1/capture": `{"spawned":true}`,
	})

	for _, action := range []string{"shuttle_desk", "shuttle_map", "shuttle_channels", "shuttle_queue"} {
		if err := app.run(action); err != nil {
			t.Fatal(err)
		}
		if got := app.sent("/api/v1/go")[0]; got["client_id"] != "client:phone" || "shuttle_"+got["target"].(string) != action {
			t.Errorf("%s sent %v", action, got)
		}
	}

	if err := app.run("shuttle_palette", tap("Harvest notes")); err != nil {
		t.Fatal(err)
	}
	if got := app.sent("/api/v1/go")[0]; got["client_id"] != "client:phone" || got["fiber_id"] != "01HARVEST" || got["origin"] != "barn" {
		t.Errorf("a thread's jump sent %v", got)
	}
	if len(app.prompts) != 1 {
		t.Errorf("a jump that moved asked again: %v", app.prompts)
	}

	if err := app.run("shuttle_new_thread", typed("Sort the seeds")); err != nil {
		t.Fatal(err)
	}
	if got := app.sent("/api/v1/capture")[0]; got["client_id"] != "client:phone" || got["prompt"] != "Sort the seeds" || got["focus"] != true {
		t.Errorf("a new thread sent %v", got)
	}
}

// said is the row and the reason of the last prompt.
func (app *rexApp) said() string {
	app.t.Helper()
	last := app.prompts[len(app.prompts)-1]
	title := last.titles()[0]
	reason, _ := last.row(title)["subtitle"].(string)
	return title + ": " + reason
}

func TestRexPluginOffersThePageWhenAJumpMovedNothing(t *testing.T) {
	t.Parallel()
	app := newRexApp(t, map[string]string{"/api/v1/palette": phonePalette})

	for answer, want := range map[string]string{
		`{"went":false,"place":"live"}`:          "Rex on barn could not show it in this app",
		`{"went":false,"place":"none"}`:          "It has no terminal now",
		`502 {"error":"forward to barn failed"}`: "forward to barn failed",
		`curl 28`:                                "No answer after 25 s. It may still happen.",
	} {
		app.replies["/api/v1/go"] = answer
		if err := app.run("shuttle_palette", tap("Harvest notes"), tap("Open its page instead")); err != nil {
			t.Fatal(err)
		}
		if got := app.said(); got != "Open its page instead: Harvest notes: "+want {
			t.Errorf("%s said %q, want %q", answer, got, want)
		}
		opened := strings.Join(app.execs[len(app.execs)-1], " ")
		if opened != "rex open -C client:phone http://localhost:4000/thread?f=01HARVEST%40barn" {
			t.Errorf("%s opened %q", answer, opened)
		}
	}

	if err := app.run("shuttle_palette", tap("Harvest notes")); err != nil {
		t.Fatal(err)
	}
	if last := app.execs[len(app.execs)-1]; last[0] == "rex" {
		t.Errorf("opened a page nobody asked for: %q", last)
	}

	app.replies["/api/v1/go"] = `{"went":false,"place":"none"}`
	if err := app.run("shuttle_desk"); err != nil {
		t.Fatal(err)
	}
	if got := app.said(); got != "Could not open the Desk: Rex has no tab for it here" {
		t.Errorf("a missing Desk said %q", got)
	}
}

func TestRexPluginSaysWhenAChangeOrAReadFailed(t *testing.T) {
	t.Parallel()
	focused := `{"focused":{"title":"Harvest notes","fiber_id":"01HARVEST"},"items":[
  {"id":"a1","kind":"action","action":"temper","title":"Temper","fiber_id":"01HARVEST","origin":"barn"}
]}`
	for _, step := range []struct {
		action  string
		replies map[string]string
		human   []func(rexPrompt) any
		want    string
	}{
		{"shuttle_temper", map[string]string{"/api/v1/palette": focused, "/api/v1/transition": `409 {"error":"a worker is still running"}`}, nil,
			"That did not go through: a worker is still running"},
		{"shuttle_new_thread", map[string]string{"/api/v1/palette": focused, "/api/v1/capture": "curl 28"}, []func(rexPrompt) any{typed("Sort the seeds")},
			"It may not have started: Look for it before you start it again"},
		{"shuttle_new_thread", map[string]string{"/api/v1/palette": focused, "/api/v1/capture": `{"spawned":true,"went":false}`}, []func(rexPrompt) any{typed("Sort the seeds")},
			"It has started: This app could not switch to it; it is in the list"},
		{"shuttle_palette", map[string]string{"/api/v1/palette": "curl 7"}, nil,
			"Could not read the threads: Shuttle is not running on this host"},
	} {
		app := newRexApp(t, step.replies)
		if err := app.run(step.action, step.human...); err != nil {
			t.Fatal(step.action, err)
		}
		if got := app.said(); got != step.want {
			t.Errorf("%s said %q, want %q", step.action, got, step.want)
		}
	}
}

func TestRexPluginReadsOnlyTheThreadsItNeeds(t *testing.T) {
	t.Parallel()
	app := newRexApp(t, map[string]string{
		"/api/v1/palette": `{"focused":{"title":"Harvest notes","fiber_id":"01HARVEST"},"items":[
  {"id":"finished","kind":"finished","title":"Finished threads…"},
  {"id":"t1","kind":"thread","title":"Old orchard","fiber_id":"01ORCHARD","origin":"barn"},
  {"id":"a1","kind":"action","action":"temper","title":"Temper","fiber_id":"01HARVEST","origin":"barn"}
]}`,
		"/api/v1/go":         `{"went":true,"place":"view"}`,
		"/api/v1/capture":    `{"spawned":true}`,
		"/api/v1/transition": `{}`,
	})
	shown := func() string {
		var asked []string
		for _, call := range app.calls {
			if call.path == "/api/v1/palette" {
				asked = append(asked, call.query.Get("show"))
			}
		}
		return strings.Join(asked, " ")
	}

	for _, step := range []struct {
		action string
		human  []func(rexPrompt) any
		want   string
	}{
		{"shuttle_palette", nil, "open"},
		{"shuttle_palette", []func(rexPrompt) any{tap("Finished threads…"), tap("Old orchard")}, "open finished"},
		{"shuttle_new_thread", []func(rexPrompt) any{typed("Sort the seeds")}, "focused"},
		{"shuttle_open_page", nil, "focused"},
		{"shuttle_temper", nil, "focused"},
	} {
		if err := app.run(step.action, step.human...); err != nil {
			t.Fatal(step.action, err)
		}
		if got := shown(); got != step.want {
			t.Errorf("%s read %q, want %q", step.action, got, step.want)
		}
		if len(step.human) == 2 {
			if got := app.sent("/api/v1/go"); len(got) != 1 || got[0]["fiber_id"] != "01ORCHARD" {
				t.Errorf("a finished thread's jump sent %v", got)
			}
		}
	}
}

const phoneNow = `{"now":7200000,"items":[
  {"kind":"question","name":"Harvest notes","text":"Keep the late plums?\nThey bruise, but they sell.","at":3600000,
   "fiber_id":"01HARVEST","slug":"farm/harvest","origin":"barn","answerable":true,"clear":null,
   "files":[{"name":"plums.png","path":"/srv/my fruit/plums.png"},{"name":"plums.csv","path":"/srv/plums.csv"}]},
  {"kind":"said","name":"Seed list","text":"The list is sorted.","at":1800000,
   "fiber_id":"01SEEDS","slug":"farm/seeds","origin":"barn","answerable":true,"clear":"clear:01SEEDS:1800000","files":[]},
  {"kind":"running","name":"Fence survey","text":"Walking the north side.","at":7140000,
   "fiber_id":"01FENCE","slug":"farm/fence","origin":"local","answerable":true,"clear":null,"files":[]}
],"host":"hub","starts":[{"agent":"elm","origin":"barn"},{"agent":"oak","origin":"hub"}]}`

func newNowApp(t *testing.T) *rexApp {
	t.Helper()
	return newRexApp(t, map[string]string{
		"/api/v1/now":              phoneNow,
		"/api/v1/palette":          phonePalette,
		"/api/v1/go":               `{"went":true,"place":"live"}`,
		"/api/v1/deliver":          `{"delivered":true}`,
		"/api/v1/channels/dismiss": `{"ok":true}`,
	})
}

func TestRexPluginNowReadsAndAnswersInPlace(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)

	if err := app.run("shuttle_now", tap("Keep the late plums?"), typed(" Yes, keep them. ")); err != nil {
		t.Fatal(err)
	}
	list, read, after := app.prompts[0], app.prompts[1], app.prompts[2]
	if got := strings.Join(list.titles(), "|"); got != "Keep the late plums?|The list is sorted.|Fence survey|New thread with…|All threads and actions…" {
		t.Errorf("the list read %q", got)
	}
	if row := list.row("Keep the late plums?"); row["subtitle"] != "Harvest notes" || row["detail"] != "asks · 1 h" {
		t.Errorf("the question's row was %v", row)
	}
	if row := list.row("Fence survey"); row["subtitle"] != "Walking the north side." || row["detail"] != "running · 1 min" {
		t.Errorf("the running row was %v", row)
	}
	if got := strings.Join(read.titles(), "|"); got != "Answer…|Open the thread|plums.png|plums.csv|Keep the late plums?|They bruise, but they sell." {
		t.Errorf("the question read %q", got)
	}
	if got := app.sent("/api/v1/deliver"); len(got) != 1 || got[0]["fiber_id"] != "01HARVEST" ||
		got[0]["origin"] != "barn" || got[0]["text"] != "Yes, keep them." || got[0]["from"] != "human" {
		t.Errorf("the answer sent %v", got)
	}
	// The daemon still lists the question, and the human has answered it.
	if after.spec["title"] != "Sent to Harvest notes" || after.row("Keep the late plums?") != nil {
		t.Errorf("after an answer the list was %q: %q", after.spec["title"], after.titles())
	}

	if err := app.run("shuttle_now", tap("The list is sorted."), tap("Mark as read")); err != nil {
		t.Fatal(err)
	}
	if got := app.sent("/api/v1/channels/dismiss"); len(got) != 1 || got[0]["key"] != "clear:01SEEDS:1800000" || got[0]["fiber"] != "01SEEDS" {
		t.Errorf("marking read sent %v", got)
	}
	if got := app.prompts[2]; got.row("The list is sorted.") != nil || got.row("Keep the late plums?") == nil {
		t.Errorf("after marking read the list was %q", got.titles())
	}
}

func TestRexPluginNowKeepsAnAnswerThatDidNotArrive(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)
	app.replies["/api/v1/deliver"] = `{"delivered":false,"error":"refused","message":"The thread has closed."}`

	if err := app.run("shuttle_now", tap("Keep the late plums?"), tap("Answer…"), typed("Yes, keep them.")); err != nil {
		t.Fatal(err)
	}
	again := app.prompts[3]
	if again.kind != "input" || again.spec["title"] != "Not sent: The thread has closed." || again.spec["value"] != "Yes, keep them." {
		t.Errorf("a refused answer came back as %v", again)
	}

	// An unconfirmed answer is never sent twice by itself.
	for _, reply := range []string{`{"delivered":null,"detail":"no word yet"}`, "Bad gateway"} {
		app.replies["/api/v1/deliver"] = reply
		if err := app.run("shuttle_now", tap("Keep the late plums?"), typed("Yes")); err != nil {
			t.Fatal(err)
		}
		if got := app.prompts[2].titles(); got[0] != "It may not have reached Harvest notes" || len(app.sent("/api/v1/deliver")) != 1 {
			t.Errorf("%s said %q", reply, got)
		}
		if got := app.prompts[3]; got.spec["title"] != "Now" || got.row("Keep the late plums?") == nil {
			t.Errorf("after %s the list was %q: %q", reply, got.spec["title"], got.titles())
		}
	}
}

func TestRexPluginNowOpensOnTheDeviceThatAsked(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)

	if err := app.run("shuttle_now", tap("Fence survey"), tap("Open the thread")); err != nil {
		t.Fatal(err)
	}
	if got := app.sent("/api/v1/go")[0]; got["client_id"] != "client:phone" || got["fiber_id"] != "01FENCE" {
		t.Errorf("opening the thread sent %v", got)
	}

	for file, page := range map[string]string{
		"plums.png": "/api/v1/file-assets/barn/srv/my%20fruit/plums.png",
		"plums.csv": "/thread?f=01HARVEST%40barn",
	} {
		if err := app.run("shuttle_now", tap("Keep the late plums?"), tap(file)); err != nil {
			t.Fatal(err)
		}
		opened := strings.Join(app.execs[len(app.execs)-1], " ")
		if !strings.HasPrefix(opened, "rex open -C client:phone http://localhost:") || !strings.HasSuffix(opened, page) {
			t.Errorf("%s opened with %q", file, opened)
		}
	}
}

func TestRexPluginNowWithNothingWaiting(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)
	app.replies["/api/v1/now"] = `{"now":1,"items":[],"starts":[]}`

	if err := app.run("shuttle_now", tap("All threads and actions…"), tap("Harvest notes")); err != nil {
		t.Fatal(err)
	}
	if app.prompts[0].spec["title"] != "Now · Nothing waits or runs" || len(app.sent("/api/v1/go")) != 1 {
		t.Errorf("an empty list was %v", app.prompts[0])
	}
}

func TestRexPluginStartsAThreadOnTheAgentPicked(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)
	app.replies["/api/v1/palette"] = `{"default_project_dir":"/srv/farm","items":[]}`
	app.replies["/api/v1/capture"] = `{"spawned":true}`

	if err := app.run("shuttle_new_thread_with", typed("Sort the seeds"), tap("elm")); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(app.prompts[1].titles(), "|"); got != "elm|oak|The default agent" {
		t.Errorf("the agents read %q", got)
	}
	got := app.sent("/api/v1/capture")[0]
	if got["agent"] != "elm" || got["origin"] != "barn" || got["project_dir"] != nil || got["client_id"] != "client:phone" {
		t.Errorf("a thread for another host sent %v", got)
	}

	if err := app.run("shuttle_now", tap("New thread with…"), typed("Sort the seeds"), tap("oak")); err != nil {
		t.Fatal(err)
	}
	if got := app.sent("/api/v1/capture")[0]; got["agent"] != "oak" || got["project_dir"] != "/srv/farm" {
		t.Errorf("a thread for this host sent %v", got)
	}

	app.replies["/api/v1/capture"] = `{"spawned":false,"reason":"model_gone","message":"elm has no model."}`
	if err := app.run("shuttle_new_thread_with", typed("Sort the seeds"), tap("elm")); err != nil {
		t.Fatal(err)
	}
	if again := app.prompts[2]; again.spec["title"] != "Not started: elm has no model." || again.spec["value"] != "Sort the seeds" {
		t.Errorf("a refused start came back as %v", again)
	}
}

func TestRexPluginFilesANoteUnderAThread(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)
	app.replies["/api/v1/palette"] = `{"items":[],"focused":{"fiber_id":"01SEEDS","slug":"farm/seeds","title":"Seed list","origin":"barn"}}`
	app.replies["/api/v1/fiber/create"] = `{"id":"farm/harvest/x","uid":"01NOTE"}`

	if err := app.run("shuttle_note", typed("Prunes d’été: a crème\nAsk the mill first."), tap("Harvest notes")); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(app.prompts[1].titles(), "|"); got != "Seed list|Harvest notes|Fence survey" {
		t.Errorf("the places read %q", got)
	}
	got := app.sent("/api/v1/fiber/create")[0]
	if got["id"] != "farm/harvest/prunes-dete-a-creme" || got["name"] != "Prunes d’été: a crème" ||
		got["body"] != "Prunes d’été: a crème\nAsk the mill first." || got["origin"] != "barn" {
		t.Errorf("the note sent %v", got)
	}
	if said := app.prompts[2].titles(); said[0] != "Filed under Harvest notes" {
		t.Errorf("a filed note said %q", said)
	}

	app.replies["/api/v1/fiber/create"] = `{"error":"farm/harvest/plums exists"}`
	if err := app.run("shuttle_note", typed("Plums"), tap("Harvest notes")); err != nil {
		t.Fatal(err)
	}
	if again := app.prompts[2]; again.spec["title"] != "Not filed: farm/harvest/plums exists" || again.spec["value"] != "Plums" {
		t.Errorf("a refused note came back as %v", again)
	}
}

func TestRexPluginOpensTheNewThreadFormOnTheDeviceThatAsked(t *testing.T) {
	t.Parallel()
	app := newNowApp(t)

	if err := app.run("shuttle_new_thread_form"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(app.execs[len(app.execs)-1], " "); got != "rex open -C client:phone http://localhost:4000/desk?new=" {
		t.Errorf("the form opened with %q", got)
	}
	if len(app.calls) != 0 {
		t.Errorf("opening the form asked the daemon for %v first", app.calls)
	}
}

func TestRexPluginConfirmsBeforeStoppingALiveWorker(t *testing.T) {
	t.Parallel()
	livePalette := `{"focused":{"fiber_id":"01LIVE","title":"Harvest","live":true},"items":[
		{"id":"action:review:01LIVE","kind":"action","action":"review","title":"To review — Harvest","subtitle":"farm/harvest","fiber_id":"01LIVE","origin":"barn","stops_worker":true},
		{"id":"action:temper:01LIVE","kind":"action","action":"temper","title":"Temper — Harvest","subtitle":"farm/harvest","fiber_id":"01LIVE","origin":"barn","stops_worker":true},
		{"id":"action:new_session:01LIVE","kind":"action","action":"new_session","title":"New session — Harvest","subtitle":"farm/harvest","fiber_id":"01LIVE","origin":"barn","stops_worker":true}
	]}`
	idlePalette := `{"focused":{"fiber_id":"01LIVE","title":"Harvest","live":false},"items":[
		{"id":"action:review:01LIVE","kind":"action","action":"review","title":"To review — Harvest","subtitle":"farm/harvest","fiber_id":"01LIVE","origin":"barn"}
	]}`

	app := newRexApp(t, map[string]string{
		"/api/v1/palette":    livePalette,
		"/api/v1/transition": `{"invoked":true}`,
		"/api/v1/dispatch":   `{"spawned":true}`,
	})

	// Cancelling or picking the first row ("Keep running") stops nothing.
	if err := app.run("shuttle_review"); err != nil {
		t.Fatal(err)
	}
	if len(app.prompts) != 1 || app.prompts[0].titles()[0] != "Keep running" {
		t.Fatalf("expected Keep running first, got %+v", app.prompts)
	}
	if len(app.sent("/api/v1/transition")) != 0 {
		t.Fatalf("cancelled review still sent transition: %+v", app.sent("/api/v1/transition"))
	}

	if err := app.run("shuttle_review", tap("Keep running")); err != nil {
		t.Fatal(err)
	}
	if len(app.sent("/api/v1/transition")) != 0 {
		t.Fatalf("Keep running still sent transition: %+v", app.sent("/api/v1/transition"))
	}

	// Explicitly confirming sends the transition with actor attribution.
	if err := app.run("shuttle_review", tap("Close for review")); err != nil {
		t.Fatal(err)
	}
	got := app.sent("/api/v1/transition")
	if len(got) != 1 || got[0]["target"] != "awaitingReview" || got[0]["actor"] != "rex:palette" {
		t.Fatalf("confirmed review sent %+v", got)
	}

	// New session also asks before cutting a live worker.
	if err := app.run("shuttle_new_session", tap("Keep running")); err != nil {
		t.Fatal(err)
	}
	if len(app.sent("/api/v1/dispatch")) != 0 {
		t.Fatalf("cancelled new_session still dispatched: %+v", app.sent("/api/v1/dispatch"))
	}

	// Without a live worker, review proceeds immediately with actor attribution.
	app.replies["/api/v1/palette"] = idlePalette
	if err := app.run("shuttle_review"); err != nil {
		t.Fatal(err)
	}
	if len(app.prompts) != 0 {
		t.Fatalf("idle review prompted unnecessarily: %+v", app.prompts)
	}
	got = app.sent("/api/v1/transition")
	if len(got) != 1 || got[0]["target"] != "awaitingReview" || got[0]["actor"] != "rex:palette" {
		t.Fatalf("idle review sent %+v", got)
	}
}
