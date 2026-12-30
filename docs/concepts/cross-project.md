# Cross-project stores

A cross-project store turns felt into a wiki or knowledge base that spans many
directories and projects. One store gathers the fiber trees of many projects
into a single body of knowledge you can search and link across. The question
"have I solved this before?" gets an answer without first remembering which
repo it was in. Threads that belong to no single project — recurring
conversations, admin, notes about the tools themselves — get a home that stays
out of every project's tree. And reading across the whole body now and then
turns up a pattern from one project that answers a question in another, which
no per-project view could show you.

Two arrangements build this up, and most people end up with both:

- **A project's tree is part of a store.** The project's `.felt/` is a symlink
  into the store: a [view](#views-a-project-inside-a-store) of it. One
  repository, one set of ids.
- **Several stores stand side by side.** Each is its own repository with its own
  ids, and each has a [name](#named-stores) the others link to it by:
  `[[shared:analysis/likelihood]]`.

| If the fibers… | Use |
|---|---|
| are yours alone and you control all the sync | a view of your store |
| are shared with other people | a named store |
| have their own git remote | a named store |
| are yours, but must stay out of your store's remote | [a mount](#a-store-mounted-inside-another) |

!!! note "Name your cross-project store whatever you like"
    You can call your own store `loom`, for example — felt neither ships that
    name nor expects it. Yours can live anywhere and be called anything; the
    rest of this page uses `~/store`, named `store`, as a neutral stand-in.

## Views: a project inside a store

```
~/store/.felt/<project>/     ← real files
<project>/.felt/             ← symlink → ~/store/.felt/<project>/
```

A filesystem symlink is all it takes. The same bytes sit at two paths, and the
store's git repository backs up every project. felt run from the project knows
it is looking at a **view** of the store and treats the two differently.

`felt ls` and `felt tree` stay inside the view. They list the project's own
fibers under short ids relative to the view (`covariance`, not
`my-project/covariance`), and they stay fast however large the store grows.

`felt find` searches the whole store. Hits inside the view print first under
their local ids; the rest follow under a separator naming the enclosing store,
each under its full id there.

```bash
felt ls "jackknife"      # this project only
felt find "jackknife"    # this project, then everything else in the store
```

Those full ids work anywhere felt takes an id. `felt show`, `edit`, `nest` and
`rm` act on the fiber where it lives, so you can read or reshape a fiber from
another project without leaving the one you are in:

```bash
felt show commons/jackknife
felt edit commons/jackknife -o "Settled: 200 patches."
```

Links resolve the same way. Inside a view, local ids (`[[covariance]]`), full
store paths to fibers in this project (`[[my-project/covariance]]`) and full
paths to fibers elsewhere in the store (`[[commons/jackknife]]`) are all sound.

At the top of the store itself there is no enclosing view, and `ls`, `tree`
and `find` all cover every project in it. The `-C, --directory <dir>` flag runs
felt as if it had been started in `dir`, and works with every verb:
`felt -C ~/store tree`.

## Linking a project without losing fibers

`ln -s` over an existing `.felt/` either fails (a regular directory is in the
way) or silently replaces it (an existing symlink is). Either way fibers can
vanish, so move the old side aside first and remove it only once the link is
verified.

```bash
# 1. Check both ends for existing content.
ls <project>/.felt/
ls ~/store/.felt/<project>/

# 2. If both have content, merge by hand BEFORE linking. Inspect every name
#    collision and decide which fiber is the keeper. Copy the non-overlapping
#    fibers from the side that will become the symlink into the canonical side.

# 3. Move the side that will become the symlink out of the way. Do not delete it.
mv <project>/.felt <project>/.felt.pre-link

# 4. Create the symlink.
ln -s ~/store/.felt/<project> <project>/.felt

# 5. Verify from both sides.
felt -C <project> ls -s all
felt -C ~/store tree

# 6. Only once verified, remove the backup.
rm -rf <project>/.felt.pre-link
```

**Never `rm -rf` either side before verifying.** Fibers hold accreted context
that is expensive to reconstruct.

## Named stores

Stores in separate repositories are siblings. No store contains another; each
has one set of ids, the same on every machine that holds it. Give each a name in
git config:

```bash
git config --global felt.store.store ~/store
git config --global felt.store.shared ~/shared
felt stores              # what this machine names, and whether it is here
```

The value is the directory that holds the store's `.felt/`. From then on every
store on the machine reaches the others as `name:path`:

```markdown
The prior follows [[shared:analysis/likelihood]].
```

```bash
felt show shared:analysis/likelihood
felt add shared:analysis/nulls "Null tests"
felt nest scratch/nulls shared:analysis      # move a fiber into the other store
felt nest scratch/nulls shared:              # … to its top level
```

`inputs[].from` takes the same spelling. Inside a store, links to its own fibers
stay bare.

- **A name is part of the links**, so everyone who holds a store calls it the same.
- **The path is exact**, written from the named store's root. One left stale by a
  move outside felt still resolves when its last segment names a single fiber
  there, and `felt check` warns about it.
- **A store you don't hold is not an error.** `felt check` prints one line for it
  (`shared: not mounted, 18 links`). A link into a store you do hold is checked
  like any other.
- **Reading covers every named store.** `felt find`, `felt roles`, and `felt show`'s
  `--citations` and `--consumers` read them all. `felt ls` and `felt tree`
  list the store you are in.
- **Moves keep links whole.** `felt rename`, `nest` and `unnest` respell links to
  the moved fibers in every named store on the machine, and name each fiber
  they rewrote. Someone else's stores, on another machine, show the broken
  link at their next `felt check`.
- **`felt sync --peers`** syncs the other named stores after this one.

A name lets felt read and write the store as your own commands do, and grants
nothing else: what a Shuttle daemon runs is [set separately](../shuttle/configuration.md#configuring-stores).
A repository's own git config can override a global name for felt run inside it.

## Sharing a store with other people

A store that several people write to is a repository they all push to.
Each person clones it and names it:

```bash
git clone git@example.org:group/shared.git ~/shared
git config --global felt.store.shared ~/shared
```

Three conventions keep several people's agents out of each other's way.
None of them needs a field in the fibers.

- **Top-level trees are topics, and anyone adds to any of them.** Knowledge has no owner; open work names the person who answers for it in its `role:` ([Roles](roles.md)), and `felt ls` shows everyone's with the role beside it.
- **Links are written from the shared store's root.** `[[analysis/likelihood]]` means the same fiber on everyone's machine, whatever else they hold. A link out of the shared store (`[[store:work/plan]]`) shows its path to everyone who reads the fiber, so leave private slugs out.
- **The repository's `AGENTS.md` describes the layout** for agents that change it.

Each person also says, once per checkout of the shared repository, whom that checkout works for:

```bash
git -C ~/shared config felt.person sam
```

felt then stamps every open fiber created in that repository `role: sam`, reading the config of the repository that holds the new fiber: one added from your own store as `shared:analysis/nulls` takes the shared checkout's.
A role is `<office>` or `<office>/<person>` (`analyst/sam`); the person responsible is its last segment, so `role: sam` is Sam's own desk, an office like any other with its charter at `roles/sam`. Handing work over is editing it: `felt edit <id> --role <person>`.
A role says who answers for a fiber; it hides nothing. `felt ls`, and the open work listed at the start of an agent's session, show everyone's work, each line carrying its role as `@analyst/sam` before the tags.
`felt ls --person <name>` keeps one person's, and `felt find --person <name>` narrows a search.

felt carries the notes and nothing else.
Posts to another person's board and messages to their agents belong to Shuttle, for people who run it ([posts and messages between people](../dev/family-board.md#posts-and-messages-between-people)).

To move an existing subtree of your own store into such a repository, name both stores and run `felt nest <subtree> shared:`. The links follow in both, and files Git ignores move with the fibers.

## A store mounted inside another

A symlink can also place one repository's `.felt/` inside another store:

```
<project>/.felt/             ← real files
~/store/.felt/<project>/     ← symlink → <project>/.felt/
```

The outer store then reads the project as one of its subtrees, so a fiber has two
ids, `<project>/covariance` from outside and `covariance` from inside, and a link
is sound or broken depending on which side reads it. That costs little when only
you read both and the project is really part of the store, kept in a repository of
its own because its files must not go to the store's remote: private notes, say.
A store you share is better named.

- **`git -C <project> config felt.enclosing ~/store`** makes felt run in the
  project a view of the store that mounts it, so `find`, links and moves reach
  the whole of it. Without the setting the project is an ordinary store. A value
  that mounts nothing here is ignored with a warning; the key may be given several
  times, and the first store that mounts the project counts.
- **`neighbors: [commons, work]`** in the frontmatter of a store's single bare root
  fiber (`.felt/shared.md`) declares top-level names its links use that some
  readers won't have. One found neither in this store nor in the one mounting it
  gets a single line from `felt check` instead of an error per link, and such a
  link is never taken for a local fiber that shares its last segment. When a store
  declares `neighbors:`, `felt check` also reports links that resolve in an
  enclosing store outside those declared neighbors (or under a name that also
  exists locally), so mounted checkouts catch links that would fail standalone.
- **`felt sync`** in the outer store also syncs each mounted repository, once each.
  `git add .felt` there stops at the link: mounted fibers are committed in their own
  repository, and sync says when one holds uncommitted fiber changes.
- **A Shuttle daemon that polls the outer store reads the mounted one too**, and
  starts no work from it until [its own list names
  it](../shuttle/configuration.md#which-stores-may-start-work).
- **Keep the link out of the outer store's Git history.** A tracked link makes Git
  replace the directory on every other machine, deleting ignored files beside the
  fibers.

### From mounts to names

`felt migrate --peer-links` respells the links that depend on a mount. It reads the
mounts to learn what each link names, so run it while they still exist:

1. Commit and sync both stores, and name them on every machine.
2. In each store, `felt migrate --peer-links --dry-run`, then without `--dry-run`.
   `[[shared/analysis/likelihood]]` becomes `[[shared:analysis/likelihood]]`, and the
   shared store's `[[work/plan]]` becomes `[[store:work/plan]]`. Links in outcomes
   move too. Links only a guess resolves are listed, with the spelling to write if
   the guess is right. Paths in prose, code and HTML files are left alone.
3. If a Shuttle daemon polls the outer store, [add the other stores to its
   list](../shuttle/configuration.md#configuring-stores), if they are not on it: until
   now it reads them through the mounts.
4. Point any project `.felt` that links through the mount straight at its store
   (`~/shared/.felt/<project>`).
5. Remove the mounts, `felt.enclosing` and `neighbors:`, run `felt check` in each store,
   then commit and publish them together.

## If the shuttle daemon runs on this machine

The daemon polls the stores it is given and assumes none. Point it at a fresh
store on a machine where your fibers already live in other stores, and you get a
healthy daemon serving an empty board — no error, because nothing is wrong.

Give it your cross-project store, which holds every project whose `.felt/` is a view
of it, and each other store whose work it should run. A name in git config is not
enough: the daemon polls only what its own list holds. See
[Configuring stores](../shuttle/configuration.md#configuring-stores) for where
the store list is set and how to [list a shared store as notes
only](../shuttle/configuration.md#which-stores-may-start-work), and its [Sharp edges](../shuttle/troubleshooting.md)
for the macOS constraint that decides the direction: launchd cannot read
`~/Documents`, `~/Desktop` or `~/Downloads` at all, so a project in one of those
can only be daemon-visible if its bytes are canonical elsewhere.
