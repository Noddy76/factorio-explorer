"""Unit and integration tests for blueprint-compiler.js (Split-Bus compiler + Structural Verifier) via Node.js."""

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
BLUEPRINT_COMPILER_JS = WEB_ROOT / "recipes" / "blueprint-compiler.js"
HIGHS_JS = WEB_ROOT / "shared" / "vendor" / "highs.js"
HIGHS_WASM = WEB_ROOT / "shared" / "vendor" / "highs.wasm"
_TEST_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_TEST_STORE")
GRANT_STORE = Store(root=Path(_TEST_STORE_ENV)) if _TEST_STORE_ENV else Store(root=Path("/nonexistent/store"))

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def _node_prelude() -> str:
    return f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import {{ createRequire }} from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
vm.runInThisContext(fs.readFileSync({json.dumps(str(SOLVER_CORE_JS))}, "utf8"));
vm.runInThisContext(fs.readFileSync({json.dumps(str(BLUEPRINT_COMPILER_JS))}, "utf8"));

const highsFactory = require({json.dumps(str(HIGHS_JS))});
const highs = await highsFactory({{
  wasmBinary: fs.readFileSync({json.dumps(str(HIGHS_WASM))}),
  print: () => {{}},
  printErr: () => {{}},
}});
const SolverCore = globalThis.SolverCore;
const BlueprintCompiler = globalThis.BlueprintCompiler;
assert.ok(SolverCore && BlueprintCompiler);
"""


def test_blueprint_compiler_synthetic_scenarios(tmp_path: Path) -> None:
    """Verify synthetic edge cases: 4-sided fluid ports, fluidbox_index, burner+ash, recycled priority splitter, drills-as-stubs."""
    runner = tmp_path / "test_bp_synthetic.mjs"
    runner.write_text(
        _node_prelude()
        + """
