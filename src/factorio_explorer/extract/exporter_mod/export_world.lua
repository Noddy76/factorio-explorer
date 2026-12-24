-- Read-only Factorio 2.1 (Lua API v6) spatial world exporter for Factorio Explorer.
-- Called by control.lua on tick 1; streams compact NDJSON + meta.json into
-- script-output/factorio-explorer/world/.

local ok_cfg, cfg = pcall(require, "config")
if not ok_cfg or type(cfg) ~= "table" then
  cfg = { area = "entities", pad_chunks = 2, include_trees = true }
end

local OUT_PREFIX = "factorio-explorer/world/"
local exported = false

local function invert_enum(tbl)
  local rev = {}
  if type(tbl) == "table" then
    for k, v in pairs(tbl) do
      if type(v) == "number" and rev[v] == nil then
        rev[v] = k
      end
    end
  end
  return rev
end

local STATUS_NAMES = invert_enum(defines.entity_status)
local TRAIN_STATE_NAMES = invert_enum(defines.train_state)
local SIGNAL_STATE_NAMES = invert_enum(defines.signal_state)
local CHAIN_SIGNAL_STATE_NAMES = invert_enum(defines.chain_signal_state)
local WIRE_ORIGIN_RADARS = defines.wire_origin and defines.wire_origin.radars or nil
local RAIL_LAYER_ELEVATED = defines.rail_layer and defines.rail_layer.elevated or nil
local CB_TYPE_NAMES = invert_enum(defines.control_behavior and defines.control_behavior.type)
local LOGI_MODE_NAMES = invert_enum(defines.logistic_mode)
local SECTION_TYPE_NAMES = invert_enum(defines.logistic_section_type)
local WIRE_TYPE_NAMES = invert_enum(defines.wire_type)
local WIRE_CONNECTOR_NAMES = invert_enum(defines.wire_connector_id)
local SILO_STATUS_NAMES = invert_enum(defines.rocket_silo_status)
local HAND_READ_NAMES = invert_enum(
  defines.control_behavior and defines.control_behavior.inserter and defines.control_behavior.inserter.hand_read_mode
)
local BELT_READ_NAMES = invert_enum(
  defines.control_behavior and defines.control_behavior.transport_belt and defines.control_behavior.transport_belt.content_read_mode
)
local FLUID_MODE_NAMES = invert_enum(
  defines.control_behavior and defines.control_behavior.single_fluid_box and defines.control_behavior.single_fluid_box.exclusive_mode
)
local ROBO_READ_NAMES = invert_enum(
  defines.control_behavior and defines.control_behavior.roboport and defines.control_behavior.roboport.read_items_mode
)
local DRILL_READ_NAMES = invert_enum(
  defines.control_behavior and defines.control_behavior.mining_drill and defines.control_behavior.mining_drill.resource_read_mode
)
local LAMP_COLOR_NAMES = invert_enum(
  defines.control_behavior and defines.control_behavior.lamp and defines.control_behavior.lamp.color_mapping_mode
)
local INV_DEF_NAMES = invert_enum(defines.inventory)

-- Transient FX / non-map entity types to skip completely.
local SKIP_TYPES = {
  ["smoke"] = true,
  ["smoke-with-trigger"] = true,
  ["particle"] = true,
  ["leaf-particle"] = true,
  ["particle-source"] = true,
  ["explosion"] = true,
  ["flame-thrower-explosion"] = true,
  ["fire"] = true,
  ["beam"] = true,
  ["stream"] = true,
  ["projectile"] = true,
  ["artillery-projectile"] = true,
  ["artillery-flare"] = true,
  ["sticker"] = true,
  ["flying-text"] = true,
  ["highlight-box"] = true,
  ["speech-bubble"] = true,
  ["arrow"] = true,
  ["character-corpse"] = true,
  ["deconstructible-tile-proxy"] = true,
  ["decorative"] = true,
  ["optimized-decorative"] = true,
  ["rocket-silo-rocket-shadow"] = true,
  ["item-request-proxy"] = true,
}

-- Entity types that determine the active factory bounding box in area="entities" mode.
local FACTORY_BOUND_TYPES = {
  "accumulator", "agricultural-tower", "ammo-turret", "arithmetic-combinator",
  "artillery-turret", "artillery-wagon", "assembling-machine", "asteroid-collector",
  "beacon", "boiler", "burner-generator", "car", "cargo-bay", "cargo-landing-pad",
  "cargo-wagon", "character", "constant-combinator", "construction-robot",
  "container", "curved-rail-a", "curved-rail-b", "decider-combinator",
  "display-panel", "electric-energy-interface", "electric-pole", "electric-turret",
  "elevated-curved-rail-a", "elevated-curved-rail-b", "elevated-half-diagonal-rail",
  "elevated-straight-rail", "entity-ghost", "fluid-turret", "fluid-wagon", "furnace",
  "fusion-generator", "fusion-reactor", "gate", "generator", "half-diagonal-rail",
  "heat-interface", "heat-pipe", "infinity-cargo-wagon", "infinity-container",
  "infinity-pipe", "inserter", "lab", "lamp", "land-mine", "lane-splitter",
  "legacy-curved-rail", "legacy-straight-rail", "lightning-attractor",
  "linked-belt", "linked-container", "loader", "loader-1x1", "locomotive",
  "logistic-container", "logistic-robot", "market", "mining-drill",
  "offshore-pump", "pipe", "pipe-to-ground", "power-switch", "programmable-speaker",
  "proxy-container", "pump", "radar", "rail-chain-signal", "rail-ramp",
  "rail-signal", "rail-support", "reactor", "roboport", "rocket-silo",
  "selector-combinator", "solar-panel", "space-platform-hub", "spider-vehicle",
  "splitter", "storage-tank", "straight-rail", "thruster", "train-stop",
  "transport-belt", "underground-belt", "valve", "wall",
}

local function safe_get(fn, default)
  local ok, val = pcall(fn)
  if ok then
    return val
  end
  return default
end

local function r3(v)
  if type(v) ~= "number" then return v end
  return math.floor(v * 1000 + 0.5) / 1000
end

local function r4(v)
  if type(v) ~= "number" then return v end
  return math.floor(v * 10000 + 0.5) / 10000
end

local function encode_color(c)
  if not c then return nil end
  local r = c.r or c[1] or 0
  local g = c.g or c[2] or 0
  local b = c.b or c[3] or 0
  local a = c.a or c[4]
  if a ~= nil then
    return { r3(r), r3(g), r3(b), r3(a) }
  end
  return { r3(r), r3(g), r3(b) }
end

local function proto_name(val)
  if val == nil then return nil end
  if type(val) == "string" then return val end
  local ok, n = pcall(function() return val.name end)
  if ok and type(n) == "string" then return n end
  return nil
end

local function encode_signal(sig)
  if not sig then return nil end
  if type(sig) == "string" then
    return { name = sig }
  end
  local sname = proto_name(sig.name) or proto_name(sig)
  if not sname then return nil end
  local out = { name = sname }
  if sig.type and sig.type ~= "item" then
    out.type = sig.type
  end
  local qn = proto_name(sig.quality)
  if qn and qn ~= "normal" then
    out.quality = qn
  end
  if sig.comparator and sig.comparator ~= "=" then
    out.cmp = sig.comparator
  end
  return out
end

local function encode_filter_value(f)
  if not f then return nil end
  if type(f) == "string" then
    return { name = f }
  end
  local name = f.name
  if not name and f.value then
    return encode_signal(f.value)
  end
  if not name then return nil end
  local out = { name = name }
  if f.type and f.type ~= "item" then
    out.type = f.type
  end
  local qn = proto_name(f.quality)
  if qn and qn ~= "normal" then
    out.quality = qn
  end
  if f.comparator and f.comparator ~= "=" then
    out.cmp = f.comparator
  end
  return out
end

local function encode_circuit_condition(cond)
  if not cond then return nil end
  local out = { cmp = cond.comparator or "<" }
  if cond.first_signal then out.a = encode_signal(cond.first_signal) end
  if cond.second_signal then out.b = encode_signal(cond.second_signal) end
  if cond.constant ~= nil and not cond.second_signal then out.c = cond.constant end
  if cond.fulfilled ~= nil then out.ok = cond.fulfilled end
  return out
end

local function encode_networks(net)
  if not net then return nil end
  if net.red == true and net.green == true then return nil end
  return { r = net.red == true, g = net.green == true }
end

