/**
 * Reusable Dual-Canvas 2D pan/zoom viewport stage (base + transparent overlay).
 *
 * Matches Factory Map's architecture:
 * - Tracks viewport dimensions via `ResizeObserver` (zero forced reflows during pan/wheel).
 * - Coalesces pointer, wheel, pinch, and hover work onto a single `requestAnimationFrame` tick.
 * - Keeps separate `dirtyBase` and `dirtyOverlay` flags so hover/selection overlays never
 *   trigger base-layer redraws.
 */

export function createCanvasStage({
  viewportEl,
  baseCanvas,
  overlayCanvas = null,
  minScale = 0.08,
  maxScale = 2.4,
  onRenderBase = null,
  onRenderOverlay = null,
  onViewChange = null,
  onHover = null,
  onHoverLeave = null,
  onClick = null,
  onDoubleClick = null,
} = {}) {
  const baseCtx = baseCanvas.getContext("2d", { alpha: false });
  const overlayCtx = overlayCanvas ? overlayCanvas.getContext("2d", { alpha: true }) : null;

  let width = 1;
  let height = 1;
  let dpr = Math.min(2, window.devicePixelRatio || 1);
  let rectLeft = 0;
  let rectTop = 0;
  let rectStale = true;

  let tx = 40;
  let ty = 40;
  let scale = 1;

  let dirtyBase = true;
  let dirtyOverlay = true;
  let viewChanged = false;
  let rafId = 0;

  let pendingHover = null; // { sx, sy } | null
  let hoverDirty = false;

  // Pointer & pinch-zoom tracking
  const activePointers = new Map(); // pointerId -> { clientX, clientY }
  let dragPointerId = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginTx = 0;
  let dragOriginTy = 0;
  let didDrag = false;
  let pinchState = null; // { dist, midX, midY, worldX, worldY, scale }

  function clampScale(s) {
    return Math.max(minScale, Math.min(maxScale, s));
  }

  function refreshRect() {
    if (!rectStale) return;
    const rect = viewportEl.getBoundingClientRect();
    rectLeft = rect.left;
    rectTop = rect.top;
    rectStale = false;
  }

  function clientToLocal(clientX, clientY) {
    refreshRect();
    return { x: clientX - rectLeft, y: clientY - rectTop };
  }

  function screenToWorld(sx, sy) {
    return { x: (sx - tx) / scale, y: (sy - ty) / scale };
  }

  function worldToScreen(wx, wy) {
    return { x: wx * scale + tx, y: wy * scale + ty };
  }

  function getVisibleWorldBounds(padPx = 0) {
    const inv = 1 / scale;
    return {
      minX: (-padPx - tx) * inv,
      minY: (-padPx - ty) * inv,
      maxX: (width + padPx - tx) * inv,
      maxY: (height + padPx - ty) * inv,
    };
  }

  function getState() {
    return { tx, ty, scale, width, height, dpr };
  }

  function syncCanvasSize(nextW, nextH) {
    const w = Math.max(1, Math.floor(nextW));
    const h = Math.max(1, Math.floor(nextH));
    const nextDpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.max(1, Math.round(w * nextDpr));
    const ph = Math.max(1, Math.round(h * nextDpr));

    const changed = w !== width || h !== height || nextDpr !== dpr;
    width = w;
    height = h;
    dpr = nextDpr;
    rectStale = true;

    if (baseCanvas.width !== pw || baseCanvas.height !== ph) {
      baseCanvas.width = pw;
      baseCanvas.height = ph;
    }
    if (overlayCanvas && (overlayCanvas.width !== pw || overlayCanvas.height !== ph)) {
      overlayCanvas.width = pw;
      overlayCanvas.height = ph;
    }

    if (changed) {
      dirtyBase = true;
      dirtyOverlay = true;
      scheduleFrame();
    }
  }

  function flushFrame() {
    rafId = 0;

    if (hoverDirty) {
      hoverDirty = false;
      if (pendingHover && typeof onHover === "function") {
        const wpt = screenToWorld(pendingHover.sx, pendingHover.sy);
        onHover(wpt.x, wpt.y, pendingHover.sx, pendingHover.sy);
      }
    }

    const state = getState();

    if (dirtyBase && baseCtx) {
      dirtyBase = false;
      baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (typeof onRenderBase === "function") {
        onRenderBase(baseCtx, state);
      }
    }

    if (dirtyOverlay && overlayCtx) {
      dirtyOverlay = false;
      overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      overlayCtx.clearRect(0, 0, width, height);
      if (typeof onRenderOverlay === "function") {
        onRenderOverlay(overlayCtx, state);
      }
    }

    if (viewChanged) {
      viewChanged = false;
      if (typeof onViewChange === "function") {
        onViewChange(state);
      }
    }
  }

  function scheduleFrame() {
    if (!rafId) {
      rafId = requestAnimationFrame(flushFrame);
    }
  }

  function requestBaseRender() {
    dirtyBase = true;
    scheduleFrame();
  }

  function requestOverlayRender() {
    dirtyOverlay = true;
    scheduleFrame();
  }

  function requestFullRender() {
    dirtyBase = true;
    dirtyOverlay = true;
    scheduleFrame();
  }

  function setView(nextTx, nextTy, nextScale) {
    const s = clampScale(nextScale);
    if (
      Math.abs(nextTx - tx) < 1e-4 &&
      Math.abs(nextTy - ty) < 1e-4 &&
      Math.abs(s - scale) < 1e-6
    ) {
      return;
    }
    tx = nextTx;
    ty = nextTy;
    scale = s;
    dirtyBase = true;
    dirtyOverlay = true;
    viewChanged = true;
    scheduleFrame();
  }

  function zoomBy(factor, anchorX = width * 0.5, anchorY = height * 0.5) {
    const nextScale = clampScale(scale * factor);
    const ratio = nextScale / scale;
    const nextTx = anchorX - (anchorX - tx) * ratio;
    const nextTy = anchorY - (anchorY - ty) * ratio;
    setView(nextTx, nextTy, nextScale);
  }

  function fitBounds(bounds, { pad = 44, maxScale: cap = 1.05 } = {}) {
    if (!bounds) return;
    const bw = Math.max(1, bounds.maxX - bounds.minX);
    const bh = Math.max(1, bounds.maxY - bounds.minY);
    const vw = Math.max(160, width - pad * 2);
    const vh = Math.max(160, height - pad * 2);
    const fitScale = clampScale(Math.min(vw / bw, vh / bh, cap));
    const cx = (bounds.minX + bounds.maxX) * 0.5;
    const cy = (bounds.minY + bounds.maxY) * 0.5;
    setView(width * 0.5 - cx * fitScale, height * 0.5 - cy * fitScale, fitScale);
  }

  function centerOn(wx, wy, targetScale = null) {
    const nextScale = targetScale != null ? clampScale(targetScale) : scale;
    setView(width * 0.5 - wx * nextScale, height * 0.5 - wy * nextScale, nextScale);
  }

  function panBy(dx, dy) {
    setView(tx + dx, ty + dy, scale);
  }

  // --- Pointer, Wheel & Pinch Handlers ---
  function startPinch() {
    const pts = [...activePointers.values()];
    if (pts.length < 2) return;
    const p1 = clientToLocal(pts[0].clientX, pts[0].clientY);
    const p2 = clientToLocal(pts[1].clientX, pts[1].clientY);
    const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    const midX = (p1.x + p2.x) * 0.5;
    const midY = (p1.y + p2.y) * 0.5;
    const wpt = screenToWorld(midX, midY);
    pinchState = { dist, worldX: wpt.x, worldY: wpt.y, scale };
    dragPointerId = null;
    didDrag = true;
  }

  function onPointerDown(ev) {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    rectStale = true;
    activePointers.set(ev.pointerId, { clientX: ev.clientX, clientY: ev.clientY });

    if (activePointers.size === 2) {
      startPinch();
      return;
    }

    if (activePointers.size === 1) {
      dragPointerId = ev.pointerId;
      dragStartX = ev.clientX;
      dragStartY = ev.clientY;
      dragOriginTx = tx;
      dragOriginTy = ty;
      didDrag = false;
      try {
        viewportEl.setPointerCapture(ev.pointerId);
      } catch (_) {}
    }
  }

  function onPointerMove(ev) {
    if (activePointers.has(ev.pointerId)) {
      activePointers.set(ev.pointerId, { clientX: ev.clientX, clientY: ev.clientY });
    }

    if (pinchState && activePointers.size >= 2) {
      const pts = [...activePointers.values()];
      const p1 = clientToLocal(pts[0].clientX, pts[0].clientY);
      const p2 = clientToLocal(pts[1].clientX, pts[1].clientY);
      const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) * 0.5;
      const midY = (p1.y + p2.y) * 0.5;
      const nextScale = clampScale(pinchState.scale * (dist / pinchState.dist));
      const nextTx = midX - pinchState.worldX * nextScale;
      const nextTy = midY - pinchState.worldY * nextScale;
      setView(nextTx, nextTy, nextScale);
      return;
    }

    if (dragPointerId === ev.pointerId) {
      const dx = ev.clientX - dragStartX;
      const dy = ev.clientY - dragStartY;
      if (!didDrag && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        didDrag = true;
        viewportEl.classList.add("is-dragging");
      }
      if (didDrag) {
        setView(dragOriginTx + dx, dragOriginTy + dy, scale);
      }
      return;
    }

    if (ev.pointerType !== "touch" && typeof onHover === "function") {
      const local = clientToLocal(ev.clientX, ev.clientY);
      pendingHover = { sx: local.x, sy: local.y };
      hoverDirty = true;
      scheduleFrame();
    }
  }

  function onPointerUp(ev) {
    const wasDragging = didDrag;
    const wasPrimaryDrag = dragPointerId === ev.pointerId;
    activePointers.delete(ev.pointerId);

    if (activePointers.size < 2) {
      pinchState = null;
    }
    if (wasPrimaryDrag) {
      dragPointerId = null;
      viewportEl.classList.remove("is-dragging");
      try {
        viewportEl.releasePointerCapture(ev.pointerId);
      } catch (_) {}
      if (!wasDragging && typeof onClick === "function") {
        const local = clientToLocal(ev.clientX, ev.clientY);
        const wpt = screenToWorld(local.x, local.y);
        onClick(wpt.x, wpt.y, local.x, local.y, ev);
      }
    }
  }

  function onPointerCancel(ev) {
    activePointers.delete(ev.pointerId);
    if (dragPointerId === ev.pointerId) {
      dragPointerId = null;
      didDrag = false;
      viewportEl.classList.remove("is-dragging");
    }
    if (activePointers.size < 2) pinchState = null;
  }

  function onPointerEnter() {
    rectStale = true;
  }

  function onPointerLeave() {
    pendingHover = null;
    hoverDirty = false;
    if (typeof onHoverLeave === "function") {
      onHoverLeave();
    }
  }

  function onWheel(ev) {
    ev.preventDefault();
    let dy = ev.deltaY;
    if (ev.deltaMode === 1) dy *= 16;
    else if (ev.deltaMode === 2) dy *= 120;
    const local = clientToLocal(ev.clientX, ev.clientY);
    const factor = Math.exp(-dy * 0.0014);
    zoomBy(factor, local.x, local.y);
  }

  function onDblClick(ev) {
    if (typeof onDoubleClick !== "function") return;
    const local = clientToLocal(ev.clientX, ev.clientY);
    const wpt = screenToWorld(local.x, local.y);
    onDoubleClick(wpt.x, wpt.y, local.x, local.y, ev);
  }

  function onWindowResize() {
    rectStale = true;
    const rect = viewportEl.getBoundingClientRect();
    syncCanvasSize(rect.width, rect.height);
  }

  viewportEl.addEventListener("pointerdown", onPointerDown);
  viewportEl.addEventListener("pointermove", onPointerMove);
  viewportEl.addEventListener("pointerup", onPointerUp);
  viewportEl.addEventListener("pointercancel", onPointerCancel);
  viewportEl.addEventListener("pointerenter", onPointerEnter);
  viewportEl.addEventListener("pointerleave", onPointerLeave);
  viewportEl.addEventListener("wheel", onWheel, { passive: false });
  viewportEl.addEventListener("dblclick", onDblClick);
  window.addEventListener("resize", onWindowResize);

  let resizeObserver = null;
  const initialRect = viewportEl.getBoundingClientRect();
  rectLeft = initialRect.left;
  rectTop = initialRect.top;
  rectStale = false;
  syncCanvasSize(initialRect.width || viewportEl.clientWidth || 800, initialRect.height || viewportEl.clientHeight || 600);

  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const box = entry.contentRect;
        if (box.width > 0 && box.height > 0) {
          syncCanvasSize(box.width, box.height);
        }
      }
    });
    resizeObserver.observe(viewportEl);
  }

  function destroy() {
    if (rafId) cancelAnimationFrame(rafId);
    if (resizeObserver) resizeObserver.disconnect();
    viewportEl.removeEventListener("pointerdown", onPointerDown);
    viewportEl.removeEventListener("pointermove", onPointerMove);
    viewportEl.removeEventListener("pointerup", onPointerUp);
    viewportEl.removeEventListener("pointercancel", onPointerCancel);
    viewportEl.removeEventListener("pointerenter", onPointerEnter);
    viewportEl.removeEventListener("pointerleave", onPointerLeave);
    viewportEl.removeEventListener("wheel", onWheel);
    viewportEl.removeEventListener("dblclick", onDblClick);
    window.removeEventListener("resize", onWindowResize);
  }

  return {
    getState,
    screenToWorld,
    worldToScreen,
    getVisibleWorldBounds,
    setView,
    zoomBy,
    fitBounds,
    centerOn,
    panBy,
    requestBaseRender,
    requestOverlayRender,
    requestFullRender,
    destroy,
  };
}
