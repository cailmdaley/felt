// Package felt provides the core data structures and operations for the felt task tracker.
package felt

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"path"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oklog/ulid/v2"
	"gopkg.in/yaml.v3"
)

// ParseMode controls how much of a fiber file gets parsed.
type ParseMode int

const (
	ParseMetadataOnly ParseMode = iota
	ParseFull
)

// Status constants
const (
	StatusOpen   = "open"
	StatusActive = "active"
	StatusClosed = "closed"
)

// DataFlowInputRef is one data-flow edge: an `inputs:` entry naming its
// source in `from:`. The entry's `id:` is an optional label; Index is its
// position in the sequence, which locates an unlabelled entry.
type DataFlowInputRef struct {
	InputID string
	From    string
	Index   int
}

// Path locates the entry's `from:` for an issue: by its id when it has one,
// else by its position.
func (r DataFlowInputRef) Path() string {
	if r.InputID != "" {
		return "inputs." + r.InputID + ".from"
	}
	return fmt.Sprintf("inputs[%d].from", r.Index)
}

type BodyRef struct {
	Target   string `json:"target"`
	Fragment string `json:"fragment,omitempty"`
}

// Felt represents a single fiber.
type Felt struct {
	// ID is the slug/path address felt commands use. UID is the intrinsic
	// frontmatter `id` minted once for federation/dispatch consumers.
	ID        string    `yaml:"-" json:"id"`
	UID       string    `yaml:"id,omitempty" json:"uid,omitempty"`
	Name      string    `yaml:"name" json:"name"`
	Status    string    `yaml:"status,omitempty" json:"status,omitempty"`
	Tags      []string  `yaml:"tags,omitempty" json:"tags,omitempty"`
	CreatedAt time.Time `yaml:"created-at" json:"created_at"`
	// UpdatedAt is the git-durable recency anchor — the last time felt itself
	// recorded a content write (add/edit). Unlike file mtime it survives the
	// clone/checkout/reorg rewrites that cross-machine git sync inflicts, so a
	// fresh clone can still seed recency from a real last-touched time.
	// Pointer + omitempty:
	// absent on fibers never touched since the field shipped, where recency
	// falls back to created-at.
	UpdatedAt   *time.Time `yaml:"updated-at,omitempty" json:"updated_at,omitempty"`
	ClosedAt    *time.Time `yaml:"closed-at,omitempty" json:"closed_at,omitempty"`
	Outcome     string     `yaml:"outcome,omitempty" json:"outcome,omitempty"`
	OutcomeAt   *time.Time `yaml:"outcome-at,omitempty" json:"outcome_at,omitempty"`
	Due         *time.Time `yaml:"due,omitempty" json:"due,omitempty"`
	Description string     `yaml:"description,omitempty" json:"description,omitempty"`
	// Role names who is responsible for open work: `<office>` or
	// `<office>/<person>`, the person being the last segment (see RolePerson).
	// Create stamps an open fiber with `<person>` from git config felt.person
	// (see StampRole); handing work over is editing it.
	Role string `yaml:"role,omitempty" json:"role,omitempty"`
	// ExtraFields holds all non-native top-level frontmatter keys. felt does
	// not parse or validate their semantics; it preserves them on round-trip
	// and surfaces them in JSON so downstream tools can own their contracts.
	ExtraFields map[string]*yaml.Node `yaml:"-" json:"-"`
	// ExtraFieldOrder records the document order of ExtraFields keys so Marshal
	// can replay it. A map alone has no stable iteration order, so without this
	// every write would re-emit extra fields in a random order (churn). New keys
	// from SetExtraField append here; deletes remove. Keys present in the map but
	// absent here are emitted last, sorted, as a defensive fallback.
	ExtraFieldOrder []string  `yaml:"-" json:"-"`
	Body            string    `yaml:"-" json:"body,omitempty"`
	ModifiedAt      time.Time `yaml:"-" json:"modified_at,omitempty"` // populated from file stat
	// Path is the absolute, symlink-resolved on-disk location of the fiber's
	// markdown file — the canonical "where the bytes are". Populated at the
	// read chokepoint from the discovered/known file path, never reconstructed
	// from the id. Surfaced in JSON so federation/dispatch consumers carry the
	// path instead of reverse-deriving it from the slug across filesystem
	// layouts. Not part of frontmatter (yaml:"-").
	Path string `yaml:"-" json:"path,omitempty"`
	// ReportPath is the absolute, symlink-resolved location of the fiber's
	// companion page (CompanionNames) beside its markdown file, or "" when
	// there is none. Populated during the list-time
	// walk (which already reads the directory's entries) rather than a
	// per-fiber stat; empty on single-fiber reads that bypass the walk.
	ReportPath string `yaml:"-" json:"report_path,omitempty"`
	// EntryPoint is true when the fiber lives as a bare `.felt/<slug>.md`
	// at the .felt/ root — the project's entry-point / root fiber.
	// Distinguishes the root from top-level folder fibers; both have
	// unslashed IDs, only EntryPoint tells them apart.
	EntryPoint bool `yaml:"-" json:"entry_point,omitempty"`
	// jsonOverrides replaces selected top-level fields in JSON output without
	// changing frontmatter or the persisted fiber.
	jsonOverrides map[string]any
}

// SetJSONField replaces one top-level field in the JSON representation without
// changing the fiber's frontmatter or persisted form.
func (f *Felt) SetJSONField(key string, value any) {
	if f.jsonOverrides == nil {
		f.jsonOverrides = make(map[string]any)
	}
	f.jsonOverrides[key] = value
}

// JSONField returns a top-level field override, if one has been set.
func (f *Felt) JSONField(key string) (any, bool) {
	value, ok := f.jsonOverrides[key]
	return value, ok
}

