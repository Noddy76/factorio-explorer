/**
 * Dedicated Single-Instance OffscreenCanvas Bake & Region-Parse Web Worker.
 *
 * Architecture guarantees:
 *  - Single worker instance owns the ONLY decoded copy of entity LOD & HD atlas pages
 *    (AtlasPageManager), eliminating atlas VRAM duplication on the main thread.
 *  - Fetches, parses, and indexes 256x256 region JSONs off-thread and sends a compact
 *    main-thread summary (hit-test, Alt-mode overlays, wires) without tiles/trees/decos.
 *  - Bakes static ground chunks + sparse elevated chunks onto reused OffscreenCanvases
 *    and transfers zero-copy ImageBitmaps back to the main thread.
 *  - Preempts stale bake queues on every SYNC_VIEWPORT / CLEAR_CACHE / SET_SURFACE message.
 */

import {
  AtlasPageManager,
  ELEVATED_HALO_TILES,
  TIERS,
  WorldChunkCache,
} from "./chunk_cache.js";
import { SpatialStore, chunkKey } from "./spatial.js";

let manifest = null;
let prototypes = null;
let atlas = null;
let surface = null;
let surfaceIdx = -1;

let store = null;
let pageManager = null;
let chunkCache = null;

let iconPages = [];
let expectedIconCount = 0;
let loadedIconCount = 0;

const chunkMeta = TIERS.map(() => new Map()); // key -> { tx, ty, missingHdMask, missingLodMask, missingIcon }
let cacheEpoch = 0;
let jobEpoch = 0;
let activeTierId = -1;
let pendingQueue = []; // { tx, ty, key, tierId }
const pendingKeys = new Set();
let pumpScheduled = false;
let baking = false;
let loadingRegionCount = 0;

// Zero-delay event-loop yield (avoids Chrome's >= 4 ms setTimeout nesting clamp)
const yieldChannel = typeof MessageChannel !== "undefined" ? new MessageChannel() : null;
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    if (!pumpScheduled) return;
    pumpScheduled = false;
    pumpBakeQueue();
  };
}
let yieldFallbackTimer = 0;

function computeWorkerAtlasBytes() {
  let bytes = pageManager ? pageManager.getVramBytes() : 0;
  for (let i = 0; i < iconPages.length; i++) {
    const p = iconPages[i];
    if (p) bytes += (p.width || 0) * (p.height || 0) * 4;
  }
  if (chunkCache) {
    bytes += chunkCache._maskTintBytes || 0;
    if (chunkCache._pageMip2) {
      for (const m of chunkCache._pageMip2.values()) {
        if (m && m.width && m.height) bytes += m.width * m.height * 4;
      }
    }
  }
  return bytes;
}

function postStatus() {
  self.postMessage({
    type: "STATUS",
    surfaceIdx,
    cacheEpoch,
    lastAckJobEpoch: jobEpoch,
    atlasIdle: pageManager ? pageManager.isIdle() : true,
    pendingJobs: pendingQueue.length,
    baking,
    loadingRegions: loadingRegionCount,
    loadedRegions: store ? store.regions.size : 0,
    iconsReady: loadedIconCount >= expectedIconCount,
    hdPagesLoaded: pageManager ? pageManager._hdLoadedCount : 0,
    lodPagesLoaded: pageManager ? pageManager._lodLoadedCount : 0,
    workerAtlasBytes: computeWorkerAtlasBytes(),
    tintMisses: chunkCache ? chunkCache._tintCacheMisses : 0,
  });
}

function enqueueChunk(tierId, tx, ty, key) {
  const dedupe = `${tierId}:${key}`;
  if (pendingKeys.has(dedupe)) return;
  pendingKeys.add(dedupe);
  pendingQueue.push({ tierId, tx, ty, key });
}

