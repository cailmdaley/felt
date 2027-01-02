package felt

import (
	"bytes"
	"strings"
	"testing"
)

func TestUnicodeSpecialLowerToASCII(t *testing.T) {
	t.Parallel()
	// Verify that across all non-ASCII Unicode code points, only U+0130 and
	// U+212A emit an ASCII byte under strings.ToLower.
	for r := rune(0x80); r <= 0x10FFFF; r++ {
		if r >= 0xD800 && r <= 0xDFFF {
			continue
		}
		lower := strings.ToLower(string(r))
		hasASCII := false
		for i := 0; i < len(lower); i++ {
			if lower[i] < 0x80 {
				hasASCII = true
				break
			}
		}
		if hasASCII && r != '\u0130' && r != '\u212a' {
			t.Fatalf("unexpected non-ASCII rune U+%04X lowercases to %q containing ASCII", r, lower)
		}
	}
}

func TestFoldMatcherMatchesToLowerSemantics(t *testing.T) {
	t.Parallel()
	needles := []string{
		"",
		"a",
		"covariance",
		"k-mode",
		"index",
		"étoile",
		"v2.1.0",
		"xyz",
	}
	haystacks := []string{
		"",
		"COVARIANCE matrix — with em-dash and → arrow",
		"no match here — just dashes … and ‘quotes’",
		"Turkish \u0130ndex and Kelvin \u212a-mode",
		"Une ÉTOILE brillante",
		"prefix V2.1.0 suffix",
		"covarian",
	}
	for _, needle := range needles {
		m := NewFoldMatcher(needle)
		for _, hay := range haystacks {
			want := strings.Contains(strings.ToLower(hay), needle)
			if got := m.MatchString(hay); got != want {
				t.Errorf("MatchString(%q, %q) = %v, want %v", needle, hay, got, want)
			}
			if got := m.MatchBytes([]byte(hay)); got != want {
				t.Errorf("MatchBytes(%q, %q) = %v, want %v", needle, hay, got, want)
			}
			if bytes.Contains(bytes.ToLower([]byte(hay)), []byte(needle)) != want {
				t.Fatalf("bytes/strings ToLower disagreed for (%q, %q)", needle, hay)
			}
			if IsASCII(needle) && IsASCII(hay) {
				wantIdx := strings.Index(strings.ToLower(hay), needle)
				if gotIdx := m.IndexStringASCII(hay); gotIdx != wantIdx {
					t.Errorf("IndexStringASCII(%q, %q) = %d, want %d", needle, hay, gotIdx, wantIdx)
				}
			}
		}
	}
}
