/**
 * Shared DOM helpers enforcing modern web performance best practices across surfaces.
 */

/**
 * Create an `<img>` icon element with `loading` and `decoding` assigned BEFORE `.src`
 * so Chromium honors `loading="lazy"` and never triggers eager fetches for offscreen icons.
 */
export function createIconImg({
  src,
  width,
  height,
  className = "",
  alt = "",
  lazy = true,
  decoding = "async",
} = {}) {
  const img = document.createElement("img");
  if (className) img.className = className;
  img.alt = alt;
  if (width != null) img.width = width;
  if (height != null) img.height = height;
  img.loading = lazy ? "lazy" : "eager";
  img.decoding = decoding;
  if (src) img.src = src;
  return img;
}
