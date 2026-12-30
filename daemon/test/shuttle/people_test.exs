defmodule Shuttle.PeopleTest do
  # A trusted person's `doorway`: where their own daemon listens on this host.
  use ExUnit.Case, async: true

  alias Shuttle.People

  setup do
    file = Path.join(System.tmp_dir!(), "people-#{System.unique_integer([:positive])}.json")
    Shuttle.Test.Env.put_env("SHUTTLE_PEOPLE_FILE", file)
    on_exit(fn -> File.rm(file) end)
    {:ok, people_file: file}
  end

  defp write!(file, trusted),
    do: File.write!(file, Jason.encode!(%{"owner" => ["alex@example.org"], "trusted" => trusted}))

  test "a loopback doorway with a uid is the person's, by name", %{people_file: file} do
    write!(file, [
      %{"name" => "sam", "uids" => [1001, 1002], "doorway" => "http://127.0.0.1:4020"},
      %{"name" => "kim", "logins" => ["kim@example.org"]}
    ])

    assert {:on, _} = People.read()
    assert People.doorways() == %{"sam" => %{url: "http://127.0.0.1:4020", uids: [1001, 1002]}}
    assert People.doorway_kind("http://127.0.0.1:4020") == :loopback
  end

  test "a Tailscale HTTPS doorway with logins needs no uid", %{people_file: file} do
    write!(file, [
      %{
        "name" => "mira",
        "logins" => ["mira@example.org"],
        "doorway" => "https://mira-mac.tail1234.ts.net"
      },
      %{
        "name" => "noah",
        "logins" => ["noah@example.org"],
        "doorway" => "https://noah-box.tail1234.ts.net:8443"
      }
    ])

    assert {:on, _} = People.read()

    assert People.doorways() == %{
             "mira" => %{url: "https://mira-mac.tail1234.ts.net", uids: []},
             "noah" => %{url: "https://noah-box.tail1234.ts.net:8443", uids: []}
           }

    assert People.doorway_kind("https://mira-mac.tail1234.ts.net") == :tailscale
    assert People.doorway_kind("https://noah-box.tail1234.ts.net:8443") == :tailscale
  end

  test "invalid Tailscale doorways or one without logins make the file invalid", %{
    people_file: file
  } do
    for doorway <- [
          "http://mira-mac.tail1234.ts.net",
          "https://ts.net",
          "https://.ts.net",
          "https://-bad.tail.ts.net",
          "https://bad-.tail.ts.net",
          "https://bad_name.tail.ts.net",
          "https://a..b.ts.net",
          "https://mira.tail.ts.net/",
          "https://mira.tail.ts.net/api",
          "https://mira.tail.ts.net?foo=1",
          "https://mira.tail.ts.net#frag",
          "https://user:pass@mira.tail.ts.net",
          "https://mira.ts.net.evil.example",
          "https://example.org",
          "https://mira.tail.ts.net:0",
          "https://mira.tail.ts.net:65536",
          "https://mira.tail.ts.net."
        ] do
      write!(file, [
        %{"name" => "mira", "logins" => ["mira@example.org"], "doorway" => doorway}
      ])

      assert {:invalid, _} = People.read(), inspect(doorway)
      assert People.doorway_kind(doorway) == nil
      assert People.doorways() == %{}
    end

    write!(file, [
      %{"name" => "mira", "uids" => [1001], "doorway" => "https://mira-mac.tail1234.ts.net"}
    ])

    assert {:invalid, message} = People.read()
    assert message =~ "needs a login"
    assert People.doorways() == %{}
  end

  test "any other doorway, or one with only logins, makes the file invalid", %{people_file: file} do
    for doorway <- [
          "http://localhost:4020",
          "https://127.0.0.1:4020",
          "http://127.0.0.2:4020",
          "http://127.0.0.1",
          "http://127.0.0.1:0",
          "http://127.0.0.1:65536",
          "http://127.0.0.1:4020/",
          "http://127.0.0.1:4020/api",
          "http://example.org:4020",
          4020
        ] do
      write!(file, [%{"name" => "sam", "uids" => [1001], "doorway" => doorway}])
      assert {:invalid, _} = People.read(), inspect(doorway)
      assert People.doorways() == %{}
    end

    write!(file, [
      %{"name" => "sam", "logins" => ["sam@example.org"], "doorway" => "http://127.0.0.1:4020"}
    ])

    assert {:invalid, message} = People.read()
    assert message =~ "needs a uid"
  end
end
