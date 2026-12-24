/**
 * Factoriopedia Catalog & Indexing Engine (pure ES module, Node-testable).
 *
 * Indexes items, fluids, recipes, crafting machines, and resources from the split
 * immutable prototypes + dynamic save-state payloads into a single unified Factorio 2.0-style
 * catalog:
 * - Placed machines merge 1:1 into their place-item entries.
 * - Resource deposits fold into the item/fluid entries they yield.
 * - Primary-product recipes & unbarreling recipes fold into their item/fluid pages
 *   partitioned into Primary, Other/Byproduct, and Unbarreling tiers.
 * - True multi-output process recipes (no main_product and distinct process name)
 *   appear inline in the unified catalog under their Factorio item group & subgroup.
 * - Void/disposal recipes fold onto their input items when Show Hidden / Void is active.
 * - resolveTarget(type, name) preserves 100% backwards compatibility for all deep links.
 */

const TYPE_PRIORITY = {
  item: 0,
  fluid: 1,
  recipe: 2,
  machine: 3,
  resource: 4,
};

function cmpOrder(aOrd, bOrd, aLoc, bLoc, aName, bName) {
  const oa = aOrd || "zzz";
  const ob = bOrd || "zzz";
  if (oa !== ob) return oa < ob ? -1 : 1;
  const la = (aLoc || "").toLowerCase();
  const lb = (bLoc || "").toLowerCase();
  if (la !== lb) return la.localeCompare(lb);
  return (aName || "").localeCompare(bName || "");
}