const proto = {
  schema_version: 2,
  mods_hash: "syn",
  icons_base: "/assets/immutable/icons/syn/",
  items: {
    "item:iron-ore": { k: "item", n: "iron-ore", l: "Iron ore", fv: null, fc: null, br: null, ss: 50, i: null, h: 0 },
    "item:iron-plate": { k: "item", n: "iron-plate", l: "Iron plate", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:coal": { k: "item", n: "coal", l: "Coal", fv: 4e6, fc: "chemical", fcs: ["chemical"], br: "ash", ss: 50, i: null, h: 0 },
    "item:ash": { k: "item", n: "ash", l: "Ash", fv: null, fc: null, br: null, ss: 100, i: null, h: 0 },
    "item:sludge-cake": { k: "item", n: "sludge-cake", l: "Sludge cake", fv: null, fc: null, br: null, ss: 50, i: null, h: 0 },
    "fluid:water": { k: "fluid", n: "water", l: "Water", fv: null, fc: null, br: null, ss: 0, i: null, h: 0 },
    "fluid:acid": { k: "fluid", n: "acid", l: "Acid", fv: null, fc: null, br: null, ss: 0, i: null, h: 0 },
    "fluid:gas-a": { k: "fluid", n: "gas-a", l: "Gas A", fv: null, fc: null, br: null, ss: 0, i: null, h: 0 },
    "fluid:gas-b": { k: "fluid", n: "gas-b", l: "Gas B", fv: null, fc: null, br: null, ss: 0, i: null, h: 0 },
  },
  machines: {
    "burner-furnace": {
      n: "burner-furnace", et: "furnace", l: "Burner furnace", pi: "burner-furnace",
      tw: 3, th: 3, mir: 1, sp: 1.0, eu: 180000, dr: 0, es: "burner", fc: ["chemical"],
      ef: 1.0, ms: 0, ae: null, bp: 0, ut: [], cats: ["smelting"], i: null,
    },
    "four-sided-mixer": {
      n: "four-sided-mixer", et: "assembling-machine", l: "4-Sided Mixer", pi: "four-sided-mixer",
      tw: 5, th: 5, mir: 1, sp: 1.0, eu: 250000, dr: 5000, es: "electric", fc: [],
      ef: 1.0, ms: 0, ae: null, bp: 0, ut: [], cats: ["mixing"], i: null,
      fb: [
        ["i", null, [[2, 0, 4]]],
        ["i", null, [[0, 2, 8]]],
        ["o", null, [[-2, 0, 12]]],
        ["o", null, [[0, -2, 0]]],
      ],
    },
    "electric-mining-drill": {
      n: "electric-mining-drill", et: "mining-drill", l: "Electric mining drill", pi: "electric-mining-drill",
      tw: 3, th: 3, mir: 0, sp: 0.5, eu: 90000, dr: 0, es: "electric", fc: [],
      ef: 1.0, ms: 0, ae: null, bp: 0, ut: [], cats: ["basic-solid"], i: null,
    },
  },
  logistics: {
    belts: { "transport-belt": { n: "transport-belt", l: "Transport belt", sp: 15, i: null } },
    undergrounds: { "underground-belt": { n: "underground-belt", l: "Underground belt", sp: 15, md: 9, i: null } },
    splitters: { splitter: { n: "splitter", l: "Splitter", sp: 15, tw: 2, th: 1, i: null } },
    inserters: {
      inserter: { n: "inserter", l: "Inserter", px: 0, py: -1, ix: 0, iy: 1.2, rs: 0.02, ex: 0.035, fc: 2, es: "electric", i: null },
      "long-handed-inserter": { n: "long-handed-inserter", l: "Long inserter", px: 0, py: -2, ix: 0, iy: 2.2, rs: 0.02, ex: 0.05, fc: 3, es: "electric", i: null },
    },
    pipes: { pipe: { n: "pipe", l: "Pipe", cc: ["default"], i: null } },
    pipe_undergrounds: { "pipe-to-ground": { n: "pipe-to-ground", l: "Pipe to ground", md: 10, cc: ["default"], i: null } },
    poles: { "medium-electric-pole": { n: "medium-electric-pole", l: "Medium pole", tw: 1, th: 1, sad: 3.5, mwd: 9, i: null } },
  },
  modules: [],
  beacons: [],
  recipes: {
    "smelt-iron": {
      n: "smelt-iron", l: "Smelt iron", pc: "smelting", cats: ["smelting"], t: 1.0,
      ap: 0, pe: 1, h: 0, v: 0, ut: [],
      in: [["item", "iron-ore", 1]], out: [["item", "iron-plate", 1, 1, 0]],
    },
    "four-fluid-mix": {
      n: "four-fluid-mix", l: "Four Fluid Mix", pc: "mixing", cats: ["mixing"], t: 2.0,
      ap: 0, pe: 1, h: 0, v: 0, ut: [],
      in: [["fluid", "water", 20, 1], ["fluid", "acid", 10, 2], ["item", "iron-plate", 2]],
      out: [["fluid", "gas-a", 15, 1, 0, 1], ["fluid", "gas-b", 15, 1, 0, 2], ["item", "sludge-cake", 1, 1, 0]],
    },
  },
  technologies: {},
  raw_resources: ["item:iron-ore"],
  fuels: [{ n: "coal", l: "Coal", mj: 4, br: "ash", bl: "Ash", i: null }],
};
const saveState = {
  researched_techs: [],
  enabled_recipes: ["smelt-iron", "four-fluid-mix"],
  unlocked_machines: ["burner-furnace", "four-sided-mixer", "electric-mining-drill"],
  unlocked_logistics: ["transport-belt", "underground-belt", "splitter", "inserter", "long-handed-inserter", "pipe", "pipe-to-ground", "medium-electric-pole"],
};
const db = SolverCore.indexGameData(proto, saveState);

// Construct a composite solution containing:
// - 1 mining-drill node (MUST become tagged intake stub, NOT placed building!)
// - 1 burner-furnace strip (MUST get coal fuel intake + ash burnt-result output!)
// - 1 4-sided fluid mixer strip (MUST connect all 4 fluid ports with 0 fluid mixes!)
// - 1 recycled feedback edge (MUST emit priority splitter on bus!)
const syntheticSolution = {
  ok: true,
  mode: "input",
  nodes: [
    {
      id: "drill:iron-ore", kind: "recipe", title: "Mine Iron Ore",
      machine_name: "electric-mining-drill", machine_localized: "Electric mining drill",
      machine_count: 3, machine_count_ceil: 3, layer: 0,
      ingredients: [],
      products: [{ key: "item:iron-ore", kind: "item", name: "iron-ore", localized: "Iron ore", per_sec: 12 }],
    },
    {
      id: "recipe:smelt-iron", kind: "recipe", recipe_name: "smelt-iron", title: "Smelt iron",
      machine_name: "burner-furnace", machine_localized: "Burner furnace",
      machine_count: 4, machine_count_ceil: 4, burner_fuel_w: 720000, electric_power_w: 0, layer: 1,
      ingredients: [{ key: "item:iron-ore", kind: "item", name: "iron-ore", localized: "Iron ore", per_sec: 12 }],
      products: [{ key: "item:iron-plate", kind: "item", name: "iron-plate", localized: "Iron plate", per_sec: 12 }],
    },
    {
      id: "recipe:four-fluid-mix", kind: "recipe", recipe_name: "four-fluid-mix", title: "Four Fluid Mix",
      machine_name: "four-sided-mixer", machine_localized: "4-Sided Mixer",
      machine_count: 3, machine_count_ceil: 3, burner_fuel_w: 0, electric_power_w: 750000, layer: 2,
      ingredients: [
        { key: "fluid:water", kind: "fluid", name: "water", localized: "Water", per_sec: 30 },
        { key: "fluid:acid", kind: "fluid", name: "acid", localized: "Acid", per_sec: 15 },
        { key: "item:iron-plate", kind: "item", name: "iron-plate", localized: "Iron plate", per_sec: 12 },
      ],
      products: [
        { key: "fluid:gas-a", kind: "fluid", name: "gas-a", localized: "Gas A", per_sec: 22.5 },
        { key: "fluid:gas-b", kind: "fluid", name: "gas-b", localized: "Gas B", per_sec: 22.5 },
        { key: "item:sludge-cake", kind: "item", name: "sludge-cake", localized: "Sludge cake", per_sec: 6 },
      ],
    },
    { id: "reagent:fluid:water", kind: "reagent", item_key: "fluid:water", rate_per_sec: 30, layer: 0 },
    { id: "reagent:fluid:acid", kind: "reagent", item_key: "fluid:acid", rate_per_sec: 15, layer: 0 },
    { id: "out:item:sludge-cake", kind: "output", item_key: "item:sludge-cake", rate_per_sec: 6, layer: 3 },
    { id: "byproduct:fluid:gas-a", kind: "byproduct", item_key: "fluid:gas-a", rate_per_sec: 22.5, layer: 3 },
    { id: "byproduct:fluid:gas-b", kind: "byproduct", item_key: "fluid:gas-b", rate_per_sec: 22.5, layer: 3 },
  ],
  edges: [
    { src: "drill:iron-ore", dst: "recipe:smelt-iron", item_key: "item:iron-ore", rate_per_sec: 12, kind: "main" },
    { src: "recipe:smelt-iron", dst: "recipe:four-fluid-mix", item_key: "item:iron-plate", rate_per_sec: 12, kind: "recycled" },
    { src: "recipe:four-fluid-mix", dst: "out:item:sludge-cake", item_key: "item:sludge-cake", rate_per_sec: 6, kind: "main" },
  ],
};

const bp = BlueprintCompiler.compileBlueprint(db, syntheticSolution, { fuelName: "coal" });
assert.equal(bp.ok, true);
assert.equal(bp.verification.ok, true, "Verification failed: " + JSON.stringify(bp.verification.errors));
assert.equal(bp.verification.stats.overlaps, 0);
assert.equal(bp.verification.stats.fluidMixes, 0);
assert.equal(bp.verification.stats.badUndergrounds, 0);
assert.equal(bp.verification.stats.fluidPortsTotal, 12); // 3 mixers x 4 fluid ports each!
assert.equal(bp.verification.stats.unconnectedFluidPorts, 0);
assert.equal(bp.verification.stats.uncoveredElectric, 0);

// Drills must NOT be placed as machines; must appear as tagged intake stub!
assert.equal(bp.entities.some((e) => e.name === "electric-mining-drill"), false);
const drillStub = bp.ioStubs.find((s) => s.itemKey === "item:iron-ore" && s.kind === "input");
assert.ok(drillStub && drillStub.roleKind === "drill", "Expected tagged drill intake stub");

// Burner fuel (coal) & ash burnt-result must be present on bus & stubs!
assert.ok(bp.ioStubs.some((s) => s.itemKey === "item:coal" && s.kind === "input"), "Expected burner fuel intake stub");
assert.ok(bp.ioStubs.some((s) => s.itemKey === "item:ash" && s.kind === "output"), "Expected ash output stub");

// Recycled edge must emit a priority splitter!
assert.ok(bp.entities.some((e) => e.kind === "splitter" && e.splitterPriority), "Expected priority splitter for recycled item");

console.log("SYNTHETIC_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False, timeout=20)
    assert proc.returncode == 0, f"Synthetic blueprint compiler test failed:\n{proc.stderr}\n{proc.stdout}"
    assert "SYNTHETIC_OK" in proc.stdout


@pytest.mark.skipif(
    not GRANT_STORE.db_path.is_file(),
    reason="Set FACTORIO_EXPLORER_TEST_STORE to run real-save blueprint compiler tests",
)
def test_blueprint_compiler_grantpyshort_real_chains(tmp_path: Path) -> None:
    """Compile and structurally verify diverse real Pyanodons chains under 500 ms each."""
    payload = export_recipes_payloads(GRANT_STORE.db_path)
    payload_fp = tmp_path / "payload.json"
    payload_fp.write_text(
        json.dumps({"prototypes": payload.prototypes, "save_state": payload.save_state}),
        encoding="utf-8",
    )

    runner = tmp_path / "test_bp_grant.mjs"
    runner.write_text(
        _node_prelude()
        + f"""
const data = JSON.parse(fs.readFileSync({json.dumps(str(payload_fp))}, "utf8"));
const db = SolverCore.indexGameData(data.prototypes, data.save_state);

const cases = [
  {{ name: "iron-plate-15", cfg: {{ mode: "input", inputKey: "item:iron-ore", targetKey: "item:iron-plate", inputRate: 15, techSpec: {{ kind: "current" }} }} }},
  {{ name: "iron-plate-60", cfg: {{ mode: "input", inputKey: "item:iron-ore", targetKey: "item:iron-plate", inputRate: 60, techSpec: {{ kind: "current" }} }} }},
  {{ name: "electronic-circuit", cfg: {{ mode: "target", targetKey: "item:electronic-circuit", targetRate: 2, techSpec: {{ kind: "current" }} }} }},
  {{ name: "coal-syngas", cfg: {{ mode: "input", inputKey: "item:raw-coal", targetKey: "fluid:syngas", inputRate: 15, techSpec: {{ kind: "current" }} }} }},
  {{ name: "coal-coke", cfg: {{ mode: "input", inputKey: "item:raw-coal", targetKey: "item:coke", inputRate: 30, techSpec: {{ kind: "current" }} }} }},
  {{ name: "copper-plate", cfg: {{ mode: "input", inputKey: "item:copper-ore", targetKey: "item:copper-plate", inputRate: 30, techSpec: {{ kind: "current" }} }} }},
  {{ name: "stone-glass", cfg: {{ mode: "input", inputKey: "item:stone", targetKey: "item:glass", inputRate: 15, techSpec: {{ kind: "current" }} }} }},
  {{ name: "niobium-pipes", cfg: {{ mode: "input", inputKey: "item:iron-ore", targetKey: "item:iron-plate", inputRate: 30, techSpec: {{ kind: "current" }} }}, opts: {{ pipeTier: "niobium-pipe-to-ground" }} }},
  {{ name: "small-poles", cfg: {{ mode: "input", inputKey: "item:iron-ore", targetKey: "item:iron-plate", inputRate: 15, techSpec: {{ kind: "current" }} }}, opts: {{ poleTier: "small-electric-pole" }} }},
];

for (const tc of cases) {{
  const sol = SolverCore.solveChain(db, highs, tc.cfg);
  assert.ok(sol && sol.ok, tc.name + " solve failed");
  const bp = BlueprintCompiler.compileBlueprint(db, sol, tc.opts || {{}});
  assert.equal(bp.ok, true, tc.name + " compile failed");
  assert.equal(
    bp.verification.ok,
    true,
    tc.name + " verification failed: " + JSON.stringify(bp.verification.errors)
  );
  assert.ok(bp.elapsedMs < 500, tc.name + " too slow: " + bp.elapsedMs + "ms");
  assert.ok(bp.entities.length > 0 && bp.bom.length > 0, tc.name + " empty blueprint");
}}
console.log("GRANT_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False, timeout=30)
    assert proc.returncode == 0, f"GrantPyShort blueprint compiler test failed:\n{proc.stderr}\n{proc.stdout}"
    assert "GRANT_OK" in proc.stdout
