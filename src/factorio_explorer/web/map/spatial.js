/**
 * Spatial region streamer, 32x32 chunk cell indexer, static sprite pre-resolver,
 * and O(1)-cell click/hover hit-tester for factory-map.
 */

// Higher hit priority wins when overlapping entities share a tile (e.g., inserter/train over rail/belt)
const HIT_PRIORITY = {
  locomotive: 95,
  "cargo-wagon": 95,
  "fluid-wagon": 95,
  "artillery-wagon": 95,
  "infinity-cargo-wagon": 95,
  car: 92,
  "spider-vehicle": 92,
  "assembling-machine": 90,
  furnace: 90,
  "rocket-silo": 90,
  "logistic-container": 88,
  container: 88,
  "infinity-container": 88,
  "linked-container": 88,
  "storage-tank": 86,
  "train-stop": 86,
  roboport: 85,
  beacon: 84,
  lab: 84,
  "mining-drill": 84,
  "arithmetic-combinator": 83,
  "decider-combinator": 83,
  "constant-combinator": 83,
  "selector-combinator": 83,
  "display-panel": 82,
  "programmable-speaker": 82,
  reactor: 82,
  boiler: 80,
  generator: 80,
  "offshore-pump": 80,
  pump: 78,
  valve: 78,
  accumulator: 76,
  "solar-panel": 75,
  radar: 75,
  "electric-pole": 74,
  "power-switch": 74,
  inserter: 72,
  splitter: 70,
  "lane-splitter": 70,
  loader: 70,
  "loader-1x1": 70,
  "underground-belt": 65,
  "pipe-to-ground": 64,
  "rail-signal": 62,
  "rail-chain-signal": 62,
  "rail-support": 60,
  "rail-ramp": 55,
  "transport-belt": 45,
  pipe: 44,
  "heat-pipe": 43,
  lamp: 42,
  wall: 40,
  gate: 42,
  "straight-rail": 30,
  "curved-rail-a": 30,
  "curved-rail-b": 30,
  "half-diagonal-rail": 30,
  "legacy-straight-rail": 30,
  "legacy-curved-rail": 30,
  "elevated-straight-rail": 58,
  "elevated-curved-rail-a": 58,
  "elevated-curved-rail-b": 58,
  "elevated-half-diagonal-rail": 58,
};

/**
 * Collision-free exact integer key for 2D chunk/cell coordinates (valid for [-32768..32767]).
 * Eliminates template-string allocations on hot tile & spatial cell Map lookups.
 */
export function chunkKey(cx, cy) {
  return (cx + 32768) + (cy + 32768) * 65536;
}

function hash2DLocal(ix, iy) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return (h ^ (h >>> 16)) >>> 0;
}

const ROLLING_STOCK_TYPES = new Set([
  "locomotive",
  "cargo-wagon",
  "fluid-wagon",
  "artillery-wagon",
  "infinity-cargo-wagon",
]);

function getRollingStockOrient(ex, dir) {
  if (ex && Array.isArray(ex.dd) && typeof ex.dd[2] === "number") {
    return ex.dd[2];
  }
  if (ex && typeof ex.o === "number") {
    return ex.o;
  }
  return (dir || 0) / 16;
}

function parseTintColor(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    if (raw[0] !== "#") return null;
    if (raw.length === 7) {
      const r = parseInt(raw.slice(1, 3), 16) / 255;
      const g = parseInt(raw.slice(3, 5), 16) / 255;
      const b = parseInt(raw.slice(5, 7), 16) / 255;
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
      return { rgba: [r, g, b, 1], key: raw.toLowerCase() };
    }
    if (raw.length === 9) {
      const r = parseInt(raw.slice(1, 3), 16) / 255;
      const g = parseInt(raw.slice(3, 5), 16) / 255;
      const b = parseInt(raw.slice(5, 7), 16) / 255;
      const a = parseInt(raw.slice(7, 9), 16) / 255;
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) return null;
      return { rgba: [r, g, b, a], key: raw.toLowerCase() };
    }
    return null;
  }
  if (Array.isArray(raw) && raw.length >= 3) {
    const r = Math.max(0, Math.min(1, Number(raw[0]) || 0));
    const g = Math.max(0, Math.min(1, Number(raw[1]) || 0));
    const b = Math.max(0, Math.min(1, Number(raw[2]) || 0));
    const a = raw.length >= 4 ? Math.max(0, Math.min(1, Number(raw[3]))) : 1;
    const ri = Math.round(r * 255);
    const gi = Math.round(g * 255);
    const bi = Math.round(b * 255);
    const ai = Math.round(a * 255);
    const hex =
      "#" +
      ri.toString(16).padStart(2, "0") +
      gi.toString(16).padStart(2, "0") +
      bi.toString(16).padStart(2, "0") +
      (ai < 255 ? ai.toString(16).padStart(2, "0") : "");
    return { rgba: [r, g, b, a], key: hex };
  }
  return null;
}

function isHorizontalRollingStock(etype, ex) {
  if (!ex || !ROLLING_STOCK_TYPES.has(etype)) {
    return false;
  }
  const orient = Array.isArray(ex.dd) && typeof ex.dd[2] === "number" ? ex.dd[2] : ex.o;
  if (typeof orient !== "number") return false;
  const mod = ((orient % 0.5) + 0.5) % 0.5;
  return mod >= 0.125 && mod <= 0.375;
}

function resolveSpriteKey(vmap, etype, dir, ex, variantSuffix, isMirrored = false, rsAngles = 16, orientOverride = null, isGhost = false) {
  if (!vmap) return null;
  if (variantSuffix) {
    if (etype === "underground-belt") {
      const ug = ex && ex.ug ? ex.ug : "i";
      return (
        vmap[`d${dir}_${ug}${variantSuffix}`] ||
        vmap[`d${dir}_i${variantSuffix}`] ||
        vmap[`d0_i${variantSuffix}`] ||
        null
      );
    }
    if (etype === "loader" || etype === "loader-1x1" || etype === "linked-belt") {
      const ld = ex && ex.ld_t ? ex.ld_t : "i";
      return (
        vmap[`d${dir}_${ld}${variantSuffix}`] ||
        vmap[`d${dir}_i${variantSuffix}`] ||
        (variantSuffix === "_top" ? vmap.default || null : null)
      );
    }
    return vmap[`d${dir}${variantSuffix}`] || vmap[`d${Math.floor(dir / 2) * 2}${variantSuffix}`] || null;
  }
  if (etype === "transport-belt") {
    const shape = ex && ex.bs ? ex.bs : "s";
    return vmap[`d${dir}_${shape}`] || vmap[`d${dir}_s`] || vmap.d0_s || null;
  }
  if (etype === "underground-belt") {
    const ug = ex && ex.ug ? ex.ug : "i";
    return vmap[`d${dir}_${ug}_top`] || vmap[`d${dir}_${ug}`] || vmap[`d${dir}_i`] || vmap.d0_i || null;
  }
  if (etype === "pipe" || etype === "infinity-pipe" || etype === "heat-pipe") {
    if (ex && ex.pw && etype !== "heat-pipe") {
      return vmap[`m${dir}_w`] || vmap[`m${dir}`] || vmap.m0 || vmap.default || null;
    }
    return vmap[`m${dir}`] || vmap.m0 || vmap.default || null;
  }
  if (etype === "wall") {
    const wmask = (dir >> 1) & 7;
    return vmap[`w${wmask}`] || vmap.w0 || vmap.default || null;
  }
  if (etype === "rail-signal" || etype === "rail-chain-signal") {
    const elTag = ex && ex.rl === 1 ? "_el" : "";
    if (!isGhost && ex && typeof ex.sst === "number") {
      const sk = vmap[`d${dir}${elTag}_s${ex.sst}`] || vmap[`d${dir}_s${ex.sst}`];
      if (sk) return sk;
    }
    return (
      vmap[`d${dir}${elTag}_s0`] ||
      vmap[`d${dir}${elTag}`] ||
      vmap[`d${dir}_s0`] ||
      vmap[`d${dir}`] ||
      vmap.d0_s0 ||
      vmap.d0 ||
      vmap.default ||
      null
    );
  }
  if (etype === "cliff") {
    return (ex && ex.co && vmap[`o_${ex.co}`]) || vmap.default || null;
  }
  if (etype === "gate" && ex && ex.gr) {
    const grk = vmap[`d${dir}_r`];
    if (grk) return grk;
  }
  if (ROLLING_STOCK_TYPES.has(etype)) {
    const orient = typeof orientOverride === "number" ? orientOverride : getRollingStockOrient(ex, dir);
    if (!isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 4 && ex.dd[3] > 0.05 && ex.dd[3] < 2.95) {
      const slIdx = Math.round((((orient % 1) + 1) % 1) * 16) % 16;
      if (vmap[`sl${slIdx}`]) return vmap[`sl${slIdx}`];
    }
    const n = rsAngles > 0 ? rsAngles : 16;
    const ridx = Math.round((((orient % 1) + 1) % 1) * n) % n;
    return vmap[`r${ridx}`] || vmap.r0 || vmap.default || null;
  }
  if (etype === "construction-robot" || etype === "logistic-robot") {
    const orient = ex && typeof ex.o === "number" ? ex.o : dir / 16;
    const ridx = Math.round((((orient % 1) + 1) % 1) * 16) % 16;
    if (ex && ex.cg && vmap[`r${ridx}_c`]) return vmap[`r${ridx}_c`];
    return vmap[`r${ridx}`] || vmap.r0 || vmap.default || null;
  }
  if (etype === "car") {
    const orient = ex && typeof ex.o === "number" ? ex.o : dir / 16;
    const ridx = Math.round((((orient % 1) + 1) % 1) * 16) % 16;
    return vmap[`r${ridx}`] || vmap.r0 || vmap.default || null;
  }
  if (etype === "character") {
    const orient = ex && typeof ex.o === "number" ? ex.o : 0.5;
    const ridx = Math.round((((orient % 1) + 1) % 1) * 8) % 8;
    const arm = ex && typeof ex.arm === "number" ? ex.arm : 0;
    return vmap[`a${arm}_r${ridx}`] || vmap[`a0_r${ridx}`] || vmap.a0_r4 || vmap.default || null;
  }
  if (etype === "simple-entity" || etype === "corpse" || etype === "rail-remnants" || etype === "fish") {
    if (ex && typeof ex.gv === "number" && vmap[`v${ex.gv}`]) {
      return vmap[`v${ex.gv}`];
    }
    return vmap.v0 || vmap.default || null;
  }
  const dCard = Math.floor(dir / 4) * 4;
  const isWorking = !isGhost && Boolean(ex && (ex.wk || (etype === "power-switch" && ex.ps)));
  if (!isGhost && etype === "mining-drill" && ex && ex.wet) {
    if (isWorking) {
      const wwk = vmap[`d${dir}_wet_wk`] || vmap[`d${dCard}_wet_wk`] || vmap.default_wet_wk || null;
      if (wwk) return wwk;
    }
    const wk = vmap[`d${dir}_wet`] || vmap[`d${dCard}_wet`] || vmap.default_wet || null;
    if (wk) return wk;
  }
  if (!isGhost && etype === "pump" && ex && ex.pwg) {
    const dk = vmap[`d${dir}_dock`] || vmap[`d${dCard}_dock`] || null;
    if (dk) return dk;
  }
  if (isMirrored) {
    if (isWorking) {
      const fwk = vmap[`d${dir}_f_wk`] || vmap[`d${dCard}_f_wk`] || vmap.default_f_wk || null;
      if (fwk) return fwk;
    }
    const fk = vmap[`d${dir}_f`] || vmap[`d${dCard}_f`] || vmap.default_f || null;
    if (fk) return fk;
  }
  if (isWorking) {
    const wk = vmap[`d${dir}_wk`] || vmap[`d${dCard}_wk`] || vmap.default_wk || null;
    if (wk) return wk;
  }
  return vmap[`d${dir}`] || vmap[`d${dCard}`] || vmap.default || vmap.d0 || null;
}