// MarshalJSON implements custom JSON marshaling for Felt. The default behavior
// (omitting ExtraFields entirely via json:"-") would lose tool-owned
// frontmatter namespaces such as `shuttle:` and `tempered:` — the exact data
// the round-trip-the-bytes contract promises to preserve.
//
// We expand ExtraFields as flat top-level JSON keys, mirroring how they
// appear in the YAML frontmatter. Each yaml.Node is decoded into a generic
// interface{} so json.Marshal can render it as native JSON (maps as objects,
// sequences as arrays, scalars as their natural types). felt does not
// validate or interpret these values — it only round-trips them — so the
// JSON output is a faithful structured copy of what the file declared.
func (f *Felt) MarshalJSON() ([]byte, error) {
	// Marshal the parsed/known fields via the default path. The alias type
	// breaks the recursion (alias has no MarshalJSON method).
	type alias Felt
	knownBytes, err := json.Marshal((*alias)(f))
	if err != nil {
		return nil, fmt.Errorf("marshal known fields: %w", err)
	}

	// Fast path: no extras or overrides → emit the alias-encoded bytes directly.
	if len(f.ExtraFields) == 0 && len(f.jsonOverrides) == 0 {
		return knownBytes, nil
	}

	// Decode the alias output into a generic map so we can merge extras in.
	var merged map[string]interface{}
	if err := json.Unmarshal(knownBytes, &merged); err != nil {
		return nil, fmt.Errorf("decode known fields for merge: %w", err)
	}

	for key, node := range f.ExtraFields {
		if node == nil {
			continue
		}
		var value interface{}
		if err := node.Decode(&value); err != nil {
			return nil, fmt.Errorf("decode extra field %q: %w", key, err)
		}
		// Known keys win. ExtraFields by construction never overlaps with
		// knownFrontmatterKeys, but defending against stray collisions keeps
		// the contract simple: parsed fields are authoritative.
		if _, exists := merged[key]; !exists {
			merged[key] = value
		}
	}

	for key, value := range f.jsonOverrides {
		merged[key] = value
	}

	return json.Marshal(merged)
}

// HasStatus returns true if the fiber has opt-in status tracking.
func (f *Felt) HasStatus() bool {
	return f.Status != ""
}

// Touch stamps the git-durable recency anchor (frontmatter `updated-at`) at t.
// Called by felt's own content writes (`felt add`, `felt edit`) right before
// the file is serialized, so the new timestamp travels in git. Moves/renames
// and reorgs deliberately do NOT call this — they preserve the existing
// updated-at on round-trip, which is what keeps recency reorg-immune.
func (f *Felt) Touch(t time.Time) {
	tt := t
	f.UpdatedAt = &tt
}

// RecencyAnchor returns the git-durable timestamp to anchor a fiber's recency:
// frontmatter `updated-at` when it's the freshest, else `created-at`. The
// hook's SessionStart recency ordering uses it to rank fibers by a real
// last-touched time rather than file mtime, which the clone/checkout/reorg
// rewrites of cross-machine git sync flatten to a single instant. Returns the
// zero time only when both anchors are unset.
func (f *Felt) RecencyAnchor() time.Time {
	anchor := f.CreatedAt
	if f.UpdatedAt != nil && f.UpdatedAt.After(anchor) {
		anchor = *f.UpdatedAt
	}
	return anchor
}

// New creates a new Felt at id with a fresh intrinsic id. It takes id as
// spelled: the verb creating it checks the slugs it introduces against the
// slug convention (CheckSlug, Storage.CheckNewSlugs).
// Fibers have no status by default — status is opt-in for tracked work.
func New(id string, name string) (*Felt, error) {
	if id == "" {
		return nil, fmt.Errorf("slug cannot be empty")
	}

	name = strings.TrimSpace(name)
	if name == "" {
		return nil, fmt.Errorf("name cannot be empty")
	}

	return &Felt{
		ID:        id,
		UID:       NewULID(),
		Name:      name,
		CreatedAt: time.Now(),
	}, nil
}

// NewULID returns a Crockford-base32 ULID for new intrinsic fiber identities.
func NewULID() string {
	return ulid.MustNew(ulid.Now(), rand.Reader).String()
}

// GenerateID creates a slug-based ID from a title string.
// Used by migration and legacy paths that derive slugs from titles.
func GenerateID(title string) (string, error) {
	slug := Slugify(title)
	if len(slug) > 32 {
		// Truncate at word boundary
		slug = truncateAtWord(slug, 32)
	}

	if slug == "" {
		return "", fmt.Errorf("title must contain at least one alphanumeric character")
	}
	return slug, nil
}

// slugSegment is the slug convention: lowercase ASCII letters and digits in
// runs joined by single hyphens. It is exactly the set of non-empty strings
// Slugify returns unchanged, so a derived slug always conforms.
const slugSegment = `[a-z0-9]+(?:-[a-z0-9]+)*`

var slugPattern = regexp.MustCompile(`^` + slugSegment + `$`)

// ValidSlug reports whether one path segment follows the slug convention.
func ValidSlug(slug string) bool { return slugPattern.MatchString(slug) }

// CheckSlug refuses a path segment outside the slug convention, naming the
// conforming form Slugify gives it when there is one.
func CheckSlug(slug string) error {
	if ValidSlug(slug) {
		return nil
	}
	return fmt.Errorf("slug %q is not lowercase letters, digits and hyphens%s", slug, ConformingHint(slug))
}

// ConformingHint names the conforming form Slugify gives slug, as `; use
// "form"`, or is empty when slug has no letters or digits.
func ConformingHint(slug string) string {
	if conforming := Slugify(slug); conforming != "" {
		return fmt.Sprintf("; use %q", conforming)
	}
	return ""
}

// Slugify converts a string to a URL-safe ASCII slug. Latin letters with
// diacritics fold to their base letter (é → e, ß → ss) so an accented title
// keeps its words; any other non-ASCII rune is a separator. Restricting the
// output to ASCII keeps every byte single-width, so the byte-length truncation
// in GenerateID/truncateAtWord can never split a multibyte rune.
func Slugify(s string) string {
	// Strip bracketed tags like [thread:X], [project], etc.
	s = stripBracketedTags(s)
	s = strings.ToLower(s)

	var result strings.Builder
	prevHyphen := false
	for _, r := range s {
		if folded, ok := latinFold[r]; ok {
			result.WriteString(folded)
			prevHyphen = false
		} else if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			result.WriteRune(r)
			prevHyphen = false
		} else if !prevHyphen {
			result.WriteRune('-')
			prevHyphen = true
		}
	}

	// Trim leading/trailing hyphens
	return strings.Trim(result.String(), "-")
}

