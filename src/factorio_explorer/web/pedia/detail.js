/**
 * Factoriopedia Unified Detail Pane Renderer.
 * Renders unified Factorio 2.0-style pages combining Items/Fluids, Placed Machine Specs
 * & Fuels, Folded Resource Deposits & Drill Tables, and Tiered Self-Contained Recipe Cards
 * (Primary, Other/Byproduct, Unbarreling, Disposal) with lazy expandable sortable tables,
 * plus dedicated Process pages for true multi-output recipes and orphan fallbacks.
 */

import { buildMapUrl, buildPediaUrl, buildRecipesUrl, buildTechUrl } from "../shared/shell.js";

let domIdSeq = 0;
function uniqueId(prefix, slug = "") {
  domIdSeq += 1;
  const clean = String(slug || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return clean ? `${prefix}-${clean}-${domIdSeq}` : `${prefix}-${domIdSeq}`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = String(v);
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function fmtNum(n, maxDecimals = 2) {
  if (n == null || !Number.isFinite(n)) return "—";
  if (Math.abs(n - Math.round(n)) < 1e-4) return Math.round(n).toLocaleString();
  return Number(n.toFixed(maxDecimals)).toLocaleString(undefined, { maximumFractionDigits: maxDecimals });
}

function fmtTime(sec) {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "—";
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = sec - mins * 60;
    return rem > 0.05 ? `${mins}m ${fmtNum(rem, 1)}s` : `${mins}m`;
  }
  if (sec >= 10) return `${fmtNum(sec, 1)}s`;
  if (sec >= 1) return `${fmtNum(sec, 2)}s`;
  return `${fmtNum(sec, 3)}s`;
}

function fmtPower(watts) {
  if (watts == null || !Number.isFinite(watts) || watts <= 0) return "0 W";
  if (watts >= 1e9) return `${fmtNum(watts / 1e9, 2)} GW`;
  if (watts >= 1e6) return `${fmtNum(watts / 1e6, 2)} MW`;
  if (watts >= 1e3) return `${fmtNum(watts / 1e3, 1)} kW`;
  return `${fmtNum(watts, 0)} W`;
}

function fmtEnergy(joules) {
  if (joules == null || !Number.isFinite(joules) || joules <= 0) return "0 J";
  if (joules >= 1e9) return `${fmtNum(joules / 1e9, 2)} GJ`;
  if (joules >= 1e6) return `${fmtNum(joules / 1e6, 2)} MJ`;
  if (joules >= 1e3) return `${fmtNum(joules / 1e3, 1)} kJ`;
  return `${fmtNum(joules, 0)} J`;
}

function fmtWeight(w) {
  if (w == null || !Number.isFinite(w)) return "—";
  if (w >= 1000) return `${fmtNum(w / 1000, 2)} kg`;
  return `${fmtNum(w, 0)} g`;
}

function fmtRatePerSec(rate) {
  if (rate == null || !Number.isFinite(rate)) return "—";
  if (rate <= 0) return "0/s";
  if (rate >= 100) return `${fmtNum(rate, 1)}/s`;
  if (rate >= 1) return `${fmtNum(rate, 2)}/s`;
  if (rate >= 0.01) return `${fmtNum(rate, 3)}/s`;
  if (rate >= 0.0001) return `${Number(rate.toPrecision(2))}/s`;
  return `${rate.toExponential(1)}/s`;
}

function fmtRatePerMin(ratePerSec) {
  if (ratePerSec == null || !Number.isFinite(ratePerSec) || ratePerSec <= 0) return "0/min";
  const perMin = ratePerSec * 60;
  if (perMin >= 100) return `${fmtNum(perMin, 1)}/min`;
  if (perMin >= 1) return `${fmtNum(perMin, 2)}/min`;
  if (perMin >= 0.01) return `${fmtNum(perMin, 3)}/min`;
  return `${Number(perMin.toPrecision(2))}/min`;
}

function fmtRateTitle(ratePerSec, unitLabel = "") {
  if (ratePerSec == null || !Number.isFinite(ratePerSec)) return "";
  if (ratePerSec <= 0) return unitLabel ? `0/s ${unitLabel}` : "0/s";
  const suffix = unitLabel ? ` ${unitLabel}` : "";
  return `${fmtRatePerSec(ratePerSec)}${suffix} (${fmtRatePerMin(ratePerSec)}, 1 every ${fmtTime(1 / ratePerSec)})`;
}

const TABLE_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const SUPPORTS_INVOKER_COMMANDS =
  typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;

function statusSortKey(status) {
  if (status === "unlocked") return "0";
  if (status === "raw") return "1";
  return "2";
}

function makeSortableTable({
  tableId,
  captionText,
  labelledById,
  columns,
  bodyRows,
  initialSortCol = null,
  initialSortDir = "ascending",
  onAnnounce = null,
}) {
  const theadRow = el("tr");
  columns.forEach((col, idx) => {
    const sortable = col.sortable !== false;
    const thProps = {
      scope: "col",
      className: col.align === "num" ? "num" : null,
      dataset: { type: col.type || "text" },
    };
    if (sortable && idx === initialSortCol) {
      thProps["aria-sort"] = initialSortDir;
    }
    if (sortable) {
      const btn = el(
        "button",
        {
          type: "button",
          className: `sort-btn${col.align === "num" ? " is-num" : ""}`,
          commandfor: tableId,
          command: "--sort",
          "aria-description": "Sortable",
        },
        el("span", { className: "sort-btn-label", textContent: col.label }),
        el("span", { className: "sort-indicator", "aria-hidden": "true" }),
      );
      theadRow.append(el("th", thProps, btn));
    } else {
      theadRow.append(el("th", thProps, col.label));
    }
  });

  const tbody = el("tbody", {}, bodyRows);
  const table = el(
    "table",
    { id: tableId, className: "pedia-table is-sortable" },
    el("caption", { className: "sr-only", textContent: captionText }),
    el("thead", {}, theadRow),
    tbody,
  );

  const reorderRows = (ordered) => {
    for (const row of ordered) {
      if (typeof tbody.moveBefore === "function") {
        tbody.moveBefore(row, null);
      } else {
        tbody.appendChild(row);
      }
    }
  };

  const sortBy = (button) => {
    const th = button.closest("th");
    if (!th) return;
    const direction = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
    for (const header of table.tHead.rows[0].cells) {
      header.removeAttribute("aria-sort");
    }
    th.setAttribute("aria-sort", direction);

    const colIdx = th.cellIndex;
    const colType = th.dataset.type || "text";
    const factor = direction === "ascending" ? 1 : -1;
    const rows = [...tbody.rows];
    const readVal = (row) => {
      const cell = row.cells[colIdx];
      return cell ? (cell.dataset.value ?? cell.textContent.trim()) : "";
    };
    rows.sort((a, b) => {
      const va = readVal(a);
      const vb = readVal(b);
      if (colType === "number") {
        const na = Number(va);
        const nb = Number(vb);
        const aBad = !Number.isFinite(na);
        const bBad = !Number.isFinite(nb);
        if (aBad && bBad) return 0;
        if (aBad) return 1;
        if (bBad) return -1;
        return factor * (na - nb);
      }
      return factor * TABLE_COLLATOR.compare(va, vb);
    });

    if (typeof table.startViewTransition === "function" && rows.length <= 40) {
      table.startViewTransition(() => reorderRows(rows));
    } else {
      reorderRows(rows);
    }

    const label = button.querySelector(".sort-btn-label")?.textContent || button.textContent.trim();
    if (typeof onAnnounce === "function") {
      onAnnounce(`Sorted by ${label}, ${direction}, ${rows.length} rows`);
    }
  };

  table.addEventListener("command", (ev) => {
    if (ev.command === "--sort" && ev.source) {
      sortBy(ev.source);
    }
  });

  if (!SUPPORTS_INVOKER_COMMANDS) {
    for (const btn of table.tHead.querySelectorAll('button[command="--sort"]')) {
      btn.addEventListener("click", () => sortBy(btn));
    }
  }

  return el(
    "div",
    {
      className: "table-wrapper",
      tabindex: 0,
      role: "region",
      "aria-labelledby": labelledById || null,
      "aria-label": labelledById ? null : captionText,
    },
    table,
  );
}

function fmtPct(v, signed = true) {
  if (v == null || !Number.isFinite(v)) return "0%";
  const pct = Number((v * 100).toFixed(1));
  if (signed && pct > 0) return `+${pct}%`;
  return `${pct}%`;
}

function fmtTempRange(obj) {
  if (!obj) return "";
  if (obj.t != null) return `${fmtNum(obj.t, 1)}°C`;
  if (obj.tmin != null && obj.tmax != null) return `${fmtNum(obj.tmin, 0)}–${fmtNum(obj.tmax, 0)}°C`;
  if (obj.tmin != null) return `≥ ${fmtNum(obj.tmin, 0)}°C`;
  if (obj.tmax != null) return `≤ ${fmtNum(obj.tmax, 0)}°C`;
  return "";
}

function fmtProductQty(prod) {
  let qty = "";
  if (prod.a != null) {
    qty = `${fmtNum(prod.a, 2)}×`;
  } else if (prod.amin != null && prod.amax != null) {
    qty = `${fmtNum(prod.amin, 1)}–${fmtNum(prod.amax, 1)}×`;
  } else if (prod.amin != null) {
    qty = `${fmtNum(prod.amin, 1)}+×`;
  } else {
    qty = `${fmtNum(prod.e, 2)}×`;
  }
  const prob = prod.p != null && prod.p < 0.9999 ? `${fmtNum(prod.p * 100, 1)}%` : "";
  return { qty, prob };
}

function makeIcon(iconsBase, iconRel, size = 24, className = "pedia-icon") {
  if (!iconRel) {
    return el("span", {
      className: `${className} pedia-icon-fallback`,
      "aria-hidden": "true",
      style: `inline-size:${size}px;block-size:${size}px`,
      textContent: "?",
    });
  }
  const img = el("img", {
    className,
    src: `${iconsBase}${iconRel}`,
    alt: "",
    width: size,
    height: size,
    loading: size >= 48 ? "eager" : "lazy",
  });
  img.addEventListener("error", () => {
    img.hidden = true;
  });
  return img;
}

function makeStatusBadge(status, labelOverride = null) {
  if (status === "unlocked") {
    return el("span", { className: "status-pill is-unlocked", textContent: labelOverride || "✓ Unlocked" });
  }
  if (status === "raw") {
    return el("span", { className: "status-pill is-raw", textContent: labelOverride || "⛏ Raw Resource" });
  }
  return el("span", { className: "status-pill is-locked", textContent: labelOverride || "🔒 Locked" });
}

function buildCanonicalHref(catalog, routes, type, name, navFocus = null) {
  const resolved = typeof catalog.resolveTarget === "function"
    ? catalog.resolveTarget(type, name, navFocus || {})
    : null;
  if (resolved && resolved.entry) {
    return buildPediaUrl(routes, {
      type: resolved.entry.type,
      name: resolved.entry.name,
      recipe: resolved.focusRecipe || undefined,
      resource: resolved.focusResource || undefined,
      section: resolved.focusSection || undefined,
    });
  }
  return buildPediaUrl(routes, {
    type,
    name,
    recipe: navFocus?.focusRecipe || undefined,
    resource: navFocus?.focusResource || undefined,
    section: navFocus?.focusSection || undefined,
  });
}

function makeEntryLink(catalog, routes, type, name, onNavigate, contentNodes, extraProps = {}, navFocus = null) {
  const href = buildCanonicalHref(catalog, routes, type, name, navFocus);
  return el(
    "a",
    {
      href,
      ...extraProps,
      onClick: (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
        ev.preventDefault();
        onNavigate(type, name, navFocus || undefined);
      },
    },
    contentNodes,
  );
}

function makeItemChip(catalog, routes, kind, name, opts = {}, onNavigate) {
  const key = `${kind}:${name}`;
  const it = catalog.items[key];
  const label = it?.l || catalog.prettySlug(name);
  const icon = it?.i || null;
  const qtyText = opts.qtyText || "";
  const probText = opts.probText || "";
  const tempText = opts.tempText || "";
  const highlight = Boolean(opts.highlight);

  const titleParts = [label];
  if (qtyText) titleParts.push(qtyText);
  if (probText) titleParts.push(`(${probText} chance)`);
  if (tempText) titleParts.push(tempText);
  titleParts.push(`[${name}]`);

  return makeEntryLink(
    catalog,
    routes,
    kind,
    name,
    onNavigate,
    [
      makeIcon(catalog.iconsBase, icon, 20, "chip-icon"),
      qtyText ? el("span", { className: "chip-qty mono", textContent: qtyText }) : null,
      el("span", { className: "chip-label", textContent: label }),
      probText ? el("span", { className: "chip-prob mono", textContent: probText }) : null,
      tempText ? el("span", { className: "chip-temp mono", textContent: tempText }) : null,
    ],
    {
      className: `item-chip${highlight ? " is-highlight" : ""}${kind === "fluid" ? " is-fluid" : ""}`,
      title: titleParts.join(" "),
    },
  );
}

function makeTechCard(catalog, routes, techName) {
  const t = catalog.technologies[techName];
  if (!t) {
    return el("span", { className: "tech-unlock-card is-locked", textContent: techName });
  }
  const researched = catalog.researchedTechs.has(techName);
  const href = buildTechUrl(routes, { tech: techName, mode: "chain" });

  const costEl = el("span", { className: "tech-card-cost" });
  if (t.tr) {
    costEl.append(el("span", { className: "mini-badge", textContent: "Trigger" }));
  } else {
    if (t.uc != null) {
      costEl.append(el("span", { className: "mono", textContent: `${fmtNum(t.uc, 0)}×` }));
    } else if (t.ucf) {
      costEl.append(el("span", { className: "mono", textContent: t.ucf }));
    }
    for (const [packName] of (t.ing || []).slice(0, 6)) {
      const pItem = catalog.items[`item:${packName}`];
      costEl.append(makeIcon(catalog.iconsBase, pItem?.i, 16, "pack-mini-icon"));
    }
  }

  return el(
    "a",
    {
      className: `tech-unlock-card${researched ? " is-researched" : " is-locked"}`,
      href,
      title: `View ${t.l} research chain in Tech Tree`,
    },
    makeIcon(catalog.iconsBase, t.i, 24, "tech-card-icon"),
    el(
      "span",
      { className: "tech-card-text" },
      el("span", { className: "tech-card-name", textContent: t.l }),
      costEl,
    ),
    el("span", {
      className: `status-pill compact ${researched ? "is-unlocked" : "is-locked"}`,
      textContent: researched ? "✓ Researched" : "🔒 Locked",
    }),
  );
}

function makePropCard(label, valueNode) {
  return el(
    "div",
    { className: "prop-card" },
    el("span", { className: "prop-label", textContent: label }),
    el("div", { className: "prop-value" }, valueNode),
  );
}

function fmtSurfaceConditions(catalog, sc) {
  if (!Array.isArray(sc) || sc.length === 0) return "";
  return sc
    .map((c) => {
      const pName = catalog.prettySlug(c.property || "surface");
      if (c.min != null && c.max != null) return `${pName}: ${c.min}–${c.max}`;
      if (c.min != null) return `${pName} ≥ ${c.min}`;
      if (c.max != null) return `${pName} ≤ ${c.max}`;
      return pName;
    })
    .join("; ");
}

/**
 * Build a sortable "Where It Can Be Built" machine comparison table for a recipe.
 */
function makeRecipeMachineTable(catalog, routes, recipeName, { showHiddenVoid = false, labelledById = null, onNavigate, onAnnounce }) {
  const rec = catalog.recipes[recipeName];
  if (!rec) return null;
  const allMachs = catalog.machinesByRecipe.get(recipeName) || [];
  const visMachs = allMachs.filter((mn) => showHiddenVoid || !catalog.machines[mn]?.h);
  const handCraftable = !rec.hpc && (rec.cats || [rec.pc]).includes("crafting");

  if (visMachs.length === 0) {
    return el("p", {
      className: "muted",
      textContent: handCraftable ? "Hand-crafted only." : "No matching crafting machines found.",
    });
  }

  const prodBonus = catalog.recipeProdBonuses.get(recipeName) || 0;
  const primaryOut =
    (rec.mpr && (rec.out || []).find((p) => p.n === rec.mpr)) || (rec.out || [])[0] || null;
  const outLabel = primaryOut
    ? `${catalog.items[`${primaryOut.k}:${primaryOut.n}`]?.l || primaryOut.n} / s`
    : "Crafts / s";

  const cols = [
    { label: "Machine", type: "text" },
    { label: "Status", type: "text" },
    { label: "Speed", type: "number", align: "num" },
    { label: "Eff. Time", type: "number", align: "num" },
    { label: outLabel, type: "number", align: "num" },
    { label: "Power / Source", type: "number", align: "num" },
    { label: "Modules", type: "number", align: "num" },
    { label: "Base Prod", type: "number", align: "num" },
  ];

  const rows = visMachs.map((mName) => {
    const m = catalog.machines[mName];
    const unlocked = catalog.unlockedMachines.has(mName);
    const speed = m.sp || 1;
    const effTime = rec.t / speed;
    const craftsPerSec = speed / (rec.t || 0.5);
    const prodMult = 1 + (rec.ap ? m.bp + prodBonus : prodBonus);
    const outPerSec = primaryOut
      ? craftsPerSec * (primaryOut.e + (rec.ap ? Math.max(0, primaryOut.e - (primaryOut.ibp || 0)) * (prodMult - 1) : 0))
      : craftsPerSec;
    const pwrStr =
      m.eu > 0 ? `${fmtPower(m.eu)} ${m.es || ""}`.trim() : catalog.prettySlug(m.es || "none");

    return el(
      "tr",
      { className: unlocked ? "is-unlocked-row" : "is-locked-row" },
      el(
        "th",
        { scope: "row", dataset: { value: m.l } },
        makeEntryLink(
          catalog,
          routes,
          "machine",
          mName,
          onNavigate,
          [makeIcon(catalog.iconsBase, m.i, 22, "chip-icon"), el("span", { textContent: m.l })],
          { className: "table-entity-link" },
        ),
      ),
      el("td", { dataset: { label: "Status", value: unlocked ? "0" : "1" } }, makeStatusBadge(unlocked ? "unlocked" : "locked")),
      el("td", { className: "mono num", dataset: { label: "Speed", value: String(speed) }, textContent: `${fmtNum(speed, 2)}×` }),
      el("td", { className: "mono num", dataset: { label: "Craft Time", value: String(effTime) }, textContent: fmtTime(effTime) }),
      el("td", { className: "mono num", dataset: { label: outLabel, value: String(outPerSec) }, textContent: `${fmtNum(outPerSec, 2)}/s` }),
      el("td", { className: "mono num", dataset: { label: "Power", value: String(m.eu || 0) }, textContent: pwrStr }),
      el("td", { className: "mono num", dataset: { label: "Modules", value: String(m.ms || 0) }, textContent: String(m.ms || 0) }),
      el("td", { className: "mono num", dataset: { label: "Base Prod", value: String(m.bp || 0) }, textContent: m.bp > 0 ? fmtPct(m.bp) : "—" }),
    );
  });

  return makeSortableTable({
    tableId: uniqueId("pedia-rcp-machs", recipeName),
    captionText: `Compatible machines for ${rec.l}`,
    labelledById,
    columns: cols,
    bodyRows: rows,
    onAnnounce,
  });
}

/**
 * Build a sortable Compatible Mining Drills / Extractors table for a resource deposit.
 */
function makeResourceDrillsTable(catalog, routes, resName, { showHiddenVoid = false, labelledById = null, onNavigate, onAnnounce }) {
  const res = catalog.resources[resName];
  if (!res) return null;
  const drills = (catalog.drillsByResource.get(resName) || []).filter(
    (dn) => showHiddenVoid || !catalog.machines[dn]?.h,
  );
  if (drills.length === 0) {
    return el("p", { className: "muted", textContent: "No compatible mining drills found for this resource category." });
  }

  const primaryYield = (res.out || [])[0] || null;
  const yieldPerOp = primaryYield ? primaryYield.e : 1;

  const cols = [
    { label: "Drill / Extractor", type: "text" },
    { label: "Status", type: "text" },
    { label: "Mining Speed", type: "number", align: "num" },
    { label: "Yield / sec", type: "number", align: "num" },
    { label: "Power / Source", type: "number", align: "num" },
    { label: "Modules", type: "number", align: "num" },
  ];

  const rows = drills.map((dName) => {
    const m = catalog.machines[dName];
    const unlocked = catalog.unlockedMachines.has(dName);
    const mSpeed = m.msp || m.sp || 1;
    const opsPerSec = mSpeed / (res.mt || 1);
    const itemsPerSec = opsPerSec * yieldPerOp;
    const pwrStr = m.eu > 0 ? `${fmtPower(m.eu)} ${m.es || ""}`.trim() : catalog.prettySlug(m.es || "none");

    return el(
      "tr",
      { className: unlocked ? "is-unlocked-row" : "is-locked-row" },
      el(
        "th",
        { scope: "row", dataset: { value: m.l } },
        makeEntryLink(
          catalog,
          routes,
          "machine",
          dName,
          onNavigate,
          [makeIcon(catalog.iconsBase, m.i, 22, "chip-icon"), el("span", { textContent: m.l })],
          { className: "table-entity-link" },
        ),
      ),
      el("td", { dataset: { label: "Status", value: unlocked ? "0" : "1" } }, makeStatusBadge(unlocked ? "unlocked" : "locked")),
      el("td", { className: "mono num", dataset: { label: "Mining Speed", value: String(mSpeed) }, textContent: `${fmtNum(mSpeed, 2)}/s` }),
      el("td", { className: "mono num", dataset: { label: "Yield Rate", value: String(itemsPerSec) }, textContent: `${fmtNum(itemsPerSec, 2)}/s` }),
      el("td", { className: "mono num", dataset: { label: "Power", value: String(m.eu || 0) }, textContent: pwrStr }),
      el("td", { className: "mono num", dataset: { label: "Modules", value: String(m.ms || 0) }, textContent: String(m.ms || 0) }),
    );
  });

  return makeSortableTable({
    tableId: uniqueId("pedia-res-drills", resName),
    captionText: `Mining drills compatible with ${res.l}`,
    labelledById,
    columns: cols,
    bodyRows: rows,
    onAnnounce,
  });
}

/**
 * Self-contained Factoriopedia Recipe Card with inline lazy-expanded Machine Comparison & Details.
 */
function makeRecipeCard(catalog, routes, recipeName, opts, onNavigate, onAnnounce) {
  const rec = catalog.recipes[recipeName];
  if (!rec) return null;
  const enabled = catalog.enabledRecipes.has(recipeName);
  const prodBonus = catalog.recipeProdBonuses.get(recipeName) || 0;
  const highlightKey = opts.highlightKey || null;
  const showHiddenVoid = Boolean(opts.showHiddenVoid);
  const isDeferred = Boolean(opts.deferred);
  const isOwnPage = Boolean(opts.isOwnPage);
  const isFocused = Boolean(opts.isFocused);
  const isStandalone = catalog.standaloneProcesses?.has(recipeName) || false;
  const handCraftable = !rec.hpc && (rec.cats || [rec.pc]).includes("crafting");

  let flowTargetKey = null;
  if (rec.mpr) {
    const mp = (rec.out || []).find((p) => p.n === rec.mpr);
    if (mp) flowTargetKey = `${mp.k}:${mp.n}`;
  }
  if (!flowTargetKey && rec.out && rec.out.length > 0) {
    flowTargetKey = `${rec.out[0].k}:${rec.out[0].n}`;
  }

  // On an item's own page, folded recipe titles are static headings; standalone processes & Used In link cleanly
  const shouldLinkTitle = !isOwnPage || isStandalone;
  const headLeft = shouldLinkTitle
    ? makeEntryLink(
        catalog,
        routes,
        "recipe",
        recipeName,
        onNavigate,
        [
          makeIcon(catalog.iconsBase, rec.i, 24, "recipe-card-icon"),
          el("span", { className: "recipe-card-title", textContent: rec.l }),
        ],
        {
          className: "recipe-card-title-link",
          title: isStandalone ? `${rec.l} — view standalone Process (${recipeName})` : `${rec.l} (${recipeName})`,
        },
      )
    : el(
        "div",
        { className: "recipe-card-title-static", title: `recipe:${recipeName}` },
        makeIcon(catalog.iconsBase, rec.i, 24, "recipe-card-icon"),
        el("span", { className: "recipe-card-title", textContent: rec.l }),
      );

  const badges = el(
    "div",
    { className: "recipe-card-badges" },
    makeStatusBadge(enabled ? "unlocked" : "locked", enabled ? "✓ Enabled" : "🔒 Locked"),
    isStandalone ? el("span", { className: "meta-badge is-process", textContent: "Process" }) : null,
    rec.v ? el("span", { className: "meta-badge is-void", textContent: `Void (${rec.vt || "void"})` }) : null,
    rec.h ? el("span", { className: "meta-badge is-muted", textContent: "Hidden" }) : null,
    prodBonus > 0
      ? el("span", { className: "meta-badge is-prod", textContent: `+${Math.round(prodBonus * 100)}% prod` })
      : rec.ap
        ? el("span", { className: "meta-badge is-prod", textContent: "Prod ✓" })
        : null,
    rec.mp != null ? el("span", { className: "meta-badge mono", textContent: `Max Prod ${fmtPct(rec.mp)}` }) : null,
    rec.aq === 0 ? el("span", { className: "meta-badge", textContent: "No Quality" }) : null,
    rec.hpc ? el("span", { className: "meta-badge", textContent: "Machine Only" }) : null,
    handCraftable ? el("span", { className: "meta-badge", textContent: "Hand-Craftable" }) : null,
    el("a", {
      className: "mini-flow-link",
      href: buildMapUrl(routes, { recipe: recipeName }),
      title: `Locate machines crafting ${rec.l} on Factory Map`,
      textContent: "Map →",
    }),
    flowTargetKey && !rec.v
      ? el("a", {
          className: "mini-flow-link",
          href: buildRecipesUrl(routes, { mode: "target", targetKey: flowTargetKey }),
          title: `Build Flow for ${rec.l} in Flow Builder`,
          textContent: "Flow →",
        })
      : null,
  );

  // Visual equation: [Ingredients] -> ⏱ time -> [Products]
  const ingGroup = el("div", { className: "eq-side eq-in" });
  if ((rec.in || []).length === 0) {
    ingGroup.append(el("span", { className: "muted eq-empty", textContent: "Free" }));
  } else {
    for (const ing of rec.in) {
      ingGroup.append(
        makeItemChip(
          catalog,
          routes,
          ing.k,
          ing.n,
          {
            qtyText: `${fmtNum(ing.a, 2)}×`,
            tempText: fmtTempRange(ing),
            highlight: highlightKey === `${ing.k}:${ing.n}`,
          },
          onNavigate,
        ),
      );
    }
  }

  const arrowBox = el(
    "div",
    { className: "eq-arrow", title: `Base crafting time: ${rec.t}s` },
    el("span", { className: "eq-time mono", textContent: `⏱ ${fmtTime(rec.t)}` }),
    el("span", { className: "eq-arrow-glyph", "aria-hidden": "true", textContent: "→" }),
  );

  const outGroup = el("div", { className: "eq-side eq-out" });
  if ((rec.out || []).length === 0) {
    outGroup.append(el("span", { className: "muted eq-empty", textContent: "Voided (no output)" }));
  } else {
    for (const prod of rec.out) {
      const { qty, prob } = fmtProductQty(prod);
      outGroup.append(
        makeItemChip(
          catalog,
          routes,
          prod.k,
          prod.n,
          {
            qtyText: qty,
            probText: prob,
            tempText: fmtTempRange(prod),
            highlight: highlightKey === `${prod.k}:${prod.n}`,
          },
          onNavigate,
        ),
      );
    }
  }

  const eqRow = el("div", { className: "recipe-eq" }, ingGroup, arrowBox, outGroup);

  // Inline expandable Machine Comparison & Details disclosure (lazy-populated)
  const rawMachs = catalog.machinesByRecipe.get(recipeName) || [];
  const visMachs = rawMachs.filter((mn) => showHiddenVoid || !catalog.machines[mn]?.h);
  const detailsBody = el("div", { className: "pedia-details-body card-details-body" });
  const summaryText =
    visMachs.length > 0
      ? `Machine Comparison & Details (${visMachs.length} machine${visMachs.length === 1 ? "" : "s"})`
      : "Recipe Details";
  const detailsEl = el(
    "details",
    { className: "pedia-details card-details", open: isFocused },
    el("summary", { textContent: summaryText }),
    detailsBody,
  );

  let detailsBuilt = false;
  const ensureDetailsBuilt = () => {
    if (detailsBuilt) return;
    detailsBuilt = true;

    const metaGrid = el("div", { className: "recipe-detail-meta" });
    metaGrid.append(
      el("span", { className: "recipe-meta-item" }, el("span", { className: "strip-k", textContent: "Prototype:" }), el("span", { className: "mono", textContent: `recipe:${recipeName}` })),
      el("span", { className: "recipe-meta-item" }, el("span", { className: "strip-k", textContent: "Categories:" }), el("span", { className: "mono", textContent: (rec.cats || [rec.pc]).join(", ") })),
      el("span", { className: "recipe-meta-item" }, el("span", { className: "strip-k", textContent: "Productivity:" }), el("span", { textContent: rec.ap ? (rec.mp != null ? `Allowed (max ${fmtPct(rec.mp)})` : "Allowed") : "Not allowed" })),
    );
    const condStr = fmtSurfaceConditions(catalog, rec.sc);
    if (condStr) {
      metaGrid.append(
        el("span", { className: "recipe-meta-item" }, el("span", { className: "strip-k", textContent: "Surface:" }), el("span", { className: "mono", textContent: condStr })),
      );
    }
    const probNotes = (rec.out || [])
      .filter((p) => (p.p != null && p.p < 0.9999) || p.ibp > 0)
      .map((p) => {
        const lbl = catalog.items[`${p.k}:${p.n}`]?.l || p.n;
        const bits = [];
        if (p.p != null && p.p < 0.9999) bits.push(`avg ${fmtNum(p.e, 3)}`);
        if (p.ibp > 0) bits.push(`${fmtNum(p.ibp, 1)} ignored by prod`);
        return `${lbl} (${bits.join(", ")})`;
      });
    if (probNotes.length > 0) {
      metaGrid.append(
        el("span", { className: "recipe-meta-item" }, el("span", { className: "strip-k", textContent: "Output Notes:" }), el("span", { className: "mono", textContent: probNotes.join(" · ") })),
      );
    }
    detailsBody.append(metaGrid);

    const machTable = makeRecipeMachineTable(catalog, routes, recipeName, {
      showHiddenVoid,
      onNavigate,
      onAnnounce,
    });
    if (machTable) detailsBody.append(machTable);
  };

  if (isFocused) {
    ensureDetailsBuilt();
  }
  detailsEl.addEventListener("toggle", () => {
    if (detailsEl.open) ensureDetailsBuilt();
  });

  // Made In machines + unlock tech chips
  const footRow = el("div", { className: "recipe-card-foot" });
  if (visMachs.length > 0 || handCraftable) {
    const madeIn = el("div", { className: "made-in-strip" }, el("span", { className: "strip-k", textContent: "Made in:" }));
    if (handCraftable) {
      madeIn.append(
        el("span", {
          className: "machine-mini-chip is-hand",
          title: `Can be hand-crafted (${fmtTime(rec.t)})`,
          textContent: `Hand (${fmtTime(rec.t)})`,
        }),
      );
    }
    const maxInline = 6;
    for (const mName of visMachs.slice(0, maxInline)) {
      const m = catalog.machines[mName];
      const unlocked = catalog.unlockedMachines.has(mName);
      const effTime = rec.t / (m.sp || 1);
      madeIn.append(
        makeEntryLink(
          catalog,
          routes,
          "machine",
          mName,
          onNavigate,
          [
            makeIcon(catalog.iconsBase, m.i, 16, "chip-icon"),
            el("span", { textContent: m.l }),
            el("span", { className: "mono muted", textContent: fmtTime(effTime) }),
          ],
          {
            className: `machine-mini-chip${unlocked ? " is-unlocked" : " is-locked"}`,
            title: `${m.l} (${m.sp}× speed → ${fmtTime(effTime)} per craft, ${unlocked ? "Unlocked" : "Locked"})`,
          },
        ),
      );
    }
    if (visMachs.length > maxInline) {
      madeIn.append(
        el("button", {
          type: "button",
          className: "machine-mini-chip is-more",
          textContent: `+${visMachs.length - maxInline} more`,
          title: `Expand comparison table for all ${visMachs.length} machines`,
          onClick: () => {
            detailsEl.open = !detailsEl.open;
            if (detailsEl.open) ensureDetailsBuilt();
          },
        }),
      );
    }
    footRow.append(madeIn);
  }

  if ((rec.ut || []).length > 0) {
    const techStrip = el("div", { className: "recipe-tech-strip" }, el("span", { className: "strip-k", textContent: "Tech:" }));
    for (const tn of rec.ut) {
      const t = catalog.technologies[tn];
      const researched = catalog.researchedTechs.has(tn);
      techStrip.append(
        el(
          "a",
          {
            className: `tech-mini-chip${researched ? " is-researched" : " is-locked"}`,
            href: buildTechUrl(routes, { tech: tn, mode: "chain" }),
            title: `${t?.l || tn} (${researched ? "Researched" : "Locked"}) — open in Tech Tree`,
          },
          t?.i ? makeIcon(catalog.iconsBase, t.i, 15, "chip-icon") : null,
          el("span", { textContent: t?.l || tn }),
        ),
      );
    }
    footRow.append(techStrip);
  }

  return el(
    "article",
    {
      id: isOwnPage ? uniqueId("recipe-card", recipeName) : null,
      className: `recipe-card${enabled ? "" : " is-locked-card"}${isFocused ? " is-focused-card" : ""}${isDeferred && !isFocused ? " deferred-row" : ""}`,
      dataset: { recipeName },
    },
    el("div", { className: "recipe-card-head" }, headLeft, badges),
    rec.d ? el("p", { className: "recipe-card-desc", textContent: rec.d }) : null,
    eqRow,
    footRow.childElementCount > 0 ? footRow : null,
    detailsEl,
  );
}

/**
 * Reusable filterable & paginated recipe card list (used for Primary, Other/Byproduct, Unbarreling, Used In).
 */
function makeFilterableRecipeList({
  catalog,
  routes,
  recipeNames,
  itemKey,
  itemLabel,
  showHiddenVoid,
  onNavigate,
  onAnnounce,
  isOwnPage = false,
  focusRecipe = null,
  initialLimit = 12,
  filterThreshold = 6,
  placeholder = null,
  ariaLabel = null,
}) {
  const wrap = el("div", { className: "recipe-list-container" });
  const focusIdx = focusRecipe ? recipeNames.indexOf(focusRecipe) : -1;
  let showAll = recipeNames.length <= initialLimit || focusIdx >= initialLimit;
  let filterText = "";

  const filterInput =
    recipeNames.length >= filterThreshold
      ? el("input", {
          type: "search",
          className: "inline-filter-input",
          placeholder: placeholder || `Filter ${recipeNames.length} recipes…`,
          "aria-label": ariaLabel || `Filter recipes for ${itemLabel}`,
        })
      : null;
  const matchStatus = el("span", { className: "muted inline-filter-count" });
  const listWrap = el("div", { className: "recipe-card-list" });
  const moreWrap = el("div", { className: "show-more-wrap" });

  const renderList = () => {
    const q = filterText.trim().toLowerCase();
    const filtered = q
      ? recipeNames.filter((rn) => {
          const r = catalog.recipes[rn];
          if (!r) return false;
          if (r.l.toLowerCase().includes(q) || r.n.toLowerCase().includes(q) || (r.pc || "").toLowerCase().includes(q)) {
            return true;
          }
          for (const p of [...(r.in || []), ...(r.out || [])]) {
            const pIt = catalog.items[`${p.k}:${p.n}`];
            if (p.n.toLowerCase().includes(q) || (pIt?.l || "").toLowerCase().includes(q)) return true;
          }
          return false;
        })
      : recipeNames;

    listWrap.textContent = "";
    moreWrap.textContent = "";
    if (filterInput) {
      matchStatus.textContent = q ? `${filtered.length} of ${recipeNames.length} matching` : "";
    }

    if (!filtered.length) {
      listWrap.append(el("p", { className: "muted", textContent: "No recipes match your filter." }));
      return;
    }

    const slice = showAll || q ? filtered : filtered.slice(0, initialLimit);
    slice.forEach((rn, idx) => {
      listWrap.append(
        makeRecipeCard(
          catalog,
          routes,
          rn,
          {
            highlightKey: itemKey,
            showHiddenVoid,
            deferred: idx >= 12,
            isOwnPage,
            isFocused: focusRecipe === rn,
          },
          onNavigate,
          onAnnounce,
        ),
      );
    });

    if (!showAll && !q && filtered.length > initialLimit) {
      moreWrap.append(
        el("button", {
          type: "button",
          className: "ctrl-btn",
          textContent: `Show all ${filtered.length} recipes (+${filtered.length - initialLimit} more)`,
          onClick: () => {
            showAll = true;
            renderList();
          },
        }),
      );
    }
  };

  if (filterInput) {
    filterInput.addEventListener("input", () => {
      filterText = filterInput.value;
      renderList();
    });
    wrap.append(el("div", { className: "inline-filter-bar" }, filterInput, matchStatus));
  }
  wrap.append(listWrap, moreWrap);
  renderList();
  return wrap;
}

/**
 * Shared Machine Specifications, Accepted Fuels, and Mineable Resources sections.
 * Used inline on unified Machine Item pages and on orphan Machine fallback pages.
 */
function renderMachineCoreSections(
  container,
  mName,
  catalog,
  ctx,
  { includePlaceItemProp = false, focusSection = null } = {},
) {
  const { routes, showHiddenVoid, onNavigate, onAnnounce } = ctx;
  const m = catalog.machines[mName];
  if (!m) return;

  const props = [];
  if (m.w != null && m.ht != null) {
    const tw = Math.max(1, Math.ceil(m.w - 1e-6));
    const th = Math.max(1, Math.ceil(m.ht - 1e-6));
    props.push(
      makePropCard(
        "Dimensions",
        el("span", { className: "mono", title: `Collision box: ${m.w} × ${m.ht}`, textContent: `${tw} × ${th} tiles` }),
      ),
    );
  }
  if (m.et === "generator") {
    if (m.fupt != null && m.fupt > 0) {
      props.push(makePropCard("Max Fluid Usage", el("span", { className: "mono", textContent: `${fmtNum(m.fupt * 60, 2)} / s` })));
    }
    if (m.ef != null) {
      props.push(makePropCard("Effectivity", el("span", { className: "mono", textContent: `${Math.round(m.ef * 100)}%` })));
    }
    if (m.mt != null) {
      props.push(makePropCard("Max Temperature", el("span", { className: "mono", textContent: `${fmtNum(m.mt, 0)}°C` })));
    }
    if (m.mpo != null && m.mpo > 0) {
      props.push(makePropCard("Max Power Output", el("span", { className: "mono", textContent: fmtPower(m.mpo) })));
    }
    if (m.iff && catalog.items[`fluid:${m.iff}`]) {
      props.push(makePropCard("Input Fluid", makeItemChip(catalog, routes, "fluid", m.iff, {}, onNavigate)));
    }
  } else if (m.et === "boiler") {
    props.push(makePropCard("Energy Consumption", el("span", { className: "mono", textContent: fmtPower(m.eu) })));
    if (m.tt != null) {
      props.push(makePropCard("Target Temperature", el("span", { className: "mono", textContent: `${fmtNum(m.tt, 0)}°C` })));
    }
    if (m.iff && catalog.items[`fluid:${m.iff}`]) {
      props.push(makePropCard("Input Fluid", makeItemChip(catalog, routes, "fluid", m.iff, {}, onNavigate)));
    }
    if (m.off && catalog.items[`fluid:${m.off}`]) {
      props.push(makePropCard("Output Fluid", makeItemChip(catalog, routes, "fluid", m.off, {}, onNavigate)));
    }
    props.push(
      makePropCard(
        "Energy Source",
        el("span", {
          textContent:
            m.ef != null && Math.abs(m.ef - 1) > 1e-4
              ? `${catalog.prettySlug(m.es)} (${Math.round(m.ef * 100)}% eff.)`
              : catalog.prettySlug(m.es),
        }),
      ),
    );
  } else {
    const speedLabel = m.et === "mining-drill" ? "Mining Speed" : m.et === "offshore-pump" ? "Pumping Speed" : "Crafting Speed";
    const speedVal = m.et === "offshore-pump" ? `${fmtNum((m.psp || m.sp) * 60, 0)} / s` : `${fmtNum(m.sp, 2)}×`;
    props.push(makePropCard(speedLabel, el("span", { className: "mono", textContent: speedVal })));
    props.push(
      makePropCard(
        "Energy Consumption",
        el("span", {
          className: "mono",
          textContent: m.dr > 0 ? `${fmtPower(m.eu)} (drain ${fmtPower(m.dr)})` : fmtPower(m.eu),
        }),
      ),
    );
    props.push(
      makePropCard(
        "Energy Source",
        el("span", {
          textContent:
            m.ef != null && Math.abs(m.ef - 1) > 1e-4
              ? `${catalog.prettySlug(m.es)} (${Math.round(m.ef * 100)}% eff.)`
              : catalog.prettySlug(m.es),
        }),
      ),
    );
  }
  if (m.et !== "generator" && m.et !== "boiler") {
    props.push(makePropCard("Module Slots", el("span", { className: "mono", textContent: String(m.ms || 0) })));
  }
  if (Array.isArray(m.ae) && m.ae.length > 0) {
    props.push(makePropCard("Allowed Effects", el("span", { textContent: m.ae.map((e) => catalog.prettySlug(e)).join(", ") })));
  }
  if (m.bp > 0) {
    props.push(makePropCard("Base Productivity", el("span", { className: "mono", textContent: fmtPct(m.bp) })));
  }
  if (m.em != null) {
    props.push(makePropCard("Emissions / min", el("span", { className: "mono", textContent: fmtNum(m.em, 2) })));
  }
  if (includePlaceItemProp && m.pi && catalog.items[`item:${m.pi}`]) {
    props.push(makePropCard("Place Item", makeItemChip(catalog, routes, "item", m.pi, {}, onNavigate)));
  }
  if ((m.cats || []).length > 0) {
    props.push(
      makePropCard(
        m.et === "mining-drill" ? "Resource Categories" : "Crafting Categories",
        el("span", { className: "mono", textContent: m.cats.join(", ") }),
      ),
    );
  }

  container.append(
    el(
      "section",
      {
        id: "section-machine",
        className: `detail-section${focusSection === "machine" ? " is-focused-section" : ""}`,
      },
      el("h3", { textContent: "Machine Specifications" }),
      el("div", { className: "props-grid" }, props),
    ),
  );

  // Accepted Fuels & Machine Burn / Burnt-Result Rate Table
  if ((m.fc && m.fc.length > 0) || m.bf || m.fff) {
    const acceptedFuels = catalog.getAcceptedFuelsForMachine(mName, { showHiddenVoid });
    const fuelCaptionId = uniqueId("pedia-accepted-fuels-caption", mName);
    const fuelSec = el(
      "section",
      { className: "detail-section" },
      el("h3", { id: fuelCaptionId, textContent: `Accepted Fuels (${acceptedFuels.length})` }),
    );

    const metaBits = [];
    if (m.fc && m.fc.length > 0) {
      metaBits.push(`Categories: ${m.fc.map((c) => catalog.prettySlug(c)).join(", ")}`);
    }
    if (m.eu > 0) {
      const eff = m.ef != null && m.ef > 0 ? m.ef : 1;
      const effPowerW = m.eu / eff;
      metaBits.push(
        eff !== 1
          ? `Full-load draw: ${fmtPower(effPowerW)} (${Math.round(eff * 100)}% eff.)`
          : `Full-load draw: ${fmtPower(effPowerW)}`,
      );
    }
    if (metaBits.length > 0) {
      fuelSec.append(el("p", { className: "muted", textContent: metaBits.join(" · ") }));
    }

    if (acceptedFuels.length > 0) {
      const catSet = new Set(acceptedFuels.flatMap((row) => row.metrics.categories));
      const showCatCol = m.es === "burner" && catSet.size > 1;
      const hasAnyBurnt = acceptedFuels.some((row) => row.metrics.burntResultName);

      const cols = [
        { label: "Fuel", type: "text" },
        { label: "Status", type: "text" },
      ];
      if (showCatCol) cols.push({ label: "Category", type: "text" });
      cols.push(
        { label: "Fuel Value", type: "number", align: "num" },
        { label: "Fuel / s", type: "number", align: "num" },
      );
      if (hasAnyBurnt) {
        cols.push({ label: "Burnt Output / s", type: "number", align: "num" });
      }

      const rows = acceptedFuels.map((row) => {
        const f = row.item;
        const fm = row.metrics;
        const rates = row.rates;
        const hasPower = rates && rates.effectivePowerW > 0;
        const catText = fm.categories.map((c) => catalog.prettySlug(c)).join(", ") || "—";
        const brItem = fm.burntResultItem;
        const brLabel = fm.burntResultName ? brItem?.l || catalog.prettySlug(fm.burntResultName) : "";

        const cells = [
          el(
            "th",
            { scope: "row", dataset: { value: f.l } },
            makeEntryLink(
              catalog,
              routes,
              f.k,
              f.n,
              onNavigate,
              [makeIcon(catalog.iconsBase, f.i, 22, "chip-icon"), el("span", { textContent: f.l })],
              { className: "table-entity-link" },
            ),
          ),
          el("td", { dataset: { label: "Status", value: statusSortKey(row.status) } }, makeStatusBadge(row.status)),
        ];
        if (showCatCol) {
          cells.push(el("td", { dataset: { label: "Category", value: catText }, textContent: catText }));
        }
        cells.push(
          el("td", {
            className: "mono num",
            dataset: { label: "Fuel Value", value: String(fm.fuelValueJ) },
            textContent: fmtEnergy(fm.fuelValueJ),
          }),
          el("td", {
            className: "mono num",
            dataset: { label: "Fuel / s", value: hasPower ? String(rates.fuelPerSec) : "" },
            title: hasPower ? fmtRateTitle(rates.fuelPerSec, f.l) : null,
            textContent: hasPower ? fmtRatePerSec(rates.fuelPerSec) : "—",
          }),
        );
        if (hasAnyBurnt) {
          cells.push(
            el(
              "td",
              {
                className: `num${fm.burntResultName ? "" : " mono prop-clean"}`,
                dataset: {
                  label: "Burnt Output / s",
                  value: hasPower ? String(rates.burntPerSec) : fm.burntResultName ? "" : "0",
                },
                title:
                  hasPower && fm.burntResultName
                    ? fmtRateTitle(rates.burntPerSec, brLabel)
                    : !fm.burntResultName
                      ? "0/s (no burnt result)"
                      : null,
              },
              fm.burntResultName
                ? makeItemChip(
                    catalog,
                    routes,
                    "item",
                    fm.burntResultName,
                    { qtyText: hasPower ? fmtRatePerSec(rates.burntPerSec) : "1×" },
                    onNavigate,
                  )
                : el("span", { className: "prop-clean", textContent: "0/s (None)" }),
            ),
          );
        }
        return el("tr", { className: row.unlocked ? "is-unlocked-row" : "is-locked-row" }, cells);
      });

      const tableWrap = makeSortableTable({
        tableId: uniqueId("pedia-accepted-fuels-table", mName),
        captionText: `Fuels accepted by ${m.l} with consumption and burnt-result rates`,
        labelledById: fuelCaptionId,
        columns: cols,
        bodyRows: rows,
        onAnnounce,
      });

      fuelSec.append(
        acceptedFuels.length > 20
          ? el(
              "details",
              { className: "pedia-details" },
              el("summary", { textContent: `Show ${acceptedFuels.length} accepted fuels & burn rates` }),
              el("div", { className: "pedia-details-body" }, tableWrap),
            )
          : tableWrap,
      );
    }
    container.append(fuelSec);
  }

  // Mineable resources for mining drills (routes to yielded item with focusResource)
  if (m.et === "mining-drill") {
    const catSet = new Set(m.cats || []);
    const mineable = Object.values(catalog.resources).filter((r) => catSet.has(r.cat));
    if (mineable.length > 0) {
      const mList = el("div", { className: "chip-wrap" });
      for (const res of mineable) {
        const rate = (m.msp || m.sp || 1) / (res.mt || 1);
        mList.append(
          makeEntryLink(
            catalog,
            routes,
            "resource",
            res.n,
            onNavigate,
            [
              makeIcon(catalog.iconsBase, res.i, 20, "chip-icon"),
              el("span", { textContent: res.l }),
              el("span", { className: "mono muted", textContent: `${fmtNum(rate, 2)}/s` }),
            ],
            { className: "item-chip", title: `Inspect ${res.l} deposit (${fmtNum(rate, 2)} ops/s)` },
          ),
        );
      }
      container.append(
        el("section", { className: "detail-section" }, el("h3", { textContent: `Mineable Resources (${mineable.length})` }), mList),
      );
    }
  }
}

/**
 * Shared searchable Craftable Recipes section for a crafting machine.
 */
function renderMachineCraftableRecipes(container, mName, catalog, ctx) {
  const { routes, showHiddenVoid, onNavigate } = ctx;
  const m = catalog.machines[mName];
  if (!m) return;

  const allCraftable = catalog.recipesByMachine.get(mName) || [];
  const visCraftable = allCraftable.filter((rn) => {
    const r = catalog.recipes[rn];
    return r && (showHiddenVoid || (!r.h && !r.v));
  });

  if (visCraftable.length === 0 && m.et !== "assembling-machine" && m.et !== "furnace") return;

  const recSec = el("section", { className: "detail-section" });
  recSec.append(el("h3", { textContent: `Craftable Recipes (${visCraftable.length})` }));

  if (visCraftable.length === 0) {
    recSec.append(el("p", { className: "muted", textContent: "No visible recipes craftable in this machine." }));
  } else {
    const INITIAL_LIMIT = 25;
    let showAll = visCraftable.length <= INITIAL_LIMIT;
    let filterText = "";

    const filterInput =
      visCraftable.length >= 6
        ? el("input", {
            type: "search",
            className: "inline-filter-input",
            placeholder: `Filter ${visCraftable.length} recipes in ${m.l}…`,
            "aria-label": `Filter recipes craftable in ${m.l}`,
          })
        : null;
    const matchStatus = el("span", { className: "muted inline-filter-count" });
    const listEl = el("ul", { className: "machine-recipe-list" });
    const moreWrap = el("div", { className: "show-more-wrap" });

    const renderList = () => {
      const q = filterText.trim().toLowerCase();
      const filtered = q
        ? visCraftable.filter((rn) => {
            const r = catalog.recipes[rn];
            return r && (r.l.toLowerCase().includes(q) || r.n.toLowerCase().includes(q));
          })
        : visCraftable;

      listEl.textContent = "";
      moreWrap.textContent = "";
      if (filterInput) {
        matchStatus.textContent = q ? `${filtered.length} of ${visCraftable.length} matching` : "";
      }

      if (!filtered.length) {
        listEl.append(el("li", { className: "muted", textContent: "No matching recipes." }));
        return;
      }

      const slice = showAll || q ? filtered : filtered.slice(0, INITIAL_LIMIT);
      slice.forEach((rn, idx) => {
        const r = catalog.recipes[rn];
        const enabled = catalog.enabledRecipes.has(rn);
        const effTime = r.t / (m.sp || 1);
        const inText = (r.in || [])
          .slice(0, 3)
          .map((i) => `${fmtNum(i.a, 1)} ${catalog.items[`${i.k}:${i.n}`]?.l || i.n}`)
          .join(", ");
        const outText = (r.out || [])
          .slice(0, 2)
          .map((p) => `${fmtNum(p.e, 1)} ${catalog.items[`${p.k}:${p.n}`]?.l || p.n}`)
          .join(", ");
        const ioLine = inText && outText ? `${inText} → ${outText}` : outText || inText;

        listEl.append(
          el(
            "li",
            { className: `machine-recipe-row${idx >= 12 ? " deferred-row" : ""}` },
            makeEntryLink(
              catalog,
              routes,
              "recipe",
              rn,
              onNavigate,
              [
                makeIcon(catalog.iconsBase, r.i, 24, "chip-icon"),
                el(
                  "span",
                  { className: "mr-info" },
                  el("span", { className: "mr-title", textContent: r.l }),
                  ioLine ? el("span", { className: "mr-io muted", textContent: ioLine }) : null,
                ),
                el("span", {
                  className: "mr-time mono",
                  title: `Effective time at ${m.sp}× speed (base ${fmtTime(r.t)})`,
                  textContent: `⏱ ${fmtTime(effTime)}`,
                }),
                makeStatusBadge(enabled ? "unlocked" : "locked", enabled ? "✓" : "🔒"),
              ],
              { className: "machine-recipe-link" },
            ),
          ),
        );
      });

      if (!showAll && !q && filtered.length > INITIAL_LIMIT) {
        moreWrap.append(
          el("button", {
            type: "button",
            className: "ctrl-btn",
            textContent: `Show all ${filtered.length} craftable recipes (+${filtered.length - INITIAL_LIMIT} more)`,
            onClick: () => {
              showAll = true;
              renderList();
            },
          }),
        );
      }
    };

    if (filterInput) {
      filterInput.addEventListener("input", () => {
        filterText = filterInput.value;
        renderList();
      });
      recSec.append(el("div", { className: "inline-filter-bar" }, filterInput, matchStatus));
    }
    recSec.append(listEl, moreWrap);
    renderList();
  }
  container.append(recSec);
}

// --- 1. Unified Item / Fluid / Machine / Deposit Detail View ---
function renderItemDetail(container, entry, catalog, ctx) {
  const { routes, showHiddenVoid, onNavigate, onAnnounce, focusSection, focusRecipe, focusResource } = ctx;
  const it = entry.data;
  const itemKey = entry.key;
  const fuelMetrics = catalog.getFuelMetrics(itemKey);
  const producedAll = catalog.producedBy.get(itemKey) || [];
  const producedNonVoid = producedAll.filter((rn) => {
    const r = catalog.recipes[rn];
    return r && !r.v && !r.h;
  });
  const usedAll = catalog.usedIn.get(itemKey) || [];
  const usedVis = usedAll.filter((rn) => {
    const r = catalog.recipes[rn];
    return r && (showHiddenVoid || (!r.h && !r.v));
  });
  const resourcesList = catalog.minedFrom.get(itemKey) || [];
  const unlockTechs = catalog.itemUnlockTechs.get(itemKey) || [];
  const placedMachName = it.k === "item" ? catalog.placedMachineByItem.get(it.n) : null;
  const placedMach = placedMachName ? catalog.machines[placedMachName] : null;
  const modProto = it.k === "item" ? catalog.moduleByItem.get(it.n) : null;
  const beaconNames = it.k === "item" ? catalog.beaconsByPlaceItem.get(it.n) || [] : [];
  const burntSources = catalog.burntFrom.get(itemKey) || [];
  const rocketSources = catalog.rocketLaunchFrom.get(itemKey) || [];
  const fuelUsers = catalog.getFuelConsumersForItem(itemKey);

  // Partitioned recipe lists
  const primaryAll = catalog.primaryRecipesByItem.get(itemKey) || [];
  const otherAll = catalog.otherRecipesByItem.get(itemKey) || [];
  const unbarrelAll = catalog.unbarrelRecipesByItem.get(itemKey) || [];
  const disposalAll = catalog.disposalByItem.get(itemKey) || [];

  const filterRecipeVis = (list) =>
    list.filter((rn) => {
      const r = catalog.recipes[rn];
      return r && (showHiddenVoid || (!r.h && !r.v));
    });

  const primaryVis = filterRecipeVis(primaryAll);
  const otherVis = filterRecipeVis(otherAll);
  const unbarrelVis = filterRecipeVis(unbarrelAll);
  const disposalVis = showHiddenVoid ? disposalAll : [];

  // 1. Hero Header
  const actionRow = el("div", { className: "detail-actions" });
  if (producedNonVoid.length > 0) {
    actionRow.append(
      el("a", {
        className: "ctrl-btn accent-btn",
        href: buildRecipesUrl(routes, { mode: "target", targetKey: itemKey }),
        textContent: "Build Flow for this →",
      }),
    );
  }
  if (usedAll.length > 0) {
    actionRow.append(
      el("a", {
        className: "ctrl-btn",
        href: buildRecipesUrl(routes, { inputKey: itemKey }),
        textContent: "Use as Input →",
      }),
    );
  }
  if (placedMach) {
    actionRow.append(
      el("a", {
        className: "ctrl-btn",
        href: buildMapUrl(routes, { entity: placedMachName }),
        textContent: "Locate Buildings on Map →",
      }),
      el("a", {
        className: "ctrl-btn",
        href: buildMapUrl(routes, { item: itemKey }),
        textContent: "Locate Items →",
      }),
    );
  } else {
    actionRow.append(
      el("a", {
        className: "ctrl-btn",
        href: buildMapUrl(routes, { item: itemKey }),
        textContent: "Locate on Map →",
      }),
    );
  }

  const groupObj = catalog.groupByName.get(entry.group);
  const badges = el(
    "div",
    { className: "detail-badges" },
    makeStatusBadge(entry.status),
    entry.isRaw && entry.status === "unlocked"
      ? el("span", { className: "status-pill is-raw", textContent: "⛏ Mineable" })
      : null,
    el("span", { className: "meta-badge", textContent: it.k === "fluid" ? "Fluid" : catalog.prettySlug(it.st || "item") }),
    placedMach
      ? el("span", { className: "meta-badge is-machine", textContent: `Machine (${catalog.prettySlug(placedMach.et)})` })
      : null,
    placedMach
      ? el("span", { className: "meta-badge", textContent: catalog.prettySlug(placedMach.es || "void") })
      : null,
    groupObj ? el("span", { className: "meta-badge", textContent: groupObj.l }) : null,
    it.h ? el("span", { className: "meta-badge is-muted", textContent: "Hidden" }) : null,
  );

  const heroDesc = it.d || placedMach?.d || null;

  container.append(
    el(
      "header",
      { className: "detail-hero" },
      el("div", { className: "detail-icon-frame" }, makeIcon(catalog.iconsBase, it.i, 64, "detail-hero-icon")),
      el(
        "div",
        { className: "detail-hero-body" },
        el("h2", { className: "detail-title", textContent: it.l }),
        el("div", { className: "detail-code mono", textContent: placedMach ? `${it.k}:${it.n} · ${placedMach.et}:${placedMachName}` : `${it.k}:${it.n}` }),
        badges,
        heroDesc ? el("p", { className: "detail-desc", textContent: heroDesc }) : null,
        actionRow,
      ),
    ),
  );

  // 2. Properties Grid
  const props = [];
  if (it.ss != null) props.push(makePropCard("Stack Size", el("span", { className: "mono", textContent: fmtNum(it.ss, 0) })));
  if (it.wt != null) {
    const perRocket = it.wt > 0 ? Math.floor(1_000_000 / it.wt) : null;
    props.push(
      makePropCard(
        "Weight",
        el("span", {
          className: "mono",
          textContent: perRocket ? `${fmtWeight(it.wt)} (${perRocket.toLocaleString()}/rocket)` : fmtWeight(it.wt),
        }),
      ),
    );
  }
  if (fuelMetrics) {
    props.push(makePropCard("Fuel Value", el("span", { className: "mono", textContent: fmtEnergy(fuelMetrics.fuelValueJ) })));
    if (fuelMetrics.categories.length > 0) {
      props.push(
        makePropCard(
          "Fuel Category",
          el("span", { textContent: fuelMetrics.categories.map((c) => catalog.prettySlug(c)).join(", ") }),
        ),
      );
    }
    if (fuelMetrics.burntResultName) {
      const subParts = ["per item"];
      if (fuelMetrics.burntPerStack > 0) {
        subParts.push(`${fmtNum(fuelMetrics.burntPerStack, 0)}× / stack`);
      }
      props.push(
        makePropCard(
          "Burnt Result",
          el(
            "div",
            { className: "prop-stack" },
            makeItemChip(catalog, routes, "item", fuelMetrics.burntResultName, { qtyText: "1×" }, onNavigate),
            el("span", { className: "prop-sub mono", textContent: subParts.join(" · ") }),
          ),
        ),
      );
      const brLabel = fuelMetrics.burntResultItem?.l || catalog.prettySlug(fuelMetrics.burntResultName);
      props.push(
        makePropCard(
          "Burnt Output / MW",
          el(
            "div",
            { className: "prop-stack" },
            el("span", {
              className: "mono",
              title: fmtRateTitle(fuelMetrics.burntPerSecPerMW, `${brLabel} at 1 MW`),
              textContent: fmtRatePerSec(fuelMetrics.burntPerSecPerMW),
            }),
            el("span", {
              className: "prop-sub mono",
              textContent: `${fmtRatePerMin(fuelMetrics.burntPerSecPerMW)} · 1 per ${fmtEnergy(fuelMetrics.fuelValueJ)}`,
            }),
          ),
        ),
      );
    } else {
      props.push(
        makePropCard(
          "Burnt Result",
          el(
            "div",
            { className: "prop-stack" },
            el("span", { className: "prop-clean", textContent: "None" }),
            el("span", { className: "prop-sub mono", textContent: "0/s (no burnt result)" }),
          ),
        ),
      );
    }
  } else {
    if ((it.fcs && it.fcs.length) || it.fc) {
      const fcs = it.fcs && it.fcs.length ? it.fcs : [it.fc];
      props.push(
        makePropCard(
          "Fuel Category",
          el("span", { textContent: fcs.map((c) => catalog.prettySlug(c)).join(", ") }),
        ),
      );
    }
    if (it.br) {
      props.push(makePropCard("Burnt Result", makeItemChip(catalog, routes, "item", it.br, { qtyText: "1×" }, onNavigate)));
    }
  }
  if (it.dt != null) {
    const tempVal = it.mt != null && it.mt !== it.dt
      ? `${fmtNum(it.dt, 1)}°C (max ${fmtNum(it.mt, 1)}°C)`
      : `${fmtNum(it.dt, 1)}°C`;
    props.push(makePropCard("Temperature", el("span", { className: "mono", textContent: tempVal })));
  }
  if (it.hc != null && it.hc > 0) {
    props.push(makePropCard("Heat Capacity", el("span", { className: "mono", textContent: `${fmtEnergy(it.hc)} / °C` })));
  }
  if (it.spt != null && it.spt > 0) {
    props.push(makePropCard("Spoil Time", el("span", { className: "mono", textContent: fmtTime(it.spt / 60) })));
  }
  if (it.spr) {
    props.push(makePropCard("Spoils Into", makeItemChip(catalog, routes, "item", it.spr, {}, onNavigate)));
  }
  if (!placedMach && it.pr) {
    props.push(makePropCard("Places Entity", el("span", { className: "mono", textContent: it.pr })));
  }
  if (Array.isArray(it.rlp) && it.rlp.length > 0) {
    const rlpBox = el("div", { className: "chip-wrap" });
    for (const rp of it.rlp) {
      if (!rp || !rp.name) continue;
      rlpBox.append(
        makeItemChip(
          catalog,
          routes,
          rp.type || "item",
          rp.name,
          { qtyText: rp.amount != null ? `${fmtNum(rp.amount, 0)}×` : "" },
          onNavigate,
        ),
      );
    }
    props.push(makePropCard("Rocket Launch Products", rlpBox));
  }
  if (modProto) {
    const effs = [];
    if (modProto.sp) effs.push(`Speed ${fmtPct(modProto.sp)}`);
    if (modProto.pr) effs.push(`Prod ${fmtPct(modProto.pr)}`);
    if (modProto.co) effs.push(`Energy ${fmtPct(modProto.co)}`);
    if (modProto.po) effs.push(`Pollution ${fmtPct(modProto.po)}`);
    props.push(makePropCard(`Module (Tier ${modProto.t})`, el("span", { className: "mono", textContent: effs.join(" · ") || "No effects" })));
  }
  if (beaconNames.length > 0) {
    const primaryB = catalog.beacons[beaconNames[0]];
    if (primaryB) {
      props.push(
        makePropCard(
          "Beacon Stats",
          el("span", {
            className: "mono",
            textContent: `${primaryB.ms} slots · ${fmtNum(primaryB.de, 2)}× eff · ${fmtPower(primaryB.eu)}`,
          }),
        ),
      );
    }
  }

  if (props.length > 0) {
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: "Properties" }),
        el("div", { className: "props-grid" }, props),
      ),
    );
  }

  // 3. Machine Specifications, Accepted Fuels, and Mineable Resources (inline when item places a machine)
  if (placedMach) {
    renderMachineCoreSections(container, placedMachName, catalog, ctx, {
      includePlaceItemProp: false,
      focusSection,
    });
  }

  // 4. Unlocked By (deduped union of item recipes + placed machine techs)
  const hasStartRecipe = producedNonVoid.some((rn) => catalog.recipes[rn]?.pe === 1);
  if (unlockTechs.length > 0 || hasStartRecipe) {
    const techGrid = el("div", { className: "tech-unlock-grid" });
    if (hasStartRecipe) {
      techGrid.append(
        el("span", { className: "status-pill is-unlocked", textContent: "✓ Available from game start" }),
      );
    }
    for (const tn of unlockTechs) {
      techGrid.append(makeTechCard(catalog, routes, tn));
    }
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: `Unlocked By${unlockTechs.length ? ` (${unlockTechs.length})` : ""}` }),
        techGrid,
      ),
    );
  }

  // 5. Mined From (enhanced self-contained deposit cards with expandable sortable drill tables)
  if (resourcesList.length > 0) {
    const resCards = el("div", { className: "resource-source-list" });
    for (const resName of resourcesList) {
      const res = catalog.resources[resName];
      if (!res) continue;
      const isFocusedRes = focusResource === resName;
      const drills = (catalog.drillsByResource.get(resName) || []).filter(
        (dn) => showHiddenVoid || !catalog.machines[dn]?.h,
      );
      const prodMatch = (res.out || []).find((o) => `${o.k}:${o.n}` === itemKey);

      const drillDetailsBody = el("div", { className: "pedia-details-body card-details-body" });
      const drillDetails = el(
        "details",
        { className: "pedia-details card-details", open: isFocusedRes },
        el("summary", { textContent: `Compatible Mining Drills / Extractors (${drills.length})` }),
        drillDetailsBody,
      );
      let drillsBuilt = false;
      const ensureDrillsBuilt = () => {
        if (drillsBuilt) return;
        drillsBuilt = true;
        const tbl = makeResourceDrillsTable(catalog, routes, resName, {
          showHiddenVoid,
          onNavigate,
          onAnnounce,
        });
        if (tbl) drillDetailsBody.append(tbl);
      };
      if (isFocusedRes) ensureDrillsBuilt();
      drillDetails.addEventListener("toggle", () => {
        if (drillDetails.open) ensureDrillsBuilt();
      });

      const maxInlineDrills = 6;
      const card = el(
        "article",
        {
          id: uniqueId("resource-card", resName),
          className: `resource-source-card${isFocusedRes ? " is-focused-card" : ""}`,
          dataset: { resourceName: resName },
        },
        el(
          "div",
          { className: "recipe-card-head" },
          el(
            "div",
            { className: "recipe-card-title-static" },
            makeIcon(catalog.iconsBase, res.i, 24, "recipe-card-icon"),
            el("span", { className: "recipe-card-title", textContent: res.l }),
            el("span", { className: "deposit-code mono muted", textContent: `resource:${resName}` }),
          ),
          el(
            "div",
            { className: "recipe-card-badges" },
            el("span", { className: "meta-badge mono", textContent: `⏱ ${fmtTime(res.mt)}` }),
            el("span", { className: "meta-badge mono", textContent: res.cat }),
            res.inf
              ? el("span", { className: "meta-badge is-prod", textContent: "Infinite" })
              : el("span", { className: "meta-badge", textContent: "Finite patch" }),
            prodMatch && prodMatch.p < 0.999
              ? el("span", { className: "meta-badge mono", textContent: `${fmtNum(prodMatch.p * 100, 1)}% yield` })
              : null,
            el("a", {
              className: "mini-flow-link",
              href: buildMapUrl(routes, { search: res.l }),
              title: `Locate ${res.l} patches on Factory Map`,
              textContent: "Map →",
            }),
          ),
        ),
        res.rf
          ? el(
              "div",
              { className: "made-in-strip" },
              el("span", { className: "strip-k", textContent: "Requires fluid:" }),
              makeItemChip(
                catalog,
                routes,
                "fluid",
                res.rf,
                { qtyText: res.fa != null ? `${fmtNum(res.fa, 1)} / 10 ops` : "" },
                onNavigate,
              ),
            )
          : null,
        drills.length > 0
          ? el(
              "div",
              { className: "made-in-strip" },
              el("span", { className: "strip-k", textContent: "Mined by:" }),
              drills.slice(0, maxInlineDrills).map((dn) => {
                const m = catalog.machines[dn];
                const unlocked = catalog.unlockedMachines.has(dn);
                const rate = (m.msp || m.sp || 1) / (res.mt || 1);
                return makeEntryLink(
                  catalog,
                  routes,
                  "machine",
                  dn,
                  onNavigate,
                  [
                    makeIcon(catalog.iconsBase, m.i, 16, "chip-icon"),
                    el("span", { textContent: m.l }),
                    el("span", { className: "mono muted", textContent: `${fmtNum(rate, 2)}/s` }),
                  ],
                  { className: `machine-mini-chip${unlocked ? " is-unlocked" : " is-locked"}` },
                );
              }),
              drills.length > maxInlineDrills
                ? el("button", {
                    type: "button",
                    className: "machine-mini-chip is-more",
                    textContent: `+${drills.length - maxInlineDrills} more`,
                    onClick: () => {
                      drillDetails.open = !drillDetails.open;
                      if (drillDetails.open) ensureDrillsBuilt();
                    },
                  })
                : null,
            )
          : null,
        drillDetails,
      );
      resCards.append(card);
    }
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: `Mined From (${resourcesList.length})` }),
        resCards,
      ),
    );
  }

  // 6. Tiered Producing Recipes: Primary -> Other / Byproduct -> Unbarreling
  if (primaryVis.length > 0) {
    const hiddenPrim = primaryAll.length - primaryVis.length;
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el(
          "div",
          { className: "section-head-row" },
          el("h3", { textContent: `Primary Recipes (${primaryVis.length})` }),
          hiddenPrim > 0 ? el("span", { className: "muted", textContent: `+${hiddenPrim} hidden` }) : null,
        ),
        makeFilterableRecipeList({
          catalog,
          routes,
          recipeNames: primaryVis,
          itemKey,
          itemLabel: it.l,
          showHiddenVoid,
          onNavigate,
          onAnnounce,
          isOwnPage: true,
          focusRecipe,
          initialLimit: 12,
          filterThreshold: 6,
          placeholder: `Filter ${primaryVis.length} primary recipes…`,
        }),
      ),
    );
  }

  if (otherVis.length > 0) {
    const hiddenOther = otherAll.length - otherVis.length;
    const hasFocusedOther = Boolean(focusRecipe && otherVis.includes(focusRecipe));
    const shouldCollapseOther = primaryVis.length > 0 && otherVis.length > 4;

    const buildOtherContent = () =>
      makeFilterableRecipeList({
        catalog,
        routes,
        recipeNames: otherVis,
        itemKey,
        itemLabel: it.l,
        showHiddenVoid,
        onNavigate,
        onAnnounce,
        isOwnPage: true,
        focusRecipe,
        initialLimit: 12,
        filterThreshold: 6,
        placeholder: `Filter ${otherVis.length} other / byproduct recipes…`,
      });

    let otherBodyNode;
    if (shouldCollapseOther) {
      const detBody = el("div", { className: "pedia-details-body" });
      const det = el(
        "details",
        { className: "pedia-details", open: hasFocusedOther },
        el("summary", {
          textContent: `Show ${otherVis.length} other / byproduct recipe${otherVis.length === 1 ? "" : "s"}`,
        }),
        detBody,
      );
      let built = false;
      const ensure = () => {
        if (built) return;
        built = true;
        detBody.append(buildOtherContent());
      };
      if (hasFocusedOther) ensure();
      det.addEventListener("toggle", () => {
        if (det.open) ensure();
      });
      otherBodyNode = det;
    } else {
      otherBodyNode = buildOtherContent();
    }

    container.append(
      el(
        "section",
        { className: "detail-section" },
        el(
          "div",
          { className: "section-head-row" },
          el("h3", { textContent: `Other / Byproduct Recipes (${otherVis.length})` }),
          hiddenOther > 0 ? el("span", { className: "muted", textContent: `+${hiddenOther} hidden` }) : null,
        ),
        otherBodyNode,
      ),
    );
  }

  if (unbarrelVis.length > 0) {
    const hasFocusedUnbarrel = Boolean(focusRecipe && unbarrelVis.includes(focusRecipe));
    const detBody = el("div", { className: "pedia-details-body" });
    const det = el(
      "details",
      { className: "pedia-details", open: hasFocusedUnbarrel },
      el("summary", {
        textContent: `Show ${unbarrelVis.length} unbarreling recipe${unbarrelVis.length === 1 ? "" : "s"}`,
      }),
      detBody,
    );
    let built = false;
    const ensure = () => {
      if (built) return;
      built = true;
      detBody.append(
        makeFilterableRecipeList({
          catalog,
          routes,
          recipeNames: unbarrelVis,
          itemKey,
          itemLabel: it.l,
          showHiddenVoid,
          onNavigate,
          onAnnounce,
          isOwnPage: true,
          focusRecipe,
          initialLimit: 12,
          filterThreshold: 11,
          placeholder: `Filter ${unbarrelVis.length} unbarreling recipes…`,
        }),
      );
    };
    if (hasFocusedUnbarrel) ensure();
    det.addEventListener("toggle", () => {
      if (det.open) ensure();
    });

    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: `Unbarreling (${unbarrelVis.length})` }),
        det,
      ),
    );
  }

  // 7. Burnt Result From (e.g., Ash, Empty fuel canister, Depleted fuel cells)
  if (burntSources.length > 0) {
    const visBurntSources = burntSources.filter((srcKey) => showHiddenVoid || !catalog.items[srcKey]?.h);
    const hiddenBurntCount = burntSources.length - visBurntSources.length;
    if (visBurntSources.length > 0) {
      const burntCaptionId = uniqueId("pedia-burnt-from-caption", it.n);
      const catNames = new Set(
        visBurntSources.flatMap((srcKey) => catalog.getFuelMetrics(srcKey)?.categories || []),
      );
      const showCatCol = catNames.size > 1;
      const burntCols = [
        { label: "Source Fuel", type: "text" },
        { label: "Status", type: "text" },
      ];
      if (showCatCol) burntCols.push({ label: "Category", type: "text" });
      burntCols.push(
        { label: "Fuel Value", type: "number", align: "num" },
        { label: "Per Item", type: "number", align: "num" },
        { label: `${it.l} / s (1 MW)`, type: "number", align: "num" },
      );

      const burntRows = visBurntSources.map((srcKey) => {
        const [k, n] = srcKey.split(":");
        const srcIt = catalog.items[srcKey];
        const fm = catalog.getFuelMetrics(srcKey);
        const status = catalog.getItemStatus(srcKey);
        const unlocked = status === "unlocked" || status === "raw";
        const catText = (fm?.categories || []).map((c) => catalog.prettySlug(c)).join(", ") || "—";
        const fvJ = fm?.fuelValueJ ?? Number.NaN;
        const ratePerMW = fm?.burntPerSecPerMW ?? Number.NaN;
        const cells = [
          el(
            "th",
            { scope: "row", dataset: { value: srcIt?.l || n } },
            makeEntryLink(
              catalog,
              routes,
              k,
              n,
              onNavigate,
              [makeIcon(catalog.iconsBase, srcIt?.i, 22, "chip-icon"), el("span", { textContent: srcIt?.l || catalog.prettySlug(n) })],
              { className: "table-entity-link" },
            ),
          ),
          el("td", { dataset: { label: "Status", value: statusSortKey(status) } }, makeStatusBadge(status)),
        ];
        if (showCatCol) {
          cells.push(el("td", { dataset: { label: "Category", value: catText }, textContent: catText }));
        }
        cells.push(
          el("td", {
            className: "mono num",
            dataset: { label: "Fuel Value", value: Number.isFinite(fvJ) ? String(fvJ) : "" },
            textContent: Number.isFinite(fvJ) ? fmtEnergy(fvJ) : "—",
          }),
          el("td", {
            className: "mono num",
            dataset: { label: "Per Item", value: "1" },
            textContent: "1×",
          }),
          el("td", {
            className: "mono num",
            dataset: {
              label: `${it.l} / s (1 MW)`,
              value: Number.isFinite(ratePerMW) ? String(ratePerMW) : "",
            },
            title: Number.isFinite(ratePerMW) ? fmtRateTitle(ratePerMW, `${it.l} at 1 MW`) : null,
            textContent: Number.isFinite(ratePerMW) ? fmtRatePerSec(ratePerMW) : "—",
          }),
        );
        return el("tr", { className: unlocked ? "is-unlocked-row" : "is-locked-row" }, cells);
      });

      const tableWrap = makeSortableTable({
        tableId: uniqueId("pedia-burnt-from-table", it.n),
        captionText: `Fuels producing ${it.l} as a burnt result`,
        labelledById: burntCaptionId,
        columns: burntCols,
        bodyRows: burntRows,
        initialSortCol: burntCols.length - 1,
        initialSortDir: "descending",
        onAnnounce,
      });

      const secContent =
        visBurntSources.length > 16
          ? el(
              "details",
              { className: "pedia-details" },
              el("summary", { textContent: `Show ${visBurntSources.length} source fuels producing ${it.l}` }),
              el("div", { className: "pedia-details-body" }, tableWrap),
            )
          : tableWrap;

      container.append(
        el(
          "section",
          { className: "detail-section" },
          el(
            "div",
            { className: "section-head-row" },
            el("h3", { id: burntCaptionId, textContent: `Burnt Result From (${visBurntSources.length})` }),
            hiddenBurntCount > 0
              ? el("span", { className: "muted", textContent: `+${hiddenBurntCount} hidden` })
              : null,
          ),
          secContent,
        ),
      );
    }
  }

  // 8. Rocket Launch From
  if (rocketSources.length > 0) {
    const chips = el(
      "div",
      { className: "chip-wrap" },
      rocketSources.map((srcKey) => {
        const [k, n] = srcKey.split(":");
        return makeItemChip(catalog, routes, k, n, {}, onNavigate);
      }),
    );
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: `Rocket Launch From (${rocketSources.length})` }),
        chips,
      ),
    );
  }

  // 9. Fuel Consumers & Burn Rate Table
  const visFuelUsers = fuelUsers.filter((mn) => showHiddenVoid || !catalog.machines[mn]?.h);
  if (fuelMetrics && (visFuelUsers.length > 0 || fuelMetrics.burntResultName)) {
    const brItem = fuelMetrics.burntResultItem;
    const brLabel = fuelMetrics.burntResultName
      ? brItem?.l || catalog.prettySlug(fuelMetrics.burntResultName)
      : "Burnt Result";
    const consumersCaptionId = uniqueId("pedia-fuel-consumers-caption", it.n);

    const loadInputId = uniqueId("pedia-fuel-load-mw", it.n);
    const loadInput = el("input", {
      id: loadInputId,
      type: "number",
      className: "fuel-calc-input mono",
      min: "0",
      step: "any",
      inputmode: "decimal",
      value: "1",
      "aria-label": "Burner power load in megawatts",
    });
    const calcOutput = el("output", { className: "fuel-calc-output mono", for: loadInputId });

    const renderCalc = () => {
      const mw = Number.parseFloat(loadInput.value);
      calcOutput.textContent = "";
      if (!Number.isFinite(mw) || mw <= 0) {
        calcOutput.append(el("span", { className: "muted", textContent: "Enter MW > 0" }));
        return;
      }
      const fuelRate = mw * fuelMetrics.fuelPerSecPerMW;
      const burntRate = mw * fuelMetrics.burntPerSecPerMW;
      calcOutput.append(
        el("span", {
          className: "fuel-calc-rate",
          title: fmtRateTitle(fuelRate, it.l),
          textContent: `${fmtRatePerSec(fuelRate)} ${it.l}`,
        }),
        el("span", { className: "muted", "aria-hidden": "true", textContent: "→" }),
      );
      if (fuelMetrics.burntResultName) {
        calcOutput.append(
          el(
            "span",
            {
              className: "fuel-calc-burnt",
              title: fmtRateTitle(burntRate, brLabel),
            },
            makeIcon(catalog.iconsBase, brItem?.i, 16, "chip-icon"),
            el("span", { textContent: `${fmtRatePerSec(burntRate)} ${brLabel}` }),
          ),
        );
      } else {
        calcOutput.append(el("span", { className: "prop-clean", textContent: "0/s (no burnt result)" }));
      }
    };
    loadInput.addEventListener("input", renderCalc);
    renderCalc();

    const calcBar = el(
      "div",
      { className: "fuel-calc-bar" },
      el("label", { className: "fuel-calc-label", for: loadInputId, textContent: "At burner load:" }),
      el("span", { className: "fuel-calc-field" }, loadInput, el("span", { className: "mono muted", textContent: "MW" })),
      calcOutput,
    );

    const secChildren = [calcBar];

    if (visFuelUsers.length > 0) {
      const sortedUsers = [...visFuelUsers].sort((aName, bName) => {
        const ua = catalog.unlockedMachines.has(aName) ? 0 : 1;
        const ub = catalog.unlockedMachines.has(bName) ? 0 : 1;
        if (ua !== ub) return ua - ub;
        const ra = catalog.getMachineFuelRates(aName, itemKey)?.effectivePowerW || 0;
        const rb = catalog.getMachineFuelRates(bName, itemKey)?.effectivePowerW || 0;
        if (ra !== rb) return rb - ra;
        return (catalog.machines[aName]?.l || aName).localeCompare(catalog.machines[bName]?.l || bName);
      });

      const consumerCols = [
        { label: "Machine", type: "text" },
        { label: "Status", type: "text" },
        { label: "Burner Power", type: "number", align: "num" },
        { label: "Fuel / s", type: "number", align: "num" },
        { label: `${brLabel} / s`, type: "number", align: "num" },
      ];

      const consumerRows = sortedUsers.map((mn) => {
        const m = catalog.machines[mn];
        const unlocked = catalog.unlockedMachines.has(mn);
        const rates = catalog.getMachineFuelRates(mn, itemKey);
        const effPowerW = rates?.effectivePowerW || 0;
        const pwrText =
          effPowerW > 0
            ? rates.effectivity !== 1
              ? `${fmtPower(effPowerW)} (${Math.round(rates.effectivity * 100)}% eff.)`
              : fmtPower(effPowerW)
            : "—";
        const fuelRate = rates?.fuelPerSec || 0;
        const burntRate = rates?.burntPerSec || 0;

        const burntCell = fuelMetrics.burntResultName
          ? el(
              "td",
              {
                className: "mono num",
                dataset: { label: `${brLabel} / s`, value: effPowerW > 0 ? String(burntRate) : "" },
                title: effPowerW > 0 ? fmtRateTitle(burntRate, brLabel) : null,
              },
              effPowerW > 0
                ? el(
                    "span",
                    { className: "rate-with-icon" },
                    makeIcon(catalog.iconsBase, brItem?.i, 16, "chip-icon"),
                    el("span", { textContent: fmtRatePerSec(burntRate) }),
                  )
                : "—",
            )
          : el(
              "td",
              {
                className: "mono num prop-clean",
                dataset: { label: `${brLabel} / s`, value: "0" },
                textContent: "0/s",
              },
            );

        return el(
          "tr",
          { className: unlocked ? "is-unlocked-row" : "is-locked-row" },
          el(
            "th",
            { scope: "row", dataset: { value: m.l } },
            makeEntryLink(
              catalog,
              routes,
              "machine",
              mn,
              onNavigate,
              [makeIcon(catalog.iconsBase, m.i, 22, "chip-icon"), el("span", { textContent: m.l })],
              { className: "table-entity-link" },
            ),
          ),
          el(
            "td",
            { dataset: { label: "Status", value: unlocked ? "0" : "1" } },
            makeStatusBadge(unlocked ? "unlocked" : "locked"),
          ),
          el("td", {
            className: "mono num",
            dataset: { label: "Burner Power", value: effPowerW > 0 ? String(effPowerW) : "" },
            textContent: pwrText,
          }),
          el("td", {
            className: "mono num",
            dataset: { label: "Fuel / s", value: effPowerW > 0 ? String(fuelRate) : "" },
            title: effPowerW > 0 ? fmtRateTitle(fuelRate, it.l) : null,
            textContent: effPowerW > 0 ? fmtRatePerSec(fuelRate) : "—",
          }),
          burntCell,
        );
      });

      const tableWrap = makeSortableTable({
        tableId: uniqueId("pedia-fuel-consumers-table", it.n),
        captionText: `Compatible machines burning ${it.l} and their fuel and burnt-result rates`,
        labelledById: consumersCaptionId,
        columns: consumerCols,
        bodyRows: consumerRows,
        onAnnounce,
      });

      secChildren.push(
        el(
          "details",
          { className: "pedia-details", open: visFuelUsers.length <= 20 },
          el("summary", {
            textContent: `Show ${visFuelUsers.length} compatible ${it.k === "fluid" ? "fluid-fuel" : "burner"} machine${visFuelUsers.length === 1 ? "" : "s"}`,
          }),
          el("div", { className: "pedia-details-body" }, tableWrap),
        ),
      );
    }

    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", {
          id: consumersCaptionId,
          textContent:
            visFuelUsers.length > 0
              ? `Burnable Fuel Consumers (${visFuelUsers.length})`
              : "Burn Rate & Burnt Output",
        }),
        secChildren,
      ),
    );
  }

  // 10. Fuel Comparison Table
  const comparableFuels = fuelMetrics ? catalog.getComparableFuelsForItem(itemKey, { showHiddenVoid }) : [];
  if (comparableFuels.length > 1) {
    const compCaptionId = uniqueId("pedia-fuel-compare-caption", it.n);
    const catSet = new Set(comparableFuels.flatMap((row) => row.metrics.categories));
    const showCatCol = it.k === "item" && catSet.size > 1;
    const hasAnyBurnt = comparableFuels.some((row) => row.metrics.burntResultName);

    const compCols = [
      { label: "Fuel", type: "text" },
      { label: "Status", type: "text" },
    ];
    if (showCatCol) compCols.push({ label: "Category", type: "text" });
    compCols.push(
      { label: "Fuel Value", type: "number", align: "num" },
      { label: "Fuel / MW", type: "number", align: "num" },
    );
    if (hasAnyBurnt) {
      compCols.push({ label: "Burnt / MW", type: "number", align: "num" });
    }
    const fuelValColIdx = showCatCol ? 3 : 2;

    const compRows = comparableFuels.map((row) => {
      const f = row.item;
      const fm = row.metrics;
      const isCurrent = row.key === itemKey;
      const catText = fm.categories.map((c) => catalog.prettySlug(c)).join(", ") || "—";
      const brItem = fm.burntResultItem;
      const brLabel = fm.burntResultName ? brItem?.l || catalog.prettySlug(fm.burntResultName) : "";

      const nameNode = isCurrent
        ? el(
            "span",
            { className: "table-entity-link is-current-entry", "aria-current": "true" },
            makeIcon(catalog.iconsBase, f.i, 22, "chip-icon"),
            el("span", { textContent: f.l }),
            el("span", { className: "meta-badge is-current", textContent: "Current" }),
          )
        : makeEntryLink(
            catalog,
            routes,
            f.k,
            f.n,
            onNavigate,
            [makeIcon(catalog.iconsBase, f.i, 22, "chip-icon"), el("span", { textContent: f.l })],
            { className: "table-entity-link" },
          );

      const cells = [
        el("th", { scope: "row", dataset: { value: f.l } }, nameNode),
        el("td", { dataset: { label: "Status", value: statusSortKey(row.status) } }, makeStatusBadge(row.status)),
      ];
      if (showCatCol) {
        cells.push(el("td", { dataset: { label: "Category", value: catText }, textContent: catText }));
      }
      cells.push(
        el("td", {
          className: "mono num",
          dataset: { label: "Fuel Value", value: String(fm.fuelValueJ) },
          textContent: fmtEnergy(fm.fuelValueJ),
        }),
        el("td", {
          className: "mono num",
          dataset: { label: "Fuel / MW", value: String(fm.fuelPerSecPerMW) },
          title: fmtRateTitle(fm.fuelPerSecPerMW, `${f.l} at 1 MW`),
          textContent: fmtRatePerSec(fm.fuelPerSecPerMW),
        }),
      );
      if (hasAnyBurnt) {
        cells.push(
          el(
            "td",
            {
              className: `num${fm.burntResultName ? "" : " mono prop-clean"}`,
              dataset: { label: "Burnt / MW", value: String(fm.burntPerSecPerMW) },
              title: fm.burntResultName ? fmtRateTitle(fm.burntPerSecPerMW, `${brLabel} at 1 MW`) : "0/s (no burnt result)",
            },
            fm.burntResultName
              ? makeItemChip(
                  catalog,
                  routes,
                  "item",
                  fm.burntResultName,
                  { qtyText: fmtRatePerSec(fm.burntPerSecPerMW) },
                  onNavigate,
                )
              : el("span", { className: "prop-clean", textContent: "0/s (None)" }),
          ),
        );
      }

      return el(
        "tr",
        {
          className: `${row.unlocked ? "is-unlocked-row" : "is-locked-row"}${isCurrent ? " is-current-row" : ""}`,
        },
        cells,
      );
    });

    const compTableWrap = makeSortableTable({
      tableId: uniqueId("pedia-fuel-compare-table", it.n),
      captionText: `Comparison of ${it.l} with other compatible fuels`,
      labelledById: compCaptionId,
      columns: compCols,
      bodyRows: compRows,
      initialSortCol: fuelValColIdx,
      initialSortDir: "ascending",
      onAnnounce,
    });

    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { id: compCaptionId, textContent: `Fuel Comparison (${comparableFuels.length})` }),
        el(
          "details",
          { className: "pedia-details", open: comparableFuels.length <= 16 },
          el("summary", { textContent: `Compare ${comparableFuels.length} compatible fuels (rates at 1 MW)` }),
          el("div", { className: "pedia-details-body" }, compTableWrap),
        ),
      ),
    );
  }

  // 11. Craftable Recipes (when item places a crafting machine)
  if (placedMach) {
    renderMachineCraftableRecipes(container, placedMachName, catalog, ctx);
  }

  // 12. Used In
  const hiddenUsedCount = usedAll.length - usedVis.length;
  const usedSec = el("section", { className: "detail-section" });
  const usedHead = el(
    "div",
    { className: "section-head-row" },
    el("h3", { textContent: `Used In (${usedVis.length})` }),
    hiddenUsedCount > 0
      ? el("span", { className: "muted", textContent: `+${hiddenUsedCount} hidden/void` })
      : null,
  );
  usedSec.append(usedHead);

  if (usedVis.length === 0) {
    usedSec.append(el("p", { className: "muted", textContent: "Not consumed as an ingredient by any visible recipe." }));
  } else {
    usedSec.append(
      makeFilterableRecipeList({
        catalog,
        routes,
        recipeNames: usedVis,
        itemKey,
        itemLabel: it.l,
        showHiddenVoid,
        onNavigate,
        onAnnounce,
        isOwnPage: false,
        focusRecipe: null,
        initialLimit: 20,
        filterThreshold: 6,
        placeholder: `Filter ${usedVis.length} recipes using ${it.l}…`,
        ariaLabel: `Filter recipes using ${it.l}`,
      }),
    );
  }
  container.append(usedSec);

  // 13. Disposal / Void Recipes (shown only when Show Hidden / Void is enabled)
  if (showHiddenVoid && disposalVis.length > 0) {
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: `Disposal / Void Recipes (${disposalVis.length})` }),
        makeFilterableRecipeList({
          catalog,
          routes,
          recipeNames: disposalVis,
          itemKey,
          itemLabel: it.l,
          showHiddenVoid: true,
          onNavigate,
          onAnnounce,
          isOwnPage: true,
          focusRecipe,
          initialLimit: 12,
          filterThreshold: 6,
          placeholder: `Filter ${disposalVis.length} disposal recipes…`,
        }),
      ),
    );
  }
}

