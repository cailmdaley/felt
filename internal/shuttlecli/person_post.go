package shuttlecli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/atomicfile"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/oklog/ulid/v2"
	"github.com/spf13/cobra"
)

// A post to a person of a shared store is handed to their daemon by this
// fleet's (crossing.go) when the two share a machine and trust each other, and
// otherwise travels through the store's Git remote, the one channel any two
// fleets of a store share. Through Git each post is
// one parentless commit under refs/shuttle/posts/<person>/<ulid>: post.json
// and the files it carries. No branch, index or working tree is touched, so a
// post leaves from a dirty or diverged checkout and no clone fetches another
// person's posts. The recipient's daemons run `shuttle board pull`, which turns
// each post they have not seen into a record of their own event stream. A
// post received through Git is words and files for a person to read: it names
// no session, and nothing is launched for it.
const (
	personPostRefs      = "refs/shuttle/posts/"
	personPostEnvelope  = "post.json"
	personPostRetention = 14 * 24 * time.Hour // the board's reach (Shuttle.Board)
	personPostMaxBytes  = 20 << 20
	personPostMaxFiles  = 20
	personPostMaxName   = 200               // bytes; a longer one leaves no room for the suffix of an atomic write
	personPostSkew      = 24 * time.Hour    // how far ahead of this host's clock a sender's may run
	personPostWhole     = "full message.md" // carries a text longer than a board line
	personPostTimeout   = 60 * time.Second
	receivedPostsDir    = "received-posts"
)

// personPost is post.json: who wrote, from which fiber, and what they said.
// The fiber is named by uid, and by its id in the shared store and its name
// for a reader whose checkout does not hold it yet.
type personPost struct {
	From  string `json:"from"`
	Human bool   `json:"human,omitempty"`
	Fiber string `json:"fiber"`
	ID    string `json:"id,omitempty"`
	Title string `json:"title,omitempty"`
	Text  string `json:"text"`
}

// personLabel is a person's name as a board shows it. It comes from the name
// in the post's address and nothing the post says of itself, so no post can
// speak as someone else.
func personLabel(person string) string { return strings.ToUpper(person[:1]) + person[1:] }

// sharedStore is a felt store whose repository names the person this checkout
// works for (felt.person).
type sharedStore struct {
	// Repo is the repository's top level and Felt its .felt directory, both resolved.
	Repo, Felt string
	// Mount is the id prefix its fibers have in the configured store it was reached through, "" for that store itself.
	Mount string
	// Person is felt.person: who works here, "" where the repository names nobody.
	Person string
}

// postGit runs git in repo, feeding it stdin, without prompting.
func (a *app) postGit(repo string, stdin []byte, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), personPostTimeout)
	defer cancel()
	cmd := a.env.CommandContext(ctx, "git", append([]string{"--no-optional-locks", "-C", repo}, args...)...)
	extra := []string{"GIT_TERMINAL_PROMPT=0"}
	if a.env.Getenv("GIT_SSH_COMMAND") == "" {
		extra = append(extra, "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o ConnectTimeout=15")
	}
	cmd.Env = append(cmd.Environ(), extra...)
	cmd.WaitDelay = time.Second
	cmd.Stdin = bytes.NewReader(stdin)
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("git %s timed out after %s", args[0], personPostTimeout)
	}
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return nil, fmt.Errorf("git %s: %s", args[0], strings.TrimSpace(string(exit.Stderr)))
		}
		return nil, fmt.Errorf("git %s: %w", args[0], err)
	}
	return out, nil
}

// storeAt is the store of feltDir, a .felt directory, or nil outside a repository.
func (a *app) storeAt(feltDir string) *sharedStore {
	real, err := filepath.EvalSymlinks(feltDir)
	if err != nil || filepath.Base(real) != ".felt" {
		return nil
	}
	out, err := a.postGit(real, nil, "rev-parse", "--show-toplevel")
	if err != nil {
		return nil
	}
	return &sharedStore{Repo: strings.TrimSpace(string(out)), Felt: real, Person: felt.PersonAt(filepath.Join(real, "x"))}
}