function createEmptyCell(cx, cy) {
  return {
    cx,
    cy,
    decos: null,
    decos0: null,
    decos1: null,
    decos2: null,
    res: [],
    lower: [],
    items: [],
    floor: [],
    trees: [],
    rails: [],
    belts: [],
    ugBelts: [],
    splitters: [],
    pipes: [],
    ground: [],
    buildings: [],
    elevated: [],
    altEnts: [],
    lowZoomAltEnts: [],
    alertEnts: [],
    hitEnts: [],
    redWires: null,
    greenWires: null,
    copperWires: null,
    ghostRedWires: null,
    ghostGreenWires: null,
    ghostCopperWires: null,
  };
}

export class SpatialStore {
  constructor(manifest, prototypes, atlasOrCallback, maybeCallback) {
    this.manifest = manifest;
    this.prototypes = prototypes;
    this.regionSize = manifest.region_size || 256;

    // Support both (manifest, prototypes, atlas, onRegionLoaded) and legacy (manifest, prototypes, onRegionLoaded)
    if (typeof atlasOrCallback === "function") {
      this.atlas = null;
      this.onRegionLoaded = atlasOrCallback;
    } else {
      this.atlas = atlasOrCallback || null;
      this.onRegionLoaded = maybeCallback || null;
    }

    this.surface = null;
    this.availableRegions = new Set();
    this.availableDetails = new Set();
    this.regions = new Map();        // "rx,ry" -> compiled region data + unit map + split wires
    this.chunksByKey = new Map();    // legacy string key "cx,cy" -> Uint16Array(1024)
    this.chunksByIntKey = new Map(); // int chunkKey(cx, cy) -> Uint16Array(1024)
    this.cellsByIntKey = new Map();  // int chunkKey(cx, cy) -> 32x32 entity/ore/tree spatial cell
    this.loadingRegions = new Map();
    this.details = new Map();        // "rx,ry" -> { unitStr: detailObj }
    this.loadingDetails = new Map();
    this.maxRegions = 28;            // LRU cap on loaded 256x256 regions to keep JS heap bounded
    this.regionLoader = null;        // Optional async (rx, ry, surfaceIdx) => compactRegion hook (Phase 4 worker)
    this.collectCompact = false;     // Set true inside bake_worker.js to emit compact main-thread region payloads
    this.searchIndex = null;
    this.maxResHalo = 2;
    this.maxBldHalo = 14;

    this.iconByItemId = [];
    this.itemPicsByItemId = [];
    this.decoByPalId = [];
    this._buildIconLookup();
  }

  _expandHalo(sp, isRes = false) {
    if (!sp) return;
    const reach = Math.max(
      Math.abs(sp.wx || 0),
      Math.abs((sp.wx || 0) + (sp.ww || 0)),
      Math.abs(sp.wy || 0),
      Math.abs((sp.wy || 0) + (sp.wh || 0))
    );
    const needed = Math.min(24, Math.ceil(reach) + 1);
    if (isRes) {
      if (needed > this.maxResHalo) this.maxResHalo = needed;
    } else if (needed > this.maxBldHalo) {
      this.maxBldHalo = needed;
    }
  }

  _buildIconLookup() {
    const itemIds = this.prototypes && this.prototypes.item_ids ? this.prototypes.item_ids : [];
    const icons = this.atlas && this.atlas.icons ? this.atlas.icons : null;
    const itemPics = this.atlas && this.atlas.item_pictures ? this.atlas.item_pictures : null;
    this.iconByItemId = new Array(itemIds.length);
    this.itemPicsByItemId = new Array(itemIds.length);
    for (let i = 0; i < itemIds.length; i++) {
      const nm = itemIds[i];
      this.iconByItemId[i] = icons ? icons[`item:${nm}`] || null : null;
      this.itemPicsByItemId[i] = itemPics && itemPics[nm] && itemPics[nm].length ? itemPics[nm] : null;
    }
  }

  setSurface(surface) {
    this.surface = surface;
    this.availableRegions = new Set(surface.regions || []);
    this.availableDetails = new Set(surface.detail_regions || []);
    this.regions.clear();
    this.chunksByKey.clear();
    this.chunksByIntKey.clear();
    this.cellsByIntKey.clear();
    this.loadingRegions.clear();
    this.details.clear();
    this.loadingDetails.clear();
    this.searchIndex = null;
    this.maxResHalo = 2;
    this.maxBldHalo = 14;
    this._buildDecoLookup(surface);
  }

  _buildDecoLookup(surface) {
    const pal = surface && surface.decorative_palette ? surface.decorative_palette : [];
    const decoMeta = this.prototypes && this.prototypes.decoratives ? this.prototypes.decoratives : {};
    const atlasDecos = this.atlas && this.atlas.decoratives ? this.atlas.decoratives : null;
    const sprites = this.atlas && this.atlas.sprites ? this.atlas.sprites : null;
    this.decoByPalId = new Array(pal.length);
    for (let i = 0; i < pal.length; i++) {
      const dname = pal[i];
      const dm = decoMeta[dname] || {};
      const rl = dm.rl || "decorative";
      // 0 = decals/floor (under resources), 1 = decorative (over resources, under rails/belts), 2 = object (over ground/before shadows)
      const rlGroup = (rl === "decals" || rl === "floor" || rl === "ground-patch" || rl === "ground-patch-higher")
        ? 0
        : (rl === "object" || rl === "lower-object" || rl === "lower-object-above-shadow" ? 2 : 1);
      const keys = atlasDecos && atlasDecos[dname] ? atlasDecos[dname] : null;
      let spList = null;
      if (keys && sprites) {
        spList = [];
        for (let k = 0; k < keys.length; k++) {
          const sp = sprites[keys[k]];
          if (sp) spList.push(sp);
        }
        if (spList.length === 0) spList = null;
      }
      this.decoByPalId[i] = spList ? { rlGroup, sprites: spList } : null;
    }
  }

  setRegionLoader(fn) {
    this.regionLoader = typeof fn === "function" ? fn : null;
  }

  regionKey(rx, ry) {
    return `${rx},${ry}`;
  }

