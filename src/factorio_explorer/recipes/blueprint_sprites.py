"""Compact Blueprint Sprite Atlas baker for unlocked Flow Builder machines & logistics entities.

Reuses the Factorio 2.1 sprite compositing primitives in `map/sprite_baker.py` to bake ONLY
currently unlocked buildable machines and logistics prototypes into a small, self-contained,
content-hashed WebP atlas (64 px/tile HD + 0.5x LOD) served lazily when the user expands the
Example Blueprint card in `/recipes/`.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image

from ..extract.save_header import resolve_mod_sources
from ..map.sprite_baker import (
    ATLAS_PAD,
    ATLAS_SIZE,
    PROCEDURAL_ONLY_TYPES,
    STD_PPT,
    TARGET_HD_PPT,
    ModAssetLoader,
    _composite_draws,
    _extract_all_fluid_box_sprites,
    _extract_entity_variants,
    _LayerDraw,
)
from ..progress import ProgressReporter, resolve_progress
from ..site.atlas import ShelfAtlasPacker

_BP_SPRITES_CACHE_VERSION = 1

_BUILDABLE_MACHINE_TYPES: tuple[str, ...] = (
    "assembling-machine",
    "furnace",
    "boiler",
    "generator",
    "rocket-silo",
)

_BLUEPRINT_LOGISTICS_TYPES: tuple[str, ...] = (
    "transport-belt",
    "underground-belt",
    "splitter",
    "inserter",
    "pipe",
    "pipe-to-ground",
    "electric-pole",
)

# Skip animations/working-overlays/integration-patches not needed for static blueprint rendering
_SKIP_VARIANT_KEYS: frozenset[str] = frozenset({
    "m5_bg",
    "m10_bg",
    "fl_bg",
    "win_bg",
    "gas_flow",
    "fl_flow",
    "door_h",
    "door_v",
})


@dataclass(frozen=True)
class BlueprintSpritesResult:
    cache_dir: Path
    cache_hash: str
    manifest_path: Path
    entity_pages: tuple[str, ...]
    entity_lod_pages: tuple[str, ...]
    baked_entities: int
    total_sprites: int
    total_bytes: int


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def collect_unlocked_blueprint_entities(db_path: Path | str) -> tuple[dict[str, str], dict[str, str], str]:
    """Return `(entities_map, active_mods, mods_hash)` for unlocked buildable machines & logistics."""
    conn = sqlite3.connect(Path(db_path).resolve())
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        active_mods: dict[str, str] = {}
        for r in conn.execute("SELECT name, version FROM mods WHERE active_in_save = 1 ORDER BY name"):
            active_mods[str(r["name"])] = str(r["version"])
        fp = meta.get("mods_fingerprint") or json.dumps(sorted(active_mods.items()), separators=(",", ":"))
        mods_hash = hashlib.sha256(fp.encode("utf-8")).hexdigest()[:12]

        entities: dict[str, str] = {}
        placeholders = ",".join("?" for _ in _BUILDABLE_MACHINE_TYPES)
        for r in conn.execute(
            f"SELECT name, entity_type FROM machines "
            f"WHERE unlocked_in_save = 1 AND hidden = 0 AND entity_type IN ({placeholders}) "
            f"ORDER BY name",
            _BUILDABLE_MACHINE_TYPES,
        ):
            entities[str(r["name"])] = str(r["entity_type"])

        if _table_exists(conn, "beacons"):
            for r in conn.execute(
                "SELECT name FROM beacons WHERE unlocked_in_save = 1 AND hidden = 0 ORDER BY name"
            ):
                entities[str(r["name"])] = "beacon"

        if _table_exists(conn, "logistics_entities"):
            l_placeholders = ",".join("?" for _ in _BLUEPRINT_LOGISTICS_TYPES)
            for r in conn.execute(
                f"SELECT name, entity_type FROM logistics_entities "
                f"WHERE unlocked_in_save = 1 AND hidden = 0 AND entity_type IN ({l_placeholders}) "
                f"ORDER BY entity_type, name",
                _BLUEPRINT_LOGISTICS_TYPES,
            ):
                entities[str(r["name"])] = str(r["entity_type"])

        return entities, active_mods, mods_hash
    finally:
        conn.close()


def _should_skip_variant(vkey: str) -> bool:
    if vkey in _SKIP_VARIANT_KEYS:
        return True
    return (
        vkey.endswith("_wk")
        or vkey.endswith("_int")
        or vkey.endswith("_dock")
        or vkey.endswith("_s1")
        or vkey.endswith("_s2")
        or vkey.endswith("_s3")
        or vkey.startswith("sym_")
    )


def bake_blueprint_sprites(
    db_path: Path | str,
    data_raw_path: Path | str | None,
    factorio_dir: Path | str | None,
    cache_root: Path | str,
    *,
    mods_dir: Path | str | None = None,
    force: bool = False,
    progress: ProgressReporter | None = None,
) -> BlueprintSpritesResult | None:
    """Bake unlocked machine & logistics sprites for `/recipes/` Blueprint View.

    Returns `None` when `data_raw_path` or `factorio_dir` is unavailable (e.g. minimal tests)
    or when no unlocked blueprint entities exist.
    """
    if data_raw_path is None or factorio_dir is None:
        return None
    raw_fp = Path(data_raw_path).resolve()
    fdir_fp = Path(factorio_dir).resolve()
    if not raw_fp.is_file() or not fdir_fp.is_dir():
        return None

    entities, active_mods, mods_hash = collect_unlocked_blueprint_entities(db_path)
    if not entities:
        return None

    prog = resolve_progress(progress)
    sig_payload = json.dumps(
        {
            "v": _BP_SPRITES_CACHE_VERSION,
            "mods_hash": mods_hash,
            "entities": sorted(entities.items()),
        },
        separators=(",", ":"),
    )
    cache_hash = hashlib.sha256(sig_payload.encode("utf-8")).hexdigest()[:12]
    cache_dir = Path(cache_root).resolve() / f"bp-{cache_hash}"
    manifest_path = cache_dir / "bp-atlas.json"

    if not force and manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        pages = tuple(manifest.get("entity_pages") or ())
        lod_pages = tuple(manifest.get("entity_lod_pages") or ())
        if all((cache_dir / p).is_file() for p in pages) and all((cache_dir / p).is_file() for p in lod_pages):
            total_bytes = sum(p.stat().st_size for p in cache_dir.rglob("*") if p.is_file())
            stats = manifest.get("stats") or {}
            prog.log(
                f"Blueprint sprite atlas cached ({cache_hash}, {len(pages)} pages)",
                step_id="build.recipes",
            )
            return BlueprintSpritesResult(
                cache_dir=cache_dir,
                cache_hash=cache_hash,
                manifest_path=manifest_path,
                entity_pages=pages,
                entity_lod_pages=lod_pages,
                baked_entities=int(stats.get("baked_entities", 0)),
                total_sprites=len(manifest.get("sprites") or {}),
                total_bytes=total_bytes,
            )

    data_raw: dict[str, Any] = json.loads(raw_fp.read_text(encoding="utf-8"))
    mod_sources = resolve_mod_sources(active_mods, fdir_fp, mods_dir=mods_dir)
    if not mod_sources:
        return None

    cache_dir.mkdir(parents=True, exist_ok=True)
    logistics_type_set = set(_BLUEPRINT_LOGISTICS_TYPES)

    logistics_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    machine_items: list[tuple[str, Image.Image, dict[str, Any]]] = []
    shadow_items: list[tuple[str, Image.Image, dict[str, Any]]] = []

    entity_variant_map: dict[str, dict[str, str]] = {}
    entity_shadow_map: dict[str, dict[str, str]] = {}
    baked_entities = 0

    with ModAssetLoader(mod_sources) as loader:
        for ename, etype in sorted(entities.items()):
            if etype in PROCEDURAL_ONLY_TYPES:
                continue
            cat = data_raw.get(etype)
            proto = cat.get(ename) if isinstance(cat, dict) else None
            if not isinstance(proto, dict):
                continue

            aliases_dict: dict[str, str] = {}
            variants = _extract_entity_variants(
                proto,
                etype,
                loader,
                aliases_out=aliases_dict,
            )
            if not variants:
                continue

            bucket = logistics_items if etype in logistics_type_set else machine_items
            vmap: dict[str, str] = {}
            smap: dict[str, str] = {}

            for vkey, draws in variants.items():
                if _should_skip_variant(vkey):
                    continue
                body_draws: list[_LayerDraw] = [d for d in draws if not d.is_shadow]
                shadow_draws: list[_LayerDraw] = [d for d in draws if d.is_shadow]

                if body_draws:
                    comp = _composite_draws(body_draws, target_hd_ppt=TARGET_HD_PPT)
                    if comp is not None:
                        img, wx, wy, ww, wh = comp
                        skey = f"{ename}@{vkey}"
                        bucket.append((skey, img, {"wx": wx, "wy": wy, "ww": ww, "wh": wh}))
                        vmap[vkey] = skey

                if shadow_draws:
                    scomp = _composite_draws(shadow_draws, target_hd_ppt=STD_PPT)
                    if scomp is not None:
                        simg, swx, swy, sww, swh = scomp
                        sskey = f"shadow:{ename}@{vkey}"
                        shadow_items.append((sskey, simg, {"wx": swx, "wy": swy, "ww": sww, "wh": swh}))
                        smap[vkey] = sskey

            for alias_k, target_k in aliases_dict.items():
                if target_k in vmap:
                    vmap[alias_k] = vmap[target_k]
                if target_k in smap:
                    smap[alias_k] = smap[target_k]

            if vmap or smap:
                if vmap:
                    entity_variant_map[ename] = vmap
                if smap:
                    entity_shadow_map[ename] = smap
                baked_entities += 1

        (
            fb_items,
            pipe_picture_vmaps,
            _ghost_pp,
            pipe_picture_shadow_vmaps,
            pipe_cover_vmaps,
            _ghost_pc,
            pipe_cover_shadow_vmaps,
            entity_fb_sprites,
        ) = _extract_all_fluid_box_sprites(entities, {}, data_raw, loader)

    for fb_item in fb_items:
        fb_key = fb_item[0]
        if fb_key.startswith("shadow:"):
            shadow_items.append(fb_item)
        elif not fb_key.startswith("ghost:"):
            # Pack pipe pictures & covers with logistics on Page 0 so they're always immediately ready
            logistics_items.append(fb_item)

    if not logistics_items and not machine_items:
        return None

    packer = ShelfAtlasPacker(page_size=ATLAS_SIZE, pad=ATLAS_PAD, build_lod=True)
    sprites_out, page_groups = packer.pack_groups(
        [
            ("logistics", logistics_items),
            ("machines", machine_items),
            ("shadows", shadow_items),
        ]
    )

    entity_page_files: list[str] = []
    entity_lod_page_files: list[str] = []
    for idx, page in enumerate(packer.pages):
        fname = f"bp-sprites-{idx}.webp"
        page.save(cache_dir / fname, format="WEBP", quality=92, method=4)
        entity_page_files.append(fname)

        lod_fname = f"bp-sprites-lod-{idx}.webp"
        packer.lod_pages[idx].save(cache_dir / lod_fname, format="WEBP", quality=88, method=4)
        entity_lod_page_files.append(lod_fname)

    manifest = {
        "schema_version": 1,
        "cache_hash": cache_hash,
        "mods_hash": mods_hash,
        "entity_pages": entity_page_files,
        "entity_lod_pages": entity_lod_page_files,
        "page_groups": page_groups,
        "entity_variants": entity_variant_map,
        "entity_shadows": entity_shadow_map,
        "pipe_pictures": pipe_picture_vmaps,
        "pipe_picture_shadows": pipe_picture_shadow_vmaps,
        "pipe_covers": pipe_cover_vmaps,
        "pipe_cover_shadows": pipe_cover_shadow_vmaps,
        "fb_sprites": entity_fb_sprites,
        "sprites": sprites_out,
        "stats": {
            "baked_entities": baked_entities,
            "entity_pages": len(entity_page_files),
            "total_sprites": len(sprites_out),
        },
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in cache_dir.rglob("*") if p.is_file())
    return BlueprintSpritesResult(
        cache_dir=cache_dir,
        cache_hash=cache_hash,
        manifest_path=manifest_path,
        entity_pages=tuple(entity_page_files),
        entity_lod_pages=tuple(entity_lod_page_files),
        baked_entities=baked_entities,
        total_sprites=len(sprites_out),
        total_bytes=total_bytes,
    )
