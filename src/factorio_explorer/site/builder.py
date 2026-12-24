"""Unified static site assembler for Factorio Explorer (/, /recipes/, /tech/, /pedia/ + central /assets/)."""

from __future__ import annotations

import json
import shutil
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..extract.store import Store, read_store_meta
from ..map.world_compiler import classify_surface_metadata, compile_world, sort_surfaces_manifest
from ..pedia.payload import PediaPayload, export_pedia_payloads
from ..progress import ProgressReporter, resolve_progress
from ..recipes.blueprint_sprites import BlueprintSpritesResult, bake_blueprint_sprites
from ..recipes.payload import RecipesPayload, export_recipes_payloads
from ..resources import shared_web_dir, vendor_dir, web_root
from ..tech.payload import TechPayload, export_tech_payloads
from .assets import atomic_replace_dir, copy_hashed_asset, hash_es_modules, render_html_template, sha256_prefix
from .icons import IconRegistry, publish_shared_icons
from .nav import SURFACES, build_routes_config, build_site_nav, join_url, normalize_base_url, render_site_nav_html


@dataclass(frozen=True)
class SharedShellAssets:
    shell_css_url: str
    shell_js_url: str
    favicon_url: str
    dagre_js_url: str
    import_rewrites: dict[str, str]


@dataclass(frozen=True)
class UnifiedBuildSummary:
    output_dir: Path
    surfaces: tuple[str, ...]
    mods_hash: str
    atlas_hash: str | None
    shared_icon_count: int
    total_files: int
    total_bytes: int
    map_entities: int | None = None
    recipe_count: int | None = None
    tech_count: int | None = None
    tech_researched: int | None = None
    pedia_items: int | None = None
    pedia_recipes: int | None = None
    pedia_machines: int | None = None
    pedia_resources: int | None = None


def _build_shared_shell(immutable_root: Path, *, base_url: str = "/") -> SharedShellAssets:
    """Publish content-hashed shared shell CSS, ES modules, favicon, and dagre into `<base>/assets/immutable/`."""
    norm_base = normalize_base_url(base_url)
    shared_web = shared_web_dir()
    vdir = vendor_dir()
    immutable_root.mkdir(parents=True, exist_ok=True)
    shell_css = copy_hashed_asset(shared_web / "shell.css", immutable_root)
    shared_js_files = [
        "dom.js",
        "atlas.js",
        "worker_rpc.js",
        "canvas_stage.js",
        "shell.js",
    ]
    shared_hashed = hash_es_modules(shared_web, shared_js_files, immutable_root)
    import_rewrites = {
        f"../shared/{fname}": join_url(norm_base, f"assets/immutable/{hname}")
        for fname, hname in shared_hashed.items()
    }
    favicon = copy_hashed_asset(shared_web / "favicon.svg", immutable_root)
    dagre_js = copy_hashed_asset(vdir / "dagre.min.js", immutable_root)
    return SharedShellAssets(
        shell_css_url=join_url(norm_base, f"assets/immutable/{shell_css}"),
        shell_js_url=join_url(norm_base, f"assets/immutable/{shared_hashed['shell.js']}"),
        favicon_url=join_url(norm_base, f"assets/immutable/{favicon}"),
        dagre_js_url=join_url(norm_base, f"assets/immutable/{dagre_js}"),
        import_rewrites=import_rewrites,
    )


def _load_migration_ui_payload(
    store: Store,
    store_meta: dict[str, Any],
    mods_hash: str,
) -> dict[str, Any] | None:
    """Return a compact migration notice payload for `app_config`, or None on clean builds."""
    report: dict[str, Any] | None = None
    save_filename = str(store_meta.get("save_filename") or "")

    if store.db_path.is_file():
        try:
            conn = sqlite3.connect(store.db_path)
            rows = dict(
                conn.execute(
                    "SELECT key, value FROM meta WHERE key IN ('migration_report_json', 'save_filename')"
                ).fetchall()
            )
            conn.close()
            if rows.get("save_filename"):
                save_filename = str(rows["save_filename"])
            if rows.get("migration_report_json"):
                parsed = json.loads(rows["migration_report_json"])
                if isinstance(parsed, dict):
                    report = parsed
        except Exception:
            report = None

    if report is None:
        raw_meta_rep = store_meta.get("migration_report")
        if isinstance(raw_meta_rep, dict):
            report = raw_meta_rep

    if not report or not report.get("has_notable_changes"):
        return None

    return {
        "key": f"{save_filename}:{mods_hash}",
        "sourceVersion": str(report.get("source_version") or ""),
        "targetVersion": str(report.get("target_version") or ""),
        "compat": str(report.get("compat") or "auto"),
        "severity": str(report.get("severity") or "info"),
        "upgradedCount": len(report.get("upgraded") or ()),
        "addedDeps": list(report.get("added_deps") or ()),
        "substituted": list(report.get("substituted") or ()),
        "skippedQol": list(report.get("skipped_qol") or ()),
        "autoDisabled": list(report.get("auto_disabled") or ()),
        "droppedMissing": list(report.get("dropped_missing") or ()),
        "disabledByUser": list(report.get("disabled_by_user") or ()),
        "warnings": list(report.get("warnings") or ()),
    }