  worldToRegion(wx, wy) {
    return [Math.floor(wx / this.regionSize), Math.floor(wy / this.regionSize)];
  }

  getVisibleRegionCoords(minX, minY, maxX, maxY) {
    const rx0 = Math.floor(minX / this.regionSize);
    const ry0 = Math.floor(minY / this.regionSize);
    const rx1 = Math.floor(maxX / this.regionSize);
    const ry1 = Math.floor(maxY / this.regionSize);
    const coords = [];
    for (let ry = ry0; ry <= ry1; ry++) {
      for (let rx = rx0; rx <= rx1; rx++) {
        const fname = `r_${rx}_${ry}`;
        if (this.availableRegions.has(fname)) {
          coords.push([rx, ry]);
        }
      }
    }
    return coords;
  }

  getRegion(rx, ry) {
    const key = this.regionKey(rx, ry);
    const reg = this.regions.get(key);
    if (reg) {
      // Touch LRU order
      this.regions.delete(key);
      this.regions.set(key, reg);
      return reg;
    }
    return null;
  }

  evictRegionByKey(key) {
    const reg = this.regions.get(key);
    if (!reg) return false;
    const cellsPerRegion = this.regionSize >> 5; // 8 for 256-tile regions
    this.regions.delete(key);
    this.details.delete(key);
    if (reg.chunks) {
      for (let i = 0; i < reg.chunks.length; i++) {
        const ch = reg.chunks[i];
        this.chunksByKey.delete(`${ch.cx},${ch.cy}`);
        this.chunksByIntKey.delete(chunkKey(ch.cx, ch.cy));
      }
    } else if (reg.chunkCoords) {
      const cc = reg.chunkCoords;
      for (let i = 0; i < cc.length; i += 2) {
        const cx = cc[i];
        const cy = cc[i + 1];
        this.chunksByKey.delete(`${cx},${cy}`);
        this.chunksByIntKey.delete(chunkKey(cx, cy));
      }
    }
    const baseCx = reg.rx * cellsPerRegion;
    const baseCy = reg.ry * cellsPerRegion;
    for (let dy = 0; dy < cellsPerRegion; dy++) {
      for (let dx = 0; dx < cellsPerRegion; dx++) {
        this.cellsByIntKey.delete(chunkKey(baseCx + dx, baseCy + dy));
      }
    }
    return true;
  }

  /**
   * Evict least-recently-used 256x256 regions (and their owned 32x32 tile grids & spatial cells)
   * beyond `this.maxRegions`, keeping any region key in `keepKeys`.
   */
  evictRegions(keepKeys = null, outEvictedKeys = null) {
    if (this.regions.size <= this.maxRegions) return 0;
    let evicted = 0;
    for (const key of this.regions.keys()) {
      if (this.regions.size <= this.maxRegions) break;
      if (keepKeys && keepKeys.has(key)) continue;
      if (this.evictRegionByKey(key)) {
        if (outEvictedKeys) outEvictedKeys.push(key);
        evicted++;
      }
    }
    return evicted;
  }

  getChunkGrid(cx, cy) {
    return this.chunksByIntKey.get(chunkKey(cx, cy)) || null;
  }

  getCell(cx, cy) {
    return this.cellsByIntKey.get(chunkKey(cx, cy)) || null;
  }

  _getOrCreateCell(cx, cy) {
    const k = chunkKey(cx, cy);
    let cell = this.cellsByIntKey.get(k);
    if (!cell) {
      cell = createEmptyCell(cx, cy);
      this.cellsByIntKey.set(k, cell);
    }
    return cell;
  }

  /**
   * O(1) tile palette ID lookup across loaded 32x32 chunks and regions.
   * Returns -1 when the chunk containing `(wx, wy)` is not loaded or out of bounds.
   */
  getTileAt(wx, wy) {
    const grid = this.chunksByIntKey.get(chunkKey(wx >> 5, wy >> 5));
    if (!grid) return -1;
    return grid[((wy & 31) << 5) | (wx & 31)];
  }

