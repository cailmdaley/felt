# One temp root per test VM. Fixture names under System.tmp_dir!() carry
# System.unique_integer/1, which restarts in every VM, so two `mix test` runs on
# one machine would otherwise share (and rm_rf) each other's fixtures. Short on
# purpose: unix socket paths under it must fit sun_path.
test_tmp = Path.join(System.tmp_dir!(), "st-#{System.pid()}")
File.rm_rf!(test_tmp)
File.mkdir_p!(test_tmp)
System.put_env("TMPDIR", test_tmp)
# Real integration probes have a private server world, including callers that
# use tmux's default socket. Inherited TMUX or Rex variables point at the
# operator's server.
System.put_env("TMUX_TMPDIR", test_tmp)
for key <- ~w(TMUX TMUX_PANE REX_SESSION REX_BLOCK REX_SERVER SHUTTLE_REX_SERVER),
    do: System.delete_env(key)
# CLI writes in tests land in per-test temp dirs that need not survive power
# loss; skip fsync just as the Go test suites do (internal/atomicfile).
System.put_env("FELT_TEST_FSYNC", "0")
System.at_exit(fn _ -> File.rm_rf(test_tmp) end)

# A suite run from inside an agent session is not that session: CLI calls that
# record or message their caller (`shuttle thread`, `shuttle message`) see none.
for key <-
      ~w(CODEX_THREAD_ID CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID PI_SESSION_ID AI_AGENT ANTIGRAVITY_CONVERSATION_ID),
    do: System.delete_env(key)

# Task reads use an empty per-VM harness tree unless a test supplies its own.
System.put_env("SHUTTLE_CLAUDE_TASKS_DIR", Path.join(test_tmp, "claude-tasks"))

# The Antigravity CLI keeps its conversations under the operator's home; the
# suite reads an empty tree unless a test supplies its own.
System.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", Path.join(test_tmp, "antigravity-brain"))

# Real CLI writes must not notify the operator's daemon. Tests exercising HTTP
# supply their own endpoint through the scoped environment.
System.put_env("SHUTTLE_DAEMON_URL", "http://127.0.0.1:1")

# Pin the agent registry for the whole suite: keep it off whatever
# ~/.config/shuttle/agents.json the developer has. The fixture carries the same
# records as the built-in layer, so the effective registry is the shipped one.
System.put_env("SHUTTLE_AGENTS_FILE", Path.expand("fixtures/agents.json", __DIR__))

# Pin the remote fleet the same way: an absent file means no remotes and all
# defaults. Without this pin, any developer's ~/.config/shuttle/remotes.json
# leaks fleet-wide options into tests. Tests that want a fleet write their own
# file and set SHUTTLE_REMOTES_FILE themselves.
System.put_env("SHUTTLE_REMOTES_FILE", Path.expand("fixtures/remotes/absent.json", __DIR__))

# The developer's host.json can turn on host features such as Rex pages; the
# suite reads an absent one unless a test writes its own.
System.put_env("SHUTTLE_HOST_CONFIG_FILE", Path.expand("fixtures/host/absent.json", __DIR__))

# No people file: identity checking is off, as on a host that has never been
# given one, whatever the developer keeps in ~/.config/shuttle/people.json.
# Identity tests point SHUTTLE_PEOPLE_FILE at their own files.
System.put_env("SHUTTLE_PEOPLE_FILE", Path.expand("fixtures/people/absent.json", __DIR__))

# Pin the store registry away from the developer's real one: a fresh tmp
# path and no SHUTTLE_STORES mean no configured stores. Without this pin, a
# dispatch that names no store resolves the developer's real
# ~/.config/shuttle/stores.json and walks that tree for symlinked substores,
# which takes seconds on a large store, on the caller's process. Tests that
# want configured stores set SHUTTLE_STORES or SHUTTLE_STORES_FILE.
System.delete_env("SHUTTLE_STORES")

stores_file =
  Path.join(System.tmp_dir!(), "shuttle-test-stores-#{System.system_time(:nanosecond)}.json")

System.put_env("SHUTTLE_STORES_FILE", stores_file)

# The same for the project picker's registry, and for the daemon's host-local
# state root (the default home of the event stream, ledgers, heartbeat and
# remote caches, ~/.shuttle): an empty per-VM dir, so no default resolution
# reaches the developer's real files. OperatorFilesGuardTest holds this.
System.put_env(
  "SHUTTLE_PROJECTS_FILE",
  Path.join(System.tmp_dir!(), "shuttle-test-projects.json")
)

