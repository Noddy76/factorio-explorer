/**
 * Main Factory Map application controller.
 * Exposes `mountFactoryMap(container, config)` for future embedding inside a unified multi-app shell,
 * and auto-mounts on page load when `#app-config` and `#map-root` are present.
 */

import { initAppShell, setupToolbarRovingFallback } from "../shared/shell.js";
import { renderInspector } from "./inspector.js";
import { FactoryMapRenderer } from "./renderer.js";
import { renderRichTextDOM, resolveIconUrl, richTextToPlain } from "./richtext.js";
import { SpatialStore } from "./spatial.js";

const NATURAL_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const INTERNAL_SURFACE_NAMES = new Set(["aai-signals"]);
const SURFACE_GROUP_ORDER = ["zone", "spaceship", "vault"];
const SURFACE_GROUP_RANK = { zone: 0, spaceship: 1, vault: 2, internal: 3 };

export function classifySurface(s) {
  const name = String(s?.name || "");
  const nameLow = name.toLowerCase();
  let zoneType = typeof s?.zone_type === "string" && s.zone_type ? s.zone_type : null;
  const isInternal =
    typeof s?.is_internal === "boolean"
      ? s.is_internal
      : zoneType === "starmap" || INTERNAL_SURFACE_NAMES.has(nameLow) || nameLow.startsWith("starmap-");

  if (!zoneType) {
    if (nameLow.startsWith("starmap-")) zoneType = "starmap";
    else if (isInternal) zoneType = "internal";
    else if (s?.is_space_platform || nameLow.startsWith("spaceship-")) zoneType = "spaceship";
    else if (nameLow.startsWith("vault ") || nameLow === "vault") zoneType = "vault";
    else if (nameLow.endsWith(" orbit")) zoneType = "orbit";
    else if (nameLow.includes("asteroid belt")) zoneType = "asteroid-belt";
    else if (nameLow.includes("asteroid field")) zoneType = "asteroid-field";
    else if (s?.is_planet) zoneType = "planet";
  }

  let group = typeof s?.surface_group === "string" && s.surface_group ? s.surface_group : null;
  if (!group) {
    if (isInternal) group = "internal";
    else if (zoneType === "spaceship" || s?.is_space_platform || nameLow.startsWith("spaceship-")) group = "spaceship";
    else if (zoneType === "vault" || nameLow.startsWith("vault ") || nameLow === "vault") group = "vault";
    else group = "zone";
  }

  const deltaV = typeof s?.delta_v === "number" && Number.isFinite(s.delta_v) ? s.delta_v : null;
  const spaceDistanceKm =
    typeof s?.space_distance_km === "number" && Number.isFinite(s.space_distance_km) ? s.space_distance_km : null;
  const hierarchyIndex =
    typeof s?.hierarchy_index === "number" && Number.isFinite(s.hierarchy_index) ? s.hierarchy_index : null;

  return { group, zoneType, isInternal, deltaV, spaceDistanceKm, hierarchyIndex };
}

