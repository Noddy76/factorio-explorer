"""Unit tests for map/spatial.js detail loading and map/inspector.js storage/fluid/logistics/train rendering."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

WEB_ROOT = Path(__file__).resolve().parents[1] / "src" / "factorio_explorer" / "web"
SPATIAL_JS = WEB_ROOT / "map" / "spatial.js"
INSPECTOR_JS = WEB_ROOT / "map" / "inspector.js"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def _run_node_mjs(tmp_path: Path, filename: str, script: str) -> None:
    runner = tmp_path / filename
    runner.write_text(script, encoding="utf-8")
    proc = subprocess.run(
        ["node", str(runner)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert proc.returncode == 0, f"Node test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"


def test_spatial_ensure_detail_works_with_region_loader_active(tmp_path: Path) -> None:
    _run_node_mjs(
        tmp_path,
        "test_ensure_detail.mjs",
        f"""
import assert from "node:assert/strict";
import {{ SpatialStore }} from {json.dumps(SPATIAL_JS.as_uri())};

const prototypes = {{
  entities: [{{ n: "steel-chest", t: "container", bw: 1, bh: 1 }}],
}};
const atlas = {{ sprites: {{}}, entity_variants: {{}} }};
const manifest = {{ region_size: 256, world_base: "/assets/data/world/" }};

const store = new SpatialStore(manifest, prototypes, atlas);
store.setSurface({{
  index: 1,
  name: "nauvis",
  regions: ["r_0_0"],
  detail_regions: ["d_0_0"],
}});

let regionLoaderCalls = 0;
store.setRegionLoader(async () => {{
  regionLoaderCalls += 1;
  return {{ rx: 0, ry: 0, ents: [] }};
}});

const fetchedUrls = [];
globalThis.fetch = async (url) => {{
  fetchedUrls.push(url);
  return {{
    ok: true,
    async json() {{
      return {{
        "101": {{
          st: "normal",
          inv: {{ chest: {{ sz: 48, bar: 10, it: [["iron-plate", 200]], sl: [[1, "iron-plate", 100], [2, "iron-plate", 100]] }} }},
        }},
      }};
    }},
  }};
}};

const ent = [101, 0, 12.5, 8.5, 0, 4, null];
// Concurrent calls should deduplicate into a single fetch and never invoke regionLoader
const [d1, d2] = await Promise.all([store.getEntityDetail(ent), store.getEntityDetail(ent)]);
assert.equal(regionLoaderCalls, 0, "ensureDetail must never call regionLoader");
assert.deepEqual(fetchedUrls, ["/assets/data/world/s1/d_0_0.json"]);
assert.equal(d1.inv.chest.sz, 48);
assert.equal(d1.inv.chest.bar, 10);
assert.equal(d2, d1);

// Cached subsequent lookup must not re-fetch
const d3 = await store.getEntityDetail(ent);
assert.equal(fetchedUrls.length, 1);
assert.equal(d3, d1);

// Missing detail region returns null without throwing
const entOther = [202, 0, 600.0, 600.0, 0, 0, null];
const dMissing = await store.getEntityDetail(entOther);
assert.equal(dMissing, null);
console.log("ENSURE_DETAIL_OK");
""",
    )


def test_compute_inventory_stats_unit(tmp_path: Path) -> None:
    _run_node_mjs(
        tmp_path,
        "test_compute_inventory_stats.mjs",
        f"""
import assert from "node:assert/strict";
import {{ computeInventoryStats }} from {json.dumps(INSPECTOR_JS.as_uri())};

const prototypes = {{
  items: {{
    "iron-plate": {{ l: "Iron plate", ss: 100 }},
    "copper-plate": {{ l: "Copper plate", ss: 100 }},
    "electronic-circuit": {{ l: "Electronic circuit", ss: 200 }},
    "yumako-mash": {{ l: "Yumako mash", ss: 50 }},
    "unknown-stack-item": {{ l: "Mystery item" }},
  }},
}};

