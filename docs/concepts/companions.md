# Companion files

A fiber owns a directory, not just a file. The `<slug>/<slug>.md` layout exists
for that reason: whatever the work produced can sit beside the markdown that
describes it.

```
.felt/bao-analysis/mock-validation/
├── mock-validation.md
├── tapestry.html
├── residuals.png
├── chains.pdf
└── interview.m4a
```

felt does not manage these files. It does not copy, index, or validate them.
They stay ordinary files in a directory that happens to be a fiber, and they
travel with the fiber through `nest`, `unnest`, git, and sync.

## Embedding an artifact

Declare a companion in the body with an `:::{embed}` directive:

```markdown
:::{embed} residuals.png
:::

:::{embed} build/paper.pdf
:title: Latest build
:::
```

Paths resolve relative to the fiber's directory. Absolute paths also work.
The Board reader lists declared files in the constitution's page tabs and opens each as a separate document.
The directive itself does not appear in the rendered prose.
A `:title:` option supplies the document's label.

| Extension | Board reader |
|---|---|
| `.html` `.htm` | live HTML document |
| `.md` | rendered prose |
| plain text and source files | scrollable text or code |
| `.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg` `.avif` | image |
| `.pdf` | native PDF viewer |
| `.wav` `.mp3` `.m4a` `.ogg` `.flac` `.aac` | audio player |
| `.mp4` `.mov` `.webm` | video player |
| other formats | file details and download |

!!! note "Who does the rendering"
    The Board's document workspace reads `:::{embed}` directives — see
    [the Shuttle board guide](../shuttle/board.md). The `felt` CLI treats the
    directive as ordinary body text. A plain markdown viewer or an Obsidian
    vault shows it as a literal block.

## The `tapestry.html` convention

felt recognizes `tapestry.html` as a fiber's companion page, with `artifact.html` and `report.html` as fallback names, in that order.

Use `tapestry.html` as the living, visual index to a fiber's sub-fibers, sent
files, and findings. It can combine figures, analysis prose, and links when
that helps a reader catch up. felt detects the file during
its directory walk and surfaces the absolute path as `report_path` in JSON
output:

```bash
felt show mock-validation -j | jq -r .report_path
```

felt implies nothing further. It does not open the file, render it, or require
it. Most fibers need no companion page.

To make the tapestry the first document selected when the channel opens, declare
it at the top of the body:

```markdown
:::{embed} tapestry.html
:::

The jackknife covariance is the default. …
```

HTML supports sections, tables, inlined plots, and collapsible depth in one
self-contained file. Keep it self-contained — base64 the images — so the page
renders wherever the fiber is opened, including on a different machine.

Shuttle workers rewrite the tapestry as the work changes. Its findings can use
the concise report register: group by meaning, rewrite instead of appending,
and inline every image. See [Optional: tapestry.html](../shuttle/constitutions.md#optional-tapestryhtml).

Existing `artifact.html` and `report.html` files and explicit embed
declarations continue to work. New companion pages use `tapestry.html`.

## References between pages

A tapestry can refer to a file already in its constitution's pages, whether the file was embedded or sent.
In HTML, use a relative link such as `<a href="./take.mp3">Listen to the take</a>` or name the file in `<code>take.mp3</code>`.
In markdown, use `` `[Listen to the take](./take.mp3)` `` or a code span such as `take.mp3`.
Plain text panes also recognize filenames in backticks.

The reader makes these references page links: clicking selects the file in the same reader, updating its tabs and address through the normal navigation path.
Relative links resolve from the source document's directory on its owning host.
A bare filename in code, or in a link's text, must be unique across the constitution's pages; a path in code resolves from the source directory instead.
Ambiguous filenames stay unlinked, and external URLs keep their own navigation.

Audio references also have an inline ▸ button.
It plays the channel's audio-page element without leaving the tapestry, changes to ❙❙ while playing, and shows progress as a hairline.
Press it again to pause.
Only one recording plays at a time; changing pages or leaving the reader pauses inline playback.

## Git changes (shuttle only)

`shuttle change <fiber> --base B` writes a `<name>.change.json` companion containing a committed Git diff, commit metadata and file roles.
An optional story supplies a reading order with mechanically checked line references and hunk coverage.
See [Changes](changes.md) for the schema, authoring format and validation workflow.

## Sent files (shuttle only)

A shuttle worker can also push a file at you directly, with
`shuttle send-file <path> [path...]`.
`shuttle hook event` records that push on the host's event stream
(`~/.shuttle/events.jsonl`). Channels attaches recent sends to the message
they went out with, or gives them a message of their own; the reader groups
repeated sends under each document's Receipts menu. See [the board guide](../shuttle/board.md#channels-where-the-work-talks-to-you).

The two channels overlap — the file a worker sends can also be the fiber's
`tapestry.html` companion. What differs is durability.

| | Companion | Send |
|---|---|---|
| What it is | a file in the fiber directory | an event record naming a path and a copy taken when it was sent |
| Travels with | `nest`, `unnest`, git, sync | nothing — it stays on the machine that ran the worker |
| Lifetime | as long as the fiber | as long as the live `events.jsonl`; a trail that rolled over is gone. The copy outlives its original for 30 days |
| Scope | any machine that has the fiber | that host, capped at 50 entries per card |

Sending takes a copy: the sending process copies each file into the host's
`~/.shuttle/sent-files/`, and the board opens the file from its path while the
host's daemon can read it there, from the copy otherwise. A send from a folder
the daemon cannot read, or from a scratch directory since cleared, still opens.

Sending a file does not put it in the fiber, and putting a file in the fiber
does not surface it on the board.

!!! note "Needs `~/.shuttle`"
    `shuttle hook event` refuses to create its own directory, so an install
    without daemon state grows no event stream and every trail stays empty. See [The event
    stream and the
    ledgers](../shuttle/telemetry.md#recording-and-rotation).
