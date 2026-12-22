defmodule Shuttle.Test.FiberWriter do
  @moduledoc "Edits a fiber document the test has read, through `Shuttle.FiberDoc.replace/3`."

  alias Shuttle.{FiberDoc, FrontmatterEdit}

  @doc """
  Apply `ops` if the document still matches `raw_fm` and `body` (or
  `:before_body`, when `body` is new), and raise otherwise.
  """
  def write!(path, raw_fm, body, ops, opts \\ []) do
    original = document(raw_fm, Keyword.get(opts, :before_body, body))

    case FiberDoc.replace(path, original, document(FrontmatterEdit.apply(raw_fm, ops), body)) do
      :ok -> :ok
      {:error, reason} -> raise reason
    end
  end

  # `raw_fm` and `body` are as `FiberDoc.read_path/1` splits them.
  defp document(raw_fm, body),
    do: "---\n" <> String.trim_trailing(raw_fm, "\n") <> "\n---" <> body
end