// sharedStores lists the configured stores, and the stores mounted at their
// top level, whose repositories name a person, each repository once.
func (a *app) sharedStores() ([]sharedStore, error) {
	roots, err := a.configuredFeltStores()
	if err != nil {
		return nil, err
	}
	var stores []sharedStore
	seen := map[string]bool{}
	add := func(dir, mount string) {
		if store := a.storeAt(dir); store != nil && store.Person != "" && !seen[store.Repo] {
			seen[store.Repo] = true
			store.Mount = mount
			stores = append(stores, *store)
		}
	}
	for _, root := range roots {
		dir := filepath.Join(root, ".felt")
		add(dir, "")
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.Type()&fs.ModeSymlink != 0 {
				add(filepath.Join(dir, entry.Name()), entry.Name())
			}
		}
	}
	return stores, nil
}

// hasPerson reports whether name is someone who works in the store: they have
// a desk there, roles/<name>, and some fiber's role is <office>/<name>. The
// second tells a person's desk from an office's charter. Both are files of
// this repository: what a store mounted inside it holds says who works in
// that store, not in this one.
func (s *sharedStore) hasPerson(name string) bool {
	if !felt.ValidRole(name) || strings.Contains(name, "/") {
		return false
	}
	desk := filepath.Join(s.Felt, felt.RolesNamespace, name)
	if info, err := os.Stat(desk); err != nil || !info.IsDir() || !s.holds(desk) {
		return false
	}
	fibers, err := felt.NewStorage(filepath.Dir(s.Felt)).ListMetadataHavingFrontmatterFields([]string{"role"}, false)
	if err != nil {
		return false
	}
	for _, f := range fibers {
		if strings.HasSuffix(f.Role, "/"+name) && s.holds(f.Path) {
			return true
		}
	}
	return false
}

// holds reports whether file is one of this repository's own, however it was reached.
func (s *sharedStore) holds(file string) bool {
	real, err := filepath.EvalSymlinks(file)
	return err == nil && strings.HasPrefix(real, s.Felt+string(filepath.Separator))
}

// remote is the Git remote the store's branch tracks, else origin.
func (a *app) postRemote(repo string) string {
	if branch, err := a.postGit(repo, nil, "symbolic-ref", "--quiet", "--short", "HEAD"); err == nil {
		key := "branch." + strings.TrimSpace(string(branch)) + ".remote"
		if remote, err := a.postGit(repo, nil, "config", "--get", key); err == nil {
			return strings.TrimSpace(string(remote))
		}
	}
	return "origin"
}

// addressPerson resolves name, what f's post says in --to, as a person: the
// human here under the name a shared store knows them by, or someone else in
// the shared store that holds f, returned with that store. It answers nil when
// name is nobody. A person f's post cannot reach is an error: one of another
// shared store, who cannot read f, or one of a checkout that does not say who
// works in it.
func (a *app) addressPerson(name string, st *felt.Storage, f *felt.Felt) (*boardParty, *sharedStore, error) {
	name = strings.ToLower(name)
	var own *sharedStore
	if st != nil {
		if file, err := filepath.EvalSymlinks(st.Path(f.ID)); err == nil {
			if root := workerStoreRoot(file); root != "" {
				own = a.storeAt(filepath.Join(root, ".felt"))
			}
		}
	}
	known := own != nil && own.hasPerson(name)
	if own != nil && own.Person != "" {
		if name == own.Person {
			return a.humanParty(), nil, nil
		}
		if known {
			return &boardParty{Person: name}, own, nil
		}
	}
	stores, err := a.sharedStores()
	if err != nil {
		return nil, nil, nil
	}
	for _, store := range stores {
		if name == store.Person {
			return a.humanParty(), nil, nil
		}
	}
	if known {
		return nil, nil, fmt.Errorf("%s works in %s, but this checkout does not say who you are there: run 'git -C %s config felt.person <your name>' and post again", name, own.Repo, own.Repo)
	}
	for _, store := range stores {
		if (own == nil || store.Repo != own.Repo) && store.hasPerson(name) {
			where := store.Mount
			if where == "" {
				where = store.Repo
			}
			return nil, nil, fmt.Errorf("%s reads %s, and %s is not in it: post from a fiber there, with --fiber <id>", name, where, f.ID)
		}
	}
	return nil, nil, nil
}

// storeFiberID is f's id in its own repository's store, whatever mount f was reached through.
func (s *sharedStore) storeFiberID(file string) string {
	real, err := filepath.EvalSymlinks(file)
	if err != nil {
		return ""
	}
	rel, err := filepath.Rel(s.Felt, filepath.Dir(real))
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return strings.TrimSuffix(filepath.Base(real), ".md")
	}
	return filepath.ToSlash(rel)
}

