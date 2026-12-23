/* Hybrid swimlane + Dagre core DAG flow layout (Top-to-Bottom default + Left-to-Right).
 *
 * Orientation symmetry:
 *   TB (default): Primary Input Top -> Core Recipes Center (T->B) -> Primary Output Bottom,
 *                 Extra Inputs on Left rail, Byproducts / Side-Exports / Disposal on Right rail.
 *   LR:           Primary Input Left -> Core Recipes Center (L->R) -> Primary Output Right,
 *                 Extra Inputs on Top rail, Byproducts / Side-Exports / Disposal on Bottom rail.
 */

const NODE_SIZES = {
  input: { w: 212, h: 96 },
  output: { w: 218, h: 98 },
  extracted: { w: 218, h: 98 },
  reagent: { w: 204, h: 90 },
  byproduct: { w: 214, h: 96 },
  recipe: { w: 254, h: 128 },
  power: { w: 244, h: 122 },
  void: { w: 236, h: 118 },
};

function defaultBoxSize(node) {
  const base = NODE_SIZES[node.kind] || NODE_SIZES.recipe;
  let h = base.h;
  if (
    node.kind === "recipe" &&
    ((node.applied_modules && node.applied_modules.length) ||
      node.applied_beacon ||
      node.effective_productivity > 1e-6)
  ) {
    h += 24;
  } else if (
    node.kind === "byproduct" &&
    ((node.can_burn && node.burn_hint) || (node.can_void && node.void_hint) || node.can_use)
  ) {
    h = 112;
  } else if (node.kind === "extracted" && node.fuel_mw > 0 && node.fuel_mj > 0) {
    h = 110;
  }
  return { w: base.w, h };
}

function findSpine(solution) {
  const nodesById = new Map((solution.nodes || []).map((n) => [n.id, n]));
  const outAdj = new Map();
  const inAdj = new Map();
  for (const e of solution.edges || []) {
    if (!outAdj.has(e.src)) outAdj.set(e.src, []);
    outAdj.get(e.src).push(e);
    if (!inAdj.has(e.dst)) inAdj.set(e.dst, []);
    inAdj.get(e.dst).push(e);
  }
  const inputNode = (solution.nodes || []).find((n) => n.kind === "input");
  const spineIds = new Set();
  const spineOrder = [];

  if (inputNode) {
    let cur = inputNode.id;
    const seen = new Set([cur]);
    while (true) {
      const outs = (outAdj.get(cur) || []).filter(
        (e) => (e.role === "primary" || e.role === "output") && !seen.has(e.dst)
      );
      if (!outs.length) break;
      outs.sort((a, b) => {
        const la = nodesById.get(a.dst)?.layer ?? 999;
        const lb = nodesById.get(b.dst)?.layer ?? 999;
        if (la !== lb) return la - lb;
        return b.rate_per_sec - a.rate_per_sec;
      });
      const nextId = outs[0].dst;
      seen.add(nextId);
      if (nodesById.get(nextId)?.kind === "recipe") {
        spineIds.add(nextId);
        spineOrder.push(nextId);
        cur = nextId;
      } else {
        break;
      }
    }
    return { spineIds, spineOrder };
  }

  // Target-first mode (no single input node): trace backward from output along highest-rate primary edges
  const outputNode = (solution.nodes || []).find((n) => n.kind === "output");
  if (!outputNode) return { spineIds, spineOrder };

  let cur = outputNode.id;
  const seen = new Set([cur]);
  while (true) {
    const ins = (inAdj.get(cur) || []).filter(
      (e) =>
        (e.role === "output" || e.role === "primary") &&
        !seen.has(e.src) &&
        nodesById.get(e.src)?.kind === "recipe"
    );
    if (!ins.length) break;
    ins.sort((a, b) => {
      const la = nodesById.get(a.src)?.layer ?? -1;
      const lb = nodesById.get(b.src)?.layer ?? -1;
      if (lb !== la) return lb - la;
      return b.rate_per_sec - a.rate_per_sec;
    });
    const prevId = ins[0].src;
    seen.add(prevId);
    spineIds.add(prevId);
    spineOrder.push(prevId);
    cur = prevId;
  }
  spineOrder.reverse();
  return { spineIds, spineOrder };
}

/**
 * Center-weighted bidirectional 1D interval packing (Pool Adjacent Violators).
 * Places non-overlapping intervals minimizing weighted squared displacement from desiredCenter.
 * Returns Map<id, startCoordinate>.
 */