// 1. Unbarred partial chest with exact per-slot stacks, quality, spoilage & health
const s1 = computeInventoryStats(
  {{
    sz: 48,
    it: [["iron-plate", 1250], ["iron-plate", 50, "rare"]],
    sl: [
      [1, "iron-plate", 100],
      [2, "iron-plate", 100],
      [3, "iron-plate", 100],
      [4, "iron-plate", 100],
      [5, "iron-plate", 100],
      [6, "iron-plate", 100],
      [7, "iron-plate", 100],
      [8, "iron-plate", 100],
      [9, "iron-plate", 100],
      [10, "iron-plate", 100],
      [11, "iron-plate", 100],
      [12, "iron-plate", 100],
      [13, "iron-plate", 50, "", {{ sp: 0.25, hp: 0.8 }}],
      [14, "iron-plate", 50, "rare"],
    ],
  }},
  prototypes,
);
assert.equal(s1.totalSlots, 48);
assert.equal(s1.usableSlots, 48);
assert.equal(s1.blockedSlots, 0);
assert.equal(s1.usedSlots, 14);
assert.equal(s1.freeUsableSlots, 34);
assert.equal(s1.totalItems, 1300);
assert.equal(s1.maxItems, 4800);
assert.equal(s1.fillPct, 27);
assert.equal(s1.hasExactSlots, true);
assert.equal(s1.slots[12].stack.sp, 0.25);
assert.equal(s1.slots[12].stack.hp, 0.8);
assert.equal(s1.slots[12].stack.quality, null);
assert.equal(s1.slots[13].stack.quality, "rare");

// 2. Barred chest (bar=10 of 48) with item stranded behind the red bar at slot 15
const s2 = computeInventoryStats(
  {{
    sz: 48,
    bar: 10,
    it: [["iron-plate", 350]],
    sl: [
      [1, "iron-plate", 100],
      [2, "iron-plate", 100],
      [3, "iron-plate", 100],
      [15, "iron-plate", 50],
    ],
  }},
  prototypes,
);
assert.equal(s2.usableSlots, 10);
assert.equal(s2.blockedSlots, 38);
assert.equal(s2.usedSlots, 4);
assert.equal(s2.usedUsableSlots, 3);
assert.equal(s2.usedBlockedSlots, 1);
assert.equal(s2.freeUsableSlots, 7);
assert.equal(s2.maxItems, 1000);
assert.equal(s2.fillPct, 35);
assert.equal(s2.slots[9].blocked, false);
assert.equal(s2.slots[10].blocked, true);
assert.equal(s2.slots[14].blocked, true);
assert.equal(s2.slots[14].stack.count, 50);

// 3. Fully filtered cargo wagon (20 iron-plate [100] + 20 electronic-circuit [200] = 6000 exact maxItems)
const mixedFilters = [];
for (let i = 1; i <= 20; i++) mixedFilters.push({{ slot: i, name: "iron-plate" }});
for (let i = 21; i <= 40; i++) mixedFilters.push({{ slot: i, name: "electronic-circuit" }});
const s3 = computeInventoryStats(
  {{
    sz: 40,
    flt: mixedFilters,
    it: [["iron-plate", 1000], ["electronic-circuit", 2000]],
    sl: [
      ...Array.from({{ length: 10 }}, (_, i) => [i + 1, "iron-plate", 100]),
      ...Array.from({{ length: 10 }}, (_, i) => [i + 21, "electronic-circuit", 200]),
    ],
  }},
  prototypes,
);
assert.equal(s3.maxItems, 6000);
assert.equal(s3.totalItems, 3000);
assert.equal(s3.fillPct, 50);
assert.equal(s3.filteredSlots, 40);
assert.equal(s3.filterGroups.length, 2);
assert.equal(s3.filterGroups[0].count, 20);
assert.equal(s3.filterGroups[1].count, 20);

// 4. More than 30 distinct filters must NOT be truncated
const manyFilters = Array.from({{ length: 35 }}, (_, i) => ({{ slot: i + 1, name: `item-${{i + 1}}` }}));
const sMany = computeInventoryStats({{ sz: 40, flt: manyFilters }}, prototypes);
assert.equal(sMany.filteredSlots, 35);
assert.equal(sMany.filterGroups.length, 35);