function handleAtlasPagesReady(hdMask, lodMask) {
  if (!chunkCache) return;
  chunkCache.invalidateAtlasPages(hdMask, lodMask, false);
  const lodOrHd = lodMask | hdMask;
  const invalidatedByTier = [];
  let anyInvalidated = false;

  for (let ti = 0; ti < TIERS.length; ti++) {
    const metaMap = chunkMeta[ti];
    if (metaMap.size === 0) continue;
    const keys = [];
    for (const [key, meta] of metaMap) {
      if ((meta.missingHdMask & hdMask) !== 0n || (meta.missingLodMask & lodOrHd) !== 0n) {
        metaMap.delete(key);
        keys.push(key);
      }
    }
    if (keys.length > 0) {
      anyInvalidated = true;
      invalidatedByTier.push([ti, keys]);
    }
  }

  if (anyInvalidated) {
    self.postMessage({
      type: "INVALIDATE_CHUNKS",
      surfaceIdx,
      cacheEpoch,
      invalidatedByTier,
    });
  }
  postStatus();
}

function handleIconReady(idx, bmp) {
  if (iconPages[idx] && typeof iconPages[idx].close === "function") {
    iconPages[idx].close();
  }
  if (!iconPages[idx]) loadedIconCount++;
  iconPages[idx] = bmp;

  const invalidatedByTier = [];
  let anyInvalidated = false;
  for (let ti = 0; ti < TIERS.length; ti++) {
    const metaMap = chunkMeta[ti];
    if (metaMap.size === 0) continue;
    const keys = [];
    for (const [key, meta] of metaMap) {
      if (meta.missingIcon) {
        metaMap.delete(key);
        keys.push(key);
      }
    }
    if (keys.length > 0) {
      anyInvalidated = true;
      invalidatedByTier.push([ti, keys]);
    }
  }

  if (anyInvalidated) {
    self.postMessage({
      type: "INVALIDATE_CHUNKS",
      surfaceIdx,
      cacheEpoch,
      invalidatedByTier,
    });
  }
  postStatus();
}

function invalidateRegionBorderMeta(rx, ry) {
  const rSize = store ? store.regionSize : 256;
  const wx0 = rx * rSize;
  const wy0 = ry * rSize;
  const wx1 = wx0 + rSize;
  const wy1 = wy0 + rSize;
  const invalidatedByTier = [];
  let anyInvalidated = false;

  for (let ti = 0; ti < TIERS.length; ti++) {
    const metaMap = chunkMeta[ti];
    if (metaMap.size === 0) continue;
    const ct = TIERS[ti].chunkTiles;
    const haloChunks = Math.ceil(ELEVATED_HALO_TILES / ct);
    const tx0 = Math.floor(wx0 / ct);
    const ty0 = Math.floor(wy0 / ct);
    const tx1 = Math.floor((wx1 - 1) / ct);
    const ty1 = Math.floor((wy1 - 1) / ct);

    const keys = [];
    const drop = (k) => {
      if (metaMap.delete(k)) keys.push(k);
    };
    for (let tx = tx0 - haloChunks; tx <= tx1 + haloChunks; tx++) {
      for (let b = -haloChunks; b <= haloChunks; b++) {
        drop(chunkKey(tx, ty0 + b));
        drop(chunkKey(tx, ty1 + b));
      }
    }
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let b = -haloChunks; b <= haloChunks; b++) {
        drop(chunkKey(tx0 + b, ty));
        drop(chunkKey(tx1 + b, ty));
      }
    }
    if (keys.length > 0) {
      anyInvalidated = true;
      invalidatedByTier.push([ti, keys]);
    }
  }

  if (anyInvalidated) {
    self.postMessage({
      type: "INVALIDATE_CHUNKS",
      surfaceIdx,
      cacheEpoch,
      invalidatedByTier,
    });
  }
}

function hasAnyChunkGrid(tx, ty, ct) {
  const wx0 = tx * ct;
  const wy0 = ty * ct;
  const parentCx = wx0 >> 5;
  const parentCy = wy0 >> 5;
  if (ct <= 32) {
    return Boolean(store.getChunkGrid(parentCx, parentCy));
  }
  const subN = ct >> 5;
  for (let gsy = 0; gsy < subN; gsy++) {
    for (let gsx = 0; gsx < subN; gsx++) {
      if (store.getChunkGrid(parentCx + gsx, parentCy + gsy)) return true;
    }
  }
  return false;
}

