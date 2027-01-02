defmodule Shuttle.PulseSummaryTest do
  use ExUnit.Case, async: true

  alias Shuttle.{Palette, PulseSummary}

  @now 1_800_000_000_000
  @hour 3_600_000

  defp thread(id, column, turn) do
    Palette.thread(%{
      fiber: %{
        "uid" => "uid-#{id}",
        "id" => id,
        "slug" => id,
        "name" => id,
        "status" => "active",
        "shuttle" => %{"host" => "hub-a", "kind" => "oneshot"}
      },
      origin: "hub-a",
      column: column,
      turn: turn
    })
  end

  test "build computes host skew, worker states, 6h attention ratio, and fuel" do
    snapshots = %{
      "node-a" => %{stale: false, snapshot: %{"build" => %{"git_short_sha" => "abc1234"}}},
      "node-b" => %{stale: false, snapshot: %{"build" => %{"git_short_sha" => "def5678"}}},
      "node-c" => %{stale: true, snapshot: nil}
    }

    threads = [
      thread("w1", "in_flight", "working"),
      thread("w2", "in_flight", "idle"),
      thread("w3", "in_flight", "blocked"),
      thread("w4", "in_flight", "question"),
      thread("r1", "awaiting_review", "none"),
      thread("o1", "orchestrator_review", "none")
    ]

    records = [
      %{
        "id" => "r1",
        "kind" => "post",
        "fiber" => "uid-w1",
        "timestamp" => @now - @hour,
        "to" => %{"label" => "Human"},
        "text" => "Ready for review"
      },
      %{
        "id" => "r2",
        "kind" => "message",
        "fiber" => "uid-w1",
        "timestamp" => @now - @hour,
        "to" => %{"fiber" => "uid-w2"},
        "text" => "Agent chatter"
      },
      %{
        "id" => "r3",
        "kind" => "decision",
        "fiber" => "uid-w1",
        "timestamp" => @now - 1000,
        "decision" => %{"id" => "cut", "choice" => "strict"}
      }
    ]

    future = DateTime.to_iso8601(DateTime.from_unix!(@now + 3 * @hour, :millisecond))
    past = DateTime.to_iso8601(DateTime.from_unix!(@now - @hour, :millisecond))

    fuel =
      PulseSummary.normalize_fuel(
        %{
          "checked_at" => "2027-01-02T01:00:00Z",
          "claude" => %{
            "status" => "low",
            "authenticated" => true,
            "windows" => [
              %{"id" => "five_hour", "window" => "5h", "remaining_percent" => 44.0, "resets_at" => future},
              %{"id" => "seven_day", "window" => "weekly", "remaining_percent" => 19.0, "resets_at" => future},
              %{"id" => "seven_day_opus", "window" => "weekly", "scope" => "opus", "remaining_percent" => 5.0, "resets_at" => future},
              %{"id" => "expired", "window" => "5h", "remaining_percent" => 0.0, "resets_at" => past}
            ]
          },
          "antigravity" => %{
            "status" => "ok",
            "authenticated" => true,
            "groups" => [
              %{
                "key" => "claude_gpt",
                "status" => "low",
                "windows" => [%{"id" => "cg-weekly", "remaining_percent" => 12.0, "resets_at" => future}]
              },
              %{
                "key" => "gemini",
                "status" => "ok",
                "windows" => [
                  %{"id" => "g-5h", "remaining_percent" => 83.0, "resets_at" => future},
                  %{"id" => "g-weekly", "remaining_percent" => 91.0, "resets_at" => future}
                ]
              }
            ]
          },
          "copilot" => %{
            "status" => "ok",
            "authenticated" => true,
            "remaining_percent" => 72.5
          }
        },
        @now
      )

    pulse = PulseSummary.build("hub-a", "abc12349999", snapshots, threads, records, fuel, @now)

    assert pulse.hosts == %{up: 3, total: 4, skewed: ["node-b"], unreachable: ["node-c"]}

    assert pulse.workers == %{
             working: 1,
             idle: 1,
             blocked: 1,
             awaiting_review: 1,
             orchestrator_review: 1
           }

    assert pulse.attention == %{asks: 1, waiting: 1, human_6h: 1, total_6h: 2}
    assert pulse.fuel.claude.remaining_pct == 19.0
    assert pulse.fuel.antigravity.remaining_pct == 83.0
    assert pulse.fuel.copilot.remaining_pct == 72.5
    assert pulse.fuel.checked_at == "2027-01-02T01:00:00Z"
  end

  test "normalize_fuel falls back to all antigravity groups and handles unauthenticated providers" do
    fuel =
      PulseSummary.normalize_fuel(
        %{
          "claude" => %{"status" => "unauthenticated", "authenticated" => false},
          "antigravity" => %{
            "status" => "ok",
            "authenticated" => true,
            "groups" => [
              %{"key" => "other", "windows" => [%{"remaining_percent" => 61.4}]}
            ]
          },
          "copilot" => nil
        },
        @now
      )

    assert fuel.claude == %{status: "unauthenticated", authenticated: false}
    assert fuel.antigravity.remaining_pct == 61.4
    assert fuel.copilot == nil
  end

  test "build ignores unknown own build SHA instead of flagging every peer as skewed" do
    snapshots = %{
      "node-a" => %{stale: false, snapshot: %{"build" => %{"git_short_sha" => "abc1234"}}}
    }

    pulse = PulseSummary.build("hub-a", "unknown", snapshots, [], [], %{}, @now)
    assert pulse.hosts == %{up: 2, total: 2, skewed: [], unreachable: []}
  end
end
