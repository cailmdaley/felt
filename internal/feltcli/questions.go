package feltcli

import (
	"cmp"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

// questionsCap is how many questions a listing prints before the remainder line.
const questionsCap = 20

func (a *app) questionsCmd() *cobra.Command {
	var open, rename bool
	var limit int
	command := &cobra.Command{
		Use:   `questions ["words"]`,
		Short: "List what the notes have asked and tried",
		Long: `Lists the questions on file, the ones with the most lines first: how far any
attempt got (answered, partly, open), how many attempts there are, how many notes ask
it, and the note that got furthest. With words, the questions nearest to them; with a question's own
words, everything tried on it and who asks it.

Questions live in the notes that file them (felt tried, felt asks), and notes
that use the same words mean the same question. Every store felt find searches
is read.

--rename "old" "new" gives a question other words in every note that has it.
When the new words are a question already on file, the two become one.`,
		Example: `  felt questions "bias of the covariance"
  felt questions --open --limit 0
  felt questions --rename "Why is it noisy?" "Why is the covariance noisy at large scales?"`,
		Args: func(cmd *cobra.Command, args []string) error {
			if rename {
				return cobra.ExactArgs(2)(cmd, args)
			}
			return cobra.MaximumNArgs(1)(cmd, args)
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, _, err := felt.RequireStore(a.env, a.dir)
			if err != nil {
				return err
			}
			questions, err := storage.Questions()
			if err != nil {
				return err
			}
			if rename {
				return a.renameQuestion(questions, args[0], args[1])
			}
			if len(args) == 1 {
				same, _ := felt.SameAs(questions, args[0])
				switch {
				case same != nil && a.json:
					return a.outputJSON([]questionJSON{jsonQuestion(same)})
				case same != nil:
					writeQuestion(a.env.Stdout, same)
					return nil
				}
				questions = felt.Nearest(questions, args[0], len(questions))
			}
			if open {
				questions = slices.DeleteFunc(questions, func(q *felt.Question) bool {
					return len(q.Asked) == 0 || q.Answered() == felt.AnsweredYes
				})
			}
			if a.json {
				out := make([]questionJSON, len(questions))
				for i, q := range questions {
					out[i] = jsonQuestion(q)
				}
				return a.outputJSON(out)
			}
			if len(questions) == 0 {
				fmt.Fprintln(a.env.Stdout, "No such question on file")
				return nil
			}
			shown := questions
			if limit > 0 && len(shown) > limit {
				shown = shown[:limit]
			}
			for _, q := range shown {
				writeQuestions(a.env.Stdout, []*felt.Question{q})
				if open {
					for _, note := range q.Asked {
						fmt.Fprintf(a.env.Stdout, "      asked by %s\n", note.Address)
					}
				}
			}
			if rest := len(questions) - len(shown); rest > 0 {
				fmt.Fprintf(a.env.Stdout, "… %d more: name some words, or pass --limit 0\n", rest)
			}
			return nil
		},
	}
	command.GroupID = groupSearch
	command.Flags().BoolVar(&open, "open", false, "Only questions a note asks and no attempt has answered, with who asks")
	command.Flags().IntVar(&limit, "limit", questionsCap, "Cap on questions printed (0 = no cap)")
	command.Flags().BoolVar(&rename, "rename", false, "Give the first question the words of the second, in every note")
	command.MarkFlagsMutuallyExclusive("rename", "open")
	return command
}

func (a *app) triedCmd() *cobra.Command {
	var attempt felt.Attempt
	var leaves string
	var isNew bool
	command := &cobra.Command{
		Use:   `tried <id> "<question>" "<what>"`,
		Short: "File what a note tried on a question, and how far it got",
		Long: `Adds one line to the note's tried list: the question, what was tried in a few
words, what that did for the question, and today's date. File one line for each
thing tried; an attempt that failed is worth as much to the next one as one
that worked.

--leaves says how the question stands after the attempt. answered: it is
settled, also when the answer is No, or the problem is solved. partly: a part is
settled or ruled out. open: it stands as it did before, however well the check
ran.
--how says how far it got in one sentence, with the number that shows it.
It may be left out when the note's outcome says so already.

A good question is one a person would ask out loud, that several pieces of work
could try to answer. It need not be a task, or have a method yet. It asks one
thing, in the field's own terms, and ends in a question mark. When one close to
it is on file, felt shows that one and files nothing: use its words if it is the
same question, or pass --new.

When the attempt helps with a question other notes ask, felt names them and who
keeps them: tell them. The same question and what again corrects that line.`,
		Example: `  felt tried analysis/covariance "Why is the covariance noisy at large scales?" "More jackknife patches" --leaves partly --how "The scatter fell from 9% to 4% with 200 patches."`,
		Args:    cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			attempt.What, attempt.How = felt.OneLine(args[2]), felt.OneLine(attempt.How)
			if attempt.What == "" {
				return fmt.Errorf("say what was tried, in a few words")
			}
			grades := []string{felt.AnsweredYes, felt.AnsweredPartly, felt.AnsweredNo}
			grade := slices.IndexFunc(grades, func(g string) bool { return answerWord(g) == leaves })
			if grade < 0 {
				return fmt.Errorf("--leaves must be answered (also when the answer is No), partly or open: how the question stands after the attempt")
			}
			attempt.Answered = grades[grade]
			if attempt.At != "" {
				if _, err := time.Parse(time.DateOnly, attempt.At); err != nil {
					return fmt.Errorf("invalid --at (use YYYY-MM-DD): %w", err)
				}
			}
			target, questions, question, err := a.lineOn(args[0], args[1], isNew)
			if err != nil {
				return err
			}
			attempt.Question = question
			var corrected bool
			f, err := target.Storage.Update(target.ID, func(f *felt.Felt) (err error) {
				if corrected, err = f.Try(attempt); err != nil || corrected {
					return err
				}
				if attempt.How == "" && f.Outcome == "" {
					return fmt.Errorf("%s has no outcome that says how far this got: add --how \"<one sentence>\"", f.ID)
				}
				return nil
			})
			if err != nil {
				return err
			}
			verb := "Filed on"
			if corrected {
				verb = "Corrected on"
			}
			fmt.Fprintf(a.env.Stdout, "%s %s%s: %s — %s\n", verb, f.ID, target.Location(), attempt.Question, answerWord(attempt.Answered))
			if attempt.Answered == felt.AnsweredNo {
				fmt.Fprintln(a.env.Stdout, "The question stays open.")
			} else {
				if same, _ := felt.SameAs(questions, attempt.Question); same != nil {
					writeWaiting(a.env.Stdout, same, f.Path)
				}
			}
			return nil
		},
	}
	command.GroupID = groupFibers
	command.Flags().StringVar(&leaves, "leaves", "", "How the question stands after it: answered, partly or open")
	command.Flags().StringVar(&attempt.How, "how", "", "How far it got, in one sentence with its number")
	command.Flags().StringVar(&attempt.At, "at", "", "When it was tried, if not today (YYYY-MM-DD)")
	command.Flags().BoolVar(&isNew, "new", false, "File the question although one close to it is on file")
	return command
}