export function organizeSurfacesForSelector(rawSurfaces) {
  const entries = (rawSurfaces || []).map((surface) => ({
    surface,
    meta: classifySurface(surface),
  }));

  const visible = entries
    .filter((entry) => !entry.meta.isInternal && entry.meta.group !== "internal")
    .toSorted((a, b) => {
      const grpDiff = (SURFACE_GROUP_RANK[a.meta.group] ?? 0) - (SURFACE_GROUP_RANK[b.meta.group] ?? 0);
      if (grpDiff !== 0) return grpDiff;

      const nameA = String(a.surface.name || "");
      const nameB = String(b.surface.name || "");
      const locA = String(a.surface.localised_name || nameA);
      const locB = String(b.surface.localised_name || nameB);

      if (a.meta.group === "zone") {
        const homeA = nameA.toLowerCase() === "nauvis" || a.meta.deltaV === 0 || a.meta.spaceDistanceKm === 0 ? 0 : 1;
        const homeB = nameB.toLowerCase() === "nauvis" || b.meta.deltaV === 0 || b.meta.spaceDistanceKm === 0 ? 0 : 1;
        if (homeA !== homeB) return homeA - homeB;

        const distA = a.meta.deltaV ?? a.meta.spaceDistanceKm;
        const distB = b.meta.deltaV ?? b.meta.spaceDistanceKm;
        const hasDistA = distA !== null ? 0 : 1;
        const hasDistB = distB !== null ? 0 : 1;
        if (hasDistA !== hasDistB) return hasDistA - hasDistB;
        if (distA !== null && distB !== null && distA !== distB) return distA - distB;

        const hiA = a.meta.hierarchyIndex ?? 999999;
        const hiB = b.meta.hierarchyIndex ?? 999999;
        if (hiA !== hiB) return hiA - hiB;
      }

      const cmpName = NATURAL_COLLATOR.compare(locA, locB);
      if (cmpName !== 0) return cmpName;
      return (a.surface.index || 0) - (b.surface.index || 0);
    });

  const groupedObj =
    typeof Object.groupBy === "function"
      ? Object.groupBy(visible, (entry) => entry.meta.group)
      : visible.reduce((acc, entry) => {
          (acc[entry.meta.group] ??= []).push(entry);
          return acc;
        }, Object.create(null));
  const groups = [];
  for (const key of SURFACE_GROUP_ORDER) {
    const items = groupedObj[key];
    if (!items || !items.length) continue;
    let label = "Planets & Zones";
    if (key === "spaceship") {
      const hasPlatform = items.some((e) => e.surface.is_space_platform);
      const hasShip = items.some((e) => !e.surface.is_space_platform);
      label = hasPlatform && hasShip ? "Spaceships & Platforms" : hasPlatform ? "Space Platforms" : "Spaceships";
    } else if (key === "vault") {
      label = "Vaults";
    }
    groups.push({ key, label, items });
  }

  return {
    visibleSurfaces: visible.map((entry) => entry.surface),
    groups,
  };
}

export function formatSurfaceOptionLabel(surface, meta, hasMultipleGroups) {
  const base = surface.localised_name || surface.name;
  let suffix = "";
  if (meta.deltaV !== null && meta.deltaV > 0) {
    suffix = ` (${meta.deltaV.toLocaleString("en-US")} Δv)`;
  } else if (meta.spaceDistanceKm !== null && meta.spaceDistanceKm > 0) {
    suffix = ` (${meta.spaceDistanceKm.toLocaleString("en-US")} km)`;
  } else if (!hasMultipleGroups) {
    if (surface.is_space_platform) suffix = " [Platform]";
    else if (surface.is_planet) suffix = " [Planet]";
  }
  return `${base}${suffix}`;
}