// 5. Mixed unfiltered chest -> maxItems === null, slot-based fillPct
const sMixed = computeInventoryStats(
  {{
    sz: 10,
    it: [["iron-plate", 100], ["copper-plate", 50]],
    sl: [[1, "iron-plate", 100], [2, "copper-plate", 50]],
  }},
  prototypes,
);
assert.equal(sMixed.maxItems, null);
assert.equal(sMixed.fillPct, 20);

// 6. Empty chest & fully blocked chest
const sEmpty = computeInventoryStats({{ sz: 48 }}, prototypes);
assert.equal(sEmpty.totalItems, 0);
assert.equal(sEmpty.usedSlots, 0);
assert.equal(sEmpty.freeUsableSlots, 48);
assert.equal(sEmpty.maxItems, null);
assert.equal(sEmpty.fillPct, 0);

const sAllBlocked = computeInventoryStats({{ sz: 48, bar: 0 }}, prototypes);
assert.equal(sAllBlocked.usableSlots, 0);
assert.equal(sAllBlocked.blockedSlots, 48);
assert.equal(sAllBlocked.maxItems, null);
assert.equal(sAllBlocked.fillPct, 0);

// 7. Legacy fallback (no inv.sl, only inv.it + bar + flt)
const sLegacy = computeInventoryStats(
  {{
    sz: 16,
    bar: 10,
    it: [["iron-plate", 250], ["copper-plate", 120]],
    flt: [{{ slot: 4, name: "copper-plate" }}, {{ slot: 5, name: "copper-plate" }}],
  }},
  prototypes,
);
assert.equal(sLegacy.hasExactSlots, false);
assert.equal(sLegacy.totalItems, 370);
assert.equal(sLegacy.usedSlots, 5); // 3 iron stacks + 2 copper stacks
assert.equal(sLegacy.slots[3].stack.name, "copper-plate");
assert.equal(sLegacy.slots[4].stack.name, "copper-plate");
assert.equal(sLegacy.slots[4].stack.count, 20);
assert.equal(sLegacy.blockedSlots, 6);
// 8. Module inventory uses maxPerSlot=1 (never multiplies by module stack_size=50)
const sMod = computeInventoryStats(
  {{
    sz: 4,
    it: [["iron-plate", 2]],
    sl: [[1, "iron-plate", 1], [2, "iron-plate", 1]],
  }},
  prototypes,
  {{ maxPerSlot: 1 }},
);
assert.equal(sMod.maxItems, 4);
assert.equal(sMod.fillPct, 50);
console.log("COMPUTE_STATS_OK");
""",
    )


def test_render_inspector_storage_fluids_logistics_and_trains(tmp_path: Path) -> None:
    _run_node_mjs(
        tmp_path,
        "test_render_inspector.mjs",
        f"""
import assert from "node:assert/strict";
import {{ renderInspector }} from {json.dumps(INSPECTOR_JS.as_uri())};

// Minimal DOM shim for Node ESM inspector rendering verification
class FakeStyle {{
  constructor() {{ this._props = new Map(); }}
  setProperty(k, v) {{ this._props.set(k, String(v)); }}
  getPropertyValue(k) {{ return this._props.get(k) || ""; }}
}}

