defmodule Shuttle.PageDrawings do
  @moduledoc """
  The first screen of a page as a phone sees it, told in the few operations a
  Home Screen widget can paint (`GET /api/v1/drawing`).

  The page draws itself. The UI's `sdk/drawn.html` frames it at a phone's width,
  once by day and once by night, with `sdk/drawn-runtime.js` at its head
  (`ShuttleWeb.FileController`, `drawn=1`), and `shuttle draw-page` reads what
  both drew out of a headless Chrome on this host. The page may be any host's,
  and stands in the sandbox every page served to the board stands in.

  A drawing is kept on disk under what it was made from: the page, the time it
  last changed and the UI's drawing code. So Chrome runs for about a second when
  a page has changed and someone asks to see it, and callers who ask for one
  drawing at a time share that run.
  """

  alias Shuttle.{CLI, FS, SingleFlight}
  alias Shuttle.Terminal.RexPages

  # A phone's first screen in CSS pixels, no taller than its tallest widget.
  @width 390
  @height 600
  @timeout_ms 30_000
  # How many drawings stay on disk.
  @kept 200

  @type page :: %{origin: String.t(), path: Path.t(), at: String.t()}

  @doc "The script that draws the page it stands in."
  def runtime, do: Path.join(ShuttleWeb.Assets.dist(), "sdk/drawn-runtime.js")

  @doc """
  What the drawing of `page` is known by: it moves when the page changes (`at`,
  the time its file last changed) or the drawing code does.
  """
  @spec version(page()) :: {:ok, String.t()} | {:error, String.t()}
  def version(%{origin: origin, path: path, at: at}) do
    case FS.read(runtime()) do
      {:ok, code} ->
        hash = :crypto.hash(:sha256, Enum.join([origin, path, at, @width, @height, code], "\0"))
        {:ok, Base.encode16(hash, case: :lower) |> binary_part(0, 32)}

      {:error, _} ->
        {:error, "this Shuttle's UI draws no pages"}
    end
  end

  @doc "The drawing of `page` as JSON, `{\"light\": …, \"dark\": …}`: the one kept as `version`, or a new one."
  @spec get(page(), String.t()) :: {:ok, String.t()} | {:error, String.t()}
  def get(page, version) do
    file = Path.join(dir(), version <> ".json")

    with {:error, _} <- FS.read(file) do
      SingleFlight.run({__MODULE__, version}, fn ->
        with {:ok, drawing} <- draw(page), do: {:ok, keep(file, drawing)}
      end)
    end
  end

  defp draw(%{origin: origin, path: path}) do
    case RexPages.local_base() do
      nil ->
        {:error, "Chrome cannot reach this daemon: it listens on no TCP port"}

      base ->
        segments = [origin | tl(Path.split(path))]
        page = "/api/v1/file-assets/#{Enum.map_join(segments, "/", &escape/1)}?drawn=1"
        query = URI.encode_query(page: page, w: @width, h: @height)

        case CLI.run(["draw-page", "#{base}/sdk/drawn.html?#{query}"], timeout_ms: @timeout_ms) do
          {:ok, drawing} -> decoded(drawing)
          {:command_error, _status, words} -> {:error, String.trim(words)}
          {:error, words} -> {:error, words}
        end
    end
  end

  defp escape(segment), do: URI.encode(segment, &URI.char_unreserved?/1)

  defp decoded(drawing) do
    case Jason.decode(drawing) do
      {:ok, %{"light" => %{"ops" => _}}} -> {:ok, String.trim(drawing)}
      _ -> {:error, "shuttle draw-page answered with no drawing"}
    end
  end

  # A drawing that cannot be kept is still the answer.
  defp keep(file, drawing) do
    with :ok <- FS.mkdir_p(dir()),
         :ok <- FS.write_atomic(file, drawing),
         {:ok, names} <- FS.ls(dir()) do
      names
      |> Enum.flat_map(fn name ->
        path = Path.join(dir(), name)

        case FS.stat(path, time: :posix) do
          {:ok, %{mtime: at}} -> [{at, path}]
          _ -> []
        end
      end)
      |> Enum.sort(:desc)
      |> Enum.drop(@kept)
      |> Enum.each(fn {_, path} -> FS.rm(path) end)
    end

    drawing
  end

  defp dir, do: Path.join(Shuttle.data_dir(), "page-drawings")
end