// --- 2. Standalone Process / Recipe Detail View ---
function renderRecipeDetail(container, entry, catalog, ctx) {
  const { routes, showHiddenVoid, onNavigate, onAnnounce } = ctx;
  const rec = entry.data;
  const rName = entry.name;
  const enabled = catalog.enabledRecipes.has(rName);
  const prodBonus = catalog.recipeProdBonuses.get(rName) || 0;
  const handCraftable = !rec.hpc && (rec.cats || [rec.pc]).includes("crafting");

  let targetKey = null;
  if (rec.mpr) {
    const mp = (rec.out || []).find((p) => p.n === rec.mpr);
    if (mp) targetKey = `${mp.k}:${mp.n}`;
  }
  if (!targetKey && (rec.out || []).length > 0) {
    targetKey = `${rec.out[0].k}:${rec.out[0].n}`;
  }

  const actionRow = el("div", { className: "detail-actions" });
  if (targetKey && !rec.v) {
    actionRow.append(
      el("a", {
        className: "ctrl-btn accent-btn",
        href: buildRecipesUrl(routes, { mode: "target", targetKey }),
        textContent: "Build Flow →",
      }),
    );
  }
  actionRow.append(
    el("a", {
      className: "ctrl-btn",
      href: buildMapUrl(routes, { recipe: rName }),
      textContent: "Locate on Map →",
    }),
  );

  const badges = el(
    "div",
    { className: "detail-badges" },
    makeStatusBadge(enabled ? "unlocked" : "locked", enabled ? "✓ Enabled in Save" : "🔒 Locked"),
    entry.isProcess ? el("span", { className: "meta-badge is-process", textContent: "Multi-Output Process" }) : null,
    el("span", { className: "meta-badge mono", textContent: rec.pc }),
    rec.ap ? el("span", { className: "meta-badge is-prod", textContent: "Productivity ✓" }) : null,
    prodBonus > 0
      ? el("span", { className: "meta-badge is-prod", textContent: `Save Bonus +${Math.round(prodBonus * 100)}%` })
      : null,
    rec.aq === 0 ? el("span", { className: "meta-badge", textContent: "No Quality" }) : null,
    rec.hpc ? el("span", { className: "meta-badge", textContent: "Machine Only" }) : null,
    handCraftable ? el("span", { className: "meta-badge", textContent: "Hand-Craftable" }) : null,
    rec.v ? el("span", { className: "meta-badge is-void", textContent: `Void (${rec.vt || "void"})` }) : null,
    rec.h ? el("span", { className: "meta-badge is-muted", textContent: "Hidden" }) : null,
  );

  container.append(
    el(
      "header",
      { className: "detail-hero" },
      el("div", { className: "detail-icon-frame" }, makeIcon(catalog.iconsBase, rec.i, 64, "detail-hero-icon")),
      el(
        "div",
        { className: "detail-hero-body" },
        el("h2", { className: "detail-title", textContent: rec.l }),
        el("div", { className: "detail-code mono", textContent: `recipe:${rName}` }),
        badges,
        rec.d ? el("p", { className: "detail-desc", textContent: rec.d }) : null,
        actionRow,
      ),
    ),
  );

  // Recipe overview properties
  const props = [
    makePropCard("Base Craft Time", el("span", { className: "mono", textContent: fmtTime(rec.t) })),
    makePropCard("Categories", el("span", { className: "mono", textContent: (rec.cats || [rec.pc]).join(", ") })),
    makePropCard("Productivity Modules", el("span", { textContent: rec.ap ? "Allowed" : "Not allowed" })),
    makePropCard("Hand Crafting", el("span", { textContent: handCraftable ? "Yes" : "No (machine only)" })),
  ];
  if (rec.mp != null) {
    props.push(makePropCard("Max Productivity", el("span", { className: "mono", textContent: fmtPct(rec.mp) })));
  }
  const condStr = fmtSurfaceConditions(catalog, rec.sc);
  if (condStr) {
    props.push(makePropCard("Surface Conditions", el("span", { className: "mono", textContent: condStr })));
  }
  container.append(
    el("section", { className: "detail-section" }, el("h3", { textContent: "Process Properties" }), el("div", { className: "props-grid" }, props)),
  );

  // Unlocked By
  const unlockTechs = rec.ut || [];
  const techSec = el("section", { className: "detail-section" }, el("h3", { textContent: "Unlocked By" }));
  if (unlockTechs.length > 0) {
    techSec.append(
      el(
        "div",
        { className: "tech-unlock-grid" },
        unlockTechs.map((tn) => makeTechCard(catalog, routes, tn)),
      ),
    );
  } else if (rec.pe) {
    techSec.append(el("span", { className: "status-pill is-unlocked", textContent: "✓ Enabled from game start (no technology required)" }));
  } else {
    techSec.append(el("p", { className: "muted", textContent: "No technology unlocks this process directly." }));
  }
  container.append(techSec);

  // Ingredients & Products detailed two-column list
  const ingList = el("ul", { className: "io-detail-list" });
  if ((rec.in || []).length === 0) {
    ingList.append(el("li", { className: "muted", textContent: "No ingredients required." }));
  } else {
    for (const ing of rec.in) {
      const it = catalog.items[`${ing.k}:${ing.n}`];
      const temp = fmtTempRange(ing);
      ingList.append(
        el(
          "li",
          { className: "io-detail-row" },
          makeEntryLink(
            catalog,
            routes,
            ing.k,
            ing.n,
            onNavigate,
            [
              makeIcon(catalog.iconsBase, it?.i, 28, "io-detail-icon"),
              el(
                "span",
                { className: "io-detail-info" },
                el("span", { className: "io-detail-name", textContent: it?.l || catalog.prettySlug(ing.n) }),
                el("span", { className: "io-detail-sub mono", textContent: `${ing.k}:${ing.n}${temp ? ` · ${temp}` : ""}` }),
              ),
              el("span", { className: "io-detail-qty mono", textContent: `${fmtNum(ing.a, 2)}×` }),
            ],
            { className: "io-detail-link" },
          ),
        ),
      );
    }
  }

  const prodList = el("ul", { className: "io-detail-list" });
  if ((rec.out || []).length === 0) {
    prodList.append(el("li", { className: "muted", textContent: "No outputs (void recipe)." }));
  } else {
    for (const prod of rec.out) {
      const it = catalog.items[`${prod.k}:${prod.n}`];
      const { qty, prob } = fmtProductQty(prod);
      const temp = fmtTempRange(prod);
      const metaParts = [`${prod.k}:${prod.n}`];
      if (prob) metaParts.push(`${prob} chance (avg ${fmtNum(prod.e, 3)})`);
      if (temp) metaParts.push(temp);
      if (prod.ibp > 0) metaParts.push(`${fmtNum(prod.ibp, 1)} ignored by prod`);
      prodList.append(
        el(
          "li",
          { className: "io-detail-row" },
          makeEntryLink(
            catalog,
            routes,
            prod.k,
            prod.n,
            onNavigate,
            [
              makeIcon(catalog.iconsBase, it?.i, 28, "io-detail-icon"),
              el(
                "span",
                { className: "io-detail-info" },
                el("span", { className: "io-detail-name", textContent: it?.l || catalog.prettySlug(prod.n) }),
                el("span", { className: "io-detail-sub mono", textContent: metaParts.join(" · ") }),
              ),
              el("span", { className: "io-detail-qty mono", textContent: prob ? `${qty} (${prob})` : qty }),
            ],
            { className: "io-detail-link" },
          ),
        ),
      );
    }
  }

  container.append(
    el(
      "div",
      { className: "io-two-col" },
      el("section", { className: "detail-section" }, el("h3", { textContent: `Ingredients (${(rec.in || []).length})` }), ingList),
      el("section", { className: "detail-section" }, el("h3", { textContent: `Products (${(rec.out || []).length})` }), prodList),
    ),
  );

  // Where It Can Be Built — Sortable Machine Comparison Table
  const allMachs = catalog.machinesByRecipe.get(rName) || [];
  const visMachs = allMachs.filter((mn) => showHiddenVoid || !catalog.machines[mn]?.h);
  const captionId = uniqueId("recipe-machines-caption", rName);
  const builtSec = el(
    "section",
    { className: "detail-section" },
    el("h3", { id: captionId, textContent: `Where It Can Be Built (${visMachs.length} machine${visMachs.length === 1 ? "" : "s"})` }),
    makeRecipeMachineTable(catalog, routes, rName, {
      showHiddenVoid,
      labelledById: captionId,
      onNavigate,
      onAnnounce,
    }),
  );
  container.append(builtSec);
}