// latinFold maps lower-cased Latin-1 / Latin Extended-A letters to ASCII.
var latinFold = map[rune]string{
	'à': "a", 'á': "a", 'â': "a", 'ã': "a", 'ä': "a", 'å': "a", 'ā': "a", 'ă': "a", 'ą': "a", 'æ': "ae",
	'ç': "c", 'ć': "c", 'č': "c", 'ď': "d", 'đ': "d", 'ð': "d",
	'è': "e", 'é': "e", 'ê': "e", 'ë': "e", 'ē': "e", 'ė': "e", 'ę': "e", 'ě': "e",
	'ğ': "g", 'ì': "i", 'í': "i", 'î': "i", 'ï': "i", 'ī': "i", 'ı': "i", 'ł': "l",
	'ñ': "n", 'ń': "n", 'ň': "n",
	'ò': "o", 'ó': "o", 'ô': "o", 'õ': "o", 'ö': "o", 'ø': "o", 'ō': "o", 'ő': "o", 'œ': "oe",
	'ř': "r", 'ś': "s", 'š': "s", 'ş': "s", 'ß': "ss", 'ť': "t", 'þ': "th",
	'ù': "u", 'ú': "u", 'û': "u", 'ü': "u", 'ū': "u", 'ů': "u", 'ű': "u",
	'ý': "y", 'ÿ': "y", 'ź': "z", 'ż': "z", 'ž': "z",
}

// stripBracketedTags removes [tag] patterns from a string.
func stripBracketedTags(s string) string {
	result := s
	for {
		start := strings.Index(result, "[")
		if start == -1 {
			break
		}
		end := strings.Index(result[start:], "]")
		if end == -1 {
			break
		}
		result = result[:start] + result[start+end+1:]
	}
	return strings.TrimSpace(result)
}

// truncateAtWord truncates s to at most maxLen, breaking at word boundary.
func truncateAtWord(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}

	// Find last hyphen before maxLen
	lastHyphen := strings.LastIndex(s[:maxLen], "-")
	if lastHyphen > 0 {
		return s[:lastHyphen]
	}
	return s[:maxLen]
}

// bracketPattern matches [tag] at the start of titles.
var bracketPattern = regexp.MustCompile(`^\[([^\]]+)\]\s*`)

// ExtractTags extracts [bracketed] tags from a title.
// Returns the extracted tags and the remaining title with brackets removed.
// Example: "[pure-eb] [covariance] Fix bug" → (["pure-eb", "covariance"], "Fix bug")
func ExtractTags(title string) ([]string, string) {
	var tags []string
	remaining := title

	for {
		match := bracketPattern.FindStringSubmatch(remaining)
		if match == nil {
			break
		}
		tags = append(tags, match[1])
		remaining = remaining[len(match[0]):]
	}

	return tags, strings.TrimSpace(remaining)
}

// HasTag returns true if the felt has the specified tag.
// Supports prefix matching: if tag ends with ":", matches any tag with that prefix.
func (f *Felt) HasTag(tag string) bool {
	if strings.HasSuffix(tag, ":") {
		// Prefix match: "rule:" matches "rule:cosebis_data_vector"
		for _, t := range f.Tags {
			if strings.HasPrefix(t, tag) {
				return true
			}
		}
		return false
	}
	for _, t := range f.Tags {
		if t == tag {
			return true
		}
	}
	return false
}

// AddTag adds a tag if it doesn't already exist.
func (f *Felt) AddTag(tag string) {
	if !f.HasTag(tag) {
		f.Tags = append(f.Tags, tag)
	}
}

// RemoveTag removes a tag if it exists.
func (f *Felt) RemoveTag(tag string) {
	for i, t := range f.Tags {
		if t == tag {
			f.Tags = append(f.Tags[:i], f.Tags[i+1:]...)
			return
		}
	}
}

// Parse parses a felt file content into a Felt struct.
// The id parameter is the ID extracted from the filename.
func Parse(id string, content []byte) (*Felt, error) {
	return ParseWithMode(id, content, ParseFull)
}

// ParseWithMode parses a felt file, optionally skipping body extraction.
func ParseWithMode(id string, content []byte, mode ParseMode) (*Felt, error) {
	frontmatter, body, err := SplitFrontmatter(content, mode == ParseFull)
	if err != nil {
		return nil, err
	}

	f, err := parseFrontmatter(id, frontmatter)
	if err != nil {
		return nil, err
	}
	if mode == ParseFull {
		f.Body = strings.TrimSpace(body)
	}

	return f, nil
}

// nativeFrontmatter is the single source of truth for felt's native top-level
// frontmatter fields and their YAML order. parseFrontmatter and Marshal both
// use it, so the parse and write field lists cannot drift apart. The `title`
// legacy alias is deliberately NOT a field here: it is a read-only inbound
// alias (see legacyFrontmatterTitleKey and parseFrontmatter) that maps onto
// Name when name is absent, and is never written back.
type nativeFrontmatter struct {
	UID         string     `yaml:"id,omitempty"`
	Name        string     `yaml:"name"`
	Status      string     `yaml:"status,omitempty"`
	Tags        []string   `yaml:"tags,omitempty"`
	CreatedAt   time.Time  `yaml:"created-at,omitempty"`
	UpdatedAt   *time.Time `yaml:"updated-at,omitempty"`
	ClosedAt    *time.Time `yaml:"closed-at,omitempty"`
	Outcome     string     `yaml:"outcome,omitempty"`
	OutcomeAt   *time.Time `yaml:"outcome-at,omitempty"`
	Due         *time.Time `yaml:"due,omitempty"`
	Description string     `yaml:"description,omitempty"`
	// Role is last so its position in the file is where a felt build that does
	// not know it would round-trip it: the first extra field.
	Role string `yaml:"role,omitempty"`
}

// legacyFrontmatterTitleKey is a read-only INBOUND alias for `name`: parse
// accepts it (and it counts as a known key so it is not captured into
// ExtraFields), but Marshal never emits it. Modelled separately from the
// native struct so a fiber that still carries `title:` does not start
// round-tripping a phantom `title:` on every write.
const legacyFrontmatterTitleKey = "title"

// knownFrontmatterKeys is the set of top-level YAML keys that felt parses into
// struct fields. All other top-level keys are preserved as ExtraFields. It is
// derived from nativeFrontmatter's yaml tags plus the read-only `title` alias,
// so it stays in lockstep with the parse/write field list.
//
// All other top-level keys — tool-owned namespaces like `shuttle:`, domain
// schemas like `inputs:` / `decisions:` / `insights:` / `tempered:` —
// round-trip unchanged via ExtraFields.
var knownFrontmatterKeys = buildKnownFrontmatterKeys()

