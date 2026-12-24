"""Compile raw Factorio prototype dumps, locale JSONs, icons, and save state into SQLite."""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .save_header import ResolvedMod, SaveHeader

_SI_MULTIPLIERS: dict[str, float] = {
    "": 1.0,
    "k": 1e3,
    "K": 1e3,
    "M": 1e6,
    "G": 1e9,
    "T": 1e12,
    "P": 1e15,
    "E": 1e18,
}
_ENERGY_RE = re.compile(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKMGTPE]?)\s*([WJ])\s*$")

_ITEM_SUBTYPES = (
    "item",
    "tool",
    "ammo",
    "armor",
    "capsule",
    "gun",
    "item-with-entity-data",
    "module",
    "rail-planner",
    "repair-tool",
    "space-platform-starter-pack",
)

_MACHINE_TYPES = (
    "assembling-machine",
    "furnace",
    "mining-drill",
    "boiler",
    "generator",
    "offshore-pump",
    "rocket-silo",
    "reactor",
    "fusion-reactor",
    "fusion-generator",
    "agricultural-tower",
    "asteroid-collector",
    "lightning-attractor",
    "thruster",
)

_LOGISTICS_TYPES = (
    "transport-belt",
    "underground-belt",
    "splitter",
    "inserter",
    "pipe",
    "pipe-to-ground",
    "electric-pole",
    "roboport",
    "logistic-container",
)

_VOID_CATEGORIES: dict[str, str] = {
    "py-runoff": "runoff",
    "py-venting": "venting",
    "py-incineration": "incineration",
}

DB_SCHEMA_VERSION = "7"

SCHEMA_SQL = """
PRAGMA foreign_keys = OFF;

CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE mods (
    name TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    source TEXT NOT NULL,
    crc TEXT NOT NULL,
    active_in_save INTEGER NOT NULL,
    requested_version TEXT
);

CREATE TABLE startup_settings (
    name TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    matches_live_state INTEGER NOT NULL
);

CREATE TABLE forces (
    name TEXT PRIMARY KEY,
    players_json TEXT NOT NULL,
    current_research TEXT,
    research_progress REAL NOT NULL,
    research_queue_json TEXT NOT NULL DEFAULT '[]',
    mining_drill_productivity_bonus REAL NOT NULL,
    laboratory_speed_modifier REAL NOT NULL,
    laboratory_productivity_bonus REAL NOT NULL,
    manual_crafting_speed_modifier REAL NOT NULL
);

CREATE TABLE item_groups (
    name TEXT PRIMARY KEY,
    localized_name TEXT NOT NULL,
    group_order TEXT,
    icon_path TEXT
);

CREATE TABLE item_subgroups (
    name TEXT PRIMARY KEY,
    group_name TEXT NOT NULL,
    subgroup_order TEXT
);

CREATE TABLE items (
    kind TEXT NOT NULL,              -- 'item' | 'fluid'
    name TEXT NOT NULL,
    subtype TEXT NOT NULL,
    localized_name TEXT NOT NULL,
    description TEXT,
    subgroup TEXT,
    item_order TEXT,
    stack_size INTEGER,
    weight REAL,
    spoil_ticks INTEGER,
    spoil_result TEXT,
    rocket_launch_products_json TEXT,
    fuel_value_j REAL,
    fuel_category TEXT,
    fuel_categories_json TEXT,
    burnt_result TEXT,
    default_temperature REAL,
    max_temperature REAL,
    heat_capacity_j REAL,
    place_result TEXT,
    hidden INTEGER NOT NULL,
    icon_path TEXT,
    PRIMARY KEY (kind, name)
);

CREATE TABLE machines (
    name TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    localized_name TEXT NOT NULL,
    description TEXT,
    place_item TEXT,
    subgroup TEXT,
    entity_order TEXT,
    collision_width REAL,
    collision_height REAL,
    crafting_speed REAL,
    mining_speed REAL,
    pumping_speed REAL,
    energy_usage_w REAL,
    drain_w REAL,
    energy_source_type TEXT,
    fuel_categories_json TEXT,
    burns_fluid INTEGER NOT NULL,
    scale_fluid_usage INTEGER NOT NULL,
    fluid_usage_per_tick REAL,
    fuel_fluid_filter TEXT,
    effectivity REAL,
    target_temperature REAL,
    max_temperature REAL,
    max_power_output_w REAL,
    input_fluid_filter TEXT,
    output_fluid_filter TEXT,
    module_slots INTEGER NOT NULL,
    allowed_effects_json TEXT,
    base_productivity REAL NOT NULL,
    emissions_per_min REAL,
    hidden INTEGER NOT NULL,
    unlocked_in_save INTEGER NOT NULL,
    unlock_techs_json TEXT,
    icon_path TEXT,
    fluid_boxes_json TEXT,
    can_mirror INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE logistics_entities (
    name TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    localized_name TEXT NOT NULL,
    place_item TEXT,
    collision_width REAL,
    collision_height REAL,
    speed REAL,
    max_distance INTEGER,
    supply_area_distance REAL,
    maximum_wire_distance REAL,
    pickup_x REAL,
    pickup_y REAL,
    insert_x REAL,
    insert_y REAL,
    rotation_speed REAL,
    extension_speed REAL,
    filter_count INTEGER,
    energy_source_type TEXT,
    logistic_mode TEXT,
    logistics_radius REAL,
    connection_categories_json TEXT,
    hidden INTEGER NOT NULL,
    unlocked_in_save INTEGER NOT NULL,
    unlock_techs_json TEXT,
    icon_path TEXT
);

CREATE TABLE machine_categories (
    machine_name TEXT NOT NULL,
    category TEXT NOT NULL,
    PRIMARY KEY (machine_name, category)
);

CREATE TABLE modules (
    name TEXT PRIMARY KEY,
    localized_name TEXT NOT NULL,
    category TEXT NOT NULL,
    tier INTEGER NOT NULL,
    speed_bonus REAL NOT NULL,
    productivity_bonus REAL NOT NULL,
    consumption_bonus REAL NOT NULL,
    pollution_bonus REAL NOT NULL,
    hidden INTEGER NOT NULL,
    unlocked_in_save INTEGER NOT NULL,
    unlock_techs_json TEXT,
    icon_path TEXT
);

CREATE TABLE beacons (
    name TEXT PRIMARY KEY,
    localized_name TEXT NOT NULL,
    place_item TEXT,
    module_slots INTEGER NOT NULL,
    distribution_effectivity REAL NOT NULL,
    profile_json TEXT,
    energy_usage_w REAL,
    allowed_effects_json TEXT,
    hidden INTEGER NOT NULL,
    unlocked_in_save INTEGER NOT NULL,
    unlock_techs_json TEXT,
    icon_path TEXT
);

CREATE TABLE recipes (
    name TEXT PRIMARY KEY,
    localized_name TEXT NOT NULL,
    description TEXT,
    primary_category TEXT NOT NULL,
    energy_required REAL NOT NULL,
    main_product TEXT,
    subgroup TEXT,
    recipe_order TEXT,
    allow_productivity INTEGER NOT NULL,
    allow_as_intermediate INTEGER NOT NULL,
    allow_decomposition INTEGER NOT NULL,
    allow_quality INTEGER NOT NULL DEFAULT 1,
    hide_from_player_crafting INTEGER NOT NULL DEFAULT 0,
    surface_conditions_json TEXT,
    maximum_productivity REAL,
    proto_enabled INTEGER NOT NULL,
    enabled_in_save INTEGER NOT NULL,
    hidden INTEGER NOT NULL,
    hidden_from_stats INTEGER NOT NULL,
    is_void INTEGER NOT NULL,
    void_type TEXT,
    is_parameter INTEGER NOT NULL,
    productivity_bonus REAL NOT NULL,
    icon_path TEXT
);

CREATE TABLE recipe_categories (
    recipe_name TEXT NOT NULL,
    category TEXT NOT NULL,
    PRIMARY KEY (recipe_name, category)
);

CREATE TABLE recipe_ingredients (
    recipe_name TEXT NOT NULL,
    idx INTEGER NOT NULL,
    item_kind TEXT NOT NULL,
    item_name TEXT NOT NULL,
    amount REAL NOT NULL,
    temperature REAL,
    min_temperature REAL,
    max_temperature REAL,
    ignored_by_stats REAL,
    fluidbox_index INTEGER,
    PRIMARY KEY (recipe_name, idx)
);

CREATE TABLE recipe_products (
    recipe_name TEXT NOT NULL,
    idx INTEGER NOT NULL,
    item_kind TEXT NOT NULL,
    item_name TEXT NOT NULL,
    amount REAL,
    amount_min REAL,
    amount_max REAL,
    probability REAL NOT NULL,
    extra_count_fraction REAL NOT NULL,
    expected_amount REAL NOT NULL,
    temperature REAL,
    ignored_by_productivity REAL NOT NULL,
    ignored_by_stats REAL,
    fluidbox_index INTEGER,
    PRIMARY KEY (recipe_name, idx)
);

CREATE TABLE technologies (
    name TEXT PRIMARY KEY,
    localized_name TEXT NOT NULL,
    description TEXT,
    researched INTEGER NOT NULL,
    level INTEGER NOT NULL,
    enabled INTEGER NOT NULL,
    saved_progress REAL NOT NULL,
    unit_count INTEGER,
    unit_time REAL,
    unit_count_formula TEXT,
    has_trigger INTEGER NOT NULL,
    research_trigger_json TEXT,
    is_upgrade INTEGER NOT NULL,
    max_level TEXT,
    tech_order TEXT,
    hidden INTEGER NOT NULL,
    icon_path TEXT
);

CREATE TABLE tech_prerequisites (
    tech_name TEXT NOT NULL,
    prerequisite TEXT NOT NULL,
    PRIMARY KEY (tech_name, prerequisite)
);

CREATE TABLE tech_ingredients (
    tech_name TEXT NOT NULL,
    item_name TEXT NOT NULL,
    amount REAL NOT NULL,
    PRIMARY KEY (tech_name, item_name)
);

CREATE TABLE tech_unlocks (
    tech_name TEXT NOT NULL,
    recipe_name TEXT NOT NULL,
    PRIMARY KEY (tech_name, recipe_name)
);

CREATE TABLE tech_effects (
    tech_name TEXT NOT NULL,
    idx INTEGER NOT NULL,
    effect_type TEXT NOT NULL,
    target TEXT,
    modifier REAL,
    raw_json TEXT NOT NULL,
    PRIMARY KEY (tech_name, idx)
);

CREATE TABLE resources (
    name TEXT PRIMARY KEY,
    localized_name TEXT NOT NULL,
    category TEXT NOT NULL,
    mining_time REAL NOT NULL,
    required_fluid TEXT,
    fluid_amount REAL,
    infinite INTEGER NOT NULL,
    icon_path TEXT
);

CREATE TABLE resource_products (
    resource_name TEXT NOT NULL,
    idx INTEGER NOT NULL,
    item_kind TEXT NOT NULL,
    item_name TEXT NOT NULL,
    expected_amount REAL NOT NULL,
    probability REAL NOT NULL,
    PRIMARY KEY (resource_name, idx)
);

CREATE INDEX idx_item_subgroups_group ON item_subgroups(group_name);
CREATE INDEX idx_items_place_result ON items(place_result);
CREATE INDEX idx_logistics_entities_type ON logistics_entities(entity_type, unlocked_in_save);
CREATE INDEX idx_machine_categories_cat ON machine_categories(category);
CREATE INDEX idx_recipe_categories_cat ON recipe_categories(category);
CREATE INDEX idx_recipe_ingredients_item ON recipe_ingredients(item_kind, item_name);
CREATE INDEX idx_recipe_products_item ON recipe_products(item_kind, item_name);
CREATE INDEX idx_recipes_enabled ON recipes(enabled_in_save, hidden, is_void);
CREATE INDEX idx_tech_prereq_dep ON tech_prerequisites(prerequisite);
CREATE INDEX idx_tech_unlocks_recipe ON tech_unlocks(recipe_name);
CREATE INDEX idx_technologies_researched ON technologies(researched);
"""


