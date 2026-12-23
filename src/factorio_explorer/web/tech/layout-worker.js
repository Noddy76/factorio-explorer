/* Classic Web Worker running vendored Dagre off the main thread for dynamic Research Chain layouts. */
"use strict";

let dagreLoadedUrl = null;

function round1(v) {
  return Math.round(v * 10) / 10;
}

function computeDagreLayout(payload) {
  const { dagreJsUrl, nodeNames, nodeOrders, edges, dir, isChain, nodeSize } = payload;

  if (!self.dagre) {
    if (!dagreJsUrl) {
      throw new Error("Missing dagreJsUrl for layout worker");
    }
    importScripts(dagreJsUrl);
    dagreLoadedUrl = dagreJsUrl;
  }

  const dagre = self.dagre;
  if (!dagre || !dagre.graphlib || typeof dagre.layout !== "function") {
    throw new Error("Vendored dagre.min.js did not expose dagre.layout");
  }

  const [nodeW, nodeH] = nodeSize;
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
    const oa = (nodeOrders && nodeOrders[a]) || a;
    const ob = (nodeOrders && nodeOrders[b]) || b;
    return oa.localeCompare(ob) || a.localeCompare(b);
  });

  for (const name of sortedNodes) {
    g.setNode(name, { width: nodeW, height: nodeH });
  }
  for (const [src, dst] of edges) {
    g.setEdge(src, dst);
  }

  dagre.layout(g);

  const nodesOut = {};
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const name of sortedNodes) {
    const nd = g.node(name);
    if (!nd) continue;
    const x = round1(nd.x - nodeW / 2);
    const y = round1(nd.y - nodeH / 2);
    nodesOut[name] = [x, y];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + nodeW > maxX) maxX = x + nodeW;
    if (y + nodeH > maxY) maxY = y + nodeH;
  }

  const edgesOut = [];
  for (const [src, dst] of edges) {
    const s = nodesOut[src];
    const d = nodesOut[dst];
    if (!s || !d) continue;
    const ed = g.edge(src, dst);
    let pts;
    if (ed && Array.isArray(ed.points) && ed.points.length >= 2) {
      pts = ed.points.map((p) => [round1(p.x), round1(p.y)]);
    } else {
      pts = [
        [0, 0],
        [0, 0],
      ];
    }
    if (dir === "LR") {
      pts[0] = [round1(s[0] + nodeW), round1(s[1] + nodeH / 2)];
      pts[pts.length - 1] = [round1(d[0]), round1(d[1] + nodeH / 2)];
    } else {
      pts[0] = [round1(s[0] + nodeW / 2), round1(s[1] + nodeH)];
      pts[pts.length - 1] = [round1(d[0] + nodeW / 2), round1(d[1])];
    }
    const flat = [];
    for (const [px, py] of pts) {
      flat.push(px, py);
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    edgesOut.push([src, dst, flat]);
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 300;
    maxY = 200;
  }

  const gMeta = g.graph() || {};
  return {
    w: round1(Math.max(300, Number(gMeta.width || 0), maxX + 48)),
    h: round1(Math.max(200, Number(gMeta.height || 0), maxY + 48)),
    bounds: [round1(minX), round1(minY), round1(maxX), round1(maxY)],
    nodes: nodesOut,
    edges: edgesOut,
    node_size: nodeSize,
    dir,
  };
}

self.onmessage = function (ev) {
  const msg = ev.data || {};
  const { id, type, payload } = msg;
  try {
    if (type === "layout") {
      const result = computeDagreLayout(payload);
      self.postMessage({ id, ok: true, result });
      return;
    }
    throw new Error(`Unknown layout worker message type: ${type}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