export async function mountFactoryMap(rootEl, config) {
  const surfaceWrap = document.getElementById("surface-wrap");
  const surfaceSelect = document.getElementById("surface-select");
  const searchInput = document.getElementById("map-search");
  const searchClear = document.getElementById("search-clear");
  const searchResults = document.getElementById("search-results");
  const layerToolbar = document.getElementById("layer-toolbar");
  const zoomToolbar = document.querySelector(".zoom-card");

  const canvas = rootEl.querySelector("#map-canvas");
  const overlayCanvas = rootEl.querySelector("#map-overlay");
  const hoverTip = rootEl.querySelector("#hover-tip");
  const pinsBar = rootEl.querySelector("#search-pins-bar");
  const pinsLabel = rootEl.querySelector("#search-pins-label");
  const pinsPrev = rootEl.querySelector("#search-pins-prev");
  const pinsNext = rootEl.querySelector("#search-pins-next");
  const pinsClear = rootEl.querySelector("#search-pins-clear");
  const hudCoords = rootEl.querySelector("#hud-coords");
  const hudLod = rootEl.querySelector("#hud-lod");
  const hudStats = rootEl.querySelector("#hud-stats");
  const zoomLabel = rootEl.querySelector("#zoom-label");
  const zoomInBtn = rootEl.querySelector("#zoom-in");
  const zoomOutBtn = rootEl.querySelector("#zoom-out");
  const zoomFitBtn = rootEl.querySelector("#zoom-fit");
  const loadingOverlay = rootEl.querySelector("#loading-overlay");
  const loadingText = rootEl.querySelector("#loading-text");
  const inspectorAside = rootEl.querySelector("#inspector");
  const inspectorContent = rootEl.querySelector("#inspector-content");
  const liveStatus = document.getElementById("live-status");

  const shell = initAppShell(config);
  setupToolbarRovingFallback(layerToolbar);
  setupToolbarRovingFallback(zoomToolbar);

  const announce = (msg) => {
    if (liveStatus) liveStatus.textContent = msg;
  };

  // Load manifest, prototypes, and atlas manifest in parallel
  loadingText.textContent = "Loading world manifest…";
  const manifestRes = await fetch(config.manifestUrl, { cache: "no-cache" });
  if (!manifestRes.ok) throw new Error(`Failed to load manifest: HTTP ${manifestRes.status}`);
  const manifest = await manifestRes.json();

  loadingText.textContent = "Loading prototypes & sprite atlas…";
  const [prototypes, atlas] = await Promise.all([
    fetch(manifest.prototypes_url).then((r) => r.json()),
    fetch(manifest.atlas_url).then((r) => r.json()),
  ]);

  shell.setSaveMeta({
    saveFilename: manifest.save_filename,
    version: manifest.game_version,
    playtimeHours: manifest.playtime_hours,
  });

  let renderer = null;
  const store = new SpatialStore(manifest, prototypes, atlas, (rx, ry) => {
    if (renderer) renderer.onRegionLoaded(rx, ry);
  });

  let activePins = [];
  let activePinIdx = -1;
  let urlSyncTimer = 0;

  const syncUrl = () => {
    if (!renderer || !store.surface) return;
    clearTimeout(urlSyncTimer);
    urlSyncTimer = setTimeout(() => {
      const p = new URLSearchParams();
      p.set("s", String(store.surface.index));
      p.set("x", renderer.camX.toFixed(1));
      p.set("y", renderer.camY.toFixed(1));
      p.set("z", renderer.ppt.toFixed(2));
      if (renderer.selectedUnit) p.set("u", String(renderer.selectedUnit));
      history.replaceState(null, "", `?${p.toString()}`);
    }, 180);
  };

  const selectHit = async (hit) => {
    if (!hit) {
      inspectorAside.hidden = true;
      renderer.setSelection(null, null);
      syncUrl();
      return;
    }

    if (hit.kind === "resource") {
      renderer.setSelection(null, null);
      inspectorAside.hidden = false;
      renderInspector(inspectorContent, hit, null, {
        prototypes,
        surface: store.surface,
        iconsBase: manifest.icons_base,
        routes: shell.routes,
        onClose: () => selectHit(null),
      });
      return;
    }

    const ent = hit.ent;
    renderer.setSelection(ent, null);
    inspectorAside.hidden = false;

    // Render immediate baseline while detail chunk fetches
    const inspCtx = {
      prototypes,
      surface: store.surface,
      iconsBase: manifest.icons_base,
      routes: shell.routes,
      onClose: () => selectHit(null),
      onJump: async (jx, jy, ju) => {
        renderer.setView(jx, jy, Math.max(renderer.ppt, 36));
        const target = await store.loadEntityByUnitAt(ju, jx, jy);
        if (target) {
          selectHit({ kind: "entity", ent: target, proto: prototypes.entities[target[1]] });
        }
      },
      onCopyLink: async (e) => {
        const p = new URLSearchParams();
        p.set("s", String(store.surface.index));
        p.set("x", e[2].toFixed(1));
        p.set("y", e[3].toFixed(1));
        p.set("z", Math.max(renderer.ppt, 36).toFixed(1));
        if (e[0]) p.set("u", String(e[0]));
        const url = `${location.origin}${location.pathname}?${p.toString()}`;
        try {
          await navigator.clipboard.writeText(url);
          announce("Entity link copied to clipboard");
        } catch (_) {
          announce("Could not copy link");
        }
      },
      onHighlightRecipe: async (rname) => {
        const idx = await store.loadSearchIndex();
        const entry = idx && idx.recipes && idx.recipes[rname];
        if (!entry || !entry.locs.length) return;
        const label = prototypes.recipes[rname] ? prototypes.recipes[rname].l : rname;
        showPins(
          `${label} (${entry.c} machines)`,
          entry.locs.map(([x, y, u]) => ({ x, y, u, label })),
          false,
        );
      },
    };

    const hasDetail = Boolean((ent[5] || 0) & 4);
    renderInspector(inspectorContent, hit, null, { ...inspCtx, loadingDetail: hasDetail });
    syncUrl();

    const detail = await store.getEntityDetail(ent);
    // Ensure selection hasn't changed while detail loaded
    if (renderer.selectedEntity === ent) {
      renderer.setSelection(ent, detail);
      renderInspector(inspectorContent, hit, detail, { ...inspCtx, loadingDetail: false });
    }
  };

  const showPins = (title, pins, jumpFirst = true) => {
    activePins = pins;
    activePinIdx = pins.length ? 0 : -1;
    renderer.setSearchPins(activePins, activePinIdx);
    if (!pins.length) {
      pinsBar.hidden = true;
      return;
    }
    pinsPrev.hidden = false;
    pinsNext.hidden = false;
    pinsBar.hidden = false;
    const updateLabel = () => {
      pinsLabel.textContent = `${title} · ${activePinIdx + 1}/${activePins.length}`;
    };
    updateLabel();
    if (jumpFirst) {
      jumpToPin(0);
    }
  };

  const jumpToPin = async (idx) => {
    if (!activePins.length) return;
    activePinIdx = ((idx % activePins.length) + activePins.length) % activePins.length;
    const pin = activePins[activePinIdx];
    renderer.setSearchPins(activePins, activePinIdx);
    pinsLabel.textContent = `${pinsLabel.textContent.split(" · ")[0]} · ${activePinIdx + 1}/${activePins.length}`;
    renderer.setView(pin.x, pin.y, Math.max(renderer.ppt, 28));
    if (pin.u) {
      const target = await store.loadEntityByUnitAt(pin.u, pin.x, pin.y);
      if (target) {
        selectHit({ kind: "entity", ent: target, proto: prototypes.entities[target[1]] });
      }
    }
  };

  pinsPrev.addEventListener("click", () => jumpToPin(activePinIdx - 1));
  pinsNext.addEventListener("click", () => jumpToPin(activePinIdx + 1));
  pinsClear.addEventListener("click", () => showPins("", []));

  // RAF-coalesced HUD state to prevent mid-frame DOM writes / layout thrashing during zoom & pan
  let hudRaf = 0;
  let pendingZoomText = null;
  let pendingLodText = null;
  let pendingCoordsText = null;
  let lastZoomText = "";
  let lastLodText = "";
  let lastCoordsText = "";
  let lastHoverKey = null;
  let lastHoverTx = NaN;
  let lastHoverTy = NaN;

  const flushHud = () => {
    hudRaf = 0;
    if (pendingZoomText !== null && pendingZoomText !== lastZoomText) {
      zoomLabel.textContent = pendingZoomText;
      lastZoomText = pendingZoomText;
    }
    if (pendingLodText !== null && pendingLodText !== lastLodText) {
      hudLod.textContent = pendingLodText;
      lastLodText = pendingLodText;
    }
    if (pendingCoordsText !== null && pendingCoordsText !== lastCoordsText) {
      hudCoords.textContent = pendingCoordsText;
      lastCoordsText = pendingCoordsText;
    }
    pendingZoomText = null;
    pendingLodText = null;
    pendingCoordsText = null;
  };
  const scheduleHud = () => {
    if (!hudRaf) hudRaf = requestAnimationFrame(flushHud);
  };

  renderer = new FactoryMapRenderer(canvas, overlayCanvas, store, atlas, {
    workerUrl: config.workerUrl || null,
    onCameraChange: ({ ppt, lod }) => {
      pendingZoomText = `${ppt.toFixed(ppt < 4 ? 1 : 0)} px`;
      pendingLodText = lod === 2 ? "Sprite View" : "Map View";
      scheduleHud();
      syncUrl();
    },
    onCursorMove: (wx, wy) => {
      pendingCoordsText = `${Math.round(wx)}, ${Math.round(wy)}`;
      scheduleHud();
    },
    onHover: (hit, sx, sy) => {
      if (!hit) {
        if (lastHoverKey !== null) {
          hoverTip.hidden = true;
          lastHoverKey = null;
          lastHoverTx = NaN;
          lastHoverTy = NaN;
        }
        return;
      }
      const tx = Math.round(Math.min(renderer.width - 260, sx + 16));
      const ty = Math.round(Math.max(8, sy - 10));
      if (tx !== lastHoverTx || ty !== lastHoverTy) {
        hoverTip.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
        lastHoverTx = tx;
        lastHoverTy = ty;
      }

      const nextKey = hit.kind === "resource" ? hit.res : hit.ent;
      if (nextKey === lastHoverKey) return;
      lastHoverKey = nextKey;

      hoverTip.hidden = false;
      hoverTip.textContent = "";
      if (hit.kind === "resource") {
        const t = document.createElement("div");
        t.className = "hover-tip-title";
        t.textContent = hit.proto.l;
        const s = document.createElement("div");
        s.className = "hover-tip-sub";
        s.textContent = `${Number(hit.res[3] || 0).toLocaleString()} remaining`;
        hoverTip.append(t, s);
      } else {
        const e = hit.ent;
        const p = hit.proto;
        const ex = e[6] || {};
        const isGhost = Boolean((e[5] || 0) & 2);
        const t = document.createElement("div");
        t.className = "hover-tip-title";
        if (ex.bn) {
          renderRichTextDOM(t, ex.bn, manifest.icons_base, prototypes.icon_paths);
          if (isGhost) t.append(document.createTextNode(" (Ghost)"));
        } else {
          t.textContent = isGhost ? `${p.l} (Ghost)` : p.l;
        }
        const subParts = [];
        if (isGhost) subParts.push("Ghost");
        if (ex.rcp) subParts.push(`Recipe: ${prototypes.recipes[ex.rcp]?.l || ex.rcp}`);
        if (ex.fl) subParts.push(`Fluid: ${prototypes.fluids[ex.fl]?.l || ex.fl}`);
        if (ex.st) subParts.push(ex.st.replace(/_/g, " "));
        if (!subParts.length || (subParts.length === 1 && isGhost)) subParts.push("Click to inspect");
        const s = document.createElement("div");
        s.className = "hover-tip-sub";
        s.textContent = subParts.join(" · ");
        hoverTip.append(t, s);
      }
    },
    onSelect: (hit) => selectHit(hit),
  });
  renderer.loadAtlases(manifest.atlas_base);

  // Surface selector (ordered by Δv / distance from Nauvis, grouped by type, hiding internal surfaces)
  const surfaces = manifest.surfaces || [];
  const { visibleSurfaces, groups: surfaceGroups } = organizeSurfacesForSelector(surfaces);
  if (visibleSurfaces.length > 1) {
    surfaceWrap.hidden = false;
    const useOptGroups = surfaceGroups.length > 1;
    const optionNodes = [];
    for (const grp of surfaceGroups) {
      const makeOption = ({ surface, meta }) => {
        const opt = document.createElement("option");
        opt.value = String(surface.index);
        opt.textContent = formatSurfaceOptionLabel(surface, meta, useOptGroups);
        return opt;
      };
      if (useOptGroups) {
        const og = document.createElement("optgroup");
        og.label = grp.label;
        og.replaceChildren(...grp.items.map(makeOption));
        optionNodes.push(og);
      } else {
        for (const item of grp.items) {
          optionNodes.push(makeOption(item));
        }
      }
    }
    surfaceSelect.replaceChildren(...optionNodes);
  }

  const switchSurface = (surfaceIdx, preserveUrlView = false) => {
    const s = surfaces.find((x) => x.index === surfaceIdx) || visibleSurfaces[0] || surfaces[0];
    if (!s) return;
    surfaceSelect.value = String(s.index);
    store.setSurface(s);
    inspectorAside.hidden = true;
    showPins("", []);
    renderer.setSurface(s);
    hudStats.textContent = `${s.factory_count.toLocaleString()} buildings · ${s.stations.length} stations`;
    // Preload search index lazily in background
    store.loadSearchIndex().catch(() => {});
    if (!preserveUrlView) syncUrl();
  };

  surfaceSelect.addEventListener("change", () => {
    switchSurface(Number(surfaceSelect.value), false);
  });

  // Layer toggle buttons
  layerToolbar.querySelectorAll("button[data-layer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const layer = btn.dataset.layer;
      const next = btn.getAttribute("aria-pressed") !== "true";
      btn.setAttribute("aria-pressed", String(next));
      renderer.setLayer(layer, next, true);
    });
  });

  // Zoom controls
  zoomInBtn.addEventListener("click", () => renderer.zoomBy(1.6));
  zoomOutBtn.addEventListener("click", () => renderer.zoomBy(1 / 1.6));
  zoomFitBtn.addEventListener("click", () => renderer.fitWorld());

  // Global search across stations, tags, recipes, chest/tank items, and entities
  const runSearch = async (rawQuery) => {
    const q = rawQuery.trim().toLowerCase();
    searchClear.hidden = !q;
    if (!q) {
      searchResults.hidden = true;
      searchInput.setAttribute("aria-expanded", "false");
      return;
    }

    const s = store.surface;
    const idx = await store.loadSearchIndex();
    searchResults.textContent = "";

    const sections = [];

    // 1. Train stations
    const stMatches = (s.stations || []).filter((st) => {
      const plain = richTextToPlain(st.name).toLowerCase();
      return plain.includes(q) || (st.name || "").toLowerCase().includes(q);
    }).slice(0, 12);
    if (stMatches.length) {
      sections.push({
        title: "Train Stations",
        items: stMatches.map((st) => ({
          rich: st.name,
          meta: `(${Math.round(st.x)}, ${Math.round(st.y)})`,
          icon: ["entity", "train-stop"],
          action: async () => {
            renderer.setView(st.x, st.y, 32);
            if (st.u) {
              const target = await store.loadEntityByUnitAt(st.u, st.x, st.y);
              if (target) selectHit({ kind: "entity", ent: target, proto: prototypes.entities[target[1]] });
            }
          },
        })),
      });
    }

    // 2. Map tags
    const tagMatches = (s.tags || []).filter((tg) => {
      const plain = richTextToPlain(tg.text).toLowerCase();
      return plain.includes(q) || (tg.icon && tg.icon.name.toLowerCase().includes(q));
    }).slice(0, 10);
    if (tagMatches.length) {
      sections.push({
        title: "Chart Tags",
        items: tagMatches.map((tg) => ({
          rich: tg.text || (tg.icon ? tg.icon.name : "Tag"),
          meta: `(${Math.round(tg.x)}, ${Math.round(tg.y)})`,
          icon: tg.icon ? [tg.icon.type || "item", tg.icon.name] : null,
          action: () => renderer.setView(tg.x, tg.y, 18),
        })),
      });
    }

    // 3. Recipes being crafted
    if (idx && idx.recipes) {
      const rMatches = [];
      for (const [rname, info] of Object.entries(idx.recipes)) {
        const loc = (prototypes.recipes[rname]?.l || rname).toLowerCase();
        if (loc.includes(q) || rname.toLowerCase().includes(q)) {
          rMatches.push([rname, info, prototypes.recipes[rname]?.l || rname]);
        }
      }
      rMatches.sort((a, b) => b[1].c - a[1].c);
      if (rMatches.length) {
        sections.push({
          title: "Crafting Recipes",
          items: rMatches.slice(0, 10).map(([rname, info, label]) => ({
            text: label,
            meta: `${info.c} machine${info.c === 1 ? "" : "s"}`,
            icon: ["recipe", rname],
            action: () => showPins(`${label} (${info.c})`, info.locs.map(([x, y, u]) => ({ x, y, u, label })), true),
          })),
        });
      }
    }

    // 4. Items & fluids stored in chests / tanks
    if (idx && idx.items) {
      const iMatches = [];
      for (const [ikey, info] of Object.entries(idx.items)) {
        const isFluid = ikey.startsWith("fluid:");
        const name = isFluid ? ikey.slice(6) : ikey;
        const cat = isFluid ? "fluid" : "item";
        const label = isFluid ? (prototypes.fluids[name]?.l || name) : (prototypes.items[name]?.l || name);
        if (label.toLowerCase().includes(q) || name.toLowerCase().includes(q)) {
          iMatches.push([cat, name, label, info]);
        }
      }
      iMatches.sort((a, b) => b[3].t - a[3].t);
      if (iMatches.length) {
        sections.push({
          title: "Stored in Chests & Tanks",
          items: iMatches.slice(0, 10).map(([cat, name, label, info]) => ({
            text: label,
            meta: `${info.t.toLocaleString()} in ${info.c}`,
            icon: [cat, name],
            action: () => showPins(`Stored: ${label}`, info.locs.map(([x, y, u]) => ({ x, y, u, label })), true),
          })),
        });
      }
    }

    // 5. Building / Entity types
    if (idx && idx.entities) {
      const eMatches = [];
      for (const [ename, info] of Object.entries(idx.entities)) {
        const p = prototypes.entities[info.pid];
        const label = p ? p.l : ename;
        if (label.toLowerCase().includes(q) || ename.toLowerCase().includes(q)) {
          eMatches.push([ename, label, info]);
        }
      }
      eMatches.sort((a, b) => b[2].c - a[2].c);
      if (eMatches.length) {
        sections.push({
          title: "Buildings",
          items: eMatches.slice(0, 8).map(([ename, label, info]) => ({
            text: label,
            meta: `×${info.c.toLocaleString()}`,
            icon: ["entity", ename],
            action: () => showPins(`${label} (×${info.c})`, info.locs.map(([x, y, u]) => ({ x, y, u, label })), true),
          })),
        });
      }
    }

    if (!sections.length) {
      const empty = document.createElement("div");
      empty.className = "search-group-title";
      empty.textContent = "No matching stations, recipes, stored items, or buildings.";
      searchResults.append(empty);
    } else {
      for (const sec of sections) {
        const h = document.createElement("div");
        h.className = "search-group-title";
        h.textContent = sec.title;
        searchResults.append(h);
        for (const it of sec.items) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "search-item";
          if (it.icon) {
            const img = document.createElement("img");
            img.className = "search-item-icon";
            img.src = resolveIconUrl(manifest.icons_base, prototypes.icon_paths, it.icon[0], it.icon[1]);
            img.alt = "";
            img.width = 22;
            img.height = 22;
            img.onerror = () => { img.hidden = true; };
            btn.append(img);
          }
          const main = document.createElement("span");
          main.className = "search-item-main";
          if (it.rich) renderRichTextDOM(main, it.rich, manifest.icons_base, prototypes.icon_paths);
          else main.textContent = it.text;
          const meta = document.createElement("span");
          meta.className = "search-item-meta";
          meta.textContent = it.meta;
          btn.append(main, meta);
          btn.addEventListener("click", () => {
            searchResults.hidden = true;
            searchInput.setAttribute("aria-expanded", "false");
            it.action();
          });
          searchResults.append(btn);
        }
      }
    }

    searchResults.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
  };

  let searchDebounce = 0;
  searchInput.addEventListener("input", () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => runSearch(searchInput.value), 120);
  });
  searchInput.addEventListener("focus", () => {
    if (searchInput.value.trim()) runSearch(searchInput.value);
  });
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    runSearch("");
    searchInput.focus();
  });
  document.addEventListener("click", (ev) => {
    if (!searchResults.hidden && !ev.target.closest("#search-wrap")) {
      searchResults.hidden = true;
      searchInput.setAttribute("aria-expanded", "false");
    }
  });

  // Keyboard shortcuts (Alt toggles Alt-mode ONLY on solo Alt release — never on Alt+Tab!)
  let altPressedAlone = false;
  window.addEventListener("blur", () => { altPressedAlone = false; });
  window.addEventListener("keydown", (ev) => {
    const inInput = ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "SELECT" || ev.target.tagName === "TEXTAREA");
    if (ev.key !== "Alt") {
      altPressedAlone = false;
    }
    if (ev.key === "Escape") {
      if (!searchResults.hidden) {
        searchResults.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
      } else if (!inspectorAside.hidden) {
        selectHit(null);
      }
      return;
    }
    if (ev.key === "/" && !inInput) {
      ev.preventDefault();
      searchInput.focus();
      searchInput.select();
      return;
    }
    if (inInput) return;
    if (ev.key === "Alt") {
      if (!ev.repeat) altPressedAlone = true;
    } else if (ev.key === "+" || ev.key === "=") {
      renderer.zoomBy(1.4);
    } else if (ev.key === "-") {
      renderer.zoomBy(1 / 1.4);
    } else if (ev.key === "0") {
      renderer.fitWorld();
    }
  });
  window.addEventListener("keyup", (ev) => {
    if (ev.key === "Alt" && altPressedAlone) {
      altPressedAlone = false;
      const altBtn = layerToolbar.querySelector('button[data-layer="alt"]');
      if (altBtn) altBtn.click();
    }
  });

  // Apply initial URL state (?s=&x=&y=&z=&u=&search=&recipe=&item=&entity=)
  const params = new URLSearchParams(location.search);
  const defaultSurface = visibleSurfaces[0] || surfaces[0];
  const initS = params.has("s") ? Number(params.get("s")) : (defaultSurface ? defaultSurface.index : 1);
  switchSurface(initS, true);

  const ux = Number(params.get("x"));
  const uy = Number(params.get("y"));
  const uz = Number(params.get("z"));
  if (Number.isFinite(ux) && Number.isFinite(uy) && params.has("x") && params.has("y")) {
    renderer.setView(ux, uy, Number.isFinite(uz) && uz > 0 ? uz : 32);
  }
  if (params.has("u") && Number.isFinite(ux) && Number.isFinite(uy)) {
    const unitNum = Number(params.get("u"));
    store.loadEntityByUnitAt(unitNum, ux, uy).then((target) => {
      if (target) selectHit({ kind: "entity", ent: target, proto: prototypes.entities[target[1]] });
    });
  }

  const showNotFoundNotice = (msg) => {
    activePins = [];
    activePinIdx = -1;
    renderer.setSearchPins([], -1);
    pinsLabel.textContent = msg;
    pinsPrev.hidden = true;
    pinsNext.hidden = true;
    pinsBar.hidden = false;
    announce(msg);
  };

  const origShowPins = showPins;
  const restorePinButtons = () => {
    pinsPrev.hidden = false;
    pinsNext.hidden = false;
  };

  const deepRecipe = params.get("recipe");
  const deepItem = params.get("item");
  const deepEntity = params.get("entity");

  if (deepRecipe || deepItem || deepEntity) {
    store.loadSearchIndex().then((idx) => {
      restorePinButtons();
      if (!idx) return;
      if (deepRecipe) {
        const entry = idx.recipes && idx.recipes[deepRecipe];
        const label = prototypes.recipes[deepRecipe] ? prototypes.recipes[deepRecipe].l : deepRecipe.replace(/[-_]/g, " ");
        if (entry && entry.locs && entry.locs.length) {
          origShowPins(
            `${label} (${entry.c} machine${entry.c === 1 ? "" : "s"})`,
            entry.locs.map(([x, y, u]) => ({ x, y, u, label })),
            true,
          );
          announce(`Located ${entry.c} machines crafting ${label}`);
        } else {
          showNotFoundNotice(`No placed machines currently crafting ${label}`);
        }
      } else if (deepItem) {
        const isFluid = deepItem.startsWith("fluid:");
        const bare = deepItem.startsWith("item:") ? deepItem.slice(5) : deepItem;
        const entry = idx.items && (idx.items[bare] || idx.items[deepItem]);
        const nameOnly = isFluid ? deepItem.slice(6) : bare;
        const label = isFluid
          ? (prototypes.fluids[nameOnly]?.l || nameOnly)
          : (prototypes.items[nameOnly]?.l || nameOnly);
        if (entry && entry.locs && entry.locs.length) {
          origShowPins(
            `Stored: ${label} (${entry.t.toLocaleString()} in ${entry.c})`,
            entry.locs.map(([x, y, u]) => ({ x, y, u, label })),
            true,
          );
          announce(`Located ${label} in ${entry.c} containers`);
        } else {
          showNotFoundNotice(`No stored ${label} found in chests or tanks`);
        }
      } else if (deepEntity) {
        const entry = idx.entities && idx.entities[deepEntity];
        const proto = entry ? prototypes.entities[entry.pid] : null;
        const label = proto ? proto.l : deepEntity;
        if (entry && entry.locs && entry.locs.length) {
          origShowPins(
            `${label} (×${entry.c.toLocaleString()})`,
            entry.locs.map(([x, y, u]) => ({ x, y, u, label })),
            true,
          );
          announce(`Located ${entry.c} ${label}`);
        } else {
          showNotFoundNotice(`No placed ${label} found on this surface`);
        }
      }
    }).catch(() => {});
  } else if (params.get("search")) {
    searchInput.value = params.get("search");
    runSearch(params.get("search"));
  }

  loadingOverlay.hidden = true;
  rootEl.__factoryMap = { renderer, store, manifest, prototypes };
  return { renderer, store, manifest, prototypes };
}

// Auto-bootstrap on standalone page load
if (typeof document !== "undefined") {
  const cfgEl = document.getElementById("app-config");
  const rootEl = document.getElementById("map-root");
  if (cfgEl && rootEl) {
    const config = JSON.parse(cfgEl.textContent);
    mountFactoryMap(rootEl, config).catch((err) => {
      console.error("Failed to initialize Factory Map:", err);
      const lt = document.getElementById("loading-text");
      if (lt) lt.textContent = `Error loading map: ${err.message}`;
    });
  }
}