func buildKnownFrontmatterKeys() map[string]struct{} {
	keys := map[string]struct{}{legacyFrontmatterTitleKey: {}}
	t := reflect.TypeOf(nativeFrontmatter{})
	for i := 0; i < t.NumField(); i++ {
		tag := t.Field(i).Tag.Get("yaml")
		if name, _, _ := strings.Cut(tag, ","); name != "" && name != "-" {
			keys[name] = struct{}{}
		}
	}
	return keys
}

// IsNativeFrontmatterKey reports whether a top-level frontmatter key is parsed
// into a struct field (and thus owned by a dedicated edit flag). Callers that
// write opaque ExtraFields (e.g. `felt edit --set/--unset`) use this to refuse
// native keys, which have their own flags and would otherwise be written twice
// and desynced.
func IsNativeFrontmatterKey(key string) bool {
	_, native := knownFrontmatterKeys[strings.TrimSpace(key)]
	return native
}

func parseFrontmatter(id string, frontmatter []byte) (*Felt, error) {
	// nativeFrontmatter carries the written fields; LegacyTitle is the
	// read-only `title` inbound alias, parsed here but never marshalled.
	var fm struct {
		nativeFrontmatter `yaml:",inline"`
		LegacyTitle       string `yaml:"title"`
	}
	if err := yaml.Unmarshal(frontmatter, &fm); err != nil {
		return nil, fmt.Errorf("parsing YAML frontmatter: %w", err)
	}
	name := strings.TrimSpace(fm.Name)
	if name == "" {
		name = strings.TrimSpace(fm.LegacyTitle)
	}
	f := &Felt{
		ID:          id,
		UID:         fm.UID,
		Name:        name,
		Status:      fm.Status,
		Tags:        fm.Tags,
		CreatedAt:   fm.CreatedAt,
		UpdatedAt:   fm.UpdatedAt,
		ClosedAt:    fm.ClosedAt,
		Outcome:     fm.Outcome,
		OutcomeAt:   fm.OutcomeAt,
		Due:         fm.Due,
		Description: fm.Description,
		Role:        fm.Role,
	}

	// Capture unknown top-level keys so Marshal can round-trip them.
	if mapping, err := frontmatterMappingNode(frontmatter); err == nil && mapping != nil {
		extra := make(map[string]*yaml.Node)
		var order []string
		for i := 0; i+1 < len(mapping.Content); i += 2 {
			key := mapping.Content[i].Value
			if _, known := knownFrontmatterKeys[key]; !known {
				if _, seen := extra[key]; !seen {
					order = append(order, key)
				}
				extra[key] = mapping.Content[i+1]
			}
		}
		// A parsed fiber must marshal: decoding each opaque value surfaces
		// nested faults (a duplicated key inside `shuttle:`, say) here, as one
		// unparseable fiber, rather than in every later listing of its store.
		for _, key := range order {
			var value any
			if err := extra[key].Decode(&value); err != nil {
				return nil, fmt.Errorf("parsing YAML frontmatter field %q: %w", key, err)
			}
			if nestsDeeper(value, maxFieldNesting) {
				return nil, fmt.Errorf("parsing YAML frontmatter field %q: nested more than %d levels deep", key, maxFieldNesting)
			}
		}
		if len(extra) > 0 {
			f.ExtraFields = extra
			f.ExtraFieldOrder = order
		}
	}

	f.canonicalizeName()
	return f, nil
}

// maxFieldNesting bounds how deep an opaque frontmatter value nests. Indented
// JSON grows with the square of the depth, so a few kilobytes of brackets in
// one note would otherwise cost a listing of its store hundreds of megabytes.
const maxFieldNesting = 64

func nestsDeeper(value any, levels int) bool {
	deeper := func(inner any) bool { return levels == 0 || nestsDeeper(inner, levels-1) }
	switch value := value.(type) {
	case []any:
		return slices.ContainsFunc(value, deeper)
	case map[string]any:
		for _, inner := range value {
			if deeper(inner) {
				return true
			}
		}
	case map[any]any:
		for _, inner := range value {
			if deeper(inner) {
				return true
			}
		}
	}
	return false
}

// frontmatterMappingNode parses frontmatter and returns its top-level mapping
// node, or (nil, nil) for an empty document.
func frontmatterMappingNode(frontmatter []byte) (*yaml.Node, error) {
	var node yaml.Node
	if err := yaml.Unmarshal(frontmatter, &node); err != nil {
		return nil, fmt.Errorf("parsing YAML frontmatter: %w", err)
	}
	if len(node.Content) == 0 {
		return nil, nil
	}
	mapping := node.Content[0]
	if mapping.Kind != yaml.MappingNode {
		return nil, fmt.Errorf("frontmatter must be a YAML mapping")
	}
	return mapping, nil
}

func normalizeLegacyFrontmatter(frontmatter []byte) ([]byte, bool, error) {
	mapping, err := frontmatterMappingNode(frontmatter)
	if err != nil {
		return nil, false, err
	}
	if mapping == nil {
		return frontmatter, false, nil
	}

	nameIndex := -1
	titleIndex := -1
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		switch mapping.Content[i].Value {
		case "name":
			nameIndex = i
		case "title":
			titleIndex = i
		}
	}

	renamedTitle := false
	if nameIndex == -1 {
		if titleIndex != -1 {
			mapping.Content[titleIndex].Value = "name"
			renamedTitle = true
		}
	} else if titleIndex != -1 {
		mapping.Content = append(mapping.Content[:titleIndex], mapping.Content[titleIndex+2:]...)
		renamedTitle = true
	}
	if !renamedTitle {
		return frontmatter, false, nil
	}

	rewritten, err := yaml.Marshal(mapping)
	if err != nil {
		return nil, false, fmt.Errorf("marshaling YAML frontmatter: %w", err)
	}
	return rewritten, renamedTitle, nil
}

func stripLegacyMystAnchor(id, body string) (string, bool) {
	lines := strings.Split(body, "\n")
	if len(lines) == 0 {
		return body, false
	}

	anchor := fmt.Sprintf("(%s)=", path.Base(id))
	firstContent := -1
	for i, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		firstContent = i
		break
	}
	if firstContent == -1 || strings.TrimSpace(lines[firstContent]) != anchor {
		return body, false
	}

	lines = append(lines[:firstContent], lines[firstContent+1:]...)
	if firstContent < len(lines) && strings.TrimSpace(lines[firstContent]) == "" {
		lines = append(lines[:firstContent], lines[firstContent+1:]...)
	}
	return strings.Join(lines, "\n"), true
}

