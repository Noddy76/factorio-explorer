"""Unit and integration tests for SE+K2 Flow Builder solver robustness (barrels, recycling,
transmutation, net catalytic flows, core fragments, dynamic science-pack milestones).
"""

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
HIGHS_JS = WEB_ROOT / "shared" / "vendor" / "highs.js"
HIGHS_WASM = WEB_ROOT / "shared" / "vendor" / "highs.wasm"

_SE_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_SE_STORE")
_DEFAULT_SE_STORE = Path.home() / ".cache" / "factorio-explorer" / "0031-multiplayer-home"
SE_STORE = Store(root=Path(_SE_STORE_ENV)) if _SE_STORE_ENV else Store(root=_DEFAULT_SE_STORE)

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def _node_prelude() -> str:
    return f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import {{ createRequire }} from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
vm.runInThisContext(fs.readFileSync({json.dumps(str(SOLVER_CORE_JS))}, "utf8"));

const highsFactory = require({json.dumps(str(HIGHS_JS))});
const highs = await highsFactory({{
  wasmBinary: fs.readFileSync({json.dumps(str(HIGHS_WASM))}),
  print: () => {{}},
  printErr: () => {{}},
}});
const SolverCore = globalThis.SolverCore;
assert.ok(SolverCore, "SolverCore should attach to globalThis");
"""


def test_se_k2_synthetic_exclusions_catalysts_and_core_fragments(tmp_path: Path) -> None:
    runner = tmp_path / "test_se_k2_synthetic.mjs"
    runner.write_text(
        _node_prelude()
        + r"""
const item = (k, n, l, extra = {}) => ({
  k, n, l, fv: null, fc: null, br: null, ss: k === "item" ? 50 : 0, i: null, h: 0, ...extra,
});