function prettySlug(slug) {
  return String(slug || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function isUnbarrelRecipe(rec) {
  return Boolean(rec && rec.sg === "empty-barrel");
}

function scoreTextMatch(tokens, rawQ, slugQ, loc, nm, ext) {
  let tokenRank = 0;
  let allInName = true;
  for (const tok of tokens) {
    if (loc === tok || nm === tok) {
      tokenRank += 0;
    } else if (loc.startsWith(tok) || nm.startsWith(tok)) {
      tokenRank += 1;
    } else if (loc.includes(` ${tok}`) || loc.includes(`-${tok}`) || nm.includes(`-${tok}`)) {
      tokenRank += 2;
    } else if (loc.includes(tok) || nm.includes(tok)) {
      tokenRank += 3;
    } else if (ext.includes(tok)) {
      tokenRank += 5;
      allInName = false;
    } else {
      return null;
    }
  }

  let fullTier = 3;
  if (loc === rawQ || nm === rawQ || nm === slugQ) fullTier = 0;
  else if (loc.startsWith(rawQ) || nm.startsWith(rawQ) || nm.startsWith(slugQ)) fullTier = 1;
  else if (loc.includes(rawQ) || nm.includes(rawQ) || nm.includes(slugQ)) fullTier = 2;
  else if (allInName) fullTier = 2.5;

  return { fullTier, tokenRank };
}

/**
 * Create an indexed Factoriopedia catalog from immutable prototypes and per-save state.
 */
export function createPediaCatalog(proto, saveState = {}) {
  const items = proto.items || {};
  const recipes = proto.recipes || {};
  const machines = proto.machines || {};
  const resources = proto.resources || {};
  const technologies = proto.technologies || {};
  const modules = proto.modules || {};
  const beacons = proto.beacons || {};
  const itemGroups = proto.item_groups || [];
  const itemSubgroups = proto.item_subgroups || {};
  const rawPumpableList = Array.isArray(proto.pumpable_fluids) && proto.pumpable_fluids.length
    ? proto.pumpable_fluids
    : ["water"];
  const pumpableFluidKeys = new Set(
    rawPumpableList.map((f) => (String(f).includes(":") ? String(f) : `fluid:${f}`)),
  );
  const hasOffshorePump = Object.values(machines).some((m) => m.et === "offshore-pump");

  const researchedTechs = new Set(saveState.researched_techs || []);
  const enabledRecipes = new Set(saveState.enabled_recipes || []);
  const unlockedMachines = new Set(saveState.unlocked_machines || []);
  const recipeProdBonuses = new Map(
    Object.entries(saveState.recipe_productivity_bonuses || {}).map(([k, v]) => [k, Number(v) || 0]),
  );

  // --- Groups & Subgroups ordering ---
  const groupByName = new Map();
  const groupRank = new Map();
  const groups = itemGroups.map((g, idx) => {
    const rec = { n: g.n, l: g.l || prettySlug(g.n), o: g.o || "", i: g.i || null, rank: idx };
    groupByName.set(rec.n, rec);
    groupRank.set(rec.n, idx);
    return rec;
  });

  const fallbackGroupName = groupByName.has("other") ? "other" : (groups[groups.length - 1]?.n || "other");
  if (!groupByName.has(fallbackGroupName)) {
    const otherRec = { n: fallbackGroupName, l: "Unsorted", o: "zzz", i: null, rank: groups.length };
    groupByName.set(otherRec.n, otherRec);
    groupRank.set(otherRec.n, otherRec.rank);
    groups.push(otherRec);
  }

  const subgroupByName = new Map();
  for (const [sgName, sg] of Object.entries(itemSubgroups)) {
    const gName = groupByName.has(sg.g) ? sg.g : fallbackGroupName;
    subgroupByName.set(sgName, {
      n: sgName,
      g: gName,
      o: sg.o || "",
      r: sg.r ?? 999999,
    });
  }

  function resolveGroupForSubgroup(sgName) {
    if (!sgName) return fallbackGroupName;
    const sg = subgroupByName.get(sgName);
    return sg ? sg.g : fallbackGroupName;
  }

  function subgroupSortTuple(sgName) {
    const sg = sgName ? subgroupByName.get(sgName) : null;
    const gName = sg ? sg.g : fallbackGroupName;
    const gRank = groupRank.has(gName) ? groupRank.get(gName) : 999999;
    const sOrder = sg ? sg.o || "zzz" : "zzz";
    const sRank = sg ? sg.r : 999999;
    return { gName, gRank, sOrder, sRank, sgName: sgName || "unsorted" };
  }

  function cmpSubgroup(aSg, bSg) {
    const ta = subgroupSortTuple(aSg);
    const tb = subgroupSortTuple(bSg);
    if (ta.gRank !== tb.gRank) return ta.gRank - tb.gRank;
    if (ta.sOrder !== tb.sOrder) return ta.sOrder < tb.sOrder ? -1 : 1;
    if (ta.sRank !== tb.sRank) return ta.sRank - tb.sRank;
    return ta.sgName.localeCompare(tb.sgName);
  }

  // --- Core relationship indexes ---
  /** @type {Map<string, string[]>} itemKey -> recipe names producing it */
  const producedBy = new Map();
  /** @type {Map<string, string[]>} itemKey -> recipe names consuming it */
  const usedIn = new Map();
  /** @type {Map<string, string[]>} category -> machine names */
  const machinesByCategory = new Map();
  /** @type {Map<string, string[]>} recipeName -> compatible machine names */
  const machinesByRecipe = new Map();
  /** @type {Map<string, string[]>} machineName -> craftable recipe names */
  const recipesByMachine = new Map();
  /** @type {Map<string, string[]>} itemKey -> resource names yielding it */
  const minedFrom = new Map();
  /** @type {Map<string, string[]>} resourceName -> compatible drill machine names */
  const drillsByResource = new Map();
  /** @type {Map<string, string[]>} itemKey -> deduped unlock tech names */
  const itemUnlockTechs = new Map();
  /** @type {Map<string, string>} itemName -> machineName */
  const placedMachineByItem = new Map();
  /** @type {Map<string, string[]>} itemName -> beacon names */
  const beaconsByPlaceItem = new Map();
  /** @type {Map<string, string[]>} fuelCategory -> burner machine names */
  const fuelConsumers = new Map();
  /** @type {Map<string, string[]>} itemKey (burnt result) -> source fuel itemKeys */
  const burntFrom = new Map();
  /** @type {Map<string, string[]>} itemKey (rocket launch output) -> source launch itemKeys */
  const rocketLaunchFrom = new Map();
  /** @type {Map<string, object>} itemName -> module prototype */
  const moduleByItem = new Map(Object.entries(modules));

  // Partitioned recipe ownership indexes
  /** @type {Map<string, string>} recipeName -> primary itemKey */
  const primaryOwnerByRecipe = new Map();
  /** @type {Set<string>} standalone multi-output process recipe names */
  const standaloneProcesses = new Set();
  /** @type {Map<string, string[]>} itemKey -> primary non-void, non-unbarrel recipe names */
  const primaryRecipesByItem = new Map();
  /** @type {Map<string, string[]>} itemKey -> secondary/byproduct/multi-output recipe names */
  const otherRecipesByItem = new Map();
  /** @type {Map<string, string[]>} itemKey -> empty-barrel recipe names */
  const unbarrelRecipesByItem = new Map();
  /** @type {Map<string, string[]>} itemKey -> void/disposal recipe names consuming this item */
  const disposalByItem = new Map();

  function pushMap(map, key, val) {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(val);
  }

  // 1. Index machines -> categories, place items, fuel consumers
  const fluidFuelMachines = [];
  for (const [mName, m] of Object.entries(machines)) {
    for (const cat of m.cats || []) {
      pushMap(machinesByCategory, cat, mName);
    }
    if (m.pi && !placedMachineByItem.has(m.pi)) {
      placedMachineByItem.set(m.pi, mName);
    }
    if (m.es === "burner") {
      for (const fcat of m.fc || []) {
        pushMap(fuelConsumers, fcat, mName);
      }
    } else if (m.es === "fluid" && m.bf) {
      fluidFuelMachines.push(mName);
    }
  }

  // Also map item.pr -> machine, burnt results, rocket launch outputs
  for (const it of Object.values(items)) {
    if (it.k === "item" && it.pr && machines[it.pr]) {
      placedMachineByItem.set(it.n, it.pr);
    }
    if (it.k === "item" && it.br) {
      pushMap(burntFrom, `item:${it.br}`, `${it.k}:${it.n}`);
    }
    if (it.k === "item" && Array.isArray(it.rlp)) {
      for (const rp of it.rlp) {
        if (!rp || !rp.name) continue;
        pushMap(rocketLaunchFrom, `${rp.type || "item"}:${rp.name}`, `item:${it.n}`);
      }
    }
  }

  for (const [bName, b] of Object.entries(beacons)) {
    const keys = new Set();
    if (b.pi) keys.add(b.pi);
    if (items[`item:${bName}`]) keys.add(bName);
    for (const pi of keys) {
      pushMap(beaconsByPlaceItem, pi, bName);
    }
  }

  function cmpMachines(aName, bName) {
    const ma = machines[aName];
    const mb = machines[bName];
    if (!ma || !mb) return aName.localeCompare(bName);
    if (ma.h !== mb.h) return ma.h - mb.h;
    const ua = unlockedMachines.has(aName) ? 0 : 1;
    const ub = unlockedMachines.has(bName) ? 0 : 1;
    if (ua !== ub) return ua - ub;
    if (ma.sp !== mb.sp) return ma.sp - mb.sp;
    return cmpOrder(ma.o, mb.o, ma.l, mb.l, ma.n, mb.n);
  }

  for (const arr of fuelConsumers.values()) arr.sort(cmpMachines);
  fluidFuelMachines.sort(cmpMachines);
  for (const arr of burntFrom.values()) {
    arr.sort((aKey, bKey) => {
      const ia = items[aKey];
      const ib = items[bKey];
      const fa = ia?.fv || Number.POSITIVE_INFINITY;
      const fb = ib?.fv || Number.POSITIVE_INFINITY;
      if (fa !== fb) return fa - fb;
      return (ia?.l || aKey).localeCompare(ib?.l || bKey);
    });
  }

  // 2. Index recipes -> producedBy, usedIn, machinesByRecipe, recipesByMachine, and ownership partitions
  for (const [rName, rec] of Object.entries(recipes)) {
    const seenIn = new Set();
    for (const ing of rec.in || []) {
      const ik = `${ing.k}:${ing.n}`;
      if (seenIn.has(ik)) continue;
      seenIn.add(ik);
      pushMap(usedIn, ik, rName);
      if (rec.v && items[ik]) {
        pushMap(disposalByItem, ik, rName);
      }
    }

    const outs = rec.out || [];
    const seenOut = new Set();
    for (const prod of outs) {
      const pk = `${prod.k}:${prod.n}`;
      if (seenOut.has(pk)) continue;
      seenOut.add(pk);
      pushMap(producedBy, pk, rName);
    }

    // Ownership partitioning for non-void recipes
    if (!rec.v) {
      if (isUnbarrelRecipe(rec)) {
        for (const pk of seenOut) {
          if (items[pk]) pushMap(unbarrelRecipesByItem, pk, rName);
        }
      } else {
        let ownerKey = null;
        if (rec.mpr) {
          const mp = outs.find((p) => p.n === rec.mpr);
          const cand = mp
            ? `${mp.k}:${mp.n}`
            : items[`item:${rec.mpr}`]
              ? `item:${rec.mpr}`
              : items[`fluid:${rec.mpr}`]
                ? `fluid:${rec.mpr}`
                : null;
          if (cand && items[cand]) ownerKey = cand;
        } else if (outs.length === 1) {
          const cand = `${outs[0].k}:${outs[0].n}`;
          if (items[cand]) ownerKey = cand;
        } else if (outs.length >= 2) {
          const rLoc = (rec.l || "").trim().toLowerCase();
          if (rLoc) {
            const matchedOut = outs.find((p) => {
              const it = items[`${p.k}:${p.n}`];
              return it && (it.l || "").trim().toLowerCase() === rLoc;
            });
            if (matchedOut) ownerKey = `${matchedOut.k}:${matchedOut.n}`;
          }
        }

        if (ownerKey) {
          primaryOwnerByRecipe.set(rName, ownerKey);
          pushMap(primaryRecipesByItem, ownerKey, rName);
          for (const pk of seenOut) {
            if (pk !== ownerKey && items[pk]) {
              pushMap(otherRecipesByItem, pk, rName);
            }
          }
        } else {
          standaloneProcesses.add(rName);
          for (const pk of seenOut) {
            if (items[pk]) pushMap(otherRecipesByItem, pk, rName);
          }
        }
      }
    }

    const machSet = new Set();
    for (const cat of rec.cats || [rec.pc]) {
      const mList = machinesByCategory.get(cat);
      if (!mList) continue;
      for (const mName of mList) {
        const m = machines[mName];
        if (
          !m ||
          m.et === "mining-drill" ||
          m.et === "offshore-pump" ||
          m.et === "generator" ||
          m.et === "fusion-generator"
        ) {
          continue;
        }
        machSet.add(mName);
      }
    }
    const sortedMachs = [...machSet].sort(cmpMachines);
    machinesByRecipe.set(rName, sortedMachs);
    for (const mName of sortedMachs) {
      pushMap(recipesByMachine, mName, rName);
    }
  }

  function cmpRecipes(aName, bName) {
    const ra = recipes[aName];
    const rb = recipes[bName];
    if (!ra || !rb) return aName.localeCompare(bName);
    if (ra.h !== rb.h) return ra.h - rb.h;
    if (ra.v !== rb.v) return ra.v - rb.v;
    const ea = enabledRecipes.has(aName) ? 0 : 1;
    const eb = enabledRecipes.has(bName) ? 0 : 1;
    if (ea !== eb) return ea - eb;
    return cmpOrder(ra.o, rb.o, ra.l, rb.l, ra.n, rb.n);
  }

  for (const arr of producedBy.values()) arr.sort(cmpRecipes);
  for (const arr of usedIn.values()) arr.sort(cmpRecipes);
  for (const arr of recipesByMachine.values()) arr.sort(cmpRecipes);
  for (const arr of primaryRecipesByItem.values()) arr.sort(cmpRecipes);
  for (const arr of otherRecipesByItem.values()) arr.sort(cmpRecipes);
  for (const arr of unbarrelRecipesByItem.values()) arr.sort(cmpRecipes);
  for (const arr of disposalByItem.values()) arr.sort(cmpRecipes);

  // 3. Index resources -> minedFrom, drillsByResource
  for (const [resName, res] of Object.entries(resources)) {
    for (const prod of res.out || []) {
      const pk = `${prod.k}:${prod.n}`;
      let arr = minedFrom.get(pk);
      if (!arr) {
        arr = [];
        minedFrom.set(pk, arr);
      }
      if (!arr.includes(resName)) arr.push(resName);
    }
    const catMachs = machinesByCategory.get(res.cat) || [];
    const drills = catMachs
      .filter((mName) => machines[mName]?.et === "mining-drill")
      .sort(cmpMachines);
    drillsByResource.set(resName, drills);
  }

  // 4. Index itemUnlockTechs (deduped union across non-hidden, non-void producing recipes + placed machine techs)
  for (const [itemKey, it] of Object.entries(items)) {
    const prodRecs = producedBy.get(itemKey) || [];
    const techSet = new Set();
    for (const rName of prodRecs) {
      const rec = recipes[rName];
      if (!rec || rec.h || rec.v) continue;
      for (const tn of rec.ut || []) {
        if (technologies[tn]) techSet.add(tn);
      }
    }
    if (it.k === "item") {
      const pmName = placedMachineByItem.get(it.n);
      const pm = pmName ? machines[pmName] : null;
      if (pm) {
        for (const tn of pm.ut || []) {
          if (technologies[tn]) techSet.add(tn);
        }
      }
    }
    const sortedTechs = [...techSet].sort((a, b) => {
      const ra = researchedTechs.has(a) ? 0 : 1;
      const rb = researchedTechs.has(b) ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return (technologies[a]?.l || a).localeCompare(technologies[b]?.l || b);
    });
    itemUnlockTechs.set(itemKey, sortedTechs);
  }

  // --- Save Status Helpers ---
  function isItemUnlocked(itemKey) {
    const prodRecs = producedBy.get(itemKey) || [];
    for (const rName of prodRecs) {
      const rec = recipes[rName];
      if (rec && !rec.h && !rec.v && enabledRecipes.has(rName)) return true;
    }
    const it = items[itemKey];
    if (it && it.k === "item") {
      const pm = placedMachineByItem.get(it.n);
      if (pm && unlockedMachines.has(pm)) return true;
    }
    if (minedFrom.has(itemKey)) return true;
    if (pumpableFluidKeys.has(itemKey) && hasOffshorePump) {
      return true;
    }
    const bf = burntFrom.get(itemKey) || [];
    for (const srcKey of bf) {
      const srcRecs = producedBy.get(srcKey) || [];
      if (minedFrom.has(srcKey) || srcRecs.some((r) => recipes[r] && !recipes[r].h && enabledRecipes.has(r))) {
        return true;
      }
    }
    return false;
  }

  function getItemStatus(itemKey) {
    const prodRecs = (producedBy.get(itemKey) || []).filter((r) => recipes[r] && !recipes[r].h && !recipes[r].v);
    const hasEnabled = prodRecs.some((r) => enabledRecipes.has(r));
    const isRaw = minedFrom.has(itemKey) || pumpableFluidKeys.has(itemKey);
    if (isRaw && !hasEnabled) return "raw";
    if (hasEnabled) return "unlocked";
    if (isItemUnlocked(itemKey)) return "unlocked";
    return "locked";
  }

  function getResourceUnlocked(resName) {
    const drills = drillsByResource.get(resName) || [];
    if (!drills.length) return true;
    return drills.some((d) => unlockedMachines.has(d));
  }

  function getItemFuelCategories(it) {
    if (!it || it.k !== "item") return [];
    if (Array.isArray(it.fcs) && it.fcs.length > 0) return it.fcs;
    return it.fc ? [it.fc] : [];
  }

  function getFuelMetrics(itemKey) {
    const it = items[itemKey];
    if (!it || !(it.fv > 0)) return null;
    const burntResultName = it.br || null;
    const burntResultKey = burntResultName ? `item:${burntResultName}` : null;
    const fuelPerSecPerMW = 1e6 / it.fv;
    return {
      itemKey,
      item: it,
      fuelValueJ: it.fv,
      fuelValueMJ: it.fv / 1e6,
      categories: getItemFuelCategories(it),
      burntResultName,
      burntResultKey,
      burntResultItem: burntResultKey ? items[burntResultKey] || null : null,
      burntPerItem: burntResultName ? 1 : 0,
      burntPerStack: burntResultName && it.ss != null ? it.ss : 0,
      fuelPerSecPerMW,
      burntPerSecPerMW: burntResultName ? fuelPerSecPerMW : 0,
    };
  }

  function getMachineFuelRates(machineName, itemKey) {
    const m = machines[machineName];
    const fm = getFuelMetrics(itemKey);
    if (!m || !fm) return null;
    const eff = m.ef != null && m.ef > 0 ? m.ef : 1;
    const effectivePowerW = m.eu > 0 ? m.eu / eff : 0;
    const fuelPerSec = effectivePowerW > 0 ? effectivePowerW / fm.fuelValueJ : 0;
    const burntPerSec = fm.burntResultName ? fuelPerSec : 0;
    return {
      machineName,
      itemKey,
      ratedPowerW: m.eu || 0,
      effectivity: eff,
      effectivePowerW,
      fuelPerSec,
      burntPerSec,
      secondsPerItem: fuelPerSec > 0 ? 1 / fuelPerSec : null,
    };
  }

  function getFuelConsumersForItem(itemKey) {
    const it = items[itemKey];
    if (!it || !it.fv || it.fv <= 0) return [];
    if (it.k === "fluid") {
      return fluidFuelMachines.filter((mName) => {
        const m = machines[mName];
        return !m.fff || m.fff === it.n;
      });
    }
    const cats = getItemFuelCategories(it);
    const set = new Set();
    for (const c of cats) {
      for (const mName of fuelConsumers.get(c) || []) set.add(mName);
    }
    return [...set].sort(cmpMachines);
  }

  function getComparableFuelsForItem(itemKey, { showHiddenVoid = false } = {}) {
    const it = items[itemKey];
    if (!it || !(it.fv > 0)) return [];

    const matched = [];
    if (it.k === "fluid") {
      for (const [k, cand] of Object.entries(items)) {
        if (cand.k !== "fluid" || !(cand.fv > 0)) continue;
        if (!showHiddenVoid && cand.h && k !== itemKey) continue;
        matched.push(k);
      }
    } else {
      const targetCats = new Set(getItemFuelCategories(it));
      const visibleMachineSet = (cat) => {
        const list = fuelConsumers.get(cat) || [];
        const vis = list.filter((mn) => !machines[mn]?.h);
        return new Set(vis.length > 0 ? vis : list);
      };
      for (const c of [...targetCats]) {
        const baseSet = visibleMachineSet(c);
        if (baseSet.size === 0) continue;
        for (const otherCat of fuelConsumers.keys()) {
          if (targetCats.has(otherCat)) continue;
          const otherSet = visibleMachineSet(otherCat);
          if (otherSet.size === 0) continue;
          let inter = 0;
          for (const mn of baseSet) {
            if (otherSet.has(mn)) inter += 1;
          }
          const union = baseSet.size + otherSet.size - inter;
          if (union > 0 && inter / union >= 0.75) {
            targetCats.add(otherCat);
          }
        }
      }
      for (const [k, cand] of Object.entries(items)) {
        if (cand.k !== "item" || !(cand.fv > 0)) continue;
        if (!showHiddenVoid && cand.h && k !== itemKey) continue;
        const candCats = getItemFuelCategories(cand);
        if (candCats.some((c) => targetCats.has(c))) matched.push(k);
      }
    }

    const rows = matched.map((k) => {
      const cand = items[k];
      const status = getItemStatus(k);
      return {
        key: k,
        item: cand,
        metrics: getFuelMetrics(k),
        status,
        unlocked: status === "unlocked" || status === "raw",
      };
    });
    rows.sort((a, b) => {
      if (a.metrics.fuelValueJ !== b.metrics.fuelValueJ) {
        return a.metrics.fuelValueJ - b.metrics.fuelValueJ;
      }
      return (a.item.l || a.item.n).localeCompare(b.item.l || b.item.n);
    });
    return rows;
  }

  function getAcceptedFuelsForMachine(machineName, { showHiddenVoid = false } = {}) {
    const m = machines[machineName];
    if (!m) return [];
    const matched = [];
    if (m.es === "burner" && Array.isArray(m.fc) && m.fc.length > 0) {
      const catSet = new Set(m.fc);
      for (const [k, it] of Object.entries(items)) {
        if (it.k !== "item" || !(it.fv > 0)) continue;
        if (!showHiddenVoid && it.h) continue;
        if (getItemFuelCategories(it).some((c) => catSet.has(c))) matched.push(k);
      }
    } else if (m.es === "fluid" && m.bf) {
      for (const [k, it] of Object.entries(items)) {
        if (it.k !== "fluid" || !(it.fv > 0)) continue;
        if (m.fff && it.n !== m.fff) continue;
        if (!showHiddenVoid && it.h) continue;
        matched.push(k);
      }
    }
    const rows = matched.map((k) => {
      const it = items[k];
      const status = getItemStatus(k);
      return {
        key: k,
        item: it,
        metrics: getFuelMetrics(k),
        rates: getMachineFuelRates(machineName, k),
        status,
        unlocked: status === "unlocked" || status === "raw",
      };
    });
    rows.sort((a, b) => {
      const ua = a.unlocked ? 0 : 1;
      const ub = b.unlocked ? 0 : 1;
      if (ua !== ub) return ua - ub;
      if (a.metrics.fuelValueJ !== b.metrics.fuelValueJ) {
        return b.metrics.fuelValueJ - a.metrics.fuelValueJ;
      }
      return (a.item.l || a.item.n).localeCompare(b.item.l || b.item.n);
    });
    return rows;
  }

  // --- Build catalog entry descriptors (full prototype map + unified browsable catalog) ---
  /** @type {Map<string, object>} "type:name" -> entry */
  const entriesById = new Map();
  const entriesByCategory = {
    items: [],
    recipes: [],
    machines: [],
    resources: [],
  };
  const allEntries = [];
  /** @type {object[]} Single unified Factorio 2.0-style browsable catalog */
  const catalogEntries = [];

  function buildSearchHaystack(parts) {
    return parts.filter(Boolean).join(" ").toLowerCase();
  }

  // 1. Items & Fluids (enriched with placed machine, folded deposits, and folded recipe search indexes)
  for (const [key, it] of Object.entries(items)) {
    const sg = it.sg || null;
    const grp = resolveGroupForSubgroup(sg);
    const status = getItemStatus(key);
    const unlocked = status === "unlocked" || status === "raw";
    const uTechs = itemUnlockTechs.get(key) || [];
    const techNamesText = uTechs.map((tn) => `${tn} ${technologies[tn]?.l || ""}`).join(" ");
    const machineName = it.k === "item" ? placedMachineByItem.get(it.n) || null : null;
    const pm = machineName ? machines[machineName] : null;
    const resourceNames = minedFrom.get(key) || [];

    const extraParts = [
      it.st,
      it.k === "fluid" ? "fluid" : null,
      it.fv > 0 ? "fuel" : null,
      ...(getItemFuelCategories(it)),
      sg,
      grp,
      techNamesText,
    ];
    if (pm) {
      extraParts.push(
        "machine",
        pm.et,
        prettySlug(pm.et),
        pm.es,
        pm.l !== it.l ? pm.l : null,
        pm.n !== it.n ? pm.n : null,
        ...(pm.cats || []),
        ...(pm.fc || []),
      );
    }

    const foldedResources = resourceNames
      .map((rn) => {
        const res = resources[rn];
        if (!res) return null;
        return {
          kind: "resource",
          name: rn,
          localized: res.l || rn,
          locLower: (res.l || rn).toLowerCase(),
          nameLower: rn.toLowerCase(),
          extraLower: buildSearchHaystack([res.cat, res.rf, "resource", "deposit", "ore"]),
          hidden: false,
          isVoid: false,
          priority: 0,
        };
      })
      .filter(Boolean);

    const foldedRecipes = [];
    const seenFoldedRec = new Set();
    const addFoldedRecipe = (rn, priority) => {
      if (seenFoldedRec.has(rn)) return;
      const rec = recipes[rn];
      if (!rec) return;
      seenFoldedRec.add(rn);
      const rTechs = (rec.ut || []).map((tn) => `${tn} ${technologies[tn]?.l || ""}`).join(" ");
      foldedRecipes.push({
        kind: "recipe",
        name: rn,
        localized: rec.l || rn,
        locLower: (rec.l || rn).toLowerCase(),
        nameLower: rn.toLowerCase(),
        extraLower: buildSearchHaystack([rec.pc, ...(rec.cats || []), rTechs]),
        hidden: Boolean(rec.h),
        isVoid: Boolean(rec.v),
        priority,
      });
    };

    for (const rn of primaryRecipesByItem.get(key) || []) addFoldedRecipe(rn, 0);
    if (it.k === "fluid") {
      for (const rn of unbarrelRecipesByItem.get(key) || []) addFoldedRecipe(rn, 1);
    }
    for (const rn of disposalByItem.get(key) || []) addFoldedRecipe(rn, 2);

    const combinedVisibleExtra = buildSearchHaystack([
      ...extraParts,
      ...foldedResources.flatMap((c) => [c.localized, c.name, c.extraLower]),
      ...foldedRecipes.filter((c) => !c.hidden && !c.isVoid).flatMap((c) => [c.localized, c.name, c.extraLower]),
    ]);
    const combinedAllExtra = buildSearchHaystack([
      combinedVisibleExtra,
      ...foldedRecipes.filter((c) => c.hidden || c.isVoid).flatMap((c) => [c.localized, c.name, c.extraLower]),
    ]);

    const entry = {
      id: `${it.k}:${it.n}`,
      type: it.k, // "item" | "fluid"
      category: "items",
      name: it.n,
      key,
      localized: it.l || it.n,
      icon: it.i || null,
      subgroup: sg,
      group: grp,
      order: it.o || "",
      hidden: Boolean(it.h),
      isVoid: false,
      unlocked,
      status,
      isRaw: resourceNames.length > 0 || pumpableFluidKeys.has(key),
      machineName,
      isMachine: Boolean(machineName),
      resourceNames,
      isResourceSource: resourceNames.length > 0,
      isProcess: false,
      isOrphan: false,
      inUnifiedCatalog: true,
      data: it,
      _locLower: (it.l || it.n).toLowerCase(),
      _nameLower: it.n.toLowerCase(),
      _extraLower: buildSearchHaystack(extraParts),
      _foldedResources: foldedResources,
      _foldedRecipes: foldedRecipes,
      _combinedVisibleExtra: combinedVisibleExtra,
      _combinedAllExtra: combinedAllExtra,
    };
    entriesById.set(entry.id, entry);
    entriesByCategory.items.push(entry);
    allEntries.push(entry);
    catalogEntries.push(entry);
  }

  // 2. Recipes (standalone multi-output processes join catalogEntries; all remain in entriesById)
  for (const [rName, rec] of Object.entries(recipes)) {
    const sg = rec.sg || null;
    const grp = resolveGroupForSubgroup(sg);
    const unlocked = enabledRecipes.has(rName);
    const isProcess = standaloneProcesses.has(rName);
    const techNamesText = (rec.ut || []).map((tn) => `${tn} ${technologies[tn]?.l || ""}`).join(" ");
    const outNamesText = (rec.out || []).map((p) => `${p.n} ${items[`${p.k}:${p.n}`]?.l || ""}`).join(" ");
    const entry = {
      id: `recipe:${rName}`,
      type: "recipe",
      category: "recipes",
      name: rName,
      key: `recipe:${rName}`,
      localized: rec.l || rName,
      icon: rec.i || null,
      subgroup: sg,
      group: grp,
      order: rec.o || "",
      hidden: Boolean(rec.h),
      isVoid: Boolean(rec.v),
      unlocked,
      status: unlocked ? "unlocked" : "locked",
      isRaw: false,
      machineName: null,
      isMachine: false,
      resourceNames: [],
      isResourceSource: false,
      isProcess,
      isOrphan: false,
      inUnifiedCatalog: isProcess,
      data: rec,
      _locLower: (rec.l || rName).toLowerCase(),
      _nameLower: rName.toLowerCase(),
      _extraLower: buildSearchHaystack([
        isProcess ? "process recipe" : "recipe",
        rec.pc,
        ...(rec.cats || []),
        sg,
        grp,
        techNamesText,
        isProcess ? outNamesText : null,
      ]),
    };
    entriesById.set(entry.id, entry);
    entriesByCategory.recipes.push(entry);
    allEntries.push(entry);
    if (isProcess) {
      catalogEntries.push(entry);
    }
  }

  // 3. Machines (orphan machines without a place_item join catalogEntries as fallback)
  for (const [mName, m] of Object.entries(machines)) {
    const sg = m.sg || null;
    const grp = resolveGroupForSubgroup(sg);
    const unlocked = unlockedMachines.has(mName);
    const techNamesText = (m.ut || []).map((tn) => `${tn} ${technologies[tn]?.l || ""}`).join(" ");
    const hasPlaceItem = Boolean(m.pi && items[`item:${m.pi}`]);
    const isOrphan = !hasPlaceItem;
    const entry = {
      id: `machine:${mName}`,
      type: "machine",
      category: "machines",
      name: mName,
      key: `machine:${mName}`,
      localized: m.l || mName,
      icon: m.i || null,
      subgroup: sg,
      group: grp,
      order: m.o || "",
      hidden: Boolean(m.h),
      isVoid: false,
      unlocked,
      status: unlocked ? "unlocked" : "locked",
      isRaw: false,
      machineName: mName,
      isMachine: true,
      resourceNames: [],
      isResourceSource: false,
      isProcess: false,
      isOrphan,
      inUnifiedCatalog: isOrphan,
      data: m,
      _locLower: (m.l || mName).toLowerCase(),
      _nameLower: mName.toLowerCase(),
      _extraLower: buildSearchHaystack(["machine", m.et, prettySlug(m.et), m.es, ...(m.cats || []), ...(m.fc || []), sg, grp, techNamesText]),
    };
    entriesById.set(entry.id, entry);
    entriesByCategory.machines.push(entry);
    allEntries.push(entry);
    if (isOrphan) {
      catalogEntries.push(entry);
    }
  }

  // 4. Resources (orphan zero-output resources join catalogEntries as fallback)
  for (const [resName, res] of Object.entries(resources)) {
    const unlocked = getResourceUnlocked(resName);
    const hasYieldItem = (res.out || []).some((o) => Boolean(items[`${o.k}:${o.n}`]));
    const isOrphan = !hasYieldItem;
    const entry = {
      id: `resource:${resName}`,
      type: "resource",
      category: "resources",
      name: resName,
      key: `resource:${resName}`,
      localized: res.l || resName,
      icon: res.i || null,
      subgroup: res.cat || "basic-solid",
      group: isOrphan ? fallbackGroupName : "resources",
      order: resName,
      hidden: false,
      isVoid: false,
      unlocked,
      status: unlocked ? "raw" : "locked",
      isRaw: true,
      machineName: null,
      isMachine: false,
      resourceNames: [],
      isResourceSource: false,
      isProcess: false,
      isOrphan,
      inUnifiedCatalog: isOrphan,
      data: res,
      _locLower: (res.l || resName).toLowerCase(),
      _nameLower: resName.toLowerCase(),
      _extraLower: buildSearchHaystack(["resource", "deposit", res.cat, res.rf, ...(res.out || []).map((o) => o.n)]),
    };
    entriesById.set(entry.id, entry);
    entriesByCategory.resources.push(entry);
    allEntries.push(entry);
    if (isOrphan) {
      catalogEntries.push(entry);
    }
  }

  function cmpCatalogEntries(a, b) {
    if (a.category === "resources" && b.category === "resources" && !a.isOrphan && !b.isOrphan) {
      if (a.subgroup !== b.subgroup) {
        return (a.subgroup || "").localeCompare(b.subgroup || "");
      }
    } else {
      const sgCmp = cmpSubgroup(a.subgroup, b.subgroup);
      if (sgCmp !== 0) return sgCmp;
    }
    const ordCmp = cmpOrder(a.order, b.order, a.localized, b.localized, a.name, b.name);
    if (ordCmp !== 0) return ordCmp;
    return (TYPE_PRIORITY[a.type] ?? 9) - (TYPE_PRIORITY[b.type] ?? 9);
  }

  for (const list of Object.values(entriesByCategory)) {
    list.sort(cmpCatalogEntries);
  }
  catalogEntries.sort(cmpCatalogEntries);

  function matchesFilter(entry, { unlockedOnly = false, showHiddenVoid = false } = {}) {
    if (!showHiddenVoid && (entry.hidden || entry.isVoid)) return false;
    if (unlockedOnly && !entry.unlocked) return false;
    return true;
  }

  /**
   * Look up a single raw prototype entry by (type, name) with graceful fallback between item/fluid.
   */
  function getEntry(type, name) {
    if (!name) return null;
    if (!type && name.includes(":")) {
      const idx = name.indexOf(":");
      type = name.slice(0, idx);
      name = name.slice(idx + 1);
    }
    if (type) {
      const direct = entriesById.get(`${type}:${name}`);
      if (direct) return direct;
      if (type === "item") return entriesById.get(`fluid:${name}`) || null;
      if (type === "fluid") return entriesById.get(`item:${name}`) || null;
      if (type === "entity") {
        return entriesById.get(`machine:${name}`) || entriesById.get(`resource:${name}`) || entriesById.get(`item:${name}`) || null;
      }
      return null;
    }
    return (
      entriesById.get(`item:${name}`) ||
      entriesById.get(`fluid:${name}`) ||
      entriesById.get(`recipe:${name}`) ||
      entriesById.get(`machine:${name}`) ||
      entriesById.get(`resource:${name}`) ||
      null
    );
  }

  /**
   * Resolve any legacy or canonical (type, name) target to its unified catalog entry
   * plus optional focus hints (`focusSection`, `focusRecipe`, `focusResource`).
   */
  function resolveTarget(type, name, focusHints = {}) {
    if (!name) return null;
    let t = type || "";
    let n = name;
    if (!t && n.includes(":")) {
      const idx = n.indexOf(":");
      t = n.slice(0, idx);
      n = n.slice(idx + 1);
    }

    const baseHints = {
      focusSection: focusHints.focusSection || null,
      focusRecipe: focusHints.focusRecipe || null,
      focusResource: focusHints.focusResource || null,
    };

    if (t === "item" || t === "fluid") {
      const entry = getEntry(t, n);
      return entry ? { entry, ...baseHints } : null;
    }

    if (t === "machine") {
      const m = machines[n];
      if (m && m.pi && entriesById.has(`item:${m.pi}`)) {
        return {
          entry: entriesById.get(`item:${m.pi}`),
          focusSection: baseHints.focusSection || "machine",
          focusRecipe: baseHints.focusRecipe,
          focusResource: baseHints.focusResource,
        };
      }
      const orphan = entriesById.get(`machine:${n}`);
      return orphan ? { entry: orphan, ...baseHints } : null;
    }

    if (t === "resource") {
      const res = resources[n];
      if (res) {
        const yieldOut = (res.out || []).find((o) => entriesById.has(`${o.k}:${o.n}`));
        if (yieldOut) {
          return {
            entry: entriesById.get(`${yieldOut.k}:${yieldOut.n}`),
            focusSection: baseHints.focusSection,
            focusRecipe: baseHints.focusRecipe,
            focusResource: baseHints.focusResource || n,
          };
        }
      }
      const orphan = entriesById.get(`resource:${n}`);
      return orphan ? { entry: orphan, ...baseHints } : null;
    }

    if (t === "recipe") {
      const rec = recipes[n];
      if (!rec) return null;
      if (standaloneProcesses.has(n)) {
        const procEntry = entriesById.get(`recipe:${n}`);
        return procEntry ? { entry: procEntry, ...baseHints } : null;
      }
      const primaryKey = primaryOwnerByRecipe.get(n);
      if (primaryKey && entriesById.has(primaryKey)) {
        return {
          entry: entriesById.get(primaryKey),
          focusSection: baseHints.focusSection,
          focusRecipe: baseHints.focusRecipe || n,
          focusResource: baseHints.focusResource,
        };
      }
      if (isUnbarrelRecipe(rec)) {
        const fluidOut = (rec.out || []).find((p) => p.k === "fluid" && entriesById.has(`${p.k}:${p.n}`));
        const anyOut = fluidOut || (rec.out || []).find((p) => entriesById.has(`${p.k}:${p.n}`));
        if (anyOut) {
          return {
            entry: entriesById.get(`${anyOut.k}:${anyOut.n}`),
            focusSection: baseHints.focusSection,
            focusRecipe: baseHints.focusRecipe || n,
            focusResource: baseHints.focusResource,
          };
        }
      }
      if (rec.v) {
        const firstIn = (rec.in || []).find((i) => entriesById.has(`${i.k}:${i.n}`));
        if (firstIn) {
          return {
            entry: entriesById.get(`${firstIn.k}:${firstIn.n}`),
            focusSection: baseHints.focusSection,
            focusRecipe: baseHints.focusRecipe || n,
            focusResource: baseHints.focusResource,
          };
        }
      }
      const fallbackOut = (rec.out || []).find((p) => entriesById.has(`${p.k}:${p.n}`));
      if (fallbackOut) {
        return {
          entry: entriesById.get(`${fallbackOut.k}:${fallbackOut.n}`),
          focusSection: baseHints.focusSection,
          focusRecipe: baseHints.focusRecipe || n,
          focusResource: baseHints.focusResource,
        };
      }
      const fallbackIn = (rec.in || []).find((i) => entriesById.has(`${i.k}:${i.n}`));
      if (fallbackIn) {
        return {
          entry: entriesById.get(`${fallbackIn.k}:${fallbackIn.n}`),
          focusSection: baseHints.focusSection,
          focusRecipe: baseHints.focusRecipe || n,
          focusResource: baseHints.focusResource,
        };
      }
      const direct = entriesById.get(`recipe:${n}`);
      return direct ? { entry: direct, ...baseHints } : null;
    }

    if (t === "entity") {
      if (machines[n]) return resolveTarget("machine", n, focusHints);
      if (resources[n]) return resolveTarget("resource", n, focusHints);
      return resolveTarget("item", n, focusHints);
    }

    // No explicit type: prefer item/fluid, then standalone/merged recipe, then machine, then resource
    if (entriesById.has(`item:${n}`)) return resolveTarget("item", n, focusHints);
    if (entriesById.has(`fluid:${n}`)) return resolveTarget("fluid", n, focusHints);
    if (recipes[n]) return resolveTarget("recipe", n, focusHints);
    if (machines[n]) return resolveTarget("machine", n, focusHints);
    if (resources[n]) return resolveTarget("resource", n, focusHints);
    return null;
  }

  /**
   * Return item groups that contain at least one matching entry in the unified catalog.
   */
  function getGroups(opts = {}) {
    const counts = new Map();
    for (const entry of catalogEntries) {
      if (!matchesFilter(entry, opts)) continue;
      counts.set(entry.group, (counts.get(entry.group) || 0) + 1);
    }
    return groups
      .filter((g) => counts.has(g.n))
      .map((g) => ({
        n: g.n,
        l: g.l,
        o: g.o,
        i: g.i,
        count: counts.get(g.n),
      }));
  }

  /**
   * Backwards-compatible wrapper for group listing (defaults to unified catalog when category is "all"/omitted).
   */
  function getGroupsForCategory(category = "all", opts = {}) {
    if (!category || category === "all") return getGroups(opts);
    if (category === "resources") return [];
    const list = entriesByCategory[category] || [];
    const counts = new Map();
    for (const entry of list) {
      if (!matchesFilter(entry, opts)) continue;
      counts.set(entry.group, (counts.get(entry.group) || 0) + 1);
    }
    return groups
      .filter((g) => counts.has(g.n))
      .map((g) => ({
        n: g.n,
        l: g.l,
        o: g.o,
        i: g.i,
        count: counts.get(g.n),
      }));
  }

  /**
   * Return subgrouped catalog sections for the unified catalog (or an explicit legacy category).
   */
  function getCatalogSections({ category = "all", group = "all", unlockedOnly = false, showHiddenVoid = false } = {}) {
    const useUnified = !category || category === "all";
    const list = useUnified ? catalogEntries : (entriesByCategory[category] || []);
    const sections = [];
    let curKey = null;
    let curSec = null;

    for (const entry of list) {
      if (!matchesFilter(entry, { unlockedOnly, showHiddenVoid })) continue;
      if ((useUnified || category !== "resources") && group && group !== "all" && entry.group !== group) continue;

      const secKey = !useUnified && category === "resources"
        ? entry.subgroup
        : `${entry.group}::${entry.subgroup || "unsorted"}`;
      if (secKey !== curKey) {
        curKey = secKey;
        const gObj = groupByName.get(entry.group);
        curSec = {
          key: secKey,
          group: entry.group,
          groupLabel: !useUnified && category === "resources"
            ? prettySlug(entry.subgroup)
            : gObj?.l || prettySlug(entry.group),
          subgroup: entry.subgroup || "unsorted",
          subgroupLabel: prettySlug(entry.subgroup || "unsorted"),
          entries: [],
        };
        sections.push(curSec);
      }
      curSec.entries.push(entry);
    }
    return sections;
  }

  /**
   * Count total matching entries in the unified catalog.
   */
  function countCatalog(opts = {}) {
    let c = 0;
    for (const entry of catalogEntries) {
      if (matchesFilter(entry, opts)) c += 1;
    }
    return c;
  }

  /**
   * Count total matching entries in a category (or unified catalog when "all").
   */
  function countCategory(category = "all", opts = {}) {
    if (!category || category === "all") return countCatalog(opts);
    const list = entriesByCategory[category] || [];
    let c = 0;
    for (const entry of list) {
      if (matchesFilter(entry, opts)) c += 1;
    }
    return c;
  }

  /**
   * Deduplicated multi-field search across the unified catalog, indexing placed machines,
   * folded deposits, and producing recipes with match-context metadata.
   */
  function search(query, { category = "all", unlockedOnly = false, showHiddenVoid = false, limit = 150 } = {}) {
    const rawQ = String(query || "").trim().toLowerCase();
    if (!rawQ) return [];
    const slugQ = rawQ.replace(/\s+/g, "-");
    const tokens = rawQ.split(/\s+/).filter(Boolean);
    const useUnified = !category || category === "all";
    const pool = useUnified ? catalogEntries : (entriesByCategory[category] || []);

    const scored = [];
    for (const entry of pool) {
      if (!matchesFilter(entry, { unlockedOnly, showHiddenVoid })) continue;

      const ownScore = scoreTextMatch(tokens, rawQ, slugQ, entry._locLower, entry._nameLower, entry._extraLower);
      let bestTier = ownScore ? ownScore.fullTier : Infinity;
      let bestRank = ownScore ? ownScore.tokenRank : Infinity;
      let matchedRecipe = null;
      let matchedResource = null;

      if (useUnified && (entry._foldedResources?.length || entry._foldedRecipes?.length)) {
        // Check folded resource deposits & folded recipes for better or fallback matches
        let bestChild = null;
        const evaluateChild = (child) => {
          if (!showHiddenVoid && (child.hidden || child.isVoid)) return;
          const sc = scoreTextMatch(tokens, rawQ, slugQ, child.locLower, child.nameLower, child.extraLower);
          if (!sc) return;
          // Penalize child matches slightly (+0.5) so a direct entry title always outranks a folded child title
          const adjTier = sc.fullTier + 0.5 + (child.priority > 0 ? 0.25 : 0);
          if (
            !bestChild ||
            adjTier < bestChild.adjTier ||
            (adjTier === bestChild.adjTier && sc.tokenRank < bestChild.tokenRank) ||
            (adjTier === bestChild.adjTier && sc.tokenRank === bestChild.tokenRank && child.priority < bestChild.priority)
          ) {
            bestChild = { child, adjTier, tokenRank: sc.tokenRank, rawTier: sc.fullTier, priority: child.priority };
          }
        };

        for (const cr of entry._foldedResources || []) evaluateChild(cr);
        for (const cp of entry._foldedRecipes || []) evaluateChild(cp);

        if (bestChild) {
          const sameNameAsEntry =
            bestChild.child.locLower === entry._locLower && bestChild.child.nameLower === entry._nameLower;
          const ownIsNameMatch = ownScore && ownScore.fullTier <= 2.5;

          if (!ownIsNameMatch && bestChild.adjTier < bestTier) {
            bestTier = bestChild.adjTier;
            bestRank = bestChild.tokenRank;
            if (!sameNameAsEntry) {
              if (bestChild.child.kind === "resource") {
                matchedResource = { name: bestChild.child.name, localized: bestChild.child.localized };
              } else {
                matchedRecipe = { name: bestChild.child.name, localized: bestChild.child.localized };
              }
            }
          }
        }

        // Cross-field fallback (e.g., item token + recipe/resource token combined)
        if (!Number.isFinite(bestTier)) {
          const combined = showHiddenVoid ? entry._combinedAllExtra : entry._combinedVisibleExtra;
          if (combined && tokens.every((tok) => entry._locLower.includes(tok) || entry._nameLower.includes(tok) || combined.includes(tok))) {
            bestTier = 4;
            bestRank = tokens.length * 6;
          }
        }
      }

      if (!Number.isFinite(bestTier)) continue;
      scored.push({ entry, fullTier: bestTier, tokenRank: bestRank, matchedRecipe, matchedResource });
    }

    scored.sort((a, b) => {
      if (a.fullTier !== b.fullTier) return a.fullTier - b.fullTier;
      if (a.fullTier >= 3 && a.tokenRank !== b.tokenRank) return a.tokenRank - b.tokenRank;
      const ha = a.entry.hidden || a.entry.isVoid ? 1 : 0;
      const hb = b.entry.hidden || b.entry.isVoid ? 1 : 0;
      if (ha !== hb) return ha - hb;
      const ua = a.entry.unlocked ? 0 : 1;
      const ub = b.entry.unlocked ? 0 : 1;
      if (ua !== ub) return ua - ub;
      const ta = TYPE_PRIORITY[a.entry.type] ?? 9;
      const tb = TYPE_PRIORITY[b.entry.type] ?? 9;
      if (ta !== tb) return ta - tb;
      if (a.entry.localized.length !== b.entry.localized.length) {
        return a.entry.localized.length - b.entry.localized.length;
      }
      return a.entry.localized.localeCompare(b.entry.localized);
    });

    return scored.slice(0, limit).map((s) => ({
      ...s.entry,
      matchedRecipe: s.matchedRecipe,
      matchedResource: s.matchedResource,
    }));
  }

  /**
   * Default initial entry when opening `/pedia/` with no hash.
   */
  function getDefaultEntry() {
    for (const [type, name] of [
      ["item", "iron-plate"],
      ["item", "electronic-circuit"],
      ["item", "iron-ore"],
    ]) {
      const e = getEntry(type, name);
      if (e && !e.hidden) return e;
    }
    return catalogEntries.find((e) => !e.hidden && !e.isVoid) || catalogEntries[0] || null;
  }

  return {
    proto,
    saveState,
    iconsBase: proto.icons_base || "",
    groups,
    groupByName,
    subgroupByName,
    items,
    recipes,
    machines,
    resources,
    technologies,
    modules,
    beacons,
    researchedTechs,
    enabledRecipes,
    unlockedMachines,
    recipeProdBonuses,
    producedBy,
    usedIn,
    machinesByCategory,
    machinesByRecipe,
    recipesByMachine,
    minedFrom,
    drillsByResource,
    itemUnlockTechs,
    placedMachineByItem,
    beaconsByPlaceItem,
    moduleByItem,
    fuelConsumers,
    burntFrom,
    rocketLaunchFrom,
    primaryOwnerByRecipe,
    standaloneProcesses,
    primaryRecipesByItem,
    otherRecipesByItem,
    unbarrelRecipesByItem,
    disposalByItem,
    entriesById,
    entriesByCategory,
    allEntries,
    catalogEntries,
    isUnbarrelRecipe,
    getEntry,
    resolveTarget,
    getItemStatus,
    isItemUnlocked,
    getFuelMetrics,
    getMachineFuelRates,
    getFuelConsumersForItem,
    getComparableFuelsForItem,
    getAcceptedFuelsForMachine,
    getGroups,
    getGroupsForCategory,
    getCatalogSections,
    countCatalog,
    countCategory,
    search,
    getDefaultEntry,
    prettySlug,
  };
}
