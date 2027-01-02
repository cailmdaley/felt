package feltcli

import (
	"errors"
	"fmt"
	"maps"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
)

// Depth levels for progressive disclosure.
const (
	DepthName    = "name"
	DepthCompact = "compact"
	DepthSummary = "summary"
	DepthFull    = "full"
)

// ValidDepths lists all valid depth values.
var ValidDepths = []string{DepthName, DepthCompact, DepthSummary, DepthFull}

// validateDepth checks if a depth value is valid.
func validateDepth(d string) error {
	for _, v := range ValidDepths {
		if d == v {
			return nil
		}
	}
	return fmt.Errorf("invalid depth %q (valid: %s)", d, strings.Join(ValidDepths, ", "))
}

// renderFelt renders a felt at the given depth level.
func renderFelt(f *felt.Felt, g *Graph, depth string, citations []felt.Citation, consumers []felt.DataFlowConsumer, external *felt.ExternalRefs, homes answerHomes) string {
	switch depth {
	case DepthName:
		return renderName(f)
	case DepthCompact:
		return renderCompact(f)
	case DepthSummary:
		return renderSummary(f, g, citations, consumers, external, homes)
	default:
		return renderFull(f, g, citations, consumers, external, homes)
	}
}

func renderName(f *felt.Felt) string {
	if len(f.Tags) > 0 {
		return fmt.Sprintf("%s (%s)\n", f.DisplayName(), strings.Join(f.Tags, ", "))
	}
	return f.DisplayName() + "\n"
}

// writeHeader writes the common ID/Name/Status/Tags block shared by
// compact, summary, and full renderers.
func writeHeader(sb *strings.Builder, f *felt.Felt) {
	fmt.Fprintf(sb, "ID:       %s\n", f.ID)
	fmt.Fprintf(sb, "Name:     %s\n", f.DisplayName())
	if f.HasStatus() {
		fmt.Fprintf(sb, "Status:   %s\n", f.Status)
	}
	if len(f.Tags) > 0 {
		fmt.Fprintf(sb, "Tags:     %s\n", strings.Join(f.Tags, ", "))
	}
	if f.Role != "" {
		fmt.Fprintf(sb, "Role:     %s\n", f.Role)
	}
}

func renderCompact(f *felt.Felt) string {
	var sb strings.Builder
	writeHeader(&sb, f)
	if f.Outcome != "" {
		fmt.Fprintf(&sb, "Outcome:  %s\n", f.Outcome)
	}
	writeBodySize(&sb, f)
	writeExtraFieldKeys(&sb, f)
	return sb.String()
}

func renderSummary(f *felt.Felt, g *Graph, citations []felt.Citation, consumers []felt.DataFlowConsumer, external *felt.ExternalRefs, homes answerHomes) string {
	var sb strings.Builder
	writeHeader(&sb, f)
	if f.Due != nil {
		fmt.Fprintf(&sb, "Due:      %s\n", f.Due.Format("2006-01-02"))
	}
	if f.Outcome != "" {
		fmt.Fprintf(&sb, "Outcome:  %s\n", f.Outcome)
	}
	writeLines(&sb, f, homes)
	writeRefs(&sb, f, g, external)
	writeCitations(&sb, citations)
	writeConsumers(&sb, consumers)
	writeBodySize(&sb, f)
	writeExtraFieldKeys(&sb, f)
	if f.Body != "" {
		lede := extractLede(f.Body)
		fmt.Fprintf(&sb, "\n%s\n", lede)
		if remaining := len(f.Body) - len(lede); remaining > 0 {
			fmt.Fprintf(&sb, "[... %d more chars]\n", remaining)
		}
	}
	if sections := felt.Sections(f.Body); len(sections) > 0 {
		fmt.Fprintf(&sb, "\nSections, by words (%d in the whole body); read one with felt show \"<id>#<heading>\":\n", len(strings.Fields(f.Body)))
		writeOutline(&sb, sections)
	}
	return sb.String()
}

// writeOutline lists headings indented by level, each after the word count of
// its section, subsections included.
func writeOutline(sb *strings.Builder, sections []felt.Section) {
	top := sections[0].Level
	for _, s := range sections {
		top = min(top, s.Level)
	}
	for _, s := range sections {
		fmt.Fprintf(sb, "%7d  %s%s\n", s.Words(), strings.Repeat("  ", s.Level-top), s.Heading)
	}
}

