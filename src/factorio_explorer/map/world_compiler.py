"""Spatial world compiler: turns raw Factorio 2.1 NDJSON exports into compact web payloads."""

from __future__ import annotations

import json
import math
import re
import sqlite3
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

from ..progress import ProgressReporter, resolve_progress
from ..site.icons import IconRegistry
from .sprite_baker import (
    RAIL_TYPES,
    ROLLING_STOCK_ANGLES,
    ROLLING_STOCK_TYPES,
    BakeSummary,
    bake_atlases,
    collect_entity_fluid_boxes,
    color_to_rgb_hex,
    normalize_color,
)

REGION_SIZE = 256  # World tiles per spatial region (8x8 Factorio chunks)

# Entity status severity classification for visual warning/error alert icons (Factorio 2.1 real alerts only;
# benign operational states like full_output/item_ingredient_shortage/low_power/wait_station remain in inspector detail).
ERROR_STATUSES: frozenset[str] = frozenset({
    "no_power",
    "no_fuel",
    "no_ammo",
    "broken",
    "frozen",
    "not_plugged_in_electric_network",
    "out_of_logistic_network",
    "pipeline_overextended",
    "no_path",
    "not_connected_to_rail",
    "cant_divide_segments",
})

WARN_STATUSES: frozenset[str] = frozenset({
    "marked_for_deconstruction",
    "missing_required_fluid",
})

# Entity types that display fluid-type droplet icons on their Alt-mode fluid ports (Factorio 2.1 rule:
# crafters/boilers/generators/turrets/thrusters show fluid icons on recipe/fuel ports; tanks/pumps/drills/valves show arrows only).
FLUID_PORT_ICON_TYPES: frozenset[str] = frozenset({
    "assembling-machine",
    "furnace",
    "rocket-silo",
    "boiler",
    "generator",
    "burner-generator",
    "fluid-turret",
    "fusion-reactor",
    "fusion-generator",
    "thruster",
})

SIGNAL_STATE_CODE: dict[str, int] = {
    "open": 0,
    "all_open": 0,
    "closed": 1,
    "none_open": 1,
    "reserved_by_circuit_network": 1,
    "none": 1,
    "reserved": 2,
    "partially_open": 3,
}

FLUID_CONNECTABLE_TYPES: frozenset[str] = frozenset({
    "pipe",
    "pipe-to-ground",
    "infinity-pipe",
    "storage-tank",
    "pump",
    "valve",
    "boiler",
    "generator",
    "offshore-pump",
    "assembling-machine",
    "furnace",
    "rocket-silo",
    "mining-drill",
    "fluid-turret",
    "fusion-reactor",
    "fusion-generator",
    "thruster",
})

PIPE_TYPES: frozenset[str] = frozenset({"pipe", "infinity-pipe"})
HEAT_PIPE_TYPES: frozenset[str] = frozenset({"heat-pipe"})
HEAT_CONNECTABLE_TYPES: frozenset[str] = frozenset({"heat-pipe", "reactor", "boiler", "heat-interface"})
WALL_TYPES: frozenset[str] = frozenset({"wall", "gate"})
BELT_DROP_TYPES: frozenset[str] = frozenset({
    "transport-belt",
    "underground-belt",
    "splitter",
    "lane-splitter",
    "loader",
    "loader-1x1",
    "linked-belt",
})
# Factorio 2.1 exact transport-belt lane center offset from belt centerline (60/256 = 15/64 tiles)
BELT_LANE_OFFSET = 0.234375
_SQRT1_2 = math.sqrt(0.5)

DIR4_VEC: dict[int, tuple[int, int]] = {0: (0, -1), 4: (1, 0), 8: (0, 1), 12: (-1, 0)}
DEFAULT_CONN_CATS: frozenset[str] = frozenset({"default"})


