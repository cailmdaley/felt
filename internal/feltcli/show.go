package feltcli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// NewShowCmd builds the shared fiber-showing command for a Felt-compatible view.
// It reads the store through env and writes to the output stream its root
// command was given (the felt root sets it from env).
func NewShowCmd(env *sysenv.Env, view ViewOptions) *cobra.Command {
	var showBodyOnly, showExact bool
	var showDetail, showPathHint string
	var showCitations bool
	var showConsumers bool
	var showField string
	command := &cobra.Command{
		Use:   "show <id>[#<heading>]",
		Short: "Show a fiber",
		Long: `-d sets how much prints:
  name     name and tags
  compact  metadata, outcome, body size, extra frontmatter keys
  summary  compact plus body links, back-references in this view, the lede
           paragraph, and the body's headings with the words under each
  full     everything, body included (the default)

<id>#<heading> prints the section under that heading, subsections included.
Case and punctuation in the heading don't matter, and a heading used more than
once prints each of its sections.

--body, --citations, --consumers, and --field each print one thing instead of
the fiber, and only one may be given. --citations and --consumers search the
whole store, not just this view. --field prints a scalar on one line, a list of
scalars one per line, anything else as YAML, and nothing for a missing key.`,
		Example: `  felt show analysis/covariance -d summary
  felt show "analysis/covariance#Open questions"
  felt show analysis/covariance --field status`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, root, err := felt.RequireStore(env, view.directory())
			if err != nil {
				return err
			}
			out := env.Stdout

			id, heading, oneSection := strings.Cut(args[0], "#")

			detail := showDetail
			if detail == "" {
				detail = DepthFull
			}
			if err := validateDepth(detail); err != nil {
				return err
			}

			selectorCount := 0
			for _, active := range []bool{
				showBodyOnly,
				showCitations,
				showConsumers,
				showField != "",
				oneSection,
			} {
				if active {
					selectorCount++
				}
			}
			if selectorCount > 1 {
				return fmt.Errorf("show selectors are mutually exclusive: choose only one of --body, --citations, --consumers, --field, or a #heading")
			}

			if oneSection && view.jsonOutput() {
				return fmt.Errorf("a #heading cannot combine with --json")
			}

			scopeID := felt.CommandScope(env, root, view.directory())

			// Everything below runs against the store that holds the fiber, with
			// the fiber addressed by its resolved id in that store's coordinates:
			// an id naming a fiber in the enclosing store is shown from there,
			// and a UID is read directly instead of walked for a second time.
			read := func(mode felt.ParseMode) (*felt.Felt, error) {
				var target felt.Ref
				var f *felt.Felt
				var err error
				if showExact {
					target, err = felt.ResolveAddressRefWithHint(storage, id, showPathHint)
					if err == nil {
						f, err = felt.ReadRef(target, mode)
					}
				} else {
					target, f, err = felt.ReadResolved(storage, scopeID, id, func(r felt.Ref) (*felt.Felt, error) {
						return felt.ReadRef(r, mode)
					})
				}
				if err == nil {
					storage = target.Storage
				} else if view.jsonOutput() {
					code := "resolution_failed"
					var missing *felt.NoFiberMatchError
					if errors.As(err, &missing) {
						code = "not_found"
					}
					if outputErr := writeJSON(out, map[string]string{"error_code": code, "error": err.Error()}); outputErr != nil {
						return nil, outputErr
					}
				}
				return f, err
			}

			if selectorCount == 0 && !view.jsonOutput() && (detail == DepthName || detail == DepthCompact) {
				// Both levels skip the relationship scan and the body-ref graph.
				// Compact still reads the body — it reports the body's line count —
				// but that is one extra file read, not a walk.
				mode := felt.ParseMetadataOnly
				if detail == DepthCompact {
					mode = felt.ParseFull
				}
				f, err := read(mode)
				if err != nil {
					return err
				}
				fmt.Fprint(out, renderFelt(f, nil, detail, nil, nil, storage.ExternalRefs(), nil))
				return nil
			}

			f, err := read(felt.ParseFull)
			if err != nil {
				return err
			}

			// Targeted views: full single-file read, optionally structured output.
			if selectorCount > 0 || view.jsonOutput() {
				if oneSection {
					section, err := renderSection(f, heading)
					if err != nil {
						return err
					}
					fmt.Fprint(out, section)
					return nil
				}
				if showBodyOnly {
					return outputShowBody(out, storage, f, view.jsonOutput())
				}
				if showCitations {
					citations, _, err := storage.ScanRelationshipsAcrossStore(f.ID)
					if err != nil {
						return err
					}
					if view.jsonOutput() {
						return writeJSON(out, citations)
					}
					printCitations(out, f.ID, citations)
					return nil
				}
				if showConsumers {
					_, consumers, err := storage.ScanRelationshipsAcrossStore(f.ID)
					if err != nil {
						return err
					}
					if view.jsonOutput() {
						return writeJSON(out, consumers)
					}
					printConsumers(out, f.ID, consumers)
					return nil
				}
				if showField != "" {
					return outputShowField(out, storage, f, showField, view.jsonOutput())
				}
				if view.jsonOutput() {
					if view.Decorate != nil {
						if err := view.Decorate(f); err != nil {
							return err
						}
					}
					return writeJSON(out, f)
				}
			}

			graph := graphForRefs(storage, f)

			var citations []felt.Citation
			var consumers []felt.DataFlowConsumer
			if detail == DepthSummary || detail == DepthFull {
				// Reverse-edge context is read straight from the markdown source of
				// truth in a single walk, so the block is always fresh.
				citations, consumers, err = storage.ScanRelationships(f.ID)
				if err != nil {
					return err
				}
			}

			fmt.Fprint(out, renderFelt(f, graph, detail, citations, consumers, storage.ExternalRefs(), homesOf(storage, f)))
			return nil
		},
	}

	command.GroupID = groupFibers
	command.Flags().StringVar(&showPathHint, "path-hint", "", "Exact namespace path to verify before walking for an intrinsic UID (--exact)")
	command.Flags().BoolVar(&showExact, "exact", false, "Resolve only an intrinsic UID or an exact path in the enclosing store namespace")
	command.Flags().BoolVarP(&showBodyOnly, "body", "b", false, "Print the body and the line it starts on")
	command.Flags().StringVarP(&showDetail, "detail", "d", "", "Detail level (name, compact, summary, full)")
	command.Flags().BoolVar(&showCitations, "citations", false, "Print the fibers that wikilink here")
	command.Flags().BoolVar(&showConsumers, "consumers", false, "Print the fibers that name this one in inputs.from")
	command.Flags().StringVar(&showField, "field", "", "Print one frontmatter field by its YAML key, formatted for the shell")
	if view.Binary != "" && view.Binary != "felt" {
		command.Example = strings.ReplaceAll(command.Example, "felt show", view.commandName("show"))
	}
	return command
}