const proto = {
  schema_version: 2,
  mods_hash: "se-k2-synth",
  icons_base: "/assets/immutable/icons/test/",
  items: {
    "item:iron-ore": item("item", "iron-ore", "Iron ore"),
    "item:copper-ore": item("item", "copper-ore", "Copper ore"),
    "item:stone": item("item", "stone", "Stone"),
    "item:coal": item("item", "coal", "Coal", { fv: 4e6, fc: "chemical" }),
    "item:kr-coke": item("item", "kr-coke", "Coke", { fv: 6e6, fc: "chemical" }),
    "item:iron-plate": item("item", "iron-plate", "Iron plate"),
    "item:steel-plate": item("item", "steel-plate", "Steel plate"),
    "item:kr-enriched-iron": item("item", "kr-enriched-iron", "Enriched iron"),
    "fluid:se-molten-iron": item("fluid", "se-molten-iron", "Molten iron"),
    "item:se-steel-ingot": item("item", "se-steel-ingot", "Steel ingot"),
    "item:se-vulcanite-block": item("item", "se-vulcanite-block", "Vulcanite block"),
    "item:se-core-fragment-omni": item("item", "se-core-fragment-omni", "Core fragment"),
    "item:se-holmium-ore": item("item", "se-holmium-ore", "Holminite"),
    "item:se-holmium-ore-crushed": item("item", "se-holmium-ore-crushed", "Crushed holminite"),
    "item:se-holmium-chloride": item("item", "se-holmium-chloride", "Holmium chloride"),
    "item:se-holmium-ingot": item("item", "se-holmium-ingot", "Holmium ingot"),
    "item:se-cryonite-ion-exchange-beads": item("item", "se-cryonite-ion-exchange-beads", "Cryonite ion exchange beads"),
    "fluid:dirty-water-ho": item("fluid", "dirty-water-ho", "Holmium dirty water"),
    "fluid:crude-oil": item("fluid", "crude-oil", "Crude oil"),
    "fluid:heavy-oil": item("fluid", "heavy-oil", "Heavy oil"),
    "fluid:light-oil": item("fluid", "light-oil", "Light oil"),
    "fluid:petroleum-gas": item("fluid", "petroleum-gas", "Petroleum gas"),
    "fluid:steam": item("fluid", "steam", "Steam"),
    "fluid:water": item("fluid", "water", "Water"),
    "item:solid-fuel": item("item", "solid-fuel", "Solid fuel", { fv: 12e6, fc: "chemical" }),
    "item:barrel": item("item", "barrel", "Barrel"),
    "item:water-barrel": item("item", "water-barrel", "Water barrel"),
    "item:radar": item("item", "radar", "Radar"),
    "item:burner-inserter": item("item", "burner-inserter", "Burner inserter"),
    "item:se-scrap": item("item", "se-scrap", "Scrap"),
    "item:landfill": item("item", "landfill", "Landfill"),
    "item:se-delivery-cannon-capsule": item("item", "se-delivery-cannon-capsule", "Delivery cannon capsule"),
    "item:se-delivery-cannon-package-iron-ore": item("item", "se-delivery-cannon-package-iron-ore", "Iron ore package"),
    "fluid:kr-matter": item("fluid", "kr-matter", "Matter"),
    "item:se-kr-charged-basic-stabilizer": item("item", "se-kr-charged-basic-stabilizer", "Charged basic stabilizer"),
    "item:se-kr-basic-stabilizer": item("item", "se-kr-basic-stabilizer", "Basic stabilizer"),
    "fluid:se-particle-stream": item("fluid", "se-particle-stream", "Particle stream"),
    "item:kr-basic-tech-card": item("item", "kr-basic-tech-card", "Basic tech card"),
    "item:automation-science-pack": item("item", "automation-science-pack", "Automation science pack"),
    "item:se-rocket-science-pack": item("item", "se-rocket-science-pack", "Rocket science pack"),
    "item:se-material-science-pack-1": item("item", "se-material-science-pack-1", "Material science pack 1"),
  },
  machines: {
    "assembler-1": {
      n: "assembler-1", et: "assembling-machine", l: "Assembler 1", pi: "assembler-1",
      sp: 1.0, eu: 100000, dr: 3000, es: "electric", fc: [], ef: 1.0, ms: 2, ae: null, bp: 0.0, ut: [],
      cats: [
        "crafting", "crafting-with-fluid", "smelting", "chemistry", "oil-processing",
        "core-fragment-processing", "hard-recycling", "kr-crushing", "delivery-cannon",
        "basic-matter-conversion", "basic-matter-deconversion", "space-materialisation",
      ],
      i: null,
    },
  },
  recipes: {
    // Iron -> Enriched Iron -> Molten Iron -> Steel Ingot -> Steel Plate
    "kr-enriched-iron": {
      n: "kr-enriched-iron", l: "Enriched iron", pc: "chemistry", sg: "raw-material", cats: ["chemistry"],
      t: 3, ap: 1, mp: 3, mpr: "kr-enriched-iron", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-ore", 9], ["fluid", "water", 10]],
      out: [["item", "kr-enriched-iron", 6, 1, 0]],
    },
    "se-molten-iron": {
      n: "se-molten-iron", l: "Molten iron", pc: "smelting", sg: "iron", cats: ["smelting"],
      t: 3, ap: 1, mp: 3, mpr: "se-molten-iron", pe: 1, h: 0, v: 0, vt: null, ut: ["se-pyroflux-smelting"], i: null,
      in: [["item", "kr-enriched-iron", 12]],
      out: [["fluid", "se-molten-iron", 900, 1, 0]],
    },
    "se-steel-ingot": {
      n: "se-steel-ingot", l: "Steel ingot", pc: "smelting", sg: "steel", cats: ["smelting"],
      t: 2, ap: 1, mp: 3, mpr: "se-steel-ingot", pe: 1, h: 0, v: 0, vt: null, ut: ["se-pyroflux-smelting"], i: null,
      in: [["fluid", "se-molten-iron", 375], ["item", "kr-coke", 3]],
      out: [["item", "se-steel-ingot", 1, 1, 0]],
    },
    "se-steel-ingot-to-plate": {
      n: "se-steel-ingot-to-plate", l: "Steel plate from ingot", pc: "crafting", sg: "steel", cats: ["crafting"],
      t: 1, ap: 0, mp: 0, mpr: "steel-plate", pe: 1, h: 0, v: 0, vt: null, ut: ["se-pyroflux-smelting"], i: null,
      in: [["item", "se-steel-ingot", 1]],
      out: [["item", "steel-plate", 10, 1, 0]],
    },
    "iron-plate": {
      n: "iron-plate", l: "Iron plate", pc: "smelting", sg: "raw-material", cats: ["smelting"],
      t: 3.2, ap: 1, mp: 3, mpr: "iron-plate", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-ore", 2]],
      out: [["item", "iron-plate", 1, 1, 0]],
    },
    "steel-plate": {
      n: "steel-plate", l: "Steel plate", pc: "smelting", sg: "raw-material", cats: ["smelting"],
      t: 16, ap: 1, mp: 3, mpr: "steel-plate", pe: 1, h: 0, v: 0, vt: null, ut: ["steel-processing"], i: null,
      in: [["item", "iron-plate", 10], ["item", "kr-coke", 2]],
      out: [["item", "steel-plate", 5, 1, 0]],
    },
    // Core fragment multi-output processing
    "se-core-fragment-omni": {
      n: "se-core-fragment-omni", l: "Core fragment processing", pc: "core-fragment-processing", sg: "core-fragment",
      cats: ["core-fragment-processing"], t: 2, ap: 0, mp: 0, mpr: null, pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "se-core-fragment-omni", 20]],
      out: [
        ["item", "iron-ore", 8, 1, 0],
        ["item", "copper-ore", 6, 1, 0],
        ["item", "stone", 4, 1, 0],
        ["item", "coal", 4, 1, 0],
        ["fluid", "crude-oil", 20, 1, 0],
        ["fluid", "water", 10, 1, 0],
      ],
    },
    // Partial-return catalyst chain (Holmium-style): in 1 bead -> out 0.5 bead
    "se-holmium-ore-crushed": {
      n: "se-holmium-ore-crushed", l: "Crushed holminite", pc: "crafting", sg: "holmium", cats: ["crafting"],
      t: 1, ap: 0, mp: 0, mpr: "se-holmium-ore-crushed", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "se-holmium-ore", 2]],
      out: [["item", "se-holmium-ore-crushed", 1, 1, 0], ["item", "stone", 0.25, 1, 0]],
    },
    "se-holmium-chloride": {
      n: "se-holmium-chloride", l: "Holmium chloride", pc: "chemistry", sg: "holmium", cats: ["chemistry"],
      t: 2, ap: 0, mp: 0, mpr: "se-holmium-chloride", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "se-holmium-ore-crushed", 1], ["item", "se-cryonite-ion-exchange-beads", 1]],
      out: [
        ["item", "se-holmium-chloride", 0.25, 1, 0],
        ["item", "se-holmium-ore-crushed", 0.5, 1, 0],
        ["item", "se-cryonite-ion-exchange-beads", 0.5, 1, 0],
        ["fluid", "dirty-water-ho", 3, 1, 0],
      ],
    },
    "se-holmium-ingot": {
      n: "se-holmium-ingot", l: "Holmium ingot", pc: "smelting", sg: "holmium", cats: ["smelting"],
      t: 2, ap: 0, mp: 0, mpr: "se-holmium-ingot", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "se-holmium-chloride", 2]],
      out: [["item", "se-holmium-ingot", 1, 1, 0]],
    },
    // Self-priming net producer (coal-liquefaction: in 25 heavy-oil -> out 85 heavy-oil)
    "advanced-oil-processing": {
      n: "advanced-oil-processing", l: "Advanced oil processing", pc: "oil-processing", sg: "oil", cats: ["oil-processing"],
      t: 5, ap: 0, mp: 0, mpr: null, pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["fluid", "crude-oil", 100], ["fluid", "water", 50]],
      out: [["fluid", "heavy-oil", 25, 1, 0], ["fluid", "light-oil", 45, 1, 0], ["fluid", "petroleum-gas", 55, 1, 0]],
    },
    "coal-liquefaction": {
      n: "coal-liquefaction", l: "Coal liquefaction", pc: "oil-processing", sg: "oil", cats: ["oil-processing"],
      t: 5, ap: 0, mp: 0, mpr: null, pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "coal", 10], ["fluid", "heavy-oil", 25], ["fluid", "steam", 50]],
      out: [["fluid", "heavy-oil", 85, 1, 0], ["fluid", "light-oil", 20, 1, 0], ["fluid", "petroleum-gas", 10, 1, 0]],
    },
    "solid-fuel-from-heavy-oil": {
      n: "solid-fuel-from-heavy-oil", l: "Solid fuel from heavy oil", pc: "chemistry", sg: "oil", cats: ["chemistry"],
      t: 2, ap: 0, mp: 0, mpr: "solid-fuel", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["fluid", "heavy-oil", 20]],
      out: [["item", "solid-fuel", 1, 1, 0]],
    },
    // Trap recipes that must be excluded by default:
    // 1. Barreling / Unbarreling
    "fill-water-barrel": {
      n: "fill-water-barrel", l: "Fill water barrel", pc: "crafting-with-fluid", sg: "fill-barrel", cats: ["crafting-with-fluid"],
      t: 0.2, ap: 0, mp: 0, mpr: "water-barrel", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["fluid", "water", 50], ["item", "barrel", 1]],
      out: [["item", "water-barrel", 1, 1, 0]],
    },
    "empty-water-barrel": {
      n: "empty-water-barrel", l: "Empty water barrel", pc: "crafting-with-fluid", sg: "empty-barrel", cats: ["crafting-with-fluid"],
      t: 0.2, ap: 0, mp: 0, mpr: "water", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "water-barrel", 1]],
      out: [["fluid", "water", 50, 1, 0], ["item", "barrel", 1, 1, 0]],
    },
    // 2. Salvage / Recycling / Crushing / Landfill disposal
    "se-recycle-radar": {
      n: "se-recycle-radar", l: "Recycle radar", pc: "hard-recycling", sg: "recycling", cats: ["hard-recycling"],
      t: 2, ap: 0, mp: 0, mpr: null, pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "radar", 1]],
      out: [["item", "iron-plate", 2, 1, 0]],
    },
    "kr-crush-burner-inserter": {
      n: "kr-crush-burner-inserter", l: "Crush burner inserter", pc: "kr-crushing", sg: "recycling", cats: ["kr-crushing"],
      t: 1, ap: 0, mp: 0, mpr: null, pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "burner-inserter", 1]],
      out: [["item", "iron-plate", 1, 1, 0]],
    },
    "se-scrap-hard-recycling": {
      n: "se-scrap-hard-recycling", l: "Scrap recycling", pc: "hard-recycling", sg: "recycling", cats: ["hard-recycling"],
      t: 1, ap: 0, mp: 0, mpr: null, pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "se-scrap", 4]],
      out: [["item", "iron-ore", 2, 1, 0], ["item", "stone", 1, 1, 0]],
    },
    "landfill-iron-ore": {
      n: "landfill-iron-ore", l: "Landfill from iron ore", pc: "hard-recycling", sg: "landfill", cats: ["hard-recycling"],
      t: 1, ap: 0, mp: 0, mpr: "landfill", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-ore", 50]],
      out: [["item", "landfill", 1, 1, 0]],
    },
    // 3. Delivery cannon packaging
    "se-delivery-cannon-pack-iron-ore": {
      n: "se-delivery-cannon-pack-iron-ore", l: "Pack iron ore", pc: "delivery-cannon", sg: "iron", cats: ["delivery-cannon"],
      t: 1, ap: 0, mp: 0, mpr: "se-delivery-cannon-package-iron-ore", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-ore", 20], ["item", "se-delivery-cannon-capsule", 1]],
      out: [["item", "se-delivery-cannon-package-iron-ore", 1, 1, 0]],
    },
    // 4. K2 Matter transmutation vs SE Particle Stream materialisation
    "kr-iron-ore-to-matter": {
      n: "kr-iron-ore-to-matter", l: "Iron ore to matter", pc: "basic-matter-conversion", sg: "basic-matter-conversion",
      cats: ["basic-matter-conversion"], t: 1, ap: 0, mp: 0, mpr: "kr-matter", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["item", "iron-ore", 10]],
      out: [["fluid", "kr-matter", 5, 1, 0]],
    },
    "kr-matter-to-iron-ore": {
      n: "kr-matter-to-iron-ore", l: "Matter to iron ore", pc: "basic-matter-deconversion", sg: "basic-matter-deconversion",
      cats: ["basic-matter-deconversion"], t: 1, ap: 0, mp: 0, mpr: "iron-ore", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["fluid", "kr-matter", 10], ["item", "se-kr-charged-basic-stabilizer", 1]],
      out: [["item", "iron-ore", 10, 1, 0], ["item", "se-kr-charged-basic-stabilizer", 0.2, 1, 0], ["item", "se-kr-basic-stabilizer", 0.8, 1, 0]],
    },
    "se-matter-fusion-iron": {
      n: "se-matter-fusion-iron", l: "Matter fusion iron", pc: "space-materialisation", sg: "materialisation",
      cats: ["space-materialisation"], t: 2, ap: 0, mp: 0, mpr: "iron-ore", pe: 1, h: 0, v: 0, vt: null, ut: [], i: null,
      in: [["fluid", "se-particle-stream", 500]],
      out: [["item", "iron-ore", 10, 1, 0]],
    },
  },
  technologies: {
    "steel-processing": {
      n: "steel-processing", l: "Steel processing", pre: [], uc: 50, tr: 0,
      ing: [["kr-basic-tech-card", 1], ["automation-science-pack", 1]],
      ur: ["steel-plate"],
    },
    "se-rocket-science": {
      n: "se-rocket-science", l: "Rocket science", pre: ["steel-processing"], uc: 100, tr: 0,
      ing: [["automation-science-pack", 1], ["se-rocket-science-pack", 1]],
      ur: [],
    },
    "se-pyroflux-smelting": {
      n: "se-pyroflux-smelting", l: "Pyroflux smelting", pre: ["se-rocket-science"], uc: 200, tr: 0,
      ing: [["automation-science-pack", 1], ["se-rocket-science-pack", 1], ["se-material-science-pack-1", 1]],
      ur: ["se-molten-iron", "se-steel-ingot", "se-steel-ingot-to-plate"],
    },
  },
  modules: [],
  beacons: [],
  raw_resources: ["item:iron-ore", "item:copper-ore", "item:stone", "item:coal", "fluid:crude-oil", "item:se-holmium-ore", "item:se-core-fragment-omni"],
  fuels: [{ n: "coal", l: "Coal", fv: 4e6, fc: "chemical", br: null, i: null }],
};