// readPostFiles reads the files a post carries, named as the recipient will
// see them: by base name, numbered where two share one.
func (a *app) readPostFiles(paths []string) (names []string, blobs map[string][]byte, err error) {
	if len(paths) > personPostMaxFiles {
		return nil, nil, fmt.Errorf("a post to another person carries at most %d files", personPostMaxFiles)
	}
	blobs = map[string][]byte{}
	total := int64(0)
	for _, file := range paths {
		abs, err := a.env.Abs(file)
		if err != nil {
			return nil, nil, err
		}
		info, err := os.Stat(abs)
		if err != nil {
			return nil, nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, nil, fmt.Errorf("%s is not a regular file", file)
		}
		if total += info.Size(); total > personPostMaxBytes {
			return nil, nil, fmt.Errorf("the files of a post to another person may total %d MB: send a smaller figure, or say where in the store the data is", personPostMaxBytes>>20)
		}
		data, err := os.ReadFile(abs)
		if err != nil {
			return nil, nil, err
		}
		name := filepath.Base(abs)
		if len(name) > personPostMaxName {
			return nil, nil, fmt.Errorf("the name of %s is %d bytes long, and a post to another person carries names of at most %d", file, len(name), personPostMaxName)
		}
		ext := filepath.Ext(name)
		for n := 2; blobs[name] != nil; n++ {
			name = fmt.Sprintf("%s-%d%s", strings.TrimSuffix(filepath.Base(abs), ext), n, ext)
		}
		if data == nil {
			data = []byte{}
		}
		names = append(names, name)
		blobs[name] = data
	}
	return names, blobs, nil
}

// pushPersonPost writes post and its files as one commit and pushes it to the
// recipient's refs. When it returns nil the remote holds the post.
func (a *app) pushPersonPost(store *sharedStore, to string, id ulid.ULID, post personPost, names []string, blobs map[string][]byte) error {
	envelope, err := json.Marshal(post)
	if err != nil {
		return err
	}
	blob := func(data []byte) (string, error) {
		out, err := a.postGit(store.Repo, data, "hash-object", "-w", "--stdin")
		return strings.TrimSpace(string(out)), err
	}
	sha, err := blob(envelope)
	if err != nil {
		return err
	}
	root := fmt.Sprintf("100644 blob %s\t%s\x00", sha, personPostEnvelope)
	if len(names) > 0 {
		var entries strings.Builder
		for _, name := range names {
			sha, err := blob(blobs[name])
			if err != nil {
				return err
			}
			fmt.Fprintf(&entries, "100644 blob %s\t%s\x00", sha, name)
		}
		tree, err := a.postGit(store.Repo, []byte(entries.String()), "mktree", "-z")
		if err != nil {
			return err
		}
		root += fmt.Sprintf("040000 tree %s\tfiles\x00", strings.TrimSpace(string(tree)))
	}
	tree, err := a.postGit(store.Repo, []byte(root), "mktree", "-z")
	if err != nil {
		return err
	}
	commit, err := a.postGit(store.Repo, nil, "commit-tree", "--no-gpg-sign", strings.TrimSpace(string(tree)), "-m", "shuttle post to "+to)
	if err != nil {
		return err
	}
	ref := personPostRefs + to + "/" + id.String()
	if _, err := a.postGit(store.Repo, nil, "push", "--quiet", "--no-verify", a.postRemote(store.Repo), strings.TrimSpace(string(commit))+":"+ref); err != nil {
		return fmt.Errorf("the post did not reach %s's store, so nothing was posted: %w", to, err)
	}
	return nil
}

