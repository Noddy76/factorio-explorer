/**
 * Dual-Canvas 2D DAG renderer for the Technology Tree Explorer.
 *
 * Built on shared `CanvasStage` (`../shared/canvas_stage.js`) and `atlas.js` (`../shared/atlas.js`):
 * - Base canvas renders world dot grid, AABB-culled `Path2D` edges, and 3-tier Zoom LOD cards
 *   using a single WebP icon atlas (0 DOM cards, 0 SVG paths).
 * - Overlay canvas renders focus dimming scrim, highlighted prerequisite chain & dependent edges,
 *   selected/hovered/search-match cards, and zoomed-out hover tooltips — with ZERO base redraws
 *   when moving the mouse across cards.
 * - Colors & fonts stay 100% synced with CSS theme tokens (Light, Dark, and Forced Colors).
 */

import { drawAtlasIconContained } from "../shared/atlas.js";
import { createCanvasStage } from "../shared/canvas_stage.js";
import { STATUS_META } from "./graph.js";

const MIN_SCALE = 0.06;
const MAX_SCALE = 2.0;
const GRID_CELL = 320;
const CARD_RADIUS = 9;
const ICON_SLOT_RADIUS = 6;

function formatCompactCount(n) {
  if (n == null) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function cellKey(gx, gy) {
  return (gx + 32768) * 65536 + (gy + 32768);
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, rad);
  } else {
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }
}

function resolveCssColor(probeEl, expr, fallback) {
  if (!probeEl || !expr) return fallback;
  probeEl.style.color = "";
  probeEl.style.color = expr;
  const computed = getComputedStyle(probeEl).color;
  return computed && computed !== "" ? computed : fallback;
}

function parseRgbChannel(rgbStr) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(rgbStr || "");
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function withAlpha(rgbStr, alpha) {
  const ch = parseRgbChannel(rgbStr);
  if (!ch) return `rgba(15, 23, 42, ${alpha})`;
  return `rgba(${ch[0]}, ${ch[1]}, ${ch[2]}, ${alpha})`;
}

function readThemePalette() {
  const rootStyle = getComputedStyle(document.documentElement);
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  document.body.append(probe);

  const color = (varName, fallback) =>
    resolveCssColor(probe, `var(${varName})`, fallback);

  const bgCanvas = color("--bg-canvas", "#0b0f14");
  const bgGrid = color("--bg-grid", "rgba(148, 163, 184, 0.07)");
  const surface = color("--surface", "#181e27");
  const surface2 = color("--surface-2", "#202835");
  const slotBg = color("--slot-bg", "#12171f");
  const border = color("--border", "#334155");
  const borderStrong = color("--border-strong", "#4b5d78");
  const text = color("--text", "#f1f5f9");
  const textMuted = color("--text-muted", "#9fb0c7");
  const accent = color("--accent", "#f59e0b");
  const accentSoft = color("--accent-soft", "rgba(245, 158, 11, 0.18)");

  const statusNames = ["researched", "active", "queued", "available", "locked", "disabled"];
  const status = {};
  for (const s of statusNames) {
    status[s] = {
      fg: color(`--st-${s}`, text),
      bg: color(`--st-${s}-bg`, surface),
      border: color(`--st-${s}-border`, border),
    };
  }

  const edgeDefault = color("--edge-default", "#64748b");
  const edgeResearched = color("--edge-researched", "#22946e");
  const edgeChain = color("--edge-chain", "#fbbf24");
  const edgeDependent = color("--edge-dependent", "#38bdf8");

  probe.remove();

  const forcedColors =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(forced-colors: active)").matches;

  const fontSans =
    rootStyle.getPropertyValue("--font-sans").trim() ||
    'Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const fontMono =
    rootStyle.getPropertyValue("--font-mono").trim() ||
    '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  const bgRgb = parseRgbChannel(bgCanvas) || [11, 15, 20];
  const isLight = (bgRgb[0] * 299 + bgRgb[1] * 587 + bgRgb[2] * 114) / 1000 > 128;

  return {
    isLight,
    forcedColors,
    bgCanvas,
    bgGrid,
    dimScrim: withAlpha(bgCanvas, isLight ? 0.72 : 0.74),
    surface,
    surface2,
    slotBg,
    border,
    borderStrong,
    text,
    textMuted,
    accent,
    accentSoft,
    status,
    edgeDefault,
    edgeResearched,
    edgeChain,
    edgeDependent,
    fontSans,
    fontMono,
    fontTitleHigh: `700 12.5px ${fontSans}`,
    fontTitleMid: `700 13px ${fontSans}`,
    fontMonoSmall: `700 10.5px ${fontMono}`,
    fontMonoTiny: `700 10px ${fontMono}`,
    fontCost: `600 10.5px ${fontMono}`,
    fontTooltipTitle: `700 13px ${fontSans}`,
    fontTooltipSub: `600 11.5px ${fontSans}`,
  };
}

