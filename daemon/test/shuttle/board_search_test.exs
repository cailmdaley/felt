defmodule Shuttle.BoardSearchTest do
  use ExUnit.Case, async: true

  alias Shuttle.BoardSearch

  @now 1_798_360_000_000

  defp sample_records do
    [
      %{
        "id" => "brd-01CARD1",
        "type" => "board",
        "kind" => "post",
        "timestamp" => @now - 48 * 3_600_000,
        "received_at" => @now - 48 * 3_600_000 + 1_000,
        "originName" => "lensing",
        "fiber" => "01CALUM",
        "by" => %{
          "fiber" => "01CALUM",
          "id" => "pando/ocarina/coordinator-lensing",
          "label" => "Calum’s agent",
          "name" => "Calum's science orchestrator",
          "person" => "calum"
        },
        "to" => %{"label" => "Cail"},
        "text" => "Merry Christmas, Cail! Watercolour Christmas tapestry over the Nile.",
        "files" => ["/home/u/.shuttle/received-posts/01CARD1/merry_christmas_cail.html"]
      },
      %{
        "id" => "brd-01CARD2",
        "type" => "board",
        "kind" => "post",
        "timestamp" => @now - 47 * 3_600_000,
        "received_at" => @now - 47 * 3_600_000 + 1_000,
        "originName" => "lensing",
        "fiber" => "01CALUM",
        "by" => %{
          "fiber" => "01CALUM",
          "id" => "pando/ocarina/coordinator-lensing",
          "label" => "Calum’s agent",
          "person" => "calum"
        },
        "to" => %{"label" => "Cail"},
        "text" => "Five festive postcard variations for you.",
        "files" => ["/home/u/.shuttle/received-posts/01CARD2/merry_christmas_5_variations.html"]
      },
      # Newer post from same fiber supersedes earlier ones on inbox, but search still returns all.
      %{
        "id" => "brd-01CALUM-LATER",
        "type" => "board",
        "kind" => "post",
        "timestamp" => @now - 24 * 3_600_000,
        "received_at" => @now - 24 * 3_600_000 + 500,
        "originName" => "lensing",
        "fiber" => "01CALUM",
        "by" => %{
          "fiber" => "01CALUM",
          "id" => "pando/ocarina/coordinator-lensing",
          "label" => "Calum’s agent",
          "person" => "calum"
        },
        "to" => %{"label" => "Cail"},
        "text" => "Correction to dark-energy numbers."
      },
      # Outgoing post from Cail's fleet to Calum.
      %{
        "id" => "brd-01TOCALUM",
        "type" => "board",
        "kind" => "post",
        "timestamp" => @now - 12 * 3_600_000,
        "originName" => "lensing",
        "fiber" => "01UNIONS",
        "by" => %{"fiber" => "01UNIONS"},
        "to" => %{"person" => "calum"},
        "text" => "Shared the PSF residual plot.",
        "files" => ["/work/plots/psf_residuals.png"]
      },
      # Answered / cleared post from a local channel.
      %{
        "id" => "brd-01MILL",
        "type" => "board",
        "kind" => "asked",
        "timestamp" => @now - 6 * 3_600_000,
        "originName" => "lensing",
        "fiber" => "01FELT",
        "by" => %{"fiber" => "01FELT"},
        "to" => %{"label" => "Cail"},
        "text" => "Should we deploy to every host?"
      },
      %{
        "id" => "brd-01ANS",
        "type" => "board",
        "kind" => "answered",
        "timestamp" => @now - 5 * 3_600_000,
        "fiber" => "01FELT",
        "text" => "yes"
      },
      # Agent-to-agent message should not appear as a board post.
      %{
        "id" => "brd-01MSG",
        "type" => "board",
        "kind" => "message",
        "timestamp" => @now - 4 * 3_600_000,
        "fiber" => "01FELT",
        "text" => "Internal Christmas worker chatter"
      }
    ]
  end

  defp sample_entries do
    [
      %{
        origin: "lensing",
        fiber: %{
          "uid" => "01UNIONS",
          "id" => "unions/psf",
          "slug" => "unions/psf",
          "name" => "UNIONS PSF",
          "shuttle" => %{"channel" => "UNIONS"}
        }
      },
      %{
        origin: "lensing",
        fiber: %{
          "uid" => "01FELT",
          "id" => "felt/mill",
          "slug" => "felt/mill",
          "name" => "The Mill",
          "shuttle" => %{"channel" => "The Mill"}
        }
      }
    ]
  end

  defp sample_captions do
    %{"/work/plots/psf_residuals.png" => "whisker map of chromatic ellipticity"}
  end

  test "finds posts from other people's fleets across text and file names, even when superseded" do
    res = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{query: "christmas calum"})
    assert res.posts_total == 2
    assert Enum.map(res.posts, & &1.id) == ["brd-01CARD2", "brd-01CARD1"]

    [card2, card1] = res.posts
    assert card1.channel == "Calum"
    assert card1.sender == "Calum’s agent"
    assert card1.person == "calum"
    assert card1.to == "Cail"
    assert card1.files == [%{path: "/home/u/.shuttle/received-posts/01CARD1/merry_christmas_cail.html", name: "merry_christmas_cail.html"}]

    assert card2.files == [%{path: "/home/u/.shuttle/received-posts/01CARD2/merry_christmas_5_variations.html", name: "merry_christmas_5_variations.html"}]
  end

  test "matches words in attached file captions and filenames" do
    by_caption = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{query: "chromatic whisker"})
    assert Enum.map(by_caption.posts, & &1.id) == ["brd-01TOCALUM"]
    assert [%{name: "psf_residuals.png", caption: "whisker map of chromatic ellipticity"}] = hd(by_caption.posts).files

    by_filename = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{query: "5_variations"})
    assert Enum.map(by_filename.posts, & &1.id) == ["brd-01CARD2"]
  end

  test "lists one person's or one channel's posts in both directions without a query" do
    by_person = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{person: "calum"})
    assert Enum.map(by_person.posts, & &1.id) == ["brd-01TOCALUM", "brd-01CALUM-LATER", "brd-01CARD2", "brd-01CARD1"]

    by_channel = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{channel: "Calum"})
    assert Enum.map(by_channel.posts, & &1.id) == ["brd-01TOCALUM", "brd-01CALUM-LATER", "brd-01CARD2", "brd-01CARD1"]

    mill = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{channel: "The Mill"})
    assert Enum.map(mill.posts, & &1.id) == ["brd-01MILL"]
  end

  test "filters by since duration and supports uppercase OR and quoted phrases" do
    {:ok, since_ms} = BoardSearch.parse_since("30h", @now)
    recent = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{person: "calum", since_ms: since_ms})
    assert Enum.map(recent.posts, & &1.id) == ["brd-01TOCALUM", "brd-01CALUM-LATER"]

    or_res = BoardSearch.search_records(sample_records(), sample_entries(), sample_captions(), %{query: "tapestry OR \"dark-energy\""})
    assert Enum.map(or_res.posts, & &1.id) == ["brd-01CALUM-LATER", "brd-01CARD1"]
  end
end
