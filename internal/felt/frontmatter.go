// Package felt provides the core data structures and operations for the felt task tracker.
package felt

import (
	"bytes"

	"fmt"
	"path"
	"reflect"

	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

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
	document, err := frontmatterDocument(frontmatter)
	if err != nil {
		return nil, err
	}
	return feltFromDocument(id, document)
}

// feltFromDocument builds a fiber from its parsed frontmatter: the native
// fields decoded, every other top-level key kept as the node it already is.
func feltFromDocument(id string, document *yaml.Node) (*Felt, error) {
	// nativeFrontmatter carries the written fields; LegacyTitle is the
	// read-only `title` inbound alias, parsed here but never marshalled.
	var fm struct {
		nativeFrontmatter `yaml:",inline"`
		LegacyTitle       string `yaml:"title"`
	}
	if document.Kind != 0 {
		if err := document.Decode(&fm); err != nil {
			return nil, fmt.Errorf("parsing YAML frontmatter: %w", err)
		}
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
	if mapping, err := documentMapping(document); err == nil && mapping != nil {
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

// frontmatterDocument parses frontmatter into its YAML document node, the zero
// node when it holds nothing but blank lines and comments.
func frontmatterDocument(frontmatter []byte) (*yaml.Node, error) {
	var document yaml.Node
	if err := yaml.Unmarshal(frontmatter, &document); err != nil {
		return nil, fmt.Errorf("parsing YAML frontmatter: %w", err)
	}
	return &document, nil
}

// frontmatterMappingNode parses frontmatter and returns its top-level mapping
// node, or (nil, nil) for an empty document.
func frontmatterMappingNode(frontmatter []byte) (*yaml.Node, error) {
	document, err := frontmatterDocument(frontmatter)
	if err != nil {
		return nil, err
	}
	return documentMapping(document)
}

func documentMapping(document *yaml.Node) (*yaml.Node, error) {
	if len(document.Content) == 0 {
		return nil, nil
	}
	mapping := document.Content[0]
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
