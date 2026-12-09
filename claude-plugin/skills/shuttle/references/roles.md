# Roles

Every worker holds a role. What a role is, where its charter lives and how a person's instance sits beneath it belong to felt: the felt skill's Roles section says it once. This page is what a Shuttle worker does with one. The charter carries what the office has learned across tasks: its remit, the human gates it must respect, the people its work touches, and where its playbooks live. Taking up the right role before you touch the work is how that learning reaches you. A worker that skips it rediscovers the playbooks and misses the gates.

## Taking up a role

**Read the charter before substantive work.** A constitution names its role in its top-level `role:`, `<office>` or `<office>/<person>`:

```yaml
status: active
role: surveyor/sam
```

After syncing, read the office's charter with `felt -C <store> show roles/<office>`, then the person's instance `roles/<office>/<person>` if it exists. Older constitutions keep the role inside the shuttle block as `shuttle.role`; Shuttle still reads it, and `shuttle set <task> role=<office>` moves it out. The role says what kind of work this is, not who you are: `shuttle.agent` decides which model runs, and the session ledger records who ran each session.

**If there is no role, or the role doesn't fit the work**, find the charter that does. `felt roles` lists the offices, and `roles/roles.md`, where the store keeps one, maps kinds of work to them. Read the charters that look close, and work under the one whose remit matches what this task is really asking for. A quick task that closes in one sitting can borrow a charter's practice without being assigned to it. A constitution that hands off, recurs or is resumed is persistent responsibility, and gets a role:

```bash
shuttle set <task> role=surveyor
```

An office splits only where the test of being right changes, never by probe, survey, project or codebase: transferable method belongs in `practices/`, codebase or cluster traps in the repository's `AGENTS.md` or skills, and project facts in project fibers. When none fits that test, create one before substantive work. A role is cheap: a charter that starts with two sentences and its gates grows as holders fold in what they learn. Create the charter with `felt add roles/<office> "<Office name>" -t role` in the shared store, write its remit and gates, assign it with `shuttle set <task> role=<office>`, and add its row to `roles/roles.md` when the store keeps that map.

One symptom shows a missing role: a `## Status` that has grown a register, recipes, or lessons that would hold on any task in that office. That material is a charter that never got written. Move it there, and leave Status the handoff.

**A seat is a constitution that is the office itself**, not a task the office takes on: the cmbx chair, the vizier's desk. `shuttle set <task> seat=true` sets `shuttle.seat: true` beside its role, and the board draws it at rest in the Roles band. Its playbooks, register and standing lessons belong in the charter; the seat keeps the lede, Desired State and Status. A role can have several seats, one per machine or stream.

## Keeping the charter

The charter is written for every holder, of whatever model. Fold in what a session taught you about the office — a playbook, a gate, a mistake to avoid — before you exit, and correct the charter rather than appending to it: a lesson goes where it belongs in the body, not into a log of sittings. What happened in a sitting belongs in the task's `## Status` and the session transcript.

Every model leaves its idiosyncrasies in what it writes: a register, a habit of emphasis, a stance that suited it. When the charter reads as another model's voice, or its last holders ran on a different model than you, reread it as an outsider before relying on it. Keep what holds for the office, rewrite what was one holder's manner, and cut what no longer helps. That pass is part of holding the role, not a detour from it.

A top-level `voice:` in the charter's frontmatter names the voice `shuttle say` speaks in for the office's constitutions: a file stem in the Mac's voice bank (`~/.claude/voices`) or a pocket-tts built-in such as `jean`. A constitution with no role, or a role with no voice, speaks as `dylan_thomas`. When you take a role whose charter has no `voice:`, run `shuttle say --voices`, choose an unclaimed voice that suits the office, and set it with `felt edit roles/<role> --set voice=<name>`. A role that wants a voice of its own harvests one as `felt show loom/voice-bank-recut/voice-bank-harvest` describes and plays it to the user before promoting it to the bank.

A role may carry a name that emerged from its first real run (Boswell, Colbert). The name belongs to the office, every holder inherits it, and any holder may decline it with a note.

## Handoffs

A new session reads the handoff and may accept, revise or question its conclusions without claiming to remember producing them. Don't wake a cold predecessor just to ask it for a summary. When you rename a role, update the constitutions whose `role:` names it.
