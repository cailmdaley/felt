package felt

import (
	"cmp"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// Two frontmatter lists say what a note did about the questions of its store:
// `tried` holds one entry for each thing tried on a question, `asks` the
// questions the note leaves open. A question is its own words: notes that use
// the same words mean the same question, and nothing else records it.
const (
	TriedKey = "tried"
	AsksKey  = "asks"
)

// What an attempt did for its question.
const (
	AnsweredYes    = "yes"    // the question is answered, or the problem solved
	AnsweredPartly = "partly" // a part is settled or ruled out
	AnsweredNo     = "no"     // the question stands as it did before
)

// answers orders what attempts did for a question, the least first.
var answers = []string{AnsweredNo, AnsweredPartly, AnsweredYes}

// Attempt is one entry of `tried`.
type Attempt struct {
	Question string `yaml:"question" json:"question"`
	What     string `yaml:"what" json:"what"`
	Answered string `yaml:"answered" json:"answered"`
	How      string `yaml:"how,omitempty" json:"how,omitempty"`
	At       string `yaml:"at,omitempty" json:"at,omitempty"` // YYYY-MM-DD
}

// Tried returns the attempts the note files, leaving out entries that name no
// question (CheckLines reports those).
func (f *Felt) Tried() []Attempt {
	var tried []Attempt
	for _, item := range sequenceItems(f.ExtraFields[TriedKey]) {
		var a Attempt
		if item.Decode(&a) == nil && QuestionKey(a.Question) != "" {
			a.Question = OneLine(a.Question)
			tried = append(tried, a)
		}
	}
	return tried
}

// Asks returns the questions the note leaves open.
func (f *Felt) Asks() []string {
	var asks []string
	for _, item := range sequenceItems(f.ExtraFields[AsksKey]) {
		if item.Kind == yaml.ScalarNode && QuestionKey(item.Value) != "" {
			asks = append(asks, OneLine(item.Value))
		}
	}
	return asks
}

func sequenceItems(node *yaml.Node) []*yaml.Node {
	if node == nil || node.Kind != yaml.SequenceNode {
		return nil
	}
	return node.Content
}

// Try files an attempt, dated today unless a says when. One with the same question and the same What is
// corrected in place, keeping the How and At that a leaves empty; corrected
// reports that.
func (f *Felt) Try(a Attempt) (corrected bool, err error) {
	for _, item := range sequenceItems(f.ExtraFields[TriedKey]) {
		if QuestionKey(mappingScalar(item, "question")) != QuestionKey(a.Question) || OneLine(mappingScalar(item, "what")) != a.What {
			continue
		}
		for _, field := range [][2]string{{"question", a.Question}, {"answered", a.Answered}, {"how", a.How}, {"at", a.At}} {
			if field[1] != "" {
				setMappingScalar(item, field[0], field[1])
			}
		}
		f.hasExtraYAML = false
		f.cachedExtraYAML = ""
		return true, nil
	}
	a.At = cmp.Or(a.At, time.Now().Format(time.DateOnly))
	return false, f.appendToList(TriedKey, a)
}

// Ask files a question the note leaves open; added is false when it already
// asks it.
func (f *Felt) Ask(question string) (added bool, err error) {
	for _, asked := range f.Asks() {
		if QuestionKey(asked) == QuestionKey(question) {
			return false, nil
		}
	}
	return true, f.appendToList(AsksKey, question)
}

func (f *Felt) appendToList(key string, value any) error {
	node := f.ExtraFields[key]
	if node == nil || node.Tag == "!!null" {
		return f.SetExtraField(key, []any{value})
	}
	if node.Kind != yaml.SequenceNode {
		return fmt.Errorf("%s: %s is not a list; mend it in the file first", f.ID, key)
	}
	var item yaml.Node
	if err := item.Encode(value); err != nil {
		return err
	}
	node.Content = append(node.Content, &item)
	node.Style = 0
	f.hasExtraYAML = false
	f.cachedExtraYAML = ""
	return nil
}

// RenameQuestion gives the note's lines on the question old the words of
// question, dropping an `asks` entry this repeats.
func (f *Felt) RenameQuestion(old, question string) {
	for _, item := range sequenceItems(f.ExtraFields[TriedKey]) {
		if QuestionKey(mappingScalar(item, "question")) == QuestionKey(old) {
			setMappingScalar(item, "question", question)
		}
	}
	asks := f.ExtraFields[AsksKey]
	seen := map[string]bool{}
	for _, item := range sequenceItems(asks) {
		if item.Kind == yaml.ScalarNode && QuestionKey(item.Value) == QuestionKey(old) {
			item.SetString(question)
		}
	}
	if asks != nil {
		asks.Content = slices.DeleteFunc(asks.Content, func(item *yaml.Node) bool {
			key := QuestionKey(item.Value)
			repeat := item.Kind == yaml.ScalarNode && seen[key]
			seen[key] = true
			return repeat
		})
	}
	f.hasExtraYAML = false
	f.cachedExtraYAML = ""
}

// CheckLines reports entries of `tried` and `asks` that say nothing readable.
func CheckLines(felts []*Felt) []CheckIssue {
	var issues []CheckIssue
	for _, f := range felts {
		report := func(path, message string) {
			issues = append(issues, CheckIssue{Level: CheckLevelWarning, FiberID: f.ID, Path: path, Message: message})
		}
		for _, key := range []string{TriedKey, AsksKey} {
			if node := f.ExtraFields[key]; node != nil && node.Kind != yaml.SequenceNode && node.Tag != "!!null" {
				report(key, "is not a list")
			}
		}
		for i, item := range sequenceItems(f.ExtraFields[TriedKey]) {
			var a Attempt
			at := fmt.Sprintf("%s[%d]", TriedKey, i)
			if err := item.Decode(&a); err != nil || QuestionKey(a.Question) == "" || OneLine(a.What) == "" {
				report(at, "needs a question and what was tried")
			} else if !slices.Contains(answers, a.Answered) {
				report(at, fmt.Sprintf("answered must be yes, partly or no, got %q", a.Answered))
			}
		}
		for i, item := range sequenceItems(f.ExtraFields[AsksKey]) {
			if item.Kind != yaml.ScalarNode || QuestionKey(item.Value) == "" {
				report(fmt.Sprintf("%s[%d]", AsksKey, i), "is not a question; quote one that holds a colon")
			}
		}
	}
	return issues
}

// Question is one question and every line on it across the stores searched.
type Question struct {
	Text  string
	Tried []TriedLine // oldest first
	Asked []*LinedNote
	words map[string]bool
}

// TriedLine is an attempt and the note that files it.
type TriedLine struct {
	Attempt
	Note *LinedNote
}

// LinedNote is a note that files lines, the store that holds it, and Address,
// its id as an argument from where the search ran.
type LinedNote struct {
	*Felt
	Storage *Storage
	Address string
}

// Answered is the most any attempt did for the question, "" when none was made.
func (q *Question) Answered() string {
	best := -1
	for _, t := range q.Tried {
		best = max(best, slices.Index(answers, t.Answered))
	}
	if best < 0 {
		return ""
	}
	return answers[best]
}

// Furthest is the latest of the attempts that did the most for the question,
// which must have one.
func (q *Question) Furthest() TriedLine {
	best := q.Answered()
	for _, t := range slices.Backward(q.Tried) {
		if t.Answered == best {
			return t
		}
	}
	return q.Tried[len(q.Tried)-1]
}

// Notes lists the notes with a line on the question, one for each line.
func (q *Question) Notes() []*LinedNote {
	notes := slices.Clone(q.Asked)
	for _, t := range q.Tried {
		notes = append(notes, t.Note)
	}
	return notes
}

// Questions gathers the lines of every store a search from s covers: s, the
// store enclosing it and the named ones. The questions with the most lines
// come first.
func (s *Storage) Questions() ([]*Question, error) {
	byKey := map[string]*Question{}
	var questions []*Question
	on := func(text string) *Question {
		key := QuestionKey(text)
		if byKey[key] == nil {
			byKey[key] = &Question{Text: text, words: questionWords(text)}
			questions = append(questions, byKey[key])
		}
		return byKey[key]
	}
	stores := []Peer{{Storage: s}}
	if external := s.ExternalRefs(); external != nil {
		stores = append(stores, Peer{Storage: s.openProject(external.ProjectDir())})
	}
	seen := map[string]bool{}
	for _, store := range append(stores, s.Peers()...) {
		felts, err := store.Storage.listWithLines()
		if err != nil {
			return nil, err
		}
		for _, f := range felts {
			if seen[f.Path] {
				continue
			}
			seen[f.Path] = true
			note := &LinedNote{Felt: f, Storage: store.Storage, Address: f.ID}
			if store.Name != "" {
				note.Address = StoreRef(store.Name, f.ID)
			}
			for _, a := range f.Tried() {
				q := on(a.Question)
				q.Tried = append(q.Tried, TriedLine{a, note})
			}
			for _, text := range f.Asks() {
				q := on(text)
				q.Asked = append(q.Asked, note)
			}
		}
	}
	for _, q := range questions {
		slices.SortStableFunc(q.Tried, func(a, b TriedLine) int { return cmp.Compare(a.At, b.At) })
	}
	slices.SortStableFunc(questions, func(a, b *Question) int {
		return cmp.Compare(len(b.Tried)+len(b.Asked), len(a.Tried)+len(a.Asked))
	})
	return questions, nil
}

// listWithLines returns the fibers with a `tried` or an `asks`, frontmatter
// only. It looks for the keys in the raw frontmatter, so every other fiber
// costs a read and no parse, and one that cannot be read is check's to report.
func (s *Storage) listWithLines() ([]*Felt, error) {
	if s.cacheDir != "" {
		return s.listWithLinesIndexed()
	}
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}
	return s.listFilesWith(files, false, func(_ int, file fiberFile) (*Felt, error) {
		frontmatter, err := readFrontmatterFile(file.path)
		if err != nil || !linesKey.Match(frontmatter) {
			return nil, nil
		}
		f, err := parseFrontmatter(file.id, frontmatter)
		if err != nil {
			return nil, nil
		}
		f.Path = canonicalPath(file)
		return f, nil
	})
}