function wrapTwoLines(ctx, text, maxWidth) {
  if (!text) return [""];
  if (ctx.measureText(text).width <= maxWidth) return [text];

  const words = text.split(/\s+/);
  let line1 = "";
  let idx = 0;

  while (idx < words.length) {
    const cand = line1 ? `${line1} ${words[idx]}` : words[idx];
    if (ctx.measureText(cand).width <= maxWidth) {
      line1 = cand;
      idx += 1;
    } else if (!line1) {
      // Single long word: truncate on line 1 and continue
      line1 = truncateToWidth(ctx, words[idx], maxWidth);
      idx += 1;
      break;
    } else {
      break;
    }
  }

  if (idx >= words.length) return [line1];
  const rest = words.slice(idx).join(" ");
  return [line1, truncateToWidth(ctx, rest, maxWidth)];
}

function truncateToWidth(ctx, text, maxWidth) {
  if (!text) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ell = "…";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + ell).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, Math.max(1, lo)) + ell;
}

export class TechGraphRenderer {
  constructor({
    viewport,
    baseCanvas,
    overlayCanvas,
    zoomLabel,
    graph,
    atlas = null,
    atlasPages = [],
    onSelect,
    onDoubleClick,
  }) {
    this.viewport = viewport;
    this.baseCanvas = baseCanvas;
    this.overlayCanvas = overlayCanvas;
    this.zoomLabel = zoomLabel;
    this.graph = graph;
    this.atlas = atlas || (graph.proto && graph.proto.atlas) || { icons: {} };
    this.atlasPages = atlasPages || [];
    this.onSelect = onSelect;
    this.onDoubleClick = onDoubleClick;

    this.layout = null;
    this.nodeRecs = [];
    this.nodeRecByName = new Map();
    this.edgeRecs = [];
    this.nodeGrid = new Map();
    this.edgeGrid = new Map();
    this._queryStamp = 0;

    this.selectedName = null;
    this.hoveredName = null;
    this.searchMatchSet = null;
    this._focusCacheName = null;
    this._focusChainSet = null;
    this._focusDepSet = null;
    this._lastZoomText = "";

    this.palette = readThemePalette();

    this.stage = createCanvasStage({
      viewportEl: viewport,
      baseCanvas,
      overlayCanvas,
      minScale: MIN_SCALE,
      maxScale: MAX_SCALE,
      onRenderBase: (ctx, view) => this._renderBase(ctx, view),
      onRenderOverlay: (ctx, view) => this._renderOverlay(ctx, view),
      onViewChange: (view) => this._onViewChange(view),
      onHover: (wx, wy) => this._onHover(wx, wy),
      onHoverLeave: () => this._onHoverLeave(),
      onClick: (wx, wy) => this._onClick(wx, wy),
      onDoubleClick: (wx, wy) => this._onDoubleClick(wx, wy),
    });
    this._measureCtx = baseCanvas.getContext("2d");

    this._onThemeChange = () => this.refreshTheme();
    window.addEventListener("fe-theme-change", this._onThemeChange);

    this._bindKeyboard();
  }

  get scale() {
    return this.stage.getState().scale;
  }

  get tx() {
    return this.stage.getState().tx;
  }

  get ty() {
    return this.stage.getState().ty;
  }

  setAtlasPages(pages) {
    this.atlasPages = pages || [];
    this.requestBaseRender();
  }

  refreshTheme() {
    this.palette = readThemePalette();
    this._recomputeWrappedTitles();
    this.stage.requestFullRender();
  }

  requestBaseRender() {
    this.stage.requestFullRender();
  }

  _bindKeyboard() {
    this.baseCanvas.addEventListener("keydown", (ev) => {
      if (!this.layout) return;
      const key = ev.key;
      if (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown") {
        ev.preventDefault();
        if (ev.shiftKey || !this.selectedName) {
          const step = 120;
          const dx = key === "ArrowLeft" ? step : key === "ArrowRight" ? -step : 0;
          const dy = key === "ArrowUp" ? step : key === "ArrowDown" ? -step : 0;
          this.stage.panBy(dx, dy);
          return;
        }
        const next = this._findNeighborInDirection(this.selectedName, key);
        if (next && this.onSelect) {
          this.onSelect(next, { center: true });
        } else {
          const step = 120;
          const dx = key === "ArrowLeft" ? step : key === "ArrowRight" ? -step : 0;
          const dy = key === "ArrowUp" ? step : key === "ArrowDown" ? -step : 0;
          this.stage.panBy(dx, dy);
        }
      } else if (key === "Enter" && this.selectedName) {
        const insp = document.getElementById("inspector-pane");
        if (insp && !insp.hidden) {
          const focusable = insp.querySelector("button, a, summary, [tabindex='0']");
          if (focusable) focusable.focus();
        }
      }
    });
  }

