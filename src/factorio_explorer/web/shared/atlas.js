/**
 * Shared WebP icon atlas loader (`createImageBitmap` + `Image` fallback) and Canvas 2D draw helpers.
 * Reused across Factory Map (`/`) and Tech Tree (`/tech/`).
 */

export function isAtlasPageReady(page) {
  return Boolean(
    page &&
      (page.complete === undefined
        ? page.width > 0
        : page.complete && page.naturalWidth > 0)
  );
}

/**
 * Draw an atlas icon centered at `(cx, cy)` stretched to a `sizePx x sizePx` square.
 * Returns `1` if drawn, `0` if entry is null/missing, `-1` if page is still loading.
 */
export function drawAtlasIconEntry(ctx, entry, iconPages, cx, cy, sizePx) {
  if (!entry) return 0;
  const img = iconPages && iconPages[entry.p];
  if (!isAtlasPageReady(img)) return -1;
  const half = sizePx * 0.5;
  ctx.drawImage(img, entry.x, entry.y, entry.w, entry.h, cx - half, cy - half, sizePx, sizePx);
  return 1;
}

/**
 * Look up `iconKey` in `atlas.icons` and draw it centered at `(cx, cy)` with size `sizePx`.
 */
export function drawAtlasIcon(ctx, atlas, iconPages, iconKey, cx, cy, sizePx) {
  const entry = atlas && atlas.icons ? atlas.icons[iconKey] : null;
  if (!entry) return false;
  const img = iconPages && iconPages[entry.p];
  if (!isAtlasPageReady(img)) return false;
  const half = sizePx * 0.5;
  ctx.drawImage(img, entry.x, entry.y, entry.w, entry.h, cx - half, cy - half, sizePx, sizePx);
  return true;
}

/**
 * Draw an atlas icon aspect-ratio-preserved and centered inside `(dx, dy, boxW, boxH)`.
 * Returns `1` if drawn, `0` if entry is missing, `-1` if page is still loading.
 */
export function drawAtlasIconContained(ctx, entry, iconPages, dx, dy, boxW, boxH) {
  if (!entry) return 0;
  const img = iconPages && iconPages[entry.p];
  if (!isAtlasPageReady(img)) return -1;
  const ew = entry.w || 1;
  const eh = entry.h || 1;
  const scale = Math.min(boxW / ew, boxH / eh);
  const dw = ew * scale;
  const dh = eh * scale;
  const ox = dx + (boxW - dw) * 0.5;
  const oy = dy + (boxH - dh) * 0.5;
  ctx.drawImage(img, entry.x, entry.y, ew, eh, ox, oy, dw, dh);
  return 1;
}

function loadPageWithImageFallback(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load atlas page: ${url}`));
    img.src = url;
  });
}

async function decodeAtlasPage(url) {
  if (typeof fetch === "function" && typeof createImageBitmap === "function") {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${url}`);
      const blob = await resp.blob();
      return await createImageBitmap(blob);
    } catch (_) {
      // Fall back to HTMLImageElement if createImageBitmap fails in an older browser
    }
  }
  return loadPageWithImageFallback(url);
}

/**
 * Fetch and decode all WebP atlas pages off the main thread when `createImageBitmap` is available.
 * Invokes `onPageReady(index, bitmapOrImage)` as each page finishes decoding.
 */
export function loadAtlasPages(baseUrl, pageFiles, onPageReady = null) {
  const files = Array.isArray(pageFiles) ? pageFiles : [];
  const pages = new Array(files.length).fill(null);
  if (!baseUrl || files.length === 0) {
    return { pages, ready: Promise.resolve(pages) };
  }
  const normBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const tasks = files.map((fname, idx) =>
    decodeAtlasPage(`${normBase}${fname}`)
      .then((bmp) => {
        pages[idx] = bmp;
        if (typeof onPageReady === "function") onPageReady(idx, bmp);
        return bmp;
      })
      .catch((err) => {
        console.warn("Atlas page load failed:", fname, err);
        return null;
      })
  );
  return {
    pages,
    ready: Promise.all(tasks).then(() => pages),
  };
}
