"""Export immutable split Tech Tree prototypes, baked layouts/atlas, and dynamic save-state payloads."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..progress import ProgressReporter
from ..site.assets import sha256_prefix
from ..site.atlas import pack_icon_atlas
from ..site.icons import IconRegistry
from ..site.nav import join_url, normalize_base_url
from .layout_baker import bake_tech_layouts

TECH_SCHEMA_VERSION = 3
TECH_ATLAS_SCHEMA_VERSION = 2
TECH_ATLAS_ICON_SIZE = 72
TECH_ATLAS_QUALITY = 82

_CANONICAL_PACK_ORDER: tuple[str, ...] = (
    "automation-science-pack",
    "py-science-pack-1",
    "logistic-science-pack",
    "military-science-pack",
    "py-science-pack-2",
    "chemical-science-pack",
    "py-science-pack-3",
    "production-science-pack",
    "py-science-pack-4",
    "utility-science-pack",
    "space-science-pack",
    "metallurgic-science-pack",
    "agricultural-science-pack",
    "electromagnetic-science-pack",
    "cryogenic-science-pack",
    "promethium-science-pack",
)


@dataclass(frozen=True)
class TechPayload:
    mods_hash: str
    core_prototypes: dict[str, Any]
    details_prototypes: dict[str, Any]
    save_state: dict[str, Any]
    icon_entries: dict[str, str]
    src_icons_dir: Path | None
    atlas_dir: Path | None
    atlas_hash: str | None
    tech_count: int
    tech_researched: int
    queue_length: int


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


def _parse_research_queue(
    force: sqlite3.Row | None,
    has_queue_col: bool,
    tech_levels_map: dict[str, int],
) -> list[dict[str, Any]]:
    if force is None:
        return []

    raw_list: list[Any] = []
    if has_queue_col:
        raw_json = force["research_queue_json"]
        if raw_json:
            try:
                parsed = json.loads(raw_json)
                if isinstance(parsed, list):
                    raw_list = parsed
            except json.JSONDecodeError:
                raw_list = []

    out: list[dict[str, Any]] = []
    if raw_list:
        for entry in raw_list:
            if isinstance(entry, dict) and entry.get("name"):
                tname = str(entry["name"])
                lvl = int(entry.get("level") or tech_levels_map.get(tname, 1))
                out.append({"n": tname, "lv": lvl})
            elif isinstance(entry, str) and entry:
                out.append({"n": entry, "lv": tech_levels_map.get(entry, 1)})
    else:
        cur = force["current_research"]
        if cur:
            out.append({"n": str(cur), "lv": tech_levels_map.get(str(cur), 1)})
    return out


def _bake_tech_icon_atlas(
    *,
    techs_out: dict[str, dict[str, Any]],
    science_packs_out: list[dict[str, Any]],
    icon_entries: dict[str, str],
    src_icons_dir: Path | None,
    cache_root: Path,
    force: bool = False,
) -> tuple[dict[str, Any], Path | None, str | None]:
    """Pack all technology + science-pack icons into 96x96 WebP atlas pages (cached by input hash)."""
    if src_icons_dir is None or not src_icons_dir.is_dir():
        return {"hash": None, "pages": [], "icons": {}}, None, None

    atlas_sources: dict[str, Path] = {}
    fingerprint_parts: list[list[Any]] = [
        ["schema", TECH_ATLAS_SCHEMA_VERSION, TECH_ATLAS_ICON_SIZE]
    ]

    needed_rels: set[str] = set()
    for t in techs_out.values():
        if t.get("i"):
            needed_rels.add(str(t["i"]))
    for sp in science_packs_out:
        if sp.get("i"):
            needed_rels.add(str(sp["i"]))

    for webp_rel in sorted(needed_rels):
        raw_rel = icon_entries.get(webp_rel)
        if not raw_rel:
            continue
        src_fp = src_icons_dir / raw_rel
        if not src_fp.is_file():
            continue
        st = src_fp.stat()
        atlas_sources[webp_rel] = src_fp
        fingerprint_parts.append([webp_rel, raw_rel, st.st_size, st.st_mtime_ns])

    if not atlas_sources:
        return {"hash": None, "pages": [], "icons": {}}, None, None

    atlas_hash = sha256_prefix(
        json.dumps(fingerprint_parts, separators=(",", ":")).encode("utf-8"),
        length=12,
    )
    atlas_dir = cache_root / "atlas" / atlas_hash
    manifest_fp = atlas_dir / "atlas-manifest.json"

    if not force and manifest_fp.is_file():
        try:
            cached = json.loads(manifest_fp.read_text(encoding="utf-8"))
            pages = cached.get("pages") or []
            if (
                cached.get("schema_version") == TECH_ATLAS_SCHEMA_VERSION
                and all((atlas_dir / p).is_file() for p in pages)
            ):
                return (
                    {"hash": atlas_hash, "pages": pages, "icons": cached.get("icons") or {}},
                    atlas_dir,
                    atlas_hash,
                )
        except Exception:
            pass

    packed = pack_icon_atlas(
        atlas_sources,
        atlas_dir,
        icon_size=TECH_ATLAS_ICON_SIZE,
        page_size=2048,
        pad=2,
        quality=TECH_ATLAS_QUALITY,
        page_prefix="icons",
    )
    manifest = {
        "schema_version": TECH_ATLAS_SCHEMA_VERSION,
        "atlas_hash": atlas_hash,
        "pages": packed["pages"],
        "icons": packed["icons"],
    }
    tmp_fp = manifest_fp.with_suffix(".json.tmp")
    tmp_fp.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    tmp_fp.replace(manifest_fp)

    return (
        {"hash": atlas_hash, "pages": packed["pages"], "icons": packed["icons"]},
        atlas_dir,
        atlas_hash,
    )


def export_tech_payloads(
    db_path: Path | str,
    *,
    icons_dir_override: Path | None = None,
    tech_cache_dir: Path | None = None,
    force_bake: bool = False,
    base_url: str = "/",
    progress: ProgressReporter | None = None,
) -> TechPayload:
    """Read `game_data.sqlite` and compile split tech core/details payloads + baked layouts & atlas."""
    norm_base = normalize_base_url(base_url)
    db_fp = Path(db_path).resolve()
    conn = sqlite3.connect(db_fp)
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

        tech_cols = _table_columns(conn, "technologies")
        force_cols = _table_columns(conn, "forces")
        has_trigger_json = "research_trigger_json" in tech_cols
        has_queue_col = "research_queue_json" in force_cols

        # 1. Technologies visible closure
        all_tech_rows: dict[str, sqlite3.Row] = {
            r["name"]: r for r in conn.execute("SELECT * FROM technologies ORDER BY name")
        }
        raw_prereqs: dict[str, list[str]] = {}
        for r in conn.execute("SELECT tech_name, prerequisite FROM tech_prerequisites"):
            if r["tech_name"] in all_tech_rows and r["prerequisite"] in all_tech_rows:
                raw_prereqs.setdefault(r["tech_name"], []).append(r["prerequisite"])

        included_techs: set[str] = {name for name, r in all_tech_rows.items() if not r["hidden"]}
        stack = list(included_techs)
        while stack:
            cur = stack.pop()
            for pre in raw_prereqs.get(cur, ()):
                if pre not in included_techs:
                    included_techs.add(pre)
                    stack.append(pre)

        tech_deps: dict[str, list[str]] = {t: [] for t in included_techs}
        for t in included_techs:
            for pre in raw_prereqs.get(t, ()):
                if pre in included_techs:
                    tech_deps[pre].append(t)

        # 2. Items & resources lookup
        all_items: dict[str, sqlite3.Row] = {}
        items_by_plain_name: dict[str, sqlite3.Row] = {}
        for r in conn.execute("SELECT kind, name, localized_name, icon_path, hidden FROM items"):
            key = f"{r['kind']}:{r['name']}"
            all_items[key] = r
            if r["kind"] == "item" or r["name"] not in items_by_plain_name:
                items_by_plain_name[r["name"]] = r

        resources_by_name: dict[str, sqlite3.Row] = {
            r["name"]: r for r in conn.execute("SELECT name, localized_name, icon_path FROM resources")
        }
        machines_by_name: dict[str, sqlite3.Row] = {
            r["name"]: r for r in conn.execute("SELECT name, localized_name, icon_path FROM machines")
        }

        # 3. Science packs
        pack_rank = {name: idx for idx, name in enumerate(_CANONICAL_PACK_ORDER)}
        pack_usage: dict[str, int] = {}
        tech_ings: dict[str, list[list[Any]]] = {}
        for r in conn.execute("SELECT tech_name, item_name, amount FROM tech_ingredients"):
            tname = r["tech_name"]
            if tname not in included_techs:
                continue
            pname = r["item_name"]
            pack_usage[pname] = pack_usage.get(pname, 0) + 1
            tech_ings.setdefault(tname, []).append([pname, float(r["amount"])])

        for tname, ings in tech_ings.items():
            ings.sort(key=lambda x: (pack_rank.get(x[0], 999), x[0]))

        # 4. Unlocked recipes & non-recipe effects
        all_recipes: dict[str, sqlite3.Row] = {
            r["name"]: r
            for r in conn.execute(
                "SELECT name, localized_name, main_product, hidden, is_parameter, is_void, icon_path FROM recipes"
            )
        }
        r_ings: dict[str, list[list[Any]]] = {}
        for r in conn.execute(
            "SELECT recipe_name, item_kind, item_name, amount FROM recipe_ingredients ORDER BY idx"
        ):
            r_ings.setdefault(r["recipe_name"], []).append(
                [r["item_kind"], r["item_name"], float(r["amount"])]
            )
        r_prods: dict[str, list[list[Any]]] = {}
        for r in conn.execute(
            "SELECT recipe_name, item_kind, item_name, expected_amount FROM recipe_products ORDER BY idx"
        ):
            r_prods.setdefault(r["recipe_name"], []).append(
                [r["item_kind"], r["item_name"], float(r["expected_amount"])]
            )

        tech_unlocks: dict[str, list[str]] = {}
        item_unlock_techs: dict[str, set[str]] = {}
        for r in conn.execute("SELECT tech_name, recipe_name FROM tech_unlocks"):
            tname = r["tech_name"]
            rname = r["recipe_name"]
            if tname not in included_techs:
                continue
            rec = all_recipes.get(rname)
            if rec is None or rec["is_parameter"]:
                continue
            tech_unlocks.setdefault(tname, []).append(rname)
            for p_kind, p_name, _amt in r_prods.get(rname, ()):
                if p_kind == "item":
                    item_unlock_techs.setdefault(p_name, set()).add(tname)

        tech_effects: dict[str, list[dict[str, Any]]] = {}
        for r in conn.execute(
            "SELECT tech_name, effect_type, target, modifier, raw_json FROM tech_effects ORDER BY idx"
        ):
            tname = r["tech_name"]
            if tname not in included_techs or r["effect_type"] == "unlock-recipe":
                continue
            raw_eff: dict[str, Any] = {}
            try:
                raw_eff = json.loads(r["raw_json"] or "{}")
            except json.JSONDecodeError:
                raw_eff = {}
            if raw_eff.get("hidden"):
                continue
            eff_entry: dict[str, Any] = {"t": r["effect_type"]}
            if r["target"]:
                eff_entry["g"] = r["target"]
            if r["modifier"] is not None:
                eff_entry["m"] = float(r["modifier"])
            elif isinstance(raw_eff.get("modifier"), bool):
                eff_entry["m"] = raw_eff["modifier"]
            tech_effects.setdefault(tname, []).append(eff_entry)

        # 5. Referenced items, recipes, science packs, technologies
        items_out: dict[str, dict[str, Any]] = {}
        recipes_out: dict[str, dict[str, Any]] = {}

        def ensure_item(kind: str, name: str, *, include_icon: bool = True) -> str:
            key = f"{kind}:{name}"
            existing = items_out.get(key)
            if existing is not None:
                if include_icon and existing.get("i") is None:
                    row = all_items.get(key)
                    icon = (
                        icons.register_raw_rel(row["icon_path"])
                        if row is not None
                        else icons.resolve_and_register(kind, name)
                    )
                    if icon:
                        existing["i"] = icon
                return key

            row = all_items.get(key)
            if row is not None:
                icon = icons.register_raw_rel(row["icon_path"]) if include_icon else None
                items_out[key] = {
                    "k": row["kind"],
                    "n": row["name"],
                    "l": row["localized_name"],
                    "i": icon,
                }
                return key

            if kind == "entity":
                res = resources_by_name.get(name)
                if res is not None:
                    icon = (
                        (icons.register_raw_rel(res["icon_path"]) or icons.resolve_and_register("entity", name))
                        if include_icon
                        else None
                    )
                    items_out[key] = {"k": "entity", "n": name, "l": res["localized_name"], "i": icon}
                    return key
                mach = machines_by_name.get(name)
                if mach is not None:
                    icon = (
                        (icons.register_raw_rel(mach["icon_path"]) or icons.resolve_and_register("entity", name))
                        if include_icon
                        else None
                    )
                    items_out[key] = {"k": "entity", "n": name, "l": mach["localized_name"], "i": icon}
                    return key
                plain = items_by_plain_name.get(name)
                if plain is not None:
                    icon = icons.register_raw_rel(plain["icon_path"]) if include_icon else None
                    items_out[key] = {"k": "entity", "n": name, "l": plain["localized_name"], "i": icon}
                    return key

            icon = icons.resolve_and_register(kind, name) if include_icon else None
            items_out[key] = {"k": kind, "n": name, "l": name.replace("-", " ").title(), "i": icon}
            return key

        science_packs_out: list[dict[str, Any]] = []
        for pname in sorted(
            pack_usage.keys(),
            key=lambda p: (pack_rank.get(p, 999), -pack_usage[p], p),
        ):
            item_key = ensure_item("item", pname)
            item_meta = items_out[item_key]
            unlockers = sorted(item_unlock_techs.get(pname, set()))
            if not unlockers and pname in included_techs:
                unlockers = [pname]
            science_packs_out.append(
                {
                    "n": pname,
                    "l": item_meta["l"],
                    "i": item_meta["i"],
                    "cnt": pack_usage[pname],
                    "ut": unlockers,
                }
            )

        techs_out: dict[str, dict[str, Any]] = {}
        search_terms_out: dict[str, str] = {}
        researched_techs: list[str] = []
        tech_levels: dict[str, int] = {}
        saved_progress: dict[str, float] = {}
        disabled_techs: list[str] = []
        visible_total = 0
        visible_researched = 0
        all_tech_levels: dict[str, int] = {}

        for tname in sorted(included_techs):
            r = all_tech_rows[tname]
            all_tech_levels[tname] = int(r["level"] or 1)
            is_hidden = bool(r["hidden"])
            if not is_hidden:
                visible_total += 1
            if r["researched"]:
                researched_techs.append(tname)
                if not is_hidden:
                    visible_researched += 1
            elif not r["enabled"] and not is_hidden:
                disabled_techs.append(tname)

            lvl = int(r["level"] or 1)
            if lvl > 1 or r["max_level"] is not None:
                tech_levels[tname] = lvl

            sp = float(r["saved_progress"] or 0.0)
            if sp > 1e-6 and not r["researched"]:
                saved_progress[tname] = round(sp, 6)

            icon_webp = icons.register_raw_rel(r["icon_path"])

            trig_obj: dict[str, Any] | None = None
            if has_trigger_json and r["research_trigger_json"]:
                try:
                    parsed_tr = json.loads(r["research_trigger_json"])
                    if isinstance(parsed_tr, dict):
                        trig_obj = parsed_tr
                except json.JSONDecodeError:
                    trig_obj = None
            if trig_obj is None and r["has_trigger"]:
                trig_obj = {"type": "unknown"}

            if trig_obj:
                if isinstance(trig_obj.get("item"), str):
                    ensure_item("item", trig_obj["item"])
                elif isinstance(trig_obj.get("item"), dict) and trig_obj["item"].get("name"):
                    ensure_item("item", str(trig_obj["item"]["name"]))
                if isinstance(trig_obj.get("fluid"), str):
                    ensure_item("fluid", trig_obj["fluid"])
                if isinstance(trig_obj.get("entity"), str):
                    ensure_item("entity", trig_obj["entity"])
                elif isinstance(trig_obj.get("entity"), dict) and trig_obj["entity"].get("name"):
                    ensure_item("entity", str(trig_obj["entity"]["name"]))
                for ename in trig_obj.get("entities") or []:
                    if isinstance(ename, str):
                        ensure_item("entity", ename)

            unlocked_visible_recipes: list[str] = []
            for rname in sorted(set(tech_unlocks.get(tname, []))):
                rec = all_recipes[rname]
                if rec["hidden"]:
                    continue
                unlocked_visible_recipes.append(rname)
                if rname not in recipes_out:
                    ings = r_ings.get(rname, [])
                    prods = r_prods.get(rname, [])
                    for ikind, iname, _amt in ings:
                        ensure_item(ikind, iname, include_icon=False)
                    for pkind, pname, _amt in prods:
                        ensure_item(pkind, pname, include_icon=False)

                    link_out: str | None = None
                    if rec["main_product"]:
                        mp_name = rec["main_product"]
                        mp_match = next((p for p in prods if p[1] == mp_name), None)
                        if mp_match:
                            link_out = f"{mp_match[0]}:{mp_match[1]}"
                    if link_out is None and prods:
                        link_out = f"{prods[0][0]}:{prods[0][1]}"

                    link_in: str | None = None
                    for ikind, iname, _amt in ings:
                        cand = f"{ikind}:{iname}"
                        if cand != link_out:
                            link_in = cand
                            break

                    r_icon = icons.register_raw_rel(rec["icon_path"])
                    if not r_icon and link_out:
                        lo_kind, lo_name = link_out.split(":", 1)
                        ensure_item(lo_kind, lo_name, include_icon=True)
                        r_icon = items_out[link_out]["i"]

                    recipes_out[rname] = {
                        "n": rname,
                        "l": rec["localized_name"],
                        "i": r_icon,
                        "in": [[ik, iname, round(amt, 4)] for ik, iname, amt in ings],
                        "out": [[pk, pname, round(amt, 4)] for pk, pname, amt in prods],
                        "li": link_in,
                        "lo": link_out,
                    }

            # Compact precomputed search terms for unlocked recipes/products & trigger item/entity labels
            # so catalog search works identically before lazy `tech-details` finishes loading.
            seen_terms: set[str] = set()
            extra_terms: list[str] = []

            def add_term(val: str | None) -> None:
                if not val:
                    return
                low = val.strip().lower()
                if low and low not in seen_terms:
                    seen_terms.add(low)
                    extra_terms.append(low)

            for rname in unlocked_visible_recipes:
                rec_obj = recipes_out.get(rname)
                if not rec_obj:
                    continue
                add_term(rec_obj["l"])
                add_term(rname)
                for _pkind, pname, _pamt in rec_obj.get("out") or ():
                    it = items_out.get(f"item:{pname}") or items_out.get(f"fluid:{pname}")
                    if it:
                        add_term(it.get("l"))
                    add_term(pname)

            if trig_obj:
                if isinstance(trig_obj.get("item"), str):
                    it = items_out.get(f"item:{trig_obj['item']}")
                    if it:
                        add_term(it.get("l"))
                elif isinstance(trig_obj.get("item"), dict) and trig_obj["item"].get("name"):
                    it = items_out.get(f"item:{trig_obj['item']['name']}")
                    if it:
                        add_term(it.get("l"))
                if isinstance(trig_obj.get("entity"), str):
                    it = items_out.get(f"entity:{trig_obj['entity']}")
                    if it:
                        add_term(it.get("l"))
                for ename in trig_obj.get("entities") or ():
                    if isinstance(ename, str):
                        it = items_out.get(f"entity:{ename}")
                        if it:
                            add_term(it.get("l"))

            if extra_terms:
                search_terms_out[tname] = " ".join(extra_terms)

            techs_out[tname] = {
                "n": tname,
                "l": r["localized_name"],
                "d": r["description"],
                "i": icon_webp,
                "pre": sorted(p for p in raw_prereqs.get(tname, ()) if p in included_techs),
                "dep": sorted(tech_deps.get(tname, ())),
                "uc": r["unit_count"],
                "ut": float(r["unit_time"]) if r["unit_time"] is not None else None,
                "ucf": r["unit_count_formula"],
                "ing": tech_ings.get(tname, []),
                "tr": trig_obj,
                "upg": int(r["is_upgrade"]),
                "ml": r["max_level"],
                "ord": r["tech_order"] or "",
                "h": int(r["hidden"]),
                "un": unlocked_visible_recipes,
                "eff": tech_effects.get(tname, []),
            }

        # 6. Precompute full-tree LR/TB layouts (optional when node is available) & WebP icon atlas
        cache_root = (tech_cache_dir or (db_fp.parent / "tech_cache")) / mods_hash
        baked_layouts = bake_tech_layouts(
            techs_out,
            cache_dir=cache_root / "layouts",
            force=force_bake,
            progress=progress,
        )
        atlas_manifest, atlas_dir, atlas_hash = _bake_tech_icon_atlas(
            techs_out=techs_out,
            science_packs_out=science_packs_out,
            icon_entries=icons.entries,
            src_icons_dir=src_icons_dir,
            cache_root=cache_root,
            force=force_bake,
        )
        atlas_base = join_url(norm_base, f"assets/immutable/tech/atlas-{atlas_hash}/") if atlas_hash else None

        # 7. Save overview & force state
        fname = meta.get("default_force", "player")
        force_row = conn.execute("SELECT * FROM forces WHERE name = ?", (fname,)).fetchone()
        cur_res = force_row["current_research"] if force_row else None
        research_progress = float(force_row["research_progress"]) if force_row else 0.0
        research_queue = _parse_research_queue(force_row, has_queue_col, all_tech_levels)
        ticks = int(meta.get("game_tick", "0"))

        save_overview = {
            "save_filename": meta.get("save_filename", ""),
            "map_version": meta.get("map_version", ""),
            "extracted_at": meta.get("extracted_at", ""),
            "game_tick": ticks,
            "playtime_hours": ticks / (60 * 3600),
            "force": fname,
            "players": json.loads(force_row["players_json"]) if force_row else [],
            "techs_researched": visible_researched,
            "techs_total": visible_total,
            "laboratory_speed_modifier": float(force_row["laboratory_speed_modifier"]) if force_row else 0.0,
            "laboratory_productivity_bonus": float(force_row["laboratory_productivity_bonus"]) if force_row else 0.0,
        }

        core_payload: dict[str, Any] = {
            "schema_version": TECH_SCHEMA_VERSION,
            "mods_hash": mods_hash,
            "icons_base": icons_base,
            "atlas_base": atlas_base,
            "atlas": atlas_manifest,
            "science_packs": science_packs_out,
            "technologies": techs_out,
            "search_terms": search_terms_out,
        }
        if baked_layouts is not None:
            core_payload["layouts"] = baked_layouts

        details_payload: dict[str, Any] = {
            "schema_version": TECH_SCHEMA_VERSION,
            "mods_hash": mods_hash,
            "recipes": recipes_out,
            "items": items_out,
        }

        save_state_payload: dict[str, Any] = {
            "schema_version": TECH_SCHEMA_VERSION,
            "prototypes_url": join_url(norm_base, f"assets/immutable/tech/tech-core.{mods_hash}.json"),
            "details_url": join_url(norm_base, f"assets/immutable/tech/tech-details.{mods_hash}.json"),
            "save": save_overview,
            "current_research": cur_res,
            "research_progress": research_progress,
            "research_queue": research_queue,
            "researched_techs": sorted(researched_techs),
            "tech_levels": tech_levels,
            "saved_progress": saved_progress,
            "disabled_techs": sorted(disabled_techs),
        }

        return TechPayload(
            mods_hash=mods_hash,
            core_prototypes=core_payload,
            details_prototypes=details_payload,
            save_state=save_state_payload,
            icon_entries=dict(icons.entries),
            src_icons_dir=src_icons_dir,
            atlas_dir=atlas_dir,
            atlas_hash=atlas_hash,
            tech_count=visible_total,
            tech_researched=visible_researched,
            queue_length=len(research_queue),
        )
    finally:
        conn.close()
