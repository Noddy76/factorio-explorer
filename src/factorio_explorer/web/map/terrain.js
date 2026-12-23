/**
 * Factorio 2.1 Terrain Tile Blending & Fast Allocation-Free Chunk Painter.
 *
 * Implements authentic Factorio ground-to-ground masked transitions, artificial tile curb overlays
 * (stone-path, concrete, refined-concrete, py-asphalt), land-to-water shoreline cliffs & seawalls
 * (including tile_height=2 southward overhangs), and smooth water/deepwater blending.
 *
 * Paints directly into unified WorldChunkCache offscreen canvases using a reusable padded Int16Array
 * tile buffer (zero per-tile string/Map lookups) and a multi-tile block fast path for uniform chunks.
 */

// 8-neighbor offsets matching bitmask: N=1, E=2, S=4, W=8, NE=16, SE=32, SW=64, NW=128
const MAX_CHUNK_TILES = 64;
const MAX_BUF_STRIDE = MAX_CHUNK_TILES + 2;

/**
 * Fast, deterministic 2D integer avalanche hash (unsigned 32-bit).
 * Zero diagonal banding or grid repetition for tile variations and ore columns.
 */
export function hash2D(ix, iy) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return (h ^ (h >>> 16)) >>> 0;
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

/**
 * Decompose an 8-bit Factorio neighbor bitmask into transition primitives `[shape, dir]`.
 * Verified row orientations:
 *   side ("s"):          0=N, 1=E, 2=S, 3=W
 *   inner_corner ("ic"): 0=N+E, 1=E+S, 2=S+W, 3=W+N
 *   outer_corner ("oc"): 0=NE, 1=SE, 2=SW, 3=NW
 *   u_transition ("u"):  0=W+N+E (open S), 1=N+E+S (open W), 2=E+S+W (open N), 3=S+W+N (open E)
 *   o_transition ("o"):  0=all 4 cardinals
 */
export function decomposeMask(mask8, outShapes, outDirs) {
  let count = 0;
  const c = mask8 & 15;
  if (c === 15) {
    outShapes[count] = "o"; outDirs[count++] = 0;
    return count;
  }
  if (c === 11) { outShapes[count] = "u"; outDirs[count++] = 0; return count; }
  if (c === 7)  { outShapes[count] = "u"; outDirs[count++] = 1; return count; }
  if (c === 14) { outShapes[count] = "u"; outDirs[count++] = 2; return count; }
  if (c === 13) { outShapes[count] = "u"; outDirs[count++] = 3; return count; }

  // 2 adjacent cardinals -> inner corner + optional opposite diagonal outer corner
  if (c === 3) {
    outShapes[count] = "ic"; outDirs[count++] = 0;
    if (mask8 & 64) { outShapes[count] = "oc"; outDirs[count++] = 2; }
    return count;
  }
  if (c === 6) {
    outShapes[count] = "ic"; outDirs[count++] = 1;
    if (mask8 & 128) { outShapes[count] = "oc"; outDirs[count++] = 3; }
    return count;
  }
  if (c === 12) {
    outShapes[count] = "ic"; outDirs[count++] = 2;
    if (mask8 & 16) { outShapes[count] = "oc"; outDirs[count++] = 0; }
    return count;
  }
  if (c === 9) {
    outShapes[count] = "ic"; outDirs[count++] = 3;
    if (mask8 & 32) { outShapes[count] = "oc"; outDirs[count++] = 1; }
    return count;
  }

  // 2 opposite cardinals -> double_side ("ds" dir 0=N+S, 1=E+W; falls back to two opposite sides when ds absent)
  if (c === 5) {
    outShapes[count] = "ds"; outDirs[count++] = 0;
    return count;
  }
  if (c === 10) {
    outShapes[count] = "ds"; outDirs[count++] = 1;
    return count;
  }

  // 1 cardinal -> side + up to 2 non-adjacent diagonal outer corners
  if (c === 1) {
    outShapes[count] = "s"; outDirs[count++] = 0;
    if (mask8 & 32) { outShapes[count] = "oc"; outDirs[count++] = 1; }
    if (mask8 & 64) { outShapes[count] = "oc"; outDirs[count++] = 2; }
    return count;
  }
  if (c === 2) {
    outShapes[count] = "s"; outDirs[count++] = 1;
    if (mask8 & 64)  { outShapes[count] = "oc"; outDirs[count++] = 2; }
    if (mask8 & 128) { outShapes[count] = "oc"; outDirs[count++] = 3; }
    return count;
  }
  if (c === 4) {
    outShapes[count] = "s"; outDirs[count++] = 2;
    if (mask8 & 128) { outShapes[count] = "oc"; outDirs[count++] = 3; }
    if (mask8 & 16)  { outShapes[count] = "oc"; outDirs[count++] = 0; }
    return count;
  }
  if (c === 8) {
    outShapes[count] = "s"; outDirs[count++] = 3;
    if (mask8 & 16) { outShapes[count] = "oc"; outDirs[count++] = 0; }
    if (mask8 & 32) { outShapes[count] = "oc"; outDirs[count++] = 1; }
    return count;
  }

  // 0 cardinals -> up to 4 diagonal outer corners
  if (mask8 & 16)  { outShapes[count] = "oc"; outDirs[count++] = 0; }
  if (mask8 & 32)  { outShapes[count] = "oc"; outDirs[count++] = 1; }
  if (mask8 & 64)  { outShapes[count] = "oc"; outDirs[count++] = 2; }
  if (mask8 & 128) { outShapes[count] = "oc"; outDirs[count++] = 3; }
  return count;
}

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

export class TerrainPainter {
  constructor(atlas) {
    this.atlas = atlas;
    this._scratches = new Map(); // tilePx -> { canvas, ctx }
    this._chunkScratches = new Map(); // pxSize -> { maskCanvas, maskCtx, swatchCanvas, swatchCtx }
    this._swatchMips = new Set(); // swatches that currently hold an attached `_mips` pyramid
    this._paletteSurface = null;
    this._palette = [];

    // Reusable buffers to keep GC near zero while rasterizing chunks
    this._tileBuf = new Int16Array(MAX_BUF_STRIDE * MAX_BUF_STRIDE);
    this._nbrTids = new Int32Array(8);
    this._primShapes = ["", "", "", ""];
    this._primDirs = new Int32Array(4);
    this._higherIds = [];
    this._drawOps = [];
    this._chunkOps = [];
    this._opPool = [];
    this._touchedStamp = new Uint32Array(MAX_CHUNK_TILES * MAX_CHUNK_TILES);
    this._stampId = 0;
  }

  clear() {
    this._paletteSurface = null;
    this._palette = [];
    for (const sw of this._swatchMips) {
      sw._mips = null;
      sw._mipsLod = null;
    }
    this._swatchMips.clear();
  }

  invalidateAtlasPage(pageIdx) {
    if (this._swatchMips.size === 0) return;
    for (const sw of this._swatchMips) {
      if (sw.p === pageIdx) {
        sw._mips = null;
        sw._mipsLod = null;
        this._swatchMips.delete(sw);
      }
    }
  }

  invalidateAtlasPages(hdMask, lodMask) {
    if (this._swatchMips.size === 0) return;
    for (const sw of this._swatchMips) {
      const bit = 1n << BigInt(sw.p);
      if ((hdMask & bit) !== 0n) sw._mips = null;
      if ((lodMask & bit) !== 0n) sw._mipsLod = null;
      if (!sw._mips && !sw._mipsLod) {
        this._swatchMips.delete(sw);
      }
    }
  }

