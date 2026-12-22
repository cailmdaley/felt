package feltcli

import (
	"fmt"
	"io"
	"sort"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

// ContainmentNode represents a fiber in the containment tree (from filesystem nesting).
type ContainmentNode struct {
	*felt.Felt
	Children []*ContainmentNode
}

// MarshalJSON adds children to the fiber's own fields; the embedded Felt's
// marshaller would otherwise be promoted and leave them out.
func (n *ContainmentNode) MarshalJSON() ([]byte, error) {
	if len(n.Children) > 0 {
		n.SetJSONField("children", n.Children)
	}
	return n.Felt.MarshalJSON()
}

// treeCmd draws the containment hierarchy.
func (a *app) treeCmd() *cobra.Command {
	var treeDepth int
	command := &cobra.Command{
		Use:   "tree [id]",
		Short: "Show the containment tree",
		Long: `Draws fibers by nesting, every status included: the whole view, or with an id
that fiber's subtree, from the enclosing store when it lives there. A branch
cut at the depth limit shows how many fibers lie below it; --json is always
the full tree.`,
		Example: `  felt tree analysis -L 2`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, _, err := felt.RequireStore(a.env, a.dir)
			if err != nil {
				return err
			}

			// Resolve the argument before listing anything: an id that names a
			// fiber in the enclosing store draws THAT store's tree — the fiber is
			// real, it just is not in this view — so the ref decides which store
			// gets walked, and the walk happens exactly once either way.
			target := felt.Ref{Storage: storage}
			if len(args) == 1 {
				target, err = felt.ResolveRef(storage, "", args[0])
				if err != nil {
					return err
				}
			}

			felts, err := listForOutput(target.Storage, nil, a.json)
			if err != nil {
				return err
			}

			roots := buildContainmentTree(felts)
			if len(args) == 1 {
				node := findContainmentNode(roots, target.ID)
				if node == nil {
					return fmt.Errorf("fiber %s not found in tree", target.ID)
				}
				roots = []*ContainmentNode{node}
			}

			if a.json {
				return a.outputJSON(roots)
			}

			for i, root := range roots {
				printContainmentNode(a.env.Stdout, root, "", i == len(roots)-1, 0, treeDepth)
			}

			return nil
		},
	}
	command.GroupID = groupSearch
	command.Flags().IntVarP(&treeDepth, "depth", "L", 0, "Maximum nesting depth to display (1 = direct children only; 0 = unlimited)")
	return command
}

// buildContainmentTree constructs a tree from fiber IDs based on path nesting.
// A fiber with ID "a/b" is a child of "a". Fibers without a parent in the set are roots.
func buildContainmentTree(felts []*felt.Felt) []*ContainmentNode {
	byID := make(map[string]*ContainmentNode, len(felts))
	for _, f := range felts {
		byID[f.ID] = &ContainmentNode{Felt: f}
	}

	var roots []*ContainmentNode
	for _, f := range felts {
		node := byID[f.ID]
		parentID := felt.ParentPath(f.ID)
		if parentID != "" {
			if parent, ok := byID[parentID]; ok {
				parent.Children = append(parent.Children, node)
				continue
			}
		}
		roots = append(roots, node)
	}

	sortContainmentNodes(roots)
	return roots
}

func sortContainmentNodes(nodes []*ContainmentNode) {
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].ID < nodes[j].ID })
	for _, n := range nodes {
		sortContainmentNodes(n.Children)
	}
}

func findContainmentNode(roots []*ContainmentNode, id string) *ContainmentNode {
	for _, r := range roots {
		if r.ID == id {
			return r
		}
		if found := findContainmentNode(r.Children, id); found != nil {
			return found
		}
	}
	return nil
}

// treeIDMaxLen is the length past which treeDisplayID collapses a nested ID to
// its leaf segment.
const treeIDMaxLen = 24

// treeDisplayID renders long nested IDs by their leaf segment. In tree output,
// the parent path is already carried by the branch structure; the leaf is the
// part that distinguishes siblings during a scan.
func treeDisplayID(id string) string {
	if len(id) <= treeIDMaxLen {
		return id
	}
	idx := strings.LastIndex(id, "/")
	if idx < 0 {
		return id
	}
	return ".../" + id[idx+1:]
}

// countDescendants returns the total number of nodes below node.
func countDescendants(node *ContainmentNode) int {
	n := 0
	for _, child := range node.Children {
		n += 1 + countDescendants(child)
	}
	return n
}

// printContainmentNode draws node and its subtree to w, eliding what lies
// below maxDepth (0 draws everything).
func printContainmentNode(w io.Writer, node *ContainmentNode, prefix string, last bool, depth, maxDepth int) {
	connector := "├── "
	if last {
		connector = "└── "
	}
	if prefix == "" {
		connector = ""
	}

	fmt.Fprintf(w, "%s%s%s %s  %s\n", prefix, connector, felt.StatusIcon(node.Status), treeDisplayID(node.ID), node.Name)

	var childPrefix string
	if prefix == "" {
		childPrefix = "    "
	} else if last {
		childPrefix = prefix + "    "
	} else {
		childPrefix = prefix + "│   "
	}

	// At the depth limit the subtree is elided; say how much was left out so
	// the truncation is visible rather than silent.
	if maxDepth > 0 && depth+1 > maxDepth {
		if hidden := countDescendants(node); hidden > 0 {
			fmt.Fprintf(w, "%s└── … (%d more below)\n", childPrefix, hidden)
		}
		return
	}

	for i, child := range node.Children {
		printContainmentNode(w, child, childPrefix, i == len(node.Children)-1, depth+1, maxDepth)
	}
}
