---
name: felt
description: >
  Use whenever working in a project that contains a `.felt/` directory — read it before other
  tools — and whenever the user mentions fibers or asks to "file this", "record a decision",
  "close this fiber", "update the outcome", "clean up fibers", "consolidate", "archive", "sweep",
  "maintenance pass", or "extract from the session". Covers what a fiber is, filing and searching,
  keeping outcomes and bodies current, project-specific frontmatter, syncing the store, the
  end-of-session sweep, and tending the tree.
---

# felt

felt is a memory store of Markdown files kept in Git — a curated hot cache for orientation, decisions, findings, and open work.

Each *fiber* is one thing worth keeping track of — a todo, a decision, a finding, a spec, a reference note — in its own folder under `.felt/`, and folders nest:

```
.felt/bao-analysis/
├── bao-analysis.md
└── damping-prior/
    ├── damping-prior.md
    └── sigma-scan.png
```

That fiber's id is its path, `bao-analysis/damping-prior`, or its slug `damping-prior` alone when unique. `damping-prior.md`:

```markdown
---
name: BAO damping scale in the fiducial fit
status: closed
tags: [decision]
outcome: |-
    Fixed Σ_nl at the simulation-calibrated 5.5 Mpc/h — freeing it widens the α error ~30% with no shift in the mean.
---

The fiducial fit in [[bao-analysis]] needs a value for the damping scale Σ_nl, degenerate with the peak amplitude at our signal-to-noise.

Freed, Σ_nl runs to the prior edge in a third of the mocks ([[bao-analysis/mock-validation]]):

![Σ_nl scan](sigma-scan.png)
```