  _getSwatchMip(sw, n, tilePx, page, scale = 1) {
    const srcW = scale === 1 ? sw.w : Math.max(1, Math.round(sw.w * scale));
    const srcH = scale === 1 ? sw.h : Math.max(1, Math.round(sw.h * scale));
    const targetSw = n * tilePx;
    if (srcW <= targetSw || srcH <= targetSw) return null;
    let lvl = 0;
    let w = srcW;
    let h = srcH;
    while (lvl < 4 && (w >> 1) >= targetSw && (h >> 1) >= targetSw && (w >> 1) >= n && (h >> 1) >= n) {
      w >>= 1;
      h >>= 1;
      lvl++;
    }
    if (lvl === 0) return null;

    const prop = scale < 1 ? "_mipsLod" : "_mips";
    let levels = sw[prop];
    if (levels && levels[lvl]) return levels[lvl];
    if (!levels) {
      levels = [null, null, null, null, null];
      sw[prop] = levels;
      this._swatchMips.add(sw);
    }

    // First isolate the swatch 1:1 (zero scaling -> zero atlas gutter bleed from bicubic/bilinear kernels!),
    // then halve step-by-step with linear 2x2 filtering (`medium`) so tile borders stay 100% seamless.
    if (!levels[0]) {
      const base = createOffscreen(srcW, srcH);
      const bctx = base.getContext("2d");
      bctx.imageSmoothingEnabled = false;
      bctx.drawImage(page, sw.x * scale, sw.y * scale, srcW, srcH, 0, 0, srcW, srcH);
      levels[0] = base;
    }
    let curW = srcW;
    let curH = srcH;
    for (let k = 1; k <= lvl; k++) {
      curW >>= 1;
      curH >>= 1;
      if (levels[k]) continue;
      const c = createOffscreen(curW, curH);
      const mctx = c.getContext("2d");
      mctx.imageSmoothingEnabled = true;
      mctx.imageSmoothingQuality = "medium";
      const prev = levels[k - 1];
      mctx.drawImage(prev, 0, 0, prev.width, prev.height, 0, 0, curW, curH);
      levels[k] = c;
    }
    return levels[lvl];
  }

  _getScratch(tilePx) {
    let sc = this._scratches.get(tilePx);
    if (!sc) {
      const c = createOffscreen(tilePx, tilePx);
      sc = { canvas: c, ctx: c.getContext("2d") };
      this._scratches.set(tilePx, sc);
    }
    return sc;
  }

  _getChunkScratches(pxSize) {
    let sc = this._chunkScratches.get(pxSize);
    if (!sc) {
      const maskCanvas = createOffscreen(pxSize, pxSize);
      const swatchCanvas = createOffscreen(pxSize, pxSize);
      sc = {
        maskCanvas,
        maskCtx: maskCanvas.getContext("2d"),
        swatchCanvas,
        swatchCtx: swatchCanvas.getContext("2d"),
      };
      this._chunkScratches.set(pxSize, sc);
    }
    return sc;
  }

  _ensurePalette(surface, prototypes) {
    if (this._paletteSurface === surface && this._palette.length > 0) {
      return this._palette;
    }
    const rawPal = surface.tile_palette || [];
    const tileProtos = prototypes.tiles || {};
    const atlasTiles = this.atlas.tiles || {};
    const tileMasks = this.atlas.tile_masks || {};
    const tileOverlays = this.atlas.tile_overlays || {};
    const tileBackgrounds = this.atlas.tile_backgrounds || {};
    const waterTrans = this.atlas.water_transitions || {};
    const waterBlendMask = this.atlas.water_blend_mask ? tileMasks[this.atlas.water_blend_mask] : null;

    this._palette = rawPal.map((tname) => {
      const tp = tileProtos[tname] || {};
      const tsp = atlasTiles[tname] || null;
      const lg = tp.lg !== undefined ? tp.lg : 3;
      const ly = tp.ly !== undefined ? tp.ly : 0;
      const isWater = Boolean(tp.w || lg === 1);
      // Give base water a slight priority bump (+0.5) over merged deepwater so water feathers smoothly into deepwater
      const merges = tp.mg || null;
      const basePri = tp.pri !== undefined ? tp.pri : lg * 1000 + ly;
      const pri = isWater && !merges ? basePri + 0.5 : basePri;

      const variants = tsp
        ? (Array.isArray(tsp.vs) && tsp.vs.length > 0
            ? tsp.vs
            : [{ p: tsp.p, x: tsp.x, y: tsp.y, w: tsp.w, h: tsp.h }])
        : null;
      const n = tsp ? (tsp.n || 1) : 1;
      const nShift = n === 8 ? 3 : n === 4 ? 2 : n === 2 ? 1 : 0;

      const gtRef = tsp && tsp.gt ? tsp.gt : null;
      const gtMask = gtRef && gtRef.m ? tileMasks[gtRef.m] || null : null;
      const gtOv = gtRef && gtRef.o ? tileOverlays[gtRef.o] || null : null;
      const gtBg = gtRef && gtRef.b ? tileBackgrounds[gtRef.b] || null : null;
      const wtObj = tsp && tsp.wt ? waterTrans[tsp.wt] || null : null;

      return {
        name: tname,
        color: tp.c || "#2a352a",
        ec2: tp.ec2 || null,
        lg,
        ly,
        pri,
        isWater,
        merges,
        oo: tp.oo || 0,
        variants,
        n,
        nShift,
        gtMask,
        gtOv,
        gtBg,
        wt: wtObj,
        waterBlendMask,
      };
    });
    this._paletteSurface = surface;
    return this._palette;
  }

  _drawTileSwatch(ctx, info, wx, wy, dx, dy, tilePx, entityPages) {
    if (info.variants) {
      const vLen = info.variants.length;
      const vIdx = vLen > 1 ? (hash2D(wx >> info.nShift, wy >> info.nShift) % vLen) : 0;
      const sw = info.variants[vIdx];
      const wantHd = tilePx >= 32;
      const res = resolvePageSource(entityPages, sw.p, wantHd);
      const page = res.page;
      const scale = res.scale;
      const miss = res.missing ? (1n << BigInt(sw.p)) : 0n;
      if (page) {
        const n = info.n;
        const mip = this._getSwatchMip(sw, n, tilePx, page, scale);
        if (mip) {
          if (n > 1) {
            const subPx = mip.width / n;
            const subX = ((wx % n) + n) % n;
            const subY = ((wy % n) + n) % n;
            ctx.drawImage(mip, subX * subPx, subY * subPx, subPx, subPx, dx, dy, tilePx, tilePx);
          } else {
            ctx.drawImage(mip, 0, 0, mip.width, mip.height, dx, dy, tilePx, tilePx);
          }
          return miss;
        }
        if (n > 1) {
          const subPx = (sw.w * scale) / n;
          const subX = ((wx % n) + n) % n;
          const subY = ((wy % n) + n) % n;
          ctx.drawImage(
            page,
            sw.x * scale + subX * subPx,
            sw.y * scale + subY * subPx,
            subPx,
            subPx,
            dx,
            dy,
            tilePx,
            tilePx
          );
        } else {
          ctx.drawImage(page, sw.x * scale, sw.y * scale, sw.w * scale, sw.h * scale, dx, dy, tilePx, tilePx);
        }
        return miss;
      }
      ctx.fillStyle = info.color;
      ctx.fillRect(dx, dy, tilePx, tilePx);
      return 1n << BigInt(sw.p);
    }
    ctx.fillStyle = info.color;
    ctx.fillRect(dx, dy, tilePx, tilePx);
    return 0n;
  }

