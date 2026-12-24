"""Unit and integration tests for Target-first Flow Builder solver-core.js + HiGHS WASM via Node.js."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from factorio_explorer.extract.store import Store
from factorio_explorer.recipes.payload import export_recipes_payloads

REPO_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = REPO_ROOT / "src" / "factorio_explorer" / "web"
SOLVER_CORE_JS = WEB_ROOT / "recipes" / "solver-core.js"
LAYOUT_JS = WEB_ROOT / "recipes" / "layout.js"
HIGHS_JS = WEB_ROOT / "shared" / "vendor" / "highs.js"
HIGHS_WASM = WEB_ROOT / "shared" / "vendor" / "highs.wasm"
DAGRE_JS = WEB_ROOT / "shared" / "vendor" / "dagre.min.js"
_TEST_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_TEST_STORE")
GRANT_STORE = Store(root=Path(_TEST_STORE_ENV)) if _TEST_STORE_ENV else Store(root=Path("/nonexistent/store"))

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def _node_prelude() -> str:
    return f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import {{ createRequire }} from "node:module";
import vm from "node:vm";
import * as FlowLayout from {json.dumps(LAYOUT_JS.as_uri())};

const require = createRequire(import.meta.url);
vm.runInThisContext(fs.readFileSync({json.dumps(str(SOLVER_CORE_JS))}, "utf8"));
vm.runInThisContext(fs.readFileSync({json.dumps(str(DAGRE_JS))}, "utf8"));

const highsFactory = require({json.dumps(str(HIGHS_JS))});
const highs = await highsFactory({{
  wasmBinary: fs.readFileSync({json.dumps(str(HIGHS_WASM))}),
  print: () => {{}},
  printErr: () => {{}},
}});
const SolverCore = globalThis.SolverCore;
assert.ok(SolverCore, "SolverCore should attach to globalThis");
"""


