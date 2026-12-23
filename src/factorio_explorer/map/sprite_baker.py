"""Hybrid 64 px/tile Factorio 2.1 sprite compositor and WebP texture/icon atlas packer."""

from __future__ import annotations

import hashlib
import io
import json
import math
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops

from ..extract.save_header import resolve_mod_sources
from ..progress import ProgressReporter, resolve_progress
from ..site.atlas import (
    ATLAS_PAD,
    ATLAS_SIZE,
    ShelfAtlasPacker as _ShelfAtlasPacker,
    _wrap_tile_swatch,
)

TARGET_HD_PPT = 64  # Native Factorio HD (scale=0.5) pixels per tile
STD_PPT = 32        # Native Factorio standard-res (scale=1.0) pixels per tile
MAX_SPRITE_DIM = 1024

CARDINAL_DIRS: tuple[tuple[str, int], ...] = (
    ("north", 0),
    ("east", 4),
    ("south", 8),
    ("west", 12),
)

RAIL_DIRS: tuple[tuple[str, int], ...] = (
    ("north", 0),
    ("northeast", 2),
    ("east", 4),
    ("southeast", 6),
    ("south", 8),
    ("southwest", 10),
    ("west", 12),
    ("northwest", 14),
)

RAIL_TYPES: frozenset[str] = frozenset({
    "straight-rail",
    "curved-rail-a",
    "curved-rail-b",
    "half-diagonal-rail",
    "legacy-straight-rail",
    "legacy-curved-rail",
    "elevated-straight-rail",
    "elevated-curved-rail-a",
    "elevated-curved-rail-b",
    "elevated-half-diagonal-rail",
    "rail-ramp",
})

ROLLING_STOCK_TYPES: frozenset[str] = frozenset({
    "locomotive",
    "cargo-wagon",
    "fluid-wagon",
    "artillery-wagon",
    "infinity-cargo-wagon",
})
ROLLING_STOCK_ANGLES = 64
ROLLING_STOCK_GHOST_ANGLES = 32
_SQRT2 = math.sqrt(2.0)


def _project_orientation(o: float) -> float:
    """Project world orientation o ∈ [0, 1) to Factorio's 45° orthographic sprite-sheet orientation."""
    theta = 2.0 * math.pi * o
    return (math.atan2(math.sin(theta), math.cos(theta) * _SQRT2) / (2.0 * math.pi)) % 1.0


def _spec_all_back_equals_front(spec: Any) -> bool:
    """Return True if every directional render layer in `spec` sets `back_equals_front = True`."""
    if not isinstance(spec, dict):
        return False
    if isinstance(spec.get("layers"), list):
        layers = [ly for ly in spec["layers"] if isinstance(ly, dict) and not ly.get("draw_as_light")]
        return bool(layers) and all(_spec_all_back_equals_front(ly) for ly in layers)
    if isinstance(spec.get("sheets"), list):
        sheets = [sh for sh in spec["sheets"] if isinstance(sh, dict)]
        return bool(sheets) and all(_spec_all_back_equals_front(sh) for sh in sheets)
    if isinstance(spec.get("sheet"), dict):
        return _spec_all_back_equals_front(spec["sheet"])
    return bool(spec.get("back_equals_front"))

# Ground items and tile ghosts render dynamically rather than static entity sprites.
PROCEDURAL_ONLY_TYPES: frozenset[str] = frozenset({
    "item-entity",
    "tile-ghost",
})

# Verified Factorio 2.1 transport-belt.png row mapping: (direction, shape) -> row_index (0..11)
# Shapes: "s" = straight, "l" = left turn along flow, "r" = right turn along flow
BELT_ROW_MAP: tuple[tuple[str, int], ...] = (
    ("d4_s", 0),   # straight East
    ("d12_s", 1),  # straight West
    ("d0_s", 2),   # straight North
    ("d8_s", 3),   # straight South
    ("d0_r", 4),   # E -> N
    ("d4_l", 5),   # N -> E
    ("d0_l", 6),   # W -> N
    ("d12_r", 7),  # N -> W
    ("d4_r", 8),   # S -> E
    ("d8_l", 9),   # E -> S
    ("d12_l", 10), # S -> W
    ("d8_r", 11),  # W -> S
)

# Verified Factorio 2.1 pipe.pictures mapping from 4-bit neighbor mask (N=1, E=2, S=4, W=8)
PIPE_MASK_KEYS: tuple[tuple[int, str], ...] = (
    (0, "straight_vertical_single"),
    (1, "ending_up"),
    (2, "ending_right"),
    (3, "corner_up_right"),
    (4, "ending_down"),
    (5, "straight_vertical"),
    (6, "corner_down_right"),
    (7, "t_right"),
    (8, "ending_left"),
    (9, "corner_up_left"),
    (10, "straight_horizontal"),
    (11, "t_up"),
    (12, "corner_down_left"),
    (13, "t_left"),
    (14, "t_down"),
    (15, "cross"),
)

# Verified Factorio 2.1 heat-pipe.connection_sprites mapping from 4-bit neighbor mask (N=1, E=2, S=4, W=8)
HEAT_PIPE_MASK_KEYS: tuple[tuple[int, str], ...] = (
    (0, "single"),
    (1, "ending_up"),
    (2, "ending_right"),
    (3, "corner_right_up"),
    (4, "ending_down"),
    (5, "straight_vertical"),
    (6, "corner_right_down"),
    (7, "t_right"),
    (8, "ending_left"),
    (9, "corner_left_up"),
    (10, "straight_horizontal"),
    (11, "t_up"),
    (12, "corner_left_down"),
    (13, "t_left"),
    (14, "t_down"),
    (15, "cross"),
)

# Verified Factorio 2.1 wall.pictures mapping from 3-bit (E=1, S=2, W=4) mask
WALL_MASK_KEYS: tuple[tuple[int, str], ...] = (
    (0, "single"),
    (1, "ending_right"),
    (2, "straight_vertical"),
    (3, "corner_right_down"),
    (4, "ending_left"),
    (5, "straight_horizontal"),
    (6, "corner_left_down"),
    (7, "t_up"),
)


def normalize_color(
    raw: Any, default: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0)
) -> tuple[float, float, float, float]:
    """Normalize Factorio color ({r,g,b,a} or [r,g,b,a], 0..1 or 0..255) to RGBA floats in [0, 1]."""
    if raw is None:
        return default
    if isinstance(raw, dict):
        r = float(raw.get("r", 0.0))
        g = float(raw.get("g", 0.0))
        b = float(raw.get("b", 0.0))
        a = raw.get("a")
    elif isinstance(raw, (list, tuple)) and len(raw) >= 3:
        r = float(raw[0])
        g = float(raw[1])
        b = float(raw[2])
        a = raw[3] if len(raw) >= 4 else None
    else:
        return default

    max_rgb = max(r, g, b)
    if max_rgb > 1.0:
        r, g, b = r / 255.0, g / 255.0, b / 255.0
    af = (float(a) / 255.0) if (a is not None and float(a) > 1.0) else (float(a) if a is not None else 1.0)
    return (
        max(0.0, min(1.0, r)),
        max(0.0, min(1.0, g)),
        max(0.0, min(1.0, b)),
        max(0.0, min(1.0, af)),
    )


def color_to_rgb_hex(raw: Any, default: str = "#64748b") -> str:
    if raw is None:
        return default
    r, g, b, _ = normalize_color(raw)
    return f"#{int(round(r * 255)):02x}{int(round(g * 255)):02x}{int(round(b * 255)):02x}"


def _parse_shift(shift: Any) -> tuple[float, float]:
    if isinstance(shift, (list, tuple)) and len(shift) >= 2:
        return float(shift[0]), float(shift[1])
    if isinstance(shift, dict):
        return float(shift.get("x", 0.0)), float(shift.get("y", 0.0))
    return 0.0, 0.0


def _parse_dims(spec: dict[str, Any]) -> tuple[int, int]:
    if "width" in spec and "height" in spec:
        return int(spec["width"]), int(spec["height"])
    size = spec.get("size")
    if isinstance(size, (int, float)):
        s = int(size)
        return s, s
    if isinstance(size, (list, tuple)) and len(size) >= 2:
        return int(size[0]), int(size[1])
    return 0, 0


class ModAssetLoader:
    """Resolves `__mod__/relative/path.png` against Factorio `data/` and active `mods/*.zip`."""

    def __init__(self, mod_sources: dict[str, Path]) -> None:
        self.mod_sources = mod_sources
        self._zips: dict[str, tuple[zipfile.ZipFile, str]] = {}
        self._img_cache: dict[str, Image.Image | None] = {}
        self._cache_order: list[str] = []
        self._max_cache = 256

    def close(self) -> None:
        for zf, _ in self._zips.values():
            zf.close()
        self._zips.clear()
        self._img_cache.clear()
        self._cache_order.clear()

    def __enter__(self) -> ModAssetLoader:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def _open_zip(self, mod: str, path: Path) -> tuple[zipfile.ZipFile, str]:
        if mod in self._zips:
            return self._zips[mod]
        zf = zipfile.ZipFile(path, "r")
        prefix = ""
        for name in zf.namelist():
            if "/" in name:
                prefix = name.split("/", 1)[0] + "/"
                break
        self._zips[mod] = (zf, prefix)
        return zf, prefix

    def load_image(self, factorio_path: str) -> Image.Image | None:
        if not factorio_path or not isinstance(factorio_path, str):
            return None
        if factorio_path in self._img_cache:
            return self._img_cache[factorio_path]

        img: Image.Image | None = None
        if factorio_path.startswith("__"):
            rest = factorio_path[2:]
            sep = rest.find("__/")
            if sep != -1:
                mod = rest[:sep]
                rel = rest[sep + 3 :].lstrip("/")
                src = self.mod_sources.get(mod)
                if src is not None:
                    try:
                        if src.is_dir():
                            fp = src / rel
                            if fp.is_file():
                                with Image.open(fp) as raw_im:
                                    img = raw_im.convert("RGBA")
                        elif src.is_file() and src.suffix == ".zip":
                            zf, prefix = self._open_zip(mod, src)
                            member = prefix + rel
                            data: bytes | None = None
                            try:
                                data = zf.read(member)
                            except KeyError:
                                try:
                                    data = zf.read(rel)
                                except KeyError:
                                    data = None
                            if data is not None:
                                with Image.open(io.BytesIO(data)) as raw_im:
                                    img = raw_im.convert("RGBA")
                    except Exception:
                        img = None

        if len(self._cache_order) >= self._max_cache:
            evict = self._cache_order.pop(0)
            self._img_cache.pop(evict, None)
        self._img_cache[factorio_path] = img
        self._cache_order.append(factorio_path)
        return img


@dataclass
class _LayerDraw:
    image: Image.Image
    world_w: float
    world_h: float
    shift_x: float
    shift_y: float
    is_shadow: bool
    native_scale: float
    z_order: int = 0
    tint_as_overlay: bool = False
    blend_additive: bool = False


def _is_empty_path(filename: str | None) -> bool:
    if not filename:
        return True
    low = filename.lower()
    return low.endswith("/empty.png") or low.endswith("/blank.png") or low.endswith("nothing.png")


_GHOST_R_LUT: list[int] = [
    min(255, int(round(v * 0.22 + (max(0, v - 170) ** 2) / 260.0)))
    for v in range(256)
]
_GHOST_G_LUT: list[int] = [
    min(255, int(round(48.0 * min(v, 32) / 32.0 + v * 0.85 + (max(0, v - 150) ** 2) / 350.0)))
    for v in range(256)
]
_GHOST_B_LUT: list[int] = [
    min(255, int(round(88.0 * min(v, 32) / 32.0 + v * 0.96 + (max(0, v - 130) ** 2) / 300.0)))
    for v in range(256)
]
_GHOST_A_LUT: list[int] = [int(round(v * 0.76)) for v in range(256)]


def _apply_ghost_effect(img: Image.Image) -> Image.Image:
    """Apply Factorio 2.1 holographic cyan-blue translucent ghost shading to a shadowless RGBA sprite."""
    rgba = img.convert("RGBA")
    r, g, b, a = rgba.split()
    lum = rgba.convert("L")
    mr = Image.blend(lum, r, 0.30)
    mg = Image.blend(lum, g, 0.30)
    mb = Image.blend(lum, b, 0.30)
    return Image.merge(
        "RGBA",
        (
            mr.point(_GHOST_R_LUT),
            mg.point(_GHOST_G_LUT),
            mb.point(_GHOST_B_LUT),
            a.point(_GHOST_A_LUT),
        ),
    )


def _apply_tint(
    img: Image.Image,
    tint: Any,
    *,
    shadow: bool = False,
    tint_as_overlay: bool = False,
) -> Image.Image:
    if shadow:
        _, _, _, a = img.split()
        if tint is not None:
            _, _, _, ta = normalize_color(tint)
            if ta < 0.999:
                a = a.point(lambda v: int(v * ta))
        zero = Image.new("L", img.size, 0)
        return Image.merge("RGBA", (zero, zero, zero, a))
    if tint is None:
        return img
    tr, tg, tb, ta = normalize_color(tint)
    if tr >= 0.999 and tg >= 0.999 and tb >= 0.999 and ta >= 0.999:
        return img
    r, g, b, a = img.split()
    if tint_as_overlay:
        def _overlay_lut(t: float) -> list[int]:
            out: list[int] = []
            for v in range(256):
                bf = v / 255.0
                ov = (2.0 * bf * t) if bf < 0.5 else (1.0 - 2.0 * (1.0 - bf) * (1.0 - t))
                out.append(max(0, min(255, int(round(ov * 255.0)))))
            return out

        r = r.point(_overlay_lut(tr))
        g = g.point(_overlay_lut(tg))
        b = b.point(_overlay_lut(tb))
    else:
        r = r.point(lambda v: int(v * tr))
        g = g.point(lambda v: int(v * tg))
        b = b.point(lambda v: int(v * tb))
    if ta < 0.999:
        a = a.point(lambda v: int(v * ta))
    return Image.merge("RGBA", (r, g, b, a))


def _additive_blend_glow(base: Image.Image, glow: Image.Image, strength: float = 0.6) -> Image.Image:
    """Additively blend a Factorio `stages_effect` glow sprite (e.g., uranium ore) onto base RGBA.

    Factorio glow sheets (like `uranium-ore-glow.png`) store additive RGB light on an opaque
    black background (`alpha=255` everywhere), so output alpha must derive from glow luminance
    (`max(R,G,B)`), never raw glow alpha, to avoid opaque dark squares around ore crystals.
    """
    if glow.size != base.size:
        glow = glow.resize(base.size, Image.Resampling.LANCZOS)
    br, bg, bb, ba = base.convert("RGBA").split()
    gr, gg, gb, ga = glow.convert("RGBA").split()
    gr = ImageChops.multiply(gr, ga).point(lambda v: int(v * strength))
    gg = ImageChops.multiply(gg, ga).point(lambda v: int(v * strength))
    gb = ImageChops.multiply(gb, ga).point(lambda v: int(v * strength))
    out_r = ImageChops.add(br, gr)
    out_g = ImageChops.add(bg, gg)
    out_b = ImageChops.add(bb, gb)
    glow_luma = ImageChops.lighter(ImageChops.lighter(gr, gg), gb)
    out_a = ImageChops.lighter(ba, glow_luma)
    return Image.merge("RGBA", (out_r, out_g, out_b, out_a))


def _additive_composite_onto(canvas: Image.Image, layer: Image.Image, px: int, py: int) -> None:
    """Additively composite an RGBA glow/light layer onto `canvas` without opaque black-box artifacts."""
    cw, ch = canvas.size
    lw, lh = layer.size
    x0 = max(0, px)
    y0 = max(0, py)
    x1 = min(cw, px + lw)
    y1 = min(ch, py + lh)
    if x1 <= x0 or y1 <= y0:
        return
    dst_box = (x0, y0, x1, y1)
    src_box = (x0 - px, y0 - py, x1 - px, y1 - py)
    dst = canvas.crop(dst_box)
    src = layer.crop(src_box)
    dr, dg, db, da = dst.split()
    sr, sg, sb, sa = src.split()
    sr = ImageChops.multiply(sr, sa)
    sg = ImageChops.multiply(sg, sa)
    sb = ImageChops.multiply(sb, sa)
    out_r = ImageChops.add(dr, sr)
    out_g = ImageChops.add(dg, sg)
    out_b = ImageChops.add(db, sb)
    glow_luma = ImageChops.lighter(ImageChops.lighter(sr, sg), sb)
    out_a = ImageChops.lighter(da, glow_luma)
    canvas.paste(Image.merge("RGBA", (out_r, out_g, out_b, out_a)), dst_box)


