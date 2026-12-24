"""Export immutable Flow Builder prototypes and dynamic save-state payloads from game_data.sqlite."""

from __future__ import annotations

import json
import math
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..site.assets import sha256_prefix
from ..site.icons import IconRegistry
from ..site.nav import join_url, normalize_base_url

_PREFERRED_RAW_ORDER: tuple[str, ...] = (
    "item:iron-ore",
    "item:copper-ore",
    "item:raw-coal",
    "item:stone",
    "item:coal",
    "item:ore-quartz",
    "item:ore-aluminium",
    "item:ore-lead",
    "item:ore-tin",
    "item:ore-nickel",
    "item:ore-zinc",
    "item:ore-chromium",
    "item:ore-titanium",
    "item:nexelit-ore",
    "item:uranium-ore",
    "item:raw-borax",
    "item:salt",
    "fluid:crude-oil",
    "item:kr-rare-metal-ore",
    "item:kr-imersite",
    "fluid:kr-mineral-water",
    "item:se-vulcanite",
    "item:se-cryonite",
    "item:se-beryllium-ore",
    "item:se-holmium-ore",
    "item:se-iridium-ore",
    "item:se-vitamelange",
    "item:se-naquium-ore",
    "item:se-methane-ice",
    "item:se-water-ice",
    "item:scrap",
    "item:tungsten-ore",
    "item:calcite",
    "fluid:lithium-brine",
    "fluid:fluorine",
    "fluid:lava",
    "fluid:ammoniacal-solution",
)

_PREFERRED_CHEMICAL_FUELS: tuple[str, ...] = (
    "raw-coal",
    "coal-dust",
    "coal",
    "coke",
    "kr-coke",
    "crushed-coal",
    "coarse-coal",
    "coal-briquette",
    "solid-fuel",
    "se-vulcanite-block",
    "rocket-fuel",
)


@dataclass(frozen=True)
class RecipesPayload:
    mods_hash: str
    prototypes: dict[str, Any]
    save_state: dict[str, Any]
    icon_entries: dict[str, str]
    src_icons_dir: Path | None
    item_count: int
    recipe_count: int


def _table_columns(conn: sqlite3.Connection, table_name: str) -> set[str]:
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table_name})")}


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def _compute_mods_hash(conn: sqlite3.Connection, meta: dict[str, str]) -> str:
    fp = meta.get("mods_fingerprint")
    if not fp:
        rows = conn.execute(
            "SELECT name, version FROM mods WHERE active_in_save = 1 ORDER BY name"
        ).fetchall()
        fp = json.dumps([[r["name"], r["version"]] for r in rows], separators=(",", ":"))
    return sha256_prefix(fp.encode("utf-8"), length=12)