const saveState = {
  save: { current_research: null, research_progress: 0 },
  researched_techs: ["steel-processing", "se-rocket-science", "se-pyroflux-smelting"],
  enabled_recipes: Object.keys(proto.recipes),
  unlocked_machines: ["assembler-1"],
};

const db = SolverCore.indexGameData(proto, saveState);

// 1. Dynamic science pack order derived from tech DAG
assert.ok(db.sciencePackOrder.includes("kr-basic-tech-card"));
assert.ok(db.sciencePackOrder.includes("se-rocket-science-pack"));
assert.ok(db.sciencePackOrder.includes("se-material-science-pack-1"));
assert.ok(db.sciencePackRank.get("se-rocket-science-pack") < db.sciencePackRank.get("se-material-science-pack-1"));

// 2. Iron ore -> Steel plate solves with positive yield and edge to target, without touching matter/recycling
const ironSteel = SolverCore.solveChain(db, highs, {
  mode: "input",
  inputKey: "item:iron-ore",
  targetKey: "item:steel-plate",
  inputRate: 100,
  techSpec: { kind: "all" },
});
assert.equal(ironSteel.ok, true, ironSteel.error);
assert.ok(ironSteel.target.rate_per_sec > 10);
assert.ok(ironSteel.metrics.max_balance_error < 1e-7);
const targetNode = ironSteel.nodes.find((n) => n.kind === "output");
assert.ok(targetNode && ironSteel.edges.some((e) => e.dst === targetNode.id && e.rate_per_sec > 10));
assert.ok(!ironSteel.nodes.some((n) => n.recipe_name === "se-recycle-radar" || n.recipe_name === "kr-crush-burner-inserter"));