System.delete_env("SHUTTLE_PROJECTS")
System.put_env("SHUTTLE_VOICE_FILE", Path.join(System.tmp_dir!(), "shuttle-test-voice.json"))
System.put_env("HARK_DIR", Path.join(System.tmp_dir!(), "hark"))
data_dir = Path.join(System.tmp_dir!(), "shuttle-test-data")
File.mkdir_p!(data_dir)
System.put_env("SHUTTLE_DATA_DIR", data_dir)

# Pin the session ledger away from the developer's real ~/.shuttle. The
# dispatch and claim paths append to it unconditionally, so without this the
# suite would write junk pairings into the machine's actual ledger. Tests that
# assert on ledger contents set their own SHUTTLE_SESSIONS_FILE.
System.put_env(
  "SHUTTLE_SESSIONS_FILE",
  Path.join(System.tmp_dir!(), "shuttle-test-sessions-#{System.system_time(:nanosecond)}.jsonl")
)

# Where test Pollers write the daemon's own liveness heartbeat unless a test
# passes `daemon_heartbeat_file:` itself: away from the real ~/.shuttle, for the
# same reason as the session ledger (every Poller boot writes it). The daemon
# derives the path from SHUTTLE_DATA_DIR alone, so test Pollers get it as an
# opt (`Shuttle.Test.PollerHelpers.start_poller!/1`).
Application.put_env(
  :shuttle,
  :test_daemon_heartbeat_file,
  Path.join(System.tmp_dir!(), "shuttle-test-heartbeat-#{System.system_time(:nanosecond)}.json")
)

# A marker executable on the VM's real PATH and on no scoped one:
# `Shuttle.EnvPathMissTest` asserts a scoped PATH that omits it never runs it.
# It only prints its name; run once here so macOS assesses it before any test.
marker_dir = Path.join(test_tmp, "real-path-marker")
File.mkdir_p!(marker_dir)
marker = Path.join(marker_dir, "shuttle-real-path-marker")
File.write!(marker, "#!/bin/sh\nprintf shuttle-real-path-marker\n")
File.chmod!(marker, 0o755)
System.put_env("PATH", marker_dir <> ":" <> System.get_env("PATH", ""))
{"shuttle-real-path-marker", 0} = System.cmd(marker, [])

# Per-test scoped env overrides (Shuttle.Env / Shuttle.Test.Env).
Shuttle.Test.Env.start!()

# `@tag :timing` marks the tests whose subject is a wall-clock deadline the
# code under test reads itself, with no injectable clock. Each is arranged so
# load can only hide a regression, not fail a correct implementation, but it
# is still the tier to suspect first on a loaded machine. It runs by default;
# `mix test --only timing` or `--exclude timing` selects it.
exclude = if :os.type() == {:unix, :linux}, do: [:integration], else: [:integration, :linux]

# `@tag :production_boot` marks the production boot gate: production VMs held
# past sixteen real seconds by design, after a production compile whenever
# lib/ has changed. CI (which sets CI) and `make mix-test` run it; a bare
# `mix test` leaves it out unless SHUTTLE_TEST_PRODUCTION_BOOT is set.
exclude =
  if System.get_env("CI") || System.get_env("SHUTTLE_TEST_PRODUCTION_BOOT"),
    do: exclude,
    else: [:production_boot | exclude]

# Every module of the running applications is loaded before the first test.
# Loaded on first call instead, each load queues on the VM's one code server,
# and on a loaded machine the opening tests' requests waited there for 20 s.
for {app, _, _} <- Application.started_applications(),
    do: :code.ensure_modules_loaded(Application.spec(app, :modules))

# A bare `assert_receive` waits this long for its message. It is reached only
# when the message never comes, so it costs a passing test nothing, and it is
# set for a machine whose cores the concurrently running suite already fills.
# `refute_receive` keeps ExUnit's short default: that window is a real wait.
ExUnit.start(exclude: exclude, assert_receive_timeout: 10_000)

# A test that saves stores without its own SHUTTLE_STORES_FILE writes the
# suite-wide registry; remove it with the run.
ExUnit.after_suite(fn _ -> File.rm(stores_file) end)