def test_target_mode_solver_synthetic_fixtures(tmp_path: Path) -> None:
    runner = tmp_path / "test_synthetic_target_solver.mjs"
    runner.write_text(
        _node_prelude()
        + """
const proto = {
  schema_version: 2,
  mods_hash: "test",
  icons_base: "/assets/immutable/icons/test/",
  items: {
    "item:iron-ore": { k: "item", n: "iron-ore", l: "Iron ore", fv: null, fc: null, br: null, ss: 50, i: null, h: 0 },
    "item:copper-ore": { k: "item", n: "copper-ore", l: "Copper ore", fv: null, fc: null, br: null, ss: 50, i: null, h: 0 },
    "item:iron-plate": { k: "item", n: "iron-plate", l: "Iron plate", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:copper-plate": { k: "item", n: "copper-plate", l: "Copper plate", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:copper-cable": { k: "item", n: "copper-cable", l: "Copper cable", fv: null, fc: null, br: null, ss: 200, i: null, h: 0 },
    "item:electronic-circuit": { k: "item", n: "electronic-circuit", l: "Electronic circuit", fv: null, fc: null, br: null, ss: 200, i: null, h: 0 },
    "item:widget": { k: "item", n: "widget", l: "Widget", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:bolt": { k: "item", n: "bolt", l: "Bolt", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:coal": { k: "item", n: "coal", l: "Coal", fv: 4e6, fc: "chemical", br: null, ss: 50, i: null, h: 0 },
    "item:coke": { k: "item", n: "coke", l: "Coke", fv: 8e6, fc: "chemical", br: null, ss: 50, i: null, h: 0 },
    "item:tar": { k: "item", n: "tar", l: "Tar", fv: null, fc: null, br: null, ss: 50, i: null, h: 0 },
    "item:log": { k: "item", n: "log", l: "Log", fv: null, fc: null, br: null, ss: 50, i: null, h: 0 },
    "item:wood": { k: "item", n: "wood", l: "Wood", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:raw-coal": { k: "item", n: "raw-coal", l: "Raw coal", fv: 3e6, fc: "chemical", br: null, ss: 50, i: null, h: 0 },
    "item:coarse-coal": { k: "item", n: "coarse-coal", l: "Coarse coal", fv: 10e6, fc: "chemical", br: null, ss: 50, i: null, h: 0 },
    "fluid:water": { k: "fluid", n: "water", l: "Water", fv: null, fc: null, br: null, ss: 0, i: null, h: 0 },
    "fluid:crude-oil": { k: "fluid", n: "crude-oil", l: "Crude oil", fv: null, fc: null, br: null, ss: 0, i: null, h: 0 },
    "item:hidden-item": { k: "item", n: "hidden-item", l: "Hidden", fv: null, fc: null, br: null, ss: 50, i: null, h: 1 },
  },
  machines: {
    "assembling-machine-1": {
      n: "assembling-machine-1", et: "assembling-machine", l: "Assembling machine 1",
      pi: "assembling-machine-1", sp: 1.0, eu: 100000, dr: 3000, es: "electric",
      fc: [], ef: 1.0, ms: 2, ae: null, bp: 0.0, ut: [], cats: ["crafting", "smelting"], i: null,
    },
    "assembling-machine-2": {
      n: "assembling-machine-2", et: "assembling-machine", l: "Assembling machine 2",
      pi: "assembling-machine-2", sp: 2.0, eu: 150000, dr: 5000, es: "electric",
      fc: [], ef: 1.0, ms: 4, ae: null, bp: 0.0, ut: ["automation-2"], cats: ["crafting"], i: null,
    },
  },
  modules: [],
  beacons: [],
  recipes: {
    "iron-plate": {
      n: "iron-plate", l: "Iron plate", pc: "smelting", cats: ["smelting"], t: 3.2,
      ap: 1, mp: 3.0, mpr: "iron-plate", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-ore", 2]], out: [["item", "iron-plate", 1]],
    },
    "iron-plate-mk2": {
      n: "iron-plate-mk2", l: "Iron plate MK2", pc: "smelting", cats: ["smelting"], t: 3.2,
      ap: 1, mp: 3.0, mpr: "iron-plate", pe: 0, h: 0, v: 0, vt: null, ut: ["iron-mk02"], i: null,
      in: [["item", "iron-ore", 1]], out: [["item", "iron-plate", 1]],
    },
    "copper-plate": {
      n: "copper-plate", l: "Copper plate", pc: "smelting", cats: ["smelting"], t: 3.2,
      ap: 1, mp: 3.0, mpr: "copper-plate", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "copper-ore", 2]], out: [["item", "copper-plate", 1]],
    },
    "copper-cable": {
      n: "copper-cable", l: "Copper cable", pc: "crafting", cats: ["crafting"], t: 0.5,
      ap: 1, mp: 3.0, mpr: "copper-cable", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "copper-plate", 1]], out: [["item", "copper-cable", 2]],
    },
    "electronic-circuit": {
      n: "electronic-circuit", l: "Electronic circuit", pc: "crafting", cats: ["crafting"], t: 0.5,
      ap: 1, mp: 3.0, mpr: "electronic-circuit", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-plate", 1], ["item", "copper-cable", 3]],
      out: [["item", "electronic-circuit", 1]],
    },
    // Fluid-calibrated solid import choice test:
    // widget-dry uses 4 iron-plate (cost 4.0) vs widget-wet uses 2 iron-plate + 50 water (cost 2.0 + 0.1 = 2.1)
    "widget-dry": {
      n: "widget-dry", l: "Widget (Dry)", pc: "crafting", cats: ["crafting"], t: 1.0,
      ap: 1, mp: 3.0, mpr: "widget", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-plate", 4]], out: [["item", "widget", 1]],
    },
    "widget-wet": {
      n: "widget-wet", l: "Widget (Wet)", pc: "crafting", cats: ["crafting"], t: 4.0,
      ap: 1, mp: 3.0, mpr: "widget", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-plate", 2], ["fluid", "water", 50]], out: [["item", "widget", 1]],
    },
    // Building count tie-breaker test: identical imports, bolt-fast needs 4x fewer machines
    "bolt-slow": {
      n: "bolt-slow", l: "Bolt (Slow)", pc: "crafting", cats: ["crafting"], t: 4.0,
      ap: 1, mp: 3.0, mpr: "bolt", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-plate", 2]], out: [["item", "bolt", 1]],
    },
    "bolt-fast": {
      n: "bolt-fast", l: "Bolt (Fast)", pc: "crafting", cats: ["crafting"], t: 1.0,
      ap: 1, mp: 3.0, mpr: "bolt", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-plate", 2]], out: [["item", "bolt", 1]],
    },
    // Pyanodon byproduct guard test: coke-coal has mpr="coke", tar-with-coke has mpr="tar"
    "coke-coal": {
      n: "coke-coal", l: "Coke from coal", pc: "smelting", cats: ["smelting"], t: 2.0,
      ap: 1, mp: 3.0, mpr: "coke", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "coal", 2]], out: [["item", "coke", 1]],
    },
    "raw-to-coarse": {
      n: "raw-to-coarse", l: "Coarse coal", pc: "crafting", cats: ["crafting"], t: 2.0,
      ap: 0, mp: 3.0, mpr: "coarse-coal", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "raw-coal", 6]], out: [["item", "coarse-coal", 1], ["item", "coal", 8]],
    },
    "coarse-to-coal": {
      n: "coarse-to-coal", l: "Coarse coal to coal", pc: "crafting", cats: ["crafting"], t: 2.0,
      ap: 0, mp: 3.0, mpr: "coal", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "coarse-coal", 3]], out: [["item", "coal", 4]],
    },
    "tar-with-coke": {
      n: "tar-with-coke", l: "Tar cracking", pc: "crafting", cats: ["crafting"], t: 2.0,
      ap: 1, mp: 3.0, mpr: "tar", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["fluid", "crude-oil", 10]], out: [["item", "tar", 1], ["item", "coke", 5]],
    },
    // Zero-ingredient generator recipe (like Py Botanical Nursery -> Log -> Wood)
    "log1": {
      n: "log1", l: "Log nursery", pc: "crafting", cats: ["crafting"], t: 2.0,
      ap: 0, mp: 3.0, mpr: "log", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [], out: [["item", "log", 4]],
    },
    "log-wood": {
      n: "log-wood", l: "Wood from log", pc: "crafting", cats: ["crafting"], t: 1.0,
      ap: 0, mp: 3.0, mpr: "wood", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "log", 2]], out: [["item", "wood", 10]],
    },
  },
  technologies: {
    "iron-mk01": { n: "iron-mk01", l: "Iron processing 1", uc: 50, ut: 10, tr: 0, pre: [], ing: [["automation-science-pack", 1]], un: [] },
    "iron-mk02": { n: "iron-mk02", l: "Iron processing 2", uc: 100, ut: 20, tr: 0, pre: ["iron-mk01"], ing: [["automation-science-pack", 1], ["logistic-science-pack", 1]], un: ["iron-plate-mk2"] },
    "automation-2": { n: "automation-2", l: "Automation 2", uc: 40, ut: 10, tr: 0, pre: [], ing: [["automation-science-pack", 1], ["logistic-science-pack", 1]], un: [] },
  },
  raw_resources: ["item:iron-ore", "item:copper-ore", "item:coal", "item:raw-coal", "fluid:crude-oil"],
  fuels: [],
};

const saveState = {
  schema_version: 2,
  save: { save_filename: "test.zip", map_version: "2.1.25", playtime_hours: 1, players: ["p"], current_research: "iron-mk02", research_progress: 0.4 },
  researched_techs: ["iron-mk01"],
  enabled_recipes: [
    "iron-plate", "copper-plate", "copper-cable", "electronic-circuit",
    "widget-dry", "widget-wet", "bolt-slow", "bolt-fast",
    "coke-coal", "raw-to-coarse", "coarse-to-coal", "tar-with-coke", "log1", "log-wood",
  ],
  recipe_productivity_bonuses: {},
  unlocked_machines: ["assembling-machine-1"],
  unlocked_modules: [],
  unlocked_beacons: [],
};

const db = SolverCore.indexGameData(proto, saveState);

// 1. Direct target solve: 10/s Electronic circuit -> direct imports are iron-plate (10/s) and copper-cable (30/s)
const solDirect = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: { kind: "current" },
});
assert.equal(solDirect.ok, true);
assert.equal(solDirect.mode, "target");
assert.equal(solDirect.input, null);
assert.ok(Math.abs(solDirect.target.rate_per_sec - 10) < 1e-8);
assert.ok(solDirect.metrics.max_balance_error < 1e-8);
assert.deepEqual(
  solDirect.reagents.map((r) => [r.key, Math.round(r.rate_per_sec * 100) / 100, r.can_craft_locally, r.is_raw]),
  [
    ["item:copper-cable", 30, true, false],
    ["item:iron-plate", 10, true, false],
  ]
);
assert.equal(solDirect.expanded_items.length, 0);
assert.ok(Math.abs(solDirect.metrics.total_import_items_per_sec - 40) < 1e-8);
assert.equal(solDirect.metrics.total_import_fluids_per_sec, 0);

// 2. Step-by-step expansion: uncheck copper-cable -> surfaces copper-plate (15/s) and moves copper-cable to expanded_items
const solStep1 = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: { kind: "current" },
  itemModes: { "item:copper-cable": "local_craft" },
});
assert.equal(solStep1.ok, true);
assert.ok(solStep1.metrics.max_balance_error < 1e-8);
assert.deepEqual(
  solStep1.reagents.map((r) => [r.key, Math.round(r.rate_per_sec * 100) / 100, r.can_craft_locally]),
  [
    ["item:copper-plate", 15, true],
    ["item:iron-plate", 10, true],
  ]
);
assert.equal(solStep1.expanded_items.length, 1);
assert.equal(solStep1.expanded_items[0].key, "item:copper-cable");
assert.ok(Math.abs(solStep1.expanded_items[0].rate_per_sec - 30) < 1e-8);

// 3. Expand deeper to raw ores -> iron-ore (20/s) and copper-ore (30/s), both raw & not craftable locally
const solStep2 = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: { kind: "current" },
  itemModes: {
    "item:copper-cable": "local_craft",
    "item:copper-plate": "local_craft",
    "item:iron-plate": "local_craft",
  },
});
assert.equal(solStep2.ok, true);
assert.ok(solStep2.metrics.max_balance_error < 1e-8);
assert.deepEqual(
  solStep2.reagents.map((r) => [r.key, Math.round(r.rate_per_sec * 100) / 100, r.can_craft_locally, r.is_raw]),
  [
    ["item:copper-ore", 30, false, true],
    ["item:iron-ore", 20, false, true],
  ]
);
assert.equal(solStep2.expanded_items.length, 3);

// 4. Layout & spine tracing in Target-first mode (no input node)
const layoutRes = FlowLayout.computeLayout(solStep2, "TB");
for (const n of solStep2.nodes) {
  assert.ok(layoutRes.pos[n.id], `Missing layout box for ${n.id}`);
  assert.ok(Number.isFinite(layoutRes.pos[n.id].x) && Number.isFinite(layoutRes.pos[n.id].y));
}
assert.ok(layoutRes.spineIds.has("recipe:electronic-circuit"), "Spine should include final target recipe");
assert.ok(layoutRes.spineIds.has("recipe:copper-cable"), "Spine should trace backward along highest-rate primary edge");
// Verify primary edges between expanded recipes are NOT mislabeled as recycled
const cableEdge = solStep2.edges.find((e) => e.item_key === "item:copper-cable");
assert.equal(cableEdge.role, "primary");

// 5. Re-checking copper-cable collapses its upstream subtree cleanly back to copper-cable import
const solCollapsed = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: { kind: "current" },
  itemModes: { "item:copper-plate": "local_craft" }, // copper-cable re-checked (removed)
});
assert.equal(solCollapsed.ok, true);
assert.ok(solCollapsed.reagents.some((r) => r.key === "item:copper-cable"));
assert.ok(!solCollapsed.reagents.some((r) => r.key === "item:copper-ore"));

// 6. Fluid-calibrated import minimization: widget-wet (2 iron-plate + 50 water) beats widget-dry (4 iron-plate)
const solWidget = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:widget",
  targetRate: 5,
  techSpec: { kind: "current" },
});
assert.equal(solWidget.ok, true);
assert.ok(solWidget.nodes.some((n) => n.recipe_name === "widget-wet"), "Should prefer lower solid-import recipe despite 50 water");
assert.ok(!solWidget.nodes.some((n) => n.recipe_name === "widget-dry"));
assert.ok(Math.abs(solWidget.metrics.total_import_items_per_sec - 10) < 1e-8);
assert.ok(Math.abs(solWidget.metrics.total_import_fluids_per_sec - 250) < 1e-8);

// 7. Building-count tie-breaker: bolt-fast beats bolt-slow when imports are equal
const solBolt = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:bolt",
  targetRate: 4,
  techSpec: { kind: "current" },
});
assert.equal(solBolt.ok, true);
assert.ok(solBolt.nodes.some((n) => n.recipe_name === "bolt-fast"), "Tie-breaker should pick fewer machines");
assert.ok(!solBolt.nodes.some((n) => n.recipe_name === "bolt-slow"));

// 8. Pyanodon byproduct guard: targeting coke uses coke-coal (mpr="coke"), NOT tar-with-coke (mpr="tar")
const solCoke = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:coke",
  targetRate: 5,
  techSpec: { kind: "current" },
});
assert.equal(solCoke.ok, true);
assert.ok(solCoke.nodes.some((n) => n.recipe_name === "coke-coal"));
assert.ok(!solCoke.nodes.some((n) => n.recipe_name === "tar-with-coke"));

// 9. Zero-ingredient generator recipe (log1 -> log-wood -> wood) works with 0 imports
const solWood = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:wood",
  targetRate: 10,
  techSpec: { kind: "current" },
  itemModes: { "item:log": "local_craft" },
});
assert.equal(solWood.ok, true);
assert.equal(solWood.reagents.length, 0);
assert.ok(solWood.metrics.max_balance_error < 1e-8);
const logNode = solWood.nodes.find((n) => n.recipe_name === "log1");
const woodNode = solWood.nodes.find((n) => n.recipe_name === "log-wood");
assert.ok(logNode && woodNode && logNode.layer < woodNode.layer, "Zero-input generator should sit upstream of consumer");

// 10. computeCraftableTargets & discoverTargetMilestones
const curCtx = SolverCore.createTechContext(db, { kind: "current" });
const craftable = SolverCore.computeCraftableTargets(db, curCtx, null);
assert.ok(craftable.targets.includes("item:electronic-circuit"));
assert.ok(!craftable.targets.includes("item:iron-ore"));
assert.ok(!craftable.targets.includes("item:hidden-item"));
assert.ok(craftable.suggested.includes("item:electronic-circuit"));

const msIron = SolverCore.discoverTargetMilestones(db, "item:iron-plate", []);
assert.equal(msIron.detectedPrefix, "iron");
assert.ok(msIron.milestones.some((m) => m.isCurrent));
assert.ok(msIron.milestones.some((m) => m.id === "stage:iron:2" && m.label.includes("WIP")));
assert.ok(msIron.milestones.some((m) => m.id === "all"));

const msCircuit = SolverCore.discoverTargetMilestones(db, "item:electronic-circuit", []);
assert.equal(msCircuit.detectedPrefix, null);
assert.ok(msCircuit.milestones.some((m) => m.id === "current"));
assert.ok(msCircuit.milestones.some((m) => m.id === "all"));

// 11. Regression check: Input-first mode unchanged
const solInputFirst = SolverCore.solveChain(db, highs, {
  inputKey: "item:iron-ore",
  targetKey: "item:iron-plate",
  inputRate: 60,
  techSpec: { kind: "current" },
});
assert.equal(solInputFirst.ok, true);
assert.equal(solInputFirst.mode, "input");
assert.equal(solInputFirst.input.key, "item:iron-ore");
assert.ok(Math.abs(solInputFirst.target.rate_per_sec - 30) < 1e-8);
assert.ok(solInputFirst.metrics.max_balance_error < 1e-8);

// 12. Intermediate extraction ("All") in Target-first & Input-first modes
// Baseline Target-first: 4/s coke needs 8/s coal -> uses coarse-to-coal (5.1429/s raw-coal, 0 coarse-coal exported)
const solSynBaseT = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:coke",
  targetRate: 4,
  techSpec: { kind: "current" },
  itemModes: { "item:coal": "local_craft", "item:coarse-coal": "local_craft" },
});
assert.equal(solSynBaseT.ok, true);
assert.ok(solSynBaseT.nodes.some((n) => n.recipe_name === "coarse-to-coal"));
assert.equal(solSynBaseT.extracted_outputs.length, 0);

// Extract All coarse-coal in Target-first: stops coarse-to-coal, needs 6/s raw-coal -> 4/s coke + 1/s coarse-coal
const solSynExtT = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:coke",
  targetRate: 4,
  techSpec: { kind: "current" },
  itemModes: { "item:coal": "local_craft", "item:coarse-coal": "local_craft" },
  extractedItems: ["item:coarse-coal"],
});
assert.equal(solSynExtT.ok, true);
assert.ok(solSynExtT.metrics.max_balance_error < 1e-8);
assert.ok(!solSynExtT.nodes.some((n) => n.recipe_name === "coarse-to-coal"), "Downstream consumer of extracted item must not run");
assert.equal(solSynExtT.extracted_outputs.length, 1);
assert.equal(solSynExtT.extracted_outputs[0].key, "item:coarse-coal");
assert.equal(solSynExtT.extracted_outputs[0].active, true);
assert.ok(Math.abs(solSynExtT.extracted_outputs[0].rate_per_sec - 1.0) < 1e-8);
assert.ok(Math.abs(solSynExtT.extracted_outputs[0].fuel_mw - 10.0) < 1e-6);
assert.ok(!solSynExtT.exported_byproducts.some((b) => b.key === "item:coarse-coal"), "Extracted item must not duplicate in byproducts");
const extNodeT = solSynExtT.nodes.find((n) => n.id === "extract:item:coarse-coal");
assert.ok(extNodeT && extNodeT.kind === "extracted");
const extEdgeT = solSynExtT.edges.find((e) => e.dst === "extract:item:coarse-coal");
assert.ok(extEdgeT && extEdgeT.role === "extracted_export" && Math.abs(extEdgeT.rate_per_sec - 1.0) < 1e-8);
const extLayoutT = FlowLayout.computeLayout(solSynExtT, "TB");
assert.ok(extLayoutT.pos["extract:item:coarse-coal"], "Extracted output card must have valid layout coordinates");
assert.ok(extLayoutT.spineIds.has("recipe:coke-coal"), "Target-mode spine should remain anchored on primary output");

// Target-first extraction still works when coarse-to-coal is ALSO excluded (discovery seeded by extractedItems)
const solSynExtBan = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:coke",
  targetRate: 4,
  techSpec: { kind: "current" },
  excludedRecipes: ["coarse-to-coal"],
  itemModes: { "item:coal": "local_craft", "item:coarse-coal": "local_craft" },
  extractedItems: ["item:coarse-coal"],
});
assert.equal(solSynExtBan.ok, true);
assert.ok(Math.abs(solSynExtBan.extracted_outputs[0].rate_per_sec - 1.0) < 1e-8);

// Input-first: 60/s raw-coal -> coke with coarse-coal extracted -> 40/s coke + 10/s coarse-coal
const solSynExtI = SolverCore.solveChain(db, highs, {
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: { kind: "current" },
  extractedItems: ["item:coarse-coal"],
});
assert.equal(solSynExtI.ok, true);
assert.ok(solSynExtI.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(solSynExtI.target.rate_per_sec - 40.0) < 1e-8);
assert.equal(solSynExtI.extracted_outputs.length, 1);
assert.ok(Math.abs(solSynExtI.extracted_outputs[0].rate_per_sec - 10.0) < 1e-8);
assert.ok(Math.abs(solSynExtI.extracted_outputs[0].fuel_mw - 100.0) < 1e-5);
assert.ok(!solSynExtI.nodes.some((n) => n.recipe_name === "coarse-to-coal"));

// Spine intermediate extraction with no alternate route reports infeasible cleanly
const solSynSpineFail = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: { kind: "current" },
  itemModes: { "item:copper-cable": "local_craft" },
  extractedItems: ["item:copper-cable"],
});
assert.equal(solSynSpineFail.ok, false);
assert.ok(solSynSpineFail.error.includes("extracted intermediate"));

// 13. Stale "use" mode on an imported reagent must NEVER misreport it in recycled_byproducts
const solStaleUse = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: { kind: "current" },
  itemModes: { "item:iron-plate": "use" },
});
assert.equal(solStaleUse.ok, true);
assert.ok(solStaleUse.reagents.some((r) => r.key === "item:iron-plate"));
assert.equal(
  solStaleUse.recycled_byproducts.some((b) => b.key === "item:iron-plate"),
  false,
  "Imported reagent with stale use mode must not appear in recycled_byproducts"
);

console.log("SYNTHETIC_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Synthetic solver test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "SYNTHETIC_OK" in proc.stdout


@pytest.mark.skipif(
    not GRANT_STORE.db_path.is_file(),
    reason="Set FACTORIO_EXPLORER_TEST_STORE to run real-save solver tests",
)
def test_target_mode_solver_grantpyshort(tmp_path: Path) -> None:
    payload = export_recipes_payloads(GRANT_STORE.db_path, icons_dir_override=GRANT_STORE.icons_dir)
    # Verify main_product ('mpr') exported without colliding with maximum_productivity ('mp')
    assert payload.prototypes["recipes"]["electronic-circuit"]["mpr"] == "electronic-circuit"
    assert payload.prototypes["recipes"]["coke-coal"]["mpr"] == "coke"
    assert "mp" in payload.prototypes["recipes"]["electronic-circuit"]

    proto_path = tmp_path / "prototypes.json"
    state_path = tmp_path / "save_state.json"
    proto_path.write_text(json.dumps(payload.prototypes), encoding="utf-8")
    state_path.write_text(json.dumps(payload.save_state), encoding="utf-8")

    runner = tmp_path / "test_grantpyshort_target_solver.mjs"
    runner.write_text(
        _node_prelude()
        + f"""
const proto = JSON.parse(fs.readFileSync({json.dumps(str(proto_path))}, "utf8"));
const saveState = JSON.parse(fs.readFileSync({json.dumps(str(state_path))}, "utf8"));
const db = SolverCore.indexGameData(proto, saveState);

// 1. Craftable targets and curated suggestions
const curCtx = SolverCore.createTechContext(db, {{ kind: "current" }});
const craftable = SolverCore.computeCraftableTargets(db, curCtx, null);
assert.ok(craftable.targets.length > 300, `Expected >300 craftable targets, got ${{craftable.targets.length}}`);
assert.ok(craftable.suggested.includes("item:automation-science-pack"));
assert.ok(craftable.suggested.includes("item:electronic-circuit"));
assert.ok(craftable.suggested.includes("item:iron-plate"));

// 2. Electronic circuit (10/s): direct -> expand copper-cable -> expand iron-plate -> collapse
const ecDirect = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
}});
assert.equal(ecDirect.ok, true);
assert.ok(Math.abs(ecDirect.target.rate_per_sec - 10) < 1e-8);
assert.ok(ecDirect.metrics.max_balance_error < 1e-8);
const ecDirectKeys = ecDirect.reagents.map((r) => r.key).sort();
assert.deepEqual(ecDirectKeys, ["item:copper-cable", "item:iron-plate"]);