// 3. Multi-output core fragment -> Steel plate solves cleanly without LP infeasibility
const coreSteel = SolverCore.solveChain(db, highs, {
  mode: "input",
  inputKey: "item:se-core-fragment-omni",
  targetKey: "item:steel-plate",
  inputRate: 100,
  techSpec: { kind: "all" },
});
assert.equal(coreSteel.ok, true, coreSteel.error);
assert.ok(coreSteel.target.rate_per_sec > 1);
assert.ok(coreSteel.metrics.max_balance_error < 1e-7);

// 4. Partial-return catalyst (Holmium + Cryonite ion-exchange beads) is treated as a net reagent (not blocking solve!)
const holmium = SolverCore.solveChain(db, highs, {
  mode: "input",
  inputKey: "item:se-holmium-ore",
  targetKey: "item:se-holmium-ingot",
  inputRate: 100,
  techSpec: { kind: "all" },
});
assert.equal(holmium.ok, true, holmium.error);
assert.ok(holmium.target.rate_per_sec > 10, `Expected holmium yield > 10, got ${holmium.target.rate_per_sec}`);
assert.ok(holmium.reagents.some((r) => r.key === "item:se-cryonite-ion-exchange-beads"));

// 5. Self-priming net producer (coal-liquefaction) must NOT enter crude-oil -> solid-fuel as an unbounded bypass
const oilSolid = SolverCore.solveChain(db, highs, {
  mode: "input",
  inputKey: "fluid:crude-oil",
  targetKey: "item:solid-fuel",
  inputRate: 100,
  techSpec: { kind: "all" },
});
assert.equal(oilSolid.ok, true, oilSolid.error);
assert.ok(oilSolid.target.rate_per_sec > 0);
assert.ok(!oilSolid.nodes.some((n) => n.recipe_name === "coal-liquefaction"));

