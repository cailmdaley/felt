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
	// replies maps a daemon path, without its query, to its JSON answer.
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
			result["ok"], result["stderr"] = false, "404 "+target.Path
		}
		result["stdout"] = reply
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

	for _, action := range []string{"shuttle_desk", "shuttle_map", "shuttle_channels"} {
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

func TestRexPluginSaysWhenAJumpMovedNothing(t *testing.T) {
	t.Parallel()
	app := newRexApp(t, map[string]string{"/api/v1/palette": phonePalette})

	for answer, want := range map[string]string{
		`{"went":false,"place":"live"}`: "Rex could not show Harvest notes",
		`{"went":false,"place":"none"}`: "There is nothing to show for Harvest notes",
	} {
		app.replies["/api/v1/go"] = answer
		if err := app.run("shuttle_palette", tap("Harvest notes")); err != nil {
			t.Fatal(err)
		}
		if got := app.prompts[len(app.prompts)-1].titles(); strings.Join(got, "|") != want {
			t.Errorf("%s said %q, want %q", answer, got, want)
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
