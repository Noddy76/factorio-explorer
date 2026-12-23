/**
 * Factorio Explorer — Shared Single-App Shell Controller.
 * Provides unified responsive site navigation, 2-state Light/Dark/System theme sync,
 * consistent save metadata formatting, roving-focus toolbar fallback, and
 * canonical cross-surface deep-link builders (/, /recipes/, /tech/, /pedia/).
 */

export const THEME_KEY = "factorio-explorer-theme";

const DEFAULT_ROUTES = {
  map: "/",
  recipes: "/recipes/",
  tech: "/tech/",
  pedia: "/pedia/",
};

const POPOVER_SUPPORTED =
  typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "popover");

/**
 * Keyboard roving tabindex fallback for ARIA toolbars when native `focusgroup` is unavailable.
 */
export function setupToolbarRovingFallback(toolbar) {
  if (!toolbar || "focusGroup" in HTMLElement.prototype) return;
  const items = [...toolbar.querySelectorAll("button")];
  if (!items.length) return;
  items.forEach((b, i) => {
    b.tabIndex = i === 0 ? 0 : -1;
  });
  toolbar.addEventListener("focusin", ({ target }) => {
    if (items.includes(target)) {
      items.forEach((b) => {
        b.tabIndex = b === target ? 0 : -1;
      });
    }
  });
  toolbar.addEventListener("keydown", (ev) => {
    const idx = items.indexOf(document.activeElement);
    if (idx === -1) return;
    const rtl = getComputedStyle(toolbar).direction === "rtl";
    let next = -1;
    if (ev.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + items.length) % items.length;
    else if (ev.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + items.length) % items.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = items.length - 1;
    if (next !== -1) {
      ev.preventDefault();
      items[next].focus();
    }
  });
}

/**
 * 2-state Light/Dark/System theme controller using `<meta name="color-scheme">`.
 * Stores an explicit literal value only when diverging from the OS scheme, and removes
 * the override when the user toggles back to matching the OS scheme.
 */
export function initThemeSync(toggleBtn) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const getSystem = () => (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

  const readStored = () => {
    try {
      const val = localStorage.getItem(THEME_KEY);
      return val === "dark" || val === "light" ? val : null;
    } catch (_) {
      return null;
    }
  };

  const apply = (stored) => {
    if (stored === "dark" || stored === "light") {
      if (meta) meta.content = stored;
    } else {
      if (meta) meta.content = "light dark";
    }
    const effective = stored === "dark" || stored === "light" ? stored : getSystem();
    if (toggleBtn) {
      toggleBtn.textContent = effective === "dark" ? "Light" : "Dark";
      toggleBtn.setAttribute("aria-label", `Switch to ${effective === "dark" ? "light" : "dark"} theme`);
    }
    window.dispatchEvent(new CustomEvent("fe-theme-change", { detail: { theme: effective } }));
  };

  apply(readStored());

  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const cur = readStored();
      const effective = cur ?? getSystem();
      const target = effective === "dark" ? "light" : "dark";
      const sys = getSystem();
      try {
        if (target === sys) {
          localStorage.removeItem(THEME_KEY);
          apply(null);
        } else {
          localStorage.setItem(THEME_KEY, target);
          apply(target);
        }
      } catch (_) {
        apply(target);
      }
    });
  }

  window.addEventListener("storage", (ev) => {
    if (ev.key === THEME_KEY) {
      apply(ev.newValue === "dark" || ev.newValue === "light" ? ev.newValue : null);
    }
  });

  // Update button label if OS preference flips while following system default
  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", () => {
      if (!readStored()) apply(null);
    });
  }
}

/**
 * Render one semantic site navigation tree that displays inline when wide and
 * collapses into a native popover menu on narrow viewports.
 */