def parse_energy_value(val: Any) -> float | None:
    """Parse Factorio energy/power strings like '420kW', '10MW', '2MJ' into watts or joules."""
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    if not isinstance(val, str):
        return None
    m = _ENERGY_RE.match(val)
    if not m:
        return None
    num = float(m.group(1))
    prefix = m.group(2)
    return num * _SI_MULTIPLIERS[prefix]


def _load_locale(locale_dir: Path | None, kind: str) -> tuple[dict[str, str], dict[str, str]]:
    if locale_dir is None:
        return {}, {}
    path = locale_dir / f"{kind}-locale.json"
    if not path.is_file():
        return {}, {}
    data = json.loads(path.read_text(encoding="utf-8"))
    return dict(data.get("names") or {}), dict(data.get("descriptions") or {})


def _find_icon(icons_dir: Path | None, category: str, name: str) -> str | None:
    if icons_dir is None:
        return None
    candidate = icons_dir / category / f"{name}.png"
    if candidate.is_file():
        return f"{category}/{name}.png"
    return None


def _compute_product_stats(prod: dict[str, Any]) -> tuple[float | None, float | None, float | None, float, float, float]:
    """Return (amount, amount_min, amount_max, probability, extra_count_fraction, expected_amount)."""
    amount = float(prod["amount"]) if "amount" in prod and prod["amount"] is not None else None
    amount_min = float(prod["amount_min"]) if "amount_min" in prod and prod["amount_min"] is not None else None
    amount_max = float(prod["amount_max"]) if "amount_max" in prod and prod["amount_max"] is not None else None

    if "shared_probability" in prod and isinstance(prod["shared_probability"], dict):
        sp = prod["shared_probability"]
        prob = float(sp.get("max", 1.0)) - float(sp.get("min", 0.0))
    elif "independent_probability" in prod and prod["independent_probability"] is not None:
        prob = float(prod["independent_probability"])
    elif "probability" in prod and prod["probability"] is not None:
        prob = float(prod["probability"])
    else:
        prob = 1.0

    extra = float(prod.get("extra_count_fraction") or 0.0)

    if amount is not None:
        base_amt = amount
    elif amount_min is not None and amount_max is not None:
        base_amt = 0.5 * (amount_min + amount_max)
    elif amount_min is not None:
        base_amt = amount_min
    else:
        base_amt = 1.0

    expected = prob * base_amt + extra
    return amount, amount_min, amount_max, prob, extra, expected


def _extract_fuel_categories(mapping: dict[str, Any], *, default_chemical: bool) -> list[str]:
    """Extract normalized fuel categories from Factorio 2.1 `fuel_categories` or legacy `fuel_category`."""
    raw_cats = mapping.get("fuel_categories")
    if isinstance(raw_cats, list):
        cats = [str(c) for c in dict.fromkeys(raw_cats) if isinstance(c, str) and c]
        if cats:
            return cats
    legacy_cat = mapping.get("fuel_category")
    if isinstance(legacy_cat, str) and legacy_cat:
        return [legacy_cat]
    if default_chemical:
        return ["chemical"]
    return []


