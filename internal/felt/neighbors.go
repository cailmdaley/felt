package felt

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

func absentNeighborError(query string, absent map[string]int) error {
	neighbor := strings.SplitN(cleanLookupID(query), "/", 2)[0]
	if _, ok := absent[neighbor]; ok {
		return &absentNeighbor{neighbor: neighbor, query: query}
	}
	return nil
}

// absentNeighbor reports a path under a declared neighbor this store does not
// hold. Another store may: a search over several goes on, as past any miss.
type absentNeighbor struct{ neighbor, query string }

func (e *absentNeighbor) Error() string {
	return fmt.Sprintf("neighbor %q is not mounted: %s", e.neighbor, e.query)
}

func (e *absentNeighbor) Unwrap() error { return &NoFiberMatchError{Query: e.query} }

// AbsentNeighbors returns the root fiber's declared neighbors that are neither
// mounted inside this store nor reachable through an enclosing store. Each count starts at zero for check.
func (s *Storage) AbsentNeighbors() (map[string]int, error) {
	_, absent, err := s.neighborState()
	return absent, err
}

func (s *Storage) neighborState() (string, map[string]int, error) {
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return "", nil, err
	}
	var roots []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), FileExt) {
			roots = append(roots, strings.TrimSuffix(entry.Name(), FileExt))
		}
	}
	absent := map[string]int{}
	if len(roots) != 1 {
		return "", absent, nil
	}
	rootID := roots[0]
	f, err := s.readPathWithMode(filepath.Join(s.root, rootID+FileExt), rootID, ParseMetadataOnly)
	if err != nil {
		// CheckFiles reports an unreadable root; it cannot declare neighbors.
		return rootID, absent, nil
	}
	var neighbors []string
	if node := f.ExtraFields["neighbors"]; node != nil {
		if node.Kind == yaml.ScalarNode {
			var neighbor string
			err = node.Decode(&neighbor)
			if neighbor != "" {
				neighbors = []string{neighbor}
			}
		} else {
			err = node.Decode(&neighbors)
		}
		if err != nil {
			return rootID, nil, fmt.Errorf("%s neighbors: %w", rootID, err)
		}
	}
	stores := []string{s.root}
	if outer, _, mounted := s.EnclosingStore(); mounted {
		stores = append(stores, outer)
	}
	for _, neighbor := range neighbors {
		reachable := false
		for _, store := range stores {
			for _, p := range []string{neighbor, neighbor + FileExt} {
				if _, err := os.Stat(filepath.Join(store, p)); err == nil {
					reachable = true
				}
			}
		}
		if !reachable {
			absent[neighbor] = 0
		}
	}
	return rootID, absent, nil
}