// SplitFrontmatter separates YAML frontmatter from markdown body, returning
// (frontmatterBytes, body, error). Pass `includeBody=false` to skip body
// allocation when only frontmatter is needed (e.g. `felt show --field <name>`
// reads the unparsed frontmatter, walks it as a yaml.Node, and emits one
// field).
//
// Frontmatter must be delimited by exact column-0 --- lines.
func SplitFrontmatter(content []byte, includeBody bool) ([]byte, string, error) {
	frontmatterStart, closingStart, bodyStart, err := frontmatterBounds(content)
	if err != nil {
		return nil, "", err
	}

	frontmatter := content[frontmatterStart:closingStart]
	if !includeBody {
		return frontmatter, "", nil
	}

	return frontmatter, string(content[bodyStart:]), nil
}

// BodyStartLine returns the 1-based line number where body editing should
// begin: the line after frontmatter, skipping a single blank separator line
// when present.
func BodyStartLine(content []byte) (int, error) {
	_, _, bodyOffset, err := frontmatterBounds(content)
	if err != nil {
		return 0, err
	}
	bodyStartLine := 1 + bytes.Count(content[:bodyOffset], []byte("\n"))
	line, next := readLine(content, bodyOffset)
	if isBlankLine(line) && next > bodyOffset {
		bodyStartLine++
	}
	return bodyStartLine, nil
}

func frontmatterBounds(content []byte) (frontmatterStart, closingStart, bodyStart int, err error) {
	line, next := readLine(content, 0)
	if next == 0 {
		return 0, 0, 0, fmt.Errorf("empty file")
	}
	if !isDocumentDelimiterLine(line) {
		return 0, 0, 0, fmt.Errorf("file must start with ---")
	}

	for pos := next; pos < len(content); {
		lineStart := pos
		line, lineNext := readLine(content, pos)
		if isDocumentDelimiterLine(line) {
			return next, lineStart, lineNext, nil
		}
		pos = lineNext
	}

	return 0, 0, 0, fmt.Errorf("unclosed frontmatter (missing closing ---)")
}

func readLine(content []byte, start int) ([]byte, int) {
	if start >= len(content) {
		return nil, start
	}
	end := bytes.IndexByte(content[start:], '\n')
	if end == -1 {
		return content[start:], len(content)
	}
	lineEnd := start + end
	return content[start:lineEnd], lineEnd + 1
}

func isDocumentDelimiterLine(line []byte) bool {
	line = bytes.TrimSuffix(line, []byte("\r"))
	return bytes.Equal(line, []byte("---"))
}

func isBlankLine(line []byte) bool {
	line = bytes.TrimSuffix(line, []byte("\r"))
	return len(bytes.TrimSpace(line)) == 0
}

// Marshal serializes a Felt to markdown with YAML frontmatter.
func (f *Felt) Marshal() ([]byte, error) {
	f.canonicalizeName()

	// Build frontmatter struct for controlled field ordering. The shared
	// nativeFrontmatter type guarantees Marshal writes exactly the fields
	// parse reads — minus the read-only `title` alias, which has no field
	// here and is therefore never emitted.
	fm := nativeFrontmatter{
		UID:         f.UID,
		Name:        f.Name,
		Status:      f.Status,
		Tags:        f.Tags,
		CreatedAt:   f.CreatedAt,
		UpdatedAt:   f.UpdatedAt,
		ClosedAt:    f.ClosedAt,
		Outcome:     f.Outcome,
		OutcomeAt:   f.OutcomeAt,
		Due:         f.Due,
		Description: f.Description,
		Role:        f.Role,
	}

	var native yaml.Node
	if err := native.Encode(fm); err != nil {
		return nil, fmt.Errorf("marshaling YAML: %w", err)
	}
	// Encode passes values through the emitter and back, which can alter some
	// strings (a leading newline); the prose fields take their text from fm.
	// Text that is not valid UTF-8 is encoded as !!binary and left so.
	prose := map[string]string{"outcome": fm.Outcome, "description": fm.Description}
	for i := 0; i+1 < len(native.Content); i += 2 {
		if text, ok := prose[native.Content[i].Value]; ok && native.Content[i+1].Tag == "!!str" {
			styleProse(native.Content[i+1], text)
		}
	}
	yamlBytes, err := yaml.Marshal(&native)
	if err != nil {
		return nil, fmt.Errorf("marshaling YAML: %w", err)
	}

	// Append extra (tool-owned) fields after the known fields so they survive
	// round-trips through felt edit without loss.
	if len(f.ExtraFields) > 0 {
		// Build a mapping node containing only the extra fields, then marshal it.
		// This avoids document markers and preserves the exact YAML structure
		// of each field's value node.
		mappingNode := &yaml.Node{Kind: yaml.MappingNode}
		for _, key := range f.orderedExtraKeys() {
			valueNode := f.ExtraFields[key]
			if valueNode == nil {
				continue
			}
			keyNode := &yaml.Node{Kind: yaml.ScalarNode, Value: key, Tag: "!!str"}
			mappingNode.Content = append(mappingNode.Content, keyNode, valueNode)
		}
		extraBytes, err := yaml.Marshal(mappingNode)
		if err != nil {
			return nil, fmt.Errorf("marshaling extra frontmatter fields: %w", err)
		}
		yamlBytes = append(yamlBytes, extraBytes...)
	}

	var buf bytes.Buffer
	buf.WriteString("---\n")
	buf.Write(yamlBytes)
	buf.WriteString("---\n")
	if f.Body != "" {
		buf.WriteString("\n")
		buf.WriteString(f.Body)
		buf.WriteString("\n")
	}

	return buf.Bytes(), nil
}

// proseMaxPlain is the longest single-line outcome or description felt
// writes as a plain scalar.
const proseMaxPlain = 80

