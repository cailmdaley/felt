# Roles

Roles are ordinary Git-synchronized fibers. A role charter holds the durable
context of an office; create one when that context is useful with
`felt add roles/<role> "<Name>"`. Project knowledge belongs in the fibers that
own the subject matter.

## Where a charter lives

A role's charter is the fiber `roles/<role>` at the top of the store (the
enclosing store when the current one is a view of it), or at the top of another
[named store](cross-project.md#named-stores), such as one shared with other people:
`shared:roles/analyst` is the `analyst` office as surely as `roles/analyst`. A
repository [mounted](cross-project.md#a-store-mounted-inside-another) at the
store's top level counts too, as `<mount>/roles/<role>`. When several exist, the
store's own wins, then a mount's, then the first named store's, and
`shuttle doctor --store` warns about the ones it shadows. A charter further down
(`a/b/roles/<role>`) is not one.

`felt roles --json` gives each charter's id, which `felt show` takes.

## Holding a role

A fiber's top-level `role:` names who answers for its open work: `<office>` or
`<office>/<person>`, each a slug. The office is the first segment and the
person the last, so `role: analyst/sam` is Sam in the analyst office and
`role: sam` is Sam's own desk. A person's desk is an office like any other,
with its charter at `roles/<person>`: that charter is the person's page, and
`shuttle doctor --store` asks for it as it asks for any office's. An office alone,
`role: analyst`, names nobody yet. `felt ls` and the session's open-work
listing show every fiber whoever holds it, its role as `@analyst/sam` before
its tags. felt stamps a new open fiber with `git config felt.person` of the
repository that holds it; handing work over is editing the field. Shuttle reads
a constitution's office as the role's first segment: its charter is
`roles/<office>`, and the person's instance `roles/<office>/<person>` is
optional and never checked. A worker reads the office's charter, then the
person's instance if it exists. `shuttle set <fiber> role=analyst` stores
`analyst/<person>` when the repository names a person.

A role written inside the shuttle block, `shuttle.role`, is read when the fiber
has no top-level `role:`; `shuttle doctor --store` warns about it and `shuttle set <fiber> role=`
moves it. Shuttle's resolved view (`shuttle show --json`, the
board) gives `shuttle.role` as the office and `shuttle.person` as the person.
Setting `shuttle.seat: true` marks a constitution as a seat of its office and
requires a role.
A role may have multiple seats. Role and seat do not select a model or execution
backend, and do not change lifecycle. Workers consult a relevant charter when
its context matters; launch prompts do not name a role.

Workers run `felt sync` before substantive work and read the task and relevant
shared role and project notes from the local store. The command resolves the
store's Git repository even through a project's symlinked `.felt` view, fetches
the tracking remote, and merges the branch's upstream. It does not stage or
commit local edits. After committing intentional changes, run `felt sync
--push` to incorporate incoming changes and publish to the same tracking branch.

Conflicts remain ordinary Git conflicts. A worker with relevant context
reconciles them, commits the resolution, and retries. Failed sync is visible;
no automatic ours/theirs choice, stash, reset, or force-push replaces judgment.
Git-ignored content is not distributed by this workflow.

Role charters have no host owner.
Constitutions can be synchronized too; `shuttle.host` controls which daemon may dispatch their work.
The live board's host-addressed APIs and backend conversations remain host-addressed.

Keep the task's `## Status` useful during work. A new session reads it and
continues. Inherited notes are evidence a successor may accept, revise, or
question; handoffs can be short, without mandatory ceremonies or templates.
