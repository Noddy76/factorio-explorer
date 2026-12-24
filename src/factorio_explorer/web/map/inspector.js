/**
 * Factorio-style interactive entity inspector drawer.
 * Displays recipes, modules, inventories, fluids, logistics, filters, trains/schedules,
 * combinators, circuit/logistic behaviors, and clickable wire/beacon/underground jumps.
 */

import { buildPediaUrl, buildRecipesUrl, buildTechUrl } from "../shared/shell.js";
import { renderRichTextDOM, resolveIconUrl } from "./richtext.js";

const MACHINE_ENTITY_TYPES = new Set([
  "assembling-machine",
  "furnace",
  "mining-drill",
  "boiler",
  "offshore-pump",
  "rocket-silo",
]);

const DIR_LABELS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
];

const INV_LABELS = {
  chest: "Contents",
  in: "Input Inventory",
  out: "Output Inventory",
  mod: "Modules",
  fuel: "Fuel",
  burnt: "Burnt Result",
  trash: "Trash Slots",
  dump: "Ejected / Dump",
  ammo: "Ammo",
  robot: "Robots",
  mat: "Repair Packs",
  rocket: "Rocket Cargo",
};

const CHEST_TITLES_BY_TYPE = {
  "cargo-wagon": "Cargo Wagon",
  "infinity-cargo-wagon": "Infinity Cargo Wagon",
  car: "Vehicle Trunk",
  "spider-vehicle": "Spidertron Trunk",
  "cargo-landing-pad": "Landing Pad Storage",
  "space-platform-hub": "Hub Storage",
  "infinity-container": "Infinity Chest",
  "linked-container": "Linked Chest",
  "proxy-container": "Proxied Storage",
};

const FLUID_STORAGE_TYPES = new Set(["storage-tank", "fluid-wagon", "infinity-pipe"]);

const CARRIAGE_SHORT_LABELS = {
  locomotive: "Loco",
  "cargo-wagon": "Cargo",
  "infinity-cargo-wagon": "Inf Cargo",
  "fluid-wagon": "Fluid",
  "artillery-wagon": "Artillery",
};

const INLINE_SLOT_GRID_LIMIT = 60;
const COMPACT_BUILDING_INV_KEYS = new Set(["mod", "in", "out", "fuel", "burnt"]);

const WIRE_LABELS = ["Red wire", "Green wire", "Copper wire"];
const WIRE_CLASSES = ["red", "green", "copper"];

function inventoryTitle(key, protoType) {
  if (key === "chest" && CHEST_TITLES_BY_TYPE[protoType]) {
    return CHEST_TITLES_BY_TYPE[protoType];
  }
  return INV_LABELS[key] || prettyCode(key);
}

function formatLogisticRange(minVal, maxVal) {
  const lo = minVal ?? 0;
  if (maxVal != null) {
    if (lo === maxVal) return `= ${fmtNum(lo)}`;
    if (lo === 0) return `≤ ${fmtNum(maxVal)}`;
    return `${fmtNum(lo)}–${fmtNum(maxVal)}`;
  }
  return `≥ ${fmtNum(lo)}`;
}

function formatInfinityMode(mode, count) {
  const c = fmtNum(count ?? 0);
  if (mode === "at-most") return `≤ ${c}`;
  if (mode === "exactly") return `= ${c}`;
  if (mode === "add") return `+${c}`;
  if (mode === "remove") return `−${c}`;
  return `≥ ${c}`;
}

/**
 * Pure inventory slot & capacity calculator for Factorio inventories.
 * Uses exact per-slot stacks (`inv.sl`) when exported (schema v8+), with graceful fallback
 * synthesis from aggregated `inv.it` + item prototype `stack_size` (`ss`) for older exports.
 */
export function computeInventoryStats(inv, prototypes, opts = {}) {
  const rawIt = Array.isArray(inv?.it) ? inv.it : [];
  const rawSl = Array.isArray(inv?.sl) ? inv.sl : null;
  const rawFlt = Array.isArray(inv?.flt) ? inv.flt : [];
  const itemsProto = prototypes && prototypes.items ? prototypes.items : {};
  const maxPerSlot =
    typeof opts.maxPerSlot === "number" && Number.isFinite(opts.maxPerSlot) && opts.maxPerSlot > 0
      ? opts.maxPerSlot
      : null;

  const getStackSize = (name) => {
    if (maxPerSlot != null) return maxPerSlot;
    const ss = itemsProto[name]?.ss;
    return typeof ss === "number" && Number.isFinite(ss) && ss > 0 ? ss : null;
  };

  let totalSlots = 0;
  if (typeof inv?.sz === "number" && Number.isFinite(inv.sz) && inv.sz > 0) {
    totalSlots = Math.floor(inv.sz);
  } else if (rawSl && rawSl.length > 0) {
    for (const row of rawSl) {
      if (Array.isArray(row) && typeof row[0] === "number" && row[0] > totalSlots) {
        totalSlots = Math.floor(row[0]);
      }
    }
    if (totalSlots === 0) totalSlots = rawSl.length;
  }

  const hasBar =
    totalSlots > 0 &&
    inv?.bar != null &&
    typeof inv.bar === "number" &&
    Number.isFinite(inv.bar) &&
    inv.bar < totalSlots;
  const usableSlots =
    totalSlots > 0
      ? hasBar
        ? Math.max(0, Math.min(totalSlots, Math.floor(inv.bar)))
        : totalSlots
      : 0;
  const blockedSlots = Math.max(0, totalSlots - usableSlots);

  // Index filters by 1-based slot and build untruncated filterGroups
  const filterBySlot = new Map();
  const filterGroupMap = new Map();
  for (const f of rawFlt) {
    if (!f || !f.name) continue;
    const ftype = f.type || "item";
    const fqual = f.quality && f.quality !== "normal" ? f.quality : null;
    const fcmp = f.cmp && f.cmp !== "=" ? f.cmp : null;
    const norm = {
      slot: typeof f.slot === "number" ? Math.floor(f.slot) : null,
      name: f.name,
      type: ftype,
      quality: fqual,
      cmp: fcmp,
    };
    if (norm.slot != null && norm.slot >= 1 && (totalSlots === 0 || norm.slot <= totalSlots)) {
      filterBySlot.set(norm.slot, norm);
    }
    const gkey = `${ftype}:${f.name}:${fqual || ""}:${fcmp || ""}`;
    let grp = filterGroupMap.get(gkey);
    if (!grp) {
      grp = { name: f.name, type: ftype, quality: fqual, cmp: fcmp, count: 0 };
      filterGroupMap.set(gkey, grp);
    }
    grp.count += 1;
  }
  const filterGroups = [...filterGroupMap.values()];

  let filteredUsableSlots = 0;
  let filteredBlockedSlots = 0;
  for (const slotNum of filterBySlot.keys()) {
    if (slotNum <= usableSlots) filteredUsableSlots += 1;
    else filteredBlockedSlots += 1;
  }

  // Build aggregated itemsSummary (preserving quality distinction)
  const summaryMap = new Map();
  if (rawIt.length > 0) {
    for (const row of rawIt) {
      if (!Array.isArray(row) || !row[0]) continue;
      const name = row[0];
      const count = Number(row[1]) || 0;
      if (count <= 0) continue;
      const quality = row[2] && row[2] !== "normal" ? row[2] : null;
      const sk = `${name}\0${quality || ""}`;
      const prev = summaryMap.get(sk);
      if (prev) prev.count += count;
      else summaryMap.set(sk, { name, count, quality });
    }
  } else if (rawSl && rawSl.length > 0) {
    for (const row of rawSl) {
      if (!Array.isArray(row) || !row[1]) continue;
      const name = row[1];
      const count = Number(row[2]) || 0;
      if (count <= 0) continue;
      const quality = row[3] && row[3] !== "normal" ? row[3] : null;
      const sk = `${name}\0${quality || ""}`;
      const prev = summaryMap.get(sk);
      if (prev) prev.count += count;
      else summaryMap.set(sk, { name, count, quality });
    }
  }
  const itemsSummary = [...summaryMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );

  // Build 1-based slots array when slot count is known
  const slots = [];
  const stackBySlot = new Map();
  if (totalSlots > 0) {
    if (rawSl != null) {
      for (const row of rawSl) {
        if (!Array.isArray(row) || !row[1]) continue;
        const slotNum = Math.floor(Number(row[0]) || 0);
        if (slotNum < 1 || slotNum > totalSlots) continue;
        const count = Number(row[2]) || 0;
        if (count <= 0) continue;
        const quality = row[3] && row[3] !== "normal" ? row[3] : null;
        const meta = row[4] && typeof row[4] === "object" ? row[4] : null;
        stackBySlot.set(slotNum, {
          name: row[1],
          count,
          quality,
          sp: meta && typeof meta.sp === "number" ? meta.sp : null,
          hp: meta && typeof meta.hp === "number" ? meta.hp : null,
        });
      }
    } else if (itemsSummary.length > 0) {
      // Legacy fallback: synthesize stacks across filtered slots first, then usable, then blocked
      const pending = [];
      for (const item of itemsSummary) {
        const ss = getStackSize(item.name);
        let rem = item.count;
        if (ss && ss > 0) {
          while (rem > 0) {
            const take = Math.min(rem, ss);
            pending.push({ name: item.name, count: take, quality: item.quality, sp: null, hp: null });
            rem -= take;
          }
        } else {
          pending.push({ name: item.name, count: rem, quality: item.quality, sp: null, hp: null });
        }
      }

      const leftovers = [];
      for (const stk of pending) {
        let placed = false;
        for (let s = 1; s <= totalSlots; s++) {
          if (stackBySlot.has(s)) continue;
          const flt = filterBySlot.get(s);
          if (flt && flt.name === stk.name && (flt.quality || null) === (stk.quality || null)) {
            stackBySlot.set(s, stk);
            placed = true;
            break;
          }
        }
        if (!placed) leftovers.push(stk);
      }
      for (const stk of leftovers) {
        let placed = false;
        for (let s = 1; s <= usableSlots; s++) {
          if (!stackBySlot.has(s) && !filterBySlot.has(s)) {
            stackBySlot.set(s, stk);
            placed = true;
            break;
          }
        }
        if (!placed) {
          for (let s = 1; s <= totalSlots; s++) {
            if (!stackBySlot.has(s)) {
              stackBySlot.set(s, stk);
              placed = true;
              break;
            }
          }
        }
        if (!placed) {
          // More synthesized stacks than slots (e.g. stack_size mismatch): merge into last matching stack
          for (let s = totalSlots; s >= 1; s--) {
            const existing = stackBySlot.get(s);
            if (existing && existing.name === stk.name && existing.quality === stk.quality) {
              existing.count += stk.count;
              break;
            }
          }
        }
      }
    }

    for (let s = 1; s <= totalSlots; s++) {
      slots.push({
        slot: s,
        blocked: s > usableSlots,
        filter: filterBySlot.get(s) || null,
        stack: stackBySlot.get(s) || null,
      });
    }
  }

  let usedSlots = 0;
  let usedUsableSlots = 0;
  let usedBlockedSlots = 0;
  for (const sl of slots) {
    if (sl.stack) {
      usedSlots += 1;
      if (sl.blocked) usedBlockedSlots += 1;
      else usedUsableSlots += 1;
    }
  }
  const freeUsableSlots = Math.max(0, usableSlots - usedUsableSlots);

  let totalItems = 0;
  for (const item of itemsSummary) {
    totalItems += item.count;
  }

  // Compute maxItems whenever determinable from item stack_size (`ss`)
  let maxItems = null;
  if (totalSlots > 0 && usableSlots > 0) {
    if (maxPerSlot != null) {
      maxItems = usableSlots * maxPerSlot;
    } else if (filteredUsableSlots === usableSlots) {
      let sum = 0;
      let allKnown = true;
      for (let s = 1; s <= usableSlots; s++) {
        const flt = filterBySlot.get(s);
        const ss = flt && flt.type === "item" ? getStackSize(flt.name) : null;
        if (ss == null) {
          allKnown = false;
          break;
        }
        sum += ss;
      }
      if (allKnown && sum > 0) maxItems = sum;
    } else {
      const distinctItemNames = new Set();
      for (const item of itemsSummary) distinctItemNames.add(item.name);
      for (let s = 1; s <= usableSlots; s++) {
        const flt = filterBySlot.get(s);
        if (flt && flt.type === "item") distinctItemNames.add(flt.name);
      }
      if (distinctItemNames.size === 1) {
        const [onlyName] = distinctItemNames;
        const ss = getStackSize(onlyName);
        if (ss != null) maxItems = usableSlots * ss;
      }
    }
  }

  let fillPct = 0;
  if (maxItems != null && maxItems > 0) {
    fillPct = Math.min(100, Math.round((totalItems / maxItems) * 100));
  } else if (usableSlots > 0) {
    fillPct = Math.min(100, Math.round((usedUsableSlots / usableSlots) * 100));
  }

  return {
    totalSlots,
    usableSlots,
    blockedSlots,
    hasBar,
    hasExactSlots: rawSl != null,
    usedSlots,
    usedUsableSlots,
    usedBlockedSlots,
    freeUsableSlots,
    filteredSlots: filterBySlot.size,
    filteredUsableSlots,
    filteredBlockedSlots,
    totalItems,
    maxItems,
    fillPct,
    itemsSummary,
    filterGroups,
    slots,
  };
}

