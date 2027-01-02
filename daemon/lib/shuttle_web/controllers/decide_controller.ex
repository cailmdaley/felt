defmodule ShuttleWeb.DecideController do
  @moduledoc """
  Structured human decisions (`POST /api/v1/decide`): persists choices,
  comments, holds and challenges into `events.jsonl` via `shuttle decide --local
  --batch`, and optionally delivers them as one message to the fiber's worker
  through `ShuttleWeb.DeliverController`. `page` names the thread whose page they
  were made on, when it is not the one they go to.
  """

  use Phoenix.Controller, formats: [:json]

  alias Shuttle.{CLI, Palette}
  alias ShuttleWeb.DeliverController

  @valid_kinds ~w(choice taste comment challenge hold)
  @valid_modes ~w(default-go hold)

  def create(conn, params) do
    with {:ok, fiber_id} <- require_string(params, "fiber_id"),
         {:ok, items} <- parse_decisions(params) do
      deliver? = params["deliver"] == true
      clear_ask? = params["clear_ask"] != false
      {uid, resolved_origin, slug} = resolve_target(fiber_id, params["origin"])

      non_cleared = Enum.reject(items, &(Map.get(&1, "choice", "") == ""))

      {status, delivered, delivery_body} =
        if deliver? and non_cleared != [] do
          text = format_delivery(non_cleared, nonempty(params["page"]))
          msg_id = "decide-" <> Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
          target = slug || fiber_id

          {del_status, body} =
            DeliverController.route(target, text, resolved_origin, "human", %{
              "message_id" => msg_id,
              "clear_ask" => clear_ask?
            })

          del_flag = Map.get(body, :delivered, Map.get(body, "delivered"))
          {del_status, del_flag, body}
        else
          {200, false, nil}
        end

      cli_items =
        Enum.map(items, fn item ->
          item_delivered = delivered == true and Map.get(item, "choice", "") != ""
          Map.put(item, "delivered", item_delivered)
        end)

      batch_json = Jason.encode!(%{"fiber" => uid, "decisions" => cli_items})

      case CLI.run(["decide", "--local", "--batch", batch_json, "--json"]) do
        {:ok, _output} ->
          resp = %{
            ok: status in 200..299,
            recorded: true,
            fiber_id: fiber_id,
            uid: uid,
            origin: resolved_origin,
            decisions: cli_items,
            delivered: delivered
          }

          resp = if delivery_body != nil, do: Map.put(resp, :delivery, delivery_body), else: resp
          conn |> put_status(status) |> json(resp)

        {:command_error, _status, output} ->
          conn
          |> put_status(422)
          |> json(%{ok: false, recorded: false, delivered: delivered, error: String.trim(output)})

        {:error, reason} ->
          conn
          |> put_status(500)
          |> json(%{ok: false, recorded: false, delivered: delivered, error: to_string(reason)})
      end
    else
      {:error, message} ->
        conn |> put_status(400) |> json(%{ok: false, error: message})
    end
  end

  @doc false
  def format_delivery(items, page \\ nil) when is_list(items) do
    lines = Enum.map(items, &format_item/1)
    from = if page, do: "From the page of #{page}:\n", else: "From your page:\n"

    case lines do
      [single] when page == nil -> single
      [single] -> from <> single
      many -> from <> Enum.map_join(many, "\n", &"- #{String.replace(&1, "\n", "\n  ")}")
    end
  end

  defp format_item(item) do
    id = item["id"]
    label = nonempty(item["label"]) || item["choice"]
    value = nonempty(item["value"])
    note = nonempty(item["note"])

    head =
      case item["kind"] do
        "comment" ->
          if label in [id, "comment"], do: "Comment on #{id}", else: "Comment on #{id} (#{label})"

        "challenge" ->
          "Challenge (#{id}): #{label}"

        "hold" ->
          "Hold (#{id}): #{label}"

        _ ->
          "#{id}: #{label}"
      end

    head = if value && value not in [item["choice"], label], do: "#{head} (#{value})", else: head

    cond do
      note && item["kind"] == "comment" -> "#{head}: #{note}"
      note -> "#{head} — #{note}"
      true -> head
    end
  end

  defp parse_decisions(%{"decisions" => list}) when is_list(list) and list != [] do
    validate_list(list)
  end

  defp parse_decisions(_), do: {:error, "decisions must be a non-empty list"}

  defp validate_list(list) do
    Enum.reduce_while(list, {:ok, []}, fn raw, {:ok, acc} ->
      case normalize_decision(raw) do
        {:ok, item} -> {:cont, {:ok, [item | acc]}}
        {:error, _} = err -> {:halt, err}
      end
    end)
    |> case do
      {:ok, items} -> {:ok, Enum.reverse(items)}
      err -> err
    end
  end

  defp normalize_decision(%{} = raw) do
    id = nonempty(raw["id"])
    choice = raw["choice"]
    kind = nonempty(raw["kind"]) || "choice"
    mode = nonempty(raw["mode"])

    cond do
      id == nil ->
        {:error, "each decision requires a non-empty id"}

      not (is_nil(choice) or is_binary(choice)) ->
        {:error, "decision #{id}: choice must be a string"}

      kind not in @valid_kinds ->
        {:error, "decision #{id}: invalid kind #{inspect(kind)}"}

      mode != nil and mode not in @valid_modes ->
        {:error, "decision #{id}: invalid mode #{inspect(mode)}"}

      true ->
        item =
          %{
            "id" => id,
            "choice" => String.trim(choice || ""),
            "kind" => kind
          }
          |> put_nonempty("label", raw["label"])
          |> put_nonempty("value", stringify_value(raw["value"]))
          |> put_nonempty("note", raw["note"])
          |> put_nonempty("mode", mode)
          |> put_true("default", raw["default"])

        {:ok, item}
    end
  end

  defp normalize_decision(_), do: {:error, "each decision must be an object"}

  defp resolve_target(fiber_id, explicit_origin) do
    origin = nonempty(explicit_origin)

    threads =
      try do
        Palette.threads()
      catch
        :exit, _ -> []
      end

    case Enum.find(threads, &matches_thread?(&1, fiber_id)) do
      nil -> {fiber_id, origin, fiber_id}
      thread -> {thread.uid || fiber_id, origin || thread.origin, thread.slug || fiber_id}
    end
  end

  defp matches_thread?(thread, ref) do
    thread.uid == ref or thread.fiber_id == ref or thread.slug == ref or
      get_in(thread.fiber, ["id"]) == ref
  end

  defp require_string(params, key) do
    case nonempty(params[key]) do
      nil -> {:error, "#{key} is required"}
      value -> {:ok, value}
    end
  end

  defp stringify_value(v) when is_number(v), do: to_string(v)
  defp stringify_value(v) when is_binary(v), do: v
  defp stringify_value(_), do: nil

  defp nonempty(v) when is_binary(v) do
    case String.trim(v) do
      "" -> nil
      trimmed -> trimmed
    end
  end

  defp nonempty(_), do: nil

  defp put_nonempty(map, key, value) do
    case nonempty(value) do
      nil -> map
      text -> Map.put(map, key, text)
    end
  end

  defp put_true(map, key, true), do: Map.put(map, key, true)
  defp put_true(map, _key, _), do: map
end
