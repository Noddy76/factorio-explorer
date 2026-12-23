/**
 * Factorio rich-text parser (`[item=...]`, `[fluid=...]`, `[virtual-signal=...]`,
 * `[entity=...]`, `[recipe=...]`, `[img=...]`, `[color=...]`, `[gps=...]`).
 * Returns structured token arrays for safe DOM or Canvas rendering.
 */

const TAG_RE = /\[([^\]]+)\]/g;

/**
 * Parse a Factorio rich-text string into tokens:
 *   { type: "text", text, color }
 *   { type: "icon", cat, name }
 */
export function parseRichText(input) {
  if (!input || typeof input !== "string") return [];
  const tokens = [];
  let lastIndex = 0;
  let currentColor = null;
  let match;

  TAG_RE.lastIndex = 0;
  while ((match = TAG_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: "text", text: input.slice(lastIndex, match.index), color: currentColor });
    }
    const raw = match[1].trim();
    lastIndex = TAG_RE.lastIndex;

    if (raw === "/color" || raw === "/font") {
      if (raw === "/color") currentColor = null;
      continue;
    }
    const eq = raw.indexOf("=");
    if (eq === -1) {
      tokens.push({ type: "text", text: match[0], color: currentColor });
      continue;
    }
    const key = raw.slice(0, eq).trim().toLowerCase();
    const val = raw.slice(eq + 1).trim();

    if (key === "color") {
      currentColor = parseFactorioColor(val);
    } else if (key === "item" || key === "fluid" || key === "recipe" || key === "entity" || key === "quality") {
      const parts = val.split(",");
      const name = parts[0].trim();
      let quality = null;
      for (let pi = 1; pi < parts.length; pi++) {
        const kv = parts[pi].trim();
        if (kv.startsWith("quality=")) {
          quality = kv.slice(8).trim() || null;
        }
      }
      if (name) tokens.push(quality ? { type: "icon", cat: key, name, quality } : { type: "icon", cat: key, name });
    } else if (key === "virtual-signal") {
      const name = val.split(",")[0].trim();
      if (name) tokens.push({ type: "icon", cat: "virtual", name });
    } else if (key === "img") {
      const slash = val.indexOf("/");
      if (slash !== -1) {
        let cat = val.slice(0, slash).trim();
        const name = val.slice(slash + 1).trim();
        if (cat === "virtual-signal") cat = "virtual";
        if (name) tokens.push({ type: "icon", cat, name });
      }
    } else if (key === "gps") {
      tokens.push({ type: "text", text: `(${val})`, color: currentColor });
    } else if (key === "font") {
      // Ignore font directives visually
    } else {
      tokens.push({ type: "text", text: match[0], color: currentColor });
    }
  }

  if (lastIndex < input.length) {
    tokens.push({ type: "text", text: input.slice(lastIndex), color: currentColor });
  }
  return tokens;
}

function parseFactorioColor(val) {
  if (!val) return null;
  if (val.startsWith("#")) return val;
  if (val.includes(",")) {
    const parts = val.split(",").map((s) => Number.parseFloat(s.trim()));
    if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
      const scale = Math.max(parts[0], parts[1], parts[2]) <= 1 ? 255 : 1;
      return `rgb(${Math.round(parts[0] * scale)}, ${Math.round(parts[1] * scale)}, ${Math.round(parts[2] * scale)})`;
    }
  }
  const named = {
    red: "#f87171",
    green: "#4ade80",
    blue: "#60a5fa",
    yellow: "#facc15",
    orange: "#fb923c",
    purple: "#c084fc",
    cyan: "#22d3ee",
    pink: "#f472b6",
    white: "#f8fafc",
    gray: "#94a3b8",
  };
  return named[val.toLowerCase()] || null;
}

/**
 * Strip rich-text tags to plain text for search matching & accessibility labels.
 */
export function richTextToPlain(input) {
  const tokens = parseRichText(input);
  let out = "";
  for (const t of tokens) {
    if (t.type === "text") out += t.text;
    else if (t.type === "icon") out += ` ${t.name.replace(/-/g, " ")} `;
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Resolve a canonical shared WebP icon URL using `prototypes.icon_paths` (with safe fallback).
 */
export function resolveIconUrl(iconsBase, iconPaths, cat, name) {
  const key = `${cat}:${name}`;
  if (iconPaths && iconPaths[key]) {
    return `${iconsBase}${iconPaths[key]}`;
  }
  const dir = cat === "virtual" ? "virtual-signal" : cat;
  return `${iconsBase}${dir}/${name}.webp`;
}

/**
 * Append safe DOM nodes for a Factorio rich-text string into `parentEl`.
 */
export function renderRichTextDOM(parentEl, input, iconsBase, iconPaths = null) {
  const tokens = parseRichText(input);
  for (const t of tokens) {
    if (t.type === "icon") {
      const img = document.createElement("img");
      img.className = "rt-icon";
      img.src = resolveIconUrl(iconsBase, iconPaths, t.cat, t.name);
      img.alt = t.name.replace(/-/g, " ");
      img.width = 16;
      img.height = 16;
      img.loading = "lazy";
      img.onerror = () => {
        img.replaceWith(document.createTextNode(`[${t.name}]`));
      };
      parentEl.append(img);
    } else if (t.text) {
      if (t.color) {
        const span = document.createElement("span");
        span.style.color = t.color;
        span.textContent = t.text;
        parentEl.append(span);
      } else {
        parentEl.append(document.createTextNode(t.text));
      }
    }
  }
}
