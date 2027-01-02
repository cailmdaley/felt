package felt

import (
	"math/rand"
	"regexp"
	"strings"
	"testing"
)

var (
	refCodeBlockRe = regexp.MustCompile("(?s)```[^`]*```|~~~[^~]*~~~")
	refCodeSpanRe  = regexp.MustCompile("`[^`]+`")
)

func refMaskCode(body string) string {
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
	blank(body, refCodeBlockRe)
	blank(string(masked), refCodeSpanRe)
	return string(masked)
}

func TestMaskCodeMatchesReferenceEdgeCases(t *testing.T) {
	t.Parallel()
	cases := []string{
		"",
		"no code here [[ref]] [a](b)",
		"`a`",
		"``",
		"```",
		"````",
		"`````",
		"``````",
		"```````",
		"`````````",
		"~~~",
		"~~~~",
		"~~~~~~",
		"~~~~~~~",
		"````a```",
		"`````a```",
		"````a````",
		"```````a```",
		"```a`b```",
		"```a``b```",
		"```a~~~b~~~`",
		"```a`~~~b~~~",
		"```~~~```~~~",
		"~~~```~~~```",
		"~~~a`b`c~~~",
		"`a``b`",
		"`a```b`",
		"``a`",
		"`a``",
		"```unclosed fence with `inline` and [[ref]]",
		"~~~unclosed tilde with `inline` and [[ref]]",
		"```a\n[[x]]\n``` and `[y](z)` and ~~~\n[[w]]\n~~~",
		"[`felt nest`](target) and `[[ignored]]`",
		"```\x00```",
		"`\x00`",
	}
	for _, tc := range cases {
		got := maskCode(tc)
		want := refMaskCode(tc)
		if got != want {
			t.Errorf("maskCode(%q)\n got: %q\nwant: %q", tc, got, want)
		}
	}
}

func TestMaskCodeMatchesReferenceRandomized(t *testing.T) {
	t.Parallel()
	alphabet := []byte{'`', '~', 'a', '\n', '[', ']', '(', ')', ' '}
	rng := rand.New(rand.NewSource(42))
	for iter := range 10000 {
		n := rng.Intn(80)
		buf := make([]byte, n)
		for i := range n {
			buf[i] = alphabet[rng.Intn(len(alphabet))]
		}
		s := string(buf)
		got := maskCode(s)
		want := refMaskCode(s)
		if got != want {
			t.Fatalf("iter %d: maskCode(%q)\n got: %q\nwant: %q", iter, s, got, want)
		}
	}
}

func TestMaskCodeLinearOnPathologicalInput(t *testing.T) {
	t.Parallel()
	// Many unclosed fences and backticks must stay linear.
	var sb strings.Builder
	for range 2000 {
		sb.WriteString("```text`more ")
	}
	s := sb.String()
	got := maskCode(s)
	want := refMaskCode(s)
	if got != want {
		t.Fatalf("pathological input mismatch")
	}
}
