-- Live force, technology, research queue, recipe, and startup-settings exporter.
-- Writes script-output/factorio-explorer/save-state.json.

local function safe_get(fn, default)
  local ok, val = pcall(fn)
  if ok then
    return val
  end
  return default
end

local function export_save_state()
  local startup_settings = {}
  if settings and settings.startup then
    for k, v in pairs(settings.startup) do
      startup_settings[k] = v.value
    end
  end

  local active_mods = {}
  for name, version in pairs(script.active_mods) do
    active_mods[name] = version
  end

  local forces_out = {}
  local force_names = {}
  for force_name, force in pairs(game.forces) do
    force_names[#force_names + 1] = force_name
    local player_names = {}
    for _, p in pairs(force.players) do
      if p.name and p.name ~= "" then
        player_names[#player_names + 1] = p.name
      end
    end

    -- Export the default "player" force and any force that has players.
    if force_name == "player" or #player_names > 0 then
      local techs_out = {}
      for tname, tech in pairs(force.technologies) do
        local prereqs = {}
        for pname, _ in pairs(tech.prerequisites) do
          prereqs[#prereqs + 1] = pname
        end
        table.sort(prereqs)

        local unit_count = safe_get(function() return tech.research_unit_count end, nil)
        local unit_energy = safe_get(function() return tech.research_unit_energy end, nil)
        local raw_ingredients = safe_get(function() return tech.research_unit_ingredients end, nil)
        local ingredients = {}
        if raw_ingredients then
          for _, ing in pairs(raw_ingredients) do
            ingredients[#ingredients + 1] = {
              name = ing.name,
              amount = ing.amount,
              type = ing.type,
            }
          end
        end

        local trigger = safe_get(function() return tech.prototype.research_trigger end, nil)
        local trigger_out = nil
        if type(trigger) == "table" and type(trigger.type) == "string" then
          trigger_out = { type = trigger.type }
          if trigger.item ~= nil then
            if type(trigger.item) == "string" then
              trigger_out.item = trigger.item
            elseif type(trigger.item) == "table" and trigger.item.name then
              trigger_out.item = trigger.item.name
              if trigger.item.quality then
                trigger_out.quality = type(trigger.item.quality) == "table" and trigger.item.quality.name or trigger.item.quality
              end
            end
          end
          if trigger.count ~= nil then trigger_out.count = trigger.count end
          if trigger.fluid ~= nil then trigger_out.fluid = trigger.fluid end
          if trigger.amount ~= nil then trigger_out.amount = trigger.amount end
          if trigger.entity ~= nil then
            if type(trigger.entity) == "string" then
              trigger_out.entity = trigger.entity
            elseif type(trigger.entity) == "table" and trigger.entity.name then
              trigger_out.entity = trigger.entity.name
            end
          end
          if type(trigger.entities) == "table" then
            local ents = {}
            for _, ename in pairs(trigger.entities) do
              if type(ename) == "string" then
                ents[#ents + 1] = ename
              elseif type(ename) == "table" and ename.name then
                ents[#ents + 1] = ename.name
              end
            end
            trigger_out.entities = ents
          end
        end

        techs_out[tname] = {
          researched = tech.researched,
          level = tech.level,
          enabled = tech.enabled,
          saved_progress = safe_get(function() return tech.saved_progress end, 0),
          research_unit_count = unit_count,
          research_unit_energy = unit_energy,
          research_unit_ingredients = ingredients,
          has_trigger = trigger ~= nil,
          research_trigger = trigger_out,
          prerequisites = prereqs,
        }
      end

      local recipes_out = {}
      for rname, recipe in pairs(force.recipes) do
        recipes_out[rname] = {
          enabled = recipe.enabled,
          hidden = recipe.hidden,
          productivity_bonus = safe_get(function() return recipe.productivity_bonus end, 0),
        }
      end

      local cur_res = force.current_research
      local raw_queue = safe_get(function() return force.research_queue end, nil)
      local queue_out = {}
      if type(raw_queue) == "table" then
        for i = 1, #raw_queue do
          local qtech = raw_queue[i]
          if qtech and qtech.name then
            queue_out[#queue_out + 1] = {
              name = qtech.name,
              level = safe_get(function() return qtech.level end, 1),
            }
          end
        end
      end

      forces_out[force_name] = {
        name = force_name,
        players = player_names,
        current_research = cur_res and cur_res.name or nil,
        research_progress = force.research_progress,
        research_queue = queue_out,
        research_queue_enabled = safe_get(function() return force.research_queue_enabled end, true),
        mining_drill_productivity_bonus = force.mining_drill_productivity_bonus,
        laboratory_speed_modifier = force.laboratory_speed_modifier,
        laboratory_productivity_bonus = force.laboratory_productivity_bonus,
        manual_crafting_speed_modifier = force.manual_crafting_speed_modifier,
        technologies = techs_out,
        recipes = recipes_out,
      }
    end
  end
  table.sort(force_names)

  local payload = {
    game_tick = game.tick,
    active_mods = active_mods,
    startup_settings = startup_settings,
    all_force_names = force_names,
    forces = forces_out,
  }

  local json_text = helpers.table_to_json(payload)
  helpers.write_file("factorio-explorer/save-state.json", json_text, false)
  log("factorio-explorer state export complete")
end

return { run = export_save_state }
