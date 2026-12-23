"""Shared deterministic shelf-based WebP texture and icon atlas packer."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from PIL import Image

ATLAS_SIZE = 2048
ATLAS_PAD = 2


def _wrap_tile_swatch(img: Image.Image, border: int = 2) -> Image.Image:
    """Wrap a seamless terrain swatch with a periodic `border`-px skirt on all 4 sides.

    Prevents both WebP YUV 4:2:0 chroma/luma block shift against transparent black gutters
    and bilinear/mip edge darkening along terrain tile boundaries.
    """
    w, h = img.size
    if border <= 0 or w < border or h < border:
        return img
    out = Image.new("RGBA", (w + 2 * border, h + 2 * border), (0, 0, 0, 0))
    out.paste(img, (border, border))
    # Horizontal periodic wrap (left/right strips)
    out.paste(img.crop((w - border, 0, w, h)), (0, border))
    out.paste(img.crop((0, 0, border, h)), (border + w, border))
    # Vertical periodic wrap (top/bottom full rows including wrapped corners)
    out.paste(out.crop((0, h, w + 2 * border, h + border)), (0, 0))
    out.paste(out.crop((0, border, w + 2 * border, 2 * border)), (0, border + h))
    return out


class ShelfAtlasPacker:
    """Deterministic shelf-based texture atlas packer outputting 2048x2048 RGBA WebP pages."""

    def __init__(self, page_size: int = ATLAS_SIZE, pad: int = ATLAS_PAD, *, build_lod: bool = False) -> None:
        self.page_size = page_size
        self.pad = pad + (pad & 1)  # Always even so every packed sprite aligns to 2px LOD grid
        self.build_lod = build_lod
        self.pages: list[Image.Image] = []
        self.lod_pages: list[Image.Image] = []
        self._cur_x = self.pad
        self._cur_y = self.pad
        self._shelf_h = 0

    def _new_page(self) -> None:
        self.pages.append(Image.new("RGBA", (self.page_size, self.page_size), (0, 0, 0, 0)))
        if self.build_lod:
            self.lod_pages.append(Image.new("RGBA", (self.page_size // 2, self.page_size // 2), (0, 0, 0, 0)))
        self._cur_x = self.pad
        self._cur_y = self.pad
        self._shelf_h = 0

    def _pack_sorted_items(
        self,
        items: list[tuple[str, Image.Image, dict[str, Any]]],
        entries: dict[str, dict[str, Any]],
    ) -> set[int]:
        sorted_items = sorted(items, key=lambda x: (-x[1].height, -x[1].width, x[0]))
        touched_pages: set[int] = set()
        if not sorted_items:
            return touched_pages
        if not self.pages:
            self._new_page()

        for key, img, meta in sorted_items:
            is_tile_swatch = key.startswith("tile:")
            is_trans_strip = key.startswith(("tmask:", "tov:", "tbg:", "wt:"))
            # 8px HD (= 4px LOD = 1 full VP8 WebP 4x4 DCT block) periodic wrapped border around
            # seamless terrain swatches isolates edges from transparent-black gutters and WebP ringing.
            border = 8 if (is_tile_swatch and self.build_lod) else 0

            w, h = img.size
            max_inner = self.page_size - 2 * self.pad - 2 * border
            if w > max_inner or h > max_inner:
                scale = min(max_inner / w, max_inner / h)
                img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)
                w, h = img.size

            place_img = _wrap_tile_swatch(img, border=border) if border > 0 else img
            pw, ph = place_img.size
            # Keep every placed slot even-sized so LOD coordinates (x>>1, y>>1) are exact integers
            slot_w = pw + (pw & 1)
            slot_h = ph + (ph & 1)

            if self._cur_x + slot_w + self.pad > self.page_size:
                self._cur_x = self.pad
                self._cur_y += self._shelf_h + self.pad
                self._shelf_h = 0

            if self._cur_y + slot_h + self.pad > self.page_size:
                self._new_page()

            page_idx = len(self.pages) - 1
            self.pages[page_idx].paste(place_img, (self._cur_x, self._cur_y))
            if self.build_lod:
                lod_src = place_img
                if slot_w != pw or slot_h != ph:
                    lod_src = Image.new("RGBA", (slot_w, slot_h), (0, 0, 0, 0))
                    lod_src.paste(place_img, (0, 0))
                # Isolate each sprite when generating 0.5x LOD pages so transparent gutters NEVER bleed
                # into opaque terrain swatch borders (and use exact 2x2 BOX for seamless tiles & transition strips).
                resample = Image.Resampling.BOX if (is_tile_swatch or is_trans_strip) else Image.Resampling.LANCZOS
                lod_img = lod_src.resize((max(1, slot_w >> 1), max(1, slot_h >> 1)), resample)
                self.lod_pages[page_idx].paste(lod_img, (self._cur_x >> 1, self._cur_y >> 1))

            entries[key] = {
                "p": page_idx,
                "x": self._cur_x + border,
                "y": self._cur_y + border,
                "w": w,
                "h": h,
                **meta,
            }
            touched_pages.add(page_idx)
            self._cur_x += slot_w + self.pad
            self._shelf_h = max(self._shelf_h, slot_h)

        return touched_pages

    def pack_all(self, items: list[tuple[str, Image.Image, dict[str, Any]]]) -> dict[str, dict[str, Any]]:
        entries: dict[str, dict[str, Any]] = {}
        self._pack_sorted_items(items, entries)
        return entries

    def pack_groups(
        self,
        groups: list[tuple[str, list[tuple[str, Image.Image, dict[str, Any]]]]],
        *,
        page_break_ratio: float = 0.35,
    ) -> tuple[dict[str, dict[str, Any]], dict[str, list[int]]]:
        """Pack semantic sprite buckets sequentially, breaking pages at major category boundaries."""
        entries: dict[str, dict[str, Any]] = {}
        page_groups: dict[str, list[int]] = {}
        break_y = int(self.page_size * page_break_ratio)
        for group_name, items in groups:
            if not items:
                page_groups[group_name] = []
                continue
            if self.pages and (self._cur_y + self._shelf_h) > break_y:
                self._new_page()
            touched = self._pack_sorted_items(items, entries)
            page_groups[group_name] = sorted(touched)
        return entries, page_groups


def pack_icon_atlas(
    icon_entries: dict[str, Path],
    out_dir: Path,
    *,
    icon_size: int = 96,
    page_size: int = ATLAS_SIZE,
    pad: int = ATLAS_PAD,
    quality: int = 88,
    page_prefix: str = "icons",
) -> dict[str, Any]:
    """Pack a map of `{icon_key: image_path}` into deterministic WebP atlas pages.

    Images larger than `icon_size` on either axis are downscaled proportionally with
    `LANCZOS`; smaller icons keep their native dimensions without upscaling blur.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    for key in sorted(icon_entries.keys()):
        src_fp = icon_entries[key]
        if not src_fp.is_file():
            continue
        try:
            with Image.open(src_fp) as raw_im:
                im = raw_im.convert("RGBA")
        except Exception:
            continue
        w, h = im.size
        if w <= 0 or h <= 0:
            continue
        max_dim = max(w, h)
        if icon_size > 0 and max_dim > icon_size:
            scale = icon_size / max_dim
            new_w = max(1, int(round(w * scale)))
            new_h = max(1, int(round(h * scale)))
            im = im.resize((new_w, new_h), Image.Resampling.LANCZOS)
        items.append((key, im, {}))

    packer = ShelfAtlasPacker(page_size=page_size, pad=pad, build_lod=False)
    packed = packer.pack_all(items)
    page_files: list[str] = []
    for idx, page in enumerate(packer.pages):
        fname = f"{page_prefix}-{idx}.webp"
        page.save(out_dir / fname, format="WEBP", quality=quality, method=4)
        page_files.append(fname)

    return {
        "pages": page_files,
        "icons": packed,
    }