def _extract_box_dims(proto: dict[str, Any]) -> tuple[float | None, float | None]:
    """Derive (width, height) in tiles from a prototype's collision_box or selection_box."""
    box = proto.get("collision_box") or proto.get("selection_box")
    if isinstance(box, list) and len(box) >= 2:
        p0, p1 = box[0], box[1]
        if isinstance(p0, (list, tuple)) and isinstance(p1, (list, tuple)) and len(p0) >= 2 and len(p1) >= 2:
            return round(abs(float(p1[0]) - float(p0[0])), 4), round(abs(float(p1[1]) - float(p0[1])), 4)
        if isinstance(p0, dict) and isinstance(p1, dict):
            return (
                round(abs(float(p1.get("x", 0.0)) - float(p0.get("x", 0.0))), 4),
                round(abs(float(p1.get("y", 0.0)) - float(p0.get("y", 0.0))), 4),
            )
    elif isinstance(box, dict):
        lt = box.get("left_top")
        rb = box.get("right_bottom")
        if isinstance(lt, dict) and isinstance(rb, dict):
            return (
                round(abs(float(rb.get("x", 0.0)) - float(lt.get("x", 0.0))), 4),
                round(abs(float(rb.get("y", 0.0)) - float(lt.get("y", 0.0))), 4),
            )
        if isinstance(lt, (list, tuple)) and isinstance(rb, (list, tuple)) and len(lt) >= 2 and len(rb) >= 2:
            return round(abs(float(rb[0]) - float(lt[0])), 4), round(abs(float(rb[1]) - float(lt[1])), 4)
    return None, None


def _parse_xy(val: Any) -> tuple[float, float] | None:
    if isinstance(val, (list, tuple)) and len(val) >= 2:
        return round(float(val[0]), 4), round(float(val[1]), 4)
    if isinstance(val, dict):
        return round(float(val.get("x", 0.0)), 4), round(float(val.get("y", 0.0)), 4)
    return None


def _collect_proto_fluid_boxes(proto: dict[str, Any]) -> list[tuple[dict[str, Any], bool]]:
    """Collect prototype FluidBoxes in the exact order used by `sprite_baker.collect_entity_fluid_boxes`."""
    boxes: list[tuple[dict[str, Any], bool]] = []
    for key in ("fluid_box", "input_fluid_box", "output_fluid_box", "fuel_fluid_box"):
        fb = proto.get(key)
        if isinstance(fb, dict):
            boxes.append((fb, False))
    fbs = proto.get("fluid_boxes")
    if isinstance(fbs, list):
        for fb in fbs:
            if isinstance(fb, dict):
                boxes.append((fb, False))
    elif isinstance(fbs, dict):
        for fb in fbs.values():
            if isinstance(fb, dict):
                boxes.append((fb, False))
    es = proto.get("energy_source")
    if isinstance(es, dict) and isinstance(es.get("fluid_box"), dict):
        boxes.append((es["fluid_box"], True))
    return boxes


def _extract_compact_fluid_boxes(proto: dict[str, Any]) -> list[list[Any]]:
    """Extract compact JSON-serializable fluid box descriptors: [prod_code, filter, conns].

    `prod_code` is 'e' (energy_source fluid box), 'i' (input), 'o' (output), 'io' (input-output), or 'n'.
    Each connection is [x, y, dir] or [x0, y0, dir, positions_4] for 4-way non-square connections.
    Order strictly matches `sprite_baker.collect_entity_fluid_boxes` so fluid box indices align with sprites.
    """
    out: list[list[Any]] = []
    for fb, is_es in _collect_proto_fluid_boxes(proto):
        if is_es:
            pcode = "e"
        else:
            prod = str(fb.get("production_type") or "none")
            if prod == "input":
                pcode = "i"
            elif prod == "output":
                pcode = "o"
            elif prod == "input-output":
                pcode = "io"
            else:
                pcode = "n"
        filt = str(fb["filter"]) if fb.get("filter") else None
        conns: list[list[Any]] = []
        for conn in fb.get("pipe_connections") or []:
            if not isinstance(conn, dict):
                continue
            if conn.get("connection_type", "normal") != "normal":
                continue
            cdir = int(conn.get("direction", 0))
            raw_positions = conn.get("positions")
            if isinstance(raw_positions, list) and len(raw_positions) >= 4:
                parsed_4 = [_parse_xy(p) for p in raw_positions[:4]]
                if all(p is not None for p in parsed_4):
                    p0 = parsed_4[0]
                    assert p0 is not None
                    conns.append([p0[0], p0[1], cdir, [[p[0], p[1]] for p in parsed_4 if p is not None]])
                    continue
            pos = _parse_xy(conn.get("position"))
            if pos is not None:
                conns.append([pos[0], pos[1], cdir])
        out.append([pcode, filt, conns])
    return out


def _can_mirror_machine(mtype: str, proto: dict[str, Any]) -> int:
    """Return 1 if a machine can be horizontally/vertically mirrored in Factorio 2.1, else 0."""
    if mtype in ("mining-drill", "offshore-pump", "boiler", "generator"):
        return 0
    flags = proto.get("flags") or []
    if isinstance(flags, list) and ("not-rotatable" in flags or "not-flippable" in flags):
        return 0
    if proto.get("forced_symmetry"):
        return 0
    return 1


def _extract_place_item(
    name: str,
    proto: dict[str, Any],
    place_result_to_item: dict[str, str],
) -> str | None:
    place_item = place_result_to_item.get(name)
    if place_item:
        return place_item
    minable = proto.get("minable") or {}
    if isinstance(minable, dict):
        if minable.get("result"):
            return str(minable["result"])
        results = minable.get("results")
        if isinstance(results, list) and results and isinstance(results[0], dict) and results[0].get("name"):
            return str(results[0]["name"])
    return None


def _extract_pipe_meta(proto: dict[str, Any]) -> tuple[int | None, list[str]]:
    """Return (max_underground_distance, connection_categories) from a pipe or pipe-to-ground prototype."""
    max_dist: int | None = None
    cats: list[str] = []
    fb = proto.get("fluid_box")
    if isinstance(fb, dict):
        for conn in fb.get("pipe_connections") or []:
            if not isinstance(conn, dict):
                continue
            if conn.get("connection_type") == "underground" and conn.get("max_underground_distance") is not None:
                max_dist = int(conn["max_underground_distance"])
            raw_cat = conn.get("connection_category")
            if isinstance(raw_cat, str) and raw_cat and raw_cat not in cats:
                cats.append(raw_cat)
            elif isinstance(raw_cat, list):
                for c in raw_cat:
                    if isinstance(c, str) and c and c not in cats:
                        cats.append(c)
    if not cats:
        cats = ["default"]
    return max_dist, cats


def _classify_void(categories: list[str], results: list[dict[str, Any]], is_parameter: bool) -> str | None:
    if is_parameter:
        return None
    for cat in categories:
        if cat in _VOID_CATEGORIES:
            return _VOID_CATEGORIES[cat]
    if not results:
        return "empty"
    return None


