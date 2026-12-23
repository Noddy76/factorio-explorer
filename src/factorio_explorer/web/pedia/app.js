/**
 * Factoriopedia Application Controller (`/pedia/`).
 * Manages split payload loading, single unified catalog browsing, item-group icon tabs
 * with scroll-fade fallback, roving-focus tablist fallback, sidebar instant search with
 * folded recipe/deposit match hints, canonical target resolution (`#type=...&name=...`),
 * browser history synchronization, and responsive 2-pane UI.
 */

import { createIconImg } from "../shared/dom.js";
import { buildPediaUrl, initAppShell } from "../shared/shell.js";
import { createPediaCatalog } from "./catalog.js";
import { renderDetailView } from "./detail.js";

const APP_CONFIG = JSON.parse(document.getElementById("app-config").textContent);
const SHELL = initAppShell(APP_CONFIG);

const HAS_NATIVE_FOCUSGROUP =
  typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;

const state = {
  catalog: null,
  group: "all", // "all" | item-group name
  unlockedOnly: false,
  showHiddenVoid: false,
  viewMode: "grid", // "grid" | "list"
  searchQuery: "",
  selectedType: null,
  selectedName: null,
  focusSection: null,
  focusRecipe: null,
  focusResource: null,
  mobileDetailOpen: false,
  histStack: [],
  histIdx: -1,
};

// --- DOM References ---
const workspaceEl = document.getElementById("pedia-workspace");
const catalogSearchInput = document.getElementById("catalog-search");
const catalogSearchClear = document.getElementById("catalog-search-clear");
const groupTabsWrapEl = document.getElementById("group-tabs-wrap");
const groupTabsEl = document.getElementById("group-tabs");
const filterAllBtn = document.getElementById("filter-all");
const filterUnlockedBtn = document.getElementById("filter-unlocked");
const toggleHiddenChk = document.getElementById("toggle-hidden");
const viewGridBtn = document.getElementById("view-grid");
const viewListBtn = document.getElementById("view-list");
const catalogSummaryEl = document.getElementById("catalog-summary");
const activeGroupLabelEl = document.getElementById("active-group-label");
const catalogBodyEl = document.getElementById("catalog-body");
const mobileBackBtn = document.getElementById("mobile-back-btn");
const histBackBtn = document.getElementById("hist-back");
const histFwdBtn = document.getElementById("hist-fwd");
const breadcrumbEl = document.getElementById("detail-breadcrumb");
const copyLinkBtn = document.getElementById("copy-link-btn");
const detailScrollEl = document.getElementById("detail-scroll");
const detailContentEl = document.getElementById("detail-content");
const loadingOverlay = document.getElementById("loading-overlay");
const loadingText = document.getElementById("loading-text");
const liveStatusEl = document.getElementById("live-status");

function announce(msg) {
  if (liveStatusEl) liveStatusEl.textContent = msg;
}

function getEntryKindBadge(entry) {
  if (entry.isProcess) return { label: "Process", cls: "is-process" };
  if (entry.isMachine) return { label: "Machine", cls: "is-machine" };
  if (entry.type === "fluid") return { label: "Fluid", cls: "is-fluid" };
  if (entry.type === "resource") return { label: "Deposit", cls: "is-resource" };
  if (entry.type === "recipe") return { label: "Recipe", cls: "is-process" };
  return null;
}

function getEntryAccessibleType(entry) {
  if (entry.isProcess) return "Process";
  if (entry.isMachine) return "Machine";
  if (entry.type === "fluid") return "Fluid";
  if (entry.type === "resource") return "Resource";
  if (entry.type === "recipe") return "Recipe";
  return "Item";
}

