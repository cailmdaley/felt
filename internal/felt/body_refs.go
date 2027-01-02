// Package felt provides the core data structures and operations for the felt task tracker.
package felt

import (
	"bytes"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
)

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
	maskFencedBlocks(body, masked)
	maskInlineCode(masked)
	return string(masked)
}

// maskFencedBlocks blanks every non-overlapping ```...``` (without backticks
// inside) or ~~~...~~~ (without tildes inside) span in body, scanning linearly
// left to right.
func maskFencedBlocks(body string, masked []byte) {
	n := len(body)
	i := 0
	nextTick := strings.IndexByte(body, '`')
	nextTilde := strings.IndexByte(body, '~')
	advance := func(pos int, ch byte, cached int) int {
		if cached >= pos || cached < 0 {
			return cached
		}
		rel := strings.IndexByte(body[pos:], ch)
		if rel < 0 {
			return -1
		}
		return pos + rel
	}
	for {
		nextTick = advance(i, '`', nextTick)
		nextTilde = advance(i, '~', nextTilde)
		var pos int
		var ch byte
		switch {
		case nextTick < 0 && nextTilde < 0:
			return
		case nextTick < 0:
			pos, ch = nextTilde, '~'
		case nextTilde < 0:
			pos, ch = nextTick, '`'
		case nextTick < nextTilde:
			pos, ch = nextTick, '`'
		default:
			pos, ch = nextTilde, '~'
		}
		runEnd := pos + 1
		for runEnd < n && body[runEnd] == ch {
			runEnd++
		}
		runLen := runEnd - pos
		if runLen < 3 {
			i = runEnd
			continue
		}
		if runLen >= 6 {
			clear(masked[pos : pos+6])
			i = pos + 6
			continue
		}
		start := runEnd - 3
		rel := strings.IndexByte(body[runEnd:], ch)
		if rel < 0 {
			if ch == '`' {
				nextTick = -1
			} else {
				nextTilde = -1
			}
			i = runEnd
			continue
		}
		closePos := runEnd + rel
		if closePos+2 < n && body[closePos+1] == ch && body[closePos+2] == ch {
			clear(masked[start : closePos+3])
			i = closePos + 3
			continue
		}
		if ch == '`' {
			nextTick = closePos
		} else {
			nextTilde = closePos
		}
		i = runEnd
	}
}

// maskInlineCode blanks every non-overlapping `...` span (at least one
// non-backtick byte between backticks) in masked, scanning linearly.
func maskInlineCode(masked []byte) {
	n := len(masked)
	i := 0
	for i < n {
		rel := bytes.IndexByte(masked[i:], '`')
		if rel < 0 {
			return
		}
		pos := i + rel
		for pos+1 < n && masked[pos+1] == '`' {
			pos++
		}
		if pos+1 >= n {
			return
		}
		rel2 := bytes.IndexByte(masked[pos+1:], '`')
		if rel2 < 0 {
			return
		}
		end := pos + 1 + rel2 + 1
		clear(masked[pos:end])
		i = end
	}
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

// mayHoldRefs reports whether text spells the opening of any link: without
// one, bodyRefSites finds nothing in it.
func mayHoldRefs(text string) bool {
	return strings.Contains(text, "[[") || strings.Contains(text, "](")
}

// bodyRefSites finds every fiber reference in body: markdown links first,
// then wikilinks, each in document order, skipping code.
func bodyRefSites(body string) []bodyRefSite {
	if !mayHoldRefs(body) {
		return nil
	}
	var sites []bodyRefSite
	masked := maskCode(body)
	for _, markdown := range []bool{true, false} {
		var matches [][]int
		if markdown {
			if !strings.Contains(masked, "](") {
				continue
			}
			matches = markdownLinks(masked)
		} else {
			if !strings.Contains(masked, "[[") {
				continue
			}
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

// ProseRefs finds the fiber references in f's body, then those only its
// outcome makes.
func (f *Felt) ProseRefs() []BodyRef {
	refs := ExtractBodyRefs(f.Body)
	for _, ref := range ExtractBodyRefs(f.Outcome) {
		if !slices.Contains(refs, ref) {
			refs = append(refs, ref)
		}
	}
	return refs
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

// rewriteBodyRefs replaces the target of every body reference for which
// rewrite returns a new spelling, leaving fragments, labels, link text, code
// and the sites skip picks untouched. It reports whether anything changed.
func rewriteBodyRefs(body string, skip func(bodyRefSite) bool, rewrite func(target string) (string, bool)) (string, bool) {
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
// when it has that shape, so a caller can leave those to rewriteBodyRefs. The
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
// so a subsequent rewriteBodyRefs pass can leave them untouched.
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