// styleProse puts an outcome's or description's text in value and chooses
// its style. A short
// single-line value the encoder writes plain stays plain. Anything else is a
// `|-` literal block, which takes apostrophes, quotes, colons and `#` as
// they are, so a hand edit cannot break the frontmatter. A value a literal
// block cannot carry exactly (trailing spaces, a tab or newline at the start,
// control characters) is double-quoted, which escapes everything.
func styleProse(value *yaml.Node, text string) {
	value.Value = text
	if !strings.Contains(text, "\n") && utf8.RuneCountInString(text) <= proseMaxPlain {
		if out, err := renderScalar(text, 0); err == nil && !strings.HasPrefix(out, "'") && !strings.HasPrefix(out, `"`) {
			return
		}
	}
	value.Style = yaml.DoubleQuotedStyle
	if out, err := renderScalar(text, yaml.LiteralStyle); err == nil && strings.HasPrefix(out, "|") && decodesTo(out, text) {
		value.Style = yaml.LiteralStyle
	}
}

// renderScalar returns how the encoder writes text in style as a mapping
// value, starting after the key's `: `.
func renderScalar(text string, style yaml.Style) (string, error) {
	out, err := yaml.Marshal(&yaml.Node{Kind: yaml.MappingNode, Content: []*yaml.Node{
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: "v"},
		{Kind: yaml.ScalarNode, Tag: "!!str", Value: text, Style: style},
	}})
	return strings.TrimPrefix(string(out), "v: "), err
}

func decodesTo(rendered, text string) bool {
	var back struct{ V string }
	return yaml.Unmarshal([]byte("v: "+rendered), &back) == nil && back.V == text
}

// orderedExtraKeys returns ExtraFields keys in a stable, document-preserving
// order: keys captured at parse time (ExtraFieldOrder) first, in that order,
// then any keys present in the map but missing from the order slice (e.g. added
// by a path that did not maintain order), sorted for determinism.
func (f *Felt) orderedExtraKeys() []string {
	if len(f.ExtraFields) == 0 {
		return nil
	}
	out := make([]string, 0, len(f.ExtraFields))
	seen := make(map[string]struct{}, len(f.ExtraFields))
	for _, key := range f.ExtraFieldOrder {
		if _, ok := f.ExtraFields[key]; !ok {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, key)
	}
	var rest []string
	for key := range f.ExtraFields {
		if _, ok := seen[key]; !ok {
			rest = append(rest, key)
		}
	}
	sort.Strings(rest)
	return append(out, rest...)
}

func (f *Felt) canonicalizeName() {
	f.Name = strings.TrimSpace(f.Name)
}

// DisplayName returns the canonical user-facing label.
func (f *Felt) DisplayName() string {
	return strings.TrimSpace(f.Name)
}

// HasEmptyBody reports whether the body is empty (only whitespace).
func (f *Felt) HasEmptyBody() bool {
	return strings.TrimSpace(f.Body) == ""
}

func splitDataFlowRef(ref string) (fiberID, fragment string) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", ""
	}
	if idx := strings.Index(ref, "."); idx >= 0 {
		return strings.TrimSpace(ref[:idx]), strings.TrimSpace(ref[idx+1:])
	}
	return ref, ""
}

func remapDataFlowRef(ref, oldID, newID string) (string, bool) {
	targetFiber, fragment := splitDataFlowRef(ref)
	if targetFiber == "" {
		return ref, false
	}
	remappedFiber, ok := remapIDPrefix(targetFiber, oldID, newID)
	if !ok {
		return ref, false
	}
	if fragment == "" {
		return remappedFiber, true
	}
	return remappedFiber + "." + fragment, true
}

// LooksLikeUID reports whether query has the shape of a fiber UID (a ULID:
// 26-char Crockford base32, stamped at creation and immutable). ULIDs are
// unambiguous against path-derived slugs, so a query that parses as a ULID can
// be resolved by exact UID match without colliding with slug resolution.
func LooksLikeUID(query string) bool {
	if len(query) != 26 {
		return false
	}
	_, err := ulid.ParseStrict(strings.ToUpper(query))
	return err == nil
}

// MatchesUID returns true if the query is an exact (case-insensitive) match for
// this felt's UID.
func (f *Felt) MatchesUID(query string) bool {
	return f.UID != "" && strings.EqualFold(f.UID, query)
}

// SearchText returns searchable metadata content beyond the title.
func (f *Felt) SearchText() string {
	parts := []string{f.UID, f.Outcome, f.Description, f.Role, f.ExtraFieldsYAML()}
	return strings.Join(parts, "\n")
}

// Pluralize chooses the singular form for a count of one.
func Pluralize(count int, singular, plural string) string {
	if count == 1 {
		return singular
	}
	return plural
}

// StatusIcon returns the display character for a status.
func StatusIcon(status string) string {
	switch status {
	case StatusOpen:
		return "○"
	case StatusActive:
		return "◐"
	case StatusClosed:
		return "●"
	case "":
		return "·"
	default:
		return "?"
	}
}

// SetStatus moves the fiber to status — open, active, closed, or "" for none —
// keeping closed-at consistent: closing stamps it at now (an already-closed
// fiber keeps its original stamp), any other status clears it. Any other
// value is refused and the fiber is left untouched.
func (f *Felt) SetStatus(status string, now time.Time) error {
	switch status {
	case StatusOpen, StatusActive, "":
		f.Status = status
		f.ClosedAt = nil
	case StatusClosed:
		if !f.IsClosed() || f.ClosedAt == nil {
			f.ClosedAt = &now
		}
		f.Status = StatusClosed
	default:
		return fmt.Errorf("invalid status %q (valid: open, active, closed, or empty for none)", status)
	}
	return nil
}

// SetOutcome sets the fiber's outcome, keeping outcome-at consistent: clearing
// the outcome clears outcome-at; setting or changing a non-empty outcome stamps
// outcome-at at now (re-setting identical text keeps an existing stamp).
func (f *Felt) SetOutcome(outcome string, now time.Time) {
	if strings.TrimSpace(outcome) == "" {
		f.Outcome = ""
		f.OutcomeAt = nil
		return
	}
	if f.Outcome != outcome || f.OutcomeAt == nil {
		t := now
		f.OutcomeAt = &t
	}
	f.Outcome = outcome
}

// IsOpen returns true if the felt is open.
func (f *Felt) IsOpen() bool {
	return f.Status == StatusOpen
}

// IsActive returns true if the felt is active.
func (f *Felt) IsActive() bool {
	return f.Status == StatusActive
}

// IsClosed returns true if the felt is closed.
func (f *Felt) IsClosed() bool {
	return f.Status == StatusClosed
}

// linkOpenRe matches the opening of a markdown link, [text](, which
// markdownLinks scans on from.
var linkOpenRe = regexp.MustCompile(`\[[^\]]*\]\(`)

