//go:build linux

package messaging

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func processAlive(pid int, start string) bool {
	if pid <= 0 {
		return false
	}
	actual, dead, ok := linuxProcessStat(pid)
	if ok {
		if dead {
			return false
		}
		if start != "" {
			return actual == start
		}
		return true
	}
	if start != "" {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func processSignalZero(pid int) error {
	if _, dead, ok := linuxProcessStat(pid); ok && dead {
		return syscall.ESRCH
	}
	return syscall.Kill(pid, 0)
}

func processTTYDev(pid int) (int32, bool) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, false
	}
	return linuxTTYDev(string(b))
}

// linuxTTYDev reads tty_nr (field 7) after the final closing parenthesis of
// comm, which may itself contain spaces and parentheses. The suffix starts
// at field 3 (state), so tty_nr is index 4. Zero means no controlling tty.
func linuxTTYDev(stat string) (int32, bool) {
	closeParen := strings.LastIndexByte(stat, ')')
	if closeParen < 0 {
		return 0, false
	}
	fields := strings.Fields(stat[closeParen+1:])
	if len(fields) <= 4 {
		return 0, false
	}
	dev, err := strconv.ParseInt(fields[4], 10, 32)
	return int32(dev), err == nil && dev != 0
}

func processTTYPath(pid int, euid int, dev int32) string {
	for _, fd := range []string{"0", "1", "2"} {
		path, err := os.Readlink("/proc/" + strconv.Itoa(pid) + "/fd/" + fd)
		if err == nil && (strings.HasPrefix(path, "/dev/pts/") || strings.HasPrefix(path, "/dev/tty")) && matchesTTY(path, euid, dev) {
			return path
		}
	}
	// An agent can redirect all three standard streams while retaining its
	// controlling terminal, so the fd links are only a fast path.
	return findTTY("/dev/pts/*", euid, dev)
}

func processStartToken(pid int) string {
	start, dead, ok := linuxProcessStat(pid)
	if !ok || dead {
		return ""
	}
	return start
}

// processParent reads the parent pid (field 4) of pid from /proc/<pid>/stat
// and names the program it runs: the basename of /proc/<pid>/exe, falling back
// to the command name (field 2) when the link cannot be read. The command name
// alone misnames a shell running a script: Linux sets it to the script's
// basename (`event.sh`), while exe names the interpreter.
func processParent(pid int) (int, string, bool) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, "", false
	}
	s := string(b)
	openParen := strings.IndexByte(s, '(')
	closeParen := strings.LastIndexByte(s, ')')
	if openParen < 0 || closeParen < openParen {
		return 0, "", false
	}
	fields := strings.Fields(s[closeParen+1:])
	if len(fields) < 2 {
		return 0, "", false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0, "", false
	}
	if exe, err := os.Readlink("/proc/" + strconv.Itoa(pid) + "/exe"); err == nil {
		return ppid, filepath.Base(strings.TrimSuffix(exe, " (deleted)")), true
	}
	return ppid, s[openParen+1 : closeParen], true
}

// linuxProcessStat reads field 3 (state) and field 22 (starttime) from
// /proc/<pid>/stat.
func linuxProcessStat(pid int) (start string, dead bool, ok bool) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return "", false, false
	}
	return parseLinuxProcessStat(string(b))
}

// parseLinuxProcessStat parses state (field 3) and starttime (field 22) from
// /proc/<pid>/stat. The command name is parenthesized and may itself contain
// spaces or parentheses, so split only after its final closing parenthesis.
// Zombie ("Z") and dead ("X"/"x") processes are reported as dead.
func parseLinuxProcessStat(stat string) (start string, dead bool, ok bool) {
	closeParen := strings.LastIndexByte(stat, ')')
	if closeParen < 0 {
		return "", false, false
	}
	fields := strings.Fields(stat[closeParen+1:])
	// The suffix starts at field 3 (state), so starttime (field 22) is index 19.
	if len(fields) <= 19 {
		return "", false, false
	}
	switch fields[0] {
	case "Z", "X", "x":
		return "", true, true
	default:
		return fields[19], false, true
	}
}
