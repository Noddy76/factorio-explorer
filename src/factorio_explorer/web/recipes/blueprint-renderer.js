/**
 * Interactive Dual-Mode (Real Factorio Sprites + Schematic CAD) Blueprint Renderer
 * for Flow Builder's expandable Example Blueprint card.
 *
 * Uses the shared dual-canvas `createCanvasStage` viewport (`base` + `overlay`) and
 * lazy-loads only the WebP sprite atlas pages referenced by the active blueprint.
 */

import { createCanvasStage } from "../shared/canvas_stage.js";
import { isAtlasPageReady } from "../shared/atlas.js";

const DIR_VEC = {
  0: [0, -1],
  4: [1, 0],
  8: [0, 1],
  12: [-1, 0],
};
const DIR_BIT = { 0: 1, 4: 2, 8: 4, 12: 8 };

// Curated Factorio / Pyanodons recognizable material colors (fallback uses stable HSL hash)
const KNOWN_COLORS = {
  "fluid:water": "#38bdf8",
  "fluid:steam": "#cbd5e1",
  "fluid:crude-oil": "#334155",
  "fluid:heavy-oil": "#ea580c",
  "fluid:light-oil": "#f59e0b",
  "fluid:petroleum-gas": "#c084fc",
  "fluid:sulfuric-acid": "#eab308",
  "fluid:lubricant": "#22c55e",
  "fluid:syngas": "#a855f7",
  "fluid:coal-gas": "#fde047",
  "fluid:tar": "#475569",
  "fluid:creosote": "#78350f",
  "fluid:flue-gas": "#94a3b8",
  "fluid:molten-iron": "#f97316",
  "fluid:molten-copper": "#fb923c",
  "fluid:molten-glass": "#fcd34d",
  "fluid:molten-steel": "#ef4444",
  "fluid:molten-aluminium": "#e2e8f0",
  "item:iron-ore": "#60a5fa",
  "item:iron-plate": "#93c5fd",
  "item:copper-ore": "#fb923c",
  "item:copper-plate": "#f97316",
  "item:steel-plate": "#cbd5e1",
  "item:stone": "#a8a29e",
  "item:stone-brick": "#d6d3d1",
  "item:glass": "#bae6fd",
  "item:raw-coal": "#64748b",
  "item:coal": "#475569",
  "item:coke": "#334155",
  "item:ash": "#94a3b8",
  "item:electronic-circuit": "#4ade80",
  "item:advanced-circuit": "#f87171",
  "item:processing-unit": "#60a5fa",
  "item:copper-cable": "#fdba74",
  "item:iron-gear-wheel": "#94a3b8",
  "item:automation-science-pack": "#ef4444",
};

function materialColor(key) {
  if (!key) return "#94a3b8";
  if (KNOWN_COLORS[key]) return KNOWN_COLORS[key];
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = Math.abs(h) % 360;
  const sat = key.startsWith("fluid:") ? 76 : 64;
  const lit = key.startsWith("fluid:") ? 58 : 62;
  return `hsl(${hue} ${sat}% ${lit}%)`;
}