// --- 3. Orphan Machine Detail View Fallback (hidden *-legacy / no place_item) ---
function renderMachineDetail(container, entry, catalog, ctx) {
  const { routes, onNavigate } = ctx;
  const m = entry.data;
  const mName = entry.name;
  const unlocked = catalog.unlockedMachines.has(mName);

  const actionRow = el(
    "div",
    { className: "detail-actions" },
    el("a", {
      className: "ctrl-btn accent-btn",
      href: buildMapUrl(routes, { entity: mName }),
      textContent: "Locate on Map →",
    }),
    m.pi && catalog.items[`item:${m.pi}`]
      ? makeEntryLink(
          catalog,
          routes,
          "item",
          m.pi,
          onNavigate,
          ["View Unified Item Page →"],
          { className: "ctrl-btn" },
        )
      : null,
  );

  const badges = el(
    "div",
    { className: "detail-badges" },
    makeStatusBadge(unlocked ? "unlocked" : "locked"),
    el("span", { className: "meta-badge is-machine", textContent: catalog.prettySlug(m.et) }),
    el("span", { className: "meta-badge", textContent: catalog.prettySlug(m.es || "void") }),
    m.h ? el("span", { className: "meta-badge is-muted", textContent: "Hidden" }) : null,
  );

  container.append(
    el(
      "header",
      { className: "detail-hero" },
      el("div", { className: "detail-icon-frame" }, makeIcon(catalog.iconsBase, m.i, 64, "detail-hero-icon")),
      el(
        "div",
        { className: "detail-hero-body" },
        el("h2", { className: "detail-title", textContent: m.l }),
        el("div", { className: "detail-code mono", textContent: `${m.et}:${mName}` }),
        badges,
        m.d ? el("p", { className: "detail-desc", textContent: m.d }) : null,
        actionRow,
      ),
    ),
  );

  renderMachineCoreSections(container, mName, catalog, ctx, { includePlaceItemProp: true });

  if ((m.ut || []).length > 0) {
    container.append(
      el(
        "section",
        { className: "detail-section" },
        el("h3", { textContent: `Unlocked By (${m.ut.length})` }),
        el("div", { className: "tech-unlock-grid" }, m.ut.map((tn) => makeTechCard(catalog, routes, tn))),
      ),
    );
  }

  renderMachineCraftableRecipes(container, mName, catalog, ctx);
}

