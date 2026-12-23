/**
 * Pure technology-tree graph model, live status classification, prerequisite
 * research-chain analysis, transitive reduction, and search indexing.
 *
 * Supports both split payloads (`tech-core` + lazy `attachDetails(tech-details)`)
 * and legacy monolithic prototype fixtures.
 */

export const STATUS_PRIORITY = {
  active: 0,
  queued: 1,
  available: 2,
  locked: 3,
  disabled: 4,
  researched: 5,
};

export const STATUS_META = {
  active: { label: "Researching", short: "▶", icon: "▶" },
  queued: { label: "Queued", short: "⏱", icon: "⏱" },
  available: { label: "Available", short: "○", icon: "○" },
  locked: { label: "Locked", short: "🔒", icon: "🔒" },
  disabled: { label: "Disabled", short: "⊘", icon: "⊘" },
  researched: { label: "Researched", short: "✓", icon: "✓" },
};

/**
 * Create a queryable tech-tree graph model from immutable prototypes + dynamic save state.
 */
export function createTechGraph(proto, saveState) {
  const techs = proto.technologies || {};
  const recipes = proto.recipes ? { ...proto.recipes } : {};
  const items = proto.items ? { ...proto.items } : {};
  const sciencePacks = proto.science_packs || [];
  const sciencePackMap = new Map(sciencePacks.map((p) => [p.n, p]));
  const precomputedSearchTerms = proto.search_terms || null;
  let hasDetails = Boolean(proto.recipes !== undefined || proto.items !== undefined);

  // Seed science-pack item entries immediately so icons/labels are available before lazy details load
  for (const sp of sciencePacks) {
    const key = `item:${sp.n}`;
    if (!items[key]) {
      items[key] = { k: "item", n: sp.n, l: sp.l, i: sp.i };
    }
  }

  const researchedSet = new Set(saveState.researched_techs || []);
  const disabledSet = new Set(saveState.disabled_techs || []);
  const savedProgressMap = saveState.saved_progress || {};
  const techLevelsMap = saveState.tech_levels || {};

  // Build normalized research queue (slot 0 = active research, slots 1.. = upcoming queue)
  const rawQueue = Array.isArray(saveState.research_queue) ? saveState.research_queue : [];
  const queue = rawQueue
    .filter((entry) => entry && entry.n && techs[entry.n])
    .map((entry, idx) => ({
      name: entry.n,
      level: Number(entry.lv || techLevelsMap[entry.n] || 1),
      slot: idx, // 0 = active, 1.. = queued #1, #2...
    }));

  const activeName =
    (saveState.current_research && techs[saveState.current_research] ? saveState.current_research : null) ||
    (queue.length > 0 ? queue[0].name : null);
  const activeProgress = activeName ? Math.max(0, Math.min(1, Number(saveState.research_progress || 0))) : 0;

  // Map tech -> queue slots (an infinite tech can appear in multiple slots)
  const queueSlotsByTech = new Map();
  for (const item of queue) {
    if (!queueSlotsByTech.has(item.name)) queueSlotsByTech.set(item.name, []);
    queueSlotsByTech.get(item.name).push(item.slot);
  }

  // Classify every tech's live state
  const stateByTech = new Map();
  const visibleNames = [];

  for (const [name, t] of Object.entries(techs)) {
    if (!t.h) visibleNames.push(name);
    const slots = queueSlotsByTech.get(name) || [];
    const isResearched = researchedSet.has(name);
    const isDisabled = disabledSet.has(name);
    const isActive = name === activeName;
    const queuedSlots = slots.filter((s) => s > 0);
    const isQueued = !isActive && queuedSlots.length > 0;
    const prereqs = t.pre || [];
    const allPrereqsDone = prereqs.every((p) => researchedSet.has(p));

    let status;
    if (isActive) {
      status = "active";
    } else if (isQueued) {
      status = "queued";
    } else if (isResearched) {
      status = "researched";
    } else if (isDisabled) {
      status = "disabled";
    } else if (allPrereqsDone) {
      status = "available";
    } else {
      status = "locked";
    }

    const progress = isActive
      ? activeProgress
      : !isResearched && typeof savedProgressMap[name] === "number"
        ? Math.max(0, Math.min(1, savedProgressMap[name]))
        : 0;

    stateByTech.set(name, {
      name,
      status,
      progress,
      hasSavedProgress: !isActive && progress > 1e-6,
      level: Number(techLevelsMap[name] || 1),
      isInfinite: t.ml === "infinite",
      queueSlots: slots,
      queuedPositions: queuedSlots, // 1-based position in "Up Next" queue (slot 1 -> #1, slot 2 -> #2)
      firstQueuePos: queuedSlots.length ? queuedSlots[0] : null,
    });
  }

  visibleNames.sort((a, b) => {
    const sa = stateByTech.get(a);
    const sb = stateByTech.get(b);
    const pa = STATUS_PRIORITY[sa.status] ?? 99;
    const pb = STATUS_PRIORITY[sb.status] ?? 99;
    if (pa !== pb) return pa - pb;
    if (sa.status === "queued" && sb.status === "queued") {
      return (sa.firstQueuePos ?? 999) - (sb.firstQueuePos ?? 999);
    }
    return techs[a].l.localeCompare(techs[b].l);
  });

  // Precompute search text per tech (name, id, unlocked recipes, unlocked items, effects, triggers)
  const searchIndex = new Map();

  function buildSearchIndex() {
    searchIndex.clear();
    for (const [name, t] of Object.entries(techs)) {
      const parts = [t.l, name];
      if (t.d) parts.push(t.d);
      if (precomputedSearchTerms) {
        const extra = precomputedSearchTerms[name];
        if (extra) parts.push(extra);
      } else {
        for (const rname of t.un || []) {
          const rec = recipes[rname];
          if (!rec) continue;
          parts.push(rec.l, rname);
          for (const [, pname] of rec.out || []) {
            const it = items[`item:${pname}`] || items[`fluid:${pname}`];
            if (it) parts.push(it.l);
            parts.push(pname);
          }
        }
      }
      for (const eff of t.eff || []) {
        parts.push(eff.t.replace(/-/g, " "));
        if (eff.g) parts.push(eff.g.replace(/-/g, " "));
      }
      if (t.tr) {
        parts.push(t.tr.type || "");
        if (typeof t.tr.item === "string") parts.push(t.tr.item, items[`item:${t.tr.item}`]?.l || "");
        if (typeof t.tr.entity === "string") parts.push(t.tr.entity, items[`entity:${t.tr.entity}`]?.l || "");
        for (const e of t.tr.entities || []) {
          parts.push(e, items[`entity:${e}`]?.l || "");
        }
      }
      searchIndex.set(name, parts.join(" ").toLowerCase());
    }
  }

  buildSearchIndex();

  function attachDetails(details) {
    if (!details || typeof details !== "object") return;
    if (details.recipes && typeof details.recipes === "object") {
      Object.assign(recipes, details.recipes);
    }
    if (details.items && typeof details.items === "object") {
      Object.assign(items, details.items);
    }
    hasDetails = true;
    if (!precomputedSearchTerms) {
      buildSearchIndex();
    }
  }

  // Memoized full ancestor sets for fast chain / transitive-reduction queries
  const ancestorCache = new Map();

  function getAncestors(techName) {
    if (ancestorCache.has(techName)) return ancestorCache.get(techName);
    const visited = new Set();
    const stack = [...(techs[techName]?.pre || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (visited.has(cur) || !techs[cur]) continue;
      visited.add(cur);
      for (const pre of techs[cur].pre || []) {
        if (!visited.has(pre)) stack.push(pre);
      }
    }
    ancestorCache.set(techName, visited);
    return visited;
  }

  /**
   * Compute direct edges for a subset of tech names, optionally removing
   * transitively redundant edges (u -> v where u -> ... -> w -> v exists in subset).
   */
  function getEdgesForSubset(nodeNames, { transitiveReduce = false } = {}) {
    const nodeSet = nodeNames instanceof Set ? nodeNames : new Set(nodeNames);
    const rawEdges = [];
    for (const v of nodeSet) {
      const t = techs[v];
      if (!t) continue;
      const pres = (t.pre || []).filter((u) => nodeSet.has(u));
      if (!transitiveReduce || pres.length <= 1) {
        for (const u of pres) rawEdges.push({ src: u, dst: v });
        continue;
      }
      // Keep u -> v iff u is NOT an ancestor of any other direct prereq w of v (within nodeSet)
      for (const u of pres) {
        let redundant = false;
        for (const w of pres) {
          if (w === u) continue;
          const wAnc = getAncestors(w);
          if (wAnc.has(u)) {
            redundant = true;
            break;
          }
        }
        if (!redundant) {
          rawEdges.push({ src: u, dst: v });
        }
      }
    }
    return rawEdges;
  }

  /**
   * Compute full prerequisite research chain analysis for `targetName`.
   */
  function computeResearchChain(targetName, { includeResearched = false } = {}) {
    const target = techs[targetName];
    if (!target) return null;

    const allAncestors = getAncestors(targetName);
    const fullSet = new Set(allAncestors);
    fullSet.add(targetName);

    const remainingSet = new Set();
    const counts = {
      totalInChain: fullSet.size,
      alreadyResearched: 0,
      remaining: 0,
      active: 0,
      queued: 0,
      available: 0,
      locked: 0,
      disabled: 0,
    };

    for (const name of fullSet) {
      const st = stateByTech.get(name);
      if (!st) continue;
      if (st.status === "researched") {
        counts.alreadyResearched += 1;
      } else {
        remainingSet.add(name);
        counts.remaining += 1;
        if (st.status in counts) counts[st.status] += 1;
      }
    }

    // Active display node set for isolated graph / wave listing
    const displaySet = includeResearched || remainingSet.size === 0 ? fullSet : remainingSet;

    // Topological longest-path wave assignment on displaySet (and separately on remainingSet)
    const buildWaves = (subset) => {
      const indeg = new Map();
      const adj = new Map();
      for (const n of subset) {
        indeg.set(n, 0);
        adj.set(n, []);
      }
      for (const n of subset) {
        for (const p of techs[n]?.pre || []) {
          if (subset.has(p)) {
            adj.get(p).push(n);
            indeg.set(n, indeg.get(n) + 1);
          }
        }
      }
      const depth = new Map();
      const queueOrder = [];
      for (const [n, d] of indeg.entries()) {
        if (d === 0) {
          depth.set(n, 0);
          queueOrder.push(n);
        }
      }
      let head = 0;
      const topo = [];
      while (head < queueOrder.length) {
        const u = queueOrder[head++];
        topo.push(u);
        const du = depth.get(u) || 0;
        for (const v of adj.get(u) || []) {
          depth.set(v, Math.max(depth.get(v) || 0, du + 1));
          const nextDeg = indeg.get(v) - 1;
          indeg.set(v, nextDeg);
          if (nextDeg === 0) queueOrder.push(v);
        }
      }
      // Fallback for any hypothetical cycle node
      for (const n of subset) {
        if (!depth.has(n)) {
          depth.set(n, 0);
          topo.push(n);
        }
      }

      const maxWave = Math.max(0, ...depth.values());
      const byWave = Array.from({ length: maxWave + 1 }, (_, i) => ({
        waveIndex: i,
        techs: [],
      }));
      for (const n of topo) {
        byWave[depth.get(n)].techs.push(n);
      }
      for (const w of byWave) {
        w.techs.sort((a, b) => {
          if (a === targetName) return 1;
          if (b === targetName) return -1;
          const sa = stateByTech.get(a);
          const sb = stateByTech.get(b);
          const pa = STATUS_PRIORITY[sa.status] ?? 99;
          const pb = STATUS_PRIORITY[sb.status] ?? 99;
          if (pa !== pb) return pa - pb;
          return techs[a].l.localeCompare(techs[b].l);
        });
      }
      return { waves: byWave.filter((w) => w.techs.length > 0), depth, topo };
    };

    const remainingOrder = buildWaves(remainingSet);
    const displayOrder = buildWaves(displaySet);

    // Cumulative remaining science packs & triggers across remainingSet
    const packTotals = new Map();
    const requiredTriggers = [];
    let subtractedPartialProgress = false;

    for (const name of remainingOrder.topo) {
      const t = techs[name];
      const st = stateByTech.get(name);
      if (t.tr) {
        requiredTriggers.push({ techName: name, trigger: t.tr });
      }
      if (t.uc != null && Array.isArray(t.ing) && t.ing.length > 0) {
        const prog = st?.progress || 0;
        if (prog > 1e-6) subtractedPartialProgress = true;
        const remUnits = Math.ceil(t.uc * Math.max(0, 1 - prog));
        for (const [pname, amt] of t.ing) {
          packTotals.set(pname, (packTotals.get(pname) || 0) + remUnits * amt);
        }
      }
    }

    // Order science pack totals canonically + flag un-unlocked packs
    const packBreakdown = [];
    const ununlockedPacks = [];
    for (const sp of sciencePacks) {
      if (!packTotals.has(sp.n)) continue;
      const unlockers = sp.ut || [];
      const alreadyUnlocked = unlockers.length === 0 || unlockers.some((u) => researchedSet.has(u));
      const unlockedInChain = !alreadyUnlocked && unlockers.some((u) => remainingSet.has(u));
      const entry = {
        name: sp.n,
        label: sp.l,
        icon: sp.i,
        total: Math.round(packTotals.get(sp.n)),
        alreadyUnlocked,
        unlockedInChain,
        unlockTechs: unlockers,
      };
      packBreakdown.push(entry);
      if (!alreadyUnlocked) {
        ununlockedPacks.push(entry);
      }
    }
    // Include any pack not in sciencePacks list (defensive)
    for (const [pname, total] of packTotals.entries()) {
      if (!sciencePackMap.has(pname)) {
        packBreakdown.push({
          name: pname,
          label: items[`item:${pname}`]?.l || pname,
          icon: items[`item:${pname}`]?.i || null,
          total: Math.round(total),
          alreadyUnlocked: true,
          unlockedInChain: false,
          unlockTechs: [],
        });
      }
    }

    return {
      targetName,
      fullSet,
      remainingSet,
      displaySet,
      counts,
      remainingWaves: remainingOrder.waves,
      displayWaves: displayOrder.waves,
      displayDepth: displayOrder.depth,
      packBreakdown,
      ununlockedPacks,
      requiredTriggers,
      subtractedPartialProgress,
    };
  }

  /**
   * Filter catalog technologies by query, status filter, and selected science packs.
   */
  function filterCatalog({ query = "", statusFilter = "all", packFilters = [] } = {}) {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const reqPacks = packFilters.length ? new Set(packFilters) : null;

    const results = [];
    for (const name of visibleNames) {
      const st = stateByTech.get(name);
      if (statusFilter === "active_queued") {
        if (st.status !== "active" && st.status !== "queued") continue;
      } else if (statusFilter !== "all" && st.status !== statusFilter) {
        continue;
      }

      if (reqPacks) {
        const techPackNames = new Set((techs[name].ing || []).map(([p]) => p));
        let hasAll = true;
        for (const p of reqPacks) {
          if (!techPackNames.has(p)) {
            hasAll = false;
            break;
          }
        }
        if (!hasAll) continue;
      }

      if (tokens.length) {
        const hay = searchIndex.get(name) || "";
        let ok = true;
        for (const tok of tokens) {
          if (!hay.includes(tok)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }

      results.push(name);
    }
    return results;
  }

  /**
   * Build a Flow Builder URL (`/recipes/#...`) for an unlocked recipe.
   * Accepts an optional `precomputedChain` to avoid recomputing the prerequisite chain
   * repeatedly when rendering long recipe lists.
   */
  function buildFlowBuilderHref(recipesBaseUrl, recipeName, techName, precomputedChain = null) {
    if (!recipesBaseUrl) return null;
    const rec = recipes[recipeName];
    if (!rec || !rec.lo) return null;
    const params = new URLSearchParams();
    if (rec.li) {
      params.set("in", rec.li);
      params.set("out", rec.lo);
      params.set("rate", "60");
    } else {
      params.set("out", rec.lo);
    }
    const st = techName ? stateByTech.get(techName) : null;
    if (techName && st && st.status !== "researched") {
      const chain =
        precomputedChain && precomputedChain.targetName === techName
          ? precomputedChain
          : computeResearchChain(techName);
      if (chain && chain.remainingSet.size > 0 && chain.remainingSet.size <= 40) {
        params.set("techs", [...chain.remainingSet].sort().join(","));
      } else {
        params.set("techs", techName);
      }
    }
    return `${recipesBaseUrl}#${params.toString()}`;
  }

  function remainingPrereqCount(techName) {
    const anc = getAncestors(techName);
    let rem = 0;
    for (const p of anc) {
      if (!researchedSet.has(p)) rem += 1;
    }
    return rem;
  }

  return {
    proto,
    saveState,
    techs,
    recipes,
    items,
    sciencePacks,
    sciencePackMap,
    researchedSet,
    disabledSet,
    queue,
    activeName,
    activeProgress,
    stateByTech,
    visibleNames,
    get hasDetails() {
      return hasDetails;
    },
    attachDetails,
    getAncestors,
    getEdgesForSubset,
    computeResearchChain,
    filterCatalog,
    buildFlowBuilderHref,
    remainingPrereqCount,
  };
}