class FakeNode {{
  constructor(nodeType, tagName = null, text = "") {{
    this.nodeType = nodeType;
    this.tagName = tagName ? tagName.toUpperCase() : null;
    this._text = text;
    this.children = [];
    this.childNodes = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = new FakeStyle();
    this.className = "";
    this.hidden = false;
  }}
  get textContent() {{
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join("");
  }}
  set textContent(val) {{
    const s = val == null ? "" : String(val);
    if (this.nodeType === 3) {{
      this._text = s;
      return;
    }}
    this.children = [];
    this.childNodes = [];
    if (s) this.append(new FakeNode(3, null, s));
  }}
  get childElementCount() {{ return this.children.length; }}
  setAttribute(k, v) {{ this.attrs.set(k, String(v)); }}
  getAttribute(k) {{ return this.attrs.has(k) ? this.attrs.get(k) : null; }}
  addEventListener(ev, fn) {{
    if (!this.listeners.has(ev)) this.listeners.set(ev, []);
    this.listeners.get(ev).push(fn);
  }}
  click() {{
    for (const fn of this.listeners.get("click") || []) fn({{ target: this }});
  }}
  append(...nodes) {{
    for (const n of nodes) {{
      if (n == null) continue;
      if (n.nodeType === 11) {{
        this.append(...n.childNodes);
        continue;
      }}
      const child = typeof n === "string" ? new FakeNode(3, null, n) : n;
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
    }}
  }}
  prepend(...nodes) {{
    for (let i = nodes.length - 1; i >= 0; i--) {{
      const n = nodes[i];
      if (n == null) continue;
      const child = typeof n === "string" ? new FakeNode(3, null, n) : n;
      this.childNodes.unshift(child);
      if (child.nodeType === 1) this.children.unshift(child);
    }}
  }}
  findAll(pred, out = []) {{
    if (this.nodeType === 1 && pred(this)) out.push(this);
    for (const c of this.children) c.findAll(pred, out);
    return out;
  }}
  hasClass(cls) {{
    return this.className.split(/\\s+/).includes(cls);
  }}
}}

globalThis.document = {{
  createElement(tag) {{ return new FakeNode(1, tag); }},
  createTextNode(txt) {{ return new FakeNode(3, null, String(txt)); }},
  createDocumentFragment() {{ return new FakeNode(11, null); }},
}};

const prototypes = {{
  entities: [
    {{ n: "steel-chest", t: "container", l: "Steel chest" }},
    {{ n: "warehouse-basic", t: "container", l: "Warehouse" }},
    {{ n: "storage-tank", t: "storage-tank", l: "Storage tank" }},
    {{ n: "requester-chest", t: "logistic-container", l: "Requester chest" }},
    {{ n: "infinity-chest", t: "infinity-container", l: "Infinity chest" }},
    {{ n: "linked-chest", t: "linked-container", l: "Linked chest" }},
    {{ n: "proxy-container", t: "proxy-container", l: "Proxy container" }},
    {{ n: "cargo-wagon", t: "cargo-wagon", l: "Cargo wagon" }},
    {{ n: "locomotive", t: "locomotive", l: "Locomotive" }},
    {{ n: "fluid-wagon", t: "fluid-wagon", l: "Fluid wagon" }},
    {{ n: "chemical-plant", t: "assembling-machine", l: "Chemical plant" }},
  ],
  items: {{
    "iron-plate": {{ l: "Iron plate", ss: 100 }},
    "copper-plate": {{ l: "Copper plate", ss: 100 }},
    "electronic-circuit": {{ l: "Electronic circuit", ss: 200 }},
    "steel-plate": {{ l: "Steel plate", ss: 100 }},
  }},
  fluids: {{
    water: {{ l: "Water", c: "#38bdf8" }},
    "crude-oil": {{ l: "Crude oil", c: "#475569" }},
    "petroleum-gas": {{ l: "Petroleum gas", c: "#a855f7" }},
  }},
  recipes: {{}},
  signals: {{}},
  qualities: {{ rare: {{ l: "Rare", c: "#3b82f6" }} }},
  icon_paths: {{}},
}};

const baseSurface = {{
  index: 1,
  fluid_segments: {{
    "501": {{ name: "water", amt: 32500, temp: 15, cap: 75000 }},
    "502": {{ amt: 0, cap: 50000 }},
  }},
  logistic_networks: [],
  trains: {{
    "7": {{
      id: 7,
      grp: "Iron Express",
      state: "wait_station",
      man: false,
      cars: [901, 902, 903],
      car_list: [
        [901, "locomotive", "locomotive", 10.0, 20.0],
        [902, "cargo-wagon", "cargo-wagon", 17.0, 20.0],
        [903, "fluid-wagon", "fluid-wagon", 24.0, 20.0],
      ],
      it: [["iron-plate", 1600]],
      fl: {{ water: 25000 }},
      sched: {{ cur: 1, recs: [{{ st: "Iron Load", wait: [{{ tp: "full" }}] }}] }},
    }},
  }},
}};

