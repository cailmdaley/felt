package shuttlecli

import (
	"encoding/json"
	"io"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/feltcli"
	"github.com/spf13/cobra"
)

// ----------------------------------------------------------------------------
// Visits: which session opened which fiber, in order
// ----------------------------------------------------------------------------
//
// Every tool call of every harness passes `shuttle hook event`. When one names
// a fiber — a felt or shuttle verb, a path under a .felt in a shell command, a
// file tool on one — a line per fiber goes to ~/.shuttle/visits.jsonl. The
// daemon (daemon/lib/shuttle/visits.ex) turns them into the steps between
// fibers that the Fleet Map draws as paths.
//
// It is written here, from the whole call, because the event stream trims long
// inputs and keeps a few days. The verbs come from the two CLIs' own command
// trees, so a verb that is renamed or added is followed with no list to keep.
// Nothing here walks a store: a fiber not at the exact path the call names is
// written down as the call named it, for the daemon, which holds every id, to
// place.

// visitLine is one visit, in wire order. Exactly one of Note and Ref is set.
type visitLine struct {
	At      int64  `json:"at"`
	Session string `json:"session"`
	// Agent is the subagent that made the call: it walks a path of its own.
	Agent string `json:"agent,omitempty"`
	// Note is the fiber's uid; Ref is what the call named it, unresolved.
	Note string `json:"note,omitempty"`
	Ref  string `json:"ref,omitempty"`
	// Via is what opened it: a felt or shuttle verb, "shell" for a path in a
	// command, or the file tool's name.
	Via string `json:"via"`
}

// visitSweep is the most fibers one call can open and still be a visit to each.
// Past it the call is a pass over the store, and says nothing about a path.
const visitSweep = 25

// recordVisits appends the fibers a tool call opens. Any surprise records
// nothing: no hook may cost its tool call.
func (a *app) recordVisits(input eventHookInput) {
	if input.SessionID == "" {
		return
	}
	path, enabled := a.visitsSink()
	if !enabled {
		return
	}
	visits := a.toolVisits(input)
	distinct := map[string]bool{}
	for _, v := range visits {
		distinct[v.Note+v.Ref] = true
	}
	if len(visits) == 0 || len(distinct) > visitSweep {
		return
	}
	at := a.eventNow().UnixMilli()
	var lines strings.Builder
	for i, v := range visits {
		if i > 0 && v.Note+v.Ref == visits[i-1].Note+visits[i-1].Ref {
			continue
		}
		v.At, v.Session, v.Agent = at, input.SessionID, input.AgentID
		line, err := encodeJSONLine(v)
		if err != nil {
			return
		}
		lines.WriteString(line)
	}
	_ = appendLine(path, lines.String())
}

// toolVisits lists the fibers a tool call opens, in order. A shell tool is one
// whose input carries a command and a file tool one whose input carries a
// path, whatever their harness calls them.
func (a *app) toolVisits(input eventHookInput) []visitLine {
	var fields map[string]json.RawMessage
	if json.Unmarshal(input.ToolInput, &fields) != nil {
		return nil
	}
	lowered := make(map[string]json.RawMessage, len(fields))
	for key, value := range fields {
		lowered[strings.ToLower(key)] = value
	}
	home, _ := a.env.UserHomeDir()
	for _, key := range []string{"command", "commandline"} {
		if command := commandText(lowered[key]); command != "" {
			return a.commandVisits(command, input.CWD, home)
		}
	}
	lowered["filePath"] = lowered["filepath"]
	if file := extractFilePath(lowered); file != "" {
		if v, ok := pathVisit(shellDir(file, input.CWD, home)); ok {
			v.Via = strings.ToLower(input.ToolName)
			return []visitLine{v}
		}
	}
	return nil
}

// commandText reads a shell tool's command: a string, or an argument list.
func commandText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var words []string
	_ = json.Unmarshal(raw, &words)
	return strings.Join(words, " ")
}

// visitPattern finds, in a shell command, what moves it to a directory, what
// starts a felt or shuttle call, and a path under a .felt.
var visitPattern = regexp.MustCompile(
	`(?m)(?:^|[;&|(\s])cd\s+(?P<cd>"[^"\n]+"|'[^'\n]+'|[^\s;&|)]+)` +
		`|\b(?P<cli>felt|shuttle)[ \t]+` +
		"|(?P<path>[^\\s\"'`;|&()<>=,:]*\\.felt/[^\\s\"'`;|&()<>,:]+)")

