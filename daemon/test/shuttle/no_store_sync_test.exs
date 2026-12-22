defmodule Shuttle.NoStoreSyncTest do
  use ExUnit.Case, async: true

  @daemon_lib Path.expand("../../lib", __DIR__)

  # The commit-signature gate reads history with git and refuses every verb that
  # could write; nothing else in the daemon runs git.
  @git_reader "shuttle/commit_signature.ex"

  test "only CommitSignature runs git, and only StoreSync runs felt sync --ff-only" do
    violations =
      @daemon_lib
      |> Path.join("**/*.ex")
      |> Path.wildcard()
      |> Enum.reject(&String.ends_with?(&1, "shuttle.gen_version.ex"))
      |> Enum.flat_map(fn path ->
        source = File.read!(path)
        store_sync? = String.ends_with?(path, "shuttle/store_sync.ex")

        checks =
          [
            {~r/Shuttle\.Runner\.run\(\s*"git"|Runner\.run\(\s*"git"/, "runner git command"},
            {~r/Shuttle\.Felt\.run\(\s*\[.*?"sync"/s, "direct Shuttle.Felt sync command"}
          ] ++
            if(String.ends_with?(path, @git_reader),
              do: [],
              else: [{~r/\.cmd\(\s*"git"/, "git command"}]
            ) ++
            if store_sync? do
              # StoreSync may only invoke `felt ... sync --ff-only`, never `--push` or plain sync.
              [{~r/"--push"/, "StoreSync push flag"}]
            else
              [{~r/"sync"\s*,\s*"--ff-only"/, "sync --ff-only outside StoreSync"}]
            end

        for {pattern, label} <- checks, Regex.match?(pattern, source), do: {path, label}
      end)

    # One call site, behind the verb check.
    reader = File.read!(Path.join(@daemon_lib, @git_reader))
    assert [_] = Regex.scan(~r/\.cmd\(\s*"git"/, reader)
    assert reader =~ "verb in @read_only_verbs || raise"

    assert Path.wildcard(Path.join(@daemon_lib, "**/*.ex")) != []
    assert violations == [], "forbidden daemon commands: #{inspect(violations)}"
  end
end