const ecStep1 = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:copper-cable": "local_craft" }},
}});
assert.equal(ecStep1.ok, true);
assert.ok(ecStep1.metrics.max_balance_error < 1e-8);
assert.ok(ecStep1.reagents.some((r) => r.key === "item:copper-plate"));
assert.ok(!ecStep1.reagents.some((r) => r.key === "item:copper-cable"));
assert.ok(ecStep1.expanded_items.some((ex) => ex.key === "item:copper-cable" && ex.active));

const ecStep2 = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:electronic-circuit",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:copper-cable": "local_craft", "item:iron-plate": "local_craft" }},
}});
assert.equal(ecStep2.ok, true);
assert.ok(ecStep2.metrics.max_balance_error < 1e-8);
assert.ok(!ecStep2.reagents.some((r) => r.key === "item:iron-plate"));
assert.equal(ecStep2.expanded_items.length, 2);

const ecLayout = FlowLayout.computeLayout(ecStep2, "TB");
for (const n of ecStep2.nodes) {{
  assert.ok(ecLayout.pos[n.id], `Missing layout pos for ${{n.id}}`);
}}
assert.ok(ecLayout.spineIds.size >= 2, "Expected spine across expanded electronic-circuit graph");

// 3. Automation science pack (5/s) + expand flask
const sciDirect = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:automation-science-pack",
  targetRate: 5,
  techSpec: {{ kind: "current" }},
}});
assert.equal(sciDirect.ok, true);
assert.ok(Math.abs(sciDirect.target.rate_per_sec - 5) < 1e-8);
assert.ok(sciDirect.metrics.max_balance_error < 1e-8);
assert.ok(sciDirect.reagents.some((r) => r.key === "item:flask"));
assert.ok(sciDirect.reagents.some((r) => r.key === "item:fawogae-substrate"));

