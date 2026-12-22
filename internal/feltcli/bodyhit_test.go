package feltcli

import (
	"regexp"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/cailmdaley/felt/internal/felt"
)

func TestBodyHitLine(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("filler words ", 20) + "the needle sits here " + strings.Repeat("and more follows ", 20)
	for _, tt := range []struct {
		name, query, body, want string
		regex                   bool
	}{
		{name: "drops the list mark", query: "needle", body: "intro\n\n- a **needle** here\n", want: "a **needle** here"},
		{name: "drops the heading mark", query: "needle", body: "## Needle\n\nneedle again", want: "Needle"},
		{name: "keeps a number that opens a sentence", query: "needle", body: "2026 needle", want: "2026 needle"},
		{name: "prefers the line holding more words", query: "needle thread", body: "a needle\na thread\nthread the needle\n", want: "thread the needle"},
		// "noted" is in the name, so the line for it alone says nothing new.
		{name: "looks for the words the metadata lacks", query: "noted needle", body: "noted twice\na needle\n", want: "a needle"},
		{name: "a regex shows its own line", query: `need\w+ \d+`, regex: true, body: "needle\n> needle 42\r\n", want: "needle 42"},
		{name: "a regex across lines shows none", query: `one\ntwo`, regex: true, body: "one\ntwo"},
		{name: "finds a word after a letter that lowercases longer", query: "needle", body: strings.Repeat("İ", 200) + " needle", want: "…" + strings.Repeat("İ", 113) + " needle"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			search, err := compileSearch(tt.query, "", true, nil, nil, nil, false, tt.regex, true, false)
			if err != nil {
				t.Fatal(err)
			}
			f := &felt.Felt{ID: "a", Name: "Noted", Body: tt.body}
			if got := (bodyHit{&search, f}).line(); got != tt.want {
				t.Fatalf("line = %q, want %q", got, tt.want)
			}
		})
	}
	search, err := compileSearch("needle", "", true, nil, nil, nil, false, false, true, false)
	if err != nil {
		t.Fatal(err)
	}
	got := bodyHit{&search, &felt.Felt{ID: "a", Name: "Noted", Body: long}}.line()
	if n := utf8.RuneCountInString(got); n > bodyLineRunes+2 {
		t.Fatalf("a long line prints %d characters: %q", n, got)
	}
	if !regexp.MustCompile(`^…\w.* the needle sits here .*\w…$`).MatchString(got) {
		t.Fatalf("a long line is not cut between words around the match: %q", got)
	}
}
