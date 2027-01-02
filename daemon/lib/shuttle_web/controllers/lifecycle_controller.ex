defmodule ShuttleWeb.LifecycleController do
  @moduledoc """
  Agent-API endpoint for shuttle lifecycle mutations — the kanban's promote /
  requeue / pause / resume writes, posted directly to Shuttle.

  Owner-routed via `Shuttle.OriginRouter`: a local-owned card's mutation runs
  here; a remote-owned card's request is forwarded to the owning daemon's
  identical `/lifecycle` (origin stripped) and relayed verbatim. The local
  branch delegates to Shuttle CLI verbs, so the validated offline frontmatter
  writer remains the single implementation of
  install/pause/rest/resume/repeat/close/reopen/set-model/set-agent/role/seat/channel/set-outcome/uninstall.
  `ask-clear` withdraws a worker's question as the human's, through
  `shuttle ask --clear --answered-by human`.

  `install`/`repeat` are CREATE verbs — they refuse a fiber that already
  carries a shuttle block. Changing the SHAPE of an existing block (its kind,
  and the schedule that a `standing` kind implies) is its own surgical verb,
  `reshape`, alongside `set-model`/`set-agent`/`set-outcome`: it rewrites only
  those keys and never touches status, `closed_at`, `tempered`, `outcome` or
  the daemon-owned `runtime:` keys. That is what lets a role sitting in
  Awaiting review (`status: closed`) be switched standing → oneshot, which a
  create verb refuses. `uninstall` remains for genuine removals.

  A `resume` may carry the caller's copy of the constitution as `document` (the
  raw fiber file text), with `carry: true` to insist on it. The owner adopts it
  first (`Shuttle.CarriedDocument`): a copy this host already holds stands
  unless `carry` is set, any other copy takes the caller's document, and
  adopt's line comes before the resume's output. An adopt refusal stops the
  resume. A fiber this host lacks answers 404 `fiber_not_found` either way.
  """

  use Phoenix.Controller, formats: [:json]
  import ShuttleWeb.RelayHelpers, only: [relay_text: 2, route_origin: 4, send_cli_result: 3]

  alias Shuttle.{CarriedDocument, FeltStores, LifecycleService, OriginRouter, RemoteFiberRegistry}

  @allowed ~w(install pause rest resume repeat reshape close reopen set-model set-agent role seat channel ask-clear set-outcome uninstall)

  @kinds ~w(oneshot standing)

  def create(conn, params) do
    route_origin(
      conn,
      Map.get(params, "origin"),
      fn -> create_local(conn, params) end,
      fn remote ->
        result = OriginRouter.forward(remote, "/api/v1/lifecycle", conn.body_params)
        # The forwarded verb (rest/uninstall/…) mutated the remote's loom mirror;
        # invalidate the RemoteFiberRegistry feed cache so the board reflects it
        # before the next remote poll — otherwise resting a remote-owned card
        # snaps back until a manual refresh.
        RemoteFiberRegistry.refresh_after_forward(remote.name, result)

        case result do
          {:forwarded, 503, body} ->
            case Jason.decode(body) do
              {:ok, %{"retryable" => true}} ->
                conn |> put_resp_content_type("application/json") |> send_resp(503, body)

              _ ->
                relay_text(conn, result)
            end

          _ ->
            relay_text(conn, result)
        end
      end
    )
  end

  defp create_local(conn, params) do
    with {:ok, action} <- action(params),
         {:ok, carried} <- carry(action, params),
         {:ok, output} <- action |> execute(params) |> after_carry(carried) do
      # Every lifecycle verb here mutates the fiber doc (status/outcome/model/
      # shuttle block). Re-read it into the document cache so the kanban's
      # post-action refetch reflects the change now, not after the next poll.
      refresh_card(params)

      conn
      |> put_resp_content_type("text/plain")
      |> send_resp(200, carried <> output)
    else
      {:error, :not_found, reason} ->
        conn
        |> put_status(404)
        |> json(%{
          error_code: "fiber_not_found",
          host: Shuttle.Poller.own_host_id(),
          fiber: params["fiber"],
          error: reason
        })

      {:error, :timeout, reason} ->
        conn |> put_status(503) |> json(%{error: reason, retryable: true})

      other ->
        send_cli_result(conn, "shuttle", other)
    end
  end

  defp action(%{"action" => action}) when action in @allowed, do: {:ok, action}
  defp action(%{"action" => action}), do: {:error, "unknown lifecycle action #{inspect(action)}"}
  defp action(_), do: {:error, "missing lifecycle action"}

  defp carry("resume", %{"fiber" => fiber} = params),
    do: params |> CarriedDocument.adopt(fiber) |> clean_result()

  defp carry(_action, _params), do: {:ok, ""}

  # A refusal after the owner took the caller's document still says it did.
  defp after_carry({:command_error, status, output}, carried),
    do: {:command_error, status, carried <> output}

  defp after_carry(result, _carried), do: result

  # Lifecycle transitions go through `Shuttle.LifecycleService`, which runs
  # Shuttle's writer inside the Poller, serialized with its state changes.

  defp execute("resume", %{"fiber" => fiber} = params),
    do: lifecycle_with_args(:resume, fiber, params)

  defp execute("close", %{"fiber" => fiber} = params),
    do: lifecycle_with_args(:close, fiber, params)

  defp execute("reopen", %{"fiber" => fiber} = params),
    do: lifecycle_with_args(:reopen, fiber, params)

  # rest, too: written inside the Poller, so no tick that read the fiber
  # `active` launches a worker after it, and the Poller stops a live one.
  defp execute("rest", %{"until" => until}) when not is_binary(until),
    do: {:error, "until must be a string: a YYYY-MM-DD, a fiber, free text, or empty"}

  defp execute("rest", %{"fiber" => fiber} = params) do
    args =
      case params do
        %{"until" => until} -> ["--until", until]
        _ -> []
      end

    LifecycleService.transition(
      :rest,
      fiber,
      add_string_flag(args, "--actor", params["actor"]),
      params["fiber_path"]
    )
    |> clean_result()
  end

  defp execute("ask-clear", %{"fiber" => fiber} = params) do
    :clear_ask
    |> LifecycleService.transition(fiber, ["--answered-by", "human"], params["fiber_path"])
    |> clean_result()
  end

  defp execute(action, %{"fiber" => fiber} = params)
       when action in ["role", "seat", "channel", "pause"] do
    with {:ok, [^action, ^fiber | args]} <- args_for(action, params) do
      verb = %{"role" => :role, "seat" => :seat, "channel" => :channel, "pause" => :pause}[action]
      verb |> LifecycleService.transition(fiber, args, params["fiber_path"]) |> clean_result()
    end
  end

  defp execute(action, %{"fiber" => fiber} = params)
       when action in ~w(install repeat reshape set-model set-agent set-outcome uninstall) do
    with {:ok, %{store: felt_store, fiber_id: fiber_id}} <-
           resolve_fiber(fiber, params["fiber_path"]) do
      action
      |> args_for(%{params | "fiber" => fiber_id})
      |> run_elem(felt_store)
    end
  end

  defp execute(action, _params), do: {:error, "missing required fields for #{action}"}

  defp lifecycle_with_args(verb, fiber, params) do
    action = Atom.to_string(verb)

    with {:ok, [^action, ^fiber | args]} <- args_for(action, params) do
      verb |> LifecycleService.transition(fiber, args, params["fiber_path"]) |> clean_result()
    end
  end

  defp refresh_card(%{"fiber" => fiber} = params) do
    case resolve_fiber(fiber, params["fiber_path"]) do
      {:ok, %{fiber_id: fiber_id}} -> Shuttle.Poller.refresh_document(fiber_id)
      _ -> :ok
    end
  end

  defp refresh_card(_), do: :ok

  defp resolve_fiber(identifier, hint), do: FeltStores.resolve_request(identifier, hint)

  defp run_elem({:ok, args}, felt_store), do: run(args, felt_store)
  defp run_elem(error, _felt_store), do: error

  defp args_for("install", %{"fiber" => fiber} = params) do
    args = ["install", fiber]
    args = add_string_flag(args, "--model", params["model"])
    args = add_string_flag(args, "--project-dir", params["project_dir"])
    args = add_bool_flag(args, "--disabled", params["disabled"])
    {:ok, args}
  end

  defp args_for("resume", %{"fiber" => fiber} = params),
    do: {:ok, add_string_flag(["resume", fiber], "--project-dir", params["project_dir"])}

  defp args_for("pause", %{"fiber" => fiber} = params) do
    {:ok, ["pause", fiber] |> add_bool_flag("--no-kill", params["no_kill"])}
  end

  defp args_for("close", %{"fiber" => fiber} = params) do
    args = ["close", fiber]

    args =
      case params do
        %{"tempered" => true} -> args ++ ["--temper"]
        %{"tempered" => false} -> args ++ ["--discard"]
        _ -> args
      end

    {:ok,
     args
     |> add_string_flag("--review", params["review"])
     |> add_bool_flag("--quiet", params["quiet"])
     |> add_string_flag("--post", params["post"])
     |> add_bool_flag("--wake", params["wake"])
     |> add_list_flag("--attached", params["files"])
     |> add_list_flag("--option", params["options"])
     |> add_string_flag("--default", params["default"])
     |> add_string_flag("--mode", params["mode"])
     |> add_string_flag("--corrects", params["corrects"])
     |> add_string_flag("--actor", params["actor"])}
  end

  defp args_for("reopen", %{"fiber" => fiber} = params) do
    args = ["reopen", fiber]
    args = add_bool_flag(args, "--as-draft", params["as_draft"])
    {:ok, add_string_flag(args, "--project-dir", params["project_dir"])}
  end

  defp args_for("repeat", %{"fiber" => fiber, "schedule" => schedule} = params) do
    {:ok,
     ["repeat", fiber, "--schedule", schedule, "--tz", Map.get(params, "tz", "UTC")]
     |> add_string_flag("--model", params["model"])
     |> add_string_flag("--project-dir", params["project_dir"])}
  end

  # reshape is the surgical shape edit on an EXISTING block: kind, and the
  # schedule a standing kind carries. `kind` is an optional POSITIONAL right
  # after the fiber — omitted, the CLI keeps the current kind (a schedule-only
  # edit passes none). Only the legal kinds reach the CLI; anything else
  # is rejected here rather than forwarded as an arbitrary positional.
  defp args_for("reshape", %{"fiber" => fiber} = params) do
    with {:ok, kind} <- reshape_kind(params["kind"]) do
      {:ok,
       (["reshape", fiber] ++ List.wrap(kind))
       |> add_string_flag("--schedule", params["schedule"])
       |> add_string_flag("--tz", params["tz"])}
    end
  end

  defp args_for("set-model", %{"fiber" => fiber, "agent" => agent}),
    do: {:ok, ["set-agent", fiber, agent]}

  # set-agent composes base agent × effort × chrome × ultracode in one
  # validated write. The agent positional is optional (omit to mutate only
  # axes); each axis is forwarded only when present so an unspecified one is
  # left untouched. A switch renders `--chrome=true` / `--chrome=false` (cobra
  # reads Changed), and effort passes through verbatim — including `--effort ""` to
  # clear back to the harness default.
  defp args_for("set-agent", %{"fiber" => fiber} = params) do
    args = ["set-agent", fiber]

    # An empty agent leaves the choice to Shuttle; an absent one keeps the field.
    args = if(is_binary(params["agent"]), do: args ++ [params["agent"]], else: args)

    args =
      case params do
        %{"effort" => effort} when is_binary(effort) -> args ++ ["--effort", effort]
        _ -> args
      end

    args =
      args ++
        for key <- ["chrome", "ultracode", "swarm"],
            is_boolean(params[key]),
            do: "--#{key}=#{params[key]}"

    {:ok, add_string_flag(args, "--project-dir", params["project_dir"])}
  end

  # The CLI validates the office slug and requires a role before setting a seat.
  defp args_for("role", %{"fiber" => fiber, "clear" => true}),
    do: {:ok, ["role", fiber, "--clear"]}

  defp args_for("role", %{"fiber" => fiber, "role" => role} = params)
       when is_binary(role) and role != "",
       do: {:ok, add_string_flag(["role", fiber, role], "--new", params["new_name"])}

  defp args_for("seat", %{"fiber" => fiber, "clear" => true}),
    do: {:ok, ["seat", fiber, "--clear"]}

  defp args_for("seat", %{"fiber" => fiber}), do: {:ok, ["seat", fiber]}

  # A string names the channel, which the CLI trims and validates; null or an
  # absent key clears it.
  # A name that starts with a dash would be read as a flag, so it is refused here, as the verb refuses it.
  defp args_for("channel", %{"channel" => "-" <> _}),
    do: {:error, "channel name must not start with \"-\""}

  defp args_for("channel", %{"fiber" => fiber, "channel" => channel}) when is_binary(channel),
    do: {:ok, ["channel", fiber, channel]}

  defp args_for("channel", %{"fiber" => fiber, "channel" => nil}),
    do: {:ok, ["channel", fiber, "--clear"]}

  defp args_for("channel", %{"channel" => _}),
    do: {:error, "channel must be a string, or null to clear"}

  defp args_for("channel", %{"fiber" => fiber}), do: {:ok, ["channel", fiber, "--clear"]}

  # The outcome string round-trips as a single argv element, so multi-line
  # values (block scalars) survive without stdin piping. set-outcome refuses a
  # block-less fiber and runs `ensure_owned_here`, so a misrouted edit surfaces
  # a loud owner-mismatch rather than writing the wrong host's document.
  defp args_for("set-outcome", %{"fiber" => fiber, "outcome" => outcome})
       when is_binary(outcome),
       do: {:ok, ["set-outcome", fiber, "--outcome", outcome]}

  defp args_for("uninstall", %{"fiber" => fiber}), do: {:ok, ["uninstall", fiber]}
  defp args_for(action, _), do: {:error, "missing required fields for #{action}"}

  defp reshape_kind(kind) when kind in [nil, ""], do: {:ok, nil}
  defp reshape_kind(kind) when kind in @kinds, do: {:ok, kind}
  defp reshape_kind(kind), do: {:error, "unknown shuttle kind #{inspect(kind)}"}

  defp add_string_flag(args, _flag, nil), do: args
  defp add_string_flag(args, _flag, ""), do: args
  defp add_string_flag(args, flag, value), do: args ++ [flag, value]

  defp add_list_flag(args, flag, values) when is_list(values),
    do: Enum.reduce(values, args, fn value, acc -> add_string_flag(acc, flag, value) end)

  defp add_list_flag(args, _flag, _), do: args

  defp add_bool_flag(args, flag, true), do: args ++ [flag]
  defp add_bool_flag(args, _flag, _), do: args

  # Routed through the one audited write helper (`Shuttle.CLI`),
  # which itself sits on `Shuttle.Felt.run` (Runner-bounded — F3/C3) rather
  # than a private `System.cmd/3` copy. Every `args_for/2` clause returns
  # `[verb, fiber_id | rest]`, so destructuring here is enough to feed the
  # helper's `(verb, fiber_id, args, opts)` shape without touching a single
  # `args_for` clause.
  defp run([verb, fiber_id | rest], felt_store) do
    verb
    |> Shuttle.CLI.run_lifecycle(fiber_id, rest, felt_store: felt_store)
    |> clean_result()
  end

  defp clean_result({:command_error, status, output}),
    do: {:command_error, status, clean_command_output(output)}

  defp clean_result(result), do: result

  defp clean_command_output(output) when is_binary(output) do
    output
    |> String.split("\n", trim: true)
    |> Enum.map(&String.trim/1)
    |> Enum.reject(&(&1 == ""))
    |> Enum.map(fn
      "Error: " <> message -> message
      line -> line
    end)
    |> Enum.dedup()
    |> Enum.join("\n")
  end
end
