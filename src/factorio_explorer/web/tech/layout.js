/**
 * Layered DAG layout engine for the Technology Tree Explorer.
 *
 * - Hydrates build-time precomputed `network-simplex` LR/TB layouts in < 1 ms (zero main-thread Dagre).
 * - Computes dynamic Research Chain views off the main thread via `layout-worker.js` using
 *   shared `worker_rpc.js` (loading vendored `dagre.min.js` on demand only when needed).
 * - Precomputes edge AABBs and `Path2D` splines once per layout for fast Canvas 2D culling.
 */

import { createWorkerRpc } from "../shared/worker_rpc.js";

export const FULL_NODE_SIZE = { w: 238, h: 78 };
export const CHAIN_NODE_SIZE = { w: 248, h: 82 };

function computeBounds(nodes, edges) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of nodes.values()) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  for (const e of edges) {
    if (e.minX < minX) minX = e.minX;
    if (e.minY < minY) minY = e.minY;
    if (e.maxX > maxX) maxX = e.maxX;
    if (e.maxY > maxY) maxY = e.maxY;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 300, maxY: 200 };
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Convert a sequence of Dagre edge waypoints into a smooth SVG cubic/quadratic Bezier path string.
 */
export function buildEdgeSvgPath(points, dir) {
  if (!points || points.length < 2) return "";
  if (points.length === 2) {
    const [p0, p1] = points;
    if (dir === "LR") {
      const dx = Math.max(24, Math.abs(p1.x - p0.x) * 0.45);
      return `M${p0.x.toFixed(1)},${p0.y.toFixed(1)} C${(p0.x + dx).toFixed(1)},${p0.y.toFixed(1)} ${(p1.x - dx).toFixed(1)},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
    }
    const dy = Math.max(20, Math.abs(p1.y - p0.y) * 0.45);
    return `M${p0.x.toFixed(1)},${p0.y.toFixed(1)} C${p0.x.toFixed(1)},${(p0.y + dy).toFixed(1)} ${p1.x.toFixed(1)},${(p1.y - dy).toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }

  let d = `M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const next = points[i + 1];
    const mx = (p.x + next.x) * 0.5;
    const my = (p.y + next.y) * 0.5;
    d += ` Q${p.x.toFixed(1)},${p.y.toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)}`;
  }
  const last = points[points.length - 1];
  d += ` L${last.x.toFixed(1)},${last.y.toFixed(1)}`;
  return d;
}

/**
 * Build a cached Canvas 2D `Path2D` Bezier spline from edge waypoints (returns null outside browser).
 */
export function buildEdgePath2D(points, dir) {
  if (typeof Path2D !== "function" || !points || points.length < 2) return null;
  const path = new Path2D();
  if (points.length === 2) {
    const [p0, p1] = points;
    path.moveTo(p0.x, p0.y);
    if (dir === "LR") {
      const dx = Math.max(24, Math.abs(p1.x - p0.x) * 0.45);
      path.bezierCurveTo(p0.x + dx, p0.y, p1.x - dx, p1.y, p1.x, p1.y);
    } else {
      const dy = Math.max(20, Math.abs(p1.y - p0.y) * 0.45);
      path.bezierCurveTo(p0.x, p0.y + dy, p1.x, p1.y - dy, p1.x, p1.y);
    }
    return path;
  }

  path.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const next = points[i + 1];
    path.quadraticCurveTo(p.x, p.y, (p.x + next.x) * 0.5, (p.y + next.y) * 0.5);
  }
  const last = points[points.length - 1];
  path.lineTo(last.x, last.y);
  return path;
}

function decorateEdge(src, dst, points, dir) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = maxX = maxY = 0;
  }
  // Small curve bulge pad for 2-point Bezier handles so AABB culling is never tight
  const pad = 12;
  return {
    src,
    dst,
    points,
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
    path2d: buildEdgePath2D(points, dir),
  };
}

/**
 * Expand a compact baked/worker layout object `{ nodes: { n: [x,y] }, edges: [[s,d,flat]] }`
 * into a ready-to-render layout with `Map`, edge AABBs, and cached `Path2D` instances.
 */
export function hydrateCompactLayout(
  compact,
  { dir = "LR", nodeSize = FULL_NODE_SIZE, isChain = false, waveByNode = null, precomputed = false } = {}
) {
  const [nw, nh] = Array.isArray(compact.node_size)
    ? compact.node_size
    : [nodeSize.w, nodeSize.h];

  const nodes = new Map();
  for (const [name, xy] of Object.entries(compact.nodes || {})) {
    nodes.set(name, { x: xy[0], y: xy[1], w: nw, h: nh });
  }

  const edges = [];
  for (const entry of compact.edges || []) {
    const [src, dst, flat] = entry;
    const pts = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      pts.push({ x: flat[i], y: flat[i + 1] });
    }
    edges.push(decorateEdge(src, dst, pts, dir));
  }

  const bounds =
    Array.isArray(compact.bounds) && compact.bounds.length === 4
      ? {
          minX: compact.bounds[0],
          minY: compact.bounds[1],
          maxX: compact.bounds[2],
          maxY: compact.bounds[3],
        }
      : computeBounds(nodes, edges);

  return {
    nodes,
    edges,
    bounds,
    width: Math.max(300, Number(compact.w || compact.width || 0), bounds.maxX + 48),
    height: Math.max(200, Number(compact.h || compact.height || 0), bounds.maxY + 48),
    dir,
    isChain,
    waveByNode,
    precomputed,
  };
}

function fallbackTopologicalLayout(nodeNames, edges, dir, nodeSize) {
  const nodeSet = new Set(nodeNames);
  const indeg = new Map(nodeNames.map((n) => [n, 0]));
  const adj = new Map(nodeNames.map((n) => [n, []]));
  for (const e of edges) {
    if (nodeSet.has(e.src) && nodeSet.has(e.dst)) {
      adj.get(e.src).push(e.dst);
      indeg.set(e.dst, indeg.get(e.dst) + 1);
    }
  }
  const depth = new Map();
  const q = [];
  for (const [n, d] of indeg.entries()) {
    if (d === 0) {
      depth.set(n, 0);
      q.push(n);
    }
  }
  let head = 0;
  while (head < q.length) {
    const u = q[head++];
    for (const v of adj.get(u) || []) {
      depth.set(v, Math.max(depth.get(v) || 0, (depth.get(u) || 0) + 1));
      indeg.set(v, indeg.get(v) - 1);
      if (indeg.get(v) === 0) q.push(v);
    }
  }
  const byLayer = new Map();
  for (const n of nodeNames) {
    const l = depth.get(n) || 0;
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l).push(n);
  }

  const nodes = new Map();
  const layers = [...byLayer.keys()].sort((a, b) => a - b);
  let maxX = 0;
  let maxY = 0;
  for (const layer of layers) {
    const list = byLayer.get(layer).sort();
    list.forEach((n, idx) => {
      const x = dir === "LR" ? 48 + layer * (nodeSize.w + 76) : 48 + idx * (nodeSize.w + 36);
      const y = dir === "LR" ? 48 + idx * (nodeSize.h + 24) : 48 + layer * (nodeSize.h + 64);
      nodes.set(n, { x, y, w: nodeSize.w, h: nodeSize.h });
      maxX = Math.max(maxX, x + nodeSize.w + 48);
      maxY = Math.max(maxY, y + nodeSize.h + 48);
    });
  }

  const layoutEdges = edges.map((e) => {
    const s = nodes.get(e.src);
    const d = nodes.get(e.dst);
    const points =
      dir === "LR"
        ? [
            { x: s.x + s.w, y: s.y + s.h / 2 },
            { x: d.x, y: d.y + d.h / 2 },
          ]
        : [
            { x: s.x + s.w / 2, y: s.y + s.h },
            { x: d.x + d.w / 2, y: d.y },
          ];
    return decorateEdge(e.src, e.dst, points, dir);
  });

  const bounds = computeBounds(nodes, layoutEdges);
  return {
    nodes,
    edges: layoutEdges,
    bounds,
    width: Math.max(300, maxX, bounds.maxX + 48),
    height: Math.max(200, maxY, bounds.maxY + 48),
    dir,
    precomputed: false,
  };
}

function runSyncDagreLayout(graph, nodeNames, edges, dir, isChain, nodeSize, waveByNode) {
  const dagre = globalThis.dagre;
  if (!dagre || !dagre.graphlib || nodeNames.length === 0) {
    const res = fallbackTopologicalLayout(nodeNames, edges, dir, nodeSize);
    res.isChain = isChain;
    res.waveByNode = waveByNode;
    return res;
  }

  try {
    const g = new dagre.graphlib.Graph();
    g.setGraph({
      rankdir: dir,
      nodesep: isChain ? (dir === "LR" ? 22 : 30) : dir === "LR" ? 18 : 26,
      ranksep: isChain ? (dir === "LR" ? 68 : 62) : dir === "LR" ? 62 : 56,
      edgesep: 14,
      marginx: 48,
      marginy: 48,
      ranker: "network-simplex",
    });
    g.setDefaultEdgeLabel(() => ({}));

    const sortedNodes = [...nodeNames].sort((a, b) => {
      const oa = graph.techs[a]?.ord || a;
      const ob = graph.techs[b]?.ord || b;
      return oa.localeCompare(ob) || a.localeCompare(b);
    });

    for (const name of sortedNodes) {
      g.setNode(name, { width: nodeSize.w, height: nodeSize.h });
    }
    for (const e of edges) {
      g.setEdge(e.src, e.dst);
    }

    dagre.layout(g);

    const nodes = new Map();
    let maxX = 0;
    let maxY = 0;
    for (const name of sortedNodes) {
      const nd = g.node(name);
      if (!nd) continue;
      const x = nd.x - nd.width / 2;
      const y = nd.y - nd.height / 2;
      nodes.set(name, { x, y, w: nd.width, h: nd.height });
      maxX = Math.max(maxX, x + nd.width + 48);
      maxY = Math.max(maxY, y + nd.height + 48);
    }

    const layoutEdges = edges.map((e) => {
      const ed = g.edge(e.src, e.dst);
      const s = nodes.get(e.src);
      const d = nodes.get(e.dst);
      let pts =
        ed && Array.isArray(ed.points) && ed.points.length >= 2
          ? ed.points.map((p) => ({ x: p.x, y: p.y }))
          : null;
      if (pts && s && d) {
        if (dir === "LR") {
          pts[0] = { x: s.x + s.w, y: s.y + s.h / 2 };
          pts[pts.length - 1] = { x: d.x, y: d.y + d.h / 2 };
        } else {
          pts[0] = { x: s.x + s.w / 2, y: s.y + s.h };
          pts[pts.length - 1] = { x: d.x + d.w / 2, y: d.y };
        }
      } else if (s && d) {
        pts =
          dir === "LR"
            ? [
                { x: s.x + s.w, y: s.y + s.h / 2 },
                { x: d.x, y: d.y + d.h / 2 },
              ]
            : [
                { x: s.x + s.w / 2, y: s.y + s.h },
                { x: d.x + d.w / 2, y: d.y },
              ];
      }
      return decorateEdge(e.src, e.dst, pts || [], dir);
    });

    const gMeta = g.graph();
    const bounds = computeBounds(nodes, layoutEdges);
    return {
      nodes,
      edges: layoutEdges,
      bounds,
      width: Math.max(300, Number(gMeta?.width || 0), maxX, bounds.maxX + 48),
      height: Math.max(200, Number(gMeta?.height || 0), maxY, bounds.maxY + 48),
      dir,
      isChain,
      waveByNode,
      precomputed: false,
    };
  } catch (err) {
    console.warn("Dagre layout failed; using topological fallback:", err);
    const res = fallbackTopologicalLayout(nodeNames, edges, dir, nodeSize);
    res.isChain = isChain;
    res.waveByNode = waveByNode;
    return res;
  }
}

export function createLayoutEngine(graph, { workerUrl = null, dagreJsUrl = null } = {}) {
  const cache = new Map();
  let workerRpc = null;

  function resolveFullPrecomputed(dir, simplifyEdges) {
    const bundle = graph.proto && graph.proto.layouts;
    if (!bundle || typeof bundle !== "object") return null;
    const sameAsReduced = Boolean(bundle.same_as_reduced);
    const key = simplifyEdges || sameAsReduced ? dir : `${dir}_raw`;
    const compact = bundle[key];
    if (!compact || !compact.nodes) return null;
    const nodeSize =
      Array.isArray(bundle.node_size) && bundle.node_size.length === 2
        ? { w: bundle.node_size[0], h: bundle.node_size[1] }
        : FULL_NODE_SIZE;
    return { compact, nodeSize, effectiveSimplified: simplifyEdges || sameAsReduced };
  }

  function makeCacheKey({ mode, targetName, includeResearched, simplifyEdges, direction }) {
    const dir = direction === "TB" ? "TB" : "LR";
    const isChain = mode === "chain" && targetName && graph.techs[targetName];
    if (isChain) {
      return {
        dir,
        isChain: true,
        cacheKey: `chain:${targetName}:${includeResearched ? 1 : 0}:${dir}`,
      };
    }
    const sameAsReduced = Boolean(graph.proto?.layouts?.same_as_reduced);
    const effSimp = simplifyEdges || sameAsReduced ? 1 : 0;
    return {
      dir,
      isChain: false,
      cacheKey: `full:${effSimp}:${dir}`,
    };
  }

  function putCache(cacheKey, result) {
    if (cache.size > 24) {
      const firstChainKey = [...cache.keys()].find((k) => k.startsWith("chain:"));
      if (firstChainKey) cache.delete(firstChainKey);
    }
    cache.set(cacheKey, result);
    return result;
  }

  function buildSubset(isChain, targetName, includeResearched, simplifyEdges) {
    let nodeNames;
    let waveByNode = null;
    if (isChain) {
      const chain = graph.computeResearchChain(targetName, { includeResearched });
      nodeNames = [...chain.displaySet];
      waveByNode = chain.displayDepth;
    } else {
      nodeNames = Object.keys(graph.techs).filter(
        (n) => !graph.techs[n].h || (graph.techs[n].dep || []).length > 0
      );
    }
    const edges = graph.getEdgesForSubset(nodeNames, {
      transitiveReduce: isChain ? false : simplifyEdges,
    });
    return { nodeNames, edges, waveByNode };
  }

  /**
   * Synchronous layout computation (instant for cached or build-time precomputed full layouts,
   * with sync Dagre / topological fallback for Node tests or callers needing sync results).
   */
  function compute({
    mode = "full",
    targetName = null,
    includeResearched = false,
    simplifyEdges = true,
    direction = "LR",
  } = {}) {
    const { dir, isChain, cacheKey } = makeCacheKey({
      mode,
      targetName,
      includeResearched,
      simplifyEdges,
      direction,
    });
    if (cache.has(cacheKey)) return cache.get(cacheKey);

    if (!isChain) {
      const pre = resolveFullPrecomputed(dir, simplifyEdges);
      if (pre) {
        const hydrated = hydrateCompactLayout(pre.compact, {
          dir,
          nodeSize: pre.nodeSize,
          isChain: false,
          waveByNode: null,
          precomputed: true,
        });
        return putCache(cacheKey, hydrated);
      }
    }

    const { nodeNames, edges, waveByNode } = buildSubset(
      isChain,
      targetName,
      includeResearched,
      simplifyEdges
    );
    const nodeSize = isChain ? CHAIN_NODE_SIZE : FULL_NODE_SIZE;
    const result = runSyncDagreLayout(graph, nodeNames, edges, dir, isChain, nodeSize, waveByNode);
    return putCache(cacheKey, result);
  }

  /**
   * Async layout computation: returns cached or build-time precomputed layouts immediately
   * without touching a Worker, and runs dynamic Isolate Chain (or unbaked) layouts off-thread
   * via `layout-worker.js`.
   */
  async function computeAsync({
    mode = "full",
    targetName = null,
    includeResearched = false,
    simplifyEdges = true,
    direction = "LR",
  } = {}) {
    const { dir, isChain, cacheKey } = makeCacheKey({
      mode,
      targetName,
      includeResearched,
      simplifyEdges,
      direction,
    });
    if (cache.has(cacheKey)) return cache.get(cacheKey);

    if (!isChain) {
      const pre = resolveFullPrecomputed(dir, simplifyEdges);
      if (pre) {
        const hydrated = hydrateCompactLayout(pre.compact, {
          dir,
          nodeSize: pre.nodeSize,
          isChain: false,
          waveByNode: null,
          precomputed: true,
        });
        return putCache(cacheKey, hydrated);
      }
    }

    const { nodeNames, edges, waveByNode } = buildSubset(
      isChain,
      targetName,
      includeResearched,
      simplifyEdges
    );
    const nodeSize = isChain ? CHAIN_NODE_SIZE : FULL_NODE_SIZE;

    if (workerUrl && dagreJsUrl && typeof Worker === "function" && nodeNames.length > 0) {
      try {
        if (!workerRpc) {
          workerRpc = createWorkerRpc(workerUrl);
        }
        const nodeOrders = {};
        for (const n of nodeNames) {
          nodeOrders[n] = graph.techs[n]?.ord || n;
        }
        const compact = await workerRpc.call("layout", {
          dagreJsUrl,
          nodeNames,
          nodeOrders,
          edges: edges.map((e) => [e.src, e.dst]),
          dir,
          isChain,
          nodeSize: [nodeSize.w, nodeSize.h],
        });
        const hydrated = hydrateCompactLayout(compact, {
          dir,
          nodeSize,
          isChain,
          waveByNode,
          precomputed: false,
        });
        return putCache(cacheKey, hydrated);
      } catch (err) {
        console.warn("Layout worker failed; falling back to local layout:", err);
      }
    }

    const fallback = runSyncDagreLayout(graph, nodeNames, edges, dir, isChain, nodeSize, waveByNode);
    return putCache(cacheKey, fallback);
  }

  function destroy() {
    if (workerRpc) {
      workerRpc.terminate();
      workerRpc = null;
    }
  }

  return { compute, computeAsync, destroy };
}
