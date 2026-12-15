defmodule ShuttleWeb.RexPageFocusController do
  @moduledoc """
  `POST /api/v1/rex/page-focus`: invoked by `page-holder.sh` when a Rex page
  pane receives Focus-In (`\\e[I`) or a mouse tap on iOS. Delegates to
  `Shuttle.Terminal.RexPageFocus`.
  """
  use Phoenix.Controller, formats: [:json]

  alias Shuttle.Env
  alias Shuttle.Terminal.RexPageFocus

  def create(conn, %{"block_id" => block_id, "url" => url} = params)
      when is_binary(block_id) and block_id != "" and is_binary(url) and url != "" do
    trigger = params["trigger"] || "focus"
    runner = Env.app(:rex_runner, Shuttle.Runner.Default)

    case RexPageFocus.handle(runner, block_id, url, trigger) do
      {:ok, result} ->
        json(conn, result)

      {:error, reason} ->
        conn |> put_status(502) |> json(%{opened: false, error: inspect(reason)})
    end
  end

  def create(conn, _params) do
    conn |> put_status(400) |> json(%{opened: false, error: "block_id and url are required"})
  end
end