export function initResponsiveSiteNav(navEl, items) {
  if (!navEl || !Array.isArray(items)) return;
  const header = navEl.closest(".topbar");
  const menuId = "fe-site-nav-menu";

  // Hydrate SSR navigation markup in place when present to avoid first-paint CLS;
  // fall back to constructing the tree dynamically if the container is empty.
  let menuBtn = navEl.querySelector(".site-nav-menu-btn");
  let list = navEl.querySelector(`#${menuId}`);

  if (!menuBtn || !list) {
    navEl.textContent = "";

    const activeItem = items.find((it) => it.active) || items[0];
    menuBtn = document.createElement("button");
    menuBtn.type = "button";
    menuBtn.className = "site-nav-menu-btn";
    menuBtn.setAttribute("aria-controls", menuId);
    menuBtn.setAttribute("aria-expanded", "false");
    if (POPOVER_SUPPORTED) {
      menuBtn.setAttribute("popovertarget", menuId);
      menuBtn.setAttribute("popovertargetaction", "toggle");
    }
    menuBtn.textContent = `${activeItem ? activeItem.label : "Menu"} ▾`;

    list = document.createElement("ul");
    list.id = menuId;
    list.className = "site-nav-list";

    for (const item of items) {
      if (item.enabled === false) continue;
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.className = "site-nav-link";
      a.href = item.href;
      a.textContent = item.label;
      if (item.active) a.setAttribute("aria-current", "page");
      li.append(a);
      list.append(li);
    }

    navEl.append(menuBtn, list);
  } else if (!POPOVER_SUPPORTED) {
    menuBtn.removeAttribute("popovertarget");
    menuBtn.removeAttribute("popovertargetaction");
  }

  // Manual toggle fallback if native Popover API is unavailable
  if (!POPOVER_SUPPORTED) {
    menuBtn.addEventListener("click", () => {
      const open = list.classList.toggle("is-open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
    document.addEventListener("click", (ev) => {
      if (list.classList.contains("is-open") && !navEl.contains(ev.target)) {
        list.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  } else {
    list.addEventListener("toggle", (ev) => {
      menuBtn.setAttribute("aria-expanded", String(ev.newState === "open"));
    });
  }

  let lastWide = null;
  const syncLayout = () => {
    if (!header) return;
    const wide = (header.clientWidth || window.innerWidth) >= 640;
    if (wide === lastWide) return;
    lastWide = wide;
    const wasOpen = POPOVER_SUPPORTED
      ? list.hasAttribute("popover") && list.matches(":popover-open")
      : list.classList.contains("is-open");

    header.classList.add("is-measuring");
    if (wide) {
      header.classList.add("is-wide");
      header.classList.remove("is-narrow");
      list.removeAttribute("popover");
      list.classList.remove("is-open");
      menuBtn.setAttribute("aria-expanded", "false");
    } else {
      header.classList.remove("is-wide");
      header.classList.add("is-narrow");
      if (POPOVER_SUPPORTED) {
        if (!list.hasAttribute("popover")) list.setAttribute("popover", "auto");
        if (wasOpen) {
          try { list.showPopover(); } catch (_) {}
        }
      }
    }
    requestAnimationFrame(() => header.classList.remove("is-measuring"));
  };

  let roRaf = 0;
  const scheduleSync = () => {
    if (roRaf) return;
    roRaf = requestAnimationFrame(() => {
      roRaf = 0;
      syncLayout();
    });
  };

  syncLayout();
  if (typeof ResizeObserver === "function" && header) {
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(header);
  } else {
    window.addEventListener("resize", scheduleSync);
  }
}

/**
 * Format save overview metadata identically across Map, Flow Builder, and Tech Tree.
 */
export function formatSaveMeta({ saveFilename = "", version = "", playtimeHours = null } = {}) {
  const shortSave = String(saveFilename || "").replace(/\.zip$/i, "");
  const ver = version ? (String(version).startsWith("v") ? String(version) : `v${version}`) : "";
  const hrs = typeof playtimeHours === "number" && Number.isFinite(playtimeHours) && playtimeHours > 0
    ? `${playtimeHours.toFixed(1)}h`
    : "";
  return [shortSave, ver, hrs].filter(Boolean).join(" · ");
}

/**
 * Initialize the shared Factorio Explorer shell on any surface.
 */
export function initAppShell(config = {}) {
  const siteNavEl = document.getElementById("site-nav");
  const themeToggleEl = document.getElementById("theme-toggle");
  const saveMetaEl = document.getElementById("save-meta");

  initResponsiveSiteNav(siteNavEl, config.siteNav || []);
  initThemeSync(themeToggleEl);

  const routes = { ...DEFAULT_ROUTES, ...(config.routes || {}) };

  return {
    routes,
    setSaveMeta(metaObj) {
      if (saveMetaEl) {
        saveMetaEl.textContent = formatSaveMeta(metaObj) || "Loaded";
      }
    },
  };
}

// --- Canonical Cross-Surface Deep-Link Builders ---

/**
 * Build a Factory Map URL (`/?...`) to locate a recipe, item/fluid, building, search term, or coordinate.
 */
export function buildMapUrl(routes, opts = {}) {
  const base = (routes && routes.map) || DEFAULT_ROUTES.map;
  const p = new URLSearchParams();
  if (opts.recipe) p.set("recipe", opts.recipe);
  if (opts.item) p.set("item", opts.item);
  if (opts.entity) p.set("entity", opts.entity);
  if (opts.search) p.set("search", opts.search);
  if (opts.s != null) p.set("s", String(opts.s));
  if (opts.x != null && opts.y != null) {
    p.set("x", String(opts.x));
    p.set("y", String(opts.y));
    if (opts.z != null) p.set("z", String(opts.z));
  }
  if (opts.u != null) p.set("u", String(opts.u));
  const qs = p.toString();
  return qs ? `${base}?${qs}` : base;
}

/**
 * Build a Flow Builder URL (`/recipes/#...`) pre-populated with input/output/rate/what-if techs.
 */
export function buildRecipesUrl(routes, opts = {}) {
  const base = (routes && routes.recipes) || DEFAULT_ROUTES.recipes;
  const p = new URLSearchParams();
  if (opts.mode === "target") {
    p.set("mode", "target");
    if (opts.targetKey) p.set("out", opts.targetKey);
    if (opts.rate != null) p.set("rate", String(opts.rate));
  } else {
    if (opts.inputKey) p.set("in", opts.inputKey);
    if (opts.targetKey) p.set("out", opts.targetKey);
    if (opts.rate != null && opts.inputKey) p.set("rate", String(opts.rate));
  }
  if (Array.isArray(opts.techs) && opts.techs.length > 0) {
    p.set("techs", opts.techs.join(","));
  } else if (typeof opts.techs === "string" && opts.techs) {
    p.set("techs", opts.techs);
  }
  const hash = p.toString();
  return hash ? `${base}#${hash}` : base;
}

/**
 * Build a Tech Tree URL (`/tech/#...`) targeting a specific technology and optional chain view.
 */
export function buildTechUrl(routes, opts = {}) {
  const base = (routes && routes.tech) || DEFAULT_ROUTES.tech;
  const p = new URLSearchParams();
  if (opts.tech) p.set("tech", opts.tech);
  if (opts.mode === "chain") {
    p.set("mode", "chain");
    if (opts.target || opts.tech) p.set("target", opts.target || opts.tech);
  }
  if (opts.includeResearched) p.set("inc", "1");
  const hash = p.toString();
  return hash ? `${base}#${hash}` : base;
}

/**
 * Build a Factoriopedia URL (`/pedia/#...`) targeting a specific entry, search query, or item group.
 */
export function buildPediaUrl(routes, opts = {}) {
  const base = (routes && routes.pedia) || DEFAULT_ROUTES.pedia;
  const p = new URLSearchParams();
  let type = opts.type || "";
  let name = opts.name || "";
  if (!type && name && (name.startsWith("item:") || name.startsWith("fluid:"))) {
    const idx = name.indexOf(":");
    type = name.slice(0, idx);
    name = name.slice(idx + 1);
  }
  if (type) p.set("type", type);
  if (name) p.set("name", name);
  if (opts.recipe) p.set("recipe", opts.recipe);
  if (opts.resource) p.set("resource", opts.resource);
  if (opts.section) p.set("section", opts.section);
  if (opts.q) p.set("q", opts.q);
  if (opts.group) p.set("group", opts.group);
  const hash = p.toString();
  return hash ? `${base}#${hash}` : base;
}
