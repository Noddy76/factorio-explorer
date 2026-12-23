/**
 * Procedural Factorio rendering helpers for belts, connected pipes, 16-way & elevated rails,
 * inserters, walls, Alt-mode overlays, and cached rich-text station/tag labels.
 */

import {
  drawAtlasIcon,
  drawAtlasIconEntry,
  isAtlasPageReady as isPageReady,
} from "../shared/atlas.js";
import { parseRichText } from "./richtext.js";

export { drawAtlasIcon, drawAtlasIconEntry };

// Factorio 2.0/2.1 16-direction unit vectors (0=North -> 4=East -> 8=South -> 12=West)
export const DIR16_ANGLE = Array.from({ length: 16 }, (_, i) => (i * Math.PI) / 8 - Math.PI / 2);

const MODULE_COLORS = {
  speed: "#38bdf8",
  productivity: "#fb923c",
  efficiency: "#4ade80",
  quality: "#c084fc",
};

function modulePipColor(name) {
  const low = (name || "").toLowerCase();
  if (low.includes("prod")) return MODULE_COLORS.productivity;
  if (low.includes("speed")) return MODULE_COLORS.speed;
  if (low.includes("eff")) return MODULE_COLORS.efficiency;
  if (low.includes("qual")) return MODULE_COLORS.quality;
  return "#facc15";
}

function createOffscreen(w, h) {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/**
 * Draw an atlas icon cropped arithmetically against axis-aligned clip bounds `[cMinX, cMinY, cMaxX, cMaxY]`
 * — pixel-identical to `ctx.clip()` with zero GPU stencil/batch flushes.
 */
function drawClippedIconEntry(ctx, entry, iconPages, cx, cy, sizePx, cMinX, cMinY, cMaxX, cMaxY) {
  if (!entry) return 0;
  const img = iconPages[entry.p];
  if (!isPageReady(img)) return -1;

  const half = sizePx * 0.5;
  let dx = cx - half;
  let dy = cy - half;
  let dw = sizePx;
  let dh = sizePx;

  if (dx + dw <= cMinX || dx >= cMaxX || dy + dh <= cMinY || dy >= cMaxY) {
    return 1;
  }

  let sx = entry.x;
  let sy = entry.y;
  let sw = entry.w;
  let sh = entry.h;

  if (dx < cMinX) {
    const cut = cMinX - dx;
    const frac = cut / dw;
    sx += sw * frac;
    sw -= sw * frac;
    dx = cMinX;
    dw -= cut;
  }
  if (dx + dw > cMaxX) {
    const cut = dx + dw - cMaxX;
    const frac = cut / dw;
    sw -= sw * frac;
    dw -= cut;
  }
  if (dy < cMinY) {
    const cut = cMinY - dy;
    const frac = cut / dh;
    sy += sh * frac;
    sh -= sh * frac;
    dy = cMinY;
    dh -= cut;
  }
  if (dy + dh > cMaxY) {
    const cut = dy + dh - cMaxY;
    const frac = cut / dh;
    sh -= sh * frac;
    dh -= cut;
  }

  if (dw > 0.25 && dh > 0.25 && sw > 0.1 && sh > 0.1) {
    ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
  }
  return 1;
}

/**
 * Draw a transport belt (straight or curved) or underground belt cleanly at world (wx, wy).
 */
export function drawBeltOrUnderground(ctx, ent, proto, sx, sy, ppt) {
  const dir = ent[4] || 0;
  const ex = ent[6];
  const color = proto.bc || "#facc15";
  const angle = ((dir / 4) * Math.PI) / 2; // 0=N, 4=E, 8=S, 12=W
  const half = ppt * 0.5;

  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(angle);

  // Dark metallic belt bed
  const w = ppt * 0.84;
  ctx.fillStyle = "#2b323c";
  ctx.fillRect(-w * 0.5, -half, w, ppt);

  // Side rails
  ctx.fillStyle = "#475569";
  ctx.fillRect(-w * 0.5, -half, Math.max(1, ppt * 0.1), ppt);
  ctx.fillRect(w * 0.5 - Math.max(1, ppt * 0.1), -half, Math.max(1, ppt * 0.1), ppt);

  // Belt tier colored center strip / chevron
  ctx.fillStyle = color;
  if (ppt >= 12) {
    const cw = w * 0.34;
    const ch = ppt * 0.22;
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.4, ppt * 0.1);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    if (ex && ex.bs === "l") {
      ctx.moveTo(cw * 0.9, ch * 0.4);
      ctx.quadraticCurveTo(0, ch * 0.2, 0, -ch * 1.1);
    } else if (ex && ex.bs === "r") {
      ctx.moveTo(-cw * 0.9, ch * 0.4);
      ctx.quadraticCurveTo(0, ch * 0.2, 0, -ch * 1.1);
    } else {
      ctx.moveTo(-cw, ch * 0.5);
      ctx.lineTo(0, -ch * 0.9);
      ctx.lineTo(cw, ch * 0.5);
    }
    ctx.stroke();
  } else {
    ctx.fillRect(-w * 0.25, -half * 0.6, w * 0.5, half * 1.2);
  }

  // Underground hood cap
  if (proto.t === "underground-belt") {
    const isInput = ex && ex.ug === "i";
    ctx.fillStyle = "#1e293b";
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.2, ppt * 0.08);
    if (isInput) {
      ctx.fillRect(-w * 0.52, -half, w * 1.04, ppt * 0.52);
      ctx.strokeRect(-w * 0.52, -half, w * 1.04, ppt * 0.52);
    } else {
      ctx.fillRect(-w * 0.52, 0, w * 1.04, ppt * 0.5);
      ctx.strokeRect(-w * 0.52, 0, w * 1.04, ppt * 0.5);
    }
  }

  ctx.restore();
}

/**
 * Draw connected pipe (`d` holds 4-way bitmask N=1, E=2, S=4, W=8) or pipe-to-ground / heat-pipe.
 */