  _findNeighborInDirection(name, key) {
    const cur = this.nodeRecByName.get(name);
    if (!cur) return null;
    const t = this.graph.techs[name];
    const dir = this.layout.dir;
    const isBackward = (dir === "LR" && key === "ArrowLeft") || (dir === "TB" && key === "ArrowUp");
    const isForward = (dir === "LR" && key === "ArrowRight") || (dir === "TB" && key === "ArrowDown");

    // Prefer direct graph prerequisites / dependents along primary flow axis
    const preferred = isBackward
      ? (t?.pre || []).filter((p) => this.nodeRecByName.has(p))
      : isForward
        ? (t?.dep || []).filter((d) => this.nodeRecByName.has(d))
        : [];

    if (preferred.length > 0) {
      let best = preferred[0];
      let bestDist = Infinity;
      for (const cand of preferred) {
        const r = this.nodeRecByName.get(cand);
        const d = Math.hypot(r.cx - cur.cx, r.cy - cur.cy);
        if (d < bestDist) {
          bestDist = d;
          best = cand;
        }
      }
      return best;
    }

    // Otherwise pick nearest node in the requested half-plane
    const wantDx = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
    const wantDy = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
    let best = null;
    let bestScore = Infinity;
    for (const r of this.nodeRecs) {
      if (r.name === name) continue;
      const dx = r.cx - cur.cx;
      const dy = r.cy - cur.cy;
      const proj = dx * wantDx + dy * wantDy;
      if (proj <= 20) continue;
      const perp = Math.abs(wantDx !== 0 ? dy : dx);
      const score = proj + perp * 2.2;
      if (score < bestScore) {
        bestScore = score;
        best = r.name;
      }
    }
    return best;
  }

  _onViewChange(view) {
    if (this.zoomLabel) {
      const nextText = `${Math.round(view.scale * 100)}%`;
      if (nextText !== this._lastZoomText) {
        this._lastZoomText = nextText;
        this.zoomLabel.textContent = nextText;
      }
    }
  }

