defmodule Shuttle.Voice.TranscriptRelay do
  @moduledoc "Durable live-voice ingestion, routing and at-most-once delivery."
  use Supervisor

  def start_link(opts \\ []) do
    server = Keyword.get(opts, :name, __MODULE__)
    Supervisor.start_link(__MODULE__, opts, name: Module.concat(server, Supervisor))
  end

  def start(row, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(Module.concat(server, Coordinator), {:start, row})
  catch
    :exit, reason -> {:error, reason}
  end

  def targets_changed do
    GenServer.cast(Module.concat(__MODULE__, Coordinator), :targets_changed)
  end

  def status(launch, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    timeout = Keyword.get(opts, :timeout, 5_000)

    case GenServer.call(Module.concat(server, Coordinator), {:status, launch}, timeout) do
      {:worker, pid} -> GenServer.call(pid, :status, timeout)
      {:status, status} -> status
    end
  catch
    :exit, {:timeout, _} -> :timeout
    :exit, _ -> %{pending: nil, pending_words: 0, last: nil, error: "relay unavailable"}
  end

  @doc """
  Drops the words `launch`'s relay holds but has not sent, returning how many.
  Batches already in the outbox still go; the transcript on disk keeps every
  word. In live voice the utterance in progress is dropped too: rows that began
  before the discard never enter a buffer.
  """
  def discard(launch, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)

    case GenServer.call(Module.concat(server, Coordinator), {:status, launch}) do
      {:worker, pid} -> GenServer.call(pid, :discard)
      {:status, _} -> {:ok, 0}
    end
  catch
    :exit, reason -> {:error, reason}
  end

  @impl true
  def init(opts) do
    server = Keyword.get(opts, :name, __MODULE__)

    children = [
      {DynamicSupervisor, strategy: :one_for_one, name: Module.concat(server, DynamicSupervisor)},
      {Shuttle.Voice.TranscriptRelay.Coordinator,
       Keyword.merge(opts,
         name: Module.concat(server, Coordinator),
         directory:
           Keyword.get(
             opts,
             :directory,
             Path.join(Shuttle.data_dir(), "voice-transcript-relays")
           ),
         dynamic: Module.concat(server, DynamicSupervisor)
       )}
    ]

    Supervisor.init(children, strategy: :one_for_all)
  end
end

