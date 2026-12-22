package felt

import (
	"regexp"
	"strings"
)

// Section is a Markdown heading and the text under it, its own heading line
// and subsections included.
type Section struct {
	Level   int
	Heading string
	Text    string
}

// Words counts the words in the section's text.
func (s Section) Words() int { return len(strings.Fields(s.Text)) }

// Named reports whether heading names the section. Headings are compared as
// slugs, so case and punctuation don't matter.
func (s Section) Named(heading string) bool { return Slugify(s.Heading) == Slugify(heading) }

var (
	headingRe = regexp.MustCompile(`^(#{1,6})[ \t]+(.+)`)
	fenceRe   = regexp.MustCompile("^\\s*(```+|~~~+)([^`]*)$")
)

// Sections lists the headings of body in order, skipping fenced code.
func Sections(body string) []Section {
	var sections []Section
	var starts []int
	fence := ""
	offset := 0
	for line := range strings.Lines(body) {
		start := offset
		offset += len(line)
		line = strings.TrimRight(line, " \t\r\n")
		if m := fenceRe.FindStringSubmatch(line); m != nil {
			if fence == "" {
				fence = m[1]
			} else if strings.HasPrefix(m[1], fence) && m[2] == "" {
				fence = ""
			}
			continue
		}
		if m := headingRe.FindStringSubmatch(line); m != nil && fence == "" {
			sections = append(sections, Section{Level: len(m[1]), Heading: m[2]})
			starts = append(starts, start)
		}
	}
	for i := range sections {
		end := len(body)
		for j := i + 1; j < len(sections); j++ {
			if sections[j].Level <= sections[i].Level {
				end = starts[j]
				break
			}
		}
		sections[i].Text = body[starts[i]:end]
	}
	return sections
}
