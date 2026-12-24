defmodule Shuttle.Dispatcher.Resume do
  @moduledoc """
  Continuation and restoration intent resolution for `Shuttle.Dispatcher`.

  Decides whether a dispatch starts fresh, resumes a prior session, or notes a
  cut-off predecessor from `resume_mode`, `shuttle.runtime` markers, and
  transcript presence.
  """

  @type continuation ::
          :fresh
          | {:previous, String.t()}
          | {:cold, String.t(), String.t() | nil}
          | {:error, :missing_session_id}

  # A restoration flag authorizes only the same dirty continuation observed in
  # the freshly-read fiber, with its transcript present on this host. Manual
  # dispatches and human continuation directives keep their own resume semantics.
  def restoration?(opts, fiber, prompt_context, force) do
    Keyword.get(opts, :restoration, false) and not force and
      is_nil(Keyword.get(opts, :resume_mode)) and autonomous_context?(prompt_context) and
      is_nil(Keyword.get(opts, :user_message)) and
      Shuttle.Continuation.restoration?(fiber, Keyword.take(opts, [:transcript]))
  end

  def validate_restoration_request(opts, fiber, prompt_context, force) do
    if Keyword.get(opts, :restoration, false) do
      if restoration?(opts, fiber, prompt_context, force) do
        {:ok, true}
      else
        {:error,
         {:restoration_marker_stale,
          "the worker's durable continuation marker no longer authorizes restoration; poll again before dispatching"}}
      end
    else
      {:ok, false}
    end
  end

  # Hook state is reconstructed from the host's durable event stream at boot.
  # A working phase means the turn, or work it left running, was in flight when
  # the terminal closed, however long ago. Missing or closed evidence reopens
  # quietly, since waking a human's conversation is the costly ambiguity.
  def quiet_restoration?(session_id, opts) do
    phase =
      case Keyword.get(opts, :turn_phase) do
        fun when is_function(fun, 1) ->
          fun.(session_id)

        _ ->
          Shuttle.EventStream.catch_up_session_phase(session_id)
      end

    phase != "working"
  end

  @doc """
  Decides whether this dispatch should resume a prior worker session or start
  fresh, given the prompt context and the user's continuation directive.

  Ad-hoc standing-role dispatches with no `resume_mode` start fresh; all other
  contexts defer to `check_resume_intent/2`.
  """
  @spec resolve_resume_intent(any(), map(), keyword()) :: continuation()
  def resolve_resume_intent(prompt_context, fiber, opts \\ []) do
    case {prompt_context, Keyword.get(opts, :resume_mode)} do
      {{:standing_run, _, :ad_hoc}, nil} -> :fresh
      _ -> check_resume_intent(fiber, opts)
    end
  end

  @doc """
  Resolves the continuation intent from the carried `resume_mode` directive and
  the fiber's `shuttle.runtime` markers.

  Returns `:fresh`, `{:previous, session_id}`,
  `{:cold, session_id, transcript_path | nil}`, or `{:error, :missing_session_id}`.
  """
  @spec check_resume_intent(map(), keyword()) :: continuation()
  def check_resume_intent(fiber, opts \\ []) do
    session_id = Shuttle.Continuation.resumable_session_id(fiber)

    case Keyword.get(opts, :resume_mode) do
      "resume_or_start" ->
        cond do
          Shuttle.Pulse.tempered_session?(fiber) -> :fresh
          session_id -> {:previous, session_id}
          Shuttle.Continuation.launch_evidence?(fiber) -> {:error, :missing_session_id}
          true -> :fresh
        end

      "previous" ->
        if session_id, do: {:previous, session_id}, else: {:error, :missing_session_id}

      "fresh" ->
        # Never a resume (an app conversation's `{:previous, _}` included), but
        # a cut-off terminal session is still named.
        case continuation(fiber, session_id, opts, :fresh_only) do
          {:previous, _} -> :fresh
          other -> other
        end

      "pulse" ->
        continuation(fiber, session_id, opts, :resume_always)

      "continue" ->
        continuation(fiber, session_id, opts, :resume_if_present)

      _ ->
        if Shuttle.Poller.fiber_kind(fiber) == "oneshot",
          do: continuation(fiber, session_id, opts, :resume_if_present),
          else: :fresh
    end
  end

  # The previous-session record for a fresh launch after a cut-off session.
  def cut_off_session(previous, session_id, transcript) do
    harness =
      cond do
        is_binary(transcript) -> Shuttle.Transcript.harness_for(transcript)
        match?(%{uuid: ^session_id}, previous) -> previous[:harness]
        true -> nil
      end

    %{uuid: session_id, harness: harness, cut_off: true, transcript: transcript}
  end

  defp autonomous_context?(:constitution), do: true
  defp autonomous_context?({:standing_run, _run_id}), do: true
  # An unscheduled run cut off inside a turn reopens under its own id.
  defp autonomous_context?({:standing_run, _run_id, :ad_hoc}), do: true
  defp autonomous_context?(_), do: false

  # The no-handoff rule; its transcript lookup runs only past the first three clauses.
  defp continuation(fiber, session_id, opts, want) do
    cond do
      is_nil(session_id) -> :fresh
      Shuttle.Continuation.clean_handoff_since_dispatch?(fiber) -> :fresh
      want == :resume_always -> {:previous, session_id}
      true -> continue_or_cold(fiber, session_id, opts, want)
    end
  end

  defp continue_or_cold(fiber, session_id, opts, want) do
    lookup = Keyword.get(opts, :transcript, &Shuttle.Continuation.transcript_stat/1)
    transcript = lookup.(session_id)

    cond do
      Shuttle.Continuation.predates_dispatch?(transcript, fiber) ->
        :fresh

      want == :resume_if_present and transcript != nil ->
        {:previous, session_id}

      true ->
        {:cold, session_id, transcript && transcript.path}
    end
  end
end