function packIntervals1D(items, gap, gapFn) {
  const placed = new Map();
  if (!items.length) return placed;

  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.desiredCenter - b.desiredCenter) > 1e-6) {
      return a.desiredCenter - b.desiredCenter;
    }
    if ((a.sortKey ?? 0) !== (b.sortKey ?? 0)) {
      return (a.sortKey ?? 0) - (b.sortKey ?? 0);
    }
    return String(a.id).localeCompare(String(b.id));
  });

  const clusters = [];
  for (const it of sorted) {
    const w = it.weight > 0 ? it.weight : 1;
    let cur = {
      items: [it],
      gaps: [],
      totalSpan: it.span,
      weightSum: w,
      left: it.desiredCenter - it.span / 2,
    };

    while (clusters.length > 0) {
      const prev = clusters[clusters.length - 1];
      const pairGap = gapFn ? gapFn(prev.items[prev.items.length - 1], cur.items[0]) : gap;
      if (prev.left + prev.totalSpan + pairGap <= cur.left + 1e-6) break;
      clusters.pop();
      const mergedWeight = prev.weightSum + cur.weightSum;
      const mergedLeft =
        (prev.weightSum * prev.left + cur.weightSum * (cur.left - prev.totalSpan - pairGap)) / mergedWeight;
      cur = {
        items: prev.items.concat(cur.items),
        gaps: prev.gaps.concat([pairGap], cur.gaps),
        totalSpan: prev.totalSpan + pairGap + cur.totalSpan,
        weightSum: mergedWeight,
        left: mergedLeft,
      };
    }
    clusters.push(cur);
  }

  for (const c of clusters) {
    let cursor = c.left;
    for (let i = 0; i < c.items.length; i++) {
      const it = c.items[i];
      placed.set(it.id, cursor);
      if (i < c.gaps.length) cursor += it.span + c.gaps[i];
    }
  }
  return placed;
}

function classifyNodes(solution, outAdj, inAdj) {
  const nodes = solution.nodes || [];
  const nodesById = new Map(nodes.map((n) => [n.id, n]));

  const coreRecipes = nodes.filter((n) => n.kind === "recipe");
  const coreIds = new Set(coreRecipes.map((n) => n.id));
  const explicitInputs = nodes.filter((n) => n.kind === "input");
  const primaryOutputs = nodes.filter((n) => n.kind === "output");
  const allReagents = nodes.filter((n) => n.kind === "reagent");
  const disposalCandidates = nodes.filter(
    (n) => n.kind === "byproduct" || n.kind === "extracted" || n.kind === "void" || n.kind === "power"
  );
  const disposalCandidateIds = new Set(disposalCandidates.map((n) => n.id));

  // Identify first-stage core recipes (zero incoming non-recycled core-recipe edges)
  const firstStageIds = new Set();
  for (const r of coreRecipes) {
    const hasCorePred = (inAdj.get(r.id) || []).some(
      (e) => coreIds.has(e.src) && e.src !== r.id && e.role !== "recycled"
    );
    if (!hasCorePred) firstStageIds.add(r.id);
  }
  if (!firstStageIds.size && coreRecipes.length) {
    const minLayer = Math.min(...coreRecipes.map((r) => r.layer ?? 1));
    for (const r of coreRecipes) {
      if ((r.layer ?? 1) === minLayer) firstStageIds.add(r.id);
    }
  }

  // Assign disposal tiers iteratively outward from core recipes (Tier 1 = direct, Tier 2 = generator/vent/boiler-ash, ...)
  const disposalTier = new Map();
  for (const n of disposalCandidates) {
    const hasCoreSrc = (inAdj.get(n.id) || []).some((e) => coreIds.has(e.src));
    if (hasCoreSrc) disposalTier.set(n.id, 1);
  }
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const n of disposalCandidates) {
      if (disposalTier.has(n.id)) continue;
      const srcTiers = (inAdj.get(n.id) || [])
        .map((e) => disposalTier.get(e.src))
        .filter((t) => t !== undefined);
      if (srcTiers.length) {
        disposalTier.set(n.id, Math.max(...srcTiers) + 1);
        progressed = true;
      }
    }
  }
  for (const n of disposalCandidates) {
    if (!disposalTier.has(n.id)) disposalTier.set(n.id, 1);
  }

  // Partition reagents:
  // 1) Boiler/disposal-only utilities (e.g. water supplying only a burn/void boiler) -> adjacent to boiler
  // 2) In Target-first mode (no explicit input node), first-stage imports -> promoted to Primary Input side
  // 3) All remaining reagents -> Extra Inputs rail
  const primaryInputs = [...explicitInputs];
  const disposalUtilities = [];
  const extraInputs = [];
  const hasExplicitInput = explicitInputs.length > 0;

  for (const r of allReagents) {
    const consumers = (outAdj.get(r.id) || []).map((e) => e.dst).filter((id) => nodesById.has(id));
    const uniqueConsumers = [...new Set(consumers)];

    if (
      uniqueConsumers.length > 0 &&
      uniqueConsumers.every((cid) => disposalCandidateIds.has(cid))
    ) {
      disposalUtilities.push(r);
      continue;
    }

    if (
      !hasExplicitInput &&
      uniqueConsumers.length > 0 &&
      uniqueConsumers.every((cid) => firstStageIds.has(cid))
    ) {
      primaryInputs.push(r);
      continue;
    }

    extraInputs.push(r);
  }

  // Collect any unrecognized node kinds safely into coreRecipes so no node is ever dropped
  const accounted = new Set([
    ...coreRecipes.map((n) => n.id),
    ...primaryInputs.map((n) => n.id),
    ...primaryOutputs.map((n) => n.id),
    ...extraInputs.map((n) => n.id),
    ...disposalCandidates.map((n) => n.id),
    ...disposalUtilities.map((n) => n.id),
  ]);
  for (const n of nodes) {
    if (!accounted.has(n.id)) {
      coreRecipes.push(n);
      coreIds.add(n.id);
    }
  }

  return {
    coreRecipes,
    coreIds,
    primaryInputs,
    primaryOutputs,
    extraInputs,
    disposalCandidates,
    disposalCandidateIds,
    disposalTier,
    disposalUtilities,
  };
}

