# Organizing fibers

Three surfaces carry structure: **status** says whether something is a todo,
**containment** says what belongs inside what, and **wikilinks** say how ideas
connect in prose. They work independently. Each does one job.

## Statuses

Add a status only when you want one. Most fibers never need one.

| Icon | Status | Meaning |
|---|---|---|
| `·` | untracked | No `status` key at all. A note, a reference doc, a container. |
| `○` | open | Tracked, not started. |
| `◐` | active | In progress. |
| `●` | closed | Done, outcome captured. |

Fibers default to untracked, and untracked ranks no lower than the rest. A
durable reference fiber holds no todo, and giving it a status only adds noise
to `felt ls`.

```bash
felt edit damping-prior -s active
felt edit damping-prior -s closed -o "Gaussian prior at 2.5 Mpc/h; flat prior biased the fit low."
```

Closing stamps `closed-at`. Write the outcome at the same moment — see
[Outcomes](#outcomes-teach) below.

`felt ls` shows open and active by default. Any filter — a query, `-t`, `-n` —
widens to every status except closed, including untracked fibers; closed matches
are counted in a trailing hint, and `-s closed` or `-s all` shows them.

```bash
felt ls                       # open and active
felt ls -s closed             # only closed
felt ls -s all                # everything
felt ls "covariance"          # search, all statuses but closed
felt ls --since 7d            # touched this week, closed work included
```

A search reads bodies too. A fiber whose words are only in its body is marked
`[body]`, with the line that holds them printed under it.

### Loose ends

`felt ls --untended` lists the fibers nobody looks after, longest untouched
first. A fiber is untended when it is not closed, holds no fibers, no other
fiber links to it (from a body, an outcome or `inputs`, in this store, the one
around it or a [named one](cross-project.md#named-stores)), and nothing has
touched it for 60 days. `--before 120d`, or a date, moves that line. The
store's entry point and the role charters are never untended.

Touched means `updated-at`, which felt writes on every edit it makes or sees an
agent make, else `created-at`. A file date says nothing here: a clone or a move
to another machine resets it.

The command only lists. For each fiber, close it, nest it, link to it from the
work it belongs to, or leave it. `-t`, `-s` and a query narrow the list, and
`felt ls --json --json-field id,untended,touched_at` gives another tool the
same answer.

## Containment

The filesystem carries the hierarchy. A fiber nested inside another fiber's
directory belongs to it. Nesting the directory records the containment;
nothing else needs to stay in sync.

```bash
felt tree
felt tree bao-analysis --depth 2
```

Reshape with `nest` and `unnest`. Both move the whole subtree.

```bash
felt nest damping-prior bao-analysis     # → bao-analysis/damping-prior
felt unnest bao-analysis/damping-prior   # → damping-prior
```

A move rewrites every reference, body link or `inputs.from`, whose path
reached the moved fiber before and would not reach it after. A markdown link to
a file, such as `../damping-prior/contour.png` or the fiber's own `.md`,
resolves against the directory of the document holding it and is respelled so
it reaches the same file after the move. The `unnest` above
turns `[[bao-analysis/damping-prior/contour-plot#fit|the fit]]` into
`[[damping-prior/contour-plot#fit|the fit]]`, keeping fragment and label.
Spellings the move leaves working are not touched: a bare slug or a suffix
such as `[[damping-prior/contour-plot]]` still names the fiber uniquely. A link
to a fiber that stays put, but whose path would come to name one of the moved
fibers instead, is pinned to its target's full id. Links
inside code are left alone. Only files whose content changes are written, and
nest names each one. In a view, the rewrite covers links spelled with the
view's ids or the enclosing store's, and the enclosing store's fibers outside
the view as well.

`felt add` also resolves the leading segment of a slug against existing fibers.
If `project/launch` exists, then:

```bash
felt add launch/log "Launch log"    # lands at project/launch/log
```

`--top-level` opts out and creates at the root. An ambiguous leading segment —
the same basename in several subtrees — aborts and lists the candidates rather
than picking one.

!!! note "Containers should not be todos"
    Keep open/active meaning *todo*. Mark a container fiber that holds children
    untracked or closed; the work lives in the leaves. An active container sits
    in `felt ls` forever and teaches you to ignore the list.

## Wikilinks

Connect fibers in prose with `[[wikilink]]` in the body or the outcome. felt uses the Obsidian
format deliberately: a `.felt/` directory opens directly as an Obsidian vault,
with backlinks and graph view working out of the box.

```markdown
The jackknife estimate disagrees with [[analytic-covariance]] below ℓ=300,
which is what pushed us to [[bao-analysis/damping-prior|the tighter prior]].
```

Supported forms: `[[slug]]`, `[[slug|label]]`, `[[slug#fragment]]`, and
`[[slug#fragment|label]]`. A fragment names a heading of the fiber's body, as in
`felt show "<id>#<heading>"`, or the id of an element in its frontmatter.
`[[store:path]]` links to a fiber in another
[named store](cross-project.md#named-stores). Ordinary markdown links to files are also checked.

felt computes reverse citations on demand:

```bash
felt show analytic-covariance --citations
felt show analytic-covariance -d summary   # lede + headings + citations + consumers
```

### Links in prose, not in piles

A link earns its place by doing work inside a sentence — naming what the other
fiber is, why it matters here, where to go next.

Avoid a "Related" list at the bottom of a fiber. It usually signals a
relationship you have not thought through yet. Fold those links into the prose
where they belong, or drop the ones that were never earning their keep.

## Outcomes teach

The `outcome` field states the conclusion in one line. `felt show` displays it
at every detail level from `compact` up, and it headlines a shuttle kanban
card. Readers meet this sentence most often, so write it well.

An outcome that says "done" has failed. Say what was learned, decided, or
measured, in a sentence that stands alone:

```yaml
# no
outcome: Finished the covariance work.

# yes
outcome: Jackknife over 200 patches beats the analytic model below l=300; the
  analytic version underestimates the diagonal by ~15% there.
```

Include what you decided *not* to do. Nobody reconstructs that part six months
later.

For anything longer than a sentence, edit the file directly with a `|-` block
scalar:

```yaml
outcome: |-
  Jackknife wins below l=300. Above that the two agree to 2%.

  Rejected: analytic-only (biased low), and the full mock suite (too slow
  to regenerate per systematics variation).
```

`felt edit -o "…"` goes through the shell, which mangles multiline content and
quotes. The block scalar takes the content literally, so paragraphs, lists, and
embeds round-trip cleanly, and an apostrophe or colon added later needs no
escaping. felt itself writes any outcome longer than a short plain line as a
`|-` block ([frontmatter](frontmatter.md#native-fields)), so a file edit
usually starts from one.