// sendPersonPost posts text to another person of store and returns the id the
// post has on both boards, and whether their daemon took it from this fleet's
// (crossed) or it went through the store's Git remote, which any failure to
// cross falls back to. A post that went both ways is taken up once, by id.
func (a *app) sendPersonPost(store *sharedStore, to string, post personPost, attach []string) (id string, crossed bool, err error) {
	names, blobs, err := a.readPostFiles(attach)
	if err != nil {
		return "", false, err
	}
	// A board line is cut at its limit; the whole text then goes along as a file.
	if whole := strings.TrimSpace(post.Text); len(whole) > len(boardText(whole)) {
		if blobs[personPostWhole] == nil {
			names = append(names, personPostWhole)
		}
		blobs[personPostWhole] = []byte(whole)
	}
	uid, err := ulid.New(ulid.Timestamp(a.eventNow()), a.boardEntropy)
	if err != nil {
		return "", false, fmt.Errorf("generate post id: %w", err)
	}
	post.From, post.Text = store.Person, boardText(post.Text)
	files := make([]messaging.Attachment, len(names))
	for i, name := range names {
		files[i] = messaging.Attachment{Name: name, Data: blobs[name]}
	}
	if _, err := a.cross(to, crossing{ID: uid.String(), Post: post, Files: files}); err == nil {
		return "brd-" + uid.String(), true, nil
	} else if refused := (*crossingRefused)(nil); errors.As(err, &refused) && refused.Code != "no_doorway" && refused.Code != "no_daemon" {
		fmt.Fprintf(a.env.Stderr, "warning: %s's daemon was not handed the post (%v); it goes through the store\n", to, err)
	}
	if err := a.pushPersonPost(store, to, uid, post, names, blobs); err != nil {
		return "", false, err
	}
	return "brd-" + uid.String(), false, nil
}

// receivedPost is one line of `shuttle board pull`: a post recorded on this
// host's board.
type receivedPost struct {
	ID    string `json:"id"`
	From  string `json:"from"`
	Fiber string `json:"fiber"`
}

type pulledStore struct {
	Repo     string         `json:"repo"`
	Person   string         `json:"person"`
	Received []receivedPost `json:"received"`
	Error    string         `json:"error,omitempty"`
}

// listPostRefs lists the person's posts among refs printed as `<sha> <ref>`
// lines, by ulid. A ref that names no ulid is nobody's post.
func listPostRefs(out []byte, person string) map[ulid.ULID]string {
	refs := map[ulid.ULID]string{}
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			continue
		}
		name, ok := strings.CutPrefix(fields[1], personPostRefs+person+"/")
		if !ok {
			continue
		}
		if id, err := ulid.ParseStrict(name); err == nil && id.String() == name {
			refs[id] = fields[0]
		}
	}
	return refs
}

// pullPersonPosts records every post to the store's person that this
// repository has not seen, oldest first. The same ref kept locally marks a
// post as recorded. One that cannot be taken up now holds back no other and is
// tried again at the next pull. A post past the board's reach, or dated where
// no clock is, is removed from both sides.
func (a *app) pullPersonPosts(store *sharedStore) ([]receivedPost, error) {
	if !felt.ValidRole(store.Person) || strings.Contains(store.Person, "/") {
		return nil, fmt.Errorf("felt.person %q is not a person's name", store.Person)
	}
	remote, prefix := a.postRemote(store.Repo), personPostRefs+store.Person+"/"
	if _, err := a.postGit(store.Repo, nil, "config", "--get", "remote."+remote+".url"); err != nil {
		return nil, nil // a store with no remote is shared with nobody
	}
	listed, err := a.postGit(store.Repo, nil, "ls-remote", "--refs", remote, prefix+"*")
	if err != nil {
		return nil, err
	}
	held, err := a.postGit(store.Repo, nil, "for-each-ref", "--format=%(objectname) %(refname)", prefix)
	if err != nil {
		return nil, err
	}
	there, here := listPostRefs(listed, store.Person), listPostRefs(held, store.Person)
	expired := a.postExpired

	var fresh []ulid.ULID
	drop := []string{"push", "--quiet", "--no-verify", remote}
	for id := range there {
		switch {
		case expired(id):
			drop = append(drop, ":"+prefix+id.String())
		case here[id] == "":
			fresh = append(fresh, id)
		}
	}
	sort.Slice(fresh, func(i, j int) bool { return fresh[i].Compare(fresh[j]) < 0 })
	var received []receivedPost
	var failed error
	for _, id := range fresh {
		post, err := a.takeUpPost(store, remote, prefix+id.String(), id, there[id])
		if err != nil {
			failed = errors.Join(failed, fmt.Errorf("post %s: %w", id, err))
		} else if post != nil {
			received = append(received, *post)
		}
	}
	for id := range here {
		if expired(id) {
			_, _ = a.postGit(store.Repo, nil, "update-ref", "-d", prefix+id.String())
		}
	}
	if len(drop) > 4 {
		// Another of the person's hosts may have removed them first.
		_, _ = a.postGit(store.Repo, nil, drop...)
	}
	return received, failed
}