function layoutCoreRecipes(coreRecipes, edges, sizes, dir, cfg, spineOrder) {
  const corePos = {};
  if (!coreRecipes.length) return corePos;

  const coreIds = new Set(coreRecipes.map((n) => n.id));
  const useDagre = Boolean(globalThis.dagre && globalThis.dagre.graphlib);

  if (useDagre) {
    try {
      const g = new globalThis.dagre.graphlib.Graph({ multigraph: true });
      g.setGraph({
        rankdir: dir,
        align: undefined,
        nodesep: cfg.coreCrossSep,
        ranksep: cfg.coreMainSep,
        edgesep: dir === "TB" ? 28 : 32,
        marginx: 0,
        marginy: 0,
        acyclicer: "greedy",
        ranker: "network-simplex",
      });
      g.setDefaultEdgeLabel(() => ({}));

      for (const n of coreRecipes) {
        const sz = sizes.get(n.id);
        g.setNode(n.id, { width: sz.w, height: sz.h });
      }

      const edgeWeights = { primary: 5, recycled: 1 };
      edges.forEach((e, idx) => {
        if (!coreIds.has(e.src) || !coreIds.has(e.dst) || e.src === e.dst) return;
        const weight = edgeWeights[e.role] || 2;
        g.setEdge(e.src, e.dst, { weight, minlen: 1 }, `ce${idx}`);
      });

      globalThis.dagre.layout(g);

      for (const n of coreRecipes) {
        const dn = g.node(n.id);
        const sz = sizes.get(n.id);
        if (!dn || !Number.isFinite(dn.x) || !Number.isFinite(dn.y)) continue;
        corePos[n.id] = {
          x: Math.round(dn.x - sz.w / 2),
          y: Math.round(dn.y - sz.h / 2),
          w: sz.w,
          h: sz.h,
        };
      }
    } catch (_) {
      // Fall through to deterministic layer placement below
    }
  }

  // Fallback layer-based placement if Dagre is absent or failed
  if (Object.keys(corePos).length !== coreRecipes.length) {
    const byLayer = new Map();
    for (const n of coreRecipes) {
      const layer = n.layer || 1;
      if (!byLayer.has(layer)) byLayer.set(layer, []);
      byLayer.get(layer).push(n);
    }
    const layers = [...byLayer.keys()].sort((a, b) => a - b);
    let mainCursor = 0;
    for (const layer of layers) {
      const list = byLayer.get(layer);
      const maxMain = Math.max(...list.map((n) => (dir === "LR" ? sizes.get(n.id).w : sizes.get(n.id).h)));
      let crossCursor = 0;
      for (const n of list) {
        const sz = sizes.get(n.id);
        if (dir === "LR") {
          corePos[n.id] = { x: Math.round(mainCursor), y: Math.round(crossCursor), w: sz.w, h: sz.h };
          crossCursor += sz.h + cfg.coreCrossSep;
        } else {
          corePos[n.id] = { x: Math.round(crossCursor), y: Math.round(mainCursor), w: sz.w, h: sz.h };
          crossCursor += sz.w + cfg.coreCrossSep;
        }
      }
      mainCursor += maxMain + cfg.coreMainSep;
    }
  }

  // Snap spine nodes onto a shared cross-axis centerline whenever it causes zero overlap
  const validSpine = spineOrder.filter((id) => corePos[id]);
  if (validSpine.length >= 2) {
    const crossCenters = validSpine
      .map((id) => {
        const b = corePos[id];
        return dir === "LR" ? b.y + b.h / 2 : b.x + b.w / 2;
      })
      .sort((a, b) => a - b);
    const targetCrossCenter = crossCenters[Math.floor(crossCenters.length / 2)];

    const candidate = {};
    for (const [id, b] of Object.entries(corePos)) {
      candidate[id] = { ...b };
    }
    for (const id of validSpine) {
      const b = candidate[id];
      if (dir === "LR") b.y = Math.round(targetCrossCenter - b.h / 2);
      else b.x = Math.round(targetCrossCenter - b.w / 2);
    }

    const boxes = Object.values(candidate);
    const pad = 16;
    let hasCollision = false;
    for (let i = 0; i < boxes.length && !hasCollision; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        if (
          a.x < b.x + b.w + pad &&
          a.x + a.w + pad > b.x &&
          a.y < b.y + b.h + pad &&
          a.y + a.h + pad > b.y
        ) {
          hasCollision = true;
          break;
        }
      }
    }
    if (!hasCollision) {
      for (const id of validSpine) {
        corePos[id] = candidate[id];
      }
    }
  }

  return corePos;
}

