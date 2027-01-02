defmodule Shuttle.Dispatcher.Prompt do
  @moduledoc """
  Launch prompt assembly for `Shuttle.Dispatcher` (fresh, resumed, cut-off turn,
  standing-role runs, and free-text captures).
  """

  # A launch message carries only what this dispatch knows and the skill
  # cannot: the fiber's store-relative id with the store it resolves in, the
  # headless mode, the previous session and a size nudge when the constitution
  # body has outgrown a working length.
  @constitution_nudge_bytes 12_288

  @doc "Renders the skill entrypoint and launch-specific data for a worker."
  @spec render_prompt(String.t(), keyword()) :: String.t()
  def render_prompt(fiber_id, opts \\ []) do
    prefix = if Keyword.get(opts, :swarm) == true, do: "/swarm ", else: ""

    compose_prompt(
      "#{prefix}You are a Shuttle worker. Activate the felt and shuttle skills.\nFiber: #{fiber_id}",
      opts,
      fiber_id
    )
  end

  @doc "Renders a resumed worker's skill entrypoint and current launch data."
  @spec render_resume_prompt(String.t(), keyword()) :: String.t()
  def render_resume_prompt(fiber_id, opts \\ []) do
    compose_prompt(
      "You are a Shuttle worker. Activate the felt and shuttle skills.\nMode: resume\nFiber: #{fiber_id}",
      Keyword.delete(opts, :previous_session),
      fiber_id
    )
  end

  def render_cut_off_turn_prompt(fiber_id, opts) do
    render_resume_prompt(fiber_id, opts) <>
      "\n\nYour terminal closed before your last turn finished, or while work that turn " <>
      "had left running was still going. That work ended with the terminal, and nothing " <>
      "else will report it. Check what it finished, restart what it did not, and continue " <>
      "from where you stopped."
  end

  @doc """
  Renders a standing-role run prompt for one scheduled or ad-hoc occurrence.
  """
  @spec render_standing_run_prompt(String.t(), String.t(), keyword()) :: String.t()
  def render_standing_run_prompt(fiber_id, run_id, opts \\ []) do
    ad_hoc? = Keyword.get(opts, :ad_hoc, false)
    mode = if ad_hoc?, do: "ad-hoc", else: "scheduled"
    prefix = if Keyword.get(opts, :swarm) == true, do: "/swarm ", else: ""

    header =
      "#{prefix}You are a Shuttle worker. Activate the felt and shuttle skills.\nFiber: #{fiber_id}\nRun: #{run_id}\nRun mode: #{mode}"

    compose_prompt(header, opts, fiber_id)
  end

  @doc false
  def render_capture_prompt(yap, opts) do
    q = &Shuttle.Agents.shell_escape/1
    shuttle = "shuttle -C " <> q.(Keyword.fetch!(opts, :felt_store))

    take =
      [
        shuttle <> " take <fiber id>",
        "--project-dir " <> q.(Keyword.fetch!(opts, :project_dir)),
        "--tmux-session " <> q.(Keyword.fetch!(opts, :session))
      ] ++
        present(opts, :agent_id, &("--agent " <> q.(&1))) ++
        present(opts, :session_uuid, &("--session-uuid " <> q.(&1)))

    set =
      present(opts, :effort, &("effort=" <> q.(&1))) ++
        present(opts, :chrome, fn _ -> "chrome=true" end) ++
        present(opts, :ultracode, fn _ -> "ultracode=true" end)

    lines =
      [
        "You are a Shuttle capture worker. Activate the felt and shuttle skills and read shuttle references/capture.md.",
        "Felt store: #{Keyword.fetch!(opts, :felt_store)}",
        "Project dir: #{Keyword.fetch!(opts, :project_dir)}",
        "Headless: #{Keyword.get(opts, :headless, false)}",
        "Take: " <> Enum.join(take, " ")
      ] ++
        if(set == [],
          do: [],
          else: ["Then: " <> shuttle <> " set <fiber id> " <> Enum.join(set, " ")]
        )

    append_user_message(Enum.join(lines, "\n"), user_message: yap)
  end

  def fiber_body_bytes(%{"body" => body}) when is_binary(body), do: byte_size(body)
  def fiber_body_bytes(_), do: 0

  def default_felt_store do
    Shuttle.FeltStores.configured_stores() |> List.first()
  end

  defp render_previous_session_line(opts) do
    case Keyword.get(opts, :previous_session) do
      %{uuid: uuid} = prev when is_binary(uuid) and uuid != "" ->
        harness =
          case Map.get(prev, :harness) do
            h when is_binary(h) and h != "" -> " (#{h})"
            _ -> ""
          end

        "Previous session: #{uuid}#{harness}" <> render_cut_off(prev)

      _ ->
        ""
    end
  end

  defp render_cut_off(%{cut_off: true, transcript: path}) when is_binary(path),
    do:
      " ended without a handoff (host outage, kill, or crash).\n" <>
        "Its transcript, to consult as needed after reading Status: #{path}"

  defp render_cut_off(%{cut_off: true}),
    do:
      " ended without a handoff (host outage, kill, or crash); " <>
        "its transcript is not on this host."

  defp render_cut_off(_), do: ""

  defp render_user_message_block(opts) do
    case Keyword.get(opts, :user_message) do
      message when is_binary(message) ->
        case String.trim(message) do
          "" -> ""
          _ -> "From #{Keyword.get(opts, :user_message_from) || "User"}:\n" <> message
        end

      _ ->
        ""
    end
  end

  defp render_constitution_size_nudge(opts) do
    bytes = Keyword.get(opts, :body_bytes, 0)
    threshold = Keyword.get(opts, :constitution_nudge_bytes, @constitution_nudge_bytes)

    if is_integer(bytes) and bytes >= threshold do
      kb = max(1, div(bytes + 512, 1024))

      "Constitution body is #{kb} kB: rewrite ## Status short and move lasting detail into sub-fibers when you update it."
    else
      ""
    end
  end

  defp compose_prompt(header, opts, fiber_id) do
    felt_store = Keyword.get(opts, :felt_store, default_felt_store())

    [
      header,
      if(felt_store, do: "Felt store: #{felt_store}", else: ""),
      if(Keyword.get(opts, :headless) == true, do: "Headless: true", else: ""),
      render_previous_session_line(opts),
      render_constitution_size_nudge(opts),
      Shuttle.Threads.prompt(fiber_id, Keyword.put(opts, :felt_store, felt_store))
    ]
    |> Enum.reject(&(&1 == ""))
    |> Enum.join("\n")
    |> append_user_message(opts)
  end

  defp append_user_message(header, opts) do
    case render_user_message_block(opts) do
      "" -> header
      message -> header <> "\n\n" <> message
    end
  end

  defp present(opts, key, render) do
    case Keyword.get(opts, key) do
      value when value in [nil, "", false] -> []
      value -> [render.(value)]
    end
  end
end