// markdownLinks finds every markdown link [text](destination "title") in
// text. Each match is the link's byte range and its destination's, in the
// shape of a regexp submatch index. The destination is the text inside <...>,
// or else a run with balanced parentheses, spaces included. A title is one
// only when whitespace leads to a "quoted", 'quoted' or (parenthesised) text
// whose closing delimiter, escapes honoured, is followed by nothing but
// whitespace and the link's ")": the title in ../meeting (title) is one, and
// "(1)" in ../report (1).pdf is part of the file name. The destination and
// the title each lie on one line; one line ending may come before the
// destination, between it and the title, and before the ")".
func markdownLinks(text string) [][]int {
	var links [][]int
	from := 0
	for from < len(text) {
		loc := linkOpenRe.FindStringIndex(text[from:])
		if loc == nil {
			break
		}
		start, open := from+loc[0], from+loc[1]
		d0, d1, end, ok := scanLinkTail(text, open)
		if !ok {
			from = open
			continue
		}
		links = append(links, []int{start, end, d0, d1})
		from = end
	}
	return links
}

// scanLinkTail reads a markdown link's destination and optional title from
// i, just past its "(", and returns the destination's range and the index
// past the link's ")".
func scanLinkTail(text string, i int) (d0, d1, end int, ok bool) {
	i = skipLinkSpace(text, i)
	d0 = i
	if i < len(text) && text[i] == '<' {
		close := strings.IndexAny(text[i:], ">\r\n")
		if close < 0 || text[i+close] != '>' {
			return 0, 0, 0, false
		}
		d0, d1 = i+1, i+close
		if end, ok := scanTitleAndClose(text, d1+1); ok {
			return d0, d1, end, true
		}
		return 0, 0, 0, false
	}
	depth := 0
	for ; i < len(text); i++ {
		c := text[i]
		switch {
		case (isLinkSpace(c) || isLineEnd(c)) && depth == 0:
			if end, ok := scanTitleAndClose(text, i); ok {
				return d0, i, end, d0 < i
			}
			if isLineEnd(c) {
				return 0, 0, 0, false
			}
		case isLineEnd(c):
			return 0, 0, 0, false
		case c == '(':
			depth++
		case c == ')':
			if depth == 0 {
				return d0, i, i + 1, d0 < i
			}
			depth--
		}
	}
	return 0, 0, 0, false
}

// scanTitleAndClose reads whitespace, an optional title on one line and
// whitespace from i, and returns the index past the link's ")" that must
// follow them.
func scanTitleAndClose(text string, i int) (int, bool) {
	i = skipLinkSpace(text, i)
	if i < len(text) && strings.IndexByte(`"'(`, text[i]) >= 0 {
		closer := text[i]
		if closer == '(' {
			closer = ')'
		}
		for i++; i < len(text) && text[i] != closer; i++ {
			if isLineEnd(text[i]) {
				return 0, false
			}
			if text[i] == '\\' && i+1 < len(text) && !isLineEnd(text[i+1]) {
				i++
			}
		}
		if i >= len(text) {
			return 0, false
		}
		i = skipLinkSpace(text, i+1)
	}
	if i < len(text) && text[i] == ')' {
		return i + 1, true
	}
	return 0, false
}

// skipLinkSpace skips spaces and tabs from i, crossing at most one line
// ending, so a link's destination and title never reach past a blank line.
func skipLinkSpace(text string, i int) int {
	crossed := false
	for i < len(text) {
		switch c := text[i]; {
		case isLinkSpace(c):
			i++
		case isLineEnd(c) && !crossed:
			crossed = true
			if c == '\r' && i+1 < len(text) && text[i+1] == '\n' {
				i++
			}
			i++
		default:
			return i
		}
	}
	return i
}

func isLinkSpace(c byte) bool { return c == ' ' || c == '\t' }

func isLineEnd(c byte) bool { return c == '\n' || c == '\r' }

// wikiLinkRe matches [[slug]], [[slug#fragment]], and [[slug#fragment|label]] wikilinks.
var wikiLinkRe = regexp.MustCompile(`\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|[^\]]+)?\]\]`)

// codeBlockRe matches fenced code blocks (``` or ~~~).
var codeBlockRe = regexp.MustCompile("(?s)```[^`]*```|~~~[^~]*~~~")

// codeSpanRe matches inline code spans (`...`).
var codeSpanRe = regexp.MustCompile("`[^`]+`")

// codeMask stands in for every byte of code in a masked body.
const codeMask = '\x00'

// maskCode returns body with fenced code blocks and inline code spans blanked
// to codeMask byte for byte, so offsets into the mask are offsets into body.
// Link patterns run over the mask: a link inside an illustrative code example
// is never extracted, and never rewritten, while a link whose text merely
// contains code — [`felt nest`](target) — still is.
func maskCode(body string) string {
	if !strings.ContainsAny(body, "`~") {
		return body
	}
	masked := []byte(body)
	blank := func(text string, re *regexp.Regexp) {
		for _, m := range re.FindAllStringIndex(text, -1) {
			for i := m[0]; i < m[1]; i++ {
				masked[i] = codeMask
			}
		}
	}
	blank(body, codeBlockRe)
	blank(string(masked), codeSpanRe)
	return string(masked)
}

// bodyRefSite is one reference as it sits in a body: the parsed ref plus the
// byte range of its target spelling, which is the only part a rewrite touches
// — a wikilink's #fragment and |label, a markdown link's text, stay as written.
type bodyRefSite struct {
	ref            BodyRef
	start, end     int
	markdownTarget string
	label          string
}