function computeLayout(solution, direction) {
  const dir = direction === "LR" ? "LR" : "TB";
  const nodes = solution?.nodes || [];
  const edges = solution?.edges || [];
  const { spineIds, spineOrder } = findSpine(solution || { nodes: [], edges: [] });

  if (!nodes.length) {
    return { pos: {}, spineIds };
  }

  const outAdj = new Map();
  const inAdj = new Map();
  for (const e of edges) {
    if (!outAdj.has(e.src)) outAdj.set(e.src, []);
    outAdj.get(e.src).push(e);
    if (!inAdj.has(e.dst)) inAdj.set(e.dst, []);
    inAdj.get(e.dst).push(e);
  }

  const sizes = new Map();
  for (const n of nodes) {
    sizes.set(n.id, defaultBoxSize(n));
  }

  const cfg =
    dir === "LR"
      ? {
          coreMainSep: 112,
          coreCrossSep: 56,
          endMainGap: 108,
          endCrossGap: 26,
          extraRailGap: 108,
          disposalRailGap: 108,
          tierStepGap: 98,
          railMainGap: 24,
          convergeLift: 38,
          divergeLift: 32,
          utilityGap: 108,
        }
      : {
          coreMainSep: 96,
          coreCrossSep: 56,
          endMainGap: 92,
          endCrossGap: 26,
          extraRailGap: 138,
          disposalRailGap: 138,
          tierStepGap: 126,
          railMainGap: 22,
          convergeLift: 30,
          divergeLift: 26,
          utilityGap: 72,
        };

  const mainPos = (b) => (dir === "LR" ? b.x : b.y);
  const crossPos = (b) => (dir === "LR" ? b.y : b.x);
  const mainDim = (sz) => (dir === "LR" ? sz.w : sz.h);
  const crossDim = (sz) => (dir === "LR" ? sz.h : sz.w);
  const mainCenter = (b) => mainPos(b) + (dir === "LR" ? b.w : b.h) / 2;
  const crossCenter = (b) => crossPos(b) + (dir === "LR" ? b.h : b.w) / 2;
  const makeBox = (m, c, sz, lane) =>
    dir === "LR"
      ? { x: Math.round(m), y: Math.round(c), w: sz.w, h: sz.h, lane }
      : { x: Math.round(c), y: Math.round(m), w: sz.w, h: sz.h, lane };

  const groups = classifyNodes(solution, outAdj, inAdj);

  // 1. Lay out core recipe subgraph
  const pos = layoutCoreRecipes(groups.coreRecipes, edges, sizes, dir, cfg, spineOrder);
  for (const n of groups.coreRecipes) {
    if (pos[n.id]) pos[n.id].lane = "core";
  }

  const coreBoxes = groups.coreRecipes.map((n) => pos[n.id]).filter(Boolean);
  let coreMainMin = coreBoxes.length ? Math.min(...coreBoxes.map(mainPos)) : 0;
  let coreMainMax = coreBoxes.length ? Math.max(...coreBoxes.map((b) => mainPos(b) + mainDim(b))) : 254;
  let coreCrossMin = coreBoxes.length ? Math.min(...coreBoxes.map(crossPos)) : 0;
  let coreCrossMax = coreBoxes.length ? Math.max(...coreBoxes.map((b) => crossPos(b) + crossDim(b))) : 128;

  const spineCrossCenters = spineOrder.filter((id) => pos[id]).map((id) => crossCenter(pos[id]));
  const defaultCrossCenter = spineCrossCenters.length
    ? spineCrossCenters.reduce((a, b) => a + b, 0) / spineCrossCenters.length
    : (coreCrossMin + coreCrossMax) / 2;
  const defaultMainCenter = (coreMainMin + coreMainMax) / 2;

  // 2. Place Primary Inputs at start of main axis (Left in LR / Top in TB)
  const primInBoxes = [];
  if (groups.primaryInputs.length) {
    const maxInMain = Math.max(...groups.primaryInputs.map((n) => mainDim(sizes.get(n.id))));
    const inItems = groups.primaryInputs.map((n, idx) => {
      const dstCenters = (outAdj.get(n.id) || [])
        .map((e) => (pos[e.dst] ? crossCenter(pos[e.dst]) : null))
        .filter((v) => v !== null);
      const desiredCenter = dstCenters.length
        ? dstCenters.reduce((a, b) => a + b, 0) / dstCenters.length
        : defaultCrossCenter;
      return {
        id: n.id,
        desiredCenter,
        span: crossDim(sizes.get(n.id)),
        sortKey: idx,
      };
    });
    const packedCross = packIntervals1D(inItems, cfg.endCrossGap);
    for (const n of groups.primaryInputs) {
      const sz = sizes.get(n.id);
      // Right-align (LR) / bottom-align (TB) primary inputs flush against the gap before core
      const m = coreMainMin - cfg.endMainGap - mainDim(sz);
      const c = packedCross.get(n.id) ?? defaultCrossCenter - crossDim(sz) / 2;
      pos[n.id] = makeBox(m, c, sz, "primary_in");
      primInBoxes.push(pos[n.id]);
    }
    // Keep unused maxInMain referenced only for clarity if needed later
    void maxInMain;
  }

  // 3. Place Primary Outputs at end of main axis (Right in LR / Bottom in TB)
  const primOutBoxes = [];
  if (groups.primaryOutputs.length) {
    const outItems = groups.primaryOutputs.map((n, idx) => {
      const srcCenters = (inAdj.get(n.id) || [])
        .map((e) => (pos[e.src] ? crossCenter(pos[e.src]) : null))
        .filter((v) => v !== null);
      const desiredCenter = srcCenters.length
        ? srcCenters.reduce((a, b) => a + b, 0) / srcCenters.length
        : defaultCrossCenter;
      return {
        id: n.id,
        desiredCenter,
        span: crossDim(sizes.get(n.id)),
        sortKey: idx,
      };
    });
    const packedCross = packIntervals1D(outItems, cfg.endCrossGap);
    for (const n of groups.primaryOutputs) {
      const sz = sizes.get(n.id);
      const m = coreMainMax + cfg.endMainGap;
      const c = packedCross.get(n.id) ?? defaultCrossCenter - crossDim(sz) / 2;
      pos[n.id] = makeBox(m, c, sz, "primary_out");
      primOutBoxes.push(pos[n.id]);
    }
  }

  // Helper: compute cross clearance taking into account any primary input/output boxes whose main range overlaps
  const endBoxes = primInBoxes.concat(primOutBoxes);
  function crossClearanceMin(mainStart, mainEnd, baseMin) {
    let minC = baseMin;
    for (const eb of endBoxes) {
      const eStart = mainPos(eb);
      const eEnd = eStart + mainDim(eb);
      if (mainStart < eEnd + 20 && mainEnd + 20 > eStart) {
        minC = Math.min(minC, crossPos(eb));
      }
    }
    return minC;
  }
  function crossClearanceMax(mainStart, mainEnd, baseMax) {
    let maxC = baseMax;
    for (const eb of endBoxes) {
      const eStart = mainPos(eb);
      const eEnd = eStart + mainDim(eb);
      if (mainStart < eEnd + 20 && mainEnd + 20 > eStart) {
        maxC = Math.max(maxC, crossPos(eb) + crossDim(eb));
      }
    }
    return maxC;
  }

  // 4. Place Extra Inputs Rail (-cross side: Top in LR / Left in TB)
  if (groups.extraInputs.length) {
    const consumerExtraCount = new Map();
    for (const n of groups.extraInputs) {
      const uniqueDsts = new Set((outAdj.get(n.id) || []).map((e) => e.dst));
      for (const dst of uniqueDsts) {
        consumerExtraCount.set(dst, (consumerExtraCount.get(dst) || 0) + 1);
      }
    }

    const extraItems = groups.extraInputs.map((n, idx) => {
      const dstCenters = (outAdj.get(n.id) || [])
        .map((e) => (pos[e.dst] ? mainCenter(pos[e.dst]) : null))
        .filter((v) => v !== null);
      const desiredCenter = dstCenters.length
        ? dstCenters.reduce((a, b) => a + b, 0) / dstCenters.length
        : defaultMainCenter;
      return {
        id: n.id,
        desiredCenter,
        span: mainDim(sizes.get(n.id)),
        sortKey: idx,
      };
    });

    const packedMain = packIntervals1D(extraItems, cfg.railMainGap);
    const railMainStart = Math.min(...extraItems.map((it) => packedMain.get(it.id)));
    const railMainEnd = Math.max(...extraItems.map((it) => packedMain.get(it.id) + it.span));
    const safeCrossMin = crossClearanceMin(railMainStart, railMainEnd, coreCrossMin);

    for (const n of groups.extraInputs) {
      const sz = sizes.get(n.id);
      const m = packedMain.get(n.id);
      const uniqueDsts = [...new Set((outAdj.get(n.id) || []).map((e) => e.dst))];
      const hasConvergeOrFanout =
        uniqueDsts.length > 1 || uniqueDsts.some((dst) => (consumerExtraCount.get(dst) || 0) >= 2);
      const lift = hasConvergeOrFanout ? cfg.convergeLift : 0;
      // Align inner edge of reagent card cleanly at safeCrossMin - extraRailGap - lift
      const c = safeCrossMin - cfg.extraRailGap - lift - crossDim(sz);
      pos[n.id] = makeBox(m, c, sz, "extra_in");
    }
  }

  // 5. Place Byproducts, Extracted Exports, Disposal Chains & Boiler-only Utilities (+cross side: Bottom in LR / Right in TB)
  const maxTier = groups.disposalCandidates.length
    ? Math.max(...groups.disposalCandidates.map((n) => groups.disposalTier.get(n.id) || 1))
    : 0;

  // Map boiler-only utilities to the disposal tier of their primary consumer (normally Tier 1)
  const utilitiesByTier = new Map();
  for (const u of groups.disposalUtilities) {
    const cTiers = (outAdj.get(u.id) || [])
      .map((e) => groups.disposalTier.get(e.dst))
      .filter((t) => t !== undefined);
    const t = cTiers.length ? Math.min(...cTiers) : 1;
    if (!utilitiesByTier.has(t)) utilitiesByTier.set(t, []);
    utilitiesByTier.get(t).push(u);
  }

  let prevTierCrossMax = coreCrossMax;
  const totalTiers = Math.max(maxTier, utilitiesByTier.size ? Math.max(...utilitiesByTier.keys()) : 0);

  for (let tier = 1; tier <= totalTiers; tier++) {
    const tierNodes = groups.disposalCandidates.filter((n) => (groups.disposalTier.get(n.id) || 1) === tier);
    const tierUtils = utilitiesByTier.get(tier) || [];
    if (!tierNodes.length && !tierUtils.length) continue;

    // Count sibling outputs from same parent for subtle diverge lift on Tier 1
    const parentOutCount = new Map();
    for (const n of tierNodes) {
      const uniqueSrcs = new Set((inAdj.get(n.id) || []).map((e) => e.src).filter((sid) => pos[sid]));
      for (const sid of uniqueSrcs) {
        parentOutCount.set(sid, (parentOutCount.get(sid) || 0) + 1);
      }
    }

    // Compute raw desired main center for each disposal node in this tier
    const nodeDesired = new Map();
    for (const n of tierNodes) {
      const srcCenters = (inAdj.get(n.id) || [])
        .map((e) => (pos[e.src] ? mainCenter(pos[e.src]) : null))
        .filter((v) => v !== null);
      const desired = srcCenters.length
        ? srcCenters.reduce((a, b) => a + b, 0) / srcCenters.length
        : defaultMainCenter;
      nodeDesired.set(n.id, desired);
    }

    // Build packing items: disposal nodes (weight 2) + adjacent boiler-only utilities (weight 1)
    const packItems = [];
    tierNodes.forEach((n, idx) => {
      packItems.push({
        id: n.id,
        desiredCenter: nodeDesired.get(n.id),
        span: mainDim(sizes.get(n.id)),
        weight: 2,
        sortKey: idx * 2,
        isUtility: false,
      });
    });

    const allNodeAnchors = [...nodeDesired.entries()];
    tierUtils.forEach((u, uIdx) => {
      const sz = sizes.get(u.id);
      const dstIds = [...new Set((outAdj.get(u.id) || []).map((e) => e.dst))];
      const consumerAnchors = dstIds
        .map((cid) => ({
          id: cid,
          center: nodeDesired.has(cid) ? nodeDesired.get(cid) : pos[cid] ? mainCenter(pos[cid]) : null,
          span: sizes.has(cid) ? mainDim(sizes.get(cid)) : 244,
        }))
        .filter((x) => x.center !== null);

      let desiredCenter = defaultMainCenter;
      let sortKey = -1;
      if (consumerAnchors.length === 1) {
        const ca = consumerAnchors[0];
        const offset = (ca.span + mainDim(sz)) / 2 + cfg.utilityGap;
        // Prefer the less crowded side of the boiler so other aligned byproducts aren't pushed unnecessarily
        const leftSpace = allNodeAnchors
          .filter(([oid, oc]) => oid !== ca.id && oc < ca.center)
          .reduce((best, [, oc]) => Math.min(best, ca.center - oc), Infinity);
        const rightSpace = allNodeAnchors
          .filter(([oid, oc]) => oid !== ca.id && oc > ca.center)
          .reduce((best, [, oc]) => Math.min(best, oc - ca.center), Infinity);
        const placeBefore = leftSpace >= rightSpace || leftSpace >= offset + ca.span * 0.75;
        desiredCenter = placeBefore ? ca.center - offset : ca.center + offset;
        sortKey = placeBefore ? -1 - uIdx : 1000 + uIdx;
      } else if (consumerAnchors.length > 1) {
        desiredCenter = consumerAnchors.reduce((a, x) => a + x.center, 0) / consumerAnchors.length;
        sortKey = uIdx;
      }

      packItems.push({
        id: u.id,
        desiredCenter,
        span: mainDim(sz),
        weight: 1,
        sortKey,
        isUtility: true,
      });
    });

    const utilEdgeSet = new Set();
    for (const u of tierUtils) {
      for (const e of outAdj.get(u.id) || []) {
        utilEdgeSet.add(`${u.id}->${e.dst}`);
        utilEdgeSet.add(`${e.dst}->${u.id}`);
      }
    }
    const packedMain = packIntervals1D(packItems, cfg.railMainGap, (a, b) =>
      utilEdgeSet.has(`${a.id}->${b.id}`) ? cfg.utilityGap : cfg.railMainGap
    );
    const railMainStart = Math.min(...packItems.map((it) => packedMain.get(it.id)));
    const railMainEnd = Math.max(...packItems.map((it) => packedMain.get(it.id) + it.span));

    const gapFromPrev = tier === 1 ? cfg.disposalRailGap : cfg.tierStepGap;
    const baseCrossMax = tier === 1 ? crossClearanceMax(railMainStart, railMainEnd, prevTierCrossMax) : prevTierCrossMax;

    let tierMaxCrossEnd = baseCrossMax + gapFromPrev;
    const nodeCrossCenter = new Map();

    for (const n of tierNodes) {
      const sz = sizes.get(n.id);
      const m = packedMain.get(n.id);
      const uniqueSrcs = [...new Set((inAdj.get(n.id) || []).map((e) => e.src).filter((sid) => pos[sid]))];
      const hasDiverge = tier === 1 && uniqueSrcs.some((sid) => (parentOutCount.get(sid) || 0) >= 2);
      const lift = hasDiverge ? cfg.divergeLift : 0;
      const c = baseCrossMax + gapFromPrev + lift;
      pos[n.id] = makeBox(m, c, sz, "disposal");
      nodeCrossCenter.set(n.id, c + crossDim(sz) / 2);
      tierMaxCrossEnd = Math.max(tierMaxCrossEnd, c + crossDim(sz));
    }

    for (const u of tierUtils) {
      const sz = sizes.get(u.id);
      const m = packedMain.get(u.id);
      const dstCenters = (outAdj.get(u.id) || [])
        .map((e) => nodeCrossCenter.get(e.dst))
        .filter((v) => v !== undefined);
      const targetC = dstCenters.length
        ? dstCenters.reduce((a, b) => a + b, 0) / dstCenters.length - crossDim(sz) / 2
        : baseCrossMax + gapFromPrev;
      const c = Math.max(baseCrossMax + gapFromPrev * 0.6, targetC);
      pos[u.id] = makeBox(m, c, sz, "disposal_util");
      tierMaxCrossEnd = Math.max(tierMaxCrossEnd, c + crossDim(sz));
    }

    prevTierCrossMax = tierMaxCrossEnd;
  }

  // 6. Normalize coordinates to start cleanly at (40, 40)
  const allBoxes = Object.values(pos);
  if (allBoxes.length) {
    const minX = Math.min(...allBoxes.map((b) => b.x));
    const minY = Math.min(...allBoxes.map((b) => b.y));
    const shiftX = 40 - minX;
    const shiftY = 40 - minY;
    for (const b of allBoxes) {
      b.x += shiftX;
      b.y += shiftY;
    }
  }

  return { pos, spineIds };
}