def _assemble_map_surface(
    store: Store,
    stage_root: Path,
    shell: SharedShellAssets,
    mods_hash: str,
    *,
    base_url: str = "/",
    migration: dict[str, Any] | None = None,
) -> tuple[str, int, dict[str, str]]:
    """Assemble Factory Map into `stage_root/` (index.html + /assets/immutable/map/ + /assets/data/world/)."""
    norm_base = normalize_base_url(base_url)
    wroot = web_root()
    compiled_dir = store.compiled_dir
    manifest_src = compiled_dir / "manifest.json"
    prototypes_src = compiled_dir / "prototypes.json"
    if not manifest_src.is_file() or not prototypes_src.is_file():
        raise FileNotFoundError(
            f"Compiled world not found under {compiled_dir}. Run compile_world() first."
        )

    manifest = json.loads(manifest_src.read_text(encoding="utf-8"))
    atlas_hash = str(manifest["atlas_hash"])
    atlas_cache_dir = store.atlas_cache_dir / atlas_hash
    if not (atlas_cache_dir / "atlas-manifest.json").is_file():
        raise FileNotFoundError(f"Atlas cache missing: {atlas_cache_dir}")

    map_imm_dir = stage_root / "assets" / "immutable" / "map"
    pack_dir = map_imm_dir / atlas_hash
    world_out_dir = stage_root / "assets" / "data" / "world"
    pack_dir.mkdir(parents=True, exist_ok=True)
    world_out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Copy immutable baked sprite & canvas-icon atlases
    for fp in sorted(atlas_cache_dir.iterdir()):
        if fp.is_dir():
            if fp.name == "icons":
                continue  # Individual DOM icons are served centrally via /assets/immutable/icons/<mods-hash>/
            shutil.copytree(fp, pack_dir / fp.name, dirs_exist_ok=True)
        elif fp.name == "atlas-manifest.json":
            shutil.copy2(fp, pack_dir / f"atlas.{atlas_hash}.json")
        else:
            shutil.copy2(fp, pack_dir / fp.name)

    proto_bytes = prototypes_src.read_bytes()
    proto_hash = sha256_prefix(proto_bytes, length=12)
    proto_filename = f"prototypes.{atlas_hash}.{proto_hash}.json"
    (pack_dir / proto_filename).write_bytes(proto_bytes)

    # 2. Copy dynamic per-save world files (`s*/overview.webp`, `r_*.json`, `d_*.json`, `search.json`)
    for child in sorted(compiled_dir.iterdir()):
        if child.is_dir():
            shutil.copytree(child, world_out_dir / child.name, dirs_exist_ok=True)

    # Keep cached compiled manifest base_url-agnostic by rewriting URLs cleanly at assembly time
    manifest["atlas_url"] = join_url(norm_base, f"assets/immutable/map/{atlas_hash}/atlas.{atlas_hash}.json")
    manifest["atlas_base"] = join_url(norm_base, f"assets/immutable/map/{atlas_hash}/")
    manifest["prototypes_url"] = join_url(norm_base, f"assets/immutable/map/{atlas_hash}/{proto_filename}")
    manifest["icons_base"] = join_url(norm_base, f"assets/immutable/icons/{mods_hash}/")
    manifest["world_base"] = join_url(norm_base, "assets/data/world/")
    raw_surfs = manifest.get("surfaces") or []
    normalized_surfs = []
    for surf in raw_surfs:
        sidx = surf.get("index")
        if sidx is not None:
            surf["overview_url"] = join_url(norm_base, f"assets/data/world/s{sidx}/overview.webp")
            surf["search_url"] = join_url(norm_base, f"assets/data/world/s{sidx}/search.json")
        surf_cls = classify_surface_metadata(surf)
        surf["surface_group"] = surf_cls["surface_group"]
        surf["is_internal"] = surf_cls["is_internal"]
        if surf_cls["zone_type"] is not None and "zone_type" not in surf:
            surf["zone_type"] = surf_cls["zone_type"]
        normalized_surfs.append(surf)
    manifest["surfaces"] = sort_surfaces_manifest(normalized_surfs)
    (world_out_dir / "manifest.json").write_text(
        json.dumps(manifest, separators=(",", ":")), encoding="utf-8"
    )

    # 3. Hash map frontend CSS & ES modules (rewriting shared shell import)
    web_files = [
        "app.css",
        "richtext.js",
        "spatial.js",
        "terrain.js",
        "procedural.js",
        "chunk_cache.js",
        "bake_worker.js",
        "renderer.js",
        "inspector.js",
        "app.js",
    ]
    hashed = hash_es_modules(
        wroot / "map",
        web_files,
        map_imm_dir,
        import_rewrites=shell.import_rewrites,
    )

    # 4. Render root `index.html`
    routes = build_routes_config(norm_base)
    app_config: dict[str, Any] = {
        "surface": "map",
        "manifestUrl": join_url(norm_base, "assets/data/world/manifest.json"),
        "workerUrl": join_url(norm_base, f"assets/immutable/map/{hashed['bake_worker.js']}"),
        "routes": routes,
        "siteNav": build_site_nav("map", base_url=norm_base),
    }
    if migration is not None:
        app_config["migration"] = migration
    html = render_html_template(
        wroot / "map" / "index.html",
        {
            "__FAVICON__": shell.favicon_url,
            "__SHELL_CSS__": shell.shell_css_url,
            "__APP_CSS__": join_url(norm_base, f"assets/immutable/map/{hashed['app.css']}"),
            "__APP_JS__": join_url(norm_base, f"assets/immutable/map/{hashed['app.js']}"),
            "__HOME_URL__": routes["map"],
            "__SITE_NAV_HTML__": render_site_nav_html("map", base_url=norm_base),
            "__APP_CONFIG_JSON__": json.dumps(app_config, separators=(",", ":")).replace("</", "<\\/"),
        },
    )
    (stage_root / "index.html").write_text(html, encoding="utf-8")

    # Collect map icon refs for central icon publisher
    icon_refs: dict[str, str] = {}
    icon_refs_path = compiled_dir / "icon_refs.json"
    if icon_refs_path.is_file():
        icon_refs = json.loads(icon_refs_path.read_text(encoding="utf-8"))

    entity_count = sum(int(s.get("entity_count", 0)) for s in manifest.get("surfaces") or [])
    return atlas_hash, entity_count, icon_refs