var linesKey = regexp.MustCompile(`(?m)^(?:` + TriedKey + `|` + AsksKey + `):`)

// Keeper is who to tell about the note at id: the nearest fiber at or above it
// that is open or active, or that has an open or active `orchestrator` directly
// under it, which keeps the tree it sits in. Failing those it is the nearest
// one with a role, and nil when there is none.
func (s *Storage) Keeper(id string) *Felt {
	var ids []string
	for ; id != ""; id = ParentPath(id) {
		ids = append(ids, id, id+"/orchestrator")
	}
	felts, err := s.ListMetadataByIDs(ids, nil, false)
	if err != nil {
		return nil
	}
	for _, keeps := range []func(*Felt) bool{
		func(f *Felt) bool { return f.IsOpen() || f.IsActive() },
		func(f *Felt) bool { return f.Role != "" },
	} {
		if i := slices.IndexFunc(felts, keeps); i >= 0 {
			return felts[i]
		}
	}
	return nil
}

// How alike two questions are, from 0 to 1, that Nearest lists and SameAs
// takes for one question put twice.
const (
	alikeListed = 0.12
	alikeSame   = 0.42
)

// Nearest returns up to limit questions that share words with text, the
// closest first.
func Nearest(questions []*Question, text string, limit int) []*Question {
	return nearest(questions, limit, alikeListed, alikeness(text))
}

