defmodule Shuttle.RemoteControl do
  @moduledoc """
  Reconciles this host's Claude Remote Control hosts, one per configured folder,
  in the selected terminal.

  Each folder owns a terminal session named for its path, so the set of running
  hosts is the set of sessions under that prefix: a folder added to the
  configuration starts one, a folder removed stops its session even across a
  daemon restart. The terminal owns each process across daemon restarts. A
  configuration digest identifies the desired launch, and durable launch and exit
  timestamps measure lifetime even when a fresh daemon adopts an exited process.
  Uncertain observations hold that session rather than authorizing another host.
  """
  use GenServer

  alias Shuttle.{Dispatcher, Host, Terminal, TmuxServer, WorkerProcess}
  alias Shuttle.Terminal.Tmux

  @prefix "shuttle-remote-control"
  @format Enum.join(
            [
              "\#{@shuttle_rc_script_sha}",
              "\#{pane_dead}",
              "\#{pane_dead_status}",
              "\#{pane_pid}",
              "\#{session_created}",
              "\#{pane_dead_time}"
            ],
            "|"
          )
  @interval 30_000

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @doc "Every managed host's status, configured folders first in their order."
  def status(server \\ Shuttle.Env.server(__MODULE__)), do: GenServer.call(server, :status)
  def reconcile(server), do: GenServer.call(server, :reconcile, :infinity)

  @doc "The terminal session that serves `dir`."
  def session(dir),
    do:
      @prefix <>
        "-" <> binary_part(Base.encode16(:crypto.hash(:sha256, dir), case: :lower), 0, 12)

  @doc false
  def managed?(name),
    do: name == @prefix or Regex.match?(~r/\Ashuttle-remote-control-[0-9a-f]{12}\z/, name)

  @impl true
  def init(opts) do
    state = %{
      runner: Keyword.get(opts, :runner, Shuttle.Runner.Default),
      terminal_opts: Keyword.take(opts, [:terminal, :state_dir]),
      config: Keyword.get(opts, :config, &Host.remote_control/0),
      clock: Keyword.get(opts, :clock, fn -> System.system_time(:second) end),
      interval: Keyword.get(opts, :interval_ms, @interval),
      timer: nil,
      order: [],
      hosts: %{}
    }

    {:ok, state, {:continue, :reconcile}}
  end

  defp new_host(session) do
    %{
      session: session,
      digest: nil,
      observed: nil,
      failures: 0,
      status: %{
        state: :starting,
        dir: nil,
        args: [],
        pid: nil,
        started_at: nil,
        restarts: 0,
        last_exit: nil,
        next_attempt_at: nil,
        message: nil
      }
    }
  end

  defp snapshot(state),
    do: %{hosts: for(name <- state.order, host = state.hosts[name], do: host.status)}

  @impl true
  def handle_continue(:reconcile, state), do: {:noreply, tick(state) |> schedule()}

  @impl true
  def handle_call(:status, _from, state), do: {:reply, snapshot(state), state}

  def handle_call(:reconcile, _from, state) do
    if state.timer, do: Process.cancel_timer(state.timer)
    state = tick(state) |> schedule()
    {:reply, snapshot(state), state}
  end

  @impl true
  def handle_info(:reconcile, state), do: {:noreply, tick(state) |> schedule()}

  defp schedule(%{interval: :infinity} = state), do: state

  defp schedule(state) do
    now = state.clock.()

    delay =
      for {_, %{status: %{next_attempt_at: %DateTime{} = at}}} <- state.hosts,
          DateTime.to_unix(at) > now,
          reduce: state.interval do
        delay -> min(delay, (DateTime.to_unix(at) - now) * 1_000)
      end

    %{state | timer: Process.send_after(self(), :reconcile, delay)}
  end

  @shared [:runner, :terminal_opts]
  @host_keys [:session, :digest, :observed, :failures, :status]

  defp tick(state) do
    configs =
      case state.config.() do
        {:ok, configs} -> configs
        nil -> []
      end

    desired = Map.new(configs, &{session(&1.dir), &1})
    now = state.clock.()

    names =
      Enum.uniq(
        Enum.map(configs, &session(&1.dir)) ++
          Enum.sort(Enum.uniq(Map.keys(state.hosts) ++ discover(state)))
      )

    # Stop what no folder asks for before starting anything, so a renamed or
    # re-pointed host never overlaps its predecessor in the same folder.
    {starts, stops} = Enum.split_with(names, &Map.has_key?(desired, &1))

    hosts =
      for name <- stops ++ starts, reduce: %{} do
        hosts ->
          host =
            Map.get(state.hosts, name, new_host(name))
            |> Map.merge(Map.take(state, @shared))
            |> tick_host(Map.get(desired, name), now)
            |> Map.take(@host_keys)

          if host.status.state == :disabled, do: hosts, else: Map.put(hosts, name, host)
      end

    %{state | hosts: hosts, order: Enum.filter(names, &Map.has_key?(hosts, &1))}
  end

  # Sessions this daemon may have started under an earlier configuration or
  # lifetime. Discovery failures only delay a removed folder's stop.
  # A Rex host also lists tmux, where an earlier tmux-primary daemon left its hosts.
  defp discover(state) do
    rex? = Shuttle.RetainedTerminal.rex?(state.terminal_opts)
    retained = if rex?, do: Shuttle.RetainedTerminal.names(state.terminal_opts), else: []

    tmux =
      if not rex? or Shuttle.Env.find_executable("tmux") do
        case state.runner.cmd("tmux", ["list-sessions", "-F", "\#{session_name}"],
               stderr_to_stdout: true
             ) do
          {output, 0} -> String.split(output, "\n", trim: true)
          _ -> []
        end
      else
        []
      end

    Enum.filter(retained ++ tmux, &managed?/1)
  end

  defp tick_host(state, desired, now) do
    case observe(state) do
      {:error, message} ->
        state = if desired, do: update(state, dir: desired.dir, args: desired.args), else: state
        update(state, state: :error, message: text(message))

      observation ->
        reconcile_desired(state, desired, observation, now)
    end
  end

  defp reconcile_desired(state, nil, :gone, _now) do
    %{
      update(state,
        state: :disabled,
        dir: nil,
        args: [],
        pid: nil,
        started_at: nil,
        next_attempt_at: nil,
        message: nil
      )
      | digest: nil,
        observed: nil,
        failures: 0
    }
  end

  defp reconcile_desired(state, nil, {:ok, _pane}, now) do
    case stop(state) do
      :ok -> reconcile_desired(state, nil, :gone, now)
      {:error, message} -> update(state, state: :error, message: message)
    end
  end

  defp reconcile_desired(state, config, observation, now) do
    script = script(config)
    digest = digest(config)

    changed = state.digest != nil and state.digest != digest
    state = %{state | digest: digest}
    state = update(state, dir: config.dir, args: config.args)
    state = if changed, do: reset_backoff(state), else: state

    case observation do
      {:ok, %{digest: ^digest, dead: false} = pane} ->
        running(state, pane)

      {:ok, %{digest: ^digest, dead: true} = pane} ->
        state |> record_exit(pane, now) |> maybe_spawn(config, script, now, true)

      {:ok, different} ->
        state = if different.dead, do: record_exit(state, different, now), else: state

        case stop(state) do
          :ok -> reset_backoff(state) |> maybe_spawn(config, script, now, false)
          {:error, message} -> update(state, state: :error, message: message)
        end

      :gone ->
        state =
          if state.observed do
            record_exit(state, %{created: state.observed, ended: nil, exit_status: nil}, now)
          else
            state
          end

        maybe_spawn(state, config, script, now, false)
    end
  end

  defp running(state, pane) do
    %{
      update(state,
        state: :running,
        pid: pane.pid,
        started_at: timestamp(pane.created),
        next_attempt_at: nil,
        message: nil
      )
      | observed: pane.created
    }
  end

  defp record_exit(state, pane, now) do
    # An exited launch remains observable during backoff. Count it only once.
    if state.status.next_attempt_at do
      state
    else
      screen = Map.get(pane, :screen, [])
      # A disappeared session has no death timestamp; a delayed poll must not
      # turn an unobserved short failure into a healthy lifetime.
      lifetime = if pane.ended, do: max(pane.ended - pane.created, 0), else: 0
      failures = if lifetime >= 60, do: 0, else: state.failures
      delay = min(2 * Integer.pow(2, min(failures, 8)), 300)

      %{
        update(state,
          state: :waiting,
          pid: nil,
          last_exit: %{status: pane.exit_status, at: timestamp(pane.ended || now), screen: screen},
          next_attempt_at: timestamp(now + delay),
          message: "Remote Control exited; retrying"
        )
        | failures: failures + 1,
          observed: nil
      }
    end
  end

  defp maybe_spawn(state, config, script, now, dead?) do
    due = state.status.next_attempt_at

    if due && DateTime.to_unix(due) > now do
      update(state, state: :waiting)
    else
      with :ok <- if(dead?, do: stop(state), else: :ok),
           :ok <- prepare_terminal(state),
           :ok <- spawn_host(state, config, script) do
        # The next observation supplies the pane pid and actual creation time.
        %{
          update(state,
            state: :starting,
            pid: nil,
            started_at: timestamp(now),
            restarts: state.status.restarts + 1,
            next_attempt_at: nil,
            message: nil
          )
          | observed: now
        }
      else
        {:error, reason} ->
          message = if is_binary(reason), do: reason, else: inspect(reason)
          # A failed/timeout launch can have created a session. The next tick
          # observes it before considering any retry.
          state =
            record_exit(
              update(state, next_attempt_at: nil),
              %{created: now, ended: now, exit_status: nil},
              now
            )

          update(state, state: :error, message: message)
      end
    end
  end

  defp reset_backoff(state),
    do: %{update(state, next_attempt_at: nil) | failures: 0, observed: nil}

  # TmuxServer permits uncertainty for worker dispatch. This reconciler only
  # launches after definite observations, including the server preflight.
  defp confirm_server(runner) do
    case TmuxServer.presence(runner) do
      :unknown -> {:error, "Remote Control tmux server is uncertain; holding"}
      _present_or_absent -> :ok
    end
  end

  defp prepare_terminal(state) do
    if Shuttle.RetainedTerminal.rex?(state.terminal_opts) do
      :ok
    else
      with :ok <- TmuxServer.ensure_available(state.runner), do: confirm_server(state.runner)
    end
  end

  defp stop(state) do
    result =
      if Shuttle.RetainedTerminal.rex?(state.terminal_opts),
        do: Shuttle.RetainedTerminal.stop(state.session, state.runner, state.terminal_opts),
        else: stop_tmux(state)

    case result do
      :ok -> :ok
      {:error, reason} -> {:error, text(reason)}
    end
  end

  defp text(message) when is_binary(message), do: message
  defp text(message), do: inspect(message)

  defp stop_tmux(state) do
    case Terminal.stop(state.runner, state.session, backends: [Tmux]) do
      {_, 0} -> :ok
      {output, _} -> {:error, "Cannot stop Remote Control: #{output}"}
    end
  end

  defp observe(state) do
    if Shuttle.RetainedTerminal.rex?(state.terminal_opts) do
      with :ok <- retire_tmux_host(state.runner, state.session) do
        case Shuttle.RetainedTerminal.observe(state.session, state.runner, state.terminal_opts) do
          {:ok, pane} -> {:ok, Map.put(pane, :digest, pane.metadata["digest"])}
          other -> other
        end
      end
    else
      observe_tmux(state.runner, state.session)
    end
  end

  defp retire_tmux_host(runner, session) do
    if Shuttle.Env.find_executable("tmux") do
      case Tmux.probe(runner, session) do
        :absent ->
          :ok

        :present ->
          case Tmux.close(runner, session) do
            result when result in [:ok, :absent] ->
              :ok

            {:error, reason} ->
              {:error, "Cannot retire Remote Control tmux session: #{inspect(reason)}"}
          end

        :unknown ->
          {:error, "Remote Control tmux session is uncertain; holding"}
      end
    else
      :ok
    end
  end

  defp observe_tmux(runner, session) do
    case Terminal.status(runner, session, backends: [Tmux]) do
      :gone -> :gone
      :unknown -> {:error, "Remote Control tmux session is uncertain; holding"}
      :alive -> pane(runner, target(session))
    end
  end

  defp target(session), do: "=" <> session <> ":"

  defp pane(runner, target) do
    case runner.cmd("tmux", ["display-message", "-p", "-t", target, @format],
           stderr_to_stdout: true
         ) do
      {output, 0} ->
        with {:ok, pane} <- parse_pane(String.trim_trailing(output, "\n")) do
          if pane.dead do
            with {:ok, screen} <- capture(runner, target),
                 do: {:ok, Map.put(pane, :screen, screen)}
          else
            {:ok, pane}
          end
        end

      {output, _} ->
        {:error, "Cannot inspect Remote Control pane: #{output}"}
    end
  end

  defp parse_pane(output) do
    with [digest, dead, status, pid, created, ended] <- String.split(output, "|"),
         true <- dead in ["0", "1"],
         {pid, ""} <- Integer.parse(pid),
         {created, ""} <- Integer.parse(created),
         {:ok, ended} <- optional_integer(ended),
         {:ok, status} <- optional_integer(status),
         true <- dead == "0" or is_integer(ended) do
      {:ok,
       %{
         digest: digest,
         dead: dead == "1",
         pid: pid,
         created: created,
         ended: ended,
         exit_status: status
       }}
    else
      _ -> {:error, "Cannot parse Remote Control pane metadata #{inspect(output)}; holding"}
    end
  end

  defp optional_integer(""), do: {:ok, nil}

  defp optional_integer(value) do
    case Integer.parse(value) do
      {n, ""} -> {:ok, n}
      _ -> :error
    end
  end

  defp capture(runner, target) do
    case runner.cmd("tmux", ["capture-pane", "-p", "-t", target, "-S", "-100"],
           stderr_to_stdout: true
         ) do
      {screen, 0} ->
        {:ok,
         screen |> String.split("\n") |> Enum.reject(&(String.trim(&1) == "")) |> Enum.take(-20)}

      {output, _} ->
        {:error, "Cannot capture Remote Control screen: #{String.trim(output)}; holding"}
    end
  end

  defp spawn_host(state, config, script) do
    if Shuttle.RetainedTerminal.rex?(state.terminal_opts) do
      path = WorkerProcess.script_path(state.session)

      with :ok <- Shuttle.FS.write_private(path, script, 0o700) do
        Shuttle.RetainedTerminal.start(
          state.session,
          config.dir,
          ["bash", "-l", path],
          %{"digest" => state.digest},
          state.runner,
          state.terminal_opts
        )
      end
    else
      spawn_tmux(state, config, script)
    end
  end

  defp spawn_tmux(state, config, script) do
    path = WorkerProcess.script_path(state.session)
    target = target(state.session)

    with :ok <- Shuttle.FS.write_private(path, script, 0o700) do
      # An empty pane cannot race to exit before remain-on-exit and the digest
      # are set. Only respawn-pane starts the login shell / host command.
      args = [
        "new-session",
        "-d",
        "-s",
        state.session,
        "-c",
        config.dir,
        "",
        ";",
        "set-option",
        "-w",
        "-t",
        target,
        "remain-on-exit",
        "on",
        ";",
        "set-option",
        "-t",
        target,
        "@shuttle_rc_script_sha",
        state.digest,
        ";",
        "respawn-pane",
        "-k",
        "-t",
        target,
        "-c",
        config.dir,
        "bash",
        "-l",
        path
      ]

      case state.runner.cmd("tmux", args, stderr_to_stdout: true) do
        {_, 0} -> :ok
        {output, _} -> {:error, "Cannot start Remote Control: #{output}"}
      end
    else
      {:error, reason} -> {:error, "Cannot write Remote Control script: #{inspect(reason)}"}
    end
  end

  @doc false
  # The digest names the configuration, not the script text, so a daemon
  # upgrade that rewrites the script template adopts the running host.
  def digest(%{dir: dir, args: args}),
    do: :crypto.hash(:sha256, Jason.encode!([dir, args])) |> Base.encode16(case: :lower)

  @doc false
  def script(%{dir: dir, args: args}) do
    """
    #!/bin/bash
    trap 'rm -f "$0"' EXIT
    #{Dispatcher.erts_scrub_block()}
    cd #{shell_quote(dir)} || exit $?
    command claude remote-control #{Enum.map_join(args, " ", &shell_quote/1)}
    exit $?
    """
  end

  defp shell_quote(value), do: "'" <> String.replace(value, "'", "'\\''") <> "'"
  defp timestamp(seconds), do: DateTime.from_unix!(seconds)
  defp update(state, fields), do: %{state | status: Map.merge(state.status, Map.new(fields))}
end