// 6. Target-first excludes barrels, salvage/recycling, and transmutation by default
const tIron = SolverCore.solveChain(db, highs, {
  mode: "target",
  targetKey: "item:iron-plate",
  targetRate: 10,
  techSpec: { kind: "all" },
});
assert.equal(tIron.ok, true);
assert.ok(tIron.nodes.some((n) => n.recipe_name === "iron-plate"));
assert.ok(!tIron.nodes.some((n) => n.recipe_name === "se-recycle-radar" || n.recipe_name === "kr-crush-burner-inserter"));

// 7. Explicit barrel, scrap, landfill, K2 matter, and SE particle-stream flows DO work when explicitly selected
const fillBarrel = SolverCore.solveChain(db, highs, {
  mode: "target", targetKey: "item:water-barrel", targetRate: 5, techSpec: { kind: "all" },
});
assert.equal(fillBarrel.ok, true);
assert.ok(fillBarrel.nodes.some((n) => n.recipe_name === "fill-water-barrel"));

const scrapIron = SolverCore.solveChain(db, highs, {
  mode: "input", inputKey: "item:se-scrap", targetKey: "item:iron-ore", inputRate: 40, techSpec: { kind: "all" },
});
assert.equal(scrapIron.ok, true);
assert.ok(Math.abs(scrapIron.target.rate_per_sec - 20) < 1e-6);