function schedulePump() {
  if (pumpScheduled) return;
  pumpScheduled = true;
  if (yieldChannel) {
    yieldChannel.port2.postMessage(null);
  } else {
    yieldFallbackTimer = setTimeout(() => {
      yieldFallbackTimer = 0;
      if (!pumpScheduled) return;
      pumpScheduled = false;
      pumpBakeQueue();
    }, 0);
  }
}

function cancelPump() {
  pumpScheduled = false;
  if (yieldFallbackTimer) {
    clearTimeout(yieldFallbackTimer);
    yieldFallbackTimer = 0;
  }
}

function pumpBakeQueue() {
  if (!store || !surface || !chunkCache || pendingQueue.length === 0) {
    baking = false;
    postStatus();
    return;
  }

  baking = true;
  const tStart = performance.now();
  const sliceMs = 14.0;
  const batch = [];
  const transfers = [];

  while (pendingQueue.length > 0) {
    if (batch.length > 0 && performance.now() - tStart >= sliceMs) {
      break;
    }
    const job = pendingQueue.shift();
    pendingKeys.delete(`${job.tierId}:${job.key}`);
    const tier = TIERS[job.tierId];
    if (!tier || !hasAnyChunkGrid(job.tx, job.ty, tier.chunkTiles)) {
      batch.push({
        tierId: job.tierId,
        tx: job.tx,
        ty: job.ty,
        key: job.key,
        bitmap: null,
        elevBitmap: null,
        isEmpty: true,
        hasPendingAtlas: false,
      });
      continue;
    }

    const res = chunkCache.bakeChunkOffscreen(
      job.tx,
      job.ty,
      tier,
      store,
      surface,
      prototypes,
      pageManager,
      iconPages
    );

    chunkMeta[job.tierId].set(job.key, {
      tx: job.tx,
      ty: job.ty,
      missingHdMask: res.missingHdMask,
      missingLodMask: res.missingLodMask,
      missingIcon: res.missingIcon,
    });

    const hasPendingAtlas =
      res.missingHdMask !== 0n || res.missingLodMask !== 0n || res.missingIcon;
    if (res.bitmap) transfers.push(res.bitmap);
    if (res.elevBitmap) transfers.push(res.elevBitmap);

    batch.push({
      tierId: job.tierId,
      tx: job.tx,
      ty: job.ty,
      key: job.key,
      bitmap: res.bitmap,
      elevBitmap: res.elevBitmap,
      isEmpty: res.empty,
      hasPendingAtlas,
    });
  }

  if (batch.length > 0) {
    self.postMessage(
      {
        type: "CHUNKS_READY",
        surfaceIdx,
        cacheEpoch,
        chunks: batch,
      },
      transfers
    );
  }

  if (pendingQueue.length > 0) {
    schedulePump();
  } else {
    baking = false;
  }
  postStatus();
}