const sciFlask = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:automation-science-pack",
  targetRate: 5,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:flask": "local_craft" }},
}});
assert.equal(sciFlask.ok, true);
assert.ok(sciFlask.metrics.max_balance_error < 1e-8);
assert.ok(sciFlask.reagents.some((r) => r.key === "item:wood"));
assert.ok(sciFlask.reagents.some((r) => r.key === "fluid:molten-glass"));

// 4. Target milestones on GrantPyShort
const msIron = SolverCore.discoverTargetMilestones(db, "item:iron-plate", []);
assert.equal(msIron.detectedPrefix, "iron");
assert.ok(msIron.milestones.length >= 4);
assert.ok(msIron.milestones.some((m) => m.isCurrent));
assert.ok(msIron.milestones.some((m) => m.id === "all"));

// 5. Regression check: Input-first iron-ore -> iron-plate still works cleanly
const ironInputFirst = SolverCore.solveChain(db, highs, {{
  inputKey: "item:iron-ore",
  targetKey: "item:iron-plate",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
}});
assert.equal(ironInputFirst.ok, true);
assert.equal(ironInputFirst.mode, "input");
assert.ok(ironInputFirst.target.rate_per_sec > 7.5);
assert.ok(ironInputFirst.metrics.max_balance_error < 1e-8);

// 6. Solid-fuel byproduct Burn (Power) and Boiler-Vent Voiding on Coarse Coal (exact user URL case)
const ccBase = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coarse-coal",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:crushed-coal": "local_craft" }},
}});
assert.equal(ccBase.ok, true);
assert.ok(ccBase.metrics.max_balance_error < 1e-8);
const dustByp = ccBase.exported_byproducts.find((b) => b.key === "item:coal-dust");
assert.ok(dustByp, "Expected Coal dust byproduct");
assert.ok(Math.abs(dustByp.rate_per_sec - 9) < 1e-6);
assert.equal(dustByp.can_burn, true, "Coal dust should be burnable for power");
assert.equal(dustByp.can_void, true, "Coal dust should be voidable via Boiler -> Exhaust pipe");
assert.equal(dustByp.void_hint.void_type, "boiler_vent");
assert.ok(Math.abs(dustByp.burn_hint.electric_gen_mw - 13.5) < 1e-4);

