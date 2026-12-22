package shuttlecli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestShuttleLua runs the Rex actions in shuttle.lua against a stand-in for
// Rex's Lua API.
func TestShuttleLua(t *testing.T) {
	t.Parallel()

	lua := ""
	for _, name := range []string{"lua5.4", "lua"} {
		if path, err := exec.LookPath(name); err == nil {
			lua = path
			break
		}
	}
	if lua == "" {
		if os.Getenv("FELT_REQUIRE_LUA") != "" {
			t.Fatal("no Lua interpreter on PATH")
		}
		t.Skip("no Lua interpreter on PATH")
	}

	out, err := exec.Command(lua,
		filepath.Join("testdata", "shuttle_lua_test.lua"),
		filepath.Join("..", "..", "daemon", "share", "rex", "shuttle.lua"),
	).CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "ok" {
		t.Fatalf("%v\n%s", err, out)
	}
}
