import Config

config :shuttle,
  # Shuttle.Env consults per-test scoped overrides (Shuttle.Test.Env), so
  # tests inject process-global config instead of mutating it.
  scoped_env: true,
  start_poller: false,
  # A reading would spend the developer's real credentials.
  start_quota: false,
  start_remote_control: false,
  start_rex_view: false,
  # Only scoped indexer tests may scan synthetic transcripts.
  start_transcript_indexer: false,
  # Store sync tests start Shuttle.StoreSync explicitly against temp git repos.
  start_store_sync: false,
  # Pulling posts would reach the shared stores' real Git remotes.
  start_person_posts: false,
  # Tests boot pollers constantly; quarantining every one would park the very
  # dispatches the suite asserts on. Quarantine tests pass `boot_quarantine:
  # true` to Poller.start_link explicitly.
  boot_quarantine: false,
  # The Rex endpoint's loopback probe would reach whatever the developer's
  # machine runs on :7297; tests that want it inject their own.
  rex_listener_probe: {Shuttle.RexEndpoint, :no_listener},
  # Same discipline: the event stream is started explicitly by the tests that
  # exercise it, against a tmp fixture rather than the developer's stream.
  start_event_stream: false,
  start_interrupt_watcher: false,
  # Left off in the suite so no test run can copytruncate the developer's real
  # ~/Library/Logs/shuttle.log. log_rotator_test starts its own against tmp_dir.
  start_log_rotator: false,
  # Discovery would read this machine's real tailnet; the suite drives
  # Shuttle.TailnetPeers with injected status and probes instead.
  start_tailnet_peers: false,
  start_tailnet_dial: false,
  start_voice_transcript_relay: false,
  start_voice: false,
  start_remote_registry: false,
  start_forward_hold: false,
  start_crossing_outbox: false,
  start_remote_fiber_registry: false,
  start_remote_temporal_registry: false,
  remotes: [],
  # The same shield one level down: `false` means "explicitly no proxy", so no
  # test can pick up the developer's real fleet proxy and try to CONNECT
  # through it.
  https_proxy: false,
  # And the same for the userspace tailscaled socket under $HOME: no test may
  # dial through the developer's real LocalAPI by default.
  tailscale_home: false,
  tailnet_dial_test_cacerts_enabled: true,
  # Process scans go through each test's runner (`ps`), never the host's /proc.
  proc_scan: false,
  # A pasted message is submitted at once, not after the 400 ms a live TUI
  # needs to take a paste; no test terminal is a live TUI.
  paste_submit_delay_ms: 0

# Test daemon identity. Application start freezes SHUTTLE_HOST when it is set
# and asks `shuttle host --json` otherwise, so pinning it keeps the suite
# independent of the operator's host config and stable across machines. Nothing is pinned at
# the Application config layer, where a value would ride into any artifact
# built with MIX_ENV=test. Tests that exercise host-pin matching pass explicit
# `own_host_id:` opts to `Poller.start_link`.
System.put_env("SHUTTLE_HOST", "test-host")

# Fence the test run away from the developer's real ~/.shuttle/host. Shuttle's
# hostname tier seeds that file, and the identity tests clear SHUTTLE_HOST —
# so without a pinned path, a Shuttle process from any concurrent test could
# rewrite this machine's canonical identity. This only has to be somewhere
# harmless.
System.put_env(
  "SHUTTLE_HOST_FILE",
  Path.join(System.tmp_dir!(), "shuttle-test-host-#{System.unique_integer([:positive])}")
)

config :shuttle, ShuttleWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  secret_key_base: "testsecretkeybasetestsecretkeybasetestsecretkeybasetestsecretkeybase",
  server: false

# Keep the developer's ~/.config/shuttle/host.json and SHUTTLE_LISTEN out of the
# suite: an absent file is a single-user host, so the test endpoint resolves
# to tcp://127.0.0.1:4002 on every machine. Host tests point SHUTTLE_HOST_CONFIG_FILE at
# their own files.
System.put_env(
  "SHUTTLE_HOST_CONFIG_FILE",
  Path.join(
    System.tmp_dir!(),
    "shuttle-test-host-json-#{System.unique_integer([:positive])}.json"
  )
)

System.delete_env("SHUTTLE_LISTEN")