local function encode_contents(items)
  if not items or #items == 0 then return nil end
  local out = {}
  for i = 1, #items do
    local it = items[i]
    if it.quality and it.quality ~= "normal" then
      out[#out + 1] = { it.name, it.count, it.quality }
    else
      out[#out + 1] = { it.name, it.count }
    end
  end
  return out
end

local function encode_inventory(inv, include_empty)
  if not inv or not inv.valid then return nil end
  local size = #inv
  if size == 0 then return nil end
  local contents = encode_contents(inv.get_contents())
  local slots = nil
  if contents then
    local slist = {}
    for slot = 1, size do
      local stk = inv[slot]
      if stk and stk.valid_for_read then
        local qn = safe_get(function() return stk.quality and stk.quality.name end, nil)
        local sp = safe_get(function() return stk.spoil_percent end, 0)
        local hp = safe_get(function() return stk.health end, 1)
        local extra = nil
        if sp and sp > 0.001 then
          extra = extra or {}
          extra.sp = r3(sp)
        end
        if hp and hp < 0.999 then
          extra = extra or {}
          extra.hp = r3(hp)
        end
        local entry = { slot, stk.name, stk.count }
        if extra then
          entry[4] = (qn and qn ~= "normal") and qn or ""
          entry[5] = extra
        elseif qn and qn ~= "normal" then
          entry[4] = qn
        end
        slist[#slist + 1] = entry
      end
    end
    if #slist > 0 then slots = slist end
  end
  local bar = nil
  if safe_get(function() return inv.supports_bar() end, false) then
    local b = safe_get(function() return inv.get_bar() end, nil)
    if b and b <= size then
      bar = b - 1 -- number of unlocked slots (bar is 1-based first blocked slot)
    end
  end
  local filters = nil
  if safe_get(function() return inv.is_filtered() end, false) then
    local flist = {}
    for slot = 1, size do
      local f = safe_get(function() return inv.get_filter(slot) end, nil)
      if f then
        local ef = encode_filter_value(f)
        if ef then
          ef.slot = slot
          flist[#flist + 1] = ef
        end
      end
    end
    if #flist > 0 then filters = flist end
  end
  if not include_empty and not contents and bar == nil and not filters then
    return nil
  end
  local rec = { sz = size }
  if contents then rec.it = contents end
  if slots then rec.sl = slots end
  if bar ~= nil then rec.bar = bar end
  if filters then rec.flt = filters end
  return rec
end

local function encode_ghost_inventory(ent, gproto, def_id, include_empty)
  if not gproto or def_id == nil then return nil end
  local size = safe_get(function() return gproto.get_inventory_size(def_id, ent.quality) end, nil)
  if not size or size <= 0 then return nil end
  local bar = nil
  if safe_get(function() return ent.inventory_supports_bar(def_id) end, false) then
    local b = safe_get(function() return ent.get_inventory_bar(def_id) end, nil)
    if b and b <= size then
      bar = b - 1 -- number of unlocked slots (bar is 1-based first blocked slot)
    end
  end
  local filters = nil
  if safe_get(function() return ent.is_inventory_filtered(def_id) end, false) then
    local flist = {}
    for slot = 1, size do
      local f = safe_get(function() return ent.get_inventory_filter(def_id, slot) end, nil)
      if f then
        local ef = encode_filter_value(f)
        if ef then
          ef.slot = slot
          flist[#flist + 1] = ef
        end
      end
    end
    if #flist > 0 then filters = flist end
  end
  if not include_empty and bar == nil and not filters then
    return nil
  end
  local rec = { sz = size }
  if bar ~= nil then rec.bar = bar end
  if filters then rec.flt = filters end
  return rec
end

-- Canonical Factorio 2.1 module inventory define per entity type (for entity ghosts).
local MODULE_INV_BY_TYPE = {
  ["assembling-machine"] = defines.inventory.crafter_modules,
  ["furnace"] = defines.inventory.crafter_modules,
  ["rocket-silo"] = defines.inventory.crafter_modules,
  ["beacon"] = defines.inventory.beacon_modules,
  ["lab"] = defines.inventory.lab_modules,
  ["mining-drill"] = defines.inventory.mining_drill_modules,
  ["agricultural-tower"] = defines.inventory.agricultural_tower_modules,
}

-- Canonical Factorio 2.1 inventory mapping by entity type (zero alias duplication).
-- Entry format: { key, defines.inventory.*, include_empty }.
local EXTRA_INVENTORIES_BY_TYPE = {
  ["assembling-machine"] = {
    { "in", defines.inventory.crafter_input, true },
    { "out", defines.inventory.crafter_output, true },
    { "trash", defines.inventory.crafter_trash, false },
    { "dump", defines.inventory.assembling_machine_dump, false },
  },
  ["furnace"] = {
    { "in", defines.inventory.crafter_input, true },
    { "out", defines.inventory.crafter_output, true },
    { "trash", defines.inventory.crafter_trash, false },
  },
  ["rocket-silo"] = {
    { "in", defines.inventory.crafter_input, true },
    { "out", defines.inventory.crafter_output, true },
    { "trash", defines.inventory.rocket_silo_trash, false },
    { "rocket", defines.inventory.rocket_silo_rocket, true },
  },
  ["container"] = {
    { "chest", defines.inventory.chest, true },
  },
  ["logistic-container"] = {
    { "chest", defines.inventory.chest, true },
    { "trash", defines.inventory.logistic_container_trash, false },
  },
  ["infinity-container"] = {
    { "chest", defines.inventory.chest, true },
  },
  ["linked-container"] = {
    { "chest", defines.inventory.linked_container_main, true },
  },
  ["proxy-container"] = {
    { "chest", defines.inventory.proxy_main, true },
  },
  ["cargo-wagon"] = {
    { "chest", defines.inventory.cargo_wagon, true },
  },
  ["infinity-cargo-wagon"] = {
    { "chest", defines.inventory.cargo_wagon, true },
  },
  ["artillery-wagon"] = {
    { "ammo", defines.inventory.artillery_wagon_ammo, true },
  },
  ["car"] = {
    { "chest", defines.inventory.car_trunk, true },
    { "ammo", defines.inventory.car_ammo, true },
    { "trash", defines.inventory.car_trash, false },
  },
  ["spider-vehicle"] = {
    { "chest", defines.inventory.spider_trunk, true },
    { "ammo", defines.inventory.spider_ammo, true },
    { "trash", defines.inventory.spider_trash, false },
  },
  ["roboport"] = {
    { "robot", defines.inventory.roboport_robot, true },
    { "mat", defines.inventory.roboport_material, true },
  },
  ["lab"] = {
    { "in", defines.inventory.lab_input, true },
    { "trash", defines.inventory.lab_trash, false },
  },
  ["ammo-turret"] = {
    { "ammo", defines.inventory.turret_ammo, true },
  },
  ["artillery-turret"] = {
    { "ammo", defines.inventory.artillery_turret_ammo, true },
  },
  ["cargo-landing-pad"] = {
    { "chest", defines.inventory.cargo_landing_pad_main, true },
    { "trash", defines.inventory.cargo_landing_pad_trash, false },
  },
  ["space-platform-hub"] = {
    { "chest", defines.inventory.hub_main, true },
    { "trash", defines.inventory.hub_trash, false },
  },
  ["agricultural-tower"] = {
    { "in", defines.inventory.agricultural_tower_input, true },
    { "out", defines.inventory.agricultural_tower_output, true },
  },
  ["asteroid-collector"] = {
    { "out", defines.inventory.asteroid_collector_output, true },
  },
}

local function extract_inventories(ent, etype, is_ghost)
  local invs = {}
  local has_any = false

  if is_ghost then
    local gproto = safe_get(function() return ent.ghost_prototype end, nil)
    if not gproto then return nil end

    local mdef = MODULE_INV_BY_TYPE[etype]
    if mdef ~= nil then
      local e_mod = encode_ghost_inventory(ent, gproto, mdef, true)
      if e_mod then invs["mod"] = e_mod; has_any = true end
    end

    if defines.inventory.fuel ~= nil then
      local e_fuel = encode_ghost_inventory(ent, gproto, defines.inventory.fuel, true)
      if e_fuel then invs["fuel"] = e_fuel; has_any = true end
    end

    if defines.inventory.burnt_result ~= nil then
      local e_burnt = encode_ghost_inventory(ent, gproto, defines.inventory.burnt_result, false)
      if e_burnt then invs["burnt"] = e_burnt; has_any = true end
    end

    local specs = EXTRA_INVENTORIES_BY_TYPE[etype]
    if specs then
      for i = 1, #specs do
        local key = specs[i][1]
        local def_id = specs[i][2]
        local inc_empty = specs[i][3] == true
        if def_id ~= nil then
          local enc = encode_ghost_inventory(ent, gproto, def_id, inc_empty)
          if enc then
            invs[key] = enc
            has_any = true
          end
        end
      end
    end
  else
    local mod_inv = safe_get(function() return ent.get_module_inventory() end, nil)
    local e_mod = encode_inventory(mod_inv, true)
    if e_mod then invs["mod"] = e_mod; has_any = true end

    local fuel_inv = safe_get(function() return ent.get_fuel_inventory() end, nil)
    local e_fuel = encode_inventory(fuel_inv, true)
    if e_fuel then invs["fuel"] = e_fuel; has_any = true end

    local burnt_inv = safe_get(function() return ent.get_burnt_result_inventory() end, nil)
    local e_burnt = encode_inventory(burnt_inv, false)
    if e_burnt then invs["burnt"] = e_burnt; has_any = true end

    local specs = EXTRA_INVENTORIES_BY_TYPE[etype]
    if specs then
      for i = 1, #specs do
        local key = specs[i][1]
        local def_id = specs[i][2]
        local inc_empty = specs[i][3] == true
        if def_id ~= nil then
          local inv = safe_get(function() return ent.get_inventory(def_id) end, nil)
          local enc = encode_inventory(inv, inc_empty)
          if enc then
            invs[key] = enc
            has_any = true
          end
        end
      end
    end
  end

  if has_any then return invs end
  return nil
end

local function encode_logistic_sections(sections_obj)
  if not sections_obj then return nil end
  local secs = safe_get(function() return sections_obj.sections end, nil)
  if not secs or #secs == 0 then return nil end
  local out = {}
  for i = 1, #secs do
    local s = secs[i]
    local raw_filters = safe_get(function() return s.filters end, nil)
    local flist = {}
    if raw_filters then
      for j = 1, #raw_filters do
        local lf = raw_filters[j]
        if lf and lf.value then
          local sig = encode_signal(lf.value)
          if sig then
            if lf.min ~= nil then sig.min = lf.min end
            if lf.max ~= nil then sig.max = lf.max end
            if lf.import_from then
              local imp = proto_name(lf.import_from)
              if imp then sig.imp = imp end
            end
            flist[#flist + 1] = sig
          end
        end
      end
    end
    local grp = safe_get(function() return s.group end, "")
    local stype = SECTION_TYPE_NAMES[safe_get(function() return s.type end, -1)]
    if #flist > 0 or (grp and grp ~= "") or (stype and stype ~= "manual") then
      local srec = {
        act = safe_get(function() return s.active end, true),
      }
      if grp and grp ~= "" then srec.grp = grp end
      local mult = safe_get(function() return s.multiplier end, 1)
      if mult and mult ~= 1 then srec.mult = r3(mult) end
      if stype and stype ~= "manual" then srec.tp = stype end
      if #flist > 0 then srec.flt = flist end
      out[#out + 1] = srec
    end
  end
  if #out > 0 then return out end
  return nil
end

local function extract_logistics(ent)
  local pts = safe_get(function() return ent.get_logistic_point() end, nil)
  if not pts then return nil end
  if type(pts) ~= "table" or pts.valid ~= nil then
    pts = { pts }
  end
  local out = {}
  for i = 1, #pts do
    local pt = pts[i]
    if pt and pt.valid then
      local mode = LOGI_MODE_NAMES[pt.mode] or tostring(pt.mode)
      local sections = encode_logistic_sections(pt)
      local net = safe_get(function() return pt.logistic_network end, nil)
      local trash = safe_get(function() return pt.trash_not_requested end, false)
      local en = safe_get(function() return pt.enabled end, true)
      if mode ~= "none" or sections or trash or not en then
        local prec = { mode = mode }
        if not en then prec.en = false end
        if trash then prec.trash = true end
        if net and net.valid then prec.net = net.network_id end
        if sections then prec.sec = sections end
        out[#out + 1] = prec
      end
    end
  end
  if #out > 0 then return out end
  return nil
end

local function encode_signals_last_tick(cb)
  local sigs = safe_get(function() return cb.signals_last_tick end, nil)
  if not sigs or #sigs == 0 then return nil end
  local out = {}
  local limit = math.min(#sigs, 24)
  for i = 1, limit do
    local s = sigs[i]
    if s and s.signal and s.signal.name then
      local row = { s.signal.name, s.count }
      if s.signal.type and s.signal.type ~= "item" then
        row[3] = s.signal.type
      end
      if s.signal.quality and s.signal.quality ~= "normal" then
        row[3] = row[3] or "item"
        row[4] = s.signal.quality
      end
      out[#out + 1] = row
    end
  end
  if #out > 0 then return out end
  return nil
end

local function extract_control_behavior(ent)
  local cb = safe_get(function() return ent.get_control_behavior() end, nil)
  if not cb or not cb.valid then return nil end
  local cb_type = CB_TYPE_NAMES[cb.type] or tostring(cb.type)
  local out = { tp = cb_type }
  local interesting = false

  -- Generic on/off fields (shared by many subclasses)
  local c_en = safe_get(function() return cb.circuit_enable_disable end, false)
  if c_en then
    out.c_en = true
    out.c_cond = encode_circuit_condition(safe_get(function() return cb.circuit_condition end, nil))
    interesting = true
  end
  local l_en = safe_get(function() return cb.connect_to_logistic_network end, false)
  if l_en then
    out.l_en = true
    out.l_cond = encode_circuit_condition(safe_get(function() return cb.logistic_condition end, nil))
    interesting = true
  end

  if cb_type == "arithmetic_combinator" then
    local p = safe_get(function() return cb.parameters end, nil)
    if p then
      out.op = p.operation
      if p.first_signal then out.a = encode_signal(p.first_signal) else out.a_c = p.first_constant end
      out.a_n = encode_networks(p.first_signal_networks)
      if p.second_signal then out.b = encode_signal(p.second_signal) else out.b_c = p.second_constant end
      out.b_n = encode_networks(p.second_signal_networks)
      if p.output_signal then out.o = encode_signal(p.output_signal) end
      out.sigs = encode_signals_last_tick(cb)
      interesting = true
    end
  elseif cb_type == "decider_combinator" then
    local p = safe_get(function() return cb.parameters end, nil)
    if p then
      local conds = {}
      for i = 1, #(p.conditions or {}) do
        local c = p.conditions[i]
        local cr = { cmp = c.comparator or "<", ct = c.compare_type or "or" }
        if c.first_signal then cr.a = encode_signal(c.first_signal) end
        cr.a_n = encode_networks(c.first_signal_networks)
        if c.second_signal then cr.b = encode_signal(c.second_signal) else cr.c = c.constant or 0 end
        cr.b_n = encode_networks(c.second_signal_networks)
        conds[#conds + 1] = cr
      end
      local function enc_outputs(arr)
        if not arr or #arr == 0 then return nil end
        local res = {}
        for i = 1, #arr do
          local o = arr[i]
          local orow = { sig = encode_signal(o.signal), copy = o.copy_count_from_input ~= false }
          if not orow.copy and o.constant ~= nil then orow.c = o.constant end
          orow.n = encode_networks(o.networks)
          res[#res + 1] = orow
        end
        return res
      end
      out.conds = conds
      out.outs = enc_outputs(p.outputs)
      out.else_outs = enc_outputs(p.else_outputs)
      out.sigs = encode_signals_last_tick(cb)
      interesting = true
    end
  elseif cb_type == "constant_combinator" then
    out.en = safe_get(function() return cb.enabled end, true)
    out.sec = encode_logistic_sections(cb)
    interesting = true
  elseif cb_type == "selector_combinator" then
    local p = safe_get(function() return cb.parameters end, nil)
    if p then
      out.op = p.operation
      if p.index_signal then out.idx_sig = encode_signal(p.index_signal) end
      if p.index_constant ~= nil then out.idx_c = p.index_constant end
      if p.select_max ~= nil then out.max = p.select_max end
      if p.count_signal then out.cnt_sig = encode_signal(p.count_signal) end
      if p.random_update_interval ~= nil then out.rnd = p.random_update_interval end
      if p.quality_filter then out.qf = p.quality_filter end
      out.sigs = encode_signals_last_tick(cb)
      interesting = true
    end
  elseif cb_type == "assembling_machine" or cb_type == "furnace" then
    local flags = {}
    if safe_get(function() return cb.circuit_set_recipe end, false) then flags[#flags + 1] = "set_recipe" end
    if safe_get(function() return cb.circuit_read_contents end, false) then flags[#flags + 1] = "read_contents" end
    if safe_get(function() return cb.include_in_crafting end, false) then flags[#flags + 1] = "include_crafting" end
    if safe_get(function() return cb.circuit_read_ingredients end, false) then flags[#flags + 1] = "read_ingredients" end
    if safe_get(function() return cb.circuit_read_recipe_finished end, false) then
      flags[#flags + 1] = "read_finished"
      out.fin_sig = encode_signal(safe_get(function() return cb.circuit_recipe_finished_signal end, nil))
    end
    if safe_get(function() return cb.circuit_read_working end, false) then
      flags[#flags + 1] = "read_working"
      out.wrk_sig = encode_signal(safe_get(function() return cb.circuit_working_signal end, nil))
    end
    if safe_get(function() return cb.read_fuel end, false) then flags[#flags + 1] = "read_fuel" end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "inserter" then
    local flags = {}
    if safe_get(function() return cb.circuit_read_hand_contents end, false) then
      flags[#flags + 1] = "read_hand:" .. (HAND_READ_NAMES[safe_get(function() return cb.circuit_hand_read_mode end, -1)] or "hold")
    end
    if safe_get(function() return cb.circuit_set_stack_size end, false) then
      flags[#flags + 1] = "set_stack"
      out.ss_sig = encode_signal(safe_get(function() return cb.circuit_stack_control_signal end, nil))
    end
    if safe_get(function() return cb.circuit_set_filters end, false) then flags[#flags + 1] = "set_filters" end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "transport_belt" then
    if safe_get(function() return cb.read_contents end, false) then
      out.read = BELT_READ_NAMES[safe_get(function() return cb.read_contents_mode end, -1)] or "hold"
      interesting = true
    end
  elseif cb_type == "splitter" then
    local flags = {}
    if safe_get(function() return cb.set_filter end, false) then flags[#flags + 1] = "set_filter" end
    if safe_get(function() return cb.set_input_side end, false) then
      flags[#flags + 1] = "set_input"
      out.in_l = encode_circuit_condition(safe_get(function() return cb.input_left_condition end, nil))
      out.in_r = encode_circuit_condition(safe_get(function() return cb.input_right_condition end, nil))
    end
    if safe_get(function() return cb.set_output_side end, false) then
      flags[#flags + 1] = "set_output"
      out.out_l = encode_circuit_condition(safe_get(function() return cb.output_left_condition end, nil))
      out.out_r = encode_circuit_condition(safe_get(function() return cb.output_right_condition end, nil))
    end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "train_stop" then
    local flags = {}
    if safe_get(function() return cb.send_to_train end, false) then flags[#flags + 1] = "send_to_train" end
    if safe_get(function() return cb.read_from_train end, false) then flags[#flags + 1] = "read_from_train" end
    if safe_get(function() return cb.read_stopped_train end, false) then
      flags[#flags + 1] = "read_stopped_train"
      out.st_sig = encode_signal(safe_get(function() return cb.stopped_train_signal end, nil))
    end
    if safe_get(function() return cb.set_trains_limit end, false) then
      flags[#flags + 1] = "set_limit"
      out.lim_sig = encode_signal(safe_get(function() return cb.trains_limit_signal end, nil))
    end
    if safe_get(function() return cb.read_trains_count end, false) then
      flags[#flags + 1] = "read_count"
      out.cnt_sig = encode_signal(safe_get(function() return cb.trains_count_signal end, nil))
    end
    if safe_get(function() return cb.set_priority end, false) then
      flags[#flags + 1] = "set_priority"
      out.pri_sig = encode_signal(safe_get(function() return cb.priority_signal end, nil))
    end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "single_fluid_box" then
    local m = FLUID_MODE_NAMES[safe_get(function() return cb.circuit_exclusive_mode_of_operation end, -1)]
    if m and m ~= "none" then out.mode = m; interesting = true end
    if safe_get(function() return cb.read_temperature end, false) then
      out.tmp_sig = encode_signal(safe_get(function() return cb.temperature_signal end, nil))
      interesting = true
    end
  elseif cb_type == "container" or cb_type == "logistic_container" then
    local flags = {}
    if safe_get(function() return cb.read_contents end, false) then flags[#flags + 1] = "read_contents" end
    if safe_get(function() return cb.set_requests end, false) then flags[#flags + 1] = "set_requests" end
    if safe_get(function() return cb.read_empty_slots end, false) then
      flags[#flags + 1] = "read_empty"
      out.emp_sig = encode_signal(safe_get(function() return cb.empty_slots_signal end, nil))
    end
    if safe_get(function() return cb.circuit_condition_enabled end, false) then
      out.c_en = true
      out.c_cond = encode_circuit_condition(safe_get(function() return cb.circuit_condition end, nil))
      interesting = true
    end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "roboport" then
    local rm = ROBO_READ_NAMES[safe_get(function() return cb.read_items_mode end, -1)]
    if rm and rm ~= "none" then out.read = rm; interesting = true end
    if safe_get(function() return cb.read_robot_stats end, false) then out.stats = true; interesting = true end
  elseif cb_type == "mining_drill" then
    if safe_get(function() return cb.circuit_read_resources end, false) then
      out.read = DRILL_READ_NAMES[safe_get(function() return cb.resource_read_mode end, -1)] or "this_miner"
      interesting = true
    end
  elseif cb_type == "accumulator" then
    if safe_get(function() return cb.read_charge end, false) then
      out.sig = encode_signal(safe_get(function() return cb.output_signal end, nil))
      interesting = true
    end
  elseif cb_type == "lamp" then
    if safe_get(function() return cb.use_colors end, false) then
      out.colors = LAMP_COLOR_NAMES[safe_get(function() return cb.color_mode end, -1)] or "color_mapping"
      interesting = true
    end
  elseif cb_type == "pump" then
    if safe_get(function() return cb.set_filter end, false) then out.flags = { "set_filter" }; interesting = true end
  elseif cb_type == "loader" then
    local flags = {}
    if safe_get(function() return cb.circuit_set_filters end, false) then flags[#flags + 1] = "set_filters" end
    if safe_get(function() return cb.circuit_read_transfers end, false) then flags[#flags + 1] = "read_transfers" end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "rail_signal" or cb_type == "rail_chain_signal" then
    local flags = {}
    if safe_get(function() return cb.read_signal end, false) then flags[#flags + 1] = "read_signal" end
    if safe_get(function() return cb.close_signal end, false) then
      flags[#flags + 1] = "close_signal"
      out.c_cond = encode_circuit_condition(safe_get(function() return cb.circuit_condition end, nil))
    end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "display_panel" then
    local recs = safe_get(function() return cb.records end, nil)
    if recs and #recs > 0 then
      local rlist = {}
      for i = 1, #recs do
        local r = recs[i]
        rlist[#rlist + 1] = {
          text = r.text,
          icon = encode_signal(r.icon),
          cond = encode_circuit_condition(r.condition),
        }
      end
      out.recs = rlist
      interesting = true
    end
  elseif cb_type == "programmable_speaker" then
    out.c_cond = encode_circuit_condition(safe_get(function() return cb.circuit_condition end, nil))
    interesting = true
  elseif cb_type == "boiler" or cb_type == "reactor" or cb_type == "lab" then
    local flags = {}
    if safe_get(function() return cb.read_fuel end, false) then flags[#flags + 1] = "read_fuel" end
    if safe_get(function() return cb.read_temperature end, false) then
      flags[#flags + 1] = "read_temp"
      out.tmp_sig = encode_signal(safe_get(function() return cb.temperature_signal end, nil))
    end
    if safe_get(function() return cb.read_contents end, false) then flags[#flags + 1] = "read_contents" end
    if #flags > 0 then out.flags = flags; interesting = true end
  elseif cb_type == "wall" then
    local flags = {}
    if safe_get(function() return cb.read_sensor end, false) then flags[#flags + 1] = "read_sensor" end
    if safe_get(function() return cb.open_gate end, false) then
      flags[#flags + 1] = "open_gate"
      out.c_cond = encode_circuit_condition(safe_get(function() return cb.circuit_condition end, nil))
    end
    if #flags > 0 then out.flags = flags; interesting = true end
  end

  if interesting then return out end
  return nil
end

local function encode_wait_conditions(conds)
  if not conds or #conds == 0 then return nil end
  local out = {}
  for i = 1, #conds do
    local w = conds[i]
    local wrec = { tp = w.type }
    if w.compare_type and w.compare_type ~= "or" then wrec.ct = w.compare_type end
    if w.ticks then wrec.ticks = w.ticks end
    if w.station then wrec.st = w.station end
    if w.planet then wrec.pl = w.planet end
    if w.condition then wrec.cond = encode_circuit_condition(w.condition) end
    out[#out + 1] = wrec
  end
  return out
end

local function encode_schedule_records(recs)
  if not recs or #recs == 0 then return nil end
  local out = {}
  for i = 1, #recs do
    local r = recs[i]
    local rrec = {}
    if r.station then rrec.st = r.station end
    if r.temporary then rrec.temp = true end
    if r.created_by_interrupt then rrec.intr = true end
    local wc = encode_wait_conditions(r.wait_conditions)
    if wc then rrec.wait = wc end
    out[#out + 1] = rrec
  end
  return out
end

local function encode_train(tr)
  local carriages = {}
  for i = 1, #tr.carriages do
    local c = tr.carriages[i]
    if c and c.valid and c.unit_number then
      carriages[#carriages + 1] = c.unit_number
    end
  end
  local sched_out = nil
  local sched = safe_get(function() return tr.get_schedule() end, nil)
  if sched then
    local recs = encode_schedule_records(safe_get(function() return sched.get_records() end, nil))
    local intrs_raw = safe_get(function() return sched.get_interrupts() end, nil)
    local intrs = nil
    if intrs_raw and #intrs_raw > 0 then
      intrs = {}
      for i = 1, #intrs_raw do
        local ir = intrs_raw[i]
        intrs[#intrs + 1] = {
          name = ir.name,
          conds = encode_wait_conditions(ir.conditions),
          targets = encode_schedule_records(ir.targets),
          inside = ir.inside_interrupt or nil,
        }
      end
    end
    if recs or intrs then
      sched_out = {
        cur = safe_get(function() return sched.current end, 1),
        recs = recs,
        intrs = intrs,
      }
    end
  end

  local fluids = safe_get(function() return tr.get_fluid_contents() end, nil)
  local fluids_clean = nil
  if fluids then
    for fname, amt in pairs(fluids) do
      if amt and amt > 0 then
        fluids_clean = fluids_clean or {}
        fluids_clean[fname] = r3(amt)
      end
    end
  end

  local st = safe_get(function() return tr.station end, nil)
  return {
    id = tr.id,
    grp = (tr.group and tr.group ~= "") and tr.group or nil,
    man = tr.manual_mode or nil,
    state = TRAIN_STATE_NAMES[tr.state] or tostring(tr.state),
    spd = r3(tr.speed or 0),
    st_u = (st and st.valid) and st.unit_number or nil,
    cars = carriages,
    it = encode_contents(safe_get(function() return tr.get_contents() end, nil)),
    fl = fluids_clean,
    sched = sched_out,
  }
end

-- Extract flat ordered `{pi=proto_index, hide=bool, ct=connection_type}` per pipe connection
-- from `ent.get_fluid_box_prototype(fi)` (handles both single LuaFluidBoxPrototype and merged array).
local function extract_fb_proto_meta(fb_proto)
  if not fb_proto then return nil end
  local list
  if type(fb_proto) == "table" and fb_proto.valid == nil then
    list = fb_proto
  else
    list = { fb_proto }
  end
  local out = {}
  for i = 1, #list do
    local p = list[i]
    if p and safe_get(function() return p.valid end, false) then
      local pidx = safe_get(function() return p.index end, 0) or 0
      local pdefs = safe_get(function() return p.pipe_connections end, nil)
      if pdefs then
        for j = 1, #pdefs do
          local pd = pdefs[j]
          out[#out + 1] = {
            pi = pidx,
            hide = pd.hide_connection_info == true,
            ct = pd.connection_type or "normal",
          }
        end
      end
    end
  end
  return out
end

-- Extract production_type (`"i"`, `"o"`, `"io"`), prototype filter, and volume from
-- `ent.get_fluid_box_prototype(fi)` (handles single LuaFluidBoxPrototype or merged array).
local function extract_fb_proto_info(fb_proto, quality)
  if not fb_proto then return nil end
  local list
  if type(fb_proto) == "table" and fb_proto.valid == nil then
    list = fb_proto
  else
    list = { fb_proto }
  end
  local has_in = false
  local has_out = false
  local filt_name = nil
  local vol_sum = 0
  for i = 1, #list do
    local p = list[i]
    if p and safe_get(function() return p.valid end, false) then
      local pt = safe_get(function() return p.production_type end, nil)
      if pt == "input" then
        has_in = true
      elseif pt == "output" then
        has_out = true
      elseif pt == "input-output" or pt == "input-output-2" then
        has_in = true
        has_out = true
      end
      if not filt_name then
        local pf = safe_get(function() return p.filter end, nil)
        if pf and pf.name then filt_name = pf.name end
      end
      local v = safe_get(function() return p.get_volume(quality) end, nil)
      if v and v > 0 then vol_sum = vol_sum + v end
    end
  end
  local prod = nil
  if has_in and has_out then
    prod = "io"
  elseif has_in then
    prod = "i"
  elseif has_out then
    prod = "o"
  end
  if prod or filt_name or vol_sum > 0 then
    return {
      prod = prod,
      filt = filt_name,
      cap = vol_sum > 0 and vol_sum or nil,
    }
  end
  return nil
end

local function flow_dir_code(fd)
  if fd == "input" then return "i" end
  if fd == "output" then return "o" end
  return "b"
end

local function compute_surface_bounds(surface)
  local area_mode = cfg.area or "entities"
  local pad = (cfg.pad_chunks or 2) * 32
  local all_min = { x = 2 ^ 30, y = 2 ^ 30 }
  local all_max = { x = -2 ^ 30, y = -2 ^ 30 }
  local ent_min = { x = 2 ^ 30, y = 2 ^ 30 }
  local ent_max = { x = -2 ^ 30, y = -2 ^ 30 }
  local all_count = 0
  local ent_count = 0
  local generated_chunks = {}

  for chunk in surface.get_chunks() do
    if surface.is_chunk_generated(chunk) then
      local lt = chunk.area.left_top
      local rb = chunk.area.right_bottom
      all_min.x = math.min(all_min.x, lt.x)
      all_min.y = math.min(all_min.y, lt.y)
      all_max.x = math.max(all_max.x, rb.x)
      all_max.y = math.max(all_max.y, rb.y)
      all_count = all_count + 1
      generated_chunks[#generated_chunks + 1] = { x = chunk.x, y = chunk.y, area = chunk.area }

      if area_mode == "entities" then
        local has_ent = surface.count_entities_filtered({
          area = chunk.area,
          limit = 1,
          type = FACTORY_BOUND_TYPES,
        }) > 0
        if has_ent then
          ent_min.x = math.min(ent_min.x, lt.x)
          ent_min.y = math.min(ent_min.y, lt.y)
          ent_max.x = math.max(ent_max.x, rb.x)
          ent_max.y = math.max(ent_max.y, rb.y)
          ent_count = ent_count + 1
        end
      end
    end
  end

  if all_count == 0 then
    return nil, nil, generated_chunks
  end

  local wmin, wmax
  if area_mode == "entities" and ent_count > 0 then
    wmin = { x = math.max(all_min.x, ent_min.x - pad), y = math.max(all_min.y, ent_min.y - pad) }
    wmax = { x = math.min(all_max.x, ent_max.x + pad), y = math.min(all_max.y, ent_max.y + pad) }
  else
    wmin = all_min
    wmax = all_max
  end
  return wmin, wmax, generated_chunks
end

-- Space Exploration delta-V & zone metadata (matches SE scripts/zone.lua constants & formulas).
local SE_TRAVEL_COST_INTERSTELLAR = 400
local SE_TRAVEL_COST_STAR_GRAVITY = 500
local SE_TRAVEL_COST_PLANET_GRAVITY = 100
local SE_TRAVEL_COST_SPACE_DISTORTION = SE_TRAVEL_COST_INTERSTELLAR * 25

local function collect_se_surface_metadata()
  if not (remote and remote.interfaces and remote.interfaces["space-exploration"]) then
    return nil
  end
  local iface = remote.interfaces["space-exploration"]
  local zones_by_id = {}
  local zones_by_surface = {}
  local nauvis_zone = nil

  if iface.get_zone_index then
    local ok, zlist = pcall(remote.call, "space-exploration", "get_zone_index", {})
    if ok and type(zlist) == "table" then
      for _, z in pairs(zlist) do
        if type(z) == "table" and z.index ~= nil then
          zones_by_id[z.index] = z
          if z.surface_index ~= nil then
            zones_by_surface[z.surface_index] = z
          end
          if z.is_homeworld and not nauvis_zone then
            nauvis_zone = z
          end
        end
      end
    end
  end

  if not nauvis_zone and iface.get_zone_from_name then
    local ok, nz = pcall(remote.call, "space-exploration", "get_zone_from_name", { zone_name = "Nauvis" })
    if ok and type(nz) == "table" then
      nauvis_zone = zones_by_id[nz.index] or nz
    end
  end
  if not nauvis_zone then
    nauvis_zone = zones_by_surface[1]
  end

  local function get_parent(z)
    if type(z) ~= "table" or z.parent_index == nil then return nil end
    return zones_by_id[z.parent_index]
  end

  local function get_star_gw(z, depth)
    if type(z) ~= "table" or (depth or 0) > 8 then return 0 end
    if z.type == "orbit" then
      local p = get_parent(z)
      if p then return get_star_gw(p, (depth or 0) + 1) end
    end
    return z.star_gravity_well or 0
  end

  local function get_planet_gw(z, depth)
    if type(z) ~= "table" or (depth or 0) > 8 then return 0 end
    if z.type == "orbit" then
      local p = get_parent(z)
      if p then
        if p.type == "star" then
          return 0
        elseif p.type == "planet" then
          return get_planet_gw(p, (depth or 0) + 1) - 1
        else
          return get_planet_gw(p, (depth or 0) + 1) - 0.5
        end
      end
    end
    return z.planet_gravity_well or 0
  end

  local function get_space_distortion(z)
    if type(z) ~= "table" then return 0 end
    if z.space_distortion ~= nil then return z.space_distortion end
    return (z.type == "anomaly") and 1 or 0
  end

  local function get_stellar_pos(z, depth)
    if type(z) ~= "table" or (depth or 0) > 8 then return nil end
    if z.type == "anomaly" then return { x = 0, y = 0 } end
    if z.stellar_position ~= nil then return z.stellar_position end
    local p = get_parent(z)
    if p then return get_stellar_pos(p, (depth or 0) + 1) end
    return nil
  end

  local function compute_travel_delta_v(origin, dest)
    if type(origin) ~= "table" or type(dest) ~= "table" then return nil end
    if origin.index ~= nil and origin.index == dest.index then return 0 end
    local o_sd = get_space_distortion(origin)
    local d_sd = get_space_distortion(dest)
    local o_sgw = get_star_gw(origin, 0)
    local d_sgw = get_star_gw(dest, 0)
    local o_pgw = get_planet_gw(origin, 0)
    local d_pgw = get_planet_gw(dest, 0)

    if o_sd > 0 and d_sd > 0 then
      return SE_TRAVEL_COST_INTERSTELLAR * math.abs(o_sd - d_sd)
    elseif o_sd > 0 then
      return SE_TRAVEL_COST_SPACE_DISTORTION + SE_TRAVEL_COST_STAR_GRAVITY * d_sgw + SE_TRAVEL_COST_PLANET_GRAVITY * d_pgw
    elseif d_sd > 0 then
      return SE_TRAVEL_COST_SPACE_DISTORTION + SE_TRAVEL_COST_STAR_GRAVITY * o_sgw + SE_TRAVEL_COST_PLANET_GRAVITY * o_pgw
    end

    local o_sp = get_stellar_pos(origin, 0)
    local d_sp = get_stellar_pos(dest, 0)
    if not (o_sp and d_sp) then return nil end
    if o_sp.x == d_sp.x and o_sp.y == d_sp.y then
      if o_sgw == d_sgw then
        return SE_TRAVEL_COST_PLANET_GRAVITY * math.abs(o_pgw - d_pgw)
      else
        return SE_TRAVEL_COST_STAR_GRAVITY * math.abs(d_sgw - o_sgw)
          + SE_TRAVEL_COST_PLANET_GRAVITY * o_pgw
          + SE_TRAVEL_COST_PLANET_GRAVITY * d_pgw
      end
    else
      local dx = (o_sp.x or 0) - (d_sp.x or 0)
      local dy = (o_sp.y or 0) - (d_sp.y or 0)
      return SE_TRAVEL_COST_INTERSTELLAR * math.sqrt(dx * dx + dy * dy)
        + SE_TRAVEL_COST_STAR_GRAVITY * o_sgw
        + SE_TRAVEL_COST_PLANET_GRAVITY * o_pgw
        + SE_TRAVEL_COST_STAR_GRAVITY * d_sgw
        + SE_TRAVEL_COST_PLANET_GRAVITY * d_pgw
    end
  end

  return {
    zones_by_surface = zones_by_surface,
    nauvis_zone = nauvis_zone,
    has_surface_type = iface.get_surface_type ~= nil,
    compute_delta_v = compute_travel_delta_v,
  }
end

-- Factorio 2.0/2.1 Space Age planet distances from Nauvis (shortest-path km over space connections).
local function collect_space_age_distances()
  local dists = {}
  local conns = safe_get(function() return prototypes and prototypes.space_connection end, nil)
  if not conns then return dists end

  local adj = {}
  local has_edge = false
  local ok_iter = pcall(function()
    for _, conn in pairs(conns) do
      local from_n = conn.from and conn.from.name
      local to_n = conn.to and conn.to.name
      local len = tonumber(conn.length)
      if from_n and to_n and len and len >= 0 then
        adj[from_n] = adj[from_n] or {}
        adj[to_n] = adj[to_n] or {}
        if adj[from_n][to_n] == nil or len < adj[from_n][to_n] then
          adj[from_n][to_n] = len
        end
        if adj[to_n][from_n] == nil or len < adj[to_n][from_n] then
          adj[to_n][from_n] = len
        end
        has_edge = true
      end
    end
  end)
  if not ok_iter or not has_edge or not adj["nauvis"] then
    return dists
  end

  dists["nauvis"] = 0
  local visited = {}
  while true do
    local best_u = nil
    local best_d = math.huge
    for node, d in pairs(dists) do
      if not visited[node] and d < best_d then
        best_u = node
        best_d = d
      end
    end
    if not best_u then break end
    visited[best_u] = true
    local neighbors = adj[best_u]
    if neighbors then
      for nb, w in pairs(neighbors) do
        local nd = best_d + w
        if dists[nb] == nil or nd < dists[nb] then
          dists[nb] = nd
        end
      end
    end
  end

  local rounded = {}
  for node, d in pairs(dists) do
    rounded[node] = math.floor(d + 0.5)
  end
  return rounded
end

local function export_surface(surface, space_meta)
  local wmin, wmax, generated_chunks = compute_surface_bounds(surface)
  if not wmin then
    return nil
  end

  local sidx = surface.index
  local tiles_path = OUT_PREFIX .. "s" .. sidx .. "_tiles.jsonl"
  local decos_path = OUT_PREFIX .. "s" .. sidx .. "_decoratives.jsonl"
  local ents_path = OUT_PREFIX .. "s" .. sidx .. "_entities.jsonl"
  local wires_path = OUT_PREFIX .. "s" .. sidx .. "_wires.jsonl"

  -- Truncate/init output files
  helpers.write_file(tiles_path, "", false)
  helpers.write_file(decos_path, "", false)
  helpers.write_file(ents_path, "", false)
  helpers.write_file(wires_path, "", false)

  local cmin_x = math.floor(wmin.x / 32)
  local cmin_y = math.floor(wmin.y / 32)
  local cmax_x = math.floor((wmax.x - 1) / 32)
  local cmax_y = math.floor((wmax.y - 1) / 32)

  -- 1. Export terrain tiles per chunk with RLE + palette
  local tile_palette = {}
  local tile_palette_idx = {}
  local tile_buf = {}
  local tile_chunks_exported = 0

  local function flush_tiles()
    if #tile_buf > 0 then
      helpers.write_file(tiles_path, table.concat(tile_buf, "\n") .. "\n", true)
      tile_buf = {}
    end
  end

  for i = 1, #generated_chunks do
    local ch = generated_chunks[i]
    if ch.x >= cmin_x and ch.x <= cmax_x and ch.y >= cmin_y and ch.y <= cmax_y then
      local tiles = surface.find_tiles_filtered({ area = ch.area })
      if #tiles > 0 then
        local ox = ch.x * 32
        local oy = ch.y * 32
        local grid = {}
        for j = 1, #tiles do
          local tl = tiles[j]
          local tname = tl.name
          local tid = tile_palette_idx[tname]
          if tid == nil then
            tid = #tile_palette -- 0-based index for JSON
            tile_palette[tid + 1] = tname
            tile_palette_idx[tname] = tid
          end
          local pos = tl.position
          local idx = (pos.y - oy) * 32 + (pos.x - ox) + 1
          grid[idx] = tid
        end
        -- RLE encode 1024 cells
        local rle = {}
        local cur_val = grid[1] or 0
        local cur_len = 1
        for k = 2, 1024 do
          local v = grid[k] or 0
          if v == cur_val then
            cur_len = cur_len + 1
          else
            rle[#rle + 1] = { cur_val, cur_len }
            cur_val = v
            cur_len = 1
          end
        end
        rle[#rle + 1] = { cur_val, cur_len }
        tile_buf[#tile_buf + 1] = helpers.table_to_json({ cx = ch.x, cy = ch.y, rle = rle })
        tile_chunks_exported = tile_chunks_exported + 1
        if #tile_buf >= 64 then
          flush_tiles()
        end
      end
    end
  end
  flush_tiles()

  -- 1b. Export natural decoratives per chunk with palette + compact flat [dpid, lx, ly, amt] tuples
  local deco_palette = {}
  local deco_palette_idx = {}
  local deco_buf = {}
  local deco_count = 0

  local function flush_decos()
    if #deco_buf > 0 then
      helpers.write_file(decos_path, table.concat(deco_buf, "\n") .. "\n", true)
      deco_buf = {}
    end
  end

  for i = 1, #generated_chunks do
    local ch = generated_chunks[i]
    if ch.x >= cmin_x and ch.x <= cmax_x and ch.y >= cmin_y and ch.y <= cmax_y then
      local decs = safe_get(function() return surface.find_decoratives_filtered({ area = ch.area }) end, nil)
      if decs and #decs > 0 then
        local ox = ch.x * 32
        local oy = ch.y * 32
        local flat = {}
        for j = 1, #decs do
          local dec = decs[j]
          local dname = dec.decorative and dec.decorative.name or dec.name
          if dname then
            local dpid = deco_palette_idx[dname]
            if dpid == nil then
              dpid = #deco_palette
              deco_palette[dpid + 1] = dname
              deco_palette_idx[dname] = dpid
            end
            local dpos = dec.position
            flat[#flat + 1] = dpid
            flat[#flat + 1] = dpos.x - ox
            flat[#flat + 1] = dpos.y - oy
            flat[#flat + 1] = dec.amount or 1
            deco_count = deco_count + 1
          end
        end
        if #flat > 0 then
          deco_buf[#deco_buf + 1] = helpers.table_to_json({ cx = ch.x, cy = ch.y, d = flat })
          if #deco_buf >= 64 then
            flush_decos()
          end
        end
      end
    end
  end
  flush_decos()

  -- 2. Export entities & wires inside bounds
  local export_area = { left_top = wmin, right_bottom = wmax }
  local entities = surface.find_entities_filtered({ area = export_area })
  local ent_buf = {}
  local wire_buf = {}
  local entity_count = 0
  local wire_count = 0
  local seen_trains = {}
  local trains_out = {}
  local fluid_segments = {}
  local stations = {}
  local include_trees = cfg.include_trees ~= false

  local function flush_ents()
    if #ent_buf > 0 then
      helpers.write_file(ents_path, table.concat(ent_buf, "\n") .. "\n", true)
      ent_buf = {}
    end
  end

  local function flush_wires()
    if #wire_buf > 0 then
      helpers.write_file(wires_path, table.concat(wire_buf, "\n") .. "\n", true)
      wire_buf = {}
    end
  end

  for i = 1, #entities do
    local ent = entities[i]
    if ent and ent.valid then
      local etype = ent.type
      if not SKIP_TYPES[etype] and (include_trees or etype ~= "tree") then
        local is_ghost = (etype == "entity-ghost")
        local eff_type = is_ghost and ent.ghost_type or etype
        local pos = ent.position
        local rec = {
          n = ent.name,
          t = etype,
          x = r3(pos.x),
          y = r3(pos.y),
        }

        local unit_num = ent.unit_number
        if unit_num then rec.u = unit_num end

        if ent.supports_direction then
          local dir = ent.direction
          if dir and dir ~= 0 then rec.d = dir end
        end

        if eff_type == "locomotive" or eff_type == "cargo-wagon" or eff_type == "fluid-wagon"
          or eff_type == "artillery-wagon" or eff_type == "infinity-cargo-wagon"
          or eff_type == "car" or eff_type == "spider-vehicle" or eff_type == "character"
          or eff_type == "construction-robot" or eff_type == "logistic-robot"
          or eff_type == "ammo-turret" or eff_type == "electric-turret"
          or eff_type == "fluid-turret" or eff_type == "artillery-turret" then
          local orient = safe_get(function() return ent.orientation end, nil)
          if orient and orient ~= 0 then rec.o = r4(orient) end
        end

        if safe_get(function() return ent.mirroring end, false) then
          rec.m = true
        end

        local qual = safe_get(function() return ent.quality and ent.quality.name end, nil)
        if qual and qual ~= "normal" then rec.q = qual end

        local fname = ent.force and ent.force.name
        if fname and fname ~= "player" and fname ~= "neutral" then
          rec.f = fname
        end

        if is_ghost then
          rec.gn = ent.ghost_name
          rec.gt = eff_type
          local ireq = encode_contents(safe_get(function() return ent.item_requests end, nil))
          if ireq then rec.ireq = ireq end
        elseif etype == "tile-ghost" then
          rec.gn = safe_get(function() return ent.ghost_name end, nil)
          rec.gt = "tile"
        end

        -- Fast paths for resources, trees, cliffs, simple-entities, corpses, fish, item-entity, tile-ghost
        if etype == "resource" then
          rec.amt = ent.amount
          local gv = safe_get(function() return ent.graphics_variation end, nil)
          if gv and gv > 1 then rec.gv = gv - 1 end
        elseif etype == "tree" or etype == "plant" then
          local gv = safe_get(function() return ent.graphics_variation end, nil)
          if gv and gv > 1 then rec.gv = gv - 1 end
          local tc = safe_get(function() return ent.tree_color_index end, nil)
          if tc and tc > 1 then rec.tc = tc - 1 end
          local ts = safe_get(function() return ent.tree_stage_index end, nil)
          if ts and ts > 1 then rec.ts = ts - 1 end
          local tg = safe_get(function() return ent.tree_gray_stage_index end, nil)
          if tg and tg > 1 then rec.tg = tg - 1 end
        elseif etype == "simple-entity" or etype == "corpse" or etype == "rail-remnants" or etype == "fish" then
          local gv = safe_get(function() return ent.graphics_variation end, nil)
          if gv and gv > 1 then rec.gv = gv - 1 end
        elseif etype == "cliff" then
          local co = safe_get(function() return ent.cliff_orientation end, nil)
          if co then rec.co = co end
        elseif etype == "item-entity" then
          local stk = safe_get(function() return ent.stack end, nil)
          if stk and stk.valid_for_read then
            rec.it = stk.name
            local sq = stk.quality and stk.quality.name
            if sq and sq ~= "normal" then rec.q = sq end
          end
        elseif etype == "tile-ghost" then
          -- Already captured gn/gt above
        elseif eff_type ~= "tree" and eff_type ~= "plant" and eff_type ~= "cliff" and eff_type ~= "simple-entity" then
          -- Status (real entities only)
          if not is_ghost then
            local st_id = safe_get(function() return ent.status end, nil)
            if st_id ~= nil then
              rec.st = STATUS_NAMES[st_id] or tostring(st_id)
            end
          end

          -- Color (train stops, rolling stock, cars, spider-vehicles, character — works on ghosts too)
          if eff_type == "train-stop" or eff_type == "locomotive" or eff_type == "cargo-wagon"
            or eff_type == "fluid-wagon" or eff_type == "artillery-wagon" or eff_type == "infinity-cargo-wagon"
            or eff_type == "car" or eff_type == "spider-vehicle" or eff_type == "character" then
            local col = safe_get(function() return ent.color end, nil)
            if not col and eff_type == "character" then
              col = safe_get(function() return ent.player and ent.player.color end, nil)
            end
            if col then rec.col = encode_color(col) end
          end
          if not is_ghost and eff_type == "character" then
            local ainv = safe_get(function() return ent.get_inventory(defines.inventory.character_armor) end, nil)
            if ainv and ainv.valid and #ainv >= 1 and ainv[1].valid_for_read then
              rec.arm = ainv[1].name
            end
          end
          if not is_ghost and (eff_type == "logistic-robot" or eff_type == "construction-robot") then
            local cinv = safe_get(function() return ent.get_inventory(defines.inventory.robot_cargo) end, nil)
            if cinv and cinv.valid and #cinv >= 1 and cinv[1].valid_for_read then
              rec.cg = cinv[1].name
            end
          end
          if not is_ghost and eff_type == "rail-signal" then
            local ss = safe_get(function() return ent.signal_state end, nil)
            if ss ~= nil then rec.sst = SIGNAL_STATE_NAMES[ss] or tostring(ss) end
          elseif not is_ghost and eff_type == "rail-chain-signal" then
            local cs = safe_get(function() return ent.chain_signal_state end, nil)
            if cs ~= nil then rec.sst = CHAIN_SIGNAL_STATE_NAMES[cs] or tostring(cs) end
          end
          if (eff_type == "rail-signal" or eff_type == "rail-chain-signal") and RAIL_LAYER_ELEVATED then
            local rlayer = safe_get(function() return ent.rail_layer end, nil)
            if rlayer == RAIL_LAYER_ELEVATED then rec.rl = 1 end
          end
          if not is_ghost and eff_type == "power-switch" then
            local pss = safe_get(function() return ent.power_switch_state end, false)
            if pss then rec.ps = true end
          end

          -- Crafting machines / furnaces / rocket silos
          if eff_type == "assembling-machine" or eff_type == "furnace" or eff_type == "rocket-silo" then
            local ok_r, rcp, rqual = pcall(function() return ent.get_recipe() end)
            if ok_r and rcp then
              local qn = rqual and rqual.name
              if qn and qn ~= "normal" then
                rec.rcp = { rcp.name, qn }
              else
                rec.rcp = rcp.name
              end
            elseif not is_ghost and eff_type == "furnace" then
              local prev = safe_get(function() return ent.previous_recipe end, nil)
              if prev and prev.name then
                local pname = proto_name(prev.name)
                local pq = proto_name(prev.quality)
                if pname then
                  rec.rcp_prev = (pq and pq ~= "normal") and { pname, pq } or pname
                end
              end
            end
            if not is_ghost then
              local cs = safe_get(function() return ent.crafting_speed end, nil)
              if cs then rec.cs = r3(cs) end
              local cp = safe_get(function() return ent.crafting_progress end, 0)
              if cp and cp > 0 then rec.cp = r3(cp) end
              local bp = safe_get(function() return ent.bonus_progress end, 0)
              if bp and bp > 0 then rec.bp = r3(bp) end
              local pf = safe_get(function() return ent.products_finished end, 0)
              if pf and pf > 0 then rec.pf = pf end
              if eff_type == "rocket-silo" then
                rec.rp = safe_get(function() return ent.rocket_parts end, 0)
                local rss = safe_get(function() return ent.rocket_silo_status end, nil)
                if rss then rec.rss = SILO_STATUS_NAMES[rss] or tostring(rss) end
              end
            end
          end

          -- Effects & beacons (real crafting machines, labs, mining drills, beacons)
          if not is_ghost and (eff_type == "assembling-machine" or eff_type == "furnace" or eff_type == "rocket-silo"
            or eff_type == "lab" or eff_type == "mining-drill" or eff_type == "beacon") then
            local eff = safe_get(function() return ent.effects end, nil)
            if eff then
              local eo = {}
              local any_e = false
              if eff.speed and math.abs(eff.speed) > 1e-4 then eo.sp = r3(eff.speed); any_e = true end
              if eff.productivity and math.abs(eff.productivity) > 1e-4 then eo.pr = r3(eff.productivity); any_e = true end
              if eff.consumption and math.abs(eff.consumption) > 1e-4 then eo.co = r3(eff.consumption); any_e = true end
              if eff.pollution and math.abs(eff.pollution) > 1e-4 then eo.po = r3(eff.pollution); any_e = true end
              if eff.quality and math.abs(eff.quality) > 1e-4 then eo.qu = r3(eff.quality); any_e = true end
              if any_e then rec.eff = eo end
            end
            if eff_type ~= "beacon" then
              local bc = safe_get(function() return ent.beacons_count end, 0)
              if bc and bc > 0 then
                local b_ents = safe_get(function() return ent.get_beacons() end, nil)
                if b_ents and #b_ents > 0 then
                  local blist = {}
                  for bi = 1, #b_ents do
                    if b_ents[bi] and b_ents[bi].valid and b_ents[bi].unit_number then
                      blist[#blist + 1] = b_ents[bi].unit_number
                    end
                  end
                  if #blist > 0 then rec.bcn = blist end
                end
              end
            end
          end

          -- Inventories (non-duplicated 2.1 canonical defines; also captures ghost bar/slot filters)
          local invs = extract_inventories(ent, eff_type, is_ghost)
          if invs then rec.inv = invs end

          -- Burner active item (real entities only)
          if not is_ghost then
            local burner = safe_get(function() return ent.burner end, nil)
            if burner then
              local cb_item = safe_get(function() return burner.currently_burning end, nil)
              if cb_item and cb_item.name then
                local bname = proto_name(cb_item.name)
                local bq = proto_name(cb_item.quality)
                if bname then
                  rec.burn = {
                    item = bname,
                    q = (bq and bq ~= "normal") and bq or nil,
                    rem = r3(safe_get(function() return burner.remaining_burning_fuel end, 0)),
                  }
                end
              end
            end
          end

          -- Fluids (Factorio 2.1 direct LuaEntity methods — NO entity.fluidbox!)
          local fcount = safe_get(function() return ent.fluids_count end, 0)
          if fcount and fcount > 0 then
            local flist = {}
            local is_plain_pipe = (eff_type == "pipe" or eff_type == "infinity-pipe")
            local is_ptg = (eff_type == "pipe-to-ground")
            local inf_filt = nil
            if eff_type == "infinity-pipe" then
              local ipf = safe_get(function() return ent.get_infinity_pipe_filter() end, nil)
              if ipf and ipf.name then inf_filt = ipf.name end
            end

            for fi = 1, fcount do
              local f = not is_ghost and safe_get(function() return ent.get_fluid(fi) end, nil) or nil
              local filt = safe_get(function() return ent.get_fluid_filter(fi) end, nil)
              local fb_proto = nil
              local fb_info = nil
              if not is_plain_pipe and not is_ptg then
                fb_proto = safe_get(function() return ent.get_fluid_box_prototype(fi) end, nil)
                fb_info = extract_fb_proto_info(fb_proto, ent.quality)
              end
              local filt_name = (filt and filt.name) or (fi == 1 and inf_filt) or (fb_info and fb_info.filt) or nil
              local seg_id = nil
              if not is_ghost and safe_get(function() return ent.has_fluid_segment(fi) end, false) then
                seg_id = safe_get(function() return ent.get_fluid_segment_id(fi) end, nil)
                if seg_id and not fluid_segments[seg_id] then
                  local sf = safe_get(function() return ent.get_fluid_segment_fluid(fi) end, nil)
                  local scap = safe_get(function() return ent.get_fluid_segment_capacity(fi) end, nil)
                  local sfilt = safe_get(function() return ent.get_fluid_segment_filter(fi) end, nil)
                  if sf or sfilt then
                    fluid_segments[seg_id] = {
                      name = sf and sf.name or (sfilt and sfilt.name) or nil,
                      amt = sf and r3(sf.amount) or 0,
                      temp = sf and r3(sf.temperature) or nil,
                      cap = scap and r3(scap) or nil,
                    }
                  elseif eff_type == "storage-tank" and scap and scap > 0 then
                    fluid_segments[seg_id] = {
                      amt = 0,
                      cap = r3(scap),
                    }
                  end
                end
              end

              local pconns = safe_get(function() return ent.get_fluid_box_pipe_connections(fi) end, nil)
              local pc_list = nil

              if is_plain_pipe and fi == 1 and not is_ghost and pconns then
                local pm = 0
                for ci = 1, #pconns do
                  local c = pconns[ci]
                  if c and c.target ~= nil and (c.connection_type == nil or c.connection_type == "normal") then
                    local cp = c.position
                    local tp = c.target_position
                    if cp and tp then
                      local dx = tp.x - cp.x
                      local dy = tp.y - cp.y
                      if dy < -0.5 then pm = pm + ((pm % 2 < 1) and 1 or 0)
                      elseif dx > 0.5 then pm = pm + ((math.floor(pm / 2) % 2 < 1) and 2 or 0)
                      elseif dy > 0.5 then pm = pm + ((math.floor(pm / 4) % 2 < 1) and 4 or 0)
                      elseif dx < -0.5 then pm = pm + ((math.floor(pm / 8) % 2 < 1) and 8 or 0)
                      end
                    end
                  end
                end
                rec.pm = pm
              elseif is_ptg and fi == 1 and not is_ghost and pconns then
                local ptg_c = 0
                for ci = 1, #pconns do
                  local c = pconns[ci]
                  if c and c.target ~= nil then
                    if c.connection_type == "underground" then
                      if math.floor(ptg_c / 2) % 2 < 1 then ptg_c = ptg_c + 2 end
                      local tu = safe_get(function() return c.target.valid and c.target.unit_number or nil end, nil)
                      if tu then rec.ptg_u = tu end
                    else
                      if ptg_c % 2 < 1 then ptg_c = ptg_c + 1 end
                    end
                  end
                end
                rec.ptg_c = ptg_c
              elseif not is_plain_pipe and not is_ptg and pconns and #pconns > 0 then
                local pmeta = extract_fb_proto_meta(fb_proto)
                local fallback_pi = (pmeta and pmeta[1] and pmeta[1].pi) or 0
                local out_pc = {}
                for ci = 1, #pconns do
                  local c = pconns[ci]
                  if c and (c.connection_type == nil or c.connection_type == "normal") then
                    local cp = c.position
                    local tp = c.target_position
                    if cp and tp then
                      local m = (pmeta and #pmeta == #pconns) and pmeta[ci] or nil
                      local pidx = (m and m.pi) or fallback_pi
                      local hide = (m and m.hide) and 1 or 0
                      local conn = (c.target ~= nil) and 1 or 0
                      out_pc[#out_pc + 1] = {
                        r3(cp.x), r3(cp.y), r3(tp.x), r3(tp.y),
                        flow_dir_code(c.flow_direction),
                        conn,
                        hide,
                        pidx,
                      }
                    end
                  end
                end
                if #out_pc > 0 then pc_list = out_pc end
              end

              local cap = safe_get(function() return ent.get_fluid_capacity(fi) end, nil)
              if (not cap or cap <= 0) and fb_info and fb_info.cap then
                cap = fb_info.cap
              end
              if (not cap or cap <= 0) and is_ghost and fcount == 1 then
                cap = safe_get(function() return ent.ghost_prototype and ent.ghost_prototype.get_fluid_capacity(ent.quality) or nil end, nil)
              end

              if f or filt_name or (seg_id and fluid_segments[seg_id]) or pc_list or (not is_plain_pipe and not is_ptg and cap and cap > 0) then
                local frec = { i = fi }
                if f then
                  frec.name = f.name
                  frec.amt = r3(f.amount)
                  frec.temp = r3(f.temperature)
                end
                if cap and cap > 0 then frec.cap = r3(cap) end
                if filt_name then frec.filt = filt_name end
                if fb_info and fb_info.prod then frec.prod = fb_info.prod end
                if seg_id and fluid_segments[seg_id] then frec.seg = seg_id end
                if pc_list then frec.pc = pc_list end
                flist[#flist + 1] = frec
              end
            end
            if #flist > 0 then rec.fl = flist end
          end

          -- Logistics & storage filter (works on ghosts too)
          if eff_type == "logistic-container" or eff_type == "roboport" or eff_type == "cargo-landing-pad"
            or eff_type == "space-platform-hub" or eff_type == "spider-vehicle" or eff_type == "character" then
            local logi = extract_logistics(ent)
            if logi then rec.logi = logi end
            local sf = safe_get(function() return ent.storage_filter end, nil)
            if sf and sf.name then
              local sfn = proto_name(sf.name)
              local sfq = proto_name(sf.quality)
              if sfn then
                rec.sfilt = (sfq and sfq ~= "normal") and { sfn, sfq } or sfn
              end
            end
            if eff_type == "logistic-container" then
              if safe_get(function() return ent.request_from_buffers end, false) then
                rec.rfb = true
              end
            end
          end

          -- Special containers (infinity, linked, proxy)
          if eff_type == "infinity-container" or eff_type == "infinity-cargo-wagon" then
            local inf_flts = safe_get(function() return ent.infinity_container_filters end, nil)
            local rm_unfilt = safe_get(function() return ent.remove_unfiltered_items end, false)
            local flt_out = nil
            if inf_flts and #inf_flts > 0 then
              flt_out = {}
              for ii = 1, #inf_flts do
                local iflt = inf_flts[ii]
                if iflt and iflt.name then
                  local row = {
                    name = iflt.name,
                    count = iflt.count or 0,
                    mode = iflt.mode or "at-least",
                  }
                  local iq = proto_name(iflt.quality)
                  if iq and iq ~= "normal" then row.quality = iq end
                  if iflt.index then row.idx = iflt.index end
                  flt_out[#flt_out + 1] = row
                end
              end
              if #flt_out == 0 then flt_out = nil end
            end
            if flt_out or rm_unfilt then
              local inf_rec = {}
              if rm_unfilt then inf_rec.rm = true end
              if flt_out then inf_rec.flt = flt_out end
              rec.inf = inf_rec
            end
          elseif eff_type == "linked-container" then
            local lid = safe_get(function() return ent.link_id end, nil)
            if lid ~= nil then rec.lid = lid end
          elseif not is_ghost and eff_type == "proxy-container" then
            local pt = safe_get(function() return ent.proxy_target_entity end, nil)
            local pi = safe_get(function() return ent.proxy_target_inventory end, nil)
            if (pt and pt.valid) or pi ~= nil then
              local prx = {}
              if pt and pt.valid then
                if pt.unit_number then prx.u = pt.unit_number end
                prx.n = pt.name
                if pt.position then
                  prx.x = r3(pt.position.x)
                  prx.y = r3(pt.position.y)
                end
              end
              if pi ~= nil then
                prx.inv = INV_DEF_NAMES[pi] or tostring(pi)
              end
              rec.prx = prx
            end
          end

          -- Roboport cell details (real entities only)
          if not is_ghost and eff_type == "roboport" then
            local cell = safe_get(function() return ent.logistic_cell end, nil)
            if cell and cell.valid then
              local net = safe_get(function() return cell.logistic_network end, nil)
              rec.robo = {
                sl = cell.stationed_logistic_robot_count or 0,
                sc = cell.stationed_construction_robot_count or 0,
                chg = cell.charging_robot_count or 0,
                tchg = cell.to_charge_robot_count or 0,
                lr = r3(cell.logistic_radius or 0),
                cr = r3(cell.construction_radius or 0),
                net = (net and net.valid) and net.network_id or nil,
              }
            end
          end

          -- Belts / undergrounds / splitters / loaders / inserters
          if not is_ghost and (eff_type == "transport-belt" or eff_type == "underground-belt" or eff_type == "splitter"
            or eff_type == "lane-splitter" or eff_type == "loader" or eff_type == "loader-1x1") then
            -- Export exact per-item transport line contents (visible surface lanes)
            local max_l = safe_get(function() return ent.get_max_transport_line_index() end, 0)
            local lim_l = (eff_type == "splitter") and max_l or math.min(2, max_l)
            if lim_l > 0 then
              local bl_out = nil
              local bls_out = nil
              for li = 1, lim_l do
                local ln = safe_get(function() return ent.get_transport_line(li) end, nil)
                if ln and #ln > 0 then
                  local det = safe_get(function() return ln.get_detailed_contents() end, nil)
                  if det and #det > 0 then
                    local row = { li }
                    local pair_idx = 0
                    for di = 1, #det do
                      local item_d = det[di]
                      local stk = item_d.stack
                      local nm = stk and stk.name
                      if nm then
                        row[#row + 1] = nm
                        row[#row + 1] = math.floor((item_d.position or 0) * 100 + 0.5)
                        local scnt = stk.count
                        if scnt and scnt > 1 then
                          bls_out = bls_out or {}
                          bls_out[#bls_out + 1] = { li, pair_idx, scnt }
                        end
                        pair_idx = pair_idx + 1
                      end
                    end
                    if #row > 1 then
                      bl_out = bl_out or {}
                      bl_out[#bl_out + 1] = row
                    end
                  end
                end
              end
              if bl_out then rec.bl = bl_out end
              if bls_out then rec.bls = bls_out end
            end
          end

          if eff_type == "transport-belt" then
            local bs = safe_get(function() return ent.belt_shape end, nil)
            if bs and bs ~= "straight" then rec.bs = bs end
          elseif eff_type == "underground-belt" then
            rec.ug = safe_get(function() return ent.belt_to_ground_type end, nil)
            if not is_ghost then
              local nb = safe_get(function() return ent.underground_belt_neighbour end, nil)
              if nb and nb.valid and nb.unit_number then rec.ug_u = nb.unit_number end
            end
          elseif eff_type == "splitter" or eff_type == "lane-splitter" then
            local ip = safe_get(function() return ent.splitter_input_priority end, "none")
            local op = safe_get(function() return ent.splitter_output_priority end, "none")
            local sf = safe_get(function() return ent.splitter_filter end, nil)
            if ip and ip ~= "none" then rec.sp_in = ip end
            if op and op ~= "none" then rec.sp_out = op end
            if sf then rec.sp_f = encode_filter_value(sf) end
          elseif eff_type == "loader" or eff_type == "loader-1x1" then
            rec.ld_t = safe_get(function() return ent.loader_type end, nil)
            local lfm = safe_get(function() return ent.loader_filter_mode end, nil)
            if lfm and lfm ~= "none" then rec.fm = lfm end
            local fcnt = safe_get(function() return ent.filter_slot_count end, 0)
            if fcnt and fcnt > 0 then
              local flts = {}
              for fi = 1, fcnt do
                local fv = safe_get(function() return ent.get_filter(fi) end, nil)
                if fv then flts[#flts + 1] = encode_filter_value(fv) end
              end
              if #flts > 0 then rec.flt = flts end
            end
          elseif eff_type == "inserter" then
            local pu = safe_get(function() return ent.pickup_position end, nil)
            local dr = safe_get(function() return ent.drop_position end, nil)
            local ins = {}
            if pu then ins.pu = { r3(pu.x), r3(pu.y) } end
            if dr then ins.dr = { r3(dr.x), r3(dr.y) } end
            if not is_ghost then
              local hp = safe_get(function() return ent.held_stack_position end, nil)
              if hp then ins.hp = { r3(hp.x), r3(hp.y) } end
              local hs = safe_get(function() return ent.held_stack end, nil)
              if hs and hs.valid_for_read then
                ins.hs = hs.name
                local hsq = hs.quality and hs.quality.name
                if hsq and hsq ~= "normal" then ins.hsq = hsq end
              end
            end
            local ss = safe_get(function() return ent.inserter_stack_size_override end, 0)
            if ss and ss > 0 then ins.ss = ss end
            local uf = safe_get(function() return ent.use_filters end, false)
            if uf then
              ins.uf = true
              local ifm = safe_get(function() return ent.inserter_filter_mode end, nil)
              if ifm then ins.fm = ifm end
              local fcnt = safe_get(function() return ent.filter_slot_count end, 0)
              if fcnt and fcnt > 0 then
                local flts = {}
                for fi = 1, fcnt do
                  local fv = safe_get(function() return ent.get_filter(fi) end, nil)
                  if fv then flts[#flts + 1] = encode_filter_value(fv) end
                end
                if #flts > 0 then ins.flt = flts end
              end
            end
            if next(ins) ~= nil then rec.ins = ins end
          elseif eff_type == "mining-drill" then
            if not is_ghost then
              local mt = safe_get(function() return ent.mining_target end, nil)
              if mt and mt.valid then rec.mt = mt.name end
            end
            local dfm = safe_get(function() return ent.mining_drill_filter_mode end, nil)
            if dfm and dfm ~= "none" then rec.fm = dfm end
            local fcnt = safe_get(function() return ent.filter_slot_count end, 0)
            if fcnt and fcnt > 0 then
              local flts = {}
              for fi = 1, fcnt do
                local fv = safe_get(function() return ent.get_filter(fi) end, nil)
                if fv then flts[#flts + 1] = encode_filter_value(fv) end
              end
              if #flts > 0 then rec.flt = flts end
            end
          elseif not is_ghost and eff_type == "accumulator" then
            rec.en = r3(safe_get(function() return ent.energy end, 0))
            local cap = safe_get(function() return ent.electric_buffer_size end, nil)
            if cap then rec.ecap = r3(cap) end
          elseif not is_ghost and (eff_type == "reactor" or eff_type == "heat-pipe" or eff_type == "boiler" or eff_type == "heat-interface") then
            local tmp = safe_get(function() return ent.temperature end, nil)
            if tmp then rec.tmp = r3(tmp) end
          elseif eff_type == "train-stop" then
            local bn = safe_get(function() return ent.backer_name end, "")
            local tl = safe_get(function() return ent.trains_limit end, nil)
            local tp = safe_get(function() return ent.train_stop_priority end, 50)
            if bn and bn ~= "" then rec.bn = bn end
            if tl and tl < 4294967295 then rec.tl = tl end
            if tp and tp ~= 50 then rec.tp = tp end
            if not is_ghost then
              rec.bn = bn
              local tc = safe_get(function() return ent.trains_count end, 0)
              if tc and tc > 0 then rec.tc = tc end
              stations[#stations + 1] = {
                u = unit_num,
                name = bn,
                x = rec.x,
                y = rec.y,
                limit = rec.tl,
                trains_count = tc,
                priority = tp,
                col = rec.col,
              }
            end
          elseif not is_ghost and (eff_type == "locomotive" or eff_type == "cargo-wagon" or eff_type == "fluid-wagon"
            or eff_type == "artillery-wagon" or eff_type == "infinity-cargo-wagon") then
            local tr = safe_get(function() return ent.train end, nil)
            if tr and tr.valid then
              rec.tid = tr.id
              if not seen_trains[tr.id] then
                seen_trains[tr.id] = true
                trains_out[#trains_out + 1] = encode_train(tr)
              end
            end
            local dd = safe_get(function() return ent.draw_data end, nil)
            if dd and dd.position then
              local rec_dd = { r3(dd.position.x), r3(dd.position.y), r4(dd.orientation or 0) }
              local dh = dd.height or 0
              local ds = dd.slope or 0
              if math.abs(dh) > 0.01 or math.abs(ds) > 0.001 then
                rec_dd[4] = r3(dh)
                if math.abs(ds) > 0.001 then
                  rec_dd[5] = r4(ds)
                end
              end
              rec.dd = rec_dd
            end
          end

          -- Control behavior (combinators & circuit/logistic controlled entities, including ghosts)
          local cb = extract_control_behavior(ent)
          if cb then rec.cb = cb end

          -- Wire connections (Factorio 2.1 get_wire_connectors(false), deduplicated real + ghost connections)
          if unit_num then
            local conns = safe_get(function() return ent.get_wire_connectors(false) end, nil)
            if conns then
              for cid, conn in pairs(conns) do
                if conn and conn.valid and conn.connection_count > 0 then
                  local wt = conn.wire_type
                  local wconns = conn.connections
                  for wi = 1, #wconns do
                    local wc = wconns[wi]
                    local target = wc.target
                    local is_radar_link = WIRE_ORIGIN_RADARS ~= nil and wc.origin == WIRE_ORIGIN_RADARS
                    if not is_radar_link and target and target.valid and target.owner and target.owner.valid then
                      local tu = target.owner.unit_number
                      local tcid = target.wire_connector_id
                      if tu and (unit_num < tu or (unit_num == tu and cid < tcid)) then
                        wire_buf[#wire_buf + 1] = helpers.table_to_json({
                          unit_num, cid, tu, tcid, wt,
                        })
                        wire_count = wire_count + 1
                        if #wire_buf >= 500 then
                          flush_wires()
                        end
                      end
                    end
                  end
                end
              end
            end
          end
        end

        ent_buf[#ent_buf + 1] = helpers.table_to_json(rec)
        entity_count = entity_count + 1
        if #ent_buf >= 256 then
          flush_ents()
        end
      end
    end
  end

  flush_ents()
  flush_wires()

  -- 3. Chart tags across all forces
  local tags_out = {}
  for _, force in pairs(game.forces) do
    local ftags = safe_get(function() return force.find_chart_tags(surface, export_area) end, nil)
    if ftags then
      for ti = 1, #ftags do
        local tg = ftags[ti]
        tags_out[#tags_out + 1] = {
          id = tg.tag_number,
          force = force.name,
          x = r3(tg.position.x),
          y = r3(tg.position.y),
          text = tg.text or "",
          icon = encode_signal(tg.icon),
        }
      end
    end
  end

  -- 4. Logistic networks on this surface
  local logi_nets_out = {}
  for _, force in pairs(game.forces) do
    local nets = safe_get(function() return force.logistic_networks[surface.name] end, nil)
    if nets then
      for ni = 1, #nets do
        local net = nets[ni]
        if net and net.valid then
          logi_nets_out[#logi_nets_out + 1] = {
            id = net.network_id,
            force = force.name,
            all_logi = net.all_logistic_robots or 0,
            avail_logi = net.available_logistic_robots or 0,
            all_const = net.all_construction_robots or 0,
            avail_const = net.available_construction_robots or 0,
            name = (net.custom_name and net.custom_name ~= "") and net.custom_name or nil,
          }
        end
      end
    end
  end

  -- Convert fluid_segments int keys -> string keys for clean JSON object
  local segs_json = {}
  for sid, sval in pairs(fluid_segments) do
    segs_json[tostring(sid)] = sval
  end

  local is_planet = surface.planet ~= nil
  local is_platform = surface.platform ~= nil
  local loc_name = surface.name
  if is_planet then
    loc_name = surface.planet.name
  elseif is_platform then
    loc_name = surface.platform.name
  end

  local zone_type = nil
  local delta_v = nil
  local hierarchy_index = nil
  local space_distance_km = nil

  local se_meta = space_meta and space_meta.se or nil
  if se_meta then
    local z = se_meta.zones_by_surface[sidx]
    if z then
      zone_type = z.type
      if z.hierarchy_index ~= nil then
        hierarchy_index = z.hierarchy_index
      end
      if se_meta.nauvis_zone then
        local dv = se_meta.compute_delta_v(se_meta.nauvis_zone, z)
        if type(dv) == "number" and dv == dv and dv < math.huge then
          delta_v = math.floor(dv + 0.5)
        end
      end
    end
    if not zone_type and se_meta.has_surface_type then
      local ok_st, st = pcall(remote.call, "space-exploration", "get_surface_type", { surface_index = sidx })
      if ok_st and type(st) == "string" then
        zone_type = st
      end
    end
  end

  if is_planet and space_meta and space_meta.sa_distances then
    local d_km = space_meta.sa_distances[surface.planet.name]
    if type(d_km) == "number" then
      space_distance_km = d_km
    end
  end

  local is_internal = (zone_type == "starmap")
    or (surface.name == "aai-signals")
    or (string.match(surface.name, "^starmap%-") ~= nil)

  local out_rec = {
    index = sidx,
    name = surface.name,
    localised_name = loc_name,
    is_planet = is_planet,
    is_space_platform = is_platform,
    world_min = { wmin.x, wmin.y },
    world_max = { wmax.x, wmax.y },
    tile_palette = tile_palette,
    decorative_palette = deco_palette,
    decorative_count = deco_count,
    stations = stations,
    tags = tags_out,
    logistic_networks = logi_nets_out,
    fluid_segments = segs_json,
    trains = trains_out,
    entity_count = entity_count,
    tile_chunk_count = tile_chunks_exported,
    wire_count = wire_count,
  }
  if zone_type ~= nil then out_rec.zone_type = zone_type end
  if delta_v ~= nil then out_rec.delta_v = delta_v end
  if hierarchy_index ~= nil then out_rec.hierarchy_index = hierarchy_index end
  if space_distance_km ~= nil then out_rec.space_distance_km = space_distance_km end
  if is_internal then out_rec.is_internal = true end
  return out_rec
end

local function run_export()
  if exported then return end
  exported = true

  local active_mods = {}
  for name, version in pairs(script.active_mods) do
    active_mods[name] = version
  end

  local players_out = {}
  for _, p in pairs(game.players) do
    if p and p.valid then
      players_out[#players_out + 1] = {
        name = p.name,
        surface_index = p.surface_index,
        x = r3(p.position.x),
        y = r3(p.position.y),
        col = encode_color(p.color),
      }
    end
  end

  local space_meta = {
    se = collect_se_surface_metadata(),
    sa_distances = collect_space_age_distances(),
  }

  local surfaces_out = {}
  for _, surface in pairs(game.surfaces) do
    local sinfo = export_surface(surface, space_meta)
    if sinfo then
      surfaces_out[#surfaces_out + 1] = sinfo
    end
  end

  local meta = {
    schema_version = 1,
    game_tick = game.tick,
    ticks_played = game.ticks_played,
    seed = safe_get(function() return game.default_map_gen_settings.seed end, 0),
    game_version = script.active_mods["base"] or "",
    active_mods = active_mods,
    wire_types = WIRE_TYPE_NAMES,
    wire_connector_ids = WIRE_CONNECTOR_NAMES,
    players = players_out,
    surfaces = surfaces_out,
  }

  helpers.write_file(OUT_PREFIX .. "meta.json", helpers.table_to_json(meta), false)
  log("factorio-explorer world export complete: " .. tostring(#surfaces_out) .. " surface(s)")
end

return { run = run_export }