func (a *app) asksCmd() *cobra.Command {
	var isNew bool
	command := &cobra.Command{
		Use:   `asks <id> "<question>"`,
		Short: "File a question a note leaves open",
		Long: `Adds a question to the note's asks list. felt prints what has been tried on it
already, and whoever answers it later is told that this note asks.

The words follow the rules of felt tried: one question, ending in a
question mark. When one close to it is on file, felt shows that one and files
nothing: use its words if it is the same question, or pass --new.`,
		Example: `  felt asks analysis/covariance "Does the mask change the covariance below 10 arcmin?"`,
		Args:    cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			target, questions, question, err := a.lineOn(args[0], args[1], isNew)
			if err != nil {
				return err
			}
			added := false
			f, err := target.Storage.Update(target.ID, func(f *felt.Felt) (err error) {
				added, err = f.Ask(question)
				return err
			})
			if err != nil {
				return err
			}
			if added {
				fmt.Fprintf(a.env.Stdout, "%s%s asks: %s\n", f.ID, target.Location(), question)
			} else {
				fmt.Fprintf(a.env.Stdout, "%s%s asks this already: %s\n", f.ID, target.Location(), question)
			}
			if same, _ := felt.SameAs(questions, question); same != nil && len(same.Tried) > 0 {
				fmt.Fprintf(a.env.Stdout, "Tried %d %s so far, %s. The furthest (felt questions \"<question>\" has all):\n",
					len(same.Tried), felt.Pluralize(len(same.Tried), "time", "times"), answerWord(same.Answered()))
				writeTried(a.env.Stdout, []felt.TriedLine{same.Furthest()})
			}
			return nil
		},
	}
	command.GroupID = groupFibers
	command.Flags().BoolVar(&isNew, "new", false, "File the question although one close to it is on file")
	return command
}