  _hitTestNode(wx, wy) {
    if (!this.layout) return null;
    const gx = Math.floor(wx / GRID_CELL);
    const gy = Math.floor(wy / GRID_CELL);
    const bucket = this.nodeGrid.get(cellKey(gx, gy));
    if (!bucket) return null;
    for (let i = bucket.length - 1; i >= 0; i--) {
      const r = bucket[i];
      if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) {
        return r.name;
      }
    }
    return null;
  }

  _onHover(wx, wy) {
    const hit = this._hitTestNode(wx, wy);
    if (hit !== this.hoveredName) {
      this.hoveredName = hit;
      this.viewport.style.cursor = hit ? "pointer" : "";
      this.stage.requestOverlayRender();
    }
  }

  _onHoverLeave() {
    if (this.hoveredName !== null) {
      this.hoveredName = null;
      this.viewport.style.cursor = "";
      this.stage.requestOverlayRender();
    }
  }

  _onClick(wx, wy) {
    const hit = this._hitTestNode(wx, wy);
    if (hit && this.onSelect) {
      this.onSelect(hit);
    }
  }

  _onDoubleClick(wx, wy) {
    const hit = this._hitTestNode(wx, wy);
    if (hit && this.onDoubleClick) {
      this.onDoubleClick(hit);
    }
  }

  zoomAt(cx, cy, nextScale) {
    const cur = this.stage.getState().scale;
    if (cur <= 0) return;
    this.stage.zoomBy(nextScale / cur, cx, cy);
  }

  zoomBy(factor) {
    this.stage.zoomBy(factor);
  }

  fitToGraph(padding = 32) {
    if (!this.layout) return;
    const b = this.layout.bounds || {
      minX: 0,
      minY: 0,
      maxX: this.layout.width,
      maxY: this.layout.height,
    };
    const state = this.stage.getState();
    const contentW = Math.max(1, b.maxX - b.minX);
    const contentH = Math.max(1, b.maxY - b.minY);
    const hudBottom = 56;
    const availW = Math.max(120, state.width - padding * 2);
    const availH = Math.max(120, state.height - padding * 2 - hudBottom);
    const fitScale = Math.max(MIN_SCALE, Math.min(1.05, Math.min(availW / contentW, availH / contentH)));
    const nextTx = padding + (availW - contentW * fitScale) * 0.5 - b.minX * fitScale;
    const nextTy = padding + (availH - contentH * fitScale) * 0.5 - b.minY * fitScale;
    this.stage.setView(nextTx, nextTy, fitScale);
  }

  centerOnNode(techName, { minScale = 0.72, maxScale = 1.05 } = {}) {
    if (!this.layout) return false;
    const rec = this.nodeRecByName.get(techName);
    if (!rec) return false;
    const curScale = this.stage.getState().scale;
    const targetScale = Math.max(minScale, Math.min(maxScale, curScale < minScale ? 0.88 : curScale));
    this.stage.centerOn(rec.cx, rec.cy, targetScale);
    return true;
  }

  _formatNodeStatusText(name, st) {
    if (st.status === "active") {
      return `▶ ${Math.round(st.progress * 100)}%`;
    }
    if (st.status === "queued") {
      return `⏱ #${st.firstQueuePos}`;
    }
    if (st.status === "researched") {
      return "✓ Done";
    }
    if (st.status === "available") {
      return st.hasSavedProgress ? `○ ${Math.round(st.progress * 100)}%` : "○ Ready";
    }
    if (st.status === "disabled") {
      return "⊘ Off";
    }
    const remPre = this.graph.remainingPrereqCount(name);
    return remPre > 0 ? `🔒 ${remPre}` : STATUS_META.locked.short;
  }

  _recomputeWrappedTitles() {
    const mctx = this._measureCtx;
    if (!mctx) return;
    for (const r of this.nodeRecs) {
      const textMaxW = Math.max(60, r.w - 68);
      mctx.font = this.palette.fontTitleHigh;
      r.titleLines = wrapTwoLines(mctx, r.title, textMaxW);
      mctx.font = this.palette.fontTitleMid;
      r.titleMid = truncateToWidth(mctx, r.title, textMaxW + 4);
    }
  }

  renderLayout(layout) {
    this.layout = layout;
    this.nodeRecs = [];
    this.nodeRecByName.clear();
    this.edgeRecs = [];
    this.nodeGrid.clear();
    this.edgeGrid.clear();
    this._focusCacheName = null;

    const atlasIcons = (this.atlas && this.atlas.icons) || {};
    const mctx = this._measureCtx;

    for (const [name, box] of layout.nodes.entries()) {
      const t = this.graph.techs[name];
      const st = this.graph.stateByTech.get(name);
      if (!t || !st) continue;

      const title = st.isInfinite ? `${t.l} ${st.level}` : t.l;
      const statusText = this._formatNodeStatusText(name, st);
      const costText = t.tr ? "Trigger" : t.uc != null ? `×${formatCompactCount(t.uc)}` : "";
      const wave = layout.isChain && layout.waveByNode && layout.waveByNode.has(name)
        ? `W${layout.waveByNode.get(name) + 1}`
        : null;

      const packEntries = [];
      if (!t.tr) {
        for (const [pname] of (t.ing || []).slice(0, 6)) {
          const sp = this.graph.sciencePackMap.get(pname);
          const iconRel = sp?.i || this.graph.items[`item:${pname}`]?.i;
          if (iconRel && atlasIcons[iconRel]) {
            packEntries.push(atlasIcons[iconRel]);
          }
        }
      }

      const textMaxW = Math.max(60, box.w - 68);
      let titleLines = [title];
      let titleMid = title;
      if (mctx) {
        mctx.font = this.palette.fontTitleHigh;
        titleLines = wrapTwoLines(mctx, title, textMaxW);
        mctx.font = this.palette.fontTitleMid;
        titleMid = truncateToWidth(mctx, title, textMaxW + 4);
      }

      const rec = {
        name,
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        cx: box.x + box.w * 0.5,
        cy: box.y + box.h * 0.5,
        status: st.status,
        progress: st.progress,
        title,
        titleLines,
        titleMid,
        statusText,
        costText,
        waveLabel: wave,
        iconEntry: t.i ? atlasIcons[t.i] || null : null,
        packEntries,
        _seen: 0,
      };
      this.nodeRecs.push(rec);
      this.nodeRecByName.set(name, rec);

      const gx0 = Math.floor(rec.x / GRID_CELL);
      const gy0 = Math.floor(rec.y / GRID_CELL);
      const gx1 = Math.floor((rec.x + rec.w) / GRID_CELL);
      const gy1 = Math.floor((rec.y + rec.h) / GRID_CELL);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const k = cellKey(gx, gy);
          let b = this.nodeGrid.get(k);
          if (!b) {
            b = [];
            this.nodeGrid.set(k, b);
          }
          b.push(rec);
        }
      }
    }

    for (const e of layout.edges) {
      const bothDone = this.graph.researchedSet.has(e.src) && this.graph.researchedSet.has(e.dst);
      const rec = {
        src: e.src,
        dst: e.dst,
        minX: e.minX,
        minY: e.minY,
        maxX: e.maxX,
        maxY: e.maxY,
        path2d: e.path2d,
        points: e.points,
        bothDone,
        _seen: 0,
      };
      this.edgeRecs.push(rec);

      const gx0 = Math.floor(rec.minX / GRID_CELL);
      const gy0 = Math.floor(rec.minY / GRID_CELL);
      const gx1 = Math.floor(rec.maxX / GRID_CELL);
      const gy1 = Math.floor(rec.maxY / GRID_CELL);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const k = cellKey(gx, gy);
          let b = this.edgeGrid.get(k);
          if (!b) {
            b = [];
            this.edgeGrid.set(k, b);
          }
          b.push(rec);
        }
      }
    }

    if (this.hoveredName && !this.nodeRecByName.has(this.hoveredName)) {
      this.hoveredName = null;
    }

    this.stage.requestFullRender();
  }

  setSelection(techName) {
    if (this.selectedName === techName) return;
    this.selectedName = techName;
    this.stage.requestOverlayRender();
  }

  setSearchMatches(matchSet) {
    this.searchMatchSet = matchSet && matchSet.size > 0 ? matchSet : null;
    this.stage.requestOverlayRender();
  }

  _getFocusSets(focusName) {
    if (!focusName || !this.nodeRecByName.has(focusName)) {
      return { chainSet: null, depSet: null };
    }
    if (this._focusCacheName === focusName) {
      return { chainSet: this._focusChainSet, depSet: this._focusDepSet };
    }
    const chainSet = new Set(this.graph.getAncestors(focusName));
    chainSet.add(focusName);
    const depSet = new Set(this.graph.techs[focusName]?.dep || []);
    this._focusCacheName = focusName;
    this._focusChainSet = chainSet;
    this._focusDepSet = depSet;
    return { chainSet, depSet };
  }

  _forEachVisible(grid, allList, bounds, fn) {
    const gx0 = Math.floor(bounds.minX / GRID_CELL);
    const gy0 = Math.floor(bounds.minY / GRID_CELL);
    const gx1 = Math.floor(bounds.maxX / GRID_CELL);
    const gy1 = Math.floor(bounds.maxY / GRID_CELL);
    const cellSpan = (gx1 - gx0 + 1) * (gy1 - gy0 + 1);

    // At overview zoom where the viewport spans many grid cells, a direct linear scan
    // over the compact array is faster than probing hundreds of cells.
    if (cellSpan > 120 || allList.length <= 64) {
      for (let i = 0; i < allList.length; i++) {
        const r = allList[i];
        const rx0 = r.minX !== undefined ? r.minX : r.x;
        const ry0 = r.minY !== undefined ? r.minY : r.y;
        const rx1 = r.maxX !== undefined ? r.maxX : r.x + r.w;
        const ry1 = r.maxY !== undefined ? r.maxY : r.y + r.h;
        if (rx1 < bounds.minX || rx0 > bounds.maxX || ry1 < bounds.minY || ry0 > bounds.maxY) {
          continue;
        }
        fn(r);
      }
      return;
    }

    const stamp = ++this._queryStamp;
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const bucket = grid.get(cellKey(gx, gy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const r = bucket[i];
          if (r._seen === stamp) continue;
          r._seen = stamp;
          const rx0 = r.minX !== undefined ? r.minX : r.x;
          const ry0 = r.minY !== undefined ? r.minY : r.y;
          const rx1 = r.maxX !== undefined ? r.maxX : r.x + r.w;
          const ry1 = r.maxY !== undefined ? r.maxY : r.y + r.h;
          if (rx1 < bounds.minX || rx0 > bounds.maxX || ry1 < bounds.minY || ry0 > bounds.maxY) {
            continue;
          }
          fn(r);
        }
      }
    }
  }

  _drawDotGrid(ctx, view) {
    if (view.scale < 0.32) return;
    const step = 22 * view.scale;
    if (step < 8) return;
    const ox = ((view.tx % step) + step) % step;
    const oy = ((view.ty % step) + step) % step;
    ctx.fillStyle = this.palette.bgGrid;
    const r = Math.max(1, Math.min(1.5, view.scale * 1.1));
    for (let x = ox; x < view.width; x += step) {
      for (let y = oy; y < view.height; y += step) {
        ctx.fillRect(x, y, r, r);
      }
    }
  }

  _strokeEdge(ctx, edge) {
    if (edge.path2d) {
      ctx.stroke(edge.path2d);
      return;
    }
    const pts = edge.points;
    if (!pts || pts.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();
  }

  _drawNodeCard(ctx, r, scale, { highlightAccent = false, isSelected = false, isHovered = false, isSearchMatch = false } = {}) {
    const pal = this.palette;
    const stPal = pal.status[r.status] || pal.status.locked;

    // Tier 3: Overview / Fit LOD (scale < 0.22)
    if (scale < 0.22) {
      const borderW = Math.min(5.5, 1.8 / Math.max(0.06, scale));
      if (r.status === "active" || isSelected) {
        ctx.fillStyle = pal.accentSoft;
        ctx.fillRect(r.x - 10, r.y - 10, r.w + 20, r.h + 20);
      }
      ctx.fillStyle = stPal.bg;
      ctx.fillRect(r.x, r.y, r.w, r.h);

      // Strong left status accent bar so status reads crisply from afar
      ctx.fillStyle = stPal.fg;
      ctx.fillRect(r.x, r.y, 18, r.h);

      if (scale >= 0.11 && r.iconEntry) {
        drawAtlasIconContained(ctx, r.iconEntry, this.atlasPages, r.x + 24, r.y + 11, 56, 56);
      }

      ctx.strokeStyle = isSelected ? pal.accent : isSearchMatch ? pal.status.available.fg : stPal.border;
      ctx.lineWidth = isSelected || isSearchMatch ? Math.min(8, 3 / Math.max(0.06, scale)) : borderW;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      return;
    }

    const isDashed = r.status === "queued" || r.status === "disabled";
    const isDisabled = r.status === "disabled";

    ctx.save();
    if (isDisabled && !isSelected && !isHovered) {
      ctx.globalAlpha = 0.72;
    }

    // Soft outer ring for active, chain-highlighted, search-match, or selected cards (no shadowBlur!)
    if (isSelected) {
      roundRectPath(ctx, r.x - 3, r.y - 3, r.w + 6, r.h + 6, CARD_RADIUS + 2);
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 3;
      ctx.stroke();
    } else if (isSearchMatch) {
      roundRectPath(ctx, r.x - 2.5, r.y - 2.5, r.w + 5, r.h + 5, CARD_RADIUS + 2);
      ctx.strokeStyle = pal.status.available.fg;
      ctx.lineWidth = 2.8;
      ctx.stroke();
    } else if (r.status === "active" || highlightAccent || isHovered) {
      roundRectPath(ctx, r.x - 2, r.y - 2, r.w + 4, r.h + 4, CARD_RADIUS + 1.5);
      ctx.strokeStyle = isHovered ? pal.borderStrong : pal.accentSoft;
      ctx.lineWidth = 3.5;
      ctx.stroke();
    }

    // Card background (opaque surface base prevents passing background edges from bleeding
    // through translucent dark-mode status tints) & status border
    roundRectPath(ctx, r.x, r.y, r.w, r.h, CARD_RADIUS);
    ctx.fillStyle = pal.surface;
    ctx.fill();
    ctx.fillStyle = stPal.bg;
    ctx.fill();

    // Bottom progress bar clipped cleanly inside card radius
    if (r.progress > 1e-4 && r.status !== "researched") {
      ctx.save();
      ctx.clip();
      const pw = Math.min(r.w, Math.max(3, r.w * r.progress));
      ctx.fillStyle = r.status === "active" ? pal.status.active.fg : pal.status.queued.fg;
      ctx.fillRect(r.x, r.y + r.h - 4, pw, 4);
      ctx.restore();
    }

    if (isDashed) ctx.setLineDash([6, 4]);
    ctx.strokeStyle = isHovered ? pal.accent : stPal.border;
    ctx.lineWidth = isHovered ? 2.2 : 2;
    ctx.stroke();
    if (isDashed) ctx.setLineDash([]);

    // Icon slot (left)
    const slotSize = 40;
    const slotX = r.x + 10;
    const slotY = r.y + (r.h - slotSize) * 0.5;
    roundRectPath(ctx, slotX, slotY, slotSize, slotSize, ICON_SLOT_RADIUS);
    ctx.fillStyle = pal.slotBg;
    ctx.fill();
    if (r.iconEntry) {
      drawAtlasIconContained(ctx, r.iconEntry, this.atlasPages, slotX + 3, slotY + 3, slotSize - 6, slotSize - 6);
    }

    const bodyX = slotX + slotSize + 9;
    const rightX = r.x + r.w - 10;

    // Tier 2: Mid LOD (0.22 <= scale < 0.40)
    if (scale < 0.4) {
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      ctx.font = pal.fontTitleMid;
      ctx.fillStyle = pal.text;
      ctx.fillText(r.titleMid, bodyX, r.y + 18);

      ctx.font = pal.fontMonoSmall;
      ctx.fillStyle = stPal.fg;
      ctx.fillText(r.statusText, bodyX, r.y + 44);

      if (r.waveLabel) {
        this._drawWavePill(ctx, r, pal);
      }
      ctx.restore();
      return;
    }

    // Tier 1: High LOD (scale >= 0.40)
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.font = pal.fontTitleHigh;
    ctx.fillStyle = pal.text;
    const lineH = 15;
    const titleStartY = r.titleLines.length === 1 ? r.y + 16 : r.y + 10;
    for (let i = 0; i < r.titleLines.length; i++) {
      ctx.fillText(r.titleLines[i], bodyX, titleStartY + i * lineH);
    }

    // Footer: science pack icons + cost on left, status tag on right
    const footerY = r.y + r.h - 21;
    let packX = bodyX;
    if (r.packEntries.length > 0) {
      for (let i = 0; i < r.packEntries.length; i++) {
        if (packX + 14 > rightX - 58) break;
        drawAtlasIconContained(ctx, r.packEntries[i], this.atlasPages, packX, footerY, 14, 14);
        packX += 16;
      }
    }
    if (r.costText) {
      ctx.font = pal.fontCost;
      ctx.fillStyle = pal.textMuted;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(r.costText, packX + (r.packEntries.length ? 2 : 0), footerY + 7);
    }

    ctx.font = pal.fontMonoSmall;
    ctx.fillStyle = stPal.fg;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(r.statusText, rightX, footerY + 7);

    // Wave badge in Isolate Chain mode
    if (r.waveLabel) {
      this._drawWavePill(ctx, r, pal);
    }

    ctx.restore();
  }

  _drawWavePill(ctx, r, pal) {
    ctx.font = pal.fontMonoTiny;
    const tw = ctx.measureText(r.waveLabel).width;
    const pw = tw + 8;
    const ph = 15;
    const px = r.x + r.w - pw - 5;
    const py = r.y + 4;
    roundRectPath(ctx, px, py, pw, ph, 4);
    ctx.fillStyle = pal.surface;
    ctx.fill();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = pal.textMuted;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(r.waveLabel, px + pw * 0.5, py + ph * 0.5 + 0.5);
  }

  _renderBase(ctx, view) {
    const pal = this.palette;
    ctx.fillStyle = pal.bgCanvas;
    ctx.fillRect(0, 0, view.width, view.height);

    if (!this.layout) return;

    this._drawDotGrid(ctx, view);

    const bounds = this.stage.getVisibleWorldBounds(64);
    const scale = view.scale;

    ctx.save();
    ctx.translate(view.tx, view.ty);
    ctx.scale(scale, scale);

    // 1. Edges pass (batched by default vs researched)
    const baseLineW = scale < 0.22 ? Math.min(4.2, 1.15 / Math.max(0.06, scale)) : 1.75;
    const defaultEdges = [];
    const doneEdges = [];
    this._forEachVisible(this.edgeGrid, this.edgeRecs, bounds, (e) => {
      if (e.bothDone) doneEdges.push(e);
      else defaultEdges.push(e);
    });

    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = baseLineW;

    if (defaultEdges.length > 0) {
      ctx.strokeStyle = pal.edgeDefault;
      ctx.globalAlpha = scale < 0.22 ? 0.42 : 0.65;
      for (let i = 0; i < defaultEdges.length; i++) {
        this._strokeEdge(ctx, defaultEdges[i]);
      }
    }

    if (doneEdges.length > 0) {
      ctx.strokeStyle = pal.edgeResearched;
      ctx.globalAlpha = scale < 0.22 ? 0.45 : 0.55;
      for (let i = 0; i < doneEdges.length; i++) {
        this._strokeEdge(ctx, doneEdges[i]);
      }
    }
    ctx.globalAlpha = 1;

    // 2. Visible nodes pass
    this._forEachVisible(this.nodeGrid, this.nodeRecs, bounds, (r) => {
      this._drawNodeCard(ctx, r, scale);
    });

    ctx.restore();
  }

  _renderOverlay(ctx, view) {
    if (!this.layout) return;
    const focusName = this.hoveredName || this.selectedName;
    const hasSearch = Boolean(this.searchMatchSet && this.searchMatchSet.size > 0);
    if (!focusName && !hasSearch) return;

    const pal = this.palette;
    const isFullTree = !this.layout.isChain;
    const { chainSet, depSet } = this._getFocusSets(focusName);
    const shouldDim = Boolean(focusName && isFullTree && chainSet);
    const bounds = this.stage.getVisibleWorldBounds(64);
    const scale = view.scale;

    if (shouldDim) {
      ctx.fillStyle = pal.dimScrim;
      ctx.fillRect(0, 0, view.width, view.height);
    }

    ctx.save();
    ctx.translate(view.tx, view.ty);
    ctx.scale(scale, scale);

    // 1. Highlighted chain & dependent edges
    if (chainSet) {
      const chainRemEdges = [];
      const chainDoneEdges = [];
      const depEdges = [];

      this._forEachVisible(this.edgeGrid, this.edgeRecs, bounds, (e) => {
        if (chainSet.has(e.src) && chainSet.has(e.dst)) {
          if (e.bothDone) chainDoneEdges.push(e);
          else chainRemEdges.push(e);
        } else if (e.src === focusName && depSet && depSet.has(e.dst)) {
          depEdges.push(e);
        }
      });

      const scaleBoost = scale < 0.28 ? Math.min(2.6, 0.7 / Math.max(0.06, scale)) : 1;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (chainDoneEdges.length > 0) {
        ctx.strokeStyle = pal.status.researched.fg;
        ctx.lineWidth = 2.6 * scaleBoost;
        ctx.globalAlpha = 0.92;
        for (let i = 0; i < chainDoneEdges.length; i++) this._strokeEdge(ctx, chainDoneEdges[i]);
      }

      if (chainRemEdges.length > 0) {
        ctx.strokeStyle = pal.edgeChain;
        ctx.lineWidth = 3.2 * scaleBoost;
        ctx.globalAlpha = 1;
        for (let i = 0; i < chainRemEdges.length; i++) this._strokeEdge(ctx, chainRemEdges[i]);
      }

      if (depEdges.length > 0) {
        ctx.strokeStyle = pal.edgeDependent;
        ctx.lineWidth = 2.6 * scaleBoost;
        ctx.globalAlpha = 0.95;
        for (let i = 0; i < depEdges.length; i++) this._strokeEdge(ctx, depEdges[i]);
      }
      ctx.globalAlpha = 1;
    }

    // 2. Highlighted / matched / selected / hovered nodes drawn crisply on top
    const deferredTop = [];
    this._forEachVisible(this.nodeGrid, this.nodeRecs, bounds, (r) => {
      const isSelected = r.name === this.selectedName;
      const isHovered = r.name === this.hoveredName;
      const inChain = Boolean(chainSet && chainSet.has(r.name));
      const isDep = Boolean(depSet && depSet.has(r.name));
      const isMatch = Boolean(this.searchMatchSet && this.searchMatchSet.has(r.name));

      if (!isSelected && !isHovered && !inChain && !isDep && !isMatch) return;
      if (isSelected || isHovered) {
        deferredTop.push({ r, isSelected, isHovered, inChain, isMatch });
        return;
      }
      this._drawNodeCard(ctx, r, scale, {
        highlightAccent: inChain && r.name !== focusName,
        isSelected: false,
        isHovered: false,
        isSearchMatch: isMatch,
      });
    });

    for (const item of deferredTop) {
      this._drawNodeCard(ctx, item.r, scale, {
        highlightAccent: item.inChain && item.r.name !== focusName,
        isSelected: item.isSelected,
        isHovered: item.isHovered,
        isSearchMatch: item.isMatch,
      });
    }

    ctx.restore();

    // 3. Crisp screen-space hover tooltip when zoomed out below High LOD
    if (this.hoveredName && scale < 0.55) {
      const rec = this.nodeRecByName.get(this.hoveredName);
      if (rec) {
        this._drawHoverTooltip(ctx, rec, view);
      }
    }
  }

  _drawHoverTooltip(ctx, rec, view) {
    const pal = this.palette;
    const stPal = pal.status[rec.status] || pal.status.locked;
    const screen = this.stage.worldToScreen(rec.cx, rec.y);
    const subtitle = rec.costText ? `${rec.statusText} · ${rec.costText}` : rec.statusText;

    ctx.save();
    ctx.font = pal.fontTooltipTitle;
    const titleW = ctx.measureText(rec.title).width;
    ctx.font = pal.fontTooltipSub;
    const subW = ctx.measureText(subtitle).width;

    const hasIcon = Boolean(rec.iconEntry);
    const iconBox = hasIcon ? 30 : 0;
    const padX = 10;
    const padY = 7;
    const gap = hasIcon ? 8 : 0;
    const boxW = Math.min(view.width - 24, Math.ceil(padX * 2 + iconBox + gap + Math.max(titleW, subW)));
    const boxH = 44;

    let bx = Math.round(screen.x - boxW * 0.5);
    let by = Math.round(screen.y - boxH - 10);
    bx = Math.max(12, Math.min(view.width - boxW - 12, bx));
    if (by < 12) {
      const bottomScreen = this.stage.worldToScreen(rec.cx, rec.y + rec.h);
      by = Math.min(view.height - boxH - 12, Math.round(bottomScreen.y + 10));
    }

    roundRectPath(ctx, bx, by, boxW, boxH, 8);
    ctx.fillStyle = pal.surface;
    ctx.fill();
    ctx.strokeStyle = stPal.border;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    if (hasIcon) {
      roundRectPath(ctx, bx + padX, by + padY, iconBox, iconBox, 5);
      ctx.fillStyle = pal.slotBg;
      ctx.fill();
      drawAtlasIconContained(ctx, rec.iconEntry, this.atlasPages, bx + padX + 2, by + padY + 2, iconBox - 4, iconBox - 4);
    }

    const tx = bx + padX + iconBox + gap;
    const maxTextW = boxW - padX * 2 - iconBox - gap;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = pal.fontTooltipTitle;
    ctx.fillStyle = pal.text;
    ctx.fillText(truncateToWidth(ctx, rec.title, maxTextW), tx, by + 7);

    ctx.font = pal.fontTooltipSub;
    ctx.fillStyle = stPal.fg;
    ctx.fillText(truncateToWidth(ctx, subtitle, maxTextW), tx, by + 24);
    ctx.restore();
  }

  destroy() {
    window.removeEventListener("fe-theme-change", this._onThemeChange);
    this.stage.destroy();
  }
}