def _crop_frame_from_spec(
    spec: dict[str, Any],
    loader: ModAssetLoader,
    *,
    frame_index: int = 0,
    row_index: int = 0,
) -> tuple[Image.Image | None, int, int]:
    """Extract a single frame RGBA image from a Factorio Sprite/Animation/RotatedSprite dict."""
    w, h = _parse_dims(spec)
    if w <= 1 or h <= 1:
        return None, 0, 0

    filenames = spec.get("filenames")
    if isinstance(filenames, list) and filenames:
        line_length = max(1, int(spec.get("line_length", 1)))
        lines_per_file = max(1, int(spec.get("lines_per_file", 1)))
        per_file = line_length * lines_per_file
        idx = max(0, frame_index)
        file_idx = min(len(filenames) - 1, idx // per_file)
        in_file = idx % per_file
        col = in_file % line_length
        row = in_file // line_length
        fname = filenames[file_idx]
        if _is_empty_path(fname):
            return None, 0, 0
        sheet = loader.load_image(fname)
        if sheet is None:
            return None, 0, 0
        sx = int(spec.get("x", 0)) + col * w
        sy = int(spec.get("y", 0)) + row * h
        if sx + w > sheet.width or sy + h > sheet.height:
            sx = max(0, min(sx, max(0, sheet.width - w)))
            sy = max(0, min(sy, max(0, sheet.height - h)))
        return sheet.crop((sx, sy, sx + w, sy + h)), w, h

    stripes = spec.get("stripes")
    if isinstance(stripes, list) and stripes:
        idx = max(0, frame_index)
        for st in stripes:
            wf = max(1, int(st.get("width_in_frames", 1)))
            hf = max(1, int(st.get("height_in_frames", 1)))
            cap = wf * hf
            if idx < cap:
                fname = st.get("filename")
                if _is_empty_path(fname):
                    return None, 0, 0
                sheet = loader.load_image(fname)
                if sheet is None:
                    return None, 0, 0
                col = idx % wf
                row = idx // wf
                sx = int(st.get("x", 0)) + col * w
                sy = int(st.get("y", 0)) + row * h
                return sheet.crop((sx, sy, min(sheet.width, sx + w), min(sheet.height, sy + h))), w, h
            idx -= cap
        return None, 0, 0

    fname = spec.get("filename")
    if _is_empty_path(fname):
        return None, 0, 0
    sheet = loader.load_image(fname)
    if sheet is None:
        return None, 0, 0

    base_x = int(spec.get("x", 0))
    base_y = int(spec.get("y", 0))
    if frame_index > 0 or row_index > 0:
        line_length = int(spec.get("line_length", 0))
        if line_length <= 0:
            line_length = max(1, (sheet.width - base_x) // w)
        col = frame_index % line_length
        row = row_index + (frame_index // line_length)
        sx = base_x + col * w
        sy = base_y + row * h
    else:
        sx = base_x
        sy = base_y

    if sx >= sheet.width or sy >= sheet.height:
        sx, sy = base_x, base_y
    ex = min(sheet.width, sx + w)
    ey = min(sheet.height, sy + h)
    if ex <= sx or ey <= sy:
        return None, 0, 0
    return sheet.crop((sx, sy, ex, ey)), ex - sx, ey - sy


def _collect_layer_draws(
    spec: Any,
    loader: ModAssetLoader,
    *,
    frame_index: int = 0,
    row_index: int = 0,
    extra_shift: tuple[float, float] = (0.0, 0.0),
    skip_shadows: bool = False,
    force_shadow: bool = False,
    allow_lights: bool = False,
    extra_tint: Any = None,
    orientation: float | None = None,
    runtime_tint_mode: str = "ignore",
    z_order: int | None = None,
) -> list[_LayerDraw]:
    """Recursively flatten Factorio sprite `layers` / `sheets` / `sheet` into _LayerDraw objects."""
    if not isinstance(spec, dict):
        return []

    if spec.get("draw_as_light") and not allow_lights:
        return []

    if "layers" in spec and isinstance(spec["layers"], list):
        draws: list[_LayerDraw] = []
        for layer in spec["layers"]:
            draws.extend(
                _collect_layer_draws(
                    layer,
                    loader,
                    frame_index=frame_index,
                    row_index=row_index,
                    extra_shift=extra_shift,
                    skip_shadows=skip_shadows,
                    force_shadow=force_shadow,
                    allow_lights=allow_lights,
                    extra_tint=extra_tint,
                    orientation=orientation,
                    runtime_tint_mode=runtime_tint_mode,
                    z_order=z_order,
                )
            )
        return draws

    if "sheets" in spec and isinstance(spec["sheets"], list):
        draws = []
        for sh in spec["sheets"]:
            draws.extend(
                _collect_layer_draws(
                    sh,
                    loader,
                    frame_index=frame_index,
                    row_index=row_index,
                    extra_shift=extra_shift,
                    skip_shadows=skip_shadows,
                    force_shadow=force_shadow,
                    allow_lights=allow_lights,
                    extra_tint=extra_tint,
                    orientation=orientation,
                    runtime_tint_mode=runtime_tint_mode,
                    z_order=z_order,
                )
            )
        return draws

    if "sheet" in spec and isinstance(spec["sheet"], dict):
        return _collect_layer_draws(
            spec["sheet"],
            loader,
            frame_index=frame_index,
            row_index=row_index,
            extra_shift=extra_shift,
            skip_shadows=skip_shadows,
            force_shadow=force_shadow,
            allow_lights=allow_lights,
            extra_tint=extra_tint,
            orientation=orientation,
            runtime_tint_mode=runtime_tint_mode,
            z_order=z_order,
        )

    is_runtime_tint = bool(spec.get("apply_runtime_tint"))
    if runtime_tint_mode == "exclude" and is_runtime_tint:
        return []
    if runtime_tint_mode == "only" and not is_runtime_tint:
        return []

    is_shadow = force_shadow or bool(spec.get("draw_as_shadow"))
    if is_shadow and skip_shadows:
        return []

    # Respect per-layer frame bounds & frame_sequence when indexing horizontally
    fidx = frame_index
    if orientation is not None and row_index == 0 and "direction_count" in spec:
        dc = max(1, int(spec["direction_count"]))
        frac = orientation % 1.0
        if spec.get("back_equals_front"):
            frac = (frac * 2.0) % 1.0
        didx = int(round(frac * dc)) % dc
        fc_anim = max(1, int(spec.get("frame_count", 1)))
        fidx = didx * fc_anim if (fc_anim > 1 and spec.get("stripes")) else didx
    elif row_index == 0:
        fseq = spec.get("frame_sequence")
        if isinstance(fseq, list) and fseq:
            fidx = max(0, int(fseq[frame_index % len(fseq)]) - 1)
        elif "direction_count" in spec:
            dc = max(1, int(spec["direction_count"]))
            fidx = frame_index % dc
        elif "frames" in spec:
            fc = max(1, int(spec["frames"]))
            fidx = frame_index % fc
        elif "frame_count" in spec and frame_index > 0:
            fc = max(1, int(spec["frame_count"]))
            fidx = frame_index % fc

    cropped, cw, ch = _crop_frame_from_spec(spec, loader, frame_index=fidx, row_index=row_index)
    if cropped is None or cw <= 1 or ch <= 1:
        return []

    if cropped.getbbox() is None:
        return []

    scale = float(spec.get("scale", 1.0))  # Factorio 2.0/2.1 default scale is 1.0 (32 px/tile)!
    sx, sy = _parse_shift(spec.get("shift"))
    sx += extra_shift[0]
    sy += extra_shift[1]

    raw_tint = None if runtime_tint_mode == "only" else (spec.get("tint") if spec.get("tint") is not None else extra_tint)
    tinted = _apply_tint(
        cropped,
        raw_tint,
        shadow=is_shadow,
        tint_as_overlay=bool(spec.get("tint_as_overlay")),
    )
    world_w = (cw * scale) / 32.0
    world_h = (ch * scale) / 32.0
    eff_z = z_order if z_order is not None else (-1 if is_shadow else 0)

    return [
        _LayerDraw(
            image=tinted,
            world_w=world_w,
            world_h=world_h,
            shift_x=sx,
            shift_y=sy,
            is_shadow=is_shadow,
            native_scale=scale,
            z_order=eff_z,
            tint_as_overlay=bool(spec.get("tint_as_overlay")),
            blend_additive=(spec.get("blend_mode") == "additive"),
        )
    ]


def _clip_belt_half(draw: _LayerDraw, dval: int, is_input: bool) -> _LayerDraw:
    """Clip an underground belt's underlying straight belt piece to only its open (non-hooded) side."""
    im = draw.image.copy()
    w, h = im.size
    # Determine which side the belt connects openly to surface:
    # For `in` (going into ground), belt enters from the BACK side of direction `dval`:
    #   d=0 (N) -> open on South (bottom half: keep y >= h*0.35)
    #   d=4 (E) -> open on West (left half: keep x <= w*0.65)
    #   d=8 (S) -> open on North (top half: keep y <= h*0.65)
    #   d=12 (W) -> open on East (right half: keep x >= w*0.35)
    # For `out` (emerging from ground), belt exits on the FRONT side of direction `dval` (exact opposite).
    open_dir = (dval + (8 if is_input else 0)) % 16
    px = im.load()
    if open_dir == 0:  # Keep top/North half
        for y in range(int(h * 0.55), h):
            for x in range(w):
                px[x, y] = (0, 0, 0, 0)
    elif open_dir == 8:  # Keep bottom/South half
        for y in range(0, int(h * 0.45)):
            for x in range(w):
                px[x, y] = (0, 0, 0, 0)
    elif open_dir == 4:  # Keep right/East half
        for y in range(h):
            for x in range(0, int(w * 0.45)):
                px[x, y] = (0, 0, 0, 0)
    elif open_dir == 12:  # Keep left/West half
        for y in range(h):
            for x in range(int(w * 0.55), w):
                px[x, y] = (0, 0, 0, 0)
    return _LayerDraw(
        image=im,
        world_w=draw.world_w,
        world_h=draw.world_h,
        shift_x=draw.shift_x,
        shift_y=draw.shift_y,
        is_shadow=draw.is_shadow,
        native_scale=draw.native_scale,
        z_order=draw.z_order,
    )


def _composite_draws(
    draws: list[_LayerDraw],
    *,
    target_hd_ppt: int = TARGET_HD_PPT,
) -> tuple[Image.Image, float, float, float, float] | None:
    """Composite `_LayerDraw` items into a tight RGBA sprite and return `(img, wx, wy, ww, wh)`."""
    if not draws:
        return None

    non_shadows = [d for d in draws if not d.is_shadow] or draws
    has_hd = any(d.native_scale <= 0.6 for d in non_shadows)
    ppt = float(target_hd_ppt if has_hd else min(STD_PPT, target_hd_ppt))

    min_x = min(d.shift_x - d.world_w / 2.0 for d in draws)
    min_y = min(d.shift_y - d.world_h / 2.0 for d in draws)
    max_x = max(d.shift_x + d.world_w / 2.0 for d in draws)
    max_y = max(d.shift_y + d.world_h / 2.0 for d in draws)

    world_w = max_x - min_x
    world_h = max_y - min_y
    if world_w <= 0.01 or world_h <= 0.01:
        return None

    canvas_w = max(2, int(math.ceil(world_w * ppt)) + 2)
    canvas_h = max(2, int(math.ceil(world_h * ppt)) + 2)

    max_dim = max(canvas_w, canvas_h)
    if max_dim > MAX_SPRITE_DIM:
        factor = MAX_SPRITE_DIM / max_dim
        ppt *= factor
        canvas_w = max(2, int(math.ceil(world_w * ppt)) + 2)
        canvas_h = max(2, int(math.ceil(world_h * ppt)) + 2)

    canvas = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
    ordered = sorted(draws, key=lambda d: d.z_order)
    for d in ordered:
        dw = max(1, int(round(d.world_w * ppt)))
        dh = max(1, int(round(d.world_h * ppt)))
        layer_im = d.image
        if layer_im.size != (dw, dh):
            resample = (
                Image.Resampling.LANCZOS
                if (dw < layer_im.width or dh < layer_im.height)
                else Image.Resampling.BICUBIC
            )
            layer_im = layer_im.resize((dw, dh), resample)
        px = 1 + int(round((d.shift_x - d.world_w / 2.0 - min_x) * ppt))
        py = 1 + int(round((d.shift_y - d.world_h / 2.0 - min_y) * ppt))
        if d.blend_additive and len(ordered) > 1:
            _additive_composite_onto(canvas, layer_im, px, py)
        else:
            canvas.alpha_composite(layer_im, (px, py))

    bbox = canvas.getbbox()
    if bbox is None:
        return None
    x0, y0, x1, y1 = bbox
    cropped = canvas.crop(bbox)
    wx = min_x + ((x0 - 1) / ppt)
    wy = min_y + ((y0 - 1) / ppt)
    ww = (x1 - x0) / ppt
    wh = (y1 - y0) / ppt
    return cropped, round(wx, 4), round(wy, 4), round(ww, 4), round(wh, 4)


def collect_entity_fluid_boxes(proto: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Return every FluidBox dict declared on an entity prototype in deterministic order."""
    if not isinstance(proto, dict):
        return []
    boxes: list[dict[str, Any]] = []
    for key in ("fluid_box", "input_fluid_box", "output_fluid_box", "fuel_fluid_box"):
        fb = proto.get(key)
        if isinstance(fb, dict):
            boxes.append(fb)
    fbs = proto.get("fluid_boxes")
    if isinstance(fbs, list):
        for fb in fbs:
            if isinstance(fb, dict):
                boxes.append(fb)
    elif isinstance(fbs, dict):
        for fb in fbs.values():
            if isinstance(fb, dict):
                boxes.append(fb)
    es = proto.get("energy_source")
    if isinstance(es, dict) and isinstance(es.get("fluid_box"), dict):
        boxes.append(es["fluid_box"])
    return boxes


def _make_icon_shadow_image(size: int = 64) -> Image.Image:
    """Create a soft radial dark backdrop sprite matching Factorio's `entity-info-dark-background.png`."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    px = img.load()
    half = (size - 1) * 0.5
    inv_r = 1.0 / max(1.0, half)
    for y in range(size):
        dy = (y - half) * inv_r
        for x in range(size):
            dx = (x - half) * inv_r
            dist = math.hypot(dx, dy)
            if dist < 1.0:
                # Solid dark core out to r=0.40, smooth cosine falloff to edge
                if dist <= 0.40:
                    alpha = 242
                else:
                    t = (1.0 - dist) / 0.60
                    smooth = t * t * (3.0 - 2.0 * t)
                    alpha = int(round(242.0 * smooth))
                if alpha > 0:
                    px[x, y] = (0, 0, 0, alpha)
    return img


def _is_4way(spec: Any) -> bool:
    return isinstance(spec, dict) and any(k in spec for k in ("north", "east", "south", "west"))


def _pick_dir_spec(spec: Any, dir_name: str) -> Any:
    if not isinstance(spec, dict):
        return None
    if dir_name in spec:
        return spec[dir_name]
    if "north" in spec:
        return spec["north"]
    return spec


def _extract_entity_variants(
    proto: dict[str, Any],
    etype: str,
    loader: ModAssetLoader,
    *,
    masks_out: dict[str, list[_LayerDraw]] | None = None,
    aliases_out: dict[str, str] | None = None,
    allowed_rs_angles: set[int] | None = None,
    allowed_rs_sloped: set[int] | None = None,
) -> dict[str, list[_LayerDraw]]:
    """Return `{variant_key: [_LayerDraw, ...]}` for any Factorio 2.1 entity prototype."""
    out: dict[str, list[_LayerDraw]] = {}

    def add_4way(spec: Any, extra_spec: Any = None) -> None:
        if not isinstance(spec, dict):
            return
        if _is_4way(spec):
            for dname, dval in CARDINAL_DIRS:
                draws = _collect_layer_draws(_pick_dir_spec(spec, dname), loader)
                if extra_spec is not None:
                    draws.extend(_collect_layer_draws(_pick_dir_spec(extra_spec, dname), loader))
                if draws:
                    out[f"d{dval}"] = draws
        else:
            draws = _collect_layer_draws(spec, loader)
            if extra_spec is not None:
                draws.extend(_collect_layer_draws(extra_spec, loader))
            if draws:
                out["default"] = draws

    # 1. Transport belts (12 variants: 4 straight + 8 curves from belt_animation_set.animation_set)
    if etype == "transport-belt":
        bas = proto.get("belt_animation_set") or {}
        aset = bas.get("animation_set") if isinstance(bas, dict) else None
        if isinstance(aset, dict):
            for vkey, row_idx in BELT_ROW_MAP:
                draws = _collect_layer_draws(aset, loader, frame_index=0, row_index=row_idx)
                if draws:
                    out[vkey] = draws
            if out:
                return out

    # 2. Underground belts (TWO-PASS: _base = clipped half-belt + back_patch; _top = direction_in/out hood + front_patch!)
    #    IMPORTANT: In Factorio's underground-belt-structure.png, direction_out columns 0..3 represent the HOOD orientation
    #    (N/E/S/W), which is 180 degrees opposite the output travel direction `dval` -> hood_col = (col + 2) % 4!
    if etype == "underground-belt":
        st = proto.get("structure") or {}
        bas = proto.get("belt_animation_set") or {}
        aset = bas.get("animation_set") if isinstance(bas, dict) else None
        straight_row = {0: 2, 4: 0, 8: 3, 12: 1}
        if isinstance(st, dict):
            for mode_key, st_key, is_in in (("i", "direction_in", True), ("o", "direction_out", False)):
                dir_spec = st.get(st_key)
                if not isinstance(dir_spec, dict):
                    continue
                for col, (_, dval) in enumerate(CARDINAL_DIRS):
                    hood_col = col if is_in else (col + 2) % 4
                    base_draws: list[_LayerDraw] = []
                    top_draws: list[_LayerDraw] = []
                    if isinstance(aset, dict):
                        belt_draws = _collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval])
                        base_draws.extend(_clip_belt_half(bd, dval, is_in) for bd in belt_draws)
                    if isinstance(st.get("back_patch"), dict):
                        base_draws.extend(_collect_layer_draws(st["back_patch"], loader, frame_index=hood_col))
                    top_draws.extend(_collect_layer_draws(dir_spec, loader, frame_index=hood_col))
                    if isinstance(st.get("front_patch"), dict):
                        top_draws.extend(_collect_layer_draws(st["front_patch"], loader, frame_index=hood_col))
                    if base_draws:
                        out[f"d{dval}_{mode_key}_base"] = base_draws
                    if top_draws:
                        out[f"d{dval}_{mode_key}_top"] = top_draws
            if out:
                return out

    # 3. Splitters & lane splitters (TWO-PASS: _base = underlying belt tracks; _top = gearbox structure + structure_patch!)
    if etype in ("splitter", "lane-splitter"):
        st = proto.get("structure")
        sp = proto.get("structure_patch")
        bas = proto.get("belt_animation_set") or {}
        aset = bas.get("animation_set") if isinstance(bas, dict) else None
        straight_row = {0: 2, 4: 0, 8: 3, 12: 1}
        if isinstance(st, dict) and _is_4way(st):
            for dname, dval in CARDINAL_DIRS:
                base_draws: list[_LayerDraw] = []
                top_draws: list[_LayerDraw] = []
                if isinstance(aset, dict):
                    if etype == "lane-splitter":
                        base_draws.extend(_collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval]))
                    elif dval in (0, 8):  # 2x1 horizontal footprint -> belts at (-0.5, 0) & (+0.5, 0)
                        base_draws.extend(_collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval], extra_shift=(-0.5, 0.0)))
                        base_draws.extend(_collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval], extra_shift=(0.5, 0.0)))
                    else:  # 1x2 vertical footprint -> belts at (0, -0.5) & (0, +0.5)
                        base_draws.extend(_collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval], extra_shift=(0.0, -0.5)))
                        base_draws.extend(_collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval], extra_shift=(0.0, 0.5)))
                top_draws.extend(_collect_layer_draws(_pick_dir_spec(st, dname), loader))
                if sp is not None:
                    top_draws.extend(_collect_layer_draws(_pick_dir_spec(sp, dname), loader))
                if base_draws:
                    out[f"d{dval}_base"] = base_draws
                if top_draws:
                    out[f"d{dval}_top"] = top_draws
            if out:
                return out

    # 4. Pipes, infinity pipes & heat pipes (16-way neighbor bitmask m0..m15 + pipe windows!)
    if etype in ("pipe", "infinity-pipe", "heat-pipe"):
        pics = proto.get("pictures") if etype != "heat-pipe" else proto.get("connection_sprites")
        mask_table = HEAT_PIPE_MASK_KEYS if etype == "heat-pipe" else PIPE_MASK_KEYS
        if isinstance(pics, dict):
            for mask, pkey in mask_table:
                spec = pics.get(pkey)
                if isinstance(spec, list) and spec:
                    spec = spec[0]
                if isinstance(spec, dict):
                    draws = _collect_layer_draws(spec, loader)
                    if draws:
                        out[f"m{mask}"] = draws
            if etype != "heat-pipe":
                for vkey, pkey in (
                    ("m5_w", "straight_vertical_window"),
                    ("m5_bg", "vertical_window_background"),
                    ("m10_w", "straight_horizontal_window"),
                    ("m10_bg", "horizontal_window_background"),
                    ("fl_bg", "fluid_background"),
                    ("gas_flow", "gas_flow"),
                ):
                    spec = pics.get(pkey)
                    if isinstance(spec, list) and spec:
                        spec = spec[0]
                    if isinstance(spec, dict):
                        draws = _collect_layer_draws(spec, loader, skip_shadows=True)
                        if draws:
                            out[vkey] = draws
            if out:
                return out

    # 5. Pipe-to-ground (4-way N/E/S/W directly matching entity direction!)
    if etype == "pipe-to-ground":
        pics = proto.get("pictures")
        if isinstance(pics, dict):
            add_4way(pics)
            if out:
                return out

    # 6. Walls (8-way (E=1, S=2, W=4) mask w0..w7 + filling & gate/water connection patches!)
    if etype == "wall":
        pics = proto.get("pictures")
        if isinstance(pics, dict):
            for wmask, wkey in WALL_MASK_KEYS:
                spec = pics.get(wkey)
                if isinstance(spec, dict):
                    draws = _collect_layer_draws(spec, loader)
                    if draws:
                        out[f"w{wmask}"] = draws
            for extra_k, pkey in (("w_fill", "filling"), ("w_gate", "gate_connection_patch"), ("w_water", "water_connection_patch")):
                spec = pics.get(pkey)
                if isinstance(spec, dict):
                    draws = _collect_layer_draws(spec, loader)
                    if draws:
                        out[extra_k] = draws
            if out:
                return out

    # 7. Rail signals & chain signals (16 directions x all 4 signal color states x ground & elevated picture sets!)
    if etype in ("rail-signal", "rail-chain-signal"):
        for ps_suffix, ps_spec in (
            ("", proto.get("ground_picture_set")),
            ("_el", proto.get("elevated_picture_set")),
        ):
            if not isinstance(ps_spec, dict):
                continue
            st = ps_spec.get("structure")
            if not isinstance(st, dict):
                continue
            c2f = ps_spec.get("signal_color_to_structure_frame_index") or {}
            rp = ps_spec.get("rail_piece")
            rp_sprites = rp.get("sprites") if isinstance(rp, dict) else None
            rp_align = rp.get("align_to_frame_index") if isinstance(rp, dict) else None
            # State code mapping from world_compiler: 0=green, 1=red, 2=yellow, 3=blue
            state_cols: list[tuple[int, int]] = [
                (0, int(c2f.get("green", 0))),
                (1, int(c2f.get("red", c2f.get("green", 0)))),
                (2, int(c2f.get("yellow", c2f.get("green", 0)))),
            ]
            if "blue" in c2f:
                state_cols.append((3, int(c2f["blue"])))
            for dval in range(16):
                rp_draws: list[_LayerDraw] = []
                if isinstance(rp_sprites, dict):
                    rp_fidx = dval
                    if isinstance(rp_align, list) and dval * 12 < len(rp_align):
                        rp_fidx = int(rp_align[dval * 12])
                    rp_draws = _collect_layer_draws(rp_sprites, loader, frame_index=rp_fidx, z_order=-2)
                for s_code, col_idx in state_cols:
                    draws = list(rp_draws)
                    draws.extend(
                        _collect_layer_draws(st, loader, frame_index=col_idx, row_index=dval, allow_lights=True)
                    )
                    if draws:
                        vkey = f"d{dval}{ps_suffix}_s{s_code}"
                        out[vkey] = draws
                        if s_code == 0 and aliases_out is not None:
                            aliases_out[f"d{dval}{ps_suffix}"] = vkey
                        elif s_code == 0:
                            out[f"d{dval}{ps_suffix}"] = draws
        if out:
            return out

    # 8. Crafting machines / furnaces / mining drills / offshore pumps / cargo landing pads / Space Age buildings
    if etype in (
        "assembling-machine",
        "furnace",
        "mining-drill",
        "offshore-pump",
        "cargo-landing-pad",
        "cargo-bay",
        "space-platform-hub",
        "fusion-reactor",
        "fusion-generator",
        "thruster",
        "agricultural-tower",
        "asteroid-collector",
        "lightning-attractor",
    ):
        if etype == "offshore-pump":
            gs = proto.get("graphics_set") or {}
            if isinstance(gs, dict) and gs.get("animation"):
                for dname, dval in CARDINAL_DIRS:
                    draws: list[_LayerDraw] = []
                    for key, z_o, tint_ov in (
                        ("underwater_pictures", -3, None),
                        ("base_pictures", -2, None),
                        ("animation", 0, None),
                        ("fluid_animation", 1, [0.16, 0.56, 0.72, 0.90]),
                        ("glass_pictures", 2, None),
                    ):
                        part = gs.get(key)
                        if isinstance(part, dict):
                            draws.extend(
                                _collect_layer_draws(
                                    _pick_dir_spec(part, dname),
                                    loader,
                                    extra_tint=tint_ov,
                                    z_order=z_o,
                                )
                            )
                    if draws:
                        out[f"d{dval}"] = draws
                if out:
                    return out

        def _collect_gs(
            gs_spec: dict[str, Any],
            suffix: str,
            fallback_anim: Any = None,
            *,
            working: bool = False,
        ) -> bool:
            base_pic = gs_spec.get("picture")
            if working:
                anim = gs_spec.get("animation") or gs_spec.get("structure") or fallback_anim or gs_spec.get("idle_animation") or base_pic
            else:
                anim = gs_spec.get("idle_animation") or gs_spec.get("animation") or gs_spec.get("structure") or fallback_anim or base_pic
            if anim is None:
                return False
            # Composite static `graphics_set.picture` underneath `animation` when both exist (e.g. cargo-landing-pad 8x8 pad + turbine!)
            extra_base_pic = base_pic if (isinstance(base_pic, dict) and base_pic is not anim) else None

            states = gs_spec.get("states")
            idle_state: str | None = None
            work_state: str | None = None
            if isinstance(states, list) and states and isinstance(states[0], dict):
                idle_state = states[0].get("name")
                work_state = states[0].get("next_active") or idle_state
            active_state = work_state if working else idle_state

            wvs = gs_spec.get("working_visualisations") or []
            selected_wvs: list[tuple[int, int, dict[str, Any]]] = []
            for idx_wv, wv in enumerate(wvs):
                if not isinstance(wv, dict):
                    continue
                if not working and not wv.get("always_draw"):
                    continue
                dis = wv.get("draw_in_states")
                if isinstance(dis, list) and dis:
                    if active_state is None:
                        if idx_wv > 0:
                            continue
                    elif active_state not in dis:
                        continue
                sdo = int(wv.get("secondary_draw_order", 0))
                selected_wvs.append((sdo, idx_wv, wv))

            selected_wvs.sort(key=lambda t: (t[0], t[1]))
            behind_wvs = [t for t in selected_wvs if t[0] < 0]
            front_wvs = [t for t in selected_wvs if t[0] >= 0]

            waypoints = gs_spec.get("shift_animation_waypoints") or {}
            has_dir_wv = any(
                any(k in wv for k in ("north_animation", "east_animation", "south_animation", "west_animation"))
                for _, _, wv in selected_wvs
            )

            def _wv_draws(wv: dict[str, Any], dname: str | None, z_base: int) -> list[_LayerDraw]:
                if dname is not None:
                    wv_anim = wv.get(f"{dname}_animation") or wv.get("animation")
                    wv_pos = _parse_shift(wv.get(f"{dname}_position") or wv.get("position"))
                else:
                    wv_anim = wv.get("animation") or wv.get("north_animation")
                    wv_pos = _parse_shift(wv.get("north_position") or wv.get("position"))
                if not isinstance(wv_anim, dict):
                    return []
                if wv.get("animated_shift") and isinstance(waypoints, dict):
                    wp_list = waypoints.get(dname or "north")
                    if isinstance(wp_list, list) and wp_list:
                        wp0 = _parse_shift(wp_list[0])
                        wv_pos = (wv_pos[0] + wp0[0], wv_pos[1] + wp0[1])
                # Avoid blinding untinted white recipe-tint masks (e.g. oil-refinery wv[0])
                rt_tint = [0.42, 0.45, 0.48, 0.65] if wv.get("apply_recipe_tint") else None
                return _collect_layer_draws(
                    wv_anim,
                    loader,
                    extra_shift=wv_pos,
                    extra_tint=rt_tint,
                    z_order=z_base,
                )

            added = False
            if _is_4way(anim) or (extra_base_pic is not None and _is_4way(extra_base_pic)) or has_dir_wv:
                for dname, dval in CARDINAL_DIRS:
                    draws: list[_LayerDraw] = []
                    if extra_base_pic is not None:
                        draws.extend(_collect_layer_draws(_pick_dir_spec(extra_base_pic, dname), loader, z_order=-2))
                    for sdo, _, wv in behind_wvs:
                        draws.extend(_wv_draws(wv, dname, sdo))
                    draws.extend(_collect_layer_draws(_pick_dir_spec(anim, dname), loader, z_order=0))
                    for sdo, _, wv in front_wvs:
                        draws.extend(_wv_draws(wv, dname, max(1, sdo + 1)))
                    if draws:
                        out[f"d{dval}{suffix}"] = draws
                        added = True
            else:
                draws = []
                if extra_base_pic is not None:
                    draws.extend(_collect_layer_draws(extra_base_pic, loader, z_order=-2))
                for sdo, _, wv in behind_wvs:
                    draws.extend(_wv_draws(wv, None, sdo))
                draws.extend(_collect_layer_draws(anim, loader, z_order=0))
                for sdo, _, wv in front_wvs:
                    draws.extend(_wv_draws(wv, None, max(1, sdo + 1)))
                if draws:
                    out[f"default{suffix}"] = draws
                    added = True
            return added

        def _has_working_diff(gs_spec: dict[str, Any]) -> bool:
            if gs_spec.get("idle_animation") and gs_spec.get("animation"):
                return True
            wvs = gs_spec.get("working_visualisations") or []
            states = gs_spec.get("states")
            idle_st = states[0].get("name") if isinstance(states, list) and states and isinstance(states[0], dict) else None
            work_st = states[0].get("next_active") if isinstance(states, list) and states and isinstance(states[0], dict) else None
            for wv in wvs:
                if not isinstance(wv, dict):
                    continue
                if not wv.get("always_draw") and (wv.get("animation") or wv.get("north_animation")):
                    return True
                dis = wv.get("draw_in_states")
                if work_st and work_st != idle_st and isinstance(dis, list) and work_st in dis:
                    return True
            return False

        gs = proto.get("graphics_set") or {}
        fb_anim = (
            proto.get("animation")
            or proto.get("platform_picture")
            or proto.get("base_picture")
            or ((proto.get("chargable_graphics") or {}).get("picture") if isinstance(proto.get("chargable_graphics"), dict) else None)
        )
        _collect_gs(gs, "", fallback_anim=fb_anim, working=False)
        if _has_working_diff(gs):
            _collect_gs(gs, "_wk", fallback_anim=fb_anim, working=True)

        gs_flip = proto.get("graphics_set_flipped")
        if isinstance(gs_flip, dict):
            _collect_gs(gs_flip, "_f", working=False)
            if _has_working_diff(gs_flip):
                _collect_gs(gs_flip, "_f_wk", working=True)

        if etype == "mining-drill" and isinstance(proto.get("wet_mining_graphics_set"), dict):
            wgs = proto["wet_mining_graphics_set"]
            _collect_gs(wgs, "_wet", working=False)
            if _has_working_diff(wgs):
                _collect_gs(wgs, "_wet_wk", working=True)

        if out:
            return out

    # 9. Beacons (Factorio 2.0/2.1 graphics_set.animation_list!)
    if etype == "beacon":
        gs = proto.get("graphics_set") or {}
        alist = gs.get("animation_list") or []
        draws = []
        for entry in alist:
            if isinstance(entry, dict) and entry.get("animation"):
                draws.extend(_collect_layer_draws(entry["animation"], loader))
        if not draws and gs.get("animation"):
            draws = _collect_layer_draws(gs["animation"], loader)
        if not draws and proto.get("base_picture"):
            draws = _collect_layer_draws(proto["base_picture"], loader)
        if draws:
            out["default"] = draws
            return out

    # 10. Containers & logistic containers (2.1: vanilla logistic chests use robot_door.animation!)
    if etype in ("container", "logistic-container", "linked-container", "infinity-container", "temporary-container", "proxy-container", "market"):
        spec = proto.get("picture")
        if spec is None and isinstance(proto.get("robot_door"), dict):
            spec = proto["robot_door"].get("animation")
        if spec is None:
            spec = proto.get("animation")
        draws = _collect_layer_draws(spec, loader)
        if draws:
            out["default"] = draws
            return out

    # 11. Storage tanks (2 frames: N/S vs E/W + window_background for fluid fill)
    if etype == "storage-tank":
        pics = proto.get("pictures") or {}
        pic = pics.get("picture")
        if isinstance(pic, dict):
            if _is_4way(pic):
                add_4way(pic)
            else:
                d0 = _collect_layer_draws(pic, loader, frame_index=0)
                d4 = _collect_layer_draws(pic, loader, frame_index=1)
                if d0:
                    out["d0"] = d0
                    out["d8"] = d0
                if d4:
                    out["d4"] = d4
                    out["d12"] = d4
        if isinstance(pics.get("window_background"), dict):
            wbg = _collect_layer_draws(pics["window_background"], loader, skip_shadows=True)
            if wbg:
                out["win_bg"] = wbg
        if isinstance(pics.get("flow_sprite"), dict):
            fls = _collect_layer_draws(pics["flow_sprite"], loader, skip_shadows=True)
            if fls:
                out["fl_flow"] = fls
        if isinstance(pics.get("gas_flow"), dict):
            gfs = _collect_layer_draws(pics["gas_flow"], loader, skip_shadows=True)
            if gfs:
                out["gas_flow"] = gfs
        if out:
            return out

    # 12. Roboports & Robots
    if etype == "roboport":
        draws = []
        for key in ("base", "base_patch", "base_animation", "door_animation_up", "door_animation_down"):
            if proto.get(key):
                draws.extend(_collect_layer_draws(proto[key], loader))
        if draws:
            out["default"] = draws
            return out

    if etype in ("construction-robot", "logistic-robot"):
        motion_spec = proto.get("in_motion") or proto.get("idle")
        cargo_spec = proto.get("in_motion_with_cargo") or proto.get("idle_with_cargo")
        shadow_spec = proto.get("shadow_in_motion") or proto.get("shadow_idle")
        shadow_cargo = proto.get("shadow_in_motion_with_cargo") or shadow_spec
        if isinstance(motion_spec, dict):
            dcount = int(motion_spec.get("direction_count", 1))
            if dcount >= 4:
                for angle_idx in range(16):
                    fidx = int(round((angle_idx / 16.0) * dcount)) % dcount
                    draws = []
                    if isinstance(shadow_spec, dict):
                        draws.extend(_collect_layer_draws(shadow_spec, loader, frame_index=fidx, force_shadow=True))
                    draws.extend(_collect_layer_draws(motion_spec, loader, frame_index=fidx))
                    if draws:
                        out[f"r{angle_idx}"] = draws
                    if isinstance(cargo_spec, dict):
                        cdraws = []
                        if isinstance(shadow_cargo, dict):
                            cdraws.extend(_collect_layer_draws(shadow_cargo, loader, frame_index=fidx, force_shadow=True))
                        cdraws.extend(_collect_layer_draws(cargo_spec, loader, frame_index=fidx))
                        if cdraws:
                            out[f"r{angle_idx}_c"] = cdraws
            else:
                draws = []
                if isinstance(shadow_spec, dict):
                    draws.extend(_collect_layer_draws(shadow_spec, loader, force_shadow=True))
                draws.extend(_collect_layer_draws(motion_spec, loader))
                if draws:
                    out["default"] = draws
            if out:
                return out

    # 13. Rocket silo (exact Factorio 2.1 Z-order: shadow -> hole -> doors -> roof base_day -> lights -> arms -> front)
    if etype == "rocket-silo":
        draws = []
        silo_layers = (
            ("shadow_sprite", True, -5),
            ("hole_sprite", False, -4),
            ("door_back_sprite", False, -3),
            ("door_front_sprite", False, -2),
            ("base_day_sprite", False, 0),
            ("red_lights_back_sprites", False, 1),
            ("arm_01_back_animation", False, 2),
            ("arm_02_right_animation", False, 3),
            ("arm_03_front_animation", False, 4),
            ("red_lights_front_sprites", False, 5),
            ("base_front_sprite", False, 6),
        )
        for key, is_sh, z_o in silo_layers:
            if proto.get(key):
                draws.extend(_collect_layer_draws(proto[key], loader, force_shadow=is_sh, z_order=z_o))
        if draws:
            out["default"] = draws
            return out

    # 14. Electric poles (4-direction strip)
    if etype == "electric-pole":
        pics = proto.get("pictures")
        if isinstance(pics, dict):
            for idx, (_, dval) in enumerate(CARDINAL_DIRS):
                draws = _collect_layer_draws(pics, loader, frame_index=idx)
                if draws:
                    out[f"d{dval}"] = draws
            if out:
                return out

    # 15. Inserters (4-direction platform + articulated arm sprites & shadows: hand_base + hand_closed/open)
    if etype == "inserter":
        plat = proto.get("platform_picture")
        if isinstance(plat, dict):
            if _is_4way(plat):
                add_4way(plat)
            else:
                for idx, (_, dval) in enumerate(CARDINAL_DIRS):
                    draws = _collect_layer_draws(plat, loader, frame_index=idx)
                    if draws:
                        out[f"d{dval}"] = draws
        hb: list[_LayerDraw] = []
        if isinstance(proto.get("hand_base_picture"), dict):
            hb.extend(_collect_layer_draws(proto["hand_base_picture"], loader))
        if isinstance(proto.get("hand_base_shadow"), dict):
            hb.extend(_collect_layer_draws(proto["hand_base_shadow"], loader, force_shadow=True))
        if hb:
            out["arm_base"] = hb
        hh: list[_LayerDraw] = []
        hand_spec = proto.get("hand_closed_picture") or proto.get("hand_open_picture")
        if isinstance(hand_spec, dict):
            hh.extend(_collect_layer_draws(hand_spec, loader))
        hand_sh_spec = proto.get("hand_closed_shadow") or proto.get("hand_open_shadow")
        if isinstance(hand_sh_spec, dict):
            hh.extend(_collect_layer_draws(hand_sh_spec, loader, force_shadow=True))
        if hh:
            out["arm_hand"] = hh
        if isinstance(proto.get("hand_open_picture"), dict):
            ho = _collect_layer_draws(proto["hand_open_picture"], loader)
            if isinstance(proto.get("hand_open_shadow"), dict):
                ho.extend(_collect_layer_draws(proto["hand_open_shadow"], loader, force_shadow=True))
            if ho:
                out["arm_hand_open"] = ho
        if out:
            return out

    # 16. Boilers & Generators (FIXED Factorio 2.1: generator.pictures.{north,east}.animation + boiler fire!)
    if etype == "boiler":
        pics = proto.get("pictures") or {}
        for dname, dval in CARDINAL_DIRS:
            dspec = pics.get(dname)
            if isinstance(dspec, dict):
                draws = _collect_layer_draws(dspec.get("structure") or dspec.get("animation") or dspec, loader)
                if draws:
                    out[f"d{dval}"] = draws
                    wk_draws = list(draws)
                    if isinstance(dspec.get("fire"), dict):
                        wk_draws.extend(_collect_layer_draws(dspec["fire"], loader, z_order=1))
                    if isinstance(dspec.get("fire_glow"), dict):
                        wk_draws.extend(_collect_layer_draws(dspec["fire_glow"], loader, z_order=2))
                    if len(wk_draws) > len(draws):
                        out[f"d{dval}_wk"] = wk_draws
        if out:
            return out

    if etype == "generator":
        pics = proto.get("pictures") or proto
        if isinstance(pics, dict):
            if _is_4way(pics):
                n_spec = pics.get("north")
                e_spec = pics.get("east")
                s_spec = pics.get("south") or n_spec
                w_spec = pics.get("west") or e_spec
                for dval, dspec in ((0, n_spec), (4, e_spec), (8, s_spec), (12, w_spec)):
                    if isinstance(dspec, dict):
                        target = dspec.get("animation") or dspec.get("structure") or dspec
                        draws = _collect_layer_draws(target, loader)
                        if draws:
                            out[f"d{dval}"] = draws
            else:
                vert = pics.get("vertical_animation")
                horiz = pics.get("horizontal_animation")
                dv = _collect_layer_draws(vert, loader) if vert else []
                dh = _collect_layer_draws(horiz, loader) if horiz else []
                if dv:
                    out["d0"] = dv
                    out["d8"] = dv
                if dh:
                    out["d4"] = dh
                    out["d12"] = dh
        if out:
            return out

    # 17. Accumulators / Reactors / Labs / Lamps / Power switches
    if etype == "accumulator":
        cg = proto.get("chargable_graphics") or {}
        draws = _collect_layer_draws(cg.get("picture") or proto.get("picture"), loader)
        if draws:
            out["default"] = draws
            return out

    if etype == "reactor":
        draws = []
        for key in ("lower_layer_picture", "picture"):
            if proto.get(key):
                draws.extend(_collect_layer_draws(proto[key], loader))
        if draws:
            out["default"] = draws
            return out

    if etype == "lab":
        off_draws = _collect_layer_draws(proto.get("off_animation") or proto.get("on_animation"), loader)
        on_draws = _collect_layer_draws(proto.get("on_animation"), loader) if proto.get("on_animation") else []
        if off_draws:
            out["default"] = off_draws
        if on_draws:
            out["default_wk"] = on_draws
            out.setdefault("default", on_draws)
        if out:
            return out

    if etype == "lamp":
        off_draws = _collect_layer_draws(proto.get("picture_off") or proto.get("picture_on"), loader)
        on_draws = _collect_layer_draws(proto.get("picture_on"), loader) if proto.get("picture_on") else []
        if off_draws:
            out["default"] = off_draws
        if on_draws:
            out["default_wk"] = on_draws
            out.setdefault("default", on_draws)
        if out:
            return out

    if etype == "power-switch":
        poa = proto.get("power_on_animation")
        off_draws = _collect_layer_draws(poa, loader, frame_index=0)
        if isinstance(proto.get("led_off"), dict):
            off_draws.extend(_collect_layer_draws(proto["led_off"], loader, z_order=1))
        if off_draws:
            out["default"] = off_draws
        fc = 1
        if isinstance(poa, dict):
            layers = poa.get("layers")
            if isinstance(layers, list) and layers and isinstance(layers[0], dict):
                fc = max(1, int(layers[0].get("frame_count", 1)))
            else:
                fc = max(1, int(poa.get("frame_count", 1)))
        on_draws = _collect_layer_draws(poa, loader, frame_index=max(0, fc - 1))
        if isinstance(proto.get("led_on"), dict):
            on_draws.extend(_collect_layer_draws(proto["led_on"], loader, z_order=1))
        if isinstance(proto.get("overlay_loop"), dict):
            on_draws.extend(_collect_layer_draws(proto["overlay_loop"], loader, z_order=2))
        if on_draws:
            out["default_wk"] = on_draws
            out.setdefault("default", on_draws)
        if out:
            return out

    # 18. Combinators, display panels, pumps, valves, train stops, loaders
    if etype in ("arithmetic-combinator", "decider-combinator", "constant-combinator", "selector-combinator", "display-panel"):
        add_4way(proto.get("sprites"))
        if etype in ("arithmetic-combinator", "decider-combinator"):
            op_map = {
                "+": "plus_symbol_sprites",
                "-": "minus_symbol_sprites",
                "*": "multiply_symbol_sprites",
                "/": "divide_symbol_sprites",
                "%": "modulo_symbol_sprites",
                "^": "power_symbol_sprites",
                "<<": "left_shift_symbol_sprites",
                ">>": "right_shift_symbol_sprites",
                "AND": "and_symbol_sprites",
                "OR": "or_symbol_sprites",
                "XOR": "xor_symbol_sprites",
                ">": "greater_symbol_sprites",
                "<": "less_symbol_sprites",
                "=": "equal_symbol_sprites",
                "≠": "not_equal_symbol_sprites",
                "!=": "not_equal_symbol_sprites",
                "≤": "less_or_equal_symbol_sprites",
                "<=": "less_or_equal_symbol_sprites",
                "≥": "greater_or_equal_symbol_sprites",
                ">=": "greater_or_equal_symbol_sprites",
            }
            seen_keys: set[str] = set()
            for op_tok, skey_name in op_map.items():
                if skey_name in seen_keys:
                    continue
                sspec = proto.get(skey_name)
                if not isinstance(sspec, dict):
                    continue
                seen_keys.add(skey_name)
                for dname, dval in CARDINAL_DIRS:
                    sdraws = _collect_layer_draws(_pick_dir_spec(sspec, dname), loader, skip_shadows=True)
                    if sdraws:
                        out[f"sym_{op_tok}_d{dval}"] = sdraws
        if out:
            return out

    if etype in ("pump", "valve"):
        anim = proto.get("animations")
        fluid_anim = proto.get("fluid_animation")
        glass_pics = proto.get("glass_pictures")
        wcg = proto.get("wagon_connection_graphics") if etype == "pump" else None
        if isinstance(anim, dict):
            if _is_4way(anim):
                for dname, dval in CARDINAL_DIRS:
                    draws = _collect_layer_draws(_pick_dir_spec(anim, dname), loader, z_order=0)
                    if isinstance(fluid_anim, dict):
                        draws.extend(
                            _collect_layer_draws(
                                _pick_dir_spec(fluid_anim, dname),
                                loader,
                                extra_tint=[0.45, 0.72, 0.85, 0.85],
                                z_order=1,
                            )
                        )
                    if isinstance(glass_pics, dict):
                        draws.extend(_collect_layer_draws(_pick_dir_spec(glass_pics, dname), loader, z_order=2))
                    if draws:
                        out[f"d{dval}"] = draws
                        # Docked pump variant (connected to a fluid wagon!)
                        if isinstance(wcg, dict):
                            dock_draws = list(draws)
                            wbase = wcg.get("base")
                            if isinstance(wbase, dict):
                                bin_spec = wbase.get("input") or wbase.get("output")
                                if isinstance(bin_spec, dict) and isinstance(bin_spec.get(dname), dict):
                                    b_dir = bin_spec[dname]
                                    b_layers = b_dir.get("layers") if isinstance(b_dir.get("layers"), list) else [b_dir]
                                    bfc = max(1, int((b_layers[0] or {}).get("frame_count", 1))) if b_layers else 1
                                    dock_draws.extend(
                                        _collect_layer_draws(b_dir, loader, frame_index=max(0, bfc - 1), z_order=3)
                                    )
                            clamp_spec = wcg.get("suction_clamp")
                            if isinstance(clamp_spec, dict):
                                cfc = max(1, int(clamp_spec.get("frame_count", 1)))
                                rps = (wcg.get("resting_position_shift") or {}).get(dname)
                                rshift = _parse_shift(rps)
                                # Extend toward the adjacent fluid wagon (+1.05 tiles along pump axis)
                                dir_ext = {"north": (0.0, -1.05), "east": (1.05, 0.0), "south": (0.0, 1.05), "west": (-1.05, 0.0)}[dname]
                                dock_draws.extend(
                                    _collect_layer_draws(
                                        clamp_spec,
                                        loader,
                                        frame_index=max(0, cfc - 1),
                                        extra_shift=(rshift[0] + dir_ext[0], rshift[1] + dir_ext[1] - 0.35),
                                        z_order=4,
                                    )
                                )
                            if len(dock_draws) > len(draws):
                                out[f"d{dval}_dock"] = dock_draws
            else:
                add_4way(anim)
        if out:
            return out

    if etype == "train-stop":
        anim = proto.get("animations")
        top_anim = proto.get("top_animations")
        rail_ov = proto.get("rail_overlay_animations")
        l1 = (proto.get("light1") or {}).get("picture") if isinstance(proto.get("light1"), dict) else None
        l2 = (proto.get("light2") or {}).get("picture") if isinstance(proto.get("light2"), dict) else None
        if isinstance(anim, dict):
            if _is_4way(anim):
                for dname, dval in CARDINAL_DIRS:
                    draws = _collect_layer_draws(_pick_dir_spec(anim, dname), loader, runtime_tint_mode="exclude")
                    if draws:
                        out[f"d{dval}"] = draws
                    if masks_out is not None:
                        mdraws = _collect_layer_draws(_pick_dir_spec(anim, dname), loader, runtime_tint_mode="only")
                        if mdraws:
                            masks_out[f"d{dval}"] = mdraws
                    if isinstance(rail_ov, dict):
                        rov_draws = _collect_layer_draws(_pick_dir_spec(rail_ov, dname), loader, skip_shadows=True)
                        if rov_draws:
                            out[f"d{dval}_int"] = rov_draws
                    if isinstance(top_anim, dict):
                        tdraws = _collect_layer_draws(_pick_dir_spec(top_anim, dname), loader, runtime_tint_mode="exclude")
                        if isinstance(l1, dict):
                            tdraws.extend(_collect_layer_draws(_pick_dir_spec(l1, dname), loader, z_order=2))
                        if isinstance(l2, dict):
                            tdraws.extend(_collect_layer_draws(_pick_dir_spec(l2, dname), loader, z_order=2))
                        if tdraws:
                            out[f"d{dval}_top"] = tdraws
                        if masks_out is not None:
                            tmdraws = _collect_layer_draws(_pick_dir_spec(top_anim, dname), loader, runtime_tint_mode="only")
                            if tmdraws:
                                masks_out[f"d{dval}_top"] = tmdraws
            else:
                draws = _collect_layer_draws(anim, loader, runtime_tint_mode="exclude")
                if draws:
                    out["default"] = draws
                if masks_out is not None:
                    mdraws = _collect_layer_draws(anim, loader, runtime_tint_mode="only")
                    if mdraws:
                        masks_out["default"] = mdraws
                if isinstance(top_anim, dict):
                    tdraws = _collect_layer_draws(top_anim, loader, runtime_tint_mode="exclude")
                    if tdraws:
                        out["default_top"] = tdraws
                    if masks_out is not None:
                        tmdraws = _collect_layer_draws(top_anim, loader, runtime_tint_mode="only")
                        if tmdraws:
                            masks_out["default_top"] = tmdraws
        if out:
            return out

    if etype in ("loader", "loader-1x1", "linked-belt"):
        st = proto.get("structure") or {}
        bas = proto.get("belt_animation_set") or {}
        aset = bas.get("animation_set") if isinstance(bas, dict) else None
        straight_row = {0: 2, 4: 0, 8: 3, 12: 1}
        if isinstance(st, dict):
            for mode_key, st_key in (("i", "direction_in"), ("o", "direction_out")):
                dir_spec = st.get(st_key)
                if not isinstance(dir_spec, dict):
                    continue
                for col, (dname, dval) in enumerate(CARDINAL_DIRS):
                    base_draws: list[_LayerDraw] = []
                    top_draws: list[_LayerDraw] = []
                    if isinstance(aset, dict):
                        base_draws.extend(_collect_layer_draws(aset, loader, frame_index=0, row_index=straight_row[dval]))
                    if isinstance(st.get("back_patch"), dict):
                        base_draws.extend(_collect_layer_draws(st["back_patch"], loader, frame_index=col))
                    if _is_4way(dir_spec):
                        top_draws.extend(_collect_layer_draws(_pick_dir_spec(dir_spec, dname), loader))
                    else:
                        top_draws.extend(_collect_layer_draws(dir_spec, loader, frame_index=col))
                    if isinstance(st.get("front_patch"), dict):
                        top_draws.extend(_collect_layer_draws(st["front_patch"], loader, frame_index=col))
                    if base_draws:
                        out[f"d{dval}_{mode_key}_base"] = base_draws
                    if top_draws:
                        out[f"d{dval}_{mode_key}_top"] = top_draws
        if not out:
            draws = _collect_layer_draws(st.get("direction_in") or st, loader)
            if draws:
                out["default"] = draws
        if out:
            return out

    # 19. Gate (vertical/horizontal walls + rail-crossing base & gate leaves)
    if etype == "gate":
        dv = _collect_layer_draws(proto.get("vertical_animation"), loader)
        dh = _collect_layer_draws(proto.get("horizontal_animation"), loader)
        if dv:
            out["d0"] = dv
            out["d8"] = dv
        if dh:
            out["d4"] = dh
            out["d12"] = dh
        dvr: list[_LayerDraw] = []
        for rkey, z_o in (("vertical_rail_base", -1), ("vertical_rail_animation_left", 0), ("vertical_rail_animation_right", 0)):
            if proto.get(rkey):
                dvr.extend(_collect_layer_draws(proto[rkey], loader, z_order=z_o))
        if dvr:
            out["d0_r"] = dvr
            out["d8_r"] = dvr
        dhr: list[_LayerDraw] = []
        for rkey, z_o in (("horizontal_rail_base", -1), ("horizontal_rail_animation_left", 0), ("horizontal_rail_animation_right", 0)):
            if proto.get(rkey):
                dhr.extend(_collect_layer_draws(proto[rkey], loader, z_order=z_o))
        if dhr:
            out["d4_r"] = dhr
            out["d12_r"] = dhr
        if out:
            return out

    # 20. Turrets (supports 4-way/8-way dict specs like flamethrower-turret, directional heads & split runtime-tint masks!)
    if etype in ("ammo-turret", "electric-turret", "fluid-turret", "turret"):
        gs = proto.get("graphics_set") or {}
        bv = gs.get("base_visualisation")
        bv_anims: list[Any] = []
        if isinstance(bv, dict) and bv.get("animation"):
            bv_anims.append(bv["animation"])
        elif isinstance(bv, list):
            for item in bv:
                if isinstance(item, dict) and item.get("animation"):
                    bv_anims.append(item["animation"])
        folded = proto.get("folded_animation")

        def _spec_has_directions(sp: Any) -> bool:
            if not isinstance(sp, dict):
                return False
            if _is_4way(sp):
                return True
            if int(sp.get("direction_count", 1)) >= 4:
                return True
            if isinstance(sp.get("layers"), list):
                return any(_spec_has_directions(ly) for ly in sp["layers"])
            return False

        is_dir = _spec_has_directions(folded) or any(_spec_has_directions(a) for a in bv_anims)
        if is_dir:
            for dname, dval in CARDINAL_DIRS:
                orient = dval / 16.0
                draws: list[_LayerDraw] = []
                mdraws: list[_LayerDraw] = []
                for ba in bv_anims:
                    target_ba = _pick_dir_spec(ba, dname) if _is_4way(ba) else ba
                    draws.extend(_collect_layer_draws(target_ba, loader, orientation=orient, runtime_tint_mode="exclude", z_order=-1))
                    if masks_out is not None:
                        mdraws.extend(_collect_layer_draws(target_ba, loader, orientation=orient, runtime_tint_mode="only", z_order=-1))
                if isinstance(folded, dict):
                    target_fa = _pick_dir_spec(folded, dname) if _is_4way(folded) else folded
                    draws.extend(_collect_layer_draws(target_fa, loader, orientation=orient, runtime_tint_mode="exclude", z_order=0))
                    if masks_out is not None:
                        mdraws.extend(_collect_layer_draws(target_fa, loader, orientation=orient, runtime_tint_mode="only", z_order=0))
                if draws:
                    out[f"d{dval}"] = draws
                if mdraws and masks_out is not None:
                    masks_out[f"d{dval}"] = mdraws
        else:
            draws = []
            mdraws = []
            for ba in bv_anims:
                draws.extend(_collect_layer_draws(ba, loader, runtime_tint_mode="exclude", z_order=-1))
                if masks_out is not None:
                    mdraws.extend(_collect_layer_draws(ba, loader, runtime_tint_mode="only", z_order=-1))
            if isinstance(folded, dict):
                draws.extend(_collect_layer_draws(folded, loader, runtime_tint_mode="exclude", z_order=0))
                if masks_out is not None:
                    mdraws.extend(_collect_layer_draws(folded, loader, runtime_tint_mode="only", z_order=0))
            if draws:
                out["default"] = draws
            if mdraws and masks_out is not None:
                masks_out["default"] = mdraws
        if out:
            return out

    if etype == "artillery-turret":
        for _, dval in CARDINAL_DIRS:
            orient = dval / 16.0
            draws = []
            mdraws = []
            for key, z_o in (("base_picture", -1), ("cannon_base_pictures", 0), ("cannon_barrel_pictures", 1)):
                if proto.get(key):
                    draws.extend(_collect_layer_draws(proto[key], loader, orientation=orient, runtime_tint_mode="exclude", z_order=z_o))
                    if masks_out is not None:
                        mdraws.extend(_collect_layer_draws(proto[key], loader, orientation=orient, runtime_tint_mode="only", z_order=z_o))
            if draws:
                out[f"d{dval}"] = draws
            if mdraws and masks_out is not None:
                masks_out[f"d{dval}"] = mdraws
        if out:
            return out

    # 21. Rolling stock (64 projected angles + wheel bogies + split runtime-tint masks)
    if etype in ROLLING_STOCK_TYPES:
        pics = proto.get("pictures") or {}
        rot = pics.get("rotated") if isinstance(pics, dict) else None
        if isinstance(rot, dict):
            wheels_proto = proto.get("wheels") or {}
            wheels_rot: dict[str, Any] | None = None
            if isinstance(wheels_proto, dict):
                if isinstance(wheels_proto.get("rotated"), dict):
                    wheels_rot = wheels_proto["rotated"]
                elif wheels_proto.get("direction_count") or wheels_proto.get("layers"):
                    wheels_rot = wheels_proto
            half_jd = float(proto.get("joint_distance", 4.0)) * 0.5

            cannon_base_rot: dict[str, Any] | None = None
            cannon_barrel_rot: dict[str, Any] | None = None
            if etype == "artillery-wagon":
                cb = proto.get("cannon_base_pictures")
                if isinstance(cb, dict):
                    cannon_base_rot = cb.get("rotated") if isinstance(cb.get("rotated"), dict) else cb
                cbar = proto.get("cannon_barrel_pictures")
                if isinstance(cbar, dict):
                    cannon_barrel_rot = cbar.get("rotated") if isinstance(cbar.get("rotated"), dict) else cbar

            is_symmetric = (
                etype != "artillery-wagon"
                and _spec_all_back_equals_front(rot)
            )
            unique_angles = (ROLLING_STOCK_ANGLES // 2) if is_symmetric else ROLLING_STOCK_ANGLES
            if allowed_rs_angles is not None:
                norm_angles = {a % ROLLING_STOCK_ANGLES for a in allowed_rs_angles} | {0, 16, 32, 48}
                angle_indices = sorted({a % unique_angles for a in norm_angles})
            else:
                angle_indices = list(range(unique_angles))

            for angle_idx in angle_indices:
                o = angle_idx / float(ROLLING_STOCK_ANGLES)
                po = _project_orientation(o)
                draws: list[_LayerDraw] = []

                if wheels_rot is not None:
                    theta = 2.0 * math.pi * o
                    dx = half_jd * math.sin(theta)
                    dy = -half_jd * math.cos(theta)
                    bogies = [
                        (dx, dy - 0.25, _project_orientation((o + 0.5) % 1.0)),  # front bogie (coupler forward)
                        (-dx, -dy - 0.25, po),                                   # rear bogie (coupler backward)
                    ]
                    bogies.sort(key=lambda b: (b[1], b[0]))
                    for bx, by, bo in bogies:
                        draws.extend(
                            _collect_layer_draws(
                                wheels_rot,
                                loader,
                                orientation=bo,
                                extra_shift=(bx, by),
                                runtime_tint_mode="exclude",
                                z_order=-2,
                            )
                        )

                draws.extend(
                    _collect_layer_draws(
                        rot,
                        loader,
                        orientation=po,
                        runtime_tint_mode="exclude",
                    )
                )

                if cannon_base_rot is not None:
                    for cd in _collect_layer_draws(
                        cannon_base_rot,
                        loader,
                        orientation=po,
                        runtime_tint_mode="exclude",
                    ):
                        if not cd.is_shadow:
                            cd.z_order = 1
                        draws.append(cd)
                if cannon_barrel_rot is not None:
                    for cd in _collect_layer_draws(
                        cannon_barrel_rot,
                        loader,
                        orientation=po,
                        runtime_tint_mode="exclude",
                    ):
                        if not cd.is_shadow:
                            cd.z_order = 2
                        draws.append(cd)

                if draws:
                    vkey = f"r{angle_idx}"
                    out[vkey] = draws
                    if is_symmetric and aliases_out is not None:
                        aliases_out[f"r{angle_idx + unique_angles}"] = vkey

                if masks_out is not None:
                    mdraws = _collect_layer_draws(
                        rot,
                        loader,
                        orientation=po,
                        runtime_tint_mode="only",
                    )
                    if mdraws:
                        masks_out[f"r{angle_idx}"] = mdraws

            # Sloped ramp rolling-stock frames (when elevated-rails sloped sprites exist!)
            sloped = pics.get("sloped") if isinstance(pics, dict) else None
            if isinstance(sloped, dict):
                sl_indices = (
                    sorted({s % 16 for s in allowed_rs_sloped})
                    if allowed_rs_sloped is not None
                    else list(range(16))
                )
                for sl_idx in sl_indices:
                    o_sl = sl_idx / 16.0
                    sdraws = _collect_layer_draws(sloped, loader, orientation=o_sl, runtime_tint_mode="exclude")
                    if sdraws:
                        out[f"sl{sl_idx}"] = sdraws
                    if masks_out is not None:
                        smdraws = _collect_layer_draws(sloped, loader, orientation=o_sl, runtime_tint_mode="only")
                        if smdraws:
                            masks_out[f"sl{sl_idx}"] = smdraws

            # Open top cargo-wagon doors when docked at a station (last frame of horizontal_doors / vertical_doors)
            if etype == "cargo-wagon":
                for dkey, field in (("door_h", "horizontal_doors"), ("door_v", "vertical_doors")):
                    dspec = proto.get(field)
                    if isinstance(dspec, dict):
                        dlayers = dspec.get("layers") if isinstance(dspec.get("layers"), list) else [dspec]
                        dfc = max(1, int((dlayers[0] or {}).get("frame_count", 1))) if dlayers else 1
                        ddraws = _collect_layer_draws(dspec, loader, frame_index=max(0, dfc - 1), runtime_tint_mode="exclude")
                        if ddraws:
                            out[dkey] = ddraws
                        if masks_out is not None:
                            dmdraws = _collect_layer_draws(dspec, loader, frame_index=max(0, dfc - 1), runtime_tint_mode="only")
                            if dmdraws:
                                masks_out[dkey] = dmdraws

            if out:
                return out

    # 21b. Vehicles (16-way car / tank with turret & split runtime-tint mask)
    if etype == "car":
        anim = proto.get("animation")
        turret = proto.get("turret_animation")
        if isinstance(anim, dict):
            for angle_idx in range(16):
                o = angle_idx / 16.0
                draws = _collect_layer_draws(anim, loader, orientation=o, runtime_tint_mode="exclude")
                if isinstance(turret, dict):
                    draws.extend(_collect_layer_draws(turret, loader, orientation=o, runtime_tint_mode="exclude", z_order=1))
                if draws:
                    out[f"r{angle_idx}"] = draws
                if masks_out is not None:
                    mdraws = _collect_layer_draws(anim, loader, orientation=o, runtime_tint_mode="only")
                    if mdraws:
                        masks_out[f"r{angle_idx}"] = mdraws
            if out:
                return out

    # 21c. Player Character (8 directions x armor tiers + split runtime-tint mask)
    if etype == "character":
        anims = proto.get("animations")
        if isinstance(anims, list) and anims:
            for tier_idx, anim_set in enumerate(anims[:3]):
                if not isinstance(anim_set, dict):
                    continue
                idle = anim_set.get("idle") or anim_set.get("idle_with_gun")
                if not isinstance(idle, dict):
                    continue
                for r_idx in range(8):
                    draws = _collect_layer_draws(idle, loader, frame_index=0, row_index=r_idx, runtime_tint_mode="exclude")
                    if draws:
                        out[f"a{tier_idx}_r{r_idx}"] = draws
                    if masks_out is not None:
                        mdraws = _collect_layer_draws(idle, loader, frame_index=0, row_index=r_idx, runtime_tint_mode="only")
                        if mdraws:
                            masks_out[f"a{tier_idx}_r{r_idx}"] = mdraws
            if "a0_r4" in out:
                if aliases_out is not None:
                    aliases_out["default"] = "a0_r4"
                else:
                    out["default"] = out["a0_r4"]
            if out:
                return out

    # 22. Rails (ground, elevated + fence guardrails, ramps — TWO-PASS layering per Factorio engine:
    #     d<dir>_base = stone_path_background + stone_path + ties
    #     d<dir>_top  = backplates + metals (+ elevated fence_pictures side_A/side_B)
    #     so overlapping rail junctions never have ballast/ties covering crossing steel rails!)
    if etype in RAIL_TYPES:
        pics = proto.get("pictures") or {}
        fences = proto.get("fence_pictures") if etype.startswith("elevated-") else None
        if isinstance(pics, dict):
            for dname, dval in RAIL_DIRS:
                dspec = pics.get(dname)
                if isinstance(dspec, dict):
                    base_draws = []
                    for layer_key in ("stone_path_background", "stone_path", "ties"):
                        if dspec.get(layer_key):
                            base_draws.extend(_collect_layer_draws(dspec[layer_key], loader))
                    top_draws = []
                    for layer_key in ("backplates", "metals"):
                        if dspec.get(layer_key):
                            top_draws.extend(_collect_layer_draws(dspec[layer_key], loader))
                    if isinstance(fences, dict):
                        for side_k in ("side_A", "side_B"):
                            s_obj = fences.get(side_k)
                            if isinstance(s_obj, dict) and isinstance(s_obj.get("fence"), dict):
                                f_dir = s_obj["fence"].get(dname)
                                if isinstance(f_dir, dict):
                                    top_draws.extend(_collect_layer_draws(f_dir, loader, z_order=1))
                    if base_draws:
                        out[f"d{dval}_base"] = base_draws
                    if top_draws:
                        out[f"d{dval}_top"] = top_draws
            if out:
                return out

    # 23. Rail support (all 16 directions: 8 unique back_equals_front frames d0..d7 + d8..d15 aliases!)
    if etype == "rail-support":
        gs = proto.get("graphics_set") or {}
        st = gs.get("structure")
        if isinstance(st, dict):
            for idx in range(8):
                draws = _collect_layer_draws(st, loader, frame_index=idx)
                if draws:
                    out[f"d{idx}"] = draws
                    if aliases_out is not None:
                        aliases_out[f"d{idx + 8}"] = f"d{idx}"
                    else:
                        out[f"d{idx + 8}"] = draws
            if out:
                return out

    # 24. Resources (ALL richness stage rows x ALL variation columns, plus optional stages_effect glow!)
    if etype == "resource":
        stages = proto.get("stages") or {}
        sheet = stages.get("sheet") if isinstance(stages, dict) else None
        if not isinstance(sheet, dict) and isinstance(stages, dict) and isinstance(stages.get("sheets"), list) and stages["sheets"]:
            sheet = stages["sheets"][0]
        if isinstance(sheet, dict):
            var_cnt = max(1, int(sheet.get("variation_count", 1)))
            frame_cnt = max(1, int(sheet.get("frame_count", 1)))
            effect_stages = proto.get("stages_effect") or {}
            effect_sheet = effect_stages.get("sheet") if isinstance(effect_stages, dict) else None
            if not isinstance(effect_sheet, dict) and isinstance(effect_stages, dict) and isinstance(effect_stages.get("sheets"), list) and effect_stages["sheets"]:
                effect_sheet = effect_stages["sheets"][0]

            for s_idx in range(var_cnt):
                for v_idx in range(frame_cnt):
                    draws = _collect_layer_draws(sheet, loader, frame_index=v_idx, row_index=s_idx)
                    if not draws:
                        continue
                    if isinstance(effect_sheet, dict):
                        eff_draws = _collect_layer_draws(effect_sheet, loader, frame_index=v_idx, row_index=s_idx)
                        if eff_draws:
                            base_d = draws[0]
                            blended = _additive_blend_glow(base_d.image, eff_draws[0].image, strength=0.45)
                            draws = [
                                _LayerDraw(
                                    image=blended,
                                    world_w=base_d.world_w,
                                    world_h=base_d.world_h,
                                    shift_x=base_d.shift_x,
                                    shift_y=base_d.shift_y,
                                    is_shadow=base_d.is_shadow,
                                    native_scale=base_d.native_scale,
                                )
                            ] + draws[1:]
                    out[f"s{s_idx}_v{v_idx}"] = draws
            if out:
                return out

    # 25. Trees & Space Age plants (ALL variations[0..N-1]: trunk + separated shadow + split runtime-tintable leaves!)
    if etype in ("tree", "plant"):
        vars_list = proto.get("variations")
        if isinstance(vars_list, list) and vars_list:
            has_colors = isinstance(proto.get("colors"), list) and len(proto["colors"]) > 0
            for v_idx, var in enumerate(vars_list):
                if not isinstance(var, dict):
                    continue
                draws: list[_LayerDraw] = []
                if var.get("shadow"):
                    draws.extend(_collect_layer_draws(var["shadow"], loader, force_shadow=True))
                if var.get("trunk"):
                    draws.extend(_collect_layer_draws(var["trunk"], loader))
                leaves_spec = var.get("leaves")
                if isinstance(leaves_spec, dict):
                    if has_colors and masks_out is not None:
                        fc = max(1, min(3, int(leaves_spec.get("frame_count", 1))))
                        for s_idx in range(fc):
                            ldraws = _collect_layer_draws(leaves_spec, loader, frame_index=s_idx, skip_shadows=True)
                            if ldraws:
                                mkey = f"v{v_idx}" if s_idx == 0 else f"v{v_idx}_s{s_idx}"
                                masks_out[mkey] = ldraws
                    else:
                        draws.extend(_collect_layer_draws(leaves_spec, loader, frame_index=0, skip_shadows=True))
                if draws:
                    out[f"v{v_idx}"] = draws
            if "v0" in out:
                if aliases_out is not None:
                    aliases_out["default"] = "v0"
                else:
                    out["default"] = out["v0"]
            if out:
                return out
        pics_list = proto.get("pictures")
        if isinstance(pics_list, list) and pics_list:
            for v_idx, pspec in enumerate(pics_list[:20]):
                draws = _collect_layer_draws(pspec, loader)
                if draws:
                    out[f"v{v_idx}"] = draws
            if "v0" in out:
                if aliases_out is not None:
                    aliases_out["default"] = "v0"
                else:
                    out["default"] = out["v0"]
            if out:
                return out

    # 25b. Multi-variation rocks, corpses/stumps, rail remnants, and fish (indexed by live `ex.gv`)
    if etype in ("simple-entity", "corpse", "rail-remnants", "fish"):
        for key in ("pictures", "animation", "picture", "sprite"):
            val = proto.get(key)
            if isinstance(val, list) and val:
                for v_idx, pspec in enumerate(val[:20]):
                    draws = _collect_layer_draws(pspec, loader)
                    if draws:
                        out[f"v{v_idx}"] = draws
                if "v0" in out:
                    if aliases_out is not None:
                        aliases_out["default"] = "v0"
                    else:
                        out["default"] = out["v0"]
                if out:
                    return out
            elif isinstance(val, dict):
                add_4way(val)
                if out:
                    return out

    # 25c. Cliffs (all 20 named cliff orientations from proto.orientations: pictures_lower + pictures)
    if etype == "cliff":
        orients = proto.get("orientations")
        if isinstance(orients, dict):
            first_key: str | None = None
            for oname, ospec in orients.items():
                if not isinstance(ospec, dict):
                    continue
                draws = []
                for pfield, z_o in (("pictures_lower", -1), ("pictures", 0)):
                    p_val = ospec.get(pfield)
                    if isinstance(p_val, list) and p_val:
                        draws.extend(_collect_layer_draws(p_val[0], loader, z_order=z_o))
                    elif isinstance(p_val, dict):
                        draws.extend(_collect_layer_draws(p_val, loader, z_order=z_o))
                if draws:
                    okey = f"o_{oname}"
                    out[okey] = draws
                    if first_key is None:
                        first_key = okey
            if first_key:
                if aliases_out is not None:
                    aliases_out["default"] = first_key
                else:
                    out["default"] = out[first_key]
            if out:
                return out

    # 26. Generic fallbacks
    for key in ("picture", "sprite", "animation", "pictures", "sprites"):
        val = proto.get(key)
        if val is None:
            continue
        if isinstance(val, list) and val:
            draws = _collect_layer_draws(val[0], loader)
            if draws:
                out["default"] = draws
                return out
        elif isinstance(val, dict):
            add_4way(val)
            if out:
                return out

    return out


# Canonical Factorio tile transition shapes: (short_key, prototype_key, num_dirs, max_variations)
TILE_TRANSITION_SHAPES: tuple[tuple[str, str, int, int], ...] = (
    ("ic", "inner_corner", 4, 4),
    ("oc", "outer_corner", 4, 4),
    ("s", "side", 4, 4),
    ("ds", "double_side", 2, 2),
    ("u", "u_transition", 4, 2),
    ("o", "o_transition", 1, 2),
)

TILE_TRANSITION_PAD = 2  # Transparent gutter around each 64x64 cell inside a strip (zero bilinear bleed!)


def _apply_water_effect_tint(
    img: Image.Image,
    effect_color: Any,
    blend: float = 0.30,
    *,
    add_ripples: bool = True,
) -> Image.Image:
    """Blend Factorio's `effect_color` water shader tint + subtle seamless periodic wave ripples."""
    er, eg, eb, _ = normalize_color(effect_color)
    rgba = img.convert("RGBA")
    r, g, b, a = rgba.split()
    inv = 1.0 - blend
    er255, eg255, eb255 = er * 255.0 * blend, eg * 255.0 * blend, eb * 255.0 * blend
    r = r.point(lambda v: max(0, min(255, int(round(v * inv + er255)))))
    g = g.point(lambda v: max(0, min(255, int(round(v * inv + eg255)))))
    b = b.point(lambda v: max(0, min(255, int(round(v * inv + eb255)))))
    tinted = Image.merge("RGBA", (r, g, b, a))
    if not add_ripples:
        return tinted
    w, h = tinted.size
    if w < 64 or h < 64:
        return tinted
    # Synthesize subtle seamless multi-harmonic daylight ocean ripples (period divides w and h exactly!)
    px = tinted.load()
    two_pi = 2.0 * math.pi
    inv_w = two_pi / float(w)
    inv_h = two_pi / float(h)
    sin_x1 = [math.sin(x * inv_w * 3.0) for x in range(w)]
    cos_x2 = [math.cos(x * inv_w * 5.0 + 0.7) for x in range(w)]
    sin_x3 = [math.sin(x * inv_w * 8.0 + 1.9) for x in range(w)]
    for y in range(h):
        ay1 = y * inv_h * 9.0
        ay2 = y * inv_h * 15.0
        ay3 = y * inv_h * 21.0
        cy1 = math.cos(ay1)
        sy1 = math.sin(ay1)
        sy2 = math.sin(ay2 + 1.1)
        cy3 = math.cos(ay3 + 0.4)
        for x in range(w):
            # Horizontal-biased organic wavelets (wider along X than Y, matching Factorio's 45° projection!)
            w1 = sy1 * sin_x1[x] + cy1 * cos_x2[x]
            w2 = sy2 * (0.6 * cos_x2[x] + 0.4 * sin_x3[x])
            w3 = cy3 * sin_x3[x]
            wave = w1 * 0.48 + w2 * 0.34 + w3 * 0.18
            # Gentle specular highlight on sharp crests, soft darkening in troughs
            spec = max(0.0, wave - 0.55) * 14.0
            delta = wave * 5.2 + spec
            rr, gg, bb, aa = px[x, y]
            px[x, y] = (
                max(0, min(255, int(rr + delta * 0.75 + spec * 0.5))),
                max(0, min(255, int(gg + delta * 1.05 + spec * 0.6))),
                max(0, min(255, int(bb + delta * 1.15 + spec * 0.65))),
                aa,
            )
    return tinted


def _extract_tile_swatches(proto: dict[str, Any], loader: ModAssetLoader) -> tuple[list[Image.Image], int] | None:
    """Extract seamless multi-tile swatch variations (`([img0, ...], tiles_per_side)`) at 64 px/tile.

    - `material_background`: extracts full seamless 8x8 (512x512) block when available (concrete, landfill, asphalt).
    - `variants.main`: extracts up to 6 size=4 (256x256) variations (or up to 8 size=2/1) to prevent tiling repetition.
    - Applies prototype `tint` (e.g. 12 colored refined concretes) and Factorio `effect_color` + static ripples on water.
    """
    variants = proto.get("variants") or {}
    if not isinstance(variants, dict):
        return None

    is_water_effect = proto.get("effect") == "water" and proto.get("effect_color") is not None
    water_blend = 0.50 if proto.get("transition_merges_with_tile") else 0.30
    tile_tint = proto.get("tint")

    def _finish_tile(im: Image.Image) -> Image.Image:
        if tile_tint is not None:
            im = _apply_tint(im, tile_tint)
        if is_water_effect:
            im = _apply_water_effect_tint(im, proto["effect_color"], blend=water_blend)
        return im

    # 1. material_background (concrete, asphalt, landfill, coal-tile: seamless 8x8 sheet)
    mb = variants.get("material_background")
    if isinstance(mb, dict) and mb.get("picture"):
        sheet = loader.load_image(mb["picture"])
        if sheet is not None:
            scale = float(mb.get("scale", 1.0))
            px_per_tile = max(16, int(round(32.0 / max(0.25, scale))))
            if sheet.width >= px_per_tile * 8 and sheet.height >= px_per_tile * 8:
                tiles_side = 8
            elif sheet.width >= px_per_tile * 4 and sheet.height >= px_per_tile * 4:
                tiles_side = 4
            elif sheet.width >= px_per_tile * 2 and sheet.height >= px_per_tile * 2:
                tiles_side = 2
            else:
                tiles_side = 1
            crop_px = min(px_per_tile * tiles_side, sheet.width, sheet.height)
            crop = sheet.crop((0, 0, crop_px, crop_px))
            target_px = tiles_side * 64
            if crop.size != (target_px, target_px):
                crop = crop.resize((target_px, target_px), Image.Resampling.LANCZOS)
            return [_finish_tile(crop)], tiles_side

    # 2. variants.main: prefer size=4 -> size=2 -> size=1, extracting rich variations to break tiling grid!
    main = variants.get("main")
    if isinstance(main, list) and main:
        by_size: dict[int, dict[str, Any]] = {}
        for entry in main:
            if isinstance(entry, dict) and entry.get("picture"):
                sz = int(entry.get("size", 1))
                by_size.setdefault(sz, entry)
        chosen = by_size.get(4) or by_size.get(2) or by_size.get(1) or next(iter(by_size.values()), None)
        if chosen is not None:
            sheet = loader.load_image(chosen["picture"])
            if sheet is not None:
                scale = float(chosen.get("scale", 1.0))
                sz_tiles = max(1, min(4, int(chosen.get("size", 1))))
                px_per_tile = max(16, int(round(32.0 / max(0.25, scale))))
                y_off = int(chosen.get("y", 0))
                need_px = px_per_tile * sz_tiles
                target_px = sz_tiles * 64
                if y_off + need_px <= sheet.height and need_px <= sheet.width:
                    max_vars = 1 if is_water_effect else (6 if sz_tiles >= 4 else 8)
                    avail_cols = max(1, sheet.width // need_px)
                    count_cap = max(1, int(chosen.get("count", avail_cols)))
                    n_vars = min(max_vars, avail_cols, count_cap)
                    swatches: list[Image.Image] = []
                    for col in range(n_vars):
                        x0 = col * need_px
                        crop = sheet.crop((x0, y_off, x0 + need_px, y_off + need_px))
                        if crop.size != (target_px, target_px):
                            crop = crop.resize((target_px, target_px), Image.Resampling.LANCZOS)
                        swatches.append(_finish_tile(crop))
                    if swatches:
                        return swatches, sz_tiles
                # Fallback crop
                crop_px = min(px_per_tile, sheet.width, max(1, sheet.height - y_off))
                if crop_px >= 16:
                    crop = sheet.crop((0, y_off, crop_px, y_off + crop_px)).resize((64, 64), Image.Resampling.LANCZOS)
                    return [_finish_tile(crop)], 1

    return None


def _extract_tile_swatch(proto: dict[str, Any], loader: ModAssetLoader) -> tuple[Image.Image, int] | None:
    """Backwards-compatible single-swatch wrapper around `_extract_tile_swatches`."""
    res = _extract_tile_swatches(proto, loader)
    if res is None:
        return None
    return res[0][0], res[1]


def _mask_to_alpha_rgba(crop: Image.Image) -> Image.Image:
    """Convert a Factorio grayscale/RGBA transition mask (white=higher tile, black=lower tile) to alpha-only RGBA."""
    r, _g, _b, a = crop.convert("RGBA").split()
    alpha = ImageChops.multiply(r, a)
    white = Image.new("L", crop.size, 255)
    return Image.merge("RGBA", (white, white, white, alpha))


def _build_padded_strip(
    cells_by_dir: list[list[Image.Image]],
    cell_w: int,
    cell_h: int,
    *,
    tile_height: int = 1,
    pad: int = TILE_TRANSITION_PAD,
) -> tuple[Image.Image, dict[str, Any]]:
    """Pack `[num_dirs][num_vars]` images into a padded RGBA strip to eliminate cross-cell bilinear bleed."""
    num_dirs = len(cells_by_dir)
    num_vars = len(cells_by_dir[0]) if num_dirs else 0
    step_x = cell_w + 2 * pad
    step_y = cell_h + 2 * pad
    strip = Image.new("RGBA", (num_vars * step_x, num_dirs * step_y), (0, 0, 0, 0))
    for d_idx, row_imgs in enumerate(cells_by_dir):
        for v_idx, im in enumerate(row_imgs):
            if im.size != (cell_w, cell_h):
                im = im.resize((cell_w, cell_h), Image.Resampling.LANCZOS)
            strip.paste(im, (v_idx * step_x + pad, d_idx * step_y + pad))
    meta = {
        "cw": cell_w,
        "ch": cell_h,
        "sx": step_x,
        "sy": step_y,
        "pad": pad,
        "v": num_vars,
        "d": num_dirs,
        "th": tile_height,
    }
    return strip, meta


def _crop_transition_strip(
    sheet: Image.Image,
    *,
    x0: int,
    y0: int,
    px_w: int,
    px_h: int,
    num_dirs: int,
    num_vars: int,
    tile_height: int,
    is_mask: bool,
) -> tuple[Image.Image, dict[str, Any]] | None:
    if num_dirs <= 0 or num_vars <= 0 or px_w < 8 or px_h < 8:
        return None
    if x0 < 0 or y0 < 0 or x0 + px_w > sheet.width or y0 + px_h > sheet.height:
        return None
    max_cols_fit = max(1, (sheet.width - x0) // px_w)
    max_rows_fit = max(1, (sheet.height - y0) // px_h)
    v_use = min(num_vars, max_cols_fit)
    d_use = min(num_dirs, max_rows_fit)
    if v_use <= 0 or d_use <= 0:
        return None
    target_w = 64
    target_h = 64 * tile_height
    cells: list[list[Image.Image]] = []
    for d_idx in range(d_use):
        row_cells: list[Image.Image] = []
        ry = y0 + d_idx * px_h
        for v_idx in range(v_use):
            rx = x0 + v_idx * px_w
            crop = sheet.crop((rx, ry, rx + px_w, ry + px_h))
            if is_mask:
                crop = _mask_to_alpha_rgba(crop)
            row_cells.append(crop)
        cells.append(row_cells)
    return _build_padded_strip(cells, target_w, target_h, tile_height=tile_height)


def _extract_split_transition_set(
    sub_layout: dict[str, Any],
    loader: ModAssetLoader,
    *,
    is_mask: bool,
) -> dict[str, tuple[Image.Image, dict[str, Any]]]:
    """Extract split-file transition strips (`mask_layout` / `overlay_layout` on concrete, stone-path, py-asphalt)."""
    out: dict[str, tuple[Image.Image, dict[str, Any]]] = {}
    for short_k, full_k, num_dirs, max_v in TILE_TRANSITION_SHAPES:
        spec = sub_layout.get(full_k)
        if not isinstance(spec, dict) or not spec.get("spritesheet"):
            continue
        sheet = loader.load_image(spec["spritesheet"])
        if sheet is None:
            continue
        scale = float(spec.get("scale", 1.0))
        px = max(16, int(round(32.0 / max(0.25, scale))))
        th = 1 if (is_mask or short_k == "o") else int(spec.get("tile_height", 1))
        cnt = max(0, int(spec.get("count", 1)))
        if cnt <= 0:
            continue
        x0 = int(spec.get("x", 0))
        y0 = int(spec.get("y", 0))
        strip = _crop_transition_strip(
            sheet,
            x0=x0,
            y0=y0,
            px_w=px,
            px_h=px * th,
            num_dirs=num_dirs,
            num_vars=min(cnt, max_v),
            tile_height=th,
            is_mask=is_mask,
        )
        if strip is not None:
            out[short_k] = strip
    return out


def _extract_combined_transition_layer(
    sheet: Image.Image,
    layout: dict[str, Any],
    layer_name: str,
    *,
    is_mask: bool,
) -> dict[str, tuple[Image.Image, dict[str, Any]]]:
    """Extract a single layer (`mask`, `overlay`, or `background`) from a combined Factorio transition spritesheet."""
    out: dict[str, tuple[Image.Image, dict[str, Any]]] = {}
    sub_off = layout.get(layer_name)
    base_x = int(sub_off.get("x_offset", 0)) if isinstance(sub_off, dict) else 0
    base_y = int(sub_off.get("y_offset", 0)) if isinstance(sub_off, dict) else 0
    default_scale = float(layout.get("scale", 1.0))
    default_cnt = int(layout.get("count", 0))
    default_th = int(layout.get("tile_height", 1))

    for short_k, full_k, num_dirs, max_v in TILE_TRANSITION_SHAPES:
        cnt = int(layout.get(f"{full_k}_count", default_cnt))
        if cnt <= 0:
            continue
        ll = int(layout.get(f"{full_k}_line_length", cnt))
        if ll <= 0:
            ll = cnt
        v_use = min(cnt, max_v, ll)
        scale = float(layout.get(f"{full_k}_scale", default_scale))
        px = max(16, int(round(32.0 / max(0.25, scale))))
        th = 1 if (is_mask or short_k == "o") else int(layout.get(f"{full_k}_tile_height", default_th))
        x0 = base_x + int(layout.get(f"{full_k}_x", 0))
        y0 = base_y + int(layout.get(f"{full_k}_y", 0))
        strip = _crop_transition_strip(
            sheet,
            x0=x0,
            y0=y0,
            px_w=px,
            px_h=px * th,
            num_dirs=num_dirs,
            num_vars=v_use,
            tile_height=th,
            is_mask=is_mask,
        )
        if strip is not None:
            out[short_k] = strip
    return out


def _extract_all_tile_transitions(
    placed_tiles: set[str],
    tile_protos: dict[str, Any],
    loader: ModAssetLoader,
) -> tuple[
    list[tuple[str, Image.Image, dict[str, Any]]],
    dict[str, dict[str, str]],
    dict[str, str],
]:
    """Deduplicate and extract ground masks, ground overlays, and water shoreline transitions for all placed tiles.

    Returns `(atlas_items, tile_gt_refs, tile_wt_refs)`:
      - `atlas_items`: packed under keys `tmask:<id>:<shape>`, `tov:<id>:<shape>`, `wt:<id>:<layer>:<shape>`
      - `tile_gt_refs`: `{tile_name: {"m": mask_id, "o": overlay_id}}`
      - `tile_wt_refs`: `{tile_name: wt_id}`
    """
    atlas_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    mask_sig_to_id: dict[str, str] = {}
    ov_sig_to_id: dict[str, str] = {}
    bg_sig_to_id: dict[str, str] = {}
    wt_sig_to_id: dict[str, str] = {}
    tile_gt_refs: dict[str, dict[str, str]] = {}
    tile_wt_refs: dict[str, str] = {}

    for tname in sorted(placed_tiles):
        tp = tile_protos.get(tname)
        if not isinstance(tp, dict):
            continue
        variants = tp.get("variants") or {}
        if not isinstance(variants, dict):
            continue

        # 1. Ground-to-ground transition (`variants.transition`)
        vt = variants.get("transition")
        if isinstance(vt, dict) and not variants.get("empty_transitions"):
            gt_ref: dict[str, str] = {}

            # 1a. Ground mask (split `mask_layout` OR combined `spritesheet` + `layout`)
            mask_spec = vt.get("mask_layout")
            if isinstance(mask_spec, dict) and vt.get("mask_enabled", True):
                sig = json.dumps({"split": mask_spec}, sort_keys=True, separators=(",", ":"))
                mid = mask_sig_to_id.get(sig)
                if mid is None:
                    strips = _extract_split_transition_set(mask_spec, loader, is_mask=True)
                    if strips:
                        mid = f"m{len(mask_sig_to_id)}"
                        mask_sig_to_id[sig] = mid
                        for sk, (im, meta) in strips.items():
                            atlas_items.append((f"tmask:{mid}:{sk}", im, meta))
                if mid is not None:
                    gt_ref["m"] = mid
            elif vt.get("spritesheet") and isinstance(vt.get("layout"), dict) and vt.get("mask_enabled", True):
                layout = vt["layout"]
                if "mask" in layout:
                    sig = json.dumps(
                        {"sheet": vt["spritesheet"], "layout": layout},
                        sort_keys=True,
                        separators=(",", ":"),
                    )
                    mid = mask_sig_to_id.get(sig)
                    if mid is None:
                        sheet = loader.load_image(vt["spritesheet"])
                        if sheet is not None:
                            strips = _extract_combined_transition_layer(sheet, layout, "mask", is_mask=True)
                            if strips:
                                mid = f"m{len(mask_sig_to_id)}"
                                mask_sig_to_id[sig] = mid
                                for sk, (im, meta) in strips.items():
                                    atlas_items.append((f"tmask:{mid}:{sk}", im, meta))
                    if mid is not None:
                        gt_ref["m"] = mid

            # 1b. Ground overlay (split `overlay_layout` OR combined `overlay` in `layout`)
            ov_spec = vt.get("overlay_layout")
            if isinstance(ov_spec, dict) and vt.get("overlay_enabled", True):
                sig = json.dumps({"split_ov": ov_spec}, sort_keys=True, separators=(",", ":"))
                oid = ov_sig_to_id.get(sig)
                if oid is None:
                    strips = _extract_split_transition_set(ov_spec, loader, is_mask=False)
                    if strips:
                        oid = f"o{len(ov_sig_to_id)}"
                        ov_sig_to_id[sig] = oid
                        for sk, (im, meta) in strips.items():
                            atlas_items.append((f"tov:{oid}:{sk}", im, meta))
                if oid is not None:
                    gt_ref["o"] = oid
            elif vt.get("spritesheet") and isinstance(vt.get("layout"), dict) and vt.get("overlay_enabled", True):
                layout = vt["layout"]
                if "overlay" in layout:
                    sig = json.dumps(
                        {"sheet_ov": vt["spritesheet"], "layout": layout},
                        sort_keys=True,
                        separators=(",", ":"),
                    )
                    oid = ov_sig_to_id.get(sig)
                    if oid is None:
                        sheet = loader.load_image(vt["spritesheet"])
                        if sheet is not None:
                            strips = _extract_combined_transition_layer(sheet, layout, "overlay", is_mask=False)
                            if strips:
                                oid = f"o{len(ov_sig_to_id)}"
                                ov_sig_to_id[sig] = oid
                                for sk, (im, meta) in strips.items():
                                    atlas_items.append((f"tov:{oid}:{sk}", im, meta))
                    if oid is not None:
                        gt_ref["o"] = oid

            # 1c. Ground background curb under-shadow (`background_layout` OR combined `background` in `layout`)
            bg_spec = vt.get("background_layout")
            if isinstance(bg_spec, dict) and vt.get("background_enabled", True):
                sig = json.dumps({"split_bg": bg_spec}, sort_keys=True, separators=(",", ":"))
                bid = bg_sig_to_id.get(sig)
                if bid is None:
                    strips = _extract_split_transition_set(bg_spec, loader, is_mask=False)
                    if strips:
                        bid = f"b{len(bg_sig_to_id)}"
                        bg_sig_to_id[sig] = bid
                        for sk, (im, meta) in strips.items():
                            atlas_items.append((f"tbg:{bid}:{sk}", im, meta))
                if bid is not None:
                    gt_ref["b"] = bid
            elif vt.get("spritesheet") and isinstance(vt.get("layout"), dict) and vt.get("background_enabled", True):
                layout = vt["layout"]
                if "background" in layout:
                    sig = json.dumps(
                        {"sheet_bg": vt["spritesheet"], "layout": layout},
                        sort_keys=True,
                        separators=(",", ":"),
                    )
                    bid = bg_sig_to_id.get(sig)
                    if bid is None:
                        sheet = loader.load_image(vt["spritesheet"])
                        if sheet is not None:
                            strips = _extract_combined_transition_layer(sheet, layout, "background", is_mask=False)
                            if strips:
                                bid = f"b{len(bg_sig_to_id)}"
                                bg_sig_to_id[sig] = bid
                                for sk, (im, meta) in strips.items():
                                    atlas_items.append((f"tbg:{bid}:{sk}", im, meta))
                    if bid is not None:
                        gt_ref["b"] = bid

            if gt_ref:
                tile_gt_refs[tname] = gt_ref

        # 2. Land-to-water / liquid / space-void shoreline transition (`transitions[]`)
        liquid_void_names = {
            "water", "deepwater", "water-green", "deepwater-green", "water-mud", "water-shallow",
            "lava", "lava-hot", "oil-ocean-shallow", "oil-ocean-deep",
            "ammoniacal-ocean", "ammoniacal-ocean-2", "empty-space", "out-of-map",
        }
        for tr in tp.get("transitions") or []:
            if not isinstance(tr, dict):
                continue
            to_tiles = tr.get("to_tiles") or []
            if not isinstance(to_tiles, list) or not any(
                (wt in liquid_void_names) or (str((tile_protos.get(wt) or {}).get("layer_group") or "") in ("water", "zero"))
                for wt in to_tiles
            ):
                continue
            spritesheet = tr.get("spritesheet")
            layout = tr.get("layout")
            if not spritesheet or not isinstance(layout, dict):
                continue
            sig_obj = {
                "sheet": spritesheet,
                "layout": layout,
                "bg_en": bool(tr.get("background_enabled", True)),
                "ov_en": bool(tr.get("overlay_enabled", True)),
                "mk_en": bool(tr.get("mask_enabled", True)),
            }
            sig = json.dumps(sig_obj, sort_keys=True, separators=(",", ":"))
            wid = wt_sig_to_id.get(sig)
            if wid is None:
                sheet = loader.load_image(spritesheet)
                if sheet is not None:
                    found_any = False
                    cand_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
                    wid_tmp = f"w{len(wt_sig_to_id)}"
                    if sig_obj["mk_en"] and "mask" in layout:
                        m_strips = _extract_combined_transition_layer(sheet, layout, "mask", is_mask=True)
                        for sk, (im, meta) in m_strips.items():
                            cand_items.append((f"wt:{wid_tmp}:m:{sk}", im, meta))
                            found_any = True
                    if sig_obj["ov_en"] and "overlay" in layout:
                        o_strips = _extract_combined_transition_layer(sheet, layout, "overlay", is_mask=False)
                        for sk, (im, meta) in o_strips.items():
                            cand_items.append((f"wt:{wid_tmp}:o:{sk}", im, meta))
                            found_any = True
                    if sig_obj["bg_en"] and "background" in layout:
                        b_strips = _extract_combined_transition_layer(sheet, layout, "background", is_mask=False)
                        for sk, (im, meta) in b_strips.items():
                            cand_items.append((f"wt:{wid_tmp}:b:{sk}", im, meta))
                            found_any = True
                    if found_any:
                        wid = wid_tmp
                        wt_sig_to_id[sig] = wid
                        atlas_items.extend(cand_items)
            if wid is not None:
                tile_wt_refs[tname] = wid
            break

    # Fallback shoreline transitions for modded tiles (e.g. py-asphalt, py-coal-tile) lacking explicit water transitions
    art_fallback_wt = tile_wt_refs.get("concrete") or tile_wt_refs.get("stone-path") or tile_wt_refs.get("landfill")
    nat_fallback_wt = tile_wt_refs.get("landfill") or tile_wt_refs.get("grass-1") or tile_wt_refs.get("dirt-1") or art_fallback_wt
    for tname in sorted(placed_tiles):
        if tname in tile_wt_refs:
            continue
        tp = tile_protos.get(tname)
        if not isinstance(tp, dict):
            continue
        lg = str(tp.get("layer_group") or "ground-natural")
        if lg in ("water", "zero", "top"):
            continue
        fb_wt = art_fallback_wt if lg == "ground-artificial" else nat_fallback_wt
        if fb_wt:
            tile_wt_refs[tname] = fb_wt

    return atlas_items, tile_gt_refs, tile_wt_refs


def _extract_all_fluid_box_sprites(
    all_entities_to_bake: dict[str, str],
    ghost_ents: dict[str, str],
    data_raw: dict[str, Any],
    loader: ModAssetLoader,
) -> tuple[
    list[tuple[str, Image.Image, dict[str, Any]]],
    dict[str, dict[str, str]],
    dict[str, dict[str, str]],
    dict[str, dict[str, str]],
    dict[str, dict[str, str]],
    dict[str, list[dict[str, str]]],
]:
    """Deduplicate and composite 4-way `pipe_picture`, `mirrored_pipe_picture`, and `pipe_covers` sets.

    Returns `(atlas_items, pipe_pictures, ghost_pipe_pictures, pipe_picture_shadows, pipe_covers, ghost_pipe_covers, pipe_cover_shadows, entity_fb_sprites)`.
    """
    atlas_items: list[tuple[str, Image.Image, dict[str, Any]]] = []

    pp_sig_to_id: dict[str, str] = {}
    pp_draws_by_id: dict[str, dict[str, list[_LayerDraw]]] = {}
    pp_vmaps: dict[str, dict[str, str]] = {}
    pp_shadow_vmaps: dict[str, dict[str, str]] = {}
    ghost_pp_needed: set[str] = set()

    pc_sig_to_id: dict[str, str] = {}
    pc_draws_by_id: dict[str, dict[str, list[_LayerDraw]]] = {}
    pc_vmaps: dict[str, dict[str, str]] = {}
    pc_shadow_vmaps: dict[str, dict[str, str]] = {}
    ghost_pc_needed: set[str] = set()

    entity_fb_sprites: dict[str, list[dict[str, str]]] = {}

    def _register_4way(
        spec: Any,
        prefix: str,
        sig_to_id: dict[str, str],
        draws_by_id: dict[str, dict[str, list[_LayerDraw]]],
        vmaps: dict[str, dict[str, str]],
        shadow_vmaps: dict[str, dict[str, str]],
        ghost_needed: set[str],
        want_ghost: bool,
    ) -> str | None:
        if not isinstance(spec, dict):
            return None
        sig = json.dumps(spec, sort_keys=True, separators=(",", ":"))
        sid = sig_to_id.get(sig)
        if sid is None:
            dir_draws: dict[str, list[_LayerDraw]] = {}
            dir_comps: dict[str, tuple[Image.Image, float, float, float, float]] = {}
            dir_scomps: dict[str, tuple[Image.Image, float, float, float, float]] = {}
            if _is_4way(spec):
                for dname, dval in CARDINAL_DIRS:
                    dspec = spec.get(dname)
                    if isinstance(dspec, dict):
                        draws = _collect_layer_draws(dspec, loader)
                        if draws:
                            bdraws = [d for d in draws if not d.is_shadow]
                            sdraws = [d for d in draws if d.is_shadow]
                            comp = _composite_draws(bdraws, target_hd_ppt=TARGET_HD_PPT) if bdraws else None
                            scomp = _composite_draws(sdraws, target_hd_ppt=STD_PPT) if sdraws else None
                            if comp is not None:
                                dir_draws[f"d{dval}"] = bdraws
                                dir_comps[f"d{dval}"] = comp
                            if scomp is not None:
                                dir_scomps[f"d{dval}"] = scomp
            else:
                draws = _collect_layer_draws(spec, loader)
                if draws:
                    bdraws = [d for d in draws if not d.is_shadow]
                    sdraws = [d for d in draws if d.is_shadow]
                    comp = _composite_draws(bdraws, target_hd_ppt=TARGET_HD_PPT) if bdraws else None
                    scomp = _composite_draws(sdraws, target_hd_ppt=STD_PPT) if sdraws else None
                    for _, dval in CARDINAL_DIRS:
                        if comp is not None:
                            dir_draws[f"d{dval}"] = bdraws
                            dir_comps[f"d{dval}"] = comp
                        if scomp is not None:
                            dir_scomps[f"d{dval}"] = scomp
            if not dir_comps and not dir_scomps:
                sig_to_id[sig] = ""
                return None
            sid = f"{prefix}{len(vmaps)}"
            sig_to_id[sig] = sid
            real_vmap: dict[str, str] = {}
            real_smap: dict[str, str] = {}
            real_draws: dict[str, list[_LayerDraw]] = {}
            for dkey, comp in dir_comps.items():
                skey = f"{prefix}:{sid}@{dkey}"
                img, wx, wy, ww, wh = comp
                atlas_items.append((skey, img, {"wx": wx, "wy": wy, "ww": ww, "wh": wh}))
                real_vmap[dkey] = skey
                real_draws[dkey] = dir_draws[dkey]
            for dkey, scomp in dir_scomps.items():
                sskey = f"shadow:{prefix}:{sid}@{dkey}"
                simg, swx, swy, sww, swh = scomp
                atlas_items.append((sskey, simg, {"wx": swx, "wy": swy, "ww": sww, "wh": swh}))
                real_smap[dkey] = sskey
            vmaps[sid] = real_vmap
            if real_smap:
                shadow_vmaps[sid] = real_smap
            draws_by_id[sid] = real_draws
        elif sid == "":
            return None

        if want_ghost:
            ghost_needed.add(sid)
        return sid

    for ename, etype in sorted(all_entities_to_bake.items()):
        if etype in PROCEDURAL_ONLY_TYPES:
            continue
        cat = data_raw.get(etype)
        proto = cat.get(ename) if isinstance(cat, dict) else None
        if not isinstance(proto, dict):
            for cval in data_raw.values():
                if isinstance(cval, dict) and ename in cval and isinstance(cval[ename], dict):
                    proto = cval[ename]
                    break
        if not isinstance(proto, dict):
            continue

        boxes = collect_entity_fluid_boxes(proto)
        if not boxes:
            continue
        want_ghost = ename in ghost_ents
        fb_entries: list[dict[str, str]] = []
        any_entry = False
        for fb in boxes:
            rec: dict[str, str] = {}
            pp_id = _register_4way(
                fb.get("pipe_picture"), "pp", pp_sig_to_id, pp_draws_by_id, pp_vmaps, pp_shadow_vmaps, ghost_pp_needed, want_ghost
            )
            if pp_id:
                rec["pp"] = pp_id
            mpp_id = _register_4way(
                fb.get("mirrored_pipe_picture"), "pp", pp_sig_to_id, pp_draws_by_id, pp_vmaps, pp_shadow_vmaps, ghost_pp_needed, want_ghost
            )
            if mpp_id:
                rec["mpp"] = mpp_id
            # Plain pipes use 16-way built-in end caps rather than external pipe_covers
            if etype not in ("pipe", "infinity-pipe"):
                pc_id = _register_4way(
                    fb.get("pipe_covers"), "pc", pc_sig_to_id, pc_draws_by_id, pc_vmaps, pc_shadow_vmaps, ghost_pc_needed, want_ghost
                )
                if pc_id:
                    rec["pc"] = pc_id
            if rec:
                any_entry = True
            fb_entries.append(rec)
        if any_entry:
            entity_fb_sprites[ename] = fb_entries

    ghost_pp_vmaps: dict[str, dict[str, str]] = {}
    for sid in sorted(ghost_pp_needed):
        gvmap: dict[str, str] = {}
        for dkey, draws in pp_draws_by_id.get(sid, {}).items():
            gcomp = _composite_draws(draws, target_hd_ppt=TARGET_HD_PPT)
            if gcomp is not None:
                gimg, gwx, gwy, gww, gwh = gcomp
                gskey = f"ghost:pp:{sid}@{dkey}"
                atlas_items.append((gskey, _apply_ghost_effect(gimg), {"wx": gwx, "wy": gwy, "ww": gww, "wh": gwh}))
                gvmap[dkey] = gskey
        if gvmap:
            ghost_pp_vmaps[sid] = gvmap

    ghost_pc_vmaps: dict[str, dict[str, str]] = {}
    for sid in sorted(ghost_pc_needed):
        gvmap = {}
        for dkey, draws in pc_draws_by_id.get(sid, {}).items():
            gcomp = _composite_draws(draws, target_hd_ppt=TARGET_HD_PPT)
            if gcomp is not None:
                gimg, gwx, gwy, gww, gwh = gcomp
                gskey = f"ghost:pc:{sid}@{dkey}"
                atlas_items.append((gskey, _apply_ghost_effect(gimg), {"wx": gwx, "wy": gwy, "ww": gww, "wh": gwh}))
                gvmap[dkey] = gskey
        if gvmap:
            ghost_pc_vmaps[sid] = gvmap

    return atlas_items, pp_vmaps, ghost_pp_vmaps, pp_shadow_vmaps, pc_vmaps, ghost_pc_vmaps, pc_shadow_vmaps, entity_fb_sprites


@dataclass(frozen=True)
class BakeSummary:
    cache_dir: Path
    cache_hash: str
    entity_pages: int
    entity_sprites: int
    baked_entities: int
    icon_fallback_entities: int
    tile_swatches: int
    icon_atlas_pages: int
    icon_count: int
    total_bytes: int


def _selection_box_dims(proto: dict[str, Any]) -> tuple[float, float]:
    box = proto.get("selection_box") or proto.get("collision_box")
    if isinstance(box, list) and len(box) == 2:
        try:
            x0, y0 = float(box[0][0]), float(box[0][1])
            x1, y1 = float(box[1][0]), float(box[1][1])
            return max(0.5, abs(x1 - x0)), max(0.5, abs(y1 - y0))
        except Exception:
            pass
    return 1.0, 1.0


def bake_atlases(
    data_raw: dict[str, Any],
    active_mods: dict[str, str],
    factorio_dir: Path | str,
    icons_dir: Path | None,
    placed_entities: dict[str, str],
    placed_tiles: set[str],
    referenced_icons: set[tuple[str, str]],
    cache_root: Path | str,
    mods_hash: str,
    *,
    mods_dir: Path | str | None = None,
    ghost_entities: dict[str, str] | None = None,
    placed_decoratives: set[str] | None = None,
    used_rs_angles: dict[str, set[int]] | None = None,
    used_rs_sloped: dict[str, set[int]] | None = None,
    force: bool = False,
    progress: ProgressReporter | None = None,
) -> BakeSummary:
    """Bake 64 px/tile entity sprites (32 px/tile shadows/tree-masks/decos), category-packed atlases, 0.5x LOD pages, and 64px icons."""
    prog = resolve_progress(progress)
    prog.step_start("build.map.atlas", "Bake 64px sprite atlases", parent_id="build.map")
    ghost_ents = dict(ghost_entities) if ghost_entities else {}
    placed_decos = set(placed_decoratives) if placed_decoratives else set()
    rs_angles_sig = (
        [(k, sorted({int(a) % ROLLING_STOCK_ANGLES for a in v} | {0, 16, 32, 48})) for k, v in sorted(used_rs_angles.items())]
        if used_rs_angles is not None
        else None
    )
    rs_sloped_sig = (
        [(k, sorted({int(s) % 16 for s in v})) for k, v in sorted(used_rs_sloped.items())]
        if used_rs_sloped is not None
        else None
    )
    sig_payload = json.dumps(
        {
            "v": 19,  # v19: include util:indication_line for Factorio-accurate inserter pickup bars
            "mods_hash": mods_hash,
            "entities": sorted(placed_entities.items()),
            "ghost_entities": sorted(ghost_ents.items()),
            "tiles": sorted(placed_tiles),
            "decoratives": sorted(placed_decos),
            "used_rs_angles": rs_angles_sig,
            "used_rs_sloped": rs_sloped_sig,
            "icons": sorted(referenced_icons),
        },
        separators=(",", ":"),
    )
    cache_hash = hashlib.sha256(sig_payload.encode("utf-8")).hexdigest()[:12]
    cache_dir = Path(cache_root).resolve() / cache_hash
    manifest_path = cache_dir / "atlas-manifest.json"

    if not force and manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        stats = manifest.get("stats", {})
        total_bytes = sum(p.stat().st_size for p in cache_dir.rglob("*") if p.is_file())
        entity_pages_cnt = len(manifest.get("entity_pages", []))
        prog.step_done(
            "build.map.atlas",
            detail=f"hash {cache_hash}, {entity_pages_cnt} pages",
            status="cached",
        )
        return BakeSummary(
            cache_dir=cache_dir,
            cache_hash=cache_hash,
            entity_pages=entity_pages_cnt,
            entity_sprites=len(manifest.get("sprites", {})),
            baked_entities=int(stats.get("baked_entities", 0)),
            icon_fallback_entities=int(stats.get("icon_fallback_entities", 0)),
            tile_swatches=len(manifest.get("tiles", {})),
            icon_atlas_pages=len(manifest.get("icon_pages", [])),
            icon_count=int(stats.get("icon_count", len(manifest.get("icons", {})))),
            total_bytes=total_bytes,
        )

    cache_dir.mkdir(parents=True, exist_ok=True)
    mod_sources = resolve_mod_sources(active_mods, factorio_dir, mods_dir=mods_dir)

    core_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    shadow_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    tree_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    deco_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    rare_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    _RARE_TYPES = ROLLING_STOCK_TYPES | {
        "car",
        "spider-vehicle",
        "character",
        "construction-robot",
        "logistic-robot",
        "corpse",
        "rail-remnants",
        "fish",
        "cliff",
        "simple-entity",
    }
    entity_variant_map: dict[str, dict[str, str]] = {}
    entity_shadow_map: dict[str, dict[str, str]] = {}
    entity_mask_map: dict[str, dict[str, str]] = {}
    entity_reflection_map: dict[str, dict[str, str]] = {}
    ghost_variant_map: dict[str, dict[str, str]] = {}
    deco_variant_map: dict[str, list[str]] = {}
    baked_entities = 0
    icon_fallback_entities = 0
    tile_items: list[tuple[str, Image.Image, dict[str, Any]]] = []

    all_entities_to_bake: dict[str, str] = dict(placed_entities)
    for gname, gtype in ghost_ents.items():
        all_entities_to_bake.setdefault(gname, gtype)

    sorted_entities = sorted(all_entities_to_bake.items())
    total_entities_to_bake = len(sorted_entities)
    prog.step_start(
        "build.map.atlas.entities",
        "Bake entity & ghost sprites",
        detail=f"0/{total_entities_to_bake} entities",
        parent_id="build.map.atlas",
    )
    with ModAssetLoader(mod_sources) as loader:
        for ent_idx, (ename, etype) in enumerate(sorted_entities, start=1):
            if ent_idx == 1 or ent_idx == total_entities_to_bake or ent_idx % 5 == 0:
                prog.step_update(
                    "build.map.atlas.entities",
                    detail=f"{ent_idx}/{total_entities_to_bake} ({ename})",
                    completed=ent_idx,
                    total=total_entities_to_bake,
                )
            if etype in PROCEDURAL_ONLY_TYPES:
                continue
            cat = data_raw.get(etype)
            proto = cat.get(ename) if isinstance(cat, dict) else None
            if not isinstance(proto, dict):
                for cval in data_raw.values():
                    if isinstance(cval, dict) and ename in cval and isinstance(cval[ename], dict):
                        proto = cval[ename]
                        break
            if not isinstance(proto, dict):
                continue

            is_tree_type = etype in ("tree", "plant")
            body_bucket = tree_items if is_tree_type else (rare_items if etype in _RARE_TYPES else core_items)
            ent_rs_angles = (
                used_rs_angles.get(ename, {0, 16, 32, 48})
                if (used_rs_angles is not None and etype in ROLLING_STOCK_TYPES)
                else None
            )
            ent_rs_sloped = (
                used_rs_sloped.get(ename, set())
                if (used_rs_sloped is not None and etype in ROLLING_STOCK_TYPES)
                else None
            )

            masks_dict: dict[str, list[_LayerDraw]] = {}
            aliases_dict: dict[str, str] = {}
            variants = _extract_entity_variants(
                proto,
                etype,
                loader,
                masks_out=masks_dict,
                aliases_out=aliases_dict,
                allowed_rs_angles=ent_rs_angles,
                allowed_rs_sloped=ent_rs_sloped,
            )
            # Attach prototype `integration_patch` (concrete pads, scorches, rail overlays) generically
            ip_spec = proto.get("integration_patch")
            if variants and isinstance(ip_spec, dict):
                if _is_4way(ip_spec):
                    for dname, dval in CARDINAL_DIRS:
                        ik = f"d{dval}_int"
                        if ik not in variants:
                            ip_draws = _collect_layer_draws(_pick_dir_spec(ip_spec, dname), loader, skip_shadows=True)
                            if ip_draws:
                                variants[ik] = ip_draws
                elif "default_int" not in variants:
                    ip_draws = _collect_layer_draws(ip_spec, loader, skip_shadows=True)
                    if ip_draws:
                        variants["default_int"] = ip_draws

            vmap: dict[str, str] = {}
            smap: dict[str, str] = {}
            gvmap: dict[str, str] = {}
            mmap: dict[str, str] = {}
            want_ghost = ename in ghost_ents
            # When rolling-stock angles are already pruned to exact placed angles, bake ghosts for every baked angle
            ghost_rs_step = (
                1
                if ent_rs_angles is not None
                else (
                    max(1, ROLLING_STOCK_ANGLES // ROLLING_STOCK_GHOST_ANGLES)
                    if etype in ROLLING_STOCK_TYPES
                    else 1
                )
            )
            _AUX_KEYS = ("m5_bg", "m10_bg", "fl_bg", "win_bg", "gas_flow", "fl_flow")
            for vkey, draws in variants.items():
                body_draws = [d for d in draws if not d.is_shadow]
                shadow_draws = [d for d in draws if d.is_shadow]

                comp = _composite_draws(body_draws, target_hd_ppt=TARGET_HD_PPT) if body_draws else None
                if comp is not None:
                    img, wx, wy, ww, wh = comp
                    skey = f"{ename}@{vkey}"
                    body_bucket.append((skey, img, {"wx": wx, "wy": wy, "ww": ww, "wh": wh}))
                    vmap[vkey] = skey
                    if etype == "resource" and vkey.endswith("_v0"):
                        vmap[vkey[:-3]] = skey

                is_aux = vkey in _AUX_KEYS or vkey.endswith("_int") or vkey.startswith("sym_")
                if shadow_draws and not is_aux:
                    scomp = _composite_draws(shadow_draws, target_hd_ppt=STD_PPT)
                    if scomp is not None:
                        simg, swx, swy, sww, swh = scomp
                        sskey = f"shadow:{ename}@{vkey}"
                        shadow_items.append((sskey, simg, {"wx": swx, "wy": swy, "ww": sww, "wh": swh}))
                        smap[vkey] = sskey
                        if etype == "resource" and vkey.endswith("_v0"):
                            smap[vkey[:-3]] = sskey

                skip_ghost = (
                    is_aux
                    or vkey.endswith("_wk")
                    or vkey.endswith("_dock")
                    or vkey in ("door_h", "door_v")
                    or vkey.endswith("_s1")
                    or vkey.endswith("_s2")
                    or vkey.endswith("_s3")
                )
                if want_ghost and comp is not None and not skip_ghost:
                    bake_this_ghost = True
                    if ghost_rs_step > 1 and vkey.startswith("r"):
                        try:
                            if int(vkey[1:]) % ghost_rs_step != 0:
                                bake_this_ghost = False
                        except ValueError:
                            pass
                    if bake_this_ghost:
                        gimg, gwx, gwy, gww, gwh = comp
                        gskey = f"ghost:{ename}@{vkey}"
                        rare_items.append(
                            (gskey, _apply_ghost_effect(gimg), {"wx": gwx, "wy": gwy, "ww": gww, "wh": gwh})
                        )
                        gvmap[vkey] = gskey

            # Alias intermediate rolling-stock ghost angles to the baked 32-angle subset
            if want_ghost and ghost_rs_step > 1 and gvmap:
                for vkey in variants:
                    if vkey not in gvmap and vkey.startswith("r"):
                        try:
                            idx = int(vkey[1:])
                            base_key = f"r{(idx // ghost_rs_step) * ghost_rs_step}"
                            if base_key in gvmap:
                                gvmap[vkey] = gvmap[base_key]
                        except ValueError:
                            pass

            # Pack split runtime-tint masks (tree foliage masks baked at 32 px/tile; non-tree masks stay 64 px/tile)
            mask_ppt = STD_PPT if is_tree_type else TARGET_HD_PPT
            for vkey, mdraws in masks_dict.items():
                mcomp = _composite_draws(mdraws, target_hd_ppt=mask_ppt)
                if mcomp is not None:
                    mimg, mwx, mwy, mww, mwh = mcomp
                    mskey = f"mask:{ename}@{vkey}"
                    mmeta: dict[str, Any] = {"wx": mwx, "wy": mwy, "ww": mww, "wh": mwh}
                    if any(d.tint_as_overlay for d in mdraws):
                        mmeta["ov"] = 1
                    if any(d.blend_additive for d in mdraws):
                        mmeta["add"] = 1
                    body_bucket.append((mskey, mimg, mmeta))
                    mmap[vkey] = mskey

            # Apply symmetry aliases (e.g. back_equals_front=true rolling stock r32..r63 -> r0..r31)
            for alias_k, target_k in aliases_dict.items():
                if target_k in vmap:
                    vmap[alias_k] = vmap[target_k]
                if target_k in smap:
                    smap[alias_k] = smap[target_k]
                if target_k in gvmap:
                    gvmap[alias_k] = gvmap[target_k]
                if target_k in mmap:
                    mmap[alias_k] = mmap[target_k]

            if vmap or smap:
                if vmap:
                    entity_variant_map[ename] = vmap
                if smap:
                    entity_shadow_map[ename] = smap
                baked_entities += 1
                if gvmap:
                    ghost_variant_map[ename] = gvmap
                if mmap:
                    entity_mask_map[ename] = mmap

            # Bake lightweight static `water_reflection` sprites (Factorio stores reflection silhouettes in the red channel!)
            def _shade_water_reflection(im: Image.Image) -> Image.Image:
                rgba = im.convert("RGBA")
                r, g, b, a = rgba.split()
                g_max = g.getextrema()[1]
                b_max = b.getextrema()[1]
                if g_max <= 4 and b_max <= 4:
                    # Pure red-channel Factorio reflection mask -> subtle dark aquatic reflection silhouette
                    alpha = ImageChops.multiply(r, a).point(lambda v: int(v * 0.42))
                    return Image.merge(
                        "RGBA",
                        (
                            Image.new("L", rgba.size, 10),
                            Image.new("L", rgba.size, 28),
                            Image.new("L", rgba.size, 34),
                            alpha,
                        ),
                    )
                return rgba

            rmap: dict[str, str] = {}
            if etype in ("tree", "plant") and isinstance(proto.get("variations"), list):
                for v_idx, var in enumerate(proto["variations"]):
                    wr = var.get("water_reflection") if isinstance(var, dict) else None
                    wpic = wr.get("pictures") if isinstance(wr, dict) else None
                    if isinstance(wpic, dict):
                        vc = max(1, int(wpic.get("variation_count", 1)))
                        wdraws = _collect_layer_draws(wpic, loader, frame_index=(v_idx % vc), skip_shadows=True)
                        if wdraws:
                            wcomp = _composite_draws(wdraws, target_hd_ppt=32)
                            if wcomp is not None:
                                wimg, wwx, wwy, www, wwh = wcomp
                                wskey = f"refl:{ename}@v{v_idx}"
                                shadow_items.append((wskey, _shade_water_reflection(wimg), {"wx": wwx, "wy": wwy, "ww": www, "wh": wwh}))
                                rmap[f"v{v_idx}"] = wskey
                if "v0" in rmap:
                    rmap["default"] = rmap["v0"]
            else:
                wr = proto.get("water_reflection")
                wpic = wr.get("pictures") if isinstance(wr, dict) else None
                if isinstance(wpic, dict):
                    wdraws = _collect_layer_draws(wpic, loader, frame_index=0, skip_shadows=True)
                    if wdraws:
                        wcomp = _composite_draws(wdraws, target_hd_ppt=32)
                        if wcomp is not None:
                            wimg, wwx, wwy, www, wwh = wcomp
                            wskey = f"refl:{ename}@default"
                            shadow_items.append((wskey, _shade_water_reflection(wimg), {"wx": wwx, "wy": wwy, "ww": www, "wh": wwh}))
                            rmap["default"] = wskey
            if rmap:
                entity_reflection_map[ename] = rmap

            if not (vmap or smap) and icons_dir is not None:
                icon_fp = icons_dir / "entity" / f"{ename}.png"
                if icon_fp.is_file():
                    with Image.open(icon_fp) as raw_im:
                        im = raw_im.convert("RGBA")
                    bw, bh = _selection_box_dims(proto)
                    s = min(bw, bh) * 0.85
                    skey = f"{ename}@default"
                    body_bucket.append(
                        (skey, im, {"wx": round(-s / 2, 4), "wy": round(-s / 2, 4), "ww": round(s, 4), "wh": round(s, 4), "fb": True})
                    )
                    entity_variant_map[ename] = {"default": skey}
                    if want_ghost:
                        gskey = f"ghost:{ename}@default"
                        rare_items.append(
                            (
                                gskey,
                                _apply_ghost_effect(im),
                                {"wx": round(-s / 2, 4), "wy": round(-s / 2, 4), "ww": round(s, 4), "wh": round(s, 4), "fb": True},
                            )
                        )
                        ghost_variant_map[ename] = {"default": gskey}
                    icon_fallback_entities += 1

        prog.step_done(
            "build.map.atlas.entities",
            detail=f"{baked_entities} baked, {icon_fallback_entities} icon fallback",
            status="done",
        )

        # Bake all placed `optimized-decorative` prototype picture variations at 32 px/tile
        prog.step_start(
            "build.map.atlas.terrain",
            "Bake decoratives, tiles & fluid boxes",
            detail=f"{len(placed_decos)} decos, {len(placed_tiles)} tiles",
            parent_id="build.map.atlas",
        )
        raw_decos = data_raw.get("optimized-decorative") or {}
        for dname in sorted(placed_decos):
            dproto = raw_decos.get(dname) if isinstance(raw_decos, dict) else None
            if not isinstance(dproto, dict):
                continue
            dpics = dproto.get("pictures")
            if isinstance(dpics, dict):
                pic_list = [dpics]
            elif isinstance(dpics, list):
                pic_list = dpics[:16]
            else:
                continue
            dkeys: list[str] = []
            for idx_p, pspec in enumerate(pic_list):
                if not isinstance(pspec, dict):
                    continue
                ddraws = _collect_layer_draws(pspec, loader, skip_shadows=True)
                if not ddraws:
                    continue
                dcomp = _composite_draws(ddraws, target_hd_ppt=STD_PPT)
                if dcomp is not None:
                    dimg, dwx, dwy, dww, dwh = dcomp
                    dskey = f"deco:{dname}@{idx_p}"
                    deco_items.append((dskey, dimg, {"wx": dwx, "wy": dwy, "ww": dww, "wh": dwh}))
                    dkeys.append(dskey)
            if dkeys:
                deco_variant_map[dname] = dkeys

        # Multi-variation seamless terrain tile swatches + deduplicated transition masks/overlays/shorelines
        tile_protos = data_raw.get("tile") or {}
        tile_swatch_counts: dict[str, int] = {}
        for tname in sorted(placed_tiles):
            tproto = tile_protos.get(tname)
            if isinstance(tproto, dict):
                sw = _extract_tile_swatches(tproto, loader)
                if sw is not None:
                    swatch_ims, tiles_side = sw
                    tile_swatch_counts[tname] = len(swatch_ims)
                    for v_idx, swatch_im in enumerate(swatch_ims):
                        tile_items.append((f"tile:{tname}@{v_idx}", swatch_im, {"n": tiles_side}))

        transition_items, tile_gt_refs, tile_wt_refs = _extract_all_tile_transitions(
            placed_tiles, tile_protos, loader
        )

        (
            fb_items,
            pipe_picture_vmaps,
            ghost_pipe_picture_vmaps,
            pipe_picture_shadow_vmaps,
            pipe_cover_vmaps,
            ghost_pipe_cover_vmaps,
            pipe_cover_shadow_vmaps,
            entity_fb_sprites,
        ) = _extract_all_fluid_box_sprites(all_entities_to_bake, ghost_ents, data_raw, loader)

        # Bake on-belt `item.pictures` variations (e.g. mineral ore chunks, logs, glass, flasks)
        item_pic_icon_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
        ref_item_names = {name for cat, name in referenced_icons if cat == "item"}
        if ref_item_names:
            item_cats = ("item", "tool", "ammo", "capsule", "module", "rail-planner", "item-with-entity-data", "repair-tool", "gun", "armor")
            for cat_name in item_cats:
                cat_dict = data_raw.get(cat_name)
                if not isinstance(cat_dict, dict):
                    continue
                for iname in sorted(ref_item_names):
                    iproto = cat_dict.get(iname)
                    if not isinstance(iproto, dict):
                        continue
                    ipics = iproto.get("pictures")
                    if not ipics:
                        continue
                    pic_list = ipics[:4] if isinstance(ipics, list) else ([ipics] if isinstance(ipics, dict) else [])
                    v_out = 0
                    for pspec in pic_list:
                        if not isinstance(pspec, dict):
                            continue
                        pdraws = _collect_layer_draws(pspec, loader, skip_shadows=True)
                        if not pdraws:
                            continue
                        # Composite onto a 64x64 frame preserving native relative item-on-belt scale
                        im64 = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
                        for pd in pdraws:
                            pw = max(1, min(64, int(round(pd.image.width))))
                            ph = max(1, min(64, int(round(pd.image.height))))
                            lim = pd.image.resize((pw, ph), Image.Resampling.LANCZOS) if pd.image.size != (pw, ph) else pd.image
                            ox = (64 - pw) // 2
                            oy = (64 - ph) // 2
                            if pd.blend_additive:
                                _additive_composite_onto(im64, lim, ox, oy)
                            else:
                                im64.alpha_composite(lim, (ox, oy))
                        if im64.getbbox() is not None:
                            item_pic_icon_items.append((f"ipic:{iname}@{v_out}", im64, {}))
                            v_out += 1
                    if v_out > 0:
                        ref_item_names.discard(iname)

        # Load core Factorio fluid/indication arrows, Alt-mode dark backdrop, and real status alert icons
        util_icon_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
        util_sprites = (data_raw.get("utility-sprites") or {}).get("default") or {}
        has_native_shadow = False
        for ukey, us_name, fallback_path in (
            ("util:fluid_arrow", "fluid_indication_arrow", "__core__/graphics/arrows/fluid-indication-arrow.png"),
            ("util:fluid_arrow_both", "fluid_indication_arrow_both_ways", "__core__/graphics/arrows/fluid-indication-arrow-both-ways.png"),
            ("util:indication_arrow", "indication_arrow", "__core__/graphics/arrows/indication-arrow.png"),
            ("util:indication_line", "indication_line", "__core__/graphics/arrows/indication-line.png"),
            ("util:icon_shadow", "entity_info_dark_background", "__core__/graphics/entity-info-dark-background.png"),
            ("util:alert_electricity", "electricity_icon", "__core__/graphics/icons/alerts/electricity-icon-red.png"),
            ("util:alert_unplugged", "electricity_icon_unplugged", "__core__/graphics/icons/alerts/electricity-icon-unplugged.png"),
            ("util:alert_fuel", "fuel_icon", "__core__/graphics/icons/alerts/fuel-icon-red.png"),
            ("util:alert_ammo", "ammo_icon", "__core__/graphics/icons/alerts/ammo-icon-red.png"),
            ("util:alert_no_path", "no_path_icon", "__core__/graphics/icons/alerts/no-path-icon.png"),
            ("util:alert_warning", "warning_icon", "__core__/graphics/icons/alerts/warning-icon.png"),
            ("util:alert_fluid", "fluid_icon", "__core__/graphics/icons/alerts/fluid-icon-red.png"),
            ("util:alert_frozen", "frozen_icon", "__core__/graphics/icons/alerts/frozen-icon.png"),
        ):
            uspec = util_sprites.get(us_name) if isinstance(util_sprites, dict) else None
            fname = uspec.get("filename") if isinstance(uspec, dict) and uspec.get("filename") else fallback_path
            uim = loader.load_image(fname)
            if uim is not None:
                uim = uim.convert("RGBA")
                if ukey == "util:icon_shadow":
                    if uim.size != (64, 64):
                        uim = uim.resize((64, 64), Image.Resampling.LANCZOS)
                    has_native_shadow = True
                elif ukey.startswith("util:alert_") and uim.size != (64, 64):
                    uim = uim.resize((64, 64), Image.Resampling.LANCZOS)
                util_icon_items.append((ukey, uim, {}))

    prog.step_done(
        "build.map.atlas.terrain",
        detail=f"{len(tile_items)} tile swatches, {len(deco_variant_map)} decos",
        status="done",
    )

    # Split fluid-box sprites into semantic buckets (body -> core, shadows -> shadows, ghosts -> rare)
    prog.step_start(
        "build.map.atlas.pack",
        "Pack & encode WebP atlas pages",
        detail="packing shelves",
        parent_id="build.map.atlas",
    )
    for fb_item in fb_items:
        fb_key = fb_item[0]
        if fb_key.startswith("shadow:"):
            shadow_items.append(fb_item)
        elif fb_key.startswith("ghost:"):
            rare_items.append(fb_item)
        else:
            core_items.append(fb_item)

    entity_packer = _ShelfAtlasPacker(page_size=ATLAS_SIZE, pad=ATLAS_PAD, build_lod=True)
    packed_all, page_groups = entity_packer.pack_groups(
        [
            ("terrain", tile_items + transition_items),
            ("core", core_items),
            ("shadows", shadow_items),
            ("trees", tree_items),
            ("decos", deco_items),
            ("rare", rare_items),
        ]
    )

    sprites_out: dict[str, dict[str, Any]] = {}
    tile_variants_packed: dict[str, list[tuple[int, dict[str, Any]]]] = {}
    tile_masks_out: dict[str, dict[str, dict[str, Any]]] = {}
    tile_overlays_out: dict[str, dict[str, dict[str, Any]]] = {}
    tile_backgrounds_out: dict[str, dict[str, dict[str, Any]]] = {}
    water_transitions_out: dict[str, dict[str, dict[str, dict[str, Any]]]] = {}

    for key, val in packed_all.items():
        if key.startswith("tile:"):
            rest = key[5:]
            tname, v_str = rest.rsplit("@", 1)
            tile_variants_packed.setdefault(tname, []).append((int(v_str), val))
        elif key.startswith("tmask:"):
            _, mid, sk = key.split(":", 2)
            tile_masks_out.setdefault(mid, {})[sk] = val
        elif key.startswith("tov:"):
            _, oid, sk = key.split(":", 2)
            tile_overlays_out.setdefault(oid, {})[sk] = val
        elif key.startswith("tbg:"):
            _, bid, sk = key.split(":", 2)
            tile_backgrounds_out.setdefault(bid, {})[sk] = val
        elif key.startswith("wt:"):
            _, wid, lkey, sk = key.split(":", 3)
            water_transitions_out.setdefault(wid, {}).setdefault(lkey, {})[sk] = val
        else:
            sprites_out[key] = val

    tiles_out: dict[str, dict[str, Any]] = {}
    for tname, v_list in sorted(tile_variants_packed.items()):
        v_list.sort(key=lambda pair: pair[0])
        primary = dict(v_list[0][1])
        if len(v_list) > 1:
            primary["vs"] = [
                {"p": item["p"], "x": item["x"], "y": item["y"], "w": item["w"], "h": item["h"]}
                for _, item in v_list
            ]
        if tname in tile_gt_refs:
            primary["gt"] = tile_gt_refs[tname]
        if tname in tile_wt_refs:
            primary["wt"] = tile_wt_refs[tname]
        tiles_out[tname] = primary

    entity_page_files: list[str] = []
    entity_lod_page_files: list[str] = []
    total_entity_pages = len(entity_packer.pages)
    for idx, page in enumerate(entity_packer.pages):
        prog.step_update(
            "build.map.atlas.pack",
            detail=f"encoding page {idx + 1}/{total_entity_pages}",
            completed=idx,
            total=total_entity_pages,
        )
        fname = f"sprites-{idx}.webp"
        page.save(cache_dir / fname, format="WEBP", quality=92, method=4)
        entity_page_files.append(fname)

        lod_fname = f"sprites-lod-{idx}.webp"
        lod_page = entity_packer.lod_pages[idx]
        lod_page.save(cache_dir / lod_fname, format="WEBP", quality=88, method=4)
        entity_lod_page_files.append(lod_fname)
    prog.step_done(
        "build.map.atlas.pack",
        detail=f"{total_entity_pages} HD + LOD pages",
        status="done",
    )

    # Pack 64x64 canvas icon atlas (individual DOM icons are served centrally via /assets/immutable/icons/<mods-hash>/)
    prog.step_start(
        "build.map.atlas.icons",
        "Pack 64px canvas icon atlas",
        detail=f"{len(referenced_icons)} icons",
        parent_id="build.map.atlas",
    )
    icon_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    if icons_dir is not None and icons_dir.is_dir():
        for cat, name in sorted(referenced_icons):
            dir_candidates = [cat]
            if cat == "virtual":
                dir_candidates = ["virtual-signal", "virtual"]
            elif cat == "item":
                dir_candidates = ["item", "entity", "recipe", "fluid"]
            elif cat == "recipe":
                dir_candidates = ["recipe", "item", "fluid", "entity"]
            elif cat == "entity":
                dir_candidates = ["entity", "item"]
            elif cat == "quality":
                dir_candidates = ["quality"]

            src_fp: Path | None = None
            for dcat in dir_candidates:
                cand = icons_dir / dcat / f"{name}.png"
                if cand.is_file():
                    src_fp = cand
                    break
            if src_fp is None:
                continue
            try:
                with Image.open(src_fp) as raw_im:
                    im64 = raw_im.convert("RGBA")
                # Pack crisp 64x64 into icon atlas so world-locked Alt-mode icons & belt items stay razor-sharp
                im64_sq = im64.resize((64, 64), Image.Resampling.LANCZOS) if im64.size != (64, 64) else im64
                icon_items.append((f"{cat}:{name}", im64_sq, {}))
            except Exception:
                continue

    ref_icon_count = len(icon_items)
    icon_items.extend(util_icon_items)
    icon_items.extend(item_pic_icon_items)
    if icon_items and not has_native_shadow:
        icon_items.append(("util:icon_shadow", _make_icon_shadow_image(64), {}))

    icon_packer = _ShelfAtlasPacker(page_size=2048, pad=1)
    icons_packed_all = icon_packer.pack_all(icon_items)
    icons_packed: dict[str, dict[str, Any]] = {}
    item_pictures_tmp: dict[str, list[tuple[int, dict[str, Any]]]] = {}
    for ikey, ival in icons_packed_all.items():
        if ikey.startswith("ipic:"):
            rest = ikey[5:]
            iname, v_str = rest.rsplit("@", 1)
            item_pictures_tmp.setdefault(iname, []).append((int(v_str), ival))
        else:
            icons_packed[ikey] = ival
    item_pictures_out: dict[str, list[dict[str, Any]]] = {
        iname: [item for _, item in sorted(vlist, key=lambda pair: pair[0])]
        for iname, vlist in sorted(item_pictures_tmp.items())
    }
    icon_page_files: list[str] = []
    for idx, page in enumerate(icon_packer.pages):
        fname = f"icons-{idx}.webp"
        page.save(cache_dir / fname, format="WEBP", quality=90, method=4)
        icon_page_files.append(fname)
    prog.step_done(
        "build.map.atlas.icons",
        detail=f"{ref_icon_count} icons, {len(icon_page_files)} pages",
        status="done",
    )

    # Pick a soft natural ground mask (preferring transition-1.png) for smooth water<->deepwater depth blending
    water_blend_mask: str | None = None
    for tname in ("dirt-1", "dry-dirt", "landfill", "grass-1", "sand-1"):
        ref = tile_gt_refs.get(tname)
        if ref and ref.get("m"):
            water_blend_mask = ref["m"]
            break
    if water_blend_mask is None and tile_masks_out:
        water_blend_mask = next(iter(sorted(tile_masks_out.keys())))

    manifest = {
        "schema_version": 5,
        "cache_hash": cache_hash,
        "mods_hash": mods_hash,
        "rolling_stock_angles": ROLLING_STOCK_ANGLES,
        "entity_pages": entity_page_files,
        "entity_lod_pages": entity_lod_page_files,
        "page_groups": page_groups,
        "entity_variants": entity_variant_map,
        "entity_shadows": entity_shadow_map,
        "entity_masks": entity_mask_map,
        "entity_reflections": entity_reflection_map,
        "ghost_variants": ghost_variant_map,
        "decoratives": deco_variant_map,
        "pipe_pictures": pipe_picture_vmaps,
        "ghost_pipe_pictures": ghost_pipe_picture_vmaps,
        "pipe_picture_shadows": pipe_picture_shadow_vmaps,
        "pipe_covers": pipe_cover_vmaps,
        "ghost_pipe_covers": ghost_pipe_cover_vmaps,
        "pipe_cover_shadows": pipe_cover_shadow_vmaps,
        "fb_sprites": entity_fb_sprites,
        "sprites": sprites_out,
        "tiles": tiles_out,
        "tile_masks": tile_masks_out,
        "tile_overlays": tile_overlays_out,
        "tile_backgrounds": tile_backgrounds_out,
        "water_transitions": water_transitions_out,
        "water_blend_mask": water_blend_mask,
        "icon_pages": icon_page_files,
        "icons": icons_packed,
        "item_pictures": item_pictures_out,
        "stats": {
            "baked_entities": baked_entities,
            "icon_fallback_entities": icon_fallback_entities,
            "entity_mask_sets": len(entity_mask_map),
            "tile_swatches": len(tiles_out),
            "tile_mask_sets": len(tile_masks_out),
            "tile_overlay_sets": len(tile_overlays_out),
            "water_transition_sets": len(water_transitions_out),
            "pipe_picture_sets": len(pipe_picture_vmaps),
            "pipe_cover_sets": len(pipe_cover_vmaps),
            "icon_count": ref_icon_count,
        },
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in cache_dir.rglob("*") if p.is_file())
    prog.step_done(
        "build.map.atlas",
        detail=f"hash {cache_hash}, {len(entity_page_files)} pages ({total_bytes / (1024 * 1024):.1f} MB)",
        status="done",
    )
    return BakeSummary(
        cache_dir=cache_dir,
        cache_hash=cache_hash,
        entity_pages=len(entity_page_files),
        entity_sprites=len(sprites_out),
        baked_entities=baked_entities,
        icon_fallback_entities=icon_fallback_entities,
        tile_swatches=len(tiles_out),
        icon_atlas_pages=len(icon_page_files),
        icon_count=ref_icon_count,
        total_bytes=total_bytes,
    )