def _assemble_recipes_surface(
    payload: RecipesPayload,
    stage_root: Path,
    shell: SharedShellAssets,
    bp_sprites: BlueprintSpritesResult | None = None,
    *,
    base_url: str = "/",
    migration: dict[str, Any] | None = None,
) -> None:
    """Assemble Flow Builder into `stage_root/recipes/` + `/assets/immutable/recipes/` + `/assets/data/recipes-state.json`."""
    norm_base = normalize_base_url(base_url)
    wroot = web_root()
    vdir = vendor_dir()
    rec_imm_dir = stage_root / "assets" / "immutable" / "recipes"
    data_dir = stage_root / "assets" / "data"
    page_dir = stage_root / "recipes"
    rec_imm_dir.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    page_dir.mkdir(parents=True, exist_ok=True)

    # 1. Split JSON payloads (content-hashed so schema/prototype updates bust immutable CDN/browser caches)
    proto_out = {
        **payload.prototypes,
        "icons_base": join_url(norm_base, f"assets/immutable/icons/{payload.mods_hash}/"),
    }
    proto_bytes = json.dumps(proto_out, separators=(",", ":")).encode("utf-8")
    proto_hash = sha256_prefix(proto_bytes, length=12)
    proto_filename = f"prototypes.{payload.mods_hash}.{proto_hash}.json"
    (rec_imm_dir / proto_filename).write_bytes(proto_bytes)
    save_state_out = {
        **payload.save_state,
        "prototypes_url": join_url(norm_base, f"assets/immutable/recipes/{proto_filename}"),
    }
    (data_dir / "recipes-state.json").write_text(
        json.dumps(save_state_out, separators=(",", ":")), encoding="utf-8"
    )

    # 1b. Publish optional Blueprint Sprite Atlas (lazy-loaded on card expand)
    bp_atlas_url: str | None = None
    bp_atlas_base: str | None = None
    if bp_sprites is not None and bp_sprites.cache_dir.is_dir() and bp_sprites.manifest_path.is_file():
        bp_out_dir = rec_imm_dir / f"sprites-{bp_sprites.cache_hash}"
        bp_out_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(bp_sprites.manifest_path, bp_out_dir / "bp-atlas.json")
        for fname in (*bp_sprites.entity_pages, *bp_sprites.entity_lod_pages):
            src_fp = bp_sprites.cache_dir / fname
            if src_fp.is_file():
                shutil.copy2(src_fp, bp_out_dir / fname)
        bp_atlas_base = join_url(norm_base, f"assets/immutable/recipes/sprites-{bp_sprites.cache_hash}/")
        bp_atlas_url = f"{bp_atlas_base}bp-atlas.json"

    # 2. Hash CSS, ES modules, solver/blueprint worker scripts & HiGHS WASM
    es_hashed = hash_es_modules(
        wroot / "recipes",
        ["app.css", "layout.js", "blueprint-renderer.js", "app.js"],
        rec_imm_dir,
        import_rewrites=shell.import_rewrites,
    )
    solver_core = copy_hashed_asset(wroot / "recipes" / "solver-core.js", rec_imm_dir)
    blueprint_compiler = copy_hashed_asset(wroot / "recipes" / "blueprint-compiler.js", rec_imm_dir)
    solver_worker = copy_hashed_asset(wroot / "recipes" / "solver-worker.js", rec_imm_dir)
    highs_js = copy_hashed_asset(vdir / "highs.js", rec_imm_dir)
    highs_wasm = copy_hashed_asset(vdir / "highs.wasm", rec_imm_dir)

    # 3. Render `/recipes/index.html`
    routes = build_routes_config(norm_base)
    app_config: dict[str, Any] = {
        "surface": "recipes",
        "saveStateUrl": join_url(norm_base, "assets/data/recipes-state.json"),
        "workerUrl": join_url(norm_base, f"assets/immutable/recipes/{solver_worker}"),
        "solverCoreUrl": join_url(norm_base, f"assets/immutable/recipes/{solver_core}"),
        "blueprintCompilerUrl": join_url(norm_base, f"assets/immutable/recipes/{blueprint_compiler}"),
        "bpAtlasUrl": bp_atlas_url,
        "bpAtlasBase": bp_atlas_base,
        "highsJsUrl": join_url(norm_base, f"assets/immutable/recipes/{highs_js}"),
        "highsWasmUrl": join_url(norm_base, f"assets/immutable/recipes/{highs_wasm}"),
        "routes": routes,
        "siteNav": build_site_nav("recipes", base_url=norm_base),
    }
    if migration is not None:
        app_config["migration"] = migration
    html = render_html_template(
        wroot / "recipes" / "index.html",
        {
            "__FAVICON__": shell.favicon_url,
            "__SHELL_CSS__": shell.shell_css_url,
            "__APP_CSS__": join_url(norm_base, f"assets/immutable/recipes/{es_hashed['app.css']}"),
            "__DAGRE_JS__": shell.dagre_js_url,
            "__APP_JS__": join_url(norm_base, f"assets/immutable/recipes/{es_hashed['app.js']}"),
            "__HOME_URL__": routes["map"],
            "__TECH_URL__": routes["tech"],
            "__SITE_NAV_HTML__": render_site_nav_html("recipes", base_url=norm_base),
            "__APP_CONFIG_JSON__": json.dumps(app_config, separators=(",", ":")).replace("</", "<\\/"),
        },
    )
    (page_dir / "index.html").write_text(html, encoding="utf-8")


