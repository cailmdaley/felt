package felt

import (
	"bytes"
	"fmt"
	"os"
	"slices"
	"strings"
)

// minSearchRun is the shortest run of letters and digits worth looking for in
// raw bytes: a shorter one is in nearly every file.
const minSearchRun = 3

// ListMentioning returns the fibers that may hold every one of terms, which are
// lowercase, somewhere in their id or their file. It rules a file out on its raw
// bytes, so a search costs a YAML parse per likely match and not per fiber; the
// caller still matches what it gets. A mode of ParseMetadataOnly looks at the
// frontmatter alone.
//
// ruledOut holds the paths of the other files, for a caller that visits several
// stores and must not meet one of them again under another id.
func (s *Storage) ListMentioning(terms []string, mode ParseMode, includeModTime bool) (felts []*Felt, ruledOut []string, err error) {
	return s.ListMentioningWithOptions(terms, mode, includeModTime, true, true)
}

// ListMentioningWithOptions is ListMentioning with fine-grained control over
// decoding ExtraFields and hydrating bodies for metadata-matched fibers.
func (s *Storage) ListMentioningWithOptions(terms []string, mode ParseMode, includeModTime, needExtraFields, needAllBodies bool) (felts []*Felt, ruledOut []string, err error) {
	if s.cacheDir != "" {
		return s.listMentioningIndexed(terms, mode, includeModTime, needExtraFields, needAllBodies)
	}
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, nil, err
	}
	runs := searchRuns(terms)
	felts, err = s.listFilesWith(files, includeModTime, func(_ int, file fiberFile) (*Felt, error) {
		return readMentioning(file, runs, mode)
	})
	if err != nil {
		return nil, nil, err
	}
	kept := 0
	for _, file := range files {
		if kept < len(felts) && felts[kept].ID == file.id {
			kept++
			continue
		}
		ruledOut = append(ruledOut, canonicalPath(file))
	}
	return felts, ruledOut, nil
}

func readMentioning(file fiberFile, runs [][]byte, mode ParseMode) (f *Felt, err error) {
	var data, frontmatter []byte
	if mode == ParseMetadataOnly {
		frontmatter, err = readFrontmatterFile(file.path)
		data = frontmatter
	} else if data, err = os.ReadFile(file.path); err == nil {
		// A file with no frontmatter is reported by the parse below.
		frontmatter, _, _ = SplitFrontmatter(data, false)
	}
	if err != nil {
		return nil, fmt.Errorf("reading file %s: %w", file.path, err)
	}
	if !mayMention(file.id, data, frontmatter, runs) {
		return nil, nil
	}
	if mode == ParseMetadataOnly {
		f, err = parseFrontmatter(file.id, frontmatter)
		if err != nil {
			err = fmt.Errorf("reading file %s: %w", file.path, err)
		}
	} else {
		f, err = ParseWithMode(file.id, data, mode)
	}
	if err != nil {
		return nil, err
	}
	f.Path = canonicalPath(file)
	return f, nil
}

// mayMention reports whether a fiber's text can hold every run. YAML can spell a
// letter as an escape, so a backslash in the frontmatter rules nothing out.
func mayMention(id string, data, frontmatter []byte, runs [][]byte) bool {
	if len(runs) == 0 || bytes.IndexByte(frontmatter, '\\') >= 0 {
		return true
	}
	id = strings.ToLower(id)
	var lower []byte
	for _, run := range runs {
		if strings.Contains(id, string(run)) {
			continue
		}
		if lower == nil {
			lower = bytes.ToLower(data)
		}
		if !bytes.Contains(lower, run) {
			return false
		}
	}
	return true
}

// searchRuns returns the SearchRun of each term that has one.
func searchRuns(terms []string) [][]byte {
	var runs [][]byte
	for _, term := range terms {
		if run := SearchRun(term); run != "" {
			runs = append(runs, []byte(run))
		}
	}
	return runs
}

// SearchRun returns the longest run of ASCII letters and digits in a lowercase
// term, or "" when it is too short to look for. Every other character can read
// differently in the file than in the parsed fiber: YAML quotes, folds lines
// and doubles apostrophes.
func SearchRun(term string) string {
	longest := ""
	for _, run := range strings.FieldsFunc(term, func(r rune) bool {
		return !('a' <= r && r <= 'z' || '0' <= r && r <= '9')
	}) {
		if len(run) > len(longest) {
			longest = run
		}
	}
	if len(longest) < minSearchRun {
		return ""
	}
	return longest
}

// Holding is a fiber file and which of the runs asked for it holds.
type Holding struct {
	ID    string
	Path  string
	Holds []bool
}

// FilesHolding returns, in store order, the fiber files with any of runs in
// their id or their bytes. It parses nothing, so an escaped letter in YAML hides
// a run from it. A mode of ParseMetadataOnly looks at the frontmatter alone.
func (s *Storage) FilesHolding(runs []string, mode ParseMode) ([]Holding, error) {
	if s.cacheDir != "" {
		return s.filesHoldingIndexed(runs, mode)
	}
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}
	read := os.ReadFile
	if mode == ParseMetadataOnly {
		read = readFrontmatterFile
	}
	found := make([]Holding, len(files))
	parallelFileWork(len(files), func(i int) {
		data, err := read(files[i].path)
		if err != nil {
			return
		}
		data = bytes.ToLower(data)
		id := strings.ToLower(files[i].id)
		holds := make([]bool, len(runs))
		for j, run := range runs {
			holds[j] = strings.Contains(id, run) || bytes.Contains(data, []byte(run))
		}
		if slices.Contains(holds, true) {
			found[i] = Holding{ID: files[i].id, Path: canonicalPath(files[i]), Holds: holds}
		}
	})
	return slices.DeleteFunc(found, func(h Holding) bool { return h.Holds == nil }), nil
}
