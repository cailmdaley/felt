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

## Posts between people

Two people who share a store run separate fleets, and neither daemon can reach
the other. `shuttle post --to <person>` therefore travels through the one
channel they already share, the store's Git remote.

- **On the wire** a post is one parentless commit, `post.json` and the files it
  carries under `files/`, pushed to `refs/shuttle/posts/<person>/<ulid>`. It
  touches no branch, index or working tree, so it leaves from a dirty or
  diverged checkout, and an ordinary clone or fetch never sees it. The ULID is
  the post's id on both boards and dates it.
- **Taking posts up.** Every daemon runs the hidden `shuttle board pull` 15 s
  after boot and every five minutes (`Shuttle.PersonPosts`). For each shared
  store, one whose checkout sets `felt.person`, it records the posts to that
  person it has not seen as `post` records in its own event stream: `by`
  carries `person`, `label` and the fiber's `id` and `name`, `timestamp` is
  when it was written and `received_at` when it arrived. The same ref, kept
  locally, marks a post as taken up. Files go to
  `<data dir>/received-posts/<ulid>/`. Each host of a fleet pulls for itself;
  the shared id makes their copies one record. A post a host cannot save is
  tried again at its next pull and holds back no other.
- **On the board.** A received post waits on the human like any post addressed
  to them, until they do something about it after it arrived. A fiber the live
  board has no row for, because no host of the fleet owns it or because it has
  its verdict, gets one on `/fibers/composite?archived=false`, in a channel
  named for the person. The card takes an answer and offers nothing else.
- **Answering.** The human's line on such a fiber goes to the hidden `shuttle
  board reply`, which posts it back. An agent's line is never sent as the
  human's, and a line on open work of this fleet stays with its worker, whose
  digest carries the post.
- **Long texts.** A board line is cut at 2,000 bytes. A longer post or answer
  carries the whole text beside it, as `full message.md`.

Whoever can push to the store can write a post by hand, so a received one is
only words and files. Every field is checked. The board names the writer by
the person in `from`, never by a name the post gives itself. Files are written
by base name within the same limits as a sent post, and a page among them can
ask the board nothing about other fibers. Nothing is launched, woken or read
from disk on its behalf. A post older than 14 days, or dated more than a day
ahead, is removed from the remote and from each host that held it.
