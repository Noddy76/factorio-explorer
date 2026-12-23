/**
 * Unified Multi-Tier Static World Chunk Cache (Terrain + Static Factory Entities).
 *
 * Bakes static Factorio world layers (blended terrain, ores, ground rails, belts, belt items,
 * underground hoods, pipes, ground entities, Y-sorted buildings & articulated inserter arms,
 * trees, elevated rails, and robots) into pooled OffscreenCanvas tiles across a 5-tier
 * quadtree pyramid.
 *
 * Key guarantees:
 *  - Dynamic per-tier LRU floor >= 2.2x visible working set (eliminates LRU thrashing at all resolutions/DPRs).
 *  - Global soft VRAM budget evicts inactive tiers first and recycles OffscreenCanvases through size pools.
 *  - Time-budgeted, center-out progressive baking with instant quadtree parent/child fallback
 *    (eliminates tier-switch freezes and blank flashes while zooming/panning).
 *  - Halo spatial querying (+/-10..12 tiles) with deterministic global Y-sorting across chunk seams.
 *  - Per-chunk missing-atlas bitmask so async sprite/icon page arrivals only rebake affected chunks.
 */

import {
  drawAtlasIconEntry,
  drawBeltItems,
  drawBeltOrUnderground,
  drawInserterSpriteArm,
  drawPipe,
  drawRail,
  drawRailSignal,
  drawWall,
} from "./procedural.js";
import { chunkKey } from "./spatial.js";
import { TerrainPainter, hash2D } from "./terrain.js";

export const TIERS = [
  { id: 0, tilePx: 4,  chunkTiles: 64, pxSize: 256, maxEffPpt: 6.2,      minCap: 160, beltStepPairs: 8, bytes: 256 * 256 * 4 },
  { id: 1, tilePx: 8,  chunkTiles: 32, pxSize: 256, maxEffPpt: 12.5,     minCap: 256, beltStepPairs: 4, bytes: 256 * 256 * 4 },
  { id: 2, tilePx: 16, chunkTiles: 16, pxSize: 256, maxEffPpt: 25.0,     minCap: 384, beltStepPairs: 2, bytes: 256 * 256 * 4 },
  { id: 3, tilePx: 32, chunkTiles: 16, pxSize: 512, maxEffPpt: 48.0,     minCap: 128, beltStepPairs: 2, bytes: 512 * 512 * 4 },
  { id: 4, tilePx: 64, chunkTiles: 8,  pxSize: 512, maxEffPpt: Infinity, minCap: 128, beltStepPairs: 2, bytes: 512 * 512 * 4 },
];

export const GLOBAL_VRAM_BUDGET_BYTES = 220 * 1024 * 1024; // 220 MB soft cap across all tiers
const MAX_POOL_PER_SIZE = 48;
const MAX_MASK_TINT_BYTES = 24 * 1024 * 1024; // 24 MB byte-budgeted LRU (holds ~1500-4000 half-res tree masks)
const ENTITY_HALO_TILES = 14;
export const ELEVATED_HALO_TILES = 14;
const UNIFIED_SHADOW_ALPHA = 0.50;
const MAX_ATLAS_CONCURRENT = 8;
const DEFAULT_MAX_HD_PAGES = 14; // ~224 MB soft cap (each 2048x2048 HD page = 16 MB)
const INVALIDATE_COALESCE_MS = 130;

function isPageReady(page) {
  return Boolean(page && (page.complete === undefined ? page.width > 0 : (page.complete && page.naturalWidth > 0)));
}

const _LEGACY_PAGE_RES = { page: null, scale: 1, missing: true };

function resolvePageSource(pageSource, pageIdx, wantHd) {
  if (pageSource && typeof pageSource.resolvePage === "function") {
    return pageSource.resolvePage(pageIdx, wantHd);
  }
  const page = pageSource ? pageSource[pageIdx] : null;
  if (isPageReady(page)) {
    _LEGACY_PAGE_RES.page = page;
    _LEGACY_PAGE_RES.scale = 1;
    _LEGACY_PAGE_RES.missing = false;
  } else {
    _LEGACY_PAGE_RES.page = null;
    _LEGACY_PAGE_RES.scale = 1;
    _LEGACY_PAGE_RES.missing = true;
  }
  return _LEGACY_PAGE_RES;
}

/**
 * Lazy, tiered entity atlas page streamer with concurrency capping, coalesced invalidation,
 * LOD-placeholder fallback during HD streaming, and LRU eviction of 2048x2048 HD pages.
 */
export class AtlasPageManager {
  constructor(atlas, onPagesReady = null, opts = {}) {
    this.atlas = atlas || {};
    this.onPagesReady = onPagesReady;
    this.atlasBase = "";

    const hdNames = this.atlas.entity_pages || [];
    const lodNames = this.atlas.entity_lod_pages || [];
    this.hdNames = hdNames;
    this.lodNames = lodNames;
    this.hasLod = lodNames.length === hdNames.length && lodNames.length > 0;

    this.hdPages = new Array(hdNames.length).fill(null);
    this.lodPages = new Array(lodNames.length).fill(null);
    this._hdLastFrame = new Int32Array(hdNames.length);
    this._hdLoading = new Uint8Array(hdNames.length);
    this._lodLoading = new Uint8Array(lodNames.length);
    this._hdLoadedCount = 0;
    this._lodLoadedCount = 0;

    this.maxHdPages = opts.maxHdPages != null ? opts.maxHdPages : DEFAULT_MAX_HD_PAGES;
    this.maxConcurrent = opts.maxConcurrent != null ? opts.maxConcurrent : MAX_ATLAS_CONCURRENT;
    this.coalesceMs = opts.coalesceMs != null ? opts.coalesceMs : INVALIDATE_COALESCE_MS;
    this.evictGraceFrames = opts.evictGraceFrames != null ? opts.evictGraceFrames : 4;

    this._frameId = 1;
    this._inFlight = 0;
    this._queue = [];
    this._readyHdMask = 0n;
    this._readyLodMask = 0n;
    this._flushTimer = 0;
    this._gen = 0;
    this._resolveRes = { page: null, scale: 1, missing: true };
  }

  setAtlasBase(atlasBase) {
    this.atlasBase = atlasBase || "";
  }

  beginFrame() {
    this._frameId++;
    if (this._hdLoadedCount > this.maxHdPages) {
      this._evictHdIfNeeded();
    }
  }

  isIdle() {
    return (
      this._inFlight === 0 &&
      this._queue.length === 0 &&
      this._readyHdMask === 0n &&
      this._readyLodMask === 0n &&
      !this._flushTimer
    );
  }

  getVramBytes() {
    let bytes = 0;
    for (let i = 0; i < this.hdPages.length; i++) {
      const p = this.hdPages[i];
      if (p) bytes += (p.naturalWidth || p.width || 0) * (p.naturalHeight || p.height || 0) * 4;
    }
    for (let i = 0; i < this.lodPages.length; i++) {
      const p = this.lodPages[i];
      if (p) bytes += (p.naturalWidth || p.width || 0) * (p.naturalHeight || p.height || 0) * 4;
    }
    return bytes;
  }

  clear() {
    this._gen++;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = 0;
    }
    this._queue.length = 0;
    this._inFlight = 0;
    this._readyHdMask = 0n;
    this._readyLodMask = 0n;
    for (let i = 0; i < this.hdPages.length; i++) {
      const p = this.hdPages[i];
      if (p && typeof p.close === "function") p.close();
      this.hdPages[i] = null;
      this._hdLastFrame[i] = 0;
      this._hdLoading[i] = 0;
    }
    for (let i = 0; i < this.lodPages.length; i++) {
      const p = this.lodPages[i];
      if (p && typeof p.close === "function") p.close();
      this.lodPages[i] = null;
      this._lodLoading[i] = 0;
    }
    this._hdLoadedCount = 0;
    this._lodLoadedCount = 0;
  }

  resolvePage(pageIdx, wantHd) {
    const out = this._resolveRes;
    if (pageIdx < 0 || pageIdx >= this.hdPages.length) {
      out.page = null;
      out.scale = 1;
      out.missing = false;
      return out;
    }
    if (!wantHd && this.hasLod) {
      const lod = this.lodPages[pageIdx];
      if (isPageReady(lod)) {
        out.page = lod;
        out.scale = 0.5;
        out.missing = false;
        return out;
      }
      const hd = this.hdPages[pageIdx];
      if (isPageReady(hd)) {
        this._hdLastFrame[pageIdx] = this._frameId;
        out.page = hd;
        out.scale = 1;
        out.missing = false;
        return out;
      }
      this.requestPage(pageIdx, false, 0);
      out.page = null;
      out.scale = 0.5;
      out.missing = true;
      return out;
    }

    const hd = this.hdPages[pageIdx];
    if (isPageReady(hd)) {
      this._hdLastFrame[pageIdx] = this._frameId;
      out.page = hd;
      out.scale = 1;
      out.missing = false;
      return out;
    }
    this.requestPage(pageIdx, true, 0);
    if (this.hasLod) {
      const lod = this.lodPages[pageIdx];
      if (isPageReady(lod)) {
        out.page = lod;
        out.scale = 0.5;
        out.missing = true;
        return out;
      }
    }
    out.page = null;
    out.scale = 1;
    out.missing = true;
    return out;
  }

  requestPage(pageIdx, isHd, priority = 0) {
    if (!this.atlasBase) return;
    const names = isHd ? this.hdNames : this.lodNames;
    const pages = isHd ? this.hdPages : this.lodPages;
    const loading = isHd ? this._hdLoading : this._lodLoading;
    if (pageIdx < 0 || pageIdx >= names.length) return;
    if (isPageReady(pages[pageIdx])) return;
    if (loading[pageIdx]) {
      if (priority === 0) {
        for (let i = 0; i < this._queue.length; i++) {
          const j = this._queue[i];
          if (j.pageIdx === pageIdx && j.isHd === isHd) {
            j.priority = 0;
            break;
          }
        }
      }
      return;
    }
    loading[pageIdx] = 1;
    this._queue.push({ pageIdx, isHd, priority });
    this._pumpQueue();
  }

  _pumpQueue() {
    while (this._inFlight < this.maxConcurrent && this._queue.length > 0) {
      let bestIdx = 0;
      let bestPri = this._queue[0].priority;
      for (let i = 1; i < this._queue.length; i++) {
        if (this._queue[i].priority < bestPri) {
          bestPri = this._queue[i].priority;
          bestIdx = i;
        }
      }
      const job = this._queue.splice(bestIdx, 1)[0];
      const pages = job.isHd ? this.hdPages : this.lodPages;
      const loading = job.isHd ? this._hdLoading : this._lodLoading;
      if (isPageReady(pages[job.pageIdx])) {
        loading[job.pageIdx] = 0;
        continue;
      }
      this._inFlight++;
      this._fetchPage(job.pageIdx, job.isHd, job.priority);
    }
  }

  _fetchPage(pageIdx, isHd, priority) {
    const gen = this._gen;
    const fname = isHd ? this.hdNames[pageIdx] : this.lodNames[pageIdx];
    const url = this.atlasBase + fname;
    const fetchOpts = priority === 0 ? { priority: "high" } : { priority: "low" };

    const onLoaded = (bmp) => {
      this._inFlight = Math.max(0, this._inFlight - 1);
      const loading = isHd ? this._hdLoading : this._lodLoading;
      loading[pageIdx] = 0;
      if (gen !== this._gen || !bmp) {
        if (bmp && typeof bmp.close === "function") bmp.close();
        this._pumpQueue();
        return;
      }
      if (isHd) {
        if (!this.hdPages[pageIdx]) this._hdLoadedCount++;
        else if (typeof this.hdPages[pageIdx].close === "function") this.hdPages[pageIdx].close();
        this.hdPages[pageIdx] = bmp;
        this._hdLastFrame[pageIdx] = this._frameId;
        this._readyHdMask |= 1n << BigInt(pageIdx);
        this._evictHdIfNeeded();
      } else {
        if (!this.lodPages[pageIdx]) this._lodLoadedCount++;
        else if (typeof this.lodPages[pageIdx].close === "function") this.lodPages[pageIdx].close();
        this.lodPages[pageIdx] = bmp;
        this._readyLodMask |= 1n << BigInt(pageIdx);
      }

      if (this._inFlight === 0 && this._queue.length === 0) {
        this._flushReady();
      } else if (!this._flushTimer) {
        this._flushTimer = setTimeout(() => this._flushReady(), this.coalesceMs);
      }
      this._pumpQueue();
    };

    const onFailed = () => {
      this._inFlight = Math.max(0, this._inFlight - 1);
      const loading = isHd ? this._hdLoading : this._lodLoading;
      loading[pageIdx] = 0;
      if (this._inFlight === 0 && this._queue.length === 0 && (this._readyHdMask !== 0n || this._readyLodMask !== 0n)) {
        this._flushReady();
      }
      this._pumpQueue();
    };

    if (typeof createImageBitmap === "function" && typeof fetch === "function") {
      fetch(url, fetchOpts)
        .then((res) => (res.ok ? res.blob() : null))
        .then((blob) => (blob ? createImageBitmap(blob) : null))
        .then((bmp) => {
          if (bmp) onLoaded(bmp);
          else onFailed();
        })
        .catch(() => {
          if (typeof Image !== "undefined") {
            const img = new Image();
            img.decoding = "async";
            img.onload = () => onLoaded(img);
            img.onerror = () => onFailed();
            img.src = url;
          } else {
            onFailed();
          }
        });
    } else if (typeof Image !== "undefined") {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => onLoaded(img);
      img.onerror = () => onFailed();
      img.src = url;
    } else {
      onFailed();
    }
  }

  _flushReady() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = 0;
    }
    const hdMask = this._readyHdMask;
    const lodMask = this._readyLodMask;
    this._readyHdMask = 0n;
    this._readyLodMask = 0n;
    if ((hdMask !== 0n || lodMask !== 0n) && this.onPagesReady) {
      this.onPagesReady(hdMask, lodMask);
    }
  }

  _evictHdIfNeeded() {
    // Keep HD pages touched within the grace window so multi-frame settles never self-evict
    const minKeepFrame = this._frameId - this.evictGraceFrames;
    while (this._hdLoadedCount > this.maxHdPages) {
      let oldestIdx = -1;
      let oldestFrame = Infinity;
      for (let i = 0; i < this.hdPages.length; i++) {
        if (!this.hdPages[i]) continue;
        const lf = this._hdLastFrame[i];
        if (lf >= minKeepFrame) continue;
        if (lf < oldestFrame) {
          oldestFrame = lf;
          oldestIdx = i;
        }
      }
      if (oldestIdx < 0) break;
      const old = this.hdPages[oldestIdx];
      if (old && typeof old.close === "function") old.close();
      this.hdPages[oldestIdx] = null;
      this._hdLastFrame[oldestIdx] = 0;
      this._hdLoadedCount--;
    }
  }
}

