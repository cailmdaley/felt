defmodule ShuttleWeb.SpaControllerTest do
  @moduledoc """
  `GET /` serves the built UI's `index.html`. Asset resolution prefers an
  environment override, then the bundled release UI, then the source checkout.
  These tests verify the exact default path and the endpoint's response.
  """
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Plug.Conn
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  test "Assets.dist/0 resolves the bundled UI or the repository's sibling UI" do
    Shuttle.Test.Env.delete_env("SHUTTLE_UI_DIST")

    bundled_dist = Application.app_dir(:shuttle, "priv/ui/dist")
    checkout_dist = Path.expand("../../../../ui/dist", __DIR__)

    expected = if File.dir?(bundled_dist), do: bundled_dist, else: checkout_dist
    assert ShuttleWeb.Assets.dist() == expected
  end

  test "GET / serves index.html when built, else 404s with a build hint" do
    conn = get(local_conn(), "/")
    index = Path.join(ShuttleWeb.Assets.dist(), "index.html")

    if File.regular?(index) do
      assert conn.status == 200
      assert get_resp_header(conn, "content-type") |> List.first() =~ "text/html"
      assert conn.resp_body =~ "<"
    else
      assert conn.status == 404
      assert conn.resp_body =~ "npm run build"
    end
  end

  describe "the bundle's static files" do
    setup do
      dist = Path.join(System.tmp_dir!(), "shuttle-static-#{System.unique_integer([:positive])}")
      File.mkdir_p!(Path.join(dist, "assets"))
      File.mkdir_p!(Path.join(dist, "fonts"))
      File.write!(Path.join(dist, "assets/index-AbCd1234.js"), "plain")
      File.write!(Path.join(dist, "assets/index-AbCd1234.js.gz"), "gzipped")
      File.write!(Path.join(dist, "assets/index-AbCd1234.js.br"), "brotli")
      File.write!(Path.join(dist, "fonts/initials.otf"), "font")
      File.write!(Path.join(dist, "fonts/initials.otf.gz"), "gzipped font")

      Shuttle.Test.Env.put_env("SHUTTLE_UI_DIST", dist)
      on_exit(fn -> File.rm_rf(dist) end)
      {:ok, dist: dist}
    end

    test "a hashed asset is served precompressed and cached for good" do
      conn =
        local_conn()
        |> put_req_header("accept-encoding", "gzip, deflate, br")
        |> get("/assets/index-AbCd1234.js")

      assert conn.status == 200
      assert conn.resp_body == "brotli"
      assert get_resp_header(conn, "content-encoding") == ["br"]
      assert get_resp_header(conn, "cache-control") == ["public, max-age=31536000, immutable"]

      gzip =
        local_conn()
        |> put_req_header("accept-encoding", "gzip")
        |> get("/assets/index-AbCd1234.js")

      assert gzip.resp_body == "gzipped"
      assert get_resp_header(gzip, "content-encoding") == ["gzip"]

      assert get(local_conn(), "/assets/index-AbCd1234.js").resp_body == "plain"
    end

    test "a page is the pages document at its one-segment path, whatever names its fiber", %{
      dist: dist
    } do
      File.write!(Path.join(dist, "index.html"), "the board")
      File.write!(Path.join(dist, "pages.html"), "the pages")
      conn = get(local_conn(), "/thread?f=01J00000000000000000000000@hub&in=rex")
      assert {conn.status, conn.resp_body} == {200, "the pages"}
      assert get_resp_header(conn, "content-type") |> List.first() =~ "text/html"
      assert get(local_conn(), "/").resp_body == "the board"

      # A trailing slash would put the bundle's relative assets under /thread/ or /desk/.
      slash = get(local_conn(), "/thread/?f=01J00000000000000000000000@hub")
      assert redirected_to(slash) == "/thread?f=01J00000000000000000000000@hub"
      assert redirected_to(get(local_conn(), "/thread/")) == "/thread"

      desk = get(local_conn(), "/desk?in=rex")
      assert {desk.status, desk.resp_body} == {200, "the pages"}
      assert get_resp_header(desk, "content-type") |> List.first() =~ "text/html"
      assert redirected_to(get(local_conn(), "/desk/")) == "/desk"
      assert redirected_to(get(local_conn(), "/desk/?in=rex")) == "/desk?in=rex"

      map = get(local_conn(), "/map?in=rex")
      assert {map.status, map.resp_body} == {200, "the pages"}
      assert get_resp_header(map, "content-type") |> List.first() =~ "text/html"
      assert redirected_to(get(local_conn(), "/map/")) == "/map"
      assert redirected_to(get(local_conn(), "/map/?in=rex")) == "/map?in=rex"

      channels = get(local_conn(), "/channels?in=rex")
      assert {channels.status, channels.resp_body} == {200, "the pages"}
      assert redirected_to(get(local_conn(), "/channels/")) == "/channels"

      queue = get(local_conn(), "/queue?in=rex")
      assert {queue.status, queue.resp_body} == {200, "the pages"}
      assert redirected_to(get(local_conn(), "/queue/")) == "/queue"

      # pages.html emits a weak ETag and answers 304 Not Modified on a matching If-None-Match.
      [etag] = get_resp_header(desk, "etag")
      assert get_resp_header(desk, "cache-control") == ["no-cache"]

      not_mod =
        local_conn()
        |> put_req_header("if-none-match", etag)
        |> get("/desk?in=rex")

      assert not_mod.status == 304
      assert not_mod.resp_body == ""

      # sw.js is served as a root static file for the pages Service Worker.
      File.write!(Path.join(dist, "sw.js"), "// sw")
      sw = get(local_conn(), "/sw.js")
      assert {sw.status, sw.resp_body} == {200, "// sw"}
    end

    test "an unhashed file is served precompressed and revalidated" do
      conn =
        local_conn() |> put_req_header("accept-encoding", "gzip") |> get("/fonts/initials.otf")

      assert conn.status == 200
      assert conn.resp_body == "gzipped font"
      assert get_resp_header(conn, "cache-control") == ["public"]
    end
  end
end
