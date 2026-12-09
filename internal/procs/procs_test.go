package procs

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

// A CLI started on a wide machine runs at most Max wide; an explicit GOMAXPROCS is kept.
func TestCapsSchedulerUnlessGOMAXPROCSIsSet(t *testing.T) {
	if os.Getenv("PROCS_CHILD") == "1" {
		return
	}
	for _, tc := range []struct {
		env  string
		want int
	}{{"", Max}, {"GOMAXPROCS=12", 12}} {
		cmd := exec.Command(os.Args[0], "-test.run=TestPrintWidth", "-test.v")
		cmd.Env = append(os.Environ(), "PROCS_CHILD=1")
		if tc.env != "" {
			cmd.Env = append(cmd.Env, tc.env)
		} else {
			cmd.Env = append(cmd.Env, "GOMAXPROCS=")
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v\n%s", tc.env, err, out)
		}
		got := width(string(out))
		if tc.env == "" && got > Max {
			t.Errorf("unset GOMAXPROCS: width %d, want at most %d", got, Max)
		}
		if tc.env != "" && got != tc.want {
			t.Errorf("%s: width %d, want %d", tc.env, got, tc.want)
		}
	}
}

func TestPrintWidth(t *testing.T) {
	if os.Getenv("PROCS_CHILD") != "1" {
		t.Skip("child only")
	}
	t.Logf("width=%d", runtime.GOMAXPROCS(0))
}

func width(out string) int {
	i := strings.Index(out, "width=")
	if i < 0 {
		return -1
	}
	n, _ := strconv.Atoi(strings.Fields(out[i+6:])[0])
	return n
}
