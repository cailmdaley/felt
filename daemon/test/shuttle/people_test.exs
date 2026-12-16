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
