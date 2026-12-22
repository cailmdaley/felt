defmodule Shuttle.ConfigFilesTest do
  @moduledoc """
  `Shuttle.ConfigFiles` — the six operator files as addressable bytes.

  Every test points ALL FIVE `*_FILE` env vars at throwaway paths and clears the
  two compact `SHUTTLE_STORES` / `SHUTTLE_PROJECTS` forms, so nothing here can read or
  write the developer's real `~/.config/shuttle/` — nor the suite-wide fixtures
  `test_helper.exs` pins `SHUTTLE_AGENTS_FILE` / `SHUTTLE_REMOTES_FILE` at, which this
  module would otherwise happily overwrite.

  Shuttle's `validate/2` shell-outs for `:remotes` / `:agents` / `:host` are
  stubbed at the shared `:felt_runner` seam, so a real CLI on the developer's
  PATH never decides whether these tests pass.
  """
  use ExUnit.Case, async: true

  alias Shuttle.ConfigFiles

  # Each file's path override, in `ConfigFiles.ids/0` order.
  @file_vars [
    stores: "SHUTTLE_STORES_FILE",
    projects: "SHUTTLE_PROJECTS_FILE",
    agents: "SHUTTLE_AGENTS_FILE",
    remotes: "SHUTTLE_REMOTES_FILE",
    host: "SHUTTLE_HOST_CONFIG_FILE",
    voice: "SHUTTLE_VOICE_FILE"
  ]

  # The two compact comma-separated forms — the only ones that exist.
  @compact_vars [stores: "SHUTTLE_STORES", projects: "SHUTTLE_PROJECTS"]

  @stores_doc ~s({"version":1,"felt_stores":["/tmp/one","/tmp/two"]})

  # A runner that records each CLI call — argv, the env override, and the
  # bytes staged at the path that override names AT CALL TIME — and answers
  # from a script. The staged read has to happen inside `cmd/3`: the candidate
  # is deleted the moment `validate/2` returns, which is the point of test
  # "cleans up the candidate".
  defmodule MockFelt do
    @behaviour Shuttle.Runner

    use Agent

    def start_link(_ \\ []),
      do:
        Agent.start_link(
          fn -> %{reply: fn _call -> {"", 0} end, calls: []} end,
          name: __MODULE__
        )

    @doc "Script the reply. `fun` receives the recorded call, so it can echo the candidate's path."
    def reply_with(fun), do: Agent.update(__MODULE__, &Map.put(&1, :reply, fun))

    def calls, do: Agent.get(__MODULE__, & &1.calls)
    def last, do: calls() |> List.last()

    @impl true
    def cmd(command, args, opts) do
      tmp =
        Enum.find_value(Keyword.get(opts, :env, []), fn {var, path} ->
          if String.ends_with?(var, "_FILE"), do: path
        end)

      call = %{
        command: command,
        args: args,
        env: Keyword.get(opts, :env, []),
        opts: opts,
        tmp: tmp,
        staged: tmp && File.read(tmp)
      }

      Agent.update(__MODULE__, fn state -> %{state | calls: state.calls ++ [call]} end)
      Agent.get(__MODULE__, & &1.reply).(call)
    end
  end

  setup do
    dir =
      Path.join(System.tmp_dir!(), "shuttle-config-files-#{System.unique_integer([:positive])}")

    File.mkdir_p!(dir)

    paths =
      Map.new(@file_vars, fn {id, var} ->
        path = Path.join(dir, "#{id}.json")
        Shuttle.Test.Env.put_env(var, path)
        {id, Path.expand(path)}
      end)

    # The compact forms win over the files ENTIRELY, so an operator shell
    # exporting one would leak into every `env_override` assertion below.
    Enum.each(@compact_vars, fn {_id, var} -> Shuttle.Test.Env.delete_env(var) end)

    Shuttle.Test.Env.put_app_env(:felt_runner, MockFelt)
    start_supervised!(MockFelt)

    on_exit(fn -> File.rm_rf(dir) end)

    {:ok, dir: dir, paths: paths}
  end

  test "settings writes and deletes invalidate a warm runtime snapshot", %{paths: paths} do
    assert {:error, :enoent} = Shuttle.RuntimeDocuments.read(paths[:stores])
    assert {:ok, _} = ConfigFiles.write(:stores, @stores_doc)
    assert {:ok, @stores_doc} = Shuttle.RuntimeDocuments.read(paths[:stores])
    assert {:ok, _} = ConfigFiles.write(:stores, "")
    assert {:error, :enoent} = Shuttle.RuntimeDocuments.read(paths[:stores])
  end

  describe "parse_id/1" do
    test "accepts the six file stems, which are also `ids/0`" do
      assert ConfigFiles.parse_id("stores") == {:ok, :stores}
      assert ConfigFiles.parse_id("projects") == {:ok, :projects}
      assert ConfigFiles.parse_id("agents") == {:ok, :agents}
      assert ConfigFiles.parse_id("remotes") == {:ok, :remotes}
      assert ConfigFiles.parse_id("host") == {:ok, :host}

      assert ConfigFiles.parse_id("voice") == {:ok, :voice}
      assert ConfigFiles.ids() == [:stores, :projects, :agents, :remotes, :host, :voice]
    end

    test "rejects anything it does not name" do
      for raw <- ["", "store", "Stores", "stores.json", "remotes ", "hosts", "../stores"] do
        assert ConfigFiles.parse_id(raw) == :error, "expected #{inspect(raw)} to be refused"
      end
    end
  end

  describe "path/1" do
    test "honours each file's own *_FILE override", %{paths: paths} do
      for id <- ConfigFiles.ids() do
        assert ConfigFiles.path(id) == paths[id]
      end
    end

    test "falls back to ~/.config/shuttle/<stem>.json when nothing overrides it" do
      Enum.each(@file_vars, fn {_id, var} -> Shuttle.Test.Env.delete_env(var) end)
      resolved = Map.new(ConfigFiles.ids(), &{&1, ConfigFiles.path(&1)})

      assert resolved == %{
               stores: Path.expand("~/.config/shuttle/stores.json"),
               projects: Path.expand("~/.config/shuttle/projects.json"),
               agents: Path.expand("~/.config/shuttle/agents.json"),
               remotes: Path.expand("~/.config/shuttle/remotes.json"),
               host: Path.expand("~/.config/shuttle/host.json"),
               voice: Path.expand("~/.config/shuttle/voice.json")
             }
    end
  end

  describe "summary/1" do
    test "a file that does not exist is a state, not a failure", %{paths: paths} do
      assert ConfigFiles.summary(:remotes) == %{
               id: :remotes,
               path: paths[:remotes],
               exists: false,
               size: 0,
               updated_at: nil,
               env_override: nil,
               digest: nil
             }
    end

    test "a present file reports its real size and mtime", %{paths: paths} do
      File.write!(paths[:stores], @stores_doc)

      summary = ConfigFiles.summary(:stores)

      assert summary.exists == true
      assert summary.size == byte_size(@stores_doc)
      assert is_integer(summary.updated_at)
      assert summary.updated_at == File.stat!(paths[:stores], time: :posix).mtime
    end

    test "names the compact env form overriding a path-list file" do
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", "/tmp/a,/tmp/b")
      Shuttle.Test.Env.put_env("SHUTTLE_PROJECTS", "/tmp/c")

      assert ConfigFiles.summary(:stores).env_override == %{
               var: "SHUTTLE_STORES",
               value: "/tmp/a,/tmp/b"
             }

      assert ConfigFiles.summary(:projects).env_override == %{
               var: "SHUTTLE_PROJECTS",
               value: "/tmp/c"
             }
    end

    test "the fleet and agent files never report one — they have no compact form" do
      # Even with same-named variables exported, which a confused operator will
      # do sooner or later: `SHUTTLE_REMOTES` is not a thing shuttle reads, and
      # saying it overrode the file would be a lie in the other direction.
      Shuttle.Test.Env.put_env("SHUTTLE_REMOTES", "/tmp/a,/tmp/b")
      Shuttle.Test.Env.put_env("SHUTTLE_AGENTS", "/tmp/c")

      assert ConfigFiles.summary(:remotes).env_override == nil
      assert ConfigFiles.summary(:agents).env_override == nil
    end
  end

  describe "digest/1" do
    test "is a content hash that moves with the bytes, and nil when there is no file", %{
      paths: paths
    } do
      assert ConfigFiles.digest(:stores) == nil

      File.write!(paths[:stores], @stores_doc)
      digest = ConfigFiles.digest(:stores)

      assert digest == :crypto.hash(:sha256, @stores_doc) |> Base.encode16(case: :lower)
      assert ConfigFiles.summary(:stores).digest == digest

      # An mtime is second-granular; a hash is not. Two writes inside the same
      # second must still read as two different files.
      File.write!(paths[:stores], ~s({"version":1,"felt_stores":["/tmp/three"]}))
      refute ConfigFiles.digest(:stores) == digest
    end
  end

  describe "read/1" do
    test "an absent file reads as empty text rather than an error", %{paths: paths} do
      assert {:ok, file} = ConfigFiles.read(:remotes)
      assert file.text == ""
      assert file.exists == false
      assert file.path == paths[:remotes]
    end

    test "a present file reads its bytes verbatim, alongside its summary row", %{paths: paths} do
      File.write!(paths[:agents], @stores_doc)

      assert {:ok, file} = ConfigFiles.read(:agents)
      assert file.text == @stores_doc
      assert file.exists == true
      assert file.size == byte_size(@stores_doc)
    end
  end

  describe "write/2" do
    test "commits atomically, leaving no staging file behind", %{dir: dir, paths: paths} do
      assert {:ok, file} = ConfigFiles.write(:stores, @stores_doc)

      assert file.text == @stores_doc
      assert file.exists == true
      assert File.read!(paths[:stores]) == @stores_doc
      # The whole directory, not just `<path>.tmp` — what matters is that the
      # staging copy is gone, whatever it was called.
      assert File.ls!(dir) == ["stores.json"]
    end

    test "leaves no staging file behind when the commit itself fails", %{dir: dir, paths: paths} do
      # A directory where the file belongs: the staging write succeeds and the
      # rename onto it cannot, which is the only branch that can strand one.
      File.mkdir_p!(paths[:stores])

      assert {:error, message} = ConfigFiles.write(:stores, @stores_doc)
      assert message =~ paths[:stores]
      assert File.ls!(dir) == ["stores.json"]
    end

    test "whitespace-only text removes the file", %{paths: paths} do
      File.write!(paths[:remotes], @stores_doc)

      assert {:ok, file} = ConfigFiles.write(:remotes, "  \n\t ")
      assert file.exists == false
      assert file.text == ""
      assert file.size == 0
      assert file.digest == nil
      refute File.exists?(paths[:remotes])
    end

    test "removing a file that is already absent is a success, not an error" do
      assert {:ok, file} = ConfigFiles.write(:remotes, "")
      assert file.exists == false
    end

    test "a refused write leaves the file byte-identical", %{dir: dir, paths: paths} do
      File.write!(paths[:stores], @stores_doc)

      assert {:error, _} = ConfigFiles.write(:stores, ~s({"felt_stores":["/tmp/one",42]}))

      assert File.read!(paths[:stores]) == @stores_doc
      assert File.ls!(dir) == ["stores.json"]
    end
  end

  describe "write/3 with an expected digest" do
    @other_doc ~s({"version":1,"felt_stores":["/tmp/other"]})
    @replacement ~s({"version":1,"felt_stores":["/tmp/new"]})

    # The precondition is "the editor read what is on disk now": it commits
    # exactly when the file the editor read (`nil` for none) is the file there,
    # for a write and a removal alike. Every refusal leaves the disk untouched
    # and names the situation — gone, or changed.
    test "commits iff the expected digest names the file as it is now, absence included", %{
      paths: paths
    } do
      path = paths[:stores]

      digests =
        Map.new([@stores_doc, @other_doc], fn doc ->
          File.write!(path, doc)
          {doc, ConfigFiles.digest(:stores)}
        end)

      # What the editor read, and each form its digest arrives in: an editor
      # that read no file sends `nil`, or `""` from a form field.
      expectations = [
        {nil, nil},
        {nil, ""},
        {@stores_doc, digests[@stores_doc]},
        {@other_doc, digests[@other_doc]}
      ]

      for on_disk <- [nil, @stores_doc, @other_doc],
          {read, expected} <- expectations,
          text <- [@replacement, ""] do
        row =
          "on disk #{inspect(on_disk)}, read #{inspect(read)} (sent #{inspect(expected)}), text #{inspect(text)}"

        if on_disk, do: File.write!(path, on_disk), else: File.rm_rf!(path)

        result = ConfigFiles.write(:stores, text, expected_digest: expected)
        after_write = if File.exists?(path), do: File.read!(path)

        if read == on_disk do
          assert {:ok, file} = result, row
          assert file.text == text, row
          assert after_write == if(text == "", do: nil, else: text), row
        else
          assert {:conflict, message} = result, row

          assert message =~
                   if(on_disk,
                     do: "changed since you opened it",
                     else: "was deleted since you opened it"
                   ),
                 row

          assert after_write == on_disk, row
        end
      end
    end

    test "the default is :any — last-write-wins, for a caller that said nothing", %{paths: paths} do
      File.write!(paths[:stores], @stores_doc)

      assert {:ok, _} = ConfigFiles.write(:stores, "[]")
      assert File.read!(paths[:stores]) == "[]"
    end
  end

  describe "validate/2" do
    test "rejects text that is not JSON at all" do
      for id <- ConfigFiles.ids() do
        assert {:error, message} = ConfigFiles.validate(id, "{not json")
        assert message =~ "not valid JSON"
      end
    end
  end

  describe "validate/2 for the path-list files" do
    test "accepts the {version, key} document and a bare array" do
      assert ConfigFiles.validate(:stores, @stores_doc) == :ok
      assert ConfigFiles.validate(:stores, ~s(["/tmp/one","/tmp/two"])) == :ok

      assert ConfigFiles.validate(:projects, ~s({"version":1,"projects":["/tmp/talks"]})) == :ok
      assert ConfigFiles.validate(:projects, ~s([])) == :ok
    end

    test "names the index of an entry that is not a path string" do
      assert ConfigFiles.validate(:stores, ~s({"felt_stores":["/tmp/one",42]})) ==
               {:error, ~s("felt_stores"[1] is not a string — every entry must be a path)}

      assert ConfigFiles.validate(:stores, ~s({"felt_stores":[],"notes_only":[42]})) ==
               {:error, ~s("notes_only"[0] is not a string — every entry must be a path)}

      assert ConfigFiles.validate(:projects, ~s([null,"/tmp/talks"])) ==
               {:error, ~s("projects"[0] is not a string — every entry must be a path)}
    end

    test "rejects an object of the wrong shape, naming the shape it wanted" do
      assert ConfigFiles.validate(:stores, ~s({"version":1,"stores":["/tmp/one"]})) ==
               {:error,
                ~s(expected an object with a "felt_stores" array, or a bare array of paths)}

      assert ConfigFiles.validate(:stores, ~s({"felt_stores":"/tmp/one"})) ==
               {:error,
                ~s(expected an object with a "felt_stores" array, or a bare array of paths)}

      assert ConfigFiles.validate(:projects, ~s("just a string")) ==
               {:error, ~s(expected an object with a "projects" array, or a bare array of paths)}
    end

    test "refuses an allowed_signers that would check no listed store" do
      for key <- ["allowed_signer", "allowedSigners", "allowed-signers", "signers"] do
        text =
          Jason.encode!(%{"felt_stores" => ["/tmp/one"], key => %{"/tmp/one" => "/tmp/keys"}})

        assert {:error, message} = ConfigFiles.validate(:stores, text)
        assert message =~ ~s("#{key}")
        assert message =~ ~s(did you mean "allowed_signers"?)
      end

      signed = fn store ->
        Jason.encode!(%{
          "felt_stores" => ["/tmp/one"],
          "notes_only" => ["/tmp/two"],
          "comment" => "a key like no other is left alone",
          "allowed_signers" => %{store => "/tmp/keys"}
        })
      end

      assert {:error, message} = ConfigFiles.validate(:stores, signed.("/tmp/onne"))
      assert message =~ "/tmp/onne"
      assert ConfigFiles.validate(:stores, signed.("/tmp/one")) == :ok
      assert ConfigFiles.validate(:stores, signed.("/tmp/two")) == :ok
    end

    test "never shells a CLI — no CLI verb validates these path lists" do
      assert ConfigFiles.validate(:stores, @stores_doc) == :ok
      assert ConfigFiles.validate(:projects, ~s([])) == :ok
      assert MockFelt.calls() == []
    end
  end

  describe "validate/2 for Shuttle-validated files" do
    @remotes_doc ~s({"remotes":[{"name":"candide","port":4001}]})
    @agents_doc ~s({"version":1,"agents":[]})

    test "stages the candidate and points Shuttle's own *_FILE var at it" do
      assert ConfigFiles.validate(:remotes, @remotes_doc) == :ok

      call = MockFelt.last()
      assert call.command == "shuttle"
      assert call.args == ["remotes", "list", "--configured", "--json"]
      assert [{"SHUTTLE_DAEMON_CALL", "1"}, {"SHUTTLE_REMOTES_FILE", tmp}] = call.env
      assert call.opts[:timeout_ms] == 15_000
      assert call.opts[:stderr_to_stdout] == true

      # A throwaway copy, never the real file: what Shuttle reads back is exactly
      # the bytes the caller sent, and a refused edit cannot have touched disk.
      assert tmp == call.tmp
      assert String.starts_with?(tmp, Path.join(System.tmp_dir!(), "shuttle-config-check"))
      refute tmp == ConfigFiles.path(:remotes)
      assert call.staged == {:ok, @remotes_doc}
    end

    test "asks the agents verb about the agents file, under SHUTTLE_AGENTS_FILE" do
      assert ConfigFiles.validate(:agents, @agents_doc) == :ok

      call = MockFelt.last()
      assert call.args == ["agents", "--json"]
      assert [{"SHUTTLE_DAEMON_CALL", "1"}, {"SHUTTLE_AGENTS_FILE", tmp}] = call.env
      refute tmp == ConfigFiles.path(:agents)
      assert call.staged == {:ok, @agents_doc}
    end

    test "asks the host verb about the host file, under SHUTTLE_HOST_CONFIG_FILE" do
      doc = ~s({"class":"shared-multi-user"})
      assert ConfigFiles.validate(:host, doc) == :ok

      call = MockFelt.last()
      assert call.args == ["host", "--json"]
      assert [{"SHUTTLE_DAEMON_CALL", "1"}, {"SHUTTLE_HOST_CONFIG_FILE", tmp}] = call.env
      refute tmp == ConfigFiles.path(:host)
      assert call.staged == {:ok, doc}
    end

    test "a non-zero exit becomes Shuttle's stdout, verbatim" do
      MockFelt.reply_with(fn _call ->
        {~s(remote "hub-a": port 4001 already used by "hub-b"\n), 1}
      end)

      assert ConfigFiles.validate(:remotes, @remotes_doc) ==
               {:error, ~s(remote "hub-a": port 4001 already used by "hub-b")}
    end

    test "scrubs the candidate's path out of the message" do
      # Shuttle names the file it was reading, and that file is our temporary copy
      # — a path the human has never seen and cannot act on.
      MockFelt.reply_with(fn call ->
        {"#{call.tmp}: duplicate remote \"hub-a\"\n", 1}
      end)

      assert ConfigFiles.validate(:remotes, @remotes_doc) ==
               {:error, ~s(duplicate remote "hub-a")}

      MockFelt.reply_with(fn call -> {"could not read #{call.tmp} while checking", 1} end)

      assert ConfigFiles.validate(:remotes, @remotes_doc) ==
               {:error, "could not read the file while checking"}
    end

    test "a path MID-SENTENCE is replaced, not excised with the colon after it" do
      # The two validators put the path in different places, and the scrub used
      # to strip `"<tmp>: "` wherever it appeared. That is right for the fleet
      # reader, whose path leads the line, and wrong for the agent one, whose
      # path sits inside a clause: `parsing <tmp>: unsupported version 99`
      # became `parsing unsupported version 99`, eating the colon that held the
      # sentence together — so the one guarantee five docs make about these
      # refusals ("the CLI's own sentence, verbatim") was false for that file.
      MockFelt.reply_with(fn call ->
        {"loading agent registry: parsing #{call.tmp}: unsupported version 99\n", 1}
      end)

      assert ConfigFiles.validate(:agents, ~s({"version": 99})) ==
               {:error, "loading agent registry: parsing the file: unsupported version 99"}
    end

    test "cleans up the candidate whether Shuttle accepts or refuses" do
      assert ConfigFiles.validate(:remotes, @remotes_doc) == :ok
      accepted = MockFelt.last()
      assert accepted.staged == {:ok, @remotes_doc}
      refute File.exists?(accepted.tmp)

      MockFelt.reply_with(fn _call -> {"nope", 1} end)
      assert {:error, "nope"} = ConfigFiles.validate(:remotes, @remotes_doc)
      refused = MockFelt.last()
      assert refused.staged == {:ok, @remotes_doc}
      refute File.exists?(refused.tmp)
    end

    # Catches a fixed staging directory, which on a shared machine belongs to
    # the first user whose daemon made it: everyone else's saves then fail.
    test "stages a file only this user can read, in no directory of its own" do
      test = self()

      MockFelt.reply_with(fn call ->
        send(test, {:mode, File.stat!(call.tmp).mode |> Bitwise.band(0o777)})
        {"", 0}
      end)

      assert ConfigFiles.validate(:remotes, @remotes_doc) == :ok
      assert_received {:mode, 0o600}
      assert Path.dirname(MockFelt.last().tmp) == System.tmp_dir!()
    end

    test "a refused candidate leaves the real file byte-identical", %{dir: dir, paths: paths} do
      File.write!(paths[:remotes], @remotes_doc)
      MockFelt.reply_with(fn _call -> {"nope", 1} end)

      assert {:error, "nope"} = ConfigFiles.write(:remotes, ~s({"remotes":[]}))

      assert File.read!(paths[:remotes]) == @remotes_doc
      assert File.ls!(dir) == ["remotes.json"]
    end
  end

  describe "index/0" do
    test "is one summary row per id, in reading order", %{paths: paths} do
      File.write!(paths[:stores], @stores_doc)

      rows = ConfigFiles.index()

      assert Enum.map(rows, & &1.id) == ConfigFiles.ids()
      assert Enum.map(rows, & &1.path) == Enum.map(ConfigFiles.ids(), &paths[&1])
      assert Enum.map(rows, & &1.exists) == [true, false, false, false, false, false]
    end
  end
end