def export_recipes_payloads(
    db_path: Path | str,
    *,
    icons_dir_override: Path | None = None,
    base_url: str = "/",
) -> RecipesPayload:
    """Read `game_data.sqlite` and return immutable prototypes + dynamic save-state for Flow Builder."""
    norm_base = normalize_base_url(base_url)
    conn = sqlite3.connect(Path(db_path).resolve())
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        mods_hash = _compute_mods_hash(conn, meta)
        icons_base = join_url(norm_base, f"assets/immutable/icons/{mods_hash}/")
        src_icons_str = meta.get("icons_dir", "")
        src_icons_dir = icons_dir_override or (Path(src_icons_str) if src_icons_str else None)
        if src_icons_dir and not src_icons_dir.is_dir():
            src_icons_dir = None

        icons = IconRegistry(src_icons_dir)

        # 1. Items & Fluids
        item_cols = _table_columns(conn, "items")
        has_fuel_cats = "fuel_categories_json" in item_cols
        items_out: dict[str, dict[str, Any]] = {}
        items_by_name_item: dict[str, sqlite3.Row] = {}
        for r in conn.execute("SELECT * FROM items ORDER BY kind, name"):
            key = f"{r['kind']}:{r['name']}"
            icon_webp = icons.register_raw_rel(r["icon_path"])
            if r["kind"] == "item":
                items_by_name_item[r["name"]] = r
            fuel_cats = (
                json.loads(r["fuel_categories_json"])
                if (has_fuel_cats and r["fuel_categories_json"])
                else ([r["fuel_category"]] if r["fuel_category"] else [])
            )
            entry: dict[str, Any] = {
                "k": r["kind"],
                "n": r["name"],
                "l": r["localized_name"],
                "fv": r["fuel_value_j"],
                "fc": r["fuel_category"],
                "fcs": fuel_cats,
                "br": r["burnt_result"],
                "ss": r["stack_size"],
                "i": icon_webp,
                "h": int(r["hidden"]),
            }
            if r["default_temperature"] is not None:
                entry["dt"] = float(r["default_temperature"])
            if r["max_temperature"] is not None:
                entry["mt"] = float(r["max_temperature"])
            if r["heat_capacity_j"] is not None:
                entry["hc"] = float(r["heat_capacity_j"])
            items_out[key] = entry

        # 2. Machines
        machine_cols = _table_columns(conn, "machines")
        has_power_cols = "target_temperature" in machine_cols
        has_bp_geom_cols = "fluid_boxes_json" in machine_cols and "can_mirror" in machine_cols
        m_cats: dict[str, list[str]] = {}
        for r in conn.execute("SELECT machine_name, category FROM machine_categories"):
            m_cats.setdefault(r["machine_name"], []).append(r["category"])

        machines_out: dict[str, dict[str, Any]] = {}
        unlocked_machines: list[str] = []
        for r in conn.execute("SELECT * FROM machines WHERE place_item IS NOT NULL ORDER BY name"):
            icon_webp = icons.register_raw_rel(r["icon_path"])
            speed = r["crafting_speed"] or r["mining_speed"] or r["pumping_speed"] or 1.0
            if r["unlocked_in_save"]:
                unlocked_machines.append(r["name"])
            col_w = r["collision_width"]
            col_h = r["collision_height"]
            tw = int(math.ceil(max(float(col_w) - 1e-6, 0.1))) if col_w is not None else 3
            th = int(math.ceil(max(float(col_h) - 1e-6, 0.1))) if col_h is not None else 3
            mach_entry: dict[str, Any] = {
                "n": r["name"],
                "et": r["entity_type"],
                "l": r["localized_name"],
                "pi": r["place_item"],
                "tw": tw,
                "th": th,
                "sp": float(speed),
                "eu": float(r["energy_usage_w"] or 0.0),
                "dr": float(r["drain_w"] or 0.0),
                "es": r["energy_source_type"] or "void",
                "fc": json.loads(r["fuel_categories_json"]) if r["fuel_categories_json"] else [],
                "ef": float(r["effectivity"]) if r["effectivity"] is not None else 1.0,
                "ms": int(r["module_slots"] or 0),
                "ae": json.loads(r["allowed_effects_json"]) if r["allowed_effects_json"] else None,
                "bp": float(r["base_productivity"] or 0.0),
                "ut": json.loads(r["unlock_techs_json"]) if r["unlock_techs_json"] else [],
                "cats": m_cats.get(r["name"], []),
                "i": icon_webp,
            }
            if has_bp_geom_cols:
                if r["fluid_boxes_json"]:
                    mach_entry["fb"] = json.loads(r["fluid_boxes_json"])
                mach_entry["mir"] = int(r["can_mirror"])
            if r["burns_fluid"]:
                mach_entry["bf"] = 1
            if r["scale_fluid_usage"]:
                mach_entry["sfu"] = 1
            if r["fluid_usage_per_tick"] is not None:
                mach_entry["fupt"] = float(r["fluid_usage_per_tick"])
            if has_power_cols:
                if r["target_temperature"] is not None:
                    mach_entry["tt"] = float(r["target_temperature"])
                if r["max_temperature"] is not None:
                    mach_entry["mt"] = float(r["max_temperature"])
                if r["max_power_output_w"] is not None:
                    mach_entry["mpo"] = float(r["max_power_output_w"])
                if r["input_fluid_filter"]:
                    mach_entry["iff"] = r["input_fluid_filter"]
                if r["output_fluid_filter"]:
                    mach_entry["off"] = r["output_fluid_filter"]
            machines_out[r["name"]] = mach_entry

        # 2b. Logistics entities
        logistics_out: dict[str, dict[str, dict[str, Any]]] = {
            "belts": {},
            "undergrounds": {},
            "splitters": {},
            "inserters": {},
            "pipes": {},
            "pipe_undergrounds": {},
            "poles": {},
            "roboports": {},
            "chests": {},
        }
        unlocked_logistics: list[str] = []
        if _table_exists(conn, "logistics_entities"):
            for r in conn.execute("SELECT * FROM logistics_entities WHERE hidden = 0 ORDER BY entity_type, name"):
                icon_webp = icons.register_raw_rel(r["icon_path"])
                if r["unlocked_in_save"]:
                    unlocked_logistics.append(r["name"])
                ltype = r["entity_type"]
                cw = r["collision_width"]
                ch = r["collision_height"]
                tw = int(math.ceil(max(float(cw) - 1e-6, 0.1))) if cw is not None else 1
                th = int(math.ceil(max(float(ch) - 1e-6, 0.1))) if ch is not None else 1
                ut = json.loads(r["unlock_techs_json"]) if r["unlock_techs_json"] else []
                base_entry: dict[str, Any] = {
                    "n": r["name"],
                    "l": r["localized_name"],
                    "pi": r["place_item"],
                    "ut": ut,
                    "i": icon_webp,
                }
                if ltype == "transport-belt":
                    base_entry["sp"] = round(float(r["speed"] or 0.03125) * 480.0, 4)
                    logistics_out["belts"][r["name"]] = base_entry
                elif ltype == "underground-belt":
                    base_entry["sp"] = round(float(r["speed"] or 0.03125) * 480.0, 4)
                    base_entry["md"] = int(r["max_distance"] or 5)
                    logistics_out["undergrounds"][r["name"]] = base_entry
                elif ltype == "splitter":
                    base_entry["sp"] = round(float(r["speed"] or 0.03125) * 480.0, 4)
                    base_entry["tw"] = tw
                    base_entry["th"] = th
                    logistics_out["splitters"][r["name"]] = base_entry
                elif ltype == "inserter":
                    base_entry["px"] = float(r["pickup_x"] if r["pickup_x"] is not None else 0.0)
                    base_entry["py"] = float(r["pickup_y"] if r["pickup_y"] is not None else -1.0)
                    base_entry["ix"] = float(r["insert_x"] if r["insert_x"] is not None else 0.0)
                    base_entry["iy"] = float(r["insert_y"] if r["insert_y"] is not None else 1.2)
                    base_entry["rs"] = float(r["rotation_speed"] or 0.02)
                    base_entry["ex"] = float(r["extension_speed"] or 0.035)
                    base_entry["fc"] = int(r["filter_count"] or 0)
                    base_entry["es"] = r["energy_source_type"] or "electric"
                    logistics_out["inserters"][r["name"]] = base_entry
                elif ltype == "pipe":
                    base_entry["cc"] = json.loads(r["connection_categories_json"]) if r["connection_categories_json"] else ["default"]
                    logistics_out["pipes"][r["name"]] = base_entry
                elif ltype == "pipe-to-ground":
                    base_entry["md"] = int(r["max_distance"] or 10)
                    base_entry["cc"] = json.loads(r["connection_categories_json"]) if r["connection_categories_json"] else ["default"]
                    logistics_out["pipe_undergrounds"][r["name"]] = base_entry
                elif ltype == "electric-pole":
                    base_entry["tw"] = tw
                    base_entry["th"] = th
                    base_entry["sad"] = float(r["supply_area_distance"] or 2.5)
                    base_entry["mwd"] = float(r["maximum_wire_distance"] or 7.5)
                    logistics_out["poles"][r["name"]] = base_entry
                elif ltype == "roboport":
                    base_entry["tw"] = tw
                    base_entry["th"] = th
                    base_entry["lr"] = float(r["logistics_radius"] or 25.0)
                    logistics_out["roboports"][r["name"]] = base_entry
                elif ltype == "logistic-container":
                    base_entry["tw"] = tw
                    base_entry["th"] = th
                    base_entry["lm"] = r["logistic_mode"] or "storage"
                    logistics_out["chests"][r["name"]] = base_entry
            unlocked_logistics.sort()

        # 3. Modules
        modules_out: list[dict[str, Any]] = []
        unlocked_modules: list[str] = []
        if _table_exists(conn, "modules"):
            for r in conn.execute("SELECT * FROM modules WHERE hidden = 0 ORDER BY category, tier, name"):
                icon_webp = icons.register_raw_rel(r["icon_path"])
                if r["unlocked_in_save"]:
                    unlocked_modules.append(r["name"])
                modules_out.append(
                    {
                        "n": r["name"],
                        "l": r["localized_name"],
                        "cat": r["category"],
                        "t": int(r["tier"]),
                        "sp": float(r["speed_bonus"]),
                        "pr": float(r["productivity_bonus"]),
                        "co": float(r["consumption_bonus"]),
                        "po": float(r["pollution_bonus"]),
                        "ut": json.loads(r["unlock_techs_json"]) if r["unlock_techs_json"] else [],
                        "i": icon_webp,
                    }
                )

        # 4. Beacons
        beacons_out: list[dict[str, Any]] = []
        unlocked_beacons: list[str] = []
        if _table_exists(conn, "beacons"):
            for r in conn.execute("SELECT * FROM beacons WHERE hidden = 0 ORDER BY name"):
                icon_webp = icons.register_raw_rel(r["icon_path"])
                if r["unlocked_in_save"]:
                    unlocked_beacons.append(r["name"])
                beacons_out.append(
                    {
                        "n": r["name"],
                        "l": r["localized_name"],
                        "pi": r["place_item"],
                        "ms": int(r["module_slots"]),
                        "de": float(r["distribution_effectivity"]),
                        "pf": json.loads(r["profile_json"]) if r["profile_json"] else None,
                        "eu": float(r["energy_usage_w"] or 0.0),
                        "ae": json.loads(r["allowed_effects_json"]) if r["allowed_effects_json"] else None,
                        "ut": json.loads(r["unlock_techs_json"]) if r["unlock_techs_json"] else [],
                        "i": icon_webp,
                    }
                )

        # 5. Recipes
        r_cats: dict[str, list[str]] = {}
        for r in conn.execute("SELECT recipe_name, category FROM recipe_categories"):
            r_cats.setdefault(r["recipe_name"], []).append(r["category"])

        ing_cols = _table_columns(conn, "recipe_ingredients")
        has_ing_fbi = "fluidbox_index" in ing_cols
        r_ings: dict[str, list[list[Any]]] = {}
        ing_sql = (
            "SELECT recipe_name, item_kind, item_name, amount, fluidbox_index FROM recipe_ingredients ORDER BY idx"
            if has_ing_fbi
            else "SELECT recipe_name, item_kind, item_name, amount FROM recipe_ingredients ORDER BY idx"
        )
        for r in conn.execute(ing_sql):
            row_val: list[Any] = [r["item_kind"], r["item_name"], float(r["amount"])]
            if has_ing_fbi and r["fluidbox_index"] is not None:
                row_val.append(int(r["fluidbox_index"]))
            r_ings.setdefault(r["recipe_name"], []).append(row_val)

        prod_cols = _table_columns(conn, "recipe_products")
        has_prod_fbi = "fluidbox_index" in prod_cols
        r_prods: dict[str, list[list[Any]]] = {}
        prod_sql = (
            "SELECT recipe_name, item_kind, item_name, expected_amount, probability, ignored_by_productivity, fluidbox_index "
            "FROM recipe_products ORDER BY idx"
            if has_prod_fbi
            else "SELECT recipe_name, item_kind, item_name, expected_amount, probability, ignored_by_productivity "
            "FROM recipe_products ORDER BY idx"
        )
        for r in conn.execute(prod_sql):
            row_val = [
                r["item_kind"],
                r["item_name"],
                float(r["expected_amount"]),
                float(r["probability"]),
                float(r["ignored_by_productivity"] or 0.0),
            ]
            if has_prod_fbi and r["fluidbox_index"] is not None:
                row_val.append(int(r["fluidbox_index"]))
            r_prods.setdefault(r["recipe_name"], []).append(row_val)

        r_techs: dict[str, list[str]] = {}
        t_unlocks: dict[str, list[str]] = {}
        for r in conn.execute("SELECT tech_name, recipe_name FROM tech_unlocks"):
            r_techs.setdefault(r["recipe_name"], []).append(r["tech_name"])
            t_unlocks.setdefault(r["tech_name"], []).append(r["recipe_name"])

        recipes_out: dict[str, dict[str, Any]] = {}
        enabled_recipes: list[str] = []
        recipe_prod_bonuses: dict[str, float] = {}
        for r in conn.execute("SELECT * FROM recipes WHERE is_parameter = 0 ORDER BY name"):
            icon_webp = icons.register_raw_rel(r["icon_path"]) if not r["hidden"] else None
            if r["enabled_in_save"]:
                enabled_recipes.append(r["name"])
            pb = float(r["productivity_bonus"] or 0.0)
            if abs(pb) > 1e-12:
                recipe_prod_bonuses[r["name"]] = pb
            recipes_out[r["name"]] = {
                "n": r["name"],
                "l": r["localized_name"],
                "pc": r["primary_category"],
                "sg": r["subgroup"],
                "cats": r_cats.get(r["name"], [r["primary_category"]]),
                "t": float(r["energy_required"]),
                "ap": int(r["allow_productivity"]),
                "mp": float(r["maximum_productivity"]) if r["maximum_productivity"] is not None else None,
                "mpr": r["main_product"],
                "pe": int(r["proto_enabled"]),
                "h": int(r["hidden"]),
                "v": int(r["is_void"]),
                "vt": r["void_type"],
                "ut": sorted(r_techs.get(r["name"], [])),
                "i": icon_webp,
                "in": r_ings.get(r["name"], []),
                "out": r_prods.get(r["name"], []),
            }

        # 6. Technologies
        t_prereqs: dict[str, list[str]] = {}
        for r in conn.execute("SELECT tech_name, prerequisite FROM tech_prerequisites"):
            t_prereqs.setdefault(r["tech_name"], []).append(r["prerequisite"])

        t_ings: dict[str, list[list[Any]]] = {}
        for r in conn.execute("SELECT tech_name, item_name, amount FROM tech_ingredients ORDER BY item_name"):
            t_ings.setdefault(r["tech_name"], []).append([r["item_name"], float(r["amount"])])

        techs_out: dict[str, dict[str, Any]] = {}
        researched_techs: list[str] = []
        techs_total = 0
        for r in conn.execute("SELECT * FROM technologies WHERE hidden = 0 ORDER BY name"):
            techs_total += 1
            if r["researched"]:
                researched_techs.append(r["name"])
            techs_out[r["name"]] = {
                "n": r["name"],
                "l": r["localized_name"],
                "uc": r["unit_count"],
                "ut": r["unit_time"],
                "tr": int(r["has_trigger"]),
                "pre": sorted(t_prereqs.get(r["name"], [])),
                "ing": t_ings.get(r["name"], []),
                "un": sorted(t_unlocks.get(r["name"], [])),
            }

        # 7. Raw mineable resources (plus non-water offshore-pumpable planetary fluids like lava / ammoniacal-solution)
        raw_set = {
            f"{r['item_kind']}:{r['item_name']}"
            for r in conn.execute("SELECT DISTINCT item_kind, item_name FROM resource_products")
            if f"{r['item_kind']}:{r['item_name']}" in items_out
        }
        raw_pumpable = meta.get("pumpable_fluids_json")
        if raw_pumpable:
            try:
                for fl_name in json.loads(raw_pumpable):
                    if isinstance(fl_name, str) and fl_name and fl_name != "water":
                        fl_key = f"fluid:{fl_name}"
                        if fl_key in items_out:
                            raw_set.add(fl_key)
            except json.JSONDecodeError:
                pass
        pref_rank = {k: idx for idx, k in enumerate(_PREFERRED_RAW_ORDER)}

        def _raw_sort_key(k: str) -> tuple[int, int, str]:
            if k in pref_rank:
                return (0, pref_rank[k], items_out[k]["l"].lower())
            name = items_out[k]["n"]
            if name == "se-core-fragment-omni":
                return (2, 0, items_out[k]["l"].lower())
            if name.startswith("se-core-fragment-"):
                return (2, 1, items_out[k]["l"].lower())
            return (1, 0, items_out[k]["l"].lower())

        raw_resources = sorted(raw_set, key=_raw_sort_key)

        # 8. Chemical fuels (curated order first, then any additional non-hidden, non-placeable chemical fuels)
        fuels_out: list[dict[str, Any]] = []
        seen_fuels: set[str] = set()

        def _append_fuel(row: sqlite3.Row) -> None:
            fname = row["name"]
            if fname in seen_fuels or not row["fuel_value_j"] or float(row["fuel_value_j"]) <= 0:
                return
            seen_fuels.add(fname)
            burnt = items_by_name_item.get(row["burnt_result"]) if row["burnt_result"] else None
            fuel_icon = icons.register_raw_rel(row["icon_path"])
            if burnt and burnt["icon_path"]:
                icons.register_raw_rel(burnt["icon_path"])
            fuels_out.append(
                {
                    "n": fname,
                    "l": row["localized_name"],
                    "mj": float(row["fuel_value_j"]) / 1e6,
                    "br": row["burnt_result"],
                    "bl": burnt["localized_name"] if burnt else row["burnt_result"],
                    "i": fuel_icon,
                }
            )

        for fname in _PREFERRED_CHEMICAL_FUELS:
            row = items_by_name_item.get(fname)
            if row and not row["hidden"]:
                _append_fuel(row)

        extra_chem_fuels = [
            row
            for row in items_by_name_item.values()
            if row["name"] not in seen_fuels
            and not row["hidden"]
            and row["fuel_value_j"]
            and float(row["fuel_value_j"]) > 0
            and not row["place_result"]
            and (
                row["fuel_category"] == "chemical"
                or (
                    has_fuel_cats
                    and row["fuel_categories_json"]
                    and "chemical" in json.loads(row["fuel_categories_json"])
                )
            )
        ]
        extra_chem_fuels.sort(key=lambda r: (float(r["fuel_value_j"]), r["localized_name"].lower()))
        for row in extra_chem_fuels:
            if len(fuels_out) >= 16:
                break
            _append_fuel(row)

        # 9. Save overview & force state
        fname = meta.get("default_force", "player")
        force = conn.execute("SELECT * FROM forces WHERE name = ?", (fname,)).fetchone()
        cur_res = force["current_research"] if force else None
        cur_res_loc = techs_out[cur_res]["l"] if (cur_res and cur_res in techs_out) else cur_res
        ticks = int(meta.get("game_tick", "0"))
        save_overview = {
            "save_filename": meta.get("save_filename", ""),
            "map_version": meta.get("map_version", ""),
            "extracted_at": meta.get("extracted_at", ""),
            "game_tick": ticks,
            "playtime_hours": ticks / (60 * 3600),
            "force": fname,
            "players": json.loads(force["players_json"]) if force else [],
            "current_research": cur_res,
            "current_research_localized": cur_res_loc,
            "research_progress": float(force["research_progress"]) if force else 0.0,
            "techs_researched": len(researched_techs),
            "techs_total": techs_total,
        }

        prototypes_payload: dict[str, Any] = {
            "schema_version": 2,
            "mods_hash": mods_hash,
            "icons_base": icons_base,
            "items": items_out,
            "machines": machines_out,
            "logistics": logistics_out,
            "modules": modules_out,
            "beacons": beacons_out,
            "recipes": recipes_out,
            "technologies": techs_out,
            "raw_resources": raw_resources,
            "fuels": fuels_out,
        }

        save_state_payload: dict[str, Any] = {
            "schema_version": 2,
            "prototypes_url": join_url(norm_base, f"assets/immutable/recipes/prototypes.{mods_hash}.json"),
            "save": save_overview,
            "researched_techs": researched_techs,
            "enabled_recipes": enabled_recipes,
            "recipe_productivity_bonuses": recipe_prod_bonuses,
            "unlocked_machines": unlocked_machines,
            "unlocked_logistics": unlocked_logistics,
            "unlocked_modules": unlocked_modules,
            "unlocked_beacons": unlocked_beacons,
        }

        return RecipesPayload(
            mods_hash=mods_hash,
            prototypes=prototypes_payload,
            save_state=save_state_payload,
            icon_entries=dict(icons.entries),
            src_icons_dir=src_icons_dir,
            item_count=len(items_out),
            recipe_count=len(recipes_out),
        )
    finally:
        conn.close()
