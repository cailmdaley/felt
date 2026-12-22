defmodule ShuttleWeb.PaletteController do
  @moduledoc """
  `GET /api/v1/palette`: fleet-wide items for Rex's native `rex.ui.pick` palette.

  Accepts optional `session_id`, `window_id`, `block_id`, or `fiber_id` query
  parameters to identify the currently focused thread and include quick
  lifecycle actions (Temper, To review, Rest, Discard, New session) for it.
  `show` asks for a part of the list: `open`, `finished` or `focused`
  (`Shuttle.Palette.fetch/1`).

  `POST /api/v1/palette/focus` takes `{page, fiber_id?, origin?}` from a global
  page standing in Rex (`desk`, `map` or `channels`): the thread its keys act
  on, or none (`Shuttle.PageFocus`).
  """

  use Phoenix.Controller, formats: [:json]

  def show(conn, params) do
    json(conn, Shuttle.Palette.fetch(params))
  end

  def focus(conn, %{"page" => page} = params) when is_binary(page) do
    if page in Shuttle.Terminal.RexBindings.surface_keys() do
      Shuttle.PageFocus.put(page, focus_of(params))
      json(conn, %{ok: true})
    else
      conn
      |> put_status(422)
      |> json(%{
        error:
          "page must be one of #{Enum.join(Shuttle.Terminal.RexBindings.surface_keys(), ", ")}"
      })
    end
  end

  def focus(conn, _params),
    do: conn |> put_status(422) |> json(%{error: "page is required"})

  defp focus_of(%{"fiber_id" => id} = params) when is_binary(id) and id != "",
    do: %{"fiber_id" => id, "origin" => params["origin"]}

  defp focus_of(_params), do: nil
end
