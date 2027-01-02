// Package felt provides the core data structures and operations for the felt task tracker.
package felt

import (
	"crypto/rand"
	"encoding/json"
	"fmt"

	"regexp"

	"strings"
	"time"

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
	// cachedExtraYAML holds the precomputed ExtraFieldsYAML output populated by
	// the store index for read-only search paths, cleared on ExtraFields mutation.
	cachedExtraYAML string
	hasExtraYAML    bool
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

	// Split the alias output into its fields, each kept as encoded, so the
	// extras merge in without decoding and re-encoding the rest.
	var merged map[string]json.RawMessage
	if err := json.Unmarshal(knownBytes, &merged); err != nil {
		return nil, fmt.Errorf("decode known fields for merge: %w", err)
	}

	for key, node := range f.ExtraFields {
		if node == nil {
			continue
		}
		// Known keys win. ExtraFields by construction never overlaps with
		// knownFrontmatterKeys, but defending against stray collisions keeps
		// the contract simple: parsed fields are authoritative.
		if _, exists := merged[key]; exists {
			continue
		}
		var value interface{}
		if err := node.Decode(&value); err != nil {
			return nil, fmt.Errorf("decode extra field %q: %w", key, err)
		}
		if merged[key], err = json.Marshal(value); err != nil {
			return nil, fmt.Errorf("encode extra field %q: %w", key, err)
		}
	}

	for key, value := range f.jsonOverrides {
		if merged[key], err = json.Marshal(value); err != nil {
			return nil, fmt.Errorf("encode field %q: %w", key, err)
		}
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
// zero time only when both anchors are unset and no uid dates the fiber.
func (f *Felt) RecencyAnchor() time.Time {
	anchor := f.CreatedAt
	if id, err := ulid.ParseStrict(strings.ToUpper(f.UID)); anchor.IsZero() && err == nil {
		anchor = ulid.Time(id.Time())
	}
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
	extra := ""
	if f.hasExtraYAML {
		extra = f.cachedExtraYAML
	} else {
		extra = f.ExtraFieldsYAML()
	}
	parts := []string{f.UID, f.Outcome, f.Description, f.Role, extra}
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