func (a *app) commandVisits(command, cwd, home string) []visitLine {
	if !strings.Contains(command, "felt") && !strings.Contains(command, "shuttle ") {
		return nil
	}
	var visits []visitLine
	trees := map[string]*cobra.Command{}
	tree := func(cli string) *cobra.Command {
		if cli == "felt" {
			return feltcli.NewRootCmd(a.env)
		}
		return NewRootCmd(a.env)
	}
	for rest := command; ; {
		m := visitPattern.FindStringSubmatchIndex(rest)
		if m == nil {
			return visits
		}
		group := func(i int) string {
			if m[2*i] < 0 {
				return ""
			}
			return rest[m[2*i]:m[2*i+1]]
		}
		cd, cli, path := group(1), group(2), group(3)
		rest = rest[m[1]:]
		switch {
		case cd != "":
			cwd = shellDir(cd, cwd, home)
			path = cwd
		case path != "":
			path = shellDir(path, cwd, home)
		default:
			var words []string
			words, rest = shellWords(rest)
			// One tree tells the calls from the prose that says felt; each call
			// is then parsed by a tree whose flags no other call has set.
			if trees[cli] == nil {
				trees[cli] = tree(cli)
			}
			if cmd, _, err := trees[cli].Find(words); err != nil || !takesFiber(cmd) {
				continue
			}
			if dir, verb, name := fiberArgument(tree(cli), words); name != "" {
				v := a.namedVisit(shellDir(dir, cwd, home), name)
				v.Via = verb
				visits = append(visits, v)
			}
			continue
		}
		if v, ok := pathVisit(path); ok {
			v.Via = "shell"
			visits = append(visits, v)
		}
	}
}

// pathVisit is the visit a path makes, when a fiber owns it. A fiber file that
// is not there yet is one the call is about to write. A pattern in the last
// segment (x/*.md) opens the directory it is in; one before that is a search.
func pathVisit(path string) (visitLine, bool) {
	path = filepath.Clean(path)
	if strings.ContainsAny(filepath.Base(path), "$*?[{") {
		path = filepath.Dir(path)
	}
	if !strings.Contains(path, "/"+felt.DirName+"/") || strings.ContainsAny(path, "$*?[{") {
		return visitLine{}, false
	}
	root, id, ok := felt.FiberOfPath(path)
	if felt.IsFiberFile(path) {
		_, id, _ = strings.Cut(strings.TrimSuffix(path, felt.FileExt), "/"+felt.DirName+"/")
		if own := filepath.Dir(id); own != "." {
			id = own
		}
		ok = true
	}
	if !ok {
		return visitLine{}, false
	}
	if uid := felt.UIDAtPath(root, id); uid != "" {
		return visitLine{Note: uid}, true
	}
	return visitLine{Ref: id}, true
}

// namedVisit is the visit to the fiber a verb run in dir calls name.
func (a *app) namedVisit(dir, name string) visitLine {
	if felt.LooksLikeUID(name) {
		return visitLine{Note: strings.ToUpper(name)}
	}
	for at := dir; ; at = filepath.Dir(at) {
		if uid := felt.UIDAtPath(at, name); uid != "" {
			return visitLine{Note: uid}
		}
		if at == filepath.Dir(at) {
			return visitLine{Ref: name}
		}
	}
}

var (
	placeholder      = regexp.MustCompile(`<[^>]*>|\[[^\]]*\]`)
	fiberPlaceholder = regexp.MustCompile(`\b(id|fiber|child|parent|slug)\b`)
	fiberName        = regexp.MustCompile(`^[A-Za-z0-9_][\w./:-]*$`)
)

// takesFiber reports whether a verb's first argument, by its usage line, names
// a fiber.
func takesFiber(cmd *cobra.Command) bool {
	return fiberPlaceholder.MatchString(placeholder.FindString(cmd.Use))
}

// fiberArgument parses one call's words with the CLI's own flags and returns
// the directory it runs in, its verb and the fiber its first argument names,
// name "" when that is no fiber's name.
func fiberArgument(root *cobra.Command, words []string) (dir, verb, name string) {
	root.SetOut(io.Discard)
	root.SetErr(io.Discard)
	cmd, args, err := root.Find(words)
	if err != nil {
		return "", "", ""
	}
	cmd.FParseErrWhitelist.UnknownFlags = true
	_ = cmd.ParseFlags(args)
	name, _, _ = strings.Cut(cmd.Flags().Arg(0), "#")
	if !fiberName.MatchString(name) {
		return "", "", ""
	}
	if in := cmd.Flags().ShorthandLookup("C"); in != nil {
		dir = in.Value.String()
	}
	return dir, cmd.Name(), name
}

// shellWords splits the simple command text starts with into words, and
// returns what follows it. A quote inside a word closes one the call itself
// stands in (ssh host 'felt show x'), so it ends the command.
func shellWords(text string) (words []string, rest string) {
	var word strings.Builder
	open := false // a word has begun, though it may be empty
	end := func() {
		if open {
			words = append(words, word.String())
			word.Reset()
			open = false
		}
	}
	for i := 0; i < len(text); i++ {
		switch c := text[i]; c {
		case ' ', '\t':
			end()
		case '\n', ';', '|', '&', '(', ')', '<', '>', '`':
			if (c == '<' || c == '>') && strings.Trim(word.String(), "0123456789") == "" {
				open = false // the 2 of 2>/dev/null
			}
			end()
			return words, text[i:]
		case '\\':
			if i++; i < len(text) && text[i] != '\n' {
				word.WriteByte(text[i])
				open = true
			}
		case '"', '\'':
			size := strings.IndexByte(text[i+1:], c)
			if size < 0 || open && !strings.HasSuffix(word.String(), "=") {
				end()
				return words, text[i+1:]
			}
			word.WriteString(text[i+1 : i+1+size])
			open = true
			i += size + 1
		default:
			word.WriteByte(c)
			open = true
		}
	}
	end()
	return words, ""
}