  /**
   * Draw an aligned `blockTiles x blockTiles` swatch block (`blockTiles` divides `info.n`, e.g. 4 for n=4 or n=8, 2 for n=2).
   */
  _drawSwatchBlock(ctx, info, wx, wy, dx, dy, blockTiles, tilePx, entityPages) {
    const blockPx = blockTiles * tilePx;
    if (!info.variants) {
      ctx.fillStyle = info.color;
      ctx.fillRect(dx, dy, blockPx, blockPx);
      return 0n;
    }
    const vLen = info.variants.length;
    const vIdx = vLen > 1 ? (hash2D(wx >> info.nShift, wy >> info.nShift) % vLen) : 0;
    const sw = info.variants[vIdx];
    const wantHd = tilePx >= 32;
    const res = resolvePageSource(entityPages, sw.p, wantHd);
    const page = res.page;
    const scale = res.scale;
    const miss = res.missing ? (1n << BigInt(sw.p)) : 0n;
    if (!page) {
      ctx.fillStyle = info.color;
      ctx.fillRect(dx, dy, blockPx, blockPx);
      return 1n << BigInt(sw.p);
    }
    const n = info.n;
    const mip = this._getSwatchMip(sw, n, tilePx, page, scale);
    if (blockTiles === n) {
      if (mip) {
        ctx.drawImage(mip, 0, 0, mip.width, mip.height, dx, dy, blockPx, blockPx);
      } else {
        ctx.drawImage(page, sw.x * scale, sw.y * scale, sw.w * scale, sw.h * scale, dx, dy, blockPx, blockPx);
      }
      return miss;
    }
    // blockTiles < n (e.g. 4x4 sub-block inside an 8x8 swatch)
    const subX = ((wx % n) + n) % n;
    const subY = ((wy % n) + n) % n;
    if (mip) {
      const unit = mip.width / n;
      ctx.drawImage(mip, subX * unit, subY * unit, blockTiles * unit, blockTiles * unit, dx, dy, blockPx, blockPx);
    } else {
      const unit = (sw.w * scale) / n;
      ctx.drawImage(
        page,
        sw.x * scale + subX * unit,
        sw.y * scale + subY * unit,
        blockTiles * unit,
        blockTiles * unit,
        dx,
        dy,
        blockPx,
        blockPx
      );
    }
    return miss;
  }

  /**
   * Paint base swatches for either Water (`wantWater = true`) or Land (`wantWater = false`)
   * using aligned 4x4 uniform sub-block blits wherever all 16 tiles in the sub-block share a tile ID.
   */
  _drawBaseLayerSubBlocks(ctx, buf, stride, tileCount, wx0, wy0, tilePx, palette, entityPages, wantWater) {
    const palLen = palette.length;
    let missingMask = 0n;
    if (tileCount >= 4 && (wx0 & 3) === 0 && (wy0 & 3) === 0) {
      for (let by = 0; by < tileCount; by += 4) {
        const wyB = wy0 + by;
        const dyB = by * tilePx;
        for (let bx = 0; bx < tileCount; bx += 4) {
          const r0 = (by + 1) * stride + (bx + 1);
          const firstTid = buf[r0];
          let uniform = true;
          for (let ry = 0; ry < 4 && uniform; ry++) {
            const ro = r0 + ry * stride;
            if (
              buf[ro] !== firstTid ||
              buf[ro + 1] !== firstTid ||
              buf[ro + 2] !== firstTid ||
              buf[ro + 3] !== firstTid
            ) {
              uniform = false;
            }
          }
          if (uniform) {
            if (firstTid < 0 || firstTid >= palLen) continue;
            const info = palette[firstTid];
            if (info.isWater !== wantWater) continue;
            const wxB = wx0 + bx;
            const dxB = bx * tilePx;
            if (!info.variants || info.n >= 4) {
              missingMask |= this._drawSwatchBlock(ctx, info, wxB, wyB, dxB, dyB, 4, tilePx, entityPages);
            } else if (info.n === 2) {
              const p2 = 2 * tilePx;
              missingMask |= this._drawSwatchBlock(ctx, info, wxB, wyB, dxB, dyB, 2, tilePx, entityPages);
              missingMask |= this._drawSwatchBlock(ctx, info, wxB + 2, wyB, dxB + p2, dyB, 2, tilePx, entityPages);
              missingMask |= this._drawSwatchBlock(ctx, info, wxB, wyB + 2, dxB, dyB + p2, 2, tilePx, entityPages);
              missingMask |= this._drawSwatchBlock(ctx, info, wxB + 2, wyB + 2, dxB + p2, dyB + p2, 2, tilePx, entityPages);
            } else {
              for (let ry = 0; ry < 4; ry++) {
                const wy = wyB + ry;
                const dy = dyB + ry * tilePx;
                for (let rx = 0; rx < 4; rx++) {
                  missingMask |= this._drawTileSwatch(ctx, info, wxB + rx, wy, dxB + rx * tilePx, dy, tilePx, entityPages);
                }
              }
            }
            continue;
          }
          for (let ry = 0; ry < 4; ry++) {
            const ro = r0 + ry * stride;
            const wy = wyB + ry;
            const dy = dyB + ry * tilePx;
            for (let rx = 0; rx < 4; rx++) {
              const tid = buf[ro + rx];
              if (tid < 0 || tid >= palLen || palette[tid].isWater !== wantWater) continue;
              missingMask |= this._drawTileSwatch(ctx, palette[tid], wx0 + bx + rx, wy, (bx + rx) * tilePx, dy, tilePx, entityPages);
            }
          }
        }
      }
      return missingMask;
    }

    for (let ty = 0; ty < tileCount; ty++) {
      const wy = wy0 + ty;
      const dy = ty * tilePx;
      const rowOff = (ty + 1) * stride + 1;
      for (let tx = 0; tx < tileCount; tx++) {
        const tid = buf[rowOff + tx];
        if (tid < 0 || tid >= palLen || palette[tid].isWater !== wantWater) continue;
        missingMask |= this._drawTileSwatch(ctx, palette[tid], wx0 + tx, wy, tx * tilePx, dy, tilePx, entityPages);
      }
    }
    return missingMask;
  }

  _pushChunkOp(chunkOps, poolIdx, pri, kind, strip, hTid, hInfo, dir, seed, tx, ty) {
    let op;
    if (poolIdx < this._opPool.length) {
      op = this._opPool[poolIdx];
      op.pri = pri;
      op.kind = kind;
      op.strip = strip;
      op.hTid = hTid;
      op.hInfo = hInfo;
      op.dir = dir;
      op.seed = seed;
      op.tx = tx;
      op.ty = ty;
    } else {
      op = { pri, kind, strip, hTid, hInfo, dir, seed, tx, ty };
      this._opPool.push(op);
    }
    chunkOps.push(op);
    return poolIdx + 1;
  }

