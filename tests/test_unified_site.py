"""End-to-end tests for unified site assembly, central WebP icons, shared shell, deep links, and subpath hosting."""

from __future__ import annotations

import gzip
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from factorio_explorer.extract.db_builder import DB_SCHEMA_VERSION, build_sqlite_db
from factorio_explorer.extract.save_header import ModSpec, ResolvedMod, SaveHeader
from factorio_explorer.extract.store import EXPORTER_SCHEMA_VERSION, Store, write_store_meta
from factorio_explorer.site.builder import build_unified_site
from factorio_explorer.site.icons import MAX_TECH_ICON_DIM
from factorio_explorer.site.nav import build_routes_config, build_site_nav, join_url, normalize_base_url

REPO_ROOT = Path(__file__).resolve().parents[1]
_TEST_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_TEST_STORE")
GRANT_STORE = Store(root=Path(_TEST_STORE_ENV)) if _TEST_STORE_ENV else Store(root=Path("/nonexistent/store"))
SHELL_JS = REPO_ROOT / "src" / "factorio_explorer" / "web" / "shared" / "shell.js"
RECIPES_LAYOUT_JS = REPO_ROOT / "src" / "factorio_explorer" / "web" / "recipes" / "layout.js"
DAGRE_JS = REPO_ROOT / "src" / "factorio_explorer" / "web" / "shared" / "vendor" / "dagre.min.js"