// homesOf finds the attempt that got furthest with each question f asks, among
// those that helped. Only a note that asks something costs the search.
func homesOf(storage *felt.Storage, f *felt.Felt) answerHomes {
	asks := f.Asks()
	if len(asks) == 0 {
		return nil
	}
	questions, err := storage.Questions()
	if err != nil {
		return nil
	}
	homes := answerHomes{}
	for _, q := range questions {
		best := q.Answered()
		if best == "" || best == felt.AnsweredNo {
			continue
		}
		for _, t := range q.Tried {
			if t.Answered == best && t.Note.Path != f.Path {
				homes[felt.QuestionKey(q.Text)] = t
			}
		}
	}
	return homes
}

// Graph is a resolved set of felts keyed by ID, used to render a fiber's references
// with their display names.
type Graph struct {
	Nodes           map[string]*felt.Felt
	AbsentNeighbors map[string]int
}

func graphForRefs(storage *felt.Storage, f *felt.Felt) *Graph {
	refs := f.ProseRefs()
	if len(refs) == 0 {
		return nil
	}

	absent, _ := storage.AbsentNeighbors()
	g := &Graph{Nodes: map[string]*felt.Felt{f.ID: f}, AbsentNeighbors: absent}
	for _, ref := range refs {
		target, ok, err := storage.FindExistingMetadataInScopeWithAbsent(f.ID, ref.Target, absent)
		if err != nil || !ok {
			continue
		}
		g.Nodes[target.ID] = target
	}
	return g
}

type showBodyOutput struct {
	Body          string `json:"body"`
	BodyStartLine int    `json:"body_start_line"`
}