  _pushChunkStripOps(chunkOps, poolIdx, stripSet, sh, dir, pri, kind, hTid, hInfo, seed, tx, ty, overhangOnly) {
    if (!stripSet) return poolIdx;
    const direct = stripSet[sh];
    if (direct) {
      if (!overhangOnly || (direct.th || 1) > 1) {
        return this._pushChunkOp(chunkOps, poolIdx, pri, kind, direct, hTid, hInfo, dir, seed, tx, ty);
      }
      return poolIdx;
    }
    if (sh === "ds" && stripSet.s) {
      const sStrip = stripSet.s;
      if (!overhangOnly || (sStrip.th || 1) > 1) {
        const d0 = dir === 0 ? 0 : 1;
        const d1 = dir === 0 ? 2 : 3;
        poolIdx = this._pushChunkOp(chunkOps, poolIdx, pri, kind, sStrip, hTid, hInfo, d0, seed, tx, ty);
        poolIdx = this._pushChunkOp(chunkOps, poolIdx, pri, kind, sStrip, hTid, hInfo, d1, (seed + 7) >>> 0, tx, ty);
      }
      return poolIdx;
    }
    if (sh === "u") {
      if (stripSet.ic) {
        const icStrip = stripSet.ic;
        if (!overhangOnly || (icStrip.th || 1) > 1) {
          const d0 = (dir + 3) & 3;
          const d1 = dir & 3;
          poolIdx = this._pushChunkOp(chunkOps, poolIdx, pri, kind, icStrip, hTid, hInfo, d0, seed, tx, ty);
          poolIdx = this._pushChunkOp(chunkOps, poolIdx, pri, kind, icStrip, hTid, hInfo, d1, (seed + 11) >>> 0, tx, ty);
        }
      } else if (stripSet.s) {
        const sStrip = stripSet.s;
        if (!overhangOnly || (sStrip.th || 1) > 1) {
          for (let k = 0; k < 3; k++) {
            poolIdx = this._pushChunkOp(chunkOps, poolIdx, pri, kind, sStrip, hTid, hInfo, (dir + 3 + k) & 3, (seed + k * 5) >>> 0, tx, ty);
          }
        }
      }
      return poolIdx;
    }
    if (sh === "o" && stripSet.s) {
      const sStrip = stripSet.s;
      if (!overhangOnly || (sStrip.th || 1) > 1) {
        for (let k = 0; k < 4; k++) {
          poolIdx = this._pushChunkOp(chunkOps, poolIdx, pri, kind, sStrip, hTid, hInfo, k, (seed + k * 5) >>> 0, tx, ty);
        }
      }
    }
    return poolIdx;
  }

  /**
   * Execute a sorted chunk-level transition list, batching contiguous `kind === 1` masked transitions
   * sharing `(pri, hTid)` onto a chunk-sized scratch buffer pair (1 destination-in + 1 composite per batch).
   */
  _executeChunkOps(ctx, chunkOps, scratch, wx0, wy0, tileCount, tilePx, entityPages) {
    if (chunkOps.length === 0) return 0n;
    if (chunkOps.length > 1) {
      chunkOps.sort((a, b) => (a.pri - b.pri) || (a.hTid - b.hTid) || (a.kind - b.kind));
    }
    const pxSize = tileCount * tilePx;
    const canBlock4 = tileCount >= 4 && (wx0 & 3) === 0 && (wy0 & 3) === 0;
    let missingMask = 0n;

    for (let oi = 0; oi < chunkOps.length; ) {
      const op = chunkOps[oi];
      if (op.kind === 1) {
        let end = oi + 1;
        while (
          end < chunkOps.length &&
          chunkOps[end].kind === 1 &&
          chunkOps[end].pri === op.pri &&
          chunkOps[end].hTid === op.hTid
        ) {
          end++;
        }
        const batchLen = end - oi;
        if (batchLen === 1) {
          missingMask |= this._drawMaskedTransition(
            ctx, scratch, op.hInfo, op.strip, op.dir, op.seed,
            wx0 + op.tx, wy0 + op.ty, op.tx * tilePx, op.ty * tilePx, tilePx, entityPages
          );
          oi = end;
          continue;
        }

        // Batched chunk-level masked transitions for the same (pri, hInfo)
        let minTx = op.tx, maxTx = op.tx, minTy = op.ty, maxTy = op.ty;
        for (let bi = oi + 1; bi < end; bi++) {
          const bop = chunkOps[bi];
          if (bop.tx < minTx) minTx = bop.tx;
          if (bop.tx > maxTx) maxTx = bop.tx;
          if (bop.ty < minTy) minTy = bop.ty;
          if (bop.ty > maxTy) maxTy = bop.ty;
        }
        const bx0 = minTx * tilePx;
        const by0 = minTy * tilePx;
        const bw = (maxTx - minTx + 1) * tilePx;
        const bh = (maxTy - minTy + 1) * tilePx;

        const csc = this._getChunkScratches(pxSize);
        const mctx = csc.maskCtx;
        const sctx = csc.swatchCtx;
        mctx.globalCompositeOperation = "source-over";
        mctx.clearRect(bx0, by0, bw, bh);

        let anyMask = false;
        const wantHd = tilePx >= 32;
        for (let bi = oi; bi < end; bi++) {
          const bop = chunkOps[bi];
          const maskStrip = bop.strip;
          if (!maskStrip) continue;
          const mRes = resolvePageSource(entityPages, maskStrip.p, wantHd);
          if (mRes.missing) missingMask |= 1n << BigInt(maskStrip.p);
          if (!mRes.page) continue;
          const mScale = mRes.scale;
          const dIdx = bop.dir < maskStrip.d ? bop.dir : 0;
          const vIdx = maskStrip.v > 1 ? (bop.seed % maskStrip.v) : 0;
          const sx = (maskStrip.x + vIdx * maskStrip.sx + maskStrip.pad) * mScale;
          const sy = (maskStrip.y + dIdx * maskStrip.sy + maskStrip.pad) * mScale;
          mctx.drawImage(mRes.page, sx, sy, maskStrip.cw * mScale, maskStrip.ch * mScale, bop.tx * tilePx, bop.ty * tilePx, tilePx, tilePx);
          anyMask = true;
        }

        if (anyMask) {
          const hInfo = op.hInfo;
          sctx.globalCompositeOperation = "source-over";
          sctx.clearRect(bx0, by0, bw, bh);

          this._stampId++;
          if (this._stampId >= 0x7fffffff) {
            this._touchedStamp.fill(0);
            this._stampId = 1;
          }
          const stamp = this._stampId;
          const touched = this._touchedStamp;

          if (canBlock4 && (!hInfo.variants || hInfo.n >= 4)) {
            for (let bi = oi; bi < end; bi++) {
              const bop = chunkOps[bi];
              const blkX = bop.tx & ~3;
              const blkY = bop.ty & ~3;
              const bidx = (blkY << 6) | blkX;
              if (touched[bidx] === stamp) continue;
              touched[bidx] = stamp;
              missingMask |= this._drawSwatchBlock(
                sctx, hInfo, wx0 + blkX, wy0 + blkY, blkX * tilePx, blkY * tilePx, 4, tilePx, entityPages
              );
            }
          } else {
            for (let bi = oi; bi < end; bi++) {
              const bop = chunkOps[bi];
              const tidx = (bop.ty << 6) | bop.tx;
              if (touched[tidx] === stamp) continue;
              touched[tidx] = stamp;
              missingMask |= this._drawTileSwatch(
                sctx, hInfo, wx0 + bop.tx, wy0 + bop.ty, bop.tx * tilePx, bop.ty * tilePx, tilePx, entityPages
              );
            }
          }

          sctx.globalCompositeOperation = "destination-in";
          sctx.drawImage(csc.maskCanvas, bx0, by0, bw, bh, bx0, by0, bw, bh);
          sctx.globalCompositeOperation = "source-over";
          ctx.drawImage(csc.swatchCanvas, bx0, by0, bw, bh, bx0, by0, bw, bh);
        }

        oi = end;
        continue;
      }

      if (op.kind === 3) {
        missingMask |= this._drawFoamRim(
          ctx, scratch, op.hInfo.ec2, op.strip, op.dir, op.seed, op.tx * tilePx, op.ty * tilePx, tilePx, entityPages
        );
      } else {
        missingMask |= this._drawStripCell(
          ctx, op.strip, op.dir, op.seed, op.tx * tilePx, op.ty * tilePx, tilePx, entityPages
        );
      }
      oi++;
    }
    return missingMask;
  }