function scrollTabIntoView(tab) {
  if (!tab || typeof tab.scrollIntoView !== "function") return;
  try {
    tab.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
  } catch (_) {
    tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

/**
 * Roving tabindex keyboard fallback for `focusgroup="tablist nomemory"` when unsupported.
 */
function bindTablistRovingFallback(tablistEl, getTabs) {
  if (!tablistEl || HAS_NATIVE_FOCUSGROUP) return;
  tablistEl.addEventListener("keydown", (ev) => {
    const tabs = getTabs();
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    const rtl = getComputedStyle(tablistEl).direction === "rtl";
    let next = -1;
    if (ev.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + tabs.length) % tabs.length;
    else if (ev.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + tabs.length) % tabs.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = tabs.length - 1;
    if (next !== -1) {
      ev.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    }
  });
}

/**
 * IntersectionObserver fallback for horizontal scroll fade masks when
 * CSS `animation-timeline: scroll()` is unsupported.
 */
let groupFadeObserver = null;
function attachGroupScrollFadeFallback() {
  if (typeof CSS !== "undefined" && CSS.supports && CSS.supports("animation-timeline", "scroll()")) {
    return;
  }
  if (groupFadeObserver) {
    groupFadeObserver.disconnect();
    groupFadeObserver = null;
  }
  const first = groupTabsEl.firstElementChild;
  const last = groupTabsEl.lastElementChild;
  if (!first || !last || first === last) {
    groupTabsEl.classList.remove("more-start", "more-end");
    return;
  }
  groupFadeObserver = new IntersectionObserver(
    (entries) => {
      for (const { target, intersectionRatio } of entries) {
        groupTabsEl.classList.toggle(target === first ? "more-start" : "more-end", intersectionRatio < 1);
      }
    },
    { root: groupTabsEl, threshold: 1, rootMargin: "1px" },
  );
  groupFadeObserver.observe(first);
  groupFadeObserver.observe(last);
}

// --- URL Hash Parsing & Sync ---
function parseHash(hashStr) {
  const raw = String(hashStr || "").replace(/^#/, "");
  if (!raw) return {};
  const p = new URLSearchParams(raw);
  return {
    type: p.get("type") || "",
    name: p.get("name") || "",
    recipe: p.get("recipe") || "",
    resource: p.get("resource") || "",
    section: p.get("section") || "",
    q: p.get("q") || "",
    group: p.get("group") || "",
  };
}

function buildCurrentHash() {
  const opts = {};
  if (state.selectedType && state.selectedName) {
    opts.type = state.selectedType;
    opts.name = state.selectedName;
    if (state.focusRecipe) opts.recipe = state.focusRecipe;
    if (state.focusResource) opts.resource = state.focusResource;
    if (state.focusSection) opts.section = state.focusSection;
  }
  if (state.searchQuery.trim()) {
    opts.q = state.searchQuery.trim();
  } else if (state.group && state.group !== "all") {
    opts.group = state.group;
  }
  const url = buildPediaUrl(SHELL.routes, opts);
  const hashIdx = url.indexOf("#");
  return hashIdx >= 0 ? url.slice(hashIdx) : "";
}

function syncHistory(push) {
  const nextHash = buildCurrentHash();
  const curHash = window.location.hash || "";
  if (nextHash === curHash) return;
  const targetUrl = nextHash || window.location.pathname;
  const histState = {
    type: state.selectedType,
    name: state.selectedName,
    focusRecipe: state.focusRecipe,
    focusResource: state.focusResource,
    focusSection: state.focusSection,
    group: state.group,
    q: state.searchQuery,
  };
  if (push) {
    history.pushState(histState, "", targetUrl);
  } else {
    history.replaceState(histState, "", targetUrl);
  }
}

function histItemKey(item) {
  if (!item) return "";
  return `${item.type}:${item.name}:${item.focusRecipe || ""}:${item.focusResource || ""}:${item.focusSection || ""}`;
}

function recordEntryHistory(type, name, focus = {}) {
  const nextItem = {
    type,
    name,
    focusRecipe: focus.focusRecipe || null,
    focusResource: focus.focusResource || null,
    focusSection: focus.focusSection || null,
  };
  const cur = state.histStack[state.histIdx];
  if (cur && histItemKey(cur) === histItemKey(nextItem)) {
    updateHistoryButtons();
    return;
  }
  state.histStack = state.histStack.slice(0, state.histIdx + 1);
  state.histStack.push(nextItem);
  if (state.histStack.length > 60) {
    state.histStack.shift();
  }
  state.histIdx = state.histStack.length - 1;
  updateHistoryButtons();
}

function updateHistoryButtons() {
  histBackBtn.disabled = state.histIdx <= 0;
  histFwdBtn.disabled = state.histIdx < 0 || state.histIdx >= state.histStack.length - 1;
}

// --- Rendering ---
function renderGroupTabs() {
  const cat = state.catalog;
  if (!cat) return;

  const isSearching = state.searchQuery.trim().length > 0;
  if (isSearching) {
    groupTabsWrapEl.hidden = true;
    activeGroupLabelEl.textContent = "Search";
    return;
  }

  const filterOpts = { unlockedOnly: state.unlockedOnly, showHiddenVoid: state.showHiddenVoid };
  const availGroups = cat.getGroups(filterOpts);
  if (state.group !== "all" && !availGroups.some((g) => g.n === state.group)) {
    state.group = "all";
  }

  groupTabsWrapEl.hidden = availGroups.length === 0;
  groupTabsEl.textContent = "";

  const totalCount = availGroups.reduce((acc, g) => acc + g.count, 0);
  const makeGroupBtn = (id, label, iconRel, count) => {
    const sel = state.group === id;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "group-tab";
    btn.dataset.group = id;
    btn.setAttribute("aria-selected", String(sel));
    btn.toggleAttribute("focusgroupstart", sel);
    if (!HAS_NATIVE_FOCUSGROUP) btn.tabIndex = sel ? 0 : -1;
    btn.title = `${label} (${count.toLocaleString()})`;
    btn.setAttribute("aria-label", `${label} (${count})`);

    if (iconRel) {
      const img = document.createElement("img");
      img.src = `${cat.iconsBase}${iconRel}`;
      img.alt = "";
      img.width = 28;
      img.height = 28;
      img.loading = "lazy";
      btn.append(img);
    } else {
      const span = document.createElement("span");
      span.className = "group-all-glyph";
      span.textContent = id === "all" ? "All" : label.slice(0, 3);
      btn.append(span);
    }

    btn.addEventListener("click", () => {
      if (state.group === id) return;
      state.group = id;
      renderGroupTabs();
      renderCatalogBody();
      syncHistory(false);
    });
    return btn;
  };

  groupTabsEl.append(makeGroupBtn("all", "All Groups", null, totalCount));
  for (const g of availGroups) {
    groupTabsEl.append(makeGroupBtn(g.n, g.l, g.i, g.count));
  }

  const activeObj = availGroups.find((g) => g.n === state.group);
  activeGroupLabelEl.textContent = activeObj ? activeObj.l : "All Groups";

  const selectedBtn = groupTabsEl.querySelector('[aria-selected="true"]');
  if (selectedBtn) scrollTabIntoView(selectedBtn);

  attachGroupScrollFadeFallback();
}

function makeCatalogIconSlot(entry, isSelected) {
  const cat = state.catalog;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `cat-slot${isSelected ? " is-selected" : ""}${entry.unlocked ? " is-unlocked" : " is-locked"}${entry.hidden || entry.isVoid ? " is-dim" : ""}${entry.isProcess ? " is-process" : ""}`;
  btn.dataset.entryId = entry.id;
  btn.setAttribute("aria-pressed", String(isSelected));
  const statusTxt = entry.status === "raw" ? "Raw" : entry.unlocked ? "Unlocked" : "Locked";
  const kindTxt = entry.isProcess ? " [Process]" : entry.isMachine ? " [Machine]" : entry.type === "fluid" ? " [Fluid]" : "";
  btn.title = `${entry.localized}${kindTxt} (${statusTxt})`;
  btn.setAttribute("aria-label", `${entry.localized}, ${getEntryAccessibleType(entry)}, ${statusTxt}`);

  if (entry.icon) {
    btn.append(
      createIconImg({
        src: `${cat.iconsBase}${entry.icon}`,
        width: 32,
        height: 32,
        lazy: true,
      }),
    );
  } else {
    const span = document.createElement("span");
    span.className = "slot-fallback";
    span.textContent = entry.localized.slice(0, 2).toUpperCase();
    btn.append(span);
  }

  if (entry.isProcess) {
    const procPip = document.createElement("span");
    procPip.className = "slot-process-pip";
    procPip.setAttribute("aria-hidden", "true");
    procPip.textContent = "⚙";
    btn.append(procPip);
  }

  const dot = document.createElement("span");
  dot.className = `slot-dot ${entry.status === "raw" ? "is-raw" : entry.unlocked ? "is-unlocked" : "is-locked"}`;
  dot.setAttribute("aria-hidden", "true");
  btn.append(dot);

  btn.addEventListener("click", () => selectEntry(entry.type, entry.name, { pushHistory: true, openMobile: true }));
  return btn;
}

function makeCatalogListRow(entry, isSelected, { showTypeBadge = false, deferred = false } = {}) {
  const cat = state.catalog;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `cat-list-row${isSelected ? " is-selected" : ""}${entry.unlocked ? "" : " is-locked-row"}${deferred ? " deferred-row" : ""}`;
  btn.dataset.entryId = entry.id;
  btn.setAttribute("aria-pressed", String(isSelected));

  if (entry.icon) {
    btn.append(
      createIconImg({
        src: `${cat.iconsBase}${entry.icon}`,
        width: 24,
        height: 24,
        className: "cat-row-icon",
        lazy: true,
      }),
    );
  }

  const info = document.createElement("span");
  info.className = "cat-row-info";
  const nameEl = document.createElement("span");
  nameEl.className = "cat-row-name";
  nameEl.textContent = entry.localized;
  info.append(nameEl);

  if (entry.matchedRecipe) {
    const matchEl = document.createElement("span");
    matchEl.className = "cat-row-match";
    matchEl.textContent = `Recipe: ${entry.matchedRecipe.localized}`;
    info.append(matchEl);
  } else if (entry.matchedResource) {
    const matchEl = document.createElement("span");
    matchEl.className = "cat-row-match";
    matchEl.textContent = `Deposit: ${entry.matchedResource.localized}`;
    info.append(matchEl);
  } else {
    const subEl = document.createElement("span");
    subEl.className = "cat-row-sub mono";
    subEl.textContent = entry.name;
    info.append(subEl);
  }
  btn.append(info);

  const kindBadge = getEntryKindBadge(entry);
  if (kindBadge && (showTypeBadge || entry.isProcess || entry.isMachine || entry.type === "fluid")) {
    const tb = document.createElement("span");
    tb.className = `row-type-badge ${kindBadge.cls}`;
    tb.textContent = kindBadge.label;
    btn.append(tb);
  }

  const stEl = document.createElement("span");
  stEl.className = `status-pill compact ${entry.status === "raw" ? "is-raw" : entry.unlocked ? "is-unlocked" : "is-locked"}`;
  stEl.textContent = entry.status === "raw" ? "⛏" : entry.unlocked ? "✓" : "🔒";
  stEl.title = entry.status === "raw" ? "Raw Resource" : entry.unlocked ? "Unlocked in Save" : "Locked";
  btn.append(stEl);

  btn.addEventListener("click", () => {
    selectEntry(entry.type, entry.name, {
      pushHistory: true,
      openMobile: true,
      focusRecipe: entry.matchedRecipe?.name || null,
      focusResource: entry.matchedResource?.name || null,
    });
  });
  return btn;
}

function renderCatalogBody() {
  const cat = state.catalog;
  if (!cat) return;

  const q = state.searchQuery.trim();
  const filterOpts = { unlockedOnly: state.unlockedOnly, showHiddenVoid: state.showHiddenVoid };
  const selectedId = state.selectedType && state.selectedName ? `${state.selectedType}:${state.selectedName}` : "";

  catalogBodyEl.textContent = "";

  // Unified search mode
  if (q) {
    const hits = cat.search(q, { ...filterOpts, limit: 180 });
    catalogSummaryEl.textContent = `${hits.length}${hits.length >= 180 ? "+" : ""} match${hits.length === 1 ? "" : "es"} for "${q}"`;

    if (hits.length === 0) {
      const empty = document.createElement("div");
      empty.className = "catalog-empty";
      empty.textContent = "No matching items, fluids, machines, deposits, or processes.";
      catalogBodyEl.append(empty);
      return;
    }

    const list = document.createElement("div");
    list.className = "cat-search-list";
    hits.forEach((entry, idx) => {
      list.append(makeCatalogListRow(entry, entry.id === selectedId, { showTypeBadge: true, deferred: idx >= 16 }));
    });
    catalogBodyEl.append(list);
    return;
  }

  // Subgrouped browse mode
  const sections = cat.getCatalogSections({
    group: state.group,
    ...filterOpts,
  });

  const totalEntries = sections.reduce((acc, s) => acc + s.entries.length, 0);
  catalogSummaryEl.textContent = `${totalEntries.toLocaleString()} entr${totalEntries === 1 ? "y" : "ies"} · ${sections.length} group${sections.length === 1 ? "" : "s"}`;

  if (sections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "catalog-empty";
    empty.textContent = state.unlockedOnly
      ? "No unlocked entries in this view. Switch to All to browse locked prototypes."
      : "No entries found.";
    catalogBodyEl.append(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  sections.forEach((sec, secIdx) => {
    const secEl = document.createElement("section");
    // Only apply content-visibility: auto to below-the-fold sections (Modern Web Guidance)
    secEl.className = `subgroup-section${secIdx >= 2 ? " deferred-section" : ""}`;

    const head = document.createElement("div");
    head.className = "subgroup-head";
    const titleSpan = document.createElement("span");
    titleSpan.className = "subgroup-title";
    titleSpan.textContent = state.group === "all"
      ? `${sec.groupLabel} · ${sec.subgroupLabel}`
      : sec.subgroupLabel;
    const cntSpan = document.createElement("span");
    cntSpan.className = "subgroup-count mono";
    cntSpan.textContent = String(sec.entries.length);
    head.append(titleSpan, cntSpan);
    secEl.append(head);

    if (state.viewMode === "grid") {
      const grid = document.createElement("div");
      grid.className = "slot-grid";
      for (const entry of sec.entries) {
        grid.append(makeCatalogIconSlot(entry, entry.id === selectedId));
      }
      secEl.append(grid);
    } else {
      const list = document.createElement("div");
      list.className = "cat-list";
      sec.entries.forEach((entry, idx) => {
        list.append(makeCatalogListRow(entry, entry.id === selectedId, { deferred: secIdx >= 1 || idx >= 12 }));
      });
      secEl.append(list);
    }

    frag.append(secEl);
  });

  catalogBodyEl.append(frag);
}

function renderBreadcrumb(entry) {
  breadcrumbEl.textContent = "";
  if (!entry) return;

  const cat = state.catalog;
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = "crumb-btn";
  allBtn.textContent = "All";
  allBtn.addEventListener("click", () => {
    state.searchQuery = "";
    catalogSearchInput.value = "";
    catalogSearchClear.hidden = true;
    state.group = "all";
    state.mobileDetailOpen = false;
    workspaceEl.classList.remove("is-mobile-detail");
    renderGroupTabs();
    renderCatalogBody();
    syncHistory(false);
  });
  breadcrumbEl.append(allBtn);

  if (entry.group && cat.groupByName.has(entry.group)) {
    const gObj = cat.groupByName.get(entry.group);
    const sep1 = document.createElement("span");
    sep1.className = "crumb-sep";
    sep1.setAttribute("aria-hidden", "true");
    sep1.textContent = "›";
    const grpBtn = document.createElement("button");
    grpBtn.type = "button";
    grpBtn.className = "crumb-btn";
    grpBtn.textContent = gObj?.l || cat.prettySlug(entry.group);
    grpBtn.addEventListener("click", () => {
      state.searchQuery = "";
      catalogSearchInput.value = "";
      catalogSearchClear.hidden = true;
      state.group = entry.group;
      state.mobileDetailOpen = false;
      workspaceEl.classList.remove("is-mobile-detail");
      renderGroupTabs();
      renderCatalogBody();
      syncHistory(false);
    });
    breadcrumbEl.append(sep1, grpBtn);
  }

  const sep2 = document.createElement("span");
  sep2.className = "crumb-sep";
  sep2.setAttribute("aria-hidden", "true");
  sep2.textContent = "›";
  const curSpan = document.createElement("span");
  curSpan.className = "crumb-current";
  curSpan.textContent = entry.localized;
  breadcrumbEl.append(sep2, curSpan);
}

function updateSelectedCatalogHighlight() {
  const selectedId = state.selectedType && state.selectedName ? `${state.selectedType}:${state.selectedName}` : "";
  for (const elNode of catalogBodyEl.querySelectorAll(".is-selected")) {
    elNode.classList.remove("is-selected");
    elNode.setAttribute("aria-pressed", "false");
  }
  if (!selectedId) return;
  const target = catalogBodyEl.querySelector(`[data-entry-id="${CSS.escape(selectedId)}"]`);
  if (target) {
    target.classList.add("is-selected");
    target.setAttribute("aria-pressed", "true");
  }
}

function selectEntry(type, name, opts = {}) {
  const cat = state.catalog;
  if (!cat) return;

  const {
    pushHistory = true,
    syncCatalog = false,
    openMobile = false,
    skipHistoryRecord = false,
    focusSection: reqSection = null,
    focusRecipe: reqRecipe = null,
    focusResource: reqResource = null,
  } = opts;

  const resolved = cat.resolveTarget(type, name, {
    focusSection: reqSection,
    focusRecipe: reqRecipe,
    focusResource: reqResource,
  });
  if (!resolved || !resolved.entry) return;

  const { entry, focusSection, focusRecipe, focusResource } = resolved;

  state.selectedType = entry.type;
  state.selectedName = entry.name;
  state.focusSection = focusSection || null;
  state.focusRecipe = focusRecipe || null;
  state.focusResource = focusResource || null;

  // Auto-enable hidden/void if navigating to a hidden/void entry or a hidden/void focused recipe
  let rerenderCatalog = false;
  const focusedRecObj = focusRecipe ? cat.recipes[focusRecipe] : null;
  const needsHiddenVoid =
    entry.hidden || entry.isVoid || Boolean(focusedRecObj && (focusedRecObj.h || focusedRecObj.v));
  if (needsHiddenVoid && !state.showHiddenVoid) {
    state.showHiddenVoid = true;
    toggleHiddenChk.checked = true;
    rerenderCatalog = true;
  }
  if (!entry.unlocked && state.unlockedOnly && syncCatalog) {
    state.unlockedOnly = false;
    filterAllBtn.setAttribute("aria-pressed", "true");
    filterUnlockedBtn.setAttribute("aria-pressed", "false");
    rerenderCatalog = true;
  }

  if (syncCatalog && entry.group && cat.groupByName.has(entry.group)) {
    if (state.group !== "all" && state.group !== entry.group) {
      state.group = entry.group;
      rerenderCatalog = true;
    }
  }

  if (openMobile) {
    state.mobileDetailOpen = true;
    workspaceEl.classList.add("is-mobile-detail");
  }

  if (!skipHistoryRecord) {
    recordEntryHistory(entry.type, entry.name, { focusSection, focusRecipe, focusResource });
  } else {
    updateHistoryButtons();
  }

  document.title = `${entry.localized} — Factoriopedia`;
  renderBreadcrumb(entry);
  const focusTarget = renderDetailView(detailContentEl, entry, cat, {
    routes: SHELL.routes,
    showHiddenVoid: state.showHiddenVoid,
    focusSection,
    focusRecipe,
    focusResource,
    onAnnounce: announce,
    onNavigate: (nextType, nextName, navFocus) => {
      selectEntry(nextType, nextName, {
        pushHistory: true,
        syncCatalog: true,
        openMobile: true,
        ...(navFocus || {}),
      });
    },
  });
  detailScrollEl.scrollTop = 0;

  if (focusTarget && focusTarget.focusEl) {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() => {
      focusTarget.focusEl.scrollIntoView({
        block: focusTarget.block || "center",
        behavior: reducedMotion ? "auto" : "smooth",
      });
    });
  }

  if (rerenderCatalog) {
    renderGroupTabs();
    renderCatalogBody();
  } else {
    updateSelectedCatalogHighlight();
  }

  if (syncCatalog) {
    const selectedEl = catalogBodyEl.querySelector(`[data-entry-id="${CSS.escape(entry.id)}"]`);
    if (selectedEl) selectedEl.scrollIntoView({ block: "nearest" });
  }

  syncHistory(pushHistory);
  announce(`Showing ${entry.localized}`);
}

function applyHashRoute(hashStr, { recordHist = true } = {}) {
  const cat = state.catalog;
  if (!cat) return;
  const parsed = parseHash(hashStr);

  if (parsed.q !== state.searchQuery) {
    state.searchQuery = parsed.q || "";
    catalogSearchInput.value = state.searchQuery;
    catalogSearchClear.hidden = !state.searchQuery;
  }

  if (parsed.group && cat.groupByName.has(parsed.group)) {
    state.group = parsed.group;
  } else if (!parsed.type && !parsed.name) {
    state.group = "all";
  }

  if (parsed.name) {
    const resolved = cat.resolveTarget(parsed.type, parsed.name, {
      focusRecipe: parsed.recipe || null,
      focusResource: parsed.resource || null,
      focusSection: parsed.section || null,
    });
    if (resolved && resolved.entry) {
      const found = resolved.entry;
      if (parsed.group && cat.groupByName.has(parsed.group)) {
        state.group = parsed.group;
      } else if (found.group && cat.groupByName.has(found.group)) {
        state.group = found.group;
      }
      renderGroupTabs();
      renderCatalogBody();
      selectEntry(found.type, found.name, {
        focusRecipe: resolved.focusRecipe,
        focusResource: resolved.focusResource,
        focusSection: resolved.focusSection,
        pushHistory: false,
        syncCatalog: true,
        openMobile: Boolean(parsed.type && parsed.name),
        skipHistoryRecord: !recordHist,
      });
      return;
    }
  }

  renderGroupTabs();
  renderCatalogBody();

  if (state.searchQuery.trim()) {
    const top = cat.search(state.searchQuery, {
      unlockedOnly: state.unlockedOnly,
      showHiddenVoid: state.showHiddenVoid,
      limit: 1,
    })[0];
    if (top) {
      selectEntry(top.type, top.name, {
        focusRecipe: top.matchedRecipe?.name || null,
        focusResource: top.matchedResource?.name || null,
        pushHistory: false,
        skipHistoryRecord: !recordHist,
      });
      return;
    }
  }

  if (parsed.group && cat.groupByName.has(parsed.group)) {
    const secs = cat.getCatalogSections({
      group: parsed.group,
      unlockedOnly: state.unlockedOnly,
      showHiddenVoid: state.showHiddenVoid,
    });
    const first = secs[0]?.entries[0];
    if (first) {
      selectEntry(first.type, first.name, { pushHistory: false, skipHistoryRecord: !recordHist });
      return;
    }
  }

  const def = cat.getDefaultEntry();
  if (def) {
    selectEntry(def.type, def.name, { pushHistory: false, skipHistoryRecord: !recordHist });
  }
}

// --- Event Wiring ---
function setupEvents() {
  bindTablistRovingFallback(groupTabsEl, () => [...groupTabsEl.querySelectorAll(".group-tab")]);

  filterAllBtn.addEventListener("click", () => {
    if (!state.unlockedOnly) return;
    state.unlockedOnly = false;
    filterAllBtn.setAttribute("aria-pressed", "true");
    filterUnlockedBtn.setAttribute("aria-pressed", "false");
    renderGroupTabs();
    renderCatalogBody();
  });

  filterUnlockedBtn.addEventListener("click", () => {
    if (state.unlockedOnly) return;
    state.unlockedOnly = true;
    filterAllBtn.setAttribute("aria-pressed", "false");
    filterUnlockedBtn.setAttribute("aria-pressed", "true");
    renderGroupTabs();
    renderCatalogBody();
  });

  toggleHiddenChk.addEventListener("change", () => {
    state.showHiddenVoid = toggleHiddenChk.checked;
    renderGroupTabs();
    renderCatalogBody();
    if (state.selectedType && state.selectedName) {
      selectEntry(state.selectedType, state.selectedName, {
        focusSection: state.focusSection,
        focusRecipe: state.focusRecipe,
        focusResource: state.focusResource,
        pushHistory: false,
        skipHistoryRecord: true,
      });
    }
  });

  viewGridBtn.addEventListener("click", () => {
    if (state.viewMode === "grid") return;
    state.viewMode = "grid";
    viewGridBtn.setAttribute("aria-pressed", "true");
    viewListBtn.setAttribute("aria-pressed", "false");
    renderCatalogBody();
  });

  viewListBtn.addEventListener("click", () => {
    if (state.viewMode === "list") return;
    state.viewMode = "list";
    viewGridBtn.setAttribute("aria-pressed", "false");
    viewListBtn.setAttribute("aria-pressed", "true");
    renderCatalogBody();
  });

  let searchTimer = 0;
  catalogSearchInput.addEventListener("input", () => {
    const val = catalogSearchInput.value;
    catalogSearchClear.hidden = !val;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.searchQuery = val;
      renderGroupTabs();
      renderCatalogBody();
      syncHistory(false);
    }, 60);
  });

  catalogSearchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      if (ev.isComposing || ev.keyCode === 229) return;
      const firstRow = catalogBodyEl.querySelector(".cat-list-row, .cat-slot");
      if (firstRow) firstRow.click();
    } else if (ev.key === "Escape") {
      if (catalogSearchInput.value) {
        catalogSearchInput.value = "";
        catalogSearchClear.hidden = true;
        state.searchQuery = "";
        renderGroupTabs();
        renderCatalogBody();
        syncHistory(false);
      } else {
        catalogSearchInput.blur();
      }
    }
  });

  catalogSearchClear.addEventListener("click", () => {
    catalogSearchInput.value = "";
    catalogSearchClear.hidden = true;
    state.searchQuery = "";
    renderGroupTabs();
    renderCatalogBody();
    syncHistory(false);
    catalogSearchInput.focus();
  });

  mobileBackBtn.addEventListener("click", () => {
    state.mobileDetailOpen = false;
    workspaceEl.classList.remove("is-mobile-detail");
  });

  histBackBtn.addEventListener("click", () => {
    if (state.histIdx <= 0) return;
    state.histIdx -= 1;
    const item = state.histStack[state.histIdx];
    selectEntry(item.type, item.name, {
      focusSection: item.focusSection,
      focusRecipe: item.focusRecipe,
      focusResource: item.focusResource,
      pushHistory: false,
      syncCatalog: true,
      skipHistoryRecord: true,
    });
  });

  histFwdBtn.addEventListener("click", () => {
    if (state.histIdx >= state.histStack.length - 1) return;
    state.histIdx += 1;
    const item = state.histStack[state.histIdx];
    selectEntry(item.type, item.name, {
      focusSection: item.focusSection,
      focusRecipe: item.focusRecipe,
      focusResource: item.focusResource,
      pushHistory: false,
      syncCatalog: true,
      skipHistoryRecord: true,
    });
  });

  copyLinkBtn.addEventListener("click", async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      copyLinkBtn.textContent = "Copied!";
      setTimeout(() => {
        copyLinkBtn.textContent = "Copy link";
      }, 1400);
    } catch (_) {
      copyLinkBtn.textContent = "Copy failed";
      setTimeout(() => {
        copyLinkBtn.textContent = "Copy link";
      }, 1400);
    }
  });

  // Global keyboard shortcut: '/' opens catalog pane if in mobile detail & focuses sidebar search
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "/" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      ev.preventDefault();
      if (state.mobileDetailOpen) {
        state.mobileDetailOpen = false;
        workspaceEl.classList.remove("is-mobile-detail");
      }
      catalogSearchInput.focus();
      catalogSearchInput.select();
    }
  });

  window.addEventListener("popstate", () => {
    const parsed = parseHash(window.location.hash);
    if (parsed.type && parsed.name) {
      const targetKey = histItemKey({
        type: parsed.type,
        name: parsed.name,
        focusRecipe: parsed.recipe || null,
        focusResource: parsed.resource || null,
        focusSection: parsed.section || null,
      });
      const prev = state.histStack[state.histIdx - 1];
      const next = state.histStack[state.histIdx + 1];
      if (prev && histItemKey(prev) === targetKey) {
        state.histIdx -= 1;
        applyHashRoute(window.location.hash, { recordHist: false });
        return;
      }
      if (next && histItemKey(next) === targetKey) {
        state.histIdx += 1;
        applyHashRoute(window.location.hash, { recordHist: false });
        return;
      }
    }
    applyHashRoute(window.location.hash, { recordHist: true });
  });

  window.addEventListener("hashchange", () => {
    applyHashRoute(window.location.hash, { recordHist: true });
  });
}

// --- Bootstrap ---
async function init() {
  setupEvents();
  try {
    loadingText.textContent = "Loading save state…";
    const stateResp = await fetch(APP_CONFIG.saveStateUrl, { cache: "no-cache" });
    if (!stateResp.ok) throw new Error(`Failed to load pedia-state.json (${stateResp.status})`);
    const saveState = await stateResp.json();

    loadingText.textContent = "Loading Factoriopedia catalog…";
    const protoResp = await fetch(saveState.prototypes_url);
    if (!protoResp.ok) throw new Error(`Failed to load prototypes (${protoResp.status})`);
    const proto = await protoResp.json();

    const s = saveState.save || {};
    SHELL.setSaveMeta({
      saveFilename: s.save_filename,
      version: s.map_version,
      playtimeHours: s.playtime_hours,
    });

    state.catalog = createPediaCatalog(proto, saveState);
    applyHashRoute(window.location.hash, { recordHist: true });
    loadingOverlay.hidden = true;
  } catch (err) {
    loadingText.textContent = `Error: ${err.message || err}`;
    const sp = loadingOverlay.querySelector(".spinner");
    if (sp) sp.hidden = true;
  }
}

init();