// renderSection returns the section under heading, or every one of them where
// the heading repeats.
func renderSection(f *felt.Felt, heading string) (string, error) {
	sections := felt.Sections(f.Body)
	if len(sections) == 0 {
		return "", fmt.Errorf("%s has no headings", f.ID)
	}
	var sb strings.Builder
	printed := 0 // level of the section just printed, whose subsections it holds
	for _, s := range sections {
		if printed > 0 && s.Level > printed {
			continue
		}
		printed = 0
		if s.Named(heading) {
			if sb.Len() > 0 {
				sb.WriteString("\n")
			}
			sb.WriteString(strings.TrimRight(s.Text, "\n") + "\n")
			printed = s.Level
		}
	}
	if sb.Len() == 0 {
		fmt.Fprintf(&sb, "%s has no heading %q; it has, by words:\n", f.ID, heading)
		writeOutline(&sb, sections)
		return "", errors.New(strings.TrimRight(sb.String(), "\n"))
	}
	return sb.String(), nil
}

func renderFull(f *felt.Felt, g *Graph, citations []felt.Citation, consumers []felt.DataFlowConsumer, external *felt.ExternalRefs, homes answerHomes) string {
	var sb strings.Builder
	writeHeader(&sb, f)
	writeRefs(&sb, f, g, external)
	writeCitations(&sb, citations)
	writeConsumers(&sb, consumers)
	if f.Due != nil {
		fmt.Fprintf(&sb, "Due:      %s\n", f.Due.Format("2006-01-02"))
	}
	fmt.Fprintf(&sb, "Created:  %s\n", f.CreatedAt.Format("2006-01-02T15:04:05-07:00"))
	if f.ClosedAt != nil {
		fmt.Fprintf(&sb, "Closed:   %s\n", f.ClosedAt.Format("2006-01-02T15:04:05-07:00"))
	}
	if f.Outcome != "" {
		fmt.Fprintf(&sb, "Outcome:  %s\n", f.Outcome)
	}
	writeLines(&sb, f, homes)
	writeExtraFrontmatter(&sb, f)
	if f.Body != "" {
		fmt.Fprintf(&sb, "\n%s\n", f.Body)
	}
	return sb.String()
}

// writeBodySize reports how many lines of body the fiber carries, so a reader
// at compact or summary depth can decide whether `--body` (or a full read) is
// worth paying for before paying for it. Omitted when there is no body.
func writeBodySize(sb *strings.Builder, f *felt.Felt) {
	n := bodyLineCount(f.Body)
	if n == 0 {
		return
	}
	fmt.Fprintf(sb, "Body:     %d %s\n", n, felt.Pluralize(n, "line", "lines"))
}

// bodyLineCount counts the body's lines, ignoring the trailing newline the
// markdown file always ends with.
func bodyLineCount(body string) int {
	trimmed := strings.TrimRight(body, "\n")
	if trimmed == "" {
		return 0
	}
	return strings.Count(trimmed, "\n") + 1
}

func writeExtraFieldKeys(sb *strings.Builder, f *felt.Felt) {
	keys := f.ExtraFieldKeys()
	if len(keys) == 0 {
		return
	}
	fmt.Fprintf(sb, "Frontmatter: %s\n", strings.Join(keys, ", "))
}

// answerHomes is, for each question a note asks, by its QuestionKey, the best
// attempt that helped with it.
type answerHomes map[string]felt.TriedLine

// writeLines prints a line for each thing the note tried and each question it
// leaves open, and under a question the attempt that got furthest with it.
func writeLines(sb *strings.Builder, f *felt.Felt, homes answerHomes) {
	for _, a := range f.Tried() {
		fmt.Fprintf(sb, "Tried:    %s  %s\n", a.Question, attemptLine(a, ""))
	}
	for _, question := range f.Asks() {
		fmt.Fprintf(sb, "Asks:     %s\n", question)
		if home, ok := homes[felt.QuestionKey(question)]; ok {
			fmt.Fprintf(sb, "          %s: %s\n", home.Note.Address, attemptLine(home.Attempt, home.Note.Outcome))
		}
	}
}

func writeExtraFrontmatter(sb *strings.Builder, f *felt.Felt) {
	rest := felt.Felt{ExtraFields: maps.Clone(f.ExtraFields)}
	// writeLines has printed these, unless an entry of theirs doesn't read.
	if node := rest.ExtraFields[felt.TriedKey]; node != nil && len(node.Content) == len(f.Tried()) {
		delete(rest.ExtraFields, felt.TriedKey)
	}
	if node := rest.ExtraFields[felt.AsksKey]; node != nil && len(node.Content) == len(f.Asks()) {
		delete(rest.ExtraFields, felt.AsksKey)
	}
	raw := strings.TrimSpace(rest.ExtraFieldsYAML())
	if raw == "" {
		return
	}
	sb.WriteString("\nFrontmatter:\n")
	for _, line := range strings.Split(raw, "\n") {
		if line == "" {
			sb.WriteString("\n")
			continue
		}
		sb.WriteString("  " + line + "\n")
	}
}