func outputShowBody(w io.Writer, storage *felt.Storage, f *felt.Felt, jsonMode bool) error {
	data, err := os.ReadFile(storage.Path(f.ID))
	if err != nil {
		return fmt.Errorf("reading file %s: %w", storage.Path(f.ID), err)
	}
	startLine, err := felt.BodyStartLine(data)
	if err != nil {
		return err
	}

	payload := showBodyOutput{
		Body:          f.Body,
		BodyStartLine: startLine,
	}
	if jsonMode {
		return writeJSON(w, payload)
	}

	fmt.Fprintf(w, "Body start line: %d\n", startLine)
	if f.Body != "" {
		fmt.Fprintf(w, "\n%s", f.Body)
		if f.Body[len(f.Body)-1] != '\n' {
			fmt.Fprintln(w)
		}
	}
	return nil
}

// printCitations lists the fibers that link to id, one per line, in the same
// shape as show's "Cited by:" line, then the citing fiber's name.
func printCitations(w io.Writer, id string, citations []felt.Citation) {
	if len(citations) == 0 {
		fmt.Fprintf(w, "No fibers link to %s\n", id)
		return
	}
	for _, c := range citations {
		ref := c.SourceID
		if c.Fragment != "" {
			ref += "#" + c.Fragment
		}
		fmt.Fprintf(w, "%s  %s\n", ref, c.SourceName)
	}
}

// printConsumers lists the fibers that name id in inputs.from, one per line,
// in the same shape as show's "Consumed by:" line: the output consumed, the
// consuming fiber and its input id, then the consumer's name.
func printConsumers(w io.Writer, id string, consumers []felt.DataFlowConsumer) {
	if len(consumers) == 0 {
		fmt.Fprintf(w, "No fibers name %s in inputs.from\n", id)
		return
	}
	for _, c := range consumers {
		ref := c.SourceID
		if c.InputID != "" {
			ref += "#" + c.InputID
		}
		if c.OutputID != "" {
			ref = c.OutputID + " \u2192 " + ref
		}
		fmt.Fprintf(w, "%s  %s\n", ref, c.SourceName)
	}
}

// outputShowField emits a single frontmatter field, identified by its
// raw YAML key, in a shape shell consumers can rely on.
func outputShowField(w io.Writer, storage *felt.Storage, f *felt.Felt, key string, jsonMode bool) error {
	if jsonMode {
		return fmt.Errorf("--field cannot combine with --json; use --json without --field for the structured view")
	}
	data, err := os.ReadFile(storage.Path(f.ID))
	if err != nil {
		return fmt.Errorf("reading file %s: %w", storage.Path(f.ID), err)
	}
	fmBytes, _, err := felt.SplitFrontmatter(data, false)
	if err != nil {
		return fmt.Errorf("splitting frontmatter for %s: %w", f.ID, err)
	}
	var node yaml.Node
	if err := yaml.Unmarshal(fmBytes, &node); err != nil {
		return fmt.Errorf("parsing frontmatter for %s: %w", f.ID, err)
	}
	if len(node.Content) == 0 {
		return nil
	}
	mapping := node.Content[0]
	if mapping.Kind != yaml.MappingNode {
		return fmt.Errorf("frontmatter for %s is not a YAML mapping", f.ID)
	}
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if mapping.Content[i].Value != key {
			continue
		}
		valueNode := mapping.Content[i+1]
		return emitFieldNode(w, valueNode)
	}
	return nil
}

func emitFieldNode(w io.Writer, n *yaml.Node) error {
	switch n.Kind {
	case yaml.ScalarNode:
		fmt.Fprintln(w, n.Value)
		return nil
	case yaml.SequenceNode:
		if allScalar(n.Content) {
			for _, child := range n.Content {
				fmt.Fprintln(w, child.Value)
			}
			return nil
		}
		fallthrough
	case yaml.MappingNode, yaml.AliasNode:
		out, err := yaml.Marshal(n)
		if err != nil {
			return fmt.Errorf("marshal field value: %w", err)
		}
		fmt.Fprint(w, string(out))
		return nil
	default:
		return nil
	}
}

func allScalar(nodes []*yaml.Node) bool {
	for _, n := range nodes {
		if n.Kind != yaml.ScalarNode {
			return false
		}
	}
	return true
}