function createOffscreen(w, h) {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function byY(a, b) {
  return a.y - b.y;
}

function bySortY(a, b) {
  return a.sortY - b.sortY;
}

function drawEntityFootprintLocal(ctx, ent, proto, sx, sy, tilePx) {
  let bw = proto.bw || 1;
  let bh = proto.bh || 1;
  const dir = ent[4] || 0;
  const ex = ent[6];
  const et = proto.t;
  const rsOrient = ex && Array.isArray(ex.dd) && typeof ex.dd[2] === "number" ? ex.dd[2] : (ex ? ex.o : null);
  const isHorizStock =
    typeof rsOrient === "number" &&
    (et === "locomotive" || et === "cargo-wagon" || et === "fluid-wagon" ||
      et === "artillery-wagon" || et === "infinity-cargo-wagon") &&
    ((((rsOrient % 0.5) + 0.5) % 0.5) >= 0.125 && (((rsOrient % 0.5) + 0.5) % 0.5) <= 0.375);
  if (isHorizStock || dir === 4 || dir === 12) {
    const tmp = bw;
    bw = bh;
    bh = tmp;
  }
  const w = Math.max(2, bw * tilePx);
  const h = Math.max(2, bh * tilePx);
  const isGhost = ((ent[5] || 0) & 2) !== 0;
  ctx.fillStyle = isGhost ? "rgba(56, 189, 248, 0.42)" : (proto.c || "#006191");
  ctx.fillRect(sx - w * 0.5, sy - h * 0.5, w, h);
  if (tilePx >= 8) {
    ctx.strokeStyle = isGhost ? "rgba(125, 211, 252, 0.78)" : "rgba(15, 23, 42, 0.55)";
    ctx.lineWidth = 1;
    ctx.strokeRect(sx - w * 0.5, sy - h * 0.5, w, h);
  }
}

export class WorldChunkCache {
  constructor(atlas) {
    this.atlas = atlas;
    this.terrain = new TerrainPainter(atlas);

    this._caches = TIERS.map(() => new Map()); // int chunkKey(tx, ty) -> entry | null
    this._pools = new Map([
      [128, []],
      [256, []],
      [512, []],
    ]);
    this._totalBytes = 0;
    this._maskTintCache = new Map(); // "${spMaskKey}|${tintKey}[|h]" -> { canvas, pageIdx, bytes }
    this._maskTintBytes = 0;
    this._maskSrcCache = new Map(); // "${spMaskKey}|${w}x${h}" -> { data: Uint8ClampedArray, pageIdx }
    this._tintCacheMisses = 0;
    this._pageMip2 = new Map(); // pageIdx -> half-res ImageBitmap | OffscreenCanvas (unbounded per active atlas)
    this._pageMip2Pending = new Set();
    this._pageMip2Queue = [];
    this._pageMip2InFlight = 0;
    this._mipGen = 0;

    // Reusable working buffers to minimize per-frame / per-chunk GC
    this._shadowBufs = new Map(); // pxSize -> { canvas, ctx }
    this._workerBakeBufs = new Map(); // pxSize -> { canvas, ctx } (reused for transferToImageBitmap)
    this._workerElevBufs = new Map(); // pxSize -> { canvas, ctx } (sparse elevated layer)
    this._haloCells = [];
    this._sortBuf = [];
    this._inserterBuf = [];
    this._topBuf = [];
    this._elevBuf = [];
    this._missingList = [];
    this._visibleTiles = [];
  }

  _getShadowBuffer(pxSize) {
    let holder = this._shadowBufs.get(pxSize);
    if (!holder) {
      const canvas = createOffscreen(pxSize, pxSize);
      holder = { canvas, ctx: canvas.getContext("2d") };
      this._shadowBufs.set(pxSize, holder);
    }
    return holder;
  }

  _getWorkerBakeBuf(pxSize) {
    let holder = this._workerBakeBufs.get(pxSize);
    if (!holder) {
      const canvas = createOffscreen(pxSize, pxSize);
      holder = { canvas, ctx: canvas.getContext("2d") };
      this._workerBakeBufs.set(pxSize, holder);
    }
    return holder;
  }

  _getWorkerElevBuf(pxSize) {
    let holder = this._workerElevBufs.get(pxSize);
    if (!holder) {
      const canvas = createOffscreen(pxSize, pxSize);
      holder = { canvas, ctx: canvas.getContext("2d") };
      this._workerElevBufs.set(pxSize, holder);
    }
    return holder;
  }

  clear() {
    for (let i = 0; i < this._caches.length; i++) {
      this._caches[i].clear();
    }
    for (const pool of this._pools.values()) {
      pool.length = 0;
    }
    this._totalBytes = 0;
    this._maskTintCache.clear();
    this._maskTintBytes = 0;
    this._maskSrcCache.clear();
    this._mipGen++;
    for (const mip of this._pageMip2.values()) {
      if (mip && typeof mip.close === "function") mip.close();
    }
    this._pageMip2.clear();
    this._pageMip2Pending.clear();
    this._pageMip2Queue.length = 0;
    this._pageMip2InFlight = 0;
    this.terrain.clear();
  }

  _pumpMip2Queue() {
    while (this._pageMip2InFlight < 2 && this._pageMip2Queue.length > 0) {
      const job = this._pageMip2Queue.shift();
      if (job.gen !== this._mipGen || this._pageMip2.has(job.pageIdx)) {
        this._pageMip2Pending.delete(job.pageIdx);
        continue;
      }
      this._pageMip2InFlight++;
      createImageBitmap(job.page, { resizeWidth: job.mw, resizeHeight: job.mh, resizeQuality: "medium" })
        .then((bmp) => {
          this._pageMip2InFlight = Math.max(0, this._pageMip2InFlight - 1);
          this._pageMip2Pending.delete(job.pageIdx);
          if (this._mipGen !== job.gen || this._pageMip2.has(job.pageIdx)) {
            if (bmp && typeof bmp.close === "function") bmp.close();
          } else {
            this._pageMip2.set(job.pageIdx, bmp);
          }
          if (this._pageMip2Queue.length > 0) {
            setTimeout(() => this._pumpMip2Queue(), 0);
          }
        })
        .catch(() => {
          this._pageMip2InFlight = Math.max(0, this._pageMip2InFlight - 1);
          this._pageMip2Pending.delete(job.pageIdx);
          if (this._pageMip2Queue.length > 0) {
            setTimeout(() => this._pumpMip2Queue(), 0);
          }
        });
    }
  }

  _getPageMip2(pageIdx, page) {
    const existing = this._pageMip2.get(pageIdx);
    if (existing) return existing;

    const pw = page.naturalWidth || page.width || 0;
    const ph = page.naturalHeight || page.height || 0;
    if (pw < 64 || ph < 64) return null;
    const mw = pw >> 1;
    const mh = ph >> 1;

    // Build half-res mip asynchronously in throttled background batches (max 2 in flight)
    // so Frame 1 never stalls launching 40+ concurrent 2048x2048 bitmap resizes at once.
    if (typeof createImageBitmap === "function") {
      if (!this._pageMip2Pending.has(pageIdx)) {
        const gen = this._mipGen;
        this._pageMip2Pending.add(pageIdx);
        this._pageMip2Queue.push({ pageIdx, page, mw, mh, gen });
        if (this._pageMip2InFlight === 0 && this._pageMip2Queue.length === 1) {
          setTimeout(() => this._pumpMip2Queue(), 0);
        }
      }
      return null;
    }

    const c = createOffscreen(mw, mh);
    const mctx = c.getContext("2d");
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = "medium";
    mctx.drawImage(page, 0, 0, pw, ph, 0, 0, mw, mh);
    this._pageMip2.set(pageIdx, c);
    return c;
  }

  _acquireCanvas(pxSize) {
    const pool = this._pools.get(pxSize);
    if (pool && pool.length > 0) {
      return pool.pop();
    }
    const canvas = createOffscreen(pxSize, pxSize);
    return { canvas, ctx: canvas.getContext("2d") };
  }

  _releaseCanvas(pxSize, holder) {
    if (!holder) return;
    const pool = this._pools.get(pxSize);
    if (pool && pool.length < MAX_POOL_PER_SIZE) {
      pool.push(holder);
    }
  }

  _deleteEntry(tierIdx, key) {
    const cache = this._caches[tierIdx];
    const entry = cache.get(key);
    if (entry === undefined) return false;
    cache.delete(key);
    if (entry) {
      this._totalBytes -= entry.bytes;
      this._releaseCanvas(entry.pxSize, entry.holder);
    }
    return true;
  }

  /**
   * Selectively invalidate cached chunks that missed any page in `hdMask` / `lodMask` (or icon pages).
   */
  invalidateAtlasPages(hdMask, lodMask = 0n, isIconPage = false) {
    if (!isIconPage) {
      const anyMask = hdMask | lodMask;
      if (anyMask !== 0n) {
        if (this._pageMip2.size > 0) {
          for (const [pIdx, oldMip] of this._pageMip2) {
            if ((anyMask & (1n << BigInt(pIdx))) !== 0n) {
              if (oldMip && typeof oldMip.close === "function") oldMip.close();
              this._pageMip2.delete(pIdx);
              this._pageMip2Pending.delete(pIdx);
            }
          }
        }
        this.terrain.invalidateAtlasPages(hdMask, lodMask);
        if (this._maskTintCache.size > 0) {
          for (const [mkey, mentry] of this._maskTintCache) {
            const mbit = 1n << BigInt(mentry.pageIdx);
            if (((mentry.isLod ? lodMask : hdMask) & mbit) !== 0n) {
              this._maskTintBytes -= mentry.bytes || 0;
              this._maskTintCache.delete(mkey);
            }
          }
          if (this._maskTintBytes < 0) this._maskTintBytes = 0;
        }
        if (this._maskSrcCache.size > 0) {
          for (const [skey, sentry] of this._maskSrcCache) {
            const sbit = 1n << BigInt(sentry.pageIdx);
            if (((sentry.isLod ? lodMask : hdMask) & sbit) !== 0n) {
              this._maskSrcCache.delete(skey);
            }
          }
        }
      }
    }
    const lodOrHd = lodMask | hdMask;
    let invalidated = 0;
    for (let ti = 0; ti < this._caches.length; ti++) {
      const cache = this._caches[ti];
      if (cache.size === 0) continue;
      for (const [key, entry] of cache) {
        if (!entry) continue;
        const hit = isIconPage
          ? entry.missingIcon
          : (entry.missingHdMask !== undefined
              ? ((entry.missingHdMask & hdMask) !== 0n || (entry.missingLodMask & lodOrHd) !== 0n)
              : (entry.missingEntityMask & lodOrHd) !== 0n);
        if (hit) {
          cache.delete(key);
          this._totalBytes -= entry.bytes;
          this._releaseCanvas(entry.pxSize, entry.holder);
          invalidated++;
        }
      }
    }
    return invalidated;
  }

  /**
   * Selectively invalidate only cached chunks that missed `pageIdx` while baking.
   */
  invalidateAtlasPage(pageIdx, isIconPage = false) {
    if (isIconPage) {
      return this.invalidateAtlasPages(0n, 0n, true);
    }
    const bit = 1n << BigInt(pageIdx);
    return this.invalidateAtlasPages(bit, bit, false);
  }

  /**
   * Invalidate cached chunks straddling the halo border of newly loaded region `(rx, ry)`
   * so cross-region terrain transitions and large overhanging buildings stitch seamlessly.
   */
  invalidateRegionBorder(rx, ry, regionSize = 256) {
    const wx0 = rx * regionSize;
    const wy0 = ry * regionSize;
    const wx1 = wx0 + regionSize;
    const wy1 = wy0 + regionSize;

    for (let ti = 0; ti < TIERS.length; ti++) {
      const cache = this._caches[ti];
      if (cache.size === 0) continue;
      const ct = TIERS[ti].chunkTiles;
      const haloChunks = Math.ceil(ELEVATED_HALO_TILES / ct);

      const tx0 = Math.floor(wx0 / ct);
      const ty0 = Math.floor(wy0 / ct);
      const tx1 = Math.floor((wx1 - 1) / ct);
      const ty1 = Math.floor((wy1 - 1) / ct);

      // Top & bottom border bands (outside + inside ring)
      for (let tx = tx0 - haloChunks; tx <= tx1 + haloChunks; tx++) {
        for (let b = -haloChunks; b <= haloChunks; b++) {
          this._deleteEntry(ti, chunkKey(tx, ty0 + b));
          this._deleteEntry(ti, chunkKey(tx, ty1 + b));
        }
      }
      // Left & right border bands
      for (let ty = ty0; ty <= ty1; ty++) {
        for (let b = -haloChunks; b <= haloChunks; b++) {
          this._deleteEntry(ti, chunkKey(tx0 + b, ty));
          this._deleteEntry(ti, chunkKey(tx1 + b, ty));
        }
      }
    }
  }

  _pickTier(effectivePpt) {
    for (let i = 0; i < TIERS.length; i++) {
      if (effectivePpt <= TIERS[i].maxEffPpt) return TIERS[i];
    }
    return TIERS[TIERS.length - 1];
  }

  _drawSprite(ctx, sp, ent, lx, ly, tilePx, entityPages, hasGhostSprite = false) {
    if (!sp) return -1; // no sprite defined -> use procedural fallback without marking missing
    const wantHd = tilePx >= 32;
    const res = resolvePageSource(entityPages, sp.p, wantHd);
    const page = res.page;
    const scale = res.scale;
    const missing = res.missing;
    if (!page) {
      return sp.p + 1; // page still loading (1-based page index, safe for arbitrary page counts)
    }

    const dx = lx + sp.wx * tilePx;
    const dy = ly + sp.wy * tilePx;
    const dw = sp.ww * tilePx;
    const dh = sp.wh * tilePx;
    const flags = ent[5] || 0;
    // Pre-baked ghost sprites already carry Factorio's cyan-blue translucent alpha; only fade fallbacks.
    const fadeGhost = (flags & 2) !== 0 && !hasGhostSprite;

    let src = page;
    let sx = sp.x * scale;
    let sy = sp.y * scale;
    let sw = sp.w * scale;
    let sh = sp.h * scale;
    // Legacy non-LOD atlases still use async client-side 0.5x mip2 at low zoom; pre-baked LOD pages skip mip2 entirely!
    if (
      scale === 1 &&
      !(entityPages && entityPages.hasLod) &&
      tilePx <= 16 &&
      sp.w >= 16 &&
      sp.h >= 16 &&
      dw <= sp.w * 0.55 &&
      dh <= sp.h * 0.55
    ) {
      const mip = this._getPageMip2(sp.p, page);
      if (mip) {
        src = mip;
        sx = sp.x * 0.5;
        sy = sp.y * 0.5;
        sw = sp.w * 0.5;
        sh = sp.h * 0.5;
      }
    }

    if (fadeGhost) {
      ctx.save();
      ctx.globalAlpha = 0.58;
      ctx.drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh);
      ctx.restore();
    } else {
      ctx.drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh);
    }
    return missing ? -(sp.p + 2) : 0;
  }

  _getMaskSourcePixels(spMask, baseKey, page, w, h, half, scale = 1) {
    const srcKey = `${baseKey}|${w}x${h}|s${scale}`;
    const existing = this._maskSrcCache.get(srcKey);
    if (existing) return existing.data;

    let src = page;
    let sx = spMask.x * scale;
    let sy = spMask.y * scale;
    let sw = spMask.w * scale;
    let sh = spMask.h * scale;
    if (scale === 1 && half) {
      const mip = this._pageMip2.get(spMask.p);
      if (mip) {
        src = mip;
        sx = spMask.x * 0.5;
        sy = spMask.y * 0.5;
        sw = spMask.w * 0.5;
        sh = spMask.h * 0.5;
      }
    }

    const rCanvas = createOffscreen(w, h);
    const rCtx = rCanvas.getContext("2d", { willReadFrequently: true });
    if (!rCtx) return null;
    rCtx.imageSmoothingEnabled = true;
    rCtx.imageSmoothingQuality = "medium";
    rCtx.clearRect(0, 0, w, h);
    rCtx.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
    const data = rCtx.getImageData(0, 0, w, h).data;
    this._maskSrcCache.set(srcKey, { data, pageIdx: spMask.p, isLod: scale < 1 });
    return data;
  }

  _getTintedMask(spMask, spMaskKey, page, tintRgba, tintKey, useHalfRes = false, scale = 1) {
    const isLod = scale < 1;
    const half = !isLod && Boolean(useHalfRes && spMask.w >= 16 && spMask.h >= 16);
    const baseKey = spMaskKey || `${spMask.p}:${spMask.x},${spMask.y}`;
    const cacheKey = `${baseKey}|${tintKey}${isLod ? "|l" : (half ? "|h" : "")}`;
    const existing = this._maskTintCache.get(cacheKey);
    if (existing) {
      this._maskTintCache.delete(cacheKey);
      this._maskTintCache.set(cacheKey, existing);
      return existing.canvas;
    }

    const w = isLod ? Math.max(1, Math.round(spMask.w * scale)) : (half ? Math.max(1, spMask.w >> 1) : spMask.w);
    const h = isLod ? Math.max(1, Math.round(spMask.h * scale)) : (half ? Math.max(1, spMask.h >> 1) : spMask.h);
    if (w <= 0 || h <= 0) return null;

    this._tintCacheMisses++;

    // Extract & cache each unique source mask's RGBA bytes ONCE (~80-120 unique masks total),
    // so tinting all 3,386 tree color combos does ZERO GPU->CPU getImageData readbacks while staying
    // 100% pixel-exact on semi-transparent foliage edges (unlike Canvas 2D multiply premultiply bleed).
    const srcData = this._getMaskSourcePixels(spMask, baseKey, page, w, h, half, scale);
    if (!srcData) return null;

    const tr = tintRgba[0];
    const tg = tintRgba[1];
    const tb = tintRgba[2];
    const ta = tintRgba[3];
    const isOverlay = Boolean(spMask.ov);

    const rLut = new Uint8Array(256);
    const gLut = new Uint8Array(256);
    const bLut = new Uint8Array(256);
    if (isOverlay) {
      for (let v = 0; v < 256; v++) {
        const m = v / 255;
        const ro = m < 0.5 ? 2 * m * tr : 1 - 2 * (1 - m) * (1 - tr);
        const go = m < 0.5 ? 2 * m * tg : 1 - 2 * (1 - m) * (1 - tg);
        const bo = m < 0.5 ? 2 * m * tb : 1 - 2 * (1 - m) * (1 - tb);
        rLut[v] = Math.max(0, Math.min(255, Math.round(ro * 255)));
        gLut[v] = Math.max(0, Math.min(255, Math.round(go * 255)));
        bLut[v] = Math.max(0, Math.min(255, Math.round(bo * 255)));
      }
    } else {
      for (let v = 0; v < 256; v++) {
        rLut[v] = Math.max(0, Math.min(255, Math.round(v * tr)));
        gLut[v] = Math.max(0, Math.min(255, Math.round(v * tg)));
        bLut[v] = Math.max(0, Math.min(255, Math.round(v * tb)));
      }
    }

    let aLut = null;
    if (ta < 0.999) {
      aLut = new Uint8Array(256);
      for (let v = 0; v < 256; v++) {
        aLut[v] = Math.max(0, Math.min(255, Math.round(v * ta)));
      }
    }

    const canvas = createOffscreen(w, h);
    const mctx = canvas.getContext("2d");
    if (!mctx) return null;
    const outImg = typeof mctx.createImageData === "function"
      ? mctx.createImageData(w, h)
      : { width: w, height: h, data: new Uint8ClampedArray(srcData.length) };
    const dst = outImg.data;

    if (aLut) {
      for (let i = 0; i < srcData.length; i += 4) {
        const a = srcData[i + 3];
        if (a === 0) continue;
        dst[i] = rLut[srcData[i]];
        dst[i + 1] = gLut[srcData[i + 1]];
        dst[i + 2] = bLut[srcData[i + 2]];
        dst[i + 3] = aLut[a];
      }
    } else {
      for (let i = 0; i < srcData.length; i += 4) {
        const a = srcData[i + 3];
        if (a === 0) continue;
        dst[i] = rLut[srcData[i]];
        dst[i + 1] = gLut[srcData[i + 1]];
        dst[i + 2] = bLut[srcData[i + 2]];
        dst[i + 3] = a;
      }
    }
    mctx.putImageData(outImg, 0, 0);

    const entryBytes = w * h * 4;
    while (this._maskTintBytes + entryBytes > MAX_MASK_TINT_BYTES && this._maskTintCache.size > 0) {
      const oldestKey = this._maskTintCache.keys().next().value;
      const oldest = this._maskTintCache.get(oldestKey);
      this._maskTintCache.delete(oldestKey);
      if (oldest) this._maskTintBytes -= oldest.bytes || 0;
    }
    this._maskTintCache.set(cacheKey, { canvas, pageIdx: spMask.p, bytes: entryBytes, isLod });
    this._maskTintBytes += entryBytes;
    return canvas;
  }

  _drawTintedMask(ctx, spMask, spMaskKey, tintRgba, tintKey, lx, ly, tilePx, entityPages) {
    if (!spMask || !tintRgba) return 0;
    const wantHd = tilePx >= 32;
    const res = resolvePageSource(entityPages, spMask.p, wantHd);
    const page = res.page;
    const scale = res.scale;
    const missing = res.missing;
    if (!page) {
      return spMask.p + 1;
    }
    const useHalfRes =
      scale === 1 &&
      tilePx <= 16 &&
      spMask.w >= 16 &&
      spMask.h >= 16 &&
      spMask.ww * tilePx <= spMask.w * 0.55 &&
      spMask.wh * tilePx <= spMask.h * 0.55;
    const tinted = this._getTintedMask(spMask, spMaskKey, page, tintRgba, tintKey, useHalfRes, scale);
    if (!tinted) return missing ? -(spMask.p + 2) : 0;
    const dx = lx + spMask.wx * tilePx;
    const dy = ly + spMask.wy * tilePx;
    const dw = spMask.ww * tilePx;
    const dh = spMask.wh * tilePx;
    const tw = tinted.width || spMask.w;
    const th = tinted.height || spMask.h;
    if (spMask.add) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.drawImage(tinted, 0, 0, tw, th, dx, dy, dw, dh);
      ctx.restore();
    } else {
      ctx.drawImage(tinted, 0, 0, tw, th, dx, dy, dw, dh);
    }
    return missing ? -(spMask.p + 2) : 0;
  }

  _parseHexRgba(hex, alpha = 1.0) {
    if (typeof hex !== "string" || hex[0] !== "#" || hex.length < 7) return [0.7, 0.85, 0.95, alpha];
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    return [Number.isNaN(r) ? 0.7 : r, Number.isNaN(g) ? 0.85 : g, Number.isNaN(b) ? 0.95 : b, alpha];
  }

  _drawFluidWindowFill(ctx, wb, fluidName, fillFrac, lx, ly, tilePx, prototypes, spGasFlow = null, entityPages = null) {
    if (!wb || !fluidName || tilePx < 4) return 0;
    const fmeta = prototypes.fluids ? prototypes.fluids[fluidName] : null;
    const baseCol = (fmeta && (fmeta.bc || fmeta.c)) || "#38bdf8";
    const flowCol = (fmeta && fmeta.fc) || baseCol;
    const isGas = Boolean(fmeta && fmeta.g);
    const frac = isGas ? 1.0 : Math.max(0.03, Math.min(1.0, fillFrac != null ? fillFrac : 1.0));

    const rx0 = lx + wb[0] * tilePx;
    const ry0 = ly + wb[1] * tilePx;
    const rw = (wb[2] - wb[0]) * tilePx;
    const rh = (wb[3] - wb[1]) * tilePx;
    const fh = rh * frac;
    const fy = ry0 + (rh - fh);

    if (isGas) {
      // Gases render as translucent tinted `gas_flow` steam wisps over a dark interior, never opaque neon boxes!
      if (spGasFlow && entityPages) {
        const res = resolvePageSource(entityPages, spGasFlow.p, tilePx >= 32);
        const gPage = res.page;
        const gScale = res.scale;
        const gMiss = res.missing;
        if (!gPage) return spGasFlow.p + 1;
        const rgba = this._parseHexRgba(flowCol, 0.72);
        const tinted = this._getTintedMask(
          spGasFlow, `gas:${spGasFlow.p}:${spGasFlow.x},${spGasFlow.y}`, gPage, rgba, flowCol, false, gScale
        );
        ctx.save();
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = baseCol;
        ctx.fillRect(rx0, ry0, rw, rh);
        if (tinted) {
          ctx.globalAlpha = 0.85;
          ctx.drawImage(tinted, 0, 0, tinted.width || spGasFlow.w, tinted.height || spGasFlow.h, rx0, ry0, rw, rh);
        }
        ctx.restore();
        return gMiss ? -(spGasFlow.p + 2) : 0;
      }
      ctx.save();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = baseCol;
      ctx.fillRect(rx0, fy, rw, fh);
      ctx.globalAlpha = 0.44;
      ctx.fillStyle = flowCol;
      ctx.fillRect(rx0, fy, rw, fh);
      ctx.restore();
      return 0;
    }

    ctx.save();
    // Liquids (water, aromatics, crude-oil, shale-oil) render strongly in base_color with subtle flow_color sheen
    ctx.globalAlpha = 0.94;
    ctx.fillStyle = baseCol;
    ctx.fillRect(rx0, fy, rw, fh);
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = flowCol;
    ctx.fillRect(rx0, fy, rw, Math.max(1.0, fh * 0.42));
    ctx.restore();
    return 0;
  }

  _drawShadowSprite(sctx, spShadow, lx, ly, tilePx, entityPages) {
    if (!spShadow) return 0;
    const res = resolvePageSource(entityPages, spShadow.p, tilePx >= 32);
    const page = res.page;
    const scale = res.scale;
    const missing = res.missing;
    if (!page) {
      return spShadow.p + 1;
    }
    sctx.drawImage(
      page,
      spShadow.x * scale,
      spShadow.y * scale,
      spShadow.w * scale,
      spShadow.h * scale,
      lx + spShadow.wx * tilePx,
      ly + spShadow.wy * tilePx,
      spShadow.ww * tilePx,
      spShadow.wh * tilePx
    );
    return missing ? -(spShadow.p + 3) : -2; // sentinel: drew at least one shadow pixel
  }

  _withGhostFallback(ctx, ent, drawFn) {
    if (((ent[5] || 0) & 2) !== 0) {
      ctx.save();
      ctx.globalAlpha = 0.58;
      drawFn();
      ctx.restore();
    } else {
      drawFn();
    }
  }

  _drawDecoratives(ctx, store, wx0, wy0, wx1, wy1, tilePx, decoByPalId, entityPages, targetGroup) {
    if (!decoByPalId || decoByPalId.length === 0) return 0n;
    // LOD thinning: at z4 keep only ground decals (group 0); skip tiny sub-pixel grass tufts & bushes
    if (tilePx <= 4 && targetGroup > 0) return 0n;
    const minX = wx0 - 3;
    const maxX = wx1 + 3;
    const minY = wy0 - 3;
    const maxY = wy1 + 3;
    const maxAmt = tilePx <= 8 ? 1 : (tilePx <= 16 ? 2 : 3);
    const wantHd = tilePx >= 32;
    const useMip = tilePx <= 16 && !(entityPages && entityPages.hasLod);
    let miss = 0n;

    const dcx0 = Math.floor(minX) >> 5;
    const dcx1 = Math.floor(maxX) >> 5;
    const dcy0 = Math.floor(minY) >> 5;
    const dcy1 = Math.floor(maxY) >> 5;

    for (let dcy = dcy0; dcy <= dcy1; dcy++) {
      for (let dcx = dcx0; dcx <= dcx1; dcx++) {
        const cell = store.getCell(dcx, dcy);
        if (!cell) continue;
        let dflat = targetGroup === 0 ? cell.decos0 : (targetGroup === 1 ? cell.decos1 : cell.decos2);
        let needsFilter = false;
        if (!dflat) {
          // Legacy fallback if decos weren't pre-split (e.g. synthetic test without setSurface)
          if (cell.decos && !cell.decos0 && !cell.decos1 && !cell.decos2) {
            dflat = cell.decos;
            needsFilter = true;
          } else {
            continue;
          }
        }
        const ox = cell.cx * 32;
        const oy = cell.cy * 32;

        for (let i = 0; i < dflat.length; i += 4) {
          const wx = ox + dflat[i + 1];
          const wy = oy + dflat[i + 2];
          if (wx < minX || wx > maxX || wy < minY || wy > maxY) continue;
          const dpid = dflat[i];
          const dinfo = decoByPalId[dpid];
          if (!dinfo || (needsFilter && dinfo.rlGroup !== targetGroup)) continue;

          const amt = Math.min(maxAmt, dflat[i + 3] || 1);
          const spList = dinfo.sprites;
          const spLen = spList.length;
          const baseH = hash2D(wx + dpid * 131, wy - dpid * 97);

          for (let a = 0; a < amt; a++) {
            const h = a === 0 ? baseH : hash2D(wx * 3 + a * 17 + dpid, wy * 3 - a * 29);
            const sp = spList[h % spLen];
            const res = resolvePageSource(entityPages, sp.p, wantHd);
            const page = res.page;
            const scale = res.scale;
            if (res.missing) {
              miss |= 1n << BigInt(sp.p);
            }
            if (!page) {
              continue;
            }
            const jx = amt === 1 ? ((((h >>> 8) & 255) / 255 - 0.5) * 0.25) : ((((h >>> 8) & 255) / 255 - 0.5) * 0.65);
            const jy = amt === 1 ? ((((h >>> 16) & 255) / 255 - 0.5) * 0.25) : ((((h >>> 16) & 255) / 255 - 0.5) * 0.65);
            const lx = (wx + 0.5 + jx - wx0) * tilePx;
            const ly = (wy + 0.5 + jy - wy0) * tilePx;
            const dw = sp.ww * tilePx;
            const dh = sp.wh * tilePx;
            let src = page;
            let sx = sp.x * scale;
            let sy = sp.y * scale;
            let sw = sp.w * scale;
            let sh = sp.h * scale;
            if (useMip && scale === 1 && sp.w >= 16 && sp.h >= 16 && dw <= sp.w * 0.55 && dh <= sp.h * 0.55) {
              const mip = this._getPageMip2(sp.p, page);
              if (mip) {
                src = mip;
                sx = sp.x * 0.5;
                sy = sp.y * 0.5;
                sw = sp.w * 0.5;
                sh = sp.h * 0.5;
              }
            }
            ctx.drawImage(src, sx, sy, sw, sh, lx + sp.wx * tilePx, ly + sp.wy * tilePx, dw, dh);
          }
        }
      }
    }
    return miss;
  }

  _bakeChunk(tx, ty, tier, store, surface, prototypes, entityPages, iconPages, reuseHolder = null) {
    const ct = tier.chunkTiles;
    const tilePx = tier.tilePx;
    const wx0 = tx * ct;
    const wy0 = ty * ct;
    const wx1 = wx0 + ct;
    const wy1 = wy0 + ct;

    const holder = reuseHolder || this._acquireCanvas(tier.pxSize);
    const ctx = holder.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = tilePx <= 16 ? "medium" : (tilePx <= 32 ? "high" : "low");
    ctx.clearRect(0, 0, tier.pxSize, tier.pxSize);

    // Collect overlapping 32x32 entity cells across chunk + dynamic halo BEFORE terrain so water reflections can draw inside water layer!
    const bldHalo = Math.max(ENTITY_HALO_TILES, store.maxBldHalo || ENTITY_HALO_TILES);
    const resHalo = Math.max(2, store.maxResHalo || 2);
    const elevHalo = Math.max(ELEVATED_HALO_TILES, bldHalo);
    const queryHalo = Math.max(bldHalo, resHalo, elevHalo);

    const ccx0 = Math.floor(wx0 - queryHalo) >> 5;
    const ccx1 = Math.floor(wx1 + queryHalo) >> 5;
    const ccy0 = Math.floor(wy0 - queryHalo) >> 5;
    const ccy1 = Math.floor(wy1 + queryHalo) >> 5;

    const haloCells = this._haloCells;
    haloCells.length = 0;
    for (let ccy = ccy0; ccy <= ccy1; ccy++) {
      for (let ccx = ccx0; ccx <= ccx1; ccx++) {
        const cell = store.getCell(ccx, ccy);
        if (cell) haloCells.push(cell);
      }
    }

    // Callback fired by TerrainPainter right after Layer A (water + seabed shadows + foam) and BEFORE Layer B (land),
    // so static `water_reflection` sprites are automatically clipped to water tiles!
    const wantHd = tilePx >= 32;
    const drawWaterReflections = haloCells.length > 0 && tilePx >= 8
      ? (wctx) => {
          let rMiss = 0n;
          const rMinX = wx0 - 6, rMaxX = wx1 + 6, rMinY = wy0 - 10, rMaxY = wy1 + 4;
          wctx.save();
          wctx.globalAlpha = 0.36;
          for (let ci = 0; ci < haloCells.length; ci++) {
            const cell = haloCells[ci];
            const trees = cell.trees;
            for (let i = 0; i < trees.length; i++) {
              const tr = trees[i];
              const rf = tr.spReflection;
              if (!rf || tr.x < rMinX || tr.x > rMaxX || tr.y < rMinY || tr.y > rMaxY) continue;
              const res = resolvePageSource(entityPages, rf.p, wantHd);
              if (res.missing) rMiss |= 1n << BigInt(rf.p);
              if (!res.page) continue;
              const sc = res.scale;
              const lx = (tr.x - wx0) * tilePx;
              const ly = (tr.y - wy0) * tilePx;
              wctx.drawImage(
                res.page, rf.x * sc, rf.y * sc, rf.w * sc, rf.h * sc,
                lx + rf.wx * tilePx, ly + rf.wy * tilePx, rf.ww * tilePx, rf.wh * tilePx
              );
            }
            const blds = cell.buildings;
            for (let i = 0; i < blds.length; i++) {
              const rec = blds[i];
              const rf = rec.spReflection;
              if (!rf || rec.x < rMinX || rec.x > rMaxX || rec.y < rMinY || rec.y > rMaxY) continue;
              const res = resolvePageSource(entityPages, rf.p, wantHd);
              if (res.missing) rMiss |= 1n << BigInt(rf.p);
              if (!res.page) continue;
              const sc = res.scale;
              const lx = (rec.x - wx0) * tilePx;
              const ly = (rec.y - wy0) * tilePx;
              wctx.drawImage(
                res.page, rf.x * sc, rf.y * sc, rf.w * sc, rf.h * sc,
                lx + rf.wx * tilePx, ly + rf.wy * tilePx, rf.ww * tilePx, rf.wh * tilePx
              );
            }
          }
          wctx.restore();
          return rMiss;
        }
      : null;

    // 1. Blended Factorio terrain (Layer A water + reflections -> Layer B land + shoreline overhangs)
    const tRes = this.terrain.paintChunk(ctx, store, surface, prototypes, entityPages, wx0, wy0, ct, tilePx, drawWaterReflections);
    if (!tRes.anyTile) {
      if (!reuseHolder) this._releaseCanvas(tier.pxSize, holder);
      return null;
    }

    let missingEntityMask = tRes.missingMask;
    let missingIcon = false;
    const markSpriteMiss = (st) => {
      if (st > 0) missingEntityMask |= 1n << BigInt(st - 1);
      else if (st < -1) missingEntityMask |= 1n << BigInt(-st - 2);
    };

    if (haloCells.length > 0) {
      const sortBuf = this._sortBuf;
      const inserterBuf = this._inserterBuf;
      const topBuf = this._topBuf;

      // 1a. Ground decal/floor decoratives (sand-decal, dark-mud-decal, etc.) — below resources!
      missingEntityMask |= this._drawDecoratives(ctx, store, wx0, wy0, wx1, wy1, tilePx, store.decoByPalId, entityPages, 0);

      // 1b. Lower ground decals: fish, corpses/stumps, rail remnants, tile ghosts
      const lowMinX = wx0 - 4, lowMaxX = wx1 + 4, lowMinY = wy0 - 4, lowMaxY = wy1 + 4;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const arr = haloCells[ci].lower;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          if (rec.x < lowMinX || rec.x > lowMaxX || rec.y < lowMinY || rec.y > lowMaxY) continue;
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          if (rec.proto.t === "tile-ghost") {
            ctx.save();
            ctx.fillStyle = "rgba(80, 210, 255, 0.28)";
            ctx.fillRect(lx - tilePx * 0.5, ly - tilePx * 0.5, tilePx, tilePx);
            if (tilePx >= 8) {
              ctx.strokeStyle = "rgba(130, 232, 255, 0.55)";
              ctx.lineWidth = Math.max(1, tilePx * 0.04);
              ctx.strokeRect(lx - tilePx * 0.5 + 0.5, ly - tilePx * 0.5 + 0.5, tilePx - 1, tilePx - 1);
            }
            ctx.restore();
            continue;
          }
          if (rec.sp) {
            const st = this._drawSprite(ctx, rec.sp, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
            markSpriteMiss(st);
          }
        }
      }

      // 2. Resources (ores & giant mineral rocks — dynamic halo prevents titanium-rock chunk clipping!)
      const rMinX = wx0 - resHalo, rMaxX = wx1 + resHalo, rMinY = wy0 - resHalo, rMaxY = wy1 + resHalo;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const resArr = haloCells[ci].res;
        for (let i = 0; i < resArr.length; i++) {
          const rr = resArr[i];
          if (rr.x < rMinX || rr.x > rMaxX || rr.y < rMinY || rr.y > rMaxY) continue;
          const lx = (rr.wx - wx0) * tilePx;
          const ly = (rr.wy - wy0) * tilePx;
          const sp = rr.sp;
          if (sp) {
            const res = resolvePageSource(entityPages, sp.p, wantHd);
            if (res.missing) missingEntityMask |= 1n << BigInt(sp.p);
            if (res.page) {
              const sc = res.scale;
              ctx.drawImage(
                res.page, sp.x * sc, sp.y * sc, sp.w * sc, sp.h * sc,
                lx + sp.wx * tilePx, ly + sp.wy * tilePx, sp.ww * tilePx, sp.wh * tilePx
              );
              continue;
            }
          }
          ctx.fillStyle = rr.proto.c || "#94a3b8";
          ctx.fillRect(lx - tilePx * 0.45, ly - tilePx * 0.45, tilePx * 0.9, tilePx * 0.9);
        }
      }

      // 2b. Natural decorative layer (grasses, carpet-grass, bushes, small rocks) — over resources, under rails/belts/shadows!
      missingEntityMask |= this._drawDecoratives(ctx, store, wx0, wy0, wx1, wy1, tilePx, store.decoByPalId, entityPages, 1);

      // 3. Ground rails: two-pass (_base then _top)
      const railMinX = wx0 - 6, railMaxX = wx1 + 6, railMinY = wy0 - 6, railMaxY = wy1 + 6;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const arr = haloCells[ci].rails;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          if (rec.x < railMinX || rec.x > railMaxX || rec.y < railMinY || rec.y > railMaxY) continue;
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          const st = this._drawSprite(ctx, rec.spBase, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
          markSpriteMiss(st);
          if (st === -1 || st > 0) {
            this._withGhostFallback(ctx, rec.e, () => drawRail(ctx, rec.e, rec.proto, lx, ly, tilePx));
          }
        }
      }
      for (let ci = 0; ci < haloCells.length; ci++) {
        const arr = haloCells[ci].rails;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          if (rec.x < railMinX || rec.x > railMaxX || rec.y < railMinY || rec.y > railMaxY) continue;
          const st = this._drawSprite(ctx, rec.spTop, rec.e, (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx, tilePx, entityPages, rec.hasGhostSprite);
          markSpriteMiss(st);
        }
      }

      // 4a. Belt beds (transport-belt, underground-belt _base, splitter _base)
      const bMinX = wx0 - 2, bMaxX = wx1 + 2, bMinY = wy0 - 2, bMaxY = wy1 + 2;
      const spMinX = wx0 - 3, spMaxX = wx1 + 3, spMinY = wy0 - 3, spMaxY = wy1 + 3;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const cell = haloCells[ci];
        const belts = cell.belts;
        for (let i = 0; i < belts.length; i++) {
          const rec = belts[i];
          if (rec.x < bMinX || rec.x > bMaxX || rec.y < bMinY || rec.y > bMaxY) continue;
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          const sprite = rec.proto.t === "underground-belt" ? rec.spBase : rec.sp;
          const st = this._drawSprite(ctx, sprite, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
          markSpriteMiss(st);
          if (st === -1 || st > 0) {
            this._withGhostFallback(ctx, rec.e, () => drawBeltOrUnderground(ctx, rec.e, rec.proto, lx, ly, tilePx));
          }
        }
        const splitters = cell.splitters;
        for (let i = 0; i < splitters.length; i++) {
          const rec = splitters[i];
          if (rec.x < spMinX || rec.x > spMaxX || rec.y < spMinY || rec.y > spMaxY) continue;
          const st = this._drawSprite(ctx, rec.spBase, rec.e, (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx, tilePx, entityPages, rec.hasGhostSprite);
          markSpriteMiss(st);
        }
      }

      // 4b. Belt items (T1: sparse 1/lane; T2..T4: full density; T0: skipped) — zero ctx.clip()!
      if (tier.beltStepPairs > 0) {
        const iconByItemId = store.iconByItemId;
        const itemPicsByItemId = store.itemPicsByItemId;
        for (let ci = 0; ci < haloCells.length; ci++) {
          const cell = haloCells[ci];
          const belts = cell.belts;
          for (let i = 0; i < belts.length; i++) {
            const rec = belts[i];
            const ex = rec.e[6];
            if (!ex || !ex.bl) continue;
            if (rec.x < bMinX || rec.x > bMaxX || rec.y < bMinY || rec.y > bMaxY) continue;
            if (
              drawBeltItems(
                ctx, rec.e, rec.proto,
                (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx,
                tilePx, iconByItemId, iconPages, tier.beltStepPairs, itemPicsByItemId
              )
            ) {
              missingIcon = true;
            }
          }
          const splitters = cell.splitters;
          for (let i = 0; i < splitters.length; i++) {
            const rec = splitters[i];
            const ex = rec.e[6];
            if (!ex || !ex.bl) continue;
            if (rec.x < spMinX || rec.x > spMaxX || rec.y < spMinY || rec.y > spMaxY) continue;
            if (
              drawBeltItems(
                ctx, rec.e, rec.proto,
                (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx,
                tilePx, iconByItemId, iconPages, tier.beltStepPairs, itemPicsByItemId
              )
            ) {
              missingIcon = true;
            }
          }
        }
      }

      // 4c. Underground belt hoods (_top) drawn over belt items
      for (let ci = 0; ci < haloCells.length; ci++) {
        const ugs = haloCells[ci].ugBelts;
        for (let i = 0; i < ugs.length; i++) {
          const rec = ugs[i];
          if (rec.x < bMinX || rec.x > bMaxX || rec.y < bMinY || rec.y > bMaxY) continue;
          const st = this._drawSprite(ctx, rec.spTop, rec.e, (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx, tilePx, entityPages, rec.hasGhostSprite);
          markSpriteMiss(st);
        }
      }

      // 4d. Dropped items on ground (`item-entity`)
      if (tilePx >= 8) {
        for (let ci = 0; ci < haloCells.length; ci++) {
          const items = haloCells[ci].items;
          for (let i = 0; i < items.length; i++) {
            const rec = items[i];
            if (rec.x < bMinX || rec.x > bMaxX || rec.y < bMinY || rec.y > bMaxY) continue;
            const ic = rec.itemIcon;
            if (!ic) continue;
            const page = iconPages[ic.p];
            if (!isPageReady(page)) {
              missingIcon = true;
              continue;
            }
            const sz = tilePx * 0.42;
            const lx = (rec.x - wx0) * tilePx;
            const ly = (rec.y - wy0) * tilePx;
            ctx.drawImage(page, ic.x, ic.y, ic.w, ic.h, lx - sz * 0.5, ly - sz * 0.5, sz, sz);
          }
        }
      }

      // 5. Flat floor entities (signals, gates, heat-pipes, solar-panels) — below shadows & rolling stock!
      const flMinX = wx0 - 4, flMaxX = wx1 + 4, flMinY = wy0 - 4, flMaxY = wy1 + 4;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const arr = haloCells[ci].floor;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          if (rec.x < flMinX || rec.x > flMaxX || rec.y < flMinY || rec.y > flMaxY) continue;
          const et = rec.proto.t;
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          const st = this._drawSprite(ctx, rec.sp, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
          markSpriteMiss(st);
          if (st === -1 || st > 0) {
            if (et === "heat-pipe") {
              this._withGhostFallback(ctx, rec.e, () => drawPipe(ctx, rec.e, rec.proto, lx, ly, tilePx, prototypes));
            } else if (et === "rail-signal" || et === "rail-chain-signal") {
              this._withGhostFallback(ctx, rec.e, () => drawRailSignal(ctx, rec.e, rec.proto, lx, ly, tilePx));
            } else {
              drawEntityFootprintLocal(ctx, rec.e, rec.proto, lx, ly, tilePx);
            }
          }
        }
      }

      // 6. Gather unified Y-sorted objects (buildings, pipes, splitters, walls, trains, rocks, cliffs, trees)
      const bldMinX = wx0 - bldHalo;
      const bldMaxX = wx1 + bldHalo;
      const bldMinY = wy0 - bldHalo;
      const bldMaxY = wy1 + bldHalo;
      sortBuf.length = 0;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const cell = haloCells[ci];
        const blds = cell.buildings;
        for (let i = 0; i < blds.length; i++) {
          const rec = blds[i];
          const rx = rec.drawX != null ? rec.drawX : rec.x;
          const ry = rec.drawY != null ? rec.drawY : rec.y;
          if (rx < bldMinX || rx > bldMaxX || ry < bldMinY || ry > bldMaxY) continue;
          sortBuf.push(rec);
        }
        const gnds = cell.ground;
        for (let i = 0; i < gnds.length; i++) {
          const rec = gnds[i];
          if (rec.x < bldMinX || rec.x > bldMaxX || rec.y < bldMinY || rec.y > bldMaxY) continue;
          sortBuf.push(rec);
        }
        const trees = cell.trees;
        for (let i = 0; i < trees.length; i++) {
          const tr = trees[i];
          if (tr.x < bldMinX || tr.x > bldMaxX || tr.y < bldMinY || tr.y > bldMaxY) continue;
          sortBuf.push(tr);
        }
      }
      if (sortBuf.length > 1) {
        sortBuf.sort(bySortY);
      }

      // 6b. Integration patches & train-stop rail overlays (concrete pads, drill bases, stop chevrons) — below shadows & objects!
      for (let i = 0; i < sortBuf.length; i++) {
        const rec = sortBuf[i];
        if (!rec.spIntegration) continue;
        const lx = ((rec.drawX != null ? rec.drawX : rec.x) - wx0) * tilePx;
        const ly = ((rec.drawY != null ? rec.drawY : rec.y) - wy0) * tilePx;
        const ist = this._drawSprite(ctx, rec.spIntegration, rec.e, lx, ly, tilePx, entityPages, false);
        markSpriteMiss(ist);
      }

      // 7. UNIFIED SHADOW PASS — stamp all shadows at 100% alpha into shadowBuf, composite ONCE at 50%!
      const shadowHolder = this._getShadowBuffer(tier.pxSize);
      const sctx = shadowHolder.ctx;
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.clearRect(0, 0, tier.pxSize, tier.pxSize);
      let anyShadow = false;
      const stampSh = (spSh, lx, ly) => {
        if (!spSh) return;
        const r = this._drawShadowSprite(sctx, spSh, lx, ly, tilePx, entityPages);
        if (r === -2) anyShadow = true;
        else if (r < -2) {
          anyShadow = true;
          missingEntityMask |= 1n << BigInt(-r - 3);
        } else if (r > 0) {
          missingEntityMask |= 1n << BigInt(r - 1);
        }
      };

      for (let ci = 0; ci < haloCells.length; ci++) {
        const cell = haloCells[ci];
        const ugs = cell.ugBelts;
        for (let i = 0; i < ugs.length; i++) {
          const rec = ugs[i];
          if (!rec.spTopShadow || rec.x < bMinX || rec.x > bMaxX || rec.y < bMinY || rec.y > bMaxY) continue;
          stampSh(rec.spTopShadow, (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx);
        }
        const fls = cell.floor;
        for (let i = 0; i < fls.length; i++) {
          const rec = fls[i];
          if (!rec.spShadow || rec.x < flMinX || rec.x > flMaxX || rec.y < flMinY || rec.y > flMaxY) continue;
          stampSh(rec.spShadow, (rec.x - wx0) * tilePx, (rec.y - wy0) * tilePx);
        }
        const resArr = cell.res;
        for (let i = 0; i < resArr.length; i++) {
          const rr = resArr[i];
          if (!rr.spShadow || rr.x < rMinX || rr.x > rMaxX || rr.y < rMinY || rr.y > rMaxY) continue;
          stampSh(rr.spShadow, (rr.wx - wx0) * tilePx, (rr.wy - wy0) * tilePx);
        }
      }

      for (let i = 0; i < sortBuf.length; i++) {
        const rec = sortBuf[i];
        const lx = ((rec.drawX != null ? rec.drawX : rec.x) - wx0) * tilePx;
        const ly = ((rec.drawY != null ? rec.drawY : rec.y) - wy0) * tilePx;
        if (rec.isTree) {
          if (rec.spShadow) stampSh(rec.spShadow, lx, ly);
          continue;
        }
        if (rec.fcBehind) {
          for (let fi = 0; fi < rec.fcBehind.length; fi++) {
            const fc = rec.fcBehind[fi];
            if (fc.spShadow) stampSh(fc.spShadow, lx + fc.dx * tilePx, ly + fc.dy * tilePx);
          }
        }
        const et = rec.proto.t;
        if (et === "splitter" || et === "lane-splitter") {
          if (rec.spTopShadow) stampSh(rec.spTopShadow, lx, ly);
        } else {
          if (rec.spShadow) stampSh(rec.spShadow, lx, ly);
          if (rec.spTopShadow) stampSh(rec.spTopShadow, lx, ly);
        }
        if (rec.fcFront) {
          for (let fi = 0; fi < rec.fcFront.length; fi++) {
            const fc = rec.fcFront[fi];
            if (fc.spShadow) stampSh(fc.spShadow, lx + fc.dx * tilePx, ly + fc.dy * tilePx);
          }
        }
        if (et === "inserter" && tilePx >= 8 && ((rec.e[5] || 0) & 2) === 0 && rec.spArmBaseShadow) {
          const ex = rec.e[6];
          const handSh = (ex && ex.hs) || !rec.spArmHandOpenShadow ? rec.spArmHandShadow : rec.spArmHandOpenShadow;
          if (handSh) {
            const am = drawInserterSpriteArm(
              sctx, rec.e, rec.spArmBaseShadow, handSh, wx0, wy0, tilePx, entityPages, true
            );
            if (am !== 0n) {
              missingEntityMask |= am;
              if (entityPages && entityPages.hasLod && entityPages.lodPages[rec.spArmBaseShadow.p] && entityPages.lodPages[handSh.p]) {
                anyShadow = true;
              }
            } else {
              anyShadow = true;
            }
          }
        }
      }

      // Elevated rail, elevated train, and flying robot ground shadows also merge into shadowBuf!
      const elMinX = wx0 - elevHalo;
      const elMaxX = wx1 + elevHalo;
      const elMinY = wy0 - elevHalo;
      const elMaxY = wy1 + elevHalo;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const arr = haloCells[ci].elevated;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          const rx = rec.drawX != null ? rec.drawX : rec.x;
          const ry = rec.drawY != null ? rec.drawY : rec.y;
          if (rx < elMinX || rx > elMaxX || ry < elMinY || ry > elMaxY) continue;
          const lx = (rx - wx0) * tilePx;
          const ly = (ry - wy0) * tilePx;
          if (rec.spBaseShadow) stampSh(rec.spBaseShadow, lx, ly);
          if (rec.spTopShadow) stampSh(rec.spTopShadow, lx, ly);
          if (rec.spShadow) stampSh(rec.spShadow, lx, ly);
        }
      }

      if (anyShadow) {
        ctx.save();
        ctx.globalAlpha = UNIFIED_SHADOW_ALPHA;
        ctx.drawImage(shadowHolder.canvas, 0, 0);
        ctx.restore();
      }

      // 7b. Object-layer decoratives (small bushes/rocks on `object` render_layer)
      missingEntityMask |= this._drawDecoratives(ctx, store, wx0, wy0, wx1, wy1, tilePx, store.decoByPalId, entityPages, 2);

      // 8. Unified Y-sorted Objects pass (buildings, pipes, splitters, walls, ground rolling stock, rocks, cliffs, trees)
      inserterBuf.length = 0;
      topBuf.length = 0;
      for (let i = 0; i < sortBuf.length; i++) {
        const rec = sortBuf[i];
        if (rec.isTree) {
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          const sp = rec.sp;
          let drewTree = false;
          if (sp) {
            const res = resolvePageSource(entityPages, sp.p, wantHd);
            if (res.missing) missingEntityMask |= 1n << BigInt(sp.p);
            if (res.page) {
              const sc = res.scale;
              ctx.drawImage(
                res.page, sp.x * sc, sp.y * sc, sp.w * sc, sp.h * sc,
                lx + sp.wx * tilePx, ly + sp.wy * tilePx, sp.ww * tilePx, sp.wh * tilePx
              );
              drewTree = true;
            }
          }
          if (rec.spMask && rec.tintRgba) {
            const lmst = this._drawTintedMask(
              ctx, rec.spMask, rec.spMaskKey, rec.tintRgba, rec.tintKey, lx, ly, tilePx, entityPages
            );
            markSpriteMiss(lmst);
            if (lmst === 0 || lmst < -1) drewTree = true;
          }
          if (!drewTree && !sp) {
            ctx.fillStyle = "rgba(38, 92, 44, 0.65)";
            ctx.beginPath();
            ctx.arc(lx, ly, Math.max(1.5, tilePx * 0.45), 0, Math.PI * 2);
            ctx.fill();
          }
          continue;
        }

        const proto = rec.proto;
        const et = proto.t;
        const ex = rec.e[6];
        const isGhost = ((rec.e[5] || 0) & 2) !== 0;
        const lx = ((rec.drawX != null ? rec.drawX : rec.x) - wx0) * tilePx;
        const ly = ((rec.drawY != null ? rec.drawY : rec.y) - wy0) * tilePx;

        // 8a. Fluid pipe_picture / pipe_covers behind building (secondary_draw_order < 0)
        if (rec.fcBehind) {
          for (let fi = 0; fi < rec.fcBehind.length; fi++) {
            const fc = rec.fcBehind[fi];
            if (!fc.sp) continue;
            const fst = this._drawSprite(
              ctx, fc.sp, rec.e, lx + fc.dx * tilePx, ly + fc.dy * tilePx, tilePx, entityPages, fc.hasGhostSprite
            );
            markSpriteMiss(fst);
          }
        }

        // 8b. Windowed straight pipes & storage tanks draw window interior + tinted fluid fill behind the casing cutout
        if (!isGhost && (et === "pipe" || et === "infinity-pipe") && ex && ex.pw) {
          if (rec.spWinBg) {
            const bgSt = this._drawSprite(ctx, rec.spWinBg, rec.e, lx, ly, tilePx, entityPages, false);
            markSpriteMiss(bgSt);
          }
          if (ex.fl) {
            const wb = rec.e[4] === 5 ? proto.v_wb : proto.h_wb;
            const fst = this._drawFluidWindowFill(ctx, wb, ex.fl, ex.fl_f, lx, ly, tilePx, prototypes, rec.spGasFlow, entityPages);
            markSpriteMiss(fst);
          }
        } else if (!isGhost && et === "storage-tank") {
          const wb = proto.wb;
          if (rec.spWinBg) {
            const wcx = wb ? lx + (wb[0] + wb[2]) * 0.5 * tilePx : lx;
            const wcy = wb ? ly + (wb[1] + wb[3]) * 0.5 * tilePx : ly;
            const bgSt = this._drawSprite(ctx, rec.spWinBg, rec.e, wcx, wcy, tilePx, entityPages, false);
            markSpriteMiss(bgSt);
          }
          if (wb && ex && ex.fl) {
            const fst = this._drawFluidWindowFill(ctx, wb, ex.fl, ex.fl_f, lx, ly, tilePx, prototypes, rec.spGasFlow, entityPages);
            markSpriteMiss(fst);
          }
        }

        const sprite = (et === "splitter" || et === "lane-splitter") ? rec.spTop : rec.sp;
        const st = this._drawSprite(ctx, sprite, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
        markSpriteMiss(st);
        const drewMain = st === 0 || st < -1;
        if (!drewMain) {
          if (et === "pipe" || et === "pipe-to-ground" || et === "infinity-pipe" || et === "heat-pipe") {
            this._withGhostFallback(ctx, rec.e, () => drawPipe(ctx, rec.e, proto, lx, ly, tilePx, prototypes));
          } else if (et === "wall") {
            this._withGhostFallback(ctx, rec.e, () => drawWall(ctx, rec.e, lx, ly, tilePx));
            continue;
          } else {
            drawEntityFootprintLocal(ctx, rec.e, proto, lx, ly, tilePx);
          }
        }
        if (!isGhost && rec.spMask && rec.tintRgba) {
          if (drewMain) {
            const mst = this._drawTintedMask(
              ctx, rec.spMask, rec.spMaskKey, rec.tintRgba, rec.tintKey, lx, ly, tilePx, entityPages
            );
            markSpriteMiss(mst);
          } else {
            const mres = resolvePageSource(entityPages, rec.spMask.p, wantHd);
            if (mres.missing) missingEntityMask |= 1n << BigInt(rec.spMask.p);
          }
        }

        // 8c. Open cargo-wagon doors, combinator screen operator glyphs, & front fluid pipe_covers
        if (!isGhost && rec.spDoor) {
          const dst = this._drawSprite(ctx, rec.spDoor, rec.e, lx, ly, tilePx, entityPages, false);
          markSpriteMiss(dst);
          if ((dst === 0 || dst < -1) && rec.spDoorMask && rec.tintRgba) {
            const dmst = this._drawTintedMask(
              ctx, rec.spDoorMask, rec.spDoorMaskKey, rec.tintRgba, rec.tintKey, lx, ly, tilePx, entityPages
            );
            markSpriteMiss(dmst);
          }
        }
        if (!isGhost && rec.spCombSym && tilePx >= 12) {
          const cst = this._drawSprite(ctx, rec.spCombSym, rec.e, lx, ly, tilePx, entityPages, false);
          markSpriteMiss(cst);
        }
        if (rec.fcFront) {
          for (let fi = 0; fi < rec.fcFront.length; fi++) {
            const fc = rec.fcFront[fi];
            if (!fc.sp) continue;
            const fst = this._drawSprite(
              ctx, fc.sp, rec.e, lx + fc.dx * tilePx, ly + fc.dy * tilePx, tilePx, entityPages, fc.hasGhostSprite
            );
            markSpriteMiss(fst);
          }
        }

        if (et === "inserter" && tilePx >= 8) {
          inserterBuf.push(rec);
        } else if (et === "train-stop" && rec.spTop) {
          topBuf.push(rec);
        }
      }

      // 9. Higher-object-under: Inserter arms drawn over Y-sorted objects (visible down to tilePx >= 8)
      for (let i = 0; i < inserterBuf.length; i++) {
        const rec = inserterBuf[i];
        const ex = rec.e[6];
        const handSp = (ex && ex.hs) || !rec.spArmHandOpen ? rec.spArmHand : rec.spArmHandOpen;
        if (((rec.e[5] || 0) & 2) !== 0 && !rec.hasGhostSprite) {
          ctx.save();
          ctx.globalAlpha = 0.58;
          missingEntityMask |= drawInserterSpriteArm(
            ctx, rec.e, rec.spArmBase, handSp, wx0, wy0, tilePx, entityPages, false, rec.heldIcon, iconPages
          );
          ctx.restore();
        } else {
          missingEntityMask |= drawInserterSpriteArm(
            ctx, rec.e, rec.spArmBase, handSp, wx0, wy0, tilePx, entityPages, false, rec.heldIcon, iconPages
          );
        }
      }

      // 10. Higher-object-above: Train-stop top gantry arches (trains pass cleanly underneath!)
      for (let i = 0; i < topBuf.length; i++) {
        const rec = topBuf[i];
        const isGhost = ((rec.e[5] || 0) & 2) !== 0;
        const lx = (rec.x - wx0) * tilePx;
        const ly = (rec.y - wy0) * tilePx;
        const tst = this._drawSprite(ctx, rec.spTop, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
        markSpriteMiss(tst);
        if (!isGhost && rec.spTopMask && rec.tintRgba) {
          if (tst === 0 || tst < -1) {
            const mst = this._drawTintedMask(
              ctx, rec.spTopMask, rec.spTopMaskKey, rec.tintRgba, rec.tintKey, lx, ly, tilePx, entityPages
            );
            markSpriteMiss(mst);
          } else {
            const mres = resolvePageSource(entityPages, rec.spTopMask.p, wantHd);
            if (mres.missing) missingEntityMask |= 1n << BigInt(rec.spTopMask.p);
          }
        }
      }
    }

    return {
      holder,
      canvas: holder.canvas,
      pxSize: tier.pxSize,
      bytes: tier.bytes,
      tx,
      ty,
      wx0,
      wy0,
      missingEntityMask,
      missingHdMask: wantHd ? missingEntityMask : 0n,
      missingLodMask: wantHd ? 0n : missingEntityMask,
      missingIcon,
    };
  }

  /**
   * Worker-mode chunk bake: renders ground chunk + sparse optional elevated chunk onto reused
   * OffscreenCanvases and detaches zero-copy ImageBitmaps via `transferToImageBitmap()`.
   */
  bakeChunkOffscreen(tx, ty, tier, store, surface, prototypes, entityPages, iconPages) {
    const groundHolder = this._getWorkerBakeBuf(tier.pxSize);
    const baked = this._bakeChunk(tx, ty, tier, store, surface, prototypes, entityPages, iconPages, groundHolder);
    if (!baked) {
      return {
        empty: true,
        bitmap: null,
        elevBitmap: null,
        missingHdMask: 0n,
        missingLodMask: 0n,
        missingIcon: false,
      };
    }

    const bitmap = groundHolder.canvas.transferToImageBitmap();
    let elevBitmap = null;
    let extraMiss = 0n;
    let missingIcon = baked.missingIcon;

    const haloCells = this._haloCells;
    if (haloCells.length > 0) {
      const ct = tier.chunkTiles;
      const tilePx = tier.tilePx;
      const wx0 = tx * ct;
      const wy0 = ty * ct;
      const wx1 = wx0 + ct;
      const wy1 = wy0 + ct;
      const elevHalo = Math.max(16, store.maxBldHalo || ELEVATED_HALO_TILES);
      const eMinX = wx0 - elevHalo;
      const eMaxX = wx1 + elevHalo;
      const eMinY = wy0 - elevHalo;
      const eMaxY = wy1 + elevHalo;

      const elevBuf = this._elevBuf;
      elevBuf.length = 0;
      for (let ci = 0; ci < haloCells.length; ci++) {
        const arr = haloCells[ci].elevated;
        if (!arr || arr.length === 0) continue;
        for (let i = 0; i < arr.length; i++) {
          const rec = arr[i];
          const rx = rec.drawX != null ? rec.drawX : rec.x;
          const ry = rec.drawY != null ? rec.drawY : rec.y;
          if (rx < eMinX || rx > eMaxX || ry < eMinY || ry > eMaxY) continue;
          elevBuf.push(rec);
        }
      }

      if (elevBuf.length > 0) {
        if (elevBuf.length > 1) elevBuf.sort(bySortY);
        const elevHolder = this._getWorkerElevBuf(tier.pxSize);
        const ectx = elevHolder.ctx;
        ectx.setTransform(1, 0, 0, 1, 0, 0);
        ectx.imageSmoothingEnabled = true;
        ectx.imageSmoothingQuality = tilePx <= 16 ? "medium" : (tilePx <= 32 ? "high" : "low");
        ectx.clearRect(0, 0, tier.pxSize, tier.pxSize);

        const markMiss = (st) => {
          if (st > 0) extraMiss |= 1n << BigInt(st - 1);
          else if (st < -1) extraMiss |= 1n << BigInt(-st - 2);
        };

        // Pass 1: Elevated rail / ramp base decks
        for (let i = 0; i < elevBuf.length; i++) {
          const rec = elevBuf[i];
          const et = rec.proto.t;
          if (!et.startsWith("elevated-") && et !== "rail-ramp") continue;
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          const st = this._drawSprite(ectx, rec.spBase, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
          markMiss(st);
          if (st === -1 || st > 0) {
            this._withGhostFallback(ectx, rec.e, () => drawRail(ectx, rec.e, rec.proto, lx, ly, tilePx));
          }
        }
        // Pass 2: Elevated rail / ramp top steel rails
        for (let i = 0; i < elevBuf.length; i++) {
          const rec = elevBuf[i];
          const et = rec.proto.t;
          if (!et.startsWith("elevated-") && et !== "rail-ramp") continue;
          const lx = (rec.x - wx0) * tilePx;
          const ly = (rec.y - wy0) * tilePx;
          const st = this._drawSprite(ectx, rec.spTop, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
          markMiss(st);
        }
        // Pass 3: Elevated / sloped rolling stock, elevated signals, and flying robots
        for (let i = 0; i < elevBuf.length; i++) {
          const rec = elevBuf[i];
          const et = rec.proto.t;
          if (et.startsWith("elevated-") || et === "rail-ramp") continue;
          const isGhost = ((rec.e[5] || 0) & 2) !== 0;
          const lx = ((rec.drawX != null ? rec.drawX : rec.x) - wx0) * tilePx;
          const ly = ((rec.drawY != null ? rec.drawY : rec.y) - wy0) * tilePx;
          if (rec.cargoIcon && tilePx >= 8) {
            const icPage = iconPages ? iconPages[rec.cargoIcon.p] : null;
            if (!isPageReady(icPage)) {
              missingIcon = true;
            } else {
              drawAtlasIconEntry(ectx, rec.cargoIcon, iconPages, lx, ly + tilePx * 0.25, tilePx * 0.46);
            }
          }
          const st = this._drawSprite(ectx, rec.sp, rec.e, lx, ly, tilePx, entityPages, rec.hasGhostSprite);
          markMiss(st);
          const drewMain = st === 0 || st < -1;
          if (!isGhost && drewMain && rec.spMask && rec.tintRgba) {
            const mst = this._drawTintedMask(
              ectx, rec.spMask, rec.spMaskKey, rec.tintRgba, rec.tintKey, lx, ly, tilePx, entityPages
            );
            markMiss(mst);
          }
          if (!isGhost && drewMain && rec.spDoor) {
            const dst = this._drawSprite(ectx, rec.spDoor, rec.e, lx, ly, tilePx, entityPages, false);
            markMiss(dst);
            if ((dst === 0 || dst < -1) && rec.spDoorMask && rec.tintRgba) {
              const dmst = this._drawTintedMask(
                ectx, rec.spDoorMask, rec.spDoorMaskKey, rec.tintRgba, rec.tintKey, lx, ly, tilePx, entityPages
              );
              markMiss(dmst);
            }
          }
        }
        elevBitmap = elevHolder.canvas.transferToImageBitmap();
      }
    }

    const wantHd = tier.tilePx >= 32;
    return {
      empty: false,
      bitmap,
      elevBitmap,
      missingHdMask: wantHd ? (baked.missingHdMask | extraMiss) : 0n,
      missingLodMask: wantHd ? 0n : (baked.missingLodMask | extraMiss),
      missingIcon,
    };
  }

  /**
   * Draw best available already-cached quadtree fallback for chunk `(tx, ty)` of `tier`.
   * Returns `true` if the chunk's entire screen rect was covered by cached fallback tiles.
   */
  _drawFallback(ctx, tx, ty, tier, sx0, sy0, sw, sh, dpr) {
    const ct = tier.chunkTiles;
    const wx0 = tx * ct;
    const wy0 = ty * ct;

    // 1. Check immediate finer tier (id + 1) when zooming out — crispest preview if all children cached
    if (tier.id + 1 < TIERS.length) {
      const childTier = TIERS[tier.id + 1];
      const childCache = this._caches[childTier.id];
      if (childCache.size > 0) {
        const ratio = ct / childTier.chunkTiles; // 1 or 2
        const baseCtx = Math.floor(wx0 / childTier.chunkTiles);
        const baseCty = Math.floor(wy0 / childTier.chunkTiles);
        let allHit = true;
        for (let dy = 0; dy < ratio && allHit; dy++) {
          for (let dx = 0; dx < ratio; dx++) {
            const cEntry = childCache.get(chunkKey(baseCtx + dx, baseCty + dy));
            if (!cEntry || !cEntry.canvas) {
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
              ctx.drawImage(cEntry.canvas, cx0, cy0, cx1 - cx0, cy1 - cy0);
            }
          }
          return true;
        }
      }
    }

    // 2. Check coarser tiers (id - 1 down to 0) — single cropped quadrant blit gives 100% coverage!
    for (let pid = tier.id - 1; pid >= 0; pid--) {
      const parentTier = TIERS[pid];
      const parentCache = this._caches[pid];
      if (parentCache.size === 0) continue;
      const pct = parentTier.chunkTiles;
      const ptx = Math.floor(wx0 / pct);
      const pty = Math.floor(wy0 / pct);
      const pEntry = parentCache.get(chunkKey(ptx, pty));
      if (pEntry && pEntry.canvas) {
        const subX = (wx0 - ptx * pct) * parentTier.tilePx;
        const subY = (wy0 - pty * pct) * parentTier.tilePx;
        const subSz = ct * parentTier.tilePx;
        ctx.drawImage(pEntry.canvas, subX, subY, subSz, subSz, sx0, sy0, sw, sh);
        return true;
      }
    }

    // 3. Partial fallback: draw any cached children from immediate finer tier (over overview.webp)
    if (tier.id + 1 < TIERS.length) {
      const childTier = TIERS[tier.id + 1];
      const childCache = this._caches[childTier.id];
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
            if (cEntry && cEntry.canvas) {
              ctx.drawImage(cEntry.canvas, cx0, cy0, cx1 - cx0, cy1 - cy0);
            }
          }
        }
      }
    }

    return false;
  }

  _enforceBudget(activeTierId, activeCap) {
    // 1. Enforce active tier's own dynamic cap (guaranteed >= 2.2x visible count)
    const activeCache = this._caches[activeTierId];
    while (activeCache.size > activeCap) {
      const oldestKey = activeCache.keys().next().value;
      this._deleteEntry(activeTierId, oldestKey);
    }

    // 2. If total VRAM exceeds soft budget, evict oldest entries from inactive tiers furthest from activeTierId
    if (this._totalBytes <= GLOBAL_VRAM_BUDGET_BYTES) return;
    const order = [];
    for (let ti = 0; ti < TIERS.length; ti++) {
      if (ti !== activeTierId) order.push(ti);
    }
    order.sort((a, b) => Math.abs(b - activeTierId) - Math.abs(a - activeTierId));

    for (let oi = 0; oi < order.length && this._totalBytes > GLOBAL_VRAM_BUDGET_BYTES; oi++) {
      const ti = order[oi];
      const cache = this._caches[ti];
      while (cache.size > 0 && this._totalBytes > GLOBAL_VRAM_BUDGET_BYTES) {
        const oldestKey = cache.keys().next().value;
        this._deleteEntry(ti, oldestKey);
      }
    }
  }

  /**
   * Fast O(1) check whether a missing tile `(tx, ty)` has a complete quadtree fallback.
   */
  _hasCompleteFallback(tx, ty, tier) {
    const ct = tier.chunkTiles;
    const wx0 = tx * ct;
    const wy0 = ty * ct;

    if (tier.id + 1 < TIERS.length) {
      const childTier = TIERS[tier.id + 1];
      const childCache = this._caches[childTier.id];
      if (childCache.size > 0) {
        const ratio = ct / childTier.chunkTiles;
        const baseCtx = Math.floor(wx0 / childTier.chunkTiles);
        const baseCty = Math.floor(wy0 / childTier.chunkTiles);
        let allHit = true;
        for (let dy = 0; dy < ratio && allHit; dy++) {
          for (let dx = 0; dx < ratio; dx++) {
            const cEntry = childCache.get(chunkKey(baseCtx + dx, baseCty + dy));
            if (!cEntry || !cEntry.canvas) {
              allHit = false;
              break;
            }
          }
        }
        if (allHit) return true;
      }
    }

    for (let pid = tier.id - 1; pid >= 0; pid--) {
      const parentCache = this._caches[pid];
      if (parentCache.size === 0) continue;
      const pct = TIERS[pid].chunkTiles;
      const pEntry = parentCache.get(chunkKey(Math.floor(wx0 / pct), Math.floor(wy0 / pct)));
      if (pEntry && pEntry.canvas) return true;
    }

    return false;
  }

  /**
   * Render visible static world chunks into `ctx` within a per-frame bake time budget.
   * Calls `drawOverviewBackdrop()` before Pass C only if at least one in-bounds visible chunk
   * lacks both a target-tier entry and a complete quadtree fallback.
   */
  render(
    ctx,
    store,
    surface,
    prototypes,
    entityPages,
    iconPages,
    minX,
    minY,
    maxX,
    maxY,
    camX,
    camY,
    width,
    height,
    ppt,
    dpr,
    isInteracting,
    drawOverviewBackdrop,
    hasOverview = false
  ) {
    // Smart Retina DPR tiering: stay at 1.0x during active pan/zoom and cap settled tier DPR at 1.5x
    const effectivePpt = ppt * (isInteracting ? 1.0 : Math.min(1.5, dpr));
    const tier = this._pickTier(effectivePpt);
    const cache = this._caches[tier.id];
    const ct = tier.chunkTiles;

    const tx0 = Math.floor(minX / ct);
    const tx1 = Math.floor(maxX / ct);
    const ty0 = Math.floor(minY / ct);
    const ty1 = Math.floor(maxY / ct);
    const visibleCount = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
    const activeCap = Math.max(tier.minCap, Math.ceil(visibleCount * 2.2));
    const screenSize = ct * ppt;
    const halfW = width * 0.5;
    const halfH = height * 0.5;

    const wMinX = surface.world_min[0];
    const wMinY = surface.world_min[1];
    const wMaxX = surface.world_max[0];
    const wMaxY = surface.world_max[1];

    const missingList = this._missingList;
    const visibleTiles = this._visibleTiles;
    missingList.length = 0;
    visibleTiles.length = 0;

    let hits = 0;
    let misses = 0;
    let needOverview = false;
    const subN = ct > 32 ? (ct >> 5) : 1;

    // Pass A: Inspect visible chunks, touch LRU on hits, queue misses with distance from camera center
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
          hasGrid = Boolean(store.getChunkGrid(parentCx, parentCy));
        } else {
          for (let gsy = 0; gsy < subN && !hasGrid; gsy++) {
            for (let gsx = 0; gsx < subN; gsx++) {
              if (store.getChunkGrid(parentCx + gsx, parentCy + gsy)) {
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
          visibleTiles.push({ tx, ty, key, sx0, sy0, sw, sh, entry });
        } else {
          misses++;
          const cxCenter = wx0 + ct * 0.5 - camX;
          const slot = { tx, ty, key, sx0, sy0, sw, sh, entry: undefined, dist2: cxCenter * cxCenter + cyCenter * cyCenter };
          missingList.push(slot);
          visibleTiles.push(slot);
        }
      }
    }

    // Pass B: Interaction-first, time-budgeted center-out progressive baking
    let builtNow = 0;
    if (missingList.length > 0) {
      if (missingList.length > 1) {
        missingList.sort((a, b) => a.dist2 - b.dist2);
      }
      if (isInteracting) {
        // Never stall active drag/wheel/pinch when quadtree fallback or overview.webp covers the tile;
        // bake at most 1 fast tile only if genuinely uncovered and within a strict 4 ms budget.
        if (!hasOverview) {
          const tStart = performance.now();
          for (let i = 0; i < missingList.length; i++) {
            const slot = missingList[i];
            if (this._hasCompleteFallback(slot.tx, slot.ty, tier)) continue;
            if (performance.now() - tStart >= 4.0) break;
            const baked = this._bakeChunk(slot.tx, slot.ty, tier, store, surface, prototypes, entityPages, iconPages);
            cache.set(slot.key, baked);
            if (baked) this._totalBytes += baked.bytes;
            slot.entry = baked;
            builtNow++;
            break;
          }
        }
      } else {
        const budgetMs = 8.5;
        const tStart = performance.now();
        for (let i = 0; i < missingList.length; i++) {
          if (i > 0 && performance.now() - tStart >= budgetMs) {
            break;
          }
          const slot = missingList[i];
          const baked = this._bakeChunk(slot.tx, slot.ty, tier, store, surface, prototypes, entityPages, iconPages);
          cache.set(slot.key, baked);
          if (baked) {
            this._totalBytes += baked.bytes;
          }
          slot.entry = baked;
          builtNow++;
        }
      }
    }

    // Only draw cropped overview.webp backdrop if any visible chunk is unloaded or lacks a complete quadtree fallback
    if (!needOverview && builtNow < missingList.length) {
      for (let i = 0; i < missingList.length; i++) {
        const slot = missingList[i];
        if (slot.entry !== undefined) continue;
        if (!this._hasCompleteFallback(slot.tx, slot.ty, tier)) {
          needOverview = true;
          break;
        }
      }
    }
    if (needOverview && drawOverviewBackdrop) {
      drawOverviewBackdrop();
    }

    // Pass C: Blit all visible chunks aligned to exact physical device-pixel grid edges (zero subpixel seams!)
    for (let i = 0; i < visibleTiles.length; i++) {
      const slot = visibleTiles[i];
      const entry = slot.entry;
      if (entry !== undefined) {
        if (entry && entry.canvas) {
          ctx.drawImage(entry.canvas, slot.sx0, slot.sy0, slot.sw, slot.sh);
        }
      } else {
        this._drawFallback(ctx, slot.tx, slot.ty, tier, slot.sx0, slot.sy0, slot.sw, slot.sh, dpr);
      }
    }

    this._enforceBudget(tier.id, activeCap);

    return {
      pending: missingList.length - builtNow,
      fullyCovered: !needOverview,
      tierId: tier.id,
      visibleCount,
      hits,
      misses,
      builtNow,
      vramBytes: this._totalBytes,
    };
  }
}