func writeCitations(sb *strings.Builder, citations []felt.Citation) {
	if len(citations) == 0 {
		return
	}
	parts := make([]string, 0, len(citations))
	for _, citation := range citations {
		ref := citation.SourceID
		if citation.Fragment != "" {
			ref += "#" + citation.Fragment
		}
		parts = appendUniqueRef(parts, ref)
	}
	fmt.Fprintf(sb, "Cited by: %s\n", strings.Join(parts, ", "))
}

func writeConsumers(sb *strings.Builder, consumers []felt.DataFlowConsumer) {
	if len(consumers) == 0 {
		return
	}
	parts := make([]string, 0, len(consumers))
	for _, consumer := range consumers {
		ref := consumer.SourceID
		if consumer.InputID != "" {
			ref += "#" + consumer.InputID
		}
		if consumer.OutputID != "" {
			ref = consumer.OutputID + " \u2192 " + ref
		}
		parts = appendUniqueRef(parts, ref)
	}
	fmt.Fprintf(sb, "Consumed by: %s\n", strings.Join(parts, ", "))
}

// writeRefs renders the markdown links and wikilinks of the body and the outcome
// as a "Refs:" line, annotating which ones resolve to known fibers.
func writeRefs(sb *strings.Builder, f *felt.Felt, g *Graph, external *felt.ExternalRefs) {
	refs := f.ProseRefs()
	if len(refs) == 0 {
		return
	}
	var parts []string
	var ids []string
	if g != nil {
		ids = make([]string, 0, len(g.Nodes))
		for id := range g.Nodes {
			ids = append(ids, id)
		}
	}
	for _, ref := range refs {
		// A scoped wikilink (`[[sibling]]`) is printed as the ID it resolves
		// to, so every entry on the line is something `felt show` accepts.
		target := ref.Target
		if g != nil {
			if resolved, err := felt.ResolveScopedIDIn(ids, f.ID, ref.Target, external, g.AbsentNeighbors); err == nil {
				if _, ok := g.Nodes[resolved]; ok {
					target = resolved
				}
			}
		}
		if ref.Fragment != "" {
			target += "#" + ref.Fragment
		}
		parts = appendUniqueRef(parts, target)
	}
	fmt.Fprintf(sb, "Refs:     %s\n", strings.Join(parts, ", "))
}

// appendUniqueRef adds an ID to a reference line, skipping one already on it.
//
// These lines are ADDRESSES — each entry is something to hand back to `felt
// show` — so a fiber cited three times in a text says nothing more than one
// cited once, and the repeat only costs the reader a scan. Names are
// deliberately absent for the same reason: a line of twenty IDs each trailing
// a truncated title wraps into a paragraph, and the truncation is exactly
// where the title stops being informative.
func appendUniqueRef(parts []string, ref string) []string {
	for _, seen := range parts {
		if seen == ref {
			return parts
		}
	}
	return append(parts, ref)
}

// extractLede extracts the first substantive paragraph from a body.
// Skips a title-level heading (# ...) since it repeats the fiber name,
// then takes the first section heading (if any) plus its first paragraph.
func extractLede(body string) string {
	lines := strings.Split(body, "\n")
	var lede []string
	inParagraph := false

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)

		// Skip leading blank lines (including after a skipped title heading)
		if len(lede) == 0 && trimmed == "" {
			continue
		}

		// Skip title-level heading at the start (# but not ##)
		if len(lede) == 0 && strings.HasPrefix(trimmed, "# ") && !strings.HasPrefix(trimmed, "## ") {
			continue
		}

		// Section heading: include it, but stop if we already have paragraph content
		if strings.HasPrefix(trimmed, "#") {
			if inParagraph {
				break
			}
			lede = append(lede, line)
			continue
		}

		// Blank line between heading and paragraph: skip
		if len(lede) > 0 && !inParagraph && trimmed == "" {
			continue
		}

		// Blank line after paragraph: stop
		if inParagraph && trimmed == "" {
			break
		}

		inParagraph = true
		lede = append(lede, line)
	}

	return strings.Join(lede, "\n")
}
