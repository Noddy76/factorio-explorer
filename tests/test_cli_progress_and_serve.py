"""Unit tests for subcommand CLI, JsonProgressReporter, extracted Rich TUI, and serve.py."""

from __future__ import annotations

import io
import json
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from PIL import Image
from rich.cells import cell_len
from rich.console import Console

from factorio_explorer import cli
from factorio_explorer.extract.db_builder import DB_SCHEMA_VERSION, build_sqlite_db
from factorio_explorer.extract.save_header import ModSpec, ResolvedMod, SaveHeader
from factorio_explorer.extract.store import EXPORTER_SCHEMA_VERSION, Store, write_store_meta
from factorio_explorer.map.sprite_baker import bake_atlases
from factorio_explorer.progress import PROTOCOL_VERSION, JsonProgressReporter
from factorio_explorer.serve import create_preview_server, guess_content_type
from factorio_explorer.site.icons import publish_shared_icons
from factorio_explorer.tui import (
    _SYNC_END,
    _SYNC_START,
    DashboardReporter,
    InlineDiffLive,
    build_inline_frame_diff,
    strip_ansi,
)


def _make_png(path: Path, rgba: tuple[int, int, int, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (32, 32), rgba).save(path, format="PNG")


def _make_cli_fixture(tmp_path: Path) -> tuple[Path, Path, Store]:
    factorio_dir = tmp_path / "factorio"
    bin_fp = factorio_dir / "bin" / "x64" / "factorio"
    bin_fp.parent.mkdir(parents=True)
    bin_fp.write_bytes(b"#!/bin/sh\n")
    (factorio_dir / "data" / "base" / "graphics").mkdir(parents=True)
    (factorio_dir / "data" / "base" / "info.json").write_text(
        json.dumps({"name": "base", "version": "2.1.28"}), encoding="utf-8"
    )
    (factorio_dir / "mods").mkdir(parents=True)
    (factorio_dir / "saves").mkdir(parents=True)
    (factorio_dir / "config-path.cfg").write_text(
        "use-system-read-write-data-directories=false\n", encoding="utf-8"
    )

    save_fp = factorio_dir / "saves" / "DemoFactory.zip"
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    cache_root = tmp_path / "cache"
    store = Store.for_save(cache_root, save_fp)
    store.world_dir.mkdir(parents=True)
    store.locale_dir.mkdir(parents=True)
    store.icons_dir.mkdir(parents=True)

    _make_png(store.icons_dir / "item" / "iron-ore.png", (100, 140, 190, 255))
    _make_png(store.icons_dir / "item" / "iron-plate.png", (190, 200, 210, 255))
    _make_png(store.icons_dir / "technology" / "automation.png", (245, 180, 40, 255))

    data_raw = {
        "tile": {"grass-1": {"map_color": [50, 90, 40]}},
        "item-group": {"intermediate-products": {"order": "a"}},
        "item-subgroup": {"raw-material": {"group": "intermediate-products", "order": "a"}},
        "item": {
            "iron-ore": {"stack_size": 50, "subgroup": "raw-material", "order": "a"},
            "iron-plate": {"stack_size": 100, "subgroup": "raw-material", "order": "b"},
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
                "unit": {"count": 10, "time": 10, "ingredients": [["iron-plate", 1]]},
                "effects": [{"type": "unlock-recipe", "recipe": "iron-plate"}],
            }
        },
        "resource": {
            "iron-ore": {"category": "basic-solid", "minable": {"mining_time": 1, "result": "iron-ore", "count": 1}}
        },
    }
    store.data_raw_path.write_text(json.dumps(data_raw), encoding="utf-8")

    save_state = {
        "game_tick": 72000,
        "active_mods": {"base": "2.1.28"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["alice"],
                "current_research": "automation",
                "research_progress": 0.4,
                "research_queue": [{"name": "automation", "level": 1}],
                "technologies": {
                    "automation": {
                        "researched": False,
                        "level": 1,
                        "enabled": True,
                        "saved_progress": 0.4,
                        "research_unit_count": 10,
                        "research_unit_energy": 600,
                        "research_unit_ingredients": [{"name": "iron-plate", "amount": 1, "type": "item"}],
                        "has_trigger": False,
                        "prerequisites": [],
                    }
                },
                "recipes": {"iron-plate": {"enabled": True, "hidden": False, "productivity_bonus": 0.0}},
            }
        },
    }
    store.save_state_path.write_text(json.dumps(save_state), encoding="utf-8")

    world_meta = {
        "schema_version": 1,
        "game_tick": 72000,
        "ticks_played": 72000,
        "seed": 1,
        "game_version": "2.1.28",
        "active_mods": {"base": "2.1.28"},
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
                "entity_count": 0,
                "tile_chunk_count": 1,
                "wire_count": 0,
            }
        ],
    }
    store.world_meta_path.write_text(json.dumps(world_meta), encoding="utf-8")
    (store.world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    (store.world_dir / "s1_entities.jsonl").write_text("", encoding="utf-8")
    (store.world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    base_mod = ModSpec(name="base", version=(2, 1, 28), crc=1)
    header = SaveHeader(
        save_path=save_fp,
        source_member="level.dat0",
        map_version=(2, 1, 28, 0),
        loaded_from=(2, 1, 28, 0),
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
            "factorio_dir": str(factorio_dir.resolve()),
            "mods_dir": str((factorio_dir / "mods").resolve()),
            "area": "entities",
            "pad_chunks": 2,
            "include_trees": True,
            "force_name": "player",
        },
    )
    return factorio_dir, save_fp, store


def test_json_progress_reporter_ndjson_protocol() -> None:
    buf = io.StringIO()
    rep = JsonProgressReporter(buf)
    rep.step_start("extract", "Extract save data", detail="Save.zip")
    rep.step_start("extract.sqlite", "Build SQLite", parent_id="extract")
    rep.step_update("extract.sqlite", detail="10/20", completed=10, total=20)
    rep.log("hello line\n", step_id="extract.sqlite")
    rep.log("   \n", step_id="extract.sqlite")  # whitespace-only still has spaces; empty skipped
    rep.log("", step_id="extract.sqlite")
    rep.step_done("extract.sqlite", status="done", detail="ok")
    rep.step_fail("extract", detail="boom")
    rep.emit_summary({"output_dir": "/tmp/out", "total_files": 42})

    lines = [ln for ln in buf.getvalue().splitlines() if ln]
    events = [json.loads(ln) for ln in lines]
    assert all(ev["v"] == PROTOCOL_VERSION and isinstance(ev["ts"], float) for ev in events)
    assert [ev["event"] for ev in events] == [
        "step_start",
        "step_start",
        "step_update",
        "log",
        "log",
        "step_done",
        "step_fail",
        "summary",
    ]
    assert events[1]["parent_id"] == "extract"
    assert events[2]["completed"] == 10 and events[2]["total"] == 20
    assert events[3]["line"] == "hello line"
    assert events[-1]["total_files"] == 42


def test_tui_dashboard_optional_log_and_diff_engine(tmp_path: Path) -> None:
    assert strip_ansi("\x1b[32mOK\x1b[0m") == "OK"

    # Optional log_path=None works without writing any file
    buf = io.StringIO()
    console = Console(file=buf, width=90, force_terminal=True)
    dash = DashboardReporter(title="Factorio Explorer", subtitle="Demo.zip", console=console, log_path=None)
    try:
        dash.register_step("build", "Build static site", status="running")
        dash.step_start("build.map", "Map compile", parent_id="build")
        console.print(dash)
        rendered = buf.getvalue()
        assert "Factorio Explorer" in rendered
        assert "Map compile" in rendered
        assert "Log:" not in rendered
        dash.step_fail("build", detail="failed")
        assert dash.get_node("build.map").status == "failed"  # type: ignore[union-attr]
    finally:
        dash.close()

    # Inline diff preserves borders and skips identical frames
    f1 = ["╭──────╮", "│ A  1 │", "╰──────╯"]
    w1 = [cell_len(ln) for ln in f1]
    d1 = build_inline_frame_diff([], None, f1, w1, (8, 5))
    assert d1.startswith(_SYNC_START) and d1.endswith(_SYNC_END)
    assert build_inline_frame_diff(f1, (8, 5), f1, w1, (8, 5)) == ""

    # Non-TTY prints once on stop without ANSI escapes
    buf2 = io.StringIO()
    live = InlineDiffLive("plain output", console=Console(file=buf2, width=80, force_terminal=False), refresh_per_second=0.01)
    live.start(refresh=True)
    assert buf2.getvalue() == ""
    live.stop()
    assert "plain output" in buf2.getvalue() and "\x1b[" not in buf2.getvalue()


def test_serve_root_and_subpath_mounts_and_mime_types(tmp_path: Path) -> None:
    site = tmp_path / "site"
    (site / "recipes").mkdir(parents=True)
    (site / "assets" / "immutable").mkdir(parents=True)
    (site / "assets" / "data").mkdir(parents=True)
    (site / "index.html").write_text("<h1>Map</h1>", encoding="utf-8")
    (site / "recipes" / "index.html").write_text("<h1>Recipes</h1>", encoding="utf-8")
    (site / "assets" / "immutable" / "highs.abc.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")
    (site / "assets" / "immutable" / "tile.abc.webp").write_bytes(b"RIFF")
    (site / "assets" / "immutable" / "app.abc.mjs").write_text("export default 1;", encoding="utf-8")
    (site / "assets" / "data" / "state.json").write_text("{}", encoding="utf-8")

    assert guess_content_type(Path("x.wasm")) == "application/wasm"
    assert guess_content_type(Path("x.webp")) == "image/webp"
    assert guess_content_type(Path("x.mjs")) == "text/javascript; charset=utf-8"

    server, url = create_preview_server(site, host="127.0.0.1", port=0, base_url="/my-factory/", quiet=True)
    assert url.endswith("/my-factory/")
    origin = url[: -len("/my-factory/")]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
            return None

    opener = urllib.request.build_opener(_NoRedirect())
    try:
        # Root & subpath without trailing slash redirect to /my-factory/
        with pytest.raises(urllib.error.HTTPError) as exc1:
            opener.open(f"{origin}/")
        assert exc1.value.code == 302
        assert exc1.value.headers["Location"] == "/my-factory/"

        with pytest.raises(urllib.error.HTTPError) as exc2:
            opener.open(f"{origin}/my-factory")
        assert exc2.value.code == 302
        assert exc2.value.headers["Location"] == "/my-factory/"

        # Outside base-url returns 404
        with pytest.raises(urllib.error.HTTPError) as exc3:
            opener.open(f"{origin}/other/")
        assert exc3.value.code == 404

        # Mounted routes serve cleanly with correct MIME types and Cache-Control
        with opener.open(f"{origin}/my-factory/") as r:
            assert r.status == 200
            assert "text/html" in r.headers["Content-Type"]
            assert r.headers["Cache-Control"] == "no-cache"
            assert b"<h1>Map</h1>" in r.read()

        with opener.open(f"{origin}/my-factory/recipes/") as r:
            assert r.status == 200
            assert b"<h1>Recipes</h1>" in r.read()

        with opener.open(f"{origin}/my-factory/assets/immutable/highs.abc.wasm") as r:
            assert r.status == 200
            assert r.headers["Content-Type"] == "application/wasm"
            assert "immutable" in r.headers["Cache-Control"]

        with opener.open(f"{origin}/my-factory/assets/immutable/tile.abc.webp") as r:
            assert r.headers["Content-Type"] == "image/webp"

        with opener.open(f"{origin}/my-factory/assets/data/state.json") as r:
            assert r.headers["Content-Type"] == "application/json; charset=utf-8"
            assert r.headers["Cache-Control"] == "no-cache"
    finally:
        server.shutdown()
        server.server_close()


def test_cli_locate_info_and_build_progress_json(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    factorio_dir, save_fp, store = _make_cli_fixture(tmp_path)
    cache_root = store.root.parent
    out_dir = tmp_path / "public"

    # 1. locate --json
    rc = cli.main(["locate", "--factorio-dir", str(factorio_dir), "--cache-dir", str(cache_root), "--json"])
    assert rc == 0
    loc_data = json.loads(capsys.readouterr().out)
    assert loc_data["found"] is True
    assert Path(loc_data["install_dir"]) == factorio_dir.resolve()
    assert Path(loc_data["cache_dir"]) == cache_root.resolve()

    # 2. info & info --techs
    rc = cli.main(["info", str(store.root)])
    assert rc == 0
    info_out = capsys.readouterr().out
    assert "DemoFactory.zip" in info_out
    assert "2.1.28" in info_out

    rc = cli.main(["info", str(store.db_path), "--techs", "auto"])
    assert rc == 0
    tech_out = capsys.readouterr().out
    assert "automation" in tech_out

    # 3. build with bare save name, --base-url /demo/, and --progress-json
    rc = cli.main([
        "build",
        "DemoFactory",
        "-o",
        str(out_dir),
        "--factorio-dir",
        str(factorio_dir),
        "--cache-dir",
        str(cache_root),
        "--base-url",
        "/demo/",
        "--progress-json",
    ])
    assert rc == 0
    captured = capsys.readouterr()
    assert captured.err == ""
    raw_lines = [ln for ln in captured.out.splitlines() if ln.strip()]
    assert len(raw_lines) >= 6
    events = [json.loads(ln) for ln in raw_lines]
    assert all(ev["v"] == PROTOCOL_VERSION for ev in events)
    assert any(ev["event"] == "step_done" and ev["step_id"] == "extract" and ev["status"] == "cached" for ev in events)
    assert any(ev["event"] == "step_done" and ev["step_id"] == "build" and ev["status"] == "done" for ev in events)
    summary_ev = [ev for ev in events if ev["event"] == "summary"]
    assert len(summary_ev) == 1
    s = summary_ev[0]
    assert Path(s["output_dir"]) == out_dir.resolve()
    assert s["base_url"] == "/demo/"
    assert s["surfaces"] == ["map", "recipes", "tech", "pedia"]
    assert s["total_files"] > 10
    assert s["total_bytes"] > 0
    assert s["recipe_count"] == 1
    assert s["tech_count"] == 1
    assert s["pedia_items"] == 2
    assert (out_dir / "index.html").is_file()
    assert '"/demo/assets/' in (out_dir / "index.html").read_text(encoding="utf-8")

    # 4. build --progress-json error path emits step_fail JSON on stdout + error on stderr
    rc_fail = cli.main([
        "build",
        "DoesNotExist.zip",
        "-o",
        str(tmp_path / "fail_out"),
        "--factorio-dir",
        str(factorio_dir),
        "--progress-json",
    ])
    assert rc_fail == 1
    fail_cap = capsys.readouterr()
    fail_events = [json.loads(ln) for ln in fail_cap.out.splitlines() if ln.strip()]
    assert any(ev["event"] == "step_fail" for ev in fail_events)
    assert "Save file not found" in fail_cap.err


def test_progress_hooks_icons_and_sprite_baker(tmp_path: Path) -> None:
    events: list[tuple[str, str, dict[str, Any]]] = []

    class Rec:
        def step_start(self, step_id: str, label: str, *, detail: str = "", parent_id: str | None = None) -> None:
            events.append(("start", step_id, {"label": label, "parent_id": parent_id}))

        def step_update(self, step_id: str, *, detail: str = "", completed: int | None = None, total: int | None = None) -> None:
            events.append(("update", step_id, {"completed": completed, "total": total}))

        def step_done(self, step_id: str, *, detail: str = "", status: str = "done") -> None:
            events.append(("done", step_id, {"status": status}))

        def step_fail(self, step_id: str, *, detail: str = "") -> None:
            events.append(("fail", step_id, {"detail": detail}))

        def log(self, line: str, *, step_id: str | None = None) -> None:
            pass

    src = tmp_path / "raw_icons"
    for i in range(3):
        _make_png(src / "item" / f"i{i}.png", (i * 50, 100, 150, 255))

    rec = Rec()
    count = publish_shared_icons(
        src_icons_dir=src,
        icon_cache_root=tmp_path / "icache",
        mods_hash="m1",
        dest_icons_dir=tmp_path / "idest",
        entries={f"item/i{i}.webp": f"item/i{i}.png" for i in range(3)},
        progress=rec,  # type: ignore[arg-type]
    )
    assert count == 3
    assert any(e[0] == "update" and e[1] == "build.icons" and e[2]["completed"] == 3 for e in events)

    fdir = tmp_path / "fac"
    (fdir / "data" / "base").mkdir(parents=True)
    cache_root = tmp_path / "acache"
    bake_atlases(
        data_raw={"tile": {"grass-1": {"map_color": [50, 90, 40]}}},
        active_mods={"base": "2.1.28"},
        factorio_dir=fdir,
        icons_dir=None,
        placed_entities={},
        placed_tiles={"grass-1"},
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="m1",
        progress=rec,  # type: ignore[arg-type]
    )
    assert any(e[0] == "done" and e[1] == "build.map.atlas" and e[2]["status"] == "done" for e in events)

    events.clear()
    bake_atlases(
        data_raw={"tile": {"grass-1": {"map_color": [50, 90, 40]}}},
        active_mods={"base": "2.1.28"},
        factorio_dir=fdir,
        icons_dir=None,
        placed_entities={},
        placed_tiles={"grass-1"},
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="m1",
        progress=rec,  # type: ignore[arg-type]
    )
    assert any(e[0] == "done" and e[1] == "build.map.atlas" and e[2]["status"] == "cached" for e in events)
