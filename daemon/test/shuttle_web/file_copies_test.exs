defmodule ShuttleWeb.FileCopiesTest do
  # 1 Jan 2027: opening an image in Quick Look took 10 to 15 s on a Mac 215 ms
  # from the file's host, though the page already showed it: each request
  # brought the whole file again.
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Shuttle.Test.ForwardStub
  import Phoenix.ConnTest
  import Plug.Conn
  alias Shuttle.Test.{Env, StubGetFileClient}

  @endpoint ShuttleWeb.Endpoint
  @moduletag :tmp_dir
  @url "/api/v1/file?path=%2Fplots%2Ffit.png&origin=candide"

  setup %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    stub_forward("candide", "http://localhost:4001", answer(200, "one", "first"))
    :ok
  end

  defp answer(status, tag, body),
    do: {:ok, status, [{"etag", ~s(W/"#{tag}")}], "image/png", body}

  defp show(headers \\ []),
    do: get(Enum.reduce(headers, api_conn(), fn {k, v}, c -> put_req_header(c, k, v) end), @url)

  test "a file shown again crosses as a question, and a rewritten one as its new bytes" do
    assert show().resp_body == "first"
    assert StubGetFileClient.last().headers == []

    StubGetFileClient.set_response(answer(304, "one", ""))
    again = show()
    assert {again.status, again.resp_body} == {200, "first"}
    assert get_resp_header(again, "content-type") == ["image/png"]
    assert StubGetFileClient.last().headers == [{"if-none-match", ~s(W/"one")}]

    # A browser that holds these bytes gets none.
    held = show([{"if-none-match", ~s(W/"one")}])
    assert {held.status, held.resp_body} == {304, ""}

    StubGetFileClient.set_response(answer(200, "two", "second"))
    assert show([{"if-none-match", ~s(W/"one")}]).resp_body == "second"
    StubGetFileClient.set_response(answer(304, "two", ""))
    assert show().resp_body == "second"
  end

  test "a refusal is relayed though a copy is here, and a range is never answered from it" do
    show()
    StubGetFileClient.set_response({:ok, 404, [], "text/plain", "gone"})
    assert show().status == 404

    StubGetFileClient.set_response({:ok, 206, [], "image/png", "fi"})
    assert show([{"range", "bytes=0-1"}]).resp_body == "fi"
    assert StubGetFileClient.last().headers == [{"range", "bytes=0-1"}]
  end

  test "the oldest copies go when they pass the limit", %{tmp_dir: dir} do
    show()
    [name] = File.ls!(Path.join(dir, "cache/files"))
    old = Path.join(dir, "cache/files/" <> name)
    File.touch!(old, 1_000_000_000)
    size = File.stat!(old).size
    File.cp!(old, old <> "-new")

    ShuttleWeb.FileCopies.prune(size)
    assert File.ls!(Path.join(dir, "cache/files")) == [name <> "-new"]
  end
end