function pickSides(sb, db, role, direction) {
  const dir = direction === "LR" ? "LR" : "TB";
  const dx = db.x + db.w / 2 - (sb.x + sb.w / 2);
  const dy = db.y + db.h / 2 - (sb.y + sb.h / 2);
  const gapX = dx >= 0 ? db.x - (sb.x + sb.w) : sb.x - (db.x + db.w);
  const gapY = dy >= 0 ? db.y - (sb.y + sb.h) : sb.y - (db.y + db.h);

  if (dir === "TB") {
    if (sb.lane === "primary_in" && gapY >= -8) {
      return { srcSide: "bottom", dstSide: "top" };
    }
    if (sb.lane === "extra_in" && gapX >= -8) {
      return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
    }
    if (sb.lane === "disposal_util") {
      if (gapX <= 12) {
        return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
      }
      return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
    }
    if (db.lane === "disposal" && gapX >= 12) {
      return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
    }
    if (role === "reagent" || role === "byproduct_export" || role === "extracted_export" || role === "void" || role === "power") {
      if (gapX >= 16 && gapX >= gapY) {
        return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
      }
      if (gapY >= 16) {
        return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
      }
      if (Math.abs(dx) >= Math.abs(dy)) {
        return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
      }
      return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
    }
    if (Math.abs(dy) < Math.max(sb.h, db.h) * 0.7 && Math.abs(dx) > 120) {
      return dx > 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
    }
    if (dy >= -16) {
      return { srcSide: "bottom", dstSide: "top" };
    }
    // Upward return / feedback arc: loop smoothly around the left or right side
    if (role === "recycled" || Math.abs(dx) < Math.max(sb.w, db.w) * 1.1) {
      return dx >= 0 ? { srcSide: "right", dstSide: "right" } : { srcSide: "left", dstSide: "left" };
    }
    return dx > 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
  }

  // Left-to-Right mode
  if (sb.lane === "primary_in" && gapX >= -8) {
    return { srcSide: "right", dstSide: "left" };
  }
  if (sb.lane === "extra_in" && gapY >= -8) {
    return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
  }
  if (sb.lane === "disposal_util") {
    if (gapY <= 12) {
      return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
    }
    return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
  }
  if (db.lane === "disposal" && gapY >= 12) {
    return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
  }
  if (role === "reagent" || role === "byproduct_export" || role === "extracted_export" || role === "void" || role === "power") {
    if (gapY >= 16 && gapY >= gapX) {
      return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
    }
    if (gapX >= 16) {
      return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
    }
    if (Math.abs(dy) >= Math.abs(dx)) {
      return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
    }
    return dx >= 0 ? { srcSide: "right", dstSide: "left" } : { srcSide: "left", dstSide: "right" };
  }
  if (Math.abs(dx) < Math.max(sb.w, db.w) * 0.65 && Math.abs(dy) > 95) {
    return dy > 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
  }
  if (dx >= -20) return { srcSide: "right", dstSide: "left" };
  if (role === "recycled") {
    return dy >= 0 ? { srcSide: "bottom", dstSide: "bottom" } : { srcSide: "top", dstSide: "top" };
  }
  return dy >= 0 ? { srcSide: "bottom", dstSide: "top" } : { srcSide: "top", dstSide: "bottom" };
}

