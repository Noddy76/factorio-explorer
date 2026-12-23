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

const WIRE_LABELS = ["Red wire", "Green wire", "Copper wire"];
const WIRE_CLASSES = ["red", "green", "copper"];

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
  if (cat === "fluid" && prototypes.fluids[name]) return prototypes.fluids[name].l;
  if (cat === "recipe" && prototypes.recipes[name]) return prototypes.recipes[name].l;
  if (cat === "virtual" && prototypes.signals[name]) return prototypes.signals[name].l;
  if (cat === "quality" && prototypes.qualities[name]) return prototypes.qualities[name].l;
  if (prototypes.items[name]) return prototypes.items[name].l;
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

function renderInventoryGrid(inv, prototypes, iconsBase) {
  const frag = document.createDocumentFragment();
  if (inv.it && inv.it.length) {
    const grid = el("div", { className: "inv-grid" });
    for (const row of inv.it) {
      const [name, count, quality] = row;
      const label = itemLabel(prototypes, "item", name);
      const qSuffix = quality ? ` (${quality})` : "";
      const slot = el("div", {
        className: "inv-slot",
        title: `${label}${qSuffix} × ${count.toLocaleString()}`,
      });
      slot.append(makeIcon(iconsBase, prototypes, "item", name, 32, label));
      slot.append(el("span", { className: "inv-count", textContent: fmtNum(count) }));
      if (quality && prototypes.qualities[quality]) {
        const dot = el("span", { className: "inv-qual", title: quality });
        dot.style.background = prototypes.qualities[quality].c;
        slot.append(dot);
      }
      grid.append(slot);
    }
    frag.append(grid);
  }
  const metaParts = [];
  if (inv.sz) {
    if (inv.bar != null) metaParts.push(`Bar limit: ${inv.bar} / ${inv.sz} slots`);
    else metaParts.push(`${inv.sz} slots`);
  }
  if (metaParts.length) {
    frag.append(el("div", { className: "muted", textContent: metaParts.join(" · ") }));
  }
  if (inv.flt && inv.flt.length) {
    const det = el("details", { className: "insp-details" });
    det.append(el("summary", { textContent: `Slot filters (${inv.flt.length})` }));
    const chips = el("div", { className: "recipe-io" });
    for (const f of inv.flt.slice(0, 30)) {
      chips.append(signalChip(f, prototypes, iconsBase));
    }
    det.append(chips);
    frag.append(det);
  }
  return frag;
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
  const { prototypes, surface, iconsBase, routes, onClose, onJump, onCopyLink, onHighlightRecipe } = ctx;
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
    const order = ["mod", "chest", "in", "out", "fuel", "burnt", "trash", "dump", "ammo", "robot", "mat", "rocket"];
    for (const key of order) {
      const inv = d.inv[key];
      if (!inv) continue;
      const sec = el("section", { className: "insp-section" },
        el("h3", { textContent: INV_LABELS[key] || key }),
        renderInventoryGrid(inv, prototypes, iconsBase),
      );
      container.append(sec);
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
    const sec = el("section", { className: "insp-section" },
      el("h3", { textContent: "Fluids" }),
    );
    const segs = surface.fluid_segments || {};
    for (const fl of d.fl) {
      const seg = fl.seg != null ? segs[String(fl.seg)] : null;
      const fname = fl.name || (seg && seg.name) || fl.filt;
      if (!fname) continue;
      const fmeta = prototypes.fluids[fname];
      const fcol = fmeta ? fmeta.c : "#38bdf8";
      const amt = fl.amt != null ? fl.amt : (seg ? seg.amt : 0);
      const cap = fl.cap || (seg && seg.cap) || 0;
      const temp = fl.temp != null ? fl.temp : (seg ? seg.temp : null);
      const pct = cap > 0 ? Math.min(100, Math.round((amt / cap) * 100)) : 0;

      const fill = el("div", { className: "bar-fill" });
      fill.style.width = `${pct}%`;
      fill.style.background = fcol;

      const row = el("div", { className: "bar-row" },
        el("div", { className: "bar-label" },
          el("span", { className: "recipe-io" },
            makeIcon(iconsBase, prototypes, "fluid", fname, 18, ""),
            el("strong", { textContent: fmeta ? fmeta.l : prettyCode(fname) }),
            temp != null ? el("span", { className: "muted mono", textContent: `${Math.round(temp)}°C` }) : null,
          ),
          el("span", { className: "mono", textContent: cap > 0 ? `${fmtNum(amt)} / ${fmtNum(cap)}` : fmtNum(amt) }),
        ),
        cap > 0 ? el("div", { className: "bar-track" }, fill) : null,
      );
      sec.append(row);

      if (seg && fl.amt != null && seg.cap && seg.cap !== fl.cap) {
        sec.append(el("div", {
          className: "muted mono",
          textContent: `Pipeline #${fl.seg}: ${fmtNum(seg.amt)} / ${fmtNum(seg.cap)}`,
        }));
      }
    }
    container.append(sec);
  }

  // --- 6. Logistics & Roboports ---
  if (d.logi || d.sfilt || d.robo) {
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
      const net = (surface.logistic_networks || []).find((n) => n.id === d.robo.net);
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
    for (const lp of d.logi || []) {
      const meta = [prettyCode(lp.mode)];
      if (lp.trash) meta.push("Trash unrequested");
      if (lp.en === false) meta.push("Disabled");
      if (lp.net != null) meta.push(`Network #${lp.net}`);
      sec.append(el("div", { className: "muted", textContent: meta.join(" · ") }));
      for (const s of lp.sec || []) {
        const sbox = el("div", { className: "sched-row" });
        const headText = `${s.grp || "Manual section"}${s.act === false ? " (inactive)" : ""}${s.mult ? ` ×${s.mult}` : ""}`;
        sbox.append(el("strong", { textContent: headText }));
        if (s.flt && s.flt.length) {
          const chips = el("div", { className: "recipe-io" });
          for (const lf of s.flt) {
            const chip = signalChip(lf, prototypes, iconsBase);
            const range = lf.max != null ? `${lf.min ?? 0}–${lf.max}` : `${lf.min ?? 0}+`;
            chip.append(el("span", { className: "mono muted", textContent: ` ${range}` }));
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

    const train = d.tid != null && surface.trains ? surface.trains[String(d.tid)] : null;
    if (train) {
      const sec = el("section", { className: "insp-section" },
        el("h3", {},
          el("span", { textContent: `Train #${train.id}${train.grp ? ` · ${train.grp}` : ""}` }),
          el("span", { className: `badge ${train.man ? "badge-warn" : "badge-info"}`, textContent: train.man ? "Manual" : prettyCode(train.state) }),
        ),
      );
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
