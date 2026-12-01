package shuttlecli

import (
	"bufio"
	"fmt"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

func (a *app) scanSubstoresCmd() *cobra.Command {
	var root string
	var maxDepth int
	cmd := &cobra.Command{
		Use:   "scan-substores",
		Short: "List the symlinks under a .felt tree, NUL-delimited (daemon-facing)",
		Long: `Prints every symlink under --root, as find -P <root> -maxdepth <n> -type l
-print0 would: each path followed by a NUL byte, symlinks never descended,
.git directories skipped. A subdirectory denied by permissions is reported on
stderr and skipped; a vanished one is skipped. Exits non-zero when --root
cannot be read, --max-depth is below 1, or any other read fails.`,
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			links, unreadable, err := felt.ScanSubstoreLinks(root, maxDepth)
			if err != nil {
				return err
			}
			for _, dir := range unreadable {
				fmt.Fprintf(a.env.Stderr, "scan-substores: skipped unreadable directory %s\n", dir)
			}
			out := bufio.NewWriter(a.env.Stdout)
			for _, link := range links {
				out.WriteString(link)
				out.WriteByte(0)
			}
			return out.Flush()
		},
	}
	cmd.Flags().StringVar(&root, "root", "", "resolved .felt directory to scan")
	cmd.Flags().IntVar(&maxDepth, "max-depth", 17, "deepest link depth listed, root being 0")
	_ = cmd.MarkFlagRequired("root")
	return cmd
}
