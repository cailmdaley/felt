defmodule Shuttle.Terminal.RexPages do
  @moduledoc """
  Thread pages beside Rex workers. With `pages` enabled in host.json
  (`Shuttle.Host.pages/0`), a live worker's window is `[chat | page]`. The page
  is a Shuttle-owned holder block labelled `rexweb shuttle`: it sets its
  terminal title to `rexweb <url>` and prints the URL as a link, and RexWeb
  draws the thread page over any block carrying that label and title. Without
  RexWeb the link is all there is.

  A launch creates the window with both blocks (`with_page/2`). `reconcile/1`
  brings every other worker Shuttle launched to that state, in the family
  sessions Shuttle created: it gives a placed worker without a page its page,
  closes every `rexweb shuttle` block there that no placed worker records (a
  late duplicate, a hidden worker's page, a shell Rex restored), and leaves a
  page the human closed closed until the worker's next launch. A human's own
  session, even one holding a claimed worker, never gets a page.
  """

  require Logger
  alias Shuttle.Rex
  alias Shuttle.Terminal.RexBindings, as: Bindings

  @label "rexweb shuttle"
  # Rex starts a layout's blocks all or none, so a launch with a page waits for
  # the page block too; a Linux remote can take ten seconds to start one.
  @launch_timeout_ms 15_000
  # A split runs off the launch path, in `Shuttle.RexView`.
  @split_timeout_ms 60_000

  @doc "The host's local HTTP base for Rex iOS in-app browser links, or nil on Unix sockets."
  def local_base do
    case Shuttle.Host.resolve() do
      {:ok, %{listen: {:tcp, _ip, port}}} -> "http://localhost:#{port}"
      _ -> nil
    end
  end

  @doc false
  def holder_script(local_base \\ local_base()) do
    base = local_base || ""

    """
    url=$1; local_base='#{base}'; stty -echo 2>/dev/null
    printf '\\033]2;rexweb %s\\007\\033[?25l\\033[2J\\033[H' "$url"
    open_url=$url
    if [ -n "$local_base" ]; then
      case "$url" in
        http://*/*|https://*/*)
          path="/${url#*://*/}"
          open_url="${local_base}${path}"
          ;;
      esac
    fi
    case "$open_url" in
      *\\?in=rex) open_url="${open_url%\\?in=rex}" ;;
      *\\?in=rex\\&*) open_url="${open_url%%\\?in=rex\\&*}?${open_url#*\\?in=rex\\&}" ;;
      *\\&in=rex) open_url="${open_url%\\&in=rex}" ;;
      *\\&in=rex\\&*) open_url="${open_url%%\\&in=rex\\&*}&${open_url#*\\&in=rex\\&}" ;;
    esac
    printf '  Shuttle · swipe or tap to open in Rex\\n\\n  \\033]8;;%s\\033\\\\Open page\\033]8;;\\033\\\\\\n' "$open_url"
    row_urls=()
    row_urls[3]="$open_url"
    if [ -n "$local_base" ]; then
      printf '\\n'
      row=5
      for pair in "Desk:${local_base}/desk" "Queue:${local_base}/queue" "Channels:${local_base}/channels" "Map:${local_base}/map"; do
        lbl=${pair%%:*}; u=${pair#*:}
        [ "$u" = "$open_url" ] && continue
        printf '  \\033]8;;%s\\033\\\\%s\\033]8;;\\033\\\\\\n' "$u" "$lbl"
        row_urls[$row]="$u"
        row=$((row + 1))
      done
    fi
    if [ -n "$local_base" ] && [ -n "${REX_BLOCK:-}" ] && { [ -t 0 ] || [ "${REX_PAGE_FORCE_READ:-}" = "1" ]; }; then
      notify_base="${local_base/localhost/127.0.0.1}"
      notify() {
        curl -sS -m 4 -X POST \\
          --data-urlencode "block_id=$REX_BLOCK" \\
          --data-urlencode "url=$2" \\
          --data-urlencode "trigger=$1" \\
          "${notify_base}/api/v1/rex/page-focus" >/dev/null 2>&1 &
      }
      printf '\\033[?1004h\\033[?1000h\\033[?1006h'
      stty raw -echo 2>/dev/null
      buf=""
      while IFS= read -rsn1 ch; do
        buf="${buf}${ch}"
        if [ "${#buf}" -gt 32 ]; then
          buf="${buf: -24}"
        fi
        case "$buf" in
          *$'\\033[I')
            buf=""
            notify focus "$open_url"
            ;;
          *$'\\033[O')
            buf=""
            ;;
          *$'\\033[<0;'*m)
            seq="${buf##*$'\\033[<0;'}"
            seq="${seq%m}"
            row="${seq#*;}"
            buf=""
            target="$open_url"
            if [[ "$row" =~ ^[0-9]+$ ]] && [ -n "${row_urls[$row]:-}" ]; then
              target="${row_urls[$row]}"
            fi
            notify tap "$target"
            ;;
        esac
      done
    fi
    while :; do IFS= read -r _ || sleep 3600; done
    """
  end

  @doc "Short content hash of the current `page-holder.sh` script."
  def holder_version(local_base \\ local_base()) do
    :crypto.hash(:sha256, holder_script(local_base))
    |> Base.encode16(case: :lower)
    |> binary_part(0, 12)
  end

  @doc """
  When `page-holder.sh` on disk predates this daemon's script (recorded by
  `page-holder.ver`), write the new script, close existing non-closed page
  holder blocks, and clear their `page_block_id`s so `RexLayout.reconcile/2`
  immediately recreates them running the new script. Fast no-op once upgraded.
  """
  def upgrade_stale_holders(runner) do
    dir = Path.join(Shuttle.data_dir(), "rex")
    holder_path = Path.join(dir, "page-holder.sh")
    ver_path = Path.join(dir, "page-holder.ver")
    version = holder_version()

    cond do
      Shuttle.FS.read(ver_path) == {:ok, version} ->
        :ok

      not Shuttle.FS.regular?(holder_path) ->
        with {:ok, _} <- holder(),
             :ok <- Shuttle.FS.write_atomic(ver_path, version),
             do: :ok

      true ->
        with {:ok, _} <- holder(),
             {:ok, doc} <- Bindings.read() do
          targets = stale_page_targets(doc)

          {closed, failed?} =
            Enum.reduce(targets, {MapSet.new(), false}, fn {sid, bid}, {acc, err?} ->
              case close(runner, sid, bid) do
                :ok -> {MapSet.put(acc, bid), err?}
                {:error, _} -> {acc, true}
              end
            end)

          with :ok <- Bindings.clear_page_blocks(closed) do
            if failed? do
              :ok
            else
              Shuttle.FS.write_atomic(ver_path, version)
            end
          end
        end
    end
  end

  defp stale_page_targets(doc) do
    section_targets =
      for section <- ["bindings", "places", "views"],
          map = doc[section],
          is_map(map),
          {_, %{"session_id" => sid, "page_block_id" => bid} = entry} <- map,
          is_binary(sid) and is_binary(bid) and entry["page_closed"] != true,
          do: {sid, bid}

    surface_targets =
      for kind <- surface_kinds(),
          %{"session_id" => sid, "page_block_id" => bid} <- [doc[Atom.to_string(kind)]],
          is_binary(sid) and is_binary(bid),
          do: {sid, bid}

    Enum.uniq(section_targets ++ surface_targets)
  end

  def label, do: @label

  @doc "Create a session with one window holding `url`'s page."
  def create_session(runner, label, window_label, url) do
    with {:ok, page} <- block(url),
         window = %{"window_label" => window_label, "layout" => %{"block" => page}},
         {:ok,
          %{
            "session_id" => "session:" <> _ = sid,
            "initial_windows" => [
              %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}
            ]
          }} <-
           Rex.create(runner, %{"label" => label, "initial_windows" => [window]},
             timeout_ms: @launch_timeout_ms
           ) do
      {:ok, sid, wid, bid}
    else
      error -> invalid(error, "session.create")
    end
  end

  @doc "Add a window holding `url`'s page to a session."
  def new_window(runner, sid, label, url) do
    with {:ok, page} <- block(url),
         window = %{"window_label" => label, "layout" => %{"block" => page}},
         {:ok, %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}} <-
           Rex.new_window(runner, sid, window, timeout_ms: @launch_timeout_ms) do
      {:ok, wid, bid}
    else
      error -> invalid(error, "new_window")
    end
  end

  @doc "Split `url`'s page off to the right of a block."
  def new_split(runner, sid, anchor_id, url) do
    with {:ok, page} <- block(url),
         {:ok, %{"block_ids" => ["block:" <> _ = page_id]}} <-
           Rex.call(
             runner,
             "session.new_split",
             %{
               "anchor_id" => anchor_id,
               "direction" => "horizontal",
               "side" => "after",
               "ratio" => 0.5,
               "layout" => %{"block" => page},
               "focus" => false
             },
             session: sid,
             timeout_ms: @split_timeout_ms
           ) do
      {:ok, page_id}
    else
      error -> invalid(error, "split")
    end
  end

  defp invalid({:ok, reply}, call),
    do: {:error, {:unknown, "invalid Rex #{call} reply: #{inspect(reply)}"}}

  defp invalid(error, _call), do: error

  @doc "Whether a Rex block is a page holder."
  def page?(block), do: block["label"] == @label

  @doc "The thread page's URL for a fiber on this daemon's host."
  def url(base, uid, host_id \\ Shuttle.Poller.own_host_id()),
    do: "#{base}/thread?f=#{enc(uid)}@#{enc(host_id)}&in=rex"

  @surfaces [desk: "Desk", map: "Fleet Map", channels: "Channels", queue: "Queue"]

  @doc """
  The global pages, in tab order with their labels. Rex holds them as the
  windows of one Desk session, the Desk first; each page is served at
  `/<kind>`.
  """
  def surfaces, do: @surfaces

  @doc "The kinds of `surfaces/0`."
  def surface_kinds, do: Keyword.keys(@surfaces)

  @doc "A global page's URL in Rex."
  def surface_url(base, kind), do: "#{base}/#{kind}?in=rex"

  defp enc(part), do: URI.encode_www_form(part)

  @doc """
  The launch spec with the worker's window split `[chat | page]`, and the
  timeout its creation needs; the spec unchanged with pages off or no uid.
  """
  def with_page(spec, uid) do
    with {:ok, %{base: base}} <- Shuttle.Host.pages(),
         true <- is_binary(uid),
         {:ok, page} <- block(url(base, uid)) do
      spec =
        update_in(spec, ["initial_windows", Access.at(0), "layout"], fn chat ->
          %{
            "split" => %{
              "direction" => "horizontal",
              "ratio" => 0.5,
              "before" => chat,
              "after" => %{"block" => page}
            }
          }
        end)

      {spec, [timeout_ms: @launch_timeout_ms]}
    else
      _ -> {spec, []}
    end
  end

  defp block(url) do
    with {:ok, holder} <- holder() do
      {:ok,
       %{
         "flavor" => "com.superlogical.terminal.shell",
         "label" => @label,
         "options" => %{
           "shell" => "none",
           "command" => ["bash", holder, url],
           "exit" => %{"on_completion" => false}
         }
       }}
    end
  end

  defp holder do
    dir = Path.join(Shuttle.data_dir(), "rex")
    path = Path.join(dir, "page-holder.sh")
    ver_path = Path.join(dir, "page-holder.ver")
    script = holder_script()

    if Shuttle.FS.read(path) == {:ok, script} do
      {:ok, path}
    else
      fresh? = not Shuttle.FS.regular?(path)

      with :ok <- Shuttle.FS.mkdir_p(dir),
           :ok <- Shuttle.FS.chmod(dir, 0o700),
           :ok <- Shuttle.FS.write_atomic(path, script),
           :ok <-
             if(fresh?,
               do: Shuttle.FS.write_atomic(ver_path, holder_version()),
               else: :ok
             ),
           do: {:ok, path}
    end
  end

  @doc """
  Close a worker's page after its block left the view, so the page's window
  closes with it. `place` and `reconcile/1` give it a page again.
  """
  def close_for(runner, sid, bid) do
    with {:ok, doc} <- Bindings.read() do
      case Enum.find(doc["bindings"], fn {_, b} -> b["block_id"] == bid end) do
        {name, %{"page_block_id" => page} = b} ->
          with :ok <- close(runner, sid, page),
               do: Bindings.put_page(name, b, %{"page_block_id" => nil})

        _ ->
          :ok
      end
    end
  end

  @doc """
  Bring every family session's pages to the state the bindings and the flag
  ask for. Returns `{:error, problems}` naming an invalid `pages` setting and
  the sessions it could not reconcile; the caller decides what to log.
  """
  def reconcile(runner) do
    {pages, problems} =
      case Shuttle.Host.pages() do
        {:ok, pages} -> {pages, []}
        nil -> {nil, []}
        {:error, message} -> {nil, [message]}
      end

    with {:ok, doc} <- Bindings.read() do
      # With pages off and none recorded there is nothing to look at.
      failures =
        if pages != nil or Enum.any?(doc["bindings"], fn {_, b} -> b["page_block_id"] end) do
          for {root, sid} <- doc["families"] || %{},
              result =
                Shuttle.Terminal.Rex.family_lock(root, fn ->
                  reconcile_session(runner, sid, pages)
                end),
              result not in [:ok, {:error, :not_found}],
              do: {sid, result}
        else
          []
        end

      if problems ++ failures == [], do: :ok, else: {:error, problems ++ failures}
    end
  end

  defp reconcile_session(runner, sid, pages) do
    with {:ok, doc} <- Bindings.read(),
         {:ok, blocks} <- Rex.blocks(runner, sid) do
      placed =
        Map.new(blocks, &{&1["block_id"], &1["window_id"]})
        |> Map.reject(fn {_, wid} -> wid == nil end)

      bound =
        for {name, b} <- doc["bindings"],
            b["session_id"] == sid and is_binary(b["family"]),
            Map.has_key?(placed, b["block_id"]),
            do: {name, b}

      keep =
        if pages,
          do: MapSet.new(bound, fn {_, b} -> b["page_block_id"] end),
          else: MapSet.new()

      with :ok <- close_strays(runner, sid, doc, blocks, keep) do
        if pages, do: ensure(runner, sid, bound, placed, pages.base), else: :ok
      end
    end
  end

  defp close_strays(runner, sid, doc, blocks, keep) do
    each(blocks, fn block ->
      if page?(block) and not MapSet.member?(keep, block["block_id"]) do
        with :ok <- close(runner, sid, block["block_id"]) do
          case Enum.find(doc["bindings"], fn {_, b} ->
                 b["page_block_id"] == block["block_id"]
               end) do
            {name, b} -> Bindings.put_page(name, b, %{"page_block_id" => nil})
            nil -> :ok
          end
        end
      else
        :ok
      end
    end)
  end

  defp ensure(runner, sid, bound, placed, base) do
    each(bound, fn {name, b} ->
      cond do
        b["page_block_id"] && Map.has_key?(placed, b["page_block_id"]) ->
          :ok

        # The human closed it; the next launch brings it back.
        b["page_block_id"] ->
          Bindings.put_page(name, b, %{"page_block_id" => nil, "page_closed" => true})

        b["page_closed"] ->
          :ok

        true ->
          case page_uid(name, b) do
            {:ok, uid, b} -> split(runner, sid, name, b, uid, base)
            nil -> :ok
            error -> error
          end
      end
    end)
  end

  # The fiber uid a worker's page shows: the one in its name, else its
  # fiber's, resolved once and kept in the binding as `page_uid`.
  defp page_uid(name, b) do
    with nil <- Shuttle.ULID.from_tmux(name),
         nil <- b["page_uid"],
         {:ok, %{uid: uid}} when is_binary(uid) <- Shuttle.Terminal.RexTree.resolve(b["fiber"]),
         :ok <- Bindings.put_page(name, b, %{"page_uid" => uid}) do
      {:ok, uid, Map.put(b, "page_uid", uid)}
    else
      uid when is_binary(uid) -> {:ok, uid, b}
      {:error, _} = error -> error
      _ -> nil
    end
  end

  defp split(runner, sid, name, b, uid, base) do
    with {:ok, page_id} <- new_split(runner, sid, b["block_id"], url(base, uid)),
         do: Bindings.put_page(name, b, %{"page_block_id" => page_id})
  end

  defp close(runner, sid, bid),
    do: Rex.gone_ok(Rex.call(runner, "block.close", %{"block_id" => bid}, session: sid))

  defp each(items, fun) do
    Enum.reduce_while(items, :ok, fn item, :ok ->
      case fun.(item) do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end
end
