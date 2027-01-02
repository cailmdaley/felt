-- shuttle: native Rex palette, direct hotkeys, and multi-step flows for
-- Shuttle threads, channels, the Desk, Fleet Map, Channels and Queue pages, and focused-thread lifecycle
-- actions (requires Rex API revision 17+).
--
-- Install with `shuttle host rex-setup`, or add to ~/.config/rex/init.lua:
--
--   require("shuttle").setup{}
--
-- Options, with their defaults:
--
--   require("shuttle").setup{
--     key = "cmd+p",                  -- palette shortcut; false for no binding (Rex's built-in palette is shift+cmd+p)
--     keys = {                        -- direct hotkeys (set keys = false or any entry = false to disable)
--       desk = "alt+cmd+1",
--       map = "alt+cmd+2",
--       channels = "alt+cmd+3",
--       queue = "alt+cmd+4",
--       temper = "alt+cmd+t",
--       review = "alt+cmd+a",
--       rest = "alt+cmd+s",
--       discard = "alt+cmd+x",
--       new_session = "alt+cmd+n",
--       listen = "alt+cmd+v",
--     },
--     url = "http://127.0.0.1:4000",  -- local Shuttle daemon base URL
--     curl = "curl",                  -- curl executable
--     timeout = 5,                    -- seconds a read may take; a change may take 25
--   }

local M = {}

local default_keys = {
  desk = "alt+cmd+1",
  map = "alt+cmd+2",
  channels = "alt+cmd+3",
  queue = "alt+cmd+4",
  temper = "alt+cmd+t",
  review = "alt+cmd+a",
  rest = "alt+cmd+s",
  discard = "alt+cmd+x",
  new_session = "alt+cmd+n",
  listen = "alt+cmd+v",
}

-- The global pages the palette lists, each a tab of Rex's Desk session.
local surfaces = { desk = true, map = true, channels = true, queue = true }

-- What each closing action makes of a thread.
local transitions = { temper = "tempered", review = "awaitingReview", discard = "composted" }

local defaults = {
  key = "cmd+p",
  url = "http://127.0.0.1:4000",
  curl = "curl",
  timeout = 5,
}

local function url_encode(value)
  return (tostring(value):gsub("([^%w%-_%.~])", function(c)
    return string.format("%%%02X", string.byte(c))
  end))
end

local function build_query(params)
  local parts = {}
  for _, pair in ipairs(params) do
    local k, v = pair[1], pair[2]
    if type(v) == "string" and v ~= "" then
      parts[#parts + 1] = url_encode(k) .. "=" .. url_encode(v)
    end
  end
  if #parts == 0 then return "" end
  return "?" .. table.concat(parts, "&")
end

local function strip_trailing_slash(url)
  return (tostring(url):gsub("/+$", ""))
end

local function localhost_base(url)
  return (strip_trailing_slash(url):gsub("^(https?://)127%.0%.0%.1(:?)", "%1localhost%2"))
end

local function non_empty_string(v)
  return type(v) == "string" and v ~= "" and v or nil
end

local function trim(s)
  return (tostring(s):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function utf8_length(s)
  local _, count = s:gsub("[^\128-\191]", "")
  return count
end

local function clip(s, max)
  if utf8_length(s) <= max then return s end
  local kept, count = {}, 0
  for char in s:gmatch("[%z\1-\127\194-\244][\128-\191]*") do
    count = count + 1
    if count >= max then break end
    kept[count] = char
  end
  return trim(table.concat(kept)) .. "…"
end

local function first_line(text)
  return non_empty_string(text) and trim(text:match("[^\n]+") or "") or nil
end

local plain_letters = {
  ["à"] = "a", ["â"] = "a", ["ä"] = "a", ["ç"] = "c", ["é"] = "e", ["è"] = "e", ["ê"] = "e", ["ë"] = "e",
  ["î"] = "i", ["ï"] = "i", ["ô"] = "o", ["ö"] = "o", ["ù"] = "u", ["û"] = "u", ["ü"] = "u", ["ñ"] = "n",
  ["œ"] = "oe", ["æ"] = "ae", ["’"] = "",
}

-- A fiber's address from the first of its words.
local function slugify(text)
  local words = {}
  local plain = text:lower():gsub("'", ""):gsub("[\194-\244][\128-\191]*", plain_letters)
  for word in plain:gmatch("%w+") do
    words[#words + 1] = word
    if #words == 6 then break end
  end
  return #words > 0 and table.concat(words, "-") or os.date("note-%Y%m%d-%H%M%S")
end

-- A phone's row holds about this many characters; a pick wraps nothing itself.
local READING_WIDTH = 38

local function wrap(text)
  local lines = {}
  for paragraph in (text .. "\n"):gmatch("(.-)\n") do
    local line = ""
    for word in paragraph:gmatch("%S+") do
      if line ~= "" and utf8_length(line) + 1 + utf8_length(word) > READING_WIDTH then
        lines[#lines + 1] = line
        line = word
      else
        line = line == "" and word or line .. " " .. word
      end
    end
    if line ~= "" then lines[#lines + 1] = line end
  end
  return lines
end

local function age(ms)
  local minutes = math.max(0, math.floor(ms / 60000))
  if minutes < 1 then return "now" end
  if minutes < 60 then return minutes .. " min" end
  if minutes < 48 * 60 then return math.floor(minutes / 60) .. " h" end
  return math.floor(minutes / 1440) .. " d"
end

-- Calendar helpers anchored at local noon so DST shifts never skip a day.
local function local_noon(offset_days)
  local now = os.date("*t")
  return os.time({
    year = now.year,
    month = now.month,
    day = now.day + (offset_days or 0),
    hour = 12,
    min = 0,
    sec = 0,
  })
end

local function iso_day(ts)
  return os.date("%Y-%m-%d", ts)
end

local function pretty_day(ts)
  return (os.date("%a, %b %d", ts):gsub(" 0(%d)", " %1"))
end

local function days_in_month(year, month)
  return os.date("*t", os.time({ year = year, month = month + 1, day = 0, hour = 12 })).day
end

local function add_months_clamped(year, month, day, delta)
  local total = (year * 12 + (month - 1)) + delta
  local y = math.floor(total / 12)
  local m = (total % 12) + 1
  local max_d = days_in_month(y, m)
  local d = math.min(day, max_d)
  return os.time({ year = y, month = m, day = d, hour = 12 })
end

local function pick_month_and_day(label)
  local today = os.date("*t", local_noon(0))
  local months = {}
  local month_meta = {}
  for i = 0, 11 do
    local total = (today.year * 12 + (today.month - 1)) + i
    local y = math.floor(total / 12)
    local m = (total % 12) + 1
    local first_ts = os.time({ year = y, month = m, day = 1, hour = 12 })
    local id = string.format("%04d-%02d", y, m)
    month_meta[id] = { year = y, month = m }
    months[#months + 1] = {
      id = id,
      title = os.date("%B %Y", first_ts),
      detail = id,
      icon = "clock",
    }
  end

  local month_id, err = rex.ui.pick({
    title = "Rest " .. label .. " — choose month",
    placeholder = "Filter month…",
    items = months,
  })
  if month_id == nil then
    if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
    return nil
  end

  local meta = month_meta[month_id]
  if not meta then return nil end

  local start_day = 1
  if meta.year == today.year and meta.month == today.month then
    start_day = today.day + 1
  end
  local last_day = days_in_month(meta.year, meta.month)
  local today_noon = local_noon(0)
  local day_items = {}
  for d = start_day, last_day do
    local ts = os.time({ year = meta.year, month = meta.month, day = d, hour = 12 })
    local diff = math.floor((ts - today_noon) / 86400 + 0.5)
    local sub = nil
    if diff == 1 then
      sub = "Tomorrow"
    elseif diff > 1 and diff <= 60 then
      sub = "In " .. tostring(diff) .. " days"
    end
    local iso = iso_day(ts)
    day_items[#day_items + 1] = {
      id = iso,
      title = pretty_day(ts),
      subtitle = sub,
      detail = iso,
      icon = "clock",
    }
  end

  if #day_items == 0 then
    return nil
  end

  local day_id, day_err = rex.ui.pick({
    title = "Rest " .. label .. " — choose day",
    placeholder = "Filter day (e.g. Mon, 15)…",
    items = day_items,
  })
  if day_id == nil then
    if day_err ~= nil and day_err ~= "cancelled" then error("shuttle: " .. tostring(day_err), 0) end
    return nil
  end
  return day_id
end

local function pick_rest_until(label)
  local today = os.date("*t", local_noon(0))
  local items = {
    {
      id = "undated",
      title = "No date",
      subtitle = "Rest without a return date",
      detail = "indefinite",
      icon = "document",
    },
  }
  local seen = {}

  local function add_date_preset(title, ts)
    local iso = iso_day(ts)
    if seen[iso] then return end
    seen[iso] = true
    items[#items + 1] = {
      id = iso,
      title = title,
      subtitle = pretty_day(ts),
      detail = iso,
      icon = "clock",
    }
  end

  add_date_preset("Tomorrow", local_noon(1))
  add_date_preset("In 2 days", local_noon(2))
  add_date_preset("In 3 days", local_noon(3))

  -- Next Monday (Lua wday: 1 = Sun, 2 = Mon, ..., 7 = Sat).
  local days_to_mon = (9 - today.wday) % 7
  if days_to_mon == 0 then days_to_mon = 7 end
  add_date_preset("Next Monday", local_noon(days_to_mon))

  add_date_preset("In 1 week", local_noon(7))
  add_date_preset("In 2 weeks", local_noon(14))
  add_date_preset("In 1 month", add_months_clamped(today.year, today.month, today.day, 1))

  items[#items + 1] = {
    id = "pick_date",
    title = "Choose date…",
    subtitle = "Pick month, then day",
    detail = "calendar",
    icon = "clock",
  }
  items[#items + 1] = {
    id = "until_text",
    title = "Until a fiber or note…",
    subtitle = "Type a fiber slug or blocker note",
    detail = "text",
    icon = "tag",
  }

  local choice, err = rex.ui.pick({
    title = "Rest " .. label .. " until…",
    placeholder = "Pick a date, or type YYYY-MM-DD / fiber / note…",
    items = items,
    allow_other = true,
  })
  if choice == nil then
    if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
    return nil
  end

  if type(choice) == "table" then
    return trim(choice.text or "")
  end
  if choice == "undated" then
    return ""
  end
  if choice == "pick_date" then
    return pick_month_and_day(label)
  end
  if choice == "until_text" then
    local text, in_err = rex.ui.input({
      title = "Rest " .. label .. " until…",
      placeholder = "YYYY-MM-DD, fiber slug, or blocker note",
      confirm = "Rest",
    })
    if text == nil then
      if in_err ~= nil and in_err ~= "cancelled" then error("shuttle: " .. tostring(in_err), 0) end
      return nil
    end
    return trim(text)
  end

  return choice
end

function M.setup(opts)
  opts = opts or {}
  for k, v in pairs(defaults) do
    if opts[k] == nil then opts[k] = v end
  end

  local keys = {}
  if opts.keys ~= false then
    for k, v in pairs(default_keys) do keys[k] = v end
    if type(opts.keys) == "table" then
      for k, v in pairs(opts.keys) do keys[k] = v end
    end
  end

  local base_url = strip_trailing_slash(opts.url)
  local curl = tostring(opts.curl)
  local timeout = tonumber(opts.timeout) or defaults.timeout
  -- Rex stops an action 30 seconds after its last prompt.
  local write_timeout = math.max(timeout, 25)

  local function decode(body)
    local ok, value = pcall(rex.json.decode, body)
    return ok and type(value) == "table" and value or {}
  end

  -- The daemon's answer and its HTTP status, or nil and what went wrong in
  -- words for a person.
  local function call(path, payload)
    local limit = payload and write_timeout or timeout
    local cmd = { curl, "-sS", "--max-time", tostring(limit), "-w", "\n%{http_code}" }
    if payload then
      for _, arg in ipairs({ "-H", "Content-Type: application/json", "-d", rex.json.encode(payload) }) do
        cmd[#cmd + 1] = arg
      end
    end
    cmd[#cmd + 1] = base_url .. path

    local res, err = rex.exec(cmd, { timeout = limit + 2 })
    if res == nil then return nil, tostring(err or "curl did not run") end
    if not res.ok then
      if res.code == 28 or res.timed_out then
        local waited = "No answer after " .. limit .. " s"
        return nil, payload and (waited .. ". It may still happen.") or waited
      end
      if res.code == 7 then return nil, "Shuttle is not running on this host" end
      return nil, non_empty_string(res.stderr) or "curl failed"
    end

    local body, status = tostring(res.stdout or ""):match("^(.*)\n(%d+)$")
    if status == nil then return nil, "Shuttle gave no answer" end
    return body, tonumber(status)
  end

  local function refusal(answer, wordless)
    return non_empty_string(answer.message) or non_empty_string(answer.error)
      or non_empty_string(answer.detail) or non_empty_string(answer.reason)
      or wordless or "the daemon gave no reason"
  end

  -- The body of a good answer, or nil and why there is none.
  local function request(path, payload)
    local body, status = call(path, payload)
    if body == nil then return nil, status end
    if status >= 200 and status < 300 then return body end
    return nil, refusal(decode(body), "Shuttle answered " .. status)
  end

  local function http_get(path)
    local body, err = request(path)
    if body == nil then error("shuttle: GET " .. path .. " failed: " .. err, 0) end
    return body
  end

  local function http_post_json(path, payload)
    local body, err = request(path, payload)
    if body == nil then error("shuttle: POST " .. path .. " failed: " .. err, 0) end
    return body
  end

  -- For what the human typed: the daemon's own words come back when it refuses,
  -- and nil when no answer did, so the act may or may not have happened.
  local function ask_daemon(path, payload)
    local body = call(path, payload)
    return body and body:match("^%s*{") and decode(body) or nil
  end

  -- Says why an action did nothing, in the palette where the human is looking:
  -- a phone shows no other sign. True when the human chose the line.
  local function notice(label, text, subtitle)
    local choice, err = rex.ui.pick({
      title = "Shuttle: " .. label,
      items = { { id = "ok", title = text, subtitle = subtitle, icon = "document" } },
    })
    if err ~= nil and err ~= "cancelled" then error("shuttle: " .. label .. ": " .. text, 0) end
    return choice == "ok"
  end

  -- Send a change; false when it failed, once the human has been told.
  local function change(label, path, payload)
    local body, err = request(path, payload)
    if body == nil then
      notice(label, "That did not go through", err)
      return false
    end
    return decode(body)
  end

  -- Opens a page of the daemon's in the browser of the device that asked.
  local function open_in_browser(ctx, path)
    local cmd = { "rex", "open" }
    if non_empty_string(ctx.client_id) then
      cmd[#cmd + 1] = "-C"
      cmd[#cmd + 1] = ctx.client_id
    end
    cmd[#cmd + 1] = localhost_base(base_url) .. path
    local res, err = rex.exec(cmd, { timeout = timeout + 5 })
    if res == nil or not res.ok then
      local detail = (res and (non_empty_string(res.stderr) or non_empty_string(res.stdout)))
        or tostring(err or "rex open failed")
      error("shuttle: open page failed: " .. detail, 0)
    end
  end

  local function thread_page(thread)
    local origin = non_empty_string(thread.origin)
    return "/thread?f=" .. url_encode(thread.fiber_id .. (origin and "@" .. origin or ""))
  end

  -- Show a thread or a global page in the app that asked, whichever device that
  -- is. A thread that app cannot show has a page it can.
  local function go(ctx, where, title)
    where.client_id = ctx.client_id
    local body, err = request("/api/v1/go", where)
    local answer = body and decode(body) or {}
    if answer.went then return end

    title = title or "that page"
    if where.fiber_id == nil then
      notice("go", "Could not open " .. title, err or "Rex has no tab for it here")
      return
    end
    local why = err
      or answer.place == "none" and "It has no terminal now"
      or "Rex on " .. (non_empty_string(where.origin) or "its host") .. " could not show it in this app"
    if notice("go", "Open its page instead", title .. ": " .. why) then
      open_in_browser(ctx, thread_page(where))
    end
  end

  local function active_window_id(ctx)
    if non_empty_string(ctx.session_id) then
      local view = rex.session.view({ session_id = ctx.session_id })
      if type(view) == "table" and non_empty_string(view.active_window_id) then
        return view.active_window_id
      end
    end
    return non_empty_string(ctx.window_id)
  end

  -- `show` is the part of the list to read: "open" threads, "finished" ones, or
  -- only the actions on the "focused" thread. Nil once the human has been told
  -- it could not be read.
  local function fetch_palette(ctx, show)
    local query = build_query({
      { "session_id", ctx.session_id },
      { "window_id", active_window_id(ctx) },
      { "block_id", ctx.block_id },
      { "show", show },
    })
    local body, err = request("/api/v1/palette" .. query)
    local data = body and decode(body) or {}
    if type(data.items) == "table" then return data end
    notice("threads", "Could not read the threads", err or "Shuttle gave an unexpected answer")
    return nil
  end

  -- Who runs a new thread: a row from `starts`, the daemon's own choice (an
  -- empty table), or nil to go back to the words.
  local function pick_start(starts, host)
    local rows, by_id = {}, { default = {} }
    for i, start in ipairs(starts) do
      by_id["start:" .. i] = start
      local model = non_empty_string(start.model)
      rows[#rows + 1] = {
        id = "start:" .. i,
        title = start.agent,
        subtitle = (model and model .. " " or "") .. "on " .. start.origin,
        icon = "terminal",
      }
    end
    rows[#rows + 1] = { id = "default", title = "The default agent", subtitle = "on " .. host, icon = "star" }
    local choice, err = rex.ui.pick({ title = "Start it with", items = rows })
    if choice == nil and err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
    return by_id[choice]
  end

  -- Starts a thread from the human's words, on the daemon's default agent or,
  -- given `now` (`GET /api/v1/now`), on one they pick. Words that started
  -- nothing come back in the box, with the reason over it.
  local function start_capture(ctx, data, prompt_text, now)
    local text = non_empty_string(prompt_text) and trim(prompt_text) or ""
    local project_dir = nil
    if type(data) == "table" then
      if type(data.focused) == "table" then
        project_dir = non_empty_string(data.focused.project_dir)
      end
      project_dir = project_dir or non_empty_string(data.default_project_dir)
    end

    local reason
    while true do
      if text == "" or reason ~= nil then
        local entered, err = rex.ui.input({
          title = reason or "New thread",
          placeholder = "What do you want to work on?",
          value = text ~= "" and text or nil,
          confirm = now and "Next" or "Start",
        })
        if entered == nil then
          if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
          return
        end
        text = trim(entered)
      end
      if text == "" then return end

      local start = {}
      if now ~= nil then
        start = pick_start(now.starts, now.host)
      end
      if start == nil then
        reason = "New thread"
      else
        -- A directory of this host means nothing on another.
        local here = start.origin == nil or start.origin == now.host
        local answer = ask_daemon("/api/v1/capture", {
          prompt = text,
          agent = start.agent,
          origin = start.origin,
          project_dir = here and project_dir or nil,
          focus = true,
          client_id = non_empty_string(ctx.client_id),
        })
        if answer == nil then
          notice("New thread", "It may not have started", "Look for it before you start it again")
          return
        end
        if answer.spawned == true then
          if answer.went == false then
            notice("New thread", "It has started", "This app could not switch to it; it is in the list")
          end
          return
        end
        reason = "Not started: " .. refusal(answer)
      end
    end
  end

  local stop_verbs = {
    temper = "Temper",
    review = "Close for review",
    discard = "Discard",
    new_session = "Start a new session",
  }

  local function confirm_stop(item, act)
    if item.stops_worker ~= true then return true end
    local title = non_empty_string(item.focused_title) or non_empty_string(item.subtitle) or "This thread"
    local verb = stop_verbs[act] or act:gsub("_", " ")
    local choice, err = rex.ui.pick({
      title = title .. " has a live worker — stop it?",
      items = {
        { id = "cancel", title = "Keep running", icon = "document" },
        { id = "confirm", title = verb, subtitle = "Stops the live worker", icon = "terminal" },
      },
    })
    if choice == nil and err ~= nil and err ~= "cancelled" then
      error("shuttle: " .. tostring(err), 0)
    end
    return choice == "confirm"
  end

  local function action_actor(ctx, extra)
    if extra and non_empty_string(extra.source) then return extra.source end
    local origin = type(ctx) == "table" and non_empty_string(ctx.origin) or nil
    return origin and ("rex:" .. origin) or "rex"
  end

  local function dispatch_item(ctx, item, extra, data)
    if surfaces[item.kind] then
      go(ctx, { target = item.kind }, item.title)
      return
    end

    if item.kind == "new_thread" then
      start_capture(ctx, data, nil)
      return
    end

    if item.kind == "thread" or item.kind == "channel" then
      go(ctx, { fiber_id = item.fiber_id, origin = item.origin }, item.title)
      return
    end

    if item.kind == "action" then
      local act = item.action
      local label = act:gsub("_", " ")
      local actor = action_actor(ctx, extra)
      if transitions[act] then
        if not confirm_stop(item, act) then return end
        change(label, "/api/v1/transition", {
          fiber_id = item.fiber_id,
          target = transitions[act],
          origin = item.origin,
          actor = actor,
        })
      elseif act == "rest" then
        local payload = {
          action = item.lifecycle,
          fiber = item.fiber_id,
          origin = item.origin,
          actor = actor,
        }
        if not item.scheduled then
          local until_val = extra and extra.until_val
          if until_val == nil then
            local thread = non_empty_string(item.focused_title) or non_empty_string(item.subtitle) or "thread"
            until_val = pick_rest_until(thread)
            if until_val == nil then return end
          end
          payload["until"] = until_val
        end
        change(label, "/api/v1/lifecycle", payload)
      elseif act == "new_session" then
        if not confirm_stop(item, act) then return end
        change(label, "/api/v1/dispatch", {
          fiber_id = item.fiber_id,
          origin = item.origin,
          force = true,
          resume_mode = "fresh",
        })
      end
    end
  end

  local function run_focused_action(ctx, action_name, extra)
    local data = fetch_palette(ctx, "focused")
    if data == nil then return end
    for _, item in ipairs(data.items) do
      if type(item) == "table" and item.kind == "action" and item.action == action_name then
        if type(data.focused) == "table" then
          item.focused_title = non_empty_string(data.focused.title)
        end
        dispatch_item(ctx, item, extra)
        return
      end
    end
    local label = action_name:gsub("_", " ")
    if type(data.focused) ~= "table" then
      notice(label, "No Shuttle thread is open here",
        "Open a thread, or choose its line, in this tab first")
      return
    end
    local title = non_empty_string(data.focused.title) or "the focused thread"
    notice(label, label:gsub("^%l", string.upper) .. " is not available on " .. title)
  end

  -- Show the palette's items; the human's choice, and the item it names if any.
  local function choose(data, prompt)
    local by_id = {}
    prompt.items = {}
    for _, item in ipairs(data.items) do
      if type(item) == "table" and type(item.id) == "string" and item.id ~= "" then
        if type(data.focused) == "table" then
          item.focused_title = non_empty_string(data.focused.title)
        end
        by_id[item.id] = item
        prompt.items[#prompt.items + 1] = {
          id = item.id,
          title = non_empty_string(item.title) or item.id,
          subtitle = non_empty_string(item.subtitle),
          detail = non_empty_string(item.detail),
          icon = non_empty_string(item.icon),
        }
      end
    end

    local choice, err = rex.ui.pick(prompt)
    if choice == nil and err ~= nil and err ~= "cancelled" then
      error("shuttle: " .. tostring(err), 0)
    end
    return choice, choice ~= nil and by_id[choice] or nil
  end

  local function open_palette(ctx)
    local data = fetch_palette(ctx, "open")
    if data == nil then return end
    local choice, selected = choose(data, {
      title = "Shuttle",
      placeholder = "Jump to a thread, channel, action, or type a new prompt…",
      allow_other = true,
    })
    if selected ~= nil and selected.kind == "finished" then
      data = fetch_palette(ctx, "finished")
      if data == nil then return end
      choice, selected = choose(data, {
        title = "Shuttle: finished threads",
        placeholder = "Find a tempered or discarded thread…",
      })
    end

    if type(choice) == "table" then
      local prompt_text = trim(choice.text or "")
      if prompt_text ~= "" then
        start_capture(ctx, data, prompt_text)
      end
      return
    end

    if selected ~= nil then
      dispatch_item(ctx, selected, { source = "rex:palette" }, data)
    end
  end

  -- What a browser shows by itself; the thread's page shows the rest.
  local browser_shows = {
    html = true, htm = true, pdf = true, png = true, jpg = true, jpeg = true, gif = true, webp = true, svg = true,
  }

  local function open_file(ctx, item, file)
    local extension = file.path:match("%.(%w+)$")
    if extension == nil or not browser_shows[extension:lower()] then
      open_in_browser(ctx, thread_page(item))
      return
    end
    local path = file.path:gsub("[^/]+", url_encode)
    open_in_browser(ctx, "/api/v1/file-assets/" .. url_encode(non_empty_string(item.origin) or "local") .. path)
  end

  -- Sends the human's words to a thread. Words that did not arrive come back in
  -- the box, with the reason over it, so nothing typed on a phone is lost.
  -- Returns "sent", "unsure", or nil when the human thought better of it.
  local function answer(ctx, item, text)
    local reason
    while true do
      if text == nil or reason ~= nil then
        local entered, err = rex.ui.input({
          title = reason or ((item.kind == "question" and "Answer " or "Write to ") .. item.name),
          placeholder = first_line(item.text) and clip(first_line(item.text), 80) or nil,
          value = text,
        })
        if entered == nil then
          if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
          return nil
        end
        text = entered
      end
      if trim(text) == "" then return nil end

      local result = ask_daemon("/api/v1/deliver", {
        fiber_id = item.fiber_id,
        origin = non_empty_string(item.origin),
        text = trim(text),
        from = "human",
      })
      if result == nil or (result.delivered ~= true and result.delivered ~= false) then
        notice("Answer", "It may not have reached " .. item.name, "Open the thread to see before you send it again")
        return "unsure"
      end
      if result.delivered then return "sent" end
      reason = "Not sent: " .. refusal(result)
    end
  end

  -- One thread of the Now list, read in place. Returns "sent" or "read" when it
  -- is handled, "gone" once Rex shows something else, and "left" or "unsure"
  -- when it still belongs in the list.
  local function read_item(ctx, item)
    while true do
      local rows, files = {}, {}
      if item.answerable then
        rows[#rows + 1] = {
          id = "answer",
          title = item.kind == "question" and "Answer…" or "Write to it…",
          icon = "plus",
        }
      end
      rows[#rows + 1] = { id = "open", title = "Open the thread", icon = "terminal" }
      for i, file in ipairs(type(item.files) == "table" and item.files or {}) do
        files["file:" .. i] = file
        rows[#rows + 1] = { id = "file:" .. i, title = file.name, icon = "document" }
      end
      for i, line in ipairs(wrap(non_empty_string(item.text) or "It has written nothing yet.")) do
        rows[#rows + 1] = { id = "text:" .. i, title = line }
      end
      if non_empty_string(item.clear) then
        rows[#rows + 1] = { id = "read", title = "Mark as read", icon = "star" }
      end

      local choice, err = rex.ui.pick({
        title = item.name,
        placeholder = item.answerable and "Type to answer, or pick…" or nil,
        items = rows,
        allow_other = item.answerable == true,
      })
      if choice == nil then
        if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
        return "left"
      elseif type(choice) == "table" then
        local outcome = answer(ctx, item, choice.text or "")
        if outcome then return outcome end
      elseif choice == "open" then
        go(ctx, { fiber_id = item.fiber_id, origin = item.origin }, item.name)
        return "gone"
      elseif choice == "read" then
        http_post_json("/api/v1/channels/dismiss", { key = item.clear, fiber = item.fiber_id })
        return "read"
      elseif files[choice] ~= nil then
        open_file(ctx, item, files[choice])
        return "gone"
      elseif item.answerable then
        -- "Answer…", or a tap on the words it answers.
        local outcome = answer(ctx, item, nil)
        if outcome then return outcome end
      end
    end
  end

  local function fetch_now()
    local data = rex.json.decode(http_get("/api/v1/now"))
    if type(data) ~= "table" or type(data.items) ~= "table" or type(data.starts) ~= "table" then
      error("shuttle: unexpected /api/v1/now response", 0)
    end
    return data
  end

  -- Files the human's words as a note under a thread. It starts nothing and
  -- tells no one; writing to the thread itself is `answer`.
  local function take_note(ctx)
    local text, reason
    while true do
      local entered, err = rex.ui.input({
        title = reason or "Note",
        placeholder = "What do you want to keep?",
        value = text,
        confirm = "Next",
      })
      if entered == nil then
        if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
        return
      end
      text = trim(entered)
      if text == "" then return end

      local focused = (fetch_palette(ctx, "focused") or {}).focused
      local rows, by_id = {}, {}
      local function offer(place, title, icon)
        local id = tostring(place.slug) .. "@" .. (non_empty_string(place.origin) or "")
        if non_empty_string(place.slug) == nil or by_id[id] ~= nil then return end
        by_id[id] = { slug = place.slug, origin = non_empty_string(place.origin), title = title }
        rows[#rows + 1] = { id = id, title = title, subtitle = place.slug, icon = icon }
      end
      if type(focused) == "table" then offer(focused, focused.title, "star") end
      for _, item in ipairs(fetch_now().items) do offer(item, item.name, "document") end
      if #rows == 0 then
        notice("Note", "No recent thread to file it under", "Start one with Shuttle: New Thread…")
        return
      end

      local choice, pick_err = rex.ui.pick({ title = "File it under", items = rows })
      if choice == nil then
        if pick_err ~= nil and pick_err ~= "cancelled" then error("shuttle: " .. tostring(pick_err), 0) end
        reason = "Note"
      else
        local place = by_id[choice]
        local name = clip(first_line(text), 80)
        local answer = ask_daemon("/api/v1/fiber/create", {
          id = place.slug .. "/" .. slugify(name),
          name = name,
          body = name ~= text and text or nil,
          frontmatter = { status = "open" },
          origin = place.origin,
        })
        if answer == nil then
          notice("Note", "It may not have been filed", "Look under " .. place.title .. " before you write it again")
          return
        end
        if non_empty_string(answer.uid) then
          notice("Note", "Filed under " .. place.title, name)
          return
        end
        reason = "Not filed: " .. refusal(answer)
      end
    end
  end

  local now_states = {
    question = { "asks", "clock" },
    blocked = { "blocked", "clock" },
    said = { nil, "tag" },
    running = { "running", "terminal" },
    stopped = { "stopped", "document" },
    finished = { "done", "document" },
  }

  -- Its words lead where they wait on the human; elsewhere its name does.
  local function now_row(item, now)
    local state = now_states[item.kind] or {}
    local words = first_line(item.text)
    local waits = words ~= nil and (item.kind == "question" or item.kind == "said")
    local since = age(now - item.at)
    return {
      id = item.fiber_id .. "@" .. (non_empty_string(item.origin) or ""),
      title = waits and clip(words, 120) or item.name,
      subtitle = waits and item.name or (words and clip(words, 120)),
      detail = state[1] and (state[1] .. " · " .. since) or since,
      icon = state[2],
    }
  end

  -- Reading, answering and marking read come back here, so a few things that
  -- wait are a few taps each and never a jump away and back.
  local function open_now(ctx)
    local title = "Now"
    local handled = {}
    while true do
      local data = fetch_now()

      local rows, by_id = {}, {}
      for _, item in ipairs(data.items) do
        local row = now_row(item, data.now)
        -- The fleet takes a moment to hear of an answer.
        local waits = item.kind == "question" or item.kind == "blocked" or item.kind == "said"
        if not (waits and handled[row.id] ~= nil and item.at <= handled[row.id]) then
          by_id[row.id] = item
          rows[#rows + 1] = row
        end
      end
      if #rows == 0 then title = title .. " · Nothing waits or runs" end
      rows[#rows + 1] = { id = "new_thread", title = "New thread with…", icon = "plus" }
      rows[#rows + 1] = { id = "palette", title = "All threads and actions…", icon = "globe" }

      local choice, err = rex.ui.pick({ title = title, items = rows })
      if choice == nil then
        if err ~= nil and err ~= "cancelled" then error("shuttle: " .. tostring(err), 0) end
        return
      elseif choice == "new_thread" then
        start_capture(ctx, fetch_palette(ctx, "focused"), nil, data)
        return
      elseif choice == "palette" then
        open_palette(ctx)
        return
      end

      local item = by_id[choice]
      local outcome = read_item(ctx, item)
      if outcome == "gone" then return end
      title = "Now"
      if outcome == "sent" or outcome == "read" then
        handled[choice] = item.at
        title = (outcome == "sent" and "Sent to " or "Read: ") .. clip(item.name, 40)
      end
    end
  end

  rex.action({
    name = "shuttle_now",
    title = "Shuttle: Now…",
    description = "What asks you, what was said to you, what runs and what just ended: read and answer each in place.",
    category = "Shuttle",
    keywords = "shuttle now questions asks needs waiting running finished answer reply inbox",
    run = open_now,
  })

  rex.action({
    name = "shuttle_palette",
    title = "Shuttle: Jump & Actions…",
    description = "Jump to Desk, Fleet Map, the Queue, a channel, or a thread, or run a lifecycle action on the focused thread.",
    category = "Shuttle",
    keywords = "shuttle palette jump thread channel desk map temper review rest discard session",
    run = open_palette,
  })

  rex.action({
    name = "shuttle_new_thread",
    title = "Shuttle: New Thread…",
    description = "Start a new Shuttle capture session from a prompt.",
    category = "Shuttle",
    keywords = "shuttle new thread capture prompt",
    run = function(ctx)
      local data = fetch_palette(ctx, "focused")
      if data == nil then return end
      start_capture(ctx, data, nil)
    end,
  })

  rex.action({
    name = "shuttle_new_thread_with",
    title = "Shuttle: New Thread With…",
    description = "Start a new thread on an agent and host you choose, the ones you use most first.",
    category = "Shuttle",
    keywords = "shuttle new thread agent model host start",
    run = function(ctx)
      start_capture(ctx, fetch_palette(ctx, "focused"), nil, fetch_now())
    end,
  })

  rex.action({
    name = "shuttle_new_thread_form",
    title = "Shuttle: New Thread Form…",
    description = "Open the form that sets a new thread's agent, effort, host and project — in-app on Rex iOS.",
    category = "Shuttle",
    keywords = "shuttle new thread form agent model effort host machine project capture start",
    run = function(ctx)
      open_in_browser(ctx, "/desk?new=")
    end,
  })

  rex.action({
    name = "shuttle_note",
    title = "Shuttle: Note…",
    description = "Keep a thought as a note under a thread. It starts nothing.",
    category = "Shuttle",
    keywords = "shuttle note capture idea remember jot",
    run = take_note,
  })

  rex.action({
    name = "shuttle_open_page",
    title = "Shuttle: Open Page in Browser",
    description = "Open the focused thread's page (or the Desk) in the browser — in-app on Rex iOS.",
    category = "Shuttle",
    keywords = "shuttle open page browser tapestry desk ios view",
    run = function(ctx)
      local data = fetch_palette(ctx, "focused")
      if data == nil then return end
      local focused = type(data.focused) == "table" and data.focused or {}
      open_in_browser(ctx, non_empty_string(focused.fiber_id) and thread_page(focused) or "/desk")
    end,
  })

  rex.action({
    name = "shuttle_desk",
    title = "Shuttle: Go to Desk",
    description = "Jump to the Shuttle Desk tab.",
    category = "Shuttle",
    keywords = "shuttle desk board",
    run = function(ctx)
      go(ctx, { target = "desk" }, "the Desk")
    end,
  })

  rex.action({
    name = "shuttle_map",
    title = "Shuttle: Go to Fleet Map",
    description = "Jump to the Shuttle Fleet Map tab.",
    category = "Shuttle",
    keywords = "shuttle map fleet archipelago",
    run = function(ctx)
      go(ctx, { target = "map" }, "the Fleet Map")
    end,
  })

  rex.action({
    name = "shuttle_channels",
    title = "Shuttle: Go to Channels",
    description = "Jump to the Shuttle Channels tab.",
    category = "Shuttle",
    keywords = "shuttle channels posts stream",
    run = function(ctx)
      go(ctx, { target = "channels" }, "Channels")
    end,
  })

  rex.action({
    name = "shuttle_queue",
    title = "Shuttle: Go to Queue",
    description = "Jump to the Shuttle Queue tab: what waits on you, one thread at a time.",
    category = "Shuttle",
    keywords = "shuttle queue waiting review next",
    run = function(ctx)
      go(ctx, { target = "queue" }, "the Queue")
    end,
  })

  rex.action({
    name = "shuttle_temper",
    title = "Shuttle: Temper Focused Thread",
    description = "Temper the currently focused Shuttle thread.",
    category = "Shuttle",
    keywords = "shuttle temper done complete",
    run = function(ctx)
      run_focused_action(ctx, "temper")
    end,
  })

  rex.action({
    name = "shuttle_review",
    title = "Shuttle: Send Focused Thread to Review",
    description = "Move the currently focused Shuttle thread to Awaiting review.",
    category = "Shuttle",
    keywords = "shuttle review close awaiting",
    run = function(ctx)
      run_focused_action(ctx, "review")
    end,
  })

  rex.action({
    name = "shuttle_rest",
    title = "Shuttle: Rest Focused Thread…",
    description = "Rest the currently focused Shuttle thread, with a return date or blocker.",
    category = "Shuttle",
    keywords = "shuttle rest snooze stash date calendar until",
    args = { until_date = "string?" },
    run = function(ctx, args)
      local extra = nil
      if type(args) == "table" and type(args.until_date) == "string" then
        extra = { until_val = trim(args.until_date) }
      end
      run_focused_action(ctx, "rest", extra)
    end,
  })

  rex.action({
    name = "shuttle_discard",
    title = "Shuttle: Discard Focused Thread",
    description = "Discard the currently focused Shuttle thread.",
    category = "Shuttle",
    keywords = "shuttle discard compost retire",
    run = function(ctx)
      run_focused_action(ctx, "discard")
    end,
  })

  rex.action({
    name = "shuttle_new_session",
    title = "Shuttle: New Session on Focused Thread",
    description = "Start a fresh worker session on the currently focused Shuttle thread.",
    category = "Shuttle",
    keywords = "shuttle new session fresh worker",
    run = function(ctx)
      run_focused_action(ctx, "new_session")
    end,
  })

  local function voice_target_label(data)
    local dest = type(data.destination) == "table" and data.destination or data.target
    if type(dest) ~= "table" then return nil end
    return non_empty_string(dest.name) or non_empty_string(dest.slug) or non_empty_string(dest.fiber_id)
  end

  local function format_seconds(sec)
    if type(sec) ~= "number" then return nil end
    if math.floor(sec) == sec then return tostring(math.floor(sec)) .. " s" end
    return tostring(sec) .. " s"
  end

  local function open_voice_delay_menu(prefetched)
    local data = prefetched
    if type(data) ~= "table" then
      local raw = http_get("/api/v1/voice")
      data = rex.json.decode(raw)
      if type(data) ~= "table" then
        error("shuttle: unexpected /api/v1/voice response", 0)
      end
    end

    local current = type(data.quiet_seconds) == "number" and data.quiet_seconds or nil
    local presets = {
      { seconds = 2, subtitle = "Snappy back-and-forth" },
      { seconds = 4, subtitle = "Fast conversational" },
      { seconds = 8, subtitle = "Balanced" },
      { seconds = 15, subtitle = "Think aloud / longer pauses" },
      { seconds = 30, subtitle = "Long monologue" },
    }
    local items = {}
    for _, preset in ipairs(presets) do
      local is_current = current ~= nil and math.abs(current - preset.seconds) < 0.001
      items[#items + 1] = {
        id = tostring(preset.seconds),
        title = tostring(preset.seconds) .. " s",
        subtitle = preset.subtitle,
        detail = is_current and "current" or nil,
      }
    end

    local current_label = format_seconds(current)
    local title = current_label and ("Voice Send Delay · " .. current_label) or "Voice Send Delay"
    local choice, pick_err = rex.ui.pick({
      title = title,
      placeholder = "Pick silence wait before sending, or type seconds (e.g. 6)…",
      items = items,
      allow_other = true,
    })
    if choice == nil then
      if pick_err ~= nil and pick_err ~= "cancelled" then error("shuttle: " .. tostring(pick_err), 0) end
      return
    end

    local raw_value = type(choice) == "table" and trim(choice.text or "") or tostring(choice)
    raw_value = raw_value:gsub("%s*[sS]$", "")
    local seconds = tonumber(raw_value)
    if seconds == nil or seconds <= 0 then
      notice("Voice Send Delay", "Enter a positive number of seconds", "Got: " .. raw_value)
      return
    end
    http_post_json("/api/v1/voice", { quiet_seconds = seconds })
  end

  -- Listen follows the thread in view, which this app knows and the daemon may not.
  local function start_listening(ctx)
    local focused = (fetch_palette(ctx, "focused") or {}).focused
    local viewing = type(focused) == "table"
      and { fiber_id = focused.fiber_id, origin = focused.origin, name = focused.title } or nil
    http_post_json("/api/v1/voice", { enabled = true, muted = false, viewing = viewing })
  end

  local function open_voice_menu(ctx)
    local raw = http_get("/api/v1/voice")
    local data = rex.json.decode(raw)
    if type(data) ~= "table" then
      error("shuttle: unexpected /api/v1/voice response", 0)
    end

    local enabled = data.enabled == true
    local muted = data.muted == true
    local state = non_empty_string(data.state) or (enabled and "listening" or "off")
    local target = voice_target_label(data)
    local delay_label = format_seconds(data.quiet_seconds)
    local err_msg = non_empty_string(data.error)

    local title
    local items = {}

    if not enabled then
      title = state == "failed" and "Shuttle Voice · Failed" or "Shuttle Voice · Off"
      items[#items + 1] = {
        id = "start",
        title = "Turn Listening On",
        subtitle = err_msg or "Start live voice capture",
      }
    elseif state == "starting" then
      title = "Shuttle Voice · Starting…"
      items[#items + 1] = {
        id = "stop",
        title = "Turn Listening Off",
        subtitle = "Cancel startup and turn live voice off",
      }
    elseif state == "failed" then
      title = "Shuttle Voice · Failed"
      items[#items + 1] = {
        id = "stop",
        title = "Turn Listening Off",
        subtitle = err_msg or "Reset live voice so it can be restarted",
      }
      items[#items + 1] = {
        id = "start",
        title = "Turn Listening On",
        subtitle = "Retry live voice capture",
      }
    else
      local suffix = target and (" → " .. target) or ""
      title = (muted and "Shuttle Voice · Muted" or "Shuttle Voice · Listening") .. suffix
      if muted then
        items[#items + 1] = {
          id = "start",
          title = "Turn Listening On",
          subtitle = "Resume live voice capture",
        }
      end
      items[#items + 1] = {
        id = "stop",
        title = "Turn Listening Off",
        subtitle = "Stop live voice capture and free recorder resources",
      }
    end

    items[#items + 1] = {
      id = "delay",
      title = "Set Send Delay…",
      subtitle = "Silence wait before sending spoken turns",
      detail = delay_label,
    }

    -- Workers' spoken lines, when the host that listens can speak them.
    local answered, speech = pcall(function()
      return rex.json.decode(http_get("/api/v1/speak?recorder=" .. url_encode(data.recorder)))
    end)
    if answered and type(speech) == "table" and speech.available == true then
      local waiting = 0
      for _, card in ipairs(type(speech.held) == "table" and speech.held or {}) do
        waiting = waiting + (tonumber(card.n) or 0)
      end
      items[#items + 1] = {
        id = "speech",
        title = speech.muted and "Resume Speech" or "Pause Speech",
        subtitle = speech.muted and "Workers' spoken lines wait" or "Hold workers' spoken lines",
        detail = speech.heard == false and "no speaker" or nil,
      }
      if waiting > 0 and not speech.muted then
        items[#items + 1] = {
          id = "waiting",
          title = "Hear Waiting Lines",
          subtitle = "Move to the card waiting longest and play its lines",
          detail = tostring(waiting),
        }
      end
    end

    local choice, pick_err = rex.ui.pick({
      title = title,
      items = items,
    })
    if choice == nil then
      if pick_err ~= nil and pick_err ~= "cancelled" then error("shuttle: " .. tostring(pick_err), 0) end
      return
    end

    if choice == "start" then
      start_listening(ctx)
    elseif choice == "stop" then
      http_post_json("/api/v1/voice", { enabled = false })
    elseif choice == "delay" then
      open_voice_delay_menu(data)
    elseif choice == "speech" then
      http_post_json("/api/v1/speak", { muted = not speech.muted, recorder = speech.recorder })
    elseif choice == "waiting" then
      http_post_json("/api/v1/speak", { inbox = "play", recorder = speech.recorder })
    end
  end

  local function toggle_listening(ctx)
    local raw = http_get("/api/v1/voice")
    local data = rex.json.decode(raw)
    if type(data) ~= "table" then
      error("shuttle: unexpected /api/v1/voice response", 0)
    end

    local enabled = data.enabled == true
    local muted = data.muted == true
    local state = non_empty_string(data.state)

    if not enabled then
      start_listening(ctx)
    elseif state == "starting" and not muted then
      return
    else
      http_post_json("/api/v1/voice", { enabled = false })
    end
  end

  rex.action({
    name = "shuttle_listen_toggle",
    title = "Shuttle: Listen On / Off",
    description = "Start live voice listening if off, or stop it completely if on.",
    category = "Shuttle",
    keywords = "shuttle voice listen mic on off start stop mute toggle hark",
    run = toggle_listening,
  })

  rex.action({
    name = "shuttle_voice",
    title = "Shuttle: Voice…",
    description = "Show live voice status and pick a voice action.",
    category = "Shuttle",
    keywords = "shuttle voice listen mic status on off start stop delay latency speech speaker say pause hark",
    run = open_voice_menu,
  })

  rex.action({
    name = "shuttle_listen_delay",
    title = "Shuttle: Set Voice Delay…",
    description = "Change the silence wait (quiet_seconds) before spoken turns are sent.",
    category = "Shuttle",
    keywords = "shuttle voice listen delay latency quiet seconds pause speed hark",
    run = function()
      open_voice_delay_menu(nil)
    end,
  })

  if opts.key then
    rex.bind(opts.key, "shuttle_palette")
  end

  local action_bindings = {
    { keys.desk, "shuttle_desk" },
    { keys.map, "shuttle_map" },
    { keys.channels, "shuttle_channels" },
    { keys.queue, "shuttle_queue" },
    { keys.temper, "shuttle_temper" },
    { keys.review, "shuttle_review" },
    { keys.rest, "shuttle_rest" },
    { keys.discard, "shuttle_discard" },
    { keys.new_session, "shuttle_new_session" },
    { keys.listen, "shuttle_listen_toggle" },
  }
  for _, pair in ipairs(action_bindings) do
    if non_empty_string(pair[1]) then
      rex.bind(pair[1], pair[2])
    end
  end
end

return M