// bodyRefSites finds every fiber reference in body: markdown links first,
// then wikilinks, each in document order, skipping code.
func bodyRefSites(body string) []bodyRefSite {
	if !strings.Contains(body, "[[") && !strings.Contains(body, "](") {
		return nil
	}
	var sites []bodyRefSite
	masked := maskCode(body)
	for _, markdown := range []bool{true, false} {
		var matches [][]int
		if markdown {
			matches = markdownLinks(masked)
		} else {
			matches = wikiLinkRe.FindAllStringSubmatchIndex(masked, -1)
		}
		for _, m := range matches {
			raw, base := masked[m[2]:m[3]], m[2]
			fragment := ""
			if len(m) > 5 && m[4] >= 0 {
				fragment = masked[m[4]:m[5]]
			}
			// A target or fragment that runs into code is not a link.
			if strings.IndexByte(raw, codeMask) >= 0 || strings.IndexByte(fragment, codeMask) >= 0 {
				continue
			}
			ref, ok := parseBodyRefTarget(raw, fragment)
			if !ok {
				continue
			}
			// The parsed target is the raw spelling minus decoration
			// (whitespace, ./, a trailing #fragment), so it is found inside
			// it; that inner range is what gets replaced.
			at := strings.Index(raw, ref.Target)
			if at < 0 {
				continue
			}
			start := base + at
			site := bodyRefSite{ref: ref, start: start, end: start + len(ref.Target), label: body[m[0]:m[1]]}
			if markdown {
				site.markdownTarget = strings.SplitN(strings.TrimSpace(raw), "#", 2)[0]
			}
			sites = append(sites, site)
		}
	}
	return sites
}

// ExtractBodyRefs finds fiber references in a body from markdown links and wikilinks.
// References inside code spans or fenced code blocks are ignored.
func ExtractBodyRefs(body string) []BodyRef {
	return extractBodyRefs(body, nil)
}

func extractBodyRefs(body string, skip func(bodyRefSite) bool) []BodyRef {
	seen := map[string]bool{}
	var refs []BodyRef
	for _, site := range bodyRefSites(body) {
		if skip != nil && skip(site) {
			continue
		}
		key := site.ref.Target + "#" + site.ref.Fragment
		if seen[key] {
			continue
		}
		seen[key] = true
		refs = append(refs, site.ref)
	}
	return refs
}

// RewriteBodyRefs replaces the target of every body reference for which
// rewrite returns a new spelling, leaving fragments, labels, link text and
// code untouched. It reports whether anything changed.
func RewriteBodyRefs(body string, rewrite func(target string) (string, bool)) (string, bool) {
	return rewriteBodyRefsSkipping(body, nil, rewrite)
}

func rewriteBodyRefsSkipping(body string, skip func(bodyRefSite) bool, rewrite func(target string) (string, bool)) (string, bool) {
	sites := bodyRefSites(body)
	sort.Slice(sites, func(i, j int) bool { return sites[i].start < sites[j].start })
	var b strings.Builder
	pos := 0
	changed := false
	for _, site := range sites {
		if site.start < pos {
			continue
		}
		if skip != nil && skip(site) {
			continue
		}
		next, ok := rewrite(site.ref.Target)
		if !ok || next == site.ref.Target {
			continue
		}
		b.WriteString(body[pos:site.start])
		b.WriteString(next)
		pos = site.end
		changed = true
	}
	if !changed {
		return body, false
	}
	b.WriteString(body[pos:])
	return b.String(), true
}

// urlSchemeRe matches a link target that starts with a URL scheme (https:,
// mailto:), which no relative file path does.
var urlSchemeRe = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*:`)

// RewriteMarkdownPaths replaces the path of every relative markdown link —
// ../x/plot.png, ../x/x.md, ../x/Makefile, ../x — for which rewrite returns a
// new spelling. rewrite also receives the fiber reference the target spells,
// when it has that shape, so a caller can leave those to RewriteBodyRefs. The
// target is the link's destination as markdownLinks reads it, spaces
// included. A #fragment or ?query, a title, the link text, and code
// stay as written. It reports whether anything changed.
func RewriteMarkdownPaths(body string, rewrite func(target string, ref *BodyRef) (string, bool)) (string, bool) {
	out, changed, _ := rewriteMarkdownPathsTracking(body, func(target string, ref *BodyRef) (string, bool, bool) {
		next, ok := rewrite(target, ref)
		return next, ok, false
	})
	return out, changed
}

type byteSpan struct{ start, end int }

// rewriteMarkdownPathsTracking is RewriteMarkdownPaths, also returning the
// output byte spans of markdown link targets that rewrite marks as file links
// so a subsequent RewriteBodyRefs pass can leave them untouched.
func rewriteMarkdownPathsTracking(body string, rewrite func(target string, ref *BodyRef) (next string, changed bool, fileLink bool)) (string, bool, []byteSpan) {
	if !strings.Contains(body, "](") {
		return body, false, nil
	}
	masked := maskCode(body)
	var b strings.Builder
	var fileSpans []byteSpan
	pos := 0
	changed := false
	for _, m := range markdownLinks(masked) {
		destination := masked[m[2]:m[3]]
		if strings.IndexByte(destination, codeMask) >= 0 {
			continue
		}
		target := destination
		if i := strings.IndexAny(target, "#?"); i >= 0 {
			target = target[:i]
		}
		if target == "" || strings.HasPrefix(target, "/") || urlSchemeRe.MatchString(target) {
			continue
		}
		var ref *BodyRef
		if parsed, ok := parseBodyRefTarget(destination, ""); ok {
			ref = &parsed
		}
		next, ok, fileLink := rewrite(target, ref)
		start := m[2]
		outStart := b.Len() + (start - pos)
		writtenLen := len(target)
		if ok && next != target {
			b.WriteString(body[pos:start])
			b.WriteString(next)
			pos = start + len(target)
			changed = true
			writtenLen = len(next)
		}
		if fileLink {
			fileSpans = append(fileSpans, byteSpan{start: outStart, end: outStart + writtenLen})
		}
	}
	if !changed {
		return body, false, fileSpans
	}
	b.WriteString(body[pos:])
	return b.String(), true, fileSpans
}

func (r BodyRef) String() string {
	if r.Fragment == "" {
		return r.Target
	}
	return r.Target + "#" + r.Fragment
}

func parseBodyRefTarget(target, fragment string) (BodyRef, bool) {
	target = strings.TrimSpace(target)
	if target == "" {
		return BodyRef{}, false
	}
	if strings.HasPrefix(target, "http://") || strings.HasPrefix(target, "https://") || strings.HasPrefix(target, "/") {
		return BodyRef{}, false
	}
	if fragment == "" {
		if idx := strings.Index(target, "#"); idx >= 0 {
			fragment = target[idx+1:]
			target = target[:idx]
		}
	}
	target = strings.TrimPrefix(target, "./")
	target = strings.TrimPrefix(target, "../")
	target = strings.Trim(target, "/")
	if target == "" || strings.Contains(path.Base(target), ".") {
		return BodyRef{}, false
	}
	return BodyRef{
		Target:   target,
		Fragment: strings.TrimSpace(fragment),
	}, true
}