// takeUpPost fetches one post, records it and marks it as recorded. A post
// that says nothing a board can show is marked too, and answered as nil.
func (a *app) takeUpPost(store *sharedStore, remote, ref string, id ulid.ULID, commit string) (*receivedPost, error) {
	if _, err := a.postGit(store.Repo, nil, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ref); err != nil {
		return nil, err
	}
	var received *receivedPost
	post, err := a.receivePersonPost(store, commit)
	if err != nil {
		fmt.Fprintf(a.env.Stderr, "warning: %s is unreadable and was skipped: %v\n", ref, err)
	} else if files, err := a.gitPostFiles(store, commit); err != nil {
		return nil, err
	} else if recorded, err := a.recordReceivedPost(store, id, post, files); err != nil {
		return nil, err
	} else if recorded {
		received = &receivedPost{ID: "brd-" + id.String(), From: post.From, Fiber: post.Fiber}
	}
	_, err = a.postGit(store.Repo, nil, "update-ref", ref, commit)
	return received, err
}

func (a *app) receivedPostDir(id ulid.ULID) (string, error) {
	dir, err := shuttle.DataDir(a.env)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, receivedPostsDir, id.String()), nil
}

// receivePersonPost reads and checks a fetched post. Whoever can push to the
// store can write one, so every field is held to what a post may say.
func (a *app) receivePersonPost(store *sharedStore, commit string) (*personPost, error) {
	size, err := a.postGit(store.Repo, nil, "cat-file", "-s", commit+":"+personPostEnvelope)
	if err != nil {
		return nil, err
	}
	if len(strings.TrimSpace(string(size))) > 5 {
		return nil, fmt.Errorf("%s is too large", personPostEnvelope)
	}
	raw, err := a.postGit(store.Repo, nil, "cat-file", "blob", commit+":"+personPostEnvelope)
	if err != nil {
		return nil, err
	}
	var post personPost
	if err := json.Unmarshal(raw, &post); err != nil {
		return nil, err
	}
	if err := post.check(store.Person, false); err != nil {
		return nil, err
	}
	return &post, nil
}

// check holds a received post to what one may say. self is the person it was
// sent to. A post is trimmed to a board's measure and names its fiber; a
// message, which goes to a worker whole, may name none to reply to.
func (post *personPost) check(self string, message bool) error {
	if !message {
		post.Text = boardText(post.Text)
	}
	switch {
	case !felt.ValidRole(post.From) || strings.Contains(post.From, "/") || post.From == self:
		return fmt.Errorf("it is from %q", post.From)
	case !isSessionULID(post.Fiber) && (!message || post.Fiber != "" || post.ID != "" || post.Title != ""):
		return fmt.Errorf("it names no fiber")
	case strings.TrimSpace(post.Text) == "":
		return fmt.Errorf("it says nothing")
	case post.ID != "" && (path.Clean(post.ID) != post.ID || path.IsAbs(post.ID) || strings.HasPrefix(post.ID, "..")):
		return fmt.Errorf("its fiber id is %q", post.ID)
	}
	post.Title = boardSingleLine(boardText(post.Title))
	return nil
}

// postFile is one file a received post carries: its name as sent, its size,
// and how to read it.
type postFile struct {
	Name string
	Size int64
	Read func() ([]byte, error)
}

// gitPostFiles lists the files of a post fetched through Git.
func (a *app) gitPostFiles(store *sharedStore, commit string) ([]postFile, error) {
	out, err := a.postGit(store.Repo, nil, "ls-tree", "-l", "-z", commit+":files")
	if err != nil {
		return nil, nil // it carries none
	}
	var files []postFile
	for _, entry := range strings.Split(string(out), "\x00") {
		meta, name, ok := strings.Cut(entry, "\t")
		fields := strings.Fields(meta)
		if !ok || len(fields) != 4 || fields[1] != "blob" || !strings.HasPrefix(fields[0], "100") {
			continue
		}
		var size int64
		if _, err := fmt.Sscan(fields[3], &size); err != nil {
			continue
		}
		blob := fields[2]
		files = append(files, postFile{Name: name, Size: size, Read: func() ([]byte, error) {
			return a.postGit(store.Repo, nil, "cat-file", "blob", blob)
		}})
	}
	return files, nil
}