// --- 4. Orphan Resource Detail View Fallback (zero-output deposits) ---
function renderResourceDetail(container, entry, catalog, ctx) {
  const { routes, showHiddenVoid, onNavigate, onAnnounce } = ctx;
  const res = entry.data;
  const resName = entry.name;
  const primaryYield = (res.out || [])[0] || null;
  const drills = (catalog.drillsByResource.get(resName) || []).filter(
    (dn) => showHiddenVoid || !catalog.machines[dn]?.h,
  );
  const anyUnlockedDrill = drills.some((dn) => catalog.unlockedMachines.has(dn));

  const actionRow = el(
    "div",
    { className: "detail-actions" },
    primaryYield
      ? makeEntryLink(
          catalog,
          routes,
          primaryYield.k,
          primaryYield.n,
          onNavigate,
          [`Inspect ${catalog.items[`${primaryYield.k}:${primaryYield.n}`]?.l || primaryYield.n} →`],
          { className: "ctrl-btn accent-btn" },
        )
      : null,
    el("a", {
      className: "ctrl-btn",
      href: buildMapUrl(routes, { search: res.l }),
      textContent: "Locate on Map →",
    }),
  );

  const badges = el(
    "div",
    { className: "detail-badges" },
    makeStatusBadge(anyUnlockedDrill || drills.length === 0 ? "raw" : "locked", anyUnlockedDrill ? "⛏ Mineable in Save" : "🔒 Drills Locked"),
    el("span", { className: "meta-badge mono", textContent: res.cat }),
    res.inf ? el("span", { className: "meta-badge is-prod", textContent: "Infinite Deposit" }) : null,
  );

  container.append(
    el(
      "header",
      { className: "detail-hero" },
      el("div", { className: "detail-icon-frame" }, makeIcon(catalog.iconsBase, res.i, 64, "detail-hero-icon")),
      el(
        "div",
        { className: "detail-hero-body" },
        el("h2", { className: "detail-title", textContent: res.l }),
        el("div", { className: "detail-code mono", textContent: `resource:${resName}` }),
        badges,
        actionRow,
      ),
    ),
  );

  const props = [
    makePropCard("Mining Time", el("span", { className: "mono", textContent: fmtTime(res.mt) })),
    makePropCard("Resource Category", el("span", { className: "mono", textContent: res.cat })),
    makePropCard("Infinite", el("span", { textContent: res.inf ? "Yes" : "No (finite patch)" })),
  ];
  if (res.rf) {
    props.push(
      makePropCard(
        "Required Fluid",
        makeItemChip(
          catalog,
          routes,
          "fluid",
          res.rf,
          { qtyText: res.fa != null ? `${fmtNum(res.fa, 1)} / 10 ops` : "" },
          onNavigate,
        ),
      ),
    );
  }
  container.append(
    el("section", { className: "detail-section" }, el("h3", { textContent: "Resource Properties" }), el("div", { className: "props-grid" }, props)),
  );

  const captionId = uniqueId("resource-drills-caption", resName);
  container.append(
    el(
      "section",
      { className: "detail-section" },
      el("h3", { id: captionId, textContent: `Compatible Mining Drills / Extractors (${drills.length})` }),
      makeResourceDrillsTable(catalog, routes, resName, {
        showHiddenVoid,
        labelledById: captionId,
        onNavigate,
        onAnnounce,
      }),
    ),
  );
}

