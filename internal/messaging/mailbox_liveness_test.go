package messaging

import (
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// startReceiver runs a stand-in harness process for a mailbox registration.
func startReceiver(t *testing.T) *exec.Cmd {
	t.Helper()
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})
	return cmd
}

func TestMailboxOfExitedReceiverLeavesDiscoveryAndRejects(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	receiver := startReceiver(t)
	if err := RegisterMailbox(env, "codex", "old-worker", "host", "/project", receiver.Process.Pid, true); err != nil {
		t.Fatal(err)
	}
	if err := RegisterMailbox(env, "codex", "live-worker", "host", "/project", os.Getpid(), true); err != nil {
		t.Fatal(err)
	}
	if got := mailboxSessions(env, "codex", "host"); len(got) != 2 {
		t.Fatalf("live receivers: %#v", got)
	}
	req := Request{Address: "shuttle://host/codex/old-worker", Text: "context", MessageID: "before"}
	if receipt, err := queueMailbox(env, Address{Host: "host", Harness: "codex", ID: "old-worker"}, req); err != nil || receipt.Status != StatusQueued {
		t.Fatalf("live receiver refused: %#v %v", receipt, err)
	}

	_ = receiver.Process.Kill()
	_, _ = receiver.Process.Wait()

	got := mailboxSessions(env, "codex", "host")
	if len(got) != 1 || got[0].ID != "live-worker" {
		t.Fatalf("exited receiver still discovered: %#v", got)
	}
	if MailboxAvailable(env, "codex", "old-worker", "host") {
		t.Fatal("exited receiver still advertised")
	}
	req.MessageID = "after"
	receipt, err := queueMailbox(env, Address{Host: "host", Harness: "codex", ID: "old-worker"}, req)
	if err == nil || receipt.Status != StatusRejected || ErrorCode(err) != "unavailable" || !strings.Contains(receipt.Detail, "no longer running") {
		t.Fatalf("exited receiver was not refused honestly: %#v %v", receipt, err)
	}
	if _, err := os.Stat(filepath.Join(mailboxDir(env, "codex", "old-worker"), "pending", mailboxKey("after")+".json")); !os.IsNotExist(err) {
		t.Fatalf("message queued for an exited receiver: %v", err)
	}
}

// Mutation: remove the missing-receiver/directory distinction in mailboxUnavailable.
func TestMailboxSessionEndDiffersFromNeverRegistered(t *testing.T) {
	t.Parallel()
	for _, harness := range []string{"claude", "codex", "pi"} {
		t.Run(harness, func(t *testing.T) {
			env := testEnv(t)
			if harness == "codex" {
				listener, err := net.Listen("tcp", "127.0.0.1:0")
				if err != nil {
					t.Fatal(err)
				}
				endpoint := "http://" + listener.Addr().String()
				_ = listener.Close()
				env.Set("SHUTTLE_DAEMON_URL", endpoint)
			}
			if err := RegisterMailbox(env, harness, "ended", "host", "/project", os.Getpid(), true); err != nil {
				t.Fatal(err)
			}
			if err := RegisterMailbox(env, harness, "ended", "host", "/project", os.Getpid(), false); err != nil {
				t.Fatal(err)
			}
			for _, wake := range []bool{false, true} {
				req := Request{Address: "shuttle://host/" + harness + "/ended", Text: "reply", MessageID: "ended-" + strconv.FormatBool(wake), Wake: wake}
				receipt, err := Send(context.Background(), env, "host", req)
				if harness == "codex" && wake {
					if err == nil || receipt.Status != StatusUnknown || receipt.Transport != "codex-terminal" {
						t.Fatalf("Codex wake did not report the terminal submission outcome: %#v %v", receipt, err)
					}
					continue
				}
				if harness == "codex" {
					if err == nil || receipt.Status != StatusRejected || !strings.Contains(receipt.Detail, "Codex receiver") {
						t.Fatalf("Codex context-only send did not require a live terminal receiver: %#v %v", receipt, err)
					}
					continue
				}
				if err == nil || receipt.Status != StatusRejected || !strings.Contains(receipt.Detail, "session has ended") || strings.Contains(receipt.Detail, "not registered") {
					t.Fatalf("ended: %#v %v", receipt, err)
				}
			}
			if got := mailboxUnavailable(env, harness, "never", "host"); !strings.Contains(got, "has not registered") {
				t.Fatalf("never registered: %s", got)
			}
			// A resumed registration is available again.
			if err := RegisterMailbox(env, harness, "ended", "host", "/project", os.Getpid(), true); err != nil {
				t.Fatal(err)
			}
			if !MailboxAvailable(env, harness, "ended", "host") {
				t.Fatal("resumed receiver remains ended")
			}
		})
	}
}