function sendCompactRegion(reqSurfaceIdx, rx, ry, prepared) {
  if (!prepared || !prepared.compact) {
    self.postMessage({ type: "REGION_READY", surfaceIdx: reqSurfaceIdx, rx, ry, compact: null });
    return;
  }
  const src = prepared.compact;
  const coordsCopy = src.chunkCoords ? new Int32Array(src.chunkCoords) : null;
  const compact = {
    rx: src.rx,
    ry: src.ry,
    chunkCoords: coordsCopy,
    ents: src.ents,
    altEntries: src.altEntries,
    res: src.res,
    rawWires: src.rawWires,
  };
  const transfers = coordsCopy ? [coordsCopy.buffer] : [];
  self.postMessage(
    { type: "REGION_READY", surfaceIdx: reqSurfaceIdx, rx, ry, compact },
    transfers
  );
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case "INIT": {
      manifest = msg.manifest;
      prototypes = msg.prototypes;
      atlas = msg.atlas;

      store = new SpatialStore(manifest, prototypes, atlas);
      store.collectCompact = true;
      chunkCache = new WorldChunkCache(atlas);
      pageManager = new AtlasPageManager(atlas, handleAtlasPagesReady, { evictGraceFrames: 1 });
      pageManager.setAtlasBase(msg.atlasBase || manifest.atlas_base || "");

      expectedIconCount = (atlas.icon_pages || []).length;
      iconPages = new Array(expectedIconCount).fill(null);
      loadedIconCount = 0;

      self.postMessage({ type: "WORKER_READY" });
      postStatus();
      break;
    }

    case "ICON_BLOB": {
      const idx = msg.idx;
      const blob = msg.blob;
      if (!blob || typeof createImageBitmap !== "function") break;
      createImageBitmap(blob)
        .then((bmp) => handleIconReady(idx, bmp))
        .catch(() => {});
      break;
    }

    case "SET_SURFACE": {
      surface = msg.surface;
      surfaceIdx = surface ? surface.index : -1;
      cacheEpoch = msg.cacheEpoch || 0;
      jobEpoch = 0;
      activeTierId = -1;
      pendingQueue.length = 0;
      pendingKeys.clear();
      cancelPump();
      baking = false;
      for (let ti = 0; ti < chunkMeta.length; ti++) chunkMeta[ti].clear();
      if (chunkCache) chunkCache.clear();
      if (store && surface) store.setSurface(surface);
      postStatus();
      break;
    }

    case "ENSURE_REGION": {
      const { surfaceIdx: reqSidx, rx, ry } = msg;
      if (!store || !surface || reqSidx !== surfaceIdx) {
        self.postMessage({ type: "REGION_READY", surfaceIdx: reqSidx, rx, ry, compact: null });
        break;
      }
      const existing = store.getRegion(rx, ry);
      if (existing) {
        sendCompactRegion(reqSidx, rx, ry, existing);
        break;
      }
      loadingRegionCount++;
      postStatus();
      store
        .ensureRegion(rx, ry)
        .then((prepared) => {
          loadingRegionCount = Math.max(0, loadingRegionCount - 1);
          if (reqSidx !== surfaceIdx) {
            self.postMessage({ type: "REGION_READY", surfaceIdx: reqSidx, rx, ry, compact: null });
            postStatus();
            return;
          }
          if (prepared) {
            invalidateRegionBorderMeta(rx, ry);
          }
          sendCompactRegion(reqSidx, rx, ry, prepared);
          if (pendingQueue.length > 0) schedulePump();
          postStatus();
        })
        .catch(() => {
          loadingRegionCount = Math.max(0, loadingRegionCount - 1);
          self.postMessage({ type: "REGION_READY", surfaceIdx: reqSidx, rx, ry, compact: null });
          postStatus();
        });
      break;
    }

    case "EVICT_REGIONS": {
      if (!store || msg.surfaceIdx !== surfaceIdx) break;
      const keys = msg.keys || [];
      for (let i = 0; i < keys.length; i++) {
        store.evictRegionByKey(keys[i]);
      }
      postStatus();
      break;
    }

    case "SYNC_VIEWPORT": {
      if (msg.surfaceIdx !== surfaceIdx || msg.cacheEpoch !== cacheEpoch) {
        break;
      }
      jobEpoch = msg.jobEpoch;
      activeTierId = msg.tierId;
      const wanted = msg.wanted || [];

      if (pageManager) pageManager.beginFrame();

      // Cancel stale queued jobs immediately and replace with fresh center-out wanted list
      pendingQueue.length = 0;
      pendingKeys.clear();
      for (let i = 0; i < wanted.length; i++) {
        const item = wanted[i];
        enqueueChunk(activeTierId, item[0], item[1], item[2]);
      }

      if (pendingQueue.length > 0) {
        schedulePump();
      } else {
        cancelPump();
        baking = false;
      }
      postStatus();
      break;
    }

    case "CLEAR_CACHE": {
      cacheEpoch = msg.cacheEpoch;
      pendingQueue.length = 0;
      pendingKeys.clear();
      cancelPump();
      baking = false;
      for (let ti = 0; ti < chunkMeta.length; ti++) chunkMeta[ti].clear();
      if (chunkCache) chunkCache.clear();
      self.postMessage({ type: "CACHE_CLEARED", reqId: msg.reqId, cacheEpoch });
      postStatus();
      break;
    }
  }
};
