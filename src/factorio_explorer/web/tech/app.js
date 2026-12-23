/**
 * Main Technology Tree Explorer controller.
 *
 * Manages parallel initial data loading (`tech-state.json` + `tech-core.*.json`),
 * background `tech-details` hydration, shared WebP icon atlas loading, Dual-Canvas 2D
 * rendering, off-thread Isolate Chain layouts, recycled/delegated Catalog sidebar,
 * live research strip, and URL deep-linking.
 */

import { loadAtlasPages } from "../shared/atlas.js";
import { createIconImg } from "../shared/dom.js";
import { initAppShell, setupToolbarRovingFallback } from "../shared/shell.js";
import { STATUS_META, createTechGraph } from "./graph.js";
import { renderInspector } from "./inspector.js";
import { createLayoutEngine } from "./layout.js";
import { TechGraphRenderer } from "./renderer.js";

const DIR_KEY = "tech-tree-layout-dir";

function parseHash() {
  const raw = (window.location.hash || "").replace(/^#/, "");
  if (!raw) return {};
  const p = new URLSearchParams(raw);
  return {
    tech: p.get("tech") || null,
    target: p.get("target") || null,
    mode: p.get("mode") === "chain" ? "chain" : "full",
    includeResearched: p.get("inc") === "1",
    dir: p.get("dir") === "TB" ? "TB" : p.get("dir") === "LR" ? "LR" : null,
  };
}

async function init() {
  const configEl = document.getElementById("app-config");
  const config = configEl ? JSON.parse(configEl.textContent) : {};

  const viewToolbar = document.getElementById("view-toolbar");
  const statusFilterBar = document.getElementById("status-filter-bar");
  const zoomToolbar = document.getElementById("zoom-toolbar");

  const catalogPane = document.getElementById("catalog-pane");
  const catalogToggle = document.getElementById("catalog-toggle");
  const dirToggle = document.getElementById("dir-toggle");
  const simplifyToggle = document.getElementById("simplify-toggle");
  const focusActiveBtn = document.getElementById("focus-active-btn");
  const chainModeBtn = document.getElementById("chain-mode-btn");

  const stripActive = document.getElementById("strip-active");
  const stripQueue = document.getElementById("strip-queue");
  const stripSummary = document.getElementById("strip-summary");

  const searchInput = document.getElementById("tech-search");
  const searchClear = document.getElementById("tech-search-clear");
  const packFilterWrap = document.getElementById("pack-filter-wrap");
  const packFilterRow = document.getElementById("pack-filter-row");
  const packFilterClear = document.getElementById("pack-filter-clear");
  const catalogCount = document.getElementById("catalog-count");
  const catalogList = document.getElementById("catalog-list");

  const chainBanner = document.getElementById("chain-banner");
  const chainBannerTitle = document.getElementById("chain-banner-title");
  const chainBannerMeta = document.getElementById("chain-banner-meta");
  const chainIncludeChk = document.getElementById("chain-include-researched");
  const chainExitBtn = document.getElementById("chain-exit-btn");

  const viewport = document.getElementById("graph-viewport");
  const baseCanvas = document.getElementById("tech-canvas");
  const overlayCanvas = document.getElementById("tech-overlay");
  const zoomLabel = document.getElementById("zoom-label");
  const zoomInBtn = document.getElementById("zoom-in");
  const zoomOutBtn = document.getElementById("zoom-out");
  const zoomFitBtn = document.getElementById("zoom-fit");
  const loadingOverlay = document.getElementById("loading-overlay");
  const loadingText = document.getElementById("loading-text");

  const inspectorPane = document.getElementById("inspector-pane");
  const inspectorContent = document.getElementById("inspector-content");
  const liveStatus = document.getElementById("live-status");

  const shell = initAppShell(config);
  setupToolbarRovingFallback(viewToolbar);
  setupToolbarRovingFallback(statusFilterBar);
  setupToolbarRovingFallback(zoomToolbar);

  const announce = (msg) => {
    if (liveStatus) liveStatus.textContent = msg;
  };

  let savedDir = "LR";
  try {
    const d = localStorage.getItem(DIR_KEY);
    if (d === "LR" || d === "TB") savedDir = d;
  } catch (_) {}

  const hashInit = parseHash();
  const state = {
    selectedTech: hashInit.tech,
    chainTarget: hashInit.mode === "chain" ? (hashInit.target || hashInit.tech) : null,
    mode: hashInit.mode || "full", // "full" | "chain"
    includeResearched: Boolean(hashInit.includeResearched),
    simplifyEdges: true,
    dir: hashInit.dir || savedDir,
    catalogOpen: window.innerWidth > 1080,
    query: "",
    statusFilter: "all",
    packFilters: new Set(),
  };

  // Parallel fetch of live save-state (no-cache) and content-hashed core prototypes
  loadingText.textContent = "Loading technology tree…";
  const saveStateUrl = config.saveStateUrl || "/assets/data/tech-state.json";
  const preCoreUrl = config.prototypesUrl || null;

  const [saveRes, preCoreRes] = await Promise.all([
    fetch(saveStateUrl, { cache: "no-cache" }),
    preCoreUrl ? fetch(preCoreUrl) : Promise.resolve(null),
  ]);
  if (!saveRes.ok) throw new Error(`Failed to load tech-state.json (HTTP ${saveRes.status})`);
  const saveState = await saveRes.json();

  let proto;
  if (preCoreRes && preCoreRes.ok && saveState.prototypes_url === preCoreUrl) {
    proto = await preCoreRes.json();
  } else {
    const fallbackRes = await fetch(saveState.prototypes_url);
    if (!fallbackRes.ok) throw new Error(`Failed to load prototypes (HTTP ${fallbackRes.status})`);
    proto = await fallbackRes.json();
  }

  const graph = createTechGraph(proto, saveState);
  const layoutEngine = createLayoutEngine(graph, {
    workerUrl: config.layoutWorkerUrl ? new URL(config.layoutWorkerUrl, window.location.href).href : null,
    dagreJsUrl: config.dagreJsUrl ? new URL(config.dagreJsUrl, window.location.href).href : null,
  });
  const iconsBase = proto.icons_base || "";
  const atlasBase = proto.atlas_base || config.atlasBase || null;
  const detailsUrl = saveState.details_url || config.detailsUrl || null;

  // Populate unified topbar save metadata
  const sv = saveState.save || {};
  shell.setSaveMeta({
    saveFilename: sv.save_filename,
    version: sv.map_version,
    playtimeHours: sv.playtime_hours,
  });

  // Validate initial selection
  if (state.selectedTech && !graph.techs[state.selectedTech]) {
    state.selectedTech = null;
    state.chainTarget = null;
    state.mode = "full";
  }
  if (state.chainTarget && !graph.techs[state.chainTarget]) {
    state.chainTarget = state.selectedTech;
  }
  if (state.mode === "chain" && !state.chainTarget) {
    state.mode = "full";
  }

  let renderer = null;
  let layoutReqId = 0;

  // Recycled Catalog DOM state (built once on demand; filtered via .hidden without DOM churn)
  let catalogBuilt = false;
  const catalogRows = new Map(); // techName -> { li, btn }
  let selectedCatalogBtn = null;
  let searchDebounceTimer = 0;

  function syncUrlHash() {
    const p = new URLSearchParams();
    if (state.selectedTech) p.set("tech", state.selectedTech);
    if (state.mode === "chain" && state.chainTarget) {
      p.set("mode", "chain");
      if (state.chainTarget !== state.selectedTech) p.set("target", state.chainTarget);
      if (state.includeResearched) p.set("inc", "1");
    }
    if (state.dir !== "LR") p.set("dir", state.dir);
    const next = p.toString() ? `#${p.toString()}` : "";
    if (window.location.hash !== next) {
      history.replaceState(null, "", next || window.location.pathname + window.location.search);
    }
  }

  function renderResearchStrip() {
    stripActive.textContent = "";
    const actLbl = document.createElement("span");
    actLbl.className = "strip-label";
    actLbl.textContent = "Now Researching";
    stripActive.append(actLbl);

    if (graph.activeName) {
      const t = graph.techs[graph.activeName];
      const st = graph.stateByTech.get(graph.activeName);
      const pct = Math.round(graph.activeProgress * 100);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "strip-pill is-active";
      btn.addEventListener("click", () => selectTech(graph.activeName, { center: true }));

      if (t.i) {
        btn.append(createIconImg({ src: `${iconsBase}${t.i}`, width: 20, height: 20, lazy: false }));
      }
      const title = document.createElement("span");
      title.textContent = st.isInfinite ? `${t.l} ${st.level}` : t.l;
      btn.append(title);

      const prog = document.createElement("progress");
      prog.className = "strip-progress";
      prog.value = pct;
      prog.max = 100;
      prog.setAttribute("aria-label", `${title.textContent} progress`);
      btn.append(prog);

      const pctEl = document.createElement("span");
      pctEl.className = "mono";
      pctEl.textContent = `${pct}%`;
      btn.append(pctEl);

      stripActive.append(btn);
      focusActiveBtn.removeAttribute("aria-disabled");
    } else {
      const none = document.createElement("span");
      none.className = "muted";
      none.textContent = "No active research";
      stripActive.append(none);
      focusActiveBtn.setAttribute("aria-disabled", "true");
    }

    stripQueue.textContent = "";
    const qLbl = document.createElement("span");
    qLbl.className = "strip-label";
    qLbl.textContent = "Up Next";
    stripQueue.append(qLbl);

    const upcoming = graph.queue.filter((q) => q.slot >= 1);
    if (upcoming.length === 0) {
      const empty = document.createElement("span");
      empty.className = "muted";
      empty.textContent = "Queue empty";
      stripQueue.append(empty);
    } else {
      for (const entry of upcoming) {
        const t = graph.techs[entry.name];
        const st = graph.stateByTech.get(entry.name);
        if (!t) continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "strip-pill is-queued";
        btn.addEventListener("click", () => selectTech(entry.name, { center: true }));

        const slotTag = document.createElement("span");
        slotTag.className = "queue-slot-tag";
        slotTag.textContent = `#${entry.slot}`;
        btn.append(slotTag);

        if (t.i) {
          btn.append(createIconImg({ src: `${iconsBase}${t.i}`, width: 20, height: 20, lazy: false }));
        }
        const nameSpan = document.createElement("span");
        nameSpan.textContent = st?.isInfinite ? `${t.l} ${entry.level}` : t.l;
        btn.append(nameSpan);
        stripQueue.append(btn);
      }
    }

    const resCnt = sv.techs_researched ?? graph.researchedSet.size;
    const totCnt = sv.techs_total ?? graph.visibleNames.length;
    const overallPct = totCnt > 0 ? (resCnt / totCnt) * 100 : 0;
    stripSummary.textContent = "";
    const bar = document.createElement("progress");
    bar.className = "strip-overall-bar";
    bar.value = Math.round(overallPct);
    bar.max = 100;
    bar.setAttribute("aria-label", "Overall research completion");
    const txt = document.createElement("span");
    txt.textContent = `${resCnt}/${totCnt} researched (${overallPct.toFixed(1)}%)`;
    stripSummary.append(bar, txt);
  }

  function renderPackFilters() {
    if (!graph.sciencePacks.length) return;
    packFilterWrap.hidden = false;
    packFilterRow.textContent = "";
    for (const sp of graph.sciencePacks) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pack-chip";
      btn.dataset.pack = sp.n;
      btn.setAttribute("aria-pressed", String(state.packFilters.has(sp.n)));
      btn.setAttribute("aria-label", `Filter by ${sp.l}`);
      btn.title = `${sp.l} (${sp.cnt} techs)`;
      if (sp.i) {
        btn.append(createIconImg({ src: `${iconsBase}${sp.i}`, width: 20, height: 20, lazy: false }));
      } else {
        btn.textContent = sp.l.slice(0, 2);
      }
      btn.addEventListener("click", () => {
        if (state.packFilters.has(sp.n)) state.packFilters.delete(sp.n);
        else state.packFilters.add(sp.n);
        btn.setAttribute("aria-pressed", String(state.packFilters.has(sp.n)));
        packFilterClear.hidden = state.packFilters.size === 0;
        applyCatalogFilter();
      });
      packFilterRow.append(btn);
    }
  }

  function ensureCatalogBuilt() {
    if (catalogBuilt) return;
    catalogBuilt = true;
    catalogList.textContent = "";
    catalogRows.clear();

    const frag = document.createDocumentFragment();
    graph.visibleNames.forEach((name, idx) => {
      const t = graph.techs[name];
      const st = graph.stateByTech.get(name);
      const li = document.createElement("li");
      li.className = idx >= 20 ? "catalog-item catalog-item-deferred" : "catalog-item";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "catalog-btn";
      btn.dataset.tech = name;
      if (name === state.selectedTech) {
        btn.setAttribute("aria-current", "true");
        selectedCatalogBtn = btn;
      }

      if (t.i) {
        btn.append(
          createIconImg({
            src: `${iconsBase}${t.i}`,
            width: 30,
            height: 30,
            className: "catalog-icon",
            lazy: idx >= 20,
          })
        );
      }

      const main = document.createElement("div");
      main.className = "catalog-main";

      const titleRow = document.createElement("div");
      titleRow.className = "catalog-title-row";
      const nameSpan = document.createElement("span");
      nameSpan.className = "catalog-name";
      nameSpan.textContent = st.isInfinite ? `${t.l} ${st.level}` : t.l;
      titleRow.append(nameSpan);
      main.append(titleRow);

      const sub = document.createElement("div");
      sub.className = "catalog-sub";

      const meta = STATUS_META[st.status] || STATUS_META.locked;
      const badge = document.createElement("span");
      badge.className = `status-badge ${st.status}`;
      badge.textContent =
        st.status === "active"
          ? `▶ ${Math.round(st.progress * 100)}%`
          : st.status === "queued"
            ? `⏱ #${st.firstQueuePos}`
            : `${meta.short} ${meta.label}`;
      sub.append(badge);

      if (t.tr) {
        const trSpan = document.createElement("span");
        trSpan.textContent = "Trigger";
        sub.append(trSpan);
      } else if ((t.ing || []).length > 0) {
        const packs = document.createElement("span");
        packs.className = "catalog-packs";
        for (const [pname] of t.ing.slice(0, 6)) {
          const packIcon = graph.sciencePackMap.get(pname)?.i || graph.items[`item:${pname}`]?.i;
          if (packIcon) {
            packs.append(
              createIconImg({
                src: `${iconsBase}${packIcon}`,
                width: 14,
                height: 14,
                lazy: idx >= 20,
              })
            );
          }
        }
        sub.append(packs);
      }
      main.append(sub);
      btn.append(main);
      li.append(btn);
      frag.append(li);
      catalogRows.set(name, { li, btn });
    });

    catalogList.append(frag);
  }

  // Single delegated listener for all 398+ catalog rows
  catalogList.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".catalog-btn");
    if (!btn) return;
    const name = btn.dataset.tech;
    if (!name) return;
    selectTech(name, { center: true });
    if (window.innerWidth <= 1080) setCatalogOpen(false);
  });

  function applyCatalogFilter() {
    const matches = graph.filterCatalog({
      query: state.query,
      statusFilter: state.statusFilter,
      packFilters: [...state.packFilters],
    });
    catalogCount.textContent = `${matches.length} of ${graph.visibleNames.length} technologies`;

    const filterActive = Boolean(
      state.query.trim() || state.statusFilter !== "all" || state.packFilters.size > 0
    );
    const matchSet = new Set(matches);
    if (renderer) {
      renderer.setSearchMatches(filterActive ? matchSet : null);
    }

    if (state.catalogOpen) {
      ensureCatalogBuilt();
    }
    if (catalogBuilt) {
      for (const [name, row] of catalogRows.entries()) {
        row.li.hidden = !matchSet.has(name);
      }
    }
  }

  function updateToolbarControls() {
    dirToggle.textContent = state.dir === "LR" ? "→ LR" : "↓ TB";
    dirToggle.setAttribute(
      "aria-label",
      state.dir === "LR"
        ? "Layout direction: Left to Right. Switch to Top to Bottom"
        : "Layout direction: Top to Bottom. Switch to Left to Right"
    );
    simplifyToggle.setAttribute("aria-pressed", String(state.simplifyEdges));
    if (state.mode === "chain") {
      simplifyToggle.setAttribute("aria-disabled", "true");
    } else {
      simplifyToggle.removeAttribute("aria-disabled");
    }

    catalogToggle.setAttribute("aria-pressed", String(state.catalogOpen));
    catalogPane.hidden = !state.catalogOpen;

    if (state.selectedTech) {
      chainModeBtn.removeAttribute("aria-disabled");
      chainModeBtn.setAttribute(
        "aria-pressed",
        String(state.mode === "chain" && state.chainTarget === state.selectedTech)
      );
    } else {
      chainModeBtn.setAttribute("aria-disabled", "true");
      chainModeBtn.setAttribute("aria-pressed", "false");
    }

    if (state.mode === "chain" && state.chainTarget) {
      const t = graph.techs[state.chainTarget];
      const chain = graph.computeResearchChain(state.chainTarget, {
        includeResearched: state.includeResearched,
      });
      chainBanner.hidden = false;
      chainBannerTitle.textContent = t?.l || state.chainTarget;
      chainBannerMeta.textContent =
        chain.counts.remaining === 0
          ? `Already researched · ${chain.counts.totalInChain} techs in full history`
          : `${chain.counts.remaining} remaining · ${chain.counts.alreadyResearched} researched`;
      chainIncludeChk.checked = state.includeResearched;
      chainIncludeChk.disabled = chain.counts.remaining === 0;
    } else {
      chainBanner.hidden = true;
    }
  }

  async function rebuildGraph({ fit = false, centerTarget = null } = {}) {
    const reqId = ++layoutReqId;
    const layout = await layoutEngine.computeAsync({
      mode: state.mode,
      targetName: state.mode === "chain" ? state.chainTarget : state.selectedTech,
      includeResearched: state.includeResearched,
      simplifyEdges: state.simplifyEdges,
      direction: state.dir,
    });
    if (reqId !== layoutReqId) return;

    renderer.renderLayout(layout);
    renderer.setSelection(state.selectedTech);
    updateToolbarControls();

    if (fit) {
      renderer.fitToGraph();
    } else if (centerTarget) {
      renderer.centerOnNode(centerTarget);
    }
  }

  function renderCurrentInspector() {
    if (!state.selectedTech || !graph.techs[state.selectedTech]) {
      inspectorPane.hidden = true;
      inspectorContent.textContent = "";
      return;
    }
    inspectorPane.hidden = false;
    renderInspector(inspectorContent, graph, state.selectedTech, {
      mode: state.mode,
      chainTarget: state.chainTarget,
      includeResearched: state.includeResearched,
      routes: shell.routes,
      onClose: () => {
        state.selectedTech = null;
        if (state.mode === "chain") {
          state.mode = "full";
          state.chainTarget = null;
          rebuildGraph({ fit: true });
        } else {
          renderer.setSelection(null);
          updateToolbarControls();
        }
        renderCurrentInspector();
        highlightCatalogSelection();
        syncUrlHash();
      },
      onSelectTech: (name) => selectTech(name, { center: true }),
      onIsolateChain: (name) => isolateChainFor(name),
      onExitChainMode: () => exitChainMode(),
      onToggleIncludeResearched: (val) => {
        state.includeResearched = Boolean(val);
        if (state.mode === "chain") {
          rebuildGraph({ fit: true });
        }
        renderCurrentInspector();
        syncUrlHash();
      },
      onCenter: (name) => {
        if (!renderer.centerOnNode(name)) {
          state.mode = "full";
          state.chainTarget = null;
          rebuildGraph({ centerTarget: name });
          renderCurrentInspector();
          syncUrlHash();
        }
      },
      onCopyLink: async () => {
        syncUrlHash();
        try {
          await navigator.clipboard.writeText(window.location.href);
          announce(`Copied link to ${graph.techs[state.selectedTech]?.l || state.selectedTech}`);
        } catch {
          announce("Could not copy link to clipboard");
        }
      },
    });
  }

  function highlightCatalogSelection({ scroll = true } = {}) {
    if (selectedCatalogBtn) {
      selectedCatalogBtn.removeAttribute("aria-current");
      selectedCatalogBtn = null;
    }
    if (!catalogBuilt || !state.selectedTech) return;
    const row = catalogRows.get(state.selectedTech);
    if (row) {
      row.btn.setAttribute("aria-current", "true");
      selectedCatalogBtn = row.btn;
      if (scroll && state.catalogOpen && !row.li.hidden) {
        row.btn.scrollIntoView({ block: "nearest" });
      }
    }
  }

  function selectTech(name, { center = false } = {}) {
    if (!name || !graph.techs[name]) return;
    const prevMode = state.mode;
    state.selectedTech = name;

    if (prevMode === "chain") {
      if (!renderer.layout?.nodes.has(name)) {
        state.chainTarget = name;
        rebuildGraph({ fit: true });
      } else {
        renderer.setSelection(name);
        if (center) renderer.centerOnNode(name);
        updateToolbarControls();
      }
    } else {
      renderer.setSelection(name);
      if (center) renderer.centerOnNode(name);
      updateToolbarControls();
    }

    renderCurrentInspector();
    highlightCatalogSelection();
    syncUrlHash();
    announce(`Selected ${graph.techs[name].l}`);
  }

  function isolateChainFor(name) {
    if (!name || !graph.techs[name]) return;
    state.selectedTech = name;
    state.chainTarget = name;
    state.mode = "chain";
    renderCurrentInspector();
    highlightCatalogSelection();
    rebuildGraph({ fit: true });
    syncUrlHash();
    announce(`Showing research chain for ${graph.techs[name]?.l}`);
  }

  function exitChainMode() {
    if (state.mode !== "chain") return;
    state.mode = "full";
    state.chainTarget = null;
    renderCurrentInspector();
    rebuildGraph({ centerTarget: state.selectedTech });
    syncUrlHash();
    announce("Showing full technology tree");
  }

  function toggleChainMode() {
    if (!state.selectedTech) return;
    if (state.mode === "chain" && state.chainTarget === state.selectedTech) {
      exitChainMode();
    } else {
      isolateChainFor(state.selectedTech);
    }
  }

  function setCatalogOpen(open) {
    state.catalogOpen = Boolean(open);
    updateToolbarControls();
    if (state.catalogOpen && !catalogBuilt) {
      applyCatalogFilter();
      highlightCatalogSelection();
    }
  }

  // Instantiate Dual-Canvas renderer and start decoding WebP icon atlas pages off-thread
  renderer = new TechGraphRenderer({
    viewport,
    baseCanvas,
    overlayCanvas,
    zoomLabel,
    graph,
    atlas: proto.atlas || { pages: [], icons: {} },
    atlasPages: [],
    onSelect: (name, opts) => selectTech(name, { center: Boolean(opts?.center) }),
    onDoubleClick: (name) => isolateChainFor(name),
  });

  if (atlasBase && proto.atlas?.pages?.length) {
    const atlasLoader = loadAtlasPages(atlasBase, proto.atlas.pages, () => {
      renderer.requestBaseRender();
    });
    renderer.setAtlasPages(atlasLoader.pages);
  }

  // Wire controls
  catalogToggle.addEventListener("click", () => setCatalogOpen(!state.catalogOpen));

  dirToggle.addEventListener("click", () => {
    state.dir = state.dir === "LR" ? "TB" : "LR";
    try {
      localStorage.setItem(DIR_KEY, state.dir);
    } catch (_) {}
    rebuildGraph({
      fit: state.mode === "chain",
      centerTarget: state.mode === "full" ? state.selectedTech : null,
    });
    syncUrlHash();
  });

  simplifyToggle.addEventListener("click", () => {
    if (simplifyToggle.getAttribute("aria-disabled") === "true") return;
    state.simplifyEdges = !state.simplifyEdges;
    if (proto.layouts?.same_as_reduced) {
      updateToolbarControls();
      return;
    }
    rebuildGraph({ centerTarget: state.selectedTech });
  });

  focusActiveBtn.addEventListener("click", () => {
    if (focusActiveBtn.getAttribute("aria-disabled") === "true" || !graph.activeName) return;
    if (state.mode === "full") {
      selectTech(graph.activeName, { center: true });
      return;
    }
    state.mode = "full";
    state.chainTarget = null;
    state.selectedTech = graph.activeName;
    rebuildGraph({ centerTarget: graph.activeName });
    renderCurrentInspector();
    highlightCatalogSelection();
    syncUrlHash();
  });

  chainModeBtn.addEventListener("click", () => {
    if (chainModeBtn.getAttribute("aria-disabled") === "true") return;
    toggleChainMode();
  });

  chainIncludeChk.addEventListener("change", () => {
    state.includeResearched = chainIncludeChk.checked;
    rebuildGraph({ fit: true });
    renderCurrentInspector();
    syncUrlHash();
  });

  chainExitBtn.addEventListener("click", () => exitChainMode());

  zoomInBtn.addEventListener("click", () => renderer.zoomBy(1.25));
  zoomOutBtn.addEventListener("click", () => renderer.zoomBy(1 / 1.25));
  zoomFitBtn.addEventListener("click", () => renderer.fitToGraph());

  searchInput.addEventListener("input", () => {
    state.query = searchInput.value;
    searchClear.hidden = !state.query;
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = 0;
      applyCatalogFilter();
    }, 90);
  });

  searchClear.addEventListener("click", () => {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = 0;
    }
    state.query = "";
    searchInput.value = "";
    searchClear.hidden = true;
    applyCatalogFilter();
    searchInput.focus();
  });

  for (const chip of statusFilterBar.querySelectorAll(".filter-chip")) {
    chip.addEventListener("click", () => {
      const next = chip.dataset.status || "all";
      state.statusFilter = next;
      for (const c of statusFilterBar.querySelectorAll(".filter-chip")) {
        c.setAttribute("aria-pressed", String(c.dataset.status === next));
      }
      applyCatalogFilter();
    });
  }

  packFilterClear.addEventListener("click", () => {
    state.packFilters.clear();
    for (const b of packFilterRow.querySelectorAll(".pack-chip")) {
      b.setAttribute("aria-pressed", "false");
    }
    packFilterClear.hidden = true;
    applyCatalogFilter();
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (ev) => {
    const tag = document.activeElement?.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (ev.key === "/" && !inInput) {
      ev.preventDefault();
      if (!state.catalogOpen) setCatalogOpen(true);
      searchInput.focus();
      searchInput.select();
    } else if (ev.key === "Escape") {
      if (inInput && searchInput === document.activeElement && state.query) {
        state.query = "";
        searchInput.value = "";
        searchClear.hidden = true;
        applyCatalogFilter();
      } else if (state.mode === "chain") {
        exitChainMode();
      }
    } else if (!inInput && (ev.key === "c" || ev.key === "C")) {
      if (state.selectedTech) toggleChainMode();
    } else if (!inInput && (ev.key === "f" || ev.key === "F")) {
      renderer.fitToGraph();
    } else if (!inInput && (ev.key === "+" || ev.key === "=")) {
      renderer.zoomBy(1.2);
    } else if (!inInput && ev.key === "-") {
      renderer.zoomBy(1 / 1.2);
    }
  });

  window.addEventListener("hashchange", () => {
    const parsed = parseHash();
    if (parsed.dir && parsed.dir !== state.dir) state.dir = parsed.dir;
    state.includeResearched = Boolean(parsed.includeResearched);
    if (parsed.tech && graph.techs[parsed.tech]) {
      state.selectedTech = parsed.tech;
      state.mode = parsed.mode === "chain" ? "chain" : "full";
      state.chainTarget =
        state.mode === "chain"
          ? parsed.target && graph.techs[parsed.target]
            ? parsed.target
            : parsed.tech
          : null;
      rebuildGraph({
        fit: state.mode === "chain",
        centerTarget: state.mode === "full" ? state.selectedTech : null,
      });
      renderCurrentInspector();
      highlightCatalogSelection();
    }
  });

  // Initial render (instant hydration from precomputed full layout — 0 ms main-thread Dagre)
  if (!state.selectedTech) {
    state.selectedTech =
      graph.activeName ||
      graph.visibleNames.find((n) => graph.stateByTech.get(n)?.status === "available") ||
      graph.visibleNames[0] ||
      null;
  }

  renderResearchStrip();
  renderPackFilters();
  updateToolbarControls();
  applyCatalogFilter();
  renderCurrentInspector();

  await rebuildGraph({
    fit: state.mode === "chain",
    centerTarget: state.mode === "full" ? state.selectedTech : null,
  });
  if (state.mode === "full" && !state.selectedTech) {
    renderer.fitToGraph();
  }
  loadingOverlay.hidden = true;

  // Defer catalog scrollIntoView past first paint so initial layout has zero forced reflow
  requestAnimationFrame(() => {
    highlightCatalogSelection({ scroll: true });
    // Fetch lazy Inspector recipe/item details in the background after first paint
    if (!graph.hasDetails && detailsUrl) {
      fetch(detailsUrl)
        .then((res) => (res.ok ? res.json() : null))
        .then((details) => {
          if (!details) return;
          graph.attachDetails(details);
          if (state.selectedTech && !inspectorPane.hidden) {
            renderCurrentInspector();
          }
        })
        .catch((err) => console.warn("Failed to load tech-details:", err));
    }
  });
}

init().catch((err) => {
  console.error("Tech Tree init failed:", err);
  const el = document.getElementById("loading-text");
  if (el) el.textContent = `Error: ${err.message}`;
});
