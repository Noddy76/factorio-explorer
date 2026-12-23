/**
 * High-performance Multi-Tier Cached Canvas 2D Factory Map Renderer.
 *
 * LOD 0 (< 4 px/tile):  Cropped overview.webp radar/map view + cached stations/tags/pins
 * LOD 2 (>= 4 px/tile): Unified 5-tier WorldChunkCache (blended terrain + baked sprites + belt items)
 *                       + batched dynamic wires, Alt-mode overlays, and cached rich-text labels
 * Overlay Canvas:       Dedicated transparent canvas for hover, selection, links, pins, and box-zoom
 *                       (zero base-map repaints on mouse hover or box-zoom drag!)
 */

import { AtlasPageManager, GLOBAL_VRAM_BUDGET_BYTES, TIERS, WorldChunkCache } from "./chunk_cache.js";
import {
  clearRichLabelCache,
  drawAltOverlay,
  drawAtlasIconEntry,
  drawFluidPortsAlt,
  drawInserterAltArrows,
  drawRail,
  drawRichLabelPill,
} from "./procedural.js";
import { parseRichText } from "./richtext.js";
import { chunkKey } from "./spatial.js";

function formatPlayerColor(col, fallback = "#38bdf8") {
  if (!col) return fallback;
  if (typeof col === "string") return col;
  if (Array.isArray(col) && col.length >= 3) {
    const r = Math.max(0, Math.min(255, Math.round(col[0] * 255)));
    const g = Math.max(0, Math.min(255, Math.round(col[1] * 255)));
    const b = Math.max(0, Math.min(255, Math.round(col[2] * 255)));
    return `rgb(${r}, ${g}, ${b})`;
  }
  return fallback;
}

function estimateRichTextWidth(text, hasLeadIcon = false) {
  const tokens = parseRichText(text || "");
  let w = hasLeadIcon ? 20 : 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "icon") w += 18;
    else if (t.text) w += t.text.length * 6.5;
  }
  return Math.min(220, Math.max(40, w + 16));
}

const LOD2_MIN_PPT = 4; // Matches Factorio 0.125 zoom transition from Map View to Sprite View
const MIN_PPT = 0.25;
const MAX_PPT = 128;

