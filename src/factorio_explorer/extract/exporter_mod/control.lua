-- Unified read-only Factorio 2.1 (Lua API v6) exporter for Factorio Explorer.
-- Runs once on the first tick of `factorio --test-save <save> --test-ticks 10`,
-- writes both live save-state JSON and spatial world NDJSON into
-- script-output/factorio-explorer/, and terminates the test cleanly.

local export_state = require("export_state")
local export_world = require("export_world")

local exported = false

script.on_event(defines.events.on_tick, function()
  if exported then
    return
  end
  exported = true
  export_state.run()
  export_world.run()
  log("factorio-explorer unified export complete")
  script.finish_test(true)
end)