// lineOn resolves the note a line goes on and the question it is about, in the
// words on file when they are the same question.
func (a *app) lineOn(id, text string, isNew bool) (target felt.Ref, questions []*felt.Question, question string, err error) {
	storage, root, err := felt.RequireStore(a.env, a.dir)
	if err != nil {
		return target, nil, "", err
	}
	if target, err = felt.ResolveRef(storage, felt.CommandScope(a.env, root, a.dir), id); err != nil {
		return target, nil, "", err
	}
	if question, err = questionText(text); err != nil {
		return target, nil, "", err
	}
	if questions, err = storage.Questions(); err != nil {
		return target, nil, "", err
	}
	same, near := felt.SameAs(questions, question)
	switch {
	case same != nil && (!isNew || felt.QuestionKey(same.Text) == felt.QuestionKey(question)):
		question = same.Text
	case len(near) > 0 && !isNew:
		var sb strings.Builder
		fmt.Fprintf(&sb, "Not filed: close to a question on file.\n")
		writeQuestions(&sb, near)
		sb.WriteString("If yours is one of these, use its words; if not, pass --new.")
		return target, nil, "", fmt.Errorf("%s", sb.String())
	}
	return target, questions, question, nil
}

func questionText(text string) (string, error) {
	text = felt.OneLine(text)
	if felt.QuestionKey(text) == "" || !strings.HasSuffix(text, "?") {
		return "", fmt.Errorf("%q is not a question: ask one thing, ending in a question mark", text)
	}
	return text, nil
}

func (a *app) renameQuestion(questions []*felt.Question, old, text string) error {
	text, err := questionText(text)
	if err != nil {
		return err
	}
	find := func(text string) *felt.Question {
		i := slices.IndexFunc(questions, func(q *felt.Question) bool { return felt.QuestionKey(q.Text) == felt.QuestionKey(text) })
		if i < 0 {
			return nil
		}
		return questions[i]
	}
	from := find(old)
	if from == nil {
		return fmt.Errorf("no question on file reads %q", old)
	}
	notes := map[string]bool{}
	for _, note := range from.Notes() {
		if notes[note.Path] {
			continue
		}
		notes[note.Path] = true
		if _, err := note.Storage.Update(note.ID, func(f *felt.Felt) error {
			f.RenameQuestion(from.Text, text)
			return nil
		}); err != nil {
			return fmt.Errorf("%s: %w", note.Address, err)
		}
	}
	into := ""
	if to := find(text); to != nil && to != from {
		into = ", which was on file already"
	}
	fmt.Fprintf(a.env.Stdout, "Changed %d %s to: %s%s\n", len(notes), felt.Pluralize(len(notes), "note", "notes"), text, into)
	return nil
}

// remindLines asks on stderr for the two lines a note with a conclusion should
// carry, with the questions on file nearest to it.
func (a *app) remindLines(storage *felt.Storage, f *felt.Felt, id string) {
	w := a.env.Stderr
	fmt.Fprintf(w, `If it tried something or leaves a question open, file that, one line for each:
  felt tried %s "<question>" "<what was tried>" --leaves answered|partly|open --how "<one sentence>"
  felt asks %s "<question it leaves open>"
`, id, id)
	questions, err := storage.Questions()
	if err != nil {
		return
	}
	if near := felt.NearNote(questions, f, 3); len(near) > 0 {
		fmt.Fprintln(w, `On file near it (felt questions "<words>" for others):`)
		writeQuestions(w, near)
	}
}