// 6a. Burn Coal dust for power: 7.295x Boiler + 3.647x Steam engine = +13.5 MW, 9/s Ash exported
const ccBurn = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coarse-coal",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:crushed-coal": "local_craft", "item:coal-dust": "burn" }},
}});
assert.equal(ccBurn.ok, true);
assert.ok(ccBurn.metrics.max_balance_error < 1e-8);
assert.ok(!ccBurn.exported_byproducts.some((b) => b.key === "item:coal-dust"), "Coal dust should no longer be exported");
assert.equal(ccBurn.burned_byproducts.length, 1);
assert.equal(ccBurn.burned_byproducts[0].key, "item:coal-dust");
assert.ok(Math.abs(ccBurn.burned_byproducts[0].electric_gen_mw - 13.5) < 1e-4);
const ashFromBurn = ccBurn.exported_byproducts.find((b) => b.key === "item:ash");
assert.ok(ashFromBurn, "Burning Coal dust should surface Ash as a normal byproduct");
assert.ok(Math.abs(ashFromBurn.rate_per_sec - 9) < 1e-6);
assert.equal(ashFromBurn.can_void, true, "Ash should be voidable in Burner");
assert.equal(ashFromBurn.can_burn, false, "Ash is not a fuel");
const waterImp = ccBurn.reagents.find((r) => r.key === "fluid:water");
assert.ok(waterImp && Math.abs(waterImp.rate_per_sec - 54.7112462) < 1e-3);
assert.ok(Math.abs(ccBurn.metrics.total_electric_mw - 33.0) < 1e-4);
assert.ok(Math.abs(ccBurn.metrics.total_electric_gen_mw - 13.5) < 1e-4);
assert.ok(Math.abs(ccBurn.metrics.net_electric_mw - 19.5) < 1e-4);
assert.ok(Math.abs(ccBurn.metrics.total_burner_fuel_mw - 0) < 1e-9, "Byproduct boiler fuel must not double-count in external burner fuel");
const boilerNode = ccBurn.nodes.find((n) => n.synthetic_kind === "burn_boiler");
const genNode = ccBurn.nodes.find((n) => n.synthetic_kind === "burn_generator");
assert.ok(boilerNode && boilerNode.kind === "power" && Math.abs(boilerNode.machine_count - 7.2948328) < 1e-3);
assert.ok(genNode && genNode.kind === "power" && Math.abs(genNode.machine_count - 3.6474164) < 1e-3);
const ccBurnLayout = FlowLayout.computeLayout(ccBurn, "TB");
for (const n of ccBurn.nodes) {{
  assert.ok(ccBurnLayout.pos[n.id], `Missing layout pos for power graph node ${{n.id}}`);
}}

// 6b. Burn Coal dust AND independently Void resulting Ash in Burners (with 20% ash loopback)
const ccBurnVoidAsh = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coarse-coal",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:crushed-coal": "local_craft", "item:coal-dust": "burn", "item:ash": "void" }},
}});
assert.equal(ccBurnVoidAsh.ok, true);
assert.ok(ccBurnVoidAsh.metrics.max_balance_error < 1e-8);
assert.ok(!ccBurnVoidAsh.exported_byproducts.some((b) => b.key === "item:ash"), "Ash should be voided");
const ashVoidSummary = ccBurnVoidAsh.voided_byproducts.find((v) => v.key === "item:ash");
assert.ok(ashVoidSummary && Math.abs(ashVoidSummary.machine_count - 3.375) < 1e-4);
assert.ok(ccBurnVoidAsh.metrics.total_burner_fuel_mw > 0.5, "Burners incinerating ash should report burner fuel");

// 6c. Void Coal dust via Boiler -> Exhaust pipe (0 MW generated, 9/s Ash exported)
const ccVoidDust = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coarse-coal",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:crushed-coal": "local_craft", "item:coal-dust": "void" }},
}});
assert.equal(ccVoidDust.ok, true);
assert.ok(ccVoidDust.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(ccVoidDust.metrics.total_electric_gen_mw - 0) < 1e-9);
assert.ok(ccVoidDust.voided_byproducts.some((v) => v.key === "item:coal-dust" && v.void_type === "boiler_vent"));
assert.ok(ccVoidDust.nodes.some((n) => n.synthetic_kind === "void_boiler" && n.kind === "void"));
assert.ok(ccVoidDust.nodes.some((n) => n.synthetic_kind === "void_steam" && n.kind === "void"));
assert.ok(ccVoidDust.exported_byproducts.some((b) => b.key === "item:ash" && Math.abs(b.rate_per_sec - 9) < 1e-6));

// 6d. Mixed isolation: Void Coal dust + Burn Coal simultaneously -> no steam cross-routing, surplus electric power
const ccMixed = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coarse-coal",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:crushed-coal": "local_craft", "item:coal-dust": "void", "item:coal": "burn" }},
}});
assert.equal(ccMixed.ok, true);
assert.ok(ccMixed.metrics.max_balance_error < 1e-8);
// 80/s Coal @ 4 MJ * 0.5 eff = 160 MW generated; 9/s Coal dust vented (0 MW generated)
assert.ok(Math.abs(ccMixed.metrics.total_electric_gen_mw - 160.0) < 1e-3);
assert.ok(Math.abs(ccMixed.metrics.net_electric_mw - (33.0 - 160.0)) < 1e-3);
assert.ok(ccMixed.exported_byproducts.some((b) => b.key === "item:ash" && Math.abs(b.rate_per_sec - 89) < 1e-4));

// 6e. Input-first mode: Raw coal 60/s -> Coarse coal with Coal dust burned for power
const ccInputBurn = SolverCore.solveChain(db, highs, {{
  inputKey: "item:raw-coal",
  targetKey: "item:coarse-coal",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:coal-dust": "burn" }},
}});
assert.equal(ccInputBurn.ok, true);
assert.equal(ccInputBurn.mode, "input");
assert.ok(ccInputBurn.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(ccInputBurn.target.rate_per_sec - 10) < 1e-6);
assert.ok(Math.abs(ccInputBurn.metrics.total_electric_gen_mw - 13.5) < 1e-4);

// 7. Extract Intermediate ("All"): Coke flow extracting Coarse coal in Target-first & Input-first modes
// 7a. Target-first 10/s Coke + extract Coarse coal -> 6.00/s Raw coal, 10/s Coke, 1.00/s Coarse coal (10 MW fuel)
const cokeExtT = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coke",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  excludedRecipes: ["fuelrodmk02-combustion"],
  itemModes: {{
    "item:redhot-coke": "local_craft",
    "item:coal": "local_craft",
    "item:crushed-coal": "local_craft",
    "item:coarse-coal": "local_craft",
  }},
  extractedItems: ["item:coarse-coal"],
}});
assert.equal(cokeExtT.ok, true);
assert.ok(cokeExtT.metrics.max_balance_error < 1e-8);
assert.ok(!cokeExtT.nodes.some((n) => n.recipe_name === "coarse-coal-to-coal"));
const rawCoalImpT = cokeExtT.reagents.find((r) => r.key === "item:raw-coal");
assert.ok(rawCoalImpT && Math.abs(rawCoalImpT.rate_per_sec - 6.0) < 1e-6);
assert.equal(cokeExtT.extracted_outputs.length, 1);
assert.equal(cokeExtT.extracted_outputs[0].key, "item:coarse-coal");
assert.equal(cokeExtT.extracted_outputs[0].active, true);
assert.ok(Math.abs(cokeExtT.extracted_outputs[0].rate_per_sec - 1.0) < 1e-6);
assert.ok(Math.abs(cokeExtT.extracted_outputs[0].fuel_mw - 10.0) < 1e-4);
assert.ok(!cokeExtT.exported_byproducts.some((b) => b.key === "item:coarse-coal"));
assert.ok(cokeExtT.expanded_items.some((ex) => ex.key === "item:coarse-coal" && ex.is_extracted));
const cokeExtLayoutT = FlowLayout.computeLayout(cokeExtT, "TB");
for (const n of cokeExtT.nodes) {{
  assert.ok(cokeExtLayoutT.pos[n.id], `Missing layout pos for extracted coke graph node ${{n.id}}`);
}}