// SameAs settles which question text is. same is the one on file in those
// words, down to their endings and the small words between them; near are up to
// four that may be the same question in other words.
func SameAs(questions []*Question, text string) (same *Question, near []*Question) {
	words := questionWords(text)
	for _, q := range questions {
		if QuestionKey(q.Text) == QuestionKey(text) {
			return q, nil
		}
		if same == nil && len(words) > 0 && sameWords(words, q.words) {
			same = q
		}
	}
	if same != nil {
		return same, nil
	}
	return nil, nearest(questions, 4, alikeSame, alikeness(text))
}

// NearNote returns up to limit questions the note may be about. A question
// counts by how many of its words the note's name and outcome hold, the rarer
// ones for more, and by how close in the tree another note on it is. Tried on
// 207 notes that share a question with another note, the first three held it six
// times in ten; one note in 17 on another subject was given any.
func NearNote(questions []*Question, f *Felt, limit int) []*Question {
	words := questionWords(f.Name + " " + f.Outcome)
	uses := map[string]float64{}
	for _, q := range questions {
		for w := range q.words {
			uses[w]++
		}
	}
	return nearest(questions, limit, 0.5, func(q *Question) float64 {
		var held, all, kin float64
		shared := 0
		for w := range q.words {
			weight := math.Log(1 + float64(len(questions))/uses[w])
			all += weight
			if words[w] {
				held += weight
				shared++
			}
		}
		if shared < 2 {
			return 0
		}
		for _, note := range q.Notes() {
			if note.ID != f.ID {
				kin = max(kin, kinship(f.ID, note.ID))
			}
		}
		return held/max(all, 1) + kin/2
	})
}