// answerWord says how a question stands after its best attempt.
func answerWord(answered string) string {
	switch answered {
	case felt.AnsweredYes:
		return "answered"
	case felt.AnsweredPartly:
		return "partly"
	default:
		return "open"
	}
}

// writeQuestions lists questions, each with the note that got furthest on it.
func writeQuestions(w io.Writer, questions []*felt.Question) {
	for _, q := range questions {
		fmt.Fprintf(w, "  %-8s  %3d tried  %2d ask  %s\n", answerWord(q.Answered()), len(q.Tried), len(q.Asked), q.Text)
		if len(q.Tried) > 0 && q.Answered() != "no" {
			fmt.Fprintf(w, "            in %s\n", q.Furthest().Note.Address)
		}
	}
}

func writeQuestion(w io.Writer, q *felt.Question) {
	fmt.Fprintf(w, "%s\n%s, %d tried\n", q.Text, answerWord(q.Answered()), len(q.Tried))
	writeTried(w, q.Tried)
	if len(q.Asked) > 0 {
		fmt.Fprintln(w, "Asked by:")
		writeAskers(w, q.Asked)
	}
}

func writeTried(w io.Writer, tried []felt.TriedLine) {
	for _, t := range tried {
		fmt.Fprintf(w, "  %s\n    in %s\n", attemptLine(t.Attempt, t.Note.Outcome), t.Note.Address)
	}
}

// attemptLine is one attempt on one line. The note's outcome stands in for a
// missing how.
func attemptLine(a felt.Attempt, outcome string) string {
	at := a.At
	if at == "" {
		at = "undated"
	}
	line := fmt.Sprintf("%s  %-8s  %s", at, answerWord(a.Answered), a.What)
	if how := cmp.Or(a.How, felt.OneLine(outcome)); how != "" {
		line += ". " + how
	}
	return line
}

// writeWaiting names the notes that ask a question an attempt just helped,
// leaving out the one that filed it.
func writeWaiting(w io.Writer, q *felt.Question, filedAt string) {
	waiting := slices.DeleteFunc(slices.Clone(q.Asked), func(n *felt.LinedNote) bool { return n.Path == filedAt })
	if len(waiting) == 0 {
		return
	}
	fmt.Fprintln(w, "Waiting for this; tell whoever keeps them:")
	writeAskers(w, waiting)
}

func writeAskers(w io.Writer, notes []*felt.LinedNote) {
	for _, note := range notes {
		fmt.Fprintf(w, "  %s  %s\n", note.Address, note.DisplayName())
		if keeper := note.Storage.Keeper(note.ID); keeper != nil {
			// The keeper's id is in the note's store, as the note's own is.
			id := strings.TrimSuffix(note.Address, note.ID) + keeper.ID
			if keeper.Role != "" {
				id += " @" + keeper.Role
			}
			fmt.Fprintf(w, "    kept by %s\n", id)
		}
	}
}

type questionJSON struct {
	Question string      `json:"question"`
	Answered string      `json:"answered"` // the most any attempt did, "" before the first
	Tried    []triedJSON `json:"tried"`
	Asked    []string    `json:"asked"` // the notes that ask it
}

type triedJSON struct {
	Note     string `json:"note"`
	What     string `json:"what"`
	Answered string `json:"answered"`
	How      string `json:"how,omitempty"`
	At       string `json:"at,omitempty"`
}

func jsonQuestion(q *felt.Question) questionJSON {
	out := questionJSON{Question: q.Text, Answered: q.Answered(), Tried: []triedJSON{}, Asked: []string{}}
	for _, t := range q.Tried {
		out.Tried = append(out.Tried, triedJSON{t.Note.Address, t.What, t.Answered, t.How, t.At})
	}
	for _, note := range q.Asked {
		out.Asked = append(out.Asked, note.Address)
	}
	return out
}
