# Capture

A capture starts from the user's idea rather than an existing constitution: you turn it into a fiber, take it as your own, then work it. `From User` is the current request; discuss scope with the user where it is unresolved. The launch gives you the owning felt store, the project directory, and a `Take:` command (and sometimes a `Then:` one) with this session's identity filled in. For a call, the user can pin Listen to the taken card; see [listening.md](listening.md).

1. **Crystallize.** Search for related fibers, choose the right parent, and file the idea with a lede and a Desired State proportionate to what the user actually asked. A conversation with no deliverable yet needs only the lede; write its Desired State once the work takes shape. Leave it without a status.
2. **Choose a role** that fits, or create its charter ([roles.md](roles.md)), and read the charter before you start the work.
3. **Take it.** Run the `Take:` command with `<fiber id>` replaced by your fiber and `--role <role>` added, changing nothing else. It gives the fiber a block, binds this session as its worker, and arms it only once the daemon confirms, so no second worker launches. On a refusal it leaves the fiber an unarmed draft and says why; fix that and run it again. Then run the `Then:` command, if the launch gave one, with the same fiber.
4. **Work it** by the worker loop and exits in the shuttle skill.

Exit verbs need no fiber or store — `shuttle handoff` to continue, `shuttle close` to stop — then end your turn. Never kill a parent process to end the conversation.