function isDarkTheme() {
  const cs = document.querySelector('meta[name="color-scheme"]')?.content;
  if (cs === "dark") return true;
  if (cs === "light") return false;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

async function decodeWebpUrl(url) {
  if (typeof fetch === "function" && typeof createImageBitmap === "function") {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      return await createImageBitmap(blob);
    } catch (_) {
      // Fallback below
    }
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load ${url}`));
    img.src = url;
  });
}

/**
 * Lazy per-page sprite atlas manager: fetches `bp-atlas.json` once on first open,
 * then fetches ONLY the HD or 0.5x LOD WebP pages referenced by visible entities.
 */
class LazyBlueprintAtlas {
  constructor(atlasUrl, atlasBase, onPageReady) {
    this.atlasUrl = atlasUrl || null;
    this.atlasBase = atlasBase ? (atlasBase.endsWith("/") ? atlasBase : `${atlasBase}/`) : null;
    this.onPageReady = onPageReady;
    this.manifest = null;
    this.manifestPromise = null;
    this.manifestFailed = false;
    this.hdPages = [];
    this.lodPages = [];
    this.hdLoading = new Set();
    this.lodLoading = new Set();
  }

  hasConfig() {
    return Boolean(this.atlasUrl && this.atlasBase);
  }

  ensureManifest() {
    if (this.manifest || this.manifestFailed || !this.hasConfig()) return;
    if (this.manifestPromise) return;
    this.manifestPromise = fetch(this.atlasUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((m) => {
        this.manifest = m;
        this.hdPages = new Array((m.entity_pages || []).length).fill(null);
        this.lodPages = new Array((m.entity_lod_pages || []).length).fill(null);
        if (typeof this.onPageReady === "function") this.onPageReady();
      })
      .catch((err) => {
        console.warn("Blueprint sprite atlas unavailable; falling back to schematic shapes:", err);
        this.manifestFailed = true;
      });
  }

  _requestPage(pageIdx, wantHd) {
    if (!this.manifest || !this.atlasBase) return;
    const files = wantHd ? this.manifest.entity_pages : this.manifest.entity_lod_pages;
    if (!files || pageIdx < 0 || pageIdx >= files.length) return;
    const store = wantHd ? this.hdPages : this.lodPages;
    const loading = wantHd ? this.hdLoading : this.lodLoading;
    if (isAtlasPageReady(store[pageIdx]) || loading.has(pageIdx)) return;

    loading.add(pageIdx);
    decodeWebpUrl(`${this.atlasBase}${files[pageIdx]}`)
      .then((bmp) => {
        store[pageIdx] = bmp;
        loading.delete(pageIdx);
        if (typeof this.onPageReady === "function") this.onPageReady();
      })
      .catch(() => {
        loading.delete(pageIdx);
      });
  }

  resolveSprite(skey, wantHd) {
    if (!this.manifest || !skey) return null;
    const sp = this.manifest.sprites && this.manifest.sprites[skey];
    if (!sp) return null;
    const pIdx = sp.p;
    const hasLod = Array.isArray(this.manifest.entity_lod_pages) && this.manifest.entity_lod_pages.length > pIdx;

    if (!wantHd && hasLod) {
      const lod = this.lodPages[pIdx];
      if (isAtlasPageReady(lod)) return { sp, page: lod, scale: 0.5 };
      const hd = this.hdPages[pIdx];
      if (isAtlasPageReady(hd)) return { sp, page: hd, scale: 1 };
      this._requestPage(pIdx, false);
      return null;
    }

    const hd = this.hdPages[pIdx];
    if (isAtlasPageReady(hd)) return { sp, page: hd, scale: 1 };
    this._requestPage(pIdx, true);
    if (hasLod && isAtlasPageReady(this.lodPages[pIdx])) {
      return { sp, page: this.lodPages[pIdx], scale: 0.5 };
    }
    return null;
  }

  getVariantKey(entityName, candidates, shadow = false) {
    if (!this.manifest) return null;
    const table = shadow ? this.manifest.entity_shadows : this.manifest.entity_variants;
    const vmap = table && table[entityName];
    if (!vmap) return null;
    for (const k of candidates) {
      if (vmap[k]) return vmap[k];
    }
    return null;
  }

  getFluidBoxRef(entityName, fbIdx) {
    if (!this.manifest || !this.manifest.fb_sprites) return null;
    const arr = this.manifest.fb_sprites[entityName];
    if (!Array.isArray(arr) || fbIdx == null || fbIdx < 0 || fbIdx >= arr.length) return null;
    return arr[fbIdx];
  }
}

export function createBlueprintRenderer({
  viewportEl,
  baseCanvas,
  overlayCanvas,
  bpAtlasUrl = null,
  bpAtlasBase = null,
  getIconUrl = () => "",
  getProtoItem = () => null,
  getProtoRecipe = () => null,
  getProtoMachine = () => null,
  onViewChange = null,
  onHoverChange = null,
  onSelectNode = null,
  onTraceItem = null,
}) {
  let blueprint = null;
  let sortedEntities = [];
  let tileLookup = new Map();
  let renderStyle = "sprites"; // "sprites" | "schematic"
  const layers = {
    alt: true,
    flow: true,
    power: false,
    inserters: true,
    labels: true,
  };
  let selectedNodeId = null;
  let searchQuery = "";
  let tracedItemKey = null;
  let hoveredEntity = null;
  let hoveredStub = null;

  // Lazy per-icon image cache (using existing /assets/immutable/icons/<mods_hash>/)
  const iconCache = new Map();
  let iconRepaintTimer = 0;

  function scheduleIconRepaint() {
    if (iconRepaintTimer) return;
    iconRepaintTimer = window.setTimeout(() => {
      iconRepaintTimer = 0;
      stage.requestBaseRender();
    }, 32);
  }

  function getCachedIcon(relPath) {
    if (!relPath) return null;
    const url = getIconUrl(relPath);
    if (!url) return null;
    const existing = iconCache.get(url);
    if (existing) return existing.ready ? existing.img : null;
    const entry = { img: null, ready: false };
    iconCache.set(url, entry);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      entry.img = img;
      entry.ready = true;
      scheduleIconRepaint();
    };
    img.onerror = () => {
      entry.ready = false;
    };
    img.src = url;
    return null;
  }

  const atlas = new LazyBlueprintAtlas(bpAtlasUrl, bpAtlasBase, () => {
    stage.requestBaseRender();
  });

  function hitTestWorld(wx, wy) {
    if (!blueprint) return { entity: null, stub: null };
    // 1. Check I/O stub pills first
    for (const st of blueprint.ioStubs || []) {
      if (Math.abs(wx - st.x) <= 0.95 && Math.abs(wy - st.y) <= 0.85) {
        return { entity: null, stub: st };
      }
    }
    // 2. Tile lookup
    const gx = Math.floor(wx);
    const gy = Math.floor(wy);
    const ent = tileLookup.get(`${gx},${gy}`) || null;
    return { entity: ent, stub: null };
  }

  const stage = createCanvasStage({
    viewportEl,
    baseCanvas,
    overlayCanvas,
    minScale: 2,
    maxScale: 96,
    onRenderBase: (ctx, view) => renderBase(ctx, view),
    onRenderOverlay: (ctx, view) => renderOverlay(ctx, view),
    onViewChange: (view) => {
      if (typeof onViewChange === "function") onViewChange(view);
    },
    onHover: (wx, wy, sx, sy) => {
      const hit = hitTestWorld(wx, wy);
      const changed = hit.entity !== hoveredEntity || hit.stub !== hoveredStub;
      hoveredEntity = hit.entity;
      hoveredStub = hit.stub;
      if (changed) stage.requestOverlayRender();
      if (typeof onHoverChange === "function") {
        onHoverChange(hit.entity || hit.stub ? { ...hit, sx, sy } : null);
      }
    },
    onHoverLeave: () => {
      if (hoveredEntity || hoveredStub) {
        hoveredEntity = null;
        hoveredStub = null;
        stage.requestOverlayRender();
      }
      if (typeof onHoverChange === "function") onHoverChange(null);
    },
    onClick: (wx, wy, _sx, _sy, ev) => {
      const hit = hitTestWorld(wx, wy);
      if (ev && ev.shiftKey) {
        const key =
          (hit.stub && hit.stub.itemKey) ||
          (hit.entity && hit.entity.fluidKey) ||
          (hit.entity && hit.entity.itemKeys && hit.entity.itemKeys[0]) ||
          null;
        if (key && typeof onTraceItem === "function") {
          onTraceItem(tracedItemKey === key ? null : key);
          return;
        }
      }
      if (hit.entity && hit.entity.nodeId && typeof onSelectNode === "function") {
        onSelectNode(hit.entity.nodeId);
        return;
      }
      if (hit.stub && typeof onTraceItem === "function") {
        onTraceItem(tracedItemKey === hit.stub.itemKey ? null : hit.stub.itemKey);
        return;
      }
      // Click inside a zone bbox even on empty tile selects that strip
      if (blueprint && typeof onSelectNode === "function") {
        for (const z of blueprint.zones || []) {
          if (wx >= z.x0 && wx <= z.x1 && wy >= z.y0 && wy <= z.y1) {
            onSelectNode(z.nodeId);
            return;
          }
        }
      }
    },
  });

  function setBlueprint(nextBp, shouldFit = true) {
    blueprint = nextBp && nextBp.ok ? nextBp : null;
    tileLookup = new Map();
    sortedEntities = [];
    hoveredEntity = null;
    hoveredStub = null;

    if (blueprint) {
      sortedEntities = [...(blueprint.entities || [])].sort(
        (a, b) => a.ty0 + a.th - (b.ty0 + b.th) || a.tx0 - b.tx0
      );
      for (const e of blueprint.entities || []) {
        for (let dy = 0; dy < e.th; dy++) {
          for (let dx = 0; dx < e.tw; dx++) {
            tileLookup.set(`${e.tx0 + dx},${e.ty0 + dy}`, e);
          }
        }
      }
      if (renderStyle === "sprites" && atlas.hasConfig()) {
        atlas.ensureManifest();
      }
    }

    stage.requestFullRender();
    if (shouldFit && blueprint) {
      requestAnimationFrame(() => fitToBlueprint());
    }
  }

  function fitToBlueprint(padPx = 34) {
    if (!blueprint || !blueprint.bounds) return;
    const b = blueprint.bounds;
    stage.fitBounds(
      { minX: b.minX - 2, minY: b.minY - 5, maxX: b.maxX + 2, maxY: b.maxY + 5 },
      { pad: padPx, maxScale: 48 }
    );
  }

  function setStyle(nextStyle) {
    renderStyle = nextStyle === "schematic" ? "schematic" : "sprites";
    if (renderStyle === "sprites" && blueprint && atlas.hasConfig()) {
      atlas.ensureManifest();
    }
    stage.requestBaseRender();
  }

  function setLayer(key, val) {
    if (key in layers) {
      layers[key] = Boolean(val);
      stage.requestBaseRender();
    }
  }

  function setSelectedNode(nodeId) {
    if (selectedNodeId !== nodeId) {
      selectedNodeId = nodeId || null;
      stage.requestOverlayRender();
    }
  }

  function setSearchQuery(q) {
    const next = (q || "").trim().toLowerCase();
    if (searchQuery !== next) {
      searchQuery = next;
      stage.requestOverlayRender();
    }
  }

  function setTracedItem(itemKey) {
    if (tracedItemKey !== itemKey) {
      tracedItemKey = itemKey || null;
      stage.requestOverlayRender();
    }
  }

  function zoomBy(factor) {
    const s = stage.getState();
    stage.zoomBy(factor, s.width * 0.5, s.height * 0.5);
  }

  // ---------------------------------------------------------------------------
  // Sprite Drawing Helpers
  // ---------------------------------------------------------------------------

  function drawAtlasSprite(ctx, resolved, cx, cy, tilePx, mirror = false, mirrorVertical = false, alpha = 1) {
    if (!resolved) return false;
    const { sp, page, scale } = resolved;
    const dx = sp.wx * tilePx;
    const dy = sp.wy * tilePx;
    const dw = sp.ww * tilePx;
    const dh = sp.wh * tilePx;

    if (mirror || alpha !== 1) {
      ctx.save();
      if (alpha !== 1) ctx.globalAlpha *= alpha;
      if (mirror) {
        ctx.translate(cx, cy);
        ctx.scale(mirrorVertical ? 1 : -1, mirrorVertical ? -1 : 1);
        ctx.drawImage(page, sp.x * scale, sp.y * scale, sp.w * scale, sp.h * scale, dx, dy, dw, dh);
      } else {
        ctx.drawImage(page, sp.x * scale, sp.y * scale, sp.w * scale, sp.h * scale, cx + dx, cy + dy, dw, dh);
      }
      ctx.restore();
    } else {
      ctx.drawImage(page, sp.x * scale, sp.y * scale, sp.w * scale, sp.h * scale, cx + dx, cy + dy, dw, dh);
    }
    return true;
  }

  function drawBeltArrow(ctx, cx, cy, dir, tilePx, color) {
    const [vx, vy] = DIR_VEC[dir] || [0, 1];
    const r = Math.max(2, tilePx * 0.24);
    const px = -vy;
    const py = vx;
    ctx.beginPath();
    ctx.moveTo(cx + vx * r, cy + vy * r);
    ctx.lineTo(cx - vx * r * 0.55 + px * r * 0.85, cy - vy * r * 0.55 + py * r * 0.85);
    ctx.lineTo(cx - vx * r * 0.55 - px * r * 0.85, cy - vy * r * 0.55 - py * r * 0.85);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  function drawBeltFlowTint(ctx, ent, sx, sy, tilePx, isSpritesMode) {
    if (!layers.flow || !ent.itemKeys || !ent.itemKeys.length) return;
    const colA = materialColor(ent.itemKeys[0]);
    const colB = ent.itemKeys.length > 1 ? materialColor(ent.itemKeys[1]) : colA;
    const horiz = ent.dir === 4 || ent.dir === 12;
    ctx.save();
    ctx.globalAlpha = isSpritesMode ? 0.36 : 0.72;
    if (horiz) {
      const stripH = Math.max(1.5, tilePx * 0.2);
      ctx.fillStyle = colA;
      ctx.fillRect(sx + 0.5, sy + tilePx * 0.22, tilePx - 1, stripH);
      ctx.fillStyle = colB;
      ctx.fillRect(sx + 0.5, sy + tilePx * 0.58, tilePx - 1, stripH);
    } else {
      const stripW = Math.max(1.5, tilePx * 0.2);
      ctx.fillStyle = colA;
      ctx.fillRect(sx + tilePx * 0.22, sy + 0.5, stripW, tilePx - 1);
      ctx.fillStyle = colB;
      ctx.fillRect(sx + tilePx * 0.58, sy + 0.5, stripW, tilePx - 1);
    }
    ctx.restore();
  }

  function drawMachineSchematic(ctx, ent, sx, sy, sw, sh, tilePx, dark) {
    const isVoid = ent.entityType === "furnace" || (ent.recipe && ent.recipe.includes("void"));
    const fill = dark ? "#1e293b" : "#e2e8f0";
    const stroke = isVoid ? (dark ? "#fb7185" : "#e11d48") : (dark ? "#64748b" : "#475569");
    const r = Math.min(8, tilePx * 0.25);

    ctx.fillStyle = fill;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = Math.max(1, tilePx * 0.06);
    ctx.beginPath();
    ctx.roundRect(sx + 1, sy + 1, sw - 2, sh - 2, r);
    ctx.fill();
    ctx.stroke();

    // Inner recessed bay
    if (tilePx >= 10) {
      ctx.fillStyle = dark ? "rgba(15, 23, 42, 0.55)" : "rgba(255, 255, 255, 0.65)";
      ctx.fillRect(sx + tilePx * 0.25, sy + tilePx * 0.25, sw - tilePx * 0.5, sh - tilePx * 0.5);
    }

    // Active fluid port markers on machine perimeter
    if (ent.activeFluidPorts && tilePx >= 6) {
      for (const p of ent.activeFluidPorts) {
        const px = (p.portX + 0.5) * tilePx + stage.getState().tx;
        const py = (p.portY + 0.5) * tilePx + stage.getState().ty;
        const [vx, vy] = DIR_VEC[p.dir] || [0, -1];
        const edgeX = px + vx * tilePx * 0.36;
        const edgeY = py + vy * tilePx * 0.36;
        ctx.fillStyle = materialColor(p.fluidKey);
        ctx.beginPath();
        ctx.arc(edgeX, edgeY, Math.max(2, tilePx * 0.2), 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = dark ? "#0f172a" : "#ffffff";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
  }

  function drawPipeSchematic(ctx, ent, sx, sy, tilePx, dark) {
    const cx = sx + tilePx * 0.5;
    const cy = sy + tilePx * 0.5;
    const col = materialColor(ent.fluidKey);
    const tubeW = Math.max(2, tilePx * 0.36);
    const half = tubeW * 0.5;

    ctx.fillStyle = dark ? "#334155" : "#64748b";
    ctx.fillRect(cx - half - 1, cy - half - 1, tubeW + 2, tubeW + 2);

    ctx.fillStyle = col;
    ctx.fillRect(cx - half, cy - half, tubeW, tubeW);

    const mask = ent.pipeMask || 0;
    if (mask & DIR_BIT[0]) ctx.fillRect(cx - half, sy, tubeW, tilePx * 0.5);
    if (mask & DIR_BIT[8]) ctx.fillRect(cx - half, cy, tubeW, tilePx * 0.5);
    if (mask & DIR_BIT[12]) ctx.fillRect(sx, cy - half, tilePx * 0.5, tubeW);
    if (mask & DIR_BIT[4]) ctx.fillRect(cx, cy - half, tilePx * 0.5, tubeW);
  }

  function drawPipeToGroundSchematic(ctx, ent, sx, sy, tilePx, dark) {
    const cx = sx + tilePx * 0.5;
    const cy = sy + tilePx * 0.5;
    const col = materialColor(ent.fluidKey);
    const [vx, vy] = DIR_VEC[ent.dir] || [0, -1];
    const tubeW = Math.max(2, tilePx * 0.36);

    // Above-ground arm toward `dir`
    ctx.fillStyle = col;
    if (vx !== 0) {
      const x0 = vx > 0 ? cx : sx;
      ctx.fillRect(x0, cy - tubeW * 0.5, tilePx * 0.5, tubeW);
    } else {
      const y0 = vy > 0 ? cy : sy;
      ctx.fillRect(cx - tubeW * 0.5, y0, tubeW, tilePx * 0.5);
    }
    // Underground cap circle
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(2.5, tilePx * 0.32), 0, Math.PI * 2);
    ctx.fillStyle = dark ? "#1e293b" : "#334155";
    ctx.fill();
    ctx.lineWidth = Math.max(1.2, tilePx * 0.08);
    ctx.strokeStyle = col;
    ctx.stroke();
  }

  function drawInserterSchematic(ctx, ent, sx, sy, tilePx) {
    const cx = sx + tilePx * 0.5;
    const cy = sy + tilePx * 0.5;
    const [vx, vy] = DIR_VEC[ent.dir] || [0, -1];
    // dir points toward PICKUP; drop is opposite (-vx, -vy)
    const isLong = ent.inserterReach === 2 || ent.name.includes("long");
    const col = isLong ? "#ef4444" : ent.name.includes("fast") ? "#38bdf8" : "#facc15";
    const r = Math.max(1.8, tilePx * 0.22);

    ctx.strokeStyle = col;
    ctx.lineWidth = Math.max(1.4, tilePx * 0.13);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx + vx * tilePx * 0.42, cy + vy * tilePx * 0.42);
    ctx.lineTo(cx - vx * tilePx * 0.38, cy - vy * tilePx * 0.38);
    ctx.stroke();

    // Arrowhead on drop end (-vx, -vy)
    const tipX = cx - vx * tilePx * 0.44;
    const tipY = cy - vy * tilePx * 0.44;
    const px = -vy;
    const py = vx;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX + vx * r + px * r * 0.75, tipY + vy * r + py * r * 0.75);
    ctx.lineTo(tipX + vx * r - px * r * 0.75, tipY + vy * r - py * r * 0.75);
    ctx.closePath();
    ctx.fill();
  }

  function drawAltBadge(ctx, img, cx, cy, sizePx) {
    if (!img || sizePx < 8) return;
    // Soft dark radial Factorio Alt-mode backdrop
    const r = sizePx * 0.62;
    ctx.save();
    ctx.fillStyle = "rgba(10, 14, 20, 0.72)";
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.drawImage(img, cx - sizePx * 0.5, cy - sizePx * 0.5, sizePx, sizePx);
    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // Base Layer Render Pass
  // ---------------------------------------------------------------------------

  function renderBase(ctx, view) {
    const { tx, ty, scale: tilePx, width, height } = view;
    const dark = isDarkTheme();
    const useSprites = renderStyle === "sprites" && atlas.hasConfig() && !atlas.manifestFailed;
    const wantHd = tilePx >= 32;

    // 0. Canvas floor & architectural grid
    if (useSprites) {
      ctx.fillStyle = dark ? "#1b2026" : "#252b34";
    } else {
      ctx.fillStyle = dark ? "#0d1320" : "#f4f7fb";
    }
    ctx.fillRect(0, 0, width, height);

    if (!blueprint) return;

    const vis = stage.getVisibleWorldBounds(64);
    const gx0 = Math.floor(vis.minX);
    const gy0 = Math.floor(vis.minY);
    const gx1 = Math.ceil(vis.maxX);
    const gy1 = Math.ceil(vis.maxY);

    // Subtle 1-tile grid when zoomed in, plus 8-tile major blueprint grid
    if (tilePx >= 11) {
      ctx.strokeStyle = useSprites
        ? "rgba(255, 255, 255, 0.045)"
        : dark
          ? "rgba(148, 163, 184, 0.075)"
          : "rgba(30, 58, 138, 0.06)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let gx = gx0; gx <= gx1; gx++) {
        const x = Math.round(gx * tilePx + tx) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
      for (let gy = gy0; gy <= gy1; gy++) {
        const y = Math.round(gy * tilePx + ty) + 0.5;
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
      }
      ctx.stroke();
    }

    if (tilePx >= 4) {
      ctx.strokeStyle = useSprites
        ? "rgba(255, 255, 255, 0.09)"
        : dark
          ? "rgba(56, 189, 248, 0.12)"
          : "rgba(37, 99, 235, 0.12)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      const mStep = 8;
      const sx0 = Math.floor(gx0 / mStep) * mStep;
      const sy0 = Math.floor(gy0 / mStep) * mStep;
      for (let gx = sx0; gx <= gx1; gx += mStep) {
        const x = Math.round(gx * tilePx + tx) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
      for (let gy = sy0; gy <= gy1; gy += mStep) {
        const y = Math.round(gy * tilePx + ty) + 0.5;
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
      }
      ctx.stroke();
    }

    // 1. Central Bus Spine band & Strip Zone backplates
    if (blueprint.busBounds) {
      const bb = blueprint.busBounds;
      const bx0 = bb.x0 * tilePx + tx;
      const by0 = bb.y0 * tilePx + ty;
      const bw = (bb.x1 - bb.x0) * tilePx;
      const bh = (bb.y1 - bb.y0) * tilePx;
      ctx.fillStyle = useSprites
        ? "rgba(255, 255, 255, 0.035)"
        : dark
          ? "rgba(56, 189, 248, 0.055)"
          : "rgba(37, 99, 235, 0.05)";
      ctx.fillRect(bx0, by0, bw, bh);
      ctx.strokeStyle = useSprites
        ? "rgba(255, 255, 255, 0.12)"
        : dark
          ? "rgba(56, 189, 248, 0.24)"
          : "rgba(37, 99, 235, 0.22)";
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1;
      ctx.strokeRect(bx0, by0, bw, bh);
      ctx.setLineDash([]);
    }

    for (const z of blueprint.zones || []) {
      if (z.x1 < vis.minX || z.x0 > vis.maxX || z.y1 < vis.minY || z.y0 > vis.maxY) continue;
      const zx = (z.x0 - 0.5) * tilePx + tx;
      const zy = (z.y0 - 0.5) * tilePx + ty;
      const zw = (z.x1 - z.x0 + 1) * tilePx;
      const zh = (z.y1 - z.y0 + 1) * tilePx;
      ctx.fillStyle = useSprites
        ? "rgba(255, 255, 255, 0.03)"
        : dark
          ? "rgba(30, 41, 59, 0.52)"
          : "rgba(255, 255, 255, 0.78)";
      ctx.strokeStyle = useSprites
        ? "rgba(255, 255, 255, 0.14)"
        : dark
          ? "rgba(100, 116, 139, 0.45)"
          : "rgba(100, 116, 139, 0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(zx, zy, zw, zh, Math.min(10, Math.max(3, tilePx * 0.35)));
      ctx.fill();
      ctx.stroke();
    }

    // Filter visible entities once
    const visibleEnts = [];
    for (const e of sortedEntities) {
      if (e.tx0 + e.tw + 2 < vis.minX || e.tx0 - 2 > vis.maxX || e.ty0 + e.th + 2 < vis.minY || e.ty0 - 2 > vis.maxY) {
        continue;
      }
      visibleEnts.push(e);
    }

    // 2. Ground shadows pass (Sprites mode)
    if (useSprites && atlas.manifest && tilePx >= 8) {
      for (const e of visibleEnts) {
        if (e.kind === "transport-belt") continue;
        if (e.kind === "inserter" && !layers.inserters) continue;
        const cx = e.x * tilePx + tx;
        const cy = e.y * tilePx + ty;
        let skey = null;
        if (e.kind === "pipe") {
          skey = atlas.getVariantKey(e.name, [`m${e.pipeMask || 0}`, "m0"], true);
        } else if (e.kind === "splitter") {
          skey = atlas.getVariantKey(e.name, [`d${e.dir}_top`, `d${e.dir}`], true);
        } else if (e.kind === "underground-belt") {
          const io = e.undergroundType === "input" ? "i" : "o";
          skey = atlas.getVariantKey(e.name, [`d${e.dir}_${io}_top`], true);
        } else {
          skey = atlas.getVariantKey(e.name, [`d${e.dir}`, "default", "d0"], true);
        }
        if (skey) {
          const res = atlas.resolveSprite(skey, false);
          if (res) drawAtlasSprite(ctx, res, cx, cy, tilePx, e.mirror, ((e.dir / 4) & 1) === 1, 0.5);
        }
      }
    }

    // 3. Belt beds (transport-belt, underground-belt base, splitter base)
    for (const e of visibleEnts) {
      if (e.kind !== "transport-belt" && e.kind !== "underground-belt" && e.kind !== "splitter") continue;
      const sx = e.tx0 * tilePx + tx;
      const sy = e.ty0 * tilePx + ty;
      const cx = e.x * tilePx + tx;
      const cy = e.y * tilePx + ty;

      let drewSprite = false;
      if (useSprites && atlas.manifest) {
        let skey = null;
        if (e.kind === "transport-belt") {
          skey = atlas.getVariantKey(e.name, [`d${e.dir}_${e.beltShape || "s"}`, `d${e.dir}_s`, "d0_s"]);
        } else if (e.kind === "underground-belt") {
          const io = e.undergroundType === "input" ? "i" : "o";
          skey = atlas.getVariantKey(e.name, [`d${e.dir}_${io}_base`]);
        } else if (e.kind === "splitter") {
          skey = atlas.getVariantKey(e.name, [`d${e.dir}_base`]);
        }
        if (skey) {
          drewSprite = drawAtlasSprite(ctx, atlas.resolveSprite(skey, wantHd), cx, cy, tilePx);
        }
      }

      if (!drewSprite) {
        ctx.fillStyle = dark ? "#2a2f3a" : "#cbd5e1";
        ctx.fillRect(sx + 0.5, sy + 0.5, e.tw * tilePx - 1, e.th * tilePx - 1);
      }

      if (e.kind === "transport-belt") {
        drawBeltFlowTint(ctx, e, sx, sy, tilePx, drewSprite);
        if ((!drewSprite || !layers.flow) && tilePx >= 8) {
          drawBeltArrow(ctx, cx, cy, e.dir, tilePx, drewSprite ? "rgba(255,255,255,0.45)" : dark ? "#94a3b8" : "#334155");
        }
      } else if (e.kind === "underground-belt" && !drewSprite) {
        drawBeltFlowTint(ctx, e, sx, sy, tilePx, false);
        ctx.fillStyle = e.undergroundType === "input" ? "#f59e0b" : "#fbbf24";
        ctx.fillRect(sx + tilePx * 0.15, sy + tilePx * 0.15, tilePx * 0.7, tilePx * 0.7);
        if (tilePx >= 8) drawBeltArrow(ctx, cx, cy, e.dir, tilePx, "#0f172a");
      }
    }

    // 4. Pipes & Pipe-to-ground
    for (const e of visibleEnts) {
      if (e.kind !== "pipe" && e.kind !== "pipe-to-ground") continue;
      const sx = e.tx0 * tilePx + tx;
      const sy = e.ty0 * tilePx + ty;
      const cx = e.x * tilePx + tx;
      const cy = e.y * tilePx + ty;

      let drewSprite = false;
      if (useSprites && atlas.manifest) {
        let skey = null;
        if (e.kind === "pipe") {
          const m = e.pipeMask || 0;
          const useWin = (m === 5 && ((e.tx0 + e.ty0) & 1) === 0) || (m === 10 && ((e.tx0 + e.ty0) & 1) === 0);
          skey = atlas.getVariantKey(
            e.name,
            useWin ? [`m${m}_w`, `m${m}`, "m0"] : [`m${m}`, "m0"]
          );
        } else {
          skey = atlas.getVariantKey(e.name, [`d${e.dir}`, "d0"]);
        }
        if (skey) {
          drewSprite = drawAtlasSprite(ctx, atlas.resolveSprite(skey, wantHd), cx, cy, tilePx);
        }
      }

      if (!drewSprite) {
        if (e.kind === "pipe") drawPipeSchematic(ctx, e, sx, sy, tilePx, dark);
        else drawPipeToGroundSchematic(ctx, e, sx, sy, tilePx, dark);
      } else if (layers.flow && e.fluidKey && tilePx >= 5) {
        // Subtle fluid-color indicator dot on real pipe sprites so distinct fluid manifolds read instantly
        ctx.save();
        ctx.fillStyle = materialColor(e.fluidKey);
        ctx.globalAlpha = 0.78;
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(1.6, tilePx * 0.15), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 5. Underground belt hoods (_top)
    if (useSprites && atlas.manifest) {
      for (const e of visibleEnts) {
        if (e.kind !== "underground-belt") continue;
        const cx = e.x * tilePx + tx;
        const cy = e.y * tilePx + ty;
        const io = e.undergroundType === "input" ? "i" : "o";
        const skey = atlas.getVariantKey(e.name, [`d${e.dir}_${io}_top`]);
        if (skey) {
          drawAtlasSprite(ctx, atlas.resolveSprite(skey, wantHd), cx, cy, tilePx);
        }
      }
    }

    // 6. Y-Sorted Machines, Splitter Tops, Inserters, & Electric Poles
    for (const e of visibleEnts) {
      if (e.kind === "transport-belt" || e.kind === "underground-belt" || e.kind === "pipe" || e.kind === "pipe-to-ground") {
        continue;
      }
      if (e.kind === "inserter" && !layers.inserters) continue;

      const sx = e.tx0 * tilePx + tx;
      const sy = e.ty0 * tilePx + ty;
      const sw = e.tw * tilePx;
      const sh = e.th * tilePx;
      const cx = e.x * tilePx + tx;
      const cy = e.y * tilePx + ty;

      if (e.kind === "machine") {
        let drewSprite = false;
        if (useSprites && atlas.manifest) {
          const skey = atlas.getVariantKey(e.name, [`d${e.dir}`, "default", "d0"]);
          if (skey) {
            drewSprite = drawAtlasSprite(
              ctx,
              atlas.resolveSprite(skey, wantHd),
              cx,
              cy,
              tilePx,
              e.mirror,
              ((e.dir / 4) & 1) === 1
            );
          }
          // Draw fluid box pipe_pictures / pipe_covers for active ports
          if (drewSprite && e.activeFluidPorts) {
            for (const p of e.activeFluidPorts) {
              const fbRef = atlas.getFluidBoxRef(e.name, p.fbIdx);
              if (!fbRef) continue;
              const ppId = (e.mirror && fbRef.mpp) || fbRef.pp;
              if (ppId && atlas.manifest.pipe_pictures && atlas.manifest.pipe_pictures[ppId]) {
                const ppKey = atlas.manifest.pipe_pictures[ppId][`d${p.dir}`];
                if (ppKey) {
                  drawAtlasSprite(
                    ctx,
                    atlas.resolveSprite(ppKey, wantHd),
                    (p.portX + 0.5) * tilePx + tx,
                    (p.portY + 0.5) * tilePx + ty,
                    tilePx
                  );
                }
              }
            }
          }
        }
        if (!drewSprite) {
          drawMachineSchematic(ctx, e, sx, sy, sw, sh, tilePx, dark);
        }
      } else if (e.kind === "splitter") {
        let drewSprite = false;
        if (useSprites && atlas.manifest) {
          const skey = atlas.getVariantKey(e.name, [`d${e.dir}_top`, `d${e.dir}`]);
          if (skey) {
            drewSprite = drawAtlasSprite(ctx, atlas.resolveSprite(skey, wantHd), cx, cy, tilePx);
          }
        }
        if (!drewSprite) {
          ctx.fillStyle = dark ? "#475569" : "#94a3b8";
          ctx.strokeStyle = e.splitterPriority ? "#c084fc" : dark ? "#94a3b8" : "#334155";
          ctx.lineWidth = Math.max(1.2, tilePx * 0.08);
          ctx.beginPath();
          ctx.roundRect(sx + 1, sy + 1, sw - 2, sh - 2, 3);
          ctx.fill();
          ctx.stroke();
        }
        if (e.splitterPriority && tilePx >= 10) {
          // Recycled priority indicator dot
          ctx.fillStyle = "#c084fc";
          ctx.beginPath();
          ctx.arc(cx, cy, Math.max(2.5, tilePx * 0.2), 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (e.kind === "inserter") {
        let drewSprite = false;
        if (useSprites && atlas.manifest) {
          const skey = atlas.getVariantKey(e.name, [`d${e.dir}`, "d0"]);
          if (skey) {
            drewSprite = drawAtlasSprite(ctx, atlas.resolveSprite(skey, wantHd), cx, cy, tilePx);
          }
          // Draw crisp directional arm vector over platform so pickup -> drop reads unmistakably
          if (drewSprite && tilePx >= 12) {
            const [vx, vy] = DIR_VEC[e.dir] || [0, -1];
            const armCol = e.inserterReach === 2 ? "#f87171" : "#60a5fa";
            ctx.save();
            ctx.strokeStyle = armCol;
            ctx.lineWidth = Math.max(1.2, tilePx * 0.08);
            ctx.globalAlpha = 0.85;
            ctx.beginPath();
            ctx.moveTo(cx + vx * tilePx * 0.34, cy + vy * tilePx * 0.34);
            ctx.lineTo(cx - vx * tilePx * 0.34, cy - vy * tilePx * 0.34);
            ctx.stroke();
            ctx.restore();
          }
        }
        if (!drewSprite) {
          drawInserterSchematic(ctx, e, sx, sy, tilePx);
        }
      } else if (e.kind === "electric-pole") {
        let drewSprite = false;
        if (useSprites && atlas.manifest) {
          const skey = atlas.getVariantKey(e.name, ["d0", "default"]);
          if (skey) {
            drewSprite = drawAtlasSprite(ctx, atlas.resolveSprite(skey, wantHd), cx, cy, tilePx);
          }
        }
        if (!drewSprite) {
          ctx.fillStyle = "#38bdf8";
          ctx.strokeStyle = dark ? "#0f172a" : "#1e3a8a";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(cx, cy, Math.max(2.5, tilePx * 0.3), 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 7. Power coverage grid & copper wire lines
    if (layers.power) {
      ctx.save();
      ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
      ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
      ctx.lineWidth = 1;
      for (const e of visibleEnts) {
        if (e.kind !== "electric-pole") continue;
        const sad = e.supplyArea || 3.5;
        const rx = (e.x - sad) * tilePx + tx;
        const ry = (e.y - sad) * tilePx + ty;
        const rw = sad * 2 * tilePx;
        ctx.fillRect(rx, ry, rw, rw);
        ctx.strokeRect(rx, ry, rw, rw);
      }
      ctx.restore();
    }

    if ((layers.power || (useSprites && tilePx >= 8)) && blueprint.wires && blueprint.wires.length) {
      ctx.save();
      ctx.strokeStyle = layers.power ? "rgba(251, 191, 36, 0.78)" : "rgba(217, 119, 6, 0.42)";
      ctx.lineWidth = layers.power ? Math.max(1.2, tilePx * 0.06) : 1;
      ctx.beginPath();
      for (const w of blueprint.wires) {
        if (
          Math.max(w.ax, w.bx) < vis.minX ||
          Math.min(w.ax, w.bx) > vis.maxX ||
          Math.max(w.ay, w.by) < vis.minY ||
          Math.min(w.ay, w.by) > vis.maxY
        ) {
          continue;
        }
        const ax = w.ax * tilePx + tx;
        const ay = (w.ay - 0.55) * tilePx + ty;
        const bx = w.bx * tilePx + tx;
        const by = (w.by - 0.55) * tilePx + ty;
        const mx = (ax + bx) * 0.5;
        const my = (ay + by) * 0.5 + Math.min(12, Math.hypot(bx - ax, by - ay) * 0.08);
        ctx.moveTo(ax, ay);
        ctx.quadraticCurveTo(mx, my, bx, by);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 8. Alt-mode icons on machines & periodic bus icons
    if (layers.alt && tilePx >= 6) {
      for (const e of visibleEnts) {
        if (e.kind !== "machine") continue;
        const cx = e.x * tilePx + tx;
        const cy = e.y * tilePx + ty;
        const rec = e.recipe ? getProtoRecipe(e.recipe) : null;
        const mp = getProtoMachine(e.name);
        const iconRel = (rec && rec.i) || (mp && mp.i);
        const img = getCachedIcon(iconRel);
        const badgeSz = Math.min(e.tw, e.th) * tilePx * 0.46;
        if (img && badgeSz >= 8) {
          drawAltBadge(ctx, img, cx, cy, Math.min(48, badgeSz));
        }
        // Small fluid port icons on active ports when zoomed in
        if (tilePx >= 18 && e.activeFluidPorts) {
          for (const p of e.activeFluidPorts) {
            const it = getProtoItem(p.fluidKey);
            const fImg = it && getCachedIcon(it.i);
            const px = (p.portX + 0.5) * tilePx + tx;
            const py = (p.portY + 0.5) * tilePx + ty;
            if (fImg) {
              drawAltBadge(ctx, fImg, px, py, Math.min(20, tilePx * 0.48));
            }
          }
        }
      }

      // Periodic Alt-mode icons on bus tracks
      if (tilePx >= 10) {
        for (const tr of blueprint.busTracks || []) {
          if (tr.x + 1 < vis.minX || tr.x - 1 > vis.maxX) continue;
          const img = getCachedIcon(tr.icon);
          if (!img) continue;
          const stepY = Math.max(8, Math.round(140 / tilePx));
          for (let gy = Math.ceil(tr.y0 / stepY) * stepY; gy <= tr.y1; gy += stepY) {
            if (gy < vis.minY || gy > vis.maxY) continue;
            drawAltBadge(ctx, img, (tr.x + 0.5) * tilePx + tx, (gy + 0.5) * tilePx + ty, Math.min(24, tilePx * 0.68));
          }
        }
      }
    }

    // 9. Strip Header Labels & External I/O Stubs (Drills / Pumps / Inputs / Outputs)
    if (layers.labels) {
      ctx.save();
      ctx.textBaseline = "middle";

      // Strip zone headers
      for (const z of blueprint.zones || []) {
        if (z.x1 < vis.minX || z.x0 > vis.maxX || z.y1 < vis.minY || z.y0 - 3 > vis.maxY) continue;
        const zx = (z.x0 - 0.4) * tilePx + tx;
        const zy = (z.y0 - 0.8) * tilePx + ty;
        const fontPx = Math.max(10, Math.min(13, tilePx * 0.65));
        if (tilePx < 3.5) continue;
        const label = `${z.machineCount}× ${z.title}`;
        ctx.font = `600 ${fontPx}px system-ui, -apple-system, sans-serif`;
        const textW = ctx.measureText(label).width;
        const padX = 7;
        const pillH = fontPx + 8;
        ctx.fillStyle = dark || useSprites ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.92)";
        ctx.strokeStyle = dark || useSprites ? "rgba(148, 163, 184, 0.35)" : "rgba(71, 85, 105, 0.3)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(zx, zy - pillH * 0.5, textW + padX * 2, pillH, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = dark || useSprites ? "#f1f5f9" : "#0f172a";
        ctx.fillText(label, zx + padX, zy + 0.5);
      }

      // Top Intake & Bottom Output tagged I/O stubs
      for (const st of blueprint.ioStubs || []) {
        if (st.x + 8 < vis.minX || st.x - 8 > vis.maxX || st.y + 4 < vis.minY || st.y - 4 > vis.maxY) continue;
        const sx = st.x * tilePx + tx;
        const sy = st.y * tilePx + ty;
        const col = materialColor(st.itemKey);
        const isIn = st.kind === "input";
        const isExtractor = st.roleKind === "drill" || st.roleKind === "pump";

        // Connector dot + directional stem
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(3, Math.min(7, tilePx * 0.34)), 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = dark || useSprites ? "#0f172a" : "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Compact rotated/staggered pill tag above Top Intake or below Bottom Output
        if (tilePx >= 5) {
          const img = getCachedIcon(st.icon);
          const tagY = isIn ? sy - Math.max(16, tilePx * 0.9) : sy + Math.max(16, tilePx * 0.9);
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(sx, tagY);
          ctx.stroke();

          if (img) {
            drawAltBadge(ctx, img, sx, tagY, Math.max(16, Math.min(26, tilePx * 0.85)));
          }

          if (tilePx >= 11) {
            const rateTxt = st.rate >= 10 ? st.rate.toFixed(1) : st.rate.toFixed(2).replace(/\.?0+$/, "");
            const tagTxt = isExtractor
              ? `${st.roleLabel} · ${rateTxt}/s`
              : `${st.localized} ${rateTxt}/s`;
            ctx.font = `600 10.5px system-ui, -apple-system, sans-serif`;
            const tw = ctx.measureText(tagTxt).width;
            const bx = sx - tw * 0.5 - 5;
            const by = isIn ? tagY - 24 : tagY + 13;
            ctx.fillStyle = dark || useSprites ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.94)";
            ctx.strokeStyle = col;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(bx, by, tw + 10, 17, 4);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = dark || useSprites ? "#f8fafc" : "#0f172a";
            ctx.fillText(tagTxt, bx + 5, by + 9);
          }
        }
      }

      ctx.restore();
    }
  }

  // ---------------------------------------------------------------------------
  // Overlay Layer Render Pass (0ms hover / selection / item-search tracing)
  // ---------------------------------------------------------------------------

  function entityMatchesTrace(ent) {
    if (tracedItemKey) {
      if (ent.fluidKey === tracedItemKey) return true;
      if (ent.itemKeys && ent.itemKeys.includes(tracedItemKey)) return true;
      return false;
    }
    if (!searchQuery) return false;
    if (ent.recipe && ent.recipe.toLowerCase().includes(searchQuery)) return true;
    if (ent.name && ent.name.toLowerCase().includes(searchQuery)) return true;
    const rec = ent.recipe ? getProtoRecipe(ent.recipe) : null;
    if (rec && rec.l && rec.l.toLowerCase().includes(searchQuery)) return true;
    if (ent.fluidKey) {
      const fi = getProtoItem(ent.fluidKey);
      if (ent.fluidKey.toLowerCase().includes(searchQuery) || (fi && fi.l && fi.l.toLowerCase().includes(searchQuery))) {
        return true;
      }
    }
    if (ent.itemKeys) {
      for (const ik of ent.itemKeys) {
        const it = getProtoItem(ik);
        if (ik.toLowerCase().includes(searchQuery) || (it && it.l && it.l.toLowerCase().includes(searchQuery))) {
          return true;
        }
      }
    }
    return false;
  }

  function renderOverlay(ctx, view) {
    if (!blueprint) return;
    const { tx, ty, scale: tilePx, width, height } = view;
    const vis = stage.getVisibleWorldBounds(64);
    const traceActive = Boolean(tracedItemKey || searchQuery);

    // 1. Item / Recipe Trace highlight
    if (traceActive) {
      ctx.fillStyle = "rgba(8, 12, 20, 0.52)";
      ctx.fillRect(0, 0, width, height);

      const accentColor = tracedItemKey ? materialColor(tracedItemKey) : "#38bdf8";
      ctx.save();
      ctx.strokeStyle = accentColor;
      ctx.fillStyle = accentColor;
      for (const e of sortedEntities) {
        if (e.tx0 + e.tw < vis.minX || e.tx0 > vis.maxX || e.ty0 + e.th < vis.minY || e.ty0 > vis.maxY) continue;
        if (!entityMatchesTrace(e)) continue;
        const sx = e.tx0 * tilePx + tx;
        const sy = e.ty0 * tilePx + ty;
        const sw = e.tw * tilePx;
        const sh = e.th * tilePx;
        ctx.globalAlpha = e.kind === "machine" ? 0.28 : 0.62;
        ctx.fillRect(sx, sy, sw, sh);
        ctx.globalAlpha = 0.96;
        ctx.lineWidth = Math.max(1.5, tilePx * 0.08);
        ctx.strokeRect(sx + 0.5, sy + 0.5, sw - 1, sh - 1);
      }
      ctx.restore();
    }

    // 2. Selected Strip Zone outline (synced with Flow Graph & Inspector)
    if (selectedNodeId) {
      const z = (blueprint.zones || []).find((zn) => zn.nodeId === selectedNodeId);
      if (z) {
        const zx = (z.x0 - 0.65) * tilePx + tx;
        const zy = (z.y0 - 0.65) * tilePx + ty;
        const zw = (z.x1 - z.x0 + 1.3) * tilePx;
        const zh = (z.y1 - z.y0 + 1.3) * tilePx;
        ctx.save();
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.roundRect(zx, zy, zw, zh, 8);
        ctx.stroke();
        ctx.fillStyle = "rgba(245, 158, 11, 0.08)";
        ctx.fill();
        ctx.restore();
      }
    }

    // 3. Hovered entity or stub reticle
    if (hoveredEntity) {
      const e = hoveredEntity;
      const sx = e.tx0 * tilePx + tx;
      const sy = e.ty0 * tilePx + ty;
      ctx.save();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.strokeRect(sx + 0.5, sy + 0.5, e.tw * tilePx - 1, e.th * tilePx - 1);
      ctx.restore();
    } else if (hoveredStub) {
      const sx = hoveredStub.x * tilePx + tx;
      const sy = hoveredStub.y * tilePx + ty;
      ctx.save();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(6, tilePx * 0.5), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  function destroy() {
    if (iconRepaintTimer) clearTimeout(iconRepaintTimer);
    stage.destroy();
  }

  return {
    setBlueprint,
    fitToBlueprint,
    setStyle,
    setLayer,
    setSelectedNode,
    setSearchQuery,
    setTracedItem,
    zoomBy,
    getState: () => stage.getState(),
    getLayers: () => ({ ...layers }),
    getStyle: () => renderStyle,
    requestFullRender: () => stage.requestFullRender(),
    destroy,
  };
}
