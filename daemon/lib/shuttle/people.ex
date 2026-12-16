defmodule Shuttle.People do
  @moduledoc """
  The people this host's daemon tells apart: its owner, and the people the
  owner trusts.

  Source: `~/.config/shuttle/people.json` (or `$SHUTTLE_PEOPLE_FILE`), read
  fresh on every request:

      {"owner": ["alex@example.com"],
       "trusted": [
         {"name": "sam", "logins": ["sam@example.org"], "uids": [1001],
          "doorway": "http://127.0.0.1:4020"}
       ]}

  `owner` lists the owner's own Tailscale logins. A trusted person is named by
  Tailscale logins, by Unix uids on this host, or both. A login is the name
  `tailscale serve` reports for a caller, matched without regard to case. A
  uid is a Unix account on this host other than the daemon's own, for a
  co-tenant who calls over loopback (`ShuttleWeb.CallerPlug`); it stands for
  every connection that account opens, whatever it relays, and root, which a
  system `tailscaled` runs as, cannot be named.

  `name` is the person's name in the stores the two share (their
  `felt.person`). `doorway` is where that person's own daemon listens on this
  host, a loopback port, and makes this daemon the one that hands them posts
  and messages (`Shuttle.Crossing`). It needs a uid: the port is theirs only
  while one of their accounts holds it.

  The owner reaches every route the daemon serves, a trusted person the routes
  `ShuttleWeb.TrustPlug` opens to them, and anyone else nothing.

  The file's presence turns identity checking on. With no file the daemon
  cannot tell callers apart and everyone its listener admits is the owner. A
  file that cannot be read as the shape above is `:invalid`: remote callers
  are then nobody, because guessing at a host whose operator tried to name
  people would pick the permissive answer.

  Checking stays on for the life of the daemon once it has seen a file. A
  file that then goes missing (an editor that renames the old one away before
  it writes the new, an unmounted directory) is `:invalid`, never `:off`;
  turning checking off takes removing the file and restarting the daemon.
  """

  @type person :: %{
          as: :owner | :trusted,
          name: String.t() | nil,
          uids: [pos_integer()],
          doorway: String.t() | nil
        }
  @type people :: %{optional(String.t() | pos_integer()) => person()}

  @config_env "SHUTTLE_PEOPLE_FILE"
  @default_config_path "~/.config/shuttle/people.json"
  @shape ~s({"owner": [logins], "trusted": [{"name", "logins", "uids", "doorway"}, ...]})

  @doc "Path people.json is read from: `$SHUTTLE_PEOPLE_FILE`, else `~/.config/shuttle/people.json`."
  @spec config_path() :: String.t()
  def config_path do
    case Shuttle.Env.get(@config_env) do
      v when is_binary(v) and v != "" -> Shuttle.Env.expand(v)
      _ -> Shuttle.Env.expand(@default_config_path)
    end
  end

  @doc """
  The file as it stands: `:off` when absent, `{:on, people}` keyed by
  lower-cased login and by uid, or `{:invalid, message}`.
  """
  @spec read() :: :off | {:on, people()} | {:invalid, String.t()}
  def read do
    path = config_path()
    seen = Shuttle.Env.scope_key({__MODULE__, :seen})

    case read(path) do
      :off ->
        if :persistent_term.get(seen, false),
          do:
            {:invalid,
             "#{path} is gone; put it back, or restart the daemon to turn identity checking off"},
          else: :off

      read ->
        :persistent_term.get(seen, false) || :persistent_term.put(seen, true)
        read
    end
  end

  @doc """
  The trusted people this daemon can hand a post or message to, by name:
  `%{url: doorway, uids: accounts}`.
  """
  @spec doorways() :: %{String.t() => %{url: String.t(), uids: [pos_integer()]}}
  def doorways do
    case read() do
      {:on, people} ->
        for %{doorway: url, name: name, uids: uids} when is_binary(url) <- Map.values(people),
            into: %{},
            do: {name, %{url: url, uids: uids}}

      _ ->
        %{}
    end
  end

  defp read(path) do
    # An absent file is settled by a stat: most hosts have none, and the file
    # routes keep whole-file reads off their request path.
    with {:ok, _stat} <- Shuttle.FS.stat(path),
         {:ok, content} <- Shuttle.FS.read(path) do
      with {:ok, %{} = document} <- Jason.decode(content),
           {:ok, people} <- index(document) do
        {:on, people}
      else
        {:invalid, why} -> {:invalid, "#{path}: #{why}"}
        _ -> {:invalid, "#{path}: expected #{@shape}"}
      end
    else
      {:error, :enoent} -> :off
      {:error, reason} -> {:invalid, "reading #{path}: #{Shuttle.FS.format_error(reason)}"}
    end
  end

  defp index(document) do
    with owner when is_list(owner) <- Map.get(document, "owner", []),
         trusted when is_list(trusted) <- Map.get(document, "trusted", []),
         true <- logins?(owner) do
      Enum.reduce_while(
        [
          {%{as: :owner, name: nil, uids: [], doorway: nil}, owner, []}
          | Enum.map(trusted, &trusted/1)
        ],
        {:ok, %{}},
        fn
          {person, logins, uids}, {:ok, people} ->
            add(people, person, Enum.map(logins, &String.downcase/1) ++ uids)

          :invalid, _people ->
            {:halt,
             {:invalid,
              "each trusted person needs a name and a list of logins, of uids above 0, or both; " <>
                "a doorway is http://127.0.0.1:<port> and needs a uid"}}
        end
      )
    else
      _ -> {:invalid, "expected #{@shape}"}
    end
  end

  defp trusted(entry) do
    with %{"name" => name} when is_binary(name) and name != "" <- entry,
         logins when is_list(logins) <- Map.get(entry, "logins", []),
         uids when is_list(uids) <- Map.get(entry, "uids", []),
         doorway = Map.get(entry, "doorway"),
         true <- logins?(logins),
         true <- Enum.all?(uids, &(is_integer(&1) and &1 > 0)),
         true <- doorway == nil or (doorway?(doorway) and uids != []) do
      {%{as: :trusted, name: name, uids: uids, doorway: doorway}, logins, uids}
    else
      _ -> :invalid
    end
  end

  defp doorway?(url),
    do:
      is_binary(url) and url =~ ~r|\Ahttp://127\.0\.0\.1:[1-9]\d{0,4}\z| and
        URI.parse(url).port <= 65_535

  defp logins?(logins), do: Enum.all?(logins, &(is_binary(&1) and &1 != ""))

  defp add(people, person, keys) do
    case Enum.find(keys, &Map.has_key?(people, &1)) do
      nil -> {:cont, {:ok, Map.merge(people, Map.new(keys, &{&1, person}))}}
      uid when is_integer(uid) -> {:halt, {:invalid, "uid #{uid} is listed twice"}}
      login -> {:halt, {:invalid, "login #{login} is listed twice"}}
    end
  end
end