def _assemble_tech_surface(
    payload: TechPayload,
    stage_root: Path,
    shell: SharedShellAssets,
    *,
    base_url: str = "/",
    migration: dict[str, Any] | None = None,
) -> None:
    """Assemble Tech Tree into `stage_root/tech/` + `/assets/immutable/tech/` + `/assets/data/tech-state.json`."""
    norm_base = normalize_base_url(base_url)
    wroot = web_root()
    tech_imm_dir = stage_root / "assets" / "immutable" / "tech"
    data_dir = stage_root / "assets" / "data"
    page_dir = stage_root / "tech"
    tech_imm_dir.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    page_dir.mkdir(parents=True, exist_ok=True)

    atlas_base: str | None = None
    if payload.atlas_dir and payload.atlas_hash and payload.atlas_dir.is_dir():
        atlas_out_dir = tech_imm_dir / f"atlas-{payload.atlas_hash}"
        atlas_out_dir.mkdir(parents=True, exist_ok=True)
        for page_name in (payload.core_prototypes.get("atlas") or {}).get("pages") or ():
            src_page = payload.atlas_dir / page_name
            if src_page.is_file():
                shutil.copy2(src_page, atlas_out_dir / page_name)
        atlas_base = join_url(norm_base, f"assets/immutable/tech/atlas-{payload.atlas_hash}/")

    # 1. Content-hashed split JSON payloads (`tech-core` + lazy `tech-details`) & baked WebP icon atlas
    core_out = {
        **payload.core_prototypes,
        "icons_base": join_url(norm_base, f"assets/immutable/icons/{payload.mods_hash}/"),
        "atlas_base": atlas_base,
    }
    core_bytes = json.dumps(core_out, separators=(",", ":")).encode("utf-8")
    core_hash = sha256_prefix(core_bytes, length=12)
    core_filename = f"tech-core.{payload.mods_hash}.{core_hash}.json"
    (tech_imm_dir / core_filename).write_bytes(core_bytes)

    details_bytes = json.dumps(payload.details_prototypes, separators=(",", ":")).encode("utf-8")
    details_hash = sha256_prefix(details_bytes, length=12)
    details_filename = f"tech-details.{payload.mods_hash}.{details_hash}.json"
    (tech_imm_dir / details_filename).write_bytes(details_bytes)

    core_url = join_url(norm_base, f"assets/immutable/tech/{core_filename}")
    details_url = join_url(norm_base, f"assets/immutable/tech/{details_filename}")
    state_url = join_url(norm_base, "assets/data/tech-state.json")
    save_state_out = {
        **payload.save_state,
        "prototypes_url": core_url,
        "details_url": details_url,
    }
    (data_dir / "tech-state.json").write_text(
        json.dumps(save_state_out, separators=(",", ":")), encoding="utf-8"
    )

    # 2. Hash CSS, ES modules, and on-demand classic layout worker
    es_hashed = hash_es_modules(
        wroot / "tech",
        ["app.css", "graph.js", "layout.js", "renderer.js", "inspector.js", "app.js"],
        tech_imm_dir,
        import_rewrites=shell.import_rewrites,
    )
    layout_worker = copy_hashed_asset(wroot / "tech" / "layout-worker.js", tech_imm_dir)
    app_js_url = join_url(norm_base, f"assets/immutable/tech/{es_hashed['app.js']}")

    # 3. Render `/tech/index.html` with targeted fetch/module preloads & SSR nav
    routes = build_routes_config(norm_base)
    app_config: dict[str, Any] = {
        "surface": "tech",
        "saveStateUrl": state_url,
        "prototypesUrl": core_url,
        "detailsUrl": details_url,
        "atlasBase": atlas_base,
        "layoutWorkerUrl": join_url(norm_base, f"assets/immutable/tech/{layout_worker}"),
        "dagreJsUrl": shell.dagre_js_url,
        "routes": routes,
        "siteNav": build_site_nav("tech", base_url=norm_base),
    }
    if migration is not None:
        app_config["migration"] = migration
    head_preloads = "\n  ".join([
        f'<link rel="preload" href="{state_url}" as="fetch" crossorigin>',
        f'<link rel="preload" href="{core_url}" as="fetch" crossorigin>',
        f'<link rel="modulepreload" href="{app_js_url}">',
    ])
    html = render_html_template(
        wroot / "tech" / "index.html",
        {
            "__FAVICON__": shell.favicon_url,
            "__SHELL_CSS__": shell.shell_css_url,
            "__APP_CSS__": join_url(norm_base, f"assets/immutable/tech/{es_hashed['app.css']}"),
            "__HEAD_PRELOADS__": head_preloads,
            "__HOME_URL__": routes["map"],
            "__SITE_NAV_HTML__": render_site_nav_html("tech", base_url=norm_base),
            "__APP_JS__": app_js_url,
            "__APP_CONFIG_JSON__": json.dumps(app_config, separators=(",", ":")).replace("</", "<\\/"),
        },
    )
    (page_dir / "index.html").write_text(html, encoding="utf-8")