const matterIron = SolverCore.solveChain(db, highs, {
  mode: "input", inputKey: "fluid:kr-matter", targetKey: "item:iron-ore", inputRate: 100, techSpec: { kind: "all" },
});
assert.equal(matterIron.ok, true);
assert.ok(Math.abs(matterIron.target.rate_per_sec - 100) < 1e-6);
assert.ok(!matterIron.nodes.some((n) => n.recipe_name === "se-matter-fusion-iron"));

const streamIron = SolverCore.solveChain(db, highs, {
  mode: "input", inputKey: "fluid:se-particle-stream", targetKey: "item:iron-ore", inputRate: 500, techSpec: { kind: "all" },
});
assert.equal(streamIron.ok, true);
assert.ok(Math.abs(streamIron.target.rate_per_sec - 10) < 1e-6);
assert.ok(!streamIron.nodes.some((n) => n.recipe_name === "kr-matter-to-iron-ore"));

// 8. Early-game milestone discovery surfaces SE+K2 science packs dynamically
const earlyDb = SolverCore.indexGameData(proto, { ...saveState, researched_techs: [], enabled_recipes: [] });
const ms = SolverCore.discoverMilestones(earlyDb, "item:iron-ore", "item:steel-plate").milestones.map((m) => m.label);
assert.ok(ms.includes("+Material 1 Sci") || ms.includes("+Automation Sci"), `Unexpected milestones: ${ms}`);