/**
 * Render the Factoriopedia detail view for `entry` into `container`.
 * Returns an optional `{ focusEl, block }` descriptor when a specific sub-card/section is focused.
 */
export function renderDetailView(container, entry, catalog, ctx) {
  container.textContent = "";
  if (!entry) {
    container.append(
      el(
        "div",
        { className: "detail-empty" },
        el("h2", { textContent: "Select an entry to inspect" }),
        el("p", {
          className: "muted",
          textContent: "Browse by Factorio item group or use sidebar search (/) to inspect any item, fluid, machine, deposit, or process.",
        }),
      ),
    );
    return null;
  }

  if (entry.type === "item" || entry.type === "fluid") {
    renderItemDetail(container, entry, catalog, ctx);
  } else if (entry.type === "recipe") {
    renderRecipeDetail(container, entry, catalog, ctx);
  } else if (entry.type === "machine") {
    renderMachineDetail(container, entry, catalog, ctx);
  } else if (entry.type === "resource") {
    renderResourceDetail(container, entry, catalog, ctx);
  }

  if (ctx.focusRecipe) {
    const target = container.querySelector(`[data-recipe-name="${CSS.escape(ctx.focusRecipe)}"].is-focused-card`);
    if (target) return { focusEl: target, block: "center" };
  }
  if (ctx.focusResource) {
    const target = container.querySelector(`[data-resource-name="${CSS.escape(ctx.focusResource)}"].is-focused-card`);
    if (target) return { focusEl: target, block: "center" };
  }
  if (ctx.focusSection === "machine") {
    const target = container.querySelector("#section-machine");
    if (target) return { focusEl: target, block: "nearest" };
  }
  return null;
}