def _make_png(path: Path, rgba: tuple[int, int, int, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (64, 64), rgba).save(path, format="PNG")


def _extract_app_config(html_text: str) -> dict:
    m = re.search(r'<script id="app-config" type="application/json">(.*?)</script>', html_text, re.S)
    assert m is not None, "Missing #app-config JSON script"
    return json.loads(m.group(1))


def _make_synthetic_store(tmp_path: Path) -> tuple[Store, Path]:
    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)

    save_fp = tmp_path / "mini.zip"
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    store = Store(root=tmp_path / "data" / "mini")
    store.world_dir.mkdir(parents=True)
    store.locale_dir.mkdir(parents=True)
    store.icons_dir.mkdir(parents=True)

    # Create raw PNG icons
    _make_png(store.icons_dir / "item-group" / "logistics.png", (180, 150, 80, 255))
    _make_png(store.icons_dir / "item-group" / "intermediate-products.png", (130, 170, 210, 255))
    _make_png(store.icons_dir / "item" / "iron-ore.png", (100, 140, 190, 255))
    _make_png(store.icons_dir / "item" / "iron-plate.png", (190, 200, 210, 255))
    _make_png(store.icons_dir / "item" / "automation-science-pack.png", (220, 60, 60, 255))
    _make_png(store.icons_dir / "entity" / "assembling-machine-1.png", (210, 160, 50, 255))
    _make_png(store.icons_dir / "recipe" / "iron-plate.png", (190, 200, 210, 255))
    _make_png(store.icons_dir / "technology" / "automation.png", (245, 180, 40, 255))

    data_raw = {
        "tile": {"grass-1": {"map_color": [50, 90, 40]}},
        "item-group": {
            "logistics": {"order": "a"},
            "intermediate-products": {"order": "c"},
        },
        "item-subgroup": {
            "raw-resource": {"group": "intermediate-products", "order": "a"},
            "raw-material": {"group": "intermediate-products", "order": "b"},
            "production-machine": {"group": "logistics", "order": "a"},
        },
        "item": {
            "iron-ore": {"stack_size": 50, "subgroup": "raw-resource", "order": "a"},
            "iron-plate": {"stack_size": 100, "subgroup": "raw-material", "order": "a"},
            "automation-science-pack": {"stack_size": 200, "subgroup": "raw-material", "order": "z"},
            "assembling-machine-1": {"stack_size": 50, "subgroup": "production-machine", "order": "a", "place_result": "assembling-machine-1"},
        },
        "assembling-machine": {
            "assembling-machine-1": {
                "crafting_speed": 0.5,
                "crafting_categories": ["crafting", "smelting"],
                "energy_usage": "75kW",
                "energy_source": {"type": "electric"},
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
            }
        },
        "recipe": {
            "iron-plate": {
                "category": "smelting",
                "energy_required": 3.2,
                "ingredients": [{"type": "item", "name": "iron-ore", "amount": 1}],
                "results": [{"type": "item", "name": "iron-plate", "amount": 1}],
                "main_product": "iron-plate",
            }
        },
        "technology": {
            "automation": {
                "prerequisites": [],
                "unit": {"count": 10, "time": 10, "ingredients": [["automation-science-pack", 1]]},
                "effects": [{"type": "unlock-recipe", "recipe": "iron-plate"}],
            }
        },
        "resource": {
            "iron-ore": {
                "category": "basic-solid",
                "minable": {"mining_time": 1, "result": "iron-ore", "count": 1},
            }
        },
    }
    store.data_raw_path.write_text(json.dumps(data_raw), encoding="utf-8")

    save_state = {
        "game_tick": 36000,
        "active_mods": {"base": "2.1.25"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["engineer"],
                "current_research": "automation",
                "research_progress": 0.5,
                "research_queue": [{"name": "automation", "level": 1}],
                "technologies": {
                    "automation": {
                        "researched": False,
                        "level": 1,
                        "enabled": True,
                        "saved_progress": 0.5,
                        "research_unit_count": 10,
                        "research_unit_energy": 600,
                        "research_unit_ingredients": [{"name": "automation-science-pack", "amount": 1, "type": "item"}],
                        "has_trigger": False,
                        "prerequisites": [],
                    }
                },
                "recipes": {
                    "iron-plate": {"enabled": True, "hidden": False, "productivity_bonus": 0.0}
                },
            }
        },
    }
    store.save_state_path.write_text(json.dumps(save_state), encoding="utf-8")

    world_meta = {
        "schema_version": 1,
        "game_tick": 36000,
        "ticks_played": 36000,
        "seed": 42,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "players": [],
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "localised_name": "Nauvis",
                "is_planet": True,
                "is_space_platform": False,
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["grass-1"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
                "entity_count": 1,
                "tile_chunk_count": 1,
                "wire_count": 0,
            }
        ],
    }
    store.world_meta_path.write_text(json.dumps(world_meta), encoding="utf-8")
    (store.world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    (store.world_dir / "s1_entities.jsonl").write_text(
        json.dumps({"u": 1, "n": "assembling-machine-1", "t": "assembling-machine", "x": 5.5, "y": 5.5, "d": 0, "rcp": "iron-plate"}) + "\n",
        encoding="utf-8",
    )
    (store.world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x1234)
    header = SaveHeader(
        save_path=save_fp,
        source_member="level.dat0",
        map_version=(2, 1, 25, 0),
        loaded_from=(2, 1, 25, 0),
        raw_version_prefix=b"",
        campaign="",
        scenario="freeplay",
        base_mod="base",
        mods=[base_mod],
        startup_settings={},
        raw_startup_settings=b"",
    )
    build_sqlite_db(
        header=header,
        resolved_mods=[ResolvedMod(spec=base_mod, source="builtin", path=factorio_dir / "data" / "base")],
        data_raw_path=store.data_raw_path,
        save_state_path=store.save_state_path,
        locale_dir=store.locale_dir,
        icons_dir=store.icons_dir,
        db_path=store.db_path,
    )
    st = save_fp.stat()
    write_store_meta(
        store,
        {
            "exporter_schema_version": EXPORTER_SCHEMA_VERSION,
            "db_schema_version": DB_SCHEMA_VERSION,
            "save_filename": save_fp.name,
            "save_path": str(save_fp.resolve()),
            "save_size": st.st_size,
            "save_mtime_ns": st.st_mtime_ns,
            "map_version": header.map_version_str,
            "mods_hash": header.mods_hash,
            "mods_fingerprint": header.mods_fingerprint,
            "factorio_dir": str(factorio_dir),
            "area": "entities",
            "pad_chunks": 2,
            "include_trees": True,
            "force_name": "player",
        },
    )
    return store, factorio_dir


def test_unified_build_all_surfaces_shared_shell_and_icons(tmp_path: Path) -> None:
    store, factorio_dir = _make_synthetic_store(tmp_path)
    out_dir = tmp_path / "public"
    # Drop a stale Mapshot artifact to prove full build purges it
    (out_dir / "d-stale").mkdir(parents=True)
    (out_dir / "d-stale" / "old.png").write_bytes(b"stale")

    summary = build_unified_site(store, out_dir, factorio_dir=factorio_dir)
    assert summary.surfaces == ("map", "recipes", "tech", "pedia")
    assert summary.shared_icon_count >= 7
    assert summary.pedia_items == 4
    assert summary.pedia_recipes == 1
    assert summary.pedia_machines == 1
    assert summary.pedia_resources == 1
    assert not (out_dir / "d-stale").exists()

    # Verify all 4 HTML entrypoints exist at /, /recipes/, /tech/, /pedia/
    map_html = (out_dir / "index.html").read_text(encoding="utf-8")
    rec_html = (out_dir / "recipes" / "index.html").read_text(encoding="utf-8")
    tech_html = (out_dir / "tech" / "index.html").read_text(encoding="utf-8")
    pedia_html = (out_dir / "pedia" / "index.html").read_text(encoding="utf-8")

    for name, html in [("map", map_html), ("recipes", rec_html), ("tech", tech_html), ("pedia", pedia_html)]:
        assert html.startswith("<!DOCTYPE html>"), name
        assert html.count("<h1") == 1, name
        assert "__SHELL_CSS__" not in html and "__APP_CSS__" not in html and "__FAVICON__" not in html
        assert "__SITE_NAV_HTML__" not in html and "__HEAD_PRELOADS__" not in html
        assert 'id="fe-site-nav-menu"' in html and 'aria-current="page"' in html, name
        assert "Legacy Mapshot" not in html and "mapshot" not in html.lower()
        assert "recipe-advisor-theme" not in html

    # Verify identical shared shell CSS, favicon, and root-relative nav across all 4 pages
    all_htmls = (map_html, rec_html, tech_html, pedia_html)
    shell_css_urls = {re.search(r'href="(/assets/immutable/shell\.[a-f0-9]+\.css)"', h).group(1) for h in all_htmls}
    favicon_urls = {re.search(r'href="(/assets/immutable/favicon\.[a-f0-9]+\.svg)"', h).group(1) for h in all_htmls}
    assert len(shell_css_urls) == 1
    assert len(favicon_urls) == 1
    assert (out_dir / next(iter(shell_css_urls)).lstrip("/")).is_file()
    assert (out_dir / next(iter(favicon_urls)).lstrip("/")).is_file()

    # Single dagre.min.js shared by recipes (<script>) and tech (on-demand Worker config, not eager <script>)
    dagre_rec = re.search(r'src="(/assets/immutable/dagre\.[a-f0-9]+\.min\.js)"', rec_html).group(1)
    assert re.search(r'src="/assets/immutable/dagre\.[a-f0-9]+\.min\.js"', tech_html) is None
    assert (out_dir / dagre_rec.lstrip("/")).is_file()

    # Verify canonical nav & routes config on each page
    map_cfg = _extract_app_config(map_html)
    rec_cfg = _extract_app_config(rec_html)
    tech_cfg = _extract_app_config(tech_html)
    pedia_cfg = _extract_app_config(pedia_html)
    assert map_cfg["siteNav"] == build_site_nav("map")
    assert rec_cfg["siteNav"] == build_site_nav("recipes")
    assert tech_cfg["siteNav"] == build_site_nav("tech")
    assert pedia_cfg["siteNav"] == build_site_nav("pedia")
    assert map_cfg["routes"] == {"map": "/", "recipes": "/recipes/", "tech": "/tech/", "pedia": "/pedia/"}
    assert pedia_cfg["saveStateUrl"] == "/assets/data/pedia-state.json"
    assert 'id="catalog-search"' in pedia_html
    assert 'id="cat-tablist"' not in pedia_html
    assert map_cfg["workerUrl"].startswith("/assets/immutable/map/bake_worker.")
    assert (out_dir / map_cfg["workerUrl"].lstrip("/")).is_file()
    assert tech_cfg["dagreJsUrl"] == dagre_rec
    assert tech_cfg["layoutWorkerUrl"].startswith("/assets/immutable/tech/layout-worker.")
    assert (out_dir / tech_cfg["layoutWorkerUrl"].lstrip("/")).is_file()
    assert (out_dir / tech_cfg["prototypesUrl"].lstrip("/")).is_file()
    assert (out_dir / tech_cfg["detailsUrl"].lstrip("/")).is_file()
    assert 'rel="preload"' in tech_html and tech_cfg["prototypesUrl"] in tech_html

    # Verify EVERY ES module import across all 4 surfaces and shared modules resolves to a file on disk
    for surface in ("map", "recipes", "tech", "pedia"):
        s_imm = out_dir / "assets" / "immutable" / surface
        for jf in s_imm.glob("*.js"):
            if jf.name.startswith(("highs.", "solver-", "layout-worker.")):
                continue
            content = jf.read_text(encoding="utf-8")
            assert re.search(r'from\s+["\']\.\./shared/', content) is None, f"Unrewritten shared import in {jf}"
            for imp in re.findall(r'from\s+["\']([^"\']+)["\']', content):
                if imp.startswith("./"):
                    assert (s_imm / imp[2:]).is_file(), f"Broken local import {imp} in {jf}"
                elif imp.startswith("/"):
                    assert (out_dir / imp.lstrip("/")).is_file(), f"Broken root import {imp} in {jf}"

    # Verify Map prototypes include unlock_techs from shared SQLite, content-hashed filename & shared WebP icon_paths
    manifest = json.loads((out_dir / "assets" / "data" / "world" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["icons_base"] == f"/assets/immutable/icons/{summary.mods_hash}/"
    assert manifest["world_base"] == "/assets/data/world/"
    assert re.search(
        rf"/assets/immutable/map/{re.escape(summary.atlas_hash)}/prototypes\.{re.escape(summary.atlas_hash)}\.[a-f0-9]{{12}}\.json$",
        manifest["prototypes_url"],
    ), f"Unexpected prototypes_url: {manifest['prototypes_url']}"
    map_proto = json.loads((out_dir / manifest["prototypes_url"].lstrip("/")).read_text(encoding="utf-8"))
    assert map_proto["recipes"]["iron-plate"]["ut"] == ["automation"]
    for rel in map_proto["icon_paths"].values():
        assert (out_dir / "assets" / "immutable" / "icons" / summary.mods_hash / rel).is_file()

    # Verify partial rebuild (--recipes-only and --pedia-only) keeps sibling surfaces intact
    partial = build_unified_site(store, out_dir, surfaces={"recipes"}, factorio_dir=factorio_dir, compile_map=False)
    assert partial.surfaces == ("recipes",)
    assert (out_dir / "index.html").is_file()
    assert (out_dir / "tech" / "index.html").is_file()
    assert (out_dir / "pedia" / "index.html").is_file()
    assert (out_dir / "assets" / "data" / "world" / "manifest.json").is_file()

    partial_pedia = build_unified_site(store, out_dir, surfaces={"pedia"}, factorio_dir=factorio_dir, compile_map=False)
    assert partial_pedia.surfaces == ("pedia",)
    assert (out_dir / "pedia" / "index.html").is_file()
    assert (out_dir / "assets" / "data" / "pedia-state.json").is_file()
    assert (out_dir / "recipes" / "index.html").is_file()
    assert (out_dir / "tech" / "index.html").is_file()
    assert (out_dir / "index.html").is_file()


@pytest.mark.skipif(
    not GRANT_STORE.db_path.is_file() or not GRANT_STORE.world_meta_path.is_file(),
    reason="Set FACTORIO_EXPLORER_TEST_STORE to run real-save unified build tests",
)
def test_unified_build_grantpyshort_zero_missing_icons(tmp_path: Path) -> None:
    out_dir = tmp_path / "public"
    summary = build_unified_site(GRANT_STORE, out_dir, compile_map=False if (GRANT_STORE.compiled_dir / "manifest.json").is_file() else True)
    assert summary.surfaces == ("map", "recipes", "tech", "pedia")
    assert summary.shared_icon_count >= 5000

    icons_root = out_dir / "assets" / "immutable" / "icons" / summary.mods_hash

    # Verify Recipes save-state & prototypes zero 404s
    rec_state_bytes = (out_dir / "assets" / "data" / "recipes-state.json").read_bytes()
    assert len(gzip.compress(rec_state_bytes)) < 40 * 1024
    rec_state = json.loads(rec_state_bytes.decode("utf-8"))
    rec_proto = json.loads((out_dir / rec_state["prototypes_url"].lstrip("/")).read_text(encoding="utf-8"))
    assert rec_proto["recipes"]["electronic-circuit"]["mpr"] == "electronic-circuit"
    for section in ("items", "machines", "recipes"):
        for obj in rec_proto[section].values():
            if obj.get("i"):
                assert (icons_root / obj["i"]).is_file(), f"Missing recipes {section} icon: {obj['i']}"
    for section in ("modules", "beacons", "fuels"):
        for obj in rec_proto[section]:
            if obj.get("i"):
                assert (icons_root / obj["i"]).is_file(), f"Missing recipes {section} icon: {obj['i']}"

    # Verify Tech split payloads (`tech-core` + `tech-details`), baked atlas, precomputed layouts & zero 404s
    tech_state_bytes = (out_dir / "assets" / "data" / "tech-state.json").read_bytes()
    assert len(gzip.compress(tech_state_bytes)) < 25 * 1024
    tech_state = json.loads(tech_state_bytes.decode("utf-8"))
    tech_core = json.loads((out_dir / tech_state["prototypes_url"].lstrip("/")).read_text(encoding="utf-8"))
    tech_details = json.loads((out_dir / tech_state["details_url"].lstrip("/")).read_text(encoding="utf-8"))
    assert tech_core["schema_version"] == 3
    assert tech_details["schema_version"] == 3
    assert "LR" in tech_core["layouts"] and "TB" in tech_core["layouts"]
    assert len(tech_core["layouts"]["LR"]["nodes"]) == len(tech_core["technologies"])
    atlas = tech_core["atlas"]
    assert len(atlas["pages"]) >= 1
    atlas_base_dir = out_dir / tech_core["atlas_base"].lstrip("/")
    for page_name in atlas["pages"]:
        assert (atlas_base_dir / page_name).is_file(), f"Missing tech atlas page: {page_name}"
    for obj in tech_core["technologies"].values():
        if obj.get("i"):
            icon_fp = icons_root / obj["i"]
            assert icon_fp.is_file(), f"Missing tech icon: {obj['i']}"
            assert obj["i"] in atlas["icons"], f"Missing tech atlas entry: {obj['i']}"
            with Image.open(icon_fp) as im:
                assert max(im.size) <= MAX_TECH_ICON_DIM, f"Tech DOM icon exceeds {MAX_TECH_ICON_DIM}px: {obj['i']} {im.size}"
    for section in ("recipes", "items"):
        for obj in tech_details[section].values():
            if obj.get("i"):
                assert (icons_root / obj["i"]).is_file(), f"Missing tech {section} icon: {obj['i']}"

    # Verify Map manifest & icon_paths zero 404s
    map_manifest = json.loads((out_dir / "assets" / "data" / "world" / "manifest.json").read_text(encoding="utf-8"))
    map_proto = json.loads((out_dir / map_manifest["prototypes_url"].lstrip("/")).read_text(encoding="utf-8"))
    for rel in map_proto.get("icon_paths", {}).values():
        assert (icons_root / rel).is_file(), f"Missing map DOM icon: {rel}"

    # Verify Factoriopedia save-state & prototypes zero 404s
    pedia_state_bytes = (out_dir / "assets" / "data" / "pedia-state.json").read_bytes()
    assert len(gzip.compress(pedia_state_bytes)) < 25 * 1024
    pedia_state = json.loads(pedia_state_bytes.decode("utf-8"))
    pedia_proto = json.loads((out_dir / pedia_state["prototypes_url"].lstrip("/")).read_text(encoding="utf-8"))
    assert len(pedia_proto["item_groups"]) == 15
    assert len(pedia_proto["items"]) >= 1400
    assert len(pedia_proto["recipes"]) >= 2900
    assert len(pedia_proto["machines"]) >= 270
    assert len(pedia_proto["resources"]) >= 30
    for grp in pedia_proto["item_groups"]:
        if grp.get("i"):
            assert (icons_root / grp["i"]).is_file(), f"Missing pedia group icon: {grp['i']}"
    for section in ("items", "recipes", "machines", "resources", "technologies", "modules", "beacons"):
        for obj in pedia_proto[section].values():
            if obj.get("i"):
                assert (icons_root / obj["i"]).is_file(), f"Missing pedia {section} icon: {obj['i']}"


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")
def test_shell_js_url_helpers_and_recipes_layout_esm(tmp_path: Path) -> None:
    runner = tmp_path / "test_shell.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {{ buildMapUrl, buildPediaUrl, buildRecipesUrl, buildTechUrl, formatSaveMeta }} from {json.dumps(SHELL_JS.as_uri())};
import * as FlowLayout from {json.dumps(RECIPES_LAYOUT_JS.as_uri())};

// Load vendored dagre onto globalThis like <script defer> does in browser
vm.runInThisContext(fs.readFileSync({json.dumps(str(DAGRE_JS))}, "utf8"));

const routes = {{ map: "/", recipes: "/recipes/", tech: "/tech/", pedia: "/pedia/" }};

assert.equal(buildMapUrl(routes, {{ recipe: "iron-plate" }}), "/?recipe=iron-plate");
assert.equal(buildMapUrl(routes, {{ item: "fluid:water" }}), "/?item=fluid%3Awater");
assert.equal(buildMapUrl(routes, {{ entity: "smelter-mk01" }}), "/?entity=smelter-mk01");
assert.equal(
  buildRecipesUrl(routes, {{ inputKey: "item:iron-ore", targetKey: "item:iron-plate", rate: 60 }}),
  "/recipes/#in=item%3Airon-ore&out=item%3Airon-plate&rate=60"
);
assert.equal(
  buildRecipesUrl(routes, {{ mode: "target", targetKey: "item:electronic-circuit", rate: 10 }}),
  "/recipes/#mode=target&out=item%3Aelectronic-circuit&rate=10"
);
assert.equal(
  buildRecipesUrl(routes, {{ mode: "target", targetKey: "item:electronic-circuit" }}),
  "/recipes/#mode=target&out=item%3Aelectronic-circuit"
);
assert.equal(
  buildRecipesUrl(routes, {{ mode: "target", targetKey: "item:electronic-circuit", rate: 15, techs: ["electronics"] }}),
  "/recipes/#mode=target&out=item%3Aelectronic-circuit&rate=15&techs=electronics"
);
assert.equal(
  buildTechUrl(routes, {{ tech: "automation", mode: "chain" }}),
  "/tech/#tech=automation&mode=chain&target=automation"
);
assert.equal(
  buildPediaUrl(routes, {{ type: "item", name: "iron-plate" }}),
  "/pedia/#type=item&name=iron-plate"
);
assert.equal(
  buildPediaUrl(routes, {{ name: "fluid:water" }}),
  "/pedia/#type=fluid&name=water"
);
assert.equal(
  buildPediaUrl(routes, {{ type: "recipe", name: "electronic-circuit" }}),
  "/pedia/#type=recipe&name=electronic-circuit"
);
assert.equal(
  buildPediaUrl(routes, {{ type: "machine", name: "assembling-machine-2" }}),
  "/pedia/#type=machine&name=assembling-machine-2"
);
assert.equal(
  buildPediaUrl(routes, {{ type: "item", name: "iron-plate", recipe: "iron-plate-2" }}),
  "/pedia/#type=item&name=iron-plate&recipe=iron-plate-2"
);
assert.equal(
  buildPediaUrl(routes, {{ type: "item", name: "iron-ore", resource: "iron-rock" }}),
  "/pedia/#type=item&name=iron-ore&resource=iron-rock"
);
assert.equal(
  buildPediaUrl(routes, {{ type: "item", name: "power-house", section: "machine" }}),
  "/pedia/#type=item&name=power-house&section=machine"
);
assert.equal(
  buildPediaUrl(routes, {{ q: "coal" }}),
  "/pedia/#q=coal"
);
assert.equal(
  buildPediaUrl(routes, {{ group: "logistics" }}),
  "/pedia/#group=logistics"
);
assert.equal(buildPediaUrl(routes, {{}}), "/pedia/");
assert.equal(
  formatSaveMeta({{ saveFilename: "MyFactory.zip", version: "2.1.25", playtimeHours: 47.63 }}),
  "MyFactory · v2.1.25 · 47.6h"
);

// Verify FlowLayout.computeLayout works cleanly as an ES module with globalThis.dagre
const layoutRes = FlowLayout.computeLayout({{
  nodes: [
    {{ id: "in", kind: "input", layer: 0 }},
    {{ id: "r1", kind: "recipe", layer: 1 }},
    {{ id: "out", kind: "output", layer: 2 }},
  ],
  edges: [
    {{ src: "in", dst: "r1", role: "primary", rate_per_sec: 10 }},
    {{ src: "r1", dst: "out", role: "output", rate_per_sec: 5 }},
  ],
}}, "TB");
assert.ok(layoutRes.pos.in && layoutRes.pos.r1 && layoutRes.pos.out);

// Verify FlowLayout.computeLayout + backward spine detection in Target-first mode (no input node)
const targetLayoutRes = FlowLayout.computeLayout({{
  nodes: [
    {{ id: "reagent:item:a", kind: "reagent", layer: 0 }},
    {{ id: "r1", kind: "recipe", layer: 1 }},
    {{ id: "out:item:b", kind: "output", layer: 2 }},
  ],
  edges: [
    {{ src: "reagent:item:a", dst: "r1", role: "reagent", rate_per_sec: 10 }},
    {{ src: "r1", dst: "out:item:b", role: "output", rate_per_sec: 5 }},
  ],
}}, "TB");
assert.ok(targetLayoutRes.pos["reagent:item:a"] && targetLayoutRes.pos.r1 && targetLayoutRes.pos["out:item:b"]);
assert.ok(targetLayoutRes.spineIds.has("r1"));
console.log("OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node test failed:\n{proc.stderr}\n{proc.stdout}"


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")
def test_recipes_swimlane_layout_and_routing_js(tmp_path: Path) -> None:
    runner = tmp_path / "test_swimlane_layout.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as FlowLayout from {json.dumps(RECIPES_LAYOUT_JS.as_uri())};

vm.runInThisContext(fs.readFileSync({json.dumps(str(DAGRE_JS))}, "utf8"));

function assertNoOverlap(pos, label) {{
  const entries = Object.entries(pos);
  for (let i = 0; i < entries.length; i++) {{
    const [idA, a] = entries[i];
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y), `${{label}}: non-finite coords for ${{idA}}`);
    for (let j = i + 1; j < entries.length; j++) {{
      const [idB, b] = entries[j];
      const overlaps =
        a.x < b.x + b.w &&
        a.x + a.w > b.x &&
        a.y < b.y + b.h &&
        a.y + a.h > b.y;
      assert.equal(overlaps, false, `${{label}}: overlap between ${{idA}} and ${{idB}}`);
    }}
  }}
}}

const cx = (b) => b.x + b.w / 2;
const cy = (b) => b.y + b.h / 2;

// 1. Niobium-style 6-step linear Input-first chain with paired reagents & aligned byproducts
const niobiumSol = {{
  nodes: [
    {{ id: "in:ore", kind: "input", layer: 0 }},
    {{ id: "r1", kind: "recipe", layer: 1 }},
    {{ id: "r2", kind: "recipe", layer: 2 }},
    {{ id: "r3", kind: "recipe", layer: 3 }},
    {{ id: "r4", kind: "recipe", layer: 4 }},
    {{ id: "r5", kind: "recipe", layer: 5 }},
    {{ id: "r6", kind: "recipe", layer: 6 }},
    {{ id: "out:plate", kind: "output", layer: 7 }},
    {{ id: "reagent:solvent", kind: "reagent", layer: 0 }},
    {{ id: "reagent:hcl", kind: "reagent", layer: 0 }},
    {{ id: "reagent:nitrogen", kind: "reagent", layer: 0 }},
    {{ id: "reagent:salt", kind: "reagent", layer: 0 }},
    {{ id: "byproduct:stone", kind: "byproduct", layer: 7, can_void: true, void_hint: {{ machine_localized: "Burner" }} }},
    {{ id: "byproduct:gravel", kind: "byproduct", layer: 7, can_void: true, void_hint: {{ machine_localized: "Burner" }} }},
    {{ id: "byproduct:sand", kind: "byproduct", layer: 7, can_void: true, void_hint: {{ machine_localized: "Burner" }} }},
  ],
  edges: [
    {{ src: "in:ore", dst: "r1", role: "primary", rate_per_sec: 15 }},
    {{ src: "r1", dst: "r2", role: "primary", rate_per_sec: 7.5 }},
    {{ src: "r2", dst: "r3", role: "primary", rate_per_sec: 15 }},
    {{ src: "r3", dst: "r4", role: "primary", rate_per_sec: 10 }},
    {{ src: "r4", dst: "r5", role: "primary", rate_per_sec: 100 }},
    {{ src: "r5", dst: "r6", role: "primary", rate_per_sec: 20 }},
    {{ src: "r6", dst: "out:plate", role: "output", rate_per_sec: 13.33 }},
    {{ src: "reagent:solvent", dst: "r4", role: "reagent", rate_per_sec: 50 }},
    {{ src: "reagent:hcl", dst: "r4", role: "reagent", rate_per_sec: 100 }},
    {{ src: "reagent:nitrogen", dst: "r5", role: "reagent", rate_per_sec: 500 }},
    {{ src: "reagent:salt", dst: "r6", role: "reagent", rate_per_sec: 66.67 }},
    {{ src: "r1", dst: "byproduct:stone", role: "byproduct_export", rate_per_sec: 3 }},
    {{ src: "r2", dst: "byproduct:gravel", role: "byproduct_export", rate_per_sec: 3 }},
    {{ src: "r3", dst: "byproduct:sand", role: "byproduct_export", rate_per_sec: 2 }},
  ],
}};

// Verify LR orientation (matches reference screenshot)
const lr = FlowLayout.computeLayout(niobiumSol, "LR");
assertNoOverlap(lr.pos, "niobium-LR");
const spineY = cy(lr.pos.r1);
for (const rid of ["r1", "r2", "r3", "r4", "r5", "r6"]) {{
  assert.ok(Math.abs(cy(lr.pos[rid]) - spineY) <= 1, `LR spine ${{rid}} should share centerline`);
}}
assert.ok(Math.abs(cy(lr.pos["in:ore"]) - spineY) <= 1, "LR input centered on spine");
assert.ok(Math.abs(cy(lr.pos["out:plate"]) - spineY) <= 1, "LR output centered on spine");
assert.ok(lr.pos["in:ore"].x + lr.pos["in:ore"].w < lr.pos.r1.x, "LR input left of r1");
assert.ok(lr.pos["out:plate"].x > lr.pos.r6.x + lr.pos.r6.w, "LR output right of r6");

// Extra inputs strictly above spine; paired reagents lifted higher & symmetrically centered over r4
for (const id of ["reagent:solvent", "reagent:hcl", "reagent:nitrogen", "reagent:salt"]) {{
  assert.ok(lr.pos[id].y + lr.pos[id].h < lr.pos.r1.y, `LR ${{id}} must sit above spine`);
}}
assert.ok(lr.pos["reagent:solvent"].y < lr.pos["reagent:nitrogen"].y, "LR paired reagents lifted for curve clearance");
const pairMidX = (cx(lr.pos["reagent:solvent"]) + cx(lr.pos["reagent:hcl"])) / 2;
assert.ok(Math.abs(pairMidX - cx(lr.pos.r4)) <= 2, "LR paired reagents centered over r4");
assert.ok(Math.abs(cx(lr.pos["reagent:nitrogen"]) - cx(lr.pos.r5)) <= 2, "LR nitrogen aligned over r5");
assert.ok(Math.abs(cx(lr.pos["reagent:salt"]) - cx(lr.pos.r6)) <= 2, "LR salt aligned over r6");

// Byproducts strictly below spine, directly aligned under their producers
for (const [bp, rec] of [["byproduct:stone", "r1"], ["byproduct:gravel", "r2"], ["byproduct:sand", "r3"]]) {{
  assert.ok(lr.pos[bp].y > lr.pos[rec].y + lr.pos[rec].h, `LR ${{bp}} must sit below spine`);
  assert.ok(Math.abs(cx(lr.pos[bp]) - cx(lr.pos[rec])) <= 2, `LR ${{bp}} aligned under ${{rec}}`);
}}
assert.deepEqual(FlowLayout.pickSides(lr.pos["reagent:solvent"], lr.pos.r4, "reagent", "LR"), {{ srcSide: "bottom", dstSide: "top" }});
assert.deepEqual(FlowLayout.pickSides(lr.pos.r1, lr.pos["byproduct:stone"], "byproduct_export", "LR"), {{ srcSide: "bottom", dstSide: "top" }});

// Verify TB orientation (exact 90-degree transpose: Input Top, Output Bottom, Extra Inputs Left, Byproducts Right)
const tb = FlowLayout.computeLayout(niobiumSol, "TB");
assertNoOverlap(tb.pos, "niobium-TB");
const spineX = cx(tb.pos.r1);
for (const rid of ["r1", "r2", "r3", "r4", "r5", "r6"]) {{
  assert.ok(Math.abs(cx(tb.pos[rid]) - spineX) <= 1, `TB spine ${{rid}} should share centerline`);
}}
assert.ok(Math.abs(cx(tb.pos["in:ore"]) - spineX) <= 1, "TB input centered on spine");
assert.ok(Math.abs(cx(tb.pos["out:plate"]) - spineX) <= 1, "TB output centered on spine");
assert.ok(tb.pos["in:ore"].y + tb.pos["in:ore"].h < tb.pos.r1.y, "TB input above r1");
assert.ok(tb.pos["out:plate"].y > tb.pos.r6.y + tb.pos.r6.h, "TB output below r6");
for (const id of ["reagent:solvent", "reagent:hcl", "reagent:nitrogen", "reagent:salt"]) {{
  assert.ok(tb.pos[id].x + tb.pos[id].w < tb.pos.r1.x, `TB ${{id}} must sit left of spine`);
}}
for (const [bp, rec] of [["byproduct:stone", "r1"], ["byproduct:gravel", "r2"], ["byproduct:sand", "r3"]]) {{
  assert.ok(tb.pos[bp].x > tb.pos[rec].x + tb.pos[rec].w, `TB ${{bp}} must sit right of spine`);
  assert.ok(Math.abs(cy(tb.pos[bp]) - cy(tb.pos[rec])) <= 2, `TB ${{bp}} aligned beside ${{rec}}`);
}}
assert.deepEqual(FlowLayout.pickSides(tb.pos["reagent:solvent"], tb.pos.r4, "reagent", "TB"), {{ srcSide: "right", dstSide: "left" }});
assert.deepEqual(FlowLayout.pickSides(tb.pos.r1, tb.pos["byproduct:stone"], "byproduct_export", "TB"), {{ srcSide: "right", dstSide: "left" }});

// 2. Target-first mode: promote first-stage imports to Primary Input side; keep mid-chain imports on Extra Inputs rail
const targetSol = {{
  nodes: [
    {{ id: "reagent:copper-ore", kind: "reagent", layer: 0 }},
    {{ id: "reagent:iron-plate", kind: "reagent", layer: 0 }},
    {{ id: "reagent:shared-water", kind: "reagent", layer: 0 }},
    {{ id: "r1", kind: "recipe", layer: 1 }},
    {{ id: "r2", kind: "recipe", layer: 2 }},
    {{ id: "extract:mid", kind: "extracted", layer: 3 }},
    {{ id: "out:circuit", kind: "output", layer: 3 }},
  ],
  edges: [
    {{ src: "reagent:copper-ore", dst: "r1", role: "reagent", rate_per_sec: 30 }},
    {{ src: "reagent:shared-water", dst: "r1", role: "reagent", rate_per_sec: 50 }},
    {{ src: "reagent:shared-water", dst: "r2", role: "reagent", rate_per_sec: 50 }},
    {{ src: "r1", dst: "r2", role: "primary", rate_per_sec: 30 }},
    {{ src: "r1", dst: "extract:mid", role: "extracted_export", rate_per_sec: 5 }},
    {{ src: "reagent:iron-plate", dst: "r2", role: "reagent", rate_per_sec: 10 }},
    {{ src: "r2", dst: "out:circuit", role: "output", rate_per_sec: 10 }},
  ],
}};

for (const dir of ["TB", "LR"]) {{
  const res = FlowLayout.computeLayout(targetSol, dir);
  assertNoOverlap(res.pos, `target-${{dir}}`);
  if (dir === "TB") {{
    // copper-ore promoted to Top primary input side; iron-plate & shared-water on Left extra inputs rail; extracted on Right
    assert.ok(res.pos["reagent:copper-ore"].y + res.pos["reagent:copper-ore"].h < res.pos.r1.y, "TB first-stage import promoted to Top");
    assert.ok(res.pos["reagent:iron-plate"].x + res.pos["reagent:iron-plate"].w < res.pos.r2.x, "TB mid-chain import on Left rail");
    assert.ok(res.pos["reagent:shared-water"].x + res.pos["reagent:shared-water"].w < res.pos.r1.x, "TB multi-stage reagent on Left rail");
    assert.ok(res.pos["extract:mid"].x > res.pos.r1.x + res.pos.r1.w, "TB extracted export on Right rail");
    assert.deepEqual(FlowLayout.pickSides(res.pos["reagent:copper-ore"], res.pos.r1, "reagent", "TB"), {{ srcSide: "bottom", dstSide: "top" }});
    assert.deepEqual(FlowLayout.pickSides(res.pos["reagent:iron-plate"], res.pos.r2, "reagent", "TB"), {{ srcSide: "right", dstSide: "left" }});
  }} else {{
    assert.ok(res.pos["reagent:copper-ore"].x + res.pos["reagent:copper-ore"].w < res.pos.r1.x, "LR first-stage import promoted to Left");
    assert.ok(res.pos["reagent:iron-plate"].y + res.pos["reagent:iron-plate"].h < res.pos.r2.y, "LR mid-chain import on Top rail");
    assert.ok(res.pos["reagent:shared-water"].y + res.pos["reagent:shared-water"].h < res.pos.r1.y, "LR multi-stage reagent on Top rail");
    assert.ok(res.pos["extract:mid"].y > res.pos.r1.y + res.pos.r1.h, "LR extracted export on Bottom rail");
    assert.deepEqual(FlowLayout.pickSides(res.pos["reagent:copper-ore"], res.pos.r1, "reagent", "LR"), {{ srcSide: "right", dstSide: "left" }});
    assert.deepEqual(FlowLayout.pickSides(res.pos["reagent:iron-plate"], res.pos.r2, "reagent", "LR"), {{ srcSide: "bottom", dstSide: "top" }});
  }}
}}

// 3. Boiler power chain + boiler-only water (adjacent to boiler) + boiler ash byproduct (Tier 2)
const boilerSol = {{
  nodes: [
    {{ id: "in:raw", kind: "input", layer: 0 }},
    {{ id: "r1", kind: "recipe", layer: 1 }},
    {{ id: "r2", kind: "recipe", layer: 2 }},
    {{ id: "out:target", kind: "output", layer: 3 }},
    {{ id: "reagent:water", kind: "reagent", layer: 0 }},
    {{ id: "recipe:boiler", kind: "power", synthetic_kind: "burn_boiler", layer: 2 }},
    {{ id: "recipe:gen", kind: "power", synthetic_kind: "burn_generator", layer: 3 }},
    {{ id: "byproduct:ash", kind: "byproduct", layer: 3 }},
  ],
  edges: [
    {{ src: "in:raw", dst: "r1", role: "primary", rate_per_sec: 60 }},
    {{ src: "r1", dst: "r2", role: "primary", rate_per_sec: 30 }},
    {{ src: "r2", dst: "out:target", role: "output", rate_per_sec: 10 }},
    {{ src: "r1", dst: "recipe:boiler", role: "power", rate_per_sec: 9 }},
    {{ src: "reagent:water", dst: "recipe:boiler", role: "reagent", rate_per_sec: 54 }},
    {{ src: "recipe:boiler", dst: "recipe:gen", role: "power", rate_per_sec: 54 }},
    {{ src: "recipe:boiler", dst: "byproduct:ash", role: "byproduct_export", rate_per_sec: 9 }},
  ],
}};

for (const dir of ["TB", "LR"]) {{
  const res = FlowLayout.computeLayout(boilerSol, dir);
  assertNoOverlap(res.pos, `boiler-${{dir}}`);
  if (dir === "TB") {{
    // Boiler, generator, boiler-only water, and boiler ash all sit on the Right disposal side
    assert.ok(res.pos["recipe:boiler"].x > res.pos.r1.x + res.pos.r1.w, "TB boiler on Right rail");
    assert.ok(res.pos["reagent:water"].x > res.pos.r1.x + res.pos.r1.w, "TB boiler-only water placed on Right next to boiler");
    assert.ok(res.pos["recipe:gen"].x > res.pos["recipe:boiler"].x + res.pos["recipe:boiler"].w, "TB generator stepped right to Tier 2");
    assert.ok(res.pos["byproduct:ash"].x > res.pos["recipe:boiler"].x + res.pos["recipe:boiler"].w, "TB boiler ash stepped right to Tier 2");
    const ws = FlowLayout.pickSides(res.pos["reagent:water"], res.pos["recipe:boiler"], "reagent", "TB");
    assert.ok(ws.srcSide === "bottom" || ws.srcSide === "top", `TB boiler-adjacent water should connect vertically, got ${{ws.srcSide}}->${{ws.dstSide}}`);
    const waterGapTB = Math.max(
      res.pos["recipe:boiler"].y - (res.pos["reagent:water"].y + res.pos["reagent:water"].h),
      res.pos["reagent:water"].y - (res.pos["recipe:boiler"].y + res.pos["recipe:boiler"].h)
    );
    assert.ok(waterGapTB >= 64, `TB water->boiler gap should clear edge pill, got ${{waterGapTB}}`);
  }} else {{
    assert.ok(res.pos["recipe:boiler"].y > res.pos.r1.y + res.pos.r1.h, "LR boiler on Bottom rail");
    assert.ok(res.pos["reagent:water"].y > res.pos.r1.y + res.pos.r1.h, "LR boiler-only water placed on Bottom next to boiler");
    assert.ok(res.pos["recipe:gen"].y > res.pos["recipe:boiler"].y + res.pos["recipe:boiler"].h, "LR generator stepped down to Tier 2");
    assert.ok(res.pos["byproduct:ash"].y > res.pos["recipe:boiler"].y + res.pos["recipe:boiler"].h, "LR boiler ash stepped down to Tier 2");
    const ws = FlowLayout.pickSides(res.pos["reagent:water"], res.pos["recipe:boiler"], "reagent", "LR");
    assert.ok(ws.srcSide === "right" || ws.srcSide === "left", `LR boiler-adjacent water should connect horizontally, got ${{ws.srcSide}}->${{ws.dstSide}}`);
    const waterGapLR = Math.max(
      res.pos["recipe:boiler"].x - (res.pos["reagent:water"].x + res.pos["reagent:water"].w),
      res.pos["reagent:water"].x - (res.pos["recipe:boiler"].x + res.pos["recipe:boiler"].w)
    );
    assert.ok(waterGapLR >= 96, `LR water->boiler gap should clear edge pill, got ${{waterGapLR}}`);
  }}
}}

// 4. Multi-input Target-first (4 promoted inputs on 1 recipe): all route cleanly through main face without shooting through siblings
const multiInSol = {{
  nodes: [
    {{ id: "reagent:a", kind: "reagent", layer: 0 }},
    {{ id: "reagent:b", kind: "reagent", layer: 0 }},
    {{ id: "reagent:c", kind: "reagent", layer: 0 }},
    {{ id: "reagent:d", kind: "reagent", layer: 0 }},
    {{ id: "r1", kind: "recipe", layer: 1 }},
    {{ id: "out:z", kind: "output", layer: 2 }},
  ],
  edges: [
    {{ src: "reagent:a", dst: "r1", role: "reagent", rate_per_sec: 10 }},
    {{ src: "reagent:b", dst: "r1", role: "reagent", rate_per_sec: 10 }},
    {{ src: "reagent:c", dst: "r1", role: "reagent", rate_per_sec: 10 }},
    {{ src: "reagent:d", dst: "r1", role: "reagent", rate_per_sec: 10 }},
    {{ src: "r1", dst: "out:z", role: "output", rate_per_sec: 5 }},
  ],
}};
for (const dir of ["TB", "LR"]) {{
  const res = FlowLayout.computeLayout(multiInSol, dir);
  assertNoOverlap(res.pos, `multi-in-${{dir}}`);
  for (const rid of ["reagent:a", "reagent:b", "reagent:c", "reagent:d"]) {{
    const side = FlowLayout.pickSides(res.pos[rid], res.pos.r1, "reagent", dir);
    if (dir === "TB") assert.deepEqual(side, {{ srcSide: "bottom", dstSide: "top" }});
    else assert.deepEqual(side, {{ srcSide: "right", dstSide: "left" }});
  }}
}}

console.log("SWIMLANE_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Swimlane layout test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "SWIMLANE_OK" in proc.stdout


def test_recipes_surface_wires_blueprint_assets_and_partial_build(tmp_path: Path) -> None:
    store, factorio_dir = _make_synthetic_store(tmp_path)
    out_dir = tmp_path / "public"
    summary = build_unified_site(store, out_dir, surfaces=("recipes",), factorio_dir=factorio_dir)
    assert summary.surfaces == ("recipes",)

    rec_html = (out_dir / "recipes" / "index.html").read_text(encoding="utf-8")
    cfg = _extract_app_config(rec_html)
    assert cfg["surface"] == "recipes"
    assert cfg["blueprintCompilerUrl"].startswith("/assets/immutable/recipes/blueprint-compiler.")
    assert cfg["blueprintCompilerUrl"].endswith(".js")
    assert (out_dir / cfg["blueprintCompilerUrl"].lstrip("/")).is_file()

    rec_imm = out_dir / "assets" / "immutable" / "recipes"
    assert any(p.name.startswith("blueprint-renderer.") and p.name.endswith(".js") for p in rec_imm.iterdir())
    assert 'id="blueprint-toggle-btn"' in rec_html
    assert 'id="blueprint-card"' in rec_html
    assert "bpAtlasUrl" in cfg and "bpAtlasBase" in cfg


def test_unified_build_subpath_base_url_zero_stray_root_slashes(tmp_path: Path) -> None:
    assert normalize_base_url(None) == "/"
    assert normalize_base_url("") == "/"
    assert normalize_base_url("/") == "/"
    assert normalize_base_url("my-factory") == "/my-factory/"
    assert normalize_base_url("/my-factory") == "/my-factory/"
    assert normalize_base_url("/my-factory/") == "/my-factory/"
    assert normalize_base_url("/org/my-factory") == "/org/my-factory/"
    assert join_url("/my-factory/", "/assets/data/world/") == "/my-factory/assets/data/world/"
    assert join_url("/", "/assets/data/world/") == "/assets/data/world/"

    store, factorio_dir = _make_synthetic_store(tmp_path)
    out_dir = tmp_path / "public_sub"
    base = "/my-factory/"
    summary = build_unified_site(store, out_dir, factorio_dir=factorio_dir, base_url=base)
    assert summary.surfaces == ("map", "recipes", "tech", "pedia")

    def strip_base(url: str) -> str:
        assert url.startswith(base), f"Expected URL to start with {base!r}, got {url!r}"
        return url[len(base) :]

    # Verify all 4 HTML entrypoints have zero stray root `/assets/`, `href="/"`, or `href="/tech/"` links
    html_files = {
        "map": out_dir / "index.html",
        "recipes": out_dir / "recipes" / "index.html",
        "tech": out_dir / "tech" / "index.html",
        "pedia": out_dir / "pedia" / "index.html",
    }
    expected_routes = build_routes_config(base)
    assert expected_routes == {
        "map": "/my-factory/",
        "recipes": "/my-factory/recipes/",
        "tech": "/my-factory/tech/",
        "pedia": "/my-factory/pedia/",
    }

    for surface, html_fp in html_files.items():
        html = html_fp.read_text(encoding="utf-8")
        assert "__HOME_URL__" not in html and "__TECH_URL__" not in html
        assert '"/assets/' not in html, f"Found unprefixed /assets/ in {surface}"
        assert 'href="/"' not in html, f"Found unprefixed href='/' in {surface}"
        assert 'href="/tech/"' not in html, f"Found unprefixed href='/tech/' in {surface}"
        assert 'href="/recipes/"' not in html, f"Found unprefixed href='/recipes/' in {surface}"
        assert 'href="/pedia/"' not in html, f"Found unprefixed href='/pedia/' in {surface}"
        assert f'class="brand-link" href="{base}"' in html, surface

        cfg = _extract_app_config(html)
        assert cfg["routes"] == expected_routes
        assert cfg["siteNav"] == build_site_nav(surface, base_url=base)
        for key in (
            "manifestUrl",
            "workerUrl",
            "saveStateUrl",
            "solverCoreUrl",
            "blueprintCompilerUrl",
            "bpAtlasUrl",
            "bpAtlasBase",
            "highsJsUrl",
            "highsWasmUrl",
            "prototypesUrl",
            "detailsUrl",
            "atlasBase",
            "layoutWorkerUrl",
            "dagreJsUrl",
        ):
            val = cfg.get(key)
            if val is not None:
                rel = strip_base(val)
                if not rel.endswith("/"):
                    assert (out_dir / rel).is_file(), f"Missing file for {surface}.{key}={val}"

    # Verify every ES module import across all 4 surfaces uses `/my-factory/assets/immutable/...`
    for surface in ("map", "recipes", "tech", "pedia"):
        s_imm = out_dir / "assets" / "immutable" / surface
        for jf in s_imm.glob("*.js"):
            if jf.name.startswith(("highs.", "solver-", "layout-worker.")):
                continue
            content = jf.read_text(encoding="utf-8")
            for imp in re.findall(r'from\s+["\']([^"\']+)["\']', content):
                if imp.startswith("./"):
                    assert (s_imm / imp[2:]).is_file(), f"Broken local import {imp} in {jf}"
                elif imp.startswith("/"):
                    rel = strip_base(imp)
                    assert (out_dir / rel).is_file(), f"Broken subpath import {imp} in {jf}"

    # Verify map manifest.json (including overview_url & search_url!) and all *-state.json + prototypes
    manifest = json.loads((out_dir / "assets" / "data" / "world" / "manifest.json").read_text(encoding="utf-8"))
    for k in ("atlas_url", "atlas_base", "prototypes_url", "icons_base", "world_base"):
        strip_base(manifest[k])
    assert (out_dir / strip_base(manifest["atlas_url"])).is_file()
    assert (out_dir / strip_base(manifest["prototypes_url"])).is_file()
    for surf in manifest["surfaces"]:
        assert (out_dir / strip_base(surf["overview_url"])).is_file()
        assert (out_dir / strip_base(surf["search_url"])).is_file()

    for state_name in ("recipes-state.json", "tech-state.json", "pedia-state.json"):
        st = json.loads((out_dir / "assets" / "data" / state_name).read_text(encoding="utf-8"))
        proto_fp = out_dir / strip_base(st["prototypes_url"])
        assert proto_fp.is_file()
        proto = json.loads(proto_fp.read_text(encoding="utf-8"))
        strip_base(proto["icons_base"])
        if proto.get("atlas_base"):
            strip_base(proto["atlas_base"])
        if st.get("details_url"):
            assert (out_dir / strip_base(st["details_url"])).is_file()

    # Verify rebuilding with root `/` from the SAME cached store still yields clean root URLs
    out_root = tmp_path / "public_root"
    build_unified_site(store, out_root, factorio_dir=factorio_dir, base_url="/", compile_map=False)
    manifest_root = json.loads((out_root / "assets" / "data" / "world" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest_root["world_base"] == "/assets/data/world/"
    assert manifest_root["surfaces"][0]["overview_url"] == "/assets/data/world/s1/overview.webp"
    assert manifest_root["surfaces"][0]["search_url"] == "/assets/data/world/s1/search.json"


def test_unified_site_migration_badge_only_on_notable_changes(tmp_path: Path) -> None:
    store, factorio_dir = _make_synthetic_store(tmp_path)

    # 1. Clean build: `migration` must be completely absent from app_config on all 4 surfaces
    out_clean = tmp_path / "public_clean"
    build_unified_site(store, out_clean, factorio_dir=factorio_dir, compile_map=True)
    for rel in ("index.html", "recipes/index.html", "tech/index.html", "pedia/index.html"):
        cfg = _extract_app_config((out_clean / rel).read_text(encoding="utf-8"))
        assert "migration" not in cfg, f"Expected clean build to omit migration from {rel}"

    # 2. Migrated build with notable changes: `migration` payload appears on all 4 surfaces
    import sqlite3

    mig_report = {
        "source_version": "2.0.69",
        "target_version": "2.1.28",
        "compat": "auto",
        "has_notable_changes": True,
        "severity": "info",
        "upgraded": [{"name": "Krastorio2", "from": "2.0.19", "to": "2.1.4"}],
        "added_deps": [{"name": "stack-inserters", "version": "1.1.0", "required_by": "sei-stack-inserters-2"}],
        "substituted": [
            {
                "from": "se-stack-inserters",
                "from_version": "1.0.1",
                "to": "sei-stack-inserters-2",
                "to_version": "1.1.0",
                "source": "builtin",
            }
        ],
        "skipped_qol": [{"name": "MaxRateCalculator", "version": "200.0.53", "reason": "no Factorio 2.1 version installed (QoL)"}],
        "dropped_missing": [],
        "auto_disabled": [{"name": "even-distribution", "version": "2.1.0", "reason": "runtime crash", "stage": "runtime", "is_qol": True}],
        "disabled_by_user": [],
        "warnings": [],
    }
    conn = sqlite3.connect(store.db_path)
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
        ("migration_report_json", json.dumps(mig_report)),
    )
    conn.commit()
    conn.close()

    out_mig = tmp_path / "public_mig"
    build_unified_site(store, out_mig, factorio_dir=factorio_dir, compile_map=False)
    for rel in ("index.html", "recipes/index.html", "tech/index.html", "pedia/index.html"):
        cfg = _extract_app_config((out_mig / rel).read_text(encoding="utf-8"))
        assert "migration" in cfg, f"Expected migration payload in {rel}"
        assert cfg["migration"]["sourceVersion"] == "2.0.69"
        assert cfg["migration"]["targetVersion"] == "2.1.28"
        assert cfg["migration"]["severity"] == "info"
        assert len(cfg["migration"]["substituted"]) == 1
        assert len(cfg["migration"]["autoDisabled"]) == 1

    # 3. Verify shell.js initMigrationBadge DOM creation + sessionStorage dismissal in Node
    if shutil.which("node") is not None:
        runner = tmp_path / "test_migration_badge.mjs"
        runner.write_text(
            f"""
import assert from "node:assert/strict";

class FakeEl {{
  constructor(tag) {{
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.className = "";
    this.textContent = "";
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.classList = {{
      _set: new Set(),
      toggle(c) {{ if (this._set.has(c)) {{ this._set.delete(c); return false; }} this._set.add(c); return true; }},
      remove(c) {{ this._set.delete(c); }},
      contains(c) {{ return this._set.has(c); }},
    }};
  }}
  setAttribute(k, v) {{ this.attrs.set(k, String(v)); }}
  getAttribute(k) {{ return this.attrs.get(k); }}
  append(...nodes) {{
    for (const n of nodes) {{
      n.parentNode = this;
      this.children.push(n);
    }}
  }}
  after(...nodes) {{
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    for (let i = 0; i < nodes.length; i++) {{
      nodes[i].parentNode = this.parentNode;
      this.parentNode.children.splice(idx + 1 + i, 0, nodes[i]);
    }}
  }}
  remove() {{
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }}
  addEventListener(ev, fn) {{ this.listeners.set(ev, fn); }}
  matches() {{ return false; }}
  contains() {{ return false; }}
}}

const topbarLeft = new FakeEl("div");
const saveMeta = new FakeEl("span");
saveMeta.id = "save-meta";
topbarLeft.append(saveMeta);

const store = new Map();
globalThis.sessionStorage = {{
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
}};
globalThis.document = {{
  createElement: (tag) => new FakeEl(tag),
  querySelector: (sel) => (sel === ".topbar-left" ? topbarLeft : null),
  getElementById: (id) => (id === "save-meta" ? saveMeta : null),
  addEventListener: () => {{}},
}};

const {{ initMigrationBadge }} = await import({json.dumps(SHELL_JS.as_uri())});
const mig = {{
  key: "save.zip:abc123",
  sourceVersion: "2.0.69",
  targetVersion: "2.1.28",
  compat: "auto",
  severity: "info",
  upgradedCount: 2,
  addedDeps: [{{ name: "stack-inserters" }}],
  substituted: [{{ from: "se-stack-inserters", from_version: "1.0.1", to: "sei-stack-inserters-2", to_version: "1.1.0" }}],
  skippedQol: [{{ name: "MaxRateCalculator", version: "200.0.53" }}],
  autoDisabled: [{{ name: "even-distribution", version: "2.1.0", is_qol: true }}],
  droppedMissing: [],
  disabledByUser: [],
  warnings: [],
}};

initMigrationBadge(mig);
assert.equal(topbarLeft.children.length, 3); // save-meta + badge + panel
const badge = topbarLeft.children[1];
const panel = topbarLeft.children[2];
assert.equal(badge.id, "migration-badge");
assert.equal(badge.className, "migration-badge is-info");
assert.equal(panel.id, "fe-migration-panel");

// Dismiss via footer button
const footer = panel.children[panel.children.length - 1];
const dismissBtn = footer.children[0];
assert.equal(dismissBtn.textContent, "Dismiss badge");
dismissBtn.listeners.get("click")();
assert.equal(topbarLeft.children.length, 1); // only save-meta remains
assert.equal(store.get("fe-migration-dismissed:save.zip:abc123"), "1");

// Re-initializing respects sessionStorage dismissal
initMigrationBadge(mig);
assert.equal(topbarLeft.children.length, 1);
console.log("MIGRATION_BADGE_JS_OK");
""",
            encoding="utf-8",
        )
        proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
        assert proc.returncode == 0, f"Migration badge JS test failed:\n{proc.stderr}\n{proc.stdout}"
        assert "MIGRATION_BADGE_JS_OK" in proc.stdout
