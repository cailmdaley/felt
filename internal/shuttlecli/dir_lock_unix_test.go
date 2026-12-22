//go:build !windows

package shuttlecli

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// dirLock runs scripts/dir-lock.sh, which guards the build and the suite slot,
// as a host of the given name.
type dirLock struct {
	t      *testing.T
	script string
	path   string
	bins   map[string]string
}

func newDirLock(t *testing.T, hosts ...string) *dirLock {
	t.Helper()
	script, err := filepath.Abs("../../scripts/dir-lock.sh")
	if err != nil {
		t.Fatal(err)
	}
	l := &dirLock{t: t, script: script, path: filepath.Join(t.TempDir(), "locks", "test.lock"), bins: map[string]string{}}
	for _, host := range hosts {
		l.bins[host] = t.TempDir()
		sysenvtest.LinkScript(t, filepath.Join(l.bins[host], "hostname"), "echo "+host+"\n")
	}
	return l
}

func (l *dirLock) command(host, body string) *exec.Cmd {
	cmd := exec.Command("sh", l.script, "test-lock", "TEST_LOCK_HELD", l.path, "held by %s", "--", "sh", "-c", body)
	cmd.Env = append(os.Environ(), "TEST_LOCK_HELD=", "PATH="+l.bins[host]+":"+os.Getenv("PATH"))
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

// abandon takes the lock on host and kills the holder outright, so the lock
// outlives it.
func (l *dirLock) abandon(host string) {
	l.t.Helper()
	cmd := l.command(host, "echo held; exec sleep 60")
	out, err := cmd.StdoutPipe()
	if err != nil {
		l.t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		l.t.Fatal(err)
	}
	line, readErr := bufio.NewReader(out).ReadString('\n')
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
		l.t.Fatal(err)
	}
	_ = cmd.Wait()
	if readErr != nil || line != "held\n" {
		l.t.Fatalf("holder never took the lock: %q %v", line, readErr)
	}
	if _, err := os.Lstat(l.path); err != nil {
		l.t.Fatalf("a killed holder must leave its lock: %v", err)
	}
}

// refused starts a waiter on host, waits until it says whom it waits for,
// then interrupts it, and returns what it said.
func (l *dirLock) refused(host string) string {
	l.t.Helper()
	cmd := l.command(host, "echo ran")
	var ran strings.Builder
	cmd.Stdout = &ran
	stderr, err := cmd.StderrPipe()
	if err != nil {
		l.t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		l.t.Fatal(err)
	}
	line, readErr := bufio.NewReader(stderr).ReadString('\n')
	_ = syscall.Kill(cmd.Process.Pid, syscall.SIGTERM)
	_ = cmd.Wait()
	if readErr != nil || ran.String() != "" {
		l.t.Fatalf("waiter ran or kept silent: message %q (%v), output %q", line, readErr, ran.String())
	}
	return line
}

// Every waiter sees the same dead holder at once. Breaking its lock must let
// exactly one through at a time: a slow waiter that removed its successor's
// lock would put two in the critical section.
func TestDirLockAdmitsOneAtATimePastADeadHolder(t *testing.T) {
	t.Parallel()
	for _, round := range []string{"a", "b", "c", "d"} {
		t.Run(round, func(t *testing.T) {
			t.Parallel()
			l := newDirLock(t, "node-a")
			l.abandon("node-a")
			inside := filepath.Join(t.TempDir(), "inside")
			const waiters = 5
			var wg sync.WaitGroup
			for range waiters {
				wg.Add(1)
				go func() {
					defer wg.Done()
					body := `mkdir "` + inside + `" || exit 9; sleep 0.02; rmdir "` + inside + `"`
					if out, err := l.command("node-a", body).CombinedOutput(); err != nil {
						t.Errorf("waiter: %v: %s", err, out)
					}
				}()
			}
			wg.Wait()
			left, err := os.ReadDir(filepath.Dir(l.path))
			if err != nil || len(left) != 0 {
				t.Errorf("locks left behind: %v %v", left, err)
			}
		})
	}
}

// Cluster nodes share a home directory, where a holder's PID says nothing to
// another node. The dead PID there is alive somewhere else as far as this node
// can tell, so it waits; the holder's own node still breaks the lock.
func TestDirLockNeverJudgesAnotherHostsHolder(t *testing.T) {
	t.Parallel()
	l := newDirLock(t, "node-a", "node-b")
	l.abandon("node-a")
	if said := l.refused("node-b"); !strings.Contains(said, "on node-a") {
		t.Errorf("waiter must name the holder's host: %q", said)
	}
	if out, err := l.command("node-a", "echo ran").Output(); err != nil || string(out) != "ran\n" {
		t.Errorf("holder's own host must break the lock: %q %v", out, err)
	}
}

// A checkout from before the owner was part of the name locks with mkdir, and
// can be between that and writing its pid file.
func TestDirLockWaitsBehindADirectoryLock(t *testing.T) {
	t.Parallel()
	l := newDirLock(t, "node-a")
	if err := os.MkdirAll(l.path, 0o755); err != nil {
		t.Fatal(err)
	}
	l.refused("node-a")
	entries, err := os.ReadDir(l.path)
	if err != nil || len(entries) != 0 {
		t.Errorf("waiter must leave the directory as it was: %v %v", entries, err)
	}
}

func TestDirLockHoldsForItsCommandAndPassesItsStatus(t *testing.T) {
	t.Parallel()
	l := newDirLock(t, "node-a")
	nested := `[ -L "` + l.path + `" ] && sh "` + l.script + `" test-lock TEST_LOCK_HELD "` + l.path + `" "held by %s" -- sh -c 'exit 7'`
	err := l.command("node-a", nested).Run()
	if code, ok := err.(*exec.ExitError); !ok || code.ExitCode() != 7 {
		t.Errorf("nested command must run under the held lock and pass its status: %v", err)
	}
	if _, err := os.Lstat(l.path); !os.IsNotExist(err) {
		t.Errorf("lock must be released after a failing command: %v", err)
	}
}
