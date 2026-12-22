package shuttlecli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestConfiguredStoresFixtureParity runs the cases the daemon's
// Shuttle.PathListConfig is also held to, so the CLI reads the stores the
// daemon works from.
func TestConfiguredStoresFixtureParity(t *testing.T) {
	t.Parallel()
	data, err := os.ReadFile("../../daemon/test/fixtures/stores/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			Name   string   `json:"name"`
			Env    string   `json:"env"`
			File   string   `json:"file"`
			Expect []string `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("fixture has no cases")
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			home := t.TempDir()
			registry := filepath.Join(home, "stores.json")
			if err := os.WriteFile(registry, []byte(c.File), 0o600); err != nil {
				t.Fatal(err)
			}
			env.Set("HOME", home)
			env.Set("SHUTTLE_STORES", c.Env)
			env.Set("SHUTTLE_STORES_FILE", registry)

			got, err := newApp(env).configuredFeltStores()
			if c.Expect == nil {
				if err == nil {
					t.Fatalf("read %q from a malformed file", got)
				}
				return
			}
			want := make([]string, len(c.Expect))
			for i, store := range c.Expect {
				want[i] = strings.Replace(store, "~", home, 1)
			}
			if err != nil || !slices.Equal(got, want) {
				t.Fatalf("got %q, %v, want %q", got, err, want)
			}
		})
	}
}
