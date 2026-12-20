defmodule Shuttle.PhoneAudioRelay do
  @moduledoc """
  Selects the recorder for an audio upgrade without silently falling back to
  another host. Forwarded upgrades carry a launch identity and admit one hop.
  """
  alias Shuttle.Remote

  def route(params, opts \\ []) do
    recorder = params["recorder"]

    cond do
      not is_binary(params["launch"]) or params["launch"] == "" ->
        {:error, :launch_required}

      params["relay"] == "1" and (not is_binary(recorder) or recorder == "") ->
        {:error, :wrong_recorder}

      true ->
        case Shuttle.OriginRouter.route_host(recorder, opts) do
          :local ->
            # route_host also accepts aliases/missing selectors; a forwarded
            # request must name this daemon, not one of those aliases.
            own = Keyword.get_lazy(opts, :own_host_id, &Shuttle.Poller.own_host_id/0)

            if params["relay"] == "1" and recorder != own,
              do: {:error, :wrong_recorder},
              else: {:local, params["launch"]}

          {:remote, remote} ->
            cond do
              params["relay"] == "1" ->
                {:error, :wrong_recorder}

              not is_binary(params["launch"]) or params["launch"] == "" ->
                {:error, :launch_required}

              true ->
                query =
                  %{
                    "recorder" => remote.name,
                    "launch" => params["launch"],
                    "relay" => "1"
                  }
                  |> maybe_put("codec", params["codec"])
                  |> URI.encode_query()

                {:remote, Remote.url_for(remote, "/api/v1/voice/audio") <> "?" <> query}
            end

          {:error, reason} ->
            {:error, reason}
        end
    end
  end

  defp maybe_put(map, key, val) when is_binary(val) and val != "", do: Map.put(map, key, val)
  defp maybe_put(map, _key, _val), do: map
end