// kinship is the share of id's path that other's begins with.
func kinship(id, other string) float64 {
	a, b := strings.Split(id, "/"), strings.Split(other, "/")
	n := 0
	for n < len(a) && n < len(b) && a[n] == b[n] {
		n++
	}
	return float64(n) / float64(len(a))
}

func alikeness(text string) func(*Question) float64 {
	words := questionWords(text)
	return func(q *Question) float64 {
		shared := 0
		for w := range words {
			if q.words[w] {
				shared++
			}
		}
		union := len(words) + len(q.words) - shared
		return float64(shared) / math.Sqrt(float64(max(union, 1)*max(len(words), 1)))
	}
}

func nearest(questions []*Question, limit int, least float64, score func(*Question) float64) []*Question {
	type scored struct {
		*Question
		score float64
	}
	var near []scored
	for _, q := range questions {
		if s := score(q); s > least {
			near = append(near, scored{q, s})
		}
	}
	slices.SortStableFunc(near, func(a, b scored) int { return cmp.Compare(b.score, a.score) })
	var found []*Question
	for _, n := range near[:min(limit, len(near))] {
		found = append(found, n.Question)
	}
	return found
}

func sameWords(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for w := range a {
		if !b[w] {
			return false
		}
	}
	return true
}

var (
	wordPattern = regexp.MustCompile(`[\p{L}\p{N}]+`)
	wordEnding  = regexp.MustCompile(`(?:ies|es|s|ing|ed)$`)
	smallWords  = func() map[string]bool {
		small := map[string]bool{}
		for _, w := range strings.Fields(`the a an of in on for to and or is are was were does do did how why what
			which can could should our we it its with from by at as that this be not no than when where there any
			have has much many`) {
			small[w] = true
		}
		return small
	}()
)

// questionWords is the set of words that tell one question from another: small
// words are left out and endings cut.
func questionWords(text string) map[string]bool {
	words := map[string]bool{}
	for _, w := range wordPattern.FindAllString(strings.ToLower(text), -1) {
		if !smallWords[w] && len([]rune(w)) > 1 {
			words[wordEnding.ReplaceAllString(w, "")] = true
		}
	}
	return words
}

// QuestionKey is what two spellings of one question share: its words in order,
// without case or punctuation.
func QuestionKey(text string) string {
	return strings.Join(wordPattern.FindAllString(strings.ToLower(text), -1), " ")
}

// OneLine folds runs of white space, newlines included, to single spaces.
func OneLine(text string) string { return strings.Join(strings.Fields(text), " ") }