const jumps = [];
const baseCtx = {{
  prototypes,
  surface: baseSurface,
  iconsBase: "/icons/",
  routes: null,
  onClose: () => {{}},
  onJump: (x, y, u) => jumps.push([x, y, u]),
  onCopyLink: () => {{}},
  onHighlightRecipe: () => {{}},
}};

// 1. Loading state indicator
const cLoad = document.createElement("div");
renderInspector(
  cLoad,
  {{ kind: "entity", ent: [1, 0, 5, 5, 0, 4, null], proto: prototypes.entities[0] }},
  null,
  {{ ...baseCtx, loadingDetail: true }},
);
assert.equal(cLoad.findAll((n) => n.hasClass("insp-loading")).length, 1);

// 2. Barred + filtered chest with >30 distinct filters + stranded item + spoilage/health
const cChest = document.createElement("div");
const flt35 = Array.from({{ length: 35 }}, (_, i) => ({{ slot: i + 1, name: i === 0 ? "iron-plate" : `mod-item-${{i}}` }}));
renderInspector(
  cChest,
  {{ kind: "entity", ent: [10, 0, 5, 5, 0, 4, null], proto: prototypes.entities[0] }},
  {{
    st: "normal",
    inv: {{
      chest: {{
        sz: 48,
        bar: 36,
        flt: flt35,
        it: [["iron-plate", 150]],
        sl: [
          [1, "iron-plate", 100, "", {{ sp: 0.3, hp: 0.7 }}],
          [40, "iron-plate", 50],
        ],
      }},
    }},
  }},
  baseCtx,
);
assert.equal(cChest.findAll((n) => n.tagName === "PROGRESS" && n.hasClass("cap-progress")).length, 1);
assert.equal(cChest.findAll((n) => n.hasClass("cap-blocked-zone")).length, 1);
assert.equal(cChest.findAll((n) => n.hasClass("slot-cell")).length, 48);
assert.equal(cChest.findAll((n) => n.hasClass("slot-cell") && n.hasClass("is-blocked")).length, 12);
assert.equal(cChest.findAll((n) => n.hasClass("slot-cell") && n.hasClass("is-filtered")).length, 35);
assert.equal(cChest.findAll((n) => n.hasClass("slot-blocked-corner")).length, 1);
assert.equal(cChest.findAll((n) => n.hasClass("slot-freshness")).length, 1);
assert.equal(cChest.findAll((n) => n.hasClass("slot-health")).length, 1);
const fltSummary = cChest.findAll((n) => n.hasClass("inv-filter-summary"))[0];
assert.equal(fltSummary.findAll((n) => n.hasClass("io-chip")).length, 35, "All 35 filter groups must render without truncation");
assert.match(cChest.textContent, /Blocked: 12 slots \\(bar at 36\\/48\\)/);
assert.match(cChest.textContent, /1 occupied behind bar/);

// 3. Large modded warehouse (>60 slots): totals inline, slot grid inside <details class="insp-details inv-grid-disclosure">
const cWh = document.createElement("div");
renderInspector(
  cWh,
  {{ kind: "entity", ent: [11, 1, 10, 10, 0, 4, null], proto: prototypes.entities[1] }},
  {{
    inv: {{
      chest: {{
        sz: 128,
        it: [["copper-plate", 500]],
        sl: Array.from({{ length: 5 }}, (_, i) => [i + 1, "copper-plate", 100]),
      }},
    }},
  }},
  baseCtx,
);
const disclosures = cWh.findAll((n) => n.tagName === "DETAILS" && n.hasClass("inv-grid-disclosure"));
assert.equal(disclosures.length, 1);
assert.equal(disclosures[0].findAll((n) => n.hasClass("slot-grid-scroll")).length, 1);
assert.equal(disclosures[0].findAll((n) => n.hasClass("slot-cell")).length, 128);
assert.equal(cWh.findAll((n) => n.hasClass("inv-totals")).length, 1);
assert.match(cWh.textContent, /500 \\/ 12,800 items/);

