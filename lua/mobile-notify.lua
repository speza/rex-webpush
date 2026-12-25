-- Rex -> Direct end-to-end encrypted Web Push notifications
-- Runs via: rex do ~/.config/rex/mobile-notify.lua --all

local HOME = os.getenv("HOME") or ""
local STATE_DIR = os.getenv("REX_WEBPUSH_STATE_DIR") or (HOME .. "/.config/rex/webpush")
local CONFIG_ENV_PATH = STATE_DIR .. "/config.env"
local MAX_COOLDOWN_ENTRIES = 256

local function trim(s)
  if type(s) ~= "string" then
    return ""
  end
  return s:match("^%s*(.-)%s*$")
end

local function load_config_env()
  local cfg = {}
  local f = io.open(CONFIG_ENV_PATH, "r")
  if not f then
    return cfg
  end
  for line in f:lines() do
    local t = trim(line)
    if t ~= "" and t:sub(1, 1) ~= "#" then
      local k, v = t:match("^([^=]+)=(.*)$")
      if k then
        k = trim(k)
        v = trim(v)
        if (#v >= 2) and ((v:sub(1, 1) == '"' and v:sub(-1) == '"') or (v:sub(1, 1) == "'" and v:sub(-1) == "'")) then
          v = v:sub(2, -2)
        end
        cfg[k] = v
      end
    end
  end
  f:close()
  return cfg
end

local FILE_CFG = load_config_env()

local function get_setting(key, default_val)
  local env_val = trim(os.getenv(key))
  if env_val ~= "" then
    return env_val
  end
  local file_val = trim(FILE_CFG[key])
  if file_val ~= "" then
    return file_val
  end
  return default_val
end

local SEND_SCRIPT = get_setting("REX_WEBPUSH_SEND", STATE_DIR .. "/src/send.mjs")
local IDLE_THRESHOLD_SEC = tonumber(get_setting("REX_IDLE_SECONDS", "60")) or 60
local COOLDOWN_SEC = tonumber(get_setting("REX_NOTIFY_COOLDOWN", "3")) or 3
local ERROR_COOLDOWN_SEC = tonumber(get_setting("REX_ERROR_COOLDOWN", "1800")) or 1800
local ALWAYS_NOTIFY = get_setting("REX_ALWAYS_NOTIFY", "0") == "1"

local function file_exists(path)
  local f = io.open(path, "r")
  if f then
    f:close()
    return true
  end
  return false
end

local function find_node()
  local configured = get_setting("REX_NODE_BIN", "")
  if configured ~= "" then
    return configured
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

local function utf8_truncate(s, max_bytes)
  if max_bytes <= 0 then
    return ""
  end
  if #s <= max_bytes then
    return s
  end
  local cut = max_bytes
  -- Back up past trailing UTF-8 continuation bytes (10xxxxxx)
  while cut > 0 do
    local b = s:byte(cut)
    if b < 0x80 or b >= 0xC0 then
      break
    end
    cut = cut - 1
  end
  if cut == 0 then
    return ""
  end
  -- Check whether the leading byte at `cut` starts a sequence that fits in `max_bytes`
  local lead = s:byte(cut)
  local seq_len = 1
  if lead >= 0xF0 then
    seq_len = 4
  elseif lead >= 0xE0 then
    seq_len = 3
  elseif lead >= 0xC0 then
    seq_len = 2
  end
  if (cut + seq_len - 1) > max_bytes then
    cut = cut - 1
  else
    cut = cut + seq_len - 1
  end
  return s:sub(1, cut)
end

local function clean_text(s, max_len)
  if type(s) ~= "string" then
    return ""
  end
  local out = trim(s:gsub("[%c]+", " "))
  if max_len and max_len > 3 and #out > max_len then
    return utf8_truncate(out, max_len - 3) .. "..."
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
  return type(label) ~= "string" or label == "" or label:match("^Window %x+$") ~= nil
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
local last_error_at = {}

local function normalize_error_key(block_id, body)
  -- Collapse numbers so ticking countdowns (e.g. "Resets in 4h51m37s") dedup together
  return block_id .. ":" .. body:gsub("%d+", "#")
end

local function prune_table(tbl, ttl, now)
  local count = 0
  for k, ts in pairs(tbl) do
    if (now - ts) >= ttl then
      tbl[k] = nil
    else
      count = count + 1
    end
  end
  if count >= MAX_COOLDOWN_ENTRIES then
    return {}
  end
  return tbl
end

local function clear_prefix(tbl, prefix)
  for k in pairs(tbl) do
    if k:sub(1, #prefix) == prefix then
      tbl[k] = nil
    end
  end
end

local function push(ctx, body, urgency, tag, is_error)
  local block_id = (ctx and ctx.block_id) or "global"
  local key = block_id .. ":" .. body
  local now = os.time()

  -- Skip subprocess away-checks if the identical notification was just sent
  if last_sent_at[key] and (now - last_sent_at[key]) < COOLDOWN_SEC then
    return
  end

  local err_key = nil
  if is_error and ERROR_COOLDOWN_SEC > 0 then
    err_key = normalize_error_key(block_id, body)
    if last_error_at[err_key] and (now - last_error_at[err_key]) < ERROR_COOLDOWN_SEC then
      return
    end
  end

  if not should_notify() then
    return
  end

  last_sent_at = prune_table(last_sent_at, COOLDOWN_SEC, now)
  last_sent_at[key] = now
  if err_key then
    last_error_at = prune_table(last_error_at, ERROR_COOLDOWN_SEC, now)
    last_error_at[err_key] = now
  end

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
  local block_id = (ctx and ctx.block_id) or ""
  local key = block_id .. ":" .. tostring(ev and ev.id or "default")
  local sig = tostring(record.state or "") .. ":" .. tostring(record.kind or "") .. ":" .. tostring(record.msg or record.message or "")
  local prev = last_status[key]
  last_status[key] = sig

  if sig == prev then
    return
  end

  if record.state == "done" and block_id ~= "" then
    clear_prefix(last_error_at, block_id .. ":")
  end

  local body, urgency = status_body(record)
  if body then
    push(ctx, body, urgency, block_id, record.state == "error")
  end
end)

rex.on("terminal.program_status_removed", function(ctx, ev)
  local block_id = (ctx and ctx.block_id) or ""
  local key = block_id .. ":" .. tostring(ev and ev.id or "default")
  last_status[key] = nil
end)

rex.on("terminal.desktop_notification", function(ctx, ev)
  local block_id = (ctx and ctx.block_id) or ""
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
  push(ctx, text, "normal", block_id)
end)

rex.on("block_closed", function(ctx, ev)
  local block_id = (ctx and ctx.block_id) or ""
  if block_id == "" then
    return
  end
  local prefix = block_id .. ":"
  clear_prefix(last_status, prefix)
  clear_prefix(last_sent_at, prefix)
  clear_prefix(last_error_at, prefix)
end)