def _normalize_research_queue(finfo: dict[str, Any]) -> list[dict[str, Any]]:
    """Normalize force.research_queue into an ordered list of {name, level} dicts.

    Index 0 is the currently active research (matching Factorio's LuaForce.research_queue);
    subsequent items are queued. Repeated appearances of an infinite tech in the queue have
    their level incremented so each slot reflects the target level to be researched.
    """
    live_techs: dict[str, Any] = finfo.get("technologies") or {}
    raw_q = finfo.get("research_queue")
    entries: list[dict[str, Any]] = []
    if isinstance(raw_q, list) and raw_q:
        seen_counts: dict[str, int] = {}
        for item in raw_q:
            if isinstance(item, dict) and item.get("name"):
                tname = str(item["name"])
                base_lvl = int(item.get("level") or (live_techs.get(tname) or {}).get("level") or 1)
            elif isinstance(item, str) and item:
                tname = item
                base_lvl = int((live_techs.get(tname) or {}).get("level") or 1)
            else:
                continue
            occ = seen_counts.get(tname, 0)
            seen_counts[tname] = occ + 1
            entries.append({"name": tname, "level": base_lvl + occ})
    else:
        cur = finfo.get("current_research")
        if isinstance(cur, str) and cur:
            lvl = int((live_techs.get(cur) or {}).get("level") or 1)
            entries.append({"name": cur, "level": lvl})
    return entries


