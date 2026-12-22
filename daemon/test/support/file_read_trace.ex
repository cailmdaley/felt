defmodule Shuttle.Test.FileReadTrace do
  @moduledoc """
  Observe whole-file reads on the request process, not the test adapter's
  pread, or the calls of another one-argument function.
  """

  def run(fun, {module, _name, 1} = function \\ {Shuttle.FS, :read, 1}) do
    parent = self()
    # A pattern set on a module nobody has called yet matches nothing.
    Code.ensure_loaded!(module)
    :erlang.trace_pattern(function, true, [:local])

    worker =
      spawn(fn ->
        receive do
          :run ->
            result = fun.()
            ref = :erlang.trace_delivered(self())

            receive do
              {:trace_delivered, _, ^ref} -> :ok
            end

            send(parent, {:result, self(), result})
        end
      end)

    :erlang.trace(worker, true, [:call, {:tracer, parent}])
    send(worker, :run)

    try do
      collect(worker, [])
    after
      :erlang.trace_pattern(function, false, [:local])
      Process.exit(worker, :kill)
    end
  end

  defp collect(worker, reads) do
    receive do
      {:trace, ^worker, :call, {_, _, [argument]}} -> collect(worker, [argument | reads])
      {:result, ^worker, result} -> {result, Enum.reverse(reads)}
    after
      10_000 -> raise "file request did not complete"
    end
  end
end