function fmtNum(n) {
  if (n == null || !Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (Math.abs(n) >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
  if (Math.abs(n) >= 1000 && Number.isInteger(n)) return `${(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : Number(n.toFixed(2)).toString();
}

function fmtPct(v) {
  const pct = Math.round(v * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function prettyCode(code) {
  return String(code || "").replace(/[_-]/g, " ");
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    node.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function makeIcon(iconsBase, prototypes, cat, name, size = 24, alt = "") {
  const img = document.createElement("img");
  img.src = resolveIconUrl(iconsBase, prototypes && prototypes.icon_paths, cat, name);
  img.alt = alt;
  img.width = size;
  img.height = size;
  img.loading = "lazy";
  img.onerror = () => {
    img.hidden = true;
  };
  return img;
}

function itemLabel(prototypes, cat, name) {
  if (cat === "fluid" && prototypes?.fluids?.[name]) return prototypes.fluids[name].l;
  if (cat === "recipe" && prototypes?.recipes?.[name]) return prototypes.recipes[name].l;
  if (cat === "virtual" && prototypes?.signals?.[name]) return prototypes.signals[name].l;
  if (cat === "quality" && prototypes?.qualities?.[name]) return prototypes.qualities[name].l;
  if (cat === "entity" && Array.isArray(prototypes?.entities)) {
    const ep = prototypes.entities.find((p) => p && p.n === name);
    if (ep) return ep.l;
  }
  if (prototypes?.items?.[name]) return prototypes.items[name].l;
  return prettyCode(name);
}

function signalChip(sig, prototypes, iconsBase) {
  if (!sig || !sig.name) return el("span", { className: "io-chip", textContent: "?" });
  const cat = sig.type || "item";
  const label = itemLabel(prototypes, cat, sig.name);
  const chip = el("span", { className: "io-chip", title: `${label} (${sig.name})` });
  chip.append(makeIcon(iconsBase, prototypes, cat, sig.name, 16, ""));
  chip.append(document.createTextNode(label));
  if (sig.quality && sig.quality !== "normal") {
    chip.append(el("span", { className: "muted", textContent: ` [${sig.quality}]` }));
  }
  return chip;
}

function renderConditionExpr(cond, prototypes, iconsBase) {
  const box = el("div", { className: "cb-expr" });
  if (cond.a) box.append(signalChip(cond.a, prototypes, iconsBase));
  box.append(el("strong", { textContent: cond.cmp || "<" }));
  if (cond.b) box.append(signalChip(cond.b, prototypes, iconsBase));
  else box.append(el("span", { textContent: String(cond.c ?? 0) }));
  if (cond.ok === true) box.append(el("span", { className: "badge badge-ok", textContent: "True" }));
  else if (cond.ok === false) box.append(el("span", { className: "badge badge-neutral", textContent: "False" }));
  return box;
}

function renderSummaryGrid(itemsSummary, prototypes, iconsBase) {
  const grid = el("div", { className: "inv-grid" });
  for (const item of itemsSummary) {
    const label = itemLabel(prototypes, "item", item.name);
    const qSuffix = item.quality ? ` (${item.quality})` : "";
    const slot = el("div", {
      className: "inv-slot",
      title: `${label}${qSuffix} × ${item.count.toLocaleString()}`,
    });
    slot.append(makeIcon(iconsBase, prototypes, "item", item.name, 32, ""));
    slot.append(el("span", { className: "inv-count", textContent: fmtNum(item.count) }));
    if (item.quality && prototypes?.qualities?.[item.quality]) {
      const dot = el("span", { className: "inv-qual", title: item.quality });
      dot.style.background = prototypes.qualities[item.quality].c;
      slot.append(dot);
    }
    grid.append(slot);
  }
  return grid;
}

function renderSlotGrid(stats, prototypes, iconsBase, opts = {}) {
  const cols = Math.max(1, Math.min(10, stats.totalSlots));
  const isCompact = Boolean(opts.compact) || stats.totalSlots < 10;
  const grid = el("div", { className: `slot-grid${isCompact ? " is-compact" : ""}` });
  grid.style.setProperty("--slot-cols", String(cols));

  for (const sl of stats.slots) {
    const classes = ["slot-cell"];
    classes.push(sl.stack ? "is-occupied" : "is-empty");
    if (sl.filter) classes.push("is-filtered");
    if (sl.blocked) classes.push("is-blocked");

    const tipParts = [`Slot #${sl.slot}`];
    if (sl.stack) {
      const lbl = itemLabel(prototypes, "item", sl.stack.name);
      const qStr = sl.stack.quality ? ` [${sl.stack.quality}]` : "";
      tipParts.push(`${lbl}${qStr} × ${sl.stack.count.toLocaleString()}`);
      if (sl.stack.sp != null) {
        const freshPct = Math.max(0, Math.min(100, Math.round((1 - sl.stack.sp) * 100)));
        tipParts.push(`Freshness: ${freshPct}%`);
      }
      if (sl.stack.hp != null) {
        tipParts.push(`Health: ${Math.round(sl.stack.hp * 100)}%`);
      }
    } else {
      tipParts.push("Empty");
    }
    if (sl.filter) {
      const flbl = itemLabel(prototypes, sl.filter.type || "item", sl.filter.name);
      const fq = sl.filter.quality ? ` [${sl.filter.quality}]` : "";
      const fcmp = sl.filter.cmp ? ` ${sl.filter.cmp}` : "";
      tipParts.push(`Filter:${fcmp} ${flbl}${fq}`);
    }
    if (sl.blocked) {
      tipParts.push(sl.stack ? "Behind red bar (blocked slot)" : "Blocked (red bar)");
    }

    const cell = el("div", {
      className: classes.join(" "),
      title: tipParts.join(" · "),
      "aria-label": tipParts.join(" — "),
    });

    if (sl.stack) {
      cell.append(makeIcon(iconsBase, prototypes, "item", sl.stack.name, 24, ""));
      cell.append(el("span", { className: "slot-count", textContent: fmtNum(sl.stack.count) }));
      if (sl.stack.quality && prototypes?.qualities?.[sl.stack.quality]) {
        const dot = el("span", { className: "slot-qual", title: sl.stack.quality });
        dot.style.background = prototypes.qualities[sl.stack.quality].c;
        cell.append(dot);
      }
      if (sl.stack.sp != null) {
        const freshPct = Math.max(0, Math.min(100, Math.round((1 - sl.stack.sp) * 100)));
        const fbar = el("span", { className: "slot-meter slot-freshness", "aria-hidden": "true" });
        const ffill = el("span", { className: "slot-meter-fill" });
        ffill.style.inlineSize = `${freshPct}%`;
        fbar.append(ffill);
        cell.append(fbar);
      }
      if (sl.stack.hp != null) {
        const hpPct = Math.max(0, Math.min(100, Math.round(sl.stack.hp * 100)));
        const hbar = el("span", { className: "slot-meter slot-health", "aria-hidden": "true" });
        const hfill = el("span", { className: "slot-meter-fill" });
        hfill.style.inlineSize = `${hpPct}%`;
        hbar.append(hfill);
        cell.append(hbar);
      }
      if (sl.blocked) {
        cell.append(el("span", { className: "slot-blocked-corner", "aria-hidden": "true", textContent: "×" }));
      }
    } else if (sl.filter) {
      const ghostIcon = makeIcon(iconsBase, prototypes, sl.filter.type || "item", sl.filter.name, 22, "");
      ghostIcon.className = "slot-filter-ghost";
      cell.append(ghostIcon);
      if (sl.filter.quality && prototypes?.qualities?.[sl.filter.quality]) {
        const dot = el("span", { className: "slot-qual", title: sl.filter.quality });
        dot.style.background = prototypes.qualities[sl.filter.quality].c;
        cell.append(dot);
      }
      if (sl.blocked) {
        cell.append(el("span", { className: "slot-blocked-mark", "aria-hidden": "true", textContent: "×" }));
      }
    } else if (sl.blocked) {
      cell.append(el("span", { className: "slot-blocked-mark", "aria-hidden": "true", textContent: "×" }));
    }

    grid.append(cell);
  }
  return grid;
}

function renderTotalsStrip(itemsSummary, prototypes, iconsBase) {
  const totals = el("div", { className: "inv-totals" });
  for (const item of itemsSummary) {
    const lbl = itemLabel(prototypes, "item", item.name);
    const qStr = item.quality ? ` [${item.quality}]` : "";
    const chip = el("span", {
      className: "io-chip inv-total-chip",
      title: `${lbl}${qStr}: ${item.count.toLocaleString()}`,
    },
      makeIcon(iconsBase, prototypes, "item", item.name, 16, ""),
      el("span", { className: "inv-total-name", textContent: lbl }),
      item.quality ? el("span", { className: "muted", textContent: `[${item.quality}]` }) : null,
      el("span", { className: "mono inv-total-qty", textContent: item.count.toLocaleString() }),
    );
    totals.append(chip);
  }
  return totals;
}

function renderFilterSummary(filterGroups, prototypes, iconsBase) {
  const fltWrap = el("div", { className: "inv-filter-summary" },
    el("span", { className: "muted inv-filter-label", textContent: "Slot filters:" }),
  );
  for (const grp of filterGroups) {
    const chip = signalChip(grp, prototypes, iconsBase);
    chip.append(el("span", {
      className: "mono muted",
      textContent: ` × ${grp.count} slot${grp.count === 1 ? "" : "s"}`,
    }));
    fltWrap.append(chip);
  }
  return fltWrap;
}

function renderInventoryGrid(inv, prototypes, iconsBase, opts = {}) {
  const stats = opts.stats || computeInventoryStats(inv, prototypes, {
    maxPerSlot: opts.key === "mod" ? 1 : null,
  });
  const frag = document.createDocumentFragment();

  // Summary-only lists without fixed slot counts (ghost item requests, belt items, train-wide totals)
  if (stats.totalSlots === 0) {
    if (stats.totalItems > 0 && opts.showTotalLine !== false) {
      frag.append(el("div", { className: "muted mono", textContent: `Total: ${stats.totalItems.toLocaleString()} items` }));
    }
    if (stats.itemsSummary.length > 0) {
      frag.append(renderSummaryGrid(stats.itemsSummary, prototypes, iconsBase));
    }
    return frag;
  }

  // Compact inline layout for small unbarred building slots (modules, input, output, fuel, burnt)
  const isCompactBuilding = Boolean(
    opts.key &&
    COMPACT_BUILDING_INV_KEYS.has(opts.key) &&
    stats.blockedSlots === 0 &&
    stats.totalSlots <= 10,
  );
  if (isCompactBuilding) {
    if (stats.filteredSlots > 0) {
      frag.append(el("div", { className: "inv-badges" },
        el("span", {
          className: "badge badge-info",
          textContent: `Filtered: ${stats.filteredSlots} slot${stats.filteredSlots === 1 ? "" : "s"}`,
        }),
      ));
    }
    const row = el("div", { className: "inv-compact-row" },
      renderSlotGrid(stats, prototypes, iconsBase, { compact: true }),
      stats.itemsSummary.length > 0
        ? renderTotalsStrip(stats.itemsSummary, prototypes, iconsBase)
        : el("span", { className: "muted inv-empty-note", textContent: "Empty" }),
    );
    frag.append(row);
    if (stats.filterGroups.length > 0) {
      frag.append(renderFilterSummary(stats.filterGroups, prototypes, iconsBase));
    }
    return frag;
  }

  // 1. Capacity summary text + native <progress> fill bar (with blocked-slot zone)
  const unitLabel = opts.key === "mod" ? "modules" : "items";
  let capText;
  if (stats.totalItems === 0 && stats.usableSlots === 0) {
    capText = `All ${stats.totalSlots} slots blocked`;
  } else if (stats.totalItems === 0 && stats.maxItems != null) {
    capText = `Empty · 0 / ${stats.maxItems.toLocaleString()} max ${unitLabel}`;
  } else if (stats.totalItems === 0) {
    capText = stats.blockedSlots > 0
      ? `Empty · 0 / ${stats.usableSlots} usable slots`
      : `Empty · 0 / ${stats.totalSlots} slots`;
  } else if (stats.maxItems != null) {
    capText = `${stats.totalItems.toLocaleString()} / ${stats.maxItems.toLocaleString()} ${unitLabel} (${stats.fillPct}%)`;
  } else {
    capText = `${stats.totalItems.toLocaleString()} ${unitLabel} · ${stats.usedUsableSlots} / ${stats.usableSlots} slots (${stats.fillPct}%)`;
  }

  const capRow = el("div", { className: "cap-summary" },
    el("span", { className: "mono cap-text", textContent: capText }),
  );
  frag.append(capRow);

  const barWrap = el("div", { className: "cap-bar-wrap" });
  if (stats.usableSlots > 0) {
    const prog = el("progress", {
      className: "cap-progress",
      value: String(stats.fillPct),
      max: "100",
      "aria-label": `${opts.title || "Storage"} fill: ${capText}`,
    });
    prog.style.flex = `${stats.usableSlots} 1 0%`;
    if (stats.fillPct >= 95) {
      prog.style.setProperty("--progress-bar-fill", "var(--warn)");
    }
    barWrap.append(prog);
  }
  if (stats.blockedSlots > 0) {
    const blk = el("span", {
      className: "cap-blocked-zone",
      "aria-hidden": "true",
      title: `${stats.blockedSlots} blocked slot${stats.blockedSlots === 1 ? "" : "s"}`,
    });
    blk.style.flex = `${stats.blockedSlots} 1 0%`;
    barWrap.append(blk);
  }
  frag.append(barWrap);

  // 2. Explicit text+symbol status badges (never color alone)
  if (stats.blockedSlots > 0 || stats.filteredSlots > 0 || stats.usedBlockedSlots > 0) {
    const badges = el("div", { className: "inv-badges" });
    if (stats.usableSlots === 0 && stats.blockedSlots > 0) {
      badges.append(el("span", { className: "badge badge-err", textContent: `× All ${stats.totalSlots} slots blocked` }));
    } else if (stats.blockedSlots > 0) {
      badges.append(el("span", {
        className: "badge badge-err",
        textContent: `× Blocked: ${stats.blockedSlots} slot${stats.blockedSlots === 1 ? "" : "s"} (bar at ${stats.usableSlots}/${stats.totalSlots})`,
      }));
    }
    if (stats.usedBlockedSlots > 0) {
      badges.append(el("span", {
        className: "badge badge-warn",
        textContent: `! ${stats.usedBlockedSlots} occupied behind bar`,
      }));
    }
    if (stats.filteredSlots > 0) {
      badges.append(el("span", {
        className: "badge badge-info",
        textContent: `Filtered: ${stats.filteredSlots} slot${stats.filteredSlots === 1 ? "" : "s"}`,
      }));
    }
    frag.append(badges);
  }

  // 3. Aggregated item totals strip
  if (stats.itemsSummary.length > 0) {
    frag.append(renderTotalsStrip(stats.itemsSummary, prototypes, iconsBase));
  }

  // 4. Factorio-style 10-column slot grid (inline <= 60 slots, native <details> disclosure > 60)
  const slotGrid = renderSlotGrid(stats, prototypes, iconsBase);
  if (stats.totalSlots > INLINE_SLOT_GRID_LIMIT) {
    const det = el("details", { className: "insp-details inv-grid-disclosure" });
    const summaryParts = [`Show all ${stats.totalSlots} slots`, `${stats.usedSlots} occupied`];
    if (stats.blockedSlots > 0) summaryParts.push(`${stats.blockedSlots} blocked`);
    if (stats.filteredSlots > 0) summaryParts.push(`${stats.filteredSlots} filtered`);
    det.append(el("summary", { textContent: `${summaryParts[0]} (${summaryParts.slice(1).join(", ")})` }));
    det.append(el("div", { className: "slot-grid-scroll" }, slotGrid));
    frag.append(det);
  } else {
    frag.append(slotGrid);
  }

  // 5. Full untruncated slot filter breakdown
  if (stats.filterGroups.length > 0) {
    frag.append(renderFilterSummary(stats.filterGroups, prototypes, iconsBase));
  }

  return frag;
}

function renderInventorySection(key, inv, protoType, prototypes, iconsBase) {
  const stats = computeInventoryStats(inv, prototypes, {
    maxPerSlot: key === "mod" ? 1 : null,
  });
  const title = inventoryTitle(key, protoType);
  const isCompactBuilding =
    COMPACT_BUILDING_INV_KEYS.has(key) && stats.blockedSlots === 0 && stats.totalSlots <= 10;
  let pillText = null;
  if (stats.totalSlots > 0) {
    if (stats.blockedSlots > 0) {
      pillText = `${stats.usedUsableSlots}/${stats.usableSlots} usable · ${stats.blockedSlots} blocked`;
    } else if (isCompactBuilding && stats.totalItems > 0 && key !== "mod") {
      pillText = `${stats.totalItems.toLocaleString()} items · ${stats.usedSlots}/${stats.totalSlots} slots`;
    } else {
      pillText = `${stats.usedSlots}/${stats.totalSlots} slots`;
    }
  }
  const heading = el("h3", {},
    el("span", { textContent: title }),
    pillText ? el("span", { className: "inv-head-pill mono", textContent: pillText }) : null,
  );
  return el("section", { className: "insp-section" },
    heading,
    renderInventoryGrid(inv, prototypes, iconsBase, { key, title, stats }),
  );
}

function statusBadgeClass(st) {
  if (!st || st === "working" || st === "normal" || st === "fully_charged" || st === "armed") return "badge-ok";
  if (
    st === "no_power" || st === "no_fuel" || st === "no_recipe" || st === "no_path" ||
    st === "broken" || st === "no_minable_resources" || st === "pipeline_overextended"
  ) {
    return "badge-err";
  }
  return "badge-warn";
}

function renderWaitConditionText(w, prototypes) {
  if (!w) return "";
  if (w.tp === "time") return `Time ${(w.ticks / 60).toFixed(1)}s`;
  if (w.tp === "inactivity") return `Inactivity ${(w.ticks / 60).toFixed(1)}s`;
  if (w.tp === "full") return "Full cargo";
  if (w.tp === "empty") return "Empty cargo";
  if (w.tp === "item_count" || w.tp === "fluid_count" || w.tp === "circuit") {
    const c = w.cond;
    if (c && c.a) {
      const a = itemLabel(prototypes, c.a.type || "item", c.a.name);
      const rhs = c.b ? itemLabel(prototypes, c.b.type || "item", c.b.name) : (c.c ?? 0);
      return `${a} ${c.cmp || "="} ${rhs}`;
    }
  }
  return prettyCode(w.tp);
}

/**
 * Render the inspector panel for a clicked entity or resource.
 */
export function renderInspector(container, hit, detail, ctx) {
  const { prototypes, surface, iconsBase, routes, loadingDetail, onClose, onJump, onCopyLink, onHighlightRecipe } = ctx;
  const iconPaths = prototypes && prototypes.icon_paths;
  container.textContent = "";

  if (!hit) return;

  // Resource tile inspection
  if (hit.kind === "resource") {
    const r = hit.res;
    const proto = hit.proto;
    const head = el("div", { className: "insp-head" },
      el("div", { className: "insp-icon-box" }, makeIcon(iconsBase, prototypes, "entity", proto.n, 40, proto.l)),
      el("div", { className: "insp-title-wrap" },
        el("h2", { className: "insp-title", textContent: proto.l }),
        el("div", { className: "insp-subtitle", textContent: `${proto.n} · resource` }),
      ),
      el("button", { type: "button", className: "ctrl-btn", "aria-label": "Close inspector", textContent: "×", onClick: onClose }),
    );
    container.append(head);
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Resource Tile" }),
      el("div", { className: "kv-grid" },
        el("span", { className: "kv-k", textContent: "Amount" }),
        el("span", { className: "kv-v", textContent: Number(r[3] || 0).toLocaleString() }),
        el("span", { className: "kv-k", textContent: "Position" }),
        el("span", { className: "kv-v", textContent: `${r[1].toFixed(1)}, ${r[2].toFixed(1)}` }),
      ),
      routes
        ? el(
            "div",
            { className: "cross-links" },
            el("a", {
              href: buildPediaUrl(routes, { type: "resource", name: proto.n }),
              className: "cross-link-chip",
              textContent: "Factoriopedia →",
            }),
          )
        : null,
    );
    container.append(sec);
    return;
  }

  const ent = hit.ent;
  const proto = hit.proto;
  const u = ent[0];
  const wx = ent[2];
  const wy = ent[3];
  const dir = ent[4] || 0;
  const ex = ent[6] || {};
  const d = detail || {};

  // --- 1. Header ---
  const isGhost = Boolean((ent[5] || 0) & 2) || proto.t === "entity-ghost";
  const iconCat = "entity";
  const iconName = proto.t === "entity-ghost" && d.gn ? d.gn : proto.n;
  const badges = el("div", { className: "insp-badges" });
  if (isGhost) {
    badges.append(el("span", { className: "badge badge-ghost", textContent: "Entity ghost" }));
  }
  const st = d.st || ex.st;
  if (st) {
    badges.append(el("span", { className: `badge ${statusBadgeClass(st)}`, textContent: prettyCode(st) }));
  }
  const qual = d.q || ex.q;
  if (qual && qual !== "normal") {
    const qb = el("span", { className: "badge badge-info", textContent: itemLabel(prototypes, "quality", qual) });
    if (prototypes.qualities[qual]) qb.style.borderColor = prototypes.qualities[qual].c;
    badges.append(qb);
  }
  if (d.f) {
    badges.append(el("span", { className: "badge badge-neutral", textContent: `Force: ${d.f}` }));
  }

  const titleEl = el("h2", { className: "insp-title" });
  if (d.bn) {
    renderRichTextDOM(titleEl, d.bn, iconsBase, iconPaths);
  } else {
    titleEl.textContent = proto.l;
  }

  const head = el("div", { className: "insp-head" },
    el("div", { className: `insp-icon-box${isGhost ? " is-ghost" : ""}` }, makeIcon(iconsBase, prototypes, iconCat, iconName, 40, proto.l)),
    el("div", { className: "insp-title-wrap" },
      titleEl,
      el("div", { className: "insp-subtitle", textContent: `${proto.n} · ${proto.t}${isGhost ? " (ghost)" : ""}${u ? ` #${u}` : ""}` }),
      badges,
    ),
    el("button", { type: "button", className: "ctrl-btn", "aria-label": "Close inspector", textContent: "×", onClick: onClose }),
  );
  container.append(head);

  // Actions row: Coordinates & Permalink
  const compassIdx =
    typeof ex.o === "number"
      ? Math.round((((ex.o % 1) + 1) % 1) * 16) % 16
      : dir % 16;
  const actions = el("div", { className: "insp-actions" },
    el("span", { className: "badge badge-neutral mono", textContent: `(${wx.toFixed(1)}, ${wy.toFixed(1)}) · ${DIR_LABELS[compassIdx]}` }),
    el("button", { type: "button", className: "ctrl-btn", textContent: "Copy link", onClick: () => onCopyLink(ent) }),
  );
  if (routes) {
    const pediaHref = MACHINE_ENTITY_TYPES.has(proto.t)
      ? buildPediaUrl(routes, { type: "machine", name: proto.n })
      : prototypes.items && prototypes.items[iconName]
        ? buildPediaUrl(routes, { type: "item", name: iconName })
        : null;
    if (pediaHref) {
      actions.append(
        el("a", {
          href: pediaHref,
          className: "cross-link-chip",
          textContent: "Factoriopedia →",
        }),
      );
    }
  }
  container.append(actions);

  if (loadingDetail && !detail) {
    container.append(el("div", {
      className: "insp-loading muted",
      role: "status",
      textContent: "Loading slot contents & configuration…",
    }));
  }

  // --- 2. Crafting Recipe & Progress ---
  const rawRcp = d.rcp || d.rcp_prev || ex.rcp;
  if (rawRcp) {
    const rname = Array.isArray(rawRcp) ? rawRcp[0] : rawRcp;
    const rqual = Array.isArray(rawRcp) && rawRcp[1] ? rawRcp[1] : null;
    const rproto = prototypes.recipes[rname];
    const isPrev = !d.rcp && Boolean(d.rcp_prev);

    const sec = el("section", { className: "insp-section" },
      el("h3", {},
        el("span", { textContent: isPrev ? "Last Smelted Recipe" : "Active Recipe" }),
        el("button", {
          type: "button",
          className: "ctrl-btn",
          textContent: "Find all",
          title: "Highlight all machines crafting this recipe",
          onClick: () => onHighlightRecipe(rname),
        }),
      ),
    );

    const rcard = el("div", { className: "recipe-card" });
    const rhead = el("div", { className: "recipe-head" },
      makeIcon(iconsBase, prototypes, "recipe", rname, 28, rproto ? rproto.l : rname),
      el("div", {},
        el("div", { className: "recipe-name", textContent: `${rproto ? rproto.l : prettyCode(rname)}${rqual ? ` (${rqual})` : ""}` }),
        el("div", { className: "insp-subtitle", textContent: rproto ? `${rname} · ${rproto.t}s base` : rname }),
      ),
    );
    rcard.append(rhead);

    if (rproto && ((rproto.in && rproto.in.length) || (rproto.out && rproto.out.length))) {
      const io = el("div", { className: "recipe-io" });
      for (const [k, n, amt] of rproto.in || []) {
        io.append(el("span", { className: "io-chip", title: itemLabel(prototypes, k, n) },
          makeIcon(iconsBase, prototypes, k, n, 18, ""),
          `${fmtNum(amt)}×`,
        ));
      }
      io.append(el("span", { className: "io-arrow", textContent: "→" }));
      for (const [k, n, amt] of rproto.out || []) {
        io.append(el("span", { className: "io-chip", title: itemLabel(prototypes, k, n) },
          makeIcon(iconsBase, prototypes, k, n, 18, ""),
          `${fmtNum(amt)}×`,
        ));
      }
      rcard.append(io);
    }

    if (d.cp != null && d.cp > 0) {
      const pct = Math.min(100, Math.round(d.cp * 100));
      const fill = el("div", { className: "bar-fill" });
      fill.style.width = `${pct}%`;
      rcard.append(el("div", { className: "bar-row" },
        el("div", { className: "bar-label" }, el("span", { textContent: "Crafting progress" }), el("span", { className: "mono", textContent: `${pct}%` })),
        el("div", { className: "bar-track" }, fill),
      ));
    }

    const kv = el("div", { className: "kv-grid" });
    if (d.cs != null) { kv.append(el("span", { className: "kv-k", textContent: "Crafting speed" }), el("span", { className: "kv-v", textContent: `${d.cs}×` })); }
    if (d.pf != null) { kv.append(el("span", { className: "kv-k", textContent: "Products finished" }), el("span", { className: "kv-v", textContent: d.pf.toLocaleString() })); }
    if (d.rp != null) { kv.append(el("span", { className: "kv-k", textContent: "Rocket parts" }), el("span", { className: "kv-v", textContent: `${d.rp} (${prettyCode(d.rss || "")})` })); }
    if (kv.childElementCount > 0) rcard.append(kv);

    if (routes) {
      const links = el("div", { className: "cross-links" });
      let targetKey = null;
      let inputKey = null;
      if (rproto) {
        const outs = rproto.out || [];
        const ins = rproto.in || [];
        if (rproto.mp) {
          const m = outs.find(([, n]) => n === rproto.mp);
          if (m) targetKey = `${m[0]}:${m[1]}`;
        }
        if (!targetKey && outs.length) {
          targetKey = `${outs[0][0]}:${outs[0][1]}`;
        }
        for (const [k, n] of ins) {
          const cand = `${k}:${n}`;
          if (cand !== targetKey) {
            inputKey = cand;
            break;
          }
        }
      }
      links.append(el("a", {
        href: buildPediaUrl(routes, { type: "recipe", name: rname }),
        className: "cross-link-chip",
        textContent: "Factoriopedia →",
      }));
      links.append(el("a", {
        href: buildRecipesUrl(routes, { inputKey, targetKey, rate: 60 }),
        className: "cross-link-chip",
        textContent: "Explore in Flow Builder →",
      }));
      if (rproto && Array.isArray(rproto.ut) && rproto.ut.length > 0) {
        links.append(el("a", {
          href: buildTechUrl(routes, { tech: rproto.ut[0], mode: "chain" }),
          className: "cross-link-chip",
          textContent: "View Tech →",
        }));
      }
      rcard.append(links);
    }

    sec.append(rcard);
    container.append(sec);
  }

  // --- 3. Effects & Affecting Beacons ---
  if (d.eff || (d.bcn && d.bcn.length)) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: proto.t === "beacon" ? "Beacon Broadcast Effects" : "Module & Beacon Effects" }),
    );
    if (d.eff) {
      const kv = el("div", { className: "kv-grid" });
      if (d.eff.sp != null) { kv.append(el("span", { className: "kv-k", textContent: "Speed" }), el("span", { className: "kv-v", textContent: fmtPct(d.eff.sp) })); }
      if (d.eff.pr != null) { kv.append(el("span", { className: "kv-k", textContent: "Productivity" }), el("span", { className: "kv-v", textContent: fmtPct(d.eff.pr) })); }
      if (d.eff.co != null) { kv.append(el("span", { className: "kv-k", textContent: "Energy consumption" }), el("span", { className: "kv-v", textContent: fmtPct(d.eff.co) })); }
      if (d.eff.po != null) { kv.append(el("span", { className: "kv-k", textContent: "Pollution" }), el("span", { className: "kv-v", textContent: fmtPct(d.eff.po) })); }
      if (d.eff.qu != null) { kv.append(el("span", { className: "kv-k", textContent: "Quality" }), el("span", { className: "kv-v", textContent: fmtPct(d.eff.qu) })); }
      sec.append(kv);
    }
    if (d.bcn && d.bcn.length) {
      sec.append(el("div", { className: "muted", textContent: `Affected by ${d.bcn.length} beacon(s) (dashed blue lines on map)` }));
    }
    container.append(sec);
  }

  // --- 4. Inventories (Modules, Chest, Input, Output, Fuel, Burnt, Trash, Ammo, Robots) ---
  if (d.ireq && d.ireq.length) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Requested Items (on build)" }),
      renderInventoryGrid({ it: d.ireq }, prototypes, iconsBase),
    );
    container.append(sec);
  }
  if (d.inv) {
    const order = ["chest", "mod", "in", "out", "fuel", "burnt", "trash", "dump", "ammo", "robot", "mat", "rocket"];
    for (const key of order) {
      const inv = d.inv[key];
      if (!inv) continue;
      container.append(renderInventorySection(key, inv, proto.t, prototypes, iconsBase));
    }
  }

  // --- 4b. Belt Contents (from inline transport-line items in region data) ---
  if (ex.bl && ex.bl.length && prototypes.item_ids) {
    const counts = new Map();
    for (const row of ex.bl) {
      for (let i = 1; i < row.length - 1; i += 2) {
        const name = prototypes.item_ids[row[i]];
        if (name) counts.set(name, (counts.get(name) || 0) + 1);
      }
    }
    if (counts.size > 0) {
      const itemsArr = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      const sec = el("section", { className: "insp-section" },
        el("h3", { textContent: "Items on Belt" }),
        renderInventoryGrid({ it: itemsArr }, prototypes, iconsBase),
      );
      container.append(sec);
    }
  }

  if (d.burn && d.burn.item) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Currently Burning" }),
      el("div", { className: "recipe-io" },
        signalChip({ name: d.burn.item, type: "item", quality: d.burn.q }, prototypes, iconsBase),
        el("span", { className: "muted mono", textContent: `${fmtNum(d.burn.rem)} J left` }),
      ),
    );
    container.append(sec);
  }

  // --- 5. Fluids & Pipeline Segments (Factorio 2.1) ---
  if (d.fl && d.fl.length) {
    const isFluidContainer = FLUID_STORAGE_TYPES.has(proto.t);
    const isPipeEntity = proto.t === "pipe" || proto.t === "pipe-to-ground" || proto.t === "infinity-pipe";
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: isFluidContainer ? "Fluid Storage" : "Fluids" }),
    );
    const segs = (surface && surface.fluid_segments) || {};
    let renderedAny = false;

    for (const fl of d.fl) {
      const seg = fl.seg != null ? segs[String(fl.seg)] : null;
      const fluidName = fl.name || (seg && seg.name) || fl.filt || null;
      const ownCap = fl.cap || 0;
      const segCap = seg && seg.cap ? seg.cap : 0;
      const cap = ownCap > 0 ? ownCap : segCap;
      if (!fluidName && cap <= 0) continue;
      renderedAny = true;

      const fmeta = fluidName && prototypes?.fluids ? prototypes.fluids[fluidName] : null;
      const fcol = fmeta ? fmeta.c : "var(--info)";
      let amt = 0;
      if (fl.amt != null) {
        amt = fl.amt;
      } else if (isPipeEntity && seg && seg.amt != null) {
        amt = seg.amt;
      } else if (ownCap <= 0 && seg && seg.amt != null) {
        amt = seg.amt;
      }
      const temp = fl.temp != null ? fl.temp : (amt > 0 && seg ? seg.temp : null);
      const pct = cap > 0 ? Math.min(100, Math.round((amt / cap) * 100)) : 0;

      const nameWrap = el("span", { className: "recipe-io" });
      if (fluidName) {
        nameWrap.append(makeIcon(iconsBase, prototypes, "fluid", fluidName, 18, ""));
        nameWrap.append(el("strong", { textContent: fmeta ? fmeta.l : prettyCode(fluidName) }));
      } else {
        nameWrap.append(el("strong", {
          className: "muted",
          textContent: isFluidContainer ? "Empty tank" : "Empty fluid box",
        }));
      }
      if (fl.prod === "i") nameWrap.append(el("span", { className: "badge badge-info", textContent: "Input" }));
      else if (fl.prod === "o") nameWrap.append(el("span", { className: "badge badge-warn", textContent: "Output" }));
      else if (fl.prod === "io") nameWrap.append(el("span", { className: "badge badge-neutral", textContent: "In/Out" }));

      if (fl.filt) {
        const filtLabel = itemLabel(prototypes, "fluid", fl.filt);
        nameWrap.append(el("span", { className: "badge badge-info", textContent: `Filter: ${filtLabel}` }));
      }
      if (temp != null && amt > 0) {
        nameWrap.append(el("span", { className: "muted mono", textContent: `${Math.round(temp)}°C` }));
      }

      const qtyText = cap > 0
        ? `${fmtNum(amt)} / ${fmtNum(cap)} (${pct}%)`
        : fmtNum(amt);
      const qtyTitle = cap > 0
        ? `${amt.toLocaleString()} / ${cap.toLocaleString()}`
        : amt.toLocaleString();

      const row = el("div", { className: "bar-row fluid-box-row" },
        el("div", { className: "bar-label" },
          nameWrap,
          el("span", { className: "mono", title: qtyTitle, textContent: qtyText }),
        ),
      );

      if (cap > 0) {
        const prog = el("progress", {
          className: "cap-progress fluid-progress",
          value: String(pct),
          max: "100",
          "aria-label": `${fluidName ? (fmeta ? fmeta.l : prettyCode(fluidName)) : "Fluid"}: ${qtyText}`,
        });
        prog.style.setProperty("--progress-bar-fill", fcol);
        row.append(prog);
      }
      sec.append(row);

      if (seg && segCap > 0 && ownCap > 0 && (segCap !== ownCap || (seg.amt || 0) !== amt)) {
        const segAmt = seg.amt || 0;
        const segPct = Math.min(100, Math.round((segAmt / segCap) * 100));
        const segText = `Pipeline #${fl.seg}: ${fmtNum(segAmt)} / ${fmtNum(segCap)} (${segPct}%)`;
        const segProg = el("progress", {
          className: "cap-progress cap-progress-sm fluid-progress",
          value: String(segPct),
          max: "100",
          "aria-label": segText,
        });
        segProg.style.setProperty("--progress-bar-fill", fcol);
        sec.append(el("div", { className: "bar-row pipeline-row" },
          el("div", {
            className: "muted mono",
            title: `${segAmt.toLocaleString()} / ${segCap.toLocaleString()}`,
            textContent: segText,
          }),
          segProg,
        ));
      }
    }
    if (renderedAny) container.append(sec);
  }

  // --- 5b. Special Containers (Infinity, Linked, Proxy) ---
  if (d.inf) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Infinity Filter Configuration" }),
    );
    if (d.inf.rm) {
      sec.append(el("div", { className: "inv-badges" },
        el("span", { className: "badge badge-warn", textContent: "Remove unfiltered items" }),
      ));
    }
    if (d.inf.flt && d.inf.flt.length) {
      const chips = el("div", { className: "recipe-io" });
      for (const iflt of d.inf.flt) {
        const chip = signalChip({ name: iflt.name, type: "item", quality: iflt.quality }, prototypes, iconsBase);
        chip.append(el("span", { className: "mono muted", textContent: ` ${formatInfinityMode(iflt.mode, iflt.count)}` }));
        chips.append(chip);
      }
      sec.append(chips);
    }
    container.append(sec);
  }

  if (d.lid != null) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Linked Container" }),
      el("div", { className: "kv-grid" },
        el("span", { className: "kv-k", textContent: "Link ID" }),
        el("span", { className: "kv-v", textContent: `#${d.lid}` }),
      ),
    );
    container.append(sec);
  }

  if (d.prx) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Proxy Container Target" }),
    );
    if (d.prx.inv) {
      sec.append(el("div", { className: "kv-grid" },
        el("span", { className: "kv-k", textContent: "Target inventory" }),
        el("span", { className: "kv-v", textContent: prettyCode(d.prx.inv) }),
      ));
    }
    if (d.prx.x != null && d.prx.y != null) {
      const targetName = d.prx.n ? itemLabel(prototypes, "entity", d.prx.n) : "Target entity";
      sec.append(el("button", {
        type: "button",
        className: "jump-btn",
        onClick: () => onJump && onJump(d.prx.x, d.prx.y, d.prx.u),
      },
        el("span", { className: "recipe-io" },
          d.prx.n ? makeIcon(iconsBase, prototypes, "entity", d.prx.n, 18, "") : null,
          el("span", { textContent: targetName }),
        ),
        el("span", { className: "muted mono", textContent: `(${d.prx.x}, ${d.prx.y})` }),
      ));
    }
    container.append(sec);
  }

  // --- 6. Logistics & Roboports ---
  if (d.logi || d.sfilt || d.robo || d.rfb) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: d.robo ? "Roboport & Logistics" : "Logistics" }),
    );
    if (d.robo) {
      const kv = el("div", { className: "kv-grid" },
        el("span", { className: "kv-k", textContent: "Stationed logistic bots" }), el("span", { className: "kv-v", textContent: String(d.robo.sl) }),
        el("span", { className: "kv-k", textContent: "Stationed construction bots" }), el("span", { className: "kv-v", textContent: String(d.robo.sc) }),
        el("span", { className: "kv-k", textContent: "Charging / queued" }), el("span", { className: "kv-v", textContent: `${d.robo.chg} / ${d.robo.tchg}` }),
        el("span", { className: "kv-k", textContent: "Logistic / build radius" }), el("span", { className: "kv-v", textContent: `${d.robo.lr} / ${d.robo.cr}` }),
      );
      sec.append(kv);
      const net = ((surface && surface.logistic_networks) || []).find((n) => n.id === d.robo.net);
      if (net) {
        sec.append(el("div", {
          className: "muted mono",
          textContent: `Network #${net.id}: ${net.avail_logi}/${net.all_logi} logi · ${net.avail_const}/${net.all_const} const bots`,
        }));
      }
    }
    if (d.sfilt) {
      const sfn = Array.isArray(d.sfilt) ? d.sfilt[0] : d.sfilt;
      const sfq = Array.isArray(d.sfilt) ? d.sfilt[1] : null;
      sec.append(el("div", { className: "recipe-io" },
        el("span", { className: "muted", textContent: "Storage filter:" }),
        signalChip({ name: sfn, type: "item", quality: sfq }, prototypes, iconsBase),
      ));
    }

    const logiPoints = Array.isArray(d.logi) ? d.logi : [];
    const circuitSetReq =
      Boolean(d.cb?.flags?.includes("set_requests")) ||
      logiPoints.some((lp) => (lp.sec || []).some((s) => s.tp === "circuit_controlled"));
    if (d.rfb || circuitSetReq) {
      const lbadges = el("div", { className: "inv-badges" });
      if (d.rfb) {
        lbadges.append(el("span", { className: "badge badge-info", textContent: "Request from buffer chests" }));
      }
      if (circuitSetReq) {
        lbadges.append(el("span", { className: "badge badge-warn", textContent: "Requests set by circuit" }));
      }
      sec.append(lbadges);
    }

    for (const lp of logiPoints) {
      const isSecondaryTrashPoint =
        logiPoints.length > 1 && lp.mode === "active_provider" && !(lp.sec && lp.sec.length);
      const pBadges = el("div", { className: "inv-badges" });
      if (isSecondaryTrashPoint) {
        pBadges.append(el("span", { className: "badge badge-neutral", textContent: "Trash slots (auto-trashed to network)" }));
      } else {
        pBadges.append(el("span", { className: "badge badge-neutral", textContent: prettyCode(lp.mode) }));
      }
      if (lp.trash) pBadges.append(el("span", { className: "badge badge-warn", textContent: "Trash unrequested" }));
      if (lp.en === false) pBadges.append(el("span", { className: "badge badge-err", textContent: "Disabled" }));
      if (lp.net != null) pBadges.append(el("span", { className: "badge badge-neutral mono", textContent: `Network #${lp.net}` }));
      sec.append(pBadges);

      for (const s of lp.sec || []) {
        const sbox = el("div", { className: "sched-row" });
        const headRow = el("div", { className: "recipe-io" });
        const titleTxt = s.grp || (s.tp === "circuit_controlled" ? "Circuit requests" : "Manual requests");
        headRow.append(el("strong", { textContent: titleTxt }));
        if (s.act === false) headRow.append(el("span", { className: "badge badge-neutral", textContent: "Inactive" }));
        if (s.mult) headRow.append(el("span", { className: "badge badge-neutral mono", textContent: `×${s.mult}` }));
        if (s.tp === "circuit_controlled") {
          headRow.append(el("span", { className: "badge badge-warn", textContent: "Circuit" }));
        } else if (s.tp === "request_missing_materials_controlled") {
          headRow.append(el("span", { className: "badge badge-info", textContent: "Missing materials" }));
        } else if (s.tp) {
          headRow.append(el("span", { className: "badge badge-neutral", textContent: prettyCode(s.tp) }));
        }
        sbox.append(headRow);
        if (s.flt && s.flt.length) {
          const chips = el("div", { className: "recipe-io" });
          for (const lf of s.flt) {
            const chip = signalChip(lf, prototypes, iconsBase);
            chip.append(el("span", { className: "mono muted", textContent: ` ${formatLogisticRange(lf.min, lf.max)}` }));
            if (lf.imp) {
              chip.append(el("span", { className: "badge badge-neutral", textContent: `from ${prettyCode(lf.imp)}` }));
            }
            chips.append(chip);
          }
          sbox.append(chips);
        }
        sec.append(sbox);
      }
    }
    container.append(sec);
  }

  // --- 7. Inserters, Splitters, Undergrounds, Loaders, Mining Drills, Energy/Heat ---
  if (d.ins || d.sp_in || d.sp_out || d.sp_f || d.ug || d.ld_t || d.flt || d.mt || d.en != null || d.tmp != null) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Configuration" }),
    );
    const kv = el("div", { className: "kv-grid" });
    if (d.ug) { kv.append(el("span", { className: "kv-k", textContent: "Underground mode" }), el("span", { className: "kv-v", textContent: d.ug })); }
    if (d.sp_in) { kv.append(el("span", { className: "kv-k", textContent: "Input priority" }), el("span", { className: "kv-v", textContent: d.sp_in })); }
    if (d.sp_out) { kv.append(el("span", { className: "kv-k", textContent: "Output priority" }), el("span", { className: "kv-v", textContent: d.sp_out })); }
    if (d.ld_t) { kv.append(el("span", { className: "kv-k", textContent: "Loader direction" }), el("span", { className: "kv-v", textContent: d.ld_t })); }
    if (d.ins && d.ins.ss) { kv.append(el("span", { className: "kv-k", textContent: "Stack size override" }), el("span", { className: "kv-v", textContent: String(d.ins.ss) })); }
    if (d.ins && d.ins.fm) { kv.append(el("span", { className: "kv-k", textContent: "Filter mode" }), el("span", { className: "kv-v", textContent: d.ins.fm })); }
    if (d.fm) { kv.append(el("span", { className: "kv-k", textContent: "Filter mode" }), el("span", { className: "kv-v", textContent: d.fm })); }
    if (d.mt) { kv.append(el("span", { className: "kv-k", textContent: "Mining target" }), el("span", { className: "kv-v", textContent: prettyCode(d.mt) })); }
    if (d.en != null) {
      const capStr = d.ecap ? ` / ${fmtNum(d.ecap / 1e6)} MJ` : "";
      kv.append(el("span", { className: "kv-k", textContent: "Stored energy" }), el("span", { className: "kv-v", textContent: `${fmtNum(d.en / 1e6)} MJ${capStr}` }));
    }
    if (d.tmp != null) { kv.append(el("span", { className: "kv-k", textContent: "Temperature" }), el("span", { className: "kv-v", textContent: `${d.tmp}°C` })); }
    if (kv.childElementCount > 0) sec.append(kv);

    if (d.sp_f) {
      sec.append(el("div", { className: "recipe-io" },
        el("span", { className: "muted", textContent: "Splitter filter:" }),
        signalChip(d.sp_f, prototypes, iconsBase),
      ));
    }
    const filters = (d.ins && d.ins.flt) || d.flt;
    if (filters && filters.length) {
      const chips = el("div", { className: "recipe-io" });
      for (const f of filters) chips.append(signalChip(f, prototypes, iconsBase));
      sec.append(chips);
    }
    container.append(sec);
  }

  // --- 8. Train Stop & Train Schedule / Interrupts ---
  if (proto.t === "train-stop" || d.tid != null) {
    if (proto.t === "train-stop") {
      const sec = el("section", { className: "insp-section" },
        el("h3", { textContent: "Train Station" }),
        el("div", { className: "kv-grid" },
          el("span", { className: "kv-k", textContent: "Trains assigned" }),
          el("span", { className: "kv-v", textContent: d.tl != null ? `${d.tc || 0} / ${d.tl}` : `${d.tc || 0} (no limit)` }),
          el("span", { className: "kv-k", textContent: "Priority" }),
          el("span", { className: "kv-v", textContent: String(d.tp ?? 50) }),
        ),
      );
      container.append(sec);
    }

    const train = d.tid != null && surface && surface.trains ? surface.trains[String(d.tid)] : null;
    if (train) {
      const sec = el("section", { className: "insp-section" },
        el("h3", {},
          el("span", { textContent: `Train #${train.id}${train.grp ? ` · ${train.grp}` : ""}` }),
          el("span", { className: `badge ${train.man ? "badge-warn" : "badge-info"}`, textContent: train.man ? "Manual" : prettyCode(train.state) }),
        ),
      );
      if (Array.isArray(train.car_list) && train.car_list.length > 0) {
        sec.append(el("div", {
          className: "muted",
          textContent: `Consist (${train.car_list.length} carriage${train.car_list.length === 1 ? "" : "s"})`,
        }));
        const consistList = el("ol", { className: "train-consist" });
        train.car_list.forEach((car, idx) => {
          const [cu, cname, ctype, cx, cy] = car;
          const isCurrent = Boolean(u && cu === u);
          const shortRole = CARRIAGE_SHORT_LABELS[ctype] || prettyCode(cname);
          const fullLabel = itemLabel(prototypes, "entity", cname);
          const btn = el("button", {
            type: "button",
            className: `carriage-btn${isCurrent ? " is-current" : ""}`,
            "aria-current": isCurrent ? "true" : null,
            title: `#${idx + 1} ${fullLabel} (${cx}, ${cy})${isCurrent ? " — selected" : " — click to inspect"}`,
            onClick: () => {
              if (!isCurrent && onJump) onJump(cx, cy, cu);
            },
          },
            makeIcon(iconsBase, prototypes, "entity", cname, 20, ""),
            el("span", { className: "carriage-idx mono", textContent: `#${idx + 1}` }),
            el("span", { className: "carriage-role", textContent: shortRole }),
          );
          consistList.append(el("li", {}, btn));
        });
        sec.append(consistList);
      }
      if (train.it && train.it.length) {
        sec.append(el("div", { className: "muted", textContent: "Total Train Cargo" }));
        sec.append(renderInventoryGrid({ it: train.it }, prototypes, iconsBase));
      }
      if (train.fl && Object.keys(train.fl).length) {
        const chips = el("div", { className: "recipe-io" });
        for (const [fn, amt] of Object.entries(train.fl)) {
          chips.append(el("span", { className: "io-chip" },
            makeIcon(iconsBase, prototypes, "fluid", fn, 16, ""),
            `${itemLabel(prototypes, "fluid", fn)}: ${fmtNum(amt)}`,
          ));
        }
        sec.append(chips);
      }
      if (train.sched && train.sched.recs && train.sched.recs.length) {
        sec.append(el("div", { className: "muted", textContent: "Schedule" }));
        train.sched.recs.forEach((r, idx) => {
          const isCur = train.sched.cur === idx + 1;
          const row = el("div", { className: `sched-row${isCur ? " current" : ""}` });
          const stTitle = el("strong");
          if (r.st) renderRichTextDOM(stTitle, r.st, iconsBase, iconPaths);
          else stTitle.textContent = r.temp ? "Temporary rail stop" : "Rail target";
          if (r.intr) stTitle.append(el("span", { className: "badge badge-info", textContent: "Interrupt" }));
          row.append(stTitle);
          if (r.wait && r.wait.length) {
            row.append(el("div", {
              className: "muted",
              textContent: r.wait.map((w) => renderWaitConditionText(w, prototypes)).join(" · "),
            }));
          }
          sec.append(row);
        });
      }
      if (train.sched && train.sched.intrs && train.sched.intrs.length) {
        const det = el("details", { className: "insp-details" });
        det.append(el("summary", { textContent: `Interrupts (${train.sched.intrs.length})` }));
        for (const ir of train.sched.intrs) {
          const row = el("div", { className: "sched-row" },
            el("strong", { textContent: ir.name || "Interrupt" }),
            ir.conds ? el("div", { className: "muted", textContent: `If: ${ir.conds.map((w) => renderWaitConditionText(w, prototypes)).join(", ")}` }) : null,
            ir.targets ? el("div", { className: "muted", textContent: `Go to: ${ir.targets.map((t) => t.st || "rail").join(" → ")}` }) : null,
          );
          det.append(row);
        }
        sec.append(det);
      }
      container.append(sec);
    }
  }

  // --- 9. Combinators & Circuit / Logistic Control Behavior ---
  if (d.cb) {
    const cb = d.cb;
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: `Circuit Control (${prettyCode(cb.tp)})` }),
    );

    if (cb.tp === "arithmetic_combinator") {
      const box = el("div", { className: "cb-expr" });
      if (cb.a) box.append(signalChip(cb.a, prototypes, iconsBase));
      else box.append(el("span", { textContent: String(cb.a_c ?? 0) }));
      box.append(el("strong", { textContent: cb.op || "*" }));
      if (cb.b) box.append(signalChip(cb.b, prototypes, iconsBase));
      else box.append(el("span", { textContent: String(cb.b_c ?? 0) }));
      box.append(el("span", { className: "io-arrow", textContent: "→" }));
      if (cb.o) box.append(signalChip(cb.o, prototypes, iconsBase));
      sec.append(box);
    } else if (cb.tp === "decider_combinator") {
      if (cb.conds && cb.conds.length) {
        sec.append(el("div", { className: "muted", textContent: "Conditions" }));
        cb.conds.forEach((c, idx) => {
          const row = renderConditionExpr(c, prototypes, iconsBase);
          if (idx > 0) row.prepend(el("span", { className: "badge badge-neutral", textContent: (c.ct || "or").toUpperCase() }));
          sec.append(row);
        });
      }
      if (cb.outs && cb.outs.length) {
        sec.append(el("div", { className: "muted", textContent: "Outputs" }));
        const outsBox = el("div", { className: "recipe-io" });
        for (const o of cb.outs) {
          const chip = signalChip(o.sig, prototypes, iconsBase);
          chip.append(el("span", { className: "muted mono", textContent: o.copy ? " (input)" : ` = ${o.c ?? 1}` }));
          outsBox.append(chip);
        }
        sec.append(outsBox);
      }
      if (cb.else_outs && cb.else_outs.length) {
        sec.append(el("div", { className: "muted", textContent: "Else Outputs (2.1)" }));
        const ebox = el("div", { className: "recipe-io" });
        for (const o of cb.else_outs) {
          const chip = signalChip(o.sig, prototypes, iconsBase);
          chip.append(el("span", { className: "muted mono", textContent: o.copy ? " (input)" : ` = ${o.c ?? 1}` }));
          ebox.append(chip);
        }
        sec.append(ebox);
      }
    } else if (cb.tp === "constant_combinator") {
      sec.append(el("div", { className: "muted", textContent: cb.en === false ? "Turned OFF" : "Turned ON" }));
      for (const s of cb.sec || []) {
        const sbox = el("div", { className: "sched-row" });
        if (s.grp) sbox.append(el("strong", { textContent: s.grp }));
        const chips = el("div", { className: "recipe-io" });
        for (const lf of s.flt || []) {
          const chip = signalChip(lf, prototypes, iconsBase);
          chip.append(el("span", { className: "mono", textContent: ` = ${fmtNum(lf.min ?? 0)}` }));
          chips.append(chip);
        }
        sbox.append(chips);
        sec.append(sbox);
      }
    } else if (cb.tp === "selector_combinator") {
      sec.append(el("div", { className: "cb-expr", textContent: `Operation: ${cb.op || "select"}` }));
    }

    if (cb.c_en && cb.c_cond) {
      sec.append(el("div", { className: "muted", textContent: "Enable / Disable (Circuit)" }));
      sec.append(renderConditionExpr(cb.c_cond, prototypes, iconsBase));
    }
    if (cb.l_en && cb.l_cond) {
      sec.append(el("div", { className: "muted", textContent: "Enable / Disable (Logistic)" }));
      sec.append(renderConditionExpr(cb.l_cond, prototypes, iconsBase));
    }
    if (cb.flags && cb.flags.length) {
      const fbox = el("div", { className: "recipe-io" });
      for (const fl of cb.flags) fbox.append(el("span", { className: "badge badge-info", textContent: prettyCode(fl) }));
      sec.append(fbox);
    }
    if (cb.mode) {
      sec.append(el("div", { className: "muted", textContent: `Mode: ${prettyCode(cb.mode)}` }));
    }
    if (cb.read) {
      sec.append(el("div", { className: "muted", textContent: `Read mode: ${prettyCode(cb.read)}` }));
    }
    if (cb.sigs && cb.sigs.length) {
      sec.append(el("div", { className: "muted", textContent: "Active Output Signals (last tick)" }));
      const sbox = el("div", { className: "recipe-io" });
      for (const sr of cb.sigs) {
        const [sname, cnt, stype, sq] = sr;
        const chip = signalChip({ name: sname, type: stype || "item", quality: sq }, prototypes, iconsBase);
        chip.append(el("span", { className: "mono", textContent: ` = ${fmtNum(cnt)}` }));
        sbox.append(chip);
      }
      sec.append(sbox);
    }
    container.append(sec);
  }

  // --- 10. Wire Connections (Clickable Jumps!) ---
  if (d.wires && d.wires.length) {
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: `Connected Wires (${d.wires.length})` }),
    );
    const list = el("ul", { className: "link-list" });
    for (const nw of d.wires.slice(0, 20)) {
      const [tu, wt, tx, ty, tname] = nw;
      const btn = el("button", {
        type: "button",
        className: "jump-btn",
        onClick: () => onJump(tx, ty, tu),
      },
        el("span", { className: "recipe-io" },
          el("span", { className: `wire-dot ${WIRE_CLASSES[wt] || "copper"}`, title: WIRE_LABELS[wt] || "Wire" }),
          el("span", { textContent: prettyCode(tname) }),
        ),
        el("span", { className: "muted mono", textContent: `(${tx}, ${ty})` }),
      );
      list.append(el("li", {}, btn));
    }
    sec.append(list);
    container.append(sec);
  }
}
