import { buildMapUrl, buildPediaUrl, buildTechUrl, initAppShell } from "../shared/shell.js";
import { createWorkerRpc } from "../shared/worker_rpc.js";
import * as FlowLayout from "./layout.js";
import { createBlueprintRenderer } from "./blueprint-renderer.js";

const LAST_FLOW_KEY = "recipe-advisor-last-flow";
const LAYOUT_DIR_KEY = "recipe-advisor-layout-dir";

const APP_CONFIG = JSON.parse(document.getElementById("app-config").textContent);
const SHELL = initAppShell(APP_CONFIG);

  let PROTO = null;
  let SAVE_STATE = null;
  let WORKER = null;
  let WORKER_READY = false;
  let ALL_ITEMS_SORTED = [];
  let latestSolveReqId = 0;
  let latestStarterPreviewId = 0;
  let latestBpReqId = 0;
  let bpRenderer = null;
  let bpTiersPopulated = false;

  const state = {
    view: "starter", // "starter" | "workspace"
    mode: "input", // "input" | "target"
    inputKey: "",
    targetKey: "",
    lastInputTargetKey: "",
    lastTargetModeKey: "",
    inputRate: 60,
    targetRate: 10,
    rateUnit: "s", // "s" | "m"
    roundBuildings: false,
    preferElectric: true,
    milestoneId: "current",
    milestones: [],
    relevantLockedTechs: [],
    extraTechs: [],
    itemModes: {}, // itemKey -> "external_import" | "local_craft" | "export" | "void" | "burn" | "use"
    excludedRecipes: [],
    extractedItems: [], // itemKey[] — intermediates extracted ("All") for export
    machineOverrides: {}, // recipeName -> machineName
    moduleOverrides: {}, // recipeName -> { modules: [], beacon: { name, count, modules: [] } | null }
    reachableTargets: [],
    craftableTargets: [],
    suggestedTargets: [],
    starterPreviewSolution: null,
    starterPreviewError: null,
    solution: null,
    solveError: null,
    solveMs: null,
    selectedNodeId: null,
    selectedEdgeIdx: null,
    searchQuery: "",
    fuelName: "coal",
    advancedOpen: false,
    layoutDir: "TB", // "TB" | "LR"
    tx: 40,
    ty: 40,
    scale: 1,
    positions: {},
    undoSnapshot: null,
    blueprintOpen: false,
    blueprintMaximized: false,
    blueprintStyle: "sprites",
    blueprintBeltTier: "",
    blueprintPipeTier: "",
    blueprintPoleTier: "",
    blueprintData: null,
    blueprintTracedItem: null,
  };

  // --- DOM Elements ---
  const homeBtn = document.getElementById("home-btn");
  const saveMetaEl = document.getElementById("save-meta");
  const topbarPickersEl = document.getElementById("topbar-pickers");
  const wsModeToggle = document.getElementById("ws-mode-toggle");
  const topInputPickerEl = document.getElementById("top-input-picker");
  const topInputRateControl = document.getElementById("top-input-rate-control");
  const topPickerArrow = document.getElementById("top-picker-arrow");
  const topTargetRateControl = document.getElementById("top-target-rate-control");
  const targetRateInput = document.getElementById("target-rate-input");
  const targetRateUnitSuffix = document.getElementById("target-rate-unit-suffix");
  const targetRatePresets = [...document.querySelectorAll(".target-rate-preset")];
  const graphSearchBox = document.getElementById("graph-search-box");
  const importsFocusBtn = document.getElementById("imports-focus-btn");
  const unitToggle = document.getElementById("unit-toggle");
  const ceilToggle = document.getElementById("ceil-toggle");
  const compareBtn = document.getElementById("compare-btn");
  const advancedBtn = document.getElementById("advanced-btn");
  const subbarEl = document.getElementById("subbar");
  const stageTabsEl = document.getElementById("stage-tabs");
  const solveStatusEl = document.getElementById("solve-status");
  const resetOverridesBtn = document.getElementById("reset-overrides-btn");
  const advancedDrawerEl = document.getElementById("advanced-drawer");
  const preferElectricChk = document.getElementById("prefer-electric-chk");
  const whatifTechSearch = document.getElementById("whatif-tech-search");
  const clearWhatifBtn = document.getElementById("clear-whatif-btn");
  const whatifTechListEl = document.getElementById("whatif-tech-list");
  const overrideChipsEl = document.getElementById("override-chips");

  const starterPaneEl = document.getElementById("starter-pane");
  const starterStatsEl = document.getElementById("starter-stats");
  const starterResearchBox = document.getElementById("starter-research-box");
  const starterResearchName = document.getElementById("starter-research-name");
  const starterResearchPct = document.getElementById("starter-research-pct");
  const starterResearchBar = document.getElementById("starter-research-bar");
  const resumeRowEl = document.getElementById("resume-row");
  const resumeBtn = document.getElementById("resume-btn");
  const starterModeTablist = document.getElementById("starter-mode-tablist");
  const tabModeInput = document.getElementById("tab-mode-input");
  const tabModeTarget = document.getElementById("tab-mode-target");
  const panelModeInput = document.getElementById("panel-mode-input");
  const panelModeTarget = document.getElementById("panel-mode-target");
  const rawChipsEl = document.getElementById("raw-chips");
  const starterRateInput = document.getElementById("starter-rate-input");
  const starterReachableCount = document.getElementById("starter-reachable-count");
  const starterSuggestionsWrap = document.getElementById("starter-suggestions-wrap");
  const starterSuggestionsFor = document.getElementById("starter-suggestions-for");
  const starterTargetChipsEl = document.getElementById("starter-target-chips");
  const targetQuickChipsEl = document.getElementById("target-quick-chips");
  const starterCraftableCount = document.getElementById("starter-craftable-count");
  const starterTmodeRateInput = document.getElementById("starter-tmode-rate-input");
  const starterImportsPanel = document.getElementById("starter-imports-panel");
  const starterImportsSummary = document.getElementById("starter-imports-summary");
  const starterResetDirectBtn = document.getElementById("starter-reset-direct-btn");
  const starterImportsChecklist = document.getElementById("starter-imports-checklist");
  const starterBuildBtn = document.getElementById("starter-build-btn");
  const starterStatusEl = document.getElementById("starter-status");

  const workspaceEl = document.getElementById("workspace");
  const outerCanvasPane = document.getElementById("canvas-pane");
  const canvasPane = document.getElementById("flow-stage");
  const errorBannerEl = document.getElementById("error-banner");
  const errorBannerMsg = document.getElementById("error-banner-msg");
  const errorBannerActions = document.getElementById("error-banner-actions");
  const worldEl = document.getElementById("world");
  const edgesSvg = document.getElementById("edges-layer");
  const nodesLayer = document.getElementById("nodes-layer");
  const inspectorEl = document.getElementById("inspector");
  const zoomPctEl = document.getElementById("zoom-pct");
  const layoutDirToggle = document.getElementById("layout-dir-toggle");

  // Blueprint Card DOM elements
  const bpToggleBtn = document.getElementById("blueprint-toggle-btn");
  const bpCardEl = document.getElementById("blueprint-card");
  const bpResizeHandle = document.getElementById("bp-resize-handle");
  const bpStatsPill = document.getElementById("bp-stats-pill");
  const bpVerifyBadge = document.getElementById("bp-verify-badge");
  const bpVerifierDrawer = document.getElementById("bp-verifier-drawer");
  const bpStyleSpritesBtn = document.getElementById("bp-style-sprites");
  const bpStyleSchematicBtn = document.getElementById("bp-style-schematic");
  const bpLayerBtns = [...document.querySelectorAll("[data-bp-layer]")];
  const bpBeltTierSel = document.getElementById("bp-belt-tier");
  const bpPipeTierSel = document.getElementById("bp-pipe-tier");
  const bpPoleTierSel = document.getElementById("bp-pole-tier");
  const bpZoomOutBtn = document.getElementById("bp-zoom-out");
  const bpZoomInBtn = document.getElementById("bp-zoom-in");
  const bpZoomPctEl = document.getElementById("bp-zoom-pct");
  const bpZoomFitBtn = document.getElementById("bp-zoom-fit");
  const bpMaximizeBtn = document.getElementById("bp-maximize-btn");
  const bpCloseBtn = document.getElementById("bp-close-btn");
  const bpTechNoticeEl = document.getElementById("bp-tech-notice");
  const bpReturnCurrentBtn = document.getElementById("bp-return-current-btn");
  const bpViewportEl = document.getElementById("bp-viewport");
  const bpBaseCanvas = document.getElementById("bp-base-canvas");
  const bpOverlayCanvas = document.getElementById("bp-overlay-canvas");
  const bpTracePill = document.getElementById("bp-trace-pill");
  const bpTraceLabel = document.getElementById("bp-trace-label");
  const bpTraceClearBtn = document.getElementById("bp-trace-clear");
  const bpTooltipEl = document.getElementById("bp-tooltip");

  const rateInput = document.getElementById("rate-input");
  const rateUnitSuffix = document.getElementById("rate-unit-suffix");
  const ratePresets = [...document.querySelectorAll("#top-input-rate-control .rate-preset")];
  const searchInput = document.getElementById("item-search");
  const datalistEl = document.getElementById("item-datalist");
  const clearSearchBtn = document.getElementById("clear-search");
  const compareDialog = document.getElementById("compare-dialog");
  const compareThead = document.getElementById("compare-thead");
  const cmpCaption = document.getElementById("cmp-caption");
  const compareTbody = document.getElementById("compare-tbody");

  function applyLayoutDirUI() {
    if (!layoutDirToggle) return;
    layoutDirToggle.textContent = state.layoutDir === "TB" ? "↓ TB" : "→ LR";
    layoutDirToggle.setAttribute("aria-pressed", String(state.layoutDir === "LR"));
    layoutDirToggle.title =
      state.layoutDir === "TB"
        ? "Flow: Top-to-Bottom (click to switch to Left-to-Right)"
        : "Flow: Left-to-Right (click to switch to Top-to-Bottom)";
  }
  try {
    const savedDir = localStorage.getItem(LAYOUT_DIR_KEY);
    if (savedDir === "TB" || savedDir === "LR") state.layoutDir = savedDir;
  } catch (_) {}
  applyLayoutDirUI();

  // --- Formatting Helpers ---
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function iconUrl(rel) {
    if (!rel || !PROTO) return "";
    return `${PROTO.icons_base}${rel}`;
  }

  function fmtRate(perSec) {
    if (!Number.isFinite(perSec)) return "—";
    const mult = state.rateUnit === "m" ? 60 : 1;
    const val = perSec * mult;
    const unit = state.rateUnit === "m" ? "/min" : "/s";
    if (val >= 1000) return `${val.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${unit}`;
    if (val >= 100) return `${val.toFixed(1)}${unit}`;
    if (val >= 10) return `${val.toFixed(2).replace(/\.?0+$/, "")}${unit}`;
    return `${val.toFixed(3).replace(/\.?0+$/, "")}${unit}`;
  }

  function fmtCount(exact) {
    const ceilVal = Math.ceil(exact - 1e-9);
    if (state.roundBuildings) return `${ceilVal}×`;
    if (exact > 0 && exact < 0.01) return "<0.01×";
    if (Math.abs(exact - Math.round(exact)) < 1e-4) return `${Math.round(exact)}×`;
    return `${exact.toFixed(2).replace(/\.?0+$/, "")}×`;
  }

  function fmtMW(mw) {
    const abs = Math.abs(mw);
    const sign = mw < 0 ? "−" : "";
    if (abs >= 1) return `${sign}${abs.toFixed(2).replace(/\.?0+$/, "")} MW`;
    return `${sign}${Math.round(abs * 1000)} kW`;
  }

  function itemLabel(key) {
    return PROTO?.items[key]?.l || key;
  }

  function snapshotOverrides() {
    state.undoSnapshot = {
      itemModes: { ...state.itemModes },
      excludedRecipes: [...state.excludedRecipes],
      extractedItems: [...state.extractedItems],
      machineOverrides: { ...state.machineOverrides },
      moduleOverrides: JSON.parse(JSON.stringify(state.moduleOverrides)),
      extraTechs: [...state.extraTechs],
      preferElectric: state.preferElectric,
    };
  }

  function countActiveOverrides() {
    return (
      Object.keys(state.itemModes).length +
      state.excludedRecipes.length +
      state.extractedItems.length +
      Object.keys(state.machineOverrides).length +
      Object.keys(state.moduleOverrides).length +
      state.extraTechs.length +
      (state.preferElectric ? 0 : 1)
    );
  }

  function activeTechSpec() {
    const ms = state.milestones.find((m) => m.id === state.milestoneId);
    const base = ms ? { ...ms.techSpec } : { kind: "current" };
    if (state.extraTechs.length > 0 && base.kind !== "all") {
      base.extraTechs = [...state.extraTechs];
    }
    return base;
  }

  // --- Worker RPC ---
  function callWorker(type, payload) {
    if (!WORKER) {
      return Promise.reject(new Error("Solver worker unavailable"));
    }
    return WORKER.call(type, payload);
  }

  function getExpandedItemKeys() {
    return Object.entries(state.itemModes)
      .filter(([, mode]) => mode === "local_craft")
      .map(([k]) => k);
  }

  // --- URL Hash & Persistence ---
  function buildHashString() {
    if (state.mode === "target") {
      if (!state.targetKey) return "";
      const params = new URLSearchParams();
      params.set("mode", "target");
      params.set("out", state.targetKey);
      params.set("rate", String(Number(state.targetRate.toFixed(4))));
      if (state.rateUnit !== "s") params.set("unit", state.rateUnit);
      if (state.milestoneId && state.milestoneId !== "current") params.set("ms", state.milestoneId);
      if (!state.preferElectric) params.set("elec", "0");
      if (state.extraTechs.length) params.set("techs", state.extraTechs.join(","));
      if (state.excludedRecipes.length) params.set("ban", state.excludedRecipes.join(","));
      if (state.extractedItems.length) params.set("ext", state.extractedItems.join(","));
      if (Object.keys(state.itemModes).length) params.set("modes", JSON.stringify(state.itemModes));
      if (Object.keys(state.machineOverrides).length) params.set("mach", JSON.stringify(state.machineOverrides));
      if (Object.keys(state.moduleOverrides).length) params.set("mod", JSON.stringify(state.moduleOverrides));
      return `#${params.toString()}`;
    }
    if (!state.inputKey || !state.targetKey) return "";
    const params = new URLSearchParams();
    params.set("in", state.inputKey);
    params.set("out", state.targetKey);
    params.set("rate", String(Number(state.inputRate.toFixed(4))));
    if (state.rateUnit !== "s") params.set("unit", state.rateUnit);
    if (state.milestoneId && state.milestoneId !== "current") params.set("ms", state.milestoneId);
    if (!state.preferElectric) params.set("elec", "0");
    if (state.extraTechs.length) params.set("techs", state.extraTechs.join(","));
    if (state.excludedRecipes.length) params.set("ban", state.excludedRecipes.join(","));
    if (state.extractedItems.length) params.set("ext", state.extractedItems.join(","));
    if (Object.keys(state.itemModes).length) params.set("modes", JSON.stringify(state.itemModes));
    if (Object.keys(state.machineOverrides).length) params.set("mach", JSON.stringify(state.machineOverrides));
    if (Object.keys(state.moduleOverrides).length) params.set("mod", JSON.stringify(state.moduleOverrides));
    return `#${params.toString()}`;
  }

  function syncHash() {
    const nextHash = buildHashString();
    if (nextHash) {
      try { localStorage.setItem(LAST_FLOW_KEY, nextHash); } catch (_) {}
      if (window.location.hash !== nextHash) {
        history.replaceState(null, "", nextHash);
      }
    }
  }

  function parseHashString(hashStr) {
    const raw = (hashStr || "").replace(/^#/, "");
    if (!raw) return null;
    const p = new URLSearchParams(raw);
    const mode = p.get("mode") === "target" ? "target" : "input";
    const inKey = p.get("in") || "";
    const outKey = p.get("out") || "";
    if (!outKey && !(mode === "input" && inKey)) return null;
    const safeJson = (s, fallback) => {
      if (!s) return fallback;
      try { return JSON.parse(s); } catch (_) { return fallback; }
    };
    const parsedRate = Number(p.get("rate"));
    const defaultRate = mode === "target" ? 10 : 60;
    const resolvedRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : defaultRate;
    return {
      mode,
      inputKey: mode === "target" ? "" : inKey,
      targetKey: outKey,
      inputRate: mode === "target" ? 60 : resolvedRate,
      targetRate: mode === "target" ? resolvedRate : 10,
      rateUnit: p.get("unit") === "m" ? "m" : "s",
      milestoneId: p.get("ms") || "current",
      preferElectric: p.get("elec") !== "0",
      extraTechs: (p.get("techs") || "").split(",").filter(Boolean),
      excludedRecipes: (p.get("ban") || "").split(",").filter(Boolean),
      extractedItems: (p.get("ext") || "").split(",").filter(Boolean),
      itemModes: safeJson(p.get("modes"), {}),
      machineOverrides: safeJson(p.get("mach"), {}),
      moduleOverrides: safeJson(p.get("mod"), {}),
    };
  }

  // --- Searchable Item Combobox Widget ---
  function createItemPicker(cfg) {
    const wrapEl = document.getElementById(cfg.wrapId);
    const inputEl = document.getElementById(cfg.inputId);
    const iconEl = document.getElementById(cfg.iconId);
    const menuEl = document.getElementById(cfg.menuId);
    let optionsKeys = [];
    let filtered = [];
    let activeIdx = 0;
    let selectedKey = "";
    let isOpen = false;

    function syncSelectedDisplay() {
      const it = selectedKey ? PROTO?.items[selectedKey] : null;
      if (it) {
        inputEl.value = it.l;
        const src = iconUrl(it.i);
        if (src) {
          iconEl.src = src;
          iconEl.hidden = false;
        } else {
          iconEl.hidden = true;
        }
      } else {
        inputEl.value = "";
        iconEl.hidden = true;
      }
    }

    function filterOptions(q) {
      const term = (q || "").trim().toLowerCase();
      const rawSet = new Set(PROTO?.raw_resources || []);
      let scored = [];
      for (const k of optionsKeys) {
        const it = PROTO.items[k];
        if (!it || it.h) continue;
        const loc = it.l.toLowerCase();
        const name = it.n.toLowerCase();
        if (!term) {
          scored.push({ k, rank: rawSet.has(k) ? 0 : 1, loc });
        } else if (loc === term || name === term) {
          scored.push({ k, rank: 0, loc });
        } else if (loc.startsWith(term) || name.startsWith(term)) {
          scored.push({ k, rank: 1, loc });
        } else if (loc.includes(term) || name.includes(term)) {
          scored.push({ k, rank: 2, loc });
        }
      }
      scored.sort((a, b) => a.rank - b.rank || a.loc.localeCompare(b.loc));
      filtered = scored.slice(0, 80).map((x) => x.k);
      activeIdx = 0;
    }

    function renderMenu() {
      menuEl.innerHTML = "";
      if (!filtered.length) {
        menuEl.innerHTML = `<div class="picker-empty">No matching items</div>`;
        return;
      }
      filtered.forEach((k, idx) => {
        const it = PROTO.items[k];
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "picker-option" + (idx === activeIdx ? " active" : "");
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", String(k === selectedKey));
        const src = iconUrl(it.i);
        btn.innerHTML = `
          ${src ? `<img src="${src}" alt="" width="22" height="22" loading="lazy">` : ""}
          <span class="picker-opt-text">
            <span class="picker-opt-name">${esc(it.l)}</span>
            <span class="picker-opt-sub">${esc(it.n)} · ${esc(it.k)}</span>
          </span>
        `;
        btn.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          choose(k);
        });
        menuEl.appendChild(btn);
      });
    }

    function open(showAll) {
      if (inputEl.disabled) return;
      isOpen = true;
      filterOptions(showAll ? "" : inputEl.value);
      renderMenu();
      menuEl.hidden = false;
    }

    function close(restore) {
      isOpen = false;
      menuEl.hidden = true;
      if (restore) syncSelectedDisplay();
    }

    function choose(k) {
      selectedKey = k;
      syncSelectedDisplay();
      close(false);
      cfg.onSelect(k);
    }

    inputEl.addEventListener("focus", () => {
      inputEl.select();
      open(true);
    });
    inputEl.addEventListener("input", () => {
      if (!isOpen) isOpen = true;
      filterOptions(inputEl.value);
      renderMenu();
      menuEl.hidden = false;
    });
    inputEl.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (!isOpen && (ev.key === "ArrowDown" || ev.key === "Enter")) {
        open(true);
        return;
      }
      if (!isOpen) return;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        activeIdx = Math.min(filtered.length - 1, activeIdx + 1);
        renderMenu();
        menuEl.children[activeIdx]?.scrollIntoView({ block: "nearest" });
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        activeIdx = Math.max(0, activeIdx - 1);
        renderMenu();
        menuEl.children[activeIdx]?.scrollIntoView({ block: "nearest" });
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        if (filtered[activeIdx]) choose(filtered[activeIdx]);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        close(true);
      }
    });
    inputEl.addEventListener("blur", () => {
      setTimeout(() => close(true), 120);
    });
    document.addEventListener("pointerdown", (ev) => {
      if (isOpen && !wrapEl.contains(ev.target)) close(true);
    });

    return {
      setOptions(keys) {
        optionsKeys = keys || [];
      },
      setValue(k) {
        selectedKey = k || "";
        syncSelectedDisplay();
      },
      setDisabled(dis) {
        inputEl.disabled = Boolean(dis);
      },
      focus() {
        inputEl.focus();
      },
    };
  }

  let starterInputPicker = null;
  let starterTargetPicker = null;
  let starterTargetModePicker = null;
  let topInputPicker = null;
  let topTargetPicker = null;

  // --- Starter Mode Switcher Tabs (focusgroup="tablist nomemory" + roving fallback) ---
  const HAS_NATIVE_FOCUSGROUP =
    typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;

  function syncModeTabsDOM() {
    const isTarget = state.mode === "target";
    const tabs = [tabModeInput, tabModeTarget];
    const selectedTab = isTarget ? tabModeTarget : tabModeInput;
    for (const tab of tabs) {
      const sel = tab === selectedTab;
      tab.setAttribute("aria-selected", String(sel));
      tab.toggleAttribute("focusgroupstart", sel);
      if (!HAS_NATIVE_FOCUSGROUP) {
        tab.tabIndex = sel ? 0 : -1;
      }
    }
    panelModeInput.hidden = isTarget;
    panelModeTarget.hidden = !isTarget;
  }

  function updateStarterBuildButton() {
    if (state.mode === "target") {
      starterBuildBtn.disabled = !(state.targetKey && !state.starterPreviewError && WORKER_READY);
    } else {
      starterBuildBtn.disabled = !(state.inputKey && state.targetKey);
    }
  }

  function selectStarterMode(nextMode) {
    const normalized = nextMode === "target" ? "target" : "input";
    if (state.mode !== normalized) {
      if (state.mode === "input") {
        state.lastInputTargetKey = state.targetKey;
      } else {
        state.lastTargetModeKey = state.targetKey;
      }
      state.mode = normalized;
      if (normalized === "target") {
        state.targetKey = state.lastTargetModeKey || "";
        starterTargetModePicker?.setValue(state.targetKey);
      } else {
        state.targetKey =
          state.lastInputTargetKey && state.reachableTargets.includes(state.lastInputTargetKey)
            ? state.lastInputTargetKey
            : "";
        starterTargetPicker?.setValue(state.targetKey);
      }
    }
    syncModeTabsDOM();
    if (state.mode === "target") {
      renderTargetQuickChips();
      if (state.targetKey && WORKER_READY) {
        solveStarterTargetPreview();
      } else {
        starterImportsPanel.hidden = true;
      }
    } else {
      renderStarterChips();
    }
    updateStarterBuildButton();
  }

  function setupStarterModeTabs() {
    const tabs = [tabModeInput, tabModeTarget];
    syncModeTabsDOM();

    tabModeInput.addEventListener("click", () => selectStarterMode("input"));
    tabModeTarget.addEventListener("click", () => selectStarterMode("target"));

    // Selection follows focus (both native focusgroup arrow navigation and JS roving fallback)
    tabModeInput.addEventListener("focus", () => {
      if (state.mode !== "input") selectStarterMode("input");
    });
    tabModeTarget.addEventListener("focus", () => {
      if (state.mode !== "target") selectStarterMode("target");
    });

    if (!HAS_NATIVE_FOCUSGROUP && starterModeTablist) {
      starterModeTablist.addEventListener("keydown", (ev) => {
        const idx = tabs.indexOf(document.activeElement);
        if (idx === -1) return;
        const rtl = getComputedStyle(starterModeTablist).direction === "rtl";
        let next = -1;
        if (ev.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + tabs.length) % tabs.length;
        else if (ev.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + tabs.length) % tabs.length;
        else if (ev.key === "Home") next = 0;
        else if (ev.key === "End") next = tabs.length - 1;
        if (next !== -1) {
          ev.preventDefault();
          tabs[next].focus();
        }
      });
    }
  }

  // --- Shared Interactive Imports & Local Crafting Checklist ---
  function renderImportsChecklist(containerEl, sol, opts) {
    if (!containerEl || !sol) return;
    const idPrefix = opts.idPrefix || "imp";
    const showTraceBtn = Boolean(opts.showTraceBtn);
    const showExtractBtn = Boolean(opts.showExtractBtn);
    const onToggleImport = opts.onToggleImport;
    const onToggleExtract = opts.onToggleExtract;

    const reagents = sol.reagents || [];
    const expanded = sol.expanded_items || [];

    const activeRowsHtml = reagents.length
      ? reagents
          .map((r, idx) => {
            const cid = `${idPrefix}-imp-${idx}`;
            const img = iconUrl(r.icon_path);
            const canLocal = Boolean(r.can_craft_locally);
            const badgeHtml = !canLocal
              ? `<span class="import-badge raw-badge">${r.is_raw ? "Raw" : "No recipe"}</span>`
              : `<span class="import-badge craftable-badge">Import</span>`;
            const traceHtml = showTraceBtn
              ? `<button type="button" class="import-trace-btn" data-search="${esc(r.localized)}" aria-label="Trace ${esc(r.localized)} in graph">Trace</button><a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: r.key }))}" title="Inspect ${esc(r.localized)} in Factoriopedia">Pedia →</a>`
              : "";
            return `
              <div class="import-check-row${canLocal ? "" : " is-disabled"}${r.is_raw ? " is-raw" : ""}">
                <label class="import-check-label" for="${cid}">
                  <input type="checkbox" class="import-checkbox" id="${cid}" checked ${canLocal ? "" : "disabled"} data-import-key="${esc(r.key)}">
                  ${img ? `<img class="import-check-icon" src="${img}" alt="" width="22" height="22">` : ""}
                  <span class="import-check-name">${esc(r.localized)}</span>
                  <span class="import-check-rate">${fmtRate(r.rate_per_sec)}</span>
                  ${badgeHtml}
                </label>
                ${traceHtml}
              </div>
            `;
          })
          .join("")
      : `<div class="li-sub">Zero external imports — self-contained local production!</div>`;

    let localFieldsetHtml = "";
    if (expanded.length) {
      const localRowsHtml = expanded
        .map((ex, idx) => {
          const cid = `${idPrefix}-loc-${idx}`;
          const img = iconUrl(ex.icon_path);
          const rateTxt = ex.active ? fmtRate(ex.rate_per_sec) : "0/s";
          const isExtracted = Boolean(ex.is_extracted) || state.extractedItems.includes(ex.key);
          const extractBtnHtml = showExtractBtn
            ? `<button type="button" class="ctrl-btn btn-sm extract-toggle" data-extract-key="${esc(ex.key)}" aria-pressed="${isExtracted}" aria-label="Export ${esc(ex.localized)}" title="${isExtracted ? "Stop extracting for export" : "Extract all produced for export"}">Export</button>`
            : "";
          const traceHtml =
            showTraceBtn
              ? `${ex.active ? `<button type="button" class="import-trace-btn" data-search="${esc(ex.localized)}" aria-label="Trace ${esc(ex.localized)} in graph">Trace</button>` : ""}${extractBtnHtml}<a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: ex.key }))}" title="Inspect ${esc(ex.localized)} in Factoriopedia">Pedia →</a>`
              : "";
          return `
            <div class="import-check-row is-local">
              <label class="import-check-label" for="${cid}">
                <input type="checkbox" class="import-checkbox" id="${cid}" data-import-key="${esc(ex.key)}">
                ${img ? `<img class="import-check-icon" src="${img}" alt="" width="22" height="22">` : ""}
                <span class="import-check-name">${esc(ex.localized)}</span>
                <span class="import-check-rate">${rateTxt}</span>
                <span class="import-badge local-badge">${ex.active ? "Local" : "Unused"}</span>
              </label>
              ${traceHtml}
            </div>
          `;
        })
        .join("");

      localFieldsetHtml = `
        <fieldset class="imports-fieldset">
          <legend>Crafted Locally (${expanded.length}) — re-check to import</legend>
          ${localRowsHtml}
        </fieldset>
      `;
    }

    containerEl.innerHTML = `
      <div class="imports-checklist">
        <fieldset class="imports-fieldset">
          <legend>Active Imports (${reagents.length})</legend>
          ${activeRowsHtml}
        </fieldset>
        ${localFieldsetHtml}
      </div>
    `;

    containerEl.querySelectorAll(".import-checkbox").forEach((chk) => {
      chk.addEventListener("change", () => {
        const key = chk.getAttribute("data-import-key");
        if (key && typeof onToggleImport === "function") {
          onToggleImport(key, chk.checked);
        }
      });
    });

    if (showTraceBtn) {
      containerEl.querySelectorAll(".import-trace-btn[data-search]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const term = btn.getAttribute("data-search") || "";
          setSearch(state.searchQuery === term ? "" : term);
        });
      });
    }

    if (showExtractBtn) {
      containerEl.querySelectorAll("[data-extract-key]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const key = btn.getAttribute("data-extract-key");
          if (key && typeof onToggleExtract === "function") {
            onToggleExtract(key);
          }
        });
      });
    }
  }

  function applyWorkspaceModeUI() {
    const isTarget = state.mode === "target";
    const isWs = state.view === "workspace";
    wsModeToggle.textContent = isTarget ? "← Target" : "Input →";
    wsModeToggle.setAttribute("aria-pressed", String(isTarget));
    wsModeToggle.title = isTarget
      ? "Target-first mode (click to switch to Input-first)"
      : "Input-first mode (click to switch to Target-first)";

    topInputPickerEl.hidden = isTarget;
    topInputRateControl.hidden = isTarget;
    topPickerArrow.hidden = isTarget;
    topTargetRateControl.hidden = !isTarget;
    importsFocusBtn.hidden = !(isWs && isTarget);

    if (topTargetPicker) {
      topTargetPicker.setOptions(isTarget ? state.craftableTargets : state.reachableTargets);
    }
  }

  // --- View Switching ---
  function setView(view) {
    state.view = view;
    const isWs = view === "workspace";
    starterPaneEl.hidden = isWs;
    workspaceEl.hidden = !isWs;
    homeBtn.hidden = !isWs;
    topbarPickersEl.hidden = !isWs;
    subbarEl.hidden = !isWs;
    graphSearchBox.hidden = !isWs;
    unitToggle.hidden = !isWs;
    ceilToggle.hidden = !isWs;
    compareBtn.hidden = !isWs;
    advancedBtn.hidden = !isWs;
    applyWorkspaceModeUI();
    if (!isWs) {
      state.advancedOpen = false;
      advancedDrawerEl.hidden = true;
      advancedBtn.setAttribute("aria-expanded", "false");
      syncModeTabsDOM();
      renderStarterChips();
      renderTargetQuickChips();
      updateResumeRow();
      if (state.mode === "target" && state.targetKey && WORKER_READY) {
        starterTargetModePicker?.setValue(state.targetKey);
        starterTmodeRateInput.value = String(Number(state.targetRate.toFixed(3)));
        solveStarterTargetPreview();
      }
      updateStarterBuildButton();
    }
  }

  // --- Reachability & Suggestions ---
  function rankSuggestedTargets(inputKey, reachableKeys) {
    const rawName = PROTO.items[inputKey]?.n || "";
    const inStem = rawName
      .replace(/^se-core-fragment-/, "")
      .replace(/^(kr-|se-)/, "")
      .replace(/^ore-|-ore$|^raw-/g, "");
    const safeStem = inStem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const priorityPatterns = [
      ...(safeStem
        ? [
            new RegExp(`^(kr-|se-)?${safeStem}(-ore|-plate|-ingot|-block|-rod|-powder|-crystal|-spice|-extract)?$`),
          ]
        : []),
      /-(plate|ingot)$/,
      /-(block|rod|powder|crystal|spice|extract)$/,
      /^(kr-|se-)?(coal|coke|glass|silicon|rare-metals|steel-plate|stone-brick|sand|gravel|iron-gear-wheel|electronic-circuit|tar|coal-gas|syngas|fuelrod-mk01|chromium|pyroflux|methane-gas)$/,
    ];
    return reachableKeys
      .toSorted((a, b) => {
        const na = PROTO.items[a].n;
        const nb = PROTO.items[b].n;
        const ra = priorityPatterns.findIndex((re) => re.test(na));
        const rb = priorityPatterns.findIndex((re) => re.test(nb));
        const sa = ra === -1 ? 99 : ra;
        const sb = rb === -1 ? 99 : rb;
        if (sa !== sb) return sa - sb;
        return PROTO.items[a].l.localeCompare(PROTO.items[b].l);
      })
      .slice(0, 14);
  }

  async function refreshReachableTargets(inputKey, keepCurrentTarget) {
    if (!inputKey || !WORKER_READY) {
      state.reachableTargets = [];
      starterTargetPicker.setOptions([]);
      starterTargetPicker.setDisabled(true);
      topTargetPicker.setOptions([]);
      starterSuggestionsWrap.hidden = true;
      starterReachableCount.textContent = "";
      updateStarterBuildButton();
      return;
    }

    const res = await callWorker("reachableTargets", {
      inputKey,
      techSpec: activeTechSpec(),
      excludedRecipes: state.excludedRecipes,
    });
    state.reachableTargets = res.targets || [];
    starterTargetPicker.setOptions(state.reachableTargets);
    starterTargetPicker.setDisabled(false);
    topTargetPicker.setOptions(state.reachableTargets);
    starterReachableCount.textContent = `(${state.reachableTargets.length} reachable)`;

    if (!keepCurrentTarget || !state.reachableTargets.includes(state.targetKey)) {
      if (!keepCurrentTarget) {
        state.targetKey = "";
        starterTargetPicker.setValue("");
        topTargetPicker.setValue("");
      }
    }

    // Render suggested target chips on starter page
    const suggestions = rankSuggestedTargets(inputKey, state.reachableTargets);
    if (suggestions.length) {
      starterSuggestionsFor.textContent = itemLabel(inputKey);
      starterTargetChipsEl.innerHTML = "";
      for (const tk of suggestions) {
        const it = PROTO.items[tk];
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "raw-chip";
        btn.setAttribute("aria-pressed", String(state.targetKey === tk));
        const src = iconUrl(it.i);
        btn.innerHTML = `${src ? `<img src="${src}" alt="" width="20" height="20">` : ""}<span>${esc(it.l)}</span>`;
        btn.addEventListener("click", () => {
          state.targetKey = tk;
          state.lastInputTargetKey = tk;
          starterTargetPicker.setValue(tk);
          topTargetPicker.setValue(tk);
          updateStarterBuildButton();
          openFlowFromStarter();
        });
        starterTargetChipsEl.appendChild(btn);
      }
      starterSuggestionsWrap.hidden = false;
    } else {
      starterSuggestionsWrap.hidden = true;
    }

    updateStarterBuildButton();
  }

  async function refreshCraftableTargets(forWorkspace) {
    if (!WORKER_READY) return;
    const res = await callWorker("craftableTargets", {
      techSpec: forWorkspace ? activeTechSpec() : { kind: "current" },
      excludedRecipes: forWorkspace ? state.excludedRecipes : [],
    });
    state.craftableTargets = res.targets || [];
    state.suggestedTargets = res.suggested || [];
    starterTargetModePicker?.setOptions(state.craftableTargets);
    if (state.mode === "target") {
      topTargetPicker?.setOptions(state.craftableTargets);
    }
    starterCraftableCount.textContent = `(${state.craftableTargets.length} craftable)`;
    renderTargetQuickChips();
  }

  function renderTargetQuickChips() {
    if (!targetQuickChipsEl || !PROTO) return;
    targetQuickChipsEl.innerHTML = "";
    for (const tk of state.suggestedTargets || []) {
      const it = PROTO.items[tk];
      if (!it) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "raw-chip";
      btn.setAttribute("aria-pressed", String(state.mode === "target" && state.targetKey === tk));
      const src = iconUrl(it.i);
      btn.innerHTML = `${src ? `<img src="${src}" alt="" width="20" height="20">` : ""}<span>${esc(it.l)}</span>`;
      btn.addEventListener("click", () => {
        selectStarterTargetItem(tk);
      });
      targetQuickChipsEl.appendChild(btn);
    }
  }

  function selectStarterTargetItem(tk) {
    const changed = state.targetKey !== tk;
    state.targetKey = tk;
    state.lastTargetModeKey = tk;
    if (changed) {
      state.itemModes = {};
    }
    starterTargetModePicker?.setValue(tk);
    topTargetPicker?.setValue(tk);
    renderTargetQuickChips();
    solveStarterTargetPreview();
  }

  async function solveStarterTargetPreview() {
    if (!WORKER_READY || !state.targetKey || state.mode !== "target") {
      starterImportsPanel.hidden = true;
      updateStarterBuildButton();
      return;
    }
    const myId = ++latestStarterPreviewId;
    starterImportsPanel.hidden = false;
    starterImportsSummary.textContent = "Solving required imports…";
    starterResetDirectBtn.hidden = getExpandedItemKeys().length === 0;

    const rateVal = Number(starterTmodeRateInput.value);
    state.targetRate = Number.isFinite(rateVal) && rateVal > 0 ? rateVal : 10;

    try {
      const res = await callWorker("solve", {
        mode: "target",
        targetKey: state.targetKey,
        targetRate: state.targetRate,
        techSpec: { kind: "current" },
        preferElectric: state.preferElectric,
        excludedRecipes: [],
        itemModes: state.itemModes,
        machineOverrides: {},
        moduleOverrides: {},
      });
      if (myId !== latestStarterPreviewId) return;

      const sol = res.solution;
      if (!sol.ok) {
        state.starterPreviewSolution = null;
        state.starterPreviewError = sol.error || "Unable to solve target";
        starterImportsSummary.textContent = state.starterPreviewError;
        starterImportsChecklist.innerHTML = `<div class="li-sub">${esc(state.starterPreviewError)}</div>`;
        updateStarterBuildButton();
        return;
      }

      state.starterPreviewSolution = sol;
      state.starterPreviewError = null;
      const recipeCount = sol.nodes.filter((n) => n.kind === "recipe" || n.kind === "void" || n.kind === "power").length;
      const bCeil = sol.metrics.total_buildings_ceil;
      const bExact = sol.metrics.total_buildings_exact;
      const impCount = sol.reagents.length;
      starterImportsSummary.textContent =
        `${recipeCount} recipe${recipeCount === 1 ? "" : "s"} · ` +
        `${bCeil} building${bCeil === 1 ? "" : "s"} (${bExact.toFixed(1)} exact) · ` +
        `${impCount} import${impCount === 1 ? "" : "s"}`;
      starterResetDirectBtn.hidden = (sol.expanded_items || []).length === 0;

      renderImportsChecklist(starterImportsChecklist, sol, {
        idPrefix: "starter",
        showTraceBtn: false,
        onToggleImport: (key, shouldImport) => {
          toggleTargetImportItem(key, shouldImport, "starter");
        },
      });
      updateStarterBuildButton();
    } catch (err) {
      if (myId !== latestStarterPreviewId) return;
      state.starterPreviewSolution = null;
      state.starterPreviewError = err.message || String(err);
      starterImportsSummary.textContent = state.starterPreviewError;
      updateStarterBuildButton();
    }
  }

  function toggleTargetImportItem(key, shouldImport, context) {
    if (context === "starter") {
      if (shouldImport) {
        delete state.itemModes[key];
        state.extractedItems = state.extractedItems.filter((x) => x !== key);
      } else {
        state.itemModes[key] = "local_craft";
      }
      solveStarterTargetPreview();
      return;
    }
    snapshotOverrides();
    if (shouldImport) {
      delete state.itemModes[key];
      state.extractedItems = state.extractedItems.filter((x) => x !== key);
    } else {
      state.itemModes[key] = "local_craft";
    }
    state.positions = {};
    refreshTargetMilestonesAndSolve(true);
  }

  function resetTargetToDirect(context) {
    if (context === "workspace") snapshotOverrides();
    for (const [k, mode] of Object.entries(state.itemModes)) {
      if (mode === "local_craft" || mode === "external_import") {
        delete state.itemModes[k];
      }
    }
    state.extractedItems = [];
    if (context === "starter") {
      solveStarterTargetPreview();
    } else {
      state.positions = {};
      refreshTargetMilestonesAndSolve(true);
    }
  }

  function renderStarterChips() {
    rawChipsEl.innerHTML = "";
    for (const rk of PROTO.raw_resources || []) {
      const it = PROTO.items[rk];
      if (!it) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "raw-chip";
      btn.setAttribute("aria-pressed", String(state.inputKey === rk));
      const src = iconUrl(it.i);
      btn.innerHTML = `${src ? `<img src="${src}" alt="" width="20" height="20">` : ""}<span>${esc(it.l)}</span>`;
      btn.addEventListener("click", async () => {
        state.inputKey = rk;
        starterInputPicker.setValue(rk);
        topInputPicker.setValue(rk);
        renderStarterChips();
        await refreshReachableTargets(rk, false);
      });
      rawChipsEl.appendChild(btn);
    }
  }

  function updateResumeRow() {
    let lastHash = "";
    try { lastHash = localStorage.getItem(LAST_FLOW_KEY) || ""; } catch (_) {}
    const parsed = parseHashString(lastHash);
    if (parsed && parsed.mode === "target" && PROTO?.items[parsed.targetKey]) {
      const dispRate = parsed.rateUnit === "m" ? `${Number((parsed.targetRate * 60).toFixed(2))}/min` : `${parsed.targetRate}/s`;
      resumeBtn.textContent = `Resume: ${dispRate} ${itemLabel(parsed.targetKey)} (Target-first)`;
      resumeRowEl.hidden = false;
    } else if (parsed && PROTO?.items[parsed.inputKey] && PROTO?.items[parsed.targetKey]) {
      resumeBtn.textContent = `Resume: ${itemLabel(parsed.inputKey)} → ${itemLabel(parsed.targetKey)} (${parsed.inputRate}/s)`;
      resumeRowEl.hidden = false;
    } else {
      resumeRowEl.hidden = true;
    }
  }

  async function openFlowFromStarter() {
    if (state.mode === "target") {
      if (!state.targetKey) return;
      const rate = Number(starterTmodeRateInput.value);
      state.targetRate = Number.isFinite(rate) && rate > 0 ? rate : 10;
      state.milestoneId = "current";
      // Preserve itemModes from the starter checklist; clear unrelated workspace overrides
      state.excludedRecipes = [];
      state.extractedItems = [];
      state.machineOverrides = {};
      state.moduleOverrides = {};
      state.extraTechs = [];
      state.undoSnapshot = null;
      state.selectedNodeId = null;
      state.selectedEdgeIdx = null;
      state.positions = {};
      setView("workspace");
      topTargetPicker.setValue(state.targetKey);
      await loadPairAndSolve(true);
      return;
    }
    if (!state.inputKey || !state.targetKey) return;
    const rate = Number(starterRateInput.value);
    state.inputRate = Number.isFinite(rate) && rate > 0 ? rate : 60;
    state.milestoneId = "current";
    resetOverridesOnly(false);
    setView("workspace");
    topInputPicker.setValue(state.inputKey);
    topTargetPicker.setValue(state.targetKey);
    await loadPairAndSolve(true);
  }

  function resetOverridesOnly(triggerSolve) {
    state.itemModes = {};
    state.excludedRecipes = [];
    state.extractedItems = [];
    state.machineOverrides = {};
    state.moduleOverrides = {};
    state.extraTechs = [];
    state.preferElectric = true;
    preferElectricChk.checked = true;
    state.undoSnapshot = null;
    if (triggerSolve) {
      state.positions = {};
      if (state.mode === "target") refreshTargetMilestonesAndSolve(true);
      else solveCurrentFlow(true);
    }
  }

  // --- Solve & Milestone Orchestration ---
  async function refreshTargetMilestonesAndSolve(refit) {
    if (!state.targetKey || !WORKER_READY) return;
    const msRes = await callWorker("discoverMilestones", {
      mode: "target",
      targetKey: state.targetKey,
      expandedItems: getExpandedItemKeys(),
      extractedItems: state.extractedItems,
    });
    state.milestones = msRes.milestones || [];
    state.relevantLockedTechs = msRes.relevantLockedTechs || [];
    if (!state.milestones.some((m) => m.id === state.milestoneId)) {
      const cur = state.milestones.find((m) => m.isCurrent) || state.milestones[0];
      state.milestoneId = cur ? cur.id : "current";
    }
    renderStageTabs();
    renderAdvancedDrawer();
    await solveCurrentFlow(refit);
  }

  async function loadPairAndSolve(refit) {
    if (!WORKER_READY) return;
    if (state.mode === "target") {
      if (!state.targetKey) return;
      solveStatusEl.textContent = "Discovering stages…";
      solveStatusEl.classList.add("busy");

      const msRes = await callWorker("discoverMilestones", {
        mode: "target",
        targetKey: state.targetKey,
        expandedItems: getExpandedItemKeys(),
        extractedItems: state.extractedItems,
      });
      state.milestones = msRes.milestones || [];
      state.relevantLockedTechs = msRes.relevantLockedTechs || [];
      if (!state.milestones.some((m) => m.id === state.milestoneId)) {
        const cur = state.milestones.find((m) => m.isCurrent) || state.milestones[0];
        state.milestoneId = cur ? cur.id : "current";
      }
      renderStageTabs();
      renderAdvancedDrawer();
      await refreshCraftableTargets(true);
      await solveCurrentFlow(refit);
      return;
    }

    if (!state.inputKey || !state.targetKey) return;
    solveStatusEl.textContent = "Discovering stages…";
    solveStatusEl.classList.add("busy");

    const msRes = await callWorker("discoverMilestones", {
      mode: "input",
      inputKey: state.inputKey,
      targetKey: state.targetKey,
    });
    state.milestones = msRes.milestones || [];
    state.relevantLockedTechs = msRes.relevantLockedTechs || [];
    if (!state.milestones.some((m) => m.id === state.milestoneId)) {
      const cur = state.milestones.find((m) => m.isCurrent) || state.milestones[0];
      state.milestoneId = cur ? cur.id : "current";
    }
    renderStageTabs();
    renderAdvancedDrawer();
    await refreshReachableTargets(state.inputKey, true);
    await solveCurrentFlow(refit);
  }

  async function solveCurrentFlow(refit) {
    if (!WORKER_READY) return;
    if (state.mode === "target") {
      if (!state.targetKey) return;
    } else if (!state.inputKey || !state.targetKey) {
      return;
    }
    const mySolveId = ++latestSolveReqId;
    solveStatusEl.textContent = "Solving…";
    solveStatusEl.classList.add("busy");
    syncHash();
    renderControlsBar();
    renderAdvancedDrawer();

    try {
      const solvePayload =
        state.mode === "target"
          ? {
              mode: "target",
              targetKey: state.targetKey,
              targetRate: state.targetRate,
              techSpec: activeTechSpec(),
              preferElectric: state.preferElectric,
              excludedRecipes: state.excludedRecipes,
              extractedItems: state.extractedItems,
              itemModes: state.itemModes,
              machineOverrides: state.machineOverrides,
              moduleOverrides: state.moduleOverrides,
            }
          : {
              mode: "input",
              inputKey: state.inputKey,
              targetKey: state.targetKey,
              inputRate: state.inputRate,
              techSpec: activeTechSpec(),
              preferElectric: state.preferElectric,
              excludedRecipes: state.excludedRecipes,
              extractedItems: state.extractedItems,
              itemModes: state.itemModes,
              machineOverrides: state.machineOverrides,
              moduleOverrides: state.moduleOverrides,
            };

      const res = await callWorker("solve", solvePayload);
      if (mySolveId !== latestSolveReqId) return; // stale response

      const sol = res.solution;
      state.solveMs = res.elapsedMs;
      solveStatusEl.classList.remove("busy");

      if (!sol.ok) {
        state.solveError = sol.error || "Solver failed";
        solveStatusEl.textContent = "No solution";
        renderErrorBanner();
        return;
      }

      state.solveError = null;
      errorBannerEl.hidden = true;
      state.solution = sol;
      solveStatusEl.textContent = `Solved in ${Math.max(1, Math.round(res.elapsedMs))} ms`;
      if (sol.mode === "target") {
        document.title = `${fmtRate(sol.target.rate_per_sec)} ${sol.target.localized} | Flow Builder`;
      } else {
        document.title = `${sol.input.localized} → ${sol.target.localized} | Flow Builder`;
      }

      // Validate selection still exists
      if (state.selectedNodeId && !sol.nodes.some((n) => n.id === state.selectedNodeId)) {
        state.selectedNodeId = null;
      }
      if (state.selectedEdgeIdx !== null && state.selectedEdgeIdx >= sol.edges.length) {
        state.selectedEdgeIdx = null;
      }

      renderControlsBar();
      populateSearchDatalist(sol);
      renderGraph(refit);
      renderInspector();
      if (refit) requestAnimationFrame(fitToView);
      syncBlueprintWithState(refit);
    } catch (err) {
      if (mySolveId !== latestSolveReqId) return;
      state.solveError = err.message || String(err);
      solveStatusEl.classList.remove("busy");
      solveStatusEl.textContent = "Error";
      renderErrorBanner();
    }
  }

  function renderErrorBanner() {
    if (!state.solveError) {
      errorBannerEl.hidden = true;
      return;
    }
    errorBannerMsg.textContent = state.solveError;
    errorBannerActions.innerHTML = "";

    if (state.undoSnapshot) {
      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "ctrl-btn accent-btn btn-sm";
      undoBtn.textContent = "Undo last change";
      undoBtn.addEventListener("click", () => {
        const snap = state.undoSnapshot;
        state.itemModes = snap.itemModes;
        state.excludedRecipes = snap.excludedRecipes;
        state.extractedItems = snap.extractedItems || [];
        state.machineOverrides = snap.machineOverrides;
        state.moduleOverrides = snap.moduleOverrides;
        state.extraTechs = snap.extraTechs;
        state.preferElectric = snap.preferElectric;
        preferElectricChk.checked = state.preferElectric;
        state.undoSnapshot = null;
        state.positions = {};
        if (state.mode === "target") refreshTargetMilestonesAndSolve(true);
        else solveCurrentFlow(true);
      });
      errorBannerActions.appendChild(undoBtn);
    }

    if (countActiveOverrides() > 0) {
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "ctrl-btn btn-sm";
      resetBtn.textContent = "Reset overrides";
      resetBtn.addEventListener("click", () => resetOverridesOnly(true));
      errorBannerActions.appendChild(resetBtn);
    }

    if (state.milestoneId !== "all") {
      const allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "ctrl-btn btn-sm";
      allBtn.textContent = "Try All Techs";
      allBtn.addEventListener("click", () => {
        state.milestoneId = "all";
        state.positions = {};
        renderStageTabs();
        solveCurrentFlow(true);
      });
      errorBannerActions.appendChild(allBtn);
    }

    errorBannerEl.hidden = false;
  }

  // --- Controls Rendering ---
  function renderStageTabs() {
    stageTabsEl.innerHTML = "";
    for (const ms of state.milestones) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "stage-tab";
      btn.setAttribute("aria-pressed", String(ms.id === state.milestoneId));
      btn.textContent = ms.label;
      btn.addEventListener("click", async () => {
        if (state.milestoneId === ms.id) return;
        state.milestoneId = ms.id;
        state.selectedNodeId = null;
        state.selectedEdgeIdx = null;
        state.positions = {};
        renderStageTabs();
        if (state.mode === "target") {
          await refreshCraftableTargets(true);
        } else {
          await refreshReachableTargets(state.inputKey, true);
        }
        await solveCurrentFlow(true);
      });
      stageTabsEl.appendChild(btn);
    }
  }

  function renderControlsBar() {
    applyWorkspaceModeUI();
    if (document.activeElement !== rateInput) {
      const displayVal = state.rateUnit === "m" ? state.inputRate * 60 : state.inputRate;
      rateInput.value = String(Number(displayVal.toFixed(3)));
    }
    rateUnitSuffix.textContent = state.rateUnit === "m" ? "/min" : "/s";
    for (const btn of ratePresets) {
      const val = Number(btn.dataset.rate);
      btn.setAttribute("aria-pressed", String(Math.abs(state.inputRate - val) < 1e-6));
    }

    if (document.activeElement !== targetRateInput) {
      const displayTargetVal = state.rateUnit === "m" ? state.targetRate * 60 : state.targetRate;
      targetRateInput.value = String(Number(displayTargetVal.toFixed(3)));
    }
    targetRateUnitSuffix.textContent = state.rateUnit === "m" ? "/min" : "/s";
    for (const btn of targetRatePresets) {
      const val = Number(btn.dataset.targetRate);
      btn.setAttribute("aria-pressed", String(Math.abs(state.targetRate - val) < 1e-6));
    }

    const impCount = state.solution?.reagents?.length ?? 0;
    importsFocusBtn.textContent = `Imports (${impCount})`;

    unitToggle.textContent = state.rateUnit === "s" ? "Rate: /s" : "Rate: /min";
    unitToggle.setAttribute("aria-pressed", String(state.rateUnit === "m"));
    ceilToggle.textContent = state.roundBuildings ? "Built ⌈×⌉" : "Exact ×";
    ceilToggle.setAttribute("aria-pressed", String(state.roundBuildings));

    const ovCount = countActiveOverrides();
    resetOverridesBtn.hidden = ovCount === 0;
    advancedBtn.textContent = ovCount > 0 ? `Advanced (${ovCount}) ▾` : "Advanced ▾";
    updateBlueprintAvailabilityUI();
  }

  function renderAdvancedDrawer() {
    preferElectricChk.checked = state.preferElectric;
    clearWhatifBtn.hidden = state.extraTechs.length === 0;

    // Render What-If tech list
    const q = (whatifTechSearch.value || "").trim().toLowerCase();
    const researched = new Set(SAVE_STATE?.researched_techs || []);
    const relSet = new Set(state.relevantLockedTechs.map((t) => t.name));

    let list = [];
    if (!q) {
      list = state.relevantLockedTechs.map((t) => ({ name: t.name, localized: t.localized, relevant: true }));
      // Ensure already-checked extraTechs stay visible even if not in relevantLockedTechs
      for (const tn of state.extraTechs) {
        if (!relSet.has(tn) && PROTO.technologies[tn]) {
          list.unshift({ name: tn, localized: PROTO.technologies[tn].l, relevant: false });
        }
      }
    } else {
      for (const [tn, t] of Object.entries(PROTO.technologies || {})) {
        if (researched.has(tn)) continue;
        if (tn.toLowerCase().includes(q) || t.l.toLowerCase().includes(q)) {
          list.push({ name: tn, localized: t.l, relevant: relSet.has(tn) });
        }
      }
      list.sort((a, b) => Number(b.relevant) - Number(a.relevant) || a.localized.localeCompare(b.localized));
      list = list.slice(0, 60);
    }

    whatifTechListEl.innerHTML = "";
    if (!list.length) {
      whatifTechListEl.innerHTML = `<div class="picker-empty">No locked technologies matching filter.</div>`;
    } else {
      for (const item of list) {
        const lbl = document.createElement("label");
        lbl.className = "adv-tech-item";
        const checked = state.extraTechs.includes(item.name);
        const techHref = buildTechUrl(SHELL.routes, { tech: item.name, mode: "chain" });
        lbl.innerHTML = `
          <input type="checkbox" ${checked ? "checked" : ""}>
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(item.localized)}</span>
          ${item.relevant ? `<span class="t-rel">Chain</span>` : ""}
          <a class="adv-tech-link" href="${esc(techHref)}" title="Inspect ${esc(item.localized)} in Tech Tree">Tree →</a>
        `;
        lbl.querySelector("input").addEventListener("change", (ev) => {
          snapshotOverrides();
          if (ev.target.checked) {
            if (!state.extraTechs.includes(item.name)) state.extraTechs.push(item.name);
          } else {
            state.extraTechs = state.extraTechs.filter((x) => x !== item.name);
          }
          state.positions = {};
          solveCurrentFlow(true);
        });
        whatifTechListEl.appendChild(lbl);
      }
    }

    // Active Overrides Chips
    overrideChipsEl.innerHTML = "";
    const chips = [];
    for (const [k, mode] of Object.entries(state.itemModes)) {
      const labelMap = {
        external_import: "External",
        local_craft: "Craft Local",
        export: "Export",
        burn: "Burn (Power)",
        void: "Void",
        use: "Use Local",
      };
      chips.push({
        text: `${itemLabel(k)}: ${labelMap[mode] || mode}`,
        remove: () => {
          snapshotOverrides();
          delete state.itemModes[k];
          state.positions = {};
          if (state.mode === "target") refreshTargetMilestonesAndSolve(true);
          else solveCurrentFlow(true);
        },
      });
    }
    for (const rn of state.excludedRecipes) {
      chips.push({
        text: `Banned: ${PROTO.recipes[rn]?.l || rn}`,
        removeLabel: `Remove ban for ${PROTO.recipes[rn]?.l || rn}`,
        remove: () => {
          snapshotOverrides();
          state.excludedRecipes = state.excludedRecipes.filter((x) => x !== rn);
          state.positions = {};
          solveCurrentFlow(true);
        },
      });
    }
    for (const ek of state.extractedItems) {
      chips.push({
        text: `Export: ${itemLabel(ek)}`,
        removeLabel: `Stop extracting ${itemLabel(ek)}`,
        remove: () => {
          toggleExtractItem(ek);
        },
      });
    }
    for (const [rn, mn] of Object.entries(state.machineOverrides)) {
      chips.push({
        text: `${PROTO.recipes[rn]?.l || rn}: ${PROTO.machines[mn]?.l || mn}`,
        remove: () => {
          snapshotOverrides();
          delete state.machineOverrides[rn];
          solveCurrentFlow(false);
        },
      });
    }
    for (const rn of Object.keys(state.moduleOverrides)) {
      chips.push({
        text: `Mods/Beacons: ${PROTO.recipes[rn]?.l || rn}`,
        remove: () => {
          snapshotOverrides();
          delete state.moduleOverrides[rn];
          solveCurrentFlow(false);
        },
      });
    }
    for (const tn of state.extraTechs) {
      chips.push({
        text: `What-If: ${PROTO.technologies[tn]?.l || tn}`,
        remove: () => {
          snapshotOverrides();
          state.extraTechs = state.extraTechs.filter((x) => x !== tn);
          state.positions = {};
          solveCurrentFlow(true);
        },
      });
    }

    if (!chips.length) {
      overrideChipsEl.innerHTML = `<span class="li-sub">No active overrides.</span>`;
    } else {
      for (const ch of chips) {
        const span = document.createElement("span");
        span.className = "override-chip";
        span.innerHTML = `<span>${esc(ch.text)}</span><button type="button" aria-label="${esc(ch.removeLabel || `Remove override: ${ch.text}`)}">×</button>`;
        span.querySelector("button").addEventListener("click", ch.remove);
        overrideChipsEl.appendChild(span);
      }
    }
  }

  function populateSearchDatalist(sol) {
    const terms = new Set();
    for (const n of sol.nodes) {
      terms.add(n.title);
      if (n.machine_localized) terms.add(n.machine_localized);
    }
    for (const e of sol.edges) terms.add(e.item_localized);
    datalistEl.innerHTML = "";
    for (const t of [...terms].sort()) {
      const opt = document.createElement("option");
      opt.value = t;
      datalistEl.appendChild(opt);
    }
  }

  // --- Highlighting ---
  function computeHighlightSets(sol) {
    const q = state.searchQuery.trim().toLowerCase();
    const matchNodes = new Set();
    const matchEdges = new Set();
    let active = false;

    if (q) {
      active = true;
      sol.nodes.forEach((n) => {
        const hay = `${n.title} ${n.item_name || ""} ${n.recipe_name || ""} ${n.machine_localized || ""}`.toLowerCase();
        if (hay.includes(q)) matchNodes.add(n.id);
      });
      sol.edges.forEach((e, idx) => {
        const hay = `${e.item_localized} ${e.item_name}`.toLowerCase();
        if (hay.includes(q)) {
          matchEdges.add(idx);
          matchNodes.add(e.src);
          matchNodes.add(e.dst);
        }
      });
    } else if (state.selectedEdgeIdx !== null) {
      active = true;
      const e = sol.edges[state.selectedEdgeIdx];
      if (e) {
        matchEdges.add(state.selectedEdgeIdx);
        matchNodes.add(e.src);
        matchNodes.add(e.dst);
      }
    } else if (state.selectedNodeId) {
      active = true;
      matchNodes.add(state.selectedNodeId);
      sol.edges.forEach((e, idx) => {
        if (e.src === state.selectedNodeId || e.dst === state.selectedNodeId) {
          matchEdges.add(idx);
          matchNodes.add(e.src);
          matchNodes.add(e.dst);
        }
      });
    }
    return { active, matchNodes, matchEdges };
  }

  // --- Graph Rendering ---
  function renderGraph(forceRecomputeLayout) {
    const sol = state.solution;
    if (!sol) return;
    const layout = FlowLayout.computeLayout(sol, state.layoutDir);
    const freshlyPlaced = new Set();
    if (forceRecomputeLayout || Object.keys(state.positions).length === 0) {
      state.positions = {};
    }
    for (const [id, box] of Object.entries(layout.pos)) {
      if (!state.positions[id]) {
        state.positions[id] = { ...box };
        freshlyPlaced.add(id);
      }
    }
    const hl = computeHighlightSets(sol);

    nodesLayer.innerHTML = "";
    for (const n of sol.nodes) {
      const box = state.positions[n.id];
      if (!box) continue;
      const card = document.createElement("div");
      card.className = `node-card kind-${n.kind}`;
      if (n.kind === "recipe" && !layout.spineIds.has(n.id)) card.classList.add("is-recovery");
      if (n.is_newly_unlocked) card.classList.add("is-new");
      if (state.selectedNodeId === n.id) card.classList.add("selected");
      if (hl.active && !hl.matchNodes.has(n.id)) card.classList.add("dimmed");
      card.style.left = `${box.x}px`;
      card.style.top = `${box.y}px`;
      card.style.width = `${box.w}px`;
      card.dataset.nodeId = n.id;
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");

      const img = iconUrl(n.icon_path);
      const imgHtml = img ? `<img class="node-icon" src="${img}" alt="" width="34" height="34">` : "";

      if (n.kind === "recipe" || n.kind === "void" || n.kind === "power") {
        const mImg = iconUrl(n.machine_icon);
        const mImgHtml = mImg ? `<img class="machine-mini-icon" src="${mImg}" alt="" width="24" height="24">` : "";
        const isFuel = n.burner_fuel_w > 0;
        const isBoilerNode = n.synthetic_kind === "burn_boiler" || n.synthetic_kind === "void_boiler";
        const isGenNode = n.synthetic_kind === "burn_generator";

        let pwrPill = `<span class="pill elec">${fmtMW(n.electric_power_w / 1e6)}</span>`;
        if (isGenNode) {
          pwrPill = `<span class="pill power-gen">+${fmtMW((n.electric_power_gen_w || 0) / 1e6)}</span>`;
        } else if (isBoilerNode) {
          pwrPill = `<span class="pill fuel">${fmtMW((n.thermal_power_w || 0) / 1e6)} thermal</span>`;
        } else if (isFuel) {
          pwrPill = `<span class="pill fuel">Fuel ${fmtMW(n.burner_fuel_w / 1e6)}</span>`;
        } else if (n.kind === "void" && n.electric_power_w === 0) {
          pwrPill = `<span class="pill void-badge">Void</span>`;
        }

        const badge = n.kind === "power"
          ? `<span class="pill power-badge">${n.is_newly_unlocked ? "POWER · NEW" : "POWER"}</span>`
          : n.kind === "void"
            ? `<span class="pill void-badge">VOID</span>`
            : (n.is_newly_unlocked ? `<span class="pill new-badge">NEW</span>` : "");

        const isVoidSteamNode = n.synthetic_kind === "void_steam";
        const subText = isGenNode
          ? `${n.steam_temp ? `${Math.round(n.steam_temp)}°C steam · ` : ""}${fmtMW((n.power_per_machine_w || 0) / 1e6)}/unit`
          : isBoilerNode
            ? `Boiler · ${Math.round(n.steam_temp || 250)}°C steam`
            : isVoidSteamNode
              ? `${Math.round(n.steam_temp || 250)}°C steam vent · ${n.energy_required}s`
              : `${n.recipe_name} · ${n.energy_required}s`;

        const footLeft = isGenNode || isVoidSteamNode
          ? `${fmtRate(n.ingredients?.[0]?.per_sec || 0)} steam`
          : isBoilerNode
            ? `${fmtRate(n.crafts_per_sec)} fuel`
            : `${fmtRate(n.crafts_per_sec)} crafts`;

        const modBadges = [];
        if (n.applied_modules && n.applied_modules.length) {
          modBadges.push(`<span class="pill mod-badge">${n.applied_modules.length} mod${n.applied_modules.length > 1 ? "s" : ""}</span>`);
        }
        if (n.applied_beacon) {
          modBadges.push(`<span class="pill mod-badge">${n.applied_beacon.count}× Beacon</span>`);
        }
        if (n.effective_productivity > 1e-6) {
          modBadges.push(`<span class="pill mod-badge">+${Math.round(n.effective_productivity * 100)}% prod</span>`);
        }
        const modRowHtml = modBadges.length ? `<div class="node-mod-row">${modBadges.join("")}</div>` : "";

        card.innerHTML = `
          <div class="node-head">
            ${imgHtml}
            <div class="node-title-wrap">
              <div class="node-title">${esc(n.title)}</div>
              <div class="node-sub">${esc(subText)}</div>
            </div>
            ${badge}
          </div>
          <div class="node-machine-row">
            ${mImgHtml}
            <span class="machine-count">${fmtCount(n.machine_count)}</span>
            <span class="machine-name">${esc(n.machine_localized)}</span>
          </div>
          ${modRowHtml}
          <div class="node-foot">
            <span>${esc(footLeft)}</span>
            ${pwrPill}
          </div>
        `;
      } else {
        let noteHtml = "";
        let badgeHtml = "";
        if (n.kind === "byproduct") {
          const hints = [];
          if (n.can_burn && n.burn_hint) hints.push(`burnable (+${fmtMW(n.burn_hint.electric_gen_mw)})`);
          if (n.can_void && n.void_hint) hints.push(`voidable (${n.void_hint.machine_localized})`);
          if (n.can_use) hints.push(n.use_hint?.kind === "chain" ? "convertible" : "recyclable");
          if (hints.length) noteHtml = `<div class="byproduct-note">${esc(hints.join(" · "))}</div>`;
        } else if (n.kind === "extracted") {
          badgeHtml = `<span class="pill extract-badge">EXPORT</span>`;
          if (n.fuel_mw > 0 && n.fuel_mj > 0) {
            noteHtml = `<div class="extracted-note">${Number(n.fuel_mj.toFixed(2))} MJ · ${fmtMW(n.fuel_mw)} fuel</div>`;
          }
        }
        card.innerHTML = `
          <div class="node-head">
            ${imgHtml}
            <div class="node-title-wrap">
              <div class="node-title">${esc(n.title)}</div>
              <div class="node-sub">${esc(n.subtitle)}</div>
            </div>
            ${badgeHtml}
          </div>
          <div class="rate-big">${fmtRate(n.rate_per_sec)}</div>
          ${noteHtml}
        `;
      }

      let dragged = false;
      card.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        dragged = false;
        const startX = ev.clientX;
        const startY = ev.clientY;
        const origX = box.x;
        const origY = box.y;
        card.setPointerCapture(ev.pointerId);

        const onMove = (mv) => {
          const dx = (mv.clientX - startX) / state.scale;
          const dy = (mv.clientY - startY) / state.scale;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragged = true;
          if (!dragged) return;
          box.lane = null;
          box.x = origX + dx;
          box.y = origY + dy;
          card.style.left = `${box.x}px`;
          card.style.top = `${box.y}px`;
          renderEdgesOnly();
        };
        const onUp = () => {
          card.removeEventListener("pointermove", onMove);
          card.removeEventListener("pointerup", onUp);
          card.removeEventListener("pointercancel", onUp);
          if (!dragged) {
            state.selectedEdgeIdx = null;
            state.selectedNodeId = state.selectedNodeId === n.id ? null : n.id;
            renderGraph(false);
            renderInspector();
          }
        };
        card.addEventListener("pointermove", onMove);
        card.addEventListener("pointerup", onUp);
        card.addEventListener("pointercancel", onUp);
      });

      card.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          state.selectedEdgeIdx = null;
          state.selectedNodeId = state.selectedNodeId === n.id ? null : n.id;
          renderGraph(false);
          renderInspector();
        }
      });

      nodesLayer.appendChild(card);
    }

    nodesLayer.querySelectorAll(".node-card").forEach((card) => {
      const id = card.dataset.nodeId;
      const box = id ? state.positions[id] : null;
      if (!box || card.offsetHeight <= 0) return;
      const actualH = card.offsetHeight;
      if (freshlyPlaced.has(id) && actualH !== box.h) {
        const deltaH = actualH - box.h;
        box.y = Math.round(box.y - deltaH / 2);
        card.style.top = `${box.y}px`;
      }
      box.h = actualH;
    });

    renderEdgesOnly();
  }

  function renderEdgesOnly() {
    const sol = state.solution;
    if (!sol) return;
    const hl = computeHighlightSets(sol);
    const NS = "http://www.w3.org/2000/svg";
    edgesSvg.innerHTML = "";

    const defs = document.createElementNS(NS, "defs");
    const roles = [
      ["primary", "var(--primary-edge)"],
      ["recycled", "var(--recycled-edge)"],
      ["reagent", "var(--reagent-edge)"],
      ["byproduct_export", "var(--byproduct-edge)"],
      ["power", "var(--power-edge)"],
      ["void", "var(--void-edge)"],
      ["extracted_export", "var(--output-edge)"],
      ["output", "var(--output-edge)"],
    ];
    for (const [role, color] of roles) {
      const marker = document.createElementNS(NS, "marker");
      marker.setAttribute("id", `arrow-${role}`);
      marker.setAttribute("viewBox", "0 0 10 10");
      marker.setAttribute("refX", "8.5");
      marker.setAttribute("refY", "5");
      marker.setAttribute("markerWidth", "7");
      marker.setAttribute("markerHeight", "7");
      marker.setAttribute("orient", "auto-start-reverse");
      const p = document.createElementNS(NS, "path");
      p.setAttribute("d", "M 0 1.5 L 9 5 L 0 8.5 z");
      p.setAttribute("fill", color);
      marker.appendChild(p);
      defs.appendChild(marker);
    }
    edgesSvg.appendChild(defs);

    const outGroups = new Map();
    const inGroups = new Map();
    sol.edges.forEach((e, idx) => {
      const sb = state.positions[e.src];
      const db = state.positions[e.dst];
      if (!sb || !db) return;
      const side = FlowLayout.pickSides(sb, db, e.role, state.layoutDir);
      const ok = `${e.src}:${side.srcSide}`;
      const ik = `${e.dst}:${side.dstSide}`;
      if (!outGroups.has(ok)) outGroups.set(ok, []);
      if (!inGroups.has(ik)) inGroups.set(ik, []);
      outGroups.get(ok).push({ idx, otherY: db.y + db.h / 2, otherX: db.x + db.w / 2 });
      inGroups.get(ik).push({ idx, otherY: sb.y + sb.h / 2, otherX: sb.x + sb.w / 2 });
    });
    for (const [key, list] of outGroups.entries()) {
      const side = key.slice(key.lastIndexOf(":") + 1);
      if (side === "top" || side === "bottom") {
        list.sort((a, b) => a.otherX - b.otherX || a.otherY - b.otherY);
      } else {
        list.sort((a, b) => a.otherY - b.otherY || a.otherX - b.otherX);
      }
    }
    for (const [key, list] of inGroups.entries()) {
      const side = key.slice(key.lastIndexOf(":") + 1);
      if (side === "top" || side === "bottom") {
        list.sort((a, b) => a.otherX - b.otherX || a.otherY - b.otherY);
      } else {
        list.sort((a, b) => a.otherY - b.otherY || a.otherX - b.otherX);
      }
    }

    const pairSet = new Set(sol.edges.map((e) => `${e.src}->${e.dst}`));
    const labelBoxes = [];

    sol.edges.forEach((e, idx) => {
      const sb = state.positions[e.src];
      const db = state.positions[e.dst];
      if (!sb || !db) return;

      const { srcSide, dstSide } = FlowLayout.pickSides(sb, db, e.role, state.layoutDir);
      const oList = outGroups.get(`${e.src}:${srcSide}`) || [];
      const iList = inGroups.get(`${e.dst}:${dstSide}`) || [];
      const oPos = oList.findIndex((x) => x.idx === idx);
      const iPos = iList.findIndex((x) => x.idx === idx);

      const p1 = FlowLayout.portCoord(sb, srcSide, oPos, oList.length);
      const p2 = FlowLayout.portCoord(db, dstSide, iPos, iList.length);

      let bowOffset = 0;
      if (pairSet.has(`${e.dst}->${e.src}`)) {
        const rev = FlowLayout.pickSides(db, sb, e.role, state.layoutDir);
        const sameChannel = srcSide === rev.dstSide && dstSide === rev.srcSide;
        if (sameChannel) {
          const dir = e.src < e.dst ? 1 : -1;
          if (srcSide === "bottom" || srcSide === "top") {
            p1.x += dir * 48;
            p2.x += dir * 48;
            bowOffset = dir * 36;
          } else {
            p1.y += dir * 24;
            p2.y += dir * 24;
            bowOffset = dir * 28;
          }
        }
      }

      const { d, lx, ly } = FlowLayout.makeCurve(p1, p2, srcSide, dstSide, bowOffset);
      const g = document.createElementNS(NS, "g");
      g.setAttribute("class", "edge-group");
      if (hl.active && !hl.matchEdges.has(idx)) g.classList.add("dimmed");
      if (hl.active && hl.matchEdges.has(idx)) g.classList.add("highlighted");

      const hit = document.createElementNS(NS, "path");
      hit.setAttribute("class", "edge-hit");
      hit.setAttribute("d", d);

      const strokeW = Math.min(5.2, Math.max(2.0, 1.8 + Math.log10(1 + e.rate_per_sec) * 1.15));
      const path = document.createElementNS(NS, "path");
      path.setAttribute("class", `edge-path role-${e.role}`);
      path.setAttribute("d", d);
      path.setAttribute("stroke-width", strokeW.toFixed(2));
      path.setAttribute("marker-end", `url(#arrow-${e.role})`);

      g.appendChild(hit);
      g.appendChild(path);

      const rateTxt = fmtRate(e.rate_per_sec);
      const itemTxt = e.item_localized.length > 22 ? e.item_localized.slice(0, 20) + "…" : e.item_localized;
      const bw = Math.max(76, Math.max(rateTxt.length * 7.2, itemTxt.length * 6.0) + 16);
      const bh = 30;
      let adjY = ly;
      for (let pass = 0; pass < 8; pass++) {
        let shifted = false;
        for (const prev of labelBoxes) {
          if (Math.abs(lx - prev.x) < (bw + prev.w) / 2 - 4 && Math.abs(adjY - prev.y) < bh + 4) {
            adjY = prev.y + bh + 6;
            shifted = true;
          }
        }
        if (!shifted) break;
      }
      labelBoxes.push({ x: lx, y: adjY, w: bw, h: bh });

      const rect = document.createElementNS(NS, "rect");
      rect.setAttribute("class", "edge-label-bg");
      rect.setAttribute("x", (lx - bw / 2).toFixed(1));
      rect.setAttribute("y", (adjY - bh / 2).toFixed(1));
      rect.setAttribute("width", bw.toFixed(1));
      rect.setAttribute("height", bh.toFixed(1));

      const t1 = document.createElementNS(NS, "text");
      t1.setAttribute("class", "edge-label-text");
      t1.setAttribute("x", lx.toFixed(1));
      t1.setAttribute("y", (adjY - 5).toFixed(1));
      t1.textContent = rateTxt;

      const t2 = document.createElementNS(NS, "text");
      t2.setAttribute("class", "edge-label-sub");
      t2.setAttribute("x", lx.toFixed(1));
      t2.setAttribute("y", (adjY + 7).toFixed(1));
      t2.textContent = itemTxt;

      g.appendChild(rect);
      g.appendChild(t1);
      g.appendChild(t2);

      g.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.selectedNodeId = null;
        state.selectedEdgeIdx = state.selectedEdgeIdx === idx ? null : idx;
        renderGraph(false);
        renderInspector();
      });

      edgesSvg.appendChild(g);
    });
  }

  // --- Mode Override Actions ---
  function setItemMode(itemKey, mode) {
    snapshotOverrides();
    if (state.mode === "target" && (mode === "external_import" || !mode || mode === "auto")) {
      delete state.itemModes[itemKey];
    } else if (!mode || mode === "auto") {
      delete state.itemModes[itemKey];
    } else {
      state.itemModes[itemKey] = mode;
    }
    if (mode !== "local_craft") {
      state.extractedItems = state.extractedItems.filter((x) => x !== itemKey);
    }
    state.selectedEdgeIdx = null;
    state.positions = {};
    if (state.mode === "target" && (mode === "local_craft" || mode === "external_import" || !mode || mode === "auto")) {
      refreshTargetMilestonesAndSolve(true);
    } else {
      solveCurrentFlow(true);
    }
  }

  function toggleExtractItem(itemKey) {
    if (!itemKey || itemKey === state.targetKey) return;
    if (state.mode === "input" && itemKey === state.inputKey) return;
    snapshotOverrides();
    const isCurrentlyExtracted = state.extractedItems.includes(itemKey);
    if (isCurrentlyExtracted) {
      state.extractedItems = state.extractedItems.filter((x) => x !== itemKey);
      if (state.selectedNodeId === `extract:${itemKey}`) {
        state.selectedNodeId = null;
      }
    } else {
      state.extractedItems = [...state.extractedItems, itemKey];
      const cur = state.itemModes[itemKey];
      if (cur === "burn" || cur === "void" || cur === "use" || cur === "external_import") {
        delete state.itemModes[itemKey];
      }
      if (state.mode === "target") {
        state.itemModes[itemKey] = "local_craft";
      }
    }
    state.positions = {};
    if (state.mode === "target") {
      refreshTargetMilestonesAndSolve(true);
    } else {
      solveCurrentFlow(true);
    }
  }

  function excludeRecipe(recipeName) {
    snapshotOverrides();
    if (!state.excludedRecipes.includes(recipeName)) {
      state.excludedRecipes.push(recipeName);
    }
    state.selectedNodeId = null;
    state.positions = {};
    solveCurrentFlow(true);
  }

  function setMachineOverride(recipeName, machineName) {
    snapshotOverrides();
    if (!machineName) delete state.machineOverrides[recipeName];
    else state.machineOverrides[recipeName] = machineName;
    solveCurrentFlow(false);
  }

  function setModuleOverride(recipeName, modConfig) {
    snapshotOverrides();
    const hasMods = modConfig.modules && modConfig.modules.some(Boolean);
    const hasBeacon = modConfig.beacon && modConfig.beacon.name && modConfig.beacon.count > 0;
    if (!hasMods && !hasBeacon) {
      delete state.moduleOverrides[recipeName];
    } else {
      state.moduleOverrides[recipeName] = modConfig;
    }
    solveCurrentFlow(false);
  }

  // --- Inspector Rendering ---
  function buildByproductControlsHtml(itemKey, currentMode, opts) {
    const canVoid = Boolean(opts?.canVoid);
    const canBurn = Boolean(opts?.canBurn);
    const canUse = Boolean(opts?.canUse);
    const canPromote = Boolean(opts?.canPromote);
    const voidHint = opts?.voidHint || null;
    const burnHint = opts?.burnHint || null;
    const useHint = opts?.useHint || null;
    const label = itemLabel(itemKey);

    let burnTitle = "Burn solid fuel in boilers + steam generators for electric power";
    if (burnHint) {
      const ashNote = burnHint.burnt_result_localized ? `, leaves ${burnHint.burnt_result_localized}` : "";
      burnTitle = `Burn for +${fmtMW(burnHint.electric_gen_mw)} via ${burnHint.boiler_localized} → ${burnHint.generator_localized}${ashNote}`;
    }

    let voidTitle = "No void recipe available";
    if (canVoid) {
      if (voidHint?.void_type === "boiler_vent") {
        const ashNote = voidHint.burnt_result_localized ? `, leaves ${voidHint.burnt_result_localized}` : "";
        voidTitle = `Void via ${voidHint.machine_localized} (vents steam${ashNote})`;
      } else if (voidHint?.machine_localized) {
        voidTitle = `Void via ${voidHint.machine_localized}`;
      } else {
        voidTitle = "Add Py void machine (Sinkhole / Exhaust pipe / Burner)";
      }
    }

    let useTitle = "No local conversion or recycling route";
    if (canUse) {
      const targets = (useHint?.target_labels || []).join(", ");
      const recipes = (useHint?.recipe_labels || []).join(", ");
      if (useHint?.kind === "chain") {
        useTitle = targets
          ? `Convert ${label} into ${targets}${recipes ? ` via ${recipes}` : ""} (keeps current upstream chain)`
          : `Convert ${label} into active chain intermediates (keeps current upstream chain)`;
      } else if (targets) {
        useTitle = `Recycle ${label} into ${targets}${recipes ? ` via ${recipes}` : ""}`;
      } else {
        useTitle = "Recycle locally into required reagents";
      }
    }

    const showBurn = canBurn || currentMode === "burn";
    const burnBtnHtml = showBurn
      ? `<button type="button" class="seg-btn burn-mode" data-item-mode="${esc(itemKey)}" data-mode="burn" aria-pressed="${currentMode === "burn"}" aria-label="Burn ${esc(label)} for power" ${canBurn ? "" : "disabled"} title="${esc(burnTitle)}">Burn</button>`
      : "";

    const promoteTitle = `Promote ${label} into chain: unblock ${label} and re-optimize the full chain through it`;
    const promoteBtnHtml = canPromote
      ? `<button type="button" class="ctrl-btn btn-sm promote-btn" data-item-mode="${esc(itemKey)}" data-mode="local_craft" aria-label="Promote ${esc(label)} into chain" aria-description="${esc(promoteTitle)}" title="${esc(promoteTitle)}">Promote</button>`
      : "";

    return `
      <div class="byproduct-actions">
        <span class="seg-group" role="group" aria-label="Byproduct handling for ${esc(label)}">
          <button type="button" class="seg-btn" data-item-mode="${esc(itemKey)}" data-mode="export" aria-pressed="${currentMode === "export"}" aria-label="Export ${esc(label)}">Export</button>
          ${burnBtnHtml}
          <button type="button" class="seg-btn void-mode" data-item-mode="${esc(itemKey)}" data-mode="void" aria-pressed="${currentMode === "void"}" aria-label="Void ${esc(label)}" ${canVoid ? "" : "disabled"} title="${esc(voidTitle)}">Void</button>
          <button type="button" class="seg-btn" data-item-mode="${esc(itemKey)}" data-mode="use" aria-pressed="${currentMode === "use"}" aria-label="Use ${esc(label)} locally" aria-description="${esc(useTitle)}" ${canUse ? "" : "disabled"} title="${esc(useTitle)}">Use</button>
        </span>
        ${promoteBtnHtml}
      </div>
    `;
  }

  function renderInspector() {
    const sol = state.solution;
    if (!sol) {
      inspectorEl.innerHTML = "";
      return;
    }
    const m = sol.metrics;

    const isTargetMode = sol.mode === "target";

    let selectionHtml = "";
    if (state.selectedEdgeIdx !== null) {
      const e = sol.edges[state.selectedEdgeIdx];
      if (e) {
        const srcNode = sol.nodes.find((n) => n.id === e.src);
        const dstNode = sol.nodes.find((n) => n.id === e.dst);
        const img = iconUrl(e.icon_path);
        const isIntermediate =
          e.item_key !== sol.input?.key &&
          e.item_key !== sol.target.key &&
          srcNode?.kind === "recipe" &&
          dstNode?.kind === "recipe";
        const isExtractedEdge = dstNode?.kind === "extracted";
        const isByproductEdge = dstNode?.kind === "byproduct";
        const curMode = state.itemModes[e.item_key];
        let toggleHtml = "";
        let byproductEdgeControlsHtml = "";
        if (isIntermediate) {
          const extractBtn = `<button type="button" class="ctrl-btn btn-sm extract-toggle" data-extract-item="${esc(e.item_key)}" aria-pressed="false" aria-label="Extract ${esc(e.item_localized)} for export">Extract for Export</button>`;
          if (isTargetMode) {
            toggleHtml = `${extractBtn}<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(e.item_key)}" data-mode="external_import">Move to External Import</button>`;
          } else {
            toggleHtml = `${extractBtn}<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(e.item_key)}" data-mode="${curMode === "external_import" ? "local_craft" : "external_import"}">${curMode === "external_import" ? "Craft Locally" : "Move to External Import"}</button>`;
          }
        } else if (isExtractedEdge) {
          toggleHtml = `<button type="button" class="ctrl-btn btn-sm extract-toggle" data-extract-item="${esc(e.item_key)}" aria-pressed="true" aria-label="Stop extracting ${esc(e.item_localized)}">Stop Extracting</button>`;
        } else if (isByproductEdge) {
          byproductEdgeControlsHtml = `<div class="action-row">${buildByproductControlsHtml(dstNode.item_key, dstNode.mode || "export", {
            canVoid: dstNode.can_void,
            canBurn: dstNode.can_burn,
            canUse: dstNode.can_use,
            canPromote: dstNode.can_promote,
            voidHint: dstNode.void_hint,
            burnHint: dstNode.burn_hint,
            useHint: dstNode.use_hint,
          })}</div>`;
        } else if (isTargetMode && srcNode?.kind === "reagent" && srcNode.can_craft_locally) {
          toggleHtml = `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(e.item_key)}" data-mode="local_craft">Craft Locally</button>`;
        }
        selectionHtml = `
          <section class="panel-section">
            <div class="inspector-detail-header">
              ${img ? `<img src="${img}" alt="" width="30" height="30" class="node-icon">` : ""}
              <div>
                <h2>${esc(e.item_localized)}</h2>
                <div class="li-sub">${esc(e.role.replace("_", " "))} · ${esc(e.item_kind)}</div>
              </div>
            </div>
            <div class="rate-big">${fmtRate(e.rate_per_sec)}</div>
            <p class="li-sub" style="margin:6px 0 8px;">
              From <strong>${esc(srcNode?.title || e.src)}</strong> → <strong>${esc(dstNode?.title || e.dst)}</strong>
            </p>
            ${byproductEdgeControlsHtml}
            <div class="action-row">
              <button type="button" class="ctrl-btn btn-sm" id="trace-selected-item">Trace all ${esc(e.item_localized)}</button>
              ${toggleHtml}
              <a class="cross-link-chip" href="${esc(buildPediaUrl(SHELL.routes, { type: e.item_kind, name: e.item_name }))}">Factoriopedia →</a>
              <a class="cross-link-chip" href="${esc(buildMapUrl(SHELL.routes, { item: e.item_key }))}">Find in Factory →</a>
            </div>
          </section>
        `;
      }
    } else if (state.selectedNodeId) {
      const n = sol.nodes.find((x) => x.id === state.selectedNodeId);
      if (n && (n.kind === "recipe" || n.kind === "void" || n.kind === "power")) {
        const img = iconUrl(n.icon_path);
        const isSynthetic = Boolean(n.synthetic_kind);
        const isGenNode = n.synthetic_kind === "burn_generator";
        const isBoilerNode = n.synthetic_kind === "burn_boiler" || n.synthetic_kind === "void_boiler";

        const ingsHtml = n.ingredients.map((i) => `
          <li>
            <span class="li-name"><a class="inline-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: i.key }))}" title="Inspect ${esc(i.localized)} in Factoriopedia">${esc(i.localized)}</a> <span class="li-sub">(${Number(i.per_craft.toFixed(3))}/craft)</span></span>
            <span class="li-rate">${fmtRate(i.per_sec)}</span>
          </li>
        `).join("");
        const consumedInternally = new Set();
        if (!isSynthetic) {
          const recipeKindsById = new Map(sol.nodes.map((x) => [x.id, x.kind]));
          for (const edge of sol.edges) {
            if (recipeKindsById.get(edge.dst) === "recipe") {
              consumedInternally.add(edge.item_key);
            }
          }
        }
        const prodsHtml = n.products.length
          ? n.products.map((p) => {
            const isExt = state.extractedItems.includes(p.key);
            const canExtract =
              !isSynthetic &&
              p.key !== sol.target.key &&
              p.key !== sol.input?.key &&
              (consumedInternally.has(p.key) || isExt);
            const extBtnHtml = canExtract
              ? `<button type="button" class="ctrl-btn btn-sm extract-toggle" data-extract-item="${esc(p.key)}" aria-pressed="${isExt}" aria-label="Export ${esc(p.localized)}" title="${isExt ? "Stop extracting for export" : "Extract all produced for export"}">Export</button>`
              : "";
            return `
            <li>
              <span class="li-name"><a class="inline-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: p.key }))}" title="Inspect ${esc(p.localized)} in Factoriopedia">${esc(p.localized)}</a> <span class="li-sub">(${p.per_craft.toFixed(2).replace(/\.?0+$/, "")}/craft${p.probability < 1 ? `, p=${p.probability}` : ""})</span></span>
              <span class="li-rate">${fmtRate(p.per_sec)}</span>
              ${extBtnHtml}
            </li>
          `;
          }).join("")
          : isGenNode
            ? `<li><span class="li-name">Electric power <span class="li-sub">(${fmtMW((n.power_per_machine_w || 0) / 1e6)}/unit)</span></span><span class="li-rate power-surplus">+${fmtMW((n.electric_power_gen_w || 0) / 1e6)}</span></li>`
            : `<li class="li-sub">None (voided)</li>`;

        // Build Advanced Machine / Modules / Beacons disclosure
        const curMachOv = state.machineOverrides[n.recipe_name] || "";
        const machOptions = [
          `<option value="">Auto (${esc(n.machine_localized)})</option>`,
          ...(n.available_machines || []).map((mm) => {
            const specTxt = mm.power_per_machine_w > 0
              ? `${Math.round((mm.effectivity || 1) * 100)}% eff · ${fmtMW(mm.power_per_machine_w / 1e6)}`
              : `${mm.speed}× · ${mm.energy_source}`;
            return `<option value="${esc(mm.name)}"${curMachOv === mm.name ? " selected" : ""}>${esc(mm.localized)} (${esc(specTxt)})</option>`;
          }),
        ].join("");

        const curModOv = state.moduleOverrides[n.recipe_name] || { modules: [], beacon: null };
        const unlockedModSet = new Set(sol.unlocked_modules || []);
        const unlockedBeaconSet = new Set(sol.unlocked_beacons || []);
        const allowedEff = n.machine_allowed_effects;
        const availMods = (PROTO.modules || []).filter((mod) => {
          if (mod.pr > 0 && (!n.allow_productivity || (allowedEff && !allowedEff.includes("productivity")))) return false;
          return true;
        });

        let slotsHtml = `<div class="li-sub">Selected machine has 0 module slots.</div>`;
        if (n.machine_module_slots > 0) {
          const slotSelects = [];
          for (let s = 0; s < n.machine_module_slots; s++) {
            const val = (curModOv.modules && curModOv.modules[s]) || "";
            const opts = [
              `<option value="">Empty slot ${s + 1}</option>`,
              ...availMods.map((mod) => {
                const lockTag = unlockedModSet.has(mod.n) ? "" : " [locked]";
                return `<option value="${esc(mod.n)}"${val === mod.n ? " selected" : ""}>${esc(mod.l)}${lockTag}</option>`;
              }),
            ].join("");
            slotSelects.push(`<select class="mod-slot-sel" data-slot="${s}" aria-label="Module slot ${s + 1}">${opts}</select>`);
          }
          slotsHtml = `<div class="slot-grid">${slotSelects.join("")}</div>`;
        }

        const curBeacon = curModOv.beacon || { name: "", count: 0, modules: [] };
        const beaconOpts = [
          `<option value="">No beacons</option>`,
          ...(PROTO.beacons || []).map((b) => {
            const lockTag = unlockedBeaconSet.has(b.n) ? "" : " [locked]";
            const deStr = Number((b.de || 0).toFixed(2));
            return `<option value="${esc(b.n)}"${curBeacon.name === b.n ? " selected" : ""}>${esc(b.l)} (${deStr}×)${lockTag}</option>`;
          }),
        ].join("");
        const beaconMods = (PROTO.modules || []).filter((mod) => mod.pr <= 0);
        const selBeaconObj = (PROTO.beacons || []).find((b) => b.n === curBeacon.name);
        let beaconSlotHtml = "";
        if (selBeaconObj && curBeacon.count > 0) {
          const bSelects = [];
          for (let s = 0; s < (selBeaconObj.ms || 2); s++) {
            const val = (curBeacon.modules && curBeacon.modules[s]) || "";
            const opts = [
              `<option value="">Empty beacon slot ${s + 1}</option>`,
              ...beaconMods.map((mod) =>
                `<option value="${esc(mod.n)}"${val === mod.n ? " selected" : ""}>${esc(mod.l)}</option>`
              ),
            ].join("");
            bSelects.push(`<select class="beacon-slot-sel" data-bslot="${s}" aria-label="Beacon module slot ${s + 1}">${opts}</select>`);
          }
          beaconSlotHtml = `<div class="slot-grid" style="margin-top:6px;">${bSelects.join("")}</div>`;
        }

        const hasAdvOverride = Boolean(curMachOv || state.moduleOverrides[n.recipe_name]);
        let primaryActionHtml = "";
        if (n.synthetic_kind === "burn_boiler" && n.fuel_item_key) {
          const fk = n.fuel_item_key;
          const bInfo = (sol.burned_byproducts || []).find((x) => x.key === fk);
          primaryActionHtml =
            `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(fk)}" data-mode="export">Switch ${esc(itemLabel(fk))} to Export</button>` +
            (bInfo?.can_void ? `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(fk)}" data-mode="void">Switch to Void</button>` : "");
        } else if (n.synthetic_kind === "void_boiler" && n.fuel_item_key) {
          const fk = n.fuel_item_key;
          const vInfo = (sol.voided_byproducts || []).find((x) => x.key === fk);
          primaryActionHtml =
            `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(fk)}" data-mode="export">Switch ${esc(itemLabel(fk))} to Export</button>` +
            (vInfo?.can_burn ? `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(fk)}" data-mode="burn">Switch to Burn (Power)</button>` : "");
        } else if ((n.synthetic_kind === "burn_generator" || n.synthetic_kind === "void_steam") && n.fuel_item_keys?.length) {
          primaryActionHtml = n.fuel_item_keys
            .map((fk) => `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(fk)}" data-mode="export">Switch ${esc(itemLabel(fk))} to Export</button>`)
            .join("");
        } else if (n.kind === "void" && n.void_item_key) {
          primaryActionHtml = `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(n.void_item_key)}" data-mode="export">Switch ${esc(itemLabel(n.void_item_key))} to Export</button>`;
        } else {
          primaryActionHtml = `<button type="button" class="ctrl-btn danger-outline btn-sm" id="exclude-recipe-btn" data-recipe="${esc(n.recipe_name)}">Exclude Recipe</button>`;
        }
        const collapseLocalBtnsHtml = isTargetMode
          ? n.products
              .filter((p) => p.key !== sol.target.key && state.itemModes[p.key] === "local_craft")
              .map(
                (p) =>
                  `<button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(p.key)}" data-mode="external_import">Move ${esc(p.localized)} to External Import</button>`
              )
              .join("")
          : "";

        const unlockTechLinks = (n.unlock_techs || []).map((tn) => {
          const label = PROTO.technologies[tn]?.l || tn;
          const href = buildTechUrl(SHELL.routes, { tech: tn, mode: "chain" });
          return `<a class="inline-tech-link" href="${esc(href)}">${esc(label)}</a>`;
        }).join(", ");

        const mapRecipeHref = !isSynthetic ? buildMapUrl(SHELL.routes, { recipe: n.recipe_name }) : "";
        const mapMachineHref = n.machine_name ? buildMapUrl(SHELL.routes, { entity: n.machine_name }) : "";
        const pediaRecipeHref = !isSynthetic ? buildPediaUrl(SHELL.routes, { type: "recipe", name: n.recipe_name }) : "";
        const pediaMachineHref = n.machine_name && PROTO.machines[n.machine_name]
          ? buildPediaUrl(SHELL.routes, { type: "machine", name: n.machine_name })
          : "";

        const metaSummaryHtml = isGenNode
          ? `Steam temp: ${Math.round(n.steam_temp || 250)}°C · Generates: <strong class="power-surplus">+${fmtMW((n.electric_power_gen_w || 0) / 1e6)}</strong>`
          : isBoilerNode
            ? `Steam output: ${Math.round(n.steam_temp || 250)}°C · Thermal fuel: ${fmtMW((n.thermal_power_w || 0) / 1e6)}`
            : `Category: <code>${esc(n.category)}</code> · Time: ${n.energy_required}s · Speed: ${n.machine_speed.toFixed(2).replace(/\.?0+$/, "")}×` +
              (n.effective_productivity > 1e-6 ? ` · Prod: +${Math.round(n.effective_productivity * 100)}%` : "") +
              ` · ${n.burner_fuel_w > 0 ? `Fuel: ${fmtMW(n.burner_fuel_w / 1e6)}` : `Electric: ${fmtMW(n.electric_power_w / 1e6)}`}`;

        const showAdvSection = !isSynthetic || (n.available_machines && n.available_machines.length > 1);
        const advSectionHtml = showAdvSection
          ? `
            <details class="adv-details" ${hasAdvOverride ? "open" : ""}>
              <summary>${isSynthetic ? "Advanced: Machine Tier" : "Advanced: Machine, Modules &amp; Beacons"}</summary>
              <div class="adv-field">
                <label for="node-machine-sel">Machine Tier</label>
                <select id="node-machine-sel" data-recipe="${esc(n.recipe_name)}">${machOptions}</select>
              </div>
              ${isSynthetic ? "" : `
                <div class="adv-field">
                  <label>Machine Modules (${n.machine_module_slots} slots)</label>
                  ${slotsHtml}
                </div>
                <div class="adv-field">
                  <label for="node-beacon-sel">Beacons (Type &amp; Count)</label>
                  <div class="beacon-row">
                    <select id="node-beacon-sel" data-recipe="${esc(n.recipe_name)}">${beaconOpts}</select>
                    <input type="number" id="node-beacon-cnt" min="0" max="24" value="${curBeacon.count || 0}" aria-label="Beacon count">
                  </div>
                  ${beaconSlotHtml}
                </div>
              `}
            </details>
          `
          : "";

        selectionHtml = `
          <section class="panel-section">
            <div class="inspector-detail-header">
              ${img ? `<img src="${img}" alt="" width="32" height="32" class="node-icon">` : ""}
              <div>
                <h2>${esc(n.title)}</h2>
                <div class="li-sub">${esc(n.machine_localized)} · ${fmtCount(n.machine_count)} (exact ${n.machine_count.toFixed(3)})</div>
              </div>
            </div>
            <div class="li-sub" style="margin-bottom:8px;">
              ${metaSummaryHtml}
              ${unlockTechLinks ? `<br>Unlocked by: ${unlockTechLinks}` : ""}
            </div>
            <h2>Inputs</h2>
            <ul class="item-list">${ingsHtml}</ul>
            <h2 style="margin-top:8px;">Outputs</h2>
            <ul class="item-list">${prodsHtml}</ul>
            <div class="action-row">${primaryActionHtml}${collapseLocalBtnsHtml}</div>
            <div class="cross-links">
              ${pediaRecipeHref ? `<a class="cross-link-chip" href="${esc(pediaRecipeHref)}">Factoriopedia →</a>` : ""}
              ${pediaMachineHref ? `<a class="cross-link-chip" href="${esc(pediaMachineHref)}">Machine Specs →</a>` : ""}
              ${mapRecipeHref ? `<a class="cross-link-chip" href="${esc(mapRecipeHref)}">Find Recipe on Map →</a>` : ""}
              ${mapMachineHref ? `<a class="cross-link-chip" href="${esc(mapMachineHref)}">Find Machine on Map →</a>` : ""}
            </div>
            ${advSectionHtml}
          </section>
        `;
      } else if (n) {
        const img = iconUrl(n.icon_path);
        let extraControls = "";
        let extraMetaHtml = "";
        if (n.kind === "byproduct") {
          extraControls = `<div class="action-row">${buildByproductControlsHtml(n.item_key, n.mode || "export", {
            canVoid: n.can_void,
            canBurn: n.can_burn,
            canUse: n.can_use,
            canPromote: n.can_promote,
            voidHint: n.void_hint,
            burnHint: n.burn_hint,
            useHint: n.use_hint,
          })}</div>`;
        } else if (n.kind === "extracted") {
          if (n.fuel_mw > 0 && n.fuel_mj > 0) {
            extraMetaHtml = `<div class="extracted-note" style="margin-top:4px;">${Number(n.fuel_mj.toFixed(2))} MJ/item · ${fmtMW(n.fuel_mw)} thermal fuel</div>`;
          }
          extraControls = `
            <div class="action-row">
              <button type="button" class="ctrl-btn btn-sm extract-toggle" data-extract-item="${esc(n.item_key)}" aria-pressed="true" aria-label="Stop extracting ${esc(n.title)}">Stop Extracting</button>
            </div>
          `;
        } else if (n.kind === "reagent") {
          extraControls = `
            <div class="action-row">
              <button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(n.item_key)}" data-mode="local_craft" ${n.can_craft_locally ? "" : "disabled"} title="${n.can_craft_locally ? "Add local crafting recipe for this reagent" : "No unlocked recipe produces this reagent"}">Craft Locally</button>
            </div>
          `;
        }
        selectionHtml = `
          <section class="panel-section">
            <div class="inspector-detail-header">
              ${img ? `<img src="${img}" alt="" width="30" height="30" class="node-icon">` : ""}
              <div>
                <h2>${esc(n.title)}</h2>
                <div class="li-sub">${esc(n.subtitle)} · ${esc(n.item_kind)}</div>
              </div>
            </div>
            <div class="rate-big">${fmtRate(n.rate_per_sec)}</div>
            ${extraMetaHtml}
            ${extraControls}
            <div class="action-row">
              <button type="button" class="ctrl-btn btn-sm" id="trace-selected-item">Highlight path</button>
              <a class="cross-link-chip" href="${esc(buildPediaUrl(SHELL.routes, { type: n.item_kind, name: n.item_name }))}">Factoriopedia →</a>
              <a class="cross-link-chip" href="${esc(buildMapUrl(SHELL.routes, { item: n.item_key }))}">Find in Factory →</a>
            </div>
          </section>
        `;
      }
    }

    let whatifHtml = "";
    if (sol.added_techs && sol.added_techs.length) {
      const packs = sol.added_science_packs
        .map((p) => `${Math.round(p.amount).toLocaleString()} ${p.localized.replace(" science pack", "")}`)
        .join(" · ");
      whatifHtml = `
        <div class="whatif-banner">
          <strong>What-If Unlock (${sol.added_techs.length} tech${sol.added_techs.length > 1 ? "s" : ""}):</strong>
          ${esc(sol.added_techs.slice(0, 6).map((t) => t.localized).join(", "))}${sol.added_techs.length > 6 ? ` +${sol.added_techs.length - 6} more` : ""}
          ${packs ? `<div style="margin-top:4px;font-family:var(--font-mono);">${esc(packs)}</div>` : ""}
        </div>
      `;
    }

    let fuelHtml = "";
    if (m.total_burner_fuel_mw > 0 && PROTO.fuels && PROTO.fuels.length) {
      const fuel = PROTO.fuels.find((f) => f.n === state.fuelName) || PROTO.fuels[0];
      const fuelPerSec = m.total_burner_fuel_mw / fuel.mj;
      const options = PROTO.fuels.map((f) =>
        `<option value="${esc(f.n)}"${f.n === fuel.n ? " selected" : ""}>${esc(f.l)} (${f.mj} MJ)</option>`
      ).join("");
      const ashHtml = fuel.br
        ? `<div class="li-sub" style="margin-top:4px;">Produces <strong>${fmtRate(fuelPerSec)}</strong> ${esc(fuel.bl)} (1 per fuel item)</div>`
        : `<div class="li-sub" style="margin-top:4px;">No ash output</div>`;
      fuelHtml = `
        <section class="panel-section">
          <h2>Burner Fuel &amp; Ash (${fmtMW(m.total_burner_fuel_mw)})</h2>
          <div class="fuel-row">
            <label for="fuel-select" class="li-sub">Fuel:</label>
            <select id="fuel-select">${options}</select>
          </div>
          <div class="li-rate">${fmtRate(fuelPerSec)} ${esc(fuel.l)}</div>
          ${ashHtml}
        </section>
      `;
    }

    const bldgHtml = sol.building_summary.map((b) => {
      const img = iconUrl(b.icon_path);
      const pediaLink = PROTO.machines[b.name]
        ? `<a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { type: "machine", name: b.name }))}" title="Inspect ${esc(b.localized)} in Factoriopedia">Pedia →</a>`
        : "";
      return `
        <li>
          ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
          <span class="li-name clickable" data-search="${esc(b.localized)}" title="Click to highlight">${esc(b.localized)}</span>
          <span class="li-rate">${state.roundBuildings ? `${b.ceil_sum}×` : fmtCount(b.exact)}</span>
          ${pediaLink}
        </li>
      `;
    }).join("");

    const reagentsHtml = sol.reagents.length
      ? sol.reagents.map((r) => {
          const img = iconUrl(r.icon_path);
          return `
            <li>
              ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
              <span class="li-name clickable" data-search="${esc(r.localized)}" title="Click to highlight">${esc(r.localized)}</span>
              <span class="li-rate">${fmtRate(r.rate_per_sec)}</span>
              <a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: r.key }))}" title="Inspect ${esc(r.localized)} in Factoriopedia">Pedia →</a>
              <button type="button" class="ctrl-btn btn-sm" data-item-mode="${esc(r.key)}" data-mode="local_craft" ${r.can_craft_locally ? "" : "disabled"} title="${r.can_craft_locally ? "Craft locally in graph" : "Cannot craft locally"}">Local</button>
            </li>
          `;
        }).join("")
      : `<li class="li-sub">None</li>`;

    const bypRows = [];
    for (const b of sol.exported_byproducts || []) {
      const img = iconUrl(b.icon_path);
      bypRows.push(`
        <li class="byproduct-li">
          <div class="byproduct-row-head">
            ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
            <span class="li-name clickable" data-search="${esc(b.localized)}">${esc(b.localized)}</span>
            <span class="li-rate">${fmtRate(b.rate_per_sec)}</span>
            <a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: b.key }))}" title="Inspect ${esc(b.localized)} in Factoriopedia">Pedia →</a>
          </div>
          ${buildByproductControlsHtml(b.key, b.mode || "export", {
            canVoid: b.can_void,
            canBurn: b.can_burn,
            canUse: b.can_use,
            canPromote: b.can_promote,
            voidHint: b.void_hint,
            burnHint: b.burn_hint,
            useHint: b.use_hint,
          })}
        </li>
      `);
    }
    for (const bp of sol.burned_byproducts || []) {
      const img = iconUrl(bp.icon_path);
      bypRows.push(`
        <li class="byproduct-li">
          <div class="byproduct-row-head">
            ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
            <span class="li-name clickable" data-search="${esc(bp.localized)}">${esc(bp.localized)} <span class="li-sub power-surplus">(+${fmtMW(bp.electric_gen_mw)})</span></span>
            <span class="li-rate">${fmtRate(bp.rate_per_sec)}</span>
            <a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: bp.key }))}" title="Inspect ${esc(bp.localized)} in Factoriopedia">Pedia →</a>
          </div>
          ${buildByproductControlsHtml(bp.key, "burn", {
            canVoid: bp.can_void,
            canBurn: true,
            canUse: bp.can_use,
            canPromote: bp.can_promote,
            voidHint: bp.void_hint,
            burnHint: bp.burn_hint,
            useHint: bp.use_hint,
          })}
        </li>
      `);
    }
    for (const v of sol.voided_byproducts || []) {
      const img = iconUrl(v.icon_path);
      bypRows.push(`
        <li class="byproduct-li">
          <div class="byproduct-row-head">
            ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
            <span class="li-name clickable" data-search="${esc(v.localized)}">${esc(v.localized)} <span class="li-sub">(${esc(v.machine_localized)})</span></span>
            <span class="li-rate">${fmtRate(v.rate_per_sec)}</span>
            <a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: v.key }))}" title="Inspect ${esc(v.localized)} in Factoriopedia">Pedia →</a>
          </div>
          ${buildByproductControlsHtml(v.key, "void", {
            canVoid: true,
            canBurn: v.can_burn,
            canUse: v.can_use,
            canPromote: v.can_promote,
            voidHint: v.void_hint,
            burnHint: v.burn_hint,
            useHint: v.use_hint,
          })}
        </li>
      `);
    }
    for (const rc of sol.recycled_byproducts || []) {
      const img = iconUrl(rc.icon_path);
      const rcTag = rc.use_hint?.kind === "chain" ? "converted" : "recycled";
      bypRows.push(`
        <li class="byproduct-li">
          <div class="byproduct-row-head">
            ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
            <span class="li-name clickable" data-search="${esc(rc.localized)}">${esc(rc.localized)} <span class="li-sub">(${rcTag})</span></span>
            <span class="li-rate">${fmtRate(rc.rate_per_sec)}</span>
            <a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: rc.key }))}" title="Inspect ${esc(rc.localized)} in Factoriopedia">Pedia →</a>
          </div>
          ${buildByproductControlsHtml(rc.key, "use", {
            canVoid: rc.can_void,
            canBurn: rc.can_burn,
            canUse: true,
            canPromote: rc.can_promote,
            voidHint: rc.void_hint,
            burnHint: rc.burn_hint,
            useHint: rc.use_hint,
          })}
        </li>
      `);
    }
    const bypHtml = bypRows.length ? bypRows.join("") : `<li class="li-sub">None</li>`;

    const targetImportsSectionHtml = isTargetMode
      ? `
        <section class="panel-section" id="inspector-imports-section">
          <h2 id="inspector-imports-heading" tabindex="-1">
            <span>Imports &amp; Local Crafting</span>
            ${(sol.expanded_items && sol.expanded_items.length) ? `<button type="button" class="ctrl-btn btn-sm" id="inspector-reset-direct-btn">Reset to direct</button>` : ""}
          </h2>
          <p class="imports-panel-hint" style="margin-bottom:8px;">Uncheck a craftable import to expand locally; re-check to collapse back to an import.</p>
          <div id="inspector-imports-checklist"></div>
        </section>
      `
      : "";

    const genMw = m.total_electric_gen_mw || 0;
    const netMw = m.net_electric_mw != null ? m.net_electric_mw : m.total_electric_mw - genMw;
    const hasPowerGen = genMw > 1e-6;
    const isSurplus = hasPowerGen && netMw < -1e-6;
    const powerKpiHtml = hasPowerGen
      ? `
        <div class="kpi">
          <div class="k-label">Net Power / Fuel</div>
          <div class="k-val${isSurplus ? " kpi-surplus" : ""}">${isSurplus ? `+${fmtMW(-netMw)} surplus` : `${fmtMW(Math.max(0, netMw))} net`}</div>
          <div class="k-sub">${fmtMW(m.total_electric_mw)} used · ${fmtMW(genMw)} gen${m.total_burner_fuel_mw > 1e-6 ? ` · ${fmtMW(m.total_burner_fuel_mw)} burner` : ""}</div>
        </div>
      `
      : `
        <div class="kpi">
          <div class="k-label">Power / Fuel</div>
          <div class="k-val">${fmtMW(m.total_electric_mw)}</div>
          <div class="k-sub">+ ${fmtMW(m.total_burner_fuel_mw)} burner</div>
        </div>
      `;

    const kpiGridHtml = isTargetMode
      ? `
      <div class="kpi-grid">
        <div class="kpi">
          <div class="k-label">Target Output</div>
          <div class="k-val">${fmtRate(sol.target.rate_per_sec)}</div>
          <div class="k-sub">${esc(sol.target.localized)}</div>
        </div>
        <div class="kpi">
          <div class="k-label">Required Imports</div>
          <div class="k-val">${sol.reagents.length} stream${sol.reagents.length === 1 ? "" : "s"}</div>
          <div class="k-sub">${fmtRate(m.total_import_items_per_sec || 0)} items${(m.total_import_fluids_per_sec || 0) > 1e-6 ? ` · ${fmtRate(m.total_import_fluids_per_sec)} fluid` : ""}</div>
        </div>
        <div class="kpi">
          <div class="k-label">Total Buildings</div>
          <div class="k-val">${m.total_buildings_ceil}</div>
          <div class="k-sub">${m.total_buildings_exact.toFixed(1)} exact</div>
        </div>
        ${powerKpiHtml}
      </div>
      `
      : `
      <div class="kpi-grid">
        <div class="kpi">
          <div class="k-label">Output (${esc(sol.target.localized)})</div>
          <div class="k-val">${fmtRate(sol.target.rate_per_sec)}</div>
          <div class="k-sub">from ${fmtRate(sol.input.rate_per_sec)}</div>
        </div>
        <div class="kpi">
          <div class="k-label">Yield Efficiency</div>
          <div class="k-val">${m.yield_per_input.toFixed(3)}×</div>
          <div class="k-sub">${Number.isFinite(m.input_per_target) ? `${m.input_per_target.toFixed(2)} in / out` : "—"}</div>
        </div>
        <div class="kpi">
          <div class="k-label">Total Buildings</div>
          <div class="k-val">${m.total_buildings_ceil}</div>
          <div class="k-sub">${m.total_buildings_exact.toFixed(1)} exact</div>
        </div>
        ${powerKpiHtml}
      </div>
      `;

    const inputModeReagentsSectionHtml = isTargetMode
      ? ""
      : `
      <section class="panel-section">
        <h2>External Reagents</h2>
        <ul class="item-list">${reagentsHtml}</ul>
      </section>
      `;

    const extractedList = sol.extracted_outputs || [];
    const extractedSectionHtml = extractedList.length
      ? `
      <section class="panel-section">
        <h2>Extracted Exports <span>All produced</span></h2>
        <ul class="item-list">
          ${extractedList
            .map((ex) => {
              const img = iconUrl(ex.icon_path);
              const subTxt = ex.active
                ? (ex.fuel_mw > 0 ? ` <span class="li-sub">(${fmtMW(ex.fuel_mw)} fuel)</span>` : "")
                : ` <span class="li-sub">(${esc(ex.status || "bypassed")})</span>`;
              const rateTxt = ex.active ? fmtRate(ex.rate_per_sec) : "0/s";
              return `
                <li>
                  ${img ? `<img src="${img}" alt="" width="22" height="22">` : ""}
                  <span class="li-name clickable" data-search="${esc(ex.localized)}" title="Click to highlight">${esc(ex.localized)}${subTxt}</span>
                  <span class="li-rate">${rateTxt}</span>
                  <a class="adv-tech-link" href="${esc(buildPediaUrl(SHELL.routes, { name: ex.key }))}" title="Inspect ${esc(ex.localized)} in Factoriopedia">Pedia →</a>
                  <button type="button" class="ctrl-btn btn-sm" data-extract-item="${esc(ex.key)}" aria-label="Remove ${esc(ex.localized)} export">Remove</button>
                </li>
              `;
            })
            .join("")}
        </ul>
      </section>
      `
      : "";

    const bpBomHtml =
      state.blueprintOpen && isCurrentSaveTech() && state.blueprintData && state.blueprintData.bom && state.blueprintData.bom.length
        ? `
      <section class="panel-section">
        <details class="bp-bom-details">
          <summary>
            <span>Blueprint Bill of Materials</span>
            <span>${state.blueprintData.entities.length.toLocaleString()} entities ▾</span>
          </summary>
          <ul class="item-list">
            ${state.blueprintData.bom
              .map((row) => {
                const img = iconUrl(row.icon);
                return `
                  <li>
                    ${img ? `<img src="${img}" alt="" width="20" height="20">` : ""}
                    <span class="li-name">${esc(row.localized)}</span>
                    <span class="li-rate">${row.count.toLocaleString()}×</span>
                  </li>
                `;
              })
              .join("")}
          </ul>
        </details>
      </section>
      `
        : "";

    inspectorEl.innerHTML = `
      ${selectionHtml}
      ${whatifHtml}
      ${targetImportsSectionHtml}
      ${kpiGridHtml}

      ${fuelHtml}

      <section class="panel-section">
        <h2>Buildings Needed <span>click to highlight</span></h2>
        <ul class="item-list">${bldgHtml}</ul>
      </section>

      ${bpBomHtml}

      ${inputModeReagentsSectionHtml}

      ${extractedSectionHtml}

      <section class="panel-section">
        <h2>Byproducts <span>Export / Burn / Void / Use</span></h2>
        <ul class="item-list">${bypHtml}</ul>
      </section>
    `;

    if (bpRenderer) {
      bpRenderer.setSelectedNode(state.selectedNodeId);
    }

    if (isTargetMode) {
      const checklistEl = document.getElementById("inspector-imports-checklist");
      renderImportsChecklist(checklistEl, sol, {
        idPrefix: "ws",
        showTraceBtn: true,
        showExtractBtn: true,
        onToggleImport: (key, shouldImport) => {
          toggleTargetImportItem(key, shouldImport, "workspace");
        },
        onToggleExtract: (key) => {
          toggleExtractItem(key);
        },
      });
      const resetDirectEl = document.getElementById("inspector-reset-direct-btn");
      if (resetDirectEl) {
        resetDirectEl.addEventListener("click", () => resetTargetToDirect("workspace"));
      }
    }

    // Wire Inspector Event Handlers
    const fuelSel = document.getElementById("fuel-select");
    if (fuelSel) {
      fuelSel.addEventListener("change", () => {
        state.fuelName = fuelSel.value;
        renderInspector();
        if (state.blueprintOpen && isCurrentSaveTech()) {
          compileActiveBlueprint(false);
        }
      });
    }
    const traceBtn = document.getElementById("trace-selected-item");
    if (traceBtn) {
      traceBtn.addEventListener("click", () => {
        const name = state.selectedEdgeIdx !== null
          ? sol.edges[state.selectedEdgeIdx]?.item_localized
          : sol.nodes.find((x) => x.id === state.selectedNodeId)?.title;
        if (name) setSearch(name);
      });
    }
    inspectorEl.querySelectorAll("[data-search]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        if (ev.target && ev.target.closest("a")) return;
        const term = el.getAttribute("data-search") || "";
        setSearch(state.searchQuery === term ? "" : term);
      });
    });
    inspectorEl.querySelectorAll("[data-item-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ik = btn.getAttribute("data-item-mode");
        const mode = btn.getAttribute("data-mode");
        setItemMode(ik, mode);
      });
    });
    inspectorEl.querySelectorAll("[data-extract-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ik = btn.getAttribute("data-extract-item");
        if (ik) toggleExtractItem(ik);
      });
    });
    const exclBtn = document.getElementById("exclude-recipe-btn");
    if (exclBtn) {
      exclBtn.addEventListener("click", () => {
        excludeRecipe(exclBtn.getAttribute("data-recipe"));
      });
    }
    const machSel = document.getElementById("node-machine-sel");
    if (machSel) {
      machSel.addEventListener("change", () => {
        setMachineOverride(machSel.getAttribute("data-recipe"), machSel.value);
      });
    }

    const collectAndApplyMods = (rname) => {
      const mods = [...inspectorEl.querySelectorAll(".mod-slot-sel")].map((s) => s.value);
      const bName = document.getElementById("node-beacon-sel")?.value || "";
      const bCnt = Number(document.getElementById("node-beacon-cnt")?.value || 0);
      const bMods = [...inspectorEl.querySelectorAll(".beacon-slot-sel")].map((s) => s.value);
      setModuleOverride(rname, {
        modules: mods,
        beacon: bName ? { name: bName, count: Math.max(1, bCnt || 1), modules: bMods } : null,
      });
    };

    if (machSel) {
      const rname = machSel.getAttribute("data-recipe");
      inspectorEl.querySelectorAll(".mod-slot-sel, .beacon-slot-sel").forEach((sel) => {
        sel.addEventListener("change", () => collectAndApplyMods(rname));
      });
      const bSel = document.getElementById("node-beacon-sel");
      const bCnt = document.getElementById("node-beacon-cnt");
      if (bSel) {
        bSel.addEventListener("change", () => {
          if (bSel.value && bCnt && Number(bCnt.value) <= 0) bCnt.value = "1";
          if (!bSel.value && bCnt) bCnt.value = "0";
          collectAndApplyMods(rname);
        });
      }
      if (bCnt) {
        bCnt.addEventListener("change", () => collectAndApplyMods(rname));
      }
    }
  }

  // --- Compare Stages Dialog ---
  async function openCompareDialog() {
    const isTarget = state.mode === "target";
    if (!state.milestones.length || !state.targetKey) return;
    if (!isTarget && !state.inputKey) return;

    const hasExtractedCol = state.extractedItems.length > 0;
    const colSpan = (isTarget ? 7 : 9) + (hasExtractedCol ? 1 : 0);
    const extractedTh = hasExtractedCol ? `<th scope="col">Extracted Exports</th>` : "";
    if (isTarget) {
      cmpCaption.textContent = `All detected tech milestones evaluated at fixed ${fmtRate(state.targetRate)} ${itemLabel(state.targetKey)} with your current local-crafting choices.`;
      compareThead.innerHTML = `
        <tr>
          <th scope="col">Stage / Tier</th>
          <th scope="col">Buildings</th>
          <th scope="col">Electric</th>
          <th scope="col">Burner Fuel</th>
          <th scope="col">Required Imports</th>
          ${extractedTh}
          <th scope="col">Exported Byproducts</th>
          <th scope="col">Unlock Cost</th>
        </tr>
      `;
    } else {
      cmpCaption.textContent = "All detected tech milestones evaluated at your selected input rate and overrides.";
      compareThead.innerHTML = `
        <tr>
          <th scope="col">Stage / Tier</th>
          <th scope="col">Target Output</th>
          <th scope="col">Yield (Out/In)</th>
          <th scope="col">Buildings</th>
          <th scope="col">Electric</th>
          <th scope="col">Burner Fuel</th>
          <th scope="col">External Reagents</th>
          ${extractedTh}
          <th scope="col">Exported Byproducts</th>
          <th scope="col">Unlock Cost</th>
        </tr>
      `;
    }

    compareTbody.innerHTML = `<tr><td colspan="${colSpan}" class="li-sub">Solving all stages…</td></tr>`;
    compareDialog.showModal();

    const baseConfig = isTarget
      ? {
          mode: "target",
          targetKey: state.targetKey,
          targetRate: state.targetRate,
          preferElectric: state.preferElectric,
          excludedRecipes: state.excludedRecipes,
          extractedItems: state.extractedItems,
          itemModes: state.itemModes,
          machineOverrides: state.machineOverrides,
          moduleOverrides: state.moduleOverrides,
        }
      : {
          mode: "input",
          inputKey: state.inputKey,
          targetKey: state.targetKey,
          inputRate: state.inputRate,
          preferElectric: state.preferElectric,
          excludedRecipes: state.excludedRecipes,
          extractedItems: state.extractedItems,
          itemModes: state.itemModes,
          machineOverrides: state.machineOverrides,
          moduleOverrides: state.moduleOverrides,
        };

    const res = await callWorker("compareMilestones", {
      milestones: state.milestones,
      baseConfig,
    });

    compareTbody.innerHTML = "";
    for (const row of res.rows || []) {
      const tr = document.createElement("tr");
      if (row.milestoneId === state.milestoneId) tr.className = "active-row";
      const s = row.solution;
      if (!s || !s.ok) {
        tr.innerHTML = `<th scope="row">${esc(row.milestoneLabel)}</th><td colspan="${colSpan - 1}" class="li-sub">${esc(s?.error || "Unavailable")}</td>`;
      } else {
        const m = s.metrics;
        const cGenMw = m.total_electric_gen_mw || 0;
        const cNetMw = m.net_electric_mw != null ? m.net_electric_mw : m.total_electric_mw - cGenMw;
        const elecCellHtml = cGenMw > 1e-6
          ? (cNetMw < -1e-6
              ? `<span class="power-surplus">+${fmtMW(-cNetMw)} surplus</span>`
              : `${fmtMW(Math.max(0, cNetMw))} net`) +
            `<br><span class="li-sub">${fmtMW(m.total_electric_mw)} used / ${fmtMW(cGenMw)} gen</span>`
          : fmtMW(m.total_electric_mw);
        const reag = s.reagents.map((r) => `${fmtRate(r.rate_per_sec)} ${esc(r.localized)}`).join("<br>") || "—";
        const extCellHtml = hasExtractedCol
          ? `<td>${(s.extracted_outputs || [])
              .filter((ex) => ex.active)
              .map((ex) => `${fmtRate(ex.rate_per_sec)} ${esc(ex.localized)}`)
              .join("<br>") || "—"}</td>`
          : "";
        const byp = s.exported_byproducts.map((b) => `${fmtRate(b.rate_per_sec)} ${esc(b.localized)}`).join("<br>") || "—";
        const firstTechName = s.added_techs.length
          ? (typeof s.added_techs[0] === "string" ? s.added_techs[0] : s.added_techs[0].name)
          : "";
        const techLinkHtml = firstTechName
          ? ` <a class="adv-tech-link" href="${esc(buildTechUrl(SHELL.routes, { tech: firstTechName, mode: "chain" }))}">Tree →</a>`
          : "";
        const cost = s.added_techs.length
          ? `${s.added_techs.length} tech${s.added_techs.length > 1 ? "s" : ""}${techLinkHtml}<br>` +
            s.added_science_packs.map((p) => `${Math.round(p.amount).toLocaleString()} ${esc(p.localized.replace(" science pack", ""))}`).join(", ")
          : "Unlocked";

        if (isTarget) {
          tr.innerHTML = `
            <th scope="row">${esc(row.milestoneLabel)}</th>
            <td class="num">${m.total_buildings_ceil}<br><span class="li-sub">${m.total_buildings_exact.toFixed(1)} exact</span></td>
            <td class="num">${elecCellHtml}</td>
            <td class="num">${fmtMW(m.total_burner_fuel_mw)}</td>
            <td>${reag}</td>
            ${extCellHtml}
            <td>${byp}</td>
            <td>${cost}</td>
          `;
        } else {
          tr.innerHTML = `
            <th scope="row">${esc(row.milestoneLabel)}</th>
            <td class="num">${fmtRate(s.target.rate_per_sec)}</td>
            <td class="num">${m.yield_per_input.toFixed(3)}×<br><span class="li-sub">${Number.isFinite(m.input_per_target) ? m.input_per_target.toFixed(2) : "—"} in/out</span></td>
            <td class="num">${m.total_buildings_ceil}<br><span class="li-sub">${m.total_buildings_exact.toFixed(1)} exact</span></td>
            <td class="num">${elecCellHtml}</td>
            <td class="num">${fmtMW(m.total_burner_fuel_mw)}</td>
            <td>${reag}</td>
            ${extCellHtml}
            <td>${byp}</td>
            <td>${cost}</td>
          `;
        }
        tr.style.cursor = "pointer";
        tr.addEventListener("click", async (ev) => {
          if (ev.target && ev.target.closest("a")) return;
          state.milestoneId = row.milestoneId;
          state.selectedNodeId = null;
          state.selectedEdgeIdx = null;
          state.positions = {};
          compareDialog.close();
          renderStageTabs();
          await solveCurrentFlow(true);
        });
      }
      compareTbody.appendChild(tr);
    }
  }

  // --- Pan & Zoom ---
  function applyTransform() {
    worldEl.style.transform = `translate(${state.tx}px, ${state.ty}px) scale(${state.scale})`;
    zoomPctEl.textContent = `${Math.round(state.scale * 100)}%`;
  }

  function fitToView() {
    const boxes = Object.values(state.positions);
    if (!boxes.length) return;
    const minX = Math.min(...boxes.map((b) => b.x)) - 40;
    const minY = Math.min(...boxes.map((b) => b.y)) - 32;
    const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 40;
    const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 32;
    const bw = Math.max(100, maxX - minX);
    const bh = Math.max(100, maxY - minY);
    const rect = canvasPane.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const hudEl = canvasPane.querySelector(".canvas-hud-bottom");
    const hudReserve = hudEl ? hudEl.offsetHeight + 24 : 88;
    const availH = Math.max(120, rect.height - hudReserve);
    const scale = Math.min(1.15, Math.max(0.16, Math.min(rect.width / bw, availH / bh)));
    state.scale = scale;
    state.tx = (rect.width - bw * scale) / 2 - minX * scale;
    state.ty = (availH - bh * scale) / 2 - minY * scale;
    applyTransform();
  }

  function zoomAt(factor, cx, cy) {
    const nextScale = Math.min(2.6, Math.max(0.14, state.scale * factor));
    const ratio = nextScale / state.scale;
    state.tx = cx - (cx - state.tx) * ratio;
    state.ty = cy - (cy - state.ty) * ratio;
    state.scale = nextScale;
    applyTransform();
  }

  canvasPane.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const rect = canvasPane.getBoundingClientRect();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(factor, ev.clientX - rect.left, ev.clientY - rect.top);
  }, { passive: false });

  let isPanning = false;
  let panStartX = 0, panStartY = 0, panOrigTx = 0, panOrigTy = 0, panMoved = false;
  canvasPane.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    if (ev.target.closest(".node-card") || ev.target.closest(".canvas-hud-bottom") || ev.target.closest(".error-banner")) return;
    isPanning = true;
    panMoved = false;
    panStartX = ev.clientX;
    panStartY = ev.clientY;
    panOrigTx = state.tx;
    panOrigTy = state.ty;
    canvasPane.classList.add("panning");
    canvasPane.setPointerCapture(ev.pointerId);
  });
  canvasPane.addEventListener("pointermove", (ev) => {
    if (!isPanning) return;
    const dx = ev.clientX - panStartX;
    const dy = ev.clientY - panStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) panMoved = true;
    state.tx = panOrigTx + dx;
    state.ty = panOrigTy + dy;
    applyTransform();
  });
  canvasPane.addEventListener("pointerup", () => {
    if (!isPanning) return;
    isPanning = false;
    canvasPane.classList.remove("panning");
    if (!panMoved && (state.selectedNodeId || state.selectedEdgeIdx !== null)) {
      state.selectedNodeId = null;
      state.selectedEdgeIdx = null;
      renderGraph(false);
      renderInspector();
    }
  });

  // --- Global UI Events ---
  function setSearch(val) {
    state.searchQuery = val;
    searchInput.value = val;
    clearSearchBtn.classList.toggle("visible", val.length > 0);
    renderGraph(false);
    if (bpRenderer) bpRenderer.setSearchQuery(val);
  }

  // --- Expandable Example Blueprint Card (Current Save Tech Only, Off by Default) ---
  function isCurrentSaveTech() {
    return state.milestoneId === "current" && state.extraTechs.length === 0;
  }

  function populateBlueprintTierPickers() {
    if (bpTiersPopulated || !PROTO || !PROTO.logistics) return;
    bpTiersPopulated = true;
    const unlocked = new Set((SAVE_STATE && SAVE_STATE.unlocked_logistics) || []);
    const filterUnlocked = (bucket) => {
      const vals = Object.values((PROTO.logistics && PROTO.logistics[bucket]) || {});
      if (!unlocked.size) return vals;
      const u = vals.filter((e) => unlocked.has(e.n));
      return u.length ? u : vals.slice(0, 1);
    };

    const belts = filterUnlocked("belts").sort((a, b) => (a.sp || 15) - (b.sp || 15));
    if (belts.length > 1) {
      bpBeltTierSel.innerHTML = belts
        .map((b) => `<option value="${esc(b.n)}">${esc(b.l)} (${b.sp}/s)</option>`)
        .join("");
      bpBeltTierSel.value = belts[belts.length - 1].n;
      state.blueprintBeltTier = bpBeltTierSel.value;
      bpBeltTierSel.hidden = false;
    } else {
      bpBeltTierSel.hidden = true;
    }

    const pipeUgs = filterUnlocked("pipe_undergrounds").sort((a, b) => (a.md || 10) - (b.md || 10));
    if (pipeUgs.length > 1) {
      bpPipeTierSel.innerHTML = pipeUgs
        .map((p) => `<option value="${esc(p.n)}">${esc(p.l.replace(/ to ground$/i, ""))} (reach ${p.md})</option>`)
        .join("");
      const defPipe = pipeUgs.find((p) => p.n === "pipe-to-ground") || pipeUgs[0];
      bpPipeTierSel.value = defPipe.n;
      state.blueprintPipeTier = bpPipeTierSel.value;
      bpPipeTierSel.hidden = false;
    } else {
      bpPipeTierSel.hidden = true;
    }

    const poles = filterUnlocked("poles")
      .filter((p) => p.n !== "big-electric-pole")
      .sort((a, b) => (a.sad || 2.5) - (b.sad || 2.5));
    if (poles.length > 1) {
      bpPoleTierSel.innerHTML = poles
        .map((p) => `<option value="${esc(p.n)}">${esc(p.l)}</option>`)
        .join("");
      const defPole = poles.find((p) => p.n === "medium-electric-pole") || poles[poles.length - 1];
      bpPoleTierSel.value = defPole.n;
      state.blueprintPoleTier = bpPoleTierSel.value;
      bpPoleTierSel.hidden = false;
    } else {
      bpPoleTierSel.hidden = true;
    }
  }

  function updateBlueprintAvailabilityUI() {
    if (!bpToggleBtn) return;
    const allowed = isCurrentSaveTech();
    bpToggleBtn.disabled = !allowed && !state.blueprintOpen;
    bpToggleBtn.setAttribute("aria-expanded", String(state.blueprintOpen));
    bpToggleBtn.title = allowed
      ? "Toggle example Split-Bus blueprint layout below the flow graph"
      : "Example Blueprint is available for Current Save Tech only";
    if (state.blueprintOpen) {
      bpTechNoticeEl.hidden = allowed;
    }
  }

  function updateBlueprintTracePill() {
    if (!bpTracePill) return;
    if (state.blueprintTracedItem) {
      bpTraceLabel.textContent = `Tracing: ${itemLabel(state.blueprintTracedItem)}`;
      bpTracePill.hidden = false;
    } else {
      bpTracePill.hidden = true;
    }
  }

  function renderBlueprintTooltip(hit) {
    if (!bpTooltipEl) return;
    if (!hit) {
      bpTooltipEl.hidden = true;
      return;
    }
    let html = "";
    if (hit.stub) {
      const st = hit.stub;
      html = `
        <div class="bp-tt-title">${esc(st.localized)}</div>
        <div class="bp-tt-sub">${esc(st.roleLabel)} · ${fmtRate(st.rate)}</div>
        <div class="bp-tt-sub">Click to trace path</div>
      `;
    } else if (hit.entity) {
      const e = hit.entity;
      const mach = PROTO && PROTO.machines && PROTO.machines[e.name];
      const title =
        e.kind === "machine"
          ? `${(mach && mach.l) || e.name}${e.recipe ? ` · ${(PROTO.recipes[e.recipe] && PROTO.recipes[e.recipe].l) || e.recipe}` : ""}`
          : e.name;
      const lines = [];
      if (e.fluidKey) {
        lines.push(`Fluid: ${itemLabel(e.fluidKey)}`);
      } else if (e.itemKeys && e.itemKeys.length) {
        lines.push(`Carries: ${e.itemKeys.map(itemLabel).join(" / ")}`);
      }
      if (e.rate && state.blueprintData && state.blueprintData.logisticsUsed) {
        const beltSp = state.blueprintData.logisticsUsed.beltSpeed || 15;
        const pct = e.kind === "transport-belt" || e.kind === "underground-belt"
          ? ` (${Math.min(100, Math.round((e.rate / beltSp) * 100))}% belt)`
          : "";
        lines.push(`Flow: ${fmtRate(e.rate)}${pct}`);
      }
      if (e.splitterPriority) {
        lines.push(`Priority splitter (${e.splitterPriority} recycled)`);
      }
      if (e.nodeId) {
        lines.push("Click to inspect strip · Shift-click to trace");
      }
      html = `
        <div class="bp-tt-title">${esc(title)}</div>
        ${lines.map((l) => `<div class="bp-tt-sub">${esc(l)}</div>`).join("")}
      `;
    }
    if (!html) {
      bpTooltipEl.hidden = true;
      return;
    }
    bpTooltipEl.innerHTML = html;
    bpTooltipEl.hidden = false;
    const rect = bpViewportEl.getBoundingClientRect();
    const pad = 12;
    const tx = Math.min(rect.width - bpTooltipEl.offsetWidth - 8, Math.max(8, hit.sx + pad));
    const ty = Math.min(rect.height - bpTooltipEl.offsetHeight - 8, Math.max(8, hit.sy + pad));
    bpTooltipEl.style.left = `${tx}px`;
    bpTooltipEl.style.top = `${ty}px`;
  }

  function ensureBlueprintRenderer() {
    if (bpRenderer) return bpRenderer;
    bpRenderer = createBlueprintRenderer({
      viewportEl: bpViewportEl,
      baseCanvas: bpBaseCanvas,
      overlayCanvas: bpOverlayCanvas,
      bpAtlasUrl: APP_CONFIG.bpAtlasUrl || null,
      bpAtlasBase: APP_CONFIG.bpAtlasBase || null,
      getIconUrl: (rel) => iconUrl(rel),
      getProtoItem: (key) => (PROTO && PROTO.items && PROTO.items[key]) || null,
      getProtoRecipe: (name) => (PROTO && PROTO.recipes && PROTO.recipes[name]) || null,
      getProtoMachine: (name) => (PROTO && PROTO.machines && PROTO.machines[name]) || null,
      onViewChange: (view) => {
        if (bpZoomPctEl) bpZoomPctEl.textContent = `${Math.round(view.scale)} px`;
      },
      onHoverChange: (hit) => renderBlueprintTooltip(hit),
      onSelectNode: (nodeId) => {
        state.selectedNodeId = state.selectedNodeId === nodeId ? null : nodeId;
        state.selectedEdgeIdx = null;
        renderGraph(false);
        renderInspector();
      },
      onTraceItem: (itemKey) => {
        state.blueprintTracedItem = itemKey || null;
        updateBlueprintTracePill();
        if (bpRenderer) bpRenderer.setTracedItem(state.blueprintTracedItem);
      },
    });
    bpRenderer.setStyle(state.blueprintStyle);
    bpRenderer.setSearchQuery(state.searchQuery);
    bpRenderer.setSelectedNode(state.selectedNodeId);
    return bpRenderer;
  }

  async function compileActiveBlueprint(shouldFit = true) {
    if (!state.blueprintOpen || !isCurrentSaveTech() || !WORKER_READY || !state.solution || !state.solution.ok) {
      return;
    }
    populateBlueprintTierPickers();
    const renderer = ensureBlueprintRenderer();
    const reqId = ++latestBpReqId;
    bpStatsPill.textContent = "Compiling blueprint…";
    bpVerifyBadge.hidden = true;
    bpVerifierDrawer.hidden = true;

    try {
      const res = await callWorker("compileBlueprint", {
        blueprintCompilerUrl: APP_CONFIG.blueprintCompilerUrl
          ? new URL(APP_CONFIG.blueprintCompilerUrl, window.location.href).href
          : null,
        solution: state.solution,
        options: {
          beltTier: state.blueprintBeltTier || undefined,
          pipeTier: state.blueprintPipeTier || undefined,
          poleTier: state.blueprintPoleTier || undefined,
          fuelName: state.fuelName || undefined,
        },
      });
      if (reqId !== latestBpReqId || !state.blueprintOpen) return;
      const bp = res.blueprint;
      if (!bp || !bp.ok) {
        state.blueprintData = null;
        bpStatsPill.textContent = (bp && bp.error) || "Blueprint unavailable";
        renderer.setBlueprint(null, false);
        return;
      }

      state.blueprintData = bp;
      const ms = Math.max(1, Math.round(res.elapsedMs || bp.elapsedMs || 0));
      bpStatsPill.textContent = `${bp.bounds.width}×${bp.bounds.height} tiles · ${bp.entities.length.toLocaleString()} entities · ${ms} ms`;

      const v = bp.verification;
      bpVerifyBadge.hidden = false;
      bpVerifyBadge.classList.toggle("has-issues", !v.ok);
      bpVerifyBadge.textContent = v.ok ? "✓ Verified" : `⚠ ${v.errors.length} issue${v.errors.length === 1 ? "" : "s"}`;
      bpVerifyBadge.setAttribute("aria-expanded", "false");
      bpVerifierDrawer.innerHTML = v.ok
        ? `<div><strong>Structural checks passed:</strong> ${v.stats.overlaps} overlaps · ${v.stats.fluidMixes} fluid mixes · ${v.stats.fluidPortsTotal} active fluid ports connected · ${v.stats.electricEntities} electric entities 100% powered (${v.stats.poles} poles, ${v.stats.wires} wires).</div>`
        : `<div><strong>Verification issues (${v.errors.length}):</strong><ul>${v.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>`;

      renderer.setBlueprint(bp, shouldFit);
      renderInspector();
    } catch (err) {
      if (reqId !== latestBpReqId) return;
      bpStatsPill.textContent = `Compile error: ${err && err.message ? err.message : String(err)}`;
    }
  }

  function syncBlueprintWithState(shouldFit = false) {
    updateBlueprintAvailabilityUI();
    if (!state.blueprintOpen) return;
    if (!isCurrentSaveTech()) {
      bpTechNoticeEl.hidden = false;
      return;
    }
    bpTechNoticeEl.hidden = true;
    compileActiveBlueprint(shouldFit);
  }

  function setBlueprintOpen(open) {
    const next = Boolean(open);
    if (next && !isCurrentSaveTech()) return;
    state.blueprintOpen = next;
    bpCardEl.hidden = !next;
    if (!next) {
      state.blueprintMaximized = false;
      outerCanvasPane.classList.remove("bp-maximized");
      bpMaximizeBtn.setAttribute("aria-pressed", "false");
      bpMaximizeBtn.textContent = "Maximize";
      bpTooltipEl.hidden = true;
    }
    updateBlueprintAvailabilityUI();
    if (next) {
      compileActiveBlueprint(true);
    } else {
      renderInspector();
    }
    requestAnimationFrame(() => applyTransform());
  }

  bpToggleBtn.addEventListener("click", () => {
    setBlueprintOpen(!state.blueprintOpen);
  });

  bpCloseBtn.addEventListener("click", () => {
    setBlueprintOpen(false);
  });

  bpMaximizeBtn.addEventListener("click", () => {
    state.blueprintMaximized = !state.blueprintMaximized;
    outerCanvasPane.classList.toggle("bp-maximized", state.blueprintMaximized);
    bpMaximizeBtn.setAttribute("aria-pressed", String(state.blueprintMaximized));
    bpMaximizeBtn.textContent = state.blueprintMaximized ? "Restore" : "Maximize";
    if (bpRenderer) {
      // Wait for ResizeObserver / layout pass to update canvas dimensions before refitting
      requestAnimationFrame(() => requestAnimationFrame(() => bpRenderer.fitToBlueprint()));
    }
  });

  bpReturnCurrentBtn.addEventListener("click", async () => {
    state.milestoneId = "current";
    state.extraTechs = [];
    state.positions = {};
    renderStageTabs();
    if (state.mode === "target") {
      await refreshCraftableTargets(true);
    } else {
      await refreshReachableTargets(state.inputKey, true);
    }
    await solveCurrentFlow(true);
  });

  bpStyleSpritesBtn.addEventListener("click", () => {
    state.blueprintStyle = "sprites";
    bpStyleSpritesBtn.setAttribute("aria-pressed", "true");
    bpStyleSchematicBtn.setAttribute("aria-pressed", "false");
    if (bpRenderer) bpRenderer.setStyle("sprites");
  });

  bpStyleSchematicBtn.addEventListener("click", () => {
    state.blueprintStyle = "schematic";
    bpStyleSpritesBtn.setAttribute("aria-pressed", "false");
    bpStyleSchematicBtn.setAttribute("aria-pressed", "true");
    if (bpRenderer) bpRenderer.setStyle("schematic");
  });

  for (const btn of bpLayerBtns) {
    btn.addEventListener("click", () => {
      const layer = btn.dataset.bpLayer;
      const next = btn.getAttribute("aria-pressed") !== "true";
      btn.setAttribute("aria-pressed", String(next));
      if (bpRenderer) bpRenderer.setLayer(layer, next);
    });
  }

  bpBeltTierSel.addEventListener("change", () => {
    state.blueprintBeltTier = bpBeltTierSel.value;
    compileActiveBlueprint(false);
  });
  bpPipeTierSel.addEventListener("change", () => {
    state.blueprintPipeTier = bpPipeTierSel.value;
    compileActiveBlueprint(false);
  });
  bpPoleTierSel.addEventListener("change", () => {
    state.blueprintPoleTier = bpPoleTierSel.value;
    compileActiveBlueprint(false);
  });

  bpZoomInBtn.addEventListener("click", () => bpRenderer && bpRenderer.zoomBy(1.25));
  bpZoomOutBtn.addEventListener("click", () => bpRenderer && bpRenderer.zoomBy(1 / 1.25));
  bpZoomFitBtn.addEventListener("click", () => bpRenderer && bpRenderer.fitToBlueprint());

  bpVerifyBadge.addEventListener("click", () => {
    const open = bpVerifierDrawer.hidden;
    bpVerifierDrawer.hidden = !open;
    bpVerifyBadge.setAttribute("aria-expanded", String(open));
  });

  bpTraceClearBtn.addEventListener("click", () => {
    state.blueprintTracedItem = null;
    updateBlueprintTracePill();
    if (bpRenderer) bpRenderer.setTracedItem(null);
  });

  // Drag-resize handle between Flow Graph and Blueprint Card
  let bpResizing = false;
  let bpResizeStartY = 0;
  let bpResizeStartH = 0;
  bpResizeHandle.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || state.blueprintMaximized) return;
    bpResizing = true;
    bpResizeStartY = ev.clientY;
    bpResizeStartH = bpCardEl.getBoundingClientRect().height;
    bpResizeHandle.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  bpResizeHandle.addEventListener("pointermove", (ev) => {
    if (!bpResizing) return;
    const paneH = outerCanvasPane.getBoundingClientRect().height || 600;
    const dy = bpResizeStartY - ev.clientY;
    const nextH = Math.max(220, Math.min(paneH * 0.82, bpResizeStartH + dy));
    bpCardEl.style.setProperty("--bp-card-height", `${Math.round(nextH)}px`);
  });
  bpResizeHandle.addEventListener("pointerup", () => {
    bpResizing = false;
  });
  bpResizeHandle.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
    const paneH = outerCanvasPane.getBoundingClientRect().height || 600;
    const curH = bpCardEl.getBoundingClientRect().height;
    const delta = ev.key === "ArrowUp" ? 36 : -36;
    const nextH = Math.max(220, Math.min(paneH * 0.82, curH + delta));
    bpCardEl.style.setProperty("--bp-card-height", `${Math.round(nextH)}px`);
    ev.preventDefault();
  });

  // Repaint blueprint canvas cleanly when user toggles light/dark theme
  const themeToggleEl = document.getElementById("theme-toggle");
  if (themeToggleEl) {
    themeToggleEl.addEventListener("click", () => {
      if (bpRenderer) requestAnimationFrame(() => bpRenderer.requestFullRender());
    });
  }

  let rateDebounceTimer = null;
  function setInputRateFromUI(val, isPresetPerSec) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return;
    state.inputRate = isPresetPerSec ? n : (state.rateUnit === "m" ? n / 60 : n);
    starterRateInput.value = String(Number(state.inputRate.toFixed(3)));
    renderControlsBar();
    clearTimeout(rateDebounceTimer);
    rateDebounceTimer = setTimeout(() => solveCurrentFlow(false), isPresetPerSec ? 0 : 90);
  }

  let targetRateDebounceTimer = null;
  function setTargetRateFromUI(val, isPresetPerSec) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return;
    state.targetRate = isPresetPerSec ? n : (state.rateUnit === "m" ? n / 60 : n);
    starterTmodeRateInput.value = String(Number(state.targetRate.toFixed(3)));
    renderControlsBar();
    clearTimeout(targetRateDebounceTimer);
    targetRateDebounceTimer = setTimeout(() => solveCurrentFlow(false), isPresetPerSec ? 0 : 90);
  }

  let starterTargetRateTimer = null;
  starterTmodeRateInput.addEventListener("input", () => {
    const n = Number(starterTmodeRateInput.value);
    if (!Number.isFinite(n) || n <= 0) return;
    state.targetRate = n;
    clearTimeout(starterTargetRateTimer);
    starterTargetRateTimer = setTimeout(() => {
      if (state.mode === "target" && state.targetKey) solveStarterTargetPreview();
    }, 100);
  });

  starterResetDirectBtn.addEventListener("click", () => resetTargetToDirect("starter"));

  wsModeToggle.addEventListener("click", async () => {
    if (!WORKER_READY) return;
    if (state.mode === "input") {
      const prevOutRate = state.solution?.target?.rate_per_sec;
      state.mode = "target";
      if (Number.isFinite(prevOutRate) && prevOutRate > 0) {
        state.targetRate = Number(prevOutRate.toFixed(2)) || 10;
      }
      starterTmodeRateInput.value = String(state.targetRate);
      resetOverridesOnly(false);
      state.milestoneId = "current";
      state.selectedNodeId = null;
      state.selectedEdgeIdx = null;
      state.positions = {};
      await refreshCraftableTargets(true);
      if (state.targetKey && state.craftableTargets.includes(state.targetKey)) {
        state.lastTargetModeKey = state.targetKey;
        starterTargetModePicker.setValue(state.targetKey);
        topTargetPicker.setValue(state.targetKey);
        applyWorkspaceModeUI();
        await loadPairAndSolve(true);
      } else {
        setView("starter");
        selectStarterMode("target");
      }
    } else {
      state.mode = "input";
      resetOverridesOnly(false);
      state.milestoneId = "current";
      state.selectedNodeId = null;
      state.selectedEdgeIdx = null;
      state.positions = {};
      let candidateIn = state.inputKey && PROTO.items[state.inputKey] && state.inputKey !== state.targetKey ? state.inputKey : "";
      if (!candidateIn) {
        const solidImport = (state.solution?.reagents || []).find((r) => r.kind === "item" && r.key !== state.targetKey);
        candidateIn = solidImport ? solidImport.key : resolveFallbackInputForTarget(state.targetKey);
      }
      if (candidateIn && state.targetKey && candidateIn !== state.targetKey) {
        state.inputKey = candidateIn;
        state.lastInputTargetKey = state.targetKey;
        starterInputPicker.setValue(candidateIn);
        topInputPicker.setValue(candidateIn);
        topTargetPicker.setValue(state.targetKey);
        applyWorkspaceModeUI();
        await loadPairAndSolve(true);
      } else {
        setView("starter");
        selectStarterMode("input");
      }
    }
  });

  importsFocusBtn.addEventListener("click", () => {
    const sec = document.getElementById("inspector-imports-section");
    const heading = document.getElementById("inspector-imports-heading");
    if (!sec) return;
    sec.scrollIntoView({ behavior: "smooth", block: "start" });
    sec.classList.remove("imports-flash");
    void sec.offsetWidth;
    sec.classList.add("imports-flash");
    setTimeout(() => sec.classList.remove("imports-flash"), 700);
    if (heading) heading.focus({ preventScroll: true });
  });

  homeBtn.addEventListener("click", () => {
    setView("starter");
  });

  resumeBtn.addEventListener("click", async () => {
    let lastHash = "";
    try { lastHash = localStorage.getItem(LAST_FLOW_KEY) || ""; } catch (_) {}
    const parsed = parseHashString(lastHash);
    if (parsed) await applyParsedState(parsed);
  });

  starterBuildBtn.addEventListener("click", openFlowFromStarter);

  rateInput.addEventListener("input", () => setInputRateFromUI(rateInput.value, false));
  ratePresets.forEach((btn) => {
    btn.addEventListener("click", () => setInputRateFromUI(Number(btn.dataset.rate), true));
  });

  targetRateInput.addEventListener("input", () => setTargetRateFromUI(targetRateInput.value, false));
  targetRatePresets.forEach((btn) => {
    btn.addEventListener("click", () => setTargetRateFromUI(Number(btn.dataset.targetRate), true));
  });

  searchInput.addEventListener("input", () => setSearch(searchInput.value));
  clearSearchBtn.addEventListener("click", () => setSearch(""));

  unitToggle.addEventListener("click", () => {
    state.rateUnit = state.rateUnit === "s" ? "m" : "s";
    syncHash();
    renderControlsBar();
    renderGraph(false);
    renderInspector();
  });

  ceilToggle.addEventListener("click", () => {
    state.roundBuildings = !state.roundBuildings;
    renderControlsBar();
    renderGraph(false);
    renderInspector();
  });

  compareBtn.addEventListener("click", openCompareDialog);

  advancedBtn.addEventListener("click", () => {
    state.advancedOpen = !state.advancedOpen;
    advancedDrawerEl.hidden = !state.advancedOpen;
    advancedBtn.setAttribute("aria-expanded", String(state.advancedOpen));
    if (state.advancedOpen) renderAdvancedDrawer();
  });

  preferElectricChk.addEventListener("change", () => {
    snapshotOverrides();
    state.preferElectric = preferElectricChk.checked;
    solveCurrentFlow(false);
  });

  whatifTechSearch.addEventListener("input", renderAdvancedDrawer);
  clearWhatifBtn.addEventListener("click", () => {
    snapshotOverrides();
    state.extraTechs = [];
    state.positions = {};
    solveCurrentFlow(true);
  });
  resetOverridesBtn.addEventListener("click", () => resetOverridesOnly(true));

  document.getElementById("zoom-in").addEventListener("click", () => {
    const r = canvasPane.getBoundingClientRect();
    zoomAt(1.2, r.width / 2, r.height / 2);
  });
  document.getElementById("zoom-out").addEventListener("click", () => {
    const r = canvasPane.getBoundingClientRect();
    zoomAt(1 / 1.2, r.width / 2, r.height / 2);
  });
  document.getElementById("zoom-fit").addEventListener("click", fitToView);
  layoutDirToggle.addEventListener("click", () => {
    state.layoutDir = state.layoutDir === "TB" ? "LR" : "TB";
    try { localStorage.setItem(LAYOUT_DIR_KEY, state.layoutDir); } catch (_) {}
    applyLayoutDirUI();
    state.positions = {};
    renderGraph(true);
    requestAnimationFrame(fitToView);
  });
  document.getElementById("layout-reset").addEventListener("click", () => {
    state.positions = {};
    renderGraph(true);
    fitToView();
  });

  window.addEventListener("resize", () => applyTransform());
  function resolveFallbackInputForTarget(targetKey) {
    if (!PROTO?.recipes) return "";
    for (const r of Object.values(PROTO.recipes)) {
      if (r.h || r.v) continue;
      const makesTarget = (r.out || []).some(([k, n]) => `${k}:${n}` === targetKey);
      if (!makesTarget) continue;
      for (const [k, n] of r.in || []) {
        const cand = `${k}:${n}`;
        if (cand !== targetKey && PROTO.items[cand]) return cand;
      }
    }
    return "";
  }

  window.addEventListener("hashchange", async () => {
    if (!WORKER_READY || !PROTO) return;
    const parsed = parseHashString(window.location.hash);
    if (parsed && parsed.mode === "input" && parsed.inputKey && !parsed.targetKey && PROTO.items[parsed.inputKey]) {
      state.mode = "input";
      state.inputKey = parsed.inputKey;
      state.targetKey = "";
      starterInputPicker.setValue(parsed.inputKey);
      topInputPicker.setValue(parsed.inputKey);
      setView("starter");
      selectStarterMode("input");
      await refreshReachableTargets(parsed.inputKey, false);
      return;
    }
    if (parsed && PROTO.items[parsed.targetKey]) {
      if (parsed.mode === "target") {
        await applyParsedState(parsed);
        return;
      }
      const resolvedIn = parsed.inputKey && PROTO.items[parsed.inputKey] ? parsed.inputKey : resolveFallbackInputForTarget(parsed.targetKey);
      if (resolvedIn) {
        await applyParsedState({ ...parsed, inputKey: resolvedIn });
        return;
      }
    }
    if (!window.location.hash) {
      setView("starter");
    }
  });

  async function applyParsedState(parsed) {
    if (!PROTO.items[parsed.targetKey]) return;
    if (parsed.mode === "target") {
      state.mode = "target";
      state.targetKey = parsed.targetKey;
      state.lastTargetModeKey = parsed.targetKey;
      state.targetRate = parsed.targetRate;
      state.rateUnit = parsed.rateUnit;
      state.milestoneId = parsed.milestoneId;
      state.preferElectric = parsed.preferElectric;
      state.extraTechs = parsed.extraTechs;
      state.excludedRecipes = parsed.excludedRecipes;
      state.extractedItems = parsed.extractedItems || [];
      state.itemModes = parsed.itemModes;
      state.machineOverrides = parsed.machineOverrides;
      state.moduleOverrides = parsed.moduleOverrides;
      state.selectedNodeId = null;
      state.selectedEdgeIdx = null;
      state.positions = {};

      starterTargetModePicker.setValue(state.targetKey);
      starterTmodeRateInput.value = String(state.targetRate);
      topTargetPicker.setValue(state.targetKey);

      setView("workspace");
      await loadPairAndSolve(true);
      return;
    }

    if (!PROTO.items[parsed.inputKey]) return;
    state.mode = "input";
    state.inputKey = parsed.inputKey;
    state.targetKey = parsed.targetKey;
    state.lastInputTargetKey = parsed.targetKey;
    state.inputRate = parsed.inputRate;
    state.rateUnit = parsed.rateUnit;
    state.milestoneId = parsed.milestoneId;
    state.preferElectric = parsed.preferElectric;
    state.extraTechs = parsed.extraTechs;
    state.excludedRecipes = parsed.excludedRecipes;
    state.extractedItems = parsed.extractedItems || [];
    state.itemModes = parsed.itemModes;
    state.machineOverrides = parsed.machineOverrides;
    state.moduleOverrides = parsed.moduleOverrides;
    state.selectedNodeId = null;
    state.selectedEdgeIdx = null;
    state.positions = {};

    starterInputPicker.setValue(state.inputKey);
    starterTargetPicker.setValue(state.targetKey);
    starterRateInput.value = String(state.inputRate);
    topInputPicker.setValue(state.inputKey);
    topTargetPicker.setValue(state.targetKey);

    setView("workspace");
    await loadPairAndSolve(true);
  }

  // --- Bootstrap ---
  async function init() {
    try {
      const saveResp = await fetch(APP_CONFIG.saveStateUrl, { cache: "no-cache" });
      if (!saveResp.ok) throw new Error(`Failed to load recipes-state.json (${saveResp.status})`);
      SAVE_STATE = await saveResp.json();

      const protoResp = await fetch(SAVE_STATE.prototypes_url);
      if (!protoResp.ok) throw new Error(`Failed to load prototypes (${protoResp.status})`);
      PROTO = await protoResp.json();

      const s = SAVE_STATE.save;
      SHELL.setSaveMeta({
        saveFilename: s.save_filename,
        version: s.map_version,
        playtimeHours: s.playtime_hours,
      });
      starterStatsEl.innerHTML = [
        `<span>Playtime: <strong>${s.playtime_hours.toFixed(1)}h</strong></span>`,
        s.players.length ? `<span>Players: <strong>${esc(s.players.join(", "))}</strong></span>` : "",
        `<span>Techs: <strong>${s.techs_researched}/${s.techs_total}</strong></span>`,
        `<span>Items &amp; Fluids: <strong>${Object.keys(PROTO.items).length.toLocaleString()}</strong></span>`,
        `<span>Recipes: <strong>${Object.keys(PROTO.recipes).length.toLocaleString()}</strong></span>`,
      ].filter(Boolean).join("");

      if (s.current_research) {
        const pct = Math.round((s.research_progress || 0) * 100);
        starterResearchName.textContent = s.current_research_localized || s.current_research;
        starterResearchPct.textContent = `${pct}%`;
        starterResearchBar.value = pct;
        starterResearchBox.href = buildTechUrl(SHELL.routes, { tech: s.current_research });
        starterResearchBox.hidden = false;
      }

      const defaultFuel = (PROTO.fuels || []).find((f) => f.n === "coal") || (PROTO.fuels || [])[0];
      if (defaultFuel) state.fuelName = defaultFuel.n;

      ALL_ITEMS_SORTED = Object.keys(PROTO.items)
        .filter((k) => !PROTO.items[k].h)
        .sort((a, b) => PROTO.items[a].l.localeCompare(PROTO.items[b].l));

      // Initialize comboboxes
      starterInputPicker = createItemPicker({
        wrapId: "starter-input-picker",
        inputId: "starter-input-search",
        iconId: "starter-input-icon",
        menuId: "starter-input-menu",
        onSelect: async (k) => {
          state.inputKey = k;
          topInputPicker.setValue(k);
          renderStarterChips();
          await refreshReachableTargets(k, false);
        },
      });
      starterTargetPicker = createItemPicker({
        wrapId: "starter-target-picker",
        inputId: "starter-target-search",
        iconId: "starter-target-icon",
        menuId: "starter-target-menu",
        onSelect: (k) => {
          state.targetKey = k;
          state.lastInputTargetKey = k;
          topTargetPicker.setValue(k);
          updateStarterBuildButton();
        },
      });
      starterTargetModePicker = createItemPicker({
        wrapId: "starter-tmode-target-picker",
        inputId: "starter-tmode-target-search",
        iconId: "starter-tmode-target-icon",
        menuId: "starter-tmode-target-menu",
        onSelect: (k) => {
          selectStarterTargetItem(k);
        },
      });
      topInputPicker = createItemPicker({
        wrapId: "top-input-picker",
        inputId: "top-input-search",
        iconId: "top-input-icon",
        menuId: "top-input-menu",
        onSelect: async (k) => {
          if (k === state.inputKey) return;
          state.inputKey = k;
          starterInputPicker.setValue(k);
          resetOverridesOnly(false);
          state.milestoneId = "current";
          state.positions = {};
          await refreshReachableTargets(k, true);
          if (state.targetKey && state.reachableTargets.includes(state.targetKey)) {
            await loadPairAndSolve(true);
          } else if (state.reachableTargets.length) {
            const topSug = rankSuggestedTargets(k, state.reachableTargets)[0];
            state.targetKey = topSug;
            state.lastInputTargetKey = topSug;
            topTargetPicker.setValue(topSug);
            starterTargetPicker.setValue(topSug);
            await loadPairAndSolve(true);
          }
        },
      });
      topTargetPicker = createItemPicker({
        wrapId: "top-target-picker",
        inputId: "top-target-search",
        iconId: "top-target-icon",
        menuId: "top-target-menu",
        onSelect: async (k) => {
          if (k === state.targetKey) return;
          state.targetKey = k;
          if (state.mode === "target") {
            state.lastTargetModeKey = k;
            starterTargetModePicker.setValue(k);
          } else {
            state.lastInputTargetKey = k;
            starterTargetPicker.setValue(k);
          }
          resetOverridesOnly(false);
          state.milestoneId = "current";
          state.positions = {};
          await loadPairAndSolve(true);
        },
      });

      setupStarterModeTabs();
      starterInputPicker.setOptions(ALL_ITEMS_SORTED);
      topInputPicker.setOptions(ALL_ITEMS_SORTED);
      renderStarterChips();
      updateResumeRow();

      // Start HiGHS WASM Web Worker
      const workerUrl = new URL(APP_CONFIG.workerUrl, window.location.href).href;
      const solverCoreUrl = new URL(APP_CONFIG.solverCoreUrl, window.location.href).href;
      const blueprintCompilerUrl = APP_CONFIG.blueprintCompilerUrl
        ? new URL(APP_CONFIG.blueprintCompilerUrl, window.location.href).href
        : null;
      const highsJsUrl = new URL(APP_CONFIG.highsJsUrl, window.location.href).href;
      const highsWasmUrl = new URL(APP_CONFIG.highsWasmUrl, window.location.href).href;

      WORKER = createWorkerRpc(workerUrl, {
        onError: (ev) => {
          starterStatusEl.textContent = `Solver worker error: ${ev.message || "failed to start"}`;
        },
      });

      const wInfo = await callWorker("init", {
        solverCoreUrl,
        blueprintCompilerUrl,
        highsJsUrl,
        highsWasmUrl,
        prototypes: PROTO,
        saveState: SAVE_STATE,
      });
      WORKER_READY = true;
      starterStatusEl.textContent = `HiGHS ${wInfo.highsVersion} WASM ready (${wInfo.recipeCount.toLocaleString()} recipes indexed)`;
      await refreshCraftableTargets(false);

      // Restore flow directly from URL hash if present
      const parsed = parseHashString(window.location.hash);
      if (parsed && parsed.mode === "input" && parsed.inputKey && !parsed.targetKey && PROTO.items[parsed.inputKey]) {
        state.mode = "input";
        state.inputKey = parsed.inputKey;
        state.targetKey = "";
        starterInputPicker.setValue(parsed.inputKey);
        topInputPicker.setValue(parsed.inputKey);
        setView("starter");
        selectStarterMode("input");
        await refreshReachableTargets(parsed.inputKey, false);
      } else if (parsed && PROTO.items[parsed.targetKey]) {
        if (parsed.mode === "target") {
          await applyParsedState(parsed);
        } else {
          const resolvedIn = parsed.inputKey && PROTO.items[parsed.inputKey] ? parsed.inputKey : resolveFallbackInputForTarget(parsed.targetKey);
          if (resolvedIn) {
            await applyParsedState({ ...parsed, inputKey: resolvedIn });
          } else {
            setView("starter");
          }
        }
      } else {
        setView("starter");
      }
    } catch (err) {
      saveMetaEl.textContent = "Load failed";
      starterStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  init();
