defmodule Shuttle.Terminal.RexPageFocus do
  @moduledoc """
  Handles Rex iOS focus/tap notifications from `page-holder.sh` panes
  (`POST /api/v1/rex/page-focus`).

  Strict invariants:
  - Only opens loopback URLs (`http://localhost:<port>/...` or `http://127.0.0.1:<port>/...`),
    so Rex iOS always opens its built-in in-app browser and never kicks out to external Safari.
  - Only acts when the pane block's current `owner` in Rex is a connected `platform == "ios"`
    app client, keeping macOS RexWeb completely untouched.
  - For worker split panes (`[chat | page]`), fires `pane.focus.left` and `client.url.open`
    concurrently so dismissing the in-app browser sheet (`✓`) drops the user cleanly back
    into Chat with no loop.
  - For single-pane global/view tabs (`Desk`, `Fleet Map`, `Channels`, or view-only places),
    tracks `single_open[client_id]` so the Focus-In arriving right after `✓` dismissal is
    suppressed once (no loop), while explicit taps (`trigger: "tap"`) always open and
    switching sessions re-arms auto-open.
  - A link handed out to a page (`Shuttle.Go.link/2`) is a wish to see it: `expect/2` has
    the next focus or tap there open it even where its reader last dismissed it, and open
    another of this daemon's pages in its place when the link was for that one.
  """
  use Agent

  alias Shuttle.Rex
  alias Shuttle.Terminal.{RexBindings, RexPages}

  @focus_debounce_ms 1_500
  @tap_debounce_ms 800
  # How long after a link was handed out its page still opens by itself.
  @expected_ms 120_000

  def start_link(_opts \\ []), do: Agent.start_link(&nothing_open/0, name: __MODULE__)

  @doc false
  def nothing_open, do: %{recent: %{}, single_open: %{}, expected: nil}

  @doc "Clear suppressed single-pane dismiss state after iOS navigates elsewhere (e.g. Go)."
  def clear_single_open do
    Agent.update(server(), &%{&1 | single_open: %{}})
  catch
    :exit, _ -> :ok
  end

  @doc """
  Someone is on their way to the page in `block_id` by a link: the next focus or
  tap there opens it, or `url` in its place.
  """
  @spec expect(String.t() | nil, String.t() | nil, keyword()) :: :ok
  def expect(block_id, url \\ nil, opts \\ [])
  def expect(nil, _url, _opts), do: :ok

  def expect(block_id, url, opts) do
    url =
      case normalize_loopback(url) do
        {:ok, url} -> url
        {:skip, _} -> nil
      end

    await(%{block_id: block_id, url: url, until: now_ms(opts) + @expected_ms})
  end

  defp await(expected) do
    Agent.update(server(), &%{&1 | expected: expected})
  catch
    :exit, _ -> :ok
  end

  @doc "Process a focus or tap event from a Rex page-holder pane."
  @spec handle(module(), String.t(), String.t(), String.t(), keyword()) ::
          {:ok, map()} | {:error, term()}
  def handle(runner, block_id, url, trigger \\ "focus", opts \\ []) do
    now_ms = now_ms(opts)
    trigger = if trigger == "tap", do: "tap", else: "focus"

    with {:ok, direct_url} <- normalize_loopback(url),
         {:ok, kind, sid} <- locate_page_block(block_id),
         {:ok, owner} <- ios_block_owner(runner, sid, block_id) do
      expected = expected(owner, block_id, kind, now_ms)
      direct_url = (expected && expected.url) || direct_url

      case if(expected, do: :open, else: decide(owner, block_id, kind, trigger, now_ms)) do
        {:skip, reason} ->
          {:ok, %{opened: false, reason: reason}}

        :open ->
          case open_in_ios(runner, owner, direct_url, kind) do
            :ok ->
              {:ok, %{opened: true, bounced: kind == :split, client_id: owner, url: direct_url}}

            {:error, _} = error ->
              rollback_open(owner, block_id)
              if expected, do: await(expected)
              error
          end
      end
    else
      {:skip, reason} -> {:ok, %{opened: false, reason: reason}}
      {:error, _} = error -> error
    end
  end

  @doc false
  def normalize_loopback(url) when is_binary(url) do
    case URI.parse(url) do
      %URI{scheme: "http", host: host, port: port} = uri
      when host in ["localhost", "127.0.0.1"] and is_integer(port) and port > 0 ->
        {:ok, URI.to_string(%{uri | host: "127.0.0.1"})}

      _ ->
        {:skip, "non_loopback"}
    end
  end

  def normalize_loopback(_), do: {:skip, "non_loopback"}

  defp locate_page_block(block_id) do
    case RexBindings.read() do
      {:ok, doc} ->
        cond do
          sid = binding_session(doc["bindings"], block_id) ->
            {:ok, :split, sid}

          sid = place_session(doc["places"], block_id) ->
            {:ok, :single, sid}

          sid = place_session(doc["views"], block_id) ->
            {:ok, :single, sid}

          sid = surface_session(doc, block_id) ->
            {:ok, :single, sid}

          true ->
            {:skip, "unknown_block"}
        end

      {:error, _} = error ->
        error
    end
  end

  defp binding_session(bindings, block_id) when is_map(bindings) do
    Enum.find_value(bindings, fn
      {_, %{"page_block_id" => ^block_id, "session_id" => sid}} when is_binary(sid) -> sid
      _ -> nil
    end)
  end

  defp binding_session(_, _), do: nil

  defp place_session(places, block_id) when is_map(places) do
    Enum.find_value(places, fn
      {_, %{"page_block_id" => ^block_id, "session_id" => sid}} when is_binary(sid) -> sid
      _ -> nil
    end)
  end

  defp place_session(_, _), do: nil

  defp surface_session(doc, block_id) when is_map(doc) do
    Enum.find_value(RexPages.surface_kinds(), fn kind ->
      case doc[Atom.to_string(kind)] do
        %{"page_block_id" => ^block_id, "session_id" => sid} when is_binary(sid) -> sid
        _ -> nil
      end
    end)
  end

  # The page on the phone waits for this, so Rex gets both questions at once.
  defp ios_block_owner(runner, sid, block_id) do
    asked = Task.async(fn -> Rex.blocks(runner, sid) end)
    owner = with {:ok, ios_ids} <- connected_ios(runner), do: owner(asked, block_id, ios_ids)
    Task.ignore(asked)
    owner
  end

  defp connected_ios(runner) do
    with {:ok, clients} <- Rex.clients(runner) do
      ids =
        for %{"client_id" => cid, "info" => %{"kind" => "app", "platform" => "ios"}} = c <-
              clients,
            Map.get(c, "connection_state", "connected") == "connected",
            do: cid

      if ids == [], do: {:skip, "no_ios_client"}, else: {:ok, ids}
    end
  end

  defp owner(asked, block_id, ios_ids) do
    case Task.await(asked, :infinity) do
      {:ok, blocks} ->
        owner = Enum.find_value(blocks, &(&1["block_id"] == block_id && &1["owner"]))
        if owner in ios_ids, do: {:ok, owner}, else: {:skip, "not_ios_owner"}

      {:error, :not_found} ->
        {:skip, "unknown_block"}

      {:error, _} = error ->
        error
    end
  end

  defp now_ms(opts),
    do: Keyword.get_lazy(opts, :now_ms, fn -> System.monotonic_time(:millisecond) end)

  # The link that brings `owner` to this page, taken once, or nil.
  defp expected(owner, block_id, kind, now_ms) do
    Agent.get_and_update(server(), fn
      %{expected: %{block_id: ^block_id, until: until} = expected} = state when now_ms <= until ->
        {expected, %{opened(state, owner, block_id, kind, now_ms) | expected: nil}}

      state ->
        {nil, state}
    end)
  catch
    :exit, _ -> nil
  end

  defp decide(owner, block_id, kind, trigger, now_ms) do
    debounce_ms = if trigger == "tap", do: @tap_debounce_ms, else: @focus_debounce_ms

    Agent.get_and_update(server(), fn state ->
      last = Map.get(state.recent, {owner, block_id})

      cond do
        kind == :single and trigger == "focus" and Map.get(state.single_open, owner) == block_id ->
          next_single = Map.delete(state.single_open, owner)
          {{:skip, "dismiss_suppressed"}, %{state | single_open: next_single}}

        is_integer(last) and now_ms - last < debounce_ms ->
          {{:skip, "debounced"}, state}

        true ->
          {:open, opened(state, owner, block_id, kind, now_ms)}
      end
    end)
  catch
    :exit, _ -> :open
  end

  defp opened(state, owner, block_id, kind, now_ms) do
    single_open =
      if kind == :single,
        do: Map.put(state.single_open, owner, block_id),
        else: Map.delete(state.single_open, owner)

    %{state | recent: Map.put(state.recent, {owner, block_id}, now_ms), single_open: single_open}
  end

  defp rollback_open(owner, block_id) do
    Agent.update(server(), fn state ->
      %{
        state
        | recent: Map.delete(state.recent, {owner, block_id}),
          single_open:
            if(Map.get(state.single_open, owner) == block_id,
              do: Map.delete(state.single_open, owner),
              else: state.single_open
            )
      }
    end)
  catch
    :exit, _ -> :ok
  end

  defp open_in_ios(runner, client_id, direct_url, :split) do
    focus_task = Task.async(fn -> Rex.perform(runner, client_id, "pane.focus.left") end)

    open_task =
      Task.async(fn ->
        Rex.perform(runner, client_id, "client.url.open", %{"url" => direct_url})
      end)

    results = Task.yield_many([focus_task, open_task], 7_500)

    for {task, nil} <- results, do: Task.shutdown(task, :brutal_kill)

    case List.last(results) do
      {_, {:ok, {:ok, _}}} -> :ok
      {_, {:ok, {:error, reason}}} -> {:error, reason}
      {_, {:exit, reason}} -> {:error, reason}
      {_, nil} -> {:error, :timeout}
    end
  end

  defp open_in_ios(runner, client_id, direct_url, :single) do
    case Rex.perform(runner, client_id, "client.url.open", %{"url" => direct_url}) do
      {:ok, _} -> :ok
      {:error, _} = error -> error
    end
  end

  defp server, do: Shuttle.Env.server(__MODULE__)
end
