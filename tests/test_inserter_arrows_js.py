"""Unit tests for Factorio 2.1 inserter Alt-mode arrows in map/procedural.js via Node.js ESM."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

WEB_ROOT = Path(__file__).resolve().parents[1] / "src" / "factorio_explorer" / "web"
PROCEDURAL_JS = WEB_ROOT / "map" / "procedural.js"


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js not available")
def test_draw_inserter_alt_arrows_lane_offset_and_orientation(tmp_path: Path) -> None:
    runner = tmp_path / "run_inserter_arrow_tests.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ drawInserterAltArrows }} from {json.dumps(PROCEDURAL_JS.as_uri())};

function makeRecordingCtx() {{
  const draws = [];
  let curTx = 0, curTy = 0, curRot = 0;
  const stack = [];
  return {{
    draws,
    save() {{ stack.push([curTx, curTy, curRot]); }},
    restore() {{ [curTx, curTy, curRot] = stack.pop(); }},
    translate(x, y) {{ curTx += x; curTy += y; }},
    rotate(a) {{ curRot += a; }},
    drawImage(page, sx, sy, sw, sh, dx, dy, dw, dh) {{
      draws.push({{ kind: "sprite", tag: page.tag, sx, sy, x: curTx, y: curTy, rot: curRot, dw, dh }});
    }},
    fillRect(x, y, w, h) {{
      draws.push({{ kind: "fallback_line", x: curTx, y: curTy, rot: curRot, w, h }});
    }},
    strokeRect() {{}},
    beginPath() {{}},
    moveTo() {{}},
    lineTo() {{}},
    closePath() {{}},
    fill() {{
      draws.push({{ kind: "fallback_arrow", x: curTx, y: curTy, rot: curRot }});
    }},
    stroke() {{}},
  }};
}}

const ppt = 64;
const halfW = 0;
const halfH = 0;
const indArrow = {{ p: 0, x: 10, y: 0, w: 64, h: 64 }};
const indLine = {{ p: 0, x: 80, y: 0, w: 64, h: 64 }};
const iconPages = [{{ tag: "icons0", complete: true, naturalWidth: 512, width: 512, height: 512 }}];

// 1. Flipped inserter dropping S onto parallel S-belt: target shifted East (+0.234)
// Raw drop is (5.5, 3.7), resolved belt lane target is (5.734, 3.7).
// Arrow must shift right to x=5.734, y=3.7-0.453=3.247, while pointing straight SOUTH (rot = PI)!
{{
  const ctx = makeRecordingCtx();
  const ent = [1, 0, 5.5, 2.5, 0, 1, {{ ins: [5.5, 1.5, 5.5, 3.7, 5.734, 3.7] }}];
  drawInserterAltArrows(ctx, ent, 0, 0, halfW, halfH, ppt, indArrow, indLine, iconPages);
  assert.equal(ctx.draws.length, 2);
  const [lineDraw, arrowDraw] = ctx.draws;
  assert.equal(lineDraw.sx, 80);
  assert.ok(Math.abs(lineDraw.x / ppt - 5.5) < 1e-4);
  assert.ok(Math.abs(lineDraw.y / ppt - (1.5 + 0.395)) < 1e-4);
  assert.ok(Math.abs(lineDraw.rot - 0) < 1e-6);

  assert.equal(arrowDraw.sx, 10);
  assert.ok(Math.abs(arrowDraw.x / ppt - 5.734) < 1e-4);
  assert.ok(Math.abs(arrowDraw.y / ppt - (3.7 - 0.453)) < 1e-4);
  assert.ok(Math.abs(arrowDraw.rot - Math.PI) < 1e-6, `Expected straight South (PI), got ${{arrowDraw.rot}}`);
}}

// 2. Curved belt (W->N): inserter drops N from (20.5, 2.5), resolved inner midpoint (20.188, 1.188).
// Drop arrow must sit at (20.188, 1.188 + 0.453) and still point straight NORTH (rot = 0), NOT tilted NW!
{{
  const ctx = makeRecordingCtx();
  const ent = [2, 0, 20.5, 2.5, 8, 0, {{ ins: [20.5, 3.5, 20.5, 1.3, 20.188, 1.188] }}];
  drawInserterAltArrows(ctx, ent, 0, 0, halfW, halfH, ppt, indArrow, indLine, iconPages);
  assert.equal(ctx.draws.length, 2);
  const arrowDraw = ctx.draws[1];
  assert.ok(Math.abs(arrowDraw.x / ppt - 20.188) < 1e-4);
  assert.ok(Math.abs(arrowDraw.y / ppt - (1.188 + 0.453)) < 1e-4);
  assert.ok(Math.abs(arrowDraw.rot - 0) < 1e-6, `Expected straight North (0), got ${{arrowDraw.rot}}`);
}}

// 3. 4-element fallback (non-belt target) & procedural fallback when sprites/pages omitted
{{
  const ctx = makeRecordingCtx();
  const ent = [3, 0, 10.5, 10.5, 12, 0, {{ ins: [9.5, 10.5, 11.7, 10.5] }}];
  drawInserterAltArrows(ctx, ent, 0, 0, halfW, halfH, ppt);
  assert.equal(ctx.draws.length, 2);
  assert.equal(ctx.draws[0].kind, "fallback_line");
  assert.equal(ctx.draws[1].kind, "fallback_arrow");
  assert.ok(Math.abs(ctx.draws[1].x / ppt - (11.7 - 0.453)) < 1e-4);
  assert.ok(Math.abs(ctx.draws[1].y / ppt - 10.5) < 1e-4);
  assert.ok(Math.abs(ctx.draws[1].rot - Math.PI * 0.5) < 1e-6);
}}

// 4. Long-handed inserter (2-tile reach): pickup bar stays 0.395 back from pu, arrow 0.453 back from target
{{
  const ctx = makeRecordingCtx();
  const ent = [4, 0, 36.5, 24.5, 0, 0, {{ ins: [36.5, 22.5, 36.5, 26.7, 36.266, 26.7] }}];
  drawInserterAltArrows(ctx, ent, 0, 0, halfW, halfH, ppt, indArrow, indLine, iconPages);
  assert.ok(Math.abs(ctx.draws[0].y / ppt - (22.5 + 0.395)) < 1e-4);
  assert.ok(Math.abs(ctx.draws[1].x / ppt - 36.266) < 1e-4);
  assert.ok(Math.abs(ctx.draws[1].y / ppt - (26.7 - 0.453)) < 1e-4);
}}

console.log("inserter_arrow_tests_ok");
""",
        encoding="utf-8",
    )
    res = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=True)
    assert "inserter_arrow_tests_ok" in res.stdout