export function drawPipe(ctx, ent, proto, sx, sy, ppt, prototypes) {
  const et = proto.t;
  const d = ent[4] || 0;
  const ex = ent[6];
  const isHeat = et === "heat-pipe";
  const fluidName = ex && ex.fl ? ex.fl : null;
  const fluidColor =
    fluidName && prototypes.fluids && prototypes.fluids[fluidName]
      ? prototypes.fluids[fluidName].c
      : null;

  const outerColor = isHeat ? "#9a3412" : "#64748b";
  const innerColor = isHeat ? "#fb923c" : fluidColor || "#cbd5e1";
  const half = ppt * 0.5;
  const rOuter = Math.max(1.6, ppt * 0.24);
  const rInner = Math.max(1.0, ppt * 0.13);

  ctx.save();
  ctx.lineCap = "butt";

  if (et === "pipe-to-ground") {
    const angle = ((d / 4) * Math.PI) / 2;
    ctx.translate(sx, sy);
    ctx.rotate(angle);
    ctx.strokeStyle = outerColor;
    ctx.lineWidth = rOuter * 2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -half);
    ctx.stroke();

    ctx.strokeStyle = innerColor;
    ctx.lineWidth = rInner * 2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -half);
    ctx.stroke();

    ctx.fillStyle = "#334155";
    ctx.strokeStyle = fluidColor || "#94a3b8";
    ctx.lineWidth = Math.max(1, ppt * 0.07);
    ctx.beginPath();
    ctx.arc(0, 0, Math.max(2, ppt * 0.3), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    return;
  }

  const mask = d;
  const drawArms = (stroke, width) => {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.beginPath();
    if (mask & 1) { ctx.moveTo(sx, sy); ctx.lineTo(sx, sy - half); }
    if (mask & 2) { ctx.moveTo(sx, sy); ctx.lineTo(sx + half, sy); }
    if (mask & 4) { ctx.moveTo(sx, sy); ctx.lineTo(sx, sy + half); }
    if (mask & 8) { ctx.moveTo(sx, sy); ctx.lineTo(sx - half, sy); }
    ctx.stroke();
  };

  drawArms(outerColor, rOuter * 2);
  ctx.fillStyle = outerColor;
  ctx.beginPath();
  ctx.arc(sx, sy, rOuter, 0, Math.PI * 2);
  ctx.fill();

  drawArms(innerColor, rInner * 2);
  ctx.fillStyle = innerColor;
  ctx.beginPath();
  ctx.arc(sx, sy, rInner, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Draw Factorio 2.0/2.1 ground or elevated rail segment (straight, half-diagonal, curved-a/b, ramp).
 */
export function drawRail(ctx, ent, proto, sx, sy, ppt) {
  const et = proto.t;
  const dir = ent[4] || 0;
  const isElevated = et.startsWith("elevated-");
  const isRamp = et === "rail-ramp";
  const baseType = isElevated ? et.slice("elevated-".length) : et;
  const angle = (dir * Math.PI) / 8;

  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(angle);

  if (isElevated) {
    ctx.fillStyle = "rgba(0, 0, 0, 0.28)";
    ctx.fillRect(-ppt * 0.9, -ppt * 0.75 + ppt * 0.28, ppt * 1.8, ppt * 1.5);
  }

  const gauge = ppt * 0.56;
  const railW = Math.max(1.2, ppt * 0.11);
  const tieColor = isElevated ? "#64748b" : "#5c4a3a";
  const metalColor = isElevated ? "#e2e8f0" : "#cbd5e1";

  if (isRamp) {
    const h = ppt * 7.8;
    const w = ppt * 1.8;
    ctx.fillStyle = "#475569";
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth = Math.max(1, ppt * 0.08);
    ctx.fillRect(-w, -h, w * 2, h * 2);
    ctx.strokeRect(-w, -h, w * 2, h * 2);

    ctx.strokeStyle = metalColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    ctx.moveTo(-gauge, -h); ctx.lineTo(-gauge, h);
    ctx.moveTo(gauge, -h); ctx.lineTo(gauge, h);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (baseType === "straight-rail" || baseType === "legacy-straight-rail") {
    const len = dir % 4 === 0 ? ppt * 1.02 : ppt * 1.44;
    if (ppt >= 10) {
      ctx.strokeStyle = tieColor;
      ctx.lineWidth = Math.max(1.4, ppt * 0.14);
      const ties = dir % 4 === 0 ? 3 : 4;
      for (let i = 0; i < ties; i++) {
        const ty = -len + ((i + 0.5) * (2 * len)) / ties;
        ctx.beginPath();
        ctx.moveTo(-gauge * 1.45, ty);
        ctx.lineTo(gauge * 1.45, ty);
        ctx.stroke();
      }
    }
    ctx.strokeStyle = metalColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    ctx.moveTo(-gauge, -len); ctx.lineTo(-gauge, len);
    ctx.moveTo(gauge, -len); ctx.lineTo(gauge, len);
    ctx.stroke();
  } else if (baseType === "half-diagonal-rail") {
    const len = ppt * 2.15;
    ctx.rotate(Math.atan2(1, 2) - Math.PI / 4);
    if (ppt >= 10) {
      ctx.strokeStyle = tieColor;
      ctx.lineWidth = Math.max(1.3, ppt * 0.13);
      for (let i = -2; i <= 2; i++) {
        const ty = i * ppt * 0.72;
        ctx.beginPath();
        ctx.moveTo(-gauge * 1.4, ty);
        ctx.lineTo(gauge * 1.4, ty);
        ctx.stroke();
      }
    }
    ctx.strokeStyle = metalColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    ctx.moveTo(-gauge, -len); ctx.lineTo(-gauge, len);
    ctx.moveTo(gauge, -len); ctx.lineTo(gauge, len);
    ctx.stroke();
  } else {
    const bend = baseType === "curved-rail-a" ? 0.42 : 0.65;
    const len = ppt * 1.9;
    const cxOff = ppt * bend;
    if (ppt >= 10) {
      ctx.strokeStyle = tieColor;
      ctx.lineWidth = Math.max(1.2, ppt * 0.13);
      ctx.beginPath();
      ctx.moveTo(0, -len);
      ctx.quadraticCurveTo(cxOff, 0, cxOff * 0.7, len);
      ctx.stroke();
    }
    ctx.strokeStyle = metalColor;
    ctx.lineWidth = railW;
    for (const sgn of [-1, 1]) {
      const g = sgn * gauge;
      ctx.beginPath();
      ctx.moveTo(g, -len);
      ctx.quadraticCurveTo(cxOff + g, 0, cxOff * 0.7 + g, len);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * Draw rail signal / chain signal light indicator.
 */
export function drawRailSignal(ctx, ent, proto, sx, sy, ppt) {
  const isChain = proto.t === "rail-chain-signal";
  const r = Math.max(2, ppt * 0.24);
  ctx.save();
  ctx.fillStyle = "#1e293b";
  ctx.strokeStyle = isChain ? "#38bdf8" : "#4ade80";
  ctx.lineWidth = Math.max(1, ppt * 0.08);
  ctx.beginPath();
  ctx.arc(sx, sy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Draw connected wall (`d` holds 4-way mask N=1,E=2,S=4,W=8).
 */
export function drawWall(ctx, ent, sx, sy, ppt) {
  const mask = ent[4] || 0;
  const half = ppt * 0.5;
  const w = Math.max(2, ppt * 0.48);
  ctx.save();
  ctx.fillStyle = "#94a3b8";
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = Math.max(1, ppt * 0.06);
  ctx.fillRect(sx - w * 0.5, sy - w * 0.5, w, w);
  if (mask & 1) ctx.fillRect(sx - w * 0.4, sy - half, w * 0.8, half);
  if (mask & 2) ctx.fillRect(sx, sy - w * 0.4, half, w * 0.8);
  if (mask & 4) ctx.fillRect(sx - w * 0.4, sy, w * 0.8, half);
  if (mask & 8) ctx.fillRect(sx - half, sy - w * 0.4, half, w * 0.8);
  ctx.strokeRect(sx - w * 0.5, sy - w * 0.5, w, w);
  ctx.restore();
}

/**
 * Draw static articulated inserter sprite arm (hand_base + hand_closed) into chunk-local canvas space.
 * Returns BigInt bitmask of unloaded entityPages encountered (0n if complete).
 */
export function drawInserterSpriteArm(
  ctx,
  ent,
  spArmBase,
  spArmHand,
  wx0,
  wy0,
  tilePx,
  entityPages,
  isShadow = false,
  heldIcon = null,
  iconPages = null
) {
  const ex = ent[6];
  if (!ex || tilePx < 8 || !spArmBase || !spArmHand) return 0n;
  if (!ex.hp && !ex.ins) return 0n;

  const wantHd = tilePx >= 32;
  const resolveArmPage = (p) => {
    if (entityPages && typeof entityPages.resolvePage === "function") {
      const r = entityPages.resolvePage(p, wantHd);
      return { page: r.page, scale: r.scale, missing: r.missing };
    }
    const pg = entityPages ? entityPages[p] : null;
    const ready = isPageReady(pg);
    return { page: ready ? pg : null, scale: 1, missing: !ready };
  };
  const bRes = resolveArmPage(spArmBase.p);
  const hRes = resolveArmPage(spArmHand.p);
  let miss = 0n;
  if (bRes.missing) miss |= 1n << BigInt(spArmBase.p);
  if (hRes.missing) miss |= 1n << BigInt(spArmHand.p);
  if (!bRes.page || !hRes.page) return miss;

  const cx = (ent[2] - wx0) * tilePx + (isShadow ? tilePx * 0.14 : 0);
  const cy = (ent[3] - wy0) * tilePx + (isShadow ? tilePx * 0.08 : 0);
  const baseY = cy - (isShadow ? 0 : tilePx * 0.08);

  let targetX;
  let targetY;
  if (Array.isArray(ex.hp) && ex.hp.length >= 2) {
    targetX = (ex.hp[0] - wx0) * tilePx + (isShadow ? tilePx * 0.18 : 0);
    targetY = (ex.hp[1] - wy0) * tilePx + (isShadow ? tilePx * 0.10 : 0);
  } else {
    const [px, py] = ex.ins;
    const spx = (px - wx0) * tilePx + (isShadow ? tilePx * 0.18 : 0);
    const spy = (py - wy0) * tilePx + (isShadow ? tilePx * 0.10 : 0);
    targetX = cx + (spx - cx) * 0.52;
    targetY = cy + (spy - cy) * 0.52;
  }

  const reachPx = Math.hypot(targetX - cx, targetY - baseY);
  const elbowLift = Math.max(tilePx * 0.25, Math.min(tilePx * 0.65, tilePx * 0.50 - reachPx * 0.10));
  const elbowX = (cx + targetX) * 0.5 + (isShadow ? tilePx * 0.14 : 0);
  const elbowY = (baseY + targetY) * 0.5 + (isShadow ? tilePx * 0.06 : -elbowLift);

  const drawSegment = (page, scale, sp, x0, y0, x1, y1, widthScale) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1) return;
    const ang = Math.atan2(y1 - y0, x1 - x0) + Math.PI * 0.5;
    const drawW = Math.max(2, sp.ww * tilePx * widthScale);
    ctx.save();
    ctx.translate(x0, y0);
    ctx.rotate(ang);
    ctx.drawImage(page, sp.x * scale, sp.y * scale, sp.w * scale, sp.h * scale, -drawW * 0.5, -len, drawW, len);
    ctx.restore();
  };

  if (!isShadow && heldIcon && iconPages) {
    drawAtlasIconEntry(ctx, heldIcon, iconPages, targetX, targetY, tilePx * 0.42);
  }
  drawSegment(bRes.page, bRes.scale, spArmBase, cx, baseY, elbowX, elbowY, 0.9);
  drawSegment(hRes.page, hRes.scale, spArmHand, elbowX, elbowY, targetX, targetY, 0.85);
  return miss;
}

/**
 * Draw Factorio 2.1 Alt-mode inserter indicators (yellow pickup bar + yellow drop arrow).
 * Uses exact Factorio 2.1.25 `indication-line` / `indication-arrow` sprites (with procedural fallback)
 * and belt-lane-resolved drop target `[tx, ty]` when `ex.ins` has 6 elements.
 * Zero allocations — computes screen coords inline.
 */
export function drawInserterAltArrows(
  ctx,
  ent,
  camX,
  camY,
  halfW,
  halfH,
  ppt,
  indArrow = null,
  indLine = null,
  iconPages = null
) {
  const ex = ent[6];
  if (!ex || !ex.ins || ppt < 12) return;

  const ins = ex.ins;
  const px = ins[0];
  const py = ins[1];
  const dx = ins[2];
  const dy = ins[3];
  const tx = ins.length >= 6 ? ins[4] : dx;
  const ty = ins.length >= 6 ? ins[5] : dy;

  const ix = ent[2];
  const iy = ent[3];

  // Drop orientation comes from raw drop vector (inserter -> drop_position), NOT the lane-shifted target
  const ux = dx - ix;
  const uy = dy - iy;
  const uLen = Math.hypot(ux, uy) || 1;
  const nx = ux / uLen;
  const ny = uy / uLen;
  const dropAngle = Math.atan2(ny, nx) + Math.PI * 0.5;

  // Pickup orientation comes from pickup vector (inserter -> pickup_position)
  const pux = px - ix;
  const puy = py - iy;
  const pLen = Math.hypot(pux, puy) || 1;
  const pnx = pux / pLen;
  const pny = puy / pLen;
  const pickupAngle = Math.atan2(pny, pnx) + Math.PI * 0.5;

  // Factorio 2.1.25 exact indicator centers (measured at 128 px/tile):
  // - Pickup bar: 0.395 tiles back from pickup_position toward inserter (0.80 tiles sprite)
  // - Drop arrow: 0.453 tiles back from resolved target along drop axis (0.78 tiles sprite)
  const barBack = Math.min(0.395, pLen * 0.5);
  const barSx = (px - pnx * barBack - camX) * ppt + halfW;
  const barSy = (py - pny * barBack - camY) * ppt + halfH;

  const arrBack = Math.min(0.453, uLen * 0.5);
  const arrSx = (tx - nx * arrBack - camX) * ppt + halfW;
  const arrSy = (ty - ny * arrBack - camY) * ppt + halfH;

  drawIndicationLine(ctx, indLine, iconPages, barSx, barSy, ppt * 0.80, pickupAngle);
  drawIndicationArrow(ctx, indArrow, iconPages, arrSx, arrSy, ppt * 0.78, dropAngle);
}

// Cardinal flow forward vectors (fx, fy) and right-hand perpendicular (rx, ry) for dir 0,4,8,12
const DIR4_BASIS = {
  0: [0, -1, 1, 0],   // North: fwd=(0,-1), right=(+1,0)
  4: [1, 0, 0, 1],    // East:  fwd=(+1,0), right=(0,+1)
  8: [0, 1, -1, 0],   // South: fwd=(0,+1), right=(-1,0)
  12: [-1, 0, 0, -1], // West:  fwd=(-1,0), right=(0,-1)
};

/**
 * Draw exact per-item resources sitting on a transport belt, curved belt, underground belt, or splitter.
 *
 * Uses arithmetic source/dest rect cropping instead of `ctx.save()/clip()/restore()` (zero GPU stencil flushes)
 * and pre-resolved `iconByItemId` array lookups (zero per-item string allocations).
 * Returns `true` if any icon page wasn't loaded yet.
 */
export function drawBeltItems(ctx, ent, proto, sx, sy, ppt, iconByItemId, iconPages, stepPairsOverride = 0, itemPicsByItemId = null) {
  const ex = ent[6];
  if (!ex || !ex.bl || !ex.bl.length || !iconByItemId) return false;

  const dir = ent[4] || 0;
  const basis = DIR4_BASIS[dir] || DIR4_BASIS[0];
  const fx = basis[0];
  const fy = basis[1];
  const rx = basis[2];
  const ry = basis[3];
  const et = proto.t;
  const bs = ex.bs || null;
  const ug = ex.ug || null;
  const isSparseLod = ppt < 12;
  const iconSz = Math.max(3, ppt * (isSparseLod ? 0.56 : 0.50));
  const stepPairs = stepPairsOverride || (isSparseLod ? 6 : 2);
  const bls = ex.bls || null;
  const exHash = (Math.imul(Math.floor(ent[2] * 4) | 0, 374761393) + Math.imul(Math.floor(ent[3] * 4) | 0, 668265263)) | 0;

  // Precompute arithmetic clip bounds for underground belts, splitters, and lane-splitters (no ctx.clip() needed!)
  const isUg = et === "underground-belt";
  const isSplitter = et === "splitter";
  const isLaneSplitter = et === "lane-splitter";
  let ugMinX = -Infinity, ugMinY = -Infinity, ugMaxX = Infinity, ugMaxY = Infinity;
  if (isUg) {
    const pad = ppt * 0.9;
    const lip = ppt * 0.04;
    ugMinX = sx - pad; ugMinY = sy - pad; ugMaxX = sx + pad; ugMaxY = sy + pad;
    const ox = ug === "o" ? fx : -fx;
    const oy = ug === "o" ? fy : -fy;
    if (ox > 0) ugMinX = sx - lip;
    else if (ox < 0) ugMaxX = sx + lip;
    if (oy > 0) ugMinY = sy - lip;
    else if (oy < 0) ugMaxY = sy + lip;
  }

  // Draw lanes in north-to-south order for clean 2.5D overlap on horizontal West-facing belts (ry < 0)
  const rows = ex.bl;
  const revRows = ry < 0;
  const rStart = revRows ? rows.length - 1 : 0;
  const rEnd = revRows ? -1 : rows.length;
  const rStep = revRows ? -1 : 1;

  // Draw items along a vertical South-going belt back-to-front so southern items overlap northern ones
  const revItems = fy > 0;
  let missingIcon = false;

  for (let r = rStart; r !== rEnd; r += rStep) {
    const row = rows[r];
    const line = row[0];
    const lastIdx = row.length - 2;
    if (lastIdx < 1) continue;
    if (isUg && line > 2) continue;

    let cMinX = ugMinX, cMinY = ugMinY, cMaxX = ugMaxX, cMaxY = ugMaxY;
    if (isSplitter || isLaneSplitter) {
      const isOut = isSplitter ? line >= 5 : line >= 3;
      const pad = ppt * (isLaneSplitter ? 0.9 : 1.3);
      const lip = ppt * 0.06;
      cMinX = sx - pad; cMinY = sy - pad; cMaxX = sx + pad; cMaxY = sy + pad;
      const ox = isOut ? fx : -fx;
      const oy = isOut ? fy : -fy;
      if (ox > 0) cMinX = sx - lip;
      else if (ox < 0) cMaxX = sx + lip;
      if (oy > 0) cMinY = sy - lip;
      else if (oy < 0) cMaxY = sy + lip;
    }

    const iStart = revItems ? (1 + Math.floor((lastIdx - 1) / stepPairs) * stepPairs) : 1;
    const iStep = revItems ? -stepPairs : stepPairs;
    const needClip = isUg || isSplitter || isLaneSplitter;

    for (let i = iStart; revItems ? i >= 1 : i <= lastIdx; i += iStep) {
      const itemId = row[i];
      const pics = itemPicsByItemId ? itemPicsByItemId[itemId] : null;
      let entry = null;
      if (pics) {
        const vh = Math.imul((exHash + line * 31 + i * 17) | 0, 1274126177) >>> 16;
        entry = pics[vh % pics.length];
      } else {
        entry = iconByItemId[itemId];
      }
      if (!entry) continue;
      const pos = row[i + 1] * 0.01;
      let u = 0;
      let v = 0;

      if (et === "transport-belt") {
        if (bs === "l") {
          const R = line === 1 ? 0.27 : 0.73;
          const theta = Math.max(0, Math.min(Math.PI * 0.5, Math.PI * 0.5 - pos / R));
          u = 0.5 - R * Math.cos(theta);
          v = -0.5 + R * Math.sin(theta);
        } else if (bs === "r") {
          const R = line === 2 ? 0.27 : 0.73;
          const theta = Math.max(0, Math.min(Math.PI * 0.5, Math.PI * 0.5 - pos / R));
          u = 0.5 - R * Math.cos(theta);
          v = 0.5 - R * Math.sin(theta);
        } else {
          u = 0.5 - pos;
          v = line === 1 ? -0.23 : 0.23;
        }
      } else if (isUg) {
        v = line === 1 ? -0.23 : 0.23;
        u = ug === "o" ? (0.5 - pos) : (-pos);
      } else if (isSplitter) {
        const isOutput = line >= 5;
        const laneInPair = ((line - 1) % 2) === 0 ? -0.23 : 0.23;
        const beltSide = (line === 1 || line === 2 || line === 5 || line === 6) ? -0.5 : 0.5;
        v = beltSide + laneInPair;
        u = isOutput ? (0.5 - pos) : (0.2 - pos);
      } else if (isLaneSplitter) {
        const isOutput = line >= 3;
        v = ((line - 1) % 2) === 0 ? -0.23 : 0.23;
        u = isOutput ? (0.5 - pos) : (0.2 - pos);
      } else {
        u = 0.5 - pos;
        v = line === 1 ? -0.23 : 0.23;
      }

      const ix = sx + (fx * u + rx * v) * ppt;
      const iy = sy + (fy * u + ry * v) * ppt;
      let layers = 1;
      if (bls && !isSparseLod) {
        const pIdx = (i - 1) >> 1;
        for (let bi = 0; bi < bls.length; bi++) {
          if (bls[bi][0] === line && bls[bi][1] === pIdx) {
            layers = Math.min(4, bls[bi][2]);
            break;
          }
        }
      }
      const stepY = ppt * 0.065;
      for (let ly = 0; ly < layers; ly++) {
        const st = needClip
          ? drawClippedIconEntry(ctx, entry, iconPages, ix, iy - ly * stepY, iconSz, cMinX, cMinY, cMaxX, cMaxY)
          : drawAtlasIconEntry(ctx, entry, iconPages, ix, iy - ly * stepY, iconSz);
        if (st < 0) missingIcon = true;
      }
    }
  }

  return missingIcon;
}

function drawIconWithSoftShadow(ctx, iconEntry, shadowEntry, iconPages, cx, cy, iconSz, qualEntry = null) {
  if (shadowEntry && drawAtlasIconEntry(ctx, shadowEntry, iconPages, cx, cy, iconSz * 1.65) > 0) {
    // Factorio entity-info-dark-background (53px / 32px = 1.656x) radial halo drawn from icon atlas
  } else {
    ctx.fillStyle = "rgba(8, 10, 14, 0.74)";
    ctx.beginPath();
    ctx.arc(cx, cy, iconSz * 0.62, 0, Math.PI * 2);
    ctx.fill();
  }
  drawAtlasIconEntry(ctx, iconEntry, iconPages, cx, cy, iconSz);
  if (qualEntry) {
    const qSz = iconSz * 0.44;
    drawAtlasIconEntry(ctx, qualEntry, iconPages, cx - iconSz * 0.28, cy + iconSz * 0.28, qSz);
  }
}

function drawIndicationLine(ctx, indLine, iconPages, cx, cy, size, angleRad) {
  const page = indLine && iconPages ? iconPages[indLine.p] : null;
  ctx.save();
  ctx.translate(cx, cy);
  if (angleRad !== 0) ctx.rotate(angleRad);
  if (indLine && isPageReady(page)) {
    ctx.drawImage(page, indLine.x, indLine.y, indLine.w, indLine.h, -size * 0.5, -size * 0.5, size, size);
  } else {
    const hw = size * 0.49;
    const hh = Math.max(1.5, size * 0.11);
    ctx.fillStyle = "#facc15";
    ctx.strokeStyle = "#d97706";
    ctx.lineWidth = Math.max(1, size * 0.045);
    ctx.fillRect(-hw, -hh, hw * 2, hh * 2);
    ctx.strokeRect(-hw, -hh, hw * 2, hh * 2);
  }
  ctx.restore();
}

function drawIndicationArrow(ctx, indArrow, iconPages, cx, cy, size, angleRad) {
  const page = indArrow && iconPages ? iconPages[indArrow.p] : null;
  ctx.save();
  ctx.translate(cx, cy);
  if (angleRad !== 0) ctx.rotate(angleRad);
  if (indArrow && isPageReady(page)) {
    ctx.drawImage(page, indArrow.x, indArrow.y, indArrow.w, indArrow.h, -size * 0.5, -size * 0.5, size, size);
  } else {
    const hw = size * 0.32;
    const hh = size * 0.17;
    ctx.fillStyle = "#facc15";
    ctx.strokeStyle = "#d97706";
    ctx.lineWidth = Math.max(1, size * 0.05);
    ctx.beginPath();
    ctx.moveTo(0, -hh);
    ctx.lineTo(hw, hh);
    ctx.lineTo(-hw, hh);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

const ALERT_ICON_BY_STATUS = {
  no_power: "util:alert_electricity",
  not_plugged_in_electric_network: "util:alert_unplugged",
  no_fuel: "util:alert_fuel",
  no_ammo: "util:alert_ammo",
  no_path: "util:alert_no_path",
  not_connected_to_rail: "util:alert_no_path",
  cant_divide_segments: "util:alert_no_path",
  frozen: "util:alert_frozen",
  missing_required_fluid: "util:alert_fluid",
};

/**
 * Draw Factorio 2.1 Alt-Mode overlays: recipe/item/fluid icons with `icon_draw_specification` scale/shift,
 * 2x2 container/wagon item grids, lab science-pack grids, real module slot icons, splitter priority arrows
 * & lane-offset filters, mining-drill drop arrows, combinator direction arrows, inserter filter grids,
 * and real Factorio status alert icons.
 */
export function drawAltOverlay(
  ctx,
  rec,
  sx,
  sy,
  ppt,
  iconPages,
  showAlt,
  showStatus,
  iconsMap = null
) {
  const ent = rec.e;
  const proto = rec.proto;
  const ex = ent[6];
  const flags = ent[5] || 0;
  const et = proto.t;
  const dir = ent[4] || 0;
  const isGhost = (flags & 2) !== 0;

  const tileW = proto.bw || 1;
  const tileH = proto.bh || 1;
  const minTile = tileW < tileH ? tileW : tileH;
  const minDim = minTile * ppt;
  const isPipeLike = et === "pipe" || et === "infinity-pipe" || et === "pipe-to-ground";
  const isSmallOverlayOk =
    et === "mining-drill" || et === "arithmetic-combinator" || et === "decider-combinator" ||
    et === "splitter" || et === "lane-splitter" || et === "inserter";
  if (!isSmallOverlayOk && minDim < (isPipeLike ? 8 : 10)) return;

  const bw = tileW * ppt;
  const bh = tileH * ppt;
  const iconShadow = iconsMap ? iconsMap["util:icon_shadow"] || null : null;
  const indArrow = iconsMap ? iconsMap["util:indication_arrow"] || null : null;
  const ids = proto.ids || null;
  const cx = sx + (ids && ids.sh ? ids.sh[0] * ppt : 0);
  const cy = sy + (ids && ids.sh ? ids.sh[1] * ppt : 0);

  let drewCenterIcon = false;

  if (showAlt) {
    // 1. Inserter multi-filter icons (+ red blacklist X)
    if (et === "inserter" && rec.altFilters && rec.altFilters.length && ppt >= 12) {
      const flts = rec.altFilters;
      const count = flts.length;
      if (count === 1) {
        drawIconWithSoftShadow(ctx, flts[0], iconShadow, iconPages, cx, cy, 0.48 * ppt);
      } else {
        const subSz = 0.34 * ppt;
        const step = 0.34 * ppt;
        const cols = count <= 4 ? 2 : 3;
        const rows = Math.ceil(count / cols);
        for (let fi = 0; fi < count; fi++) {
          const r = Math.floor(fi / cols);
          const c = fi % cols;
          const rowCols = r === rows - 1 ? count - r * cols : cols;
          const ix = cx + (c - (rowCols - 1) * 0.5) * step;
          const iy = cy + (r - (rows - 1) * 0.5) * step;
          drawIconWithSoftShadow(ctx, flts[fi], iconShadow, iconPages, ix, iy, subSz);
        }
      }
      if (rec.altBlacklist) {
        const xr = (count === 1 ? 0.22 : 0.32) * ppt;
        ctx.save();
        ctx.strokeStyle = "#dc2626";
        ctx.lineWidth = Math.max(2, ppt * 0.08);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx - xr, cy - xr); ctx.lineTo(cx + xr, cy + xr);
        ctx.moveTo(cx + xr, cy - xr); ctx.lineTo(cx - xr, cy + xr);
        ctx.stroke();
        ctx.restore();
      }
      drewCenterIcon = true;
    }
    // 2. Splitter input/output priority arrows + lane-offset filter icon
    else if (rec.altSplitter && ppt >= 10) {
      const sp = rec.altSplitter;
      const basis = DIR4_BASIS[dir] || DIR4_BASIS[0];
      const fx = basis[0], fy = basis[1], rx = basis[2], ry = basis[3];
      const ang = ((dir >> 2) & 3) * (Math.PI * 0.5);
      const arrSz = 0.72 * ppt;
      if (sp.inSide === "l" || sp.inSide === "r") {
        const s = sp.inSide === "l" ? -0.5 : 0.5;
        drawIndicationArrow(
          ctx, indArrow, iconPages,
          sx + (-0.28 * fx + s * rx) * ppt,
          sy + (-0.28 * fy + s * ry) * ppt,
          arrSz, ang
        );
      }
      if (sp.outSide === "l" || sp.outSide === "r") {
        const s = sp.outSide === "l" ? -0.5 : 0.5;
        drawIndicationArrow(
          ctx, indArrow, iconPages,
          sx + (0.30 * fx + s * rx) * ppt,
          sy + (0.30 * fy + s * ry) * ppt,
          arrSz, ang
        );
      }
      if (sp.filterIcon) {
        const s = sp.outSide === "l" ? -0.5 : sp.outSide === "r" ? 0.5 : 0;
        drawIconWithSoftShadow(
          ctx, sp.filterIcon, iconShadow, iconPages,
          sx + (0.04 * fx + s * rx) * ppt,
          sy + (0.04 * fy + s * ry) * ppt,
          0.54 * ppt,
          sp.filterQual
        );
      }
      drewCenterIcon = true;
    }
    // 3. Multi-item grid for containers, cargo wagons (up to 2x2), and labs (up to 3x2 science packs)
    else if (rec.altItems && rec.altItems.length > 0) {
      const items = rec.altItems;
      const count = items.length;
      if (count === 1) {
        const rawScale =
          ids && ids.sc
            ? ids.sc
            : (et === "container" || et === "logistic-container" || et === "infinity-container" || et === "linked-container") && minTile <= 1.1
              ? 0.70
              : 1.0;
        const iconSz = rawScale * 0.85 * ppt;
        if (iconSz >= 6) {
          drawIconWithSoftShadow(ctx, items[0].icon, iconShadow, iconPages, cx, cy, iconSz, items[0].qualIcon);
          drewCenterIcon = true;
        }
      } else {
        const scaleMany =
          ((ids && (ids.sm || ids.sc)) ||
            (et === "lab" ? 1.45 : minTile <= 1.1 ? 0.72 : 1.0)) * 0.85;
        const cols = count <= 4 ? 2 : 3;
        const rows = Math.ceil(count / cols);
        const subTiles = count <= 4 ? scaleMany * 0.46 : scaleMany * 0.36;
        const subSz = subTiles * ppt;
        const step = (count <= 4 ? scaleMany * 0.50 : scaleMany * 0.40) * ppt;
        if (subSz >= 5) {
          for (let ii = 0; ii < count; ii++) {
            const r = Math.floor(ii / cols);
            const c = ii % cols;
            const rowCols = r === rows - 1 ? count - r * cols : cols;
            const ix = cx + (c - (rowCols - 1) * 0.5) * step;
            const iy = cy + (r - (rows - 1) * 0.5) * step;
            drawIconWithSoftShadow(ctx, items[ii].icon, iconShadow, iconPages, ix, iy, subSz, items[ii].qualIcon);
          }
          drewCenterIcon = true;
        }
      }
    }
    // 4. Single recipe / item / fluid icon using exact Factorio `icon_draw_specification` scale (0.85 tiles @ scale=1.0) & shift
    else if (rec.altIcon) {
      let worldIconTiles;
      if (ids && ids.sc) {
        worldIconTiles = ids.sc * 0.85;
      } else if (isPipeLike) {
        worldIconTiles = 0.50;
      } else if (et === "inserter") {
        worldIconTiles = 0.48;
      } else if (et === "storage-tank") {
        worldIconTiles = 0.85;
      } else if (
        (et === "container" || et === "logistic-container" || et === "infinity-container" || et === "linked-container") &&
        minTile <= 1.1
      ) {
        worldIconTiles = 0.70 * 0.85;
      } else {
        worldIconTiles = 0.85;
      }
      const iconSz = worldIconTiles * ppt;
      if (iconSz >= (isPipeLike ? 5 : 6)) {
        drawIconWithSoftShadow(ctx, rec.altIcon, iconShadow, iconPages, cx, cy, iconSz, rec.altQuality);
        drewCenterIcon = true;
      }
    }

    // 5. Mining-drill yellow output drop arrow (`vector_to_place_result`)
    if (!isGhost && et === "mining-drill" && proto.vtp && proto.vtp.length >= 2 && ppt >= 12) {
      let vx = proto.vtp[0];
      const vy = proto.vtp[1];
      if ((flags & 1) !== 0) vx = -vx;
      const d4 = (dir >> 2) & 3;
      let rvx = vx, rvy = vy;
      if (d4 === 1) { rvx = -vy; rvy = vx; }
      else if (d4 === 2) { rvx = -vx; rvy = -vy; }
      else if (d4 === 3) { rvx = vy; rvy = -vx; }
      drawIndicationArrow(ctx, indArrow, iconPages, sx + rvx * ppt, sy + rvy * ppt, 0.85 * ppt, d4 * (Math.PI * 0.5));
    }

    // 6. Combinator input & output direction arrows
    if ((et === "arithmetic-combinator" || et === "decider-combinator") && ppt >= 16) {
      const basis = DIR4_BASIS[dir] || DIR4_BASIS[0];
      const fx = basis[0], fy = basis[1];
      const ang = ((dir >> 2) & 3) * (Math.PI * 0.5);
      const arrSz = 0.80 * ppt;
      drawIndicationArrow(ctx, indArrow, iconPages, sx - fx * 0.92 * ppt, sy - fy * 0.92 * ppt, arrSz, ang);
      drawIndicationArrow(ctx, indArrow, iconPages, sx + fx * 0.92 * ppt, sy + fy * 0.92 * ppt, arrSz, ang);
    }

    // 7. Real module icons in bottom slot row (with dark slot backing + quality badge)
    if (rec.altModules && rec.altModules.length && minDim >= 24) {
      const mods = rec.altModules;
      const maxPerRow = 4;
      const rows = Math.ceil(mods.length / maxPerRow);
      const slotSz = Math.min(0.46, Math.max(0.26, minTile * 0.13)) * ppt;
      const gap = slotSz * 1.15;
      const baseY = sy + Math.min(bh * 0.34, bh * 0.5 - slotSz * 0.65) - (rows - 1) * gap * 0.5;
      for (let i = 0; i < mods.length; i++) {
        const r = Math.floor(i / maxPerRow);
        const c = i % maxPerRow;
        const rowLen = r === rows - 1 ? mods.length - r * maxPerRow : maxPerRow;
        const mx = sx + (c - (rowLen - 1) * 0.5) * gap;
        const my = baseY + r * gap;
        const half = slotSz * 0.54;
        ctx.fillStyle = "rgba(10, 14, 22, 0.82)";
        ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
        ctx.lineWidth = Math.max(0.8, slotSz * 0.06);
        ctx.fillRect(mx - half, my - half, half * 2, half * 2);
        ctx.strokeRect(mx - half, my - half, half * 2, half * 2);
        const m = mods[i];
        if (m.icon && drawAtlasIconEntry(ctx, m.icon, iconPages, mx, my, slotSz * 0.88) > 0) {
          if (m.qualIcon) {
            drawAtlasIconEntry(ctx, m.qualIcon, iconPages, mx - slotSz * 0.24, my + slotSz * 0.24, slotSz * 0.42);
          }
        } else {
          ctx.fillStyle = modulePipColor(m.name);
          ctx.beginPath();
          ctx.arc(mx, my, slotSz * 0.32, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  // 8. Real Factorio utility alert status icons (electricity, unplugged, fuel, ammo, no_path, fluid, frozen)
  if (showStatus && (flags & 48)) {
    const stName = ex && ex.st ? ex.st : "";
    const alertKey = ALERT_ICON_BY_STATUS[stName] || "util:alert_warning";
    const alertEntry = iconsMap ? iconsMap[alertKey] || iconsMap["util:alert_warning"] || null : null;
    const alertSz = Math.max(10, Math.min(0.85, Math.max(0.45, minTile * 0.28)) * ppt);
    const ax = drewCenterIcon ? sx + Math.min(bw * 0.28, ppt * 0.65) : sx;
    const ay = drewCenterIcon ? sy - Math.min(bh * 0.28, ppt * 0.65) : sy;
    if (alertEntry && drawAtlasIconEntry(ctx, alertEntry, iconPages, ax, ay, alertSz) > 0) {
      // Real Factorio alert icon drawn from icon atlas
    } else {
      const isErr = Boolean(flags & 32);
      const r = Math.max(3, alertSz * 0.32);
      ctx.fillStyle = isErr ? "#ef4444" : "#f59e0b";
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = Math.max(1.2, r * 0.28);
      ctx.beginPath();
      ctx.arc(ax, ay, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
}

const PORT_DIR_VEC = {
  0: [0, -1],
  4: [1, 0],
  8: [0, 1],
  12: [-1, 0],
};

/**
 * Draw Factorio Alt-mode building fluid-port icons & directional arrows (input / output / input-output)
 * on both real and ghost entities.
 */
export function drawFluidPortsAlt(
  ctx,
  rec,
  camX,
  camY,
  halfW,
  halfH,
  ppt,
  iconPages,
  arrowEntry,
  arrowBothEntry,
  iconShadowEntry
) {
  const ports = rec.fluidPorts;
  if (!ports || !ports.length || ppt < 12) return;

  const arrowSz = 0.72 * ppt;
  const iconSz = 0.50 * ppt;
  const arrowHalf = arrowSz * 0.5;
  const arrowPage = arrowEntry ? iconPages[arrowEntry.p] : null;
  const arrowBothPage = arrowBothEntry ? iconPages[arrowBothEntry.p] : null;
  const arrowReady = isPageReady(arrowPage);
  const arrowBothReady = isPageReady(arrowBothPage);

  for (let i = 0; i < ports.length; i++) {
    const pt = ports[i];
    const px = (rec.x + pt.rx - camX) * ppt + halfW;
    const py = (rec.y + pt.ry - camY) * ppt + halfH;
    const vec = PORT_DIR_VEC[pt.dir] || PORT_DIR_VEC[0];
    const ax = px + vec[0] * 0.5 * ppt;
    const ay = py + vec[1] * 0.5 * ppt;

    // 1. Directional cyan fluid arrow straddling the building port edge
    const outAngle = (pt.dir / 4) * (Math.PI * 0.5);
    const isBoth = pt.flow === 2;
    const angle = isBoth ? outAngle : (pt.flow === 1 ? outAngle : outAngle + Math.PI);
    const sp = isBoth ? arrowBothEntry : arrowEntry;
    const page = isBoth ? arrowBothPage : arrowPage;
    const ready = isBoth ? arrowBothReady : arrowReady;

    if (sp && ready) {
      ctx.save();
      ctx.translate(ax, ay);
      if (angle !== 0) ctx.rotate(angle);
      ctx.drawImage(page, sp.x, sp.y, sp.w, sp.h, -arrowHalf, -arrowHalf, arrowSz, arrowSz);
      ctx.restore();
    } else {
      // Crisp vector fallback while icon page streams in
      ctx.save();
      ctx.translate(ax, ay);
      if (angle !== 0) ctx.rotate(angle);
      ctx.fillStyle = "#22d3ee";
      ctx.strokeStyle = "#0369a1";
      ctx.lineWidth = Math.max(1, ppt * 0.04);
      const r = arrowSz * 0.36;
      ctx.beginPath();
      if (isBoth) {
        ctx.moveTo(-r * 0.45, -r * 0.55);
        ctx.lineTo(-r, r * 0.45);
        ctx.lineTo(r * 0.1, r * 0.45);
        ctx.closePath();
        ctx.moveTo(r * 0.45, r * 0.55);
        ctx.lineTo(r, -r * 0.45);
        ctx.lineTo(-r * 0.1, -r * 0.45);
        ctx.closePath();
      } else {
        ctx.moveTo(0, -r * 0.65);
        ctx.lineTo(r, r * 0.55);
        ctx.lineTo(-r, r * 0.55);
        ctx.closePath();
      }
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 2. Fluid type icon inside the port tile
    if (pt.icon && iconSz >= 6) {
      drawIconWithSoftShadow(ctx, pt.icon, iconShadowEntry, iconPages, px, py, iconSz);
    }
  }
}

// Offscreen bitmap cache for Factorio rich-text pill labels (eliminates regex parsing + measureText per frame)
const MAX_PILL_CACHE = 512;
const pillCache = new Map();
let measureCanvas = null;
let measureCtx = null;

export function clearRichLabelCache() {
  pillCache.clear();
}

function getMeasureCtx() {
  if (!measureCtx) {
    measureCanvas = createOffscreen(1, 1);
    measureCtx = measureCanvas.getContext("2d");
  }
  return measureCtx;
}

/**
 * Draw a Factorio rich-text pill label on Canvas (used for train stations, chart tags, players),
 * backed by an LRU offscreen bitmap cache so pan/zoom frames blit pre-rendered pills with zero text layout.
 */
export function drawRichLabelPill(ctx, text, x, y, atlas, iconPages, opts = {}) {
  const fontSize = opts.fontSize || 12;
  const bg = opts.bg || "rgba(15, 23, 42, 0.84)";
  const border = opts.border || "rgba(148, 163, 184, 0.55)";
  const fg = opts.fg || "#f8fafc";
  const dpr = opts.dpr || 1;
  const lead = opts.leadIcon;
  const leadKey = lead ? `${lead.type || "item"}:${lead.name}` : "";
  const cacheKey = `${dpr}|${fontSize}|${bg}|${border}|${fg}|${leadKey}|${text || ""}`;

  let entry = pillCache.get(cacheKey);
  if (entry) {
    // LRU touch
    pillCache.delete(cacheKey);
    pillCache.set(cacheKey, entry);
    ctx.drawImage(entry.canvas, x - entry.boxW * 0.5, y - entry.boxH * 0.5, entry.boxW, entry.boxH);
    return;
  }

  const tokens = parseRichText(text);
  if (!tokens.length && !lead) return;

  const iconSz = fontSize + 4;
  const padX = 7;
  const padY = 4;
  const fontStr = `600 ${fontSize}px Inter, system-ui, sans-serif`;

  const mctx = getMeasureCtx();
  mctx.font = fontStr;
  let contentW = 0;
  if (lead) contentW += iconSz + 4;
  const tokenWidths = new Float64Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "icon") {
      tokenWidths[i] = iconSz + 2;
      contentW += iconSz + 2;
    } else if (t.text) {
      const w = mctx.measureText(t.text).width;
      tokenWidths[i] = w;
      contentW += w;
    }
  }

  const boxW = Math.ceil(contentW + padX * 2);
  const boxH = Math.ceil(Math.max(iconSz, fontSize) + padY * 2);
  const padBleed = 2; // 1px border stroke headroom on each edge
  const drawW = boxW + padBleed * 2;
  const drawH = boxH + padBleed * 2;

  const off = createOffscreen(Math.ceil(drawW * dpr), Math.ceil(drawH * dpr));
  const octx = off.getContext("2d");
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.font = fontStr;

  octx.fillStyle = bg;
  octx.strokeStyle = border;
  octx.lineWidth = 1;
  octx.beginPath();
  octx.roundRect(padBleed, padBleed, boxW, boxH, 5);
  octx.fill();
  octx.stroke();

  let curX = padBleed + padX;
  const midY = padBleed + boxH * 0.5;
  let incomplete = false;

  if (lead) {
    const ic = atlas && atlas.icons ? atlas.icons[leadKey] : null;
    if (ic) {
      const st = drawAtlasIconEntry(octx, ic, iconPages, curX + iconSz * 0.5, midY, iconSz);
      if (st < 0) incomplete = true;
    }
    curX += iconSz + 4;
  }

  octx.textBaseline = "middle";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "icon") {
      const ik = `${t.cat}:${t.name}`;
      const ic = atlas && atlas.icons ? atlas.icons[ik] : null;
      const st = ic ? drawAtlasIconEntry(octx, ic, iconPages, curX + iconSz * 0.5, midY, iconSz) : 0;
      if (st < 0) {
        incomplete = true;
      } else if (st === 0) {
        octx.fillStyle = "#94a3b8";
        octx.fillText("■", curX, midY);
      } else if (t.quality && atlas && atlas.icons) {
        const qic = atlas.icons[`quality:${t.quality}`];
        if (qic) {
          const qst = drawAtlasIconEntry(octx, qic, iconPages, curX + iconSz * 0.22, midY + iconSz * 0.26, iconSz * 0.48);
          if (qst < 0) incomplete = true;
        }
      }
      curX += iconSz + 2;
    } else if (t.text) {
      octx.fillStyle = t.color || fg;
      octx.fillText(t.text, curX, midY);
      curX += tokenWidths[i];
    }
  }

  ctx.drawImage(off, x - drawW * 0.5, y - drawH * 0.5, drawW, drawH);

  // Only cache once icons are loaded so pills automatically refresh when icons-0.webp arrives
  if (!incomplete) {
    if (pillCache.size >= MAX_PILL_CACHE) {
      const oldest = pillCache.keys().next().value;
      pillCache.delete(oldest);
    }
    pillCache.set(cacheKey, { canvas: off, boxW: drawW, boxH: drawH });
  }
}