// 4. Empty tank + partial tank with pipeline segment + building fluid ports
const cEmptyTank = document.createElement("div");
renderInspector(
  cEmptyTank,
  {{ kind: "entity", ent: [20, 2, 15, 15, 0, 4, null], proto: prototypes.entities[2] }},
  {{ fl: [{{ i: 1, cap: 25000, seg: 502 }}] }},
  baseCtx,
);
assert.match(cEmptyTank.textContent, /Fluid Storage/);
assert.match(cEmptyTank.textContent, /Empty tank/);
assert.match(cEmptyTank.textContent, /0 \\/ 25\\.0k \\(0%\\)/);
assert.match(cEmptyTank.textContent, /Pipeline #502: 0 \\/ 50\\.0k \\(0%\\)/);

const cFullTank = document.createElement("div");
renderInspector(
  cFullTank,
  {{ kind: "entity", ent: [21, 2, 16, 15, 0, 4, null], proto: prototypes.entities[2] }},
  {{ fl: [{{ i: 1, name: "water", amt: 12500, cap: 25000, temp: 15, filt: "water", prod: "io", seg: 501 }}] }},
  baseCtx,
);
assert.match(cFullTank.textContent, /Water/);
assert.match(cFullTank.textContent, /Filter: Water/);
assert.match(cFullTank.textContent, /In\\/Out/);
assert.match(cFullTank.textContent, /15°C/);
assert.match(cFullTank.textContent, /12\\.5k \\/ 25\\.0k \\(50%\\)/);
assert.match(cFullTank.textContent, /Pipeline #501: 32\\.5k \\/ 75\\.0k \\(43%\\)/);
assert.equal(cFullTank.findAll((n) => n.tagName === "PROGRESS" && n.hasClass("fluid-progress")).length, 2);

// 5. Requester chest with rfb, circuit set_requests, sfilt, trash point, min-max ranges, import_from
const cReq = document.createElement("div");
renderInspector(
  cReq,
  {{ kind: "entity", ent: [30, 3, 20, 20, 0, 4, null], proto: prototypes.entities[3] }},
  {{
    rfb: true,
    sfilt: ["steel-plate", "rare"],
    cb: {{ tp: "logistic_container", flags: ["set_requests"] }},
    logi: [
      {{
        mode: "requester",
        trash: true,
        net: 4,
        sec: [
          {{
            grp: "Mall",
            act: true,
            mult: 2,
            flt: [
              {{ name: "iron-plate", min: 100, max: 100 }},
              {{ name: "copper-plate", min: 0, max: 500 }},
              {{ name: "electronic-circuit", min: 100, max: 500, imp: "vulcanus" }},
              {{ name: "steel-plate", min: 50 }},
            ],
          }},
          {{ grp: "", act: false, tp: "circuit_controlled", flt: [] }},
        ],
      }},
      {{ mode: "active_provider", net: 4 }},
    ],
  }},
  baseCtx,
);
assert.match(cReq.textContent, /Request from buffer chests/);
assert.match(cReq.textContent, /Requests set by circuit/);
assert.match(cReq.textContent, /Trash unrequested/);
assert.match(cReq.textContent, /Trash slots \\(auto-trashed to network\\)/);
assert.match(cReq.textContent, /= 100/);
assert.match(cReq.textContent, /≤ 500/);
assert.match(cReq.textContent, /100–500/);
assert.match(cReq.textContent, /≥ 50/);
assert.match(cReq.textContent, /from vulcanus/);
assert.match(cReq.textContent, /×2/);
assert.match(cReq.textContent, /Inactive/);

// 6. Special containers: infinity, linked, proxy (clickable jump)
const cSpec = document.createElement("div");
renderInspector(
  cSpec,
  {{ kind: "entity", ent: [40, 4, 1, 2, 0, 4, null], proto: prototypes.entities[4] }},
  {{
    inf: {{
      rm: true,
      flt: [
        {{ name: "iron-plate", count: 100, mode: "at-least" }},
        {{ name: "copper-plate", count: 200, mode: "exactly" }},
        {{ name: "steel-plate", count: 50, mode: "at-most" }},
      ],
    }},
    lid: 42,
    prx: {{ u: 10, n: "steel-chest", x: 5.5, y: 6.5, inv: "chest" }},
  }},
  baseCtx,
);
assert.match(cSpec.textContent, /Infinity Filter Configuration/);
assert.match(cSpec.textContent, /Remove unfiltered items/);
assert.match(cSpec.textContent, /≥ 100/);
assert.match(cSpec.textContent, /= 200/);
assert.match(cSpec.textContent, /≤ 50/);
assert.match(cSpec.textContent, /Link ID/);
assert.match(cSpec.textContent, /#42/);
const prxBtn = cSpec.findAll((n) => n.tagName === "BUTTON" && n.hasClass("jump-btn"))[0];
assert.ok(prxBtn, "Proxy container must render clickable jump button");
prxBtn.click();
assert.deepEqual(jumps[jumps.length - 1], [5.5, 6.5, 10]);

// 7. Train cargo wagon with carriage storage AND clickable consist switcher
const cTrain = document.createElement("div");
renderInspector(
  cTrain,
  {{ kind: "entity", ent: [902, 7, 17, 20, 0, 4, null], proto: prototypes.entities[7] }},
  {{
    tid: 7,
    inv: {{
      chest: {{
        sz: 40,
        bar: 20,
        it: [["iron-plate", 1600]],
        sl: Array.from({{ length: 16 }}, (_, i) => [i + 1, "iron-plate", 100]),
      }},
    }},
  }},
  baseCtx,
);
assert.match(cTrain.textContent, /Cargo Wagon/);
assert.match(cTrain.textContent, /1,600 \\/ 2,000 items \\(80%\\)/);
assert.match(cTrain.textContent, /Consist \\(3 carriages\\)/);
const carBtns = cTrain.findAll((n) => n.tagName === "BUTTON" && n.hasClass("carriage-btn"));
assert.equal(carBtns.length, 3);
assert.equal(carBtns[1].hasClass("is-current"), true);
assert.equal(carBtns[1].getAttribute("aria-current"), "true");
assert.equal(carBtns[2].hasClass("is-current"), false);
carBtns[2].click();
assert.deepEqual(jumps[jumps.length - 1], [24.0, 20.0, 903]);

// 8. Building module, input & output slots render compact shrink-wrapped grids without full-width progress bar bloat
const cBld = document.createElement("div");
renderInspector(
  cBld,
  {{ kind: "entity", ent: [501, 10, 30, 30, 0, 4, null], proto: prototypes.entities[10] }},
  {{
    inv: {{
      mod: {{ sz: 1 }},
      in: {{ sz: 2, it: [["iron-plate", 12], ["copper-plate", 8]], sl: [[1, "iron-plate", 12], [2, "copper-plate", 8]] }},
      out: {{ sz: 1, it: [["electronic-circuit", 4]], sl: [[1, "electronic-circuit", 4]] }},
    }},
  }},
  baseCtx,
);
assert.equal(cBld.findAll((n) => n.hasClass("inv-compact-row")).length, 3);
assert.equal(cBld.findAll((n) => n.hasClass("cap-bar-wrap")).length, 0);
const bldGrids = cBld.findAll((n) => n.hasClass("slot-grid"));
assert.equal(bldGrids.length, 3);
assert.equal(bldGrids.every((g) => g.hasClass("is-compact")), true);
assert.deepEqual(
  bldGrids.map((g) => g.style.getPropertyValue("--slot-cols")),
  ["1", "2", "1"],
);
assert.match(cBld.textContent, /20 items · 2\\/2 slots/);
assert.match(cBld.textContent, /4 items · 1\\/1 slots/);
console.log("RENDER_INSPECTOR_OK");
""",
    )