  _drawStripCell(ctx, strip, dir, varSeed, dx, dy, tilePx, entityPages) {
    if (!strip) return 0n;
    const res = resolvePageSource(entityPages, strip.p, tilePx >= 32);
    const miss = res.missing ? (1n << BigInt(strip.p)) : 0n;
    if (!res.page) return miss;
    const scale = res.scale;
    const dIdx = dir < strip.d ? dir : 0;
    const vIdx = strip.v > 1 ? (varSeed % strip.v) : 0;
    const sx = (strip.x + vIdx * strip.sx + strip.pad) * scale;
    const sy = (strip.y + dIdx * strip.sy + strip.pad) * scale;
    const th = strip.th || 1;
    ctx.drawImage(res.page, sx, sy, strip.cw * scale, strip.ch * scale, dx, dy, tilePx, tilePx * th);
    return miss;
  }

  _drawMaskedTransition(ctx, scratch, hInfo, maskStrip, dir, varSeed, wx, wy, dx, dy, tilePx, entityPages) {
    if (!maskStrip) return 0n;
    const res = resolvePageSource(entityPages, maskStrip.p, tilePx >= 32);
    let miss = res.missing ? (1n << BigInt(maskStrip.p)) : 0n;
    if (!res.page) return miss;
    const scale = res.scale;

    const sctx = scratch.ctx;
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, tilePx, tilePx);
    miss |= this._drawTileSwatch(sctx, hInfo, wx, wy, 0, 0, tilePx, entityPages);

    sctx.globalCompositeOperation = "destination-in";
    const dIdx = dir < maskStrip.d ? dir : 0;
    const vIdx = maskStrip.v > 1 ? (varSeed % maskStrip.v) : 0;
    const sx = (maskStrip.x + vIdx * maskStrip.sx + maskStrip.pad) * scale;
    const sy = (maskStrip.y + dIdx * maskStrip.sy + maskStrip.pad) * scale;
    sctx.drawImage(res.page, sx, sy, maskStrip.cw * scale, maskStrip.ch * scale, 0, 0, tilePx, tilePx);