// 7b. Target-first with coarse-coal-to-coal ALSO banned still retains crushed-coal + coarse-coal (no collapse to coke-coal)
const cokeExtTBan = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:coke",
  targetRate: 10,
  techSpec: {{ kind: "current" }},
  excludedRecipes: ["fuelrodmk02-combustion", "coarse-coal-to-coal"],
  itemModes: {{
    "item:redhot-coke": "local_craft",
    "item:coal": "local_craft",
    "item:crushed-coal": "local_craft",
    "item:coarse-coal": "local_craft",
  }},
  extractedItems: ["item:coarse-coal"],
}});
assert.equal(cokeExtTBan.ok, true);
assert.ok(Math.abs(cokeExtTBan.extracted_outputs[0].rate_per_sec - 1.0) < 1e-6);
assert.ok(cokeExtTBan.nodes.some((n) => n.recipe_name === "coarse-coal"));

// 7c. Input-first 60/s Raw coal -> Coke + extract Coarse coal -> 100/s Coke + 10/s Coarse coal (100 MW fuel)
const cokeExtI = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  extractedItems: ["item:coarse-coal"],
}});
assert.equal(cokeExtI.ok, true);
assert.ok(cokeExtI.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(cokeExtI.target.rate_per_sec - 100.0) < 1e-6);
assert.equal(cokeExtI.extracted_outputs.length, 1);
assert.ok(Math.abs(cokeExtI.extracted_outputs[0].rate_per_sec - 10.0) < 1e-6);
assert.ok(Math.abs(cokeExtI.extracted_outputs[0].fuel_mw - 100.0) < 1e-4);
assert.ok(!cokeExtI.nodes.some((n) => n.recipe_name === "coarse-coal-to-coal"));
assert.ok(!cokeExtI.exported_byproducts.some((b) => b.key === "item:coarse-coal"));

// 7d. Combined: extract Coarse coal + burn Coal dust byproduct for power simultaneously
const cokeExtBurn = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:coal-dust": "burn" }},
  extractedItems: ["item:coarse-coal"],
}});
assert.equal(cokeExtBurn.ok, true);
assert.ok(cokeExtBurn.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(cokeExtBurn.target.rate_per_sec - 100.0) < 1e-6);
assert.ok(Math.abs(cokeExtBurn.extracted_outputs[0].rate_per_sec - 10.0) < 1e-6);
assert.ok(cokeExtBurn.burned_byproducts.some((b) => b.key === "item:coal-dust"));
assert.ok(cokeExtBurn.metrics.total_electric_gen_mw > 30);

// 7e. Lower tech stage where coarse-coal is locked (Compare Stages resilience): solves cleanly with active=false
const cokeExtStage0 = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: {{ kind: "stage", prefix: "coal", stage: 0 }},
  extractedItems: ["item:coarse-coal"],
}});
assert.equal(cokeExtStage0.ok, true);
assert.equal(cokeExtStage0.extracted_outputs.length, 1);
assert.equal(cokeExtStage0.extracted_outputs[0].active, false);
assert.equal(cokeExtStage0.extracted_outputs[0].rate_per_sec, 0);

// 8. Input-first zero-ingredient local reagent crafting (Pressured air in Coke flow)
const cokeAirBase = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  extractedItems: ["item:coarse-coal"],
  itemModes: {{ "item:coal-dust": "burn", "fluid:coke-oven-gas": "void" }},
}});
assert.equal(cokeAirBase.ok, true);
const airReag = cokeAirBase.reagents.find((r) => r.key === "fluid:pressured-air");
assert.ok(airReag && airReag.can_craft_locally === true, "Pressured air (zero-ingredient recipe) must be locally craftable in Input-first mode");

const cokeAirLocal = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  extractedItems: ["item:coarse-coal"],
  itemModes: {{
    "item:coal-dust": "burn",
    "fluid:coke-oven-gas": "void",
    "fluid:pressured-air": "local_craft",
  }},
}});
assert.equal(cokeAirLocal.ok, true);
assert.ok(cokeAirLocal.metrics.max_balance_error < 1e-8);
assert.ok(!cokeAirLocal.reagents.some((r) => r.key === "fluid:pressured-air"), "Pressured air should no longer be an external reagent");
const airNode = cokeAirLocal.nodes.find((n) => n.recipe_name === "pressured-air");
assert.ok(airNode && airNode.machine_count > 0 && airNode.machine_name, "Pressured air generator recipe should be active with an assigned machine");
assert.ok(Math.abs(cokeAirLocal.target.rate_per_sec - 100.0) < 1e-6);
assert.ok(Math.abs(cokeAirLocal.extracted_outputs[0].rate_per_sec - 10.0) < 1e-6);
const airLayout = FlowLayout.computeLayout(cokeAirLocal, "TB");
assert.ok(airLayout.pos[airNode.id], "Pressured air node must have valid layout coordinates");

// 9. Input-first Raw coal -> Combustion mixture: baseline, Use Coal, Promote Coal, Use Ash
const rcCmBase = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:combustion-mixture1",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
}});
assert.equal(rcCmBase.ok, true);
assert.ok(rcCmBase.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(rcCmBase.target.rate_per_sec - 756.0) < 0.05);
const coalBypBase = rcCmBase.exported_byproducts.find((b) => b.key === "item:coal");
assert.ok(coalBypBase && Math.abs(coalBypBase.rate_per_sec - 18.0) < 1e-6);
assert.equal(coalBypBase.can_use, true, "Coal byproduct must be convertible");
assert.equal(coalBypBase.can_promote, true, "Coal byproduct must be promotable in Input-first mode");
assert.equal(coalBypBase.use_hint?.kind, "chain");
const coalBypNode = rcCmBase.nodes.find((n) => n.id === "byproduct:item:coal");
assert.ok(coalBypNode && coalBypNode.can_use === true && coalBypNode.can_promote === true && coalBypNode.use_hint?.kind === "chain");
const ironOxBase = rcCmBase.exported_byproducts.find((b) => b.key === "item:iron-oxide");
assert.ok(ironOxBase && ironOxBase.can_use === false && ironOxBase.can_promote === false, "Iron oxide must not falsely flag convertible into unused candidate reagents");

// 9b. Use Coal keeps distilled-raw-coal and converts 18/s Coal into ~1001.16/s Combustion mixture
const rcCmUseCoal = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:combustion-mixture1",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:coal": "use" }},
}});
assert.equal(rcCmUseCoal.ok, true);
assert.ok(rcCmUseCoal.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(rcCmUseCoal.target.rate_per_sec - 1001.16) < 0.1, `Expected ~1001.16/s, got ${{rcCmUseCoal.target.rate_per_sec}}`);
assert.ok(rcCmUseCoal.nodes.some((n) => n.recipe_name === "distilled-raw-coal"), "Use Coal should keep upstream distilled-raw-coal");
assert.ok(rcCmUseCoal.nodes.some((n) => n.recipe_name === "coal-gas"));
assert.ok(rcCmUseCoal.nodes.some((n) => n.recipe_name === "coal-gas-from-coke"));
assert.ok(!rcCmUseCoal.reagents.some((r) => r.key === "fluid:hydrogen"), "Fuel guard must prevent Hydrogen hijack");
assert.ok(!rcCmUseCoal.exported_byproducts.some((b) => b.key === "item:coal" || b.key === "item:coke"));
const coalRec = rcCmUseCoal.recycled_byproducts.find((b) => b.key === "item:coal");
assert.ok(coalRec && Math.abs(coalRec.rate_per_sec - 18.0) < 1e-6 && coalRec.can_promote === true);
const rcCmUseLayout = FlowLayout.computeLayout(rcCmUseCoal, "TB");
for (const n of rcCmUseCoal.nodes) {{
  assert.ok(rcCmUseLayout.pos[n.id], `Missing layout pos for Use Coal node ${{n.id}}`);
}}

