-- Rex -> Direct end-to-end encrypted Web Push notifications
-- Runs via: rex do ~/.config/rex/mobile-notify.lua --all

local HOME = os.getenv("HOME") or ""
local SEND_SCRIPT = os.getenv("REX_WEBPUSH_SEND") or (HOME .. "/.config/rex/webpush/src/send.mjs")
local IDLE_THRESHOLD_SEC = tonumber(os.getenv("REX_IDLE_SECONDS")) or 60
local COOLDOWN_SEC = tonumber(os.getenv("REX_NOTIFY_COOLDOWN")) or 3
local ALWAYS_NOTIFY = os.getenv("REX_ALWAYS_NOTIFY") == "1"

local function trim(s)
  return (s or ""):match("^%s*(.-)%s*$")
end

local function file_exists(path)
  local f = io.open(path, "r")
  if f then
    f:close()
    return true
  end
  return false
end

local function find_node()
  local env_node = trim(os.getenv("REX_NODE_BIN"))
  if env_node ~= "" then
    return env_node
  end
  local candidates = {
    HOME .. "/.local/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  }
  for _, candidate in ipairs(candidates) do
    if file_exists(candidate) then
      return candidate
    end
  end
  return "node"
end

local NODE_BIN = find_node()

local function clean_text(s, max_len)
  local out = trim((s or ""):gsub("[%c]+", " "))
  if max_len and #out > max_len then
    return out:sub(1, max_len - 3) .. "..."
  end
  return out
end

local function is_rex_frontmost()
  local front = rex.exec({ "/usr/bin/lsappinfo", "front" }, { timeout = 2 })
  if not front or not front.ok then
    return false
  end
  local asn = trim(front.stdout)
  if asn == "" then
    return false
  end
  local info = rex.exec({ "/usr/bin/lsappinfo", "info", "-only", "bundleid", "-app", asn }, { timeout = 2 })
  if not info or not info.ok then
    return false
  end
  local bundle_id = info.stdout:match('"CFBundleIdentifier"="([^"]+)"')
  return bundle_id == "com.superlogical.rex"
end

local function idle_seconds()
  local r = rex.exec({ "/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4" }, { timeout = 2 })
  if not r or not r.ok then
    return nil
  end
  local ns = r.stdout:match('"HIDIdleTime"%s*=%s*(%d+)')
  if not ns then
    return nil
  end
  return tonumber(ns) / 1e9
end

local function should_notify()
  if ALWAYS_NOTIFY then
    return true
  end
  if not is_rex_frontmost() then
    return true
  end
  local idle = idle_seconds()
  return idle ~= nil and idle >= IDLE_THRESHOLD_SEC
end

local function is_default_window_label(label)
  return not label or label == "" or label:match("^Window %x+$") ~= nil
end

local function location_label(ctx)
  local params = (ctx and ctx.session_id) and { session_id = ctx.session_id } or {}
  local ok, view = pcall(rex.session.view, params)
  if not ok or not view then
    return "Rex"
  end

  local session_label = clean_text(view.label, 60)
  local tab_label = nil

  if ctx and ctx.block_id and type(view.windows) == "table" then
    for _, win in ipairs(view.windows) do
      if type(win.layers) == "table" then
        for _, layer in ipairs(win.layers) do
          if type(layer.blocks) == "table" then
            for _, blk in ipairs(layer.blocks) do
              if blk.block_id == ctx.block_id then
                if not is_default_window_label(win.label) then
                  tab_label = clean_text(win.label, 60)
                end
                break
              end
            end
          end
          if tab_label then break end
        end
      end
      if tab_label then break end
    end
  end

  local parts = {}
  if session_label ~= "" then
    table.insert(parts, session_label)
  end
  if tab_label and tab_label ~= "" and tab_label ~= session_label then
    table.insert(parts, tab_label)
  end

  if #parts == 0 then
    return "Rex"
  end
  return "Rex: " .. table.concat(parts, " / ")
end

local last_sent_at = {}

local function push(ctx, body, urgency, tag)
  if not should_notify() then
    return
  end

  local key = (ctx and ctx.block_id or "global") .. ":" .. body
  local now = os.time()
  if last_sent_at[key] and (now - last_sent_at[key]) < COOLDOWN_SEC then
    return
  end
  last_sent_at[key] = now

  local title = location_label(ctx)
  local res, err = rex.exec({
    NODE_BIN,
    SEND_SCRIPT,
    title,
    body,
    urgency or "normal",
    tag or "",
  }, { timeout = 10 })

  if not res then
    io.stderr:write("mobile-notify: exec failed: " .. tostring(err) .. "\n")
  elseif not res.ok then
    io.stderr:write("mobile-notify: send exit " .. tostring(res.code) .. ": " .. trim(res.stderr) .. "\n")
  else
    io.stdout:write(os.date("%Y-%m-%d %H:%M:%S") .. " sent: " .. title .. " | " .. body .. "\n")
    io.stdout:flush()
  end
end

local last_status = {}

local function status_body(record)
  local state = record.state
  local app = clean_text(record.app, 40)
  if app == "" then
    app = clean_text(record.effective_app, 40)
  end
  local kind = clean_text(record.kind, 30)
  local msg = clean_text(record.msg or record.message, 120)
  local prefix = (app ~= "") and (app .. ": ") or ""

  local label, urgency
  if state == "blocked" then
    label = (kind ~= "") and ("Waiting for input (" .. kind .. ")") or "Waiting for input"
    urgency = "high"
  elseif state == "error" then
    label = "Error"
    urgency = "high"
  elseif state == "done" then
    label = "Finished"
    urgency = "normal"
  else
    return nil
  end

  if msg ~= "" then
    return prefix .. label .. ": " .. msg, urgency
  end
  return prefix .. label, urgency
end

rex.on("terminal.program_status_changed", function(ctx, ev)
  local record = ev and ev.record
  if type(record) ~= "table" then
    return
  end
  local state = record.state
  local key = (ctx.block_id or "") .. ":" .. tostring(ev.id or "default")
  local prev = last_status[key]
  last_status[key] = state

  if state == prev then
    return
  end

  local body, urgency = status_body(record)
  if body then
    push(ctx, body, urgency, ctx and ctx.block_id or "")
  end
end)

rex.on("terminal.program_status_removed", function(ctx, ev)
  local key = (ctx.block_id or "") .. ":" .. tostring(ev and ev.id or "default")
  last_status[key] = nil
end)

rex.on("terminal.desktop_notification", function(ctx, ev)
  local title = clean_text(ev and ev.title, 60)
  local body = clean_text(ev and ev.body, 140)
  local text
  if title ~= "" and body ~= "" then
    text = title .. ": " .. body
  elseif body ~= "" then
    text = body
  elseif title ~= "" then
    text = title
  else
    text = "Notification"
  end
  push(ctx, text, "normal", ctx and ctx.block_id or "")
end)

rex.on("block_closed", function(ctx, ev)
  local prefix = (ctx and ctx.block_id or "") .. ":"
  if prefix ~= ":" then
    for k in pairs(last_status) do
      if k:sub(1, #prefix) == prefix then
        last_status[k] = nil
      end
    end
  end
end)