function portCoord(box, side, idx, count) {
  const frac = (idx + 1) / (count + 1);
  if (side === "right") return { x: box.x + box.w, y: box.y + box.h * (0.18 + 0.64 * frac) };
  if (side === "left") return { x: box.x, y: box.y + box.h * (0.18 + 0.64 * frac) };
  if (side === "bottom") return { x: box.x + box.w * (0.18 + 0.64 * frac), y: box.y + box.h };
  return { x: box.x + box.w * (0.18 + 0.64 * frac), y: box.y };
}

function makeCurve(p1, p2, s1, s2, bowOffset) {
  const bow = bowOffset || 0;
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const dist = Math.hypot(dx, dy);
  const pull = Math.min(140, Math.max(44, dist * 0.36));

  const c1 = { x: p1.x, y: p1.y };
  const c2 = { x: p2.x, y: p2.y };

  if (s1 === "right") c1.x += pull;
  else if (s1 === "left") c1.x -= pull;
  else if (s1 === "bottom") c1.y += pull;
  else c1.y -= pull;

  if (s2 === "left") c2.x -= pull;
  else if (s2 === "right") c2.x += pull;
  else if (s2 === "top") c2.y -= pull;
  else c2.y += pull;

  if (bow) {
    if (s1 === "bottom" || s1 === "top") {
      c1.x += bow;
      c2.x += bow;
    } else {
      c1.y += bow;
      c2.y += bow;
    }
  }

  const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  const lx = 0.125 * p1.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * p2.x;
  const ly = 0.125 * p1.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * p2.y;
  return { d, lx, ly };
}

export { computeLayout, pickSides, portCoord, makeCurve };