func TestMailboxRegistrationWithoutReceiverProcessIsNotLive(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir := mailboxDir(env, "codex", "legacy")
	if err := ensureDir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	legacy := `{"id":"legacy","host":"host","cwd":"/project","last_seen":1}`
	if err := os.WriteFile(filepath.Join(dir, "receiver.json"), []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	if got := mailboxSessions(env, "codex", "host"); len(got) != 0 {
		t.Fatalf("unverifiable registration discovered: %#v", got)
	}
	if MailboxAvailable(env, "codex", "legacy", "host") {
		t.Fatal("unverifiable registration advertised")
	}
}

func TestMailboxRegistrationWithInitPIDIsNotLive(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir := mailboxDir(env, "antigravity", "reparented")
	if err := ensureDir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	start := processStartToken(1)
	if start == "" {
		start = "1"
	}
	raw := `{"id":"reparented","host":"host","cwd":"/project","last_seen":1,"pid":1,"start":"` + start + `"}`
	if err := os.WriteFile(filepath.Join(dir, "receiver.json"), []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	if got := mailboxSessions(env, "antigravity", "host"); len(got) != 0 {
		t.Fatalf("PID 1 registration discovered as live: %#v", got)
	}
	if MailboxAvailable(env, "antigravity", "reparented", "host") {
		t.Fatal("PID 1 registration advertised as available")
	}
	if !mailboxReceiverEnded(env, "antigravity", "reparented", "host") {
		t.Fatal("PID 1 registration was not treated as ended")
	}
	if got := DetectProcessSender(env, "host"); got != "" {
		t.Fatalf("DetectProcessSender matched PID 1 registration: %q", got)
	}
}

func TestRegisterMailboxRefusesAReceiverThatIsNotRunning(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	receiver := startReceiver(t)
	pid := receiver.Process.Pid
	_ = receiver.Process.Kill()
	_, _ = receiver.Process.Wait()
	for _, candidate := range []int{0, -1, 1, pid} {
		if err := RegisterMailbox(env, "claude", "s", "host", "/", candidate, true); err == nil {
			t.Fatalf("registered receiver pid %d", candidate)
		}
	}
	if HookPIDIsAncestor(1) {
		t.Fatal("HookPIDIsAncestor accepted PID 1")
	}
	if _, err := os.Stat(filepath.Join(mailboxDir(env, "claude", "s"), "receiver.json")); !os.IsNotExist(err) {
		t.Fatalf("registration written for a missing receiver: %v", err)
	}
}

func TestRegisterMailboxCannotTakeOverAnotherLiveReceiver(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	receiver := startReceiver(t)
	if err := RegisterMailbox(env, "pi", "bob", "host", "/bob", receiver.Process.Pid, true); err != nil {
		t.Fatal(err)
	}
	if err := RegisterMailbox(env, "pi", "bob", "host", "/attacker", os.Getpid(), true); err == nil || ErrorCode(err) != "unavailable" {
		t.Fatalf("hijack registration error = %v", err)
	}
	got, err := mailboxRegistrationFor(env, "pi", "bob")
	if err != nil || got.PID != receiver.Process.Pid || got.CWD != "/bob" {
		t.Fatalf("live registration changed: %#v, %v", got, err)
	}
	// The owning receiver may refresh its registration, including after a
	// normal hook restart in the same live process.
	if err := RegisterMailbox(env, "pi", "bob", "host", "/bob", receiver.Process.Pid, true); err != nil {
		t.Fatalf("owner could not refresh registration: %v", err)
	}
	_ = receiver.Process.Kill()
	_, _ = receiver.Process.Wait()
	restarted := startReceiver(t)
	if restarted.Process.Pid == receiver.Process.Pid {
		t.Fatal("restart reused the old receiver pid")
	}
	if err := RegisterMailbox(env, "pi", "bob", "host", "/bob", restarted.Process.Pid, true); err != nil {
		t.Fatalf("new receiver could not register after the old process exited: %v", err)
	}
}

func TestConcurrentMailboxRegistrationsHaveOneLiveOwner(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	first, second := startReceiver(t), startReceiver(t)
	start := make(chan struct{})
	errs := make(chan error, 2)
	for _, receiver := range []*exec.Cmd{first, second} {
		go func(receiver *exec.Cmd) {
			<-start
			errs <- RegisterMailbox(env, "pi", "racing", "host", "/project", receiver.Process.Pid, true)
		}(receiver)
	}
	close(start)
	accepted := 0
	for range 2 {
		if err := <-errs; err == nil {
			accepted++
		}
	}
	if accepted != 1 {
		t.Fatalf("concurrent registrations accepted %d owners", accepted)
	}
	got, err := mailboxRegistrationFor(env, "pi", "racing")
	if err != nil || !got.live() {
		t.Fatalf("winning registration is not live: %#v, %v", got, err)
	}
}

func TestHookPIDIsAncestorRejectsSelfAndUnrelatedPID(t *testing.T) {
	t.Parallel()
	if HookPIDIsAncestor(os.Getpid()) {
		t.Fatal("hook accepted itself as its own ancestor")
	}
	if HookPIDIsAncestor(2147483647) {
		t.Fatal("hook accepted an unrelated nonexistent process")
	}
}

func TestProcessParentMatchesGetppid(t *testing.T) {
	t.Parallel()
	ppid, name, ok := processParent(os.Getpid())
	if !ok || ppid != os.Getppid() || name == "" || !strings.HasPrefix(filepath.Base(os.Args[0]), name) {
		t.Fatalf("processParent(self) = %d %q %v; want ppid %d, name prefixing %q", ppid, name, ok, os.Getppid(), filepath.Base(os.Args[0]))
	}
	if start := processStartToken(os.Getpid()); start == "" || !processAlive(os.Getpid(), start) {
		t.Fatalf("own start token %q does not verify", start)
	}
	if processAlive(os.Getpid(), "not-a-start-token") {
		t.Fatal("a mismatched start token verified")
	}
}

// TestHookReceiverPIDSkipsShells runs this test binary as a stand-in harness
// that launches a hook through shells which cannot exec it away: `sh -c`, and
// `sh -c` running a shebang script the way the plugin runs `hooks/event.sh`.
// Linux names a script's process after the script (`event.sh`), not its
// interpreter. The hook must name the harness, not either shell.
func TestHookReceiverPIDSkipsShells(t *testing.T) {
	t.Parallel()
	switch os.Getenv("SHUTTLE_TEST_HOOK_ROLE") {
	case "hook":
		os.Stdout.WriteString(strconv.Itoa(HookReceiverPID()) + " " + strconv.Itoa(os.Getppid()) + "\n")
		return
	case "harness":
		script := filepath.Join(t.TempDir(), "event.sh")
		body := "#!/bin/sh\n\"$SHUTTLE_TEST_HOOK_BIN\" -test.run='^TestHookReceiverPIDSkipsShells$'; status=$?; exit $status\n"
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		for name, command := range map[string]string{
			"sh -c":          `"$SHUTTLE_TEST_HOOK_BIN" -test.run='^TestHookReceiverPIDSkipsShells$'; status=$?; exit $status`,
			"shebang script": `"$0"; status=$?; exit $status`,
		} {
			cmd := exec.Command("/bin/sh", "-c", command, script)
			cmd.Env = append(os.Environ(), "SHUTTLE_TEST_HOOK_ROLE=hook", "SHUTTLE_TEST_HOOK_BIN="+os.Args[0])
			out, err := cmd.Output()
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			fields := strings.Fields(strings.SplitN(string(out), "\n", 2)[0])
			if len(fields) != 2 || fields[1] == strconv.Itoa(os.Getpid()) {
				t.Fatalf("%s: hook output %q: no shell stood between harness %d and hook", name, out, os.Getpid())
			}
			if fields[0] != strconv.Itoa(os.Getpid()) {
				t.Fatalf("%s: hook named %s; harness is %d", name, fields[0], os.Getpid())
			}
		}
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestHookReceiverPIDSkipsShells$", "-test.v")
	cmd.Env = append(os.Environ(), "SHUTTLE_TEST_HOOK_ROLE=harness")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("harness: %v\n%s", err, out)
	}
}

func TestSendToExitedHookReceiverIsRejectedNotQueued(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	receiver := startReceiver(t)
	if err := RegisterMailbox(env, "codex", "gone", "host", "/", receiver.Process.Pid, true); err != nil {
		t.Fatal(err)
	}
	_ = receiver.Process.Kill()
	_, _ = receiver.Process.Wait()
	receipt, err := Send(context.Background(), env, "host", Request{Address: "shuttle://host/codex/gone", Text: "hi", MessageID: "m"})
	if err == nil || receipt.Status != StatusRejected {
		t.Fatalf("context-only send to exited receiver: %#v %v", receipt, err)
	}
}