// saveReceivedFiles writes the files a post carries into dir, by base name
// and within what a sent post may carry, and returns their paths.
func saveReceivedFiles(dir string, carried []postFile) ([]string, error) {
	var files []string
	total := int64(0)
	for _, file := range carried {
		name := file.Name
		if name != filepath.Base(name) || name == "" || strings.HasPrefix(name, ".") || strings.ContainsAny(name, "/\\\n\r") || len(name) > personPostMaxName {
			continue
		}
		if total += file.Size; total > personPostMaxBytes || len(files) > personPostMaxFiles { // one more than --file allows, for personPostWhole
			return files, nil
		}
		data, err := file.Read()
		if err != nil {
			return nil, err
		}
		path := filepath.Join(dir, name)
		if err := atomicfile.Write(path, data, 0o600); err != nil {
			return nil, err
		}
		files = append(files, path)
	}
	return files, nil
}

// heldPost is what a host keeps of a post it took up, in the post's directory
// under received-posts beside the files the post carried: the post as it was
// checked, and the repository of the store it came for. An answer is
// addressed from it.
type heldPost struct {
	Repo string     `json:"repo"`
	Post personPost `json:"post"`
}

// heldPostFile is a name no carried file can have.
const heldPostFile = ".post.json"

// recordReceivedPost puts a post on this host's board, addressed to its human,
// and reports whether it did: a post this host already took up, by the other
// way it can arrive, is left as it stands. Its directory under received-posts
// says a post was taken up and holds the post and its files. Its id and time
// are the sender's, so every host of the fleet that holds it has one and the
// same record.
func (a *app) recordReceivedPost(store *sharedStore, id ulid.ULID, post *personPost, carried []postFile) (bool, error) {
	dir, err := a.receivedPostDir(id)
	if err != nil {
		return false, err
	}
	if _, err := os.Stat(dir); err == nil {
		return false, nil
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return false, err
	}
	// Written beside its place and moved there whole: a receive that dies
	// while saving leaves nothing that says the post was taken up.
	writing, err := os.MkdirTemp(filepath.Dir(dir), id.String()+".")
	if err != nil {
		return false, err
	}
	defer os.RemoveAll(writing)
	held, err := json.Marshal(heldPost{Repo: store.Repo, Post: *post})
	if err != nil {
		return false, err
	}
	if err := atomicfile.Write(filepath.Join(writing, heldPostFile), held, 0o600); err != nil {
		return false, err
	}
	files, err := saveReceivedFiles(writing, carried)
	if err != nil {
		return false, err
	}
	if err := os.Rename(writing, dir); err != nil {
		if _, taken := os.Stat(dir); taken == nil {
			return false, nil // the other arrival got there first
		}
		return false, err
	}
	for i, file := range files {
		files[i] = filepath.Join(dir, filepath.Base(file))
	}
	label, fiberID := personLabel(post.From), post.ID
	if !post.Human {
		label += "’s agent"
	}
	if fiberID != "" {
		fiberID = path.Join(store.Mount, fiberID)
	}
	if err := a.writeBoard(boardRecord{
		ID: "brd-" + id.String(), Timestamp: int64(id.Time()), ReceivedAt: a.eventNow().UnixMilli(),
		Kind: "post", Fiber: post.Fiber, Text: post.Text, Files: files,
		By: &boardParty{Person: post.From, Label: label, Fiber: post.Fiber, ID: fiberID, Name: post.Title},
		To: a.humanParty(),
	}); err != nil {
		_ = os.RemoveAll(dir) // the next arrival takes it up
		return false, err
	}
	return true, nil
}

// sweepReceivedPosts removes what the taken-up posts past the board's reach left on this host.
func (a *app) sweepReceivedPosts() {
	data, err := shuttle.DataDir(a.env)
	if err != nil {
		return
	}
	entries, _ := os.ReadDir(filepath.Join(data, receivedPostsDir))
	for _, entry := range entries {
		// A directory a receive died writing is named for its post too.
		name, _, _ := strings.Cut(entry.Name(), ".")
		if id, err := ulid.ParseStrict(name); err == nil && a.postExpired(id) {
			_ = os.RemoveAll(filepath.Join(data, receivedPostsDir, entry.Name()))
		}
	}
}

