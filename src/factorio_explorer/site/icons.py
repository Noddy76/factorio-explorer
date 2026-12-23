"""Central shared WebP icon registry, converter, cache, and publisher across all surfaces."""

from __future__ import annotations

import json
import shutil
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from PIL import Image

from ..progress import ProgressReporter, resolve_progress

# Cap standalone DOM technology icons at 128px (2x Retina for 30-56px UI slots)
MAX_TECH_ICON_DIM = 128
_ICON_CACHE_META_FILE = ".icon_cache_meta.json"

# Canonical Factorio icon category fallback search order (matching --dump-icon-sprites subdirs)
CATEGORY_FALLBACKS: dict[str, tuple[str, ...]] = {
    "virtual": ("virtual-signal", "virtual"),
    "virtual-signal": ("virtual-signal", "virtual"),
    "item": ("item", "entity", "recipe", "fluid"),
    "recipe": ("recipe", "item", "fluid", "entity"),
    "entity": ("entity", "item"),
    "fluid": ("fluid", "item"),
    "item-group": ("item-group",),
    "technology": ("technology",),
    "quality": ("quality",),
    "tile": ("tile", "item"),
}


def png_rel_to_webp_rel(rel_path: str) -> str:
    """Convert a relative icon path like 'item/iron-plate.png' to 'item/iron-plate.webp'."""
    if rel_path.endswith(".webp"):
        return rel_path
    if rel_path.endswith(".png"):
        return rel_path[:-4] + ".webp"
    return rel_path + ".webp"


class IconRegistry:
    """Collects and resolves unique icon references across Map, Flow Builder, and Tech Tree.

    Every resolved icon uses its canonical raw directory category and `.webp` extension
    (e.g. `item/iron-plate.webp`, `technology/automation.webp`, `virtual-signal/signal-A.webp`),
    guaranteeing zero duplicate files across surfaces and zero 404s.
    """

    def __init__(self, src_icons_dir: Path | None) -> None:
        self.src_icons_dir = src_icons_dir if (src_icons_dir and src_icons_dir.is_dir()) else None
        # Maps canonical webp relative path -> source relative path (under src_icons_dir)
        self._entries: dict[str, str] = {}

    @property
    def entries(self) -> dict[str, str]:
        return self._entries

    def register_raw_rel(self, raw_rel: str | None) -> str | None:
        """Register an existing raw icon path (e.g. from SQLite `icon_path`) and return its `.webp` rel."""
        if not raw_rel:
            return None
        clean = raw_rel.lstrip("/")
        if self.src_icons_dir is not None:
            src_fp = self.src_icons_dir / clean
            if not src_fp.is_file():
                # Fallback if stored as .webp or alternative extension
                if clean.endswith(".webp"):
                    alt = clean[:-5] + ".png"
                    if (self.src_icons_dir / alt).is_file():
                        clean = alt
                    else:
                        return None
                else:
                    return None
        webp_rel = png_rel_to_webp_rel(clean)
        self._entries[webp_rel] = clean
        return webp_rel

    def resolve_and_register(self, category: str, name: str) -> str | None:
        """Resolve `(category, name)` against `src_icons_dir` with Factorio fallbacks, returning `.webp` rel."""
        if not name or self.src_icons_dir is None:
            return None
        candidates = CATEGORY_FALLBACKS.get(category, (category,))
        for dcat in candidates:
            rel = f"{dcat}/{name}.png"
            if (self.src_icons_dir / rel).is_file():
                webp_rel = f"{dcat}/{name}.webp"
                self._entries[webp_rel] = rel
                return webp_rel
            rel_webp = f"{dcat}/{name}.webp"
            if (self.src_icons_dir / rel_webp).is_file():
                self._entries[rel_webp] = rel_webp
                return rel_webp
        return None

    def merge_webp_map(self, webp_to_raw: dict[str, str]) -> None:
        for webp_rel, raw_rel in webp_to_raw.items():
            self._entries[webp_rel] = raw_rel


