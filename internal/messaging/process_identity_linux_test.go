//go:build linux

package messaging

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

func TestParseLinuxProcessStatRejectsZombies(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		stat      string
		wantStart string
		wantDead  bool
		wantOK    bool
	}{
		{
			name:      "sleeping process with parens in comm",
			stat:      "123 (claude (1)) S 1 123 123 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 987654 1 1",
			wantStart: "987654",
			wantDead:  false,
			wantOK:    true,
		},
		{
			name:     "zombie process",
			stat:     "3005380 (claude) Z 1 3005380 3005380 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0",
			wantDead: true,
			wantOK:   true,
		},
		{
			name:     "dead X process",
			stat:     "99 (claude) X 1 99 99 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0",
			wantDead: true,
			wantOK:   true,
		},
		{
			name:     "dead x process",
			stat:     "99 (claude) x 1 99 99 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0",
			wantDead: true,
			wantOK:   true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			start, dead, ok := parseLinuxProcessStat(tc.stat)
			if start != tc.wantStart || dead != tc.wantDead || ok != tc.wantOK {
				t.Fatalf("parseLinuxProcessStat = (%q, %v, %v); want (%q, %v, %v)", start, dead, ok, tc.wantStart, tc.wantDead, tc.wantOK)
			}
		})
	}
}

func TestZombieProcessIsNotAlive(t *testing.T) {
	t.Parallel()
	// Start a child that exits immediately and leave it unreaped so Linux
	// holds it as a zombie until Wait().
	cmd := exec.Command("/bin/true")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Wait() }()
	pid := cmd.Process.Pid

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, dead, ok := linuxProcessStat(pid)
		if ok && dead {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	_, dead, ok := linuxProcessStat(pid)
	if !ok || !dead {
		t.Fatalf("expected child %d to become zombie; got dead=%v ok=%v", pid, dead, ok)
	}
	if processAlive(pid, "") {
		t.Fatalf("processAlive(%d, \"\") = true for zombie", pid)
	}
	if processAlive(pid, "1") {
		t.Fatalf("processAlive(%d, \"1\") = true for zombie", pid)
	}
	if tok := processStartToken(pid); tok != "" {
		t.Fatalf("processStartToken(%d) = %q for zombie; want empty", pid, tok)
	}
	if id := ProbeProcessIdentity(pid); id.Status != "gone" {
		t.Fatalf("ProbeProcessIdentity(%d) = %+v; want status gone", pid, id)
	}
}

func TestClaudeDiscoverDropsZombiePID(t *testing.T) {
	t.Parallel()
	cmd := exec.Command("/bin/true")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Wait() }()
	zombiePID := cmd.Process.Pid
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, dead, ok := linuxProcessStat(zombiePID); ok && dead {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, dead, ok := linuxProcessStat(zombiePID); !ok || !dead {
		t.Fatalf("expected child %d to become zombie", zombiePID)
	}

	dir := t.TempDir()
	bin := filepath.Join(dir, "claude")
	script := fmt.Sprintf("#!/bin/sh\ncat <<'JSON'\n[{\"pid\":%d,\"sessionId\":\"zombie-sess\",\"status\":\"busy\",\"cwd\":\"/tmp\"},{\"pid\":%d,\"sessionId\":\"live-sess\",\"status\":\"idle\",\"cwd\":\"/tmp\"}]\nJSON\n", zombiePID, os.Getpid())
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	env := sysenv.New(dir, []string{
		"PATH=" + dir + ":" + os.Getenv("PATH"),
		"SHUTTLE_DATA_DIR=" + filepath.Join(dir, "data"),
	})
	sessions, err := (claudeAdapter{}).discover(context.Background(), env, "hub")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if len(sessions) != 1 || sessions[0].ID != "live-sess" {
		t.Fatalf("discover returned %+v; want only live-sess", sessions)
	}
}
