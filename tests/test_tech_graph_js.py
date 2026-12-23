"""Unit tests for the browser-side graph.js algorithms executed via Node.js ESM."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

WEB_ROOT = Path(__file__).resolve().parents[1] / "src" / "factorio_explorer" / "web"
GRAPH_JS = WEB_ROOT / "tech" / "graph.js"
LAYOUT_JS = WEB_ROOT / "tech" / "layout.js"
DAGRE_JS = WEB_ROOT / "shared" / "vendor" / "dagre.min.js"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def test_graph_js_chain_queue_and_transitive_reduction(tmp_path: Path) -> None:
    runner = tmp_path / "run_tests.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ createTechGraph }} from {json.dumps(GRAPH_JS.as_uri())};

const proto = {{
  icons_base: "./assets/immutable/icons/test/",
  science_packs: [
    {{ n: "automation-science-pack", l: "Automation science pack", i: "item/red.png", cnt: 5, ut: ["steam-power"] }},
    {{ n: "logistic-science-pack", l: "Logistic science pack", i: "item/green.png", cnt: 3, ut: ["logistics"] }},
    {{ n: "chemical-science-pack", l: "Chemical science pack", i: "item/blue.png", cnt: 1, ut: ["chemistry"] }},
  ],
  items: {{
    "item:iron-plate": {{ k: "item", n: "iron-plate", l: "Iron plate", i: "item/iron.png" }},
    "item:gear": {{ k: "item", n: "gear", l: "Gear", i: "item/gear.png" }},
    "item:automation-science-pack": {{ k: "item", n: "automation-science-pack", l: "Automation science pack", i: "item/red.png" }},
    "item:logistic-science-pack": {{ k: "item", n: "logistic-science-pack", l: "Logistic science pack", i: "item/green.png" }},
    "item:chemical-science-pack": {{ k: "item", n: "chemical-science-pack", l: "Chemical science pack", i: "item/blue.png" }},
  }},
  recipes: {{
    "gear-recipe": {{ n: "gear-recipe", l: "Gear recipe", i: null, in: [["item", "iron-plate", 2]], out: [["item", "gear", 1]], li: "item:iron-plate", lo: "item:gear" }},
  }},
  technologies: {{
    "steam-power": {{ n: "steam-power", l: "Steam power", pre: [], dep: ["automation", "advanced"], uc: null, ut: null, ing: [], tr: {{ type: "craft-item", item: "iron-plate", count: 10 }}, un: [], eff: [], h: 0 }},
    "automation": {{ n: "automation", l: "Automation", pre: ["steam-power"], dep: ["logistics", "advanced"], uc: 100, ut: 10, ing: [["automation-science-pack", 1]], tr: null, un: [], eff: [], h: 0 }},
    "logistics": {{ n: "logistics", l: "Logistics", pre: ["automation"], dep: ["advanced"], uc: 200, ut: 15, ing: [["automation-science-pack", 1]], tr: null, un: ["gear-recipe"], eff: [], h: 0 }},
    "chemistry": {{ n: "chemistry", l: "Chemistry", pre: ["automation"], dep: [], uc: 50, ut: 20, ing: [["automation-science-pack", 1]], tr: null, un: [], eff: [], h: 0 }},
    "advanced": {{ n: "advanced", l: "Advanced tech", pre: ["steam-power", "automation", "logistics"], dep: ["infinite-1"], uc: 100, ut: 30, ing: [["automation-science-pack", 2], ["logistic-science-pack", 1], ["chemical-science-pack", 1]], tr: null, un: [], eff: [], h: 0 }},
    "infinite-1": {{ n: "infinite-1", l: "Mining prod", pre: ["advanced"], dep: [], uc: 1000, ut: 60, ing: [["automation-science-pack", 1]], tr: null, ml: "infinite", un: [], eff: [], h: 0 }},
  }},
}};

const saveState = {{
  current_research: "automation",
  research_progress: 0.25,
  research_queue: [
    {{ n: "automation", lv: 1 }},
    {{ n: "logistics", lv: 1 }},
    {{ n: "infinite-1", lv: 4 }},
    {{ n: "infinite-1", lv: 5 }},
  ],
  researched_techs: ["steam-power"],
  tech_levels: {{ "infinite-1": 4 }},
  saved_progress: {{ logistics: 0.5 }},
  disabled_techs: [],
}};

const g = createTechGraph(proto, saveState);

// 1. Live status classification
assert.equal(g.stateByTech.get("steam-power").status, "researched");
assert.equal(g.stateByTech.get("automation").status, "active");
assert.equal(g.stateByTech.get("automation").progress, 0.25);
assert.equal(g.stateByTech.get("logistics").status, "queued");
assert.equal(g.stateByTech.get("logistics").firstQueuePos, 1);
assert.equal(g.stateByTech.get("logistics").progress, 0.5);
assert.equal(g.stateByTech.get("chemistry").status, "locked");
assert.equal(g.stateByTech.get("infinite-1").status, "queued");
assert.deepEqual(g.stateByTech.get("infinite-1").queuedPositions, [2, 3]);

// 2. Transitive reduction removes steam-power->advanced and automation->advanced
const fullEdges = g.getEdgesForSubset(Object.keys(proto.technologies), {{ transitiveReduce: true }});
const pairs = new Set(fullEdges.map((e) => `${{e.src}}->${{e.dst}}`));
assert.ok(pairs.has("steam-power->automation"));
assert.ok(pairs.has("automation->logistics"));
assert.ok(pairs.has("logistics->advanced"));
assert.ok(!pairs.has("steam-power->advanced"), "transitive edge steam-power->advanced should be reduced");
assert.ok(!pairs.has("automation->advanced"), "transitive edge automation->advanced should be reduced");

// 3. Research chain for 'advanced':
// Remaining techs: automation (100 * 0.75 = 75 red), logistics (200 * 0.5 = 100 red), advanced (100 * 2 = 200 red, 100 green, 100 blue)
const chain = g.computeResearchChain("advanced");
assert.equal(chain.counts.alreadyResearched, 1);
assert.equal(chain.counts.remaining, 3);
assert.equal(chain.counts.active, 1);
assert.equal(chain.counts.queued, 1);
assert.equal(chain.counts.locked, 1);
assert.equal(chain.subtractedPartialProgress, true);

const byPack = Object.fromEntries(chain.packBreakdown.map((p) => [p.name, p]));
assert.equal(byPack["automation-science-pack"].total, 75 + 100 + 200);
assert.equal(byPack["logistic-science-pack"].total, 100);
assert.equal(byPack["logistic-science-pack"].alreadyUnlocked, false);
assert.equal(byPack["logistic-science-pack"].unlockedInChain, true);
assert.equal(byPack["chemical-science-pack"].total, 100);
assert.equal(byPack["chemical-science-pack"].alreadyUnlocked, false);
assert.equal(byPack["chemical-science-pack"].unlockedInChain, false);

// Topological waves for remaining chain: W1=[automation], W2=[logistics], W3=[advanced]
assert.deepEqual(chain.remainingWaves.map((w) => w.techs), [["automation"], ["logistics"], ["advanced"]]);

// 4. Flow Builder deep-link includes remaining tech chain for unresearched tech (and reuses precomputed chain)
const href = g.buildFlowBuilderHref("../recipes/", "gear-recipe", "logistics");
assert.ok(href.includes("in=item%3Airon-plate"));
assert.ok(href.includes("out=item%3Agear"));
assert.ok(href.includes("techs=automation%2Clogistics"));
const logisticsChain = g.computeResearchChain("logistics");
assert.equal(g.buildFlowBuilderHref("../recipes/", "gear-recipe", "logistics", logisticsChain), href);

// 5. Catalog search matches unlocked recipe & item names
assert.deepEqual(g.filterCatalog({{ query: "gear" }}), ["logistics"]);
assert.deepEqual(g.filterCatalog({{ statusFilter: "active_queued" }}), ["automation", "logistics", "infinite-1"]);

// 6. Split payload mode: core (with search_terms, without recipes/items) + lazy attachDetails()
const splitCore = {{
  icons_base: proto.icons_base,
  science_packs: proto.science_packs,
  technologies: proto.technologies,
  search_terms: {{ logistics: "gear recipe gear-recipe gear" }},
}};
const gSplit = createTechGraph(splitCore, saveState);
assert.equal(gSplit.hasDetails, false);
assert.deepEqual(gSplit.filterCatalog({{ query: "gear" }}), ["logistics"]);
assert.equal(gSplit.buildFlowBuilderHref("../recipes/", "gear-recipe", "logistics"), null);
gSplit.attachDetails({{ recipes: proto.recipes, items: proto.items }});
assert.equal(gSplit.hasDetails, true);
assert.equal(gSplit.buildFlowBuilderHref("../recipes/", "gear-recipe", "logistics", logisticsChain), href);

console.log("ALL_GRAPH_JS_TESTS_PASSED");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    assert "ALL_GRAPH_JS_TESTS_PASSED" in proc.stdout


def test_layout_js_precomputed_hydration_and_same_as_reduced(tmp_path: Path) -> None:
    runner = tmp_path / "run_layout_tests.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ createTechGraph }} from {json.dumps(GRAPH_JS.as_uri())};
import {{ createLayoutEngine, hydrateCompactLayout }} from {json.dumps(LAYOUT_JS.as_uri())};

const proto = {{
  icons_base: "/assets/immutable/icons/test/",
  science_packs: [],
  technologies: {{
    "tech-a": {{ n: "tech-a", l: "Tech A", pre: [], dep: ["tech-b"], uc: 10, ut: 10, ing: [], tr: null, un: [], eff: [], h: 0 }},
    "tech-b": {{ n: "tech-b", l: "Tech B", pre: ["tech-a"], dep: [], uc: 20, ut: 10, ing: [], tr: null, un: [], eff: [], h: 0 }},
  }},
  layouts: {{
    v: 1,
    node_size: [238, 78],
    same_as_reduced: true,
    LR: {{
      w: 650,
      h: 220,
      bounds: [48, 48, 586, 126],
      nodes: {{ "tech-a": [48, 48], "tech-b": [348, 48] }},
      edges: [["tech-a", "tech-b", [286, 87, 348, 87]]],
    }},
    TB: {{
      w: 340,
      h: 320,
      bounds: [48, 48, 286, 260],
      nodes: {{ "tech-a": [48, 48], "tech-b": [48, 182] }},
      edges: [["tech-a", "tech-b", [167, 126, 167, 182]]],
    }},
  }},
}};
const saveState = {{ current_research: null, research_progress: 0, research_queue: [], researched_techs: [], tech_levels: {{}}, saved_progress: {{}}, disabled_techs: [] }};

const graph = createTechGraph(proto, saveState);
const engine = createLayoutEngine(graph);

// Hydrates precomputed LR without globalThis.dagre
const lr = await engine.computeAsync({{ mode: "full", direction: "LR", simplifyEdges: true }});
assert.equal(lr.precomputed, true);
assert.equal(lr.nodes.size, 2);
assert.deepEqual(lr.nodes.get("tech-a"), {{ x: 48, y: 48, w: 238, h: 78 }});
assert.equal(lr.edges.length, 1);
assert.equal(lr.edges[0].minX, 286 - 12);
assert.equal(lr.edges[0].maxX, 348 + 12);

// same_as_reduced=true returns identical cached layout object when simplifyEdges=false
const lrRaw = await engine.computeAsync({{ mode: "full", direction: "LR", simplifyEdges: false }});
assert.strictEqual(lrRaw, lr);

// Instant TB switch uses precomputed TB layout
const tb = await engine.computeAsync({{ mode: "full", direction: "TB", simplifyEdges: true }});
assert.equal(tb.precomputed, true);
assert.equal(tb.dir, "TB");
assert.equal(tb.nodes.get("tech-b").y, 182);

// Direct hydrateCompactLayout sanity check
const direct = hydrateCompactLayout(proto.layouts.LR, {{ dir: "LR", precomputed: true }});
assert.equal(direct.bounds.minX, 48);
assert.equal(direct.bounds.maxX, 586);

// Unbaked layouts (`proto.layouts == null` and omitted `layouts`) fall back cleanly with zero errors
for (const unbakedProto of [
  {{ ...proto, layouts: null }},
  {{ icons_base: proto.icons_base, science_packs: [], technologies: proto.technologies }},
]) {{
  const gUnbaked = createTechGraph(unbakedProto, saveState);
  const engUnbaked = createLayoutEngine(gUnbaked);
  const resLR = await engUnbaked.computeAsync({{ mode: "full", direction: "LR", simplifyEdges: true }});
  assert.equal(resLR.precomputed, false);
  assert.equal(resLR.nodes.size, 2);
  assert.ok(resLR.nodes.get("tech-a").x < resLR.nodes.get("tech-b").x);
  const resTB = engUnbaked.compute({{ mode: "full", direction: "TB", simplifyEdges: false }});
  assert.equal(resTB.precomputed, false);
  assert.equal(resTB.dir, "TB");
  assert.ok(resTB.nodes.get("tech-a").y < resTB.nodes.get("tech-b").y);
}}

console.log("ALL_LAYOUT_JS_TESTS_PASSED");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node layout test failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    assert "ALL_LAYOUT_JS_TESTS_PASSED" in proc.stdout
