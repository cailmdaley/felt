defmodule Shuttle.Local do
  @moduledoc "Local observations and execution have their own restart budget."
  use Supervisor
  def start_link(children), do: Supervisor.start_link(__MODULE__, children, name: __MODULE__)
  @impl true
  def init(children), do: Supervisor.init(children, strategy: :one_for_one)
end

defmodule Shuttle.VoiceServices do
  @moduledoc """
  Dictation, speech and the Rex focus follower.

  They wrap desktop programs and are optional to the board. A crash loop stays
  in here: past the restart budget the group stops with reason `:shutdown`,
  which a `:transient` child is not restarted for, so voice is off until the
  next daemon start and everything else runs on. A `:permanent` group would be
  restarted into the same loop and spend the daemon's budget after all.
  """
  use Supervisor, restart: :transient
  def start_link(children), do: Supervisor.start_link(__MODULE__, children, name: __MODULE__)
  @impl true
  def init(children),
    do: Supervisor.init(children, strategy: :one_for_one, max_restarts: 10, max_seconds: 10)
end

defmodule Shuttle.Fleet do
  @moduledoc "Fleet discovery and follower failures don't spend local children's restart budget."
  use Supervisor
  def start_link(children), do: Supervisor.start_link(__MODULE__, children, name: __MODULE__)
  @impl true
  def init(children), do: Supervisor.init(children, strategy: :one_for_one)
end
