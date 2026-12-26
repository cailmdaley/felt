defmodule ShuttleWeb.DrawingControllerTest do
  @moduledoc """
  `GET /api/v1/drawing`: a page drawn once for each change, by the CLI's
  headless Chrome, and kept.
  """
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Plug.Conn
  import Shuttle.Test.ApiConn
  alias Shuttle.Test.{Env, FakeCli}

  @endpoint ShuttleWeb.Endpoint
  @moduletag :tmp_dir

  setup %{tmp_dir: dir} do
    sdk = Path.join(dir, "dist/sdk")
    File.mkdir_p!(sdk)
    File.write!(Path.join(sdk, "drawn-runtime.js"), "draw()")
    Env.put_env("SHUTTLE_UI_DIST", Path.join(dir, "dist"))
    Env.put_env("SHUTTLE_DATA_DIR", Path.join(dir, "data"))

    # Prints what the test wrote as the page's drawing, or fails with its words.
    FakeCli.install!(%{
      "shuttle" => """
      #!/bin/sh
      echo "$2" >> "$DRAWN_LOG"
      [ "$1" = draw-page ] && [ -f "$DRAWN_FILE" ] && exec cat "$DRAWN_FILE"
      echo "the page drew nothing: exit status 21"
      exit 1
      """
    })

    Env.put_env("DRAWN_LOG", Path.join(dir, "log"))
    Env.put_env("DRAWN_FILE", Path.join(dir, "drawing"))

    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"listen":"tcp://127.0.0.1:4000"}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)

    File.write!(
      Path.join(dir, "drawing"),
      ~s({"light":{"w":390,"ops":[]},"dark":{"w":390,"ops":[]}}\n)
    )

    :ok
  end

  defp drawing(params, headers \\ []) do
    headers
    |> Enum.reduce(api_conn(), fn {name, value}, conn -> put_req_header(conn, name, value) end)
    |> get("/api/v1/drawing?" <> URI.encode_query(params))
  end

  defp drawn(dir) do
    case File.read(Path.join(dir, "log")) do
      {:ok, log} -> String.split(log, "\n", trim: true)
      {:error, :enoent} -> []
    end
  end

  @page %{path: "/store/.felt/a b/tapestry.html", origin: "box", at: "100"}

  test "a page is drawn from its own address, once for each change and each drawing code", %{
    tmp_dir: dir
  } do
    conn = drawing(@page)
    assert %{"light" => %{"w" => 390}} = json_response(conn, 200)
    [etag] = get_resp_header(conn, "etag")

    assert ["http://localhost:4000/sdk/drawn.html?" <> query] = drawn(dir)

    assert URI.decode_query(query) == %{
             "page" => "/api/v1/file-assets/box/store/.felt/a%20b/tapestry.html?drawn=1",
             "w" => "390",
             "h" => "600"
           }

    # The kept drawing answers from then on, and one the reader holds is not sent.
    assert drawing(@page).status == 200
    assert drawing(@page, [{"if-none-match", etag}]).status == 304
    assert length(drawn(dir)) == 1

    assert drawing(%{@page | at: "200"}).status == 200
    assert length(drawn(dir)) == 2

    File.write!(Path.join(dir, "dist/sdk/drawn-runtime.js"), "draw(better)")
    conn = drawing(@page, [{"if-none-match", etag}])
    assert conn.status == 200
    assert get_resp_header(conn, "etag") != [etag]
    assert length(drawn(dir)) == 3
  end

  test "a page that draws nothing is an error with its reason, and is tried again", %{
    tmp_dir: dir
  } do
    File.rm!(Path.join(dir, "drawing"))
    assert %{"error" => "the page drew nothing" <> _} = drawing(@page) |> json_response(502)

    File.write!(Path.join(dir, "drawing"), "Chrome says hello")
    assert %{"error" => error} = drawing(@page) |> json_response(502)
    assert error =~ "no drawing"

    File.write!(Path.join(dir, "drawing"), ~s({"light":{"ops":[]},"dark":{"ops":[]}}))
    assert drawing(@page).status == 200
  end

  test "only an HTML page of a known time can be asked for, of a daemon that has a port and draws",
       %{
         tmp_dir: dir
       } do
    assert drawing(%{@page | path: "tapestry.html"}).status == 400
    assert drawing(%{@page | path: "/store/notes.md"}).status == 400
    assert drawing(Map.delete(@page, :at)).status == 400

    File.write!(
      Path.join(dir, "host.json"),
      ~s({"listen":"unix://#{Path.join(dir, "daemon.sock")}"})
    )

    assert %{"error" => error} = drawing(@page) |> json_response(502)
    assert error =~ "listens on no TCP port"

    File.rm!(Path.join(dir, "dist/sdk/drawn-runtime.js"))
    assert %{"error" => error} = drawing(@page) |> json_response(502)
    assert error =~ "draws no pages"
    assert drawn(dir) == []
  end
end
