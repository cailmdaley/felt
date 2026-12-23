defmodule ShuttleWeb.LargeBodyParserTest do
  use ExUnit.Case, async: true

  alias ShuttleWeb.LargeBodyParser

  test "each large-body route carries its ceiling and the long read timeout down to the JSON reader" do
    for {path, length} <- LargeBodyParser.limits() do
      config = inspect(LargeBodyParser.parser_for(path), limit: :infinity)
      assert config =~ "length: #{length}"
      assert config =~ "read_timeout: #{LargeBodyParser.read_timeout()}"
    end

    assert LargeBodyParser.read_timeout() >= 120_000
  end

  test "the largest attachments and the longest text still decode" do
    data = String.duplicate("QUJD", 7_500_000)
    path = "/api/v1/deliver"

    assert %{"data" => ^data} =
             path
             |> json_post(%{data: data})
             |> LargeBodyParser.call([])
             |> Map.fetch!(:body_params)

    # An ordinary route: 8 MB in all, a line break every few words.
    text = String.duplicate("a line of a \"note\"\n", 330_000)

    assert %{"body" => ^text} =
             "/api/v1/felt-edit"
             |> json_post(%{body: text})
             |> ShuttleWeb.Endpoint.call([])
             |> Map.fetch!(:body_params)
  end

  defp json_post(path, body) do
    :post
    |> Plug.Test.conn(path, Jason.encode!(body))
    |> Map.merge(%{host: "127.0.0.1", port: 4000})
    |> Plug.Conn.put_req_header("content-type", "application/json")
  end

  test "other routes pass through untouched" do
    conn = Plug.Test.conn(:post, "/api/v1/felt-edit", "{}")
    assert LargeBodyParser.call(conn, []) == conn
  end
end