console.log("SE_K2_SYNTHETIC_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"SE+K2 synthetic solver test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "SE_K2_SYNTHETIC_OK" in proc.stdout


@pytest.mark.skipif(
    not SE_STORE.db_path.is_file(),
    reason="SE+K2 real save store not present locally",
)
def test_se_k2_real_save_regression(tmp_path: Path) -> None:
    payload = export_recipes_payloads(SE_STORE.db_path, icons_dir_override=SE_STORE.icons_dir)
    # Verify subgroup export and chemical fuel coverage
    assert payload.prototypes["recipes"]["water-barrel"]["sg"] == "fill-barrel"
    assert payload.prototypes["recipes"]["empty-water-barrel"]["sg"] == "empty-barrel"
    fuel_names = {f["n"] for f in payload.prototypes["fuels"]}
    assert {"coal", "kr-coke", "solid-fuel", "se-vulcanite-block"} <= fuel_names

    proto_path = tmp_path / "prototypes.json"
    state_path = tmp_path / "save_state.json"
    proto_path.write_text(json.dumps(payload.prototypes), encoding="utf-8")
    state_path.write_text(json.dumps(payload.save_state), encoding="utf-8")

    runner = tmp_path / "test_se_k2_real.mjs"
    runner.write_text(
        _node_prelude()
        + f"""
const proto = JSON.parse(fs.readFileSync({json.dumps(str(proto_path))}, "utf8"));
const saveState = JSON.parse(fs.readFileSync({json.dumps(str(state_path))}, "utf8"));
const db = SolverCore.indexGameData(proto, saveState);

const mustSolvePairs = [
  ["item:iron-ore", "item:steel-plate"],
  ["item:iron-ore", "item:iron-plate"],
  ["item:copper-ore", "item:copper-plate"],
  ["item:stone", "item:kr-sand"],
  ["item:stone", "item:kr-glass"],
  ["item:coal", "item:kr-coke"],
  ["item:coal", "item:plastic-bar"],
  ["fluid:crude-oil", "item:solid-fuel"],
  ["fluid:crude-oil", "item:rocket-fuel"],
  ["item:se-beryllium-ore", "item:se-beryllium-plate"],
  ["item:se-holmium-ore", "item:se-holmium-plate"],
  ["item:se-iridium-ore", "item:se-iridium-plate"],
  ["item:se-vitamelange", "item:se-vitamelange-spice"],
  ["item:se-naquium-ore", "item:se-naquium-plate"],
  ["item:se-core-fragment-omni", "item:iron-plate"],
  ["item:se-core-fragment-omni", "item:steel-plate"],
  ["item:se-core-fragment-omni", "item:se-vulcanite-block"],
  ["item:se-core-fragment-iron-ore", "item:steel-plate"],
  ["item:se-core-fragment-se-holmium-ore", "item:se-holmium-plate"],
  ["item:se-core-fragment-se-iridium-ore", "item:se-iridium-plate"],
  ["fluid:kr-matter", "item:iron-ore"],
  ["fluid:se-particle-stream", "item:iron-ore"],
];

for (const [inp, tgt] of mustSolvePairs) {{
  for (const kind of ["current", "all"]) {{
    const sol = SolverCore.solveChain(db, highs, {{
      mode: "input",
      inputKey: inp,
      targetKey: tgt,
      inputRate: 100,
      techSpec: {{ kind }},
    }});
    assert.equal(sol.ok, true, `${{kind}} ${{inp}} -> ${{tgt}} failed: ${{sol.error}}`);
    assert.ok(sol.target.rate_per_sec > 1e-6, `${{kind}} ${{inp}} -> ${{tgt}} zero yield`);
    assert.ok(sol.metrics.max_balance_error < 1e-6, `${{kind}} ${{inp}} -> ${{tgt}} balance err ${{sol.metrics.max_balance_error}}`);
    const outNode = sol.nodes.find((n) => n.kind === "output");
    assert.ok(
      outNode && sol.edges.some((e) => e.dst === outNode.id && e.rate_per_sec > 1e-6),
      `${{kind}} ${{inp}} -> ${{tgt}} missing edge to target`,
    );
  }}
}}

// Target-first sanity: common targets must never pick barrel/recycling/matter traps
for (const tgt of ["item:steel-plate", "item:iron-plate", "item:copper-plate", "item:coal", "item:se-beryllium-plate"]) {{
  const sol = SolverCore.solveChain(db, highs, {{
    mode: "target",
    targetKey: tgt,
    targetRate: 10,
    techSpec: {{ kind: "all" }},
  }});
  assert.equal(sol.ok, true, `Target ${{tgt}} failed: ${{sol.error}}`);
  for (const n of sol.nodes) {{
    if (n.kind !== "recipe") continue;
    const sg = db.recipes.get(n.recipe_name)?.sg || "";
    assert.notEqual(sg, "fill-barrel");
    assert.notEqual(sg, "empty-barrel");
    assert.notEqual(sg, "recycling");
    assert.ok(!sg.includes("matter-deconversion") && sg !== "materialisation");
  }}
}}

console.log("SE_K2_REAL_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"SE+K2 real save test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "SE_K2_REAL_OK" in proc.stdout