- **path** — containment: this fiber belongs to `bao-analysis`. `felt tree` walks it; `felt nest` changes it.
- **outcome** — the conclusion in one sentence that stands alone: what was learned or decided, and why. Listings lead with it, so "done" is a failed outcome.
- **status** — opt-in, for todos: ○ `open`, ◐ `active`, ● `closed`. A finding or decision recorded after the fact has none. `felt ls` lists open and active fibers.
- **body** — opens with a lede readable alone (`felt show -d summary` shows only that and the headings). `[[wikilinks]]` sit in the sentence that says why the link matters.
- **companion files** — plots, PDFs, reports sit beside the markdown and move with it.
- **your own fields** — any frontmatter a project needs survives every edit (`--set key=value`, or edit the file). An `inputs:` entry with `from: <fiber>` declares a data-flow edge (`felt show <id> --consumers`).
- **role** — who answers for open work ([Roles](#roles)).
- **stamps** — `id:` (a ULID that survives moves), `created-at`, `updated-at`, `closed-at` are felt's; leave them alone.

A bare `.felt/<slug>.md` at a store's root is the project's entry point. A project's `.felt` may be a symlink into a larger shared store: `felt ls` and `tree` stay in the project's view, `felt find` searches the whole store, and any id works with `show` and `edit`. Linking a project into a store has a data-loss trap: follow <https://cailmdaley.github.io/felt/concepts/cross-project/>.

A store in another repository has a name (`felt stores`), and its fibers are `name:path` everywhere: `felt show shared:analysis/likelihood`, `[[shared:analysis/likelihood]]`, `felt nest draft shared:analysis`. Write the path in full. Links inside one store stay bare. `felt find` searches them all; `felt ls` lists the one you are in.

felt is the notes and nothing else: this skill is all an agent needs to read, search and write a store, including one shared with other people. Launching agents, the board and messages between sessions belong to Shuttle, which has its own skill and is optional.

## Roles

`role: analyst/sam` says Sam answers for this open work, in the analyst office: the office is the first segment, the person the last. `role: sam` is Sam's own desk, an office like any other with its charter at `roles/sam`, which is Sam's page. An office alone, `role: analyst`, names nobody yet. felt stamps open fibers created without a role with `git config felt.person` of the repository that holds them (set once per checkout of a shared store). A role says who is responsible and hides nothing: `felt ls` lists everyone's work, each line showing its role as `@analyst/sam`, and `--person <name>` narrows to one person. Hand work over by editing the field: `felt edit <id> -R <person>`. An office's charter is `roles/<office>`, at the top of the store or of a repository linked in there, and `roles/<office>/<person>` is that person's instance: read the charter, then the instance if there is one. `felt roles` lists the offices; `felt show roles/<office>` finds a charter in either place.

## Commands

```
felt show <id>                              # read by address (-d compact | summary)
felt show "<id>#<heading>"                  # one section of a long fiber; -d summary lists its headings and their word counts
felt find "word"                            # does a fiber on this exist? whole store; body search is default; several words must all match, else the closest are listed
felt tree -L 1                              # orient
felt add <parent>/<slug> "name" -o "outcome" [-t tag] [-s open]
felt edit <id> -s closed -o "what was learned"
felt tried <id> "<question>" "<what>" --leaves answered|partly|open --how "<one sentence>"   # one thing you tried
felt asks <id> "<question>"                 # a question the note leaves open
felt questions "words"                      # what has been asked, what was tried on it, who waits for it
felt ls [-t tag]                            # open and active work, role as @<role> (--person <name>: one person's)
felt ls --since 7d                          # touched this week, closed included; --before 90d: longer ago
felt ls --untended                          # loose ends: not closed, nothing links to them, untouched for 60 days (or since --before)
felt roles                                  # the offices and their charters
felt sync / felt sync --push                # merge the store's upstream / publish
```

A new slug is lowercase letters and digits joined by single hyphens; `add` and `rename` refuse any other and name the conforming form ([the slug convention](https://cailmdaley.github.io/felt/concepts/fibers/#the-slug-convention)). `felt <verb> --help` has the rest. Edit bodies and long outcomes in the file itself (`.felt/<path>/<slug>.md`); put a multi-sentence outcome in a `|-` block scalar.

Plain queries search bodies by default, placing name/slug hits before metadata hits and showing the line that matched under a body-dependent hit; `--no-body` restores the metadata-only scope.

## Practice

**Keep the archive together.** Before `felt sync`, commit the store's dirty fiber changes, whoever wrote them, including daemon lifecycle writes; mixed commits are fine. A subtree that is a link into another repository is committed in that repository (`git add .felt` in the store stops at the link); sync covers both and names a mounted repository that holds uncommitted changes, and `--peers` adds the other named stores. Then sync before substantive work and publish with `felt sync --push`. The agent running sync owns resolving conflicts from context. Never discard another session's edits, and report a sync you couldn't complete. The daemon never commits, pushes, rebases, stashes, or resets; when `auto_ff_stores` is enabled (the default on `shared-multi-user` and `exposed` hosts), it only fast-forwards completely clean store repositories with no local commits ahead and reports any stale or dirty store with its reason. Agents maintain the archive.

**Search before you file — and check the source.** Fibers are a hot cache and orientation; transcripts are ground truth. When a fiber already holds the concern, extend it rather than splitting its history. Before trusting a fiber's rule or claim that looks old, surprising, or incomplete, check whether newer evidence exists: when Shuttle is installed, `shuttle find "<words>"` searches fibers and session transcripts together, and transcripts hold the exact commands, reasoning and prior attempts a fiber summarizes. When recording a rule, decision, or finding that came from a conversation, cite the session address (e.g. `4d5bce8a:1093`) so a later reader can see its age and verify the context. Resolve a `felt add` warning about changed links on the spot: use full-path links or rename the new fiber.

**File while it's fresh.** When a decision, finding or correction from the user lands, file it under its parent then, without asking — reconstructed later, it has drifted. No empty stubs.

**Say what you tried and what you leave open.** Before you try something, `felt questions "words"` shows what others tried on that question. When you file a result, add one `felt tried` line for each thing you tried, failures included, and one `felt asks` for each question left open: a question a person would ask out loud, in the words already on file if it is there. It need not be a task: a question nobody has a method for yet belongs here too. `--leaves` says how the question stands afterward: finding that the answer is No leaves it `answered`, and a check that ran well and settled nothing leaves it `open`. When felt names a note that was waiting for your answer, tell whoever keeps it.

**Correct, don't append.** A body says what is true now. When understanding moves, rewrite the sentences it moved, outcome first; git holds the history. No "Update:" paragraphs or "v2" markers.

**Sweep before you leave.** File what stayed implicit — including what you decided *not* to do — and bring the outcome and status of every fiber you touched up to date.

**Tidy where you touch.** Open and active mean todo; close what's stale, and drop status from containers. Ask before deleting fibers or merging where the synthesis needs domain judgment. For a larger pass — regrouping, consolidating — read [references/tending.md](references/tending.md).
