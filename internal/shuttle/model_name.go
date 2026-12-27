package shuttle

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// ModelName is the model rec launches, with its version, as a person says it:
// "Opus 5.6", "Gemini 4 Neon". An alias whose release is not known here keeps
// the registry's own spelling ("opus").
func (r *AgentRegistry) ModelName(rec AgentRecord) string {
	var env *sysenv.Env
	var claude map[string]string
	if r != nil {
		env = r.env
		if r.claudeAliases != nil {
			claude = r.claudeAliases()
		}
	}
	if id := claude[rec.Model]; id != "" && rec.CLI == "claude" {
		return modelName(id)
	}
	return modelName(resolveModelFamily(env, rec))
}

// claudeAliases maps each Claude Code alias ("opus") to the model id it
// launches on this host, read from the catalog Claude Code caches at every
// start. The catalog is made for the installed version and lists the release
// that version runs first in its family. Its `provider_alias_targets` is not
// used: it names the newest release even for a version that launches an older one.
func claudeAliases(env *sysenv.Env) map[string]string {
	dir := filepath.Join(homeDir(env, "CLAUDE_CONFIG_DIR", ".claude"), "cache", "model-catalog")
	paths, _ := filepath.Glob(filepath.Join(dir, "*-cc.json"))
	var newest struct {
		FetchedAt int64 `json:"fetchedAt"`
		Catalog   struct {
			Config struct {
				Models []struct {
					ID      string `json:"id"`
					Section string `json:"section"`
					Runtime struct {
						Family string `json:"family"`
					} `json:"runtime"`
				} `json:"models"`
			} `json:"config"`
		} `json:"catalog"`
	}
	// One file per signed-in account; the last fetched is the one in use.
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		read := newest
		read.FetchedAt, read.Catalog.Config.Models = 0, nil
		if json.Unmarshal(data, &read) == nil && read.FetchedAt > newest.FetchedAt {
			newest = read
		}
	}
	aliases := map[string]string{}
	for _, m := range newest.Catalog.Config.Models {
		if m.Section == "main" && aliases[m.Runtime.Family] == "" {
			aliases[m.Runtime.Family] = m.ID
		}
	}
	return aliases
}

var (
	modelVersion = regexp.MustCompile(`^\d+(\.\d+)*$`)
	modelDate    = regexp.MustCompile(`^\d{8}$`)
)

// modelName spells a model id for a person: "claude-opus-5-5" and
// "claude-opus-5.5" are both "Opus 5.5". An id with no version in it is
// returned as it is.
func modelName(id string) string {
	var words []string
	versioned := false
	parts := strings.Split(strings.TrimPrefix(id[strings.LastIndex(id, "/")+1:], "claude-"), "-")
	for i, part := range parts {
		switch {
		case part == "" || modelDate.MatchString(part):
		case modelVersion.MatchString(part):
			versioned = true
			if i > 0 && modelVersion.MatchString(parts[i-1]) {
				words[len(words)-1] += "." + part
			} else {
				words = append(words, part)
			}
		case part == "gpt" || part == "glm":
			words = append(words, strings.ToUpper(part))
		default:
			words = append(words, strings.ToUpper(part[:1])+part[1:])
		}
	}
	if !versioned {
		return id
	}
	return strings.Join(words, " ")
}
