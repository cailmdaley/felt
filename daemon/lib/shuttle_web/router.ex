defmodule ShuttleWeb.Router do
  @moduledoc """
  Router for the Shuttle Phoenix surface.

  Agent-API REST endpoints for worker coordination.
  """

  use Phoenix.Router

  pipeline :api do
    plug(:accepts, ["json"])
  end

  scope "/api/v1", ShuttleWeb do
    pipe_through(:api)

    get("/debug/profile", ProfileController, :show)
    post("/dispatch", DispatchController, :create)
    # Write-and-claim: register an externally-spawned live tmux session as a
    # fiber's running worker (capture sessions claim themselves here).
    post("/claim", ClaimController, :create)
    post("/migrate", MigrateController, :create)
    # Spawn-without-constitution: launch a capture session from a free-text
    # prompt; the session files the fiber and claims itself.
    post("/capture", CaptureController, :create)
    get("/voice", VoiceController, :show)
    get("/voice/transcript", VoiceController, :transcript)
    post("/voice", VoiceController, :update)
    post("/voice/target", VoiceController, :target)
    post("/voice/watch", VoiceController, :watch)
    post("/voice/toggle", VoiceController, :toggle)
    post("/voice/discard", VoiceController, :discard)
    post("/voice/recover", VoiceController, :recover)
    # The spoken outbox plays on the host with a speaker: an addressed
    # recorder, else this host, else the first remote that can speak.
    get("/speak", SpeakController, :show)
    get("/speak/voices", SpeakController, :voices)
    post("/speak", SpeakController, :create)
    # The unified kanban write-plane: one call hides resolve + invoke +
    # owner-routing (local invoke, or forward to the owning remote daemon's
    # own /transition).
    post("/transition", TransitionController, :create)
    # Hard-kill a fiber's live worker (owner-routed). The kanban fires this when
    # a running card is dragged off the in-flight column; the column write follows.
    post("/kill", KillController, :create)
    # Live worker terminals, fiberless ones included (owner-routed), for `shuttle ps --host`.
    get("/terminals", TerminalsController, :index)
    # Open a worker or resumed session on the board's display. Remote Rex
    # workers are selected by their owner through the reveal route.
    post("/attach", AttachController, :create)
    # Move Rex (macOS or iOS) to a fiber's live worker (owner-routed); a page's one verb.
    post("/go", GoController, :create)
    # The same place as a rex:// link, for a device whose Rex is not attached (owner-routed).
    post("/go/link", GoController, :link)
    # Rex iOS page-holder pane swipe/tap notification (local host only).
    post("/rex/page-focus", RexPageFocusController, :create)
    # Fleet-wide items and focused-thread lifecycle actions for Rex's native palette.
    get("/palette", PaletteController, :show)
    # What waits on the human, what runs and what just ended, for Rex's Now list.
    get("/now", NowController, :show)
    # Compact four-line fleet pulse: hosts, workers, attention signal, and cached fuel.
    get("/pulse", PulseController, :show)
    # Reversible structured human decisions (persisted in events.jsonl, optional delivery).
    post("/decide", DecideController, :create)
    # On-demand cross-family hostile cold-read (owner-routed).
    post("/skeptic", SkepticController, :create)
    # A global page in Rex reports the thread its lifecycle keys act on.
    post("/palette/focus", PaletteController, :focus)
    get("/map/terrain", MapTerrainController, :show)
    get("/map/names", MapTerrainController, :names)
    get("/map/findings", MapTerrainController, :findings)
    get("/map/citers", MapTerrainController, :citers)
    get("/map/steps", StepsController, :map)
    post("/terminal/reveal", AttachController, :reveal)
    # Start (or find) the tmux session resuming a past harness session on THIS
    # host — the leg /attach forwards to the host that ran it.
    post("/sessions/resume", SessionResumeController, :create)
    post("/sessions/input", SessionInputController, :create)
    post("/sessions/receiver", SessionInputController, :receiver)
    post("/sessions/prepare-terminal", TerminalController, :create)
    # Put a message in front of a fiber's worker (owner-routed): message a live
    # session, else resume or dispatch it with the message as From User.
    post("/deliver", DeliverController, :create)
    post("/inbox", InboxController, :create)
    post("/thread-signals/current", ThreadSignalsController, :create)
    get("/peers", MessagingController, :peers)
    post("/messages", MessagingController, :create)
    post("/messages/files", MessagingController, :create_files)
    # A post or message to another person: out through this fleet's doorway
    # to their daemon, and in from it. `arrive` is a trusted person's route
    # (`ShuttleWeb.TrustPlug`).
    post("/crossing", CrossingController, :create)
    post("/crossing/arrive", CrossingController, :arrive)
    get("/state", StateController, :show)
    get("/state/composite", StateController, :composite)
    get("/fibers", FiberDocumentsController, :index)
    # Must precede the `/fibers/*id` wildcard, else "composite" resolves as a
    # fiber id. The unified cross-host board: local owner feed + cached remote
    # feeds, concatenated with reconciled per-host liveness.
    get("/fibers/composite", FiberDocumentsController, :composite)
    get("/fibers/*id", FiberDocumentsController, :show)
    # `POST /fibers/<id>/change`: bake the constitution's change into the
    # owner's cache (owner-routed). A glob only ends a route, so the
    # controller takes the trailing `change` segment off the id.
    post("/fibers/*id", FiberChangeController, :create)
    # `GET /changes/<id>`: the PRs a constitution follows, read from GitHub
    # on its owner without baking.
    get("/changes/*id", FiberChangeController, :index)
    # A constitution's threads, for `shuttle threads`.
    get("/threads/*id", ThreadsController, :show)
    post("/lifecycle", LifecycleController, :create)
    post("/rehome", RehomeController, :create)
    post("/project-dir/resolve", ProjectDirController, :resolve)
    post("/felt-edit", FeltEditController, :create)
    post("/felt-nest", FeltNestController, :create)
    # Unified fiber + transcript search (`shuttle find`), stable Core route.
    get("/find", FindController, :show)
    # Body search across the record, for the board's Find bar. The board
    # matches names and ids client-side off the feed it already holds; only the
    # BODY of every constitution needs the daemon, which is what this shells
    # `felt ls --body --has-field shuttle -s all` for. Local stores only.
    get("/search", SearchController, :show)
    # Full-text search over every transcript on this host; shells
    # `shuttle transcript search --json`. Local host only.
    get("/transcripts/search", TranscriptSearchController, :show)
    get("/agents", AgentsController, :show)
    get("/roles", RolesController, :index)
    # One agent's default-effort override, owner-routed; shells `shuttle
    # agents effort`, which stays the only writer of that grammar.
    post("/agents/effort", AgentsController, :effort)
    get("/version", VersionController, :show)
    # Who the daemon takes the caller to be; the one route open to trusted
    # people as well as the owner (`ShuttleWeb.TrustPlug`).
    get("/whoami", WhoamiController, :show)
    # The OpenAPI document for the stable routes, the ones a second UI builds on.
    get("/contract", ContractController, :show)
    get("/remote_control", RemoteControlController, :show)
    post("/fiber/create", FiberController, :create)
    post("/document-changed", DocumentChangedController, :create)
    # Cheap owner-routed file metadata for the board's live readers. The UI can
    # detect a changed or newly-created embed without downloading the artifact.
    get("/file-info", FileController, :info)
    # A page's first screen in drawing operations, for a phone's widget.
    get("/drawing", DrawingController, :show)
    get("/felt-stores", FeltStoresController, :show)
    post("/felt-stores", FeltStoresController, :create)
    # The operator files as text, owner-routed: the settings page reads and
    # rewrites `stores/projects/agents/remotes.json` on whichever host owns
    # them. Reads are owner-routed too — a config file describes the daemon
    # that reads it, and only that daemon can see its own `~/.config/shuttle/`.
    get("/config", ConfigController, :index)
    get("/config/:id", ConfigController, :show)
    post("/config/:id", ConfigController, :create)
    # The fleet as rows: the normalized file joined to live reachability and
    # each remote's build. Its write verb shells the Go CLI, which stays
    # the fleet file's only writer.
    get("/fleet", FleetController, :show)
    post("/fleet/remotes", FleetController, :upsert)
    # Register a directory as a picker-project on the host that owns it,
    # initializing its `.felt/` when it isn't a store yet. Owner-routed, since
    # only the owning daemon sees its own filesystem.
    post("/projects", ProjectsController, :create)
    # Native half of "+ Add project…": raises the owning host's own folder
    # dialog (Finder/zenity/kdialog) and answers with the chosen path. Blocks
    # for as long as the human takes. Only ever called for the LOCAL host — on
    # a remote (or a host with no dialog) the UI asks for the absolute path
    # instead and posts it straight to /projects.
    post("/choose-folder", ChooseFolderController, :create)
    # Pure-manual release of the boot quarantine: a restarted daemon parks
    # fresh autonomous launches (restart is not dispatch authority) until a
    # human posts here; dirty-death resumes were never withheld.
    post("/quarantine/release", QuarantineController, :create)
    # Manually restarts recovery for a tripped, degraded or unreachable remote.
    post("/remotes/:name/reset", RemoteController, :reset)
    # The sent-files trail for a fiber (owner-routed): the artifacts a worker
    # pushed with SendUserFile on the card, read from the owning host's
    # events.jsonl hook stream. JSON-native, so it lives in the :api pipeline
    # (unlike /file, which serves raw bytes).
    post("/channels/dismiss", ChannelsController, :dismiss)
    post("/channels/pin", ChannelsController, :pin)
    post("/channels/order", ChannelsController, :order)
    get("/channels/dismissed", ChannelsController, :dismissed)
    get("/board/family", BoardController, :family)
    # Search and filter board posts across the fleet's retained board window.
    get("/board/posts", BoardController, :posts)
    # Each thread's launches and commits over the board's reach, fleet-wide.
    get("/board/marks", BoardController, :marks)
    # The installed board's minute-by-minute account of what it holds.
    post("/board/holdings", BoardController, :holdings)
    get("/board", BoardController, :show)
    post("/board/open", VoiceController, :open)
    get("/sent-files", SentFilesController, :show)
    # The global sent-files feed, HOST-scoped like /commits (not owner-routed):
    # every fiber's SendUserFile sends recorded on this host's events.jsonl, no
    # uid filter — the composite counterpart fans in each remote's feed
    # (Shuttle.RemoteTemporalRegistry) the same way /commits/composite does.
    get("/sent-files/all/composite", SentFilesController, :composite_all)
    get("/sent-files/all", SentFilesController, :show_all)
    # The cross-host counterparts: each fans this host's live read together with
    # each remote's feed as Shuttle.RemoteTemporalRegistry holds it — fetched on
    # demand, behind a freshness gate — and reports per-origin freshness in the
    # same `origins` block the kanban composite serves. A disconnected remote's
    # history stays on screen, marked stale.
    get("/sessions/composite", SessionsController, :composite)
    # The structural fiber↔session pairing this host recorded at dispatch /
    # claim / resume. Host-scoped.
    get("/sessions", SessionsController, :show)
    # Every session on one host with transcript activity since a time, live or
    # ended; shells `shuttle sessions --since --local --json` on the host named
    # by `host=`, forwarding to that daemon when it is a remote.
    get("/sessions/recent", RecentSessionsController, :show)
    # What the host that ran ledgered sessions knows of them — transcript present,
    # harness, a bridged Claude session's claude.ai URL — for the card's History.
    get("/sessions/links", SessionLinksController, :show)
    # Join rung 0 for commit narration: the commit↔session pairing the hook
    # recorded at commit time (~/.shuttle/commits.jsonl), the sole source for
    # the commit strip. Host-scoped like /sessions.
    get("/commits/composite", CommitsController, :composite)
    get("/commits", CommitsController, :show)
    # Where agents went from note to note on this host (~/.shuttle/visits.jsonl).
    # `/map/steps` is the fleet's, from one place of the map outward.
    get("/steps", StepsController, :show)
    # Native transcript provenance: JSON receipt, with host routing selected
    # from the session ledger or an explicit `host` query parameter.
    get("/transcript", TranscriptController, :show)
    # The session's latest context and cache facts, read from the native tail.
    get("/transcript/usage", TranscriptController, :usage)
    # Live Antigravity native /swarm state (plan, roster, board posts), owner-routed.
    get("/swarm", SwarmController, :show)
  end

  # File/asset bytes by absolute path (owner-routed). Unlocks `:::{embed}` +
  # relative images in the fiber panel and lets a remote-owned fiber's assets
  # render — only the owning daemon can read its own host's filesystem.
  #
  # Deliberately OUTSIDE the `:api` pipeline: this route returns arbitrary
  # content types (image/PDF/…), so the json `:accepts` plug would 406 a strict
  # `Accept: application/pdf` (a fetch() for an embedded artifact) before the
  # controller runs. The controller sets the response content-type itself and
  # renders its error bodies as JSON directly, so it needs no format negotiation.
  scope "/api/v1", ShuttleWeb do
    # Sandboxed reports resolve sibling resources under this owner/path prefix.
    # Raw asset bytes bypass JSON negotiation; this adds no CORS access for
    # opaque (`null`) origins.
    get("/file-assets/:origin/*path", FileController, :asset)
    get("/file", FileController, :show)
    # Exact native JSONL bytes. Kept outside the JSON pipeline like `/file` so
    # arbitrary harness bytes are relayed without content negotiation.
    get("/transcript/raw", TranscriptController, :raw)
    # SSE is not subject to JSON content negotiation.
    get("/voice/events", VoiceController, :events)
    # The phone page's microphone, relayed into the live voice recorder's
    # hark socket. A WebSocket upgrade negotiates no JSON, so it stays outside
    # `:api` like the byte routes above.
    get("/voice/audio", PhoneAudioController, :upgrade)
    # A deploy run's files, launch script and output are raw bytes, and the
    # caller is bin/shuttle-deploy, not a browser negotiating JSON.
    post("/deploy/runs", DeployRunController, :create)
    put("/deploy/runs/:id/files/:name", DeployRunController, :put_file)
    post("/deploy/runs/:id/start", DeployRunController, :start)
    get("/deploy/runs/:id/output", DeployRunController, :output)
    post("/deploy/runs/:id/cancel", DeployRunController, :cancel)
    delete("/deploy/runs/:id", DeployRunController, :delete)
  end

  # The served frontend's documents. Static assets are served by `Plug.Static`
  # in the endpoint (it skips `/`); this serves `index.html` so the daemon hosts
  # the board itself — one `shuttle` process, API + UI — and `pages.html` at each
  # page's one-segment path, so the bundle's relative asset base holds.
  scope "/", ShuttleWeb do
    get("/", SpaController, :index)
    get("/thread", SpaController, :pages)
    get("/desk", SpaController, :pages)
    get("/map", SpaController, :pages)
    get("/channels", SpaController, :pages)
    get("/decide", SpaController, :pages)
  end
end