def _convert_one_icon(task: tuple[Path, Path, int | None]) -> bool:
    src_fp, cache_fp, max_dim = task
    cache_fp.parent.mkdir(parents=True, exist_ok=True)
    if src_fp.suffix.lower() == ".webp" and max_dim is None:
        shutil.copy2(src_fp, cache_fp)
        return True
    try:
        with Image.open(src_fp) as im:
            w, h = im.size
            if src_fp.suffix.lower() == ".webp" and (max_dim is None or max(w, h) <= max_dim):
                shutil.copy2(src_fp, cache_fp)
                return True
            rgba = im.convert("RGBA")
            if max_dim is not None and max(w, h) > max_dim:
                scale = max_dim / max(w, h)
                new_w = max(1, int(round(w * scale)))
                new_h = max(1, int(round(h * scale)))
                rgba = rgba.resize((new_w, new_h), Image.Resampling.LANCZOS)
            # High-quality WebP keeps crisp alpha transparency at ~3-4x smaller size than PNG
            rgba.save(cache_fp, format="WEBP", quality=88, method=4)
        return True
    except Exception:
        return False


def _read_cache_tech_dim(cache_dir: Path) -> int | None:
    meta_fp = cache_dir / _ICON_CACHE_META_FILE
    if not meta_fp.is_file():
        return None
    try:
        data = json.loads(meta_fp.read_text(encoding="utf-8"))
        val = data.get("tech_max_dim")
        return int(val) if val is not None else None
    except Exception:
        return None


def _write_cache_tech_dim(cache_dir: Path, max_dim: int) -> None:
    meta_fp = cache_dir / _ICON_CACHE_META_FILE
    tmp = meta_fp.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"tech_max_dim": max_dim}) + "\n", encoding="utf-8")
    tmp.replace(meta_fp)


def publish_shared_icons(
    *,
    src_icons_dir: Path | None,
    icon_cache_root: Path,
    mods_hash: str,
    dest_icons_dir: Path,
    entries: dict[str, str],
    force: bool = False,
    additive: bool = False,
    progress: ProgressReporter | None = None,
) -> int:
    """Convert missing icons to cached WebP and publish them into `dest_icons_dir`.

    When `additive=False` (full build), `dest_icons_dir` receives exactly the registered union.
    When `additive=True` (partial surface build), missing icons are added without deleting sibling icons.
    """
    prog = resolve_progress(progress)
    dest_icons_dir.mkdir(parents=True, exist_ok=True)
    if src_icons_dir is None or not src_icons_dir.is_dir() or not entries:
        return 0

    cache_dir = icon_cache_root / mods_hash
    cache_dir.mkdir(parents=True, exist_ok=True)
    tech_cache_stale = _read_cache_tech_dim(cache_dir) != MAX_TECH_ICON_DIM

    to_convert: list[tuple[Path, Path, int | None]] = []
    ready_pairs: list[tuple[Path, Path]] = []

    for webp_rel, raw_rel in sorted(entries.items()):
        src_fp = src_icons_dir / raw_rel
        if not src_fp.is_file():
            continue
        cache_fp = cache_dir / webp_rel
        dst_fp = dest_icons_dir / webp_rel
        is_tech_icon = webp_rel.startswith("technology/")
        max_dim = MAX_TECH_ICON_DIM if is_tech_icon else None
        if force or not cache_fp.is_file() or (is_tech_icon and tech_cache_stale):
            to_convert.append((src_fp, cache_fp, max_dim))
        ready_pairs.append((cache_fp, dst_fp))

    if to_convert:
        total_conv = len(to_convert)
        prog.step_update("build.icons", detail=f"converting 0/{total_conv} WebP", completed=0, total=total_conv)
        done_conv = 0
        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(_convert_one_icon, item) for item in to_convert]
            for fut in as_completed(futs):
                fut.result()
                done_conv += 1
                if done_conv == total_conv or done_conv % 25 == 0:
                    prog.step_update(
                        "build.icons",
                        detail=f"converting {done_conv:,}/{total_conv:,} WebP",
                        completed=done_conv,
                        total=total_conv,
                    )
    else:
        prog.step_update("build.icons", detail=f"copying {len(ready_pairs):,} cached icons")

    if tech_cache_stale:
        _write_cache_tech_dim(cache_dir, MAX_TECH_ICON_DIM)

    published = 0
    for cache_fp, dst_fp in ready_pairs:
        if not cache_fp.is_file():
            continue
        if additive and dst_fp.is_file():
            published += 1
            continue
        dst_fp.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cache_fp, dst_fp)
        published += 1

    return published