def build_sqlite_db(
    *,
    header: SaveHeader,
    resolved_mods: list[ResolvedMod],
    data_raw_path: Path,
    save_state_path: Path,
    locale_dir: Path | None,
    icons_dir: Path | None,
    db_path: Path,
    force_name: str = "player",
    migration_report: dict[str, Any] | None = None,
    target_factorio_version: str | None = None,
) -> Path:
    """Normalize Factorio raw exports into a compact, indexed SQLite database."""
    raw: dict[str, Any] = json.loads(data_raw_path.read_text(encoding="utf-8"))
    state: dict[str, Any] = json.loads(save_state_path.read_text(encoding="utf-8"))

    forces = state.get("forces") or {}
    if force_name not in forces:
        available = sorted(forces.keys())
        if not available:
            raise ValueError(f"No forces found in save state {save_state_path}")
        force_name = available[0]
    live_force = forces[force_name]
    live_recipes: dict[str, Any] = live_force.get("recipes") or {}
    live_techs: dict[str, Any] = live_force.get("technologies") or {}
    live_startup: dict[str, Any] = state.get("startup_settings") or {}

    item_names, item_descs = _load_locale(locale_dir, "item")
    fluid_names, fluid_descs = _load_locale(locale_dir, "fluid")
    recipe_names, recipe_descs = _load_locale(locale_dir, "recipe")
    entity_names, entity_descs = _load_locale(locale_dir, "entity")
    tech_names, tech_descs = _load_locale(locale_dir, "technology")
    group_names, _ = _load_locale(locale_dir, "item-group")

    db_path = Path(db_path).resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = db_path.with_suffix(".sqlite.tmp")
    if tmp_db.exists():
        tmp_db.unlink()

    conn = sqlite3.connect(tmp_db)
    try:
        conn.executescript(SCHEMA_SQL)

        # 1. Meta (including tile-derived offshore-pumpable fluids & optional migration provenance)
        st_save = header.save_path.stat()
        mods_fingerprint = json.dumps(
            [[rm.spec.name, rm.spec.version_str] for rm in sorted(resolved_mods, key=lambda x: x.spec.name)],
            separators=(",", ":"),
        )
        fluid_protos = raw.get("fluid") or {}
        pumpable_fluids = sorted(
            {
                str(tproto["fluid"])
                for tproto in (raw.get("tile") or {}).values()
                if isinstance(tproto, dict)
                and isinstance(tproto.get("fluid"), str)
                and tproto["fluid"] in fluid_protos
            }
        )
        if not pumpable_fluids and "water" in fluid_protos:
            pumpable_fluids = ["water"]

        meta_rows = [
            ("save_filename", header.save_path.name),
            ("save_path", str(header.save_path)),
            ("save_size", str(st_save.st_size)),
            ("save_mtime_ns", str(st_save.st_mtime_ns)),
            ("map_version", header.map_version_str),
            ("loaded_from", f"{header.loaded_from[0]}.{header.loaded_from[1]}.{header.loaded_from[2]}"),
            ("scenario", header.scenario),
            ("game_tick", str(state.get("game_tick", 0))),
            ("default_force", force_name),
            ("extracted_at", datetime.now(timezone.utc).isoformat()),
            ("icons_dir", str(icons_dir) if icons_dir else ""),
            ("mods_fingerprint", mods_fingerprint),
            ("pumpable_fluids_json", json.dumps(pumpable_fluids, separators=(",", ":"))),
            ("db_schema_version", DB_SCHEMA_VERSION),
        ]
        if target_factorio_version:
            meta_rows.append(("target_factorio_version", str(target_factorio_version)))
        if migration_report:
            meta_rows.append(("migration_report_json", json.dumps(migration_report, separators=(",", ":"))))
        conn.executemany("INSERT INTO meta (key, value) VALUES (?, ?)", meta_rows)

        # 2. Mods
        live_mods: dict[str, str] = state.get("active_mods") or {}
        conn.executemany(
            "INSERT INTO mods (name, version, source, crc, active_in_save, requested_version) VALUES (?, ?, ?, ?, ?, ?)",
            [
                (
                    rm.spec.name,
                    rm.spec.version_str,
                    rm.source,
                    f"{rm.spec.crc:08x}",
                    1 if rm.spec.name in live_mods else 0,
                    rm.requested_version_str,
                )
                for rm in resolved_mods
            ],
        )

        # 3. Startup settings (with live-state parity flag)
        setting_rows = []
        for sname, sval in sorted(header.startup_settings.items()):
            matches = 1 if (sname in live_startup and live_startup[sname] == sval) else 0
            setting_rows.append((sname, json.dumps(sval), matches))
        conn.executemany(
            "INSERT INTO startup_settings (name, value_json, matches_live_state) VALUES (?, ?, ?)",
            setting_rows,
        )

        # 4. Forces
        conn.executemany(
            """
            INSERT INTO forces (
                name, players_json, current_research, research_progress,
                research_queue_json,
                mining_drill_productivity_bonus, laboratory_speed_modifier,
                laboratory_productivity_bonus, manual_crafting_speed_modifier
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    fname,
                    json.dumps(finfo.get("players") or []),
                    finfo.get("current_research"),
                    float(finfo.get("research_progress") or 0.0),
                    json.dumps(_normalize_research_queue(finfo)),
                    float(finfo.get("mining_drill_productivity_bonus") or 0.0),
                    float(finfo.get("laboratory_speed_modifier") or 0.0),
                    float(finfo.get("laboratory_productivity_bonus") or 0.0),
                    float(finfo.get("manual_crafting_speed_modifier") or 0.0),
                )
                for fname, finfo in sorted(forces.items())
            ],
        )

        # 4b. Item groups & subgroups
        group_rows: list[tuple[Any, ...]] = []
        for gname, proto in (raw.get("item-group") or {}).items():
            if not isinstance(proto, dict):
                continue
            group_rows.append(
                (
                    gname,
                    group_names.get(gname) or gname,
                    proto.get("order"),
                    _find_icon(icons_dir, "item-group", gname),
                )
            )
        conn.executemany(
            "INSERT INTO item_groups (name, localized_name, group_order, icon_path) VALUES (?, ?, ?, ?)",
            group_rows,
        )

        subgroup_rows: list[tuple[Any, ...]] = []
        for sgname, proto in (raw.get("item-subgroup") or {}).items():
            if not isinstance(proto, dict):
                continue
            subgroup_rows.append(
                (
                    sgname,
                    str(proto.get("group") or "other"),
                    proto.get("order"),
                )
            )
        conn.executemany(
            "INSERT INTO item_subgroups (name, group_name, subgroup_order) VALUES (?, ?, ?)",
            subgroup_rows,
        )

        # 5. Items & Fluids
        item_rows: list[tuple[Any, ...]] = []
        place_result_to_item: dict[str, str] = {}
        item_subgroup_by_name: dict[str, str | None] = {}
        item_order_by_name: dict[str, str | None] = {}
        seen_items: set[str] = set()

        for subtype in _ITEM_SUBTYPES:
            for name, proto in (raw.get(subtype) or {}).items():
                if name in seen_items or not isinstance(proto, dict):
                    continue
                seen_items.add(name)
                fuel_j = parse_energy_value(proto.get("fuel_value"))
                fuel_cats = (
                    _extract_fuel_categories(proto, default_chemical=True)
                    if fuel_j is not None and fuel_j > 0
                    else []
                )
                fuel_cat = fuel_cats[0] if fuel_cats else None
                fuel_cats_json = json.dumps(fuel_cats) if fuel_cats else None
                place_res = proto.get("place_result")
                if place_res and place_res not in place_result_to_item:
                    place_result_to_item[place_res] = name
                item_subgroup_by_name[name] = proto.get("subgroup")
                item_order_by_name[name] = proto.get("order")
                weight = float(proto["weight"]) if proto.get("weight") is not None else None
                spoil_ticks = int(proto["spoil_ticks"]) if proto.get("spoil_ticks") is not None else None
                spoil_result = str(proto["spoil_result"]) if proto.get("spoil_result") else None
                rlp = proto.get("rocket_launch_products")
                if not rlp and isinstance(proto.get("rocket_launch_product"), dict):
                    rlp = [proto["rocket_launch_product"]]
                rlp_json = json.dumps(rlp, separators=(",", ":")) if isinstance(rlp, list) and rlp else None
                loc_name = item_names.get(name) or entity_names.get(place_res or "") or name
                loc_desc = item_descs.get(name)
                icon_rel = _find_icon(icons_dir, "item", name)
                item_rows.append(
                    (
                        "item",
                        name,
                        subtype,
                        loc_name,
                        loc_desc,
                        proto.get("subgroup"),
                        proto.get("order"),
                        proto.get("stack_size"),
                        weight,
                        spoil_ticks,
                        spoil_result,
                        rlp_json,
                        fuel_j,
                        fuel_cat,
                        fuel_cats_json,
                        proto.get("burnt_result"),
                        None,
                        None,
                        None,
                        place_res,
                        1 if proto.get("hidden") else 0,
                        icon_rel,
                    )
                )

        for name, proto in (raw.get("fluid") or {}).items():
            if not isinstance(proto, dict):
                continue
            fuel_j = parse_energy_value(proto.get("fuel_value"))
            heat_cap_j = parse_energy_value(proto.get("heat_capacity"))
            loc_name = fluid_names.get(name) or name
            loc_desc = fluid_descs.get(name)
            icon_rel = _find_icon(icons_dir, "fluid", name)
            item_rows.append(
                (
                    "fluid",
                    name,
                    "fluid",
                    loc_name,
                    loc_desc,
                    proto.get("subgroup"),
                    proto.get("order"),
                    None,
                    None,
                    None,
                    None,
                    None,
                    fuel_j,
                    None,
                    None,
                    None,
                    proto.get("default_temperature"),
                    proto.get("max_temperature"),
                    heat_cap_j,
                    None,
                    1 if proto.get("hidden") else 0,
                    icon_rel,
                )
            )

        conn.executemany(
            """
            INSERT INTO items (
                kind, name, subtype, localized_name, description, subgroup, item_order,
                stack_size, weight, spoil_ticks, spoil_result, rocket_launch_products_json,
                fuel_value_j, fuel_category, fuel_categories_json, burnt_result,
                default_temperature, max_temperature, heat_capacity_j,
                place_result, hidden, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            item_rows,
        )

        # 6. Recipes, categories, ingredients, products
        recipe_rows: list[tuple[Any, ...]] = []
        recipe_cat_rows: list[tuple[str, str]] = []
        ing_rows: list[tuple[Any, ...]] = []
        prod_rows: list[tuple[Any, ...]] = []

        # Track which items are craftable via currently-enabled recipes (for machine unlock status).
        enabled_craftable_items: set[str] = set()
        item_to_crafting_recipes: dict[str, list[str]] = {}

        for rname, proto in (raw.get("recipe") or {}).items():
            if not isinstance(proto, dict):
                continue
            raw_cats = proto.get("categories")
            if isinstance(raw_cats, list) and raw_cats:
                cats = [str(c) for c in raw_cats]
            elif proto.get("category"):
                cats = [str(proto["category"])]
            else:
                cats = ["crafting"]

            is_param = 1 if (proto.get("parameter") or "parameters" in cats or rname == "recipe-unknown") else 0
            results = proto.get("results") or []
            void_type = _classify_void(cats, results, bool(is_param))
            is_void = 1 if void_type is not None else 0

            live_r = live_recipes.get(rname) or {}
            proto_enabled = 1 if proto.get("enabled", True) else 0
            enabled_in_save = 1 if live_r.get("enabled", bool(proto_enabled)) else 0
            hidden = 1 if (live_r.get("hidden") or proto.get("hidden")) else 0
            prod_bonus = float(live_r.get("productivity_bonus") or 0.0)

            main_prod = proto.get("main_product")
            if not main_prod and len(results) == 1:
                main_prod = results[0].get("name")

            loc_name = recipe_names.get(rname)
            if not loc_name and main_prod:
                loc_name = item_names.get(main_prod) or fluid_names.get(main_prod)
            loc_name = loc_name or rname
            loc_desc = recipe_descs.get(rname)
            icon_rel = _find_icon(icons_dir, "recipe", rname)

            surface_conds = proto.get("surface_conditions")
            surface_conds_json = (
                json.dumps(surface_conds, separators=(",", ":"))
                if isinstance(surface_conds, list) and surface_conds
                else None
            )

            recipe_rows.append(
                (
                    rname,
                    loc_name,
                    loc_desc,
                    cats[0],
                    float(proto.get("energy_required") or 0.5),
                    main_prod,
                    proto.get("subgroup"),
                    proto.get("order"),
                    1 if proto.get("allow_productivity", False) else 0,
                    1 if proto.get("allow_as_intermediate", True) else 0,
                    1 if proto.get("allow_decomposition", True) else 0,
                    1 if proto.get("allow_quality", True) else 0,
                    1 if proto.get("hide_from_player_crafting", False) else 0,
                    surface_conds_json,
                    proto.get("maximum_productivity"),
                    proto_enabled,
                    enabled_in_save,
                    hidden,
                    1 if proto.get("hide_from_stats") else 0,
                    is_void,
                    void_type,
                    is_param,
                    prod_bonus,
                    icon_rel,
                )
            )

            for cat in dict.fromkeys(cats):
                recipe_cat_rows.append((rname, cat))

            for idx, ing in enumerate(proto.get("ingredients") or []):
                fbi = ing.get("fluidbox_index")
                ing_rows.append(
                    (
                        rname,
                        idx,
                        str(ing.get("type", "item")),
                        str(ing["name"]),
                        float(ing.get("amount", 0.0)),
                        ing.get("temperature"),
                        ing.get("minimum_temperature"),
                        ing.get("maximum_temperature"),
                        ing.get("ignored_by_stats"),
                        int(fbi) if fbi is not None else None,
                    )
                )

            for idx, prod in enumerate(results):
                p_kind = str(prod.get("type", "item"))
                p_name = str(prod["name"])
                amt, amt_min, amt_max, prob, extra, expected = _compute_product_stats(prod)
                fbi = prod.get("fluidbox_index")
                prod_rows.append(
                    (
                        rname,
                        idx,
                        p_kind,
                        p_name,
                        amt,
                        amt_min,
                        amt_max,
                        prob,
                        extra,
                        expected,
                        prod.get("temperature"),
                        float(prod.get("ignored_by_productivity") or 0.0),
                        prod.get("ignored_by_stats"),
                        int(fbi) if fbi is not None else None,
                    )
                )
                if p_kind == "item" and not is_void and not is_param:
                    item_to_crafting_recipes.setdefault(p_name, []).append(rname)
                    if enabled_in_save and not hidden:
                        enabled_craftable_items.add(p_name)

        conn.executemany(
            """
            INSERT INTO recipes (
                name, localized_name, description, primary_category, energy_required,
                main_product, subgroup, recipe_order, allow_productivity,
                allow_as_intermediate, allow_decomposition, allow_quality,
                hide_from_player_crafting, surface_conditions_json, maximum_productivity,
                proto_enabled, enabled_in_save, hidden, hidden_from_stats,
                is_void, void_type, is_parameter, productivity_bonus, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            recipe_rows,
        )
        conn.executemany("INSERT INTO recipe_categories (recipe_name, category) VALUES (?, ?)", recipe_cat_rows)
        conn.executemany(
            """
            INSERT INTO recipe_ingredients (
                recipe_name, idx, item_kind, item_name, amount,
                temperature, min_temperature, max_temperature, ignored_by_stats, fluidbox_index
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ing_rows,
        )
        conn.executemany(
            """
            INSERT INTO recipe_products (
                recipe_name, idx, item_kind, item_name, amount, amount_min, amount_max,
                probability, extra_count_fraction, expected_amount,
                temperature, ignored_by_productivity, ignored_by_stats, fluidbox_index
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            prod_rows,
        )

        # 7. Technologies, prerequisites, ingredients, unlocks, effects
        tech_rows: list[tuple[Any, ...]] = []
        prereq_rows: list[tuple[str, str]] = []
        tech_ing_rows: list[tuple[str, str, float]] = []
        tech_unlock_rows: list[tuple[str, str]] = []
        tech_effect_rows: list[tuple[Any, ...]] = []
        recipe_to_unlock_techs: dict[str, list[str]] = {}

        for tname, proto in (raw.get("technology") or {}).items():
            if not isinstance(proto, dict):
                continue
            live_t = live_techs.get(tname) or {}
            unit = proto.get("unit") or {}

            unit_count = live_t.get("research_unit_count")
            if unit_count is None and isinstance(unit.get("count"), (int, float)):
                unit_count = int(unit["count"])
            live_energy = live_t.get("research_unit_energy")
            if isinstance(live_energy, (int, float)):
                # LuaTechnology.research_unit_energy is reported in ticks (60 ticks = 1 second).
                unit_time = float(live_energy) / 60.0
            elif isinstance(unit.get("time"), (int, float)):
                unit_time = float(unit["time"])
            else:
                unit_time = None
            trigger_obj = live_t.get("research_trigger") or proto.get("research_trigger")
            has_trigger = 1 if (live_t.get("has_trigger") or trigger_obj) else 0
            trigger_json = json.dumps(trigger_obj, separators=(",", ":")) if isinstance(trigger_obj, dict) else None

            loc_name = tech_names.get(tname) or tname
            loc_desc = tech_descs.get(tname)
            icon_rel = _find_icon(icons_dir, "technology", tname)

            tech_rows.append(
                (
                    tname,
                    loc_name,
                    loc_desc,
                    1 if live_t.get("researched") else 0,
                    int(live_t.get("level") or 1),
                    1 if live_t.get("enabled", True) else 0,
                    float(live_t.get("saved_progress") or 0.0),
                    unit_count,
                    unit_time,
                    unit.get("count_formula"),
                    has_trigger,
                    trigger_json,
                    1 if proto.get("upgrade") else 0,
                    str(proto["max_level"]) if proto.get("max_level") is not None else None,
                    proto.get("order"),
                    1 if proto.get("hidden") else 0,
                    icon_rel,
                )
            )

            # Prerequisites (prefer live force prerequisites if present, else prototype)
            prereqs = live_t.get("prerequisites")
            if prereqs is None:
                prereqs = proto.get("prerequisites") or []
            for p in dict.fromkeys(prereqs):
                prereq_rows.append((tname, str(p)))

            # Research ingredients (prefer live evaluated ingredients, else prototype unit)
            live_ings = live_t.get("research_unit_ingredients")
            if live_ings:
                for ing in live_ings:
                    tech_ing_rows.append((tname, str(ing["name"]), float(ing.get("amount", 1))))
            else:
                for ing in unit.get("ingredients") or []:
                    if isinstance(ing, list) and len(ing) >= 2:
                        tech_ing_rows.append((tname, str(ing[0]), float(ing[1])))
                    elif isinstance(ing, dict) and "name" in ing:
                        tech_ing_rows.append((tname, str(ing["name"]), float(ing.get("amount", 1))))

            # Effects & recipe unlocks
            seen_unlocks: set[str] = set()
            for idx, eff in enumerate(proto.get("effects") or []):
                if not isinstance(eff, dict):
                    continue
                etype = str(eff.get("type", "unknown"))
                target = eff.get("recipe") or eff.get("ammo_category") or eff.get("turret_id")
                mod_val = eff.get("modifier")
                mod_num = float(mod_val) if isinstance(mod_val, (int, float)) else None
                tech_effect_rows.append((tname, idx, etype, str(target) if target else None, mod_num, json.dumps(eff)))
                if etype == "unlock-recipe" and eff.get("recipe"):
                    r = str(eff["recipe"])
                    if r not in seen_unlocks:
                        seen_unlocks.add(r)
                        tech_unlock_rows.append((tname, r))
                        recipe_to_unlock_techs.setdefault(r, []).append(tname)

        conn.executemany(
            """
            INSERT INTO technologies (
                name, localized_name, description, researched, level, enabled, saved_progress,
                unit_count, unit_time, unit_count_formula, has_trigger, research_trigger_json,
                is_upgrade, max_level, tech_order, hidden, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            tech_rows,
        )
        conn.executemany("INSERT INTO tech_prerequisites (tech_name, prerequisite) VALUES (?, ?)", prereq_rows)
        conn.executemany("INSERT INTO tech_ingredients (tech_name, item_name, amount) VALUES (?, ?, ?)", tech_ing_rows)
        conn.executemany("INSERT INTO tech_unlocks (tech_name, recipe_name) VALUES (?, ?)", tech_unlock_rows)
        conn.executemany(
            """
            INSERT INTO tech_effects (tech_name, idx, effect_type, target, modifier, raw_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            tech_effect_rows,
        )

        # 8. Machines (crafting machines, furnaces, miners, boilers, generators, offshore pumps, rocket silos)
        machine_rows: list[tuple[Any, ...]] = []
        machine_cat_rows: list[tuple[str, str]] = []

        for mtype in _MACHINE_TYPES:
            for mname, proto in (raw.get(mtype) or {}).items():
                if not isinstance(proto, dict):
                    continue
                es = proto.get("energy_source") or {}
                es_type = es.get("type")
                usage_w = parse_energy_value(
                    proto.get("energy_usage")
                    or proto.get("energy_consumption")
                    or proto.get("consumption")
                    or proto.get("power_input")
                    or proto.get("passive_energy_usage")
                )
                drain_w = parse_energy_value(es.get("drain"))

                fuel_cats = _extract_fuel_categories(es, default_chemical=(es_type == "burner"))

                es_fluid_box = es.get("fluid_box") or {}
                fuel_fluid_filter = es_fluid_box.get("filter") if isinstance(es_fluid_box, dict) else None
                proto_in_fb = proto.get("fluid_box") or proto.get("input_fluid_box") or proto.get("fuel_fluid_box") or {}
                input_fluid_filter = proto_in_fb.get("filter") if isinstance(proto_in_fb, dict) else None
                proto_out_fb = proto.get("output_fluid_box") or {}
                output_fluid_filter = proto_out_fb.get("filter") if isinstance(proto_out_fb, dict) else None

                is_gen = mtype in ("generator", "fusion-generator")
                burns_fluid = 1 if (proto.get("burns_fluid") if is_gen else es.get("burns_fluid")) else 0
                scale_fluid_usage = (
                    1 if (proto.get("scale_fluid_usage") if is_gen else es.get("scale_fluid_usage")) else 0
                )
                fluid_usage_per_tick = (
                    proto.get("fluid_usage_per_tick")
                    if is_gen
                    else es.get("fluid_usage_per_tick")
                )
                if fluid_usage_per_tick is None and proto.get("max_fluid_usage") is not None:
                    fluid_usage_per_tick = proto.get("max_fluid_usage")
                effectivity = (
                    proto.get("effectivity")
                    if (is_gen and proto.get("effectivity") is not None)
                    else es.get("effectivity")
                )
                target_temp = (
                    float(proto["target_temperature"])
                    if proto.get("target_temperature") is not None
                    else None
                )
                max_temp = (
                    float(proto["maximum_temperature"])
                    if (is_gen and proto.get("maximum_temperature") is not None)
                    else None
                )
                max_power_output_w = parse_energy_value(proto.get("max_power_output")) if is_gen else None

                emissions = None
                epm = es.get("emissions_per_minute")
                if isinstance(epm, dict) and epm:
                    emissions = float(sum(v for v in epm.values() if isinstance(v, (int, float))))

                er = proto.get("effect_receiver") or {}
                base_eff = er.get("base_effect") or {}
                base_prod = float(base_eff.get("productivity") or 0.0)

                place_item = place_result_to_item.get(mname)
                if not place_item:
                    minable = proto.get("minable") or {}
                    if isinstance(minable, dict) and minable.get("result"):
                        place_item = str(minable["result"])

                unlocked = 1 if (place_item and place_item in enabled_craftable_items) else 0
                unlock_techs: list[str] = []
                if place_item:
                    for rname in item_to_crafting_recipes.get(place_item, []):
                        for tn in recipe_to_unlock_techs.get(rname, []):
                            if tn not in unlock_techs:
                                unlock_techs.append(tn)

                loc_name = entity_names.get(mname) or (item_names.get(place_item) if place_item else None) or mname
                loc_desc = entity_descs.get(mname)
                icon_rel = _find_icon(icons_dir, "entity", mname) or (
                    _find_icon(icons_dir, "item", place_item) if place_item else None
                )
                m_subgroup = proto.get("subgroup") or (item_subgroup_by_name.get(place_item) if place_item else None)
                m_order = proto.get("order") or (item_order_by_name.get(place_item) if place_item else None)
                col_w, col_h = _extract_box_dims(proto)
                compact_fbs = _extract_compact_fluid_boxes(proto)
                fb_json = json.dumps(compact_fbs, separators=(",", ":")) if compact_fbs else None
                can_mirror = _can_mirror_machine(mtype, proto)

                machine_rows.append(
                    (
                        mname,
                        mtype,
                        loc_name,
                        loc_desc,
                        place_item,
                        m_subgroup,
                        m_order,
                        col_w,
                        col_h,
                        proto.get("crafting_speed"),
                        proto.get("mining_speed"),
                        proto.get("pumping_speed"),
                        usage_w,
                        drain_w,
                        es_type,
                        json.dumps(fuel_cats) if fuel_cats else None,
                        burns_fluid,
                        scale_fluid_usage,
                        fluid_usage_per_tick,
                        fuel_fluid_filter,
                        effectivity,
                        target_temp,
                        max_temp,
                        max_power_output_w,
                        input_fluid_filter,
                        output_fluid_filter,
                        int(proto.get("module_slots") or 0),
                        json.dumps(proto["allowed_effects"]) if proto.get("allowed_effects") is not None else None,
                        base_prod,
                        emissions,
                        1 if proto.get("hidden") else 0,
                        unlocked,
                        json.dumps(sorted(unlock_techs)) if unlock_techs else None,
                        icon_rel,
                        fb_json,
                        can_mirror,
                    )
                )

                cats = proto.get("crafting_categories") or proto.get("resource_categories") or []
                for cat in dict.fromkeys(cats):
                    machine_cat_rows.append((mname, str(cat)))

        conn.executemany(
            """
            INSERT INTO machines (
                name, entity_type, localized_name, description, place_item,
                subgroup, entity_order, collision_width, collision_height,
                crafting_speed, mining_speed, pumping_speed,
                energy_usage_w, drain_w, energy_source_type, fuel_categories_json,
                burns_fluid, scale_fluid_usage, fluid_usage_per_tick, fuel_fluid_filter,
                effectivity, target_temperature, max_temperature, max_power_output_w,
                input_fluid_filter, output_fluid_filter,
                module_slots, allowed_effects_json, base_productivity,
                emissions_per_min, hidden, unlocked_in_save, unlock_techs_json, icon_path,
                fluid_boxes_json, can_mirror
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            machine_rows,
        )
        conn.executemany("INSERT INTO machine_categories (machine_name, category) VALUES (?, ?)", machine_cat_rows)

        # 8a. Logistics entities (belts, undergrounds, splitters, inserters, pipes, poles, roboports, logistic chests)
        logistics_rows: list[tuple[Any, ...]] = []
        seen_logistics: set[str] = set()
        for ltype in _LOGISTICS_TYPES:
            for lname, proto in sorted((raw.get(ltype) or {}).items()):
                if not isinstance(proto, dict) or lname in seen_logistics:
                    continue
                seen_logistics.add(lname)
                place_item = _extract_place_item(lname, proto, place_result_to_item)
                unlocked = 1 if (place_item and place_item in enabled_craftable_items) else 0
                unlock_techs_l: list[str] = []
                if place_item:
                    for rname in item_to_crafting_recipes.get(place_item, []):
                        for tn in recipe_to_unlock_techs.get(rname, []):
                            if tn not in unlock_techs_l:
                                unlock_techs_l.append(tn)
                loc_name = entity_names.get(lname) or (item_names.get(place_item) if place_item else None) or lname
                icon_rel = _find_icon(icons_dir, "entity", lname) or (
                    _find_icon(icons_dir, "item", place_item) if place_item else None
                )
                col_w, col_h = _extract_box_dims(proto)

                speed_val: float | None = None
                if proto.get("speed") is not None:
                    speed_val = float(proto["speed"])

                max_dist: int | None = None
                conn_cats_json: str | None = None
                if ltype == "underground-belt":
                    if proto.get("max_distance") is not None:
                        max_dist = int(proto["max_distance"])
                elif ltype in ("pipe", "pipe-to-ground"):
                    p_md, p_cats = _extract_pipe_meta(proto)
                    max_dist = p_md
                    conn_cats_json = json.dumps(p_cats, separators=(",", ":"))

                pickup_xy = _parse_xy(proto.get("pickup_position")) if ltype == "inserter" else None
                insert_xy = _parse_xy(proto.get("insert_position")) if ltype == "inserter" else None
                es_l = proto.get("energy_source") or {}
                es_type_l = es_l.get("type") if isinstance(es_l, dict) else None

                logistics_rows.append(
                    (
                        lname,
                        ltype,
                        loc_name,
                        place_item,
                        col_w,
                        col_h,
                        speed_val,
                        max_dist,
                        float(proto["supply_area_distance"]) if proto.get("supply_area_distance") is not None else None,
                        float(proto["maximum_wire_distance"]) if proto.get("maximum_wire_distance") is not None else None,
                        pickup_xy[0] if pickup_xy else None,
                        pickup_xy[1] if pickup_xy else None,
                        insert_xy[0] if insert_xy else None,
                        insert_xy[1] if insert_xy else None,
                        float(proto["rotation_speed"]) if proto.get("rotation_speed") is not None else None,
                        float(proto["extension_speed"]) if proto.get("extension_speed") is not None else None,
                        int(proto["filter_count"]) if proto.get("filter_count") is not None else None,
                        es_type_l,
                        str(proto["logistic_mode"]) if proto.get("logistic_mode") else None,
                        float(proto["logistics_radius"]) if proto.get("logistics_radius") is not None else None,
                        conn_cats_json,
                        1 if proto.get("hidden") else 0,
                        unlocked,
                        json.dumps(sorted(unlock_techs_l)) if unlock_techs_l else None,
                        icon_rel,
                    )
                )
        conn.executemany(
            """
            INSERT INTO logistics_entities (
                name, entity_type, localized_name, place_item,
                collision_width, collision_height, speed, max_distance,
                supply_area_distance, maximum_wire_distance,
                pickup_x, pickup_y, insert_x, insert_y,
                rotation_speed, extension_speed, filter_count,
                energy_source_type, logistic_mode, logistics_radius,
                connection_categories_json, hidden, unlocked_in_save,
                unlock_techs_json, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            logistics_rows,
        )

        # 8b. Modules
        module_rows: list[tuple[Any, ...]] = []
        for mod_name, proto in sorted((raw.get("module") or {}).items()):
            if not isinstance(proto, dict):
                continue
            eff = proto.get("effect") or {}
            unlocked = 1 if mod_name in enabled_craftable_items else 0
            unlock_techs: list[str] = []
            for rname in item_to_crafting_recipes.get(mod_name, []):
                for tn in recipe_to_unlock_techs.get(rname, []):
                    if tn not in unlock_techs:
                        unlock_techs.append(tn)
            module_rows.append(
                (
                    mod_name,
                    item_names.get(mod_name) or mod_name,
                    str(proto.get("category") or "module"),
                    int(proto.get("tier") or 1),
                    float(eff.get("speed") or 0.0),
                    float(eff.get("productivity") or 0.0),
                    float(eff.get("consumption") or 0.0),
                    float(eff.get("pollution") or 0.0),
                    1 if proto.get("hidden") else 0,
                    unlocked,
                    json.dumps(sorted(unlock_techs)) if unlock_techs else None,
                    _find_icon(icons_dir, "item", mod_name),
                )
            )
        conn.executemany(
            """
            INSERT INTO modules (
                name, localized_name, category, tier,
                speed_bonus, productivity_bonus, consumption_bonus, pollution_bonus,
                hidden, unlocked_in_save, unlock_techs_json, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            module_rows,
        )

        # 8c. Beacons
        beacon_rows: list[tuple[Any, ...]] = []
        for bname, proto in sorted((raw.get("beacon") or {}).items()):
            if not isinstance(proto, dict):
                continue
            place_item = place_result_to_item.get(bname)
            if not place_item:
                minable = proto.get("minable") or {}
                if isinstance(minable, dict) and minable.get("result"):
                    place_item = str(minable["result"])
            # Pyanodon AM:FM beacon variants share a base place item (beacon / beacon-mk01)
            if not place_item:
                if bname.startswith("diet-beacon-AM") and "beacon-mk01" in item_to_crafting_recipes:
                    place_item = "beacon-mk01"
                elif bname.startswith("beacon-AM") and "beacon" in item_to_crafting_recipes:
                    place_item = "beacon"
                elif bname == "beacon" and "beacon" in item_to_crafting_recipes:
                    place_item = "beacon"
            unlocked = 1 if (place_item and place_item in enabled_craftable_items) else 0
            unlock_techs = []
            if place_item:
                for rname in item_to_crafting_recipes.get(place_item, []):
                    for tn in recipe_to_unlock_techs.get(rname, []):
                        if tn not in unlock_techs:
                            unlock_techs.append(tn)
            profile = proto.get("profile")
            allowed_effects = proto.get("allowed_effects")
            usage_w = parse_energy_value(proto.get("energy_usage") or proto.get("energy_consumption"))
            loc_name = entity_names.get(bname) or (item_names.get(place_item) if place_item else None) or bname
            icon_rel = _find_icon(icons_dir, "entity", bname) or (
                _find_icon(icons_dir, "item", place_item) if place_item else None
            )
            beacon_rows.append(
                (
                    bname,
                    loc_name,
                    place_item,
                    int(proto.get("module_slots") or 0),
                    float(proto.get("distribution_effectivity") or 0.5),
                    json.dumps(profile) if isinstance(profile, list) else None,
                    usage_w,
                    json.dumps(allowed_effects) if allowed_effects is not None else None,
                    1 if proto.get("hidden") else 0,
                    unlocked,
                    json.dumps(sorted(unlock_techs)) if unlock_techs else None,
                    icon_rel,
                )
            )
        conn.executemany(
            """
            INSERT INTO beacons (
                name, localized_name, place_item, module_slots,
                distribution_effectivity, profile_json, energy_usage_w,
                allowed_effects_json, hidden, unlocked_in_save, unlock_techs_json, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            beacon_rows,
        )

        # 9. Resources
        res_rows: list[tuple[Any, ...]] = []
        res_prod_rows: list[tuple[Any, ...]] = []
        for rname, proto in (raw.get("resource") or {}).items():
            if not isinstance(proto, dict):
                continue
            minable = proto.get("minable") or {}
            res_rows.append(
                (
                    rname,
                    entity_names.get(rname) or item_names.get(rname) or rname,
                    str(proto.get("category") or "basic-solid"),
                    float(minable.get("mining_time") or 1.0),
                    minable.get("required_fluid"),
                    minable.get("fluid_amount"),
                    1 if proto.get("infinite") else 0,
                    _find_icon(icons_dir, "entity", rname) or _find_icon(icons_dir, "item", rname),
                )
            )
            results = minable.get("results")
            if not results and minable.get("result"):
                results = [{"type": "item", "name": minable["result"], "amount": minable.get("count", 1)}]
            for idx, prod in enumerate(results or []):
                _, _, _, prob, _, expected = _compute_product_stats(prod)
                res_prod_rows.append(
                    (
                        rname,
                        idx,
                        str(prod.get("type", "item")),
                        str(prod["name"]),
                        expected,
                        prob,
                    )
                )

        conn.executemany(
            """
            INSERT INTO resources (
                name, localized_name, category, mining_time,
                required_fluid, fluid_amount, infinite, icon_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            res_rows,
        )
        conn.executemany(
            """
            INSERT INTO resource_products (
                resource_name, idx, item_kind, item_name, expected_amount, probability
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            res_prod_rows,
        )

        conn.commit()
    finally:
        conn.close()

    tmp_db.replace(db_path)
    return db_path