def _assemble_pedia_surface(
    payload: PediaPayload,
    stage_root: Path,
    shell: SharedShellAssets,
    *,
    base_url: str = "/",
    migration: dict[str, Any] | None = None,
) -> None:
    """Assemble Factoriopedia into `stage_root/pedia/` + `/assets/immutable/pedia/` + `/assets/data/pedia-state.json`."""
    norm_base = normalize_base_url(base_url)
    wroot = web_root()
    pedia_imm_dir = stage_root / "assets" / "immutable" / "pedia"
    data_dir = stage_root / "assets" / "data"
    page_dir = stage_root / "pedia"
    pedia_imm_dir.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    page_dir.mkdir(parents=True, exist_ok=True)

    # 1. Split JSON payloads (content-hashed so schema/prototype updates bust immutable CDN/browser caches)
    proto_out = {
        **payload.prototypes,
        "icons_base": join_url(norm_base, f"assets/immutable/icons/{payload.mods_hash}/"),
    }
    proto_bytes = json.dumps(proto_out, separators=(",", ":")).encode("utf-8")
    proto_hash = sha256_prefix(proto_bytes, length=12)
    proto_filename = f"pedia-prototypes.{payload.mods_hash}.{proto_hash}.json"
    (pedia_imm_dir / proto_filename).write_bytes(proto_bytes)
    save_state_out = {
        **payload.save_state,
        "prototypes_url": join_url(norm_base, f"assets/immutable/pedia/{proto_filename}"),
    }
    (data_dir / "pedia-state.json").write_text(
        json.dumps(save_state_out, separators=(",", ":")), encoding="utf-8"
    )

    # 2. Hash CSS & ES modules
    es_hashed = hash_es_modules(
        wroot / "pedia",
        ["app.css", "catalog.js", "detail.js", "app.js"],
        pedia_imm_dir,
        import_rewrites=shell.import_rewrites,
    )

    # 3. Render `/pedia/index.html`
    routes = build_routes_config(norm_base)
    app_config: dict[str, Any] = {
        "surface": "pedia",
        "saveStateUrl": join_url(norm_base, "assets/data/pedia-state.json"),
        "routes": routes,
        "siteNav": build_site_nav("pedia", base_url=norm_base),
    }
    if migration is not None:
        app_config["migration"] = migration
    html = render_html_template(
        wroot / "pedia" / "index.html",
        {
            "__FAVICON__": shell.favicon_url,
            "__SHELL_CSS__": shell.shell_css_url,
            "__APP_CSS__": join_url(norm_base, f"assets/immutable/pedia/{es_hashed['app.css']}"),
            "__APP_JS__": join_url(norm_base, f"assets/immutable/pedia/{es_hashed['app.js']}"),
            "__HOME_URL__": routes["map"],
            "__SITE_NAV_HTML__": render_site_nav_html("pedia", base_url=norm_base),
            "__APP_CONFIG_JSON__": json.dumps(app_config, separators=(",", ":")).replace("</", "<\\/"),
        },
    )
    (page_dir / "index.html").write_text(html, encoding="utf-8")


