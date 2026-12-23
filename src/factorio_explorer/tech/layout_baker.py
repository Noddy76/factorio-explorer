"""Offline build-time Tech Tree DAG layout baker using local `node` + vendored `dagre.min.js`.

Requires zero npm dependencies (`package.json` / `node_modules`): runs the already-vendored,
SHA-256-pinned `web/shared/vendor/dagre.min.js` directly inside Node's `vm` module, using
`ranker: "network-simplex"` for compact, low-crossing LR and TB layouts cached by graph hash.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

from ..progress import ProgressReporter, resolve_progress
from ..resources import vendor_dir
from ..site.assets import sha256_prefix

LAYOUT_SCHEMA_VERSION = 2
FULL_NODE_WIDTH = 238
FULL_NODE_HEIGHT = 78


def _vendor_dagre_path() -> Path:
    return vendor_dir() / "dagre.min.js"

_NODE_BAKER_SCRIPT = r"""
const fs = require("fs");
const vm = require("vm");

const dagrePath = process.argv[1];
const dagreCode = fs.readFileSync(dagrePath, "utf8");
const sandbox = {};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.runInNewContext(dagreCode, sandbox);
const dagre = sandbox.dagre;
if (!dagre || !dagre.graphlib || typeof dagre.layout !== "function") {
  throw new Error("Vendored dagre.min.js did not expose dagre.layout");
}

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const [nodeW, nodeH] = input.node_size;
const sortedNodes = [...input.nodes]
  .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
  .map((pair) => pair[0]);

const round1 = (v) => Math.round(v);

function layoutOne(dir, edges) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: dir,
    nodesep: dir === "LR" ? 18 : 26,
    ranksep: dir === "LR" ? 62 : 56,
    edgesep: 14,
    marginx: 48,
    marginy: 48,
    ranker: "network-simplex",
  });
  g.setDefaultEdgeLabel(() => ({}));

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
      pts = [[0, 0], [0, 0]];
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
  const width = round1(Math.max(300, Number(gMeta.width || 0), maxX + 48));
  const height = round1(Math.max(200, Number(gMeta.height || 0), maxY + 48));
  return {
    w: width,
    h: height,
    bounds: [round1(minX), round1(minY), round1(maxX), round1(maxY)],
    nodes: nodesOut,
    edges: edgesOut,
  };
}

const out = {
  v: input.version,
  node_size: input.node_size,
  same_as_reduced: Boolean(input.same_as_reduced),
  LR: layoutOne("LR", input.reduced_edges),
  TB: layoutOne("TB", input.reduced_edges),
};
if (!input.same_as_reduced) {
  out.LR_raw = layoutOne("LR", input.raw_edges);
  out.TB_raw = layoutOne("TB", input.raw_edges);
}

process.stdout.write(JSON.stringify(out));
"""


def _compute_edges(
    techs: dict[str, dict[str, Any]],
    node_set: set[str],
) -> tuple[list[list[str]], list[list[str]]]:
    """Compute raw and transitively-reduced direct edges within `node_set`."""
    ancestors: dict[str, set[str]] = {}

    def get_ancestors(name: str) -> set[str]:
        cached = ancestors.get(name)
        if cached is not None:
            return cached
        visited: set[str] = set()
        stack = [p for p in (techs[name].get("pre") or ()) if p in node_set]
        while stack:
            cur = stack.pop()
            if cur in visited or cur not in node_set:
                continue
            visited.add(cur)
            for pre in techs[cur].get("pre") or ():
                if pre in node_set and pre not in visited:
                    stack.append(pre)
        ancestors[name] = visited
        return visited

    raw_edges: list[list[str]] = []
    reduced_edges: list[list[str]] = []

    for v in sorted(node_set):
        pres = sorted({u for u in (techs[v].get("pre") or ()) if u in node_set})
        for u in pres:
            raw_edges.append([u, v])
        if len(pres) <= 1:
            for u in pres:
                reduced_edges.append([u, v])
            continue
        for u in pres:
            redundant = any(u in get_ancestors(w) for w in pres if w != u)
            if not redundant:
                reduced_edges.append([u, v])

    return raw_edges, reduced_edges


def _empty_layout_bundle() -> dict[str, Any]:
    empty = {"w": 300, "h": 200, "bounds": [0, 0, 300, 200], "nodes": {}, "edges": []}
    return {
        "v": LAYOUT_SCHEMA_VERSION,
        "node_size": [FULL_NODE_WIDTH, FULL_NODE_HEIGHT],
        "same_as_reduced": True,
        "LR": dict(empty),
        "TB": dict(empty),
    }


def bake_tech_layouts(
    techs: dict[str, dict[str, Any]],
    *,
    cache_dir: Path | None = None,
    force: bool = False,
    progress: ProgressReporter | None = None,
) -> dict[str, Any] | None:
    """Precompute full-tree LR and TB Dagre layouts (cached on disk by graph hash).

    Uses local `node` against the vendored `dagre.min.js` (zero npm packages).
    When `node` is not installed on `PATH`, logs a non-fatal notice and returns `None`
    so the browser falls back seamlessly to `layout-worker.js`.
    """
    node_names = sorted(
        n for n, t in techs.items() if not t.get("h") or len(t.get("dep") or ()) > 0
    )
    if not node_names:
        return _empty_layout_bundle()

    node_set = set(node_names)
    raw_edges, reduced_edges = _compute_edges(techs, node_set)
    same_as_reduced = len(raw_edges) == len(reduced_edges)

    dagre_path = _vendor_dagre_path()
    if not dagre_path.is_file():
        raise FileNotFoundError(f"Vendored dagre.min.js not found: {dagre_path}")

    dagre_hash = sha256_prefix(dagre_path.read_bytes(), length=12)
    input_payload: dict[str, Any] = {
        "version": LAYOUT_SCHEMA_VERSION,
        "dagre_hash": dagre_hash,
        "node_size": [FULL_NODE_WIDTH, FULL_NODE_HEIGHT],
        "nodes": [[n, str(techs[n].get("ord") or n)] for n in node_names],
        "reduced_edges": reduced_edges,
        "raw_edges": raw_edges if not same_as_reduced else [],
        "same_as_reduced": same_as_reduced,
    }
    input_bytes = json.dumps(input_payload, separators=(",", ":")).encode("utf-8")
    graph_hash = sha256_prefix(input_bytes, length=12)

    cache_fp: Path | None = None
    if cache_dir is not None:
        cache_dir.mkdir(parents=True, exist_ok=True)
        cache_fp = cache_dir / f"layouts.{graph_hash}.json"
        if not force and cache_fp.is_file():
            try:
                cached = json.loads(cache_fp.read_text(encoding="utf-8"))
                if isinstance(cached, dict) and cached.get("v") == LAYOUT_SCHEMA_VERSION:
                    return cached
            except Exception:
                pass

    node_bin = shutil.which("node")
    if not node_bin:
        resolve_progress(progress).log(
            "Node.js ('node') not found on PATH; skipping build-time Tech Tree layout baking "
            "(browser layout worker will compute layouts on demand).",
            step_id="build.tech",
        )
        return None

    proc = subprocess.run(
        [node_bin, "-e", _NODE_BAKER_SCRIPT, str(dagre_path)],
        input=input_bytes,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"Tech layout baker failed (exit {proc.returncode}): {stderr}")

    result = json.loads(proc.stdout.decode("utf-8"))

    if cache_fp is not None:
        tmp_fp = cache_fp.with_suffix(".json.tmp")
        tmp_fp.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
        tmp_fp.replace(cache_fp)

    return result
