"""Export immutable Factoriopedia prototypes and dynamic save-state payloads from game_data.sqlite."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..site.assets import sha256_prefix
from ..site.icons import IconRegistry
from ..site.nav import join_url, normalize_base_url


@dataclass(frozen=True)
class PediaPayload:
    mods_hash: str
    prototypes: dict[str, Any]
    save_state: dict[str, Any]
    icon_entries: dict[str, str]
    src_icons_dir: Path | None
    item_count: int
    recipe_count: int
    machine_count: int
    resource_count: int


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def _table_columns(conn: sqlite3.Connection, table_name: str) -> set[str]:
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table_name})")}


def _compute_mods_hash(conn: sqlite3.Connection, meta: dict[str, str]) -> str:
    fp = meta.get("mods_fingerprint")
    if not fp:
        rows = conn.execute(
            "SELECT name, version FROM mods WHERE active_in_save = 1 ORDER BY name"
        ).fetchall()
        fp = json.dumps([[r["name"], r["version"]] for r in rows], separators=(",", ":"))
    return sha256_prefix(fp.encode("utf-8"), length=12)


def _loads_optional(raw: str | None) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


def export_pedia_payloads(
    db_path: Path | str,
    *,
    icons_dir_override: Path | None = None,
    base_url: str = "/",
) -> PediaPayload:
    """Read `game_data.sqlite` and compile split immutable/dynamic Factoriopedia JSON payloads."""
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

        item_cols = _table_columns(conn, "items")
        recipe_cols = _table_columns(conn, "recipes")
        machine_cols = _table_columns(conn, "machines")

        # 1. Item Groups & Subgroups
        item_groups_out: list[dict[str, Any]] = []
        if _table_exists(conn, "item_groups"):
            for r in conn.execute(
                "SELECT name, localized_name, group_order, icon_path "
                "FROM item_groups ORDER BY COALESCE(group_order, 'zzz'), name"
            ):
                icon_webp = icons.register_raw_rel(r["icon_path"]) or icons.resolve_and_register(
                    "item-group", r["name"]
                )
                item_groups_out.append(
                    {
                        "n": r["name"],
                        "l": r["localized_name"],
                        "o": r["group_order"] or "",
                        "i": icon_webp,
                    }
                )

        item_subgroups_out: dict[str, dict[str, Any]] = {}
        if _table_exists(conn, "item_subgroups"):
            for idx, r in enumerate(
                conn.execute(
                    "SELECT name, group_name, subgroup_order "
                    "FROM item_subgroups ORDER BY COALESCE(subgroup_order, 'zzz'), name"
                )
            ):
                item_subgroups_out[r["name"]] = {
                    "n": r["name"],
                    "g": r["group_name"],
                    "o": r["subgroup_order"] or "",
                    "r": idx,
                }

        # 2. Items & Fluids
        items_out: dict[str, dict[str, Any]] = {}
        item_meta_by_name: dict[str, sqlite3.Row] = {}
        has_item_v4 = "weight" in item_cols
        has_fuel_cats = "fuel_categories_json" in item_cols

        for r in conn.execute("SELECT * FROM items ORDER BY kind, COALESCE(item_order, 'zzz'), name"):
            key = f"{r['kind']}:{r['name']}"
            icon_webp = icons.register_raw_rel(r["icon_path"])
            if r["kind"] == "item" or r["name"] not in item_meta_by_name:
                item_meta_by_name[r["name"]] = r

            fuel_cats = _loads_optional(r["fuel_categories_json"]) if has_fuel_cats else None
            if not isinstance(fuel_cats, list):
                fuel_cats = [r["fuel_category"]] if r["fuel_category"] else []

            entry: dict[str, Any] = {
                "k": r["kind"],
                "n": r["name"],
                "st": r["subtype"],
                "l": r["localized_name"],
                "sg": r["subgroup"],
                "o": r["item_order"] or "",
                "h": int(r["hidden"]),
                "i": icon_webp,
            }
            if r["description"]:
                entry["d"] = r["description"]
            if r["stack_size"] is not None:
                entry["ss"] = int(r["stack_size"])
            if r["fuel_value_j"] is not None:
                entry["fv"] = float(r["fuel_value_j"])
            if r["fuel_category"]:
                entry["fc"] = r["fuel_category"]
            if fuel_cats:
                entry["fcs"] = fuel_cats
            if r["burnt_result"]:
                entry["br"] = r["burnt_result"]
            if r["default_temperature"] is not None:
                entry["dt"] = float(r["default_temperature"])
            if r["max_temperature"] is not None:
                entry["mt"] = float(r["max_temperature"])
            if r["heat_capacity_j"] is not None:
                entry["hc"] = float(r["heat_capacity_j"])
            if r["place_result"]:
                entry["pr"] = r["place_result"]
            if has_item_v4:
                if r["weight"] is not None:
                    entry["wt"] = float(r["weight"])
                if r["spoil_ticks"] is not None:
                    entry["spt"] = int(r["spoil_ticks"])
                if r["spoil_result"]:
                    entry["spr"] = r["spoil_result"]
                rlp = _loads_optional(r["rocket_launch_products_json"])
                if isinstance(rlp, list) and rlp:
                    entry["rlp"] = rlp

            items_out[key] = entry

        # 3. Recipes (non-parameter)
        r_cats: dict[str, list[str]] = {}
        for r in conn.execute("SELECT recipe_name, category FROM recipe_categories"):
            r_cats.setdefault(r["recipe_name"], []).append(r["category"])

        r_ings: dict[str, list[dict[str, Any]]] = {}
        for r in conn.execute(
            "SELECT recipe_name, item_kind, item_name, amount, temperature, min_temperature, max_temperature "
            "FROM recipe_ingredients ORDER BY idx"
        ):
            ing: dict[str, Any] = {
                "k": r["item_kind"],
                "n": r["item_name"],
                "a": float(r["amount"]),
            }
            if r["temperature"] is not None:
                ing["t"] = float(r["temperature"])
            if r["min_temperature"] is not None:
                ing["tmin"] = float(r["min_temperature"])
            if r["max_temperature"] is not None:
                ing["tmax"] = float(r["max_temperature"])
            r_ings.setdefault(r["recipe_name"], []).append(ing)

        r_prods: dict[str, list[dict[str, Any]]] = {}
        for r in conn.execute(
            "SELECT recipe_name, item_kind, item_name, amount, amount_min, amount_max, "
            "probability, extra_count_fraction, expected_amount, temperature, ignored_by_productivity "
            "FROM recipe_products ORDER BY idx"
        ):
            prod: dict[str, Any] = {
                "k": r["item_kind"],
                "n": r["item_name"],
                "p": float(r["probability"]),
                "e": float(r["expected_amount"]),
            }
            if r["amount"] is not None:
                prod["a"] = float(r["amount"])
            if r["amount_min"] is not None:
                prod["amin"] = float(r["amount_min"])
            if r["amount_max"] is not None:
                prod["amax"] = float(r["amount_max"])
            if r["extra_count_fraction"] and float(r["extra_count_fraction"]) > 0:
                prod["ex"] = float(r["extra_count_fraction"])
            if r["temperature"] is not None:
                prod["t"] = float(r["temperature"])
            if r["ignored_by_productivity"] and float(r["ignored_by_productivity"]) > 0:
                prod["ibp"] = float(r["ignored_by_productivity"])
            r_prods.setdefault(r["recipe_name"], []).append(prod)

        r_techs: dict[str, list[str]] = {}
        t_unlocks: dict[str, list[str]] = {}
        for r in conn.execute("SELECT tech_name, recipe_name FROM tech_unlocks"):
            r_techs.setdefault(r["recipe_name"], []).append(r["tech_name"])
            t_unlocks.setdefault(r["tech_name"], []).append(r["recipe_name"])

        recipes_out: dict[str, dict[str, Any]] = {}
        enabled_recipes: list[str] = []
        recipe_prod_bonuses: dict[str, float] = {}
        has_rec_v4 = "allow_quality" in recipe_cols

        for r in conn.execute("SELECT * FROM recipes WHERE is_parameter = 0 ORDER BY name"):
            icon_webp = icons.register_raw_rel(r["icon_path"])
            if r["enabled_in_save"]:
                enabled_recipes.append(r["name"])
            pb = float(r["productivity_bonus"] or 0.0)
            if abs(pb) > 1e-12:
                recipe_prod_bonuses[r["name"]] = round(pb, 6)

            # Inherit subgroup & order from main_product when unset (matching Factorio's Factoriopedia)
            sg = r["subgroup"]
            ord_str = r["recipe_order"] or ""
            mp = r["main_product"]
            if (not sg or not ord_str) and mp:
                mp_row = item_meta_by_name.get(mp)
                if mp_row is not None:
                    if not sg:
                        sg = mp_row["subgroup"]
                    if not ord_str:
                        ord_str = mp_row["item_order"] or ""
            if not icon_webp and mp:
                mp_row = item_meta_by_name.get(mp)
                if mp_row is not None:
                    icon_webp = icons.register_raw_rel(mp_row["icon_path"])

            rec_entry: dict[str, Any] = {
                "n": r["name"],
                "l": r["localized_name"],
                "pc": r["primary_category"],
                "cats": r_cats.get(r["name"], [r["primary_category"]]),
                "t": float(r["energy_required"]),
                "mpr": mp,
                "sg": sg,
                "o": ord_str,
                "ap": int(r["allow_productivity"]),
                "aq": int(r["allow_quality"]) if has_rec_v4 else 1,
                "hpc": int(r["hide_from_player_crafting"]) if has_rec_v4 else 0,
                "pe": int(r["proto_enabled"]),
                "h": int(r["hidden"]),
                "v": int(r["is_void"]),
                "vt": r["void_type"],
                "ut": sorted(set(r_techs.get(r["name"], []))),
                "in": r_ings.get(r["name"], []),
                "out": r_prods.get(r["name"], []),
                "i": icon_webp,
            }
            if r["description"]:
                rec_entry["d"] = r["description"]
            if r["maximum_productivity"] is not None:
                rec_entry["mp"] = float(r["maximum_productivity"])
            if has_rec_v4:
                sc = _loads_optional(r["surface_conditions_json"])
                if isinstance(sc, list) and sc:
                    rec_entry["sc"] = sc
            recipes_out[r["name"]] = rec_entry

        # 4. Machines (all crafting machines, furnaces, mining drills, boilers, offshore pumps, rocket silos)
        m_cats: dict[str, list[str]] = {}
        for r in conn.execute("SELECT machine_name, category FROM machine_categories"):
            m_cats.setdefault(r["machine_name"], []).append(r["category"])

        machines_out: dict[str, dict[str, Any]] = {}
        unlocked_machines: list[str] = []
        has_mach_v4 = "collision_width" in machine_cols
        has_mach_v5 = "target_temperature" in machine_cols

        for r in conn.execute("SELECT * FROM machines ORDER BY name"):
            icon_webp = icons.register_raw_rel(r["icon_path"])
            if r["unlocked_in_save"]:
                unlocked_machines.append(r["name"])

            speed = r["crafting_speed"] or r["mining_speed"] or r["pumping_speed"] or 1.0
            pi = r["place_item"]
            sg = r["subgroup"] if has_mach_v4 else None
            ord_str = (r["entity_order"] or "") if has_mach_v4 else ""
            if (not sg or not ord_str) and pi:
                pi_row = item_meta_by_name.get(pi)
                if pi_row is not None:
                    if not sg:
                        sg = pi_row["subgroup"]
                    if not ord_str:
                        ord_str = pi_row["item_order"] or ""

            mach_entry: dict[str, Any] = {
                "n": r["name"],
                "et": r["entity_type"],
                "l": r["localized_name"],
                "pi": pi,
                "sg": sg,
                "o": ord_str,
                "sp": float(speed),
                "eu": float(r["energy_usage_w"] or 0.0),
                "dr": float(r["drain_w"] or 0.0),
                "es": r["energy_source_type"] or "void",
                "fc": _loads_optional(r["fuel_categories_json"]) or [],
                "ef": float(r["effectivity"]) if r["effectivity"] is not None else 1.0,
                "ms": int(r["module_slots"] or 0),
                "ae": _loads_optional(r["allowed_effects_json"]),
                "bp": float(r["base_productivity"] or 0.0),
                "cats": m_cats.get(r["name"], []),
                "ut": _loads_optional(r["unlock_techs_json"]) or [],
                "h": int(r["hidden"]),
                "i": icon_webp,
            }
            if r["description"]:
                mach_entry["d"] = r["description"]
            if r["crafting_speed"] is not None:
                mach_entry["cs"] = float(r["crafting_speed"])
            if r["mining_speed"] is not None:
                mach_entry["msp"] = float(r["mining_speed"])
            if r["pumping_speed"] is not None:
                mach_entry["psp"] = float(r["pumping_speed"])
            if r["burns_fluid"]:
                mach_entry["bf"] = 1
            if r["fluid_usage_per_tick"] is not None:
                mach_entry["fupt"] = float(r["fluid_usage_per_tick"])
            if r["fuel_fluid_filter"]:
                mach_entry["fff"] = r["fuel_fluid_filter"]
            if r["emissions_per_min"] is not None:
                mach_entry["em"] = float(r["emissions_per_min"])
            if has_mach_v4:
                if r["collision_width"] is not None:
                    mach_entry["w"] = float(r["collision_width"])
                if r["collision_height"] is not None:
                    mach_entry["ht"] = float(r["collision_height"])
            if has_mach_v5:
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

        # 5. Resources
        res_prods: dict[str, list[dict[str, Any]]] = {}
        for r in conn.execute(
            "SELECT resource_name, item_kind, item_name, expected_amount, probability "
            "FROM resource_products ORDER BY idx"
        ):
            res_prods.setdefault(r["resource_name"], []).append(
                {
                    "k": r["item_kind"],
                    "n": r["item_name"],
                    "e": float(r["expected_amount"]),
                    "p": float(r["probability"]),
                }
            )

        resources_out: dict[str, dict[str, Any]] = {}
        for r in conn.execute("SELECT * FROM resources ORDER BY name"):
            icon_webp = icons.register_raw_rel(r["icon_path"])
            entry = {
                "n": r["name"],
                "l": r["localized_name"],
                "cat": r["category"],
                "mt": float(r["mining_time"]),
                "rf": r["required_fluid"],
                "fa": float(r["fluid_amount"]) if r["fluid_amount"] is not None else None,
                "inf": int(r["infinite"]),
                "out": res_prods.get(r["name"], []),
                "i": icon_webp,
            }
            resources_out[r["name"]] = entry

        # 6. Technologies (compact unlock lookup)
        t_ings: dict[str, list[list[Any]]] = {}
        for r in conn.execute("SELECT tech_name, item_name, amount FROM tech_ingredients ORDER BY item_name"):
            t_ings.setdefault(r["tech_name"], []).append([r["item_name"], float(r["amount"])])

        techs_out: dict[str, dict[str, Any]] = {}
        researched_techs: list[str] = []
        visible_techs_total = 0
        visible_techs_researched = 0
        for r in conn.execute("SELECT * FROM technologies ORDER BY name"):
            icon_webp = icons.register_raw_rel(r["icon_path"])
            is_hidden = bool(r["hidden"])
            if not is_hidden:
                visible_techs_total += 1
            if r["researched"]:
                researched_techs.append(r["name"])
                if not is_hidden:
                    visible_techs_researched += 1

            t_entry: dict[str, Any] = {
                "n": r["name"],
                "l": r["localized_name"],
                "uc": r["unit_count"],
                "ut": float(r["unit_time"]) if r["unit_time"] is not None else None,
                "tr": int(r["has_trigger"]),
                "ing": t_ings.get(r["name"], []),
                "un": sorted(set(t_unlocks.get(r["name"], []))),
                "h": int(r["hidden"]),
                "i": icon_webp,
            }
            if r["description"]:
                t_entry["d"] = r["description"]
            if r["unit_count_formula"]:
                t_entry["ucf"] = r["unit_count_formula"]
            techs_out[r["name"]] = t_entry

        # 7. Modules & Beacons (for item detail effect stats)
        modules_out: dict[str, dict[str, Any]] = {}
        if _table_exists(conn, "modules"):
            for r in conn.execute("SELECT * FROM modules ORDER BY category, tier, name"):
                icon_webp = icons.register_raw_rel(r["icon_path"])
                modules_out[r["name"]] = {
                    "n": r["name"],
                    "l": r["localized_name"],
                    "cat": r["category"],
                    "t": int(r["tier"]),
                    "sp": float(r["speed_bonus"]),
                    "pr": float(r["productivity_bonus"]),
                    "co": float(r["consumption_bonus"]),
                    "po": float(r["pollution_bonus"]),
                    "h": int(r["hidden"]),
                    "ut": _loads_optional(r["unlock_techs_json"]) or [],
                    "i": icon_webp,
                }

        beacons_out: dict[str, dict[str, Any]] = {}
        if _table_exists(conn, "beacons"):
            for r in conn.execute("SELECT * FROM beacons ORDER BY name"):
                icon_webp = icons.register_raw_rel(r["icon_path"])
                beacons_out[r["name"]] = {
                    "n": r["name"],
                    "l": r["localized_name"],
                    "pi": r["place_item"],
                    "ms": int(r["module_slots"]),
                    "de": float(r["distribution_effectivity"]),
                    "pf": _loads_optional(r["profile_json"]),
                    "eu": float(r["energy_usage_w"] or 0.0),
                    "ae": _loads_optional(r["allowed_effects_json"]),
                    "h": int(r["hidden"]),
                    "ut": _loads_optional(r["unlock_techs_json"]) or [],
                    "i": icon_webp,
                }

        # 8. Save overview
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
            "techs_researched": visible_techs_researched,
            "techs_total": visible_techs_total,
        }

        pumpable_fluids = _loads_optional(meta.get("pumpable_fluids_json"))
        if not isinstance(pumpable_fluids, list) or not pumpable_fluids:
            pumpable_fluids = ["water"] if "fluid:water" in items_out else []

        prototypes_payload: dict[str, Any] = {
            "schema_version": 1,
            "mods_hash": mods_hash,
            "icons_base": icons_base,
            "item_groups": item_groups_out,
            "item_subgroups": item_subgroups_out,
            "items": items_out,
            "recipes": recipes_out,
            "machines": machines_out,
            "resources": resources_out,
            "pumpable_fluids": pumpable_fluids,
            "technologies": techs_out,
            "modules": modules_out,
            "beacons": beacons_out,
        }

        save_state_payload: dict[str, Any] = {
            "schema_version": 1,
            "prototypes_url": join_url(norm_base, f"assets/immutable/pedia/pedia-prototypes.{mods_hash}.json"),
            "save": save_overview,
            "researched_techs": sorted(researched_techs),
            "enabled_recipes": sorted(enabled_recipes),
            "unlocked_machines": sorted(unlocked_machines),
            "recipe_productivity_bonuses": recipe_prod_bonuses,
        }

        return PediaPayload(
            mods_hash=mods_hash,
            prototypes=prototypes_payload,
            save_state=save_state_payload,
            icon_entries=dict(icons.entries),
            src_icons_dir=src_icons_dir,
            item_count=len(items_out),
            recipe_count=len(recipes_out),
            machine_count=len(machines_out),
            resource_count=len(resources_out),
        )
    finally:
        conn.close()