// 9c. Promote Coal (local_craft) re-optimizes full chain upstream to ~1271.20/s without Hydrogen hijack
const rcCmPromoteCoal = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:combustion-mixture1",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:coal": "local_craft" }},
}});
assert.equal(rcCmPromoteCoal.ok, true);
assert.ok(rcCmPromoteCoal.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(rcCmPromoteCoal.target.rate_per_sec - 1271.20) < 0.1, `Expected ~1271.20/s, got ${{rcCmPromoteCoal.target.rate_per_sec}}`);
assert.ok(rcCmPromoteCoal.nodes.some((n) => n.recipe_name === "crushed-coal"));
assert.ok(!rcCmPromoteCoal.reagents.some((r) => r.key === "fluid:hydrogen"), "Fuel guard must block Hydrogen hijack on Promote Coal");
assert.ok(!rcCmPromoteCoal.exported_byproducts.some((b) => b.key === "item:coal" || b.key === "item:coke"));
const rcCmPromLayout = FlowLayout.computeLayout(rcCmPromoteCoal, "TB");
for (const n of rcCmPromoteCoal.nodes) {{
  assert.ok(rcCmPromLayout.pos[n.id], `Missing layout pos for Promote Coal node ${{n.id}}`);
}}

// 9d. Use Ash converts Ash via forestry log3 -> wood -> coal-gas without phantom iron-oxide-smelting
const rcCmUseAsh = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:combustion-mixture1",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "item:ash": "use" }},
}});
assert.equal(rcCmUseAsh.ok, true);
assert.ok(rcCmUseAsh.metrics.max_balance_error < 1e-8);
assert.ok(rcCmUseAsh.target.rate_per_sec > 759.0, `Expected Use Ash to lift output above 759/s, got ${{rcCmUseAsh.target.rate_per_sec}}`);
assert.ok(!rcCmUseAsh.nodes.some((n) => n.recipe_name === "iron-oxide-smelting"), "Must not run phantom iron-oxide-smelting");

// 10. General Input-first external-fuel guard, zero-output fallback & regression checks
const coalCm = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:coal",
  targetKey: "fluid:combustion-mixture1",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
}});
assert.equal(coalCm.ok, true);
assert.ok(Math.abs(coalCm.target.rate_per_sec - 817.20) < 0.1);
assert.ok(!coalCm.reagents.some((r) => r.key === "fluid:hydrogen"));

const nonH2CmProducers = Object.values(proto.recipes)
  .filter((r) => saveState.enabled_recipes.includes(r.n) && r.out.some((p) => p[1] === "combustion-mixture1") && !r.n.includes("hydrogen"))
  .map((r) => r.n);
const coalCmFallback = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:coal",
  targetKey: "fluid:combustion-mixture1",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  excludedRecipes: nonH2CmProducers,
}});
assert.equal(coalCmFallback.ok, true);
assert.ok(coalCmFallback.target.rate_per_sec > 100, "Fuel guard fallback must produce positive output when only H2 combustion remains");

const rcCokeAll = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "item:coke",
  inputRate: 60,
  techSpec: {{ kind: "all" }},
}});
assert.equal(rcCokeAll.ok, true);
assert.ok(Math.abs(rcCokeAll.target.rate_per_sec - 147.92) < 0.1, `Raw coal -> Coke All Techs regression: ${{rcCokeAll.target.rate_per_sec}}`);
const cokeDustAll = rcCokeAll.exported_byproducts.find((b) => b.key === "item:coal-dust");
assert.ok(cokeDustAll && cokeDustAll.can_use === false && cokeDustAll.can_promote === false, "Coal dust must not match multi-hop utility steam detour");

const ironPlateCur = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:iron-ore",
  targetKey: "item:iron-plate",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
}});
assert.equal(ironPlateCur.ok, true);
assert.ok(Math.abs(ironPlateCur.target.rate_per_sec - 76.80) < 0.05);

const steelAll = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:iron-ore",
  targetKey: "item:steel-plate",
  inputRate: 60,
  techSpec: {{ kind: "all" }},
}});
assert.equal(steelAll.ok, true);
assert.ok(Math.abs(steelAll.target.rate_per_sec - 536.0) < 0.1);

// 11. Input-first Raw coal -> Syngas: Use Tar / Tar+Coal / Tar+Coal+Coke / Promote Tar+Coal
const rcSynBase = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:syngas",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
}});
assert.equal(rcSynBase.ok, true);
assert.ok(Math.abs(rcSynBase.target.rate_per_sec - 720.0) < 0.1);
assert.ok(rcSynBase.exported_byproducts.some((b) => b.key === "fluid:tar" && b.can_use && b.can_promote));
assert.ok(rcSynBase.exported_byproducts.some((b) => b.key === "item:coal" && b.can_use && b.can_promote));

const rcSynUseTar = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:syngas",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "fluid:tar": "use" }},
}});
assert.equal(rcSynUseTar.ok, true);
assert.ok(Math.abs(rcSynUseTar.target.rate_per_sec - 1938.46) < 0.1);

const rcSynUseTarCoalCoke = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:syngas",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "fluid:tar": "use", "item:coal": "use", "item:coke": "use" }},
}});
assert.equal(rcSynUseTarCoalCoke.ok, true);
assert.ok(rcSynUseTarCoalCoke.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(rcSynUseTarCoalCoke.target.rate_per_sec - 2567.08) < 0.1);

const rcSynPromTarCoal = SolverCore.solveChain(db, highs, {{
  mode: "input",
  inputKey: "item:raw-coal",
  targetKey: "fluid:syngas",
  inputRate: 60,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "fluid:tar": "local_craft", "item:coal": "local_craft" }},
}});
assert.equal(rcSynPromTarCoal.ok, true);
assert.ok(rcSynPromTarCoal.metrics.max_balance_error < 1e-8);
assert.ok(Math.abs(rcSynPromTarCoal.target.rate_per_sec - 2871.79) < 0.1);

// 12. Target-first Syngas (100/s): Use Tar cuts coal-gas import via tar-gasification
const tgtSynBase = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "fluid:syngas",
  targetRate: 100,
  techSpec: {{ kind: "current" }},
}});
assert.equal(tgtSynBase.ok, true);
const tgtTarBase = tgtSynBase.exported_byproducts.find((b) => b.key === "fluid:tar");
assert.ok(tgtTarBase && Math.abs(tgtTarBase.rate_per_sec - 30.0) < 0.1 && tgtTarBase.can_use === true && tgtTarBase.can_promote === false);
const tgtCoalGasBase = tgtSynBase.reagents.find((r) => r.key === "fluid:coal-gas");
assert.ok(tgtCoalGasBase && Math.abs(tgtCoalGasBase.rate_per_sec - 50.0) < 0.1);

const tgtSynUseTar = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "fluid:syngas",
  targetRate: 100,
  techSpec: {{ kind: "current" }},
  itemModes: {{ "fluid:tar": "use" }},
}});
assert.equal(tgtSynUseTar.ok, true);
assert.ok(tgtSynUseTar.metrics.max_balance_error < 1e-8);
assert.ok(tgtSynUseTar.nodes.some((n) => n.recipe_name === "tar-gasification"));
const tgtCoalGasUse = tgtSynUseTar.reagents.find((r) => r.key === "fluid:coal-gas");
assert.ok(tgtCoalGasUse && tgtCoalGasUse.rate_per_sec < 26.5, `Expected coal-gas import < 26.5/s, got ${{tgtCoalGasUse?.rate_per_sec}}`);
assert.ok(!tgtSynUseTar.exported_byproducts.some((b) => b.key === "fluid:tar"));
const tgtTarRec = tgtSynUseTar.recycled_byproducts.find((b) => b.key === "fluid:tar");
assert.ok(tgtTarRec && tgtTarRec.rate_per_sec > 20 && tgtTarRec.can_promote === false);
const tgtSynLayout = FlowLayout.computeLayout(tgtSynUseTar, "TB");
for (const n of tgtSynUseTar.nodes) {{
  assert.ok(tgtSynLayout.pos[n.id], `Missing layout pos for Target Syngas Use Tar node ${{n.id}}`);
}}