def _resolve_inserter_belt_drop(
    dx: float,
    dy: float,
    is_mirrored: bool,
    belt_dir: int,
    belt_shape: str | None,
) -> tuple[float, float]:
    """Compute Factorio 2.1's exact transport-line drop target `(tx, ty)` on a belt-connectable entity.

    Verified against live Factorio 2.1.25 screenshots (`show-inserter-arrows-when-detailed-info-is-on=true`):
    - Straight belts / undergrounds / splitters / lane-splitters / loaders / linked-belts (real & ghost):
      - When drop_position is laterally centered on a parallel belt (`|v| <= 0.05`), unflipped drops onto the
        belt's right lane (`+BELT_LANE_OFFSET`) and flipped (`mirroring=True`) drops onto the left lane
        (`-BELT_LANE_OFFSET`) for both away (`rel=0`) and oncoming (`rel=8`) belt directions.
      - When drop_position is laterally off-center (`|v| > 0.05`, e.g. perpendicular belt far/near lane or
        custom-vector inserters), snaps onto the corresponding lane (`±BELT_LANE_OFFSET`) regardless of flip.
    - Curved belts (`belt_shape` `'l'` or `'r'`):
      - Selects inner (`0.5 - BELT_LANE_OFFSET`) vs outer (`0.5 + BELT_LANE_OFFSET`) quarter-circle lane based
        on which side of the tile diagonal `drop_position` lies, and places the target at the 45° lane midpoint.
    """
    tile_cx = math.floor(dx) + 0.5
    tile_cy = math.floor(dy) + 0.5
    fx, fy = DIR4_VEC.get((belt_dir // 4) * 4, (0, -1))
    rx, ry = -fy, fx  # Right-hand perpendicular unit vector of belt flow

    rel_x = dx - tile_cx
    rel_y = dy - tile_cy
    u = rel_x * fx + rel_y * fy  # Along belt flow
    v = rel_x * rx + rel_y * ry  # Across belt width (- = left lane, + = right lane)

    if belt_shape in ("l", "r"):
        r_in = 0.5 - BELT_LANE_OFFSET
        r_out = 0.5 + BELT_LANE_OFFSET
        if belt_shape == "l":
            # Pivot at inner corner (u=+0.5, v=-0.5); left lane is inner
            toward_pivot = u - v
            is_inner = (toward_pivot > 0.0) if abs(toward_pivot) > 1e-4 else is_mirrored
            rad = r_in if is_inner else r_out
            tu = 0.5 - rad * _SQRT1_2
            tv = -0.5 + rad * _SQRT1_2
        else:
            # Pivot at inner corner (u=+0.5, v=+0.5); right lane is inner
            toward_pivot = u + v
            is_inner = (toward_pivot > 0.0) if abs(toward_pivot) > 1e-4 else (not is_mirrored)
            rad = r_in if is_inner else r_out
            tu = 0.5 - rad * _SQRT1_2
            tv = 0.5 - rad * _SQRT1_2
        tx = tile_cx + fx * tu + rx * tv
        ty = tile_cy + fy * tu + ry * tv
    else:
        if abs(v) > 0.05:
            lane_sign = 1.0 if v >= 0.0 else -1.0
        else:
            lane_sign = -1.0 if is_mirrored else 1.0
        tv = lane_sign * BELT_LANE_OFFSET
        tx = tile_cx + fx * u + rx * tv
        ty = tile_cy + fy * u + ry * tv

    return round(tx, 3), round(ty, 3)

# Canonical Factorio 2.1 TileRenderLayer group priority (strictly increasing render order)
TILE_LAYER_GROUP_RANK: dict[str, int] = {
    "zero": 0,
    "water": 1,
    "water-overlay": 2,
    "ground-natural": 3,
    "ground-artificial": 4,
    "top": 5,
}


_NATURAL_SPLIT_RE = re.compile(r"(\d+)")
_INTERNAL_SURFACE_NAMES = frozenset({"aai-signals"})
_ITEM_PROTO_CATEGORIES: tuple[str, ...] = (
    "item",
    "tool",
    "ammo",
    "armor",
    "capsule",
    "gun",
    "item-with-entity-data",
    "item-with-tags",
    "item-with-label",
    "item-with-inventory",
    "module",
    "rail-planner",
    "repair-tool",
    "space-platform-starter-pack",
    "blueprint",
    "blueprint-book",
    "deconstruction-item",
    "upgrade-item",
    "selection-tool",
    "copy-paste-tool",
    "spidertron-remote",
)


def _natural_sort_key(text: str) -> list[tuple[int, int | str]]:
    """Case-insensitive natural sort key so `spaceship-5` sorts before `spaceship-13`."""
    return [
        (0, int(tok)) if tok.isdigit() else (1, tok)
        for tok in _NATURAL_SPLIT_RE.split(text.lower())
        if tok
    ]


def classify_surface_metadata(sinfo: dict[str, Any]) -> dict[str, Any]:
    """Normalize surface classification and space-travel fields from raw exporter metadata.

    Falls back to name/flag heuristics when compiling older exports that predate schema v6.
    """
    name = str(sinfo.get("name") or "")
    name_low = name.lower()
    raw_zt = sinfo.get("zone_type")
    zone_type = str(raw_zt) if isinstance(raw_zt, str) and raw_zt else None

    if "is_internal" in sinfo and sinfo["is_internal"] is not None:
        is_internal = bool(sinfo["is_internal"])
    else:
        is_internal = (
            zone_type == "starmap"
            or name_low in _INTERNAL_SURFACE_NAMES
            or name_low.startswith("starmap-")
        )

    if zone_type is None:
        if name_low.startswith("starmap-"):
            zone_type = "starmap"
        elif is_internal:
            zone_type = "internal"
        elif bool(sinfo.get("is_space_platform")) or name_low.startswith("spaceship-"):
            zone_type = "spaceship"
        elif name_low.startswith("vault ") or name_low == "vault":
            zone_type = "vault"
        elif name_low.endswith(" orbit"):
            zone_type = "orbit"
        elif "asteroid belt" in name_low:
            zone_type = "asteroid-belt"
        elif "asteroid field" in name_low:
            zone_type = "asteroid-field"
        elif bool(sinfo.get("is_planet")):
            zone_type = "planet"

    if is_internal:
        surface_group = "internal"
    elif zone_type == "spaceship" or bool(sinfo.get("is_space_platform")) or name_low.startswith("spaceship-"):
        surface_group = "spaceship"
    elif zone_type == "vault" or name_low.startswith("vault ") or name_low == "vault":
        surface_group = "vault"
    else:
        surface_group = "zone"

    raw_dv = sinfo.get("delta_v")
    delta_v = int(round(float(raw_dv))) if isinstance(raw_dv, (int, float)) and not isinstance(raw_dv, bool) else None
    raw_hi = sinfo.get("hierarchy_index")
    hierarchy_index = int(raw_hi) if isinstance(raw_hi, (int, float)) and not isinstance(raw_hi, bool) else None
    raw_km = sinfo.get("space_distance_km")
    space_distance_km = int(round(float(raw_km))) if isinstance(raw_km, (int, float)) and not isinstance(raw_km, bool) else None

    return {
        "zone_type": zone_type,
        "surface_group": surface_group,
        "delta_v": delta_v,
        "hierarchy_index": hierarchy_index,
        "space_distance_km": space_distance_km,
        "is_internal": is_internal,
    }


_SURFACE_GROUP_RANK: dict[str, int] = {
    "zone": 0,
    "spaceship": 1,
    "vault": 2,
    "internal": 3,
}


def sort_surfaces_manifest(surfaces: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Order surfaces for the map selector: playable zones by delta-V from Nauvis
    (falling back to Space Age km distance, then natural alphabetical), then
    spaceships/platforms, then vaults, with internal surfaces last.
    """
    def _sort_key(s: dict[str, Any]) -> tuple[Any, ...]:
        meta = classify_surface_metadata(s)
        grp = s.get("surface_group") or meta["surface_group"]
        grp_rank = _SURFACE_GROUP_RANK.get(grp, 0)
        name = str(s.get("name") or "")
        loc = str(s.get("localised_name") or name)
        nat = _natural_sort_key(loc)
        sidx = int(s.get("index", 0))

        if grp_rank == 0:
            dv = meta["delta_v"]
            km = meta["space_distance_km"]
            hi = meta["hierarchy_index"]
            is_home = 0 if (name.lower() == "nauvis" or dv == 0 or km == 0) else 1
            if dv is not None:
                dist_key = (0, dv)
            elif km is not None:
                dist_key = (0, km)
            else:
                dist_key = (1, 0)
            hi_key = hi if hi is not None else 999999
            return (grp_rank, is_home, dist_key, hi_key, nat, sidx)

        return (grp_rank, 0, (0, 0), 0, nat, sidx)

    return sorted(surfaces, key=_sort_key)


def _rotate_offset(px: float, py: float, d: int) -> tuple[float, float]:
    d4 = (d // 4) % 4
    if d4 == 0:
        return px, py
    if d4 == 1:
        return -py, px
    if d4 == 2:
        return -px, -py
    return py, -px


def _vec_to_dir4(dx: float, dy: float) -> int | None:
    if abs(dx) >= abs(dy):
        if dx > 0.25:
            return 4
        if dx < -0.25:
            return 12
    else:
        if dy < -0.25:
            return 0
        if dy > 0.25:
            return 8
    return None


def _parse_pos_xy(pos: Any) -> tuple[float, float] | None:
    if isinstance(pos, (list, tuple)) and len(pos) >= 2:
        return float(pos[0]), float(pos[1])
    if isinstance(pos, dict):
        return float(pos.get("x", 0.0)), float(pos.get("y", 0.0))
    return None


def _parse_conn_categories(raw: Any) -> frozenset[str]:
    if isinstance(raw, str) and raw:
        return frozenset({raw})
    if isinstance(raw, list) and raw:
        vals = {str(v) for v in raw if v}
        return frozenset(vals) if vals else DEFAULT_CONN_CATS
    return DEFAULT_CONN_CATS


def _parse_bbox(raw: Any) -> list[float] | None:
    if isinstance(raw, (list, tuple)) and len(raw) == 2:
        p0 = _parse_pos_xy(raw[0])
        p1 = _parse_pos_xy(raw[1])
        if p0 and p1:
            return [round(p0[0], 4), round(p0[1], 4), round(p1[0], 4), round(p1[1], 4)]
    elif isinstance(raw, dict):
        p0 = _parse_pos_xy(raw.get("left_top"))
        p1 = _parse_pos_xy(raw.get("right_bottom"))
        if p0 and p1:
            return [round(p0[0], 4), round(p0[1], 4), round(p1[0], 4), round(p1[1], 4)]
    return None


def _flow_str_to_code(val: str | None, fallback_prod: str = "none") -> int:
    s = val or fallback_prod
    if s in ("i", "input"):
        return 0
    if s in ("o", "output"):
        return 1
    return 2


def _extract_proto_fluid_boxes(
    proto: dict[str, Any] | None,
    fb_sprites_list: list[dict[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Extract structured prototype FluidBox definitions (aligned with `sprite_baker.collect_entity_fluid_boxes`)."""
    boxes = collect_entity_fluid_boxes(proto)
    if not boxes:
        return []

    es = proto.get("energy_source") if isinstance(proto, dict) else None
    es_fb = es.get("fluid_box") if isinstance(es, dict) else None

    out: list[dict[str, Any]] = []
    for idx, fb in enumerate(boxes):
        is_es = fb is es_fb
        prod = str(fb.get("production_type") or "none")
        filt = fb.get("filter")
        has_pp_spec = isinstance(fb.get("pipe_picture"), dict) or isinstance(fb.get("mirrored_pipe_picture"), dict)
        always_covers = bool(fb["always_draw_covers"]) if "always_draw_covers" in fb else (not has_pp_spec)
        draw_only_conn = bool(fb.get("draw_only_when_connected", False))
        sec_def = int(fb.get("secondary_draw_order", 0))
        secs = fb.get("secondary_draw_orders") if isinstance(fb.get("secondary_draw_orders"), dict) else {}
        sdo_map = {
            0: int(secs.get("north", sec_def)),
            4: int(secs.get("east", sec_def)),
            8: int(secs.get("south", sec_def)),
            12: int(secs.get("west", sec_def)),
        }
        sp_ref = fb_sprites_list[idx] if (fb_sprites_list and idx < len(fb_sprites_list)) else {}
        fb_hide = bool(fb.get("hide_connection_info", False))

        conns: list[dict[str, Any]] = []
        for conn in fb.get("pipe_connections") or []:
            if not isinstance(conn, dict):
                continue
            if conn.get("connection_type", "normal") != "normal":
                continue
            pos_single = _parse_pos_xy(conn.get("position"))
            pos_4 = None
            raw_positions = conn.get("positions")
            if isinstance(raw_positions, list) and len(raw_positions) >= 4:
                parsed_4 = [_parse_pos_xy(p) for p in raw_positions[:4]]
                if all(p is not None for p in parsed_4):
                    pos_4 = parsed_4
            if pos_single is None and pos_4 is None:
                continue
            conns.append({
                "pos": pos_single,
                "positions": pos_4,
                "dir": int(conn.get("direction", 0)),
                "flow": _flow_str_to_code(conn.get("flow_direction"), prod),
                "hide": bool(conn.get("hide_connection_info", False) or fb_hide),
                "cats": _parse_conn_categories(conn.get("connection_category")),
            })
        out.append({
            "idx": idx,
            "is_es": is_es,
            "prod": prod,
            "filt": str(filt) if filt else None,
            "pp": sp_ref.get("pp"),
            "mpp": sp_ref.get("mpp"),
            "pc": sp_ref.get("pc"),
            "always_covers": always_covers,
            "draw_only_conn": draw_only_conn,
            "sdo": sdo_map,
            "conns": conns,
        })
    return out


def _transform_proto_conn(
    conn: dict[str, Any],
    ex: float,
    ey: float,
    ed: int,
    mirror: bool,
) -> tuple[float, float, float, float, int]:
    """Compute world `(px, py, tx, ty, out_dir)` for a prototype pipe connection."""
    d4 = (ed // 4) % 4
    if conn["positions"] is not None:
        rx_off, ry_off = conn["positions"][d4]
    else:
        px_rel, py_rel = conn["pos"]
        rx_off, ry_off = _rotate_offset(px_rel, py_rel, ed)
    out_dir = (int(conn["dir"]) + ed) % 16
    out_dir = (out_dir // 4) * 4
    if mirror:
        if d4 % 2 == 0:
            rx_off = -rx_off
            if out_dir == 4:
                out_dir = 12
            elif out_dir == 12:
                out_dir = 4
        else:
            ry_off = -ry_off
            if out_dir == 0:
                out_dir = 8
            elif out_dir == 8:
                out_dir = 0
    px = ex + rx_off
    py = ey + ry_off
    dx, dy = DIR4_VEC.get(out_dir, (0, 0))
    return px, py, px + dx, py + dy, out_dir


def _extract_pipe_categories(proto: dict[str, Any] | None) -> frozenset[str]:
    boxes = collect_entity_fluid_boxes(proto)
    cats: set[str] = set()
    for fb in boxes:
        for conn in fb.get("pipe_connections") or []:
            if isinstance(conn, dict) and conn.get("connection_type", "normal") == "normal":
                cats.update(_parse_conn_categories(conn.get("connection_category")))
    return frozenset(cats) if cats else DEFAULT_CONN_CATS


def _compute_windowed_pipe_indices(
    pipe_grid: dict[tuple[int, int], tuple[int, int, bool]],
) -> set[int]:
    """Assign Factorio-style straight-pipe viewing windows vs. periodic Alt-mode fluid icon segments.

    `pipe_grid` maps `(gx, gy) -> (raw_ent_idx, mask, draw_window)`.
    Returns the set of `raw_ent_idx` that should render windowed (`straight_*_window`, no Alt-mode icon).
    """
    windowed: set[int] = set()

    def _assign_run(run_indices: list[int]) -> None:
        n = len(run_indices)
        if n <= 2:
            windowed.update(run_indices)
            return
        if n == 5:
            # W W I W W (matches Factorio's 5-tile straight horizontal spans)
            for i, idx in enumerate(run_indices):
                if i != 2:
                    windowed.add(idx)
            return
        # Keep both ends adjacent to junctions windowed; place non-windowed icon pipes on odd interior slots
        for i, idx in enumerate(run_indices):
            if i == 0 or i == n - 1 or (i % 2 == 0):
                windowed.add(idx)

    # Horizontal straight runs (mask == 10: E + W)
    by_row: dict[int, list[tuple[int, int]]] = defaultdict(list)
    # Vertical straight runs (mask == 5: N + S)
    by_col: dict[int, list[tuple[int, int]]] = defaultdict(list)

    for (gx, gy), (ent_idx, mask, draw_win) in pipe_grid.items():
        if not draw_win:
            continue
        if mask == 10:
            by_row[gy].append((gx, ent_idx))
        elif mask == 5:
            by_col[gx].append((gy, ent_idx))

    for items in by_row.values():
        items.sort()
        run: list[int] = []
        prev_x: int | None = None
        for x, idx in items:
            if prev_x is not None and x != prev_x + 1:
                _assign_run(run)
                run = []
            run.append(idx)
            prev_x = x
        if run:
            _assign_run(run)

    for items in by_col.values():
        items.sort()
        run = []
        prev_y: int | None = None
        for y, idx in items:
            if prev_y is not None and y != prev_y + 1:
                _assign_run(run)
                run = []
            run.append(idx)
            prev_y = y
        if run:
            _assign_run(run)

    return windowed


def _resolve_entity_fluid_ports(
    e: dict[str, Any],
    eff_type: str,
    ex: float,
    ey: float,
    ed: int,
    mirror: bool,
    proto_raw: dict[str, Any] | None,
    proto_fbs: list[dict[str, Any]],
    fluid_segments: dict[str, Any],
    raw_recipes: dict[str, Any],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Resolve active fluid ports and cover-only unconnected ports for a real or ghost building."""
    active_ports: list[dict[str, Any]] = []
    cover_only_ports: list[dict[str, Any]] = []

    raw_fl = e.get("fl") or []
    has_live_pc = any(isinstance(f, dict) and f.get("pc") for f in raw_fl)

    # Pre-index prototype fluidbox connections by (floor(px), floor(py), out_dir)
    proto_conn_lookup: dict[tuple[int, int, int], tuple[dict[str, Any], dict[str, Any]]] = {}
    proto_all_transformed: list[tuple[dict[str, Any], dict[str, Any], float, float, float, float, int]] = []
    non_es_fbs = [fb for fb in proto_fbs if not fb["is_es"]]
    for fb in proto_fbs:
        for ct in fb["conns"]:
            px, py, tx, ty, out_dir = _transform_proto_conn(ct, ex, ey, ed, mirror)
            proto_all_transformed.append((fb, ct, px, py, tx, ty, out_dir))
            proto_conn_lookup[(math.floor(px), math.floor(py), out_dir)] = (fb, ct)

    def _fl_entry_name(fl_entry: dict[str, Any]) -> str | None:
        if fl_entry.get("filt"):
            return str(fl_entry["filt"])
        if fl_entry.get("name"):
            return str(fl_entry["name"])
        if fl_entry.get("seg") is not None:
            seg = fluid_segments.get(str(fl_entry["seg"]))
            if seg and seg.get("name"):
                return str(seg["name"])
        return None

    if has_live_pc:
        seen_keys: set[tuple[int, int, int]] = set()
        for fl_entry in raw_fl:
            if not isinstance(fl_entry, dict):
                continue
            fl_name = _fl_entry_name(fl_entry)
            for row in fl_entry.get("pc") or []:
                if not isinstance(row, list) or len(row) < 6:
                    continue
                px, py, tx, ty = float(row[0]), float(row[1]), float(row[2]), float(row[3])
                out_dir = _vec_to_dir4(tx - px, ty - py)
                if out_dir is None:
                    continue
                flow_code = _flow_str_to_code(str(row[4]))
                conn_live = bool(row[5])
                hide_flag = bool(row[6]) if len(row) > 6 else False
                pidx = int(row[7]) if len(row) > 7 else 0

                key = (math.floor(px), math.floor(py), out_dir)
                seen_keys.add(key)
                matched = proto_conn_lookup.get(key)
                if matched is not None:
                    fb_meta, conn_tmpl = matched
                    cats = conn_tmpl["cats"]
                else:
                    fb_meta = None
                    if 1 <= pidx <= len(non_es_fbs):
                        fb_meta = non_es_fbs[pidx - 1]
                    elif 1 <= pidx <= len(proto_fbs):
                        fb_meta = proto_fbs[pidx - 1]
                    cats = DEFAULT_CONN_CATS

                active_ports.append({
                    "px": px,
                    "py": py,
                    "tx": tx,
                    "ty": ty,
                    "out_dir": out_dir,
                    "flow": flow_code,
                    "conn_live": conn_live,
                    "hide": hide_flag,
                    "fluid": fl_name or (fb_meta["filt"] if fb_meta else None),
                    "fb": fb_meta,
                    "cats": cats,
                })

        # For always-on fluid box machines (e.g. oil-refinery), cover any unused prototype ports
        off_no_fl = bool(proto_raw.get("fluid_boxes_off_when_no_fluid_recipe")) if proto_raw else False
        if not off_no_fl:
            for fb, ct, px, py, tx, ty, out_dir in proto_all_transformed:
                key = (math.floor(px), math.floor(py), out_dir)
                if key not in seen_keys and fb["always_covers"] and fb["pc"]:
                    cover_only_ports.append({
                        "px": px,
                        "py": py,
                        "tx": tx,
                        "ty": ty,
                        "out_dir": out_dir,
                        "flow": ct["flow"],
                        "conn_live": False,
                        "hide": True,
                        "fluid": None,
                        "fb": fb,
                        "cats": ct["cats"],
                    })
        return active_ports, cover_only_ports

    # Fallback when raw entity JSON lacks Factorio 2.1 live `pc` (legacy exports or unit tests)
    if not proto_fbs:
        return active_ports, cover_only_ports

    is_crafter = eff_type in ("assembling-machine", "furnace", "rocket-silo")
    off_no_fl = bool(proto_raw.get("fluid_boxes_off_when_no_fluid_recipe")) if proto_raw else False

    if is_crafter:
        rv = e.get("rcp") or e.get("rcp_prev")
        rn = rv[0] if isinstance(rv, list) else rv
        rp = raw_recipes.get(rn) if isinstance(rn, str) and rn else None
        r_in: list[tuple[str, int | None]] = []
        r_out: list[tuple[str, int | None]] = []
        if isinstance(rp, dict):
            for ing in rp.get("ingredients") or []:
                if isinstance(ing, dict) and ing.get("type") == "fluid" and ing.get("name"):
                    fbi = ing.get("fluidbox_index")
                    r_in.append((str(ing["name"]), int(fbi) if fbi is not None else None))
            for res in rp.get("results") or []:
                if isinstance(res, dict) and res.get("type") == "fluid" and res.get("name"):
                    fbi = res.get("fluidbox_index")
                    r_out.append((str(res["name"]), int(fbi) if fbi is not None else None))

        in_fbs = [fb for fb in non_es_fbs if fb["prod"] in ("input", "input-output")]
        out_fbs = [fb for fb in non_es_fbs if fb["prod"] == "output"]
        assigned: dict[int, str | None] = {}

        # Energy-source fluid box is always active
        es_fl_name = _fl_entry_name(raw_fl[0]) if raw_fl and isinstance(raw_fl[0], dict) else None
        for fb in proto_fbs:
            if fb["is_es"]:
                assigned[fb["idx"]] = fb["filt"] or es_fl_name

        if r_in or r_out or not off_no_fl:
            if r_in:
                used_in: set[int] = set()
                for fn, fbi in r_in:
                    if fbi is not None and 1 <= fbi <= len(in_fbs):
                        fb = in_fbs[fbi - 1]
                        assigned[fb["idx"]] = fn
                        used_in.add(fb["idx"])
                rem_in = [fn for fn, fbi in r_in if fbi is None]
                free_in = [fb for fb in in_fbs if fb["idx"] not in used_in]
                if len(rem_in) == 1 and not used_in:
                    for fb in free_in:
                        assigned[fb["idx"]] = rem_in[0]
                else:
                    for fb, fn in zip(free_in, rem_in):
                        assigned[fb["idx"]] = fn
            if r_out:
                used_out: set[int] = set()
                for fn, fbi in r_out:
                    if fbi is not None and 1 <= fbi <= len(out_fbs):
                        fb = out_fbs[fbi - 1]
                        assigned[fb["idx"]] = fn
                        used_out.add(fb["idx"])
                rem_out = [fn for fn, fbi in r_out if fbi is None]
                free_out = [fb for fb in out_fbs if fb["idx"] not in used_out]
                if len(rem_out) == 1 and not used_out:
                    for fb in free_out:
                        assigned[fb["idx"]] = rem_out[0]
                else:
                    for fb, fn in zip(free_out, rem_out):
                        assigned[fb["idx"]] = fn

        for fb, ct, px, py, tx, ty, out_dir in proto_all_transformed:
            if fb["idx"] in assigned:
                active_ports.append({
                    "px": px,
                    "py": py,
                    "tx": tx,
                    "ty": ty,
                    "out_dir": out_dir,
                    "flow": ct["flow"],
                    "conn_live": False,
                    "hide": ct["hide"],
                    "fluid": assigned[fb["idx"]] or fb["filt"],
                    "fb": fb,
                    "cats": ct["cats"],
                })
            elif not off_no_fl and fb["always_covers"] and fb["pc"]:
                cover_only_ports.append({
                    "px": px,
                    "py": py,
                    "tx": tx,
                    "ty": ty,
                    "out_dir": out_dir,
                    "flow": ct["flow"],
                    "conn_live": False,
                    "hide": True,
                    "fluid": None,
                    "fb": fb,
                    "cats": ct["cats"],
                })
        return active_ports, cover_only_ports

    # Non-crafting fluid entity fallback (boiler, generator, storage-tank, pump, valve, mining-drill, offshore-pump)
    fl_by_idx: dict[int, str | None] = {}
    for pos_i, fl_entry in enumerate(raw_fl):
        if isinstance(fl_entry, dict):
            fl_by_idx[int(fl_entry.get("i", pos_i + 1)) - 1] = _fl_entry_name(fl_entry)
    for fb, ct, px, py, tx, ty, out_dir in proto_all_transformed:
        fl_name = fb["filt"] or fl_by_idx.get(fb["idx"]) or (fl_by_idx.get(0) if len(proto_fbs) == 1 else None)
        active_ports.append({
            "px": px,
            "py": py,
            "tx": tx,
            "ty": ty,
            "out_dir": out_dir,
            "flow": ct["flow"],
            "conn_live": False,
            "hide": ct["hide"],
            "fluid": fl_name,
            "fb": fb,
            "cats": ct["cats"],
        })
    return active_ports, cover_only_ports


def _load_locales(locale_dir: Path | None) -> dict[str, dict[str, str]]:
    """Load `locale/*-locale.json` into `{category: {proto_name: localised_name}}`."""
    out: dict[str, dict[str, str]] = {}
    if locale_dir is None or not locale_dir.is_dir():
        return out
    for fp in sorted(locale_dir.glob("*-locale.json")):
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        names = data.get("names")
        if isinstance(names, dict):
            cat = fp.name[: -len("-locale.json")]
            out[cat] = {str(k): str(v) for k, v in names.items() if isinstance(v, str)}
    return out


def _pretty_name(proto_name: str) -> str:
    return proto_name.replace("-", " ").replace("_", " ").strip().title()


def _lookup_locale(locales: dict[str, dict[str, str]], cats: tuple[str, ...], name: str) -> str:
    for c in cats:
        m = locales.get(c)
        if m and name in m and m[name]:
            return m[name]
    return _pretty_name(name)


def _extract_chart_constants(data_raw: dict[str, Any]) -> dict[str, Any]:
    uc = (data_raw.get("utility-constants") or {}).get("default") or {}
    chart = uc.get("chart") or {}
    return chart if isinstance(chart, dict) else {}


def _resolve_entity_color(
    proto: dict[str, Any] | None,
    etype: str,
    chart: dict[str, Any],
    force_name: str | None = None,
) -> tuple[int, int, int, int]:
    """Resolve an entity's Factorio map-view RGBA (0..255) color using prototype + utility-constants."""
    raw_col = None
    is_enemy = force_name is not None and force_name not in ("player", "neutral")
    if is_enemy:
        if proto:
            raw_col = proto.get("enemy_map_color")
        if raw_col is None:
            raw_col = chart.get("default_enemy_color") or [1.0, 0.1, 0.1, 1.0]
    if raw_col is None and proto:
        raw_col = proto.get("friendly_map_color") or proto.get("map_color")
    if raw_col is None:
        by_type = chart.get("default_friendly_color_by_type") or {}
        if etype in by_type:
            raw_col = by_type[etype]
    if raw_col is None:
        by_type = chart.get("default_color_by_type") or {}
        if etype in by_type:
            raw_col = by_type[etype]
    if raw_col is None:
        if etype == "electric-pole":
            raw_col = chart.get("electric_power_pole_color")
        elif etype in ("straight-rail", "curved-rail-a", "curved-rail-b", "half-diagonal-rail", "legacy-straight-rail", "legacy-curved-rail"):
            raw_col = chart.get("rail_color")
        elif etype.startswith("elevated-"):
            raw_col = chart.get("elevated_rail_color") or chart.get("rail_color")
        elif etype == "rail-ramp":
            raw_col = chart.get("rail_ramp_color") or chart.get("rail_color")
        elif etype in ("locomotive", "cargo-wagon", "fluid-wagon", "artillery-wagon", "infinity-cargo-wagon"):
            raw_col = [0.92, 0.42, 0.16, 1.0]
        elif etype == "train-stop":
            raw_col = [0.85, 0.25, 0.2, 1.0]
        elif etype in ("inserter",):
            raw_col = [0.85, 0.68, 0.15, 1.0]
        elif etype in ("arithmetic-combinator", "decider-combinator", "constant-combinator", "selector-combinator"):
            raw_col = [0.22, 0.72, 0.88, 1.0]
        elif etype == "heat-pipe":
            raw_col = [0.82, 0.36, 0.16, 1.0]
        else:
            raw_col = chart.get("default_friendly_color") or [0.0, 0.38, 0.57, 1.0]

    r, g, b, a = normalize_color(raw_col)
    return int(round(r * 255)), int(round(g * 255)), int(round(b * 255)), int(round(a * 255))


def _rgba_hex(rgba: tuple[int, int, int, int]) -> str:
    return f"#{rgba[0]:02x}{rgba[1]:02x}{rgba[2]:02x}"


def _color_to_rgba_hex(raw: Any, default: str = "#64748b") -> str:
    """Encode Factorio color as `#rrggbb` when opaque (`a >= 0.995`) or `#rrggbbaa` otherwise."""
    if raw is None:
        return default
    r, g, b, a = normalize_color(raw)
    ri = int(round(r * 255))
    gi = int(round(g * 255))
    bi = int(round(b * 255))
    if a >= 0.995:
        return f"#{ri:02x}{gi:02x}{bi:02x}"
    ai = int(round(a * 255))
    return f"#{ri:02x}{gi:02x}{bi:02x}{ai:02x}"


def _box_dims(proto: dict[str, Any] | None) -> tuple[float, float]:
    if not proto:
        return 1.0, 1.0
    box = proto.get("selection_box") or proto.get("collision_box")
    if isinstance(box, list) and len(box) == 2:
        try:
            x0, y0 = float(box[0][0]), float(box[0][1])
            x1, y1 = float(box[1][0]), float(box[1][1])
            return round(max(0.4, abs(x1 - x0)), 3), round(max(0.4, abs(y1 - y0)), 3)
        except Exception:
            pass
    return 1.0, 1.0


def _belt_tier_color(name: str, proto: dict[str, Any] | None) -> str:
    """Choose a recognizable color for any vanilla or modded transport belt tier."""
    if proto and proto.get("map_color"):
        return color_to_rgb_hex(proto["map_color"])
    low = name.lower()
    if "turbo" in low or "mk04" in low or "ultimate" in low:
        return "#4ade80"
    if "express" in low or "blue" in low or "mk03" in low:
        return "#38bdf8"
    if "fast" in low or "red" in low or "mk02" in low:
        return "#f87171"
    if "space" in low:
        return "#e2e8f0"
    return "#facc15"


def _parse_wire_pt(pt: Any) -> list[float] | None:
    if isinstance(pt, (list, tuple)) and len(pt) >= 2:
        return [round(float(pt[0]), 3), round(float(pt[1]), 3)]
    if isinstance(pt, dict):
        return [round(float(pt.get("x", 0.0)), 3), round(float(pt.get("y", 0.0)), 3)]
    return None


def _parse_conn_point(cp: Any, default_w: list[float] | None = None) -> dict[str, list[float]]:
    dw = default_w or [0.0, 0.0]
    wire = cp.get("wire") if isinstance(cp, dict) else None
    shad = cp.get("shadow") if isinstance(cp, dict) else None
    out: dict[str, list[float]] = {}
    if isinstance(wire, dict):
        c_pt = _parse_wire_pt(wire.get("copper"))
        r_pt = _parse_wire_pt(wire.get("red"))
        g_pt = _parse_wire_pt(wire.get("green"))
        fallback = c_pt or r_pt or g_pt or dw
        out["c"] = c_pt or fallback
        out["r"] = r_pt or fallback
        out["g"] = g_pt or fallback
    else:
        out["c"] = dw
        out["r"] = dw
        out["g"] = dw
    if isinstance(shad, dict):
        sc = _parse_wire_pt(shad.get("copper"))
        sr = _parse_wire_pt(shad.get("red"))
        sg = _parse_wire_pt(shad.get("green"))
        sfb = sc or sr or sg
        if sfb:
            out["sc"] = sc or sfb
            out["sr"] = sr or sfb
            out["sg"] = sg or sfb
    return out


def _extract_pole_wire_anchors(proto: dict[str, Any] | None) -> list[dict[str, list[float]]] | None:
    """Extract per-wire-color (`r`, `g`, `c`) and shadow (`sr`, `sg`, `sc`) anchor offsets for each pole orientation."""
    if not proto:
        return None
    cps = proto.get("connection_points")
    if not isinstance(cps, list) or not cps:
        return None
    anchors = [_parse_conn_point(cp, [0.0, -1.0]) for cp in cps[:4]]
    return anchors if anchors else None


def _extract_entity_wire_points(proto: dict[str, Any] | None, etype: str) -> dict[str, Any] | None:
    """Extract exact wire + shadow anchor tables for poles, power-switches, combinators, and circuit connectors."""
    if not proto:
        return None
    if etype == "electric-pole":
        anchors = _extract_pole_wire_anchors(proto)
        return {"kind": "pole", "pts": anchors} if anchors else None
    if etype == "power-switch":
        return {
            "kind": "switch",
            "l": _parse_conn_point(proto.get("left_wire_connection_point")),
            "r": _parse_conn_point(proto.get("right_wire_connection_point")),
            "c": _parse_conn_point(proto.get("circuit_wire_connection_point")),
        }
    if etype in ("decider-combinator", "arithmetic-combinator", "selector-combinator"):
        icps = proto.get("input_connection_points")
        ocps = proto.get("output_connection_points")
        if isinstance(icps, list) and isinstance(ocps, list) and icps and ocps:
            return {
                "kind": "comb",
                "in": [_parse_conn_point(cp) for cp in icps[:4]],
                "out": [_parse_conn_point(cp) for cp in ocps[:4]],
            }
    # Generic circuit connector (`circuit_connector` in Factorio 2.0/2.1 or `circuit_wire_connection_point(s)`)
    cc = proto.get("circuit_connector")
    raw_pts: list[Any] = []
    if isinstance(cc, list):
        for entry in cc:
            if isinstance(entry, dict) and isinstance(entry.get("points"), dict):
                raw_pts.append(entry["points"])
    elif isinstance(cc, dict) and isinstance(cc.get("points"), dict):
        raw_pts.append(cc["points"])
    if not raw_pts:
        cwps = proto.get("circuit_wire_connection_points")
        if isinstance(cwps, list) and cwps:
            raw_pts = cwps
        elif isinstance(proto.get("circuit_wire_connection_point"), dict):
            raw_pts = [proto["circuit_wire_connection_point"]]
    if raw_pts:
        return {"kind": "cc", "pts": [_parse_conn_point(cp) for cp in raw_pts]}
    return None


def _compute_pole_dir_from_vectors(vecs: list[tuple[float, float]]) -> int:
    """Quantize connected wire vectors into Factorio's 4 pole directions (0, 4, 8, 12)."""
    if not vecs:
        return 0
    sx = 0.0
    sy = 0.0
    for dx, dy in vecs:
        if abs(dx) < 1e-6 and abs(dy) < 1e-6:
            continue
        ang = math.atan2(dy, dx)
        sx += math.cos(2.0 * ang)
        sy += math.sin(2.0 * ang)
    if abs(sx) < 1e-6 and abs(sy) < 1e-6:
        return 0
    mean_ang = 0.5 * math.atan2(sy, sx)  # in [-pi/2, pi/2]
    # cp[0] (d=0): E-W crossbar -> vertical wires (|ang| >= 3*pi/8)
    # cp[1] (d=4): NW-SE crossbar -> NE-SW wires (-3*pi/8 <= ang < -pi/8)
    # cp[2] (d=8): N-S crossbar -> horizontal wires (-pi/8 <= ang < pi/8)
    # cp[3] (d=12): NE-SW crossbar -> NW-SE wires (pi/8 <= ang < 3*pi/8)
    q = math.pi / 8.0
    if abs(mean_ang) >= 3.0 * q:
        return 0
    if mean_ang < -q:
        return 4
    if mean_ang < q:
        return 8
    return 12


def _storage_tank_has_fluid_window(proto: dict[str, Any] | None) -> bool:
    """Return True only when a storage tank defines a real non-empty window_bounding_box and fluid_background."""
    if not proto:
        return False
    wb = _parse_bbox(proto.get("window_bounding_box"))
    if not wb or abs(wb[2] - wb[0]) < 0.02 or abs(wb[3] - wb[1]) < 0.02:
        return False
    pics = proto.get("pictures") or {}
    fb = pics.get("fluid_background")
    if isinstance(fb, dict):
        fname = str(fb.get("filename") or "").lower()
        w = int(fb.get("width", 1))
        h = int(fb.get("height", 1))
        if w <= 2 or h <= 2 or "empty" in fname or "blank" in fname:
            return False
    return True


def _extract_icon_draw_spec(proto: dict[str, Any] | None) -> dict[str, Any] | None:
    if not proto:
        return None
    spec = proto.get("icon_draw_specification")
    if not isinstance(spec, dict):
        return None
    out: dict[str, Any] = {}
    if spec.get("scale") is not None:
        out["sc"] = round(float(spec["scale"]), 3)
    if spec.get("scale_for_many") is not None:
        out["sm"] = round(float(spec["scale_for_many"]), 3)
    sh = _parse_pos_xy(spec.get("shift"))
    if sh and (abs(sh[0]) > 1e-4 or abs(sh[1]) > 1e-4):
        out["sh"] = [round(sh[0], 3), round(sh[1], 3)]
    return out if out else None


def _is_heat_connectable_proto(etype: str, proto: dict[str, Any] | None) -> bool:
    if etype in ("heat-pipe", "reactor", "heat-interface"):
        return True
    if etype == "boiler":
        if not proto:
            return False
        es = proto.get("energy_source")
        return isinstance(es, dict) and es.get("type") == "heat"
    return False


def _extract_recipe_io(recipe_proto: dict[str, Any]) -> tuple[list[list[Any]], list[list[Any]]]:
    def parse_list(raw_list: Any) -> list[list[Any]]:
        out: list[list[Any]] = []
        if not isinstance(raw_list, list):
            return out
        for entry in raw_list:
            if isinstance(entry, dict):
                k = "fluid" if entry.get("type") == "fluid" else "item"
                n = entry.get("name")
                if not n:
                    continue
                if "amount" in entry:
                    amt = float(entry["amount"])
                elif "amount_min" in entry and "amount_max" in entry:
                    amt = 0.5 * (float(entry["amount_min"]) + float(entry["amount_max"]))
                else:
                    amt = 1.0
                prob = float(entry.get("probability", 1.0))
                out.append([k, n, round(amt * prob, 3)])
            elif isinstance(entry, list) and len(entry) >= 2:
                out.append(["item", str(entry[0]), round(float(entry[1]), 3)])
        return out

    ings = parse_list(recipe_proto.get("ingredients"))
    prods = parse_list(recipe_proto.get("results"))
    return ings, prods


def _find_entity_proto(data_raw: dict[str, Any], etype: str, ename: str) -> dict[str, Any] | None:
    cat = data_raw.get(etype)
    if isinstance(cat, dict) and ename in cat and isinstance(cat[ename], dict):
        return cat[ename]
    for cval in data_raw.values():
        if isinstance(cval, dict) and ename in cval and isinstance(cval[ename], dict):
            return cval[ename]
    return None


def _blend_pixel(base: tuple[int, int, int], overlay: tuple[int, int, int, int]) -> tuple[int, int, int]:
    a = overlay[3]
    if a >= 250:
        return (overlay[0], overlay[1], overlay[2])
    if a <= 0:
        return base
    inv = 255 - a
    return (
        (overlay[0] * a + base[0] * inv) // 255,
        (overlay[1] * a + base[1] * inv) // 255,
        (overlay[2] * a + base[2] * inv) // 255,
    )


@dataclass(frozen=True)
class CompileResult:
    compiled_dir: Path
    atlas_summary: BakeSummary
    mods_hash: str
    atlas_hash: str
    surfaces_count: int
    total_entities: int
    total_regions: int
    world_bytes: int


def compile_world(
    data_dir: Path | str,
    factorio_dir: Path | str,
    *,
    mods_dir: Path | str | None = None,
    force_bake: bool = False,
    progress: ProgressReporter | None = None,
) -> CompileResult:
    """Compile raw extraction (`data_dir/raw/`) into web-ready atlases, prototypes, and chunked regions."""
    prog = resolve_progress(progress)
    prog.step_start("build.map.scan", "Scan surfaces & placed entities", parent_id="build.map")
    data_root = Path(data_dir).resolve()
    raw_dir = data_root / "raw"
    world_raw = raw_dir / "world"
    meta_path = world_raw / "meta.json"
    data_raw_path = raw_dir / "data-raw-dump.json"

    if not meta_path.is_file():
        raise FileNotFoundError(f"Missing world meta.json: {meta_path}")
    if not data_raw_path.is_file():
        raise FileNotFoundError(f"Missing data-raw-dump.json: {data_raw_path}")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    data_raw = json.loads(data_raw_path.read_text(encoding="utf-8"))
    store_meta_path = data_root / "store.json"
    if not store_meta_path.is_file():
        store_meta_path = data_root / "extract_info.json"
    extract_info = json.loads(store_meta_path.read_text(encoding="utf-8")) if store_meta_path.is_file() else {}
    locales = _load_locales(raw_dir / "locale")
    icons_dir = raw_dir / "icons" if (raw_dir / "icons").is_dir() else None
    chart = _extract_chart_constants(data_raw)

    # Load recipe -> unlocking technologies from shared game_data.sqlite when available
    recipe_unlock_techs: dict[str, list[str]] = {}
    recipe_main_products: dict[str, str] = {}
    db_path = data_root / "game_data.sqlite"
    if db_path.is_file():
        try:
            conn = sqlite3.connect(db_path)
            for tname, rname in conn.execute("SELECT tech_name, recipe_name FROM tech_unlocks"):
                recipe_unlock_techs.setdefault(str(rname), []).append(str(tname))
            for rname, mp in conn.execute("SELECT name, main_product FROM recipes WHERE main_product IS NOT NULL"):
                if mp:
                    recipe_main_products[str(rname)] = str(mp)
            conn.close()
        except sqlite3.Error:
            pass

    mods_hash = str(extract_info.get("mods_hash", "unknown"))
    active_mods: dict[str, str] = meta.get("active_mods") or {}

    # Pass 1: Scan surfaces to discover placed entities, ghost entities, placed tiles, and referenced icons
    placed_entities: dict[str, str] = {}
    ghost_entities: dict[str, str] = {}
    used_rs_angles: dict[str, set[int]] = defaultdict(set)
    used_rs_sloped: dict[str, set[int]] = defaultdict(set)
    placed_tiles: set[str] = set()
    placed_decos: set[str] = set()
    ref_icons: set[tuple[str, str]] = set()
    ref_items: set[str] = set()
    ref_fluids: set[str] = set()
    ref_recipes: set[str] = set()
    ref_signals: set[str] = set()
    ref_qualities: set[str] = set()

    def register_signal(sig: Any) -> None:
        if not isinstance(sig, dict):
            return
        sname = sig.get("name")
        if not sname:
            return
        stype = sig.get("type") or "item"
        if stype == "item":
            ref_items.add(sname)
            ref_icons.add(("item", sname))
        elif stype == "fluid":
            ref_fluids.add(sname)
            ref_icons.add(("fluid", sname))
        elif stype == "virtual":
            ref_signals.add(sname)
            ref_icons.add(("virtual", sname))
        elif stype == "recipe":
            ref_recipes.add(sname)
            ref_icons.add(("recipe", sname))
        elif stype == "entity":
            ref_icons.add(("entity", sname))
        elif stype == "quality":
            ref_qualities.add(sname)
            ref_icons.add(("quality", sname))
        if sig.get("quality"):
            ref_qualities.add(str(sig["quality"]))
            ref_icons.add(("quality", str(sig["quality"])))

    def register_cb_signals(cb: dict[str, Any]) -> None:
        for k in ("a", "b", "o", "fin_sig", "wrk_sig", "ss_sig", "st_sig", "lim_sig", "cnt_sig", "pri_sig", "tmp_sig", "emp_sig", "sig", "idx_sig"):
            register_signal(cb.get(k))
        for ck in ("c_cond", "l_cond", "in_l", "in_r", "out_l", "out_r"):
            cond = cb.get(ck)
            if isinstance(cond, dict):
                register_signal(cond.get("a"))
                register_signal(cond.get("b"))
        for c in cb.get("conds") or []:
            if isinstance(c, dict):
                register_signal(c.get("a"))
                register_signal(c.get("b"))
        for arr_k in ("outs", "else_outs"):
            for o in cb.get(arr_k) or []:
                if isinstance(o, dict):
                    register_signal(o.get("sig"))
        for sec in cb.get("sec") or []:
            if isinstance(sec, dict):
                for lf in sec.get("flt") or []:
                    register_signal(lf)
        for rec in cb.get("recs") or []:
            if isinstance(rec, dict):
                register_signal(rec.get("icon"))
        for srow in cb.get("sigs") or []:
            if isinstance(srow, list) and len(srow) >= 2:
                stype = srow[2] if len(srow) >= 3 else "item"
                register_signal({"name": srow[0], "type": stype})

    surfaces_list = meta.get("surfaces") or []
    for surf_pos, sinfo in enumerate(surfaces_list, start=1):
        prog.step_update(
            "build.map.regions",
            detail=f"surface {surf_pos}/{len(surfaces_list)}: {sinfo.get('name', '?')}",
            completed=surf_pos - 1,
            total=len(surfaces_list),
        )
        sidx = sinfo["index"]
        for tname in sinfo.get("tile_palette") or []:
            placed_tiles.add(tname)
        for dname in sinfo.get("decorative_palette") or []:
            placed_decos.add(dname)
        for tg in sinfo.get("tags") or []:
            register_signal(tg.get("icon"))
        for seg in (sinfo.get("fluid_segments") or {}).values():
            if isinstance(seg, dict) and seg.get("name"):
                ref_fluids.add(seg["name"])
                ref_icons.add(("fluid", seg["name"]))
        for tr in sinfo.get("trains") or []:
            for it in tr.get("it") or []:
                ref_items.add(it[0])
                ref_icons.add(("item", it[0]))
                if len(it) > 2 and it[2]:
                    ref_qualities.add(it[2])
                    ref_icons.add(("quality", it[2]))
            for fn in (tr.get("fl") or {}).keys():
                ref_fluids.add(fn)
                ref_icons.add(("fluid", fn))

        ents_fp = world_raw / f"s{sidx}_entities.jsonl"
        if ents_fp.is_file():
            with ents_fp.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    e = json.loads(line)
                    en, et = e["n"], e["t"]
                    if et == "entity-ghost" and e.get("gn"):
                        gn = e["gn"]
                        gt = e.get("gt") or "simple-entity"
                        placed_entities[gn] = gt
                        ghost_entities[gn] = gt
                        ref_icons.add(("entity", gn))
                        eff_rs_name, eff_rs_type, eff_is_ghost = gn, gt, True
                    elif et == "tile-ghost" and e.get("gn"):
                        placed_tiles.add(e["gn"])
                        placed_entities[en] = et
                        eff_rs_name, eff_rs_type, eff_is_ghost = en, et, True
                    else:
                        placed_entities[en] = et
                        ref_icons.add(("entity", en))
                        eff_rs_name, eff_rs_type, eff_is_ghost = en, et, False
                    if eff_rs_type in ROLLING_STOCK_TYPES:
                        dd = e.get("dd")
                        if not eff_is_ghost and isinstance(dd, list) and len(dd) >= 3 and isinstance(dd[2], (int, float)):
                            rs_o = float(dd[2])
                            if len(dd) >= 4 and isinstance(dd[3], (int, float)) and 0.05 < float(dd[3]) < 2.95:
                                sl_idx = int(math.floor((((rs_o % 1.0) + 1.0) % 1.0) * 16.0 + 0.5)) % 16
                                used_rs_sloped[eff_rs_name].add(sl_idx)
                        elif e.get("o") is not None:
                            rs_o = float(e["o"])
                        else:
                            rs_o = float(e.get("d") or 0) / 16.0
                        norm_o = ((rs_o % 1.0) + 1.0) % 1.0
                        ridx_js = int(math.floor(norm_o * ROLLING_STOCK_ANGLES + 0.5)) % ROLLING_STOCK_ANGLES
                        ridx_py = int(round(norm_o * ROLLING_STOCK_ANGLES)) % ROLLING_STOCK_ANGLES
                        used_rs_angles[eff_rs_name].update((0, 16, 32, 48, ridx_js, ridx_py))
                        if eff_is_ghost:
                            used_rs_angles[eff_rs_name].add((ridx_js // 2) * 2)
                    if e.get("cg"):
                        ref_items.add(e["cg"])
                        ref_icons.add(("item", e["cg"]))
                    if e.get("it") and isinstance(e["it"], str):
                        ref_items.add(e["it"])
                        ref_icons.add(("item", e["it"]))
                    if e.get("ins") and isinstance(e["ins"], dict) and e["ins"].get("hs"):
                        ref_items.add(e["ins"]["hs"])
                        ref_icons.add(("item", e["ins"]["hs"]))
                        if e["ins"].get("hsq"):
                            ref_qualities.add(e["ins"]["hsq"])
                            ref_icons.add(("quality", e["ins"]["hsq"]))
                    for ireq_row in e.get("ireq") or []:
                        if isinstance(ireq_row, list) and ireq_row:
                            ref_items.add(ireq_row[0])
                            ref_icons.add(("item", ireq_row[0]))
                            if len(ireq_row) > 2:
                                ref_qualities.add(ireq_row[2])
                                ref_icons.add(("quality", ireq_row[2]))
                    if e.get("q"):
                        ref_qualities.add(e["q"])
                        ref_icons.add(("quality", e["q"]))
                    for rkey in ("rcp", "rcp_prev"):
                        rv = e.get(rkey)
                        if rv:
                            rn = rv[0] if isinstance(rv, list) else rv
                            if isinstance(rn, str) and rn:
                                ref_recipes.add(rn)
                                ref_icons.add(("recipe", rn))
                            if isinstance(rv, list) and len(rv) > 1 and isinstance(rv[1], str) and rv[1]:
                                ref_qualities.add(rv[1])
                                ref_icons.add(("quality", rv[1]))
                    if "inv" in e:
                        for inv in e["inv"].values():
                            for it in inv.get("it") or []:
                                ref_items.add(it[0])
                                ref_icons.add(("item", it[0]))
                                if len(it) > 2 and it[2]:
                                    ref_qualities.add(it[2])
                                    ref_icons.add(("quality", it[2]))
                            for sl in inv.get("sl") or []:
                                if isinstance(sl, list) and len(sl) >= 2 and isinstance(sl[1], str) and sl[1]:
                                    ref_items.add(sl[1])
                                    ref_icons.add(("item", sl[1]))
                                    if len(sl) > 3 and isinstance(sl[3], str) and sl[3]:
                                        ref_qualities.add(sl[3])
                                        ref_icons.add(("quality", sl[3]))
                            for flt in inv.get("flt") or []:
                                register_signal(flt)
                    if isinstance(e.get("inf"), dict):
                        for iflt in e["inf"].get("flt") or []:
                            if isinstance(iflt, dict) and iflt.get("name"):
                                ref_items.add(iflt["name"])
                                ref_icons.add(("item", iflt["name"]))
                                if iflt.get("quality"):
                                    ref_qualities.add(iflt["quality"])
                                    ref_icons.add(("quality", iflt["quality"]))
                    if isinstance(e.get("prx"), dict) and e["prx"].get("n"):
                        ref_icons.add(("entity", e["prx"]["n"]))
                    if "burn" in e and e["burn"].get("item"):
                        ref_items.add(e["burn"]["item"])
                        ref_icons.add(("item", e["burn"]["item"]))
                    for fl in e.get("fl") or []:
                        if fl.get("name"):
                            ref_fluids.add(fl["name"])
                            ref_icons.add(("fluid", fl["name"]))
                        if fl.get("filt"):
                            ref_fluids.add(fl["filt"])
                            ref_icons.add(("fluid", fl["filt"]))
                    for lp in e.get("logi") or []:
                        for sec in lp.get("sec") or []:
                            for lf in sec.get("flt") or []:
                                register_signal(lf)
                    if e.get("sfilt"):
                        sf = e["sfilt"]
                        sfn = sf[0] if isinstance(sf, list) else sf
                        ref_items.add(sfn)
                        ref_icons.add(("item", sfn))
                        if isinstance(sf, list) and len(sf) > 1 and sf[1]:
                            ref_qualities.add(sf[1])
                            ref_icons.add(("quality", sf[1]))
                    if e.get("sp_f"):
                        register_signal(e["sp_f"])
                    for flt in e.get("flt") or []:
                        register_signal(flt)
                    if e.get("ins") and e["ins"].get("flt"):
                        for flt in e["ins"]["flt"]:
                            register_signal(flt)
                    if e.get("bl"):
                        for row in e["bl"]:
                            for idx_i in range(1, len(row), 2):
                                nm = row[idx_i]
                                if isinstance(nm, str) and nm:
                                    ref_items.add(nm)
                                    ref_icons.add(("item", nm))
                    if e.get("cb"):
                        register_cb_signals(e["cb"])

    # Also register rich-text icons embedded in station names and tag text
    def register_richtext_icons(text: str) -> None:
        if not text or "[" not in text:
            return
        idx = 0
        while True:
            s = text.find("[", idx)
            if s == -1:
                break
            end = text.find("]", s)
            if end == -1:
                break
            token = text[s + 1 : end]
            idx = end + 1
            if "=" in token:
                kind, val = token.split("=", 1)
                val = val.split(",", 1)[0].strip()
                if kind in ("item", "fluid", "recipe", "entity", "quality"):
                    ref_icons.add((kind, val))
                    if kind == "item":
                        ref_items.add(val)
                    elif kind == "fluid":
                        ref_fluids.add(val)
                elif kind == "virtual-signal":
                    ref_icons.add(("virtual", val))
                    ref_signals.add(val)
                elif kind == "img" and "/" in val:
                    pkind, pname = val.split("/", 1)
                    if pkind == "virtual-signal":
                        pkind = "virtual"
                    if pkind in ("item", "fluid", "recipe", "entity", "virtual", "quality"):
                        ref_icons.add((pkind, pname))

    for sinfo in meta.get("surfaces") or []:
        for st in sinfo.get("stations") or []:
            register_richtext_icons(st.get("name", ""))
        for tg in sinfo.get("tags") or []:
            register_richtext_icons(tg.get("text", ""))

    # Include recipe ingredients/products icons for referenced recipes so inspector renders them nicely
    raw_recipes = data_raw.get("recipe") or {}
    recipes_proto_out: dict[str, dict[str, Any]] = {}
    for rn in sorted(ref_recipes):
        rp = raw_recipes.get(rn)
        loc = _lookup_locale(locales, ("recipe", "item", "fluid", "entity"), rn)
        if isinstance(rp, dict):
            ings, prods = _extract_recipe_io(rp)
            for k, n, _ in ings + prods:
                if k == "fluid":
                    ref_fluids.add(n)
                    ref_icons.add(("fluid", n))
                else:
                    ref_items.add(n)
                    ref_icons.add(("item", n))
            r_entry: dict[str, Any] = {
                "l": loc,
                "t": round(float(rp.get("energy_required", 0.5)), 3),
                "in": ings,
                "out": prods,
            }
            ut = sorted(set(recipe_unlock_techs.get(rn, ())))
            if ut:
                r_entry["ut"] = ut
            mp_name = rp.get("main_product") or recipe_main_products.get(rn)
            if isinstance(mp_name, str) and mp_name:
                r_entry["mp"] = mp_name
            recipes_proto_out[rn] = r_entry
        else:
            r_entry = {"l": loc, "t": 0.5, "in": [], "out": []}
            ut = sorted(set(recipe_unlock_techs.get(rn, ())))
            if ut:
                r_entry["ut"] = ut
            recipes_proto_out[rn] = r_entry

    # Also register fixed fluid filters declared on placed entity prototypes (e.g., boiler water/steam, offshore-pump)
    for ename, etype in placed_entities.items():
        proto_tmp = _find_entity_proto(data_raw, etype, ename)
        for fb in collect_entity_fluid_boxes(proto_tmp):
            ff = fb.get("filter")
            if isinstance(ff, str) and ff:
                ref_fluids.add(ff)
                ref_icons.add(("fluid", ff))

    # Resolve canonical shared WebP DOM icon paths for all referenced icons
    icon_registry = IconRegistry(icons_dir)
    icon_paths_map: dict[str, str] = {}
    for cat, name in sorted(ref_icons):
        resolved_webp = icon_registry.resolve_and_register(cat, name)
        if resolved_webp:
            icon_paths_map[f"{cat}:{name}"] = resolved_webp

    prog.step_done(
        "build.map.scan",
        detail=f"{len(placed_entities)} entity types, {len(placed_tiles)} tiles",
        status="done",
    )

    # Pass 2: Bake 64 px/tile entity sprites, ghost sprites, decoratives, tile swatches, and 32px/64px icons (cached!)
    effective_mods_dir = mods_dir if mods_dir is not None else extract_info.get("mods_dir")
    atlas_summary = bake_atlases(
        data_raw=data_raw,
        active_mods=active_mods,
        factorio_dir=factorio_dir,
        icons_dir=icons_dir,
        placed_entities=placed_entities,
        placed_tiles=placed_tiles,
        referenced_icons=ref_icons,
        cache_root=data_root / "atlas_cache",
        mods_hash=mods_hash,
        mods_dir=effective_mods_dir,
        ghost_entities=ghost_entities,
        placed_decoratives=placed_decos,
        used_rs_angles=dict(used_rs_angles),
        used_rs_sloped=dict(used_rs_sloped),
        force=force_bake,
        progress=progress,
    )
    prog.step_start(
        "build.map.regions",
        "Compile prototypes, regions & overviews",
        parent_id="build.map",
    )
    atlas_manifest_fp = atlas_summary.cache_dir / "atlas-manifest.json"
    atlas_fb_sprites: dict[str, list[dict[str, str]]] = {}
    if atlas_manifest_fp.is_file():
        try:
            atlas_fb_sprites = json.loads(atlas_manifest_fp.read_text(encoding="utf-8")).get("fb_sprites") or {}
        except Exception:
            atlas_fb_sprites = {}

    # Pass 3: Build compact `prototypes.json`
    entity_list: list[dict[str, Any]] = []
    entity_pid: dict[tuple[str, str], int] = {}
    entity_rgba: dict[int, tuple[int, int, int, int]] = {}
    entity_raw_proto: dict[int, dict[str, Any] | None] = {}
    entity_fluid_boxes: dict[int, list[dict[str, Any]]] = {}
    entity_pipe_cats: dict[int, frozenset[str]] = {}
    entity_pipe_draw_win: dict[int, bool] = {}
    entity_wire_pts: dict[int, dict[str, Any]] = {}
    entity_heat_conn: dict[int, bool] = {}

    for ename, etype in sorted(placed_entities.items()):
        pid = len(entity_list)
        entity_pid[(ename, etype)] = pid
        proto = _find_entity_proto(data_raw, etype, ename)
        entity_raw_proto[pid] = proto
        bw, bh = _box_dims(proto)
        rgba = _resolve_entity_color(proto, etype, chart)
        entity_rgba[pid] = rgba
        fbs = _extract_proto_fluid_boxes(proto, atlas_fb_sprites.get(ename))
        if fbs:
            entity_fluid_boxes[pid] = fbs
        if etype in PIPE_TYPES or etype == "pipe-to-ground":
            entity_pipe_cats[pid] = _extract_pipe_categories(proto)
        if etype in PIPE_TYPES:
            entity_pipe_draw_win[pid] = (proto.get("draw_window") is not False) if proto else True
        wpts = _extract_entity_wire_points(proto, etype)
        if wpts:
            entity_wire_pts[pid] = wpts
        entity_heat_conn[pid] = _is_heat_connectable_proto(etype, proto)

        entry: dict[str, Any] = {
            "n": ename,
            "t": etype,
            "l": _lookup_locale(locales, ("entity", "item"), ename),
            "bw": bw,
            "bh": bh,
            "c": _rgba_hex(rgba),
        }
        if etype in ("transport-belt", "underground-belt", "splitter", "lane-splitter", "loader", "loader-1x1", "linked-belt"):
            entry["bc"] = _belt_tier_color(ename, proto)
        if proto:
            if proto.get("crafting_speed"):
                entry["sp"] = round(float(proto["crafting_speed"]), 3)
            elif proto.get("mining_speed"):
                entry["sp"] = round(float(proto["mining_speed"]), 3)
            if proto.get("module_slots"):
                entry["ms"] = int(proto["module_slots"])
            ids = _extract_icon_draw_spec(proto)
            if ids:
                entry["ids"] = ids
            if etype == "electric-pole":
                anchors = _extract_pole_wire_anchors(proto)
                if anchors:
                    entry["wa"] = anchors
            if etype == "mining-drill":
                if proto.get("resource_searching_radius"):
                    entry["rr"] = round(float(proto["resource_searching_radius"]), 2)
                vtp = _parse_pos_xy(proto.get("vector_to_place_result"))
                if vtp:
                    entry["vtp"] = [round(vtp[0], 3), round(vtp[1], 3)]
            if etype in PIPE_TYPES:
                h_wb = _parse_bbox(proto.get("horizontal_window_bounding_box"))
                v_wb = _parse_bbox(proto.get("vertical_window_bounding_box"))
                if h_wb:
                    entry["h_wb"] = h_wb
                if v_wb:
                    entry["v_wb"] = v_wb
            if etype == "storage-tank":
                if _storage_tank_has_fluid_window(proto):
                    wb = _parse_bbox(proto.get("window_bounding_box"))
                    if wb:
                        entry["wb"] = wb
            if etype in ROLLING_STOCK_TYPES or etype == "train-stop" or etype in ("car", "spider-vehicle", "character"):
                raw_col = proto.get("color")
                if raw_col is not None:
                    dr, dg, db, da = normalize_color(raw_col)
                    entry["dc"] = [round(dr, 3), round(dg, 3), round(db, 3), round(da, 3)]
            if etype in ROLLING_STOCK_TYPES and proto.get("vertical_selection_shift") is not None:
                entry["vss"] = round(float(proto["vertical_selection_shift"]), 6)
            if etype == "tree":
                tcols = proto.get("colors")
                if isinstance(tcols, list) and tcols:
                    entry["tcols"] = [color_to_rgb_hex(c) for c in tcols]
            if etype == "resource":
                sc = proto.get("stage_counts")
                if isinstance(sc, list) and sc:
                    entry["sc"] = [int(v) for v in sc]
                stages = proto.get("stages") or {}
                sh = stages.get("sheet") if isinstance(stages, dict) else None
                if not isinstance(sh, dict) and isinstance(stages, dict) and isinstance(stages.get("sheets"), list) and stages["sheets"]:
                    sh = stages["sheets"][0]
                if isinstance(sh, dict):
                    fc = max(1, int(sh.get("frame_count", 1)))
                    vc = max(1, int(sh.get("variation_count", 1)))
                    entry["fc"] = fc
                    entry["vc"] = vc
                rvp = proto.get("randomize_visual_position")
                if rvp is None:
                    rvp = proto.get("map_grid") is not False and entry.get("fc", 1) > 1
                if rvp:
                    entry["rvp"] = True
        entity_list.append(entry)

    # Tile metadata (including Factorio 2.1 layer_group + layer transition priorities!)
    raw_tiles = data_raw.get("tile") or {}
    tiles_proto_out: dict[str, dict[str, Any]] = {}
    tile_rgba_by_name: dict[str, tuple[int, int, int]] = {}
    for tname in sorted(placed_tiles):
        tp = raw_tiles.get(tname) if isinstance(raw_tiles, dict) else None
        r, g, b, _ = normalize_color(tp.get("map_color") if isinstance(tp, dict) else None, (0.2, 0.25, 0.2, 1.0))
        rgb = (int(round(r * 255)), int(round(g * 255)), int(round(b * 255)))
        tile_rgba_by_name[tname] = rgb
        lg_name = (tp.get("layer_group") if isinstance(tp, dict) else None) or "ground-natural"
        lg_rank = TILE_LAYER_GROUP_RANK.get(str(lg_name), 3)
        ly_val = int(tp.get("layer", 0)) if isinstance(tp, dict) else 0
        t_entry: dict[str, Any] = {
            "l": _lookup_locale(locales, ("tile",), tname),
            "c": f"#{rgb[0]:02x}{rgb[1]:02x}{rgb[2]:02x}",
            "lg": lg_rank,
            "ly": ly_val,
            "pri": lg_rank * 1000 + ly_val,
        }
        if lg_rank == 1:
            t_entry["w"] = True
        if isinstance(tp, dict):
            if tp.get("transition_merges_with_tile"):
                t_entry["mg"] = str(tp["transition_merges_with_tile"])
            if tp.get("transition_overlay_layer_offset") is not None:
                t_entry["oo"] = int(tp["transition_overlay_layer_offset"])
            if tp.get("effect") == "water" and tp.get("effect_color_secondary") is not None:
                t_entry["ec2"] = color_to_rgb_hex(tp["effect_color_secondary"], "#4a7860")
        tiles_proto_out[tname] = t_entry

    # Fluids metadata (exact base_color + flow_color for pipe/tank window fill & inspector bars)
    raw_fluids = data_raw.get("fluid") or {}
    fluids_proto_out: dict[str, dict[str, Any]] = {}
    for fn in sorted(ref_fluids):
        fp = raw_fluids.get(fn) if isinstance(raw_fluids, dict) else None
        bc = "#38bdf8"
        fc = "#7dd3fc"
        bar_col = "#38bdf8"
        is_gas = False
        if isinstance(fp, dict):
            bc = color_to_rgb_hex(fp.get("base_color") if fp.get("base_color") is not None else fp.get("flow_color"), "#38bdf8")
            fc = color_to_rgb_hex(fp.get("flow_color") if fp.get("flow_color") is not None else fp.get("base_color"), bc)
            bar_col = bc if bc != "#000000" else color_to_rgb_hex(fp.get("flow_color"), "#475569")
            gas_t = fp.get("gas_temperature")
            def_t = fp.get("default_temperature", 15)
            is_gas = gas_t is not None and float(def_t) >= float(gas_t)
        f_entry: dict[str, Any] = {
            "l": _lookup_locale(locales, ("fluid",), fn),
            "c": bar_col,
            "bc": bc,
            "fc": fc,
        }
        if is_gas:
            f_entry["g"] = True
        fluids_proto_out[fn] = f_entry

    # Items metadata + integer ID table for compact belt-item encoding
    item_stack_sizes: dict[str, int] = {}
    for icat in _ITEM_PROTO_CATEGORIES:
        cat_map = data_raw.get(icat)
        if not isinstance(cat_map, dict):
            continue
        for iname_k, iproto in cat_map.items():
            if iname_k not in item_stack_sizes and isinstance(iproto, dict):
                raw_ss = iproto.get("stack_size")
                if isinstance(raw_ss, (int, float)) and not isinstance(raw_ss, bool) and raw_ss > 0:
                    item_stack_sizes[iname_k] = int(raw_ss)

    item_names_sorted = sorted(ref_items)
    item_id_map = {iname: idx for idx, iname in enumerate(item_names_sorted)}
    items_proto_out: dict[str, dict[str, Any]] = {}
    for iname in item_names_sorted:
        ientry: dict[str, Any] = {
            "l": _lookup_locale(locales, ("item", "entity", "recipe"), iname),
        }
        ss = item_stack_sizes.get(iname)
        if ss is not None:
            ientry["ss"] = ss
        items_proto_out[iname] = ientry

    # Virtual signals & qualities
    signals_proto_out = {
        sn: {"l": _lookup_locale(locales, ("virtual-signal",), sn)}
        for sn in sorted(ref_signals)
    }
    raw_qualities = data_raw.get("quality") or {}
    qualities_proto_out: dict[str, dict[str, Any]] = {}
    for qn in sorted(ref_qualities):
        qp = raw_qualities.get(qn) if isinstance(raw_qualities, dict) else None
        qualities_proto_out[qn] = {
            "l": _lookup_locale(locales, ("quality",), qn),
            "c": color_to_rgb_hex(qp.get("color") if isinstance(qp, dict) else None, "#94a3b8"),
        }

    chart_colors = {
        "red_wire": color_to_rgb_hex(chart.get("red_wire_color"), "#ef4444"),
        "green_wire": color_to_rgb_hex(chart.get("green_wire_color"), "#22c55e"),
        "copper_wire": color_to_rgb_hex(chart.get("copper_wire_color"), "#d97706"),
        "rail": color_to_rgb_hex(chart.get("rail_color"), "#94a3b8"),
        "elevated_rail": color_to_rgb_hex(chart.get("elevated_rail_color"), "#cbd5e1"),
        "rail_ramp": color_to_rgb_hex(chart.get("rail_ramp_color"), "#e2e8f0"),
        "entity_ghost": color_to_rgb_hex(chart.get("entity_ghost_color"), "#916191"),
    }
    gr, gg, gb, ga = normalize_color(chart.get("entity_ghost_color"), (0.57, 0.38, 0.57, 1.0))
    ghost_overview_rgba = (
        int(round(gr * 255)),
        int(round(gg * 255)),
        int(round(gb * 255)),
        int(round(ga * 255)),
    )

    # Decorative metadata (optimized-decorative prototypes placed on surfaces)
    raw_decos = data_raw.get("optimized-decorative") or {}
    decos_proto_out: dict[str, dict[str, Any]] = {}
    for dname in sorted(placed_decos):
        dp = raw_decos.get(dname) if isinstance(raw_decos, dict) else None
        rl = str(dp.get("render_layer", "decorative")) if isinstance(dp, dict) else "decorative"
        decos_proto_out[dname] = {"rl": rl}

    # Resource fluid requirements lookup (for distinguishing wet vs dry mining drills)
    raw_resources = data_raw.get("resource") or {}
    resource_requires_fluid: set[str] = set()
    if isinstance(raw_resources, dict):
        for rname, rproto in raw_resources.items():
            if isinstance(rproto, dict):
                minable = rproto.get("minable")
                if isinstance(minable, dict) and minable.get("required_fluid"):
                    resource_requires_fluid.add(rname)

    prototypes_payload = {
        "schema_version": 4,
        "mods_hash": mods_hash,
        "atlas_hash": atlas_summary.cache_hash,
        "entities": entity_list,
        "tiles": tiles_proto_out,
        "decoratives": decos_proto_out,
        "items": items_proto_out,
        "item_ids": item_names_sorted,
        "fluids": fluids_proto_out,
        "recipes": recipes_proto_out,
        "signals": signals_proto_out,
        "qualities": qualities_proto_out,
        "chart_colors": chart_colors,
        "icon_paths": icon_paths_map,
    }

    # Pass 4: Compile each surface into overview.webp, 256x256 regions, inspector chunks, and search.json
    compiled_dir = data_root / "compiled"
    if compiled_dir.exists():
        import shutil
        shutil.rmtree(compiled_dir)
    compiled_dir.mkdir(parents=True)

    (compiled_dir / "prototypes.json").write_text(
        json.dumps(prototypes_payload, separators=(",", ":")), encoding="utf-8"
    )
    (compiled_dir / "icon_refs.json").write_text(
        json.dumps(icon_registry.entries, separators=(",", ":")), encoding="utf-8"
    )

    surfaces_manifest: list[dict[str, Any]] = []
    total_entities = 0
    total_regions = 0

    surfaces_list = meta.get("surfaces") or []
    for surf_pos, sinfo in enumerate(surfaces_list, start=1):
        prog.step_update(
            "build.map.regions",
            detail=f"surface {surf_pos}/{len(surfaces_list)}: {sinfo.get('name', '?')}",
            completed=surf_pos - 1,
            total=len(surfaces_list),
        )
        sidx = sinfo["index"]
        sdir = compiled_dir / f"s{sidx}"
        sdir.mkdir(parents=True, exist_ok=True)

        wmin_x, wmin_y = int(sinfo["world_min"][0]), int(sinfo["world_min"][1])
        wmax_x, wmax_y = int(sinfo["world_max"][0]), int(sinfo["world_max"][1])
        world_w = max(1, wmax_x - wmin_x)
        world_h = max(1, wmax_y - wmin_y)

        # Pick overview raster scale (2 px/tile for smaller planets, 1 px/tile for large, capped at 4096)
        if max(world_w, world_h) <= 1536:
            ov_scale = 2.0
        elif max(world_w, world_h) <= 4096:
            ov_scale = 1.0
        else:
            ov_scale = 4096.0 / max(world_w, world_h)
        ov_w = max(1, int(math.ceil(world_w * ov_scale)))
        ov_h = max(1, int(math.ceil(world_h * ov_scale)))
        ov_img = Image.new("RGB", (ov_w, ov_h), (12, 16, 21))
        ov_px = ov_img.load()

        tile_palette: list[str] = sinfo.get("tile_palette") or []
        palette_rgb = [tile_rgba_by_name.get(tn, (45, 55, 45)) for tn in tile_palette]

        # Region buckets
        reg_chunks: dict[tuple[int, int], list[Any]] = defaultdict(list)
        reg_decos: dict[tuple[int, int], list[Any]] = defaultdict(list)
        reg_res: dict[tuple[int, int], list[Any]] = defaultdict(list)
        reg_trees: dict[tuple[int, int], list[Any]] = defaultdict(list)
        reg_ents: dict[tuple[int, int], list[Any]] = defaultdict(list)
        reg_wires: dict[tuple[int, int], list[Any]] = defaultdict(list)
        reg_details: dict[tuple[int, int], dict[str, Any]] = defaultdict(dict)

        # 4a. Tiles -> region buckets + overview raster
        tiles_fp = world_raw / f"s{sidx}_tiles.jsonl"
        if tiles_fp.is_file():
            with tiles_fp.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    ch = json.loads(line)
                    cx, cy = int(ch["cx"]), int(ch["cy"])
                    rle = ch["rle"]
                    rx = math.floor((cx * 32) / REGION_SIZE)
                    ry = math.floor((cy * 32) / REGION_SIZE)
                    reg_chunks[(rx, ry)].append([cx, cy, rle])

                    # Paint terrain onto overview image
                    ox = cx * 32 - wmin_x
                    oy = cy * 32 - wmin_y
                    idx = 0
                    for tid, cnt in rle:
                        rgb = palette_rgb[tid] if tid < len(palette_rgb) else (45, 55, 45)
                        end = idx + cnt
                        if ov_scale == 1.0:
                            for k in range(idx, end):
                                tx = ox + (k & 31)
                                ty = oy + (k >> 5)
                                if 0 <= tx < ov_w and 0 <= ty < ov_h:
                                    ov_px[tx, ty] = rgb
                        elif ov_scale == 2.0:
                            for k in range(idx, end):
                                tx = (ox + (k & 31)) * 2
                                ty = (oy + (k >> 5)) * 2
                                if 0 <= tx < ov_w - 1 and 0 <= ty < ov_h - 1:
                                    ov_px[tx, ty] = rgb
                                    ov_px[tx + 1, ty] = rgb
                                    ov_px[tx, ty + 1] = rgb
                                    ov_px[tx + 1, ty + 1] = rgb
                        else:
                            for k in range(idx, end):
                                tx = int((ox + (k & 31)) * ov_scale)
                                ty = int((oy + (k >> 5)) * ov_scale)
                                if 0 <= tx < ov_w and 0 <= ty < ov_h:
                                    ov_px[tx, ty] = rgb
                        idx = end

        # 4a-2. Natural decoratives -> region buckets
        decos_fp = world_raw / f"s{sidx}_decoratives.jsonl"
        if decos_fp.is_file():
            with decos_fp.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    dch = json.loads(line)
                    cx, cy = int(dch["cx"]), int(dch["cy"])
                    dflat = dch.get("d")
                    if not dflat:
                        continue
                    rx = math.floor((cx * 32) / REGION_SIZE)
                    ry = math.floor((cy * 32) / REGION_SIZE)
                    reg_decos[(rx, ry)].append([cx, cy, dflat])

        # 4b. Load raw entities & compute exact directional pipe/heat/wall connectivity + unit lookup for wires
        fluid_segments: dict[str, Any] = sinfo.get("fluid_segments") or {}
        trains_by_id_raw: dict[int, dict[str, Any]] = {
            int(tr["id"]): tr for tr in (sinfo.get("trains") or []) if "id" in tr
        }
        raw_ents: list[dict[str, Any]] = []
        unit_pos: dict[int, list[Any]] = {}
        # Unified real + ghost fluid connectivity maps (matching Factorio 2.1: real pipes visually connect to ghosts!)
        unified_pipe_cells: dict[tuple[int, int], set[str]] = defaultdict(set)
        ghost_pipe_cells: dict[tuple[int, int], set[str]] = defaultdict(set)
        unified_port_links: dict[tuple[tuple[int, int], tuple[int, int]], set[str]] = defaultdict(set)
        ghost_port_links: dict[tuple[tuple[int, int], tuple[int, int]], set[str]] = defaultdict(set)
        ptg_cells: dict[tuple[int, int], int] = {}
        resolved_ports_by_idx: dict[int, tuple[list[dict[str, Any]], list[dict[str, Any]]]] = {}
        # Fluid wagon positions (for pump-to-fluid-wagon loading arm detection) and inserter targets (cargo wagon open doors)
        fluid_wagon_boxes: list[tuple[float, float, float, float]] = []
        inserter_targets: list[tuple[float, float]] = []
        # Heat-pipes & walls keep real-only vs real+ghost split (walls/gates store directional connection bits N=1,E=2,S=4,W=8)
        heat_cells: set[tuple[int, int]] = set()
        wall_cells: dict[tuple[int, int], int] = {}
        all_heat_cells: set[tuple[int, int]] = set()
        all_wall_cells: dict[tuple[int, int], int] = {}
        ground_rail_cells: set[tuple[int, int]] = set()
        # Belt-connectable tile index (real & ghost) for Factorio 2.1 inserter lane-accurate drop arrows:
        # maps (gx, gy) -> (belt_dir4, belt_shape_char_or_None, is_ghost)
        belt_drop_cells: dict[tuple[int, int], tuple[int, str | None, bool]] = {}

        ents_fp = world_raw / f"s{sidx}_entities.jsonl"
        if ents_fp.is_file():
            with ents_fp.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    e = json.loads(line)
                    idx_ent = len(raw_ents)
                    raw_ents.append(e)
                    is_ghost = e["t"] == "entity-ghost" and bool(e.get("gn"))
                    eff_name = e["gn"] if is_ghost else e["n"]
                    eff_type = (e.get("gt") or "simple-entity") if is_ghost else e["t"]
                    ex, ey = float(e["x"]), float(e["y"])
                    ed = int(e.get("d", 0))
                    gx, gy = math.floor(ex), math.floor(ey)
                    pid_tmp = entity_pid.get((eff_name, eff_type), entity_pid.get((e["n"], e["t"]), 0))

                    if eff_type in PIPE_TYPES:
                        cats = entity_pipe_cats.get(pid_tmp, DEFAULT_CONN_CATS)
                        unified_pipe_cells[(gx, gy)].update(cats)
                        if is_ghost:
                            ghost_pipe_cells[(gx, gy)].update(cats)
                    elif eff_type == "pipe-to-ground":
                        d_card_tmp = (ed // 4) * 4
                        dx, dy = DIR4_VEC.get(d_card_tmp, (0, -1))
                        cats = entity_pipe_cats.get(pid_tmp, DEFAULT_CONN_CATS)
                        unified_port_links[((gx, gy), (gx + dx, gy + dy))].update(cats)
                        if is_ghost:
                            ghost_port_links[((gx, gy), (gx + dx, gy + dy))].update(cats)
                        else:
                            ptg_cells[(gx, gy)] = d_card_tmp
                    else:
                        proto_fbs = entity_fluid_boxes.get(pid_tmp) or []
                        has_fl_pc = any(isinstance(f, dict) and f.get("pc") for f in (e.get("fl") or []))
                        if proto_fbs or has_fl_pc:
                            act_ports, cov_ports = _resolve_entity_fluid_ports(
                                e,
                                eff_type,
                                ex,
                                ey,
                                ed,
                                bool(e.get("m")),
                                entity_raw_proto.get(pid_tmp),
                                proto_fbs,
                                fluid_segments,
                                raw_recipes,
                            )
                            if act_ports or cov_ports:
                                resolved_ports_by_idx[idx_ent] = (act_ports, cov_ports)
                            for pt in act_ports:
                                p_cell = (math.floor(pt["px"]), math.floor(pt["py"]))
                                t_cell = (math.floor(pt["tx"]), math.floor(pt["ty"]))
                                unified_port_links[(p_cell, t_cell)].update(pt["cats"])
                                if is_ghost:
                                    ghost_port_links[(p_cell, t_cell)].update(pt["cats"])
                        elif eff_type in FLUID_CONNECTABLE_TYPES and not entity_raw_proto.get(pid_tmp):
                            # Fallback when prototype metadata was completely omitted in synthetic tests
                            ep = entity_list[pid_tmp]
                            hw = max(0.5, ep["bw"] / 2.0)
                            hh = max(0.5, ep["bh"] / 2.0)
                            for cx_i in range(math.floor(ex - hw + 0.05), math.ceil(ex + hw - 0.05)):
                                for cy_i in range(math.floor(ey - hh + 0.05), math.ceil(ey + hh - 0.05)):
                                    unified_pipe_cells[(cx_i, cy_i)].update(DEFAULT_CONN_CATS)
                                    if is_ghost:
                                        ghost_pipe_cells[(cx_i, cy_i)].update(DEFAULT_CONN_CATS)

                    if entity_heat_conn.get(pid_tmp, False):
                        ep = entity_list[pid_tmp]
                        hw = max(0.5, ep["bw"] / 2.0)
                        hh = max(0.5, ep["bh"] / 2.0)
                        for cx_i in range(math.floor(ex - hw + 0.05), math.ceil(ex + hw - 0.05)):
                            for cy_i in range(math.floor(ey - hh + 0.05), math.ceil(ey + hh - 0.05)):
                                all_heat_cells.add((cx_i, cy_i))
                                if not is_ghost:
                                    heat_cells.add((cx_i, cy_i))

                    if eff_type in WALL_TYPES:
                        # Walls connect on all 4 sides (15); gates connect only along their wall axis (N/S=5 or E/W=10)
                        w_bits = 15 if eff_type == "wall" else (5 if (ed in (0, 8)) else 10)
                        all_wall_cells[(gx, gy)] = all_wall_cells.get((gx, gy), 0) | w_bits
                        if not is_ghost:
                            wall_cells[(gx, gy)] = wall_cells.get((gx, gy), 0) | w_bits
                    elif not is_ghost and eff_type in ("straight-rail", "legacy-straight-rail"):
                        for rx_i in range(math.floor(ex - 0.9), math.ceil(ex + 0.9)):
                            for ry_i in range(math.floor(ey - 0.9), math.ceil(ey + 0.9)):
                                ground_rail_cells.add((rx_i, ry_i))

                    if not is_ghost and eff_type == "fluid-wagon":
                        ori = float(e.get("o") or 0.0)
                        is_h = 0.125 <= (ori % 0.5) <= 0.375
                        hw_fw = 3.2 if is_h else 1.2
                        hh_fw = 1.2 if is_h else 3.2
                        fluid_wagon_boxes.append((ex - hw_fw, ey - hh_fw, ex + hw_fw, ey + hh_fw))
                    elif not is_ghost and eff_type == "inserter" and isinstance(e.get("ins"), dict):
                        if e["ins"].get("pu"):
                            inserter_targets.append((float(e["ins"]["pu"][0]), float(e["ins"]["pu"][1])))
                        if e["ins"].get("dr"):
                            inserter_targets.append((float(e["ins"]["dr"][0]), float(e["ins"]["dr"][1])))

                    if eff_type in BELT_DROP_TYPES:
                        b_dir = (ed // 4) * 4
                        raw_bs = e.get("bs") if eff_type == "transport-belt" else None
                        b_shape = raw_bs[0] if isinstance(raw_bs, str) and raw_bs[:1] in ("l", "r") else None
                        if eff_type == "splitter":
                            if b_dir in (0, 8):
                                b_cells = ((math.floor(ex - 0.5), math.floor(ey)), (math.floor(ex + 0.5), math.floor(ey)))
                            else:
                                b_cells = ((math.floor(ex), math.floor(ey - 0.5)), (math.floor(ex), math.floor(ey + 0.5)))
                        elif eff_type == "loader":
                            if b_dir in (0, 8):
                                b_cells = ((math.floor(ex), math.floor(ey - 0.5)), (math.floor(ex), math.floor(ey + 0.5)))
                            else:
                                b_cells = ((math.floor(ex - 0.5), math.floor(ey)), (math.floor(ex + 0.5), math.floor(ey)))
                        else:
                            b_cells = ((gx, gy),)
                        for bc in b_cells:
                            prev_bc = belt_drop_cells.get(bc)
                            if prev_bc is None or (not is_ghost and prev_bc[2]):
                                belt_drop_cells[bc] = (b_dir, b_shape, is_ghost)

                    if "u" in e:
                        unit_pos[int(e["u"])] = [ex, ey, pid_tmp, ed, eff_name, is_ghost, eff_type]

        # 4b-2. Precompute exact 4-bit pipe masks (real + ghost) and Factorio straight-pipe window runs
        pipe_mask_by_idx: dict[int, int] = {}
        pipe_grid: dict[tuple[int, int], tuple[int, int, bool]] = {}
        for idx_ent, e in enumerate(raw_ents):
            raw_et = e["t"]
            is_ghost = raw_et == "entity-ghost" and bool(e.get("gn"))
            en = e["gn"] if is_ghost else e["n"]
            et = (e.get("gt") or "simple-entity") if is_ghost else raw_et
            if et not in PIPE_TYPES:
                continue
            pid_tmp = entity_pid.get((en, et), entity_pid.get((e["n"], raw_et), 0))
            gx, gy = math.floor(float(e["x"])), math.floor(float(e["y"]))
            me = (gx, gy)
            cats = entity_pipe_cats.get(pid_tmp, DEFAULT_CONN_CATS)
            has_live_pm = (not is_ghost) and (e.get("pm") is not None)
            mask = int(e["pm"]) if has_live_pm else 0
            # When Factorio gave us an exact live pipe mask on a real pipe, only add connections toward GHOST neighbors
            # so two adjacent real pipes carrying incompatible fluids never falsely merge!
            pipe_lookup = ghost_pipe_cells if has_live_pm else unified_pipe_cells
            port_lookup = ghost_port_links if has_live_pm else unified_port_links
            for bit, (dx, dy) in ((1, (0, -1)), (2, (1, 0)), (4, (0, 1)), (8, (-1, 0))):
                if mask & bit:
                    continue
                nb = (gx + dx, gy + dy)
                nb_pipe_cats = pipe_lookup.get(nb)
                if nb_pipe_cats and not cats.isdisjoint(nb_pipe_cats):
                    mask |= bit
                    continue
                nb_link_cats = port_lookup.get((nb, me))
                if nb_link_cats and not cats.isdisjoint(nb_link_cats):
                    mask |= bit
            pipe_mask_by_idx[idx_ent] = mask
            pipe_grid[me] = (idx_ent, mask, entity_pipe_draw_win.get(pid_tmp, True))

        windowed_pipe_indices = _compute_windowed_pipe_indices(pipe_grid)

        # 4c. Wires -> compute electric pole orientations first, then emit exact anchor & shadow endpoints
        # Factorio 2.1 defines.wire_type is 1-based (copper=1, red=2, green=3); normalize to 0=red, 1=green, 2=copper!
        raw_wt = meta.get("wire_types")
        wt_to_canonical: dict[int, int] = {}
        name_to_canon = {"red": 0, "green": 1, "copper": 2}
        if isinstance(raw_wt, list):
            for idx_1, wname in enumerate(raw_wt, start=1):
                if wname in name_to_canon:
                    wt_to_canonical[idx_1] = name_to_canon[wname]
        elif isinstance(raw_wt, dict):
            for k_str, wname in raw_wt.items():
                if wname in name_to_canon:
                    try:
                        wt_to_canonical[int(k_str)] = name_to_canon[wname]
                    except ValueError:
                        pass

        # Map Factorio wire_connector_id integer -> semantic name (supports both meta table and Factorio 2.1 defaults)
        raw_wcids = meta.get("wire_connector_ids")
        wcid_name: dict[int, str] = {
            1: "circuit_red",
            2: "circuit_green",
            3: "combinator_input_red",
            4: "combinator_input_green",
            5: "combinator_output_red",
            6: "combinator_output_green",
            7: "pole_copper",
            8: "power_switch_left_copper",
            9: "power_switch_right_copper",
        }
        if isinstance(raw_wcids, list):
            for idx_1, cname in enumerate(raw_wcids, start=1):
                if isinstance(cname, str):
                    wcid_name[idx_1] = cname
        elif isinstance(raw_wcids, dict):
            for k_str, cname in raw_wcids.items():
                try:
                    wcid_name[int(k_str)] = str(cname)
                except ValueError:
                    pass

        raw_wires: list[tuple[int, int, int, int, int]] = []
        pole_copper_vecs: dict[int, list[tuple[float, float]]] = defaultdict(list)
        pole_any_vecs: dict[int, list[tuple[float, float]]] = defaultdict(list)
        wires_fp = world_raw / f"s{sidx}_wires.jsonl"
        if wires_fp.is_file():
            with wires_fp.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    u1, c1, u2, c2, wt_raw = json.loads(line)
                    wt = wt_to_canonical.get(int(wt_raw), int(wt_raw))
                    u1_i, c1_i, u2_i, c2_i = int(u1), int(c1), int(u2), int(c2)
                    raw_wires.append((u1_i, c1_i, u2_i, c2_i, wt))
                    p1 = unit_pos.get(u1_i)
                    p2 = unit_pos.get(u2_i)
                    if p1 and p2:
                        dx, dy = p2[0] - p1[0], p2[1] - p1[1]
                        if p1[6] == "electric-pole":
                            if wt == 2:
                                pole_copper_vecs[u1_i].append((dx, dy))
                            pole_any_vecs[u1_i].append((dx, dy))
                        if p2[6] == "electric-pole":
                            if wt == 2:
                                pole_copper_vecs[u2_i].append((-dx, -dy))
                            pole_any_vecs[u2_i].append((-dx, -dy))

        # Assign computed crossbar direction (0, 4, 8, 12) to every connected electric pole
        pole_dir_by_unit: dict[int, int] = {}
        for u_pole, up in unit_pos.items():
            if up[6] == "electric-pole":
                vecs = pole_copper_vecs.get(u_pole) or pole_any_vecs.get(u_pole)
                if vecs:
                    pd = _compute_pole_dir_from_vectors(vecs)
                    up[3] = pd
                    pole_dir_by_unit[u_pole] = pd

        def _resolve_wire_endpoint(
            x: float, y: float, pid_e: int, d_e: int, cid_e: int, wt_e: int
        ) -> tuple[float, float, float, float]:
            wkey = "r" if wt_e == 0 else ("g" if wt_e == 1 else "c")
            skey = "s" + wkey
            wpts = entity_wire_pts.get(pid_e)
            cp_dict: dict[str, list[float]] | None = None
            if wpts:
                kind = wpts["kind"]
                if kind == "pole":
                    pts = wpts["pts"]
                    cp_dict = pts[(d_e // 4) % len(pts)]
                elif kind == "switch":
                    cname = wcid_name.get(cid_e, "")
                    if "left" in cname:
                        cp_dict = wpts["l"]
                    elif "right" in cname:
                        cp_dict = wpts["r"]
                    else:
                        cp_dict = wpts["c"]
                elif kind == "comb":
                    cname = wcid_name.get(cid_e, "")
                    arr = wpts["out"] if "output" in cname else wpts["in"]
                    cp_dict = arr[(d_e // 4) % len(arr)]
                elif kind == "cc":
                    pts = wpts["pts"]
                    cp_dict = pts[(d_e // 4) % len(pts)] if len(pts) > 1 else pts[0]
            if cp_dict:
                off = cp_dict.get(wkey) or cp_dict.get("c") or [0.0, 0.0]
                soff = cp_dict.get(skey) or cp_dict.get("sc")
                wx_e, wy_e = round(x + off[0], 3), round(y + off[1], 3)
                if soff:
                    sx_e, sy_e = round(x + soff[0], 3), round(y + soff[1], 3)
                else:
                    sx_e, sy_e = round(x + off[0] + 0.35, 3), round(y + off[1] + 0.35, 3)
                return wx_e, wy_e, sx_e, sy_e
            return x, y, round(x + 0.25, 3), round(y + 0.25, 3)

        unit_wires: dict[int, list[list[Any]]] = defaultdict(list)
        for u1, c1, u2, c2, wt in raw_wires:
            p1 = unit_pos.get(u1)
            p2 = unit_pos.get(u2)
            if not p1 or not p2:
                continue
            x1, y1, pid1, d1, n1, g1, _et1 = p1
            x2, y2, pid2, d2, n2, g2, _et2 = p2
            wx1, wy1, sx1, sy1 = _resolve_wire_endpoint(x1, y1, pid1, d1, c1, wt)
            wx2, wy2, sx2, sy2 = _resolve_wire_endpoint(x2, y2, pid2, d2, c2, wt)

            wflags = 1 if (g1 or g2) else 0
            wrec = [wx1, wy1, wx2, wy2, int(wt), u1, u2, wflags, sx1, sy1, sx2, sy2]
            r1 = (math.floor(x1 / REGION_SIZE), math.floor(y1 / REGION_SIZE))
            r2 = (math.floor(x2 / REGION_SIZE), math.floor(y2 / REGION_SIZE))
            reg_wires[r1].append(wrec)
            if r2 != r1:
                reg_wires[r2].append(wrec)

            unit_wires[u1].append([u2, int(wt), round(wx2, 2), round(wy2, 2), n2, round(wx1, 2), round(wy1, 2)])
            unit_wires[u2].append([u1, int(wt), round(wx1, 2), round(wy1, 2), n1, round(wx2, 2), round(wy2, 2)])

        # 4d. Entities -> compact region tuples + detail payloads + search index + overview raster
        search_recipes: dict[str, dict[str, Any]] = {}
        search_items: dict[str, list[list[Any]]] = defaultdict(list)
        search_entities: dict[str, dict[str, Any]] = {}
        surface_roboports: list[list[float]] = []
        factory_count = 0

        # Draw order on overview: resources -> trees -> ground rails -> factory entities -> elevated rails
        ov_rail_draws: list[tuple[float, float, int, str, tuple[int, int, int, int]]] = []
        ov_elev_rail_draws: list[tuple[float, float, int, str, tuple[int, int, int, int]]] = []
        ov_factory_draws: list[tuple[float, float, float, float, tuple[int, int, int, int]]] = []
        ov_block = 2 if ov_scale == 2.0 else 1

        def _paint_ov_dot(wx: float, wy: float, col_rgba: tuple[int, int, int, int]) -> None:
            px = int((wx - wmin_x) * ov_scale)
            py = int((wy - wmin_y) * ov_scale)
            for oy_i in range(ov_block):
                py_i = py + oy_i
                if py_i < 0 or py_i >= ov_h:
                    continue
                for ox_i in range(ov_block):
                    px_i = px + ox_i
                    if 0 <= px_i < ov_w:
                        ov_px[px_i, py_i] = _blend_pixel(ov_px[px_i, py_i], col_rgba)

        for idx_ent, e in enumerate(raw_ents):
            raw_et = e["t"]
            is_ghost = raw_et == "entity-ghost" and bool(e.get("gn"))
            en = e["gn"] if is_ghost else e["n"]
            et = (e.get("gt") or "simple-entity") if is_ghost else raw_et
            pid = entity_pid.get((en, et), entity_pid.get((e["n"], raw_et), 0))
            ex, ey = float(e["x"]), float(e["y"])
            rx = math.floor(ex / REGION_SIZE)
            ry = math.floor(ey / REGION_SIZE)
            force_name = e.get("f")
            if raw_et == "entity-ghost":
                rgba = ghost_overview_rgba
            elif force_name and force_name not in ("player", "neutral"):
                rgba = _resolve_entity_color(entity_raw_proto.get(pid), et, chart, force_name=force_name)
            else:
                rgba = entity_rgba[pid]

            if not is_ghost and et == "resource":
                gv_res = int(e.get("gv", 0))
                if gv_res > 0:
                    reg_res[(rx, ry)].append([pid, ex, ey, int(e.get("amt", 0)), gv_res])
                else:
                    reg_res[(rx, ry)].append([pid, ex, ey, int(e.get("amt", 0))])
                _paint_ov_dot(ex, ey, rgba)
                continue

            if not is_ghost and et in ("tree", "plant"):
                gv_tr = int(e.get("gv", 0))
                tc_tr = int(e.get("tc", 0))
                ts_tr = int(e.get("ts", 0))
                tg_tr = int(e.get("tg", 0))
                if gv_tr or tc_tr or ts_tr or tg_tr:
                    reg_trees[(rx, ry)].append([pid, ex, ey, gv_tr, tc_tr, ts_tr, tg_tr])
                else:
                    reg_trees[(rx, ry)].append([pid, ex, ey])
                _paint_ov_dot(ex, ey, (rgba[0], rgba[1], rgba[2], min(rgba[3], 120)))
                continue

            factory_count += 1
            ep = entity_list[pid]
            u = int(e.get("u", 0))
            d = int(e.get("d", 0))

            # Use wire-derived crossbar orientation for connected electric poles
            if et == "electric-pole" and u in pole_dir_by_unit:
                d = pole_dir_by_unit[u]

            # Precompute exact 4-way neighbor mask (N=1, E=2, S=4, W=8) into `d` for pipes, heat-pipes & walls!
            if et in PIPE_TYPES:
                d = pipe_mask_by_idx.get(idx_ent, 0)
            elif et in HEAT_PIPE_TYPES:
                gx, gy = math.floor(ex), math.floor(ey)
                h_cells = all_heat_cells if is_ghost else heat_cells
                mask = 0
                if (gx, gy - 1) in h_cells: mask |= 1
                if (gx + 1, gy) in h_cells: mask |= 2
                if (gx, gy + 1) in h_cells: mask |= 4
                if (gx - 1, gy) in h_cells: mask |= 8
                d = mask
            elif et == "wall":
                gx, gy = math.floor(ex), math.floor(ey)
                w_cells = all_wall_cells if is_ghost else wall_cells
                mask = 0
                if w_cells.get((gx, gy - 1), 0) & 4: mask |= 1
                if w_cells.get((gx + 1, gy), 0) & 8: mask |= 2
                if w_cells.get((gx, gy + 1), 0) & 1: mask |= 4
                if w_cells.get((gx - 1, gy), 0) & 2: mask |= 8
                d = mask

            # Build lightweight visual `extra` for LOD 2 + Alt-mode rendering
            extra: dict[str, Any] = {}
            if et in PIPE_TYPES and idx_ent in windowed_pipe_indices:
                extra["pw"] = 1
            if e.get("rcp"):
                rn = e["rcp"][0] if isinstance(e["rcp"], list) else e["rcp"]
                rq = e["rcp"][1] if isinstance(e["rcp"], list) and len(e["rcp"]) > 1 else None
                if isinstance(rn, str) and rn:
                    extra["rcp"] = rn
                if isinstance(rq, str) and rq:
                    extra["rq"] = rq
            elif e.get("rcp_prev"):
                rn = e["rcp_prev"][0] if isinstance(e["rcp_prev"], list) else e["rcp_prev"]
                if isinstance(rn, str) and rn:
                    extra["rcp"] = rn

            # Primary item/fluid icon + up to 4 container items (`its`) for 2x2 Alt-mode grids
            if et in ("container", "logistic-container", "infinity-container", "linked-container", "cargo-wagon", "infinity-cargo-wagon", "cargo-landing-pad", "space-platform-hub"):
                chest_inv = (e.get("inv") or {}).get("chest")
                if chest_inv and chest_inv.get("it"):
                    sorted_its = sorted(chest_inv["it"], key=lambda x: -x[1])
                    top_it = sorted_its[0]
                    extra["it"] = f"item:{top_it[0]}"
                    if len(sorted_its) > 1 or (len(top_it) > 2 and top_it[2]):
                        extra["its"] = [
                            ([f"item:{row[0]}", row[2]] if len(row) > 2 and row[2] else f"item:{row[0]}")
                            for row in sorted_its[:4]
                        ]
                    if u:
                        for it_row in chest_inv["it"]:
                            search_items[it_row[0]].append([round(ex, 1), round(ey, 1), u, pid, int(it_row[1])])
                elif e.get("sfilt"):
                    sf = e["sfilt"][0] if isinstance(e["sfilt"], list) else e["sfilt"]
                    extra["it"] = f"item:{sf}"
                elif e.get("logi"):
                    # Show up to 4 requested items on empty requester chests
                    req_its: list[Any] = []
                    seen_req: set[str] = set()
                    for lp in e["logi"]:
                        for sec in lp.get("sec") or []:
                            for f0 in sec.get("flt") or []:
                                ik = f"{f0.get('type', 'item')}:{f0['name']}"
                                if ik not in seen_req:
                                    seen_req.add(ik)
                                    req_its.append([ik, f0["quality"]] if f0.get("quality") else ik)
                                    if len(req_its) >= 4:
                                        break
                            if len(req_its) >= 4:
                                break
                        if len(req_its) >= 4:
                            break
                    if req_its:
                        first_req = req_its[0]
                        extra["it"] = first_req[0] if isinstance(first_req, list) else first_req
                        if len(req_its) > 1 or isinstance(first_req, list):
                            extra["its"] = req_its
            elif et == "lab":
                lab_inv = (e.get("inv") or {}).get("in")
                if lab_inv and lab_inv.get("it"):
                    sorted_packs = sorted(lab_inv["it"], key=lambda x: -x[1])
                    extra["its"] = [
                        ([f"item:{row[0]}", row[2]] if len(row) > 2 and row[2] else f"item:{row[0]}")
                        for row in sorted_packs[:6]
                    ]
            elif et in ("ammo-turret", "artillery-turret", "artillery-wagon"):
                ammo_inv = (e.get("inv") or {}).get("ammo")
                if ammo_inv and ammo_inv.get("it"):
                    top_ammo = max(ammo_inv["it"], key=lambda x: x[1])
                    extra["it"] = f"item:{top_ammo[0]}"
            elif et == "item-entity" and e.get("it"):
                extra["it"] = f"item:{e['it']}"
            elif et == "tile-ghost" and e.get("gn"):
                extra["gn"] = e["gn"]
            elif et in ("storage-tank", "pipe", "infinity-pipe", "pipe-to-ground", "pump", "valve", "fluid-wagon"):
                fl_name = None
                fl_amt = 0.0
                fl_cap = 0.0
                for fl in e.get("fl") or []:
                    if fl.get("name"):
                        fl_name = fl["name"]
                        fl_amt = float(fl.get("amt", 0))
                        fl_cap = float(fl.get("cap", 0))
                        break
                    if fl.get("seg") is not None:
                        seg = fluid_segments.get(str(fl["seg"]))
                        if seg and seg.get("name"):
                            fl_name = seg["name"]
                            fl_amt = float(seg.get("amt", 0))
                            fl_cap = float(seg.get("cap", 0))
                            break
                    if fl.get("filt"):
                        fl_name = fl["filt"]
                        fl_cap = float(fl.get("cap", 0))
                if fl_name:
                    extra["fl"] = fl_name
                    if et in ("storage-tank", "pipe", "infinity-pipe") and fl_amt > 0:
                        frac = (fl_amt / fl_cap) if fl_cap > 0 else 1.0
                        extra["fl_f"] = round(max(0.01, min(1.0, frac)), 2)
                    if et == "storage-tank" and u and fl_amt > 0:
                        search_items[f"fluid:{fl_name}"].append([round(ex, 1), round(ey, 1), u, pid, int(round(fl_amt))])

                if et == "pipe-to-ground":
                    ptg_c = e.get("ptg_c")
                    d_card = (d // 4) * 4
                    dx, dy = DIR4_VEC.get(d_card, (0, -1))
                    gx, gy = math.floor(ex), math.floor(ey)
                    t_cell = (gx + dx, gy + dy)
                    # Visually verified in Factorio 2.1.25 refshots: pipe-to-grounds show their fluid icon;
                    # when two pipe-to-grounds meet directly face-to-face, suppress the N/W half so only 1 icon draws!
                    suppress_pair_half = (not is_ghost) and d_card in (0, 12) and ptg_cells.get(t_cell) == ((d_card + 8) & 15)
                    if fl_name and not suppress_pair_half:
                        extra["ptg_ic"] = 1
                    # Unconnected surface port cover on pipe-to-ground
                    cats = entity_pipe_cats.get(pid, DEFAULT_CONN_CATS)
                    surf_conn = bool(ptg_c is not None and (int(ptg_c) & 1))
                    if not surf_conn:
                        nb_p = unified_pipe_cells.get(t_cell)
                        nb_l = unified_port_links.get((t_cell, (gx, gy)))
                        if (nb_p and not cats.isdisjoint(nb_p)) or (nb_l and not cats.isdisjoint(nb_l)):
                            surf_conn = True
                    fbs_ptg = entity_fluid_boxes.get(pid)
                    if not surf_conn and fbs_ptg and fbs_ptg[0].get("pc"):
                        ptg_sdo = -1 if d_card == 0 else 0
                        extra["fc"] = [[dx, dy, d_card, 1, fbs_ptg[0]["pc"], ptg_sdo]]

            # Building fluid port Alt-mode indicators (`fp`) and static `pipe_picture` / `pipe_covers` (`fc`)
            if idx_ent in resolved_ports_by_idx:
                act_ports, cov_ports = resolved_ports_by_idx[idx_ent]
                mirror = bool(e.get("m"))
                fp_out: list[list[Any]] = []
                fc_out: list[list[Any]] = []

                def _port_is_connected(pt: dict[str, Any]) -> bool:
                    if pt["conn_live"]:
                        return True
                    p_cell = (math.floor(pt["px"]), math.floor(pt["py"]))
                    t_cell = (math.floor(pt["tx"]), math.floor(pt["ty"]))
                    cats = pt["cats"]
                    nb_p = unified_pipe_cells.get(t_cell)
                    if nb_p and not cats.isdisjoint(nb_p):
                        return True
                    nb_l = unified_port_links.get((t_cell, p_cell))
                    if nb_l and not cats.isdisjoint(nb_l):
                        return True
                    return False

                # Mining drills only show fluid ports (and wet_mining_graphics_set) when mining a fluid-requiring resource
                # OR when their fluid box actually holds a fluid/segment fluid (adjacent dry coal drills connect empty boxes!).
                drill_is_wet = False
                if et == "mining-drill":
                    mt_name = e.get("mt")
                    has_drill_fluid = any(bool(pt.get("fluid")) for pt in act_ports)
                    drill_is_wet = (
                        (isinstance(mt_name, str) and mt_name in resource_requires_fluid)
                        or has_drill_fluid
                    )
                    if drill_is_wet:
                        extra["wet"] = 1

                show_port_icons = et in FLUID_PORT_ICON_TYPES
                for pt in act_ports:
                    out_dir = pt["out_dir"]
                    if not pt["hide"] and (et != "mining-drill" or drill_is_wet):
                        port_fl = pt["fluid"] if show_port_icons else None
                        fp_out.append([
                            round(pt["px"] - ex, 3),
                            round(pt["py"] - ey, 3),
                            out_dir,
                            pt["flow"],
                            port_fl,
                        ])
                    fb_meta = pt["fb"]
                    if fb_meta:
                        is_conn = _port_is_connected(pt)
                        sdo = fb_meta["sdo"].get(out_dir, 0)
                        tx_rel = round(pt["tx"] - ex, 3)
                        ty_rel = round(pt["ty"] - ey, 3)
                        pp_id = (fb_meta["mpp"] if mirror and fb_meta.get("mpp") else fb_meta.get("pp"))
                        pp_sdo = -1 if (out_dir == 0 and sdo == 0) else sdo
                        if pp_id and (not fb_meta["draw_only_conn"] or is_conn):
                            fc_out.append([tx_rel, ty_rel, out_dir, 0, pp_id, pp_sdo])
                        if not is_conn and fb_meta.get("pc"):
                            cov_sdo = -1 if (out_dir == 0 and sdo == 0) else sdo
                            fc_out.append([tx_rel, ty_rel, out_dir, 1, fb_meta["pc"], cov_sdo])

                for pt in cov_ports:
                    fb_meta = pt["fb"]
                    if fb_meta and fb_meta.get("pc") and not _port_is_connected(pt):
                        out_dir = pt["out_dir"]
                        sdo = fb_meta["sdo"].get(out_dir, 0)
                        cov_sdo = -1 if (out_dir == 0 and sdo == 0) else sdo
                        fc_out.append([
                            round(pt["tx"] - ex, 3),
                            round(pt["ty"] - ey, 3),
                            out_dir,
                            1,
                            fb_meta["pc"],
                            cov_sdo,
                        ])

                if fp_out:
                    extra["fp"] = fp_out
                if fc_out:
                    extra["fc"] = fc_out

            # Burner fuel corner badge for burner machines (e.g. stone-furnace, burner-inserter, Py burner crafters)
            if not is_ghost and et in ("assembling-machine", "furnace", "boiler", "mining-drill", "burner-generator"):
                burn = e.get("burn")
                if isinstance(burn, dict) and burn.get("item"):
                    extra["fu"] = burn["item"]
                else:
                    fuel_inv = (e.get("inv") or {}).get("fuel")
                    if fuel_inv and fuel_inv.get("it"):
                        extra["fu"] = fuel_inv["it"][0][0]

            # Module items for Alt-mode slots (real module icons + quality)
            mod_inv = (e.get("inv") or {}).get("mod")
            if mod_inv and mod_inv.get("it"):
                mods_flat: list[Any] = []
                for it_row in mod_inv["it"]:
                    mval = [it_row[0], it_row[2]] if len(it_row) > 2 and it_row[2] else it_row[0]
                    mods_flat.extend([mval] * min(int(it_row[1]), 12))
                if mods_flat:
                    extra["mods"] = mods_flat[:12]

            if et == "gate" and (math.floor(ex), math.floor(ey)) in ground_rail_cells:
                extra["gr"] = 1
            if e.get("bs"):
                extra["bs"] = e["bs"][0]  # 'l' or 'r'
            if e.get("ug"):
                extra["ug"] = e["ug"][0]  # 'i' or 'o'
            if e.get("ld_t"):
                extra["ld_t"] = e["ld_t"][0]  # 'i' or 'o'
            if e.get("bl"):
                bl_compact: list[list[int]] = []
                for row in e["bl"]:
                    if len(row) >= 3:
                        crow = [int(row[0])]
                        for idx_i in range(1, len(row) - 1, 2):
                            iid = item_id_map.get(row[idx_i])
                            if iid is not None:
                                crow.append(iid)
                                crow.append(int(row[idx_i + 1]))
                        if len(crow) > 1:
                            bl_compact.append(crow)
                if bl_compact:
                    extra["bl"] = bl_compact
            if e.get("bls"):
                extra["bls"] = e["bls"]
            if e.get("sp_in") or e.get("sp_out") or e.get("sp_f"):
                sp_f = e.get("sp_f")
                extra["sp"] = [
                    e.get("sp_in", "")[:1],
                    e.get("sp_out", "")[:1],
                    sp_f["name"] if isinstance(sp_f, dict) else None,
                    sp_f.get("quality") if isinstance(sp_f, dict) else None,
                ]
            if e.get("ins"):
                ins = e["ins"]
                if ins.get("pu") and ins.get("dr"):
                    dr_x, dr_y = float(ins["dr"][0]), float(ins["dr"][1])
                    b_cell = belt_drop_cells.get((math.floor(dr_x), math.floor(dr_y)))
                    if b_cell is not None:
                        tx, ty = _resolve_inserter_belt_drop(dr_x, dr_y, bool(e.get("m")), b_cell[0], b_cell[1])
                        extra["ins"] = [ins["pu"][0], ins["pu"][1], ins["dr"][0], ins["dr"][1], tx, ty]
                    else:
                        extra["ins"] = [ins["pu"][0], ins["pu"][1], ins["dr"][0], ins["dr"][1]]
                if ins.get("hp"):
                    extra["hp"] = ins["hp"]
                if ins.get("hs"):
                    extra["hs"] = ins["hs"]
                    if ins.get("hsq"):
                        extra["hsq"] = ins["hsq"]
                if ins.get("flt"):
                    extra["it"] = f"item:{ins['flt'][0]['name']}"
                    extra["flt"] = [f["name"] for f in ins["flt"][:5] if isinstance(f, dict) and f.get("name")]
                    if ins.get("fm") == "blacklist":
                        extra["bl_f"] = 1
            if e.get("o") is not None:
                extra["o"] = e["o"]
            if e.get("dd") is not None:
                extra["dd"] = e["dd"]
            if e.get("col"):
                extra["col"] = _color_to_rgba_hex(e["col"])
            if e.get("bn"):
                extra["bn"] = e["bn"]
            if e.get("tid") is not None:
                extra["tid"] = e["tid"]
            if e.get("q"):
                extra["q"] = e["q"]
            if e.get("gv"):
                extra["gv"] = int(e["gv"])
            if e.get("co"):
                extra["co"] = e["co"]
            if e.get("cg"):
                extra["cg"] = e["cg"]
            if e.get("arm"):
                extra["arm"] = e["arm"]
            if e.get("sst") is not None:
                extra["sst"] = SIGNAL_STATE_CODE.get(str(e["sst"]), 0)
            if e.get("rl"):
                extra["rl"] = int(e["rl"])
            if e.get("ps"):
                extra["ps"] = 1
                extra["wk"] = 1

            # Combinator operator glyph for screen & Alt-mode display
            cb_raw = e.get("cb")
            if isinstance(cb_raw, dict):
                if et == "arithmetic-combinator" and cb_raw.get("op"):
                    extra["op"] = str(cb_raw["op"])
                elif et == "decider-combinator":
                    conds = cb_raw.get("conds")
                    if isinstance(conds, list) and conds and isinstance(conds[0], dict) and conds[0].get("cmp"):
                        extra["op"] = str(conds[0]["cmp"])
                    elif cb_raw.get("cmp"):
                        extra["op"] = str(cb_raw["cmp"])
                elif et == "selector-combinator" and cb_raw.get("op"):
                    extra["op"] = str(cb_raw["op"])

            # Docked pump-to-fluid-wagon loading arm detection
            if not is_ghost and et == "pump" and fluid_wagon_boxes:
                d_card = (d // 4) * 4
                pdx, pdy = DIR4_VEC.get(d_card, (0, -1))
                # Pump reaches ~1.5 tiles ahead (output) or behind (input) onto adjacent fluid-wagon track
                for mult in (1.5, -1.5):
                    px_chk = ex + pdx * mult
                    py_chk = ey + pdy * mult
                    for bx0, by0, bx1, by1 in fluid_wagon_boxes:
                        if bx0 <= px_chk <= bx1 and by0 <= py_chk <= by1:
                            extra["pwg"] = 1
                            break
                    if "pwg" in extra:
                        break

            # Docked cargo-wagon open doors detection
            if not is_ghost and et == "cargo-wagon":
                tid_val = e.get("tid")
                tr_info = trains_by_id_raw.get(int(tid_val)) if tid_val is not None else None
                if tr_info and tr_info.get("state") == "wait_station":
                    extra["cwo"] = 1

            # Status bitmask flags + active/working flag for sprite selection
            st = e.get("st")
            if not is_ghost and st == "working":
                extra["wk"] = 1
            elif not is_ghost and et == "lamp" and st == "normal":
                # Lamp active state if powered/lit (daytime=0 -> lamps off unless always_on; keep detail)
                pass
            flags = 0
            if e.get("m"):
                flags |= 1
            if raw_et == "entity-ghost":
                flags |= 2
            if st in WARN_STATUSES:
                flags |= 16
                extra["st"] = st
            elif st in ERROR_STATUSES:
                flags |= 32
                extra["st"] = st

            # Build rich inspector payload (only for entities with meaningful state)
            detail: dict[str, Any] = {}
            for dk in (
                "st", "q", "f", "gn", "gt", "ireq", "col",
                "rcp", "rcp_prev", "cs", "cp", "bp", "pf", "eff", "bcn", "rp", "rss",
                "inv", "burn", "fl", "logi", "sfilt", "rfb", "inf", "lid", "prx", "robo",
                "ug", "ug_u", "ptg_u", "sp_in", "sp_out", "sp_f", "ld_t", "fm", "flt", "ins",
                "mt", "en", "ecap", "tmp", "bn", "tl", "tc", "tp", "tid", "cb", "sst", "ps", "cg", "arm",
            ):
                if dk in e:
                    if dk == "fl" and isinstance(e["fl"], list):
                        is_pipe_like = et in PIPE_TYPES or et == "pipe-to-ground"
                        clean_fl = [
                            {fk: fv for fk, fv in frow.items() if fk != "pc"}
                            for frow in e["fl"]
                            if isinstance(frow, dict)
                            and (
                                frow.get("name")
                                or frow.get("filt")
                                or frow.get("seg") is not None
                                or (not is_pipe_like and (frow.get("cap") or 0) > 0)
                            )
                        ]
                        if clean_fl:
                            detail["fl"] = clean_fl
                    else:
                        detail[dk] = e[dk]
            if u and u in unit_wires:
                detail["wires"] = unit_wires[u]
                flags |= 8

            # Skip saving trivial detail entries (plain belts/rails/walls with only status="normal"/"working")
            is_trivial = (
                not is_ghost
                and et in ("transport-belt", "straight-rail", "curved-rail-a", "curved-rail-b", "half-diagonal-rail",
                       "elevated-straight-rail", "elevated-curved-rail-a", "elevated-curved-rail-b", "elevated-half-diagonal-rail",
                       "wall", "simple-entity", "cliff", "corpse", "rail-remnants", "fish", "item-entity")
                and (not detail or set(detail.keys()) <= {"st"})
            )
            if u and detail and not is_trivial:
                reg_details[(rx, ry)][str(u)] = detail
                flags |= 4

            reg_ents[(rx, ry)].append([u, pid, ex, ey, d, flags, extra if extra else None])

            if not is_ghost and et == "roboport":
                robo_live = e.get("robo") if isinstance(e.get("robo"), dict) else None
                raw_rp = entity_raw_proto.get(pid) or {}
                lr_val = float(robo_live.get("lr")) if (robo_live and robo_live.get("lr") is not None) else float(raw_rp.get("logistics_radius") or 0)
                cr_val = float(robo_live.get("cr")) if (robo_live and robo_live.get("cr") is not None) else float(raw_rp.get("construction_radius") or 0)
                if lr_val > 0 or cr_val > 0:
                    surface_roboports.append([round(ex, 1), round(ey, 1), round(lr_val, 1), round(cr_val, 1)])

            # Update search indices
            if extra.get("rcp") and u:
                rn = extra["rcp"]
                sr = search_recipes.get(rn)
                if sr is None:
                    sr = {"c": 0, "locs": []}
                    search_recipes[rn] = sr
                sr["c"] += 1
                if len(sr["locs"]) < 150:
                    sr["locs"].append([round(ex, 1), round(ey, 1), u, pid])

            if et not in ("transport-belt", "straight-rail", "curved-rail-a", "curved-rail-b", "half-diagonal-rail", "wall", "pipe", "pipe-to-ground", "simple-entity", "corpse", "rail-remnants", "fish", "item-entity", "tile-ghost"):
                se = search_entities.get(en)
                if se is None:
                    se = {"c": 0, "pid": pid, "locs": []}
                    search_entities[en] = se
                se["c"] += 1
                if u and len(se["locs"]) < 60:
                    se["locs"].append([round(ex, 1), round(ey, 1), u])

            # Queue overview pixel footprint (skip transient flying robots, corpses, fish, dropped items; draw elevated rails above buildings!)
            if not is_ghost and et in ("construction-robot", "logistic-robot", "corpse", "rail-remnants", "fish", "item-entity", "tile-ghost"):
                pass
            elif et in RAIL_TYPES:
                if et.startswith("elevated-") or et == "rail-ramp":
                    ov_elev_rail_draws.append((ex, ey, d, et, rgba))
                else:
                    ov_rail_draws.append((ex, ey, d, et, rgba))
            else:
                bw, bh = ep["bw"], ep["bh"]
                orient = e.get("o")
                if et in ("locomotive", "cargo-wagon", "fluid-wagon", "artillery-wagon", "infinity-cargo-wagon") and orient is not None:
                    if 0.125 <= (float(orient) % 0.5) <= 0.375:
                        bw, bh = bh, bw
                elif d in (4, 12):
                    bw, bh = bh, bw
                ov_factory_draws.append((ex, ey, bw, bh, rgba))

        def _draw_ov_rails(rails_list: list[tuple[float, float, int, str, tuple[int, int, int, int]]]) -> None:
            if not rails_list:
                return
            ov_draw = ImageDraw.Draw(ov_img)
            rail_w = max(1, int(round(1.6 * ov_scale)))
            for ex, ey, d_rail, et_rail, rgba in rails_list:
                cx = (ex - wmin_x) * ov_scale
                cy = (ey - wmin_y) * ov_scale
                # Factorio dir 0 = North-South (vertical), 4 = East-West (horizontal), 2 = NE-SW, etc.
                # Half-diagonal & curved rails use 16-way angles (d * pi / 8)
                ang = (d_rail * math.pi) / 8.0
                if et_rail == "rail-ramp":
                    half_len = 7.5 * ov_scale
                elif "curved-rail" in et_rail:
                    half_len = 2.6 * ov_scale
                elif "half-diagonal" in et_rail:
                    half_len = 2.2 * ov_scale
                else:
                    half_len = 1.8 * ov_scale
                dx = math.sin(ang) * half_len
                dy = -math.cos(ang) * half_len
                ov_draw.line([(cx - dx, cy - dy), (cx + dx, cy + dy)], fill=(rgba[0], rgba[1], rgba[2]), width=rail_w)

        # Paint ground rails -> factory buildings -> elevated rails on top!
        _draw_ov_rails(ov_rail_draws)

        for ex, ey, bw, bh, rgba in ov_factory_draws:
            x0 = max(0, int((ex - bw / 2.0 - wmin_x) * ov_scale))
            y0 = max(0, int((ey - bh / 2.0 - wmin_y) * ov_scale))
            x1 = min(ov_w, max(x0 + 1, int(math.ceil((ex + bw / 2.0 - wmin_x) * ov_scale))))
            y1 = min(ov_h, max(y0 + 1, int(math.ceil((ey + bh / 2.0 - wmin_y) * ov_scale))))
            for py in range(y0, y1):
                for px in range(x0, x1):
                    ov_px[px, py] = _blend_pixel(ov_px[px, py], rgba)

        _draw_ov_rails(ov_elev_rail_draws)

        ov_img.save(sdir / "overview.webp", format="WEBP", quality=90, method=4)

        # Write spatial region files
        all_region_keys = sorted(
            set(reg_chunks.keys()) | set(reg_decos.keys()) | set(reg_res.keys()) | set(reg_trees.keys()) | set(reg_ents.keys()) | set(reg_wires.keys())
        )
        region_names: list[str] = []
        detail_region_names: list[str] = []
        total_surf_regions = len(all_region_keys)

        for reg_idx, (rx, ry) in enumerate(all_region_keys, start=1):
            if reg_idx == 1 or reg_idx == total_surf_regions or reg_idx % 10 == 0:
                prog.step_update(
                    "build.map.regions",
                    detail=f"{sinfo.get('name', '?')}: regions {reg_idx}/{total_surf_regions}",
                    completed=reg_idx,
                    total=total_surf_regions,
                )
            rname = f"r_{rx}_{ry}"
            region_names.append(rname)
            r_payload: dict[str, Any] = {"rx": rx, "ry": ry}
            if reg_chunks[(rx, ry)]:
                r_payload["chunks"] = reg_chunks[(rx, ry)]
            if reg_decos[(rx, ry)]:
                r_payload["decos"] = reg_decos[(rx, ry)]
            if reg_res[(rx, ry)]:
                r_payload["res"] = reg_res[(rx, ry)]
            if reg_trees[(rx, ry)]:
                r_payload["trees"] = reg_trees[(rx, ry)]
            if reg_ents[(rx, ry)]:
                r_payload["ents"] = reg_ents[(rx, ry)]
            if reg_wires[(rx, ry)]:
                r_payload["wires"] = reg_wires[(rx, ry)]
            (sdir / f"{rname}.json").write_text(
                json.dumps(r_payload, separators=(",", ":")), encoding="utf-8"
            )

            if reg_details[(rx, ry)]:
                dname = f"d_{rx}_{ry}"
                detail_region_names.append(dname)
                (sdir / f"{dname}.json").write_text(
                    json.dumps(reg_details[(rx, ry)], separators=(",", ":")), encoding="utf-8"
                )

        # Compact search index (top 50 chests/tanks per item sorted by amount desc)
        search_items_top: dict[str, dict[str, Any]] = {}
        for ikey, rows in search_items.items():
            total_amt = sum(r[4] for r in rows)
            rows.sort(key=lambda r: -r[4])
            search_items_top[ikey] = {"t": total_amt, "c": len(rows), "locs": rows[:50]}

        search_payload = {
            "recipes": search_recipes,
            "items": search_items_top,
            "entities": search_entities,
        }
        (sdir / "search.json").write_text(
            json.dumps(search_payload, separators=(",", ":")), encoding="utf-8"
        )

        # Index trains by id (enrich with clickable consist carriage list from unit_pos)
        trains_by_id: dict[str, dict[str, Any]] = {}
        for tr in sinfo.get("trains") or []:
            tr_out = dict(tr)
            car_list: list[list[Any]] = []
            for cu in tr.get("cars") or []:
                up = unit_pos.get(int(cu))
                if up:
                    car_list.append([int(cu), up[4], up[6], round(float(up[0]), 1), round(float(up[1]), 1)])
            if car_list:
                tr_out["car_list"] = car_list
            trains_by_id[str(tr["id"])] = tr_out
        surf_cls = classify_surface_metadata(sinfo)

        surf_entry: dict[str, Any] = {
            "index": sidx,
            "name": sinfo["name"],
            "localised_name": sinfo.get("localised_name") or sinfo["name"],
            "is_planet": bool(sinfo.get("is_planet")),
            "is_space_platform": bool(sinfo.get("is_space_platform")),
            "surface_group": surf_cls["surface_group"],
            "is_internal": surf_cls["is_internal"],
            "world_min": [wmin_x, wmin_y],
            "world_max": [wmax_x, wmax_y],
            "overview_url": f"/assets/data/world/s{sidx}/overview.webp",
            "overview_w": ov_w,
            "overview_h": ov_h,
            "overview_scale": ov_scale,
            "tile_palette": tile_palette,
            "decorative_palette": sinfo.get("decorative_palette") or [],
            "entity_count": len(raw_ents),
            "factory_count": factory_count,
            "wire_count": int(sinfo.get("wire_count", 0)),
            "regions": region_names,
            "detail_regions": detail_region_names,
            "stations": sinfo.get("stations") or [],
            "tags": sinfo.get("tags") or [],
            "logistic_networks": sinfo.get("logistic_networks") or [],
            "roboports": surface_roboports,
            "fluid_segments": fluid_segments,
            "trains": trains_by_id,
            "search_url": f"/assets/data/world/s{sidx}/search.json",
        }
        if surf_cls["zone_type"] is not None:
            surf_entry["zone_type"] = surf_cls["zone_type"]
        if surf_cls["delta_v"] is not None:
            surf_entry["delta_v"] = surf_cls["delta_v"]
        if surf_cls["hierarchy_index"] is not None:
            surf_entry["hierarchy_index"] = surf_cls["hierarchy_index"]
        if surf_cls["space_distance_km"] is not None:
            surf_entry["space_distance_km"] = surf_cls["space_distance_km"]
        surfaces_manifest.append(surf_entry)
        total_entities += len(raw_ents)
        total_regions += len(region_names)

    surfaces_manifest = sort_surfaces_manifest(surfaces_manifest)

    game_tick = int(meta.get("game_tick", 0))
    ticks_played = int(meta.get("ticks_played", game_tick))
    manifest_payload = {
        "schema_version": 1,
        "save_filename": extract_info.get("save_filename", ""),
        "game_version": meta.get("game_version", ""),
        "game_tick": game_tick,
        "ticks_played": ticks_played,
        "playtime_hours": round(ticks_played / (60.0 * 3600.0), 2),
        "seed": meta.get("seed", 0),
        "mods_hash": mods_hash,
        "atlas_hash": atlas_summary.cache_hash,
        "region_size": REGION_SIZE,
        "players": meta.get("players") or [],
        "surfaces": surfaces_manifest,
    }
    (compiled_dir / "manifest.json").write_text(
        json.dumps(manifest_payload, separators=(",", ":")), encoding="utf-8"
    )

    world_bytes = sum(p.stat().st_size for p in compiled_dir.rglob("*") if p.is_file())
    prog.step_done(
        "build.map.regions",
        detail=f"{total_entities:,} entities, {total_regions:,} regions",
        status="done",
    )
    return CompileResult(
        compiled_dir=compiled_dir,
        atlas_summary=atlas_summary,
        mods_hash=mods_hash,
        atlas_hash=atlas_summary.cache_hash,
        surfaces_count=len(surfaces_manifest),
        total_entities=total_entities,
        total_regions=total_regions,
        world_bytes=world_bytes,
    )