def _apply_partial_surface_swap(
    stage_root: Path,
    out_dir: Path,
    selected: set[str],
    mods_hash: str,
) -> None:
    """Safely merge staged partial-build outputs into an existing `public/` without disturbing sibling surfaces."""
    out_dir.mkdir(parents=True, exist_ok=True)
    out_imm = out_dir / "assets" / "immutable"
    out_data = out_dir / "assets" / "data"
    out_imm.mkdir(parents=True, exist_ok=True)
    out_data.mkdir(parents=True, exist_ok=True)

    # Copy top-level shared immutable shell / favicon / dagre files (additive so untouched surfaces stay valid)
    stage_imm = stage_root / "assets" / "immutable"
    for fp in stage_imm.iterdir():
        if fp.is_file():
            shutil.copy2(fp, out_imm / fp.name)

    # Merge newly published shared WebP icons additively
    stage_icons = stage_imm / "icons" / mods_hash
    if stage_icons.is_dir():
        dest_icons = out_imm / "icons" / mods_hash
        shutil.copytree(stage_icons, dest_icons, dirs_exist_ok=True)

    if "map" in selected:
        atomic_replace_dir(stage_imm / "map", out_imm / "map")
        atomic_replace_dir(stage_root / "assets" / "data" / "world", out_data / "world")
        shutil.copy2(stage_root / "index.html", out_dir / "index.html")

    if "recipes" in selected:
        atomic_replace_dir(stage_imm / "recipes", out_imm / "recipes")
        shutil.copy2(stage_root / "assets" / "data" / "recipes-state.json", out_data / "recipes-state.json")
        atomic_replace_dir(stage_root / "recipes", out_dir / "recipes")

    if "tech" in selected:
        atomic_replace_dir(stage_imm / "tech", out_imm / "tech")
        shutil.copy2(stage_root / "assets" / "data" / "tech-state.json", out_data / "tech-state.json")
        atomic_replace_dir(stage_root / "tech", out_dir / "tech")

    if "pedia" in selected:
        atomic_replace_dir(stage_imm / "pedia", out_imm / "pedia")
        shutil.copy2(stage_root / "assets" / "data" / "pedia-state.json", out_data / "pedia-state.json")
        atomic_replace_dir(stage_root / "pedia", out_dir / "pedia")


