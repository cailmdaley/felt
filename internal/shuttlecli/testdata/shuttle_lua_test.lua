-- Runs daemon/share/rex/shuttle.lua's actions against a stand-in for Rex's Lua
-- API: `lua5.4 shuttle_lua_test.lua path/to/shuttle.lua`. JSON text is a handle
-- on the table it stands for, since the parser is Rex's own.

local actions, requests, opened, prompts, answers, picks, values = {}, {}, {}, {}, {}, {}, {}

local function json(value)
  values[#values + 1] = value
  return "json#" .. #values
end

-- An HTTP answer, as `curl -w '\n%{http_code}'` prints it.
local function http(status, value)
  return { ok = true, code = 0, stdout = json(value) .. "\n" .. status }
end

rex = {
  json = {
    encode = json,
    decode = function(text)
      local n = tostring(text):match("^json#(%d+)$")
      if n == nil then error("bad JSON") end
      return values[tonumber(n)]
    end,
  },
  action = function(spec) actions[spec.name] = spec.run end,
  bind = function() end,
  session = { view = function() return nil end },
  exec = function(cmd)
    if cmd[1] == "rex" then
      opened[#opened + 1] = table.concat(cmd, " ")
      return { ok = true, code = 0, stdout = "" }
    end
    local path, payload = cmd[#cmd]:gsub("^http://[^/]+", ""), nil
    for i, arg in ipairs(cmd) do
      if arg == "-d" then payload = rex.json.decode(cmd[i + 1]) end
    end
    requests[#requests + 1] = { path = path, payload = payload }
    return answers[path:match("^[^?]+")]
  end,
  ui = {
    pick = function(spec)
      prompts[#prompts + 1] = spec
      local choice = table.remove(picks, 1)
      if choice == nil then return nil, "cancelled" end
      return choice
    end,
    input = function() return nil, "cancelled" end,
  },
}

dofile(arg[1]).setup({})

local thread = { id = "thread:far:01A", kind = "thread", title = "Galaxy shapes", fiber_id = "01A", origin = "far" }
local ctx = { session_id = "session:1", client_id = "client:phone" }

-- Run an action with these answers and choices, from a clean slate.
local function run(name, given, chosen)
  requests, opened, prompts, answers, picks = {}, {}, {}, given, chosen or {}
  answers["/api/v1/palette"] = answers["/api/v1/palette"] or http(200, { items = { thread } })
  actions[name](ctx, {})
end

local function eq(got, want, what)
  if got ~= want then
    error(("%s: got %s, want %s"):format(what, tostring(got), tostring(want)), 2)
  end
end

-- The device that opened the list is the one that moves.
run("shuttle_palette", { ["/api/v1/go"] = http(200, { went = true, place = "live" }) }, { thread.id })
eq(requests[2].path, "/api/v1/go", "a chosen thread")
eq(requests[2].payload.client_id, "client:phone", "a chosen thread's device")
eq(requests[2].payload.fiber_id, "01A", "a chosen thread's fiber")
eq(#prompts, 1, "prompts when the thread opened")

for _, target in ipairs({ "desk", "map", "channels" }) do
  run("shuttle_" .. target, { ["/api/v1/go"] = http(200, { went = true, place = target }) })
  eq(requests[1].payload.target, target, "a global page")
  eq(requests[1].payload.client_id, "client:phone", "a global page's device")
end

run("shuttle_palette", { ["/api/v1/capture"] = http(200, { spawned = true, went = true }) }, { { text = "Fit it" } })
eq(requests[2].payload.client_id, "client:phone", "a new thread's device")

-- A thread this app cannot show says so, and offers its page.
run("shuttle_palette", { ["/api/v1/go"] = http(200, { went = false, place = "live" }) }, { thread.id, "ok" })
eq(prompts[2].items[1].title, "Open its page instead", "the offer")
eq(opened[1], "rex open -C client:phone http://localhost:4000/thread?f=01A%40far", "the page")

-- A host that does not answer, a refusal, and a daemon that is down are all said.
run("shuttle_palette", { ["/api/v1/go"] = http(502, { error = "far did not answer" }) }, { thread.id })
eq(prompts[2].items[1].subtitle, "Galaxy shapes: far did not answer", "the reason")
eq(#opened, 0, "pages opened unasked")

local temper = { id = "a", kind = "action", action = "temper", fiber_id = "01A", origin = "far" }
local focused = { focused = { title = "Galaxy shapes" }, items = { temper } }
run("shuttle_temper", {
  ["/api/v1/palette"] = http(200, focused),
  ["/api/v1/transition"] = { ok = false, code = 28, stderr = "curl: (28) timed out" },
})
eq(requests[2].payload.target, "tempered", "temper")
eq(prompts[1].items[1].subtitle, "No answer after 20 s. It may still happen.", "a slow change")

run("shuttle_palette", { ["/api/v1/palette"] = { ok = false, code = 7, stderr = "curl: (7)" } })
eq(prompts[1].items[1].subtitle, "Shuttle is not running on this host", "a list with no daemon")

print("ok")
