package feltcli

import (
	"cmp"
	"fmt"
	"io"
	"math"
	"slices"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
)

// closestCap is how many near matches a search that found nothing offers.
const closestCap = 5

// closest is what a search of several words offers when no fiber holds them
// all: the words nothing holds, and the fibers that hold the rarest of the rest.
type closest struct {
	absent []string // empty when the search left bodies unread
	felts  []*felt.Felt
}

// closestTo searches the stores again, as peers of whichever is unnamed, for
// the fibers nearest to a query that matched none. It keeps the search's other
// filters, and is empty for a single word, a regular expression or --exact.
func (search lsSearch) closestTo(stores []felt.Peer) (closest, error) {
	var result closest
	var words, runs []string
	for _, term := range search.terms {
		if run := felt.SearchRun(term); run != "" && !slices.Contains(words, term) {
			words, runs = append(words, term), append(runs, run)
		}
	}
	if search.regex || search.exact || len(words) < 2 {
		return result, nil
	}
	mode := felt.ParseMetadataOnly
	if search.readsBodies() {
		mode = felt.ParseFull
	}

	type candidate struct {
		felt.Holding
		store felt.Peer
		score float64
	}
	var candidates []candidate
	holders := make([]float64, len(words))
	seen := map[string]bool{}
	for _, store := range stores {
		files, err := store.Storage.FilesHolding(runs, mode)
		if err != nil {
			return result, err
		}
		for _, file := range files {
			if seen[file.Path] {
				continue
			}
			seen[file.Path] = true
			candidates = append(candidates, candidate{Holding: file, store: store})
			for i, holds := range file.Holds {
				if holds {
					holders[i]++
				}
			}
		}
	}
	for i, word := range words {
		if holders[i] == 0 && mode == felt.ParseFull {
			result.absent = append(result.absent, word)
		}
	}
	// A word counts for more the fewer fibers hold it.
	for i := range candidates {
		for j, holds := range candidates[i].Holds {
			if holds {
				candidates[i].score += math.Log(1 + float64(len(candidates))/holders[j])
			}
		}
	}
	slices.SortStableFunc(candidates, func(a, b candidate) int { return cmp.Compare(b.score, a.score) })

	filters := search
	filters.query = ""
	for _, c := range candidates {
		if len(result.felts) == closestCap {
			break
		}
		felts, err := c.store.Storage.ListMetadataByIDs([]string{c.ID}, nil, false)
		if err != nil {
			return result, err
		}
		_, _, felts, _ = filters.apply(felts)
		for _, f := range felts {
			if c.store.Name != "" {
				f.ID = felt.StoreRef(c.store.Name, f.ID)
			}
			result.felts = append(result.felts, f)
		}
	}
	return result, nil
}

// write follows the line that says nothing matched.
func (c closest) write(w io.Writer) {
	if len(c.absent) > 0 {
		quoted := make([]string, len(c.absent))
		for i, word := range c.absent {
			quoted[i] = fmt.Sprintf("%q", word)
		}
		fmt.Fprintf(w, "No fiber here says %s\n", strings.Join(quoted, " or "))
	}
	if len(c.felts) == 0 {
		return
	}
	fmt.Fprint(w, "\nClosest, holding some of the words:\n")
	for _, f := range c.felts {
		fmt.Fprint(w, formatFeltTwoLine(f, 0, false))
	}
}