def build_unified_site(
    store: Store,
    output_dir: Path | str,
    *,
    surfaces: set[str] | list[str] | tuple[str, ...] = SURFACES,
    factorio_dir: Path | str | None = None,
    mods_dir: Path | str | None = None,
    base_url: str = "/",
    compile_map: bool = True,
    force_bake: bool = False,
    force_icons: bool = False,
    progress: ProgressReporter | None = None,
) -> UnifiedBuildSummary:
    """Assemble all requested surfaces and central shared assets from `store` into `output_dir`."""
    prog = resolve_progress(progress)
    norm_base = normalize_base_url(base_url)
    selected = {s for s in surfaces if s in SURFACES}
    if not selected:
        raise ValueError(f"No valid surfaces selected; expected subset of {SURFACES}")

    is_full_build = selected == set(SURFACES)
    store_meta = read_store_meta(store)
    effective_mods_dir: Path | str | None = (
        mods_dir if mods_dir is not None else store_meta.get("mods_dir")
    )

    # Compile spatial world & 64px sprite atlases if map is requested and compile_map=True
    if "map" in selected and compile_map:
        prog.step_start("build.map", "Map: compile world & bake atlases", parent_id="build")
        try:
            fdir = Path(factorio_dir) if factorio_dir else Path(store_meta.get("factorio_dir", Path.home() / "factorio"))
            compile_res = compile_world(
                store.root,
                fdir,
                mods_dir=effective_mods_dir,
                force_bake=force_bake,
                progress=progress,
            )
            prog.step_done(
                "build.map",
                detail=f"{compile_res.total_entities:,} entities, atlas {compile_res.atlas_hash}",
                status="done",
            )
        except Exception as exc:
            prog.step_fail("build.map", detail=str(exc).splitlines()[0])
            raise

    # Export SQLite-backed payloads
    recipes_payload: RecipesPayload | None = None
    bp_sprites_res: BlueprintSpritesResult | None = None
    tech_payload: TechPayload | None = None
    pedia_payload: PediaPayload | None = None
    src_icons_dir = store.icons_dir if store.icons_dir.is_dir() else None

    if "recipes" in selected:
        prog.step_start("build.recipes", "Export Flow Builder (/recipes/)", parent_id="build")
        try:
            recipes_payload = export_recipes_payloads(
                store.db_path,
                icons_dir_override=src_icons_dir,
                base_url=norm_base,
            )
            bp_fdir = (
                Path(factorio_dir)
                if factorio_dir
                else (
                    Path(store_meta["factorio_dir"])
                    if store_meta.get("factorio_dir")
                    else Path.home() / "factorio"
                )
            )
            if store.data_raw_path.is_file() and bp_fdir.is_dir():
                bp_sprites_res = bake_blueprint_sprites(
                    store.db_path,
                    store.data_raw_path,
                    bp_fdir,
                    store.atlas_cache_dir,
                    mods_dir=effective_mods_dir,
                    force=force_bake,
                    progress=progress,
                )
            detail_str = f"{recipes_payload.recipe_count:,} recipes"
            if bp_sprites_res is not None:
                detail_str += f", {bp_sprites_res.baked_entities} bp sprites ({len(bp_sprites_res.entity_pages)}p)"
            prog.step_done("build.recipes", detail=detail_str, status="done")
        except Exception as exc:
            prog.step_fail("build.recipes", detail=str(exc).splitlines()[0])
            raise
    if "tech" in selected:
        prog.step_start("build.tech", "Export Tech Tree (/tech/)", parent_id="build")
        try:
            tech_payload = export_tech_payloads(
                store.db_path,
                icons_dir_override=src_icons_dir,
                tech_cache_dir=store.tech_cache_dir,
                force_bake=force_bake,
                base_url=norm_base,
                progress=progress,
            )
            prog.step_done(
                "build.tech",
                detail=f"{tech_payload.tech_researched}/{tech_payload.tech_count} researched",
                status="done",
            )
        except Exception as exc:
            prog.step_fail("build.tech", detail=str(exc).splitlines()[0])
            raise
    if "pedia" in selected:
        prog.step_start("build.pedia", "Export Factoriopedia (/pedia/)", parent_id="build")
        try:
            pedia_payload = export_pedia_payloads(
                store.db_path,
                icons_dir_override=src_icons_dir,
                base_url=norm_base,
            )
            prog.step_done(
                "build.pedia",
                detail=f"{pedia_payload.item_count:,} items, {pedia_payload.recipe_count:,} recipes",
                status="done",
            )
        except Exception as exc:
            prog.step_fail("build.pedia", detail=str(exc).splitlines()[0])
            raise

    # Determine canonical mods_hash across whichever surfaces are built
    mods_hash = (
        (recipes_payload.mods_hash if recipes_payload else None)
        or (tech_payload.mods_hash if tech_payload else None)
        or (pedia_payload.mods_hash if pedia_payload else None)
        or str(store_meta.get("mods_hash", ""))
    )
    if not mods_hash and (store.compiled_dir / "manifest.json").is_file():
        mods_hash = str(json.loads((store.compiled_dir / "manifest.json").read_text(encoding="utf-8")).get("mods_hash", "unknown"))
    mods_hash = mods_hash or "unknown"

    if src_icons_dir is None:
        src_icons_dir = (
            (recipes_payload.src_icons_dir if recipes_payload else None)
            or (tech_payload.src_icons_dir if tech_payload else None)
            or (pedia_payload.src_icons_dir if pedia_payload else None)
        )

    out_dir = Path(output_dir).resolve()
    out_dir.parent.mkdir(parents=True, exist_ok=True)
    stage_root = out_dir.parent / f".{out_dir.name}.stage"
    if stage_root.exists():
        shutil.rmtree(stage_root)
    stage_root.mkdir(parents=True)

    try:
        prog.step_start("build.stage", "Assemble staged surfaces", parent_id="build")
        try:
            shell = _build_shared_shell(stage_root / "assets" / "immutable", base_url=norm_base)
            migration_ui = _load_migration_ui_payload(store, store_meta, mods_hash)

            union_icons = IconRegistry(src_icons_dir)
            atlas_hash: str | None = None
            map_entities: int | None = None

            if "map" in selected:
                atlas_hash, map_entities, map_icons = _assemble_map_surface(
                    store, stage_root, shell, mods_hash, base_url=norm_base, migration=migration_ui
                )
                union_icons.merge_webp_map(map_icons)

            if recipes_payload is not None:
                _assemble_recipes_surface(
                    recipes_payload,
                    stage_root,
                    shell,
                    bp_sprites=bp_sprites_res,
                    base_url=norm_base,
                    migration=migration_ui,
                )
                union_icons.merge_webp_map(recipes_payload.icon_entries)

            if tech_payload is not None:
                _assemble_tech_surface(tech_payload, stage_root, shell, base_url=norm_base, migration=migration_ui)
                union_icons.merge_webp_map(tech_payload.icon_entries)

            if pedia_payload is not None:
                _assemble_pedia_surface(pedia_payload, stage_root, shell, base_url=norm_base, migration=migration_ui)
                union_icons.merge_webp_map(pedia_payload.icon_entries)
            prog.step_done(
                "build.stage",
                detail=", ".join(s for s in SURFACES if s in selected),
                status="done",
            )
        except Exception as exc:
            prog.step_fail("build.stage", detail=str(exc).splitlines()[0])
            raise

        # Publish deduplicated central WebP icons once into /assets/immutable/icons/<mods-hash>/
        prog.step_start("build.icons", "Publish shared WebP icons", parent_id="build")
        try:
            shared_icon_count = publish_shared_icons(
                src_icons_dir=src_icons_dir,
                icon_cache_root=store.icon_cache_dir,
                mods_hash=mods_hash,
                dest_icons_dir=stage_root / "assets" / "immutable" / "icons" / mods_hash,
                entries=union_icons.entries,
                force=force_icons,
                additive=not is_full_build,
                progress=progress,
            )
            prog.step_done("build.icons", detail=f"{shared_icon_count:,} icons", status="done")
        except Exception as exc:
            prog.step_fail("build.icons", detail=str(exc).splitlines()[0])
            raise

        prog.step_start("build.swap", "Swap output directory", parent_id="build")
        try:
            if is_full_build:
                atomic_replace_dir(stage_root, out_dir)
            else:
                _apply_partial_surface_swap(stage_root, out_dir, selected, mods_hash)
            prog.step_done("build.swap", detail=out_dir.name, status="done")
        except Exception as exc:
            prog.step_fail("build.swap", detail=str(exc).splitlines()[0])
            raise
    finally:
        if stage_root.exists():
            shutil.rmtree(stage_root)

    all_files = [p for p in out_dir.rglob("*") if p.is_file()]
    total_bytes = sum(p.stat().st_size for p in all_files)

    return UnifiedBuildSummary(
        output_dir=out_dir,
        surfaces=tuple(s for s in SURFACES if s in selected),
        mods_hash=mods_hash,
        atlas_hash=atlas_hash,
        shared_icon_count=shared_icon_count,
        total_files=len(all_files),
        total_bytes=total_bytes,
        map_entities=map_entities,
        recipe_count=recipes_payload.recipe_count if recipes_payload else None,
        tech_count=tech_payload.tech_count if tech_payload else None,
        tech_researched=tech_payload.tech_researched if tech_payload else None,
        pedia_items=pedia_payload.item_count if pedia_payload else None,
        pedia_recipes=pedia_payload.recipe_count if pedia_payload else None,
        pedia_machines=pedia_payload.machine_count if pedia_payload else None,
        pedia_resources=pedia_payload.resource_count if pedia_payload else None,
    )
