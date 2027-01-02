defmodule ShuttleWeb.DecideControllerTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Plug.Conn
  import Shuttle.Test.ApiConn

  alias Shuttle.{BoardFamily, Test.Env}

  @endpoint ShuttleWeb.Endpoint

  defmodule CliRunner do
    def cmd("shuttle", args, _opts) do
      send(Shuttle.Env.app(:decide_test_owner), {:cli, args})
      Shuttle.Env.app(:decide_test_reply, {~s({"ok":true,"recorded":1}), 0})
    end
  end

  test "BoardFamily folds latest decisions, clears empty choices, skeptic verdicts, and corrections" do
    records = [
      %{
        "id" => "d1",
        "kind" => "decision",
        "fiber" => "U1",
        "timestamp" => 100,
        "decision" => %{
          "id" => "ia",
          "choice" => "straight",
          "label" => "Keep straight line",
          "mode" => "default-go",
          "delivered" => false
        }
      },
      %{
        "id" => "d2",
        "kind" => "decision",
        "fiber" => "U1",
        "timestamp" => 200,
        "decision" => %{
          "id" => "ia",
          "choice" => "piecewise",
          "label" => "Switch to piecewise",
          "note" => "check z=1.2",
          "kind" => "choice",
          "delivered" => true
        }
      },
      %{
        "id" => "d3",
        "kind" => "decision",
        "fiber" => "U1",
        "timestamp" => 150,
        "decision" => %{"id" => "temp", "choice" => "yes"}
      },
      %{
        "id" => "d4",
        "kind" => "decision",
        "fiber" => "U1",
        "timestamp" => 250,
        "decision" => %{"id" => "temp", "choice" => ""}
      },
      %{
        "id" => "s1",
        "kind" => "skeptic",
        "fiber" => "U1",
        "timestamp" => 300,
        "skeptic" => %{
          "verdict" => "caveat",
          "holes" => ["Only tested on 5x2pt", "Unverified split"],
          "alternative" => "Selection bias in bin 4",
          "challenger" => "agy-neon",
          "content_hash" => "sha-abc"
        }
      },
      %{
        "id" => "p1",
        "kind" => "post",
        "fiber" => "U1",
        "timestamp" => 100,
        "text" => "All four tests pass."
      },
      %{
        "id" => "p2",
        "kind" => "post",
        "fiber" => "U1",
        "timestamp" => 350,
        "corrects" => "p1",
        "text" => "Correction: 3x2pt shifts 1 sigma."
      }
    ]

    decisions = BoardFamily.decisions(records)
    assert decisions == %{
             "U1" => %{
               "ia" => %{
                 "id" => "ia",
                 "choice" => "piecewise",
                 "label" => "Switch to piecewise",
                 "note" => "check z=1.2",
                 "kind" => "choice",
                 "delivered" => true,
                 "at" => 200
               }
             }
           }

    skeptic = BoardFamily.skeptic(records)
    assert skeptic == %{
             "U1" => %{
               "verdict" => "caveat",
               "holes" => ["Only tested on 5x2pt", "Unverified split"],
               "alternative" => "Selection bias in bin 4",
               "challenger" => "agy-neon",
               "content_hash" => "sha-abc",
               "at" => 300
             }
           }

    assert BoardFamily.superseded_by(records) == %{"p1" => "p2"}

    # Composed stream hides decision and skeptic metadata rows.
    entries = [
      %{
        felt_store: "/store",
        fiber: %{"id" => "work/a", "slug" => "work/a", "uid" => "U1", "name" => "A", "shuttle" => %{"host" => "host"}}
      }
    ]

    composed = BoardFamily.compose(entries, records, %{}, "host", %{"all" => "true"})
    assert Enum.map(composed.records, & &1["id"]) == ["p1", "p2"]
  end

  defmodule ForwardClient do
    def post(url, body, _content_type, _timeout) do
      send(Shuttle.Env.app(:decide_test_owner), {:forward_post, url, Jason.decode!(body)})
      Shuttle.Env.app(:decide_test_forward_reply, {:ok, 200, ~s({"delivered":true})})
    end
  end

  test "POST /api/v1/decide validates input and stages decisions via shuttle decide --local --batch" do
    Env.put_app_env(:felt_runner, CliRunner)
    Env.put_app_env(:decide_test_owner, self())

    resp =
      api_conn()
      |> put_req_header("content-type", "application/json")
      |> post(
        "/api/v1/decide",
        Jason.encode!(%{
          fiber_id: "U1",
          decisions: [
            %{id: "ia", choice: "keep", label: "Keep straight line", mode: "default-go"}
          ],
          deliver: false
        })
      )
      |> json_response(200)

    assert resp["ok"] == true
    assert resp["recorded"] == true
    assert resp["delivered"] == false
    assert_receive {:cli, ["decide", "--local", "--batch", batch_json, "--json"]}
    decoded = Jason.decode!(batch_json)
    assert decoded["fiber"] == "U1"
    assert [%{"id" => "ia", "choice" => "keep", "delivered" => false}] = decoded["decisions"]

    # Rejects missing fiber_id or invalid kind.
    assert api_conn()
           |> post("/api/v1/decide", %{decisions: [%{id: "x", choice: "y"}]})
           |> json_response(400)
           |> Map.get("error") =~ "fiber_id"

    assert api_conn()
           |> post("/api/v1/decide", %{fiber_id: "U1", decisions: [%{id: "x", choice: "y", kind: "bogus"}]})
           |> json_response(400)
           |> Map.get("error") =~ "invalid kind"
  end

  test "POST /api/v1/decide records delivered accurately on clear-only, failure, and clear_ask: false" do
    Env.put_app_env(:felt_runner, CliRunner)
    Env.put_app_env(:write_forward_client, ForwardClient)
    Env.put_app_env(:decide_test_owner, self())
    Env.put_app_env(:remotes, [%{name: "remote-a", url: "http://remote-a.test:4000"}])

    # 1. Clear-only batch with deliver: true never delivers and records delivered: false.
    resp =
      api_conn()
      |> put_req_header("content-type", "application/json")
      |> post(
        "/api/v1/decide",
        Jason.encode!(%{
          fiber_id: "U1",
          decisions: [%{id: "ia", choice: ""}],
          deliver: true
        })
      )
      |> json_response(200)

    assert resp["ok"] == true
    assert resp["delivered"] == false
    assert_receive {:cli, ["decide", "--local", "--batch", clear_batch, "--json"]}
    assert [%{"id" => "ia", "choice" => "", "delivered" => false}] = Jason.decode!(clear_batch)["decisions"]
    refute_receive {:forward_post, _, _}

    # 2. Failed delivery records delivered: false in events.jsonl and returns failure status.
    Env.put_app_env(:decide_test_forward_reply, {:ok, 404, ~s({"delivered":false,"error":"not found"})})

    fail_resp =
      api_conn()
      |> put_req_header("content-type", "application/json")
      |> post(
        "/api/v1/decide",
        Jason.encode!(%{
          fiber_id: "U1",
          origin: "remote-a",
          decisions: [%{id: "ia", choice: "piecewise", label: "Piecewise"}],
          deliver: true
        })
      )
      |> json_response(404)

    assert fail_resp["ok"] == false
    assert fail_resp["recorded"] == true
    assert fail_resp["delivered"] == false
    assert_receive {:forward_post, "http://remote-a.test:4000/api/v1/deliver", %{"clear_ask" => true}}
    assert_receive {:cli, ["decide", "--local", "--batch", fail_batch, "--json"]}
    assert [%{"id" => "ia", "delivered" => false}] = Jason.decode!(fail_batch)["decisions"]

    # 3. Successful remote delivery with clear_ask: false forwards clear_ask: false and records delivered: true.
    Env.put_app_env(:decide_test_forward_reply, {:ok, 200, ~s({"delivered":true})})

    ok_resp =
      api_conn()
      |> put_req_header("content-type", "application/json")
      |> post(
        "/api/v1/decide",
        Jason.encode!(%{
          fiber_id: "U1",
          origin: "remote-a",
          decisions: [
            %{id: "hold:1", choice: "hold", label: "Wait for split", kind: "hold"},
            %{id: "old", choice: ""}
          ],
          deliver: true,
          clear_ask: false
        })
      )
      |> json_response(200)

    assert ok_resp["ok"] == true
    assert ok_resp["delivered"] == true
    assert_receive {:forward_post, "http://remote-a.test:4000/api/v1/deliver", %{"clear_ask" => false}}
    assert_receive {:cli, ["decide", "--local", "--batch", ok_batch, "--json"]}

    assert [
             %{"id" => "hold:1", "delivered" => true},
             %{"id" => "old", "choice" => "", "delivered" => false}
           ] = Jason.decode!(ok_batch)["decisions"]
  end

  test "POST /api/v1/skeptic runs shuttle skeptic --json and relays verdict" do
    Env.put_app_env(:felt_runner, CliRunner)
    Env.put_app_env(:decide_test_owner, self())

    verdict = %{
      "fiber" => "work/a",
      "uid" => "U1",
      "verdict" => "caveat",
      "holes" => ["Unchecked split"],
      "alternative" => "Mask edge",
      "challenger" => "agy-neon",
      "content_hash" => "abc",
      "at" => 1000,
      "cached" => false
    }

    Env.put_app_env(:decide_test_reply, {Jason.encode!(verdict), 0})

    resp =
      api_conn()
      |> put_req_header("content-type", "application/json")
      |> post("/api/v1/skeptic", Jason.encode!(%{fiber_id: "work/a", force: true}))
      |> json_response(200)

    assert resp["verdict"] == "caveat"
    assert resp["challenger"] == "agy-neon"
    assert_receive {:cli, ["skeptic", "work/a", "--json", "--timeout", "85s", "--force"]}

    assert api_conn()
           |> post("/api/v1/skeptic", %{})
           |> json_response(400)
           |> Map.get("error") =~ "fiber_id"
  end

  test "GET /api/v1/pulse returns four-part fleet summary without shelling out" do
    Env.put_app_env(:felt_runner, CliRunner)
    Env.put_app_env(:decide_test_owner, self())

    resp = api_conn() |> get("/api/v1/pulse") |> json_response(200)
    assert is_map(resp["hosts"])
    assert is_map(resp["workers"])
    assert is_map(resp["attention"])
    assert is_map(resp["fuel"])
    refute_receive {:cli, _}
  end

  test "GET /decide/ redirects to /decide" do
    conn = api_conn() |> get("/decide/?view=tension")
    assert redirected_to(conn) == "/decide?view=tension"
  end

  test "DecideController.format_delivery formats choices, challenges, and holds cleanly" do
    alias ShuttleWeb.DecideController

    assert DecideController.format_delivery([
             %{"id" => "ia", "choice" => "keep", "label" => "Keep straight line", "kind" => "choice"}
           ]) == "ia: Keep straight line"

    assert DecideController.format_delivery([
             %{
               "id" => "recovery",
               "choice" => "challenge",
               "label" => "Only 5x2pt checked",
               "note" => "Show 3x2pt separately",
               "kind" => "challenge"
             },
             %{
               "id" => "unblind",
               "choice" => "hold",
               "label" => "Wait for split test",
               "kind" => "hold"
             }
           ]) ==
             "Decisions:\n- Challenge premise (recovery): Only 5x2pt checked\n> Show 3x2pt separately\n- Hold (unblind): Wait for split test"
  end

  test "Now.build attaches skeptic verdict, decisions, and line options when present" do
    alias Shuttle.{Now, Palette}

    now = 1_800_000_000_000

    thread =
      Palette.thread(%{
        fiber: %{
          "uid" => "U-now",
          "id" => "work/a",
          "slug" => "work/a",
          "name" => "Work A",
          "status" => "active",
          "modified_at" => "2027-01-01T10:00:00Z",
          "shuttle" => %{"host" => "hub", "kind" => "oneshot"}
        },
        origin: "hub",
        column: "in_flight",
        turn: "none"
      })

    records = [
      %{
        "id" => "p1",
        "kind" => "post",
        "fiber" => "U-now",
        "timestamp" => now - 60_000,
        "to" => %{"label" => "Human"},
        "text" => "Choose model",
        "options" => [%{"id" => "keep", "label" => "Keep baseline", "default" => true}]
      },
      %{
        "id" => "d1",
        "kind" => "decision",
        "fiber" => "U-now",
        "timestamp" => now - 30_000,
        "decision" => %{"id" => "model", "choice" => "keep", "kind" => "choice"}
      },
      %{
        "id" => "s1",
        "kind" => "skeptic",
        "fiber" => "U-now",
        "timestamp" => now - 10_000,
        "skeptic" => %{
          "verdict" => "caveat",
          "holes" => ["Split untested"],
          "alternative" => "Mask edge",
          "challenger" => "agy-neon"
        }
      }
    ]

    [item] = Now.build([thread], records, now)
    assert item.kind == "said"
    assert item.options == [%{"id" => "keep", "label" => "Keep baseline", "default" => true}]
    assert item.decisions["model"]["choice"] == "keep"
    assert item.skeptic["verdict"] == "caveat"
  end
end
