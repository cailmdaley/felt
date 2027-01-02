package felt

import (
	"bytes"
	"strings"
)

var (
	// Only two non-ASCII Unicode code points produce an ASCII byte under
	// strings.ToLower / bytes.ToLower:
	//   U+0130 (İ, UTF-8 0xC4 0xB0) -> "i\u0307"
	//   U+212A (K, UTF-8 0xE2 0x84 0xAA) -> "k"
	utf8CapitalIDot = []byte{0xC4, 0xB0}
	utf8KelvinSign  = []byte{0xE2, 0x84, 0xAA}
)

const (
	strCapitalIDot = "\u0130"
	strKelvinSign  = "\u212a"
)

// FoldMatcher searches byte slices or strings for a lowercased needle using
// Go's strings.ToLower case-folding semantics without allocating lowercased
// copies of the haystack.
type FoldMatcher struct {
	needle    []byte
	needleStr string
	shift     [256]int
	ascii     bool
	hasI      bool
	hasK      bool
}

// NewFoldMatcher compiles a case-insensitive matcher for needleLower, which
// must already be lowercased.
func NewFoldMatcher(needleLower string) FoldMatcher {
	m := FoldMatcher{
		needle:    []byte(needleLower),
		needleStr: needleLower,
		ascii:     isASCIIString(needleLower),
	}
	if !m.ascii || len(needleLower) == 0 {
		return m
	}
	n := len(needleLower)
	for i := range m.shift {
		m.shift[i] = n
	}
	for i := 0; i < n-1; i++ {
		c := needleLower[i]
		skip := n - 1 - i
		m.shift[c] = skip
		if c >= 'a' && c <= 'z' {
			m.shift[c-32] = skip
		}
	}
	for i := 0; i < n; i++ {
		switch needleLower[i] {
		case 'i':
			m.hasI = true
		case 'k':
			m.hasK = true
		}
	}
	return m
}

// MatchBytes reports whether bytes.ToLower(haystack) contains m's needle.
func (m *FoldMatcher) MatchBytes(haystack []byte) bool {
	n := len(m.needle)
	if n == 0 {
		return true
	}
	if !m.ascii {
		return bytes.Contains(bytes.ToLower(haystack), m.needle)
	}
	if len(haystack) >= n && m.matchBytesASCII(haystack) {
		return true
	}
	if (m.hasI && bytes.Contains(haystack, utf8CapitalIDot)) ||
		(m.hasK && bytes.Contains(haystack, utf8KelvinSign)) {
		return bytes.Contains(bytes.ToLower(haystack), m.needle)
	}
	return false
}

// MatchString reports whether strings.ToLower(haystack) contains m's needle.
func (m *FoldMatcher) MatchString(haystack string) bool {
	n := len(m.needleStr)
	if n == 0 {
		return true
	}
	if !m.ascii {
		return strings.Contains(strings.ToLower(haystack), m.needleStr)
	}
	if len(haystack) >= n && m.matchStringASCII(haystack) {
		return true
	}
	if (m.hasI && strings.Contains(haystack, strCapitalIDot)) ||
		(m.hasK && strings.Contains(haystack, strKelvinSign)) {
		return strings.Contains(strings.ToLower(haystack), m.needleStr)
	}
	return false
}

// IndexStringASCII returns the byte index of the first ASCII case-insensitive
// match of m's needle in haystack, or -1 if absent. Callers use it only when
// both needle and haystack are ASCII; non-ASCII lines fall back to regexp so
// byte offsets stay exact when lowercasing changes UTF-8 byte lengths.
func (m *FoldMatcher) IndexStringASCII(haystack string) int {
	n := len(m.needleStr)
	if n == 0 {
		return 0
	}
	if !m.ascii || len(haystack) < n {
		return -1
	}
	last := m.needleStr[n-1]
	limit := len(haystack) - n
	if last >= 'a' && last <= 'z' {
		for i := 0; i <= limit; {
			b := haystack[i+n-1]
			if (b | 0x20) == last {
				matched := true
				for j := 0; j < n-1; j++ {
					if asciiLowerByte(haystack[i+j]) != m.needleStr[j] {
						matched = false
						break
					}
				}
				if matched {
					return i
				}
			}
			i += m.shift[b]
		}
		return -1
	}
	for i := 0; i <= limit; {
		b := haystack[i+n-1]
		if b == last {
			matched := true
			for j := 0; j < n-1; j++ {
				if asciiLowerByte(haystack[i+j]) != m.needleStr[j] {
					matched = false
					break
				}
			}
			if matched {
				return i
			}
		}
		i += m.shift[b]
	}
	return -1
}

// IsASCII reports whether s contains only ASCII bytes.
func IsASCII(s string) bool {
	return isASCIIString(s)
}

// MatchBytesASCII reports whether bytes.ToLower(haystack) contains m's needle
// assuming haystack contains neither U+0130 nor U+212A (verified at index time).
func (m *FoldMatcher) MatchBytesASCII(haystack []byte) bool {
	n := len(m.needle)
	if n == 0 {
		return true
	}
	if !m.ascii {
		return bytes.Contains(bytes.ToLower(haystack), m.needle)
	}
	return len(haystack) >= n && m.matchBytesASCII(haystack)
}

func (m *FoldMatcher) matchBytesASCII(haystack []byte) bool {
	n := len(m.needle)
	last := m.needle[n-1]
	limit := len(haystack) - n
	if last >= 'a' && last <= 'z' {
		for i := 0; i <= limit; {
			b := haystack[i+n-1]
			if (b | 0x20) == last {
				matched := true
				for j := 0; j < n-1; j++ {
					if asciiLowerByte(haystack[i+j]) != m.needle[j] {
						matched = false
						break
					}
				}
				if matched {
					return true
				}
			}
			i += m.shift[b]
		}
		return false
	}
	for i := 0; i <= limit; {
		b := haystack[i+n-1]
		if b == last {
			matched := true
			for j := 0; j < n-1; j++ {
				if asciiLowerByte(haystack[i+j]) != m.needle[j] {
					matched = false
					break
				}
			}
			if matched {
				return true
			}
		}
		i += m.shift[b]
	}
	return false
}

func (m *FoldMatcher) matchStringASCII(haystack string) bool {
	return m.IndexStringASCII(haystack) >= 0
}

func asciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

// containsSpecialFoldRunes reports whether data contains U+0130 or U+212A,
// the only non-ASCII runes whose lowercase forms contain an ASCII byte.
func containsSpecialFoldRunes(data []byte) bool {
	return bytes.Contains(data, utf8CapitalIDot) || bytes.Contains(data, utf8KelvinSign)
}