    sctx.globalCompositeOperation = "source-over";
    ctx.drawImage(scratch.canvas, dx, dy);
    return miss;
  }

  _pushStripOps(drawOps, stripSet, sh, dir, pri, kind, hInfo, seed, overhangOnly) {
    if (!stripSet) return;
    const direct = stripSet[sh];
    if (direct) {
      if (!overhangOnly || (direct.th || 1) > 1) {
        drawOps.push({ pri, kind, strip: direct, hInfo, dir, seed });
      }
      return;
    }
    // Fallbacks when a modded/vanilla transition spritesheet omits ds, u, or o strips
    if (sh === "ds" && stripSet.s) {
      const sStrip = stripSet.s;
      if (!overhangOnly || (sStrip.th || 1) > 1) {
        const d0 = dir === 0 ? 0 : 1;
        const d1 = dir === 0 ? 2 : 3;
        drawOps.push({ pri, kind, strip: sStrip, hInfo, dir: d0, seed });
        drawOps.push({ pri, kind, strip: sStrip, hInfo, dir: d1, seed: (seed + 7) >>> 0 });
      }
      return;
    }
    if (sh === "u") {
      if (stripSet.ic) {
        const icStrip = stripSet.ic;
        if (!overhangOnly || (icStrip.th || 1) > 1) {
          const d0 = (dir + 3) & 3;
          const d1 = dir & 3;
          drawOps.push({ pri, kind, strip: icStrip, hInfo, dir: d0, seed });
          drawOps.push({ pri, kind, strip: icStrip, hInfo, dir: d1, seed: (seed + 11) >>> 0 });
        }
      } else if (stripSet.s) {
        const sStrip = stripSet.s;
        if (!overhangOnly || (sStrip.th || 1) > 1) {
          for (let k = 0; k < 3; k++) {
            drawOps.push({ pri, kind, strip: sStrip, hInfo, dir: (dir + 3 + k) & 3, seed: (seed + k * 5) >>> 0 });
          }
        }
      }
      return;
    }
    if (sh === "o" && stripSet.s) {
      const sStrip = stripSet.s;
      if (!overhangOnly || (sStrip.th || 1) > 1) {
        for (let k = 0; k < 4; k++) {
          drawOps.push({ pri, kind, strip: sStrip, hInfo, dir: k, seed: (seed + k * 5) >>> 0 });
        }
      }
    }
  }

  _drawFoamRim(ctx, scratch, ec2, maskStrip, dir, varSeed, dx, dy, tilePx, entityPages) {
    if (!ec2 || !maskStrip || tilePx < 8) return 0n;
    const res = resolvePageSource(entityPages, maskStrip.p, tilePx >= 32);
    const miss = res.missing ? (1n << BigInt(maskStrip.p)) : 0n;
    if (!res.page) return miss;
    const scale = res.scale;
    const sctx = scratch.ctx;
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, tilePx, tilePx);
    const dIdx = dir < maskStrip.d ? dir : 0;
    const vIdx = maskStrip.v > 1 ? (varSeed % maskStrip.v) : 0;
    const sx = (maskStrip.x + vIdx * maskStrip.sx + maskStrip.pad) * scale;
    const sy = (maskStrip.y + dIdx * maskStrip.sy + maskStrip.pad) * scale;
    // Draw mask slightly expanded (2px outward into water) to form a delicate shallow-water foam/algal rim
    const exp = Math.max(1, tilePx * 0.06);
    sctx.drawImage(res.page, sx, sy, maskStrip.cw * scale, maskStrip.ch * scale, -exp, -exp, tilePx + exp * 2, tilePx + exp * 2);
    sctx.globalCompositeOperation = "source-in";
    sctx.fillStyle = ec2;
    sctx.fillRect(0, 0, tilePx, tilePx);
    sctx.globalCompositeOperation = "source-over";
    ctx.save();
    ctx.globalAlpha = 0.24;
    ctx.drawImage(scratch.canvas, dx, dy);
    ctx.restore();
    return miss;
  }

  /**
   * Paint blended terrain for world square `[wx0..wx0+tileCount, wy0..wy0+tileCount]`
   * (where `tileCount` divides 32 and `wx0, wy0` are aligned to `tileCount`).
   *
   * Optional `onWaterLayerDone(ctx)` fires right after the Water layer (base water + water blending +
   * underwater shoreline backgrounds + shoreline foam) and BEFORE the Land layer, so static
   * `water_reflection` sprites are automatically masked to water tiles with zero extra clip masks!
   *
   * Returns `{ anyTile, missingMask }` where `missingMask` is a BigInt bitmask of unloaded entityPages.
   */
  paintChunk(ctx, store, surface, prototypes, entityPages, wx0, wy0, tileCount, tilePx, onWaterLayerDone = null) {
    const palette = this._ensurePalette(surface, prototypes);
    if (!palette.length) return { anyTile: false, missingMask: 0n };

    const baseCx = wx0 >> 5;
    const baseCy = wy0 >> 5;
    const stride = tileCount + 2;
    const buf = this._tileBuf;
    let firstTid = -1;
    let allSame = true;

    if (tileCount <= 32) {
      const centerGrid = store.getChunkGrid(baseCx, baseCy);
      if (!centerGrid) {
        return { anyTile: false, missingMask: 0n };
      }

      const lx0 = wx0 & 31;
      const ly0 = wy0 & 31;
      const needW = lx0 === 0;
      const needE = lx0 + tileCount === 32;
      const needN = ly0 === 0;
      const needS = ly0 + tileCount === 32;

      const gN = needN ? store.getChunkGrid(baseCx, baseCy - 1) : centerGrid;
      const gS = needS ? store.getChunkGrid(baseCx, baseCy + 1) : centerGrid;
      const gW = needW ? store.getChunkGrid(baseCx - 1, baseCy) : centerGrid;
      const gE = needE ? store.getChunkGrid(baseCx + 1, baseCy) : centerGrid;
      const gNW = (needN || needW) ? store.getChunkGrid(baseCx - (needW ? 1 : 0), baseCy - (needN ? 1 : 0)) : centerGrid;
      const gNE = (needN || needE) ? store.getChunkGrid(baseCx + (needE ? 1 : 0), baseCy - (needN ? 1 : 0)) : centerGrid;
      const gSW = (needS || needW) ? store.getChunkGrid(baseCx - (needW ? 1 : 0), baseCy + (needS ? 1 : 0)) : centerGrid;
      const gSE = (needS || needE) ? store.getChunkGrid(baseCx + (needE ? 1 : 0), baseCy + (needS ? 1 : 0)) : centerGrid;

      firstTid = centerGrid[(ly0 << 5) | lx0];

      // Fill interior tiles directly from centerGrid
      for (let ty = 0; ty < tileCount; ty++) {
        const srcRow = (ly0 + ty) << 5;
        const dstRow = (ty + 1) * stride + 1;
        for (let tx = 0; tx < tileCount; tx++) {
          const tid = centerGrid[srcRow | (lx0 + tx)];
          buf[dstRow + tx] = tid;
          if (tid !== firstTid) allSame = false;
        }
      }

      // Fill 1-tile top & bottom halos
      const topLy = (ly0 - 1) & 31;
      const botLy = (ly0 + tileCount) & 31;
      const topSrcRow = topLy << 5;
      const botSrcRow = botLy << 5;
      const botDstRow = (tileCount + 1) * stride + 1;
      for (let tx = 0; tx < tileCount; tx++) {
        const lx = lx0 + tx;
        const nt = gN ? gN[topSrcRow | lx] : -1;
        const st = gS ? gS[botSrcRow | lx] : -1;
        buf[1 + tx] = nt;
        buf[botDstRow + tx] = st;
        if (nt !== firstTid || st !== firstTid) allSame = false;
      }

      // Fill 1-tile left & right halos
      const leftLx = (lx0 - 1) & 31;
      const rightLx = (lx0 + tileCount) & 31;
      for (let ty = 0; ty < tileCount; ty++) {
        const ly = ly0 + ty;
        const rowOff = (ty + 1) * stride;
        const wt = gW ? gW[(ly << 5) | leftLx] : -1;
        const et = gE ? gE[(ly << 5) | rightLx] : -1;
        buf[rowOff] = wt;
        buf[rowOff + tileCount + 1] = et;
        if (wt !== firstTid || et !== firstTid) allSame = false;
      }

      // Fill 4 corners
      const nwT = gNW ? gNW[(topLy << 5) | leftLx] : -1;
      const neT = gNE ? gNE[(topLy << 5) | rightLx] : -1;
      const swT = gSW ? gSW[(botLy << 5) | leftLx] : -1;
      const seT = gSE ? gSE[(botLy << 5) | rightLx] : -1;
      buf[0] = nwT;
      buf[tileCount + 1] = neT;
      buf[(tileCount + 1) * stride] = swT;
      buf[(tileCount + 1) * stride + tileCount + 1] = seT;
      if (nwT !== firstTid || neT !== firstTid || swT !== firstTid || seT !== firstTid) {
        allSame = false;
      }
    } else {
      // Multi-chunk tileCount (e.g. Tier 0 = 64x64 spanning 2x2 Factorio 32x32 tile chunks)
      const subN = tileCount >> 5;
      let anySub = false;
      for (let sy = 0; sy < subN; sy++) {
        for (let sx = 0; sx < subN; sx++) {
          const grid = store.getChunkGrid(baseCx + sx, baseCy + sy);
          const ox = sx << 5;
          const oy = sy << 5;
          if (!grid) {
            allSame = false;
            for (let ly = 0; ly < 32; ly++) {
              const dstRow = (oy + ly + 1) * stride + ox + 1;
              buf.fill(-1, dstRow, dstRow + 32);
            }
            continue;
          }
          if (!anySub) {
            firstTid = grid[0];
            anySub = true;
          }
          for (let ly = 0; ly < 32; ly++) {
            const srcRow = ly << 5;
            const dstRow = (oy + ly + 1) * stride + ox + 1;
            for (let lx = 0; lx < 32; lx++) {
              const tid = grid[srcRow | lx];
              buf[dstRow + lx] = tid;
              if (tid !== firstTid) allSame = false;
            }
          }
        }
      }
      if (!anySub) {
        return { anyTile: false, missingMask: 0n };
      }

      // Top & bottom 1-tile halos
      const botDstRow = (tileCount + 1) * stride + 1;
      for (let sx = 0; sx < subN; sx++) {
        const gN = store.getChunkGrid(baseCx + sx, baseCy - 1);
        const gS = store.getChunkGrid(baseCx + sx, baseCy + subN);
        const ox = sx << 5;
        for (let lx = 0; lx < 32; lx++) {
          const nt = gN ? gN[(31 << 5) | lx] : -1;
          const st = gS ? gS[lx] : -1;
          buf[1 + ox + lx] = nt;
          buf[botDstRow + ox + lx] = st;
          if (nt !== firstTid || st !== firstTid) allSame = false;
        }
      }
      // Left & right 1-tile halos
      for (let sy = 0; sy < subN; sy++) {
        const gW = store.getChunkGrid(baseCx - 1, baseCy + sy);
        const gE = store.getChunkGrid(baseCx + subN, baseCy + sy);
        const oy = sy << 5;
        for (let ly = 0; ly < 32; ly++) {
          const rowOff = (oy + ly + 1) * stride;
          const wt = gW ? gW[(ly << 5) | 31] : -1;
          const et = gE ? gE[ly << 5] : -1;
          buf[rowOff] = wt;
          buf[rowOff + tileCount + 1] = et;
          if (wt !== firstTid || et !== firstTid) allSame = false;
        }
      }
      // 4 corners
      const gNW = store.getChunkGrid(baseCx - 1, baseCy - 1);
      const gNE = store.getChunkGrid(baseCx + subN, baseCy - 1);
      const gSW = store.getChunkGrid(baseCx - 1, baseCy + subN);
      const gSE = store.getChunkGrid(baseCx + subN, baseCy + subN);
      const nwT = gNW ? gNW[(31 << 5) | 31] : -1;
      const neT = gNE ? gNE[31 << 5] : -1;
      const swT = gSW ? gSW[31] : -1;
      const seT = gSE ? gSE[0] : -1;
      buf[0] = nwT;
      buf[tileCount + 1] = neT;
      buf[(tileCount + 1) * stride] = swT;
      buf[(tileCount + 1) * stride + tileCount + 1] = seT;
      if (nwT !== firstTid || neT !== firstTid || swT !== firstTid || seT !== firstTid) {
        allSame = false;
      }
    }

    let missingMask = 0n;

    // Fast path for uniform chunks (zero transitions + multi-tile swatch block blitting!)
    // For uniform water chunks, also verify row (wy0 - 2) isn't land (for tile_height=2 shoreline overhangs).
    if (allSame && firstTid >= 0 && firstTid < palette.length && palette[firstTid].isWater) {
      const wy2 = wy0 - 2;
      const row2 = (wy2 & 31) << 5;
      const subN = Math.max(1, tileCount >> 5);
      for (let sx = 0; sx < subN && allSame; sx++) {
        const gN2 = store.getChunkGrid(baseCx + sx, wy2 >> 5);
        if (!gN2) continue;
        const startLx = tileCount <= 32 ? (wx0 & 31) : 0;
        const lenLx = tileCount <= 32 ? tileCount : 32;
        for (let tx = 0; tx < lenLx; tx++) {
          if (gN2[row2 | (startLx + tx)] !== firstTid) {
            allSame = false;
            break;
          }
        }
      }
      if (allSame) {
        const nw2 = store.getTileAt(wx0 - 1, wy2);
        const ne2 = store.getTileAt(wx0 + tileCount, wy2);
        if ((nw2 >= 0 && nw2 !== firstTid) || (ne2 >= 0 && ne2 !== firstTid)) {
          allSame = false;
        }
      }
    }

    if (allSame && firstTid >= 0 && firstTid < palette.length) {
      const info = palette[firstTid];
      const n = info.n;
      if (
        info.variants &&
        n > 1 &&
        n <= tileCount &&
        (wx0 & (n - 1)) === 0 &&
        (wy0 & (n - 1)) === 0
      ) {
        const blockPx = n * tilePx;
        const vLen = info.variants.length;
        const nShift = info.nShift;
        for (let ty = 0; ty < tileCount; ty += n) {
          const wy = wy0 + ty;
          const dy = ty * tilePx;
          for (let tx = 0; tx < tileCount; tx += n) {
            const wx = wx0 + tx;
            const vIdx = vLen > 1 ? (hash2D(wx >> nShift, wy >> nShift) % vLen) : 0;
            const sw = info.variants[vIdx];
            const res = resolvePageSource(entityPages, sw.p, tilePx >= 32);
            if (res.missing) missingMask |= 1n << BigInt(sw.p);
            if (res.page) {
              const scale = res.scale;
              const mip = this._getSwatchMip(sw, n, tilePx, res.page, scale);
              if (mip) {
                ctx.drawImage(mip, 0, 0, mip.width, mip.height, tx * tilePx, dy, blockPx, blockPx);
              } else {
                ctx.drawImage(res.page, sw.x * scale, sw.y * scale, sw.w * scale, sw.h * scale, tx * tilePx, dy, blockPx, blockPx);
              }
            } else {
              ctx.fillStyle = info.color;
              ctx.fillRect(tx * tilePx, dy, blockPx, blockPx);
            }
          }
        }
        if (info.isWater && onWaterLayerDone) {
          missingMask |= onWaterLayerDone(ctx);
        }
        return { anyTile: true, missingMask };
      }

      // Uniform 1x1 swatch (or solid fallback): still skips Pass 2 completely!
      for (let ty = 0; ty < tileCount; ty++) {
        const wy = wy0 + ty;
        const dy = ty * tilePx;
        for (let tx = 0; tx < tileCount; tx++) {
          missingMask |= this._drawTileSwatch(ctx, info, wx0 + tx, wy, tx * tilePx, dy, tilePx, entityPages);
        }
      }
      if (info.isWater && onWaterLayerDone) {
        missingMask |= onWaterLayerDone(ctx);
      }
      return { anyTile: true, missingMask };
    }

    const palLen = palette.length;
    const scratch = this._getScratch(tilePx);
    const nbrTids = this._nbrTids;
    const primShapes = this._primShapes;
    const primDirs = this._primDirs;
    const higherIds = this._higherIds;
    const drawOps = this._drawOps;

    // Detect if chunk contains any water tile (or water in row ty=-1 that might overhang onto water)
    let anyWater = false;
    for (let ty = 0; ty < tileCount && !anyWater; ty++) {
      const rowOff = (ty + 1) * stride + 1;
      for (let tx = 0; tx < tileCount; tx++) {
        const tid = buf[rowOff + tx];
        if (tid >= 0 && tid < palLen && palette[tid].isWater) {
          anyWater = true;
          break;
        }
      }
    }

    // Helper to read 8 neighbor tile IDs for `(tx, ty)` (handling ty=-1 overhang via store.getTileAt)
    const fillNeighbors = (tx, ty, idx, overhangOnly) => {
      if (overhangOnly) {
        const wx = wx0 + tx;
        const wy = wy0 + ty;
        nbrTids[0] = store.getTileAt(wx, wy - 1);
        nbrTids[1] = buf[idx + 1];
        nbrTids[2] = buf[idx + stride];
        nbrTids[3] = buf[idx - 1];
        nbrTids[4] = store.getTileAt(wx + 1, wy - 1);
        nbrTids[5] = buf[idx + stride + 1];
        nbrTids[6] = buf[idx + stride - 1];
        nbrTids[7] = store.getTileAt(wx - 1, wy - 1);
      } else {
        nbrTids[0] = buf[idx - stride];
        nbrTids[1] = buf[idx + 1];
        nbrTids[2] = buf[idx + stride];
        nbrTids[3] = buf[idx - 1];
        nbrTids[4] = buf[idx - stride + 1];
        nbrTids[5] = buf[idx + stride + 1];
        nbrTids[6] = buf[idx + stride - 1];
        nbrTids[7] = buf[idx - stride - 1];
      }
    };

    const chunkOps = this._chunkOps;

    // LAYER A: WATER LAYER (base water + water<->deepwater + underwater shoreline backgrounds + foam + water_reflections)
    // Drawn BEFORE all land tiles so overhanging th=2 seabed shadows & reflections NEVER bleed onto adjacent land!
    if (anyWater) {
      missingMask |= this._drawBaseLayerSubBlocks(ctx, buf, stride, tileCount, wx0, wy0, tilePx, palette, entityPages, true);

      chunkOps.length = 0;
      let poolIdxA = 0;
      for (let ty = -1; ty < tileCount; ty++) {
        const wy = wy0 + ty;
        const overhangOnly = ty < 0;
        const rowBase = (ty + 1) * stride + 1;
        for (let tx = 0; tx < tileCount; tx++) {
          const idx = rowBase + tx;
          const tid = buf[idx];
          if (tid < 0 || tid >= palLen) continue;
          const tInfo = palette[tid];
          if (!tInfo.isWater) continue;

          fillNeighbors(tx, ty, idx, overhangOnly);
          if (
            nbrTids[0] === tid && nbrTids[1] === tid && nbrTids[2] === tid && nbrTids[3] === tid &&
            nbrTids[4] === tid && nbrTids[5] === tid && nbrTids[6] === tid && nbrTids[7] === tid
          ) {
            continue;
          }

          const tPri = tInfo.pri;
          higherIds.length = 0;
          for (let k = 0; k < 8; k++) {
            const ntid = nbrTids[k];
            if (ntid < 0 || ntid === tid || ntid >= palLen) continue;
            if (palette[ntid].pri <= tPri) continue;
            let seen = false;
            for (let j = 0; j < higherIds.length; j++) {
              if (higherIds[j] === ntid) { seen = true; break; }
            }
            if (!seen) higherIds.push(ntid);
          }
          if (higherIds.length === 0) continue;
          if (higherIds.length > 1) higherIds.sort((a, b) => palette[a].pri - palette[b].pri);

          const wx = wx0 + tx;
          const varSeed = hash2D(wx, wy);

          for (let hi = 0; hi < higherIds.length; hi++) {
            const hTid = higherIds[hi];
            const hInfo = palette[hTid];
            const useWaterTrans = !hInfo.isWater && hInfo.wt !== null;
            const isWaterBlend = hInfo.isWater;
            if (overhangOnly && !useWaterTrans) continue;

            let mask8 = 0;
            for (let k = 0; k < 8; k++) {
              const ntid = nbrTids[k];
              if (ntid < 0 || ntid >= palLen) continue;
              const nInfo = palette[ntid];
              if (
                nInfo.pri >= hInfo.pri ||
                (hInfo.merges && nInfo.name === hInfo.merges) ||
                (nInfo.merges && nInfo.merges === hInfo.name)
              ) {
                mask8 |= 1 << k;
              }
            }
            if (mask8 === 0) continue;
            const pCount = decomposeMask(mask8, primShapes, primDirs);
            if (pCount === 0) continue;

            for (let pi = 0; pi < pCount; pi++) {
              const sh = primShapes[pi];
              const dir = primDirs[pi];
              const seed = (varSeed + pi * 17) >>> 0;
              if (isWaterBlend && !overhangOnly) {
                poolIdxA = this._pushChunkStripOps(chunkOps, poolIdxA, hInfo.waterBlendMask, sh, dir, hInfo.pri, 1, hTid, hInfo, seed, tx, ty, false);
              } else if (useWaterTrans) {
                if (hInfo.wt.b) {
                  poolIdxA = this._pushChunkStripOps(chunkOps, poolIdxA, hInfo.wt.b, sh, dir, 5000 + hInfo.pri, 0, hTid, hInfo, seed, tx, ty, overhangOnly);
                }
                if (!overhangOnly && tInfo.ec2 && hInfo.wt.m) {
                  poolIdxA = this._pushChunkStripOps(chunkOps, poolIdxA, hInfo.wt.m, sh, dir, 4000 + hInfo.pri, 3, tid, tInfo, seed, tx, ty, false);
                }
              }
            }
          }
        }
      }
      missingMask |= this._executeChunkOps(ctx, chunkOps, scratch, wx0, wy0, tileCount, tilePx, entityPages);

      // Stamp static `water_reflection` sprites cleanly onto water before land tiles occlude dry ground!
      if (onWaterLayerDone) {
        missingMask |= onWaterLayerDone(ctx);
      }
    }

    // LAYER B: LAND BASE SWATCHES + BATCHED GROUND-TO-GROUND TRANSITIONS + WATER SHORELINE MASKS & OVERLAYS
    missingMask |= this._drawBaseLayerSubBlocks(ctx, buf, stride, tileCount, wx0, wy0, tilePx, palette, entityPages, false);

    chunkOps.length = 0;
    let poolIdxB = 0;
    for (let ty = -1; ty < tileCount; ty++) {
      const wy = wy0 + ty;
      const overhangOnly = ty < 0;
      const rowBase = (ty + 1) * stride + 1;

      for (let tx = 0; tx < tileCount; tx++) {
        const idx = rowBase + tx;
        const tid = buf[idx];
        if (tid < 0 || tid >= palLen) continue;
        const tInfo = palette[tid];
        if (overhangOnly && !tInfo.isWater) continue;

        fillNeighbors(tx, ty, idx, overhangOnly);
        if (
          nbrTids[0] === tid && nbrTids[1] === tid && nbrTids[2] === tid && nbrTids[3] === tid &&
          nbrTids[4] === tid && nbrTids[5] === tid && nbrTids[6] === tid && nbrTids[7] === tid
        ) {
          continue;
        }

        const tPri = tInfo.pri;
        higherIds.length = 0;
        for (let k = 0; k < 8; k++) {
          const ntid = nbrTids[k];
          if (ntid < 0 || ntid === tid || ntid >= palLen) continue;
          const nInfo = palette[ntid];
          if (nInfo.pri <= tPri) continue;
          if (tInfo.isWater && nInfo.isWater) continue; // water-to-water already painted in Layer A
          let seen = false;
          for (let j = 0; j < higherIds.length; j++) {
            if (higherIds[j] === ntid) { seen = true; break; }
          }
          if (!seen) higherIds.push(ntid);
        }
        if (higherIds.length === 0) continue;

        if (higherIds.length > 1) {
          higherIds.sort((a, b) => palette[a].pri - palette[b].pri);
        }

        const wx = wx0 + tx;
        const varSeed = hash2D(wx, wy);

        for (let hi = 0; hi < higherIds.length; hi++) {
          const hTid = higherIds[hi];
          const hInfo = palette[hTid];
          const useWaterTrans = tInfo.isWater && !hInfo.isWater && hInfo.wt !== null;
          if (overhangOnly && !useWaterTrans) continue;

          let mask8 = 0;
          for (let k = 0; k < 8; k++) {
            const ntid = nbrTids[k];
            if (ntid < 0 || ntid >= palLen) continue;
            const nInfo = palette[ntid];
            if (
              nInfo.pri >= hInfo.pri &&
              (nInfo.lg >= hInfo.lg || tInfo.isWater)
            ) {
              mask8 |= 1 << k;
            } else if (
              (hInfo.merges && nInfo.name === hInfo.merges) ||
              (nInfo.merges && nInfo.merges === hInfo.name)
            ) {
              mask8 |= 1 << k;
            }
          }
          if (mask8 === 0) continue;

          const pCount = decomposeMask(mask8, primShapes, primDirs);
          if (pCount === 0) continue;

          const maskSet = useWaterTrans ? hInfo.wt.m : hInfo.gtMask;
          const ovSet = useWaterTrans ? hInfo.wt.o : hInfo.gtOv;
          const bgSet = useWaterTrans ? null : hInfo.gtBg;

          for (let pi = 0; pi < pCount; pi++) {
            const sh = primShapes[pi];
            const dir = primDirs[pi];
            const seed = (varSeed + pi * 17) >>> 0;

            if (!overhangOnly && bgSet) {
              poolIdxB = this._pushChunkStripOps(chunkOps, poolIdxB, bgSet, sh, dir, hInfo.pri - 0.25, 0, hTid, hInfo, seed, tx, ty, false);
            }
            if (!overhangOnly && maskSet) {
              // Globally sort all shoreline masks before all shoreline overlays across mixed land neighbors
              const mPri = useWaterTrans ? (10000 + hInfo.pri) : hInfo.pri;
              poolIdxB = this._pushChunkStripOps(chunkOps, poolIdxB, maskSet, sh, dir, mPri, 1, hTid, hInfo, seed, tx, ty, false);
            }
            if (ovSet) {
              const oPri = useWaterTrans ? (20000 + hInfo.pri + 0.5) : (hInfo.pri + hInfo.oo + 0.5);
              poolIdxB = this._pushChunkStripOps(chunkOps, poolIdxB, ovSet, sh, dir, oPri, 2, hTid, hInfo, seed, tx, ty, overhangOnly);
            }
          }
        }
      }
    }
    missingMask |= this._executeChunkOps(ctx, chunkOps, scratch, wx0, wy0, tileCount, tilePx, entityPages);

    return { anyTile: true, missingMask };
  }
}
