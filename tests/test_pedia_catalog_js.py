"""Unit and GrantPyShort integration tests for Factoriopedia catalog.js via Node.js ESM."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from factorio_explorer.pedia import export_pedia_payloads

REPO_ROOT = Path(__file__).resolve().parents[1]
CATALOG_JS = REPO_ROOT / "src" / "factorio_explorer" / "web" / "pedia" / "catalog.js"
_TEST_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_TEST_STORE")
GRANT_DB = (Path(_TEST_STORE_ENV) / "game_data.sqlite") if _TEST_STORE_ENV else Path("/nonexistent/game_data.sqlite")

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def test_pedia_catalog_js_synthetic(tmp_path: Path) -> None:
    runner = tmp_path / "test_pedia_synthetic.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ createPediaCatalog }} from {json.dumps(CATALOG_JS.as_uri())};

const proto = {{
  icons_base: "/assets/immutable/icons/test/",
  item_groups: [
    {{ n: "logistics", l: "Logistics", o: "a", i: "item-group/logistics.webp" }},
    {{ n: "production", l: "Production", o: "b", i: "item-group/production.webp" }},
    {{ n: "intermediate-products", l: "Intermediate products", o: "c", i: "item-group/intermediate-products.webp" }},
  ],
  item_subgroups: {{
    "raw-resource": {{ n: "raw-resource", g: "intermediate-products", o: "a", r: 0 }},
    "raw-material": {{ n: "raw-material", g: "intermediate-products", o: "b", r: 1 }},
    "empty-barrel": {{ n: "empty-barrel", g: "intermediate-products", o: "z", r: 9 }},
    "production-machine": {{ n: "production-machine", g: "production", o: "a", r: 2 }},
  }},
  items: {{
    "item:iron-ore": {{ k: "item", n: "iron-ore", st: "item", l: "Iron ore", sg: "raw-resource", o: "a", ss: 50, h: 0, i: "item/iron-ore.webp" }},
    "item:wood": {{ k: "item", n: "wood", st: "item", l: "Wood", sg: "raw-resource", o: "aa", ss: 100, fv: 2e6, fc: "biomass", fcs: ["biomass"], h: 0, i: "item/wood.webp" }},
    "item:coal": {{ k: "item", n: "coal", st: "item", l: "Coal", sg: "raw-resource", o: "b", ss: 50, fv: 4e6, fc: "chemical", fcs: ["chemical"], br: "ash", h: 0, i: "item/coal.webp" }},
    "item:ash": {{ k: "item", n: "ash", st: "item", l: "Ash", sg: "raw-material", o: "c", ss: 200, h: 0, i: "item/ash.webp" }},
    "item:iron-plate": {{ k: "item", n: "iron-plate", st: "item", l: "Iron plate", sg: "raw-material", o: "a", ss: 100, h: 0, i: "item/iron-plate.webp" }},
    "item:steel-plate": {{ k: "item", n: "steel-plate", st: "item", l: "Steel plate", sg: "raw-material", o: "b", ss: 100, h: 0, i: "item/steel-plate.webp" }},
    "item:barrel": {{ k: "item", n: "barrel", st: "item", l: "Empty barrel", sg: "raw-material", o: "d", ss: 10, h: 0, i: "item/barrel.webp" }},
    "item:sodium-hydroxide": {{ k: "item", n: "sodium-hydroxide", st: "item", l: "Sodium hydroxide", sg: "raw-material", o: "e", ss: 100, h: 0, i: "item/naoh.webp" }},
    "item:limestone": {{ k: "item", n: "limestone", st: "item", l: "Limestone", sg: "raw-material", o: "f", ss: 100, h: 0, i: "item/limestone.webp" }},
    "fluid:chlorine": {{ k: "fluid", n: "chlorine", st: "fluid", l: "Chlorine", sg: "raw-material", o: "g", h: 0, i: "fluid/chlorine.webp" }},
    "fluid:hydrogen": {{ k: "fluid", n: "hydrogen", st: "fluid", l: "Hydrogen", sg: "raw-material", o: "h", h: 0, i: "fluid/hydrogen.webp" }},
    "item:stone-furnace": {{ k: "item", n: "stone-furnace", st: "item", l: "Stone furnace", sg: "production-machine", o: "a", ss: 50, pr: "stone-furnace", h: 0, i: "item/stone-furnace.webp" }},
    "item:electric-furnace": {{ k: "item", n: "electric-furnace", st: "item", l: "Electric furnace", sg: "production-machine", o: "b", ss: 50, pr: "electric-furnace", h: 0, i: "item/electric-furnace.webp" }},
  }},
  recipes: {{
    "iron-plate": {{
      n: "iron-plate", l: "Iron plate", pc: "smelting", cats: ["smelting"], t: 3.2,
      mpr: "iron-plate", sg: "raw-material", o: "a", ap: 1, aq: 1, hpc: 1, pe: 1, h: 0, v: 0, vt: null, ut: [],
      in: [{{ k: "item", n: "iron-ore", a: 1 }}],
      out: [{{ k: "item", n: "iron-plate", a: 1, p: 1, e: 1 }}],
      i: "recipe/iron-plate.webp",
    }},
    "steel-plate": {{
      n: "steel-plate", l: "Steel plate", pc: "smelting", cats: ["smelting"], t: 16.0,
      mpr: "steel-plate", sg: "raw-material", o: "b", ap: 1, aq: 1, hpc: 1, pe: 0, h: 0, v: 0, vt: null, ut: ["steel-processing"],
      in: [{{ k: "item", n: "iron-plate", a: 5 }}],
      out: [{{ k: "item", n: "steel-plate", a: 1, p: 1, e: 1 }}],
      i: "recipe/steel-plate.webp",
    }},
    "alt-iron-smelting": {{
      n: "alt-iron-smelting", l: "Molten iron casting", pc: "smelting", cats: ["smelting"], t: 4.0,
      mpr: "iron-plate", sg: "raw-material", o: "aa", ap: 1, aq: 1, hpc: 1, pe: 1, h: 0, v: 0, vt: null, ut: [],
      in: [{{ k: "item", n: "iron-ore", a: 2 }}],
      out: [{{ k: "item", n: "iron-plate", a: 3, p: 1, e: 3 }}, {{ k: "item", n: "ash", a: 1, p: 1, e: 1 }}],
      i: "recipe/alt-iron.webp",
    }},
    "py-sodium-hydroxide": {{
      n: "py-sodium-hydroxide", l: "Sodium hydroxide", pc: "chemistry", cats: ["chemistry"], t: 2.0,
      mpr: null, sg: "raw-material", o: "e", ap: 1, aq: 1, hpc: 1, pe: 1, h: 0, v: 0, vt: null, ut: [],
      in: [{{ k: "item", n: "coal", a: 1 }}],
      out: [{{ k: "item", n: "sodium-hydroxide", a: 2, p: 1, e: 2 }}, {{ k: "item", n: "limestone", a: 1, p: 1, e: 1 }}],
      i: "recipe/naoh.webp",
    }},
    "salt-water-electrolysis": {{
      n: "salt-water-electrolysis", l: "Salt water electrolysis", pc: "chemistry", cats: ["chemistry"], t: 2.0,
      mpr: null, sg: "raw-material", o: "g", ap: 1, aq: 1, hpc: 1, pe: 1, h: 0, v: 0, vt: null, ut: [],
      in: [{{ k: "item", n: "coal", a: 1 }}],
      out: [{{ k: "fluid", n: "chlorine", a: 20, p: 1, e: 20 }}, {{ k: "fluid", n: "hydrogen", a: 20, p: 1, e: 20 }}],
      i: "recipe/electrolysis.webp",
    }},
    "empty-chlorine-barrel": {{
      n: "empty-chlorine-barrel", l: "Empty Chlorine barrel", pc: "crafting-with-fluid", cats: ["crafting-with-fluid"], t: 0.2,
      mpr: null, sg: "empty-barrel", o: "z", ap: 0, aq: 0, hpc: 0, pe: 1, h: 0, v: 0, vt: null, ut: [],
      in: [{{ k: "item", n: "barrel", a: 1 }}],
      out: [{{ k: "fluid", n: "chlorine", a: 50, p: 1, e: 50 }}, {{ k: "item", n: "barrel", a: 1, p: 1, e: 1 }}],
      i: "recipe/empty-chlorine-barrel.webp",
    }},
    "incinerate-iron": {{
      n: "incinerate-iron", l: "Incinerate Iron plate", pc: "py-incineration", cats: ["py-incineration"], t: 1.0,
      mpr: null, sg: "raw-material", o: "z", ap: 0, aq: 0, hpc: 1, pe: 1, h: 0, v: 1, vt: "incineration", ut: [],
      in: [{{ k: "item", n: "iron-plate", a: 10 }}],
      out: [],
      i: "recipe/incinerate-iron.webp",
    }},
  }},
  machines: {{
    "stone-furnace": {{
      n: "stone-furnace", et: "furnace", l: "Stone furnace", pi: "stone-furnace", sg: "production-machine", o: "a",
      sp: 1.0, eu: 90000, dr: 0, es: "burner", fc: ["chemical", "biomass"], ef: 1.0, ms: 0, ae: null, bp: 0,
      cats: ["smelting"], ut: [], h: 0, i: "entity/stone-furnace.webp",
    }},
    "electric-furnace": {{
      n: "electric-furnace", et: "furnace", l: "Electric furnace", pi: "electric-furnace", sg: "production-machine", o: "b",
      sp: 2.0, eu: 180000, dr: 6000, es: "electric", fc: [], ef: 1.0, ms: 2, ae: ["speed", "productivity"], bp: 0,
      cats: ["smelting"], ut: ["advanced-material-processing-2"], h: 0, i: "entity/electric-furnace.webp",
    }},
    "burner-mining-drill": {{
      n: "burner-mining-drill", et: "mining-drill", l: "Burner mining drill", pi: null, sg: "production-machine", o: "c",
      sp: 0.25, msp: 0.25, eu: 150000, dr: 0, es: "burner", fc: ["chemical", "biomass"], ef: 0.5, ms: 0, ae: null, bp: 0,
      cats: ["basic-solid"], ut: [], h: 0, i: "entity/burner-mining-drill.webp",
    }},
  }},
  resources: {{
    "iron-ore": {{
      n: "iron-ore", l: "Iron ore", cat: "basic-solid", mt: 1.0, rf: null, fa: null, inf: 0,
      out: [{{ k: "item", n: "iron-ore", e: 1.0, p: 1.0 }}],
      i: "entity/iron-ore.webp",
    }},
    "iron-rock": {{
      n: "iron-rock", l: "Iron rock", cat: "basic-solid", mt: 2.0, rf: null, fa: null, inf: 1,
      out: [{{ k: "item", n: "iron-ore", e: 1.0, p: 1.0 }}],
      i: "entity/iron-rock.webp",
    }},
    "coal": {{
      n: "coal", l: "Coal", cat: "basic-solid", mt: 1.0, rf: null, fa: null, inf: 0,
      out: [{{ k: "item", n: "coal", e: 1.0, p: 1.0 }}],
      i: "entity/coal.webp",
    }},
  }},
  technologies: {{
    "steel-processing": {{ n: "steel-processing", l: "Steel processing", uc: 50, ut: 5, tr: 0, ing: [["automation-science-pack", 1]], un: ["steel-plate"], h: 0, i: "technology/steel-processing.webp" }},
    "advanced-material-processing-2": {{ n: "advanced-material-processing-2", l: "Advanced material processing 2", uc: 250, ut: 30, tr: 0, ing: [], un: [], h: 0, i: null }},
  }},
  modules: {{}},
  beacons: {{}},
}};

const saveState = {{
  researched_techs: [],
  enabled_recipes: ["iron-plate", "alt-iron-smelting", "py-sodium-hydroxide", "salt-water-electrolysis", "empty-chlorine-barrel", "incinerate-iron"],
  unlocked_machines: ["stone-furnace", "burner-mining-drill"],
  recipe_productivity_bonuses: {{}},
}};

const cat = createPediaCatalog(proto, saveState);

// 1. Reverse indexes
assert.deepEqual(cat.producedBy.get("item:iron-plate"), ["iron-plate", "alt-iron-smelting"]);
assert.deepEqual(cat.usedIn.get("item:iron-plate"), ["steel-plate", "incinerate-iron"]);
assert.deepEqual(cat.machinesByRecipe.get("iron-plate"), ["stone-furnace", "electric-furnace"]);
assert.deepEqual(cat.recipesByMachine.get("stone-furnace"), ["iron-plate", "alt-iron-smelting", "steel-plate"]);
assert.deepEqual(cat.minedFrom.get("item:iron-ore"), ["iron-ore", "iron-rock"]);
assert.deepEqual(cat.drillsByResource.get("iron-ore"), ["burner-mining-drill"]);
assert.deepEqual(cat.itemUnlockTechs.get("item:steel-plate"), ["steel-processing"]);
assert.deepEqual(cat.itemUnlockTechs.get("item:electric-furnace"), ["advanced-material-processing-2"]);
assert.equal(cat.placedMachineByItem.get("stone-furnace"), "stone-furnace");
assert.deepEqual(cat.burntFrom.get("item:ash"), ["item:coal"]);
assert.deepEqual(cat.getFuelConsumersForItem("item:coal"), ["burner-mining-drill", "stone-furnace"]);

// 2. Recipe ownership partitioning & standalone processes
assert.deepEqual(cat.primaryRecipesByItem.get("item:iron-plate"), ["iron-plate", "alt-iron-smelting"]);
assert.deepEqual(cat.otherRecipesByItem.get("item:ash"), ["alt-iron-smelting"]);
assert.equal(cat.primaryOwnerByRecipe.get("py-sodium-hydroxide"), "item:sodium-hydroxide");
assert.deepEqual(cat.primaryRecipesByItem.get("item:sodium-hydroxide"), ["py-sodium-hydroxide"]);
assert.deepEqual(cat.otherRecipesByItem.get("item:limestone"), ["py-sodium-hydroxide"]);
assert.ok(cat.standaloneProcesses.has("salt-water-electrolysis"));
assert.ok(!cat.standaloneProcesses.has("py-sodium-hydroxide"));
assert.ok(!cat.standaloneProcesses.has("empty-chlorine-barrel"));
assert.ok(!cat.standaloneProcesses.has("incinerate-iron"));
assert.equal((cat.primaryRecipesByItem.get("fluid:chlorine") || []).length, 0);
assert.deepEqual(cat.otherRecipesByItem.get("fluid:chlorine"), ["salt-water-electrolysis"]);
assert.deepEqual(cat.unbarrelRecipesByItem.get("fluid:chlorine"), ["empty-chlorine-barrel"]);
assert.deepEqual(cat.unbarrelRecipesByItem.get("item:barrel"), ["empty-chlorine-barrel"]);
assert.deepEqual(cat.disposalByItem.get("item:iron-plate"), ["incinerate-iron"]);

// 3. Unified catalog composition & merged status
// 13 items/fluids + 1 standalone process + 1 visible orphan machine (burner-mining-drill) = 15
assert.equal(cat.countCatalog({{ showHiddenVoid: false }}), 15);
const unifiedIds = new Set(cat.catalogEntries.map((e) => e.id));
assert.ok(unifiedIds.has("item:stone-furnace"));
assert.ok(!unifiedIds.has("machine:stone-furnace"));
assert.ok(unifiedIds.has("machine:burner-mining-drill"));
assert.ok(unifiedIds.has("recipe:salt-water-electrolysis"));
assert.ok(!unifiedIds.has("recipe:iron-plate"));
assert.ok(!unifiedIds.has("recipe:py-sodium-hydroxide"));
assert.ok(!unifiedIds.has("resource:iron-rock"));

const stoneEntry = cat.getEntry("item", "stone-furnace");
assert.equal(stoneEntry.isMachine, true);
assert.equal(stoneEntry.machineName, "stone-furnace");
assert.equal(stoneEntry.unlocked, true);
assert.equal(cat.getEntry("item", "electric-furnace").unlocked, false);
assert.deepEqual(cat.getEntry("item", "iron-ore").resourceNames, ["iron-ore", "iron-rock"]);
assert.equal(cat.getEntry("item", "iron-ore").status, "raw");
assert.equal(cat.getEntry("item", "iron-plate").status, "unlocked");
assert.equal(cat.getEntry("item", "steel-plate").status, "locked");
assert.equal(cat.getEntry("item", "ash").status, "unlocked");

// 4. Backwards-compatible target resolution
const rMach = cat.resolveTarget("machine", "stone-furnace");
assert.equal(rMach.entry.id, "item:stone-furnace");
assert.equal(rMach.focusSection, "machine");

const rOrphan = cat.resolveTarget("machine", "burner-mining-drill");
assert.equal(rOrphan.entry.id, "machine:burner-mining-drill");

const rMergedRec = cat.resolveTarget("recipe", "alt-iron-smelting");
assert.equal(rMergedRec.entry.id, "item:iron-plate");
assert.equal(rMergedRec.focusRecipe, "alt-iron-smelting");

const rProc = cat.resolveTarget("recipe", "salt-water-electrolysis");
assert.equal(rProc.entry.id, "recipe:salt-water-electrolysis");
assert.equal(rProc.focusRecipe, null);

const rUnbarrel = cat.resolveTarget("recipe", "empty-chlorine-barrel");
assert.equal(rUnbarrel.entry.id, "fluid:chlorine");
assert.equal(rUnbarrel.focusRecipe, "empty-chlorine-barrel");

const rVoid = cat.resolveTarget("recipe", "incinerate-iron");
assert.equal(rVoid.entry.id, "item:iron-plate");
assert.equal(rVoid.focusRecipe, "incinerate-iron");

const rRes = cat.resolveTarget("resource", "iron-rock");
assert.equal(rRes.entry.id, "item:iron-ore");
assert.equal(rRes.focusResource, "iron-rock");

// 5. Deduplicated search ranking + match context hints
const plateHits = cat.search("iron plate");
assert.equal(plateHits.length, 1);
assert.equal(plateHits[0].id, "item:iron-plate");
assert.equal(plateHits[0].matchedRecipe, null);

const furnaceHits = cat.search("stone furnace");
assert.equal(furnaceHits.length, 1);
assert.equal(furnaceHits[0].id, "item:stone-furnace");

const rockHits = cat.search("iron rock");
assert.equal(rockHits[0].id, "item:iron-ore");
assert.deepEqual(rockHits[0].matchedResource, {{ name: "iron-rock", localized: "Iron rock" }});

const castingHits = cat.search("molten iron casting");
assert.equal(castingHits[0].id, "item:iron-plate");
assert.deepEqual(castingHits[0].matchedRecipe, {{ name: "alt-iron-smelting", localized: "Molten iron casting" }});

const procHits = cat.search("salt water electrolysis");
assert.equal(procHits[0].id, "recipe:salt-water-electrolysis");

const techHits = cat.search("steel processing");
assert.equal(techHits.length, 1);
assert.equal(techHits[0].id, "item:steel-plate");

// Void recipes only match when showHiddenVoid is enabled
assert.equal(cat.search("incinerate iron", {{ showHiddenVoid: false }}).length, 0);
const voidHits = cat.search("incinerate iron", {{ showHiddenVoid: true }});
assert.equal(voidHits[0].id, "item:iron-plate");
assert.deepEqual(voidHits[0].matchedRecipe, {{ name: "incinerate-iron", localized: "Incinerate Iron plate" }});

// 6. Fuel metrics, machine burn/burnt rates, peer comparison & accepted fuels
assert.equal(cat.getFuelMetrics("item:iron-plate"), null);
const coalMetrics = cat.getFuelMetrics("item:coal");
assert.equal(coalMetrics.burntResultName, "ash");
assert.equal(coalMetrics.burntPerItem, 1);
assert.equal(coalMetrics.burntPerStack, 50);
assert.ok(Math.abs(coalMetrics.burntPerSecPerMW - 0.25) < 1e-9);

const woodMetrics = cat.getFuelMetrics("item:wood");
assert.equal(woodMetrics.burntResultName, null);
assert.equal(woodMetrics.burntPerItem, 0);
assert.equal(woodMetrics.burntPerSecPerMW, 0);
assert.ok(Math.abs(woodMetrics.fuelPerSecPerMW - 0.5) < 1e-9);

const furnaceCoal = cat.getMachineFuelRates("stone-furnace", "item:coal");
assert.ok(Math.abs(furnaceCoal.fuelPerSec - 90000 / 4e6) < 1e-9);
assert.ok(Math.abs(furnaceCoal.burntPerSec - 90000 / 4e6) < 1e-9);

const drillCoal = cat.getMachineFuelRates("burner-mining-drill", "item:coal");
assert.equal(drillCoal.effectivePowerW, 300000);
assert.ok(Math.abs(drillCoal.fuelPerSec - 300000 / 4e6) < 1e-9);
assert.ok(Math.abs(drillCoal.burntPerSec - 300000 / 4e6) < 1e-9);

const comparable = cat.getComparableFuelsForItem("item:coal");
assert.deepEqual(comparable.map((r) => r.key), ["item:wood", "item:coal"]);

const accepted = cat.getAcceptedFuelsForMachine("stone-furnace");
assert.deepEqual(accepted.map((r) => r.key), ["item:coal", "item:wood"]);
assert.equal(accepted[1].rates.burntPerSec, 0);

console.log("SYNTHETIC_PEDIA_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    assert "SYNTHETIC_PEDIA_OK" in proc.stdout


@pytest.mark.skipif(
    not GRANT_DB.is_file(),
    reason="Set FACTORIO_EXPLORER_TEST_STORE to run real-save Factoriopedia tests",
)
def test_pedia_catalog_js_grantpyshort(tmp_path: Path) -> None:
    payload = export_pedia_payloads(GRANT_DB)
    proto_path = tmp_path / "pedia-prototypes.json"
    state_path = tmp_path / "pedia-state.json"
    proto_path.write_text(json.dumps(payload.prototypes, separators=(",", ":")), encoding="utf-8")
    state_path.write_text(json.dumps(payload.save_state, separators=(",", ":")), encoding="utf-8")

    runner = tmp_path / "test_pedia_grant.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import {{ createPediaCatalog }} from {json.dumps(CATALOG_JS.as_uri())};

const proto = JSON.parse(fs.readFileSync({json.dumps(str(proto_path))}, "utf8"));
const saveState = JSON.parse(fs.readFileSync({json.dumps(str(state_path))}, "utf8"));
const cat = createPediaCatalog(proto, saveState);

// 1. Groups sorted by Factorio group_order
assert.equal(cat.groups.length, 15);
assert.equal(cat.groups[0].n, "logistics");
assert.equal(cat.groups[1].n, "production");
assert.equal(cat.groups[2].n, "intermediate-products");
assert.ok(cat.groups.some((g) => g.n === "coal-processing"));
assert.ok(cat.groups.some((g) => g.n === "py-rawores"));

// 2. Unified catalog counts: 1,367 visible items/fluids + 52 visible standalone processes = 1,419
const visibleSections = cat.getCatalogSections({{ unlockedOnly: false, showHiddenVoid: false }});
const visibleEntries = visibleSections.flatMap((s) => s.entries);
assert.equal(visibleEntries.length, 1419);
assert.equal(cat.countCatalog({{ unlockedOnly: false, showHiddenVoid: false }}), 1419);
assert.equal(visibleEntries.filter((e) => e.type === "item" || e.type === "fluid").length, 1367);
assert.equal(visibleEntries.filter((e) => e.type === "recipe" && e.isProcess).length, 52);
assert.equal(visibleEntries.filter((e) => e.type === "machine").length, 0);
assert.equal(visibleEntries.filter((e) => e.type === "resource").length, 0);

// Zero localized-name collisions between visible standalone processes and visible items/fluids
const visItemLocs = new Set(visibleEntries.filter((e) => e.type !== "recipe").map((e) => e.localized.trim().toLowerCase()));
for (const proc of visibleEntries.filter((e) => e.isProcess)) {{
  assert.ok(!visItemLocs.has(proc.localized.trim().toLowerCase()), `Name collision for process ${{proc.name}}: ${{proc.localized}}`);
}}

// 3. Machine & resource merging onto items
const asmEntry = cat.getEntry("item", "assembling-machine-1");
assert.equal(asmEntry.isMachine, true);
assert.equal(asmEntry.machineName, "assembling-machine-1");
assert.ok((cat.recipesByMachine.get("assembling-machine-1") || []).length > 100);

const ironOreEntry = cat.getEntry("item", "iron-ore");
assert.ok(ironOreEntry.resourceNames.includes("iron-ore"));
assert.ok((cat.drillsByResource.get("iron-ore") || []).includes("electric-mining-drill"));

const kimbEntry = cat.getEntry("item", "kimberlite-rock");
assert.ok(kimbEntry && kimbEntry.resourceNames.length >= 1);

// 4. Recipe partitioning: Primary vs Other/Byproduct vs Unbarreling vs Disposal
assert.ok((cat.primaryRecipesByItem.get("item:iron-plate") || []).length >= 2);
assert.ok((cat.usedIn.get("item:iron-plate") || []).length >= 50);
assert.ok((cat.machinesByRecipe.get("iron-plate") || []).includes("stone-furnace"));
assert.ok((cat.machinesByRecipe.get("iron-plate") || []).includes("electric-furnace"));

// Sodium hydroxide folds py-sodium-hydroxide as a primary recipe
assert.ok((cat.primaryRecipesByItem.get("item:sodium-hydroxide") || []).includes("py-sodium-hydroxide"));

// Chlorine is produced purely via multi-output / secondary recipes (0 primary) + unbarreling
assert.equal((cat.primaryRecipesByItem.get("fluid:chlorine") || []).filter((rn) => !cat.recipes[rn].h).length, 0);
assert.ok((cat.otherRecipesByItem.get("fluid:chlorine") || []).length >= 1);

// Empty barrel partitions 248 unbarreling recipes separately from its real crafting recipes
assert.ok((cat.unbarrelRecipesByItem.get("item:barrel") || []).length >= 200);
assert.ok((cat.primaryRecipesByItem.get("item:barrel") || []).length <= 5);

// Syngas has primary recipes + unbarreling
assert.ok((cat.primaryRecipesByItem.get("fluid:syngas") || []).length >= 1);

// Ash has burnt-result sources and recipes
assert.ok((cat.burntFrom.get("item:ash") || []).length >= 5);
assert.ok((cat.producedBy.get("item:ash") || []).length >= 1);

// Void disposal indexed onto input items/fluids
assert.ok((cat.disposalByItem.get("item:iron-plate") || []).length >= 1);
assert.ok((cat.disposalByItem.get("fluid:water") || []).length >= 1);

// 5. Backwards-compatible resolveTarget on real Pyanodons data
const tPowerHouse = cat.resolveTarget("machine", "power-house");
assert.equal(tPowerHouse.entry.id, "item:power-house");
assert.equal(tPowerHouse.focusSection, "machine");

const tIronRec = cat.resolveTarget("recipe", "iron-plate");
assert.equal(tIronRec.entry.id, "item:iron-plate");
assert.equal(tIronRec.focusRecipe, "iron-plate");

const tVolcanic = cat.resolveTarget("resource", "volcanic-pipe");
assert.ok(tVolcanic && (tVolcanic.entry.type === "item" || tVolcanic.entry.type === "fluid"));
assert.equal(tVolcanic.focusResource, "volcanic-pipe");

// Hidden orphan legacy machine resolves to orphan machine entry
const legacyMach = Object.values(cat.machines).find((m) => !m.pi && m.h);
assert.ok(legacyMach, "Expected at least one hidden orphan machine in grantpyshort");
const tLegacy = cat.resolveTarget("machine", legacyMach.n);
assert.equal(tLegacy.entry.id, `machine:${{legacyMach.n}}`);
assert.equal(tLegacy.entry.hidden, true);

// 6. Unlock techs indexed for gated items
assert.ok((cat.itemUnlockTechs.get("item:steel-plate") || []).includes("steel-processing"));
assert.ok((cat.itemUnlockTechs.get("item:advanced-circuit") || []).length >= 1);

// 7. Deduplicated search ranking + folded recipe/deposit match hints
const hitsIron = cat.search("iron plate");
assert.equal(hitsIron[0].id, "item:iron-plate");
assert.ok(!hitsIron.some((h) => h.id === "recipe:iron-plate"));

const hitsCoal = cat.search("raw coal");
assert.equal(hitsCoal[0].id, "item:raw-coal");

const hitsFluid = cat.search("syngas");
assert.ok(hitsFluid.some((h) => h.id === "fluid:syngas"));

const hitsMachine = cat.search("assembling machine 1");
assert.equal(hitsMachine[0].id, "item:assembling-machine-1");
assert.equal(hitsMachine[0].isMachine, true);
assert.ok(!hitsMachine.some((h) => h.id === "machine:assembling-machine-1"));

const hitsVolcanic = cat.search("volcanic pipe");
assert.ok(hitsVolcanic.length >= 1 && hitsVolcanic[0].matchedResource?.name === "volcanic-pipe");

const hitsHeavyDist = cat.search("heavy water distillation");
assert.ok(hitsHeavyDist.length >= 1 && hitsHeavyDist[0].matchedRecipe, "Expected folded recipe match hint for heavy water distillation");

const hitsElectrolysis = cat.search("salt water electrolysis");
assert.ok(hitsElectrolysis.length >= 1 && hitsElectrolysis[0].isProcess);

// 8. Unlocked filter reduces visible count without dropping raw resources
const allCount = cat.countCatalog({{ unlockedOnly: false, showHiddenVoid: false }});
const unlockedCount = cat.countCatalog({{ unlockedOnly: true, showHiddenVoid: false }});
assert.ok(unlockedCount > 50 && unlockedCount < allCount, `Expected 50 < ${{unlockedCount}} < ${{allCount}}`);
assert.equal(cat.getEntry("item", "iron-ore").unlocked, true);

// 9. Pyanodon fuel burnt-result rates, machine rates & peer comparison
const rawCoalM = cat.getFuelMetrics("item:raw-coal");
assert.equal(rawCoalM.burntResultName, "ash");
assert.ok(Math.abs(rawCoalM.burntPerSecPerMW - 1 / 3) < 1e-9);

const activeCarbonM = cat.getFuelMetrics("item:active-carbon");
assert.equal(activeCarbonM.burntResultName, null);
assert.equal(activeCarbonM.burntPerSecPerMW, 0);

const phCoal = cat.getMachineFuelRates("power-house", "item:coal");
assert.ok(Math.abs(phCoal.fuelPerSec - 2.5) < 1e-9);
assert.ok(Math.abs(phCoal.burntPerSec - 2.5) < 1e-9);

const ashSrc = cat.burntFrom.get("item:ash") || [];
assert.ok(ashSrc[0] === "item:coal-dust" || ashSrc[0] === "item:raw-coal");
assert.equal(cat.getFuelMetrics(ashSrc[0]).fuelValueJ, 3e6);

const coalComp = cat.getComparableFuelsForItem("item:coal", {{ showHiddenVoid: false }});
const coalCompKeys = new Set(coalComp.map((r) => r.key));
assert.ok(coalCompKeys.has("item:raw-coal"));
assert.ok(coalCompKeys.has("item:coal-briquette"));
assert.ok(coalCompKeys.has("item:active-carbon"));
assert.ok(coalCompKeys.has("item:wood"));
assert.ok(!coalCompKeys.has("item:diesel-canister"));

const canisterComp = cat.getComparableFuelsForItem("item:diesel-canister", {{ showHiddenVoid: false }});
assert.ok(canisterComp.some((r) => r.key === "item:rocket-fuel"));
assert.ok(!canisterComp.some((r) => r.key === "item:coal"));

const phFuels = cat.getAcceptedFuelsForMachine("power-house", {{ showHiddenVoid: false }});
const phRawCoal = phFuels.find((r) => r.key === "item:raw-coal");
const phWood = phFuels.find((r) => r.key === "item:wood");
assert.ok(phRawCoal && Math.abs(phRawCoal.rates.burntPerSec - 10 / 3) < 1e-9);
assert.ok(phWood && phWood.rates.burntPerSec === 0 && Math.abs(phWood.rates.fuelPerSec - 5) < 1e-9);

console.log("GRANT_PEDIA_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    assert "GRANT_PEDIA_OK" in proc.stdout


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")
def test_pedia_catalog_space_age_pumpable_fluids(tmp_path: Path) -> None:
    runner = tmp_path / "test_sa_pumpable.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ createPediaCatalog }} from {json.dumps(CATALOG_JS.as_uri())};

const proto = {{
  item_groups: [{{ n: "intermediate-products", l: "Intermediate products", o: "c" }}],
  item_subgroups: {{ fluid: {{ n: "fluid", g: "intermediate-products", o: "a", r: 0 }} }},
  items: {{
    "fluid:water": {{ k: "fluid", n: "water", l: "Water", sg: "fluid", o: "a", h: 0 }},
    "fluid:lava": {{ k: "fluid", n: "lava", l: "Lava", sg: "fluid", o: "b", h: 0 }},
    "fluid:ammoniacal-solution": {{ k: "fluid", n: "ammoniacal-solution", l: "Ammoniacal solution", sg: "fluid", o: "c", h: 0 }},
    "fluid:locked-fluid": {{ k: "fluid", n: "locked-fluid", l: "Locked fluid", sg: "fluid", o: "d", h: 0 }},
  }},
  recipes: {{}},
  machines: {{
    "offshore-pump": {{ n: "offshore-pump", et: "offshore-pump", l: "Offshore pump", cats: [] }},
  }},
  resources: {{}},
  pumpable_fluids: ["ammoniacal-solution", "lava", "water"],
  technologies: {{}},
}};
const saveState = {{ researched_techs: [], enabled_recipes: [], unlocked_machines: ["offshore-pump"] }};
const cat = createPediaCatalog(proto, saveState);

for (const fl of ["water", "lava", "ammoniacal-solution"]) {{
  const e = cat.getEntry("fluid", fl);
  assert.equal(e.unlocked, true, `${{fl}} should be unlocked via offshore-pump`);
  assert.equal(e.isRaw, true, `${{fl}} should be marked raw`);
  assert.equal(e.status, "raw", `${{fl}} status should be raw`);
}}
const locked = cat.getEntry("fluid", "locked-fluid");
assert.equal(locked.unlocked, false);
assert.equal(locked.isRaw, false);
assert.equal(locked.status, "locked");
console.log("SA_PUMPABLE_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    assert "SA_PUMPABLE_OK" in proc.stdout