export class FactoryMapRenderer {
  constructor(canvas, overlayOrStore, storeOrAtlas, atlasOrCallbacks, maybeCallbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });

    // Support both (canvas, overlayCanvas, store, atlas, callbacks) and legacy (canvas, store, atlas, callbacks)
    if (overlayOrStore && typeof overlayOrStore.getContext === "function") {
      this.overlayCanvas = overlayOrStore;
      this.overlayCtx = overlayOrStore.getContext("2d");
      this.store = storeOrAtlas;
      this.atlas = atlasOrCallbacks;
      this.callbacks = maybeCallbacks || {};
    } else {
      this.overlayCanvas = null;
      this.overlayCtx = null;
      this.store = overlayOrStore;
      this.atlas = storeOrAtlas;
      this.callbacks = atlasOrCallbacks || {};
    }

    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = 1;
    this.height = 1;
    this._rect = { left: 0, top: 0, width: 1, height: 1 };

    // Camera: world coordinate at canvas center + zoom in CSS pixels per world tile
    this.camX = 0;
    this.camY = 0;
    this.ppt = 1.0;

    this.layers = {
      alt: true,
      stations: true,
      tags: true,
      status: true,
      circuits: true,
      power: true,
      inserterArrows: false,
      logistics: false,
      grid: false,
      players: false,
    };
    this._manualLabelsAtCloseZoom = false;

    this.overviewImg = null;
    this.iconPages = [];
    this._visibleRegionKeys = new Set();
    this._atlasBase = "";

    // Phase 4: Single dedicated OffscreenCanvas Bake & Region-Parse Web Worker (1x VRAM)
    this._useWorker = false;
    this._worker = null;
    this._workerReady = false;
    this._workerCaches = TIERS.map(() => new Map());
    this._workerTotalBytes = 0;
    this._workerInFlight = new Set();
    this._workerActiveTierId = -1;
    this._workerLastSentPpt = 0;
    this._cacheEpoch = 0;
    this._jobEpoch = 0;
    this._clearReqId = 0;
    this._clearWaiters = new Map();
    this._regionWaiters = new Map();
    this._workerVisibleTiles = [];
    this._workerMissingList = [];
    this._workerStats = {
      lastAckJobEpoch: 0,
      atlasIdle: true,
      pendingJobs: 0,
      baking: false,
      loadingRegions: 0,
      loadedRegions: 0,
      iconsReady: true,
      hdPagesLoaded: 0,
      lodPagesLoaded: 0,
      workerAtlasBytes: 0,
      tintMisses: 0,
    };

    const workerUrl = this.callbacks.workerUrl || null;
    if (workerUrl && typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined") {
      try {
        this._initWorker(workerUrl);
      } catch (err) {
        console.warn("Failed starting bake worker, falling back to main thread:", err);
        this._initMainThreadCache();
      }
    } else {
      this._initMainThreadCache();
    }

    this.hovered = null;          // { kind, ent?, res?, proto }
    this.selectedUnit = null;     // unit_number
    this.selectedEntity = null;   // raw entity tuple [u, pid, x, y, d, fl, ex]
    this.selectedDetail = null;   // full inspector detail object
    this.searchPins = [];         // [{ x, y, label, u? }]
    this.activePinIdx = -1;

    this._raf = 0;
    this._dirtyBase = true;
    this._dirtyOverlay = true;
    this._lastInputAt = 0;
    this._lastZoomAt = 0;
    this._settleTimer = 0;
    this._hoverRaf = 0;
    this._hasPendingHover = false;
    this._pendingHoverSx = 0;
    this._pendingHoverSy = 0;
    this._seenCrossWires = new Set();
    this._wireCells = [];
    this._wireBatchId = 0;
    this._elevBuf = [];

    this._dragging = false;
    this._dragMoved = false;
    this._dragStartX = 0;
    this._dragStartY = 0;
    this._lastX = 0;
    this._lastY = 0;
    this._boxZoom = null; // { x0, y0, x1, y1 }
    this._pointers = new Map();
    this._pinchDist = 0;

    this._perf = {
      baseFrames: 0,
      overlayFrames: 0,
      lastBaseMs: 0,
      lastOverlayMs: 0,
      lastChunkStats: null,
    };

    this._bindEvents();
    this._resize();
  }

  _initMainThreadCache() {
    this._useWorker = false;
    this._worker = null;
    this.chunkCache = new WorldChunkCache(this.atlas);
    this.pageManager = new AtlasPageManager(this.atlas, (hdMask, lodMask) => {
      this.chunkCache.invalidateAtlasPages(hdMask, lodMask, false);
      this.requestRender();
    });
    this.entityPages = this.pageManager.hdPages;
    this.entityLodPages = this.pageManager.lodPages;
    if (this._atlasBase) {
      this.pageManager.setAtlasBase(this._atlasBase);
    }
    this.store.setRegionLoader(null);
  }

  _initWorker(workerUrl) {
    this._worker = new Worker(workerUrl, { type: "module" });
    this._useWorker = true;
    this.chunkCache = null;
    this.pageManager = null;
    this.entityPages = [];
    this.entityLodPages = [];

    this._worker.onmessage = (ev) => this._onWorkerMessage(ev.data);
    this._worker.onerror = (err) => {
      console.warn("Bake worker error, falling back to main thread:", err);
      this._fallbackToMainThread();
    };
    this.store.setRegionLoader((rx, ry, sidx) => this._requestWorkerRegion(rx, ry, sidx));
  }

  _fallbackToMainThread() {
    if (!this._useWorker) return;
    if (this._worker) {
      try {
        this._worker.terminate();
      } catch (_) {}
    }
    this._clearWorkerCachesLocal();
    for (const waiters of this._regionWaiters.values()) {
      for (const res of waiters) res(null);
    }
    this._regionWaiters.clear();
    for (const res of this._clearWaiters.values()) res();
    this._clearWaiters.clear();
    this._initMainThreadCache();
    this.requestRender();
  }

  _requestWorkerRegion(rx, ry, sidx) {
    const reqKey = `${sidx}:${rx},${ry}`;
    return new Promise((resolve) => {
      let list = this._regionWaiters.get(reqKey);
      if (list) {
        list.push(resolve);
        return;
      }
      list = [resolve];
      this._regionWaiters.set(reqKey, list);
      this._worker.postMessage({ type: "ENSURE_REGION", surfaceIdx: sidx, rx, ry });
    });
  }

  _deleteWorkerEntry(tierIdx, key) {
    const cache = this._workerCaches[tierIdx];
    const entry = cache.get(key);
    if (entry === undefined) return false;
    cache.delete(key);
    if (entry) {
      this._workerTotalBytes -= entry.bytes || 0;
      if (entry.bitmap && typeof entry.bitmap.close === "function") entry.bitmap.close();
      if (entry.elevBitmap && typeof entry.elevBitmap.close === "function") entry.elevBitmap.close();
    }
    return true;
  }

  _clearWorkerCachesLocal() {
    for (let ti = 0; ti < this._workerCaches.length; ti++) {
      const cache = this._workerCaches[ti];
      for (const entry of cache.values()) {
        if (!entry) continue;
        if (entry.bitmap && typeof entry.bitmap.close === "function") entry.bitmap.close();
        if (entry.elevBitmap && typeof entry.elevBitmap.close === "function") entry.elevBitmap.close();
      }
      cache.clear();
    }
    this._workerTotalBytes = 0;
    this._workerInFlight.clear();
  }

  _onWorkerMessage(msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case "WORKER_READY":
        this._workerReady = true;
        break;

      case "STATUS":
        this._workerStats.atlasIdle = Boolean(msg.atlasIdle);
        this._workerStats.loadingRegions = msg.loadingRegions || 0;
        this._workerStats.loadedRegions = msg.loadedRegions || 0;
        this._workerStats.iconsReady = Boolean(msg.iconsReady);
        this._workerStats.hdPagesLoaded = msg.hdPagesLoaded || 0;
        this._workerStats.lodPagesLoaded = msg.lodPagesLoaded || 0;
        this._workerStats.workerAtlasBytes = msg.workerAtlasBytes || 0;
        this._workerStats.tintMisses = msg.tintMisses || 0;
        if (msg.cacheEpoch === this._cacheEpoch) {
          this._workerStats.lastAckJobEpoch = msg.lastAckJobEpoch || 0;
          this._workerStats.pendingJobs = msg.pendingJobs || 0;
          this._workerStats.baking = Boolean(msg.baking);
        }
        break;

      case "REGION_READY": {
        const reqKey = `${msg.surfaceIdx}:${msg.rx},${msg.ry}`;
        const waiters = this._regionWaiters.get(reqKey);
        if (waiters) {
          this._regionWaiters.delete(reqKey);
          for (let i = 0; i < waiters.length; i++) waiters[i](msg.compact || null);
        }
        break;
      }

      case "CHUNKS_READY": {
        const curSidx = this.store.surface ? this.store.surface.index : -1;
        const chunks = msg.chunks || [];
        if (msg.surfaceIdx !== curSidx || msg.cacheEpoch !== this._cacheEpoch) {
          for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i];
            if (c.bitmap && typeof c.bitmap.close === "function") c.bitmap.close();
            if (c.elevBitmap && typeof c.elevBitmap.close === "function") c.elevBitmap.close();
          }
          break;
        }
        for (let i = 0; i < chunks.length; i++) {
          const c = chunks[i];
          this._workerInFlight.delete(`${c.tierId}:${c.key}`);
          const cache = this._workerCaches[c.tierId];
          const existing = cache.get(c.key);
          if (existing) {
            this._workerTotalBytes -= existing.bytes || 0;
            if (existing.bitmap && typeof existing.bitmap.close === "function") existing.bitmap.close();
            if (existing.elevBitmap && typeof existing.elevBitmap.close === "function") existing.elevBitmap.close();
          }
          const tierBytes = TIERS[c.tierId].bytes;
          const bytes = c.isEmpty ? 0 : (tierBytes + (c.elevBitmap ? tierBytes : 0));
          cache.delete(c.key);
          cache.set(c.key, {
            bitmap: c.bitmap || null,
            elevBitmap: c.elevBitmap || null,
            bytes,
            pxSize: TIERS[c.tierId].pxSize,
            tx: c.tx,
            ty: c.ty,
            empty: Boolean(c.isEmpty),
            dirty: false,
            hasPendingAtlas: Boolean(c.hasPendingAtlas),
          });
          this._workerTotalBytes += bytes;
        }
        if (chunks.length > 0) this.requestRender();
        break;
      }

      case "CHUNK_READY": {
        const curSidx = this.store.surface ? this.store.surface.index : -1;
        if (msg.surfaceIdx !== curSidx || msg.cacheEpoch !== this._cacheEpoch) {
          if (msg.bitmap && typeof msg.bitmap.close === "function") msg.bitmap.close();
          if (msg.elevBitmap && typeof msg.elevBitmap.close === "function") msg.elevBitmap.close();
          break;
        }
        this._workerInFlight.delete(`${msg.tierId}:${msg.key}`);
        const cache = this._workerCaches[msg.tierId];
        const existing = cache.get(msg.key);
        if (existing) {
          this._workerTotalBytes -= existing.bytes || 0;
          if (existing.bitmap && typeof existing.bitmap.close === "function") existing.bitmap.close();
          if (existing.elevBitmap && typeof existing.elevBitmap.close === "function") existing.elevBitmap.close();
        }
        const tierBytes = TIERS[msg.tierId].bytes;
        const bytes = msg.isEmpty ? 0 : (tierBytes + (msg.elevBitmap ? tierBytes : 0));
        cache.delete(msg.key);
        cache.set(msg.key, {
          bitmap: msg.bitmap || null,
          elevBitmap: msg.elevBitmap || null,
          bytes,
          pxSize: TIERS[msg.tierId].pxSize,
          tx: msg.tx,
          ty: msg.ty,
          empty: Boolean(msg.isEmpty),
          dirty: false,
          hasPendingAtlas: Boolean(msg.hasPendingAtlas),
        });
        this._workerTotalBytes += bytes;
        this.requestRender();
        break;
      }

      case "INVALIDATE_CHUNKS": {
        const curSidx = this.store.surface ? this.store.surface.index : -1;
        if (msg.surfaceIdx !== curSidx || msg.cacheEpoch !== this._cacheEpoch) break;
        const byTier = msg.invalidatedByTier || [];
        let touched = false;
        for (let i = 0; i < byTier.length; i++) {
          const [ti, keys] = byTier[i];
          const cache = this._workerCaches[ti];
          for (let j = 0; j < keys.length; j++) {
            const key = keys[j];
            this._workerInFlight.delete(`${ti}:${key}`);
            const entry = cache.get(key);
            if (entry) {
              entry.dirty = true;
              touched = true;
            }
          }
        }
        if (touched) {
          this.requestRender();
        }
        break;
      }

      case "CACHE_CLEARED": {
        const resolve = this._clearWaiters.get(msg.reqId);
        if (resolve) {
          this._clearWaiters.delete(msg.reqId);
          resolve();
        }
        break;
      }
    }
  }

  clearChunkCache() {
    if (this._useWorker) {
      this._clearWorkerCachesLocal();
      this._cacheEpoch++;
      this._jobEpoch = 0;
      this._workerActiveTierId = -1;
      this._workerLastSentPpt = 0;
      this._workerStats.lastAckJobEpoch = 0;
      this._workerStats.pendingJobs = 0;
      this._workerStats.baking = false;
      const reqId = ++this._clearReqId;
      return new Promise((resolve) => {
        this._clearWaiters.set(reqId, resolve);
        this._worker.postMessage({ type: "CLEAR_CACHE", reqId, cacheEpoch: this._cacheEpoch });
      });
    }
    this.chunkCache.clear();
  }

  isSettled() {
    if (!this.store.surface || !this.overviewImg) return false;
    if (this.iconPages.length > 0 && !this.iconPages.every(Boolean)) return false;
    if (this._dirtyBase || this._settleTimer) return false;
    if (this._useWorker) {
      if (!this._workerStats.iconsReady) return false;
      if (!this._workerStats.atlasIdle) return false;
      if (this.getLod() === 0) return true;
      if (this.store.loadingRegions.size > 0 || this._workerStats.loadingRegions > 0) return false;
      if (this._workerInFlight.size > 0) return false;
      if (this._workerStats.pendingJobs > 0 || this._workerStats.baking) return false;
      if (this._workerStats.lastAckJobEpoch !== this._jobEpoch) return false;
      const cs = this._perf.lastChunkStats;
      if (!cs || cs.pending !== 0 || (cs.pendingAtlas || 0) !== 0) return false;
      return true;
    }
    if (!this.pageManager.isIdle()) return false;
    if (this.getLod() === 0) return true;
    if (this.store.loadingRegions.size > 0) return false;
    const cs = this._perf.lastChunkStats;
    if (!cs || cs.pending !== 0) return false;
    return true;
  }

  getPerfStats() {
    let atlasBytes = this._useWorker
      ? (this._workerStats.workerAtlasBytes || 0)
      : (this.pageManager ? this.pageManager.getVramBytes() : 0);
    for (let i = 0; i < this.iconPages.length; i++) {
      const p = this.iconPages[i];
      if (p) atlasBytes += (p.naturalWidth || p.width || 0) * (p.naturalHeight || p.height || 0) * 4;
    }
    if (this.overviewImg) {
      atlasBytes +=
        (this.overviewImg.naturalWidth || this.overviewImg.width || 0) *
        (this.overviewImg.naturalHeight || this.overviewImg.height || 0) * 4;
    }
    if (!this._useWorker && this.chunkCache) {
      atlasBytes += this.chunkCache._maskTintBytes || 0;
      if (this.chunkCache._pageMip2) {
        for (const m of this.chunkCache._pageMip2.values()) {
          if (m && m.width && m.height) atlasBytes += m.width * m.height * 4;
        }
      }
    }
    return {
      ...this._perf,
      ppt: this.ppt,
      dpr: this.dpr,
      lod: this.getLod(),
      workerMode: this._useWorker,
      loadedRegions: this.store.regions.size,
      hdPagesLoaded: this._useWorker
        ? this._workerStats.hdPagesLoaded
        : (this.pageManager ? this.pageManager._hdLoadedCount : 0),
      lodPagesLoaded: this._useWorker
        ? this._workerStats.lodPagesLoaded
        : (this.pageManager ? this.pageManager._lodLoadedCount : 0),
      vramMB: this._perf.lastChunkStats
        ? Number((this._perf.lastChunkStats.vramBytes / (1024 * 1024)).toFixed(2))
        : 0,
      atlasVramMB: Number((atlasBytes / (1024 * 1024)).toFixed(2)),
    };
  }

  loadAtlases(atlasBase) {
    this._atlasBase = atlasBase || "";
    const iNames = this.atlas.icon_pages || [];
    this.iconPages = new Array(iNames.length).fill(null);

    if (this._useWorker) {
      this._workerStats.iconsReady = iNames.length === 0;
      this._worker.postMessage({
        type: "INIT",
        manifest: this.store.manifest,
        prototypes: this.store.prototypes,
        atlas: this.atlas,
        atlasBase: this._atlasBase,
      });
      iNames.forEach((fname, idx) => {
        const url = this._atlasBase + fname;
        fetch(url, { priority: "high" })
          .then((res) => (res.ok ? res.blob() : null))
          .then((blob) => {
            if (!blob) return;
            if (this._useWorker && this._worker) {
              this._worker.postMessage({ type: "ICON_BLOB", idx, blob });
            }
            return createImageBitmap(blob).then((bmp) => {
              this.iconPages[idx] = bmp;
              clearRichLabelCache();
              this.requestRender();
            });
          })
          .catch(() => {});
      });
      return;
    }

    const loadAsyncBitmap = (url, onReady, fetchPriority = "high") => {
      if (typeof createImageBitmap === "function") {
        fetch(url, { priority: fetchPriority })
          .then((res) => (res.ok ? res.blob() : null))
          .then((blob) => (blob ? createImageBitmap(blob) : null))
          .then((bmp) => {
            if (bmp) onReady(bmp);
          })
          .catch(() => {
            const img = new Image();
            img.decoding = "async";
            img.onload = () => onReady(img);
            img.src = url;
          });
      } else {
        const img = new Image();
        img.decoding = "async";
        img.onload = () => onReady(img);
        img.src = url;
      }
    };

    // Entity HD & LOD pages stream strictly on demand via AtlasPageManager (0 entity pages fetched in Map View!)
    this.pageManager.setAtlasBase(this._atlasBase);
    this.entityPages = this.pageManager.hdPages;
    this.entityLodPages = this.pageManager.lodPages;

    iNames.forEach((fname, idx) => {
      loadAsyncBitmap(this._atlasBase + fname, (bmp) => {
        this.iconPages[idx] = bmp;
        this.chunkCache.invalidateAtlasPage(idx, true);
        clearRichLabelCache();
        this.requestRender();
      }, "high");
    });
  }

  setSurface(surface) {
    this.hovered = null;
    this.selectedUnit = null;
    this.selectedEntity = null;
    this.selectedDetail = null;
    this.searchPins = [];
    this.activePinIdx = -1;
    if (this._useWorker) {
      this._clearWorkerCachesLocal();
      this._cacheEpoch++;
      this._jobEpoch = 0;
      this._workerActiveTierId = -1;
      this._workerLastSentPpt = 0;
      this._workerStats.lastAckJobEpoch = 0;
      this._workerStats.pendingJobs = 0;
      this._workerStats.baking = false;
      for (const waiters of this._regionWaiters.values()) {
        for (const res of waiters) res(null);
      }
      this._regionWaiters.clear();
      this._worker.postMessage({ type: "SET_SURFACE", surface, cacheEpoch: this._cacheEpoch });
    } else if (this.chunkCache) {
      this.chunkCache.clear();
    }
    clearRichLabelCache();

    // Precompute rich-text label widths once per surface instead of running regex parsing every frame
    if (surface && surface.stations) {
      for (let i = 0; i < surface.stations.length; i++) {
        const st = surface.stations[i];
        st._estW = estimateRichTextWidth(st.name || "Stop", false);
      }
    }
    if (surface && surface.tags) {
      for (let i = 0; i < surface.tags.length; i++) {
        const tg = surface.tags[i];
        tg._estW = estimateRichTextWidth(tg.text || "", Boolean(tg.icon));
      }
    }

    if (this.overviewImg && typeof this.overviewImg.close === "function") {
      this.overviewImg.close();
    }
    this.overviewImg = null;

    const targetSurface = surface;
    const onOverviewReady = (bmp) => {
      if (this.store.surface !== targetSurface) {
        if (bmp && typeof bmp.close === "function") bmp.close();
        return;
      }
      this.overviewImg = bmp;
      this.requestRender();
    };

    if (typeof createImageBitmap === "function") {
      fetch(surface.overview_url, { priority: "high" })
        .then((res) => (res.ok ? res.blob() : null))
        .then((blob) => (blob ? createImageBitmap(blob) : null))
        .then((bmp) => {
          if (bmp) onOverviewReady(bmp);
        })
        .catch(() => {
          const img = new Image();
          img.decoding = "async";
          img.onload = () => onOverviewReady(img);
          img.src = surface.overview_url;
        });
    } else {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => onOverviewReady(img);
      img.src = surface.overview_url;
    }
    this.fitWorld();
  }

  fitWorld() {
    const s = this.store.surface;
    if (!s) return;
    const [x0, y0] = s.world_min;
    const [x1, y1] = s.world_max;
    const w = Math.max(64, x1 - x0);
    const h = Math.max(64, y1 - y0);
    this.camX = (x0 + x1) * 0.5;
    this.camY = (y0 + y1) * 0.5;
    const pad = 0.92;
    this.ppt = Math.max(MIN_PPT, Math.min(MAX_PPT, Math.min((this.width * pad) / w, (this.height * pad) / h)));
    this._notifyCamera();
    this.requestRender();
  }

  setView(wx, wy, ppt) {
    this._lastInputAt = 0;
    this._lastZoomAt = 0;
    if (this._settleTimer) {
      clearTimeout(this._settleTimer);
      this._settleTimer = 0;
    }
    this.camX = wx;
    this.camY = wy;
    if (Number.isFinite(ppt)) {
      this.ppt = Math.max(MIN_PPT, Math.min(MAX_PPT, ppt));
    }
    this._notifyCamera();
    this.requestRender();
  }

  zoomBy(factor, anchorCssX = this.width * 0.5, anchorCssY = this.height * 0.5) {
    const now = performance.now();
    this._lastInputAt = now;
    this._lastZoomAt = now;
    if (this._settleTimer) {
      clearTimeout(this._settleTimer);
      this._settleTimer = 0;
    }
    const wxBefore = (anchorCssX - this.width * 0.5) / this.ppt + this.camX;
    const wyBefore = (anchorCssY - this.height * 0.5) / this.ppt + this.camY;
    this.ppt = Math.max(MIN_PPT, Math.min(MAX_PPT, this.ppt * factor));
    const wxAfter = (anchorCssX - this.width * 0.5) / this.ppt + this.camX;
    const wyAfter = (anchorCssY - this.height * 0.5) / this.ppt + this.camY;
    this.camX += wxBefore - wxAfter;
    this.camY += wyBefore - wyAfter;
    this._notifyCamera();
    this.requestRender();
  }

  setLayer(name, enabled, isManual = false) {
    const on = Boolean(enabled);
    this.layers[name] = on;
    if (name === "stations" || name === "tags") {
      if (isManual) {
        this._manualLabelsAtCloseZoom = on && this.ppt >= 16;
      } else if (!on) {
        this._manualLabelsAtCloseZoom = false;
      }
    }
    this.requestRender();
  }

  setSelection(ent, detail) {
    this.selectedEntity = ent || null;
    this.selectedUnit = ent && ent[0] ? ent[0] : null;
    this.selectedDetail = detail || null;
    this.requestOverlayRender();
  }

  setSearchPins(pins, activeIdx = 0) {
    this.searchPins = pins || [];
    this.activePinIdx = pins && pins.length ? activeIdx : -1;
    this.requestOverlayRender();
  }

  worldToScreen(wx, wy) {
    return [
      (wx - this.camX) * this.ppt + this.width * 0.5,
      (wy - this.camY) * this.ppt + this.height * 0.5,
    ];
  }

  screenToWorld(sx, sy) {
    return [
      (sx - this.width * 0.5) / this.ppt + this.camX,
      (sy - this.height * 0.5) / this.ppt + this.camY,
    ];
  }

  getLod() {
    return this.ppt >= LOD2_MIN_PPT ? 2 : 0;
  }

  _scheduleRaf() {
    if (!this._raf) {
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        if (this._dirtyBase) {
          this._dirtyBase = false;
          const t0 = performance.now();
          this.render();
          this._perf.lastBaseMs = performance.now() - t0;
          this._perf.baseFrames++;
        }
        if (this._dirtyOverlay) {
          this._dirtyOverlay = false;
          const t0 = performance.now();
          this.renderOverlay();
          this._perf.lastOverlayMs = performance.now() - t0;
          this._perf.overlayFrames++;
        }
      });
    }
  }

  requestRender() {
    this._dirtyBase = true;
    this._dirtyOverlay = true;
    this._scheduleRaf();
  }

  requestOverlayRender() {
    if (!this.overlayCtx) {
      this.requestRender();
      return;
    }
    this._dirtyOverlay = true;
    this._scheduleRaf();
  }

  _updateRect() {
    const r = this.canvas.getBoundingClientRect();
    this._rect.left = r.left;
    this._rect.top = r.top;
    this._rect.width = r.width;
    this._rect.height = r.height;
  }

  _resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.width = Math.max(1, Math.floor(rect.width));
    this.height = Math.max(1, Math.floor(rect.height));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(this.width * this.dpr);
    const ph = Math.round(this.height * this.dpr);
    this.canvas.width = pw;
    this.canvas.height = ph;
    if (this.overlayCanvas) {
      this.overlayCanvas.width = pw;
      this.overlayCanvas.height = ph;
    }
    this._updateRect();
    this.requestRender();
  }

  _notifyCamera() {
    if (this.callbacks.onCameraChange) {
      this.callbacks.onCameraChange({ x: this.camX, y: this.camY, ppt: this.ppt, lod: this.getLod() });
    }
  }

  _bindEvents() {
    const ro = new ResizeObserver(() => this._resize());
    ro.observe(this.canvas.parentElement);
    window.addEventListener("scroll", () => this._updateRect(), { passive: true });
    window.addEventListener("resize", () => this._updateRect(), { passive: true });

    this.canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 && ev.pointerType === "mouse") return;
      this._hasPendingHover = false;
      if (this._hoverRaf) {
        cancelAnimationFrame(this._hoverRaf);
        this._hoverRaf = 0;
      }
      this.canvas.setPointerCapture(ev.pointerId);
      this._pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      if (this._pointers.size === 2) {
        const pts = [...this._pointers.values()];
        this._pinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this._dragging = false;
        return;
      }

      const sx = ev.clientX - this._rect.left;
      const sy = ev.clientY - this._rect.top;

      if (ev.shiftKey) {
        this._boxZoom = { x0: sx, y0: sy, x1: sx, y1: sy };
        this._dragging = false;
        this.requestOverlayRender();
        return;
      }

      this._dragging = true;
      this._dragMoved = false;
      this._dragStartX = sx;
      this._dragStartY = sy;
      this._lastX = sx;
      this._lastY = sy;
      this.canvas.classList.add("dragging");
    });

    this.canvas.addEventListener("pointermove", (ev) => {
      const sx = ev.clientX - this._rect.left;
      const sy = ev.clientY - this._rect.top;

      if (this._pointers.has(ev.pointerId)) {
        this._pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      }

      if (this._pointers.size === 2) {
        const pts = [...this._pointers.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (this._pinchDist > 0 && dist > 0) {
          const midX = (pts[0].x + pts[1].x) * 0.5 - this._rect.left;
          const midY = (pts[0].y + pts[1].y) * 0.5 - this._rect.top;
          this.zoomBy(dist / this._pinchDist, midX, midY);
        }
        this._pinchDist = dist;
        return;
      }

      if (this._boxZoom) {
        this._boxZoom.x1 = sx;
        this._boxZoom.y1 = sy;
        this.requestOverlayRender();
        return;
      }

      if (this._dragging) {
        this._lastInputAt = performance.now();
        if (this._settleTimer) {
          clearTimeout(this._settleTimer);
          this._settleTimer = 0;
        }
        const dx = sx - this._lastX;
        const dy = sy - this._lastY;
        if (Math.hypot(sx - this._dragStartX, sy - this._dragStartY) > 4) {
          this._dragMoved = true;
        }
        this.camX -= dx / this.ppt;
        this.camY -= dy / this.ppt;
        this._lastX = sx;
        this._lastY = sy;
        this._notifyCamera();
        this.requestRender();
        return;
      }

      // Coalesce hover hitTest & tooltip DOM updates into requestAnimationFrame (avoids 120-1000Hz event storms)
      this._pendingHoverSx = sx;
      this._pendingHoverSy = sy;
      this._hasPendingHover = true;
      if (!this._hoverRaf) {
        this._hoverRaf = requestAnimationFrame(() => this._flushHover());
      }
    });

    const endPointer = (ev) => {
      this._pointers.delete(ev.pointerId);
      if (this._pointers.size < 2) this._pinchDist = 0;

      if (this._boxZoom) {
        const b = this._boxZoom;
        this._boxZoom = null;
        const bw = Math.abs(b.x1 - b.x0);
        const bh = Math.abs(b.y1 - b.y0);
        if (bw > 12 && bh > 12) {
          const [wx0, wy0] = this.screenToWorld(Math.min(b.x0, b.x1), Math.min(b.y0, b.y1));
          const [wx1, wy1] = this.screenToWorld(Math.max(b.x0, b.x1), Math.max(b.y0, b.y1));
          const newPpt = Math.min(this.width / Math.max(1, wx1 - wx0), this.height / Math.max(1, wy1 - wy0));
          this.setView((wx0 + wx1) * 0.5, (wy0 + wy1) * 0.5, newPpt);
        } else {
          this.requestOverlayRender();
        }
        return;
      }

      if (this._dragging) {
        this._dragging = false;
        this.canvas.classList.remove("dragging");
        if (!this._dragMoved) {
          const sx = ev.clientX - this._rect.left;
          const sy = ev.clientY - this._rect.top;
          const [wx, wy] = this.screenToWorld(sx, sy);
          this._handleClick(wx, wy);
        }
      }
    };

    this.canvas.addEventListener("pointerup", endPointer);
    this.canvas.addEventListener("pointercancel", endPointer);
    this.canvas.addEventListener("pointerleave", () => {
      this._hasPendingHover = false;
      if (this._hoverRaf) {
        cancelAnimationFrame(this._hoverRaf);
        this._hoverRaf = 0;
      }
      if (!this._dragging && this.hovered) {
        this.hovered = null;
        this.canvas.classList.remove("pointer-entity");
        if (this.callbacks.onHover) this.callbacks.onHover(null, 0, 0);
        this.requestOverlayRender();
      }
    });

    this.canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const sx = ev.clientX - this._rect.left;
        const sy = ev.clientY - this._rect.top;
        let dy = ev.deltaY;
        if (ev.deltaMode === 1) dy *= 16;
        else if (ev.deltaMode === 2) dy *= 400;
        dy = Math.max(-240, Math.min(240, dy));
        const factor = Math.pow(1.0018, -dy);
        this.zoomBy(factor, sx, sy);
      },
      { passive: false }
    );

    this.canvas.addEventListener("dblclick", (ev) => {
      this.zoomBy(2.0, ev.clientX - this._rect.left, ev.clientY - this._rect.top);
    });
  }

  _flushHover() {
    this._hoverRaf = 0;
    if (!this._hasPendingHover || this._dragging || this._boxZoom) return;
    this._hasPendingHover = false;
    const sx = this._pendingHoverSx;
    const sy = this._pendingHoverSy;
    const wx = (sx - this.width * 0.5) / this.ppt + this.camX;
    const wy = (sy - this.height * 0.5) / this.ppt + this.camY;
    if (this.callbacks.onCursorMove) this.callbacks.onCursorMove(wx, wy);

    if (this.getLod() >= 2 || this.store.regions.size > 0) {
      const hit = this.store.hitTest(wx, wy, Math.max(this.ppt, 4));
      const changed =
        (hit && !this.hovered) ||
        (!hit && this.hovered) ||
        (hit && this.hovered && (hit.ent !== this.hovered.ent || hit.res !== this.hovered.res));
      this.hovered = hit;
      if (changed) {
        this.canvas.classList.toggle("pointer-entity", Boolean(hit));
        this.requestOverlayRender();
      }
      if (this.callbacks.onHover) this.callbacks.onHover(hit, sx, sy);
    } else if (this.hovered) {
      this.hovered = null;
      this.canvas.classList.remove("pointer-entity");
      if (this.callbacks.onHover) this.callbacks.onHover(null, sx, sy);
      this.requestOverlayRender();
    }
  }

  async _handleClick(wx, wy) {
    const [rx, ry] = this.store.worldToRegion(wx, wy);
    if (!this.store.getRegion(rx, ry)) {
      await this.store.ensureRegion(rx, ry);
    }
    const hit = this.store.hitTest(wx, wy, Math.max(this.ppt, 12));
    if (this.callbacks.onSelect) {
      this.callbacks.onSelect(hit, wx, wy);
    }
  }

  onRegionLoaded(rx, ry) {
    if (!this._useWorker && this.chunkCache) {
      this.chunkCache.invalidateRegionBorder(rx, ry, this.store.regionSize);
    }
    this.requestRender();
  }

  _drawOverviewCropped(ctx, surface, minX, minY, maxX, maxY, lod, ppt) {
    const img = this.overviewImg;
    if (!img) return;
    const imgW = img.naturalWidth || img.width || 0;
    const imgH = img.naturalHeight || img.height || 0;
    if (imgW === 0 || imgH === 0 || (img.complete !== undefined && !img.complete)) return;

    const wx0 = surface.world_min[0];
    const wy0 = surface.world_min[1];
    const wx1 = surface.world_max[0];
    const wy1 = surface.world_max[1];
    const worldW = wx1 - wx0;
    const worldH = wy1 - wy0;
    if (worldW <= 0 || worldH <= 0) return;

    // Crop to exact visible intersection so zooming deep never stretches full-world rects
    const vx0 = minX > wx0 ? minX : wx0;
    const vy0 = minY > wy0 ? minY : wy0;
    const vx1 = maxX < wx1 ? maxX : wx1;
    const vy1 = maxY < wy1 ? maxY : wy1;
    if (vx1 <= vx0 || vy1 <= vy0) return;

    const scaleX = imgW / worldW;
    const scaleY = imgH / worldH;
    const sx = (vx0 - wx0) * scaleX;
    const sy = (vy0 - wy0) * scaleY;
    const sw = (vx1 - vx0) * scaleX;
    const sh = (vy1 - vy0) * scaleY;

    const halfW = this.width * 0.5;
    const halfH = this.height * 0.5;
    const dx = (vx0 - this.camX) * ppt + halfW;
    const dy = (vy0 - this.camY) * ppt + halfH;
    const dw = (vx1 - vx0) * ppt;
    const dh = (vy1 - vy0) * ppt;

    const ovScale = surface.overview_scale || 1;
    ctx.imageSmoothingEnabled = lod === 0 && ppt < ovScale;
    ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
    ctx.imageSmoothingEnabled = true;
  }

  render() {
    const ctx = this.ctx;
    const surface = this.store.surface;
    const prototypes = this.store.prototypes;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = "#0b0f14";
    ctx.fillRect(0, 0, this.width, this.height);

    if (!surface || !prototypes) return;

    if (this.pageManager) this.pageManager.beginFrame();
    const ppt = this.ppt;
    const halfW = this.width * 0.5;
    const halfH = this.height * 0.5;
    const minX = this.camX - halfW / ppt;
    const maxX = this.camX + halfW / ppt;
    const minY = this.camY - halfH / ppt;
    const maxY = this.camY + halfH / ppt;
    const lod = this.getLod();

    if (lod === 0) {
      this._perf.lastChunkStats = null;
      if (this._useWorker && (this._workerInFlight.size > 0 || this._workerActiveTierId !== -1)) {
        this._workerInFlight.clear();
        this._workerActiveTierId = -1;
        this._workerLastSentPpt = 0;
        this._jobEpoch++;
        this._worker.postMessage({
          type: "SYNC_VIEWPORT",
          surfaceIdx: surface.index,
          cacheEpoch: this._cacheEpoch,
          jobEpoch: this._jobEpoch,
          tierId: -1,
          wanted: [],
          visibleRegionKeys: [],
        });
      }
      this._drawOverviewCropped(ctx, surface, minX, minY, maxX, maxY, lod, ppt);
      // Subtle charted-world boundary frame in Map View
      const bx0 = (surface.world_min[0] - this.camX) * ppt + halfW;
      const by0 = (surface.world_min[1] - this.camY) * ppt + halfH;
      const bw = (surface.world_max[0] - surface.world_min[0]) * ppt;
      const bh = (surface.world_max[1] - surface.world_min[1]) * ppt;
      ctx.save();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
      ctx.lineWidth = 1;
      ctx.strokeRect(bx0, by0, bw, bh);
      ctx.restore();
      if (this.layers.power && this.store.regions.size > 0) {
        this._renderMapElectricGrid(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH);
      }
    } else {
      // Stream visible 256x256 regions (+48-tile margin covers T0/T1 chunk + max overhang halo!)
      const coords = this.store.getVisibleRegionCoords(minX - 48, minY - 48, maxX + 48, maxY + 48);
      const visibleKeys = this._visibleRegionKeys;
      visibleKeys.clear();
      const loadedRegions = [];
      for (let i = 0; i < coords.length; i++) {
        const rx = coords[i][0];
        const ry = coords[i][1];
        visibleKeys.add(this.store.regionKey(rx, ry));
        const reg = this.store.getRegion(rx, ry);
        if (reg) {
          loadedRegions.push(reg);
        } else {
          this.store.ensureRegion(rx, ry);
        }
      }
      if (this.store.regions.size > this.store.maxRegions) {
        const evictedKeys = this._useWorker ? [] : null;
        this.store.evictRegions(visibleKeys, evictedKeys);
        if (evictedKeys && evictedKeys.length > 0) {
          this._worker.postMessage({
            type: "EVICT_REGIONS",
            surfaceIdx: surface.index,
            keys: evictedKeys,
          });
        }
      }

      // Render unified static world chunks (terrain + static entities + belt items);
      // overview.webp backdrop is drawn ONLY if any visible in-bounds tile is unloaded or uncached.
      const inputAge = performance.now() - this._lastInputAt;
      const isInteracting = inputAge < 100;
      const hasOverview = Boolean(
        this.overviewImg &&
        (this.overviewImg.complete === undefined
          ? this.overviewImg.width > 0
          : (this.overviewImg.complete && this.overviewImg.naturalWidth > 0))
      );

      if (this._useWorker) {
        const wRes = this._renderWorkerChunks(
          ctx,
          surface,
          minX,
          minY,
          maxX,
          maxY,
          ppt,
          isInteracting,
          () => this._drawOverviewCropped(ctx, surface, minX, minY, maxX, maxY, lod, ppt)
        );
        this._perf.lastChunkStats = wRes.stats;
        if (wRes.needSettleTimer && !this._settleTimer) {
          const delay = Math.max(16, Math.ceil(105 - inputAge));
          this._settleTimer = setTimeout(() => {
            this._settleTimer = 0;
            this.requestRender();
          }, delay);
        } else if (!isInteracting && this._settleTimer) {
          clearTimeout(this._settleTimer);
          this._settleTimer = 0;
        }

        // Dynamic toggleable wires -> sparse elevated chunk bitmaps -> Alt-mode overlays
        if (loadedRegions.length > 0 && (this.layers.power || this.layers.circuits)) {
          this._renderWires(ctx, loadedRegions, minX, minY, maxX, maxY, ppt, halfW, halfH);
        }
        wRes.blitElevated();
        if (loadedRegions.length > 0 && (this.layers.alt || this.layers.status)) {
          this._renderDynamicAlt(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH);
        }
      } else {
        const chunkStats = this.chunkCache.render(
          ctx,
          this.store,
          surface,
          prototypes,
          this.pageManager,
          this.iconPages,
          minX,
          minY,
          maxX,
          maxY,
          this.camX,
          this.camY,
          this.width,
          this.height,
          ppt,
          this.dpr,
          isInteracting,
          () => this._drawOverviewCropped(ctx, surface, minX, minY, maxX, maxY, lod, ppt),
          hasOverview
        );
        this._perf.lastChunkStats = chunkStats;

        if (chunkStats.pending > 0) {
          if (isInteracting) {
            if (!this._settleTimer) {
              const delay = Math.max(16, Math.ceil(105 - inputAge));
              this._settleTimer = setTimeout(() => {
                this._settleTimer = 0;
                this.requestRender();
              }, delay);
            }
          } else {
            if (this._settleTimer) {
              clearTimeout(this._settleTimer);
              this._settleTimer = 0;
            }
            this._dirtyBase = true;
            this._scheduleRaf();
          }
        }

        // Dynamic toggleable layers & elevated/airborne pass (drawn ABOVE ground wires!)
        if (loadedRegions.length > 0) {
          if (this.layers.power || this.layers.circuits) {
            this._renderWires(ctx, loadedRegions, minX, minY, maxX, maxY, ppt, halfW, halfH);
          }
          this._renderElevated(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH);
          if (this.layers.alt || this.layers.status) {
            this._renderDynamicAlt(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH);
          }
        }
      }
    }

    if (this.layers.logistics && surface.roboports && surface.roboports.length) {
      this._renderLogisticsOverlay(ctx, surface.roboports, minX, minY, maxX, maxY, ppt, halfW, halfH);
    }
    if (this.layers.grid) {
      this._renderGridOverlay(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH);
    }

    // Train stations, chart tags, and player markers (backed by cached pill bitmaps)
    this._renderLabelsAndPlayers(ctx, surface, minX, minY, maxX, maxY, ppt, halfW, halfH);

    // Fallback when no dedicated overlayCanvas was passed
    if (!this.overlayCtx) {
      this._drawInteractiveOverlay(ctx, prototypes, ppt, halfW, halfH);
    }
  }

  _pickWorkerTier(effectivePpt) {
    for (let i = 0; i < TIERS.length; i++) {
      if (effectivePpt <= TIERS[i].maxEffPpt) return TIERS[i];
    }
    return TIERS[TIERS.length - 1];
  }

  _hasCompleteWorkerFallback(tx, ty, tier) {
    const ct = tier.chunkTiles;
    const wx0 = tx * ct;
    const wy0 = ty * ct;
    if (tier.id + 1 < TIERS.length) {
      const childTier = TIERS[tier.id + 1];
      const childCache = this._workerCaches[childTier.id];
      if (childCache.size > 0) {
        const ratio = ct / childTier.chunkTiles;
        const baseCtx = Math.floor(wx0 / childTier.chunkTiles);
        const baseCty = Math.floor(wy0 / childTier.chunkTiles);
        let allHit = true;
        for (let dy = 0; dy < ratio && allHit; dy++) {
          for (let dx = 0; dx < ratio; dx++) {
            const cEntry = childCache.get(chunkKey(baseCtx + dx, baseCty + dy));
            if (!cEntry || !cEntry.bitmap) {
              allHit = false;
              break;
            }
          }
        }
        if (allHit) return true;
      }
    }
    for (let pid = tier.id - 1; pid >= 0; pid--) {
      const parentCache = this._workerCaches[pid];
      if (parentCache.size === 0) continue;
      const pct = TIERS[pid].chunkTiles;
      const pEntry = parentCache.get(chunkKey(Math.floor(wx0 / pct), Math.floor(wy0 / pct)));
      if (pEntry && pEntry.bitmap) return true;
    }
    return false;
  }

  _drawWorkerFallback(ctx, tx, ty, tier, sx0, sy0, sw, sh, dpr, useElevated = false) {
    const ct = tier.chunkTiles;
    const wx0 = tx * ct;
    const wy0 = ty * ct;
    const prop = useElevated ? "elevBitmap" : "bitmap";

    if (tier.id + 1 < TIERS.length) {
      const childTier = TIERS[tier.id + 1];
      const childCache = this._workerCaches[childTier.id];
      if (childCache.size > 0) {
        const ratio = ct / childTier.chunkTiles;
        const baseCtx = Math.floor(wx0 / childTier.chunkTiles);
        const baseCty = Math.floor(wy0 / childTier.chunkTiles);
        let allHit = true;
        for (let dy = 0; dy < ratio && allHit; dy++) {
          for (let dx = 0; dx < ratio; dx++) {
            const cEntry = childCache.get(chunkKey(baseCtx + dx, baseCty + dy));
            if (!cEntry || !cEntry.bitmap) {
              allHit = false;
              break;
            }
          }
        }
        if (allHit) {
          for (let dy = 0; dy < ratio; dy++) {
            const cy0 = Math.round((sy0 + (sh * dy) / ratio) * dpr) / dpr;
            const cy1 = Math.round((sy0 + (sh * (dy + 1)) / ratio) * dpr) / dpr;
            for (let dx = 0; dx < ratio; dx++) {
              const cx0 = Math.round((sx0 + (sw * dx) / ratio) * dpr) / dpr;
              const cx1 = Math.round((sx0 + (sw * (dx + 1)) / ratio) * dpr) / dpr;
              const cEntry = childCache.get(chunkKey(baseCtx + dx, baseCty + dy));
              const bmp = cEntry ? cEntry[prop] : null;
              if (bmp) {
                ctx.drawImage(bmp, cx0, cy0, cx1 - cx0, cy1 - cy0);
              }
            }
          }
          return true;
        }
      }
    }

    for (let pid = tier.id - 1; pid >= 0; pid--) {
      const parentTier = TIERS[pid];
      const parentCache = this._workerCaches[pid];
      if (parentCache.size === 0) continue;
      const pct = parentTier.chunkTiles;
      const ptx = Math.floor(wx0 / pct);
      const pty = Math.floor(wy0 / pct);
      const pEntry = parentCache.get(chunkKey(ptx, pty));
      if (pEntry && pEntry.bitmap) {
        const bmp = pEntry[prop];
        if (bmp) {
          const subX = (wx0 - ptx * pct) * parentTier.tilePx;
          const subY = (wy0 - pty * pct) * parentTier.tilePx;
          const subSz = ct * parentTier.tilePx;
          ctx.drawImage(bmp, subX, subY, subSz, subSz, sx0, sy0, sw, sh);
        }
        return true;
      }
    }

    if (tier.id + 1 < TIERS.length) {
      const childTier = TIERS[tier.id + 1];
      const childCache = this._workerCaches[childTier.id];
      if (childCache.size > 0) {
        const ratio = ct / childTier.chunkTiles;
        const baseCtx = Math.floor(wx0 / childTier.chunkTiles);
        const baseCty = Math.floor(wy0 / childTier.chunkTiles);
        for (let dy = 0; dy < ratio; dy++) {
          const cy0 = Math.round((sy0 + (sh * dy) / ratio) * dpr) / dpr;
          const cy1 = Math.round((sy0 + (sh * (dy + 1)) / ratio) * dpr) / dpr;
          for (let dx = 0; dx < ratio; dx++) {
            const cx0 = Math.round((sx0 + (sw * dx) / ratio) * dpr) / dpr;
            const cx1 = Math.round((sx0 + (sw * (dx + 1)) / ratio) * dpr) / dpr;
            const cEntry = childCache.get(chunkKey(baseCtx + dx, baseCty + dy));
            const bmp = cEntry ? cEntry[prop] : null;
            if (bmp) {
              ctx.drawImage(bmp, cx0, cy0, cx1 - cx0, cy1 - cy0);
            }
          }
        }
      }
    }
    return false;
  }

  _enforceWorkerBudget(activeTierId, activeCap) {
    const activeCache = this._workerCaches[activeTierId];
    while (activeCache.size > activeCap) {
      const oldestKey = activeCache.keys().next().value;
      this._deleteWorkerEntry(activeTierId, oldestKey);
    }
    if (this._workerTotalBytes <= GLOBAL_VRAM_BUDGET_BYTES) return;
    const order = [];
    for (let ti = 0; ti < TIERS.length; ti++) {
      if (ti !== activeTierId) order.push(ti);
    }
    order.sort((a, b) => Math.abs(b - activeTierId) - Math.abs(a - activeTierId));
    for (let oi = 0; oi < order.length && this._workerTotalBytes > GLOBAL_VRAM_BUDGET_BYTES; oi++) {
      const ti = order[oi];
      const cache = this._workerCaches[ti];
      while (cache.size > 0 && this._workerTotalBytes > GLOBAL_VRAM_BUDGET_BYTES) {
        const oldestKey = cache.keys().next().value;
        this._deleteWorkerEntry(ti, oldestKey);
      }
    }
  }

  _renderWorkerChunks(ctx, surface, minX, minY, maxX, maxY, ppt, isInteracting, drawOverviewBackdrop) {
    const effectivePpt = ppt * (isInteracting ? 1.0 : Math.min(1.5, this.dpr));
    const tier = this._pickWorkerTier(effectivePpt);
    const cache = this._workerCaches[tier.id];
    const ct = tier.chunkTiles;

    const tx0 = Math.floor(minX / ct);
    const tx1 = Math.floor(maxX / ct);
    const ty0 = Math.floor(minY / ct);
    const ty1 = Math.floor(maxY / ct);
    const visibleCount = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
    const activeCap = Math.max(tier.minCap, Math.ceil(visibleCount * 2.2));
    const screenSize = ct * ppt;
    const halfW = this.width * 0.5;
    const halfH = this.height * 0.5;
    const camX = this.camX;
    const camY = this.camY;

    const wMinX = surface.world_min[0];
    const wMinY = surface.world_min[1];
    const wMaxX = surface.world_max[0];
    const wMaxY = surface.world_max[1];

    const missingList = this._workerMissingList;
    const visibleTiles = this._workerVisibleTiles;
    missingList.length = 0;
    visibleTiles.length = 0;

    let hits = 0;
    let misses = 0;
    let pendingAtlas = 0;
    let needOverview = false;
    const subN = ct > 32 ? (ct >> 5) : 1;

    const dpr = this.dpr;
    for (let ty = ty0; ty <= ty1; ty++) {
      const wy0 = ty * ct;
      const parentCy = wy0 >> 5;
      const sy0 = Math.round(((wy0 - camY) * ppt + halfH) * dpr) / dpr;
      const sy1 = Math.round(((wy0 + ct - camY) * ppt + halfH) * dpr) / dpr;
      const sh = sy1 - sy0;
      const cyCenter = wy0 + ct * 0.5 - camY;
      for (let tx = tx0; tx <= tx1; tx++) {
        const wx0 = tx * ct;
        const parentCx = wx0 >> 5;
        let hasGrid = false;
        if (subN === 1) {
          hasGrid = Boolean(this.store.getChunkGrid(parentCx, parentCy));
        } else {
          for (let gsy = 0; gsy < subN && !hasGrid; gsy++) {
            for (let gsx = 0; gsx < subN; gsx++) {
              if (this.store.getChunkGrid(parentCx + gsx, parentCy + gsy)) {
                hasGrid = true;
                break;
              }
            }
          }
        }
        if (!hasGrid) {
          if (wx0 + ct > wMinX && wx0 < wMaxX && wy0 + ct > wMinY && wy0 < wMaxY) {
            needOverview = true;
          }
          continue;
        }
        const key = chunkKey(tx, ty);
        const sx0 = Math.round(((wx0 - camX) * ppt + halfW) * dpr) / dpr;
        const sx1 = Math.round(((wx0 + ct - camX) * ppt + halfW) * dpr) / dpr;
        const sw = sx1 - sx0;
        const entry = cache.get(key);
        if (entry !== undefined) {
          cache.delete(key);
          cache.set(key, entry);
          hits++;
          if (entry.hasPendingAtlas) pendingAtlas++;
          const slot = { tx, ty, key, sx0, sy0, sw, sh, entry, dist2: 0 };
          visibleTiles.push(slot);
          if (entry.dirty) {
            const cxCenter = wx0 + ct * 0.5 - camX;
            slot.dist2 = cxCenter * cxCenter + cyCenter * cyCenter;
            missingList.push(slot);
          }
        } else {
          misses++;
          const cxCenter = wx0 + ct * 0.5 - camX;
          const slot = { tx, ty, key, sx0, sy0, sw, sh, entry: undefined, dist2: cxCenter * cxCenter + cyCenter * cyCenter };
          missingList.push(slot);
          visibleTiles.push(slot);
        }
      }
    }

    // Decide whether to synchronize the worker bake queue (hold off during active zoom sweeps, stream during steady pan)
    const isZooming = (performance.now() - this._lastZoomAt) < 100;
    let needSettleTimer = false;
    if (isZooming && missingList.length > 0) {
      needSettleTimer = true;
    } else {
      const tierChanged = tier.id !== this._workerActiveTierId;
      let hasNewNeeded = false;
      const wantedKeys = new Set();
      for (let i = 0; i < missingList.length; i++) {
        const fk = `${tier.id}:${missingList[i].key}`;
        wantedKeys.add(fk);
        if (!this._workerInFlight.has(fk)) hasNewNeeded = true;
      }
      let hasOffscreenInFlight = false;
      if (this._workerInFlight.size > 0) {
        for (const fk of this._workerInFlight) {
          if (!wantedKeys.has(fk)) {
            hasOffscreenInFlight = true;
            break;
          }
        }
      }
      if (hasNewNeeded || hasOffscreenInFlight || tierChanged) {
        if (missingList.length > 1) {
          missingList.sort((a, b) => a.dist2 - b.dist2);
        }
        this._workerInFlight.clear();
        const wanted = new Array(missingList.length);
        for (let i = 0; i < missingList.length; i++) {
          const s = missingList[i];
          this._workerInFlight.add(`${tier.id}:${s.key}`);
          wanted[i] = [s.tx, s.ty, s.key];
        }
        this._workerActiveTierId = tier.id;
        this._workerLastSentPpt = ppt;
        const jobEpoch = ++this._jobEpoch;
        this._worker.postMessage({
          type: "SYNC_VIEWPORT",
          surfaceIdx: surface.index,
          cacheEpoch: this._cacheEpoch,
          jobEpoch,
          tierId: tier.id,
          wanted,
          visibleRegionKeys: [...this._visibleRegionKeys],
        });
      }
    }

    // Draw overview.webp backdrop only if at least one visible tile is unloaded or lacks a complete fallback
    if (!needOverview && misses > 0) {
      for (let i = 0; i < visibleTiles.length; i++) {
        const slot = visibleTiles[i];
        if (slot.entry !== undefined) continue;
        if (!this._hasCompleteWorkerFallback(slot.tx, slot.ty, tier)) {
          needOverview = true;
          break;
        }
      }
    }
    if (needOverview && drawOverviewBackdrop) {
      drawOverviewBackdrop();
    }

    // Pass 1: Blit ground chunk bitmaps aligned to exact physical device-pixel grid edges (zero subpixel seams!)
    for (let i = 0; i < visibleTiles.length; i++) {
      const slot = visibleTiles[i];
      const entry = slot.entry;
      if (entry !== undefined) {
        if (entry.bitmap) {
          ctx.drawImage(entry.bitmap, slot.sx0, slot.sy0, slot.sw, slot.sh);
        }
      } else {
        this._drawWorkerFallback(ctx, slot.tx, slot.ty, tier, slot.sx0, slot.sy0, slot.sw, slot.sh, dpr, false);
      }
    }

    const blitElevated = () => {
      for (let i = 0; i < visibleTiles.length; i++) {
        const slot = visibleTiles[i];
        const entry = slot.entry;
        if (entry !== undefined) {
          if (entry.elevBitmap) {
            ctx.drawImage(entry.elevBitmap, slot.sx0, slot.sy0, slot.sw, slot.sh);
          }
        } else {
          this._drawWorkerFallback(ctx, slot.tx, slot.ty, tier, slot.sx0, slot.sy0, slot.sw, slot.sh, dpr, true);
        }
      }
    };

    this._enforceWorkerBudget(tier.id, activeCap);

    return {
      stats: {
        pending: missingList.length,
        pendingAtlas,
        fullyCovered: !needOverview,
        tierId: tier.id,
        visibleCount,
        hits,
        misses,
        builtNow: 0,
        vramBytes: this._workerTotalBytes,
      },
      needSettleTimer,
      blitElevated,
    };
  }

  _renderWires(ctx, loadedRegions, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;
    const seenCross = this._seenCrossWires;
    // Catenary-aware vertical padding so sagging arcs whose endpoints sit just above viewport still render
    const padY = 2.5;
    const wMinY = minY - padY;
    const wMaxY = maxY + padY;

    // Smooth LOD fade below ppt < 12 (prevents neon wire spiderwebs at z4/z8!)
    const lodAlpha = ppt >= 14 ? 1.0 : Math.max(0.28, (ppt - 2.0) / 12.0);
    const circuitLw = ppt >= 14 ? ppt * 0.044 : Math.max(0.55, ppt * 0.055);
    const copperLw = ppt >= 14 ? ppt * 0.040 : Math.max(0.50, ppt * 0.048);

    // Collect visible 32x32 cells once so wire color batches inspect only visible cells instead of entire 256x256 regions
    const cx0 = Math.floor(minX) >> 5;
    const cx1 = Math.floor(maxX) >> 5;
    const cy0 = Math.floor(wMinY) >> 5;
    const cy1 = Math.floor(wMaxY) >> 5;
    const wireCells = this._wireCells;
    wireCells.length = 0;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = this.store.getCell(cx, cy);
        if (cell && (cell.copperWires || cell.redWires || cell.greenWires || cell.ghostCopperWires || cell.ghostRedWires || cell.ghostGreenWires)) {
          wireCells.push(cell);
        }
      }
    }
    if (wireCells.length === 0) return;

    const drawColorBatch = (propName, strokeStyle, lineWidth, useShadowCoords = false) => {
      seenCross.clear();
      const batchId = ++this._wireBatchId;
      let any = false;
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      for (let ci = 0; ci < wireCells.length; ci++) {
        const wires = wireCells[ci][propName];
        if (!wires) continue;
        for (let i = 0; i < wires.length; i++) {
          const w = wires[i];
          if (w.multiCell) {
            if (w._seen === batchId) continue;
            w._seen = batchId;
          }
          if (w.maxX < minX || w.minX > maxX || w.maxY < wMinY || w.minY > wMaxY) continue;
          if (useShadowCoords && !w.hasShadow) continue;
          if (w.cross) {
            if (seenCross.has(w.edgeKey)) continue;
            seenCross.add(w.edgeKey);
          }
          const ax = useShadowCoords ? w.sx1 : w.x1;
          const ay = useShadowCoords ? w.sy1 : w.y1;
          const bx = useShadowCoords ? w.sx2 : w.x2;
          const by = useShadowCoords ? w.sy2 : w.y2;
          const x1 = (ax - camX) * ppt + halfW;
          const y1 = (ay - camY) * ppt + halfH;
          const x2 = (bx - camX) * ppt + halfW;
          const y2 = (by - camY) * ppt + halfH;
          const span = Math.hypot(x2 - x1, y2 - y1);
          const sag = Math.min(ppt * 2.1, span * 0.145);
          ctx.moveTo(x1, y1);
          ctx.quadraticCurveTo((x1 + x2) * 0.5, (y1 + y2) * 0.5 + sag, x2, y2);
          any = true;
        }
      }
      if (any) ctx.stroke();
    };

    ctx.save();
    ctx.lineCap = "round";
    // Ground wire shadows first (subtle at close/medium zoom, hidden when zoomed far out)
    if (ppt >= 10) {
      const shCol = `rgba(0, 0, 0, ${(0.26 * lodAlpha).toFixed(3)})`;
      if (this.layers.power) {
        drawColorBatch("copperWires", shCol, copperLw, true);
      }
      if (this.layers.circuits) {
        drawColorBatch("redWires", shCol, circuitLw, true);
        drawColorBatch("greenWires", shCol, circuitLw, true);
      }
    }
    if (this.layers.circuits) {
      drawColorBatch("redWires", `rgba(232, 62, 62, ${(0.88 * lodAlpha).toFixed(3)})`, circuitLw);
      drawColorBatch("greenWires", `rgba(46, 204, 96, ${(0.88 * lodAlpha).toFixed(3)})`, circuitLw);
      drawColorBatch("ghostRedWires", `rgba(180, 140, 225, ${(0.48 * lodAlpha).toFixed(3)})`, circuitLw);
      drawColorBatch("ghostGreenWires", `rgba(110, 210, 200, ${(0.48 * lodAlpha).toFixed(3)})`, circuitLw);
    }
    if (this.layers.power) {
      drawColorBatch("copperWires", `rgba(218, 136, 54, ${(0.86 * lodAlpha).toFixed(3)})`, copperLw);
      drawColorBatch("ghostCopperWires", `rgba(217, 185, 110, ${(0.46 * lodAlpha).toFixed(3)})`, copperLw);
    }
    ctx.restore();
  }

  _renderElevated(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;
    const pageSource = this.pageManager;
    const halo = Math.max(16, this.store.maxBldHalo || 16);
    const eMinX = minX - halo;
    const eMaxX = maxX + halo;
    const eMinY = minY - halo;
    const eMaxY = maxY + halo;

    const cx0 = Math.floor(eMinX) >> 5;
    const cx1 = Math.floor(eMaxX) >> 5;
    const cy0 = Math.floor(eMinY) >> 5;
    const cy1 = Math.floor(eMaxY) >> 5;

    const elevBuf = this._elevBuf;
    elevBuf.length = 0;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = this.store.getCell(cx, cy);
        if (!cell || cell.elevated.length === 0) continue;
        const arr = cell.elevated;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          const rx = rec.drawX != null ? rec.drawX : rec.x;
          const ry = rec.drawY != null ? rec.drawY : rec.y;
          if (rx < eMinX || rx > eMaxX || ry < eMinY || ry > eMaxY) continue;
          elevBuf.push(rec);
        }
      }
    }
    if (elevBuf.length === 0) return;
    if (elevBuf.length > 1) {
      elevBuf.sort((a, b) => a.sortY - b.sortY);
    }

    // Pass 1: Elevated rail / ramp base decks
    for (let i = 0; i < elevBuf.length; i++) {
      const rec = elevBuf[i];
      const et = rec.proto.t;
      if (!et.startsWith("elevated-") && et !== "rail-ramp") continue;
      const sx = (rec.x - camX) * ppt + halfW;
      const sy = (rec.y - camY) * ppt + halfH;
      const st = this.chunkCache._drawSprite(ctx, rec.spBase, rec.e, sx, sy, ppt, pageSource, rec.hasGhostSprite);
      if (st === -1 || st > 0) {
        this.chunkCache._withGhostFallback(ctx, rec.e, () => drawRail(ctx, rec.e, rec.proto, sx, sy, ppt));
      }
    }
    // Pass 2: Elevated rail / ramp top steel rails
    for (let i = 0; i < elevBuf.length; i++) {
      const rec = elevBuf[i];
      const et = rec.proto.t;
      if (!et.startsWith("elevated-") && et !== "rail-ramp") continue;
      const sx = (rec.x - camX) * ppt + halfW;
      const sy = (rec.y - camY) * ppt + halfH;
      this.chunkCache._drawSprite(ctx, rec.spTop, rec.e, sx, sy, ppt, pageSource, rec.hasGhostSprite);
    }
    // Pass 3: Elevated / sloped rolling stock and flying robots (above rails & ground wires)
    for (let i = 0; i < elevBuf.length; i++) {
      const rec = elevBuf[i];
      const et = rec.proto.t;
      if (et.startsWith("elevated-") || et === "rail-ramp") continue;
      const isGhost = ((rec.e[5] || 0) & 2) !== 0;
      const sx = ((rec.drawX != null ? rec.drawX : rec.x) - camX) * ppt + halfW;
      const sy = ((rec.drawY != null ? rec.drawY : rec.y) - camY) * ppt + halfH;
      if (rec.cargoIcon && ppt >= 8) {
        drawAtlasIconEntry(ctx, rec.cargoIcon, this.iconPages, sx, sy + ppt * 0.25, ppt * 0.46);
      }
      const st = this.chunkCache._drawSprite(ctx, rec.sp, rec.e, sx, sy, ppt, pageSource, rec.hasGhostSprite);
      const drewMain = st === 0 || st < -1;
      if (!isGhost && drewMain && rec.spMask && rec.tintRgba) {
        this.chunkCache._drawTintedMask(
          ctx, rec.spMask, rec.spMaskKey, rec.tintRgba, rec.tintKey, sx, sy, ppt, pageSource
        );
      }
      if (!isGhost && drewMain && rec.spDoor) {
        const dst = this.chunkCache._drawSprite(ctx, rec.spDoor, rec.e, sx, sy, ppt, pageSource, false);
        if ((dst === 0 || dst < -1) && rec.spDoorMask && rec.tintRgba) {
          this.chunkCache._drawTintedMask(
            ctx, rec.spDoorMask, rec.spDoorMaskKey, rec.tintRgba, rec.tintKey, sx, sy, ppt, pageSource
          );
        }
      }
    }
  }

  _renderMapElectricGrid(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;
    const seenCross = this._seenCrossWires;
    seenCross.clear();
    ctx.save();
    ctx.strokeStyle = "rgba(56, 189, 248, 0.72)";
    ctx.lineWidth = Math.max(0.8, Math.min(1.6, ppt * 0.45));
    ctx.beginPath();
    let any = false;
    const rSize = this.store.regionSize;
    for (const reg of this.store.regions.values()) {
      const rx0 = reg.rx * rSize;
      const ry0 = reg.ry * rSize;
      if (rx0 > maxX || rx0 + rSize < minX || ry0 > maxY || ry0 + rSize < minY) continue;
      const wires = reg.copperWires;
      if (!wires || !wires.length) continue;
      for (let i = 0; i < wires.length; i++) {
        const w = wires[i];
        if (w.maxX < minX || w.minX > maxX || w.maxY < minY || w.minY > maxY) continue;
        if (w.cross) {
          if (seenCross.has(w.edgeKey)) continue;
          seenCross.add(w.edgeKey);
        }
        ctx.moveTo((w.x1 - camX) * ppt + halfW, (w.y1 - camY) * ppt + halfH);
        ctx.lineTo((w.x2 - camX) * ppt + halfW, (w.y2 - camY) * ppt + halfH);
        any = true;
      }
    }
    if (any) ctx.stroke();
    ctx.restore();
  }

  _renderLogisticsOverlay(ctx, roboports, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;
    ctx.save();
    // Construction zones (Factorio green)
    ctx.fillStyle = "rgba(52, 211, 153, 0.09)";
    ctx.strokeStyle = "rgba(52, 211, 153, 0.42)";
    ctx.lineWidth = 1;
    for (let i = 0; i < roboports.length; i++) {
      const [rx, ry, , cr] = roboports[i];
      if (!cr || rx + cr < minX || rx - cr > maxX || ry + cr < minY || ry - cr > maxY) continue;
      const sx = (rx - camX) * ppt + halfW;
      const sy = (ry - camY) * ppt + halfH;
      const rad = cr * ppt;
      ctx.fillRect(sx - rad, sy - rad, rad * 2, rad * 2);
      ctx.strokeRect(sx - rad, sy - rad, rad * 2, rad * 2);
    }
    // Logistic zones (Factorio orange)
    ctx.fillStyle = "rgba(251, 146, 60, 0.16)";
    ctx.strokeStyle = "rgba(251, 146, 60, 0.68)";
    ctx.lineWidth = 1.2;
    for (let i = 0; i < roboports.length; i++) {
      const [rx, ry, lr] = roboports[i];
      if (!lr || rx + lr < minX || rx - lr > maxX || ry + lr < minY || ry - lr > maxY) continue;
      const sx = (rx - camX) * ppt + halfW;
      const sy = (ry - camY) * ppt + halfH;
      const rad = lr * ppt;
      ctx.fillRect(sx - rad, sy - rad, rad * 2, rad * 2);
      ctx.strokeRect(sx - rad, sy - rad, rad * 2, rad * 2);
    }
    ctx.restore();
  }

  _renderGridOverlay(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;
    const width = this.width;
    const height = this.height;
    ctx.save();
    // 1x1 Tile grid when zoomed in close enough
    if (ppt >= 16) {
      const tx0 = Math.floor(minX);
      const tx1 = Math.ceil(maxX);
      const ty0 = Math.floor(minY);
      const ty1 = Math.ceil(maxY);
      ctx.strokeStyle = "rgba(15, 23, 42, 0.28)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let tx = tx0; tx <= tx1; tx++) {
        const sx = Math.round((tx - camX) * ppt + halfW) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, height);
      }
      for (let ty = ty0; ty <= ty1; ty++) {
        const sy = Math.round((ty - camY) * ppt + halfH) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(width, sy);
      }
      ctx.stroke();
    }
    // 32x32 Factorio Chunk grid
    if (ppt >= 0.4) {
      const cx0 = Math.floor(minX / 32) * 32;
      const cx1 = Math.ceil(maxX / 32) * 32;
      const cy0 = Math.floor(minY / 32) * 32;
      const cy1 = Math.ceil(maxY / 32) * 32;
      ctx.strokeStyle = ppt >= 16 ? "rgba(15, 23, 42, 0.72)" : "rgba(148, 163, 184, 0.35)";
      ctx.lineWidth = ppt >= 16 ? 1.5 : 1;
      ctx.beginPath();
      for (let cx = cx0; cx <= cx1; cx += 32) {
        const sx = Math.round((cx - camX) * ppt + halfW) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, height);
      }
      for (let cy = cy0; cy <= cy1; cy += 32) {
        const sy = Math.round((cy - camY) * ppt + halfH) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(width, sy);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _renderDynamicAlt(ctx, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const showAlt = this.layers.alt;
    const showStatus = this.layers.status;
    const showInsArrows = showAlt && this.layers.inserterArrows && ppt >= 12;
    const camX = this.camX;
    const camY = this.camY;
    const iconPages = this.iconPages;
    const iconsMap = this.atlas && this.atlas.icons ? this.atlas.icons : null;
    const iconShadow = iconsMap ? iconsMap["util:icon_shadow"] || null : null;
    const fluidArrow = iconsMap ? iconsMap["util:fluid_arrow"] || null : null;
    const fluidArrowBoth = iconsMap ? iconsMap["util:fluid_arrow_both"] || null : null;
    const indArrow = iconsMap ? iconsMap["util:indication_arrow"] || null : null;
    const indLine = iconsMap ? iconsMap["util:indication_line"] || null : null;

    const eMinX = minX - 8;
    const eMaxX = maxX + 8;
    const eMinY = minY - 8;
    const eMaxY = maxY + 8;

    const cx0 = Math.floor(eMinX) >> 5;
    const cx1 = Math.floor(eMaxX) >> 5;
    const cy0 = Math.floor(eMinY) >> 5;
    const cy1 = Math.floor(eMaxY) >> 5;

    const drawRec = (rec, allowAlt, allowStatus) => {
      const rx = rec.drawX != null ? rec.drawX : rec.x;
      const ry = rec.drawY != null ? rec.drawY : rec.y;
      if (rx < eMinX || rx > eMaxX || ry < eMinY || ry > eMaxY) return;
      const et = rec.proto.t;

      if (et === "inserter") {
        if (allowAlt && showInsArrows) {
          drawInserterAltArrows(ctx, rec.e, camX, camY, halfW, halfH, ppt, indArrow, indLine, iconPages);
        }
        if ((allowStatus && (rec.e[5] & 48)) || (allowAlt && (rec.altIcon || rec.altFilters))) {
          const sx = (rx - camX) * ppt + halfW;
          const sy = (ry - camY) * ppt + halfH;
          drawAltOverlay(ctx, rec, sx, sy, ppt, iconPages, allowAlt, allowStatus, iconsMap);
        }
        return;
      }

      const hasStatus = allowStatus && (rec.e[5] & 48);
      const showEntityAlt = allowAlt && ppt >= rec.altMinPpt;
      const showFluidPorts = allowAlt && Boolean(rec.fluidPorts) && ppt >= 12;
      if (!hasStatus && !showEntityAlt && !showFluidPorts) return;

      if (hasStatus || showEntityAlt) {
        const sx = (rx - camX) * ppt + halfW;
        const sy = (ry - camY) * ppt + halfH;
        drawAltOverlay(ctx, rec, sx, sy, ppt, iconPages, showEntityAlt, allowStatus, iconsMap);
      }

      if (showFluidPorts) {
        drawFluidPortsAlt(
          ctx,
          rec,
          camX,
          camY,
          halfW,
          halfH,
          ppt,
          iconPages,
          fluidArrow,
          fluidArrowBoth,
          iconShadow
        );
      }
    };

    const lowZoomMode = !showAlt || ppt < 7;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = this.store.getCell(cx, cy);
        if (!cell) continue;
        if (lowZoomMode) {
          if (showAlt) {
            const lowAlt = cell.lowZoomAltEnts;
            for (let i = 0; i < lowAlt.length; i++) {
              drawRec(lowAlt[i], true, showStatus);
            }
          }
          if (showStatus) {
            const alerts = cell.alertEnts;
            for (let i = 0; i < alerts.length; i++) {
              const rec = alerts[i];
              if (showAlt && rec.isLowZoomAlt) continue;
              drawRec(rec, false, true);
            }
          }
        } else {
          const altEnts = cell.altEnts;
          for (let i = 0; i < altEnts.length; i++) {
            drawRec(altEnts[i], true, showStatus);
          }
        }
      }
    }
  }

  _renderLabelsAndPlayers(ctx, surface, minX, minY, maxX, maxY, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;
    const dpr = this.dpr;
    const placedLabelBoxes = [];
    const canPlaceLabel = (cx, cy, estW, estH) => {
      if (ppt >= 10) return true;
      const x0 = cx - estW * 0.5 - 4;
      const y0 = cy - estH * 0.5 - 3;
      const x1 = cx + estW * 0.5 + 4;
      const y1 = cy + estH * 0.5 + 3;
      for (let i = 0; i < placedLabelBoxes.length; i++) {
        const b = placedLabelBoxes[i];
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false;
      }
      placedLabelBoxes.push([x0, y0, x1, y1]);
      return true;
    };

    // Factorio Map View -> World View transition: auto-fade chart station/tag pills past ppt >= 16 unless manually forced ON
    const chartLabelAlpha = this._manualLabelsAtCloseZoom
      ? 1.0
      : (ppt <= 10 ? 1.0 : ppt >= 16 ? 0.0 : (16 - ppt) / 6);

    if (chartLabelAlpha > 0.01) {
      ctx.save();
      if (chartLabelAlpha < 0.99) ctx.globalAlpha = chartLabelAlpha;

      if (this.layers.stations && surface.stations && surface.stations.length) {
        const fontSize = ppt < 1.2 ? 10.5 : 11.5;
        const stations = surface.stations;
        for (let i = 0; i < stations.length; i++) {
          const st = stations[i];
          if (st.x < minX - 40 || st.x > maxX + 40 || st.y < minY - 20 || st.y > maxY + 20) continue;
          const sx = (st.x - camX) * ppt + halfW;
          const sy = (st.y - camY) * ppt + halfH;
          const ly = sy - Math.min(20, ppt * 0.8);
          const estW = st._estW !== undefined ? st._estW : estimateRichTextWidth(st.name || "Stop", false);
          if (!canPlaceLabel(sx, ly, estW, 22)) continue;
          drawRichLabelPill(ctx, st.name || "Train stop", sx, ly, this.atlas, this.iconPages, {
            fontSize,
            dpr,
            bg: "rgba(30, 18, 18, 0.86)",
            border: st.col || "rgba(248, 113, 113, 0.75)",
            fg: "#fef2f2",
          });
        }
      }

      if (this.layers.tags && surface.tags && surface.tags.length) {
        const tags = surface.tags;
        for (let i = 0; i < tags.length; i++) {
          const tg = tags[i];
          if (tg.x < minX - 40 || tg.x > maxX + 40 || tg.y < minY - 20 || tg.y > maxY + 20) continue;
          const sx = (tg.x - camX) * ppt + halfW;
          const sy = (tg.y - camY) * ppt + halfH;
          const estW = tg._estW !== undefined ? tg._estW : estimateRichTextWidth(tg.text || "", Boolean(tg.icon));
          if (!canPlaceLabel(sx, sy, estW, 22)) continue;
          drawRichLabelPill(ctx, tg.text || "", sx, sy, this.atlas, this.iconPages, {
            fontSize: 11.5,
            dpr,
            leadIcon: tg.icon || null,
            bg: "rgba(15, 23, 42, 0.86)",
            border: "rgba(245, 158, 11, 0.7)",
            fg: "#fefce8",
          });
        }
      }

      ctx.restore();
    }

    if (this.layers.players && this.store.manifest.players) {
      const ox = -camX * ppt + halfW;
      const oy = -camY * ppt + halfH;
      ctx.save();
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ox - 8, oy); ctx.lineTo(ox + 8, oy);
      ctx.moveTo(ox, oy - 8); ctx.lineTo(ox, oy + 8);
      ctx.stroke();
      ctx.restore();

      const players = this.store.manifest.players;
      for (let i = 0; i < players.length; i++) {
        const pl = players[i];
        if (pl.surface_index !== surface.index) continue;
        const pCol = formatPlayerColor(pl.col, "#38bdf8");
        const sx = (pl.x - camX) * ppt + halfW;
        const sy = (pl.y - camY) * ppt + halfH;
        ctx.save();
        ctx.fillStyle = pCol;
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sx, sy, 6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        if (pl.name) {
          drawRichLabelPill(ctx, pl.name, sx, sy - 16, this.atlas, this.iconPages, {
            dpr,
            bg: "rgba(12, 24, 40, 0.9)",
            border: pCol,
          });
        }
      }
    }
  }

  renderOverlay() {
    if (!this.overlayCtx) return;
    const ctx = this.overlayCtx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    const prototypes = this.store.prototypes;
    if (!this.store.surface || !prototypes) return;
    this._drawInteractiveOverlay(ctx, prototypes, this.ppt, this.width * 0.5, this.height * 0.5);
  }

  _drawInteractiveOverlay(ctx, prototypes, ppt, halfW, halfH) {
    const camX = this.camX;
    const camY = this.camY;

    // 1. Selected entity highlight, wire neighbors, beacon links, underground pair & roboport coverage
    this._renderSelectionOverlays(ctx, prototypes, ppt, halfW, halfH);

    // 2. Hover outline
    if (this.hovered && this.hovered.kind === "entity") {
      const e = this.hovered.ent;
      const p = this.hovered.proto;
      const ex = e[6];
      const isGhost = Boolean(e[5] & 2);
      const isHorizStock =
        ex && typeof ex.o === "number" &&
        (p.t === "locomotive" || p.t === "cargo-wagon" || p.t === "fluid-wagon" ||
          p.t === "artillery-wagon" || p.t === "infinity-cargo-wagon") &&
        ((((ex.o % 0.5) + 0.5) % 0.5) >= 0.125 && (((ex.o % 0.5) + 0.5) % 0.5) <= 0.375);
      let bw = p.bw || 1;
      let bh = p.bh || 1;
      if (isHorizStock || e[4] === 4 || e[4] === 12) {
        const t = bw;
        bw = bh;
        bh = t;
      }
      const drawX = !isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 2 ? ex.dd[0] : e[2];
      const drawY = !isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 2 ? ex.dd[1] : e[3];
      const sx = (drawX - camX) * ppt + halfW;
      const sy = (drawY - camY) * ppt + halfH;
      ctx.save();
      ctx.strokeStyle = isGhost ? "rgba(56, 189, 248, 0.92)" : "rgba(250, 204, 21, 0.9)";
      ctx.lineWidth = 2;
      if (isGhost) ctx.setLineDash([6, 4]);
      ctx.strokeRect(sx - bw * ppt * 0.5 - 1, sy - bh * ppt * 0.5 - 1, bw * ppt + 2, bh * ppt + 2);
      ctx.restore();

      // Match Factorio's `show-inserter-arrows-when-selected`: show hovered inserter's arrows even when Arrows layer is off
      if (p.t === "inserter" && ppt >= 12 && e !== this.selectedEntity && !(this.layers.alt && this.layers.inserterArrows)) {
        const iconsMap = this.atlas && this.atlas.icons ? this.atlas.icons : null;
        drawInserterAltArrows(
          ctx,
          e,
          camX,
          camY,
          halfW,
          halfH,
          ppt,
          iconsMap ? iconsMap["util:indication_arrow"] || null : null,
          iconsMap ? iconsMap["util:indication_line"] || null : null,
          this.iconPages
        );
      }
    }

    // 3. Search match pins
    if (this.searchPins.length) {
      for (let i = 0; i < this.searchPins.length; i++) {
        const pin = this.searchPins[i];
        const sx = (pin.x - camX) * ppt + halfW;
        const sy = (pin.y - camY) * ppt + halfH;
        const isActive = i === this.activePinIdx;
        ctx.save();
        ctx.fillStyle = isActive ? "#f59e0b" : "rgba(56, 189, 248, 0.88)";
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sx, sy, isActive ? 8 : 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (isActive) {
          ctx.strokeStyle = "#f59e0b";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(sx, sy, 15, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // 4. Box-zoom rectangle (Shift+Drag)
    if (this._boxZoom) {
      const b = this._boxZoom;
      ctx.save();
      ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      const x = Math.min(b.x0, b.x1);
      const y = Math.min(b.y0, b.y1);
      const w = Math.abs(b.x1 - b.x0);
      const h = Math.abs(b.y1 - b.y0);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }
  }

  _renderSelectionOverlays(ctx, prototypes, ppt, halfW, halfH) {
    const sel = this.selectedEntity;
    if (!sel) return;
    const proto = prototypes.entities[sel[1]];
    if (!proto) return;

    const camX = this.camX;
    const camY = this.camY;
    const ex = sel[6];
    const isGhost = Boolean(sel[5] & 2);
    const isHorizStock =
      ex && typeof ex.o === "number" &&
      (proto.t === "locomotive" || proto.t === "cargo-wagon" || proto.t === "fluid-wagon" ||
        proto.t === "artillery-wagon" || proto.t === "infinity-cargo-wagon") &&
      ((((ex.o % 0.5) + 0.5) % 0.5) >= 0.125 && (((ex.o % 0.5) + 0.5) % 0.5) <= 0.375);
    let bw = proto.bw || 1;
    let bh = proto.bh || 1;
    if (isHorizStock || sel[4] === 4 || sel[4] === 12) {
      const t = bw;
      bw = bh;
      bh = t;
    }
    const drawX = !isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 2 ? ex.dd[0] : sel[2];
    const drawY = !isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 2 ? ex.dd[1] : sel[3];
    const sx = (drawX - camX) * ppt + halfW;
    const sy = (drawY - camY) * ppt + halfH;
    const w = Math.max(10, bw * ppt);
    const h = Math.max(10, bh * ppt);

    ctx.save();
    ctx.strokeStyle = isGhost ? "#38bdf8" : "#f59e0b";
    ctx.lineWidth = 2.5;
    ctx.fillStyle = isGhost ? "rgba(56, 189, 248, 0.14)" : "rgba(245, 158, 11, 0.16)";
    if (isGhost) ctx.setLineDash([7, 4]);
    ctx.fillRect(sx - w * 0.5 - 2, sy - h * 0.5 - 2, w + 4, h + 4);
    ctx.strokeRect(sx - w * 0.5 - 2, sy - h * 0.5 - 2, w + 4, h + 4);
    if (isGhost) ctx.setLineDash([]);

    const detail = this.selectedDetail;
    if (detail && detail.wires && detail.wires.length) {
      const selU = sel[0];
      const [srx, sry] = this.store.worldToRegion(sel[2], sel[3]);
      const selReg = this.store.getRegion(srx, sry);
      for (const nw of detail.wires) {
        const [tu, wt, tx, ty] = nw;
        let ax = sel[2], ay = sel[3], bx = tx, by = ty;
        if (selReg && selU && tu) {
          const prop = wt === 0 ? "redWires" : wt === 1 ? "greenWires" : "copperWires";
          const arr = selReg[prop] || [];
          const lo = selU < tu ? selU : tu;
          const hi = selU < tu ? tu : selU;
          const ek = lo * 33554432 + hi;
          for (let wi = 0; wi < arr.length; wi++) {
            const w = arr[wi];
            if (w.edgeKey === ek) {
              if (w.u1 === selU) {
                ax = w.x1; ay = w.y1; bx = w.x2; by = w.y2;
              } else {
                ax = w.x2; ay = w.y2; bx = w.x1; by = w.y1;
              }
              break;
            }
          }
        }
        const x1 = (ax - camX) * ppt + halfW;
        const y1 = (ay - camY) * ppt + halfH;
        const tsx = (bx - camX) * ppt + halfW;
        const tsy = (by - camY) * ppt + halfH;
        const span = Math.hypot(tsx - x1, tsy - y1);
        const sag = Math.min(ppt * 2.1, span * 0.145);
        ctx.strokeStyle = wt === 0 ? "#ef4444" : wt === 1 ? "#22c55e" : "#f59e0b";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo((x1 + tsx) * 0.5, (y1 + tsy) * 0.5 + sag, tsx, tsy);
        ctx.stroke();

        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.arc(tsx, tsy, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (detail && detail.bcn && detail.bcn.length) {
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      for (const bu of detail.bcn) {
        const bent = this.store.findEntityByUnit(bu, sel[2], sel[3]);
        if (!bent) continue;
        const bsx = (bent[2] - camX) * ppt + halfW;
        const bsy = (bent[3] - camY) * ppt + halfH;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(bsx, bsy);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    if (detail && (detail.ug_u || detail.ptg_u)) {
      const pair = this.store.findEntityByUnit(detail.ug_u || detail.ptg_u, sel[2], sel[3]);
      if (pair) {
        const psx = (pair[2] - camX) * ppt + halfW;
        const psy = (pair[3] - camY) * ppt + halfH;
        ctx.strokeStyle = detail.ptg_u ? "#38bdf8" : "#facc15";
        ctx.lineWidth = 2.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(psx, psy);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    if (detail && detail.robo) {
      if (detail.robo.lr > 0) {
        const lr = detail.robo.lr * ppt;
        ctx.strokeStyle = "rgba(251, 146, 60, 0.85)";
        ctx.fillStyle = "rgba(251, 146, 60, 0.08)";
        ctx.lineWidth = 1.5;
        ctx.fillRect(sx - lr, sy - lr, lr * 2, lr * 2);
        ctx.strokeRect(sx - lr, sy - lr, lr * 2, lr * 2);
      }
      if (detail.robo.cr > 0) {
        const cr = detail.robo.cr * ppt;
        ctx.strokeStyle = "rgba(52, 211, 153, 0.7)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(sx - cr, sy - cr, cr * 2, cr * 2);
        ctx.setLineDash([]);
      }
    }

    ctx.restore();

    if (proto.t === "inserter" && ppt >= 12 && !(this.layers.alt && this.layers.inserterArrows)) {
      const iconsMap = this.atlas && this.atlas.icons ? this.atlas.icons : null;
      drawInserterAltArrows(
        ctx,
        sel,
        camX,
        camY,
        halfW,
        halfH,
        ppt,
        iconsMap ? iconsMap["util:indication_arrow"] || null : null,
        iconsMap ? iconsMap["util:indication_line"] || null : null,
        this.iconPages
      );
    }
  }
}