  ensureRegion(rx, ry) {
    if (!this.surface) return Promise.resolve(null);
    const key = this.regionKey(rx, ry);
    if (this.regions.has(key)) return Promise.resolve(this.regions.get(key));
    const fname = `r_${rx}_${ry}`;
    if (!this.availableRegions.has(fname)) return Promise.resolve(null);
    if (this.loadingRegions.has(key)) return this.loadingRegions.get(key);

    const sidx = this.surface.index;
    if (this.regionLoader) {
      const promise = Promise.resolve(this.regionLoader(rx, ry, sidx))
        .then((compact) => {
          if (!this.surface || this.surface.index !== sidx || !compact) {
            this.loadingRegions.delete(key);
            return null;
          }
          const installed = this.installCompactRegion(compact);
          this.loadingRegions.delete(key);
          if (this.onRegionLoaded) this.onRegionLoaded(rx, ry, installed);
          return installed;
        })
        .catch((err) => {
          console.warn("Failed loading region via worker", fname, err);
          this.loadingRegions.delete(key);
          return null;
        });
      this.loadingRegions.set(key, promise);
      return promise;
    }

    const url = `${this.manifest.world_base || "/assets/data/world/"}s${sidx}/${fname}.json`;
    const promise = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
        return res.json();
      })
      .then((raw) => {
        if (!this.surface || this.surface.index !== sidx) return null;
        const prepared = this._prepareRegion(raw);
        this.regions.set(key, prepared);
        for (let i = 0; i < prepared.chunks.length; i++) {
          const ch = prepared.chunks[i];
          this.chunksByKey.set(`${ch.cx},${ch.cy}`, ch.grid);
          this.chunksByIntKey.set(chunkKey(ch.cx, ch.cy), ch.grid);
        }
        this.loadingRegions.delete(key);
        if (this.onRegionLoaded) this.onRegionLoaded(rx, ry, prepared);
        return prepared;
      })
      .catch((err) => {
        console.warn("Failed loading region", fname, err);
        this.loadingRegions.delete(key);
        return null;
      });

    this.loadingRegions.set(key, promise);
    return promise;
  }

  _prepareRegion(raw) {
    const ents = raw.ents || [];
    const byUnit = new Map();
    const entitiesMeta = this.prototypes.entities;
    const variants = this.atlas && this.atlas.entity_variants ? this.atlas.entity_variants : null;
    const entityShadows = this.atlas && this.atlas.entity_shadows ? this.atlas.entity_shadows : null;
    const entityMasks = this.atlas && this.atlas.entity_masks ? this.atlas.entity_masks : null;
    const entityReflections = this.atlas && this.atlas.entity_reflections ? this.atlas.entity_reflections : null;
    const ghostVariants = this.atlas && this.atlas.ghost_variants ? this.atlas.ghost_variants : null;
    const rsAngles = (this.atlas && this.atlas.rolling_stock_angles) || 16;
    const pipePictures = this.atlas && this.atlas.pipe_pictures ? this.atlas.pipe_pictures : null;
    const ghostPipePictures = this.atlas && this.atlas.ghost_pipe_pictures ? this.atlas.ghost_pipe_pictures : null;
    const pipePictureShadows = this.atlas && this.atlas.pipe_picture_shadows ? this.atlas.pipe_picture_shadows : null;
    const pipeCovers = this.atlas && this.atlas.pipe_covers ? this.atlas.pipe_covers : null;
    const ghostPipeCovers = this.atlas && this.atlas.ghost_pipe_covers ? this.atlas.ghost_pipe_covers : null;
    const pipeCoverShadows = this.atlas && this.atlas.pipe_cover_shadows ? this.atlas.pipe_cover_shadows : null;
    const sprites = this.atlas && this.atlas.sprites ? this.atlas.sprites : null;
    const icons = this.atlas && this.atlas.icons ? this.atlas.icons : null;

    const touchedCells = new Set();
    const markCell = (cx, cy) => {
      const cell = this._getOrCreateCell(cx, cy);
      touchedCells.add(cell);
      return cell;
    };
    const compactAlt = this.collectCompact ? [] : null;

    // 1. Pre-resolve & bucket factory entities into 32x32 spatial cells
    for (let i = 0; i < ents.length; i++) {
      const e = ents[i];
      if (e[0]) byUnit.set(e[0], e);
      const proto = entitiesMeta[e[1]];
      if (!proto) continue;

      const et = proto.t || "";
      const x = e[2];
      const y = e[3];
      const dir = e[4] || 0;
      const flags = e[5] || 0;
      const ex = e[6] || null;
      const isGhost = (flags & 2) !== 0;
      const isMirrored = (flags & 1) !== 0;
      const normalVmap = variants ? variants[proto.n] : null;
      const shadowVmap = !isGhost && entityShadows ? entityShadows[proto.n] : null;
      const ghostVmap = isGhost && ghostVariants ? ghostVariants[proto.n] : null;
      const hasGhostSprite = Boolean(ghostVmap);
      const vmap = ghostVmap || normalVmap;

      let sp = null;
      let spShadow = null;
      let spBase = null;
      let spBaseShadow = null;
      let spTop = null;
      let spTopShadow = null;
      let spIntegration = null;
      let spReflection = null;
      let spMask = null;
      let spMaskKey = null;
      let spTopMask = null;
      let spTopMaskKey = null;
      let spDoor = null;
      let spDoorMask = null;
      let spDoorMaskKey = null;
      let spCombSym = null;
      let spGasFlow = null;
      let tintRgba = null;
      let tintKey = null;
      let spArmBase = null;
      let spArmHand = null;
      let spArmHandOpen = null;
      let spArmBaseShadow = null;
      let spArmHandShadow = null;
      let spArmHandOpenShadow = null;
      let spWinBg = null;
      let itemIcon = null;
      let heldIcon = null;
      let cargoIcon = null;
      let fcBehind = null;
      let fcFront = null;

      const isGroundRail =
        et === "straight-rail" || et === "curved-rail-a" || et === "curved-rail-b" ||
        et === "half-diagonal-rail" || et === "legacy-straight-rail" || et === "legacy-curved-rail";
      const isElevatedRail = et.startsWith("elevated-") || et === "rail-ramp";
      const isSplitter = et === "splitter" || et === "lane-splitter";
      const isUnderground = et === "underground-belt";
      const isLoader = et === "loader" || et === "loader-1x1" || et === "linked-belt";
      const isPipe = et === "pipe" || et === "pipe-to-ground" || et === "infinity-pipe" || et === "heat-pipe";
      const isRollingStock = ROLLING_STOCK_TYPES.has(et);
      const isElevatedSignal = (et === "rail-signal" || et === "rail-chain-signal") && Boolean(ex && ex.rl === 1);
      const isFloorEntity =
        (!isElevatedSignal && (et === "rail-signal" || et === "rail-chain-signal")) ||
        et === "gate" ||
        et === "heat-pipe" ||
        et === "solar-panel";
      const isLowerEntity =
        et === "corpse" || et === "rail-remnants" || et === "fish" || et === "tile-ghost";

      let drawX = x;
      let drawY = y;
      let drawO = null;
      let elevH = 0;
      if (isRollingStock) {
        if (!isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 3) {
          drawX = ex.dd[0];
          drawY = ex.dd[1];
          drawO = ex.dd[2];
          elevH = ex.dd.length >= 4 ? (ex.dd[3] || 0) : 0;
        } else {
          drawO = getRollingStockOrient(ex, dir);
          const vss = typeof proto.vss === "number" ? proto.vss : 0;
          if (vss !== 0) {
            const cosA = Math.cos(drawO * Math.PI * 2);
            drawY = y - vss * cosA * cosA;
          }
        }
      }

      if (et === "item-entity" && ex && ex.it && icons) {
        itemIcon = icons[ex.it] || null;
      } else if (et === "inserter" && ex && ex.hs && icons) {
        heldIcon = icons[`item:${ex.hs}`] || null;
      } else if ((et === "construction-robot" || et === "logistic-robot") && ex && ex.cg && icons) {
        cargoIcon = icons[`item:${ex.cg}`] || null;
      }

      if (vmap && sprites) {
        if (isGroundRail || isElevatedRail || isUnderground || isLoader || isSplitter) {
          const bk = resolveSpriteKey(vmap, et, dir, ex, "_base", isMirrored, rsAngles, drawO, isGhost);
          const tk = resolveSpriteKey(vmap, et, dir, ex, "_top", isMirrored, rsAngles, drawO, isGhost);
          spBase = bk ? sprites[bk] || null : null;
          spTop = tk ? sprites[tk] || null : null;
          if (shadowVmap) {
            const bsk = resolveSpriteKey(shadowVmap, et, dir, ex, "_base", isMirrored, rsAngles, drawO, isGhost);
            const tsk = resolveSpriteKey(shadowVmap, et, dir, ex, "_top", isMirrored, rsAngles, drawO, isGhost);
            spBaseShadow = bsk ? sprites[bsk] || null : null;
            spTopShadow = tsk ? sprites[tsk] || null : null;
          }
        } else {
          const k = resolveSpriteKey(vmap, et, dir, ex, "", isMirrored, rsAngles, drawO, isGhost);
          sp = k ? sprites[k] || null : null;
          if (shadowVmap) {
            const sk = resolveSpriteKey(shadowVmap, et, dir, ex, "", isMirrored, rsAngles, drawO, isGhost);
            spShadow = sk ? sprites[sk] || null : null;
          }
          if (et === "train-stop") {
            const tk = resolveSpriteKey(vmap, et, dir, ex, "_top", isMirrored, rsAngles, drawO, isGhost) || vmap.default_top || null;
            spTop = tk ? sprites[tk] || null : null;
            if (shadowVmap) {
              const tsk = resolveSpriteKey(shadowVmap, et, dir, ex, "_top", isMirrored, rsAngles, drawO, isGhost) || shadowVmap.default_top || null;
              spTopShadow = tsk ? sprites[tsk] || null : null;
            }
          }
          if (et === "inserter") {
            spArmBase = vmap.arm_base ? sprites[vmap.arm_base] || null : null;
            spArmHand = vmap.arm_hand ? sprites[vmap.arm_hand] || null : null;
            spArmHandOpen = vmap.arm_hand_open ? sprites[vmap.arm_hand_open] || null : null;
            if (shadowVmap) {
              spArmBaseShadow = shadowVmap.arm_base ? sprites[shadowVmap.arm_base] || null : null;
              spArmHandShadow = shadowVmap.arm_hand ? sprites[shadowVmap.arm_hand] || null : null;
              spArmHandOpenShadow = shadowVmap.arm_hand_open ? sprites[shadowVmap.arm_hand_open] || null : null;
            }
          }
          if (!isGhost && normalVmap) {
            const dCardInt = Math.floor(dir / 4) * 4;
            const intKey = normalVmap[`d${dir}_int`] || normalVmap[`d${dCardInt}_int`] || normalVmap.default_int || null;
            if (intKey) spIntegration = sprites[intKey] || null;

            if ((et === "pipe" || et === "infinity-pipe") && ex && ex.pw) {
              const bgKey = normalVmap[`m${dir}_bg`];
              spWinBg = bgKey ? sprites[bgKey] || null : null;
              if (normalVmap.gas_flow) spGasFlow = sprites[normalVmap.gas_flow] || null;
            } else if (et === "storage-tank") {
              if (normalVmap.win_bg) spWinBg = sprites[normalVmap.win_bg] || null;
              if (normalVmap.gas_flow) spGasFlow = sprites[normalVmap.gas_flow] || null;
            } else if ((et === "arithmetic-combinator" || et === "decider-combinator") && ex && ex.op) {
              const symKey = normalVmap[`sym_${ex.op}_d${dCardInt}`] || normalVmap[`sym_${ex.op}_d${dir}`] || null;
              if (symKey) spCombSym = sprites[symKey] || null;
            } else if (et === "cargo-wagon" && ex && ex.cwo) {
              const dKey = isHorizontalRollingStock(et, ex) ? "door_h" : "door_v";
              if (normalVmap[dKey]) spDoor = sprites[normalVmap[dKey]] || null;
            }
          }
        }
      } else if (shadowVmap && sprites) {
        const sk = resolveSpriteKey(shadowVmap, et, dir, ex, "", isMirrored, rsAngles, drawO, isGhost);
        spShadow = sk ? sprites[sk] || null : null;
      }

      if (!isGhost && entityMasks && sprites) {
        const mmap = entityMasks[proto.n];
        if (mmap) {
          const mk = resolveSpriteKey(mmap, et, dir, ex, "", isMirrored, rsAngles, drawO, isGhost);
          const tmk = et === "train-stop"
            ? (resolveSpriteKey(mmap, et, dir, ex, "_top", isMirrored, rsAngles, drawO, isGhost) || mmap.default_top || null)
            : null;
          const dmk = (et === "cargo-wagon" && ex && ex.cwo)
            ? (mmap[isHorizontalRollingStock(et, ex) ? "door_h" : "door_v"] || null)
            : null;
          if ((mk && sprites[mk]) || (tmk && sprites[tmk]) || (dmk && sprites[dmk])) {
            const parsedTint = parseTintColor((ex && ex.col) || proto.dc);
            if (parsedTint) {
              if (mk && sprites[mk]) {
                spMask = sprites[mk];
                spMaskKey = mk;
              }
              if (tmk && sprites[tmk]) {
                spTopMask = sprites[tmk];
                spTopMaskKey = tmk;
              }
              if (dmk && sprites[dmk]) {
                spDoorMask = sprites[dmk];
                spDoorMaskKey = dmk;
              }
              tintRgba = parsedTint.rgba;
              tintKey = parsedTint.key;
            }
          }
        }
      }

      if (!isGhost && entityReflections && sprites) {
        const rmap = entityReflections[proto.n];
        if (rmap && rmap.default) {
          spReflection = sprites[rmap.default] || null;
        }
      }

      this._expandHalo(sp, false);
      this._expandHalo(spShadow, false);
      this._expandHalo(spTop, false);
      this._expandHalo(spTopShadow, false);
      this._expandHalo(spBaseShadow, false);

      // Pre-resolve static `pipe_picture` (kind=0) and unconnected `pipe_covers` (kind=1) sprites
      if (ex && ex.fc && ex.fc.length && sprites) {
        for (let fi = 0; fi < ex.fc.length; fi++) {
          const row = ex.fc[fi];
          const outDir = row[2];
          const kind = row[3];
          const setId = row[4];
          const sdo = row[5] || 0;
          const dKey = `d${outDir}`;
          let gSet = null;
          let nSet = null;
          let shSet = null;
          if (kind === 0) {
            gSet = isGhost && ghostPipePictures ? ghostPipePictures[setId] : null;
            nSet = pipePictures ? pipePictures[setId] : null;
            shSet = !isGhost && pipePictureShadows ? pipePictureShadows[setId] : null;
          } else {
            gSet = isGhost && ghostPipeCovers ? ghostPipeCovers[setId] : null;
            nSet = pipeCovers ? pipeCovers[setId] : null;
            shSet = !isGhost && pipeCoverShadows ? pipeCoverShadows[setId] : null;
          }
          const usedGhost = Boolean(gSet && gSet[dKey]);
          const skey = usedGhost ? gSet[dKey] : (nSet ? nSet[dKey] : null);
          const fsp = skey ? sprites[skey] || null : null;
          const shKey = shSet ? shSet[dKey] : null;
          const fspShadow = shKey ? sprites[shKey] || null : null;
          if (!fsp && !fspShadow) continue;
          const item = { dx: row[0], dy: row[1], sp: fsp, spShadow: fspShadow, hasGhostSprite: usedGhost };
          if (sdo < 0) {
            if (!fcBehind) fcBehind = [];
            fcBehind.push(item);
          } else {
            if (!fcFront) fcFront = [];
            fcFront.push(item);
          }
        }
      }

      // Pre-resolve dynamic Alt-mode icon entries, grids, modules, splitters & building fluid ports
      let altIcon = null;
      let altQuality = null;
      let altItems = null;
      let altModules = null;
      let altFilters = null;
      let altBlacklist = false;
      let altSplitter = null;
      let fluidPorts = null;
      let hasAlt = false;
      let hasAltOrStatus = false;
      let altMinPpt = 4;
      let minEffectiveAltPpt = Infinity;
      const isPipeLikeAlt = et === "pipe" || et === "infinity-pipe" || et === "pipe-to-ground";
      const isSmallOverlayOk =
        et === "mining-drill" || et === "arithmetic-combinator" || et === "decider-combinator" ||
        et === "splitter" || et === "lane-splitter" || et === "inserter";
      const altTileW = proto.bw || 1;
      const altTileH = proto.bh || 1;
      const altMinTile = altTileW < altTileH ? altTileW : altTileH;
      const altIds = proto.ids || null;
      const baseDimPpt = isSmallOverlayOk ? 0 : (isPipeLikeAlt ? 8 : 10) / altMinTile;
      const noteAltPpt = (p) => {
        if (p < minEffectiveAltPpt) minEffectiveAltPpt = p;
      };
      if (et !== "item-entity" && !isLowerEntity) {
        if (ex) {
          let iconKey = null;
          if (ex.rcp) {
            iconKey = `recipe:${ex.rcp}`;
            if (ex.rq && icons) altQuality = icons[`quality:${ex.rq}`] || null;
          } else if (isSplitter && ex.sp) {
            const spArr = ex.sp;
            altSplitter = {
              inSide: spArr[0] || "",
              outSide: spArr[1] || "",
              filterIcon: spArr[2] && icons ? icons[`item:${spArr[2]}`] || null : null,
              filterQual: spArr[3] && icons ? icons[`quality:${spArr[3]}`] || null : null,
            };
            if (altSplitter.inSide || altSplitter.outSide || altSplitter.filterIcon) {
              hasAlt = true;
              hasAltOrStatus = true;
              noteAltPpt(10);
            }
          } else if (et === "inserter" && ex.flt && ex.flt.length) {
            if (icons) {
              const fltIcons = [];
              for (let fi = 0; fi < ex.flt.length; fi++) {
                const ic = icons[`item:${ex.flt[fi]}`];
                if (ic) fltIcons.push(ic);
              }
              if (fltIcons.length) {
                altFilters = fltIcons;
                altBlacklist = Boolean(ex.bl_f);
                hasAlt = true;
                hasAltOrStatus = true;
                noteAltPpt(12);
              }
            }
          } else if (ex.its && ex.its.length && icons) {
            const resolved = [];
            for (let ii = 0; ii < ex.its.length; ii++) {
              const entry = ex.its[ii];
              const k = Array.isArray(entry) ? entry[0] : entry;
              const q = Array.isArray(entry) && entry.length > 1 ? entry[1] : null;
              const ic = icons[k] || null;
              if (ic) {
                resolved.push({
                  icon: ic,
                  qualIcon: q ? icons[`quality:${q}`] || null : null,
                });
              }
            }
            if (resolved.length) {
              altItems = resolved;
              hasAlt = true;
              hasAltOrStatus = true;
              if (resolved.length === 1) {
                const rawScale =
                  altIds && altIds.sc
                    ? altIds.sc
                    : (et === "container" || et === "logistic-container" || et === "infinity-container" || et === "linked-container") && altMinTile <= 1.1
                      ? 0.70
                      : 1.0;
                noteAltPpt(Math.max(baseDimPpt, 6 / (rawScale * 0.85)));
              } else {
                const scaleMany =
                  ((altIds && (altIds.sm || altIds.sc)) ||
                    (et === "lab" ? 1.45 : altMinTile <= 1.1 ? 0.72 : 1.0)) * 0.85;
                const subTiles = resolved.length <= 4 ? scaleMany * 0.46 : scaleMany * 0.36;
                noteAltPpt(Math.max(baseDimPpt, 5 / subTiles));
              }
            }
          } else if (ex.it) {
            iconKey = ex.it;
          } else if (ex.fl) {
            if (et === "storage-tank" || et === "fluid-wagon") {
              iconKey = `fluid:${ex.fl}`;
            } else if ((et === "pipe" || et === "infinity-pipe") && !ex.pw) {
              iconKey = `fluid:${ex.fl}`;
              altMinPpt = 12;
            } else if (et === "pipe-to-ground" && ex.ptg_ic) {
              iconKey = `fluid:${ex.fl}`;
              altMinPpt = 12;
            }
          }
          if (iconKey) {
            altIcon = icons ? icons[iconKey] || null : null;
            if (altIcon) {
              hasAlt = true;
              hasAltOrStatus = true;
              let worldIconTiles;
              if (altIds && altIds.sc) worldIconTiles = altIds.sc * 0.85;
              else if (isPipeLikeAlt) worldIconTiles = 0.50;
              else if (et === "inserter") worldIconTiles = 0.48;
              else if (et === "storage-tank") worldIconTiles = 0.85;
              else if (
                (et === "container" || et === "logistic-container" || et === "infinity-container" || et === "linked-container") &&
                altMinTile <= 1.1
              ) {
                worldIconTiles = 0.70 * 0.85;
              } else {
                worldIconTiles = 0.85;
              }
              noteAltPpt(Math.max(altMinPpt, baseDimPpt, (isPipeLikeAlt ? 5 : 6) / worldIconTiles));
            }
          }
          if (ex.fp && ex.fp.length) {
            fluidPorts = new Array(ex.fp.length);
            for (let fi = 0; fi < ex.fp.length; fi++) {
              const fp = ex.fp[fi];
              fluidPorts[fi] = {
                rx: fp[0],
                ry: fp[1],
                dir: fp[2],
                flow: fp[3],
                icon: fp[4] && icons ? icons[`fluid:${fp[4]}`] || null : null,
              };
            }
            hasAlt = true;
            hasAltOrStatus = true;
            noteAltPpt(12);
          }
          if (ex.mods && ex.mods.length > 0) {
            altModules = new Array(ex.mods.length);
            for (let mi = 0; mi < ex.mods.length; mi++) {
              const rawM = ex.mods[mi];
              const mName = Array.isArray(rawM) ? rawM[0] : rawM;
              const mQual = Array.isArray(rawM) && rawM.length > 1 ? rawM[1] : null;
              altModules[mi] = {
                name: mName,
                icon: icons ? icons[`item:${mName}`] || null : null,
                qualIcon: mQual && icons ? icons[`quality:${mQual}`] || null : null,
              };
            }
            hasAlt = true;
            hasAltOrStatus = true;
            noteAltPpt(24 / altMinTile);
          }
          if (et === "inserter" && ex.ins) {
            hasAlt = true;
            hasAltOrStatus = true;
            noteAltPpt(12);
          }
        }
        if (!isGhost && et === "mining-drill" && proto.vtp && proto.vtp.length >= 2) {
          if (!hasAltOrStatus) altMinPpt = 12;
          hasAlt = true;
          hasAltOrStatus = true;
          noteAltPpt(12);
        } else if (et === "arithmetic-combinator" || et === "decider-combinator") {
          if (!hasAltOrStatus) altMinPpt = 16;
          hasAlt = true;
          hasAltOrStatus = true;
          noteAltPpt(16);
        }
      }
      const hasAlert = Boolean((flags & 48) && et !== "item-entity" && !isLowerEntity);
      if (hasAlert) {
        hasAltOrStatus = true;
      }
      const isLowZoomAlt = hasAlt && minEffectiveAltPpt < 7.0;

      const rec = {
        e,
        proto,
        x,
        y,
        drawX,
        drawY,
        sortY: drawY + (isPipe ? 0.01 : 0),
        sp,
        spShadow,
        spBase,
        spBaseShadow,
        spTop,
        spTopShadow,
        spIntegration,
        spReflection,
        spMask,
        spMaskKey,
        spTopMask,
        spTopMaskKey,
        spDoor,
        spDoorMask,
        spDoorMaskKey,
        spCombSym,
        spGasFlow,
        tintRgba,
        tintKey,
        spArmBase,
        spArmHand,
        spArmHandOpen,
        spArmBaseShadow,
        spArmHandShadow,
        spArmHandOpenShadow,
        spWinBg,
        itemIcon,
        heldIcon,
        cargoIcon,
        fcBehind,
        fcFront,
        hasGhostSprite,
        altIcon,
        altQuality,
        altItems,
        altModules,
        altFilters,
        altBlacklist,
        altSplitter,
        fluidPorts,
        altMinPpt,
        isLowZoomAlt,
      };

      const cx = Math.floor(drawX) >> 5;
      const cy = Math.floor(drawY) >> 5;
      const cell = markCell(cx, cy);
      const pushAltBuckets = () => {
        if (hasAltOrStatus) cell.altEnts.push(rec);
        if (isLowZoomAlt) cell.lowZoomAltEnts.push(rec);
        if (hasAlert) cell.alertEnts.push(rec);
        if (compactAlt && (hasAltOrStatus || isLowZoomAlt || hasAlert)) {
          compactAlt.push({
            i,
            cx,
            cy,
            drawX,
            drawY,
            hasAltOrStatus,
            isLowZoomAlt,
            hasAlert,
            altIcon,
            altQuality,
            altItems,
            altModules,
            altFilters,
            altBlacklist,
            altSplitter,
            fluidPorts,
            altMinPpt,
          });
        }
      };

      if (isGroundRail) {
        cell.rails.push(rec);
      } else if (isLowerEntity) {
        cell.lower.push(rec);
      } else if (et === "item-entity") {
        cell.items.push(rec);
      } else if (et === "transport-belt" || isUnderground || isLoader) {
        cell.belts.push(rec);
        if (isUnderground || isLoader) cell.ugBelts.push(rec);
      } else if (isSplitter) {
        cell.splitters.push(rec);
        cell.buildings.push(rec);
        pushAltBuckets();
      } else if (isFloorEntity) {
        cell.floor.push(rec);
        pushAltBuckets();
      } else if (isElevatedRail || isElevatedSignal || et === "construction-robot" || et === "logistic-robot" || (isRollingStock && elevH > 0.05)) {
        cell.elevated.push(rec);
        pushAltBuckets();
      } else if (et === "simple-entity" || et === "cliff") {
        cell.ground.push(rec);
      } else {
        // Pipes & pipe-to-ground interleave in Y-sorted `buildings` so south pipes overlap building walls!
        cell.buildings.push(rec);
        pushAltBuckets();
      }

      // Register in hitEnts of every 32x32 cell overlapping selection box (+1.5 tile click pad)
      if (!isLowerEntity) {
        let bw = proto.bw || 1;
        let bh = proto.bh || 1;
        if (isHorizontalRollingStock(et, ex) || dir === 4 || dir === 12) {
          const tmp = bw;
          bw = bh;
          bh = tmp;
        }
        const hx0 = Math.floor(drawX - bw * 0.5 - 1.5) >> 5;
        const hx1 = Math.floor(drawX + bw * 0.5 + 1.5) >> 5;
        const hy0 = Math.floor(drawY - bh * 0.5 - 1.5) >> 5;
        const hy1 = Math.floor(drawY + bh * 0.5 + 1.5) >> 5;
        for (let hcy = hy0; hcy <= hy1; hcy++) {
          for (let hcx = hx0; hcx <= hx1; hcx++) {
            this._getOrCreateCell(hcx, hcy).hitEnts.push(rec);
          }
        }
      }
    }

    // 2. Pre-resolve & bucket resources into 32x32 spatial cells
    const rawRes = raw.res || [];
    for (let i = 0; i < rawRes.length; i++) {
      const r = rawRes[i];
      const proto = entitiesMeta[r[0]];
      if (!proto) continue;
      const rx = r[1];
      const ry = r[2];
      const ix = Math.floor(rx);
      const iy = Math.floor(ry);
      const h = hash2DLocal(ix, iy);
      let wx = rx;
      let wy = ry;
      if (proto.rvp && (proto.bw || 1) <= 1.5 && (proto.bh || 1) <= 1.5) {
        wx += (((h >>> 8) & 255) / 255 - 0.5) * 0.22;
        wy += (((h >>> 16) & 255) / 255 - 0.5) * 0.22;
      }

      let sp = null;
      let spShadow = null;
      const vmap = variants ? variants[proto.n] : null;
      const smap = entityShadows ? entityShadows[proto.n] : null;
      if (vmap && sprites) {
        const amt = r[3] || 0;
        const sc = proto.sc;
        const vc = proto.vc || (sc ? sc.length : 1);
        let sIdx = vc - 1;
        if (sc && sc.length > 0) {
          for (let si = 0; si < sc.length; si++) {
            if (amt >= sc[si]) {
              sIdx = si;
              break;
            }
          }
          if (sIdx >= vc) sIdx = vc - 1;
        } else {
          sIdx = amt > 5000 ? 0 : amt > 1500 ? 1 : amt > 400 ? 2 : Math.min(3, vc - 1);
        }
        const fc = proto.fc || 1;
        const vIdx = (r.length >= 5 && r[4] != null) ? (r[4] % fc) : (fc > 1 ? h % fc : 0);
        const skey = vmap[`s${sIdx}_v${vIdx}`] || vmap[`s${sIdx}`] || vmap.s0_v0 || vmap.s0 || vmap.default;
        sp = skey ? sprites[skey] || null : null;
        if (smap) {
          const shKey = smap[`s${sIdx}_v${vIdx}`] || smap[`s${sIdx}`] || smap.s0_v0 || smap.s0 || smap.default;
          spShadow = shKey ? sprites[shKey] || null : null;
        }
      }

      this._expandHalo(sp, true);
      this._expandHalo(spShadow, true);

      const cell = markCell(ix >> 5, iy >> 5);
      cell.res.push({ r, proto, x: rx, y: ry, wx, wy, sp, spShadow });
    }

    // 3. Pre-resolve & bucket trees into 32x32 spatial cells (exact variation gv, foliage color tc, pollution stage ts, water reflection)
    const rawTrees = raw.trees || [];
    for (let i = 0; i < rawTrees.length; i++) {
      const t = rawTrees[i];
      const proto = entitiesMeta[t[0]];
      if (!proto) continue;
      const tx = t[1];
      const ty = t[2];
      const gv = t.length >= 4 && t[3] != null ? t[3] : 0;
      const tc = t.length >= 5 && t[4] != null ? t[4] : 0;
      const ts = t.length >= 6 && t[5] != null ? t[5] : 0;

      const vmap = variants ? variants[proto.n] : null;
      const smap = entityShadows ? entityShadows[proto.n] : null;
      const mmap = entityMasks ? entityMasks[proto.n] : null;
      const rmap = entityReflections ? entityReflections[proto.n] : null;

      const skey = vmap ? (vmap[`v${gv}`] || vmap.v0 || vmap.default || null) : null;
      const sp = skey && sprites ? sprites[skey] || null : null;
      const shKey = smap ? (smap[`v${gv}`] || smap.v0 || smap.default || null) : null;
      const spShadow = shKey && sprites ? sprites[shKey] || null : null;
      const rfKey = rmap ? (rmap[`v${gv}`] || rmap.default || null) : null;
      const spReflection = rfKey && sprites ? sprites[rfKey] || null : null;

      let spMask = null;
      let spMaskKey = null;
      let tintRgba = null;
      let tintKey = null;
      // Tree stage ts >= 3 is leafless/dead; stages 0..2 use leaf frame v{gv} / v{gv}_s1 / v{gv}_s2 tinted by tcols[tc]
      if (mmap && sprites && ts < 3) {
        const mk = (ts > 0 ? mmap[`v${gv}_s${ts}`] : null) || mmap[`v${gv}`] || mmap.v0 || mmap.default || null;
        if (mk && sprites[mk]) {
          const tcols = proto.tcols;
          const rawCol = (Array.isArray(tcols) && tcols.length)
            ? (tcols[tc % tcols.length] || tcols[0])
            : [0.45, 0.58, 0.32, 1];
          const parsed = parseTintColor(rawCol);
          if (parsed) {
            spMask = sprites[mk];
            spMaskKey = mk;
            tintRgba = parsed.rgba;
            tintKey = parsed.key;
          }
        }
      }

      this._expandHalo(sp, false);
      this._expandHalo(spShadow, false);
      this._expandHalo(spMask, false);

      const cell = markCell(Math.floor(tx) >> 5, Math.floor(ty) >> 5);
      cell.trees.push({
        isTree: true,
        proto,
        x: tx,
        y: ty,
        drawX: tx,
        drawY: ty,
        sortY: ty,
        sp,
        spShadow,
        spMask,
        spMaskKey,
        spReflection,
        tintRgba,
        tintKey,
      });
    }

    // 3b. Attach flat decorative arrays per 32x32 chunk cell, pre-split by rlGroup (0=decals, 1=decorative, 2=object)
    const rawDecos = raw.decos || [];
    const decoByPalId = this.decoByPalId;
    for (let i = 0; i < rawDecos.length; i++) {
      const dch = rawDecos[i];
      const cell = this._getOrCreateCell(dch[0], dch[1]);
      const dflat = dch[2];
      cell.decos = dflat;
      if (dflat && dflat.length > 0 && decoByPalId.length > 0) {
        const g0 = [];
        const g1 = [];
        const g2 = [];
        for (let j = 0; j < dflat.length; j += 4) {
          const dpid = dflat[j];
          const dinfo = decoByPalId[dpid];
          if (!dinfo) continue;
          const dest = dinfo.rlGroup === 0 ? g0 : (dinfo.rlGroup === 2 ? g2 : g1);
          dest.push(dpid, dflat[j + 1], dflat[j + 2], dflat[j + 3]);
        }
        cell.decos0 = g0.length ? g0 : null;
        cell.decos1 = g1.length ? g1 : null;
        cell.decos2 = g2.length ? g2 : null;
      }
    }

    // Sort Y-ordered layers inside each touched 32x32 cell once
    const byY = (a, b) => a.y - b.y;
    const bySortY = (a, b) => a.sortY - b.sortY;
    for (const cell of touchedCells) {
      if (cell.lower.length > 1) cell.lower.sort(byY);
      if (cell.floor.length > 1) cell.floor.sort(bySortY);
      if (cell.ground.length > 1) cell.ground.sort(bySortY);
      if (cell.belts.length > 1) cell.belts.sort(byY);
      if (cell.ugBelts.length > 1) cell.ugBelts.sort(byY);
      if (cell.splitters.length > 1) cell.splitters.sort(byY);
      if (cell.pipes.length > 1) cell.pipes.sort(byY);
      if (cell.buildings.length > 1) cell.buildings.sort(bySortY);
      if (cell.trees.length > 1) cell.trees.sort(byY);
      if (cell.elevated.length > 1) cell.elevated.sort(bySortY);
    }

    // 4. Split wires by type (real & ghost) & precompute numeric edgeKey + cross-region flag
    const rawWires = raw.wires || [];
    const wireBuckets = this._bucketWires(rawWires, raw.rx, raw.ry);

    // 5. Pre-decode chunk RLE into Uint16Array(1024) for blazing fast terrain tile rendering
    const decodedChunks = [];
    const rawChunks = raw.chunks || [];
    const chunkCoords = this.collectCompact ? new Int32Array(rawChunks.length * 2) : null;
    for (let ci = 0; ci < rawChunks.length; ci++) {
      const ch = rawChunks[ci];
      const grid = new Uint16Array(1024);
      let idx = 0;
      for (const [tid, cnt] of ch[2]) {
        const end = Math.min(1024, idx + cnt);
        grid.fill(tid, idx, end);
        idx = end;
      }
      decodedChunks.push({ cx: ch[0], cy: ch[1], ox: ch[0] * 32, oy: ch[1] * 32, grid });
      if (chunkCoords) {
        chunkCoords[ci * 2] = ch[0];
        chunkCoords[ci * 2 + 1] = ch[1];
      }
    }

    const prepared = {
      rx: raw.rx,
      ry: raw.ry,
      chunks: decodedChunks,
      ents,
      ...wireBuckets,
      byUnit,
    };
    if (this.collectCompact) {
      prepared.compact = {
        rx: raw.rx,
        ry: raw.ry,
        chunkCoords,
        ents,
        altEntries: compactAlt,
        res: rawRes,
        rawWires,
      };
    }
    return prepared;
  }

  _bucketWires(rawWires, rx, ry) {
    const redWires = [];
    const greenWires = [];
    const copperWires = [];
    const ghostRedWires = [];
    const ghostGreenWires = [];
    const ghostCopperWires = [];
    const rSize = this.regionSize;
    const rxMin = rx * rSize;
    const rxMax = rxMin + rSize;
    const ryMin = ry * rSize;
    const ryMax = ryMin + rSize;

    for (let i = 0; i < rawWires.length; i++) {
      const w = rawWires[i];
      const x1 = w[0];
      const y1 = w[1];
      const x2 = w[2];
      const y2 = w[3];
      const wt = w[4];
      const u1 = w[5] || 0;
      const u2 = w[6] || 0;
      const isGhostWire = Boolean(w[7]);
      const lo = u1 < u2 ? u1 : u2;
      const hi = u1 < u2 ? u2 : u1;
      // Exact IEEE-754 integer key (collision-free up to 33.5M unit numbers)
      const edgeKey = lo * 33554432 + hi;
      const cross =
        x1 < rxMin || x1 >= rxMax || y1 < ryMin || y1 >= ryMax ||
        x2 < rxMin || x2 >= rxMax || y2 < ryMin || y2 >= ryMax;
      const hasShadow = w.length >= 12;
      const sx1 = hasShadow ? w[8] : x1;
      const sy1 = hasShadow ? w[9] : y1;
      const sx2 = hasShadow ? w[10] : x2;
      const sy2 = hasShadow ? w[11] : y2;
      const wMinX = Math.min(x1, x2, sx1, sx2);
      const wMaxX = Math.max(x1, x2, sx1, sx2);
      const wMinY = Math.min(y1, y2, sy1, sy2);
      const wMaxY = Math.max(y1, y2, sy1, sy2);
      const wcx0 = Math.floor(wMinX) >> 5;
      const wcx1 = Math.floor(wMaxX) >> 5;
      const wcy0 = Math.floor(wMinY) >> 5;
      const wcy1 = Math.floor(wMaxY) >> 5;
      const multiCell = wcx0 !== wcx1 || wcy0 !== wcy1;
      const wRec = {
        x1,
        y1,
        x2,
        y2,
        sx1,
        sy1,
        sx2,
        sy2,
        hasShadow,
        u1,
        u2,
        minX: wMinX,
        maxX: wMaxX,
        minY: wMinY,
        maxY: wMaxY,
        edgeKey,
        cross,
        multiCell,
        _seen: 0,
      };
      let cellProp;
      if (isGhostWire) {
        if (wt === 0) { ghostRedWires.push(wRec); cellProp = "ghostRedWires"; }
        else if (wt === 1) { ghostGreenWires.push(wRec); cellProp = "ghostGreenWires"; }
        else { ghostCopperWires.push(wRec); cellProp = "ghostCopperWires"; }
      } else {
        if (wt === 0) { redWires.push(wRec); cellProp = "redWires"; }
        else if (wt === 1) { greenWires.push(wRec); cellProp = "greenWires"; }
        else { copperWires.push(wRec); cellProp = "copperWires"; }
      }
      for (let wcy = wcy0; wcy <= wcy1; wcy++) {
        for (let wcx = wcx0; wcx <= wcx1; wcx++) {
          const wcell = this._getOrCreateCell(wcx, wcy);
          let arr = wcell[cellProp];
          if (!arr) {
            arr = [];
            wcell[cellProp] = arr;
          }
          arr.push(wRec);
        }
      }
    }
    return { redWires, greenWires, copperWires, ghostRedWires, ghostGreenWires, ghostCopperWires };
  }

  /**
   * Install a compact region summary parsed off-thread by `bake_worker.js`.
   * Skips terrain tile grids, decoratives, trees, and static sprite resolution on the main thread,
   * populating only interactive hit-testing, dynamic Alt-mode overlays, and wires.
   */
  installCompactRegion(compact) {
    const rx = compact.rx;
    const ry = compact.ry;
    const ents = compact.ents || [];
    const byUnit = new Map();
    const entitiesMeta = this.prototypes.entities;

    for (let i = 0; i < ents.length; i++) {
      const e = ents[i];
      if (e[0]) byUnit.set(e[0], e);
      const proto = entitiesMeta[e[1]];
      if (!proto) continue;
      const et = proto.t || "";
      if (et === "corpse" || et === "rail-remnants" || et === "fish" || et === "tile-ghost") continue;

      const x = e[2];
      const y = e[3];
      const dir = e[4] || 0;
      const flags = e[5] || 0;
      const ex = e[6] || null;
      const isGhost = (flags & 2) !== 0;

      let drawX = x;
      let drawY = y;
      if (ROLLING_STOCK_TYPES.has(et)) {
        if (!isGhost && ex && Array.isArray(ex.dd) && ex.dd.length >= 3) {
          drawX = ex.dd[0];
          drawY = ex.dd[1];
        } else {
          const drawO = getRollingStockOrient(ex, dir);
          const vss = typeof proto.vss === "number" ? proto.vss : 0;
          if (vss !== 0) {
            const cosA = Math.cos(drawO * Math.PI * 2);
            drawY = y - vss * cosA * cosA;
          }
        }
      }

      let bw = proto.bw || 1;
      let bh = proto.bh || 1;
      if (isHorizontalRollingStock(et, ex) || dir === 4 || dir === 12) {
        const tmp = bw;
        bw = bh;
        bh = tmp;
      }
      const rec = { e, proto, x, y, drawX, drawY };
      const hx0 = Math.floor(drawX - bw * 0.5 - 1.5) >> 5;
      const hx1 = Math.floor(drawX + bw * 0.5 + 1.5) >> 5;
      const hy0 = Math.floor(drawY - bh * 0.5 - 1.5) >> 5;
      const hy1 = Math.floor(drawY + bh * 0.5 + 1.5) >> 5;
      for (let hcy = hy0; hcy <= hy1; hcy++) {
        for (let hcx = hx0; hcx <= hx1; hcx++) {
          this._getOrCreateCell(hcx, hcy).hitEnts.push(rec);
        }
      }
    }

    const altEntries = compact.altEntries || [];
    for (let ai = 0; ai < altEntries.length; ai++) {
      const a = altEntries[ai];
      const e = ents[a.i];
      if (!e) continue;
      const proto = entitiesMeta[e[1]];
      if (!proto) continue;
      const rec = {
        e,
        proto,
        x: e[2],
        y: e[3],
        drawX: a.drawX,
        drawY: a.drawY,
        altIcon: a.altIcon,
        altQuality: a.altQuality,
        altItems: a.altItems,
        altModules: a.altModules,
        altFilters: a.altFilters,
        altBlacklist: a.altBlacklist,
        altSplitter: a.altSplitter,
        fluidPorts: a.fluidPorts,
        altMinPpt: a.altMinPpt,
        isLowZoomAlt: a.isLowZoomAlt,
      };
      const cell = this._getOrCreateCell(a.cx, a.cy);
      if (a.hasAltOrStatus) cell.altEnts.push(rec);
      if (a.isLowZoomAlt) cell.lowZoomAltEnts.push(rec);
      if (a.hasAlert) cell.alertEnts.push(rec);
    }

    const rawRes = compact.res || [];
    for (let i = 0; i < rawRes.length; i++) {
      const r = rawRes[i];
      const proto = entitiesMeta[r[0]];
      if (!proto) continue;
      const rxPos = r[1];
      const ryPos = r[2];
      const cell = this._getOrCreateCell(Math.floor(rxPos) >> 5, Math.floor(ryPos) >> 5);
      cell.res.push({ r, proto, x: rxPos, y: ryPos });
    }

    const wireBuckets = this._bucketWires(compact.rawWires || [], rx, ry);

    const chunkCoords = compact.chunkCoords;
    if (chunkCoords) {
      for (let i = 0; i < chunkCoords.length; i += 2) {
        const cx = chunkCoords[i];
        const cy = chunkCoords[i + 1];
        this.chunksByKey.set(`${cx},${cy}`, 1);
        this.chunksByIntKey.set(chunkKey(cx, cy), 1);
      }
    }

    const reg = {
      rx,
      ry,
      chunkCoords: chunkCoords || null,
      ents,
      ...wireBuckets,
      byUnit,
    };
    this.regions.set(this.regionKey(rx, ry), reg);
    return reg;
  }

  async ensureDetail(rx, ry) {
    if (!this.surface) return null;
    const key = this.regionKey(rx, ry);
    if (this.details.has(key)) return this.details.get(key);
    const fname = `d_${rx}_${ry}`;
    if (!this.availableDetails.has(fname)) return {};
    if (this.loadingDetails.has(key)) return this.loadingDetails.get(key);

    const sidx = this.surface.index;
    if (this.regionLoader) {
      const promise = Promise.resolve(this.regionLoader(rx, ry, sidx))
        .then((compact) => {
          if (!this.surface || this.surface.index !== sidx || !compact) {
            this.loadingRegions.delete(key);
            return null;
          }
          const installed = this.installCompactRegion(compact);
          this.loadingRegions.delete(key);
          if (this.onRegionLoaded) this.onRegionLoaded(rx, ry, installed);
          return installed;
        })
        .catch((err) => {
          console.warn("Failed loading region via worker", fname, err);
          this.loadingRegions.delete(key);
          return null;
        });
      this.loadingRegions.set(key, promise);
      return promise;
    }

    const url = `${this.manifest.world_base || "/assets/data/world/"}s${sidx}/${fname}.json`;
    const p = fetch(url)
      .then((res) => (res.ok ? res.json() : {}))
      .then((data) => {
        if (this.surface && this.surface.index === sidx) {
          this.details.set(key, data);
        }
        this.loadingDetails.delete(key);
        return data;
      })
      .catch(() => {
        this.loadingDetails.delete(key);
        return {};
      });

    this.loadingDetails.set(key, p);
    return p;
  }

  async getEntityDetail(ent) {
    if (!ent || !ent[0]) return null;
    const [rx, ry] = this.worldToRegion(ent[2], ent[3]);
    const map = await this.ensureDetail(rx, ry);
    return map ? map[String(ent[0])] || null : null;
  }

  findEntityByUnit(unitNumber, hintX, hintY) {
    if (!unitNumber) return null;
    if (Number.isFinite(hintX) && Number.isFinite(hintY)) {
      const [rx, ry] = this.worldToRegion(hintX, hintY);
      const reg = this.getRegion(rx, ry);
      if (reg && reg.byUnit.has(unitNumber)) return reg.byUnit.get(unitNumber);
    }
    for (const reg of this.regions.values()) {
      if (reg.byUnit.has(unitNumber)) return reg.byUnit.get(unitNumber);
    }
    return null;
  }

  async loadEntityByUnitAt(unitNumber, wx, wy) {
    const [rx, ry] = this.worldToRegion(wx, wy);
    const reg = await this.ensureRegion(rx, ry);
    if (reg && reg.byUnit.has(unitNumber)) {
      return reg.byUnit.get(unitNumber);
    }
    // Check adjacent regions in case entity sits near a region border
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const adj = await this.ensureRegion(rx + dx, ry + dy);
        if (adj && adj.byUnit.has(unitNumber)) return adj.byUnit.get(unitNumber);
      }
    }
    return null;
  }

  async loadSearchIndex() {
    if (this.searchIndex) return this.searchIndex;
    if (!this.surface || !this.surface.search_url) return null;
    const sidx = this.surface.index;
    const res = await fetch(this.surface.search_url);
    if (!res.ok) return null;
    const data = await res.json();
    if (this.surface && this.surface.index === sidx) {
      this.searchIndex = data;
    }
    return data;
  }

  /**
   * O(1)-cell hit-test at world coordinate (wx, wy).
   * Returns `{ kind: "entity", ent, proto }` or `{ kind: "resource", res, proto }` or `null`.
   */
  hitTest(wx, wy, pxPerTile) {
    const cell = this.cellsByIntKey.get(chunkKey(Math.floor(wx) >> 5, Math.floor(wy) >> 5));
    if (!cell) return null;

    const pad = Math.max(0.25, 6 / Math.max(4, pxPerTile));
    let bestEnt = null;
    let bestProto = null;
    let bestScore = -Infinity;

    const hitEnts = cell.hitEnts;
    for (let i = 0; i < hitEnts.length; i++) {
      const rec = hitEnts[i];
      const e = rec.e;
      const proto = rec.proto;
      let bw = proto.bw || 1;
      let bh = proto.bh || 1;
      const dir = e[4];
      const ex = e[6];
      if (isHorizontalRollingStock(proto.t, ex) || dir === 4 || dir === 12) {
        const tmp = bw;
        bw = bh;
        bh = tmp;
      }
      const hw = bw * 0.5 + pad * 0.4;
      const hh = bh * 0.5 + pad * 0.4;
      const dx = Math.abs(wx - (rec.drawX != null ? rec.drawX : rec.x));
      const dy = Math.abs(wy - (rec.drawY != null ? rec.drawY : rec.y));
      if (dx <= hw && dy <= hh) {
        const isGhost = Boolean(e[5] & 2);
        const pri = (HIT_PRIORITY[proto.t] ?? 50) - (isGhost ? 1 : 0);
        const dist = Math.hypot(dx, dy);
        const score = pri * 100 - dist * 10 - bw * bh * 0.05;
        if (score > bestScore) {
          bestScore = score;
          bestEnt = e;
          bestProto = proto;
        }
      }
    }

    if (bestEnt) {
      return { kind: "entity", ent: bestEnt, proto: bestProto };
    }

    // Fallback: hit-test ore resource tile in this 32x32 cell
    const resArr = cell.res;
    for (let i = 0; i < resArr.length; i++) {
      const rr = resArr[i];
      if (Math.abs(wx - rr.x) <= 0.6 && Math.abs(wy - rr.y) <= 0.6) {
        return { kind: "resource", res: rr.r, proto: rr.proto };
      }
    }
    return null;
  }
}