// postExpired reports whether a post's id dates it past the board's reach, or where no clock is.
func (a *app) postExpired(id ulid.ULID) bool {
	age := a.eventNow().Sub(ulid.Time(id.Time()))
	return age > personPostRetention || age < -personPostSkew
}

func (a *app) boardPullCmd() *cobra.Command {
	return &cobra.Command{
		Use: "pull", Hidden: true, Args: cobra.NoArgs,
		Short: "Record the posts other people of the shared stores have sent here (daemon-facing)",
		RunE: func(cmd *cobra.Command, args []string) error {
			pulled, err := a.pullSharedStores()
			if err != nil {
				return err
			}
			return json.NewEncoder(a.env.Stdout).Encode(map[string]any{"stores": pulled})
		},
	}
}

func (a *app) pullSharedStores() ([]pulledStore, error) {
	stores, err := a.sharedStores()
	if err != nil {
		return nil, err
	}
	a.sweepReceivedPosts()
	pulled := []pulledStore{}
	for _, store := range stores {
		received, err := a.pullPersonPosts(&store)
		row := pulledStore{Repo: store.Repo, Person: store.Person, Received: received}
		if err != nil {
			row.Error = err.Error()
		}
		pulled = append(pulled, row)
	}
	return pulled, nil
}

// boardReplyCmd sends the human's answer to a received post back to its
// writer: a post on the same fiber, in the human's own name.
func (a *app) boardReplyCmd() *cobra.Command {
	return &cobra.Command{
		Use: "reply <post-id> < text", Hidden: true, Args: cobra.ExactArgs(1),
		Short: "Answer another person's post with the human's words, read from stdin (daemon-facing)",
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := ulid.ParseStrict(strings.TrimPrefix(args[0], "brd-"))
			if err != nil {
				return fmt.Errorf("%q is not a post id", args[0])
			}
			text, err := io.ReadAll(io.LimitReader(a.env.Stdin, 1<<20))
			if err != nil {
				return err
			}
			if strings.TrimSpace(string(text)) == "" {
				return fmt.Errorf("the reply is empty")
			}
			store, post, err := a.findReceivedPost(id)
			if err != nil {
				return err
			}
			answer := personPost{Human: true, Fiber: post.Fiber, ID: post.ID, Title: post.Title, Text: string(text)}
			sent, _, err := a.sendPersonPost(store, post.From, answer, nil)
			if err != nil {
				return err
			}
			a.recordBoard(boardRecord{ID: sent, Kind: "human", Fiber: post.Fiber, By: a.humanParty(), To: &boardParty{Person: post.From}, Text: string(text)})
			return json.NewEncoder(a.env.Stdout).Encode(map[string]string{"id": sent, "to": post.From})
		},
	}
}

// findReceivedPost reads a post this host holds, from what it kept when it
// took the post up or else from the post's ref in the store, pulling first
// when another host of the fleet recorded it and this one has not yet.
func (a *app) findReceivedPost(id ulid.ULID) (*sharedStore, *personPost, error) {
	stores, err := a.sharedStores()
	if err != nil {
		return nil, nil, err
	}
	dir, err := a.receivedPostDir(id)
	if err != nil {
		return nil, nil, err
	}
	look := func() (*sharedStore, *personPost, error) {
		if raw, err := os.ReadFile(filepath.Join(dir, heldPostFile)); err == nil {
			var held heldPost
			if err := json.Unmarshal(raw, &held); err != nil {
				return nil, nil, err
			}
			for i := range stores {
				if stores[i].Repo == held.Repo {
					return &stores[i], &held.Post, nil
				}
			}
		}
		for _, store := range stores {
			commit, err := a.postGit(store.Repo, nil, "rev-parse", "--verify", "--quiet", personPostRefs+store.Person+"/"+id.String())
			if err != nil {
				continue
			}
			post, err := a.receivePersonPost(&store, strings.TrimSpace(string(commit)))
			return &store, post, err
		}
		return nil, nil, nil
	}
	store, post, err := look()
	if store == nil && err == nil {
		if _, err := a.pullSharedStores(); err != nil {
			return nil, nil, err
		}
		store, post, err = look()
	}
	if err == nil && store == nil {
		err = fmt.Errorf("post %s is not in any shared store on this host", id)
	}
	return store, post, err
}