// 13. Verify swimlane layout non-overlap & side placement invariants on real GrantPyShort flows in both TB and LR
function assertNoBoxOverlap(pos, label) {{
  const entries = Object.entries(pos);
  for (let i = 0; i < entries.length; i++) {{
    const [idA, a] = entries[i];
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y), `${{label}}: non-finite coords for ${{idA}}`);
    for (let j = i + 1; j < entries.length; j++) {{
      const [idB, b] = entries[j];
      const overlaps = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlaps, false, `${{label}}: box overlap between ${{idA}} and ${{idB}}`);
    }}
  }}
}}

for (const [name, sol] of [
  ["ccBurn", ccBurn],
  ["ccBurnVoidAsh", ccBurnVoidAsh],
  ["ccVoidDust", ccVoidDust],
  ["ccInputBurn", ccInputBurn],
  ["cokeExtT", cokeExtT],
  ["tgtSynUseTar", tgtSynUseTar],
]) {{
  for (const dir of ["TB", "LR"]) {{
    const l = FlowLayout.computeLayout(sol, dir);
    for (const n of sol.nodes) {{
      assert.ok(l.pos[n.id], `Missing ${{dir}} layout pos for ${{name}} node ${{n.id}}`);
    }}
    assertNoBoxOverlap(l.pos, `${{name}}-${{dir}}`);
  }}
}}

// In ccInputBurn, boiler-only water must sit on the disposal side next to the boiler (not across the spine)
const ccInputBurnTB = FlowLayout.computeLayout(ccInputBurn, "TB");
const ccInputBurnLR = FlowLayout.computeLayout(ccInputBurn, "LR");
const ibBoiler = ccInputBurn.nodes.find((n) => n.synthetic_kind === "burn_boiler");
const ibWater = ccInputBurn.nodes.find((n) => n.id === "reagent:fluid:water");
const ibRecipes = ccInputBurn.nodes.filter((n) => n.kind === "recipe");
const ibCoreMaxX_TB = Math.max(...ibRecipes.map((r) => ccInputBurnTB.pos[r.id].x + ccInputBurnTB.pos[r.id].w));
const ibCoreMaxY_LR = Math.max(...ibRecipes.map((r) => ccInputBurnLR.pos[r.id].y + ccInputBurnLR.pos[r.id].h));
assert.ok(ibBoiler && ibWater);
assert.ok(ccInputBurnTB.pos[ibWater.id].x > ibCoreMaxX_TB, "GrantPyShort TB: boiler-only water sits on Right disposal side");
assert.ok(ccInputBurnLR.pos[ibWater.id].y > ibCoreMaxY_LR, "GrantPyShort LR: boiler-only water sits on Bottom disposal side");

console.log("GRANTPYSHORT_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"GrantPyShort solver test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "GRANTPYSHORT_OK" in proc.stdout


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")
def test_space_age_scrap_recycling_demand_first_and_science_packs_js(tmp_path: Path) -> None:
    runner = tmp_path / "test_sa_scrap.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const solverCode = fs.readFileSync({json.dumps(str(SOLVER_CORE_JS))}, "utf8");
vm.runInThisContext(solverCode, {{ filename: "solver-core.js" }});
const highsFactory = (await import({json.dumps(HIGHS_JS.as_uri())})).default;
const highs = await highsFactory({{ locateFile: () => {json.dumps(str(HIGHS_WASM))} }});

const proto = {{
  items: {{
    "item:scrap": {{ k: "item", n: "scrap", l: "Scrap" }},
    "item:holmium-ore": {{ k: "item", n: "holmium-ore", l: "Holmium ore" }},
    "item:iron-gear-wheel": {{ k: "item", n: "iron-gear-wheel", l: "Iron gear wheel" }},
    "item:iron-plate": {{ k: "item", n: "iron-plate", l: "Iron plate" }},
    "item:iron-ore": {{ k: "item", n: "iron-ore", l: "Iron ore" }},
  }},
  machines: {{
    recycler: {{ n: "recycler", et: "furnace", l: "Recycler", sp: 0.5, eu: 180000, cats: ["recycling"] }},
    "assembling-machine-1": {{ n: "assembling-machine-1", et: "assembling-machine", l: "Assembling machine 1", sp: 0.5, eu: 75000, cats: ["crafting"] }},
  }},
  modules: [],
  beacons: [],
  recipes: {{
    "scrap-recycling": {{
      n: "scrap-recycling", l: "Scrap recycling", pc: "recycling", sg: "recycling", cats: ["recycling"],
      t: 0.2, ap: 1, pe: 1, h: 0, v: 0, ut: [],
      in: [["item", "scrap", 1]],
      out: [["item", "holmium-ore", 0.01, 0.01, 0], ["item", "iron-gear-wheel", 0.2, 0.2, 0]],
    }},
    "iron-gear-wheel": {{
      n: "iron-gear-wheel", l: "Iron gear wheel", pc: "crafting", sg: "intermediate-product", cats: ["crafting"],
      t: 0.5, ap: 1, pe: 1, h: 0, v: 0, ut: [],
      in: [["item", "iron-plate", 2]],
      out: [["item", "iron-gear-wheel", 1, 1, 0]],
    }},
    "iron-gear-wheel-recycling": {{
      n: "iron-gear-wheel-recycling", l: "Iron gear wheel recycling", pc: "recycling", sg: "recycling", cats: ["recycling"],
      t: 0.03, ap: 0, pe: 1, h: 0, v: 0, ut: [],
      in: [["item", "iron-gear-wheel", 1]],
      out: [["item", "iron-plate", 0.5, 0.5, 0]],
    }},
    "iron-ore-recycling": {{
      n: "iron-ore-recycling", l: "Iron ore recycling", pc: "recycling", sg: "recycling", cats: ["recycling"],
      t: 0.03, ap: 0, pe: 1, h: 0, v: 0, ut: [],
      in: [["item", "iron-ore", 1]],
      out: [["item", "iron-ore", 0.25, 0.25, 0]],
    }},
  }},
  technologies: {{}},
  raw_resources: ["item:scrap", "item:iron-ore"],
  fuels: [],
}};
const saveState = {{
  researched_techs: [],
  enabled_recipes: ["scrap-recycling", "iron-gear-wheel", "iron-gear-wheel-recycling", "iron-ore-recycling"],
  unlocked_machines: ["recycler", "assembling-machine-1"],
  unlocked_modules: [],
  unlocked_beacons: [],
}};

const db = SolverCore.indexGameData(proto, saveState);
assert.equal(db.recipes.get("scrap-recycling").isPrimaryRawRecycling, true);
assert.ok(!db.recipes.get("iron-gear-wheel-recycling").isPrimaryRawRecycling);
assert.ok(!db.recipes.get("iron-ore-recycling").isPrimaryRawRecycling);

// Demand-first target solve for holmium-ore MUST find scrap-recycling!
const sol = SolverCore.solveChain(db, highs, {{
  mode: "target",
  targetKey: "item:holmium-ore",
  targetRate: 1,
  techSpec: {{ kind: "current" }},
}});
assert.equal(sol.ok, true, `Expected scrap-recycling solve to succeed, got: ${{sol.error}}`);
assert.ok(sol.nodes.some((n) => n.recipe_name === "scrap-recycling"));

// Space Age science packs are in canonical order & short-name map
for (const sp of [
  "metallurgic-science-pack",
  "agricultural-science-pack",
  "electromagnetic-science-pack",
  "cryogenic-science-pack",
  "promethium-science-pack",
]) {{
  assert.ok(SolverCore.SCIENCE_PACK_ORDER.includes(sp), `Missing ${{sp}} in SCIENCE_PACK_ORDER`);
  assert.ok(SolverCore.SCIENCE_PACK_SHORT[sp], `Missing ${{sp}} in SCIENCE_PACK_SHORT`);
}}
console.log("SA_SCRAP_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Space Age solver test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "SA_SCRAP_OK" in proc.stdout
