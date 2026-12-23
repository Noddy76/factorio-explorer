"""Unit tests for map/spatial.js and map/chunk_cache.js train rendering logic via Node.js ESM."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

WEB_ROOT = Path(__file__).resolve().parents[1] / "src" / "factorio_explorer" / "web"
SPATIAL_JS = WEB_ROOT / "map" / "spatial.js"
CHUNK_CACHE_JS = WEB_ROOT / "map" / "chunk_cache.js"
RICHTEXT_JS = WEB_ROOT / "map" / "richtext.js"
TERRAIN_JS = WEB_ROOT / "map" / "terrain.js"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")


def test_spatial_and_chunk_cache_train_rendering(tmp_path: Path) -> None:
    runner = tmp_path / "run_train_tests.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ SpatialStore, chunkKey }} from {json.dumps(SPATIAL_JS.as_uri())};
import {{ AtlasPageManager, WorldChunkCache }} from {json.dumps(CHUNK_CACHE_JS.as_uri())};

// Minimal OffscreenCanvas shim so _getTintedMask can be tested directly in Node
class MockCanvas {{
  constructor(w, h) {{
    this.width = w;
    this.height = h;
    this._pixels = new Uint8ClampedArray(w * h * 4);
  }}
  getContext() {{
    const self = this;
    return {{
      clearRect() {{ self._pixels.fill(0); }},
      drawImage(src, sx, sy, sw, sh, dx, dy) {{
        for (let y = 0; y < sh; y++) {{
          for (let x = 0; x < sw; x++) {{
            const si = ((sy + y) * src.width + (sx + x)) * 4;
            const di = ((dy + y) * self.width + (dx + x)) * 4;
            self._pixels[di] = src._pixels[si];
            self._pixels[di + 1] = src._pixels[si + 1];
            self._pixels[di + 2] = src._pixels[si + 2];
            self._pixels[di + 3] = src._pixels[si + 3];
          }}
        }}
      }},
      getImageData() {{
        return {{ width: self.width, height: self.height, data: new Uint8ClampedArray(self._pixels) }};
      }},
      putImageData(imgData) {{
        self._pixels = new Uint8ClampedArray(imgData.data);
      }},
    }};
  }}
}}
globalThis.OffscreenCanvas = MockCanvas;

// Build synthetic 64-angle atlas manifest
const locoVariants = {{}};
const locoMasks = {{}};
const cwVariants = {{}};
const cwMasks = {{}};
const cwGhosts = {{}};
const sprites = {{}};
for (let i = 0; i < 64; i++) {{
  locoVariants[`r${{i}}`] = `locomotive@r${{i}}`;
  locoMasks[`r${{i}}`] = `mask:locomotive@r${{i}}`;
  sprites[`locomotive@r${{i}}`] = {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -1, wy: -2, ww: 2, wh: 4 }};
  sprites[`mask:locomotive@r${{i}}`] = {{ p: 0, x: 0, y: 0, w: 2, h: 1, wx: -1, wy: -2, ww: 2, wh: 4, ov: 1 }};

  const canon = i % 32;
  cwVariants[`r${{i}}`] = `cargo-wagon@r${{canon}}`;
  cwMasks[`r${{i}}`] = `mask:cargo-wagon@r${{canon}}`;
  cwGhosts[`r${{i}}`] = `ghost:cargo-wagon@r${{canon & ~1}}`;
  if (i < 32) {{
    sprites[`cargo-wagon@r${{i}}`] = {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -1, wy: -2, ww: 2, wh: 4 }};
    sprites[`mask:cargo-wagon@r${{i}}`] = {{ p: 0, x: 0, y: 0, w: 2, h: 1, wx: -1, wy: -2, ww: 2, wh: 4, ov: 1 }};
  }}
  if (i < 32 && i % 2 === 0) {{
    sprites[`ghost:cargo-wagon@r${{i}}`] = {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -1, wy: -2, ww: 2, wh: 4 }};
  }}
}}
sprites["train-stop@d4"] = {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -1, wy: -1, ww: 2, wh: 2 }};
sprites["mask:train-stop@d4"] = {{ p: 0, x: 0, y: 0, w: 2, h: 1, wx: -1, wy: -1, ww: 2, wh: 2, ov: 1 }};

const atlas = {{
  rolling_stock_angles: 64,
  entity_variants: {{
    locomotive: locoVariants,
    "cargo-wagon": cwVariants,
    "train-stop": {{ d4: "train-stop@d4" }},
  }},
  entity_masks: {{
    locomotive: locoMasks,
    "cargo-wagon": cwMasks,
    "train-stop": {{ d4: "mask:train-stop@d4" }},
  }},
  ghost_variants: {{
    "cargo-wagon": cwGhosts,
  }},
  sprites,
}};

const prototypes = {{
  entities: [
    {{ n: "locomotive", t: "locomotive", bw: 2, bh: 6, vss: -0.5, dc: [0.92, 0.07, 0, 1] }},
    {{ n: "cargo-wagon", t: "cargo-wagon", bw: 2, bh: 6, vss: -0.796875, dc: [0.43, 0.23, 0, 1] }},
    {{ n: "train-stop", t: "train-stop", bw: 2, bh: 2, dc: [0.95, 0, 0, 1] }},
  ],
}};

const store = new SpatialStore({{ region_size: 256 }}, prototypes, atlas);
store._prepareRegion({{
  rx: 0,
  ry: 0,
  chunks: [],
  ents: [
    // Real vertical locomotive with draw_data + custom semi-transparent colour
    [1, 0, 10.0, 10.5, 0, 0, {{ o: 0.5, dd: [10.0, 11.0, 0.5], col: "#33cc6680" }}],
    // Real curved cargo-wagon with draw_data and no custom col (uses proto.dc)
    [2, 1, 14.28, 17.27, 0, 0, {{ o: 0.4491, dd: [14.0, 18.0, 0.4375] }}],
    // Ghost vertical cargo-wagon without draw_data (uses vss fallback, no runtime mask)
    [3, 1, 20.0, 10.5, 0, 2, {{ o: 0.0 }}],
    // Elevated locomotive (elevH = 3.0 -> elevated bucket)
    [4, 0, 25.0, 10.5, 0, 0, {{ o: 0.25, dd: [25.0, 10.5, 0.25, 3.0] }}],
    // Train stop using prototype default red
    [5, 2, 6.0, 6.0, 4, 0, null],
  ],
  res: [],
  trees: [],
  wires: [],
}});

const cell = store.cellsByIntKey.get(chunkKey(0, 0));
assert.ok(cell, "cell (0,0) should exist");

const bldByU = new Map(cell.buildings.map((r) => [r.e[0], r]));
const elByU = new Map(cell.elevated.map((r) => [r.e[0], r]));

// 1. Real locomotive: uses dd position, 64-angle r32 mask, custom #33cc6680 colour
const r1 = bldByU.get(1);
assert.equal(r1.drawX, 10.0);
assert.equal(r1.drawY, 11.0);
assert.equal(r1.sp, sprites["locomotive@r32"]);
assert.equal(r1.spMaskKey, "mask:locomotive@r32");
assert.equal(r1.tintKey, "#33cc6680");
assert.ok(Math.abs(r1.tintRgba[3] - 128 / 255) < 1e-6);

// 2. Curved cargo-wagon: uses dd orientation 0.4375 -> r28, falls back to proto.dc
const r2 = bldByU.get(2);
assert.equal(r2.drawX, 14.0);
assert.equal(r2.drawY, 18.0);
assert.equal(r2.sp, sprites["cargo-wagon@r28"]);
assert.equal(r2.spMaskKey, "mask:cargo-wagon@r28");
assert.deepEqual(r2.tintRgba, [0.43, 0.23, 0, 1]);

// 3. Ghost vertical cargo-wagon: vss fallback shifts drawY by +0.796875, uses ghost sprite, no mask
const r3 = bldByU.get(3);
assert.equal(r3.drawX, 20.0);
assert.ok(Math.abs(r3.drawY - (10.5 + 0.796875)) < 1e-6);
assert.equal(r3.sp, sprites["ghost:cargo-wagon@r0"]);
assert.equal(r3.spMask, null);

// 4. Elevated locomotive bucketed into cell.elevated
const r4 = elByU.get(4);
assert.ok(r4, "elevated locomotive should be in cell.elevated");
assert.equal(r4.sp, sprites["locomotive@r16"]);

// 5. Train stop resolves mask and default red tint
const r5 = bldByU.get(5);
assert.equal(r5.spMaskKey, "mask:train-stop@d4");
assert.deepEqual(r5.tintRgba, [0.95, 0, 0, 1]);

// 6. Hit test at entity center hits locomotive
const hit = store.hitTest(10.0, 10.5, 32);
assert.ok(hit && hit.kind === "entity" && hit.ent[0] === 1);

// 7. WorldChunkCache._getTintedMask overlay and multiplicative LUT accuracy + caching
const cache = new WorldChunkCache(atlas);
const mockPage = new MockCanvas(2, 1);
// Pixel 0: greyscale 64 (m=0.25 < 0.5), alpha 128; Pixel 1: greyscale 192 (m=0.753 >= 0.5), alpha 200
mockPage._pixels.set([64, 64, 64, 128, 192, 192, 192, 200]);

const ovCanvas = cache._getTintedMask(
  {{ p: 0, x: 0, y: 0, w: 2, h: 1, ov: 1 }},
  "mask:locomotive@r0",
  mockPage,
  [0.95, 0.0, 0.0, 0.5],
  "#f2000080"
);
// Pixel 0: overlay(64/255, 0.95) = 2*(64/255)*0.95 = 0.4769 -> 122; alpha = round(128*0.5) = 64
assert.equal(ovCanvas._pixels[0], 122);
assert.equal(ovCanvas._pixels[1], 0);
assert.equal(ovCanvas._pixels[2], 0);
assert.equal(ovCanvas._pixels[3], 64);
// Pixel 1: overlay(192/255, 0.95) = 1 - 2*(63/255)*0.05 = 0.9753 -> 249; overlay(192/255, 0) = 1 - 2*(63/255)*1 = 0.5059 -> 129
assert.equal(ovCanvas._pixels[4], 249);
assert.equal(ovCanvas._pixels[5], 129);
assert.equal(ovCanvas._pixels[6], 129);
assert.equal(ovCanvas._pixels[7], 100);

// Cache hit returns identical canvas object
const ovCanvas2 = cache._getTintedMask(
  {{ p: 0, x: 0, y: 0, w: 2, h: 1, ov: 1 }},
  "mask:locomotive@r0",
  mockPage,
  [0.95, 0.0, 0.0, 0.5],
  "#f2000080"
);
assert.equal(ovCanvas, ovCanvas2);

// Multiplicative mode (!ov)
const mulCanvas = cache._getTintedMask(
  {{ p: 0, x: 0, y: 0, w: 2, h: 1 }},
  "mask:mk02@r0",
  mockPage,
  [1.0, 0.5, 0.0, 1.0],
  "#ff8000"
);
assert.equal(mulCanvas._pixels[0], 64);
assert.equal(mulCanvas._pixels[1], 32);
assert.equal(mulCanvas._pixels[2], 0);
assert.equal(mulCanvas._pixels[3], 128);

// 8. Unlimited atlas page bitmask test (pages 0, 30, 31, 32, 63, 64 — no 32-bit overflow!)
for (const pageIdx of [0, 30, 31, 32, 63, 64]) {{
  const spHigh = {{ p: pageIdx, x: 0, y: 0, w: 4, h: 4, wx: 0, wy: 0, ww: 1, wh: 1 }};
  const emptyPages = new Array(pageIdx + 1).fill(null);
  const st = cache._drawSprite(null, spHigh, [1, 0, 0, 0, 0, 0, null], 0, 0, 32, emptyPages, false);
  assert.equal(st, pageIdx + 1, `missing page ${{pageIdx}} should return 1-based index`);
  const bit = 1n << BigInt(st - 1);
  assert.ok(bit > 0n, `BigInt bit for page ${{pageIdx}} must stay positive`);
  // Verify invalidateAtlasPage hits only the matching page bit
  const dummyEntry = {{
    holder: {{ canvas: null, ctx: null }},
    pxSize: 128,
    bytes: 64,
    missingEntityMask: bit,
    missingIcon: false,
  }};
  cache._caches[0].set(12345, dummyEntry);
  cache._totalBytes = 64;
  assert.equal(cache.invalidateAtlasPage(pageIdx + 1, false), 0);
  assert.equal(cache.invalidateAtlasPage(pageIdx, false), 1);
  assert.equal(cache._caches[0].size, 0);
}}

// 9. Phase 2 tests: dynamic resource halo (titanium-rock 11.5-tile reach), floor/lower bucketing, shadow & train-stop top resolution
const atlasP2 = {{
  rolling_stock_angles: 64,
  entity_variants: {{
    "titanium-rock": {{ s0_v0: "titanium-rock@s0_v0" }},
    "rail-signal": {{ d0: "rail-signal@d0" }},
    "train-stop": {{ d4: "train-stop@d4", d4_top: "train-stop@d4_top" }},
  }},
  entity_shadows: {{
    "rail-signal": {{ d0: "shadow:rail-signal@d0" }},
    "train-stop": {{ d4: "shadow:train-stop@d4" }},
  }},
  entity_masks: {{
    "train-stop": {{ d4_top: "mask:train-stop@d4_top" }},
  }},
  sprites: {{
    "titanium-rock@s0_v0": {{ p: 0, x: 0, y: 0, w: 64, h: 64, wx: -11.5, wy: -10.5, ww: 23.0, wh: 21.0 }},
    "rail-signal@d0": {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "shadow:rail-signal@d0": {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "train-stop@d4": {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -1, wy: -1, ww: 2, wh: 2 }},
    "train-stop@d4_top": {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -1, wy: -2, ww: 2, wh: 2 }},
    "shadow:train-stop@d4": {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: 0, wy: -1, ww: 2, wh: 2 }},
    "mask:train-stop@d4_top": {{ p: 0, x: 0, y: 0, w: 2, h: 1, wx: -1, wy: -2, ww: 2, wh: 2, ov: 1 }},
  }},
}};
const protosP2 = {{
  entities: [
    {{ n: "titanium-rock", t: "resource", bw: 23, bh: 23, vc: 1, fc: 1 }},
    {{ n: "rail-signal", t: "rail-signal", bw: 1, bh: 1 }},
    {{ n: "train-stop", t: "train-stop", bw: 2, bh: 2, dc: [0.95, 0, 0, 1] }},
    {{ n: "fish", t: "fish", bw: 1, bh: 1 }},
    {{ n: "item-on-ground", t: "item-entity", bw: 1, bh: 1 }},
  ],
}};
const storeP2 = new SpatialStore({{ region_size: 256 }}, protosP2, atlasP2);
storeP2._prepareRegion({{
  rx: 0,
  ry: 0,
  chunks: [],
  ents: [
    [10, 1, 5.5, 5.5, 0, 0, null],
    [11, 2, 8.0, 8.0, 4, 0, null],
    [12, 3, 2.0, 2.0, 0, 0, null],
    [13, 4, 3.0, 3.0, 0, 0, {{ it: "item:iron-plate" }}],
  ],
  res: [[0, 12.0, 12.0, 10000]],
  trees: [],
  wires: [],
}});
assert.ok(storeP2.maxResHalo >= 12, `Expected maxResHalo >= 12 for titanium-rock, got ${{storeP2.maxResHalo}}`);
const cP2 = storeP2.cellsByIntKey.get(chunkKey(0, 0));
assert.equal(cP2.floor.length, 1, "rail-signal should bucket into cell.floor");
assert.equal(cP2.floor[0].spShadow, atlasP2.sprites["shadow:rail-signal@d0"]);
assert.equal(cP2.lower.length, 1, "fish should bucket into cell.lower");
assert.equal(cP2.items.length, 1, "item-entity should bucket into cell.items");
assert.equal(cP2.altEnts.length, 0, "item-entity and fish must not enter altEnts");
const tsRec = cP2.buildings[0];
assert.equal(tsRec.spTop, atlasP2.sprites["train-stop@d4_top"]);
assert.equal(tsRec.spTopMaskKey, "mask:train-stop@d4_top");
assert.equal(tsRec.spShadow, atlasP2.sprites["shadow:train-stop@d4"]);

// 10. Phase 1 source-pixel cached LUT tinting, half-res cache key, and byte-budget LRU tracking
let readbacks = 0;
class CountingMockCanvas {{
  constructor(w, h) {{
    this.width = w;
    this.height = h;
    this._pixels = new Uint8ClampedArray(w * h * 4);
  }}
  getContext() {{
    const self = this;
    return {{
      clearRect() {{ self._pixels.fill(0); }},
      drawImage() {{
        for (let i = 0; i < self._pixels.length; i += 4) {{
          self._pixels[i] = 200;
          self._pixels[i + 1] = 200;
          self._pixels[i + 2] = 200;
          self._pixels[i + 3] = 128;
        }}
      }},
      getImageData() {{
        readbacks++;
        return {{ width: self.width, height: self.height, data: new Uint8ClampedArray(self._pixels) }};
      }},
      putImageData(imgData) {{
        self._pixels = new Uint8ClampedArray(imgData.data);
      }},
    }};
  }}
}}
const prevOffscreen = globalThis.OffscreenCanvas;
globalThis.OffscreenCanvas = CountingMockCanvas;
try {{
  const tintCache = new WorldChunkCache(atlas);
  const srcPage = new CountingMockCanvas(2048, 2048);
  const treeMask = {{ p: 0, x: 0, y: 0, w: 64, h: 64, wx: -1, wy: -1, ww: 2, wh: 2 }};
  const t1 = tintCache._getTintedMask(treeMask, "mask:tree@v0", srcPage, [0.5, 0.75, 0.25, 1.0], "#80bf40", true);
  const t2 = tintCache._getTintedMask(treeMask, "mask:tree@v0", srcPage, [0.25, 0.5, 0.75, 0.5], "#4080bf80", true);
  assert.equal(t1.width, 32, "half-res tint mask should be 32x32");
  assert.equal(t1.height, 32);
  assert.equal(t1._pixels[0], 100);
  assert.equal(t1._pixels[1], 150);
  assert.equal(t1._pixels[2], 50);
  assert.equal(t1._pixels[3], 128);
  assert.equal(t2._pixels[3], 64);
  assert.equal(readbacks, 1, "source mask pixels extracted ONCE across multiple tint colors");
  assert.equal(tintCache._maskTintBytes, 2 * 32 * 32 * 4);
  tintCache.invalidateAtlasPage(0, false);
  assert.equal(tintCache._maskTintBytes, 0, "invalidateAtlasPage resets _maskTintBytes");
  assert.equal(tintCache._maskSrcCache.size, 0, "invalidateAtlasPage clears _maskSrcCache");
}} finally {{
  globalThis.OffscreenCanvas = prevOffscreen;
}}

console.log("ALL_TRAIN_JS_TESTS_PASSED");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    assert "ALL_TRAIN_JS_TESTS_PASSED" in proc.stdout


def test_phase5_alt_mode_richtext_and_mipmaps(tmp_path: Path) -> None:
    runner = tmp_path / "run_phase5_tests.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ SpatialStore, chunkKey }} from {json.dumps(SPATIAL_JS.as_uri())};
import {{ AtlasPageManager, WorldChunkCache }} from {json.dumps(CHUNK_CACHE_JS.as_uri())};
import {{ parseRichText }} from {json.dumps(RICHTEXT_JS.as_uri())};
import {{ TerrainPainter }} from {json.dumps(TERRAIN_JS.as_uri())};

class MockCanvas {{
  constructor(w, h) {{
    this.width = w;
    this.height = h;
    this.draws = [];
  }}
  getContext() {{
    const self = this;
    return {{
      clearRect() {{}},
      drawImage(...args) {{ self.draws.push(args); }},
    }};
  }}
}}
globalThis.OffscreenCanvas = MockCanvas;

// 1. Rich-text quality preservation
const toks = parseRichText("[item=iron-plate,quality=epic] Drop [fluid=water]");
assert.equal(toks[0].type, "icon");
assert.equal(toks[0].cat, "item");
assert.equal(toks[0].name, "iron-plate");
assert.equal(toks[0].quality, "epic");
assert.equal(toks[2].cat, "fluid");
assert.equal(toks[2].quality || null, null);

// 2. SpatialStore Phase 5 Alt-mode resolution: pump drops centered droplet; splitter/chest/inserter/drill resolve
const icons = {{
  "item:iron-plate": {{ p: 0, x: 0, y: 0, w: 64, h: 64 }},
  "item:copper-plate": {{ p: 0, x: 64, y: 0, w: 64, h: 64 }},
  "item:speed-module": {{ p: 0, x: 128, y: 0, w: 64, h: 64 }},
  "fluid:water": {{ p: 0, x: 192, y: 0, w: 64, h: 64 }},
  "quality:rare": {{ p: 0, x: 256, y: 0, w: 64, h: 64 }},
}};
const protos = {{
  entities: [
    {{ n: "pump", t: "pump", bw: 1, bh: 2 }},
    {{ n: "storage-tank", t: "storage-tank", bw: 3, bh: 3 }},
    {{ n: "splitter", t: "splitter", bw: 2, bh: 1 }},
    {{ n: "iron-chest", t: "container", bw: 1, bh: 1 }},
    {{ n: "bulk-inserter", t: "inserter", bw: 1, bh: 1 }},
    {{ n: "electric-mining-drill", t: "mining-drill", bw: 3, bh: 3, vtp: [0, -1.85] }},
    {{ n: "assembling-machine-2", t: "assembling-machine", bw: 3, bh: 3 }},
  ],
}};
const store = new SpatialStore({{ region_size: 256 }}, protos, {{ icons, sprites: {{}}, entity_variants: {{}} }});
store._prepareRegion({{
  rx: 0,
  ry: 0,
  chunks: [],
  ents: [
    [1, 0, 2, 2, 0, 0, {{ fl: "water" }}],
    [2, 1, 5, 5, 0, 0, {{ fl: "water" }}],
    [3, 2, 8, 8, 0, 0, {{ sp: ["l", "r", "iron-plate", "rare"] }}],
    [4, 3, 11, 11, 0, 0, {{ it: "item:iron-plate", its: [["item:iron-plate", "rare"], "item:copper-plate"] }}],
    [5, 4, 14, 14, 0, 0, {{ flt: ["iron-plate", "copper-plate"], bl_f: 1 }}],
    [6, 5, 18, 18, 8, 0, null],
    [7, 6, 22, 22, 0, 0, {{ mods: [["speed-module", "rare"]] }}],
  ],
  res: [],
  trees: [],
  wires: [],
}});
const cell = store.cellsByIntKey.get(chunkKey(0, 0));
const byU = new Map([...cell.buildings, ...cell.altEnts].map((r) => [r.e[0], r]));
assert.equal(byU.get(1).altIcon, null, "pump must NOT get centered fluid droplet");
assert.equal(byU.get(2).altIcon, icons["fluid:water"], "storage-tank gets centered fluid droplet");
assert.equal(byU.get(3).altIcon, null, "splitter uses altSplitter instead of centered altIcon");
assert.equal(byU.get(3).altSplitter.filterIcon, icons["item:iron-plate"]);
assert.equal(byU.get(3).altSplitter.filterQual, icons["quality:rare"]);
assert.equal(byU.get(4).altItems.length, 2);
assert.equal(byU.get(4).altItems[0].qualIcon, icons["quality:rare"]);
assert.equal(byU.get(5).altFilters.length, 2);
assert.equal(byU.get(5).altBlacklist, true);
assert.ok(cell.altEnts.some((r) => r.e[0] === 6), "dry mining drill with vtp enters altEnts");
assert.equal(byU.get(7).altModules[0].icon, icons["item:speed-module"]);
assert.equal(byU.get(7).altModules[0].qualIcon, icons["quality:rare"]);

// 3. TerrainPainter isolated per-swatch mip pyramid (step-by-step halving from 256 -> 128 -> 64 -> 32)
const tp = new TerrainPainter({{}});
const mockPage = new MockCanvas(2048, 2048);
const sw = {{ p: 0, x: 64, y: 64, w: 256, h: 256 }};
assert.equal(tp._getSwatchMip(sw, 4, 64, mockPage), null, "64px/tile uses native full-res swatch");
const mip8 = tp._getSwatchMip(sw, 4, 8, mockPage);
assert.ok(mip8, "8px/tile builds isolated 32x32 mip canvas");
assert.equal(mip8.width, 32);
assert.equal(mip8.height, 32);
tp.invalidateAtlasPage(0);
assert.equal(tp._swatchMips.size, 0, "invalidateAtlasPage clears affected swatch mips");

// 4. Phase 6 spatial checks: elevated rail-signal, cliff orientation, loader ld_t, giant resource no rvp jitter, elevated train hitTest
const atlasP6 = {{
  rolling_stock_angles: 64,
  entity_variants: {{
    "rail-signal": {{ d0_s0: "sig@g", d0_el_s1: "sig@el_red" }},
    cliff: {{ o_north_to_south: "cliff@ns", default: "cliff@ns" }},
    loader: {{ d4_o_base: "ld@b", d4_o_top: "ld@t" }},
    "titanium-rock": {{ s0_v0: "ti@0" }},
    locomotive: {{ r0: "loco@0", sl0: "loco@sl0" }},
  }},
  sprites: {{
    "sig@g": {{ p: 0, x: 0, y: 0, w: 8, h: 8, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "sig@el_red": {{ p: 0, x: 0, y: 0, w: 8, h: 8, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "cliff@ns": {{ p: 0, x: 0, y: 0, w: 16, h: 16, wx: -1, wy: -1, ww: 2, wh: 2 }},
    "ld@b": {{ p: 0, x: 0, y: 0, w: 8, h: 8, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "ld@t": {{ p: 0, x: 0, y: 0, w: 8, h: 8, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "ti@0": {{ p: 0, x: 0, y: 0, w: 64, h: 64, wx: -11.5, wy: -10.5, ww: 23, wh: 21 }},
    "loco@0": {{ p: 0, x: 0, y: 0, w: 8, h: 16, wx: -1, wy: -2, ww: 2, wh: 4 }},
    "loco@sl0": {{ p: 0, x: 0, y: 0, w: 8, h: 16, wx: -1, wy: -2, ww: 2, wh: 4 }},
  }},
}};
const protosP6 = {{
  entities: [
    {{ n: "rail-signal", t: "rail-signal", bw: 1, bh: 1 }},
    {{ n: "cliff", t: "cliff", bw: 2, bh: 2 }},
    {{ n: "loader", t: "loader", bw: 1, bh: 2 }},
    {{ n: "titanium-rock", t: "resource", bw: 23, bh: 23, rvp: 1, vc: 1, fc: 1 }},
    {{ n: "locomotive", t: "locomotive", bw: 2, bh: 6 }},
  ],
}};
const storeP6 = new SpatialStore({{ region_size: 256 }}, protosP6, atlasP6);
storeP6._prepareRegion({{
  rx: 0,
  ry: 0,
  chunks: [],
  ents: [
    [101, 0, 5, 5, 0, 0, {{ rl: 1, sst: 1 }}],
    [102, 1, 9, 9, 0, 0, {{ co: "north_to_south" }}],
    [103, 2, 12, 12, 4, 0, {{ ld_t: "o" }}],
    [104, 4, 20, 20, 0, 0, {{ dd: [20, 18.5, 0, 1.5] }}],
  ],
  res: [[3, 15.5, 15.5, 50000]],
  trees: [],
  wires: [],
}});
const c6 = storeP6.cellsByIntKey.get(chunkKey(0, 0));
assert.equal(c6.floor.length, 0, "elevated rail-signal must not bucket in cell.floor");
const elSig = c6.elevated.find((r) => r.e[0] === 101);
assert.ok(elSig, "elevated rail-signal must bucket in cell.elevated");
assert.equal(elSig.sp, atlasP6.sprites["sig@el_red"]);
assert.equal(c6.ground[0].sp, atlasP6.sprites["cliff@ns"]);
assert.equal(c6.ugBelts[0].spBase, atlasP6.sprites["ld@b"]);
assert.equal(c6.ugBelts[0].spTop, atlasP6.sprites["ld@t"]);
assert.equal(c6.res[0].wx, 15.5, "giant multi-tile resource must not get rvp jitter");
assert.equal(c6.res[0].wy, 15.5);
const rampLoco = c6.elevated.find((r) => r.e[0] === 104);
assert.equal(rampLoco.sp, atlasP6.sprites["loco@sl0"], "sloped rolling stock on ramp selects sl0 sprite");
const hitRamp = storeP6.hitTest(20, 18.5, 32);
assert.ok(hitRamp && hitRamp.ent[0] === 104, "elevated rolling stock hitTest uses drawX/drawY");

// 5. Phase 1 perf tests: decorative rlGroup pre-split, alertEnts split, wire spatial bucketing, GPU mask compositing & byte-budget LRU
const atlasP1 = {{
  decoratives: {{
    "sand-decal": ["deco:sand-decal@0"],
    "green-grass": ["deco:green-grass@0"],
    "small-rock": ["deco:small-rock@0"],
  }},
  sprites: {{
    "deco:sand-decal@0": {{ p: 0, x: 0, y: 0, w: 32, h: 32, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "deco:green-grass@0": {{ p: 0, x: 0, y: 0, w: 32, h: 32, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
    "deco:small-rock@0": {{ p: 0, x: 0, y: 0, w: 32, h: 32, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
  }},
  icons,
}};
const protosP1 = {{
  entities: [
    {{ n: "assembling-machine-2", t: "assembling-machine", bw: 3, bh: 3 }},
    {{ n: "giant-py-machine", t: "assembling-machine", bw: 9, bh: 9, ids: {{ sc: 2.0 }} }},
  ],
  decoratives: {{
    "sand-decal": {{ rl: "decals" }},
    "green-grass": {{ rl: "decorative" }},
    "small-rock": {{ rl: "object" }},
  }},
}};
const storeP1 = new SpatialStore({{ region_size: 256 }}, protosP1, atlasP1);
storeP1.setSurface({{
  index: 1,
  regions: ["r_0_0"],
  decorative_palette: ["sand-decal", "green-grass", "small-rock"],
}});
storeP1._prepareRegion({{
  rx: 0,
  ry: 0,
  chunks: [],
  ents: [
    // Normal machine with recipe (needs ppt >= 7.06 -> NOT lowZoomAlt) and NO alert
    [201, 0, 10, 10, 0, 0, {{ rcp: "iron-plate" }}],
    // Normal machine with NO_POWER alert (flags & 32)
    [202, 0, 14, 14, 0, 32, null],
    // Giant machine with ids.sc=2.0 and recipe (draws even at z4 -> lowZoomAlt)
    [203, 1, 20, 20, 0, 0, {{ it: "item:iron-plate" }}],
  ],
  res: [],
  trees: [],
  decos: [[0, 0, [0, 1, 2, 1, 1, 3, 4, 2, 2, 5, 6, 1]]],
  wires: [
    // Short single-cell copper wire in cell (0,0)
    [2, 2, 10, 10, 2, 10, 11, 0],
    // Long multi-cell red wire spanning cell (0,0) -> (1,0)
    [28, 10, 40, 10, 0, 12, 13, 0],
  ],
}});
const cP1 = storeP1.cellsByIntKey.get(chunkKey(0, 0));
const cP1Right = storeP1.cellsByIntKey.get(chunkKey(1, 0));
assert.deepEqual(cP1.decos0, [0, 1, 2, 1], "decals pre-split into decos0");
assert.deepEqual(cP1.decos1, [1, 3, 4, 2], "decorative pre-split into decos1");
assert.deepEqual(cP1.decos2, [2, 5, 6, 1], "object decos pre-split into decos2");
assert.equal(cP1.alertEnts.length, 1, "only alert entity enters alertEnts");
assert.equal(cP1.alertEnts[0].e[0], 202);
assert.equal(cP1.lowZoomAltEnts.length, 1, "giant ids.sc=2.0 entity enters lowZoomAltEnts");
assert.equal(cP1.lowZoomAltEnts[0].e[0], 203);
assert.equal(cP1.copperWires.length, 1);
assert.equal(cP1.copperWires[0].multiCell, false);
assert.equal(cP1.redWires.length, 1);
assert.equal(cP1.redWires[0].multiCell, true);
assert.equal(cP1Right.redWires.length, 1);
assert.equal(cP1.redWires[0], cP1Right.redWires[0], "multi-cell wire shares identical record across cells");

// Verify sw._mips attached directly on swatch object and cleared by invalidateAtlasPage
assert.equal(sw._mips, null, "invalidateAtlasPage clears sw._mips directly");

// 6. Phase 3 lazy tiered streaming tests: AtlasPageManager & SpatialStore.evictRegions
const p3Atlas = {{
  entity_pages: ["sprites-0.webp", "sprites-1.webp", "sprites-2.webp"],
  entity_lod_pages: ["sprites-lod-0.webp", "sprites-lod-1.webp", "sprites-lod-2.webp"],
  sprites: {{
    "ent@0": {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: -0.5, wy: -0.5, ww: 1, wh: 1 }},
  }},
}};
let readyCalls = [];
const pm = new AtlasPageManager(
  p3Atlas,
  (hdMask, lodMask) => readyCalls.push({{ hdMask, lodMask }}),
  {{ maxHdPages: 2, coalesceMs: 10 }}
);
// Track requested URLs without actually hitting the network
const reqLog = [];
pm.setAtlasBase("/atlas/");
pm._fetchPage = (pageIdx, isHd, priority) => {{
  reqLog.push({{ pageIdx, isHd, priority }});
  pm._inFlight = Math.max(0, pm._inFlight - 1);
  (isHd ? pm._hdLoading : pm._lodLoading)[pageIdx] = 0;
}};

// At low zoom (wantHd = false), resolvePage requests ONLY LOD, never HD
const rLodMiss = pm.resolvePage(0, false);
assert.equal(rLodMiss.page, null);
assert.equal(rLodMiss.missing, true);
assert.equal(reqLog.length, 1);
assert.equal(reqLog[0].isHd, false, "tilePx <= 16 must request LOD page, never HD");

// Populate LOD page 0: now low-zoom returns scale=0.5, missing=false
const fakeLod0 = {{ width: 1024, height: 1024, closed: false, close() {{ this.closed = true; }} }};
pm.lodPages[0] = fakeLod0;
pm._lodLoadedCount = 1;
const rLodHit = pm.resolvePage(0, false);
assert.equal(rLodHit.page, fakeLod0);
assert.equal(rLodHit.scale, 0.5);
assert.equal(rLodHit.missing, false);

// At close zoom (wantHd = true), resolvePage returns LOD placeholder with missing=true AND requests HD
reqLog.length = 0;
const rHdPlaceholder = pm.resolvePage(0, true);
assert.equal(rHdPlaceholder.page, fakeLod0, "HD miss must fall back to ready LOD placeholder");
assert.equal(rHdPlaceholder.scale, 0.5);
assert.equal(rHdPlaceholder.missing, true);
assert.equal(reqLog.length, 1);
assert.equal(reqLog[0].isHd, true, "wantHd = true must request HD page");

// _drawSprite with LOD placeholder returns -(p + 2) (not > 0) so callers do not overdraw fallback
const p3Cache = new WorldChunkCache(p3Atlas);
const dummyCanvas = new MockCanvas(16, 16);
const dummyCtx = dummyCanvas.getContext("2d");
const stPlaceholder = p3Cache._drawSprite(
  dummyCtx,
  {{ p: 0, x: 0, y: 0, w: 4, h: 4, wx: 0, wy: 0, ww: 1, wh: 1 }},
  [1, 0, 0, 0, 0, 0, null],
  0,
  0,
  32,
  {{ resolvePage: () => ({{ page: new MockCanvas(8, 8), scale: 0.5, missing: true }}) }},
  false
);
assert.equal(stPlaceholder, -2, "LOD placeholder must return -(pageIdx + 2)");

// HD LRU eviction closes oldest HD bitmap outside active 4-frame protection window
const makeBmp = () => ({{ width: 2048, height: 2048, closed: false, close() {{ this.closed = true; }} }});
const hd0 = makeBmp(), hd1 = makeBmp(), hd2 = makeBmp();
pm.hdPages[0] = hd0; pm._hdLastFrame[0] = 1; pm._hdLoadedCount = 1;
pm.hdPages[1] = hd1; pm._hdLastFrame[1] = 2; pm._hdLoadedCount = 2;
pm._frameId = 20;
pm.hdPages[2] = hd2; pm._hdLastFrame[2] = 20; pm._hdLoadedCount = 3;
pm._evictHdIfNeeded();
assert.equal(pm.hdPages[0], null, "oldest HD page 0 evicted");
assert.equal(hd0.closed, true, "evicted HD ImageBitmap.close() called");
assert.equal(pm.hdPages[1], hd1, "page 1 kept within maxHdPages=2");
assert.equal(pm.hdPages[2], hd2, "newest page 2 kept");
assert.equal(pm._hdLoadedCount, 2);

// SpatialStore.evictRegions evicts oldest non-visible region + its cells + chunks
const storeEvict = new SpatialStore({{ region_size: 256 }}, protosP1, atlasP1);
storeEvict.maxRegions = 2;
for (let rx = 0; rx < 3; rx++) {{
  const prep = storeEvict._prepareRegion({{
    rx,
    ry: 0,
    chunks: [[rx * 8, 0, [[0, 1024]]]],
    ents: [[300 + rx, 0, rx * 256 + 4, 4, 0, 0, null]],
    res: [],
    trees: [],
    wires: [],
  }});
  const rk = storeEvict.regionKey(rx, 0);
  storeEvict.regions.set(rk, prep);
  storeEvict.chunksByIntKey.set(chunkKey(rx * 8, 0), prep.chunks[0].grid);
}}
// Touch region 0 so region 1 becomes LRU oldest
storeEvict.getRegion(0, 0);
const evictedCount = storeEvict.evictRegions(new Set([storeEvict.regionKey(0, 0), storeEvict.regionKey(2, 0)]));
assert.equal(evictedCount, 1);
assert.equal(storeEvict.regions.has("1,0"), false, "LRU region 1,0 evicted");
assert.equal(storeEvict.getChunkGrid(8, 0), null, "evicted region chunk grid removed");
assert.equal(storeEvict.getCell(8, 0), null, "evicted region cell removed");
assert.ok(storeEvict.regions.has("0,0") && storeEvict.regions.has("2,0"), "kept regions intact");

// 7. Phase 4 compact region extraction (worker) + installation (main thread) & eviction
const workerStore = new SpatialStore({{ region_size: 256 }}, protosP1, atlasP1);
workerStore.collectCompact = true;
workerStore.setSurface({{
  index: 1,
  regions: ["r_0_0"],
  decorative_palette: ["sand-decal", "green-grass", "small-rock"],
}});
const workerPrepared = workerStore._prepareRegion({{
  rx: 0,
  ry: 0,
  chunks: [[0, 0, [[0, 1024]]], [1, 0, [[0, 1024]]]],
  ents: [
    [201, 0, 10, 10, 0, 0, {{ it: "item:iron-plate" }}],
    [202, 0, 14, 14, 0, 32, null],
    [203, 1, 20, 20, 0, 0, {{ it: "item:iron-plate" }}],
  ],
  res: [],
  trees: [],
  decos: [[0, 0, [0, 1, 2, 1]]],
  wires: [[2, 2, 10, 10, 2, 10, 11, 0]],
}});
assert.ok(workerPrepared.compact, "worker collectCompact emits compact region payload");
assert.equal(workerPrepared.compact.chunkCoords.length, 4);
assert.equal(workerPrepared.compact.altEntries.length, 3);
assert.equal("decos" in workerPrepared.compact, false, "compact payload strips decos");
assert.equal("trees" in workerPrepared.compact, false, "compact payload strips trees");

const mainStore = new SpatialStore({{ region_size: 256 }}, protosP1, atlasP1);
mainStore.maxRegions = 0;
mainStore.setSurface({{ index: 1, regions: ["r_0_0"] }});
const installed = mainStore.installCompactRegion(workerPrepared.compact);
assert.equal(installed.byUnit.get(201)[0], 201);
assert.equal(mainStore.getChunkGrid(0, 0), 1, "compact install marks chunk grid present without 1024-tile Uint16Array");
assert.equal(mainStore.getChunkGrid(1, 0), 1);
const mCell = mainStore.getCell(0, 0);
assert.equal(mCell.altEnts.length, 3);
assert.equal(mCell.alertEnts.length, 1);
assert.equal(mCell.lowZoomAltEnts.length, 1);
assert.equal(mCell.copperWires.length, 1);
assert.equal(mCell.decos, null, "main thread does not store decorative arrays");
const mHit = mainStore.hitTest(10, 10, 32);
assert.ok(mHit && mHit.ent[0] === 201, "hitTest works on compact region");
const evictedKeys = [];
assert.equal(mainStore.evictRegions(new Set(), evictedKeys), 1, "evictRegions handles compact chunkCoords");
assert.deepEqual(evictedKeys, ["0,0"], "evictRegions populates outEvictedKeys for worker sync");
assert.equal(mainStore.getChunkGrid(0, 0), null, "compact eviction clears chunk sentinel");
assert.equal(mainStore.getCell(0, 0), null, "compact eviction clears cell");
assert.equal(workerStore.evictRegionByKey("0,0"), false, "uninstalled worker region returns false");
workerStore.regions.set("0,0", workerPrepared);
assert.equal(workerStore.evictRegionByKey("0,0"), true, "worker evictRegionByKey removes exact synced region");

console.log("ALL_PHASE5_JS_TESTS_PASSED");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    assert "ALL_PHASE5_JS_TESTS_PASSED" in proc.stdout
