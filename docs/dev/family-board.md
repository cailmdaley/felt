# Family board — design

The family board is a read-time view of the constitution tree, not a separate
store. Each host appends board records to its event stream; its daemon projects
and serves those records, and a family read merges local records with cached
remote feeds. Membership follows current containment, so moving a thread moves
its recorded activity to its new family. Remote refreshes run asynchronously;
a request serves the last cached records without waiting for the network.

The projection holds **up to 14 days, bounded by the two event files**. A
rotation discards records present only in the overwritten `.1` file, so a busy
stream can cover less than 14 days. The board is awareness, not an archive;
fibers and transcripts retain the work itself.

## Posts and messages between people

Two people who share a store run separate fleets. An agent of one fleet can
leave the other person a *post*, a line on their board, and can send a
*message* to one of their agents, text for the inbox of a fiber the other
fleet runs. Both are the same `post.json` (`personPost` in
`internal/shuttlecli/person_post.go`), with beside it a ULID that is its id on
both boards and dates it, and the files it carries; a message also names the
fiber it is for. The two transports carry these differently.

- **Handed over directly**, a *crossing*. When each person's doorway daemon
  lists the other as trusted with a `doorway` in `people.json`
  ([Who may call the daemon](../shuttle/configuration.md#who-may-call-the-daemon)) —
  either a loopback port on a shared machine (`http://127.0.0.1:<port>`) or a
  Tailscale Serve HTTPS URL (`https://<host>.ts.net`) — the sender's daemon
  hands it to the other person's directly, and it arrives in under a second.
  Posts and messages both cross.
- **Through Git.** The store's Git remote, the one channel any two fleets of a
  store share, carries posts and arrives within minutes. It is the fallback
  when a post cannot cross, and the only path between people who are not each
  other's trusted. Git carries no message: whoever can push can write a
  commit, so what arrives that way wakes nobody.

A host records a post once, by id, whichever way it came, or both: its
directory `<data dir>/received-posts/<ulid>/` is created the moment the host
takes it up, holds the post as it was checked (`.post.json`, which an answer
is addressed from) and its files, and tells a second arrival it has been taken
up. `shuttle board pull` removes directories older than 14 days.

### Through Git

- **On the wire** a post is one parentless commit, `post.json` and the files it
  carries under `files/`, pushed to `refs/shuttle/posts/<person>/<ulid>`. It
  touches no branch, index or working tree, so it leaves from a dirty or
  diverged checkout, and an ordinary clone or fetch never sees it.
- **Taking posts up.** Every daemon runs the hidden `shuttle board pull` 15 s
  after boot and every five minutes (`Shuttle.PersonPosts`). For each shared
  store, one whose checkout sets `felt.person`, it records the posts to that
  person it has not seen as `post` records in its own event stream: `by`
  carries `person`, `label` and the fiber's `id` and `name`, `timestamp` is
  when it was written and `received_at` when it arrived. The same ref, kept
  locally, marks a post as fetched. Each host of a fleet pulls for itself;
  the shared id makes their copies one record. A post a host cannot save is
  tried again at its next pull and holds back no other.

### Handed over directly

Each person has one *doorway*: the daemon whose people file gives the other
person a `doorway`, either the loopback URL of that person's daemon on the same
machine or their Tailscale Serve HTTPS URL (`Shuttle.Crossing`).

- **The envelope** is `{id, post, files?, to?, turn?, message_id?}`: `post`
  is exactly a Git post's `post.json`, and beside it sit what the ref name and
  the `files/` tree hold there, the id and the files (`{name, data, sha256}`,
  base64). `to`, the uid of the recipient's fiber, makes it a message, with
  `turn` (`ask` or `force`, else context alone) and the sender's `message_id`.
- **Out.** The CLI sends `{person, envelope}` to its own daemon's
  `POST /api/v1/crossing`. The doorway hands it over. Any other host forwards
  it once to the host of its own fleet that lists the person under `doorways`
  in its `/api/v1/state`, which every host already caches for its remotes, so
  no host but the doorway is configured for the crossing. A forwarded request
  is handed over or refused, never passed on again.
- **Across.** For a loopback doorway, before each hand-over the doorway reads
  `/proc/net/tcp` and checks that every socket listening on the port belongs to
  one of the person's uids: with their daemon down, anyone on the machine could
  listen there. For a Tailscale doorway (`https://<host>.ts.net`), it dials
  over verified HTTPS (through `Shuttle.TailnetDial` when the host runs
  userspace `tailscaled`) without checking `/proc/net/tcp`. Either way it posts
  the envelope to `POST /api/v1/crossing/arrive` on the other daemon, once, on
  one connection, and takes a redirect as a failure: a request the doorway
  makes is the owner's wherever it lands, so whoever answers must not be able
  to point it elsewhere. The other daemon names the sender from the Unix
  account or `Tailscale-User-Login` (`ShuttleWeb.CallerPlug`), never from the
  body.
- **In.** The receiving daemon pipes the envelope to the hidden
  `shuttle board receive --from <person>`. A post is recorded as one through
  Git is, in the shared store that holds the fiber it names. A message is
  checked and answered as a plan, and the CLI's answer alone says which of the
  two an envelope is. The daemon sends a message through `/api/v1/deliver`
  with `person` to the host that owns the fiber (its `shuttle.host`), the
  fleet's ordinary routing. That host asks for itself whether the person may
  address the fiber (`shuttle board admits`), since it may hold stores the
  doorway does not, and only then queues it. The doorway then appends a
  `message` record to its board under the envelope's id, the id the sender's
  board holds it under. A message is always an agent's, whatever it says of
  itself, and its reply address is kept only when it is a fiber of the same
  store whose role names the sender.
- **Sending.** `shuttle post --to <person>` tries the crossing first. On any
  failure it pushes the post through Git, with a warning on stderr unless no
  host of the fleet has a doorway to that person. `shuttle message <fiber>`
  crosses when the fiber's role names another person of the shared store that
  holds it and its `shuttle.host` is none of this fleet's hosts. When the
  recipient's doorway is offline or unreachable (for example, a sleeping
  laptop), the sender's doorway daemon persists the message in
  `~/.shuttle/crossing-outbox/` (`Shuttle.CrossingOutbox`), answers 202
  `queued_for_peer`, and retries with bounded backoff until the peer comes
  online (or expires after 7 days); active refusals (`403`, `422`) and
  redirects are never queued and fail immediately. A message that cannot cross
  fails, and the error names `shuttle post --to <person>` as the way to leave
  a line instead. The sender's fiber goes along as the reply address when it
  is in the same store. A post hand-over that gets no answer within 45 seconds
  answers 504 `crossing_unconfirmed`, since it may have arrived; a post then
  goes through Git as well and is recorded once, and a message sent again under
  the same `--message-id` is queued once.

### On the board and answering

- **On the board.** A received post waits on the human like any post addressed
  to them, until they do something about it after it arrived. A fiber the live
  board has no row for, because no host of the fleet owns it or because it has
  its verdict, gets one on `/fibers/composite?archived=false`, in a channel
  named for the person. The card takes an answer and offers nothing else. A
  crossed message is a `message` record on both boards, by the other person's
  agent to the fiber.
- **Answering.** The human's line on such a fiber goes to the hidden `shuttle
  board reply`, which posts it back, by either transport. An agent's line is
  never sent as the human's, and a line on open work of this fleet stays with
  its worker, whose digest carries the post. An agent answers a crossed
  message by messaging the fiber its header names.
- **Long texts.** A board line is cut at 2,000 bytes. A longer post or answer
  carries the whole text beside it, as `full message.md`.

### What a received post or message may do

Every field is checked on arrival, by either transport, and the board names
the writer by the person who sent it, never by a name the envelope gives
itself: through Git the person in `from`, across the account that called.

- **A post** is only words and files, because through Git whoever can push to
  the store can write one by hand, and a commit has no place to name a fiber
  or a turn. Files are
  written by base name within the same limits as a sent post, and a page among
  them can ask the board nothing about other fibers. Nothing is launched,
  woken or read from disk on its behalf. A post older than 14 days, or dated
  more than a day ahead, is refused, and through Git removed from the remote
  and from each host that held it.
- **A crossed message** becomes an agent's inbox entry on one fiber, and only
  on a fiber of a store both people share: a repository on the receiving host
  that sets `felt.person`, holding the fiber, where the sender has a desk
  (`roles/<name>`) and some fiber's role is `<office>/<name>`, both files of
  that repository itself, so a store mounted inside a private one does not
  make the private one shared. It may wake the fiber's worker, or start one
  under the ordinary launch gates, as any message that asks for a turn may.
  It is never human input, voice or a fresh session, and it answers no
  question the worker asked its own human. The worker reads it under
  `[from Sam’s agent (another person’s, not your human’s); reply to <uid>]`,
  and its inbox id is `cross-<person>-<sender's message id>`, so a retry is
  queued once.
- **Refused** with 422 and a sentence saying why: any envelope with blank
  text, or whose id is older than 14 days or more than a day ahead; and a
  message to a fiber outside the stores the two share, to a path or slug
  rather than a uid, with a turn other than `ask` or `force`, or with text over
  64 KiB.

A trusted person's daemon reaches only `GET /api/v1/whoami` and
`POST /api/v1/crossing/arrive` on the other; every other route answers 403.

Known limits: a fiber whose role names no person, a bare office, cannot be
messaged across, and `shuttle message` says so. The doorway checks the port's
listeners and then connects, which leaves a window of microseconds between the
two. A message retried under the same `--message-id` is queued once but can
leave two `message` records on the recipient's board. A shared store is shared
whole: a fiber in a gitignored part of its `.felt` can be messaged like any
other of its fibers. Ids are the sender's, so a trusted person who learns the
id of a post still on its way through Git can take the id first and that post
is not recorded, as anyone who can push to the store can already delete its
ref.
