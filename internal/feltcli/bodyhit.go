package feltcli

import (
	"regexp"
	"strings"
	"unicode"

	"github.com/cailmdaley/felt/internal/felt"
)

// bodyHit is a match that needed the fiber's body.
type bodyHit struct {
	search *lsSearch
	f      *felt.Felt
}

// A body line prints at most bodyLineRunes long, with about bodyLineLead
// before the first word that matched.
const (
	bodyLineRunes = 120
	bodyLineLead  = 40
)

// lineMarker is the list, quote or heading mark a Markdown line opens with.
var lineMarker = regexp.MustCompile(`^\s*(?:(?:[-+*>]|#{1,6}|\d+[.)])\s+)*`)

// line is the body line that shows why the fiber matched, clipped: for a regex,
// the first that matches; for words, the first holding the most of those the
// metadata lacks, since the metadata prints above it. It is "" when no single
// line does. It is worked out only for the hits that print.
func (hit bodyHit) line() string {
	re, body := hit.search.re, hit.f.Body
	if hit.search.regex {
		for line := range strings.Lines(body) {
			if at := re.FindStringIndex(strings.TrimRight(line, "\r\n")); at != nil {
				return clipBodyLine(line, at[0])
			}
		}
		return ""
	}
	name := hit.f.DisplayName()
	searchText := hit.f.SearchText()
	var words []string
	var wordMatchers []felt.FoldMatcher
	allASCII := true
	for i, term := range hit.search.terms {
		var m felt.FoldMatcher
		if i < len(hit.search.matchers) {
			m = hit.search.matchers[i]
		} else {
			m = felt.NewFoldMatcher(term)
		}
		if !m.MatchString(name) && !m.MatchString(hit.f.ID) && !m.MatchString(searchText) {
			words = append(words, term)
			wordMatchers = append(wordMatchers, m)
			if !felt.IsASCII(term) {
				allASCII = false
			}
		}
	}
	if len(words) == 0 {
		return ""
	}
	// Fast path for a single ASCII word: find the first match directly in body
	// instead of scanning every preceding line separately.
	if len(words) == 1 && allASCII {
		if idx := wordMatchers[0].IndexStringASCII(body); idx >= 0 &&
			!strings.Contains(body[:idx], "\u0130") && !strings.Contains(body[:idx], "\u212a") {
			lineStart := strings.LastIndexByte(body[:idx], '\n') + 1
			lineEnd := len(body)
			if nl := strings.IndexByte(body[idx:], '\n'); nl >= 0 {
				lineEnd = idx + nl + 1
			}
			return clipBodyLine(body[lineStart:lineEnd], idx-lineStart)
		}
	}
	best, bestHeld := "", 0
	for line := range strings.Lines(body) {
		held := 0
		for i := range wordMatchers {
			if wordMatchers[i].MatchString(line) {
				held++
			}
		}
		if held > bestHeld {
			best, bestHeld = line, held
			if held == len(words) {
				break
			}
		}
	}
	if best == "" {
		return ""
	}
	if allASCII && felt.IsASCII(best) {
		minAt := -1
		for i := range wordMatchers {
			if idx := wordMatchers[i].IndexStringASCII(best); idx >= 0 && (minAt < 0 || idx < minAt) {
				minAt = idx
			}
		}
		if minAt < 0 {
			return clipBodyLine(best, 0)
		}
		return clipBodyLine(best, minAt)
	}
	// Lowercasing can change a line's length, so find the word in the line itself.
	quoted := make([]string, len(words))
	for i, w := range words {
		quoted[i] = regexp.QuoteMeta(w)
	}
	at := regexp.MustCompile("(?i)" + strings.Join(quoted, "|")).FindStringIndex(best)
	if at == nil {
		return clipBodyLine(best, 0)
	}
	return clipBodyLine(best, at[0])
}

// clipBodyLine drops the line's opening mark and clips it around the byte
// offset at.
func clipBodyLine(line string, at int) string {
	mark := len(lineMarker.FindString(line))
	return clipAround(strings.TrimSpace(line[mark:]), max(0, at-mark))
}

// clipAround cuts line to bodyLineRunes around the byte offset at, between
// words where it can, with an ellipsis for each end it drops.
func clipAround(line string, at int) string {
	runes := []rune(line)
	if len(runes) <= bodyLineRunes {
		return line
	}
	start := max(0, len([]rune(line[:min(at, len(line))]))-bodyLineLead)
	start = min(start, len(runes)-bodyLineRunes)
	end := start + bodyLineRunes
	head, tail := "", ""
	if start > 0 {
		head = "…"
		for i := start; i < start+bodyLineLead/2; i++ {
			if unicode.IsSpace(runes[i]) {
				start = i + 1
				break
			}
		}
	}
	if end < len(runes) {
		tail = "…"
		for i := end; i > end-bodyLineLead/2; i-- {
			if unicode.IsSpace(runes[i]) {
				end = i
				break
			}
		}
	}
	return head + string(runes[start:end]) + tail
}
