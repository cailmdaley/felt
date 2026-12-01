package shuttlecli

import (
	"reflect"
	"strings"
	"testing"
)

func TestMeetingStartPinsTheNamedCard(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	var got map[string]any
	serveDaemon(t, env, speechDaemon(t, "/api/v1/voice", 200, `{"mode":"meeting","target":{"fiber_id":"loom/x","name":"Weekly sync"},"recorder":"mac"}`, &got))
	out, _, err := executeIn(t, env, "", "meeting", "start", "--fiber", "loom/x")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"meeting": true, "target": map[string]any{"fiber_id": "loom/x"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("request %v, want %v", got, want)
	}
	if out != "Meeting on Weekly sync, recording on mac\n" {
		t.Fatalf("stdout %q", out)
	}
}

func TestMeetingEndFollowsAgain(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, response, want string
	}{
		{"ended following", `{"mode":"following","meeting_ended":true}`, "Meeting ended; Listen is following\n"},
		{"no meeting following", `{"mode":"following","meeting_ended":false}`, "No meeting; Listen is following\n"},
		{"absent following", `{"mode":"following"}`, "No meeting; Listen is following\n"},
		{"ended off", `{"mode":"off","meeting_ended":true}`, "Meeting ended; Listen is off\n"},
		{"no meeting off", `{"mode":"off"}`, "No meeting; Listen is off\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			var got map[string]any
			serveDaemon(t, env, speechDaemon(t, "/api/v1/voice", 200, tc.response, &got))
			out, _, err := executeIn(t, env, "", "meeting", "end")
			if err != nil {
				t.Fatal(err)
			}
			if want := map[string]any{"meeting": false}; !reflect.DeepEqual(got, want) {
				t.Fatalf("request %v, want %v", got, want)
			}
			if out != tc.want {
				t.Fatalf("stdout %q, want %q", out, tc.want)
			}
		})
	}
}

func TestMeetingStartWithoutAWorkerAsksForAFiber(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	_, _, err := executeIn(t, env, "", "meeting", "start")
	if err == nil || !strings.HasSuffix(err.Error(), "(or pass --fiber)") {
		t.Fatalf("err %v", err)
	}
}
