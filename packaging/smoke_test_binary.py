"""Cross-platform smoke test for the frozen PyInstaller --onedir factorio-explorer binary.

Runs strictly from an isolated temporary directory outside the repository to guarantee
bundled `web/` and `exporter_mod/` assets load via `sys._MEIPASS` without repo fallbacks.
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

from factorio_explorer.extract.db_builder import DB_SCHEMA_VERSION
from factorio_explorer.extract.store import EXPORTER_SCHEMA_VERSION


def _run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}): {' '.join(cmd)}\n"
            f"--- stdout ---\n{proc.stdout}\n"
            f"--- stderr ---\n{proc.stderr}"
        )
    return proc


def _create_synthetic_fixture(work_dir: Path) -> tuple[Path, Path, Path]:
    # Fake Factorio install with platform binary name + base/graphics
    fdir = work_dir / "factorio"
    if sys.platform.startswith("win"):
        bin_fp = fdir / "bin" / "x64" / "factorio.exe"
    elif sys.platform == "darwin":
        bin_fp = fdir / "MacOS" / "factorio"
    else:
        bin_fp = fdir / "bin" / "x64" / "factorio"
    bin_fp.parent.mkdir(parents=True, exist_ok=True)
    bin_fp.write_bytes(b"fake-binary")
    (fdir / "data" / "base" / "graphics").mkdir(parents=True, exist_ok=True)
    (fdir / "data" / "base" / "info.json").write_text(
        json.dumps({"name": "base", "version": "2.1.28"}), encoding="utf-8"
    )
    (fdir / "mods").mkdir(parents=True, exist_ok=True)
    (fdir / "saves").mkdir(parents=True, exist_ok=True)
    (fdir / "config-path.cfg").write_text("use-system-read-write-data-directories=false\n", encoding="utf-8")

    save_fp = fdir / "saves" / "SmokeSave.zip"
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    # Pre-populated unified store matching the exact schema expected by build_unified_site
    store_dir = work_dir / "cache" / "smokesave"
    raw_dir = store_dir / "raw"
    (raw_dir / "world").mkdir(parents=True)
    (raw_dir / "locale").mkdir(parents=True)
    (raw_dir / "icons" / "item").mkdir(parents=True)
    (raw_dir / "icons" / "technology").mkdir(parents=True)
    Image.new("RGBA", (32, 32), (180, 190, 200, 255)).save(raw_dir / "icons" / "item" / "iron-plate.png")
    Image.new("RGBA", (32, 32), (240, 180, 40, 255)).save(raw_dir / "icons" / "technology" / "automation.png")

    (raw_dir / "data-raw-dump.json").write_text(
        json.dumps({"tile": {"grass-1": {"map_color": [50, 90, 40]}}}),
        encoding="utf-8",
    )
    (raw_dir / "save-state.json").write_text(json.dumps({"game_tick": 36000}), encoding="utf-8")
    (raw_dir / "world" / "meta.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "game_tick": 36000,
                "ticks_played": 36000,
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
        ),
        encoding="utf-8",
    )
    (raw_dir / "world" / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    (raw_dir / "world" / "s1_entities.jsonl").write_text("", encoding="utf-8")
    (raw_dir / "world" / "s1_wires.jsonl").write_text("", encoding="utf-8")

    # Build minimal valid SQLite schema matching current DB_SCHEMA_VERSION
    db_fp = store_dir / "game_data.sqlite"
    st = save_fp.stat()
    conn = sqlite3.connect(db_fp)
    try:
        conn.executescript(
            """
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE mods (name TEXT PRIMARY KEY, version TEXT NOT NULL, crc INTEGER NOT NULL, source TEXT NOT NULL, active_in_save INTEGER NOT NULL);
            CREATE TABLE startup_settings (name TEXT PRIMARY KEY, value_json TEXT NOT NULL, matches_live_state INTEGER NOT NULL);
            CREATE TABLE forces (name TEXT PRIMARY KEY, players_json TEXT NOT NULL, current_research TEXT, research_progress REAL NOT NULL, research_queue_json TEXT NOT NULL, laboratory_speed_modifier REAL NOT NULL, laboratory_productivity_bonus REAL NOT NULL);
            CREATE TABLE item_groups (name TEXT PRIMARY KEY, localized_name TEXT NOT NULL, group_order TEXT, icon_path TEXT);
            CREATE TABLE item_subgroups (name TEXT PRIMARY KEY, group_name TEXT NOT NULL, subgroup_order TEXT);
            CREATE TABLE items (kind TEXT NOT NULL, name TEXT NOT NULL, subtype TEXT NOT NULL, localized_name TEXT NOT NULL, description TEXT NOT NULL, subgroup TEXT, item_order TEXT, stack_size INTEGER, fuel_value_j REAL, fuel_category TEXT, fuel_categories_json TEXT, burnt_result TEXT, default_temperature REAL, max_temperature REAL, heat_capacity_j REAL, place_result TEXT, weight REAL, spoil_ticks INTEGER, spoil_result TEXT, rocket_launch_products_json TEXT, hidden INTEGER NOT NULL, icon_path TEXT, PRIMARY KEY (kind, name));
            CREATE TABLE machines (name TEXT PRIMARY KEY, entity_type TEXT NOT NULL, localized_name TEXT NOT NULL, description TEXT NOT NULL, place_item TEXT, subgroup TEXT, entity_order TEXT, collision_width REAL, collision_height REAL, crafting_speed REAL, mining_speed REAL, pumping_speed REAL, energy_usage_w REAL, drain_w REAL, energy_source_type TEXT, fuel_categories_json TEXT, effectivity REAL, burns_fluid INTEGER NOT NULL, scale_fluid_usage INTEGER NOT NULL, fluid_usage_per_tick REAL, fuel_fluid_filter TEXT, target_temperature REAL, max_temperature REAL, max_power_output_w REAL, input_fluid_filter TEXT, output_fluid_filter TEXT, module_slots INTEGER NOT NULL, allowed_effects_json TEXT, base_productivity REAL NOT NULL, emissions_per_min REAL, fluid_boxes_json TEXT, can_mirror INTEGER NOT NULL, hidden INTEGER NOT NULL, unlocked_in_save INTEGER NOT NULL, unlock_techs_json TEXT NOT NULL, icon_path TEXT);
            CREATE TABLE machine_categories (machine_name TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY (machine_name, category));
            CREATE TABLE logistics_entities (name TEXT PRIMARY KEY, entity_type TEXT NOT NULL, localized_name TEXT NOT NULL, place_item TEXT, subgroup TEXT, entity_order TEXT, collision_width REAL, collision_height REAL, speed REAL, max_distance INTEGER, pickup_x REAL, pickup_y REAL, insert_x REAL, insert_y REAL, rotation_speed REAL, extension_speed REAL, filter_count INTEGER, energy_source_type TEXT, supply_area_distance REAL, maximum_wire_distance REAL, logistics_radius REAL, logistic_mode TEXT, connection_categories_json TEXT, hidden INTEGER NOT NULL, unlocked_in_save INTEGER NOT NULL, unlock_techs_json TEXT NOT NULL, icon_path TEXT);
            CREATE TABLE modules (name TEXT PRIMARY KEY, localized_name TEXT NOT NULL, category TEXT NOT NULL, tier INTEGER NOT NULL, speed_bonus REAL NOT NULL, productivity_bonus REAL NOT NULL, consumption_bonus REAL NOT NULL, pollution_bonus REAL NOT NULL, hidden INTEGER NOT NULL, unlocked_in_save INTEGER NOT NULL, unlock_techs_json TEXT NOT NULL, icon_path TEXT);
            CREATE TABLE beacons (name TEXT PRIMARY KEY, localized_name TEXT NOT NULL, place_item TEXT, module_slots INTEGER NOT NULL, distribution_effectivity REAL NOT NULL, profile_json TEXT, energy_usage_w REAL, allowed_effects_json TEXT, hidden INTEGER NOT NULL, unlocked_in_save INTEGER NOT NULL, unlock_techs_json TEXT NOT NULL, icon_path TEXT);
            CREATE TABLE recipes (name TEXT PRIMARY KEY, localized_name TEXT NOT NULL, description TEXT NOT NULL, primary_category TEXT NOT NULL, energy_required REAL NOT NULL, allow_productivity INTEGER NOT NULL, allow_quality INTEGER NOT NULL, hide_from_player_crafting INTEGER NOT NULL, maximum_productivity REAL, main_product TEXT, subgroup TEXT, recipe_order TEXT, surface_conditions_json TEXT, proto_enabled INTEGER NOT NULL, hidden INTEGER NOT NULL, is_parameter INTEGER NOT NULL, is_void INTEGER NOT NULL, void_type TEXT, enabled_in_save INTEGER NOT NULL, productivity_bonus REAL NOT NULL, icon_path TEXT);
            CREATE TABLE recipe_categories (recipe_name TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY (recipe_name, category));
            CREATE TABLE recipe_ingredients (recipe_name TEXT NOT NULL, idx INTEGER NOT NULL, item_kind TEXT NOT NULL, item_name TEXT NOT NULL, amount REAL NOT NULL, temperature REAL, min_temperature REAL, max_temperature REAL, fluidbox_index INTEGER, PRIMARY KEY (recipe_name, idx));
            CREATE TABLE recipe_products (recipe_name TEXT NOT NULL, idx INTEGER NOT NULL, item_kind TEXT NOT NULL, item_name TEXT NOT NULL, amount REAL, amount_min REAL, amount_max REAL, probability REAL NOT NULL, extra_count_fraction REAL NOT NULL, expected_amount REAL NOT NULL, temperature REAL, ignored_by_productivity REAL NOT NULL, fluidbox_index INTEGER, PRIMARY KEY (recipe_name, idx));
            CREATE TABLE technologies (name TEXT PRIMARY KEY, localized_name TEXT NOT NULL, description TEXT NOT NULL, level INTEGER NOT NULL, max_level TEXT, is_upgrade INTEGER NOT NULL, hidden INTEGER NOT NULL, tech_order TEXT, unit_count INTEGER, unit_count_formula TEXT, unit_time REAL, has_trigger INTEGER NOT NULL, research_trigger_json TEXT, researched INTEGER NOT NULL, enabled INTEGER NOT NULL, saved_progress REAL NOT NULL, icon_path TEXT);
            CREATE TABLE tech_prerequisites (tech_name TEXT NOT NULL, prerequisite TEXT NOT NULL, PRIMARY KEY (tech_name, prerequisite));
            CREATE TABLE tech_ingredients (tech_name TEXT NOT NULL, item_name TEXT NOT NULL, amount REAL NOT NULL, PRIMARY KEY (tech_name, item_name));
            CREATE TABLE tech_unlocks (tech_name TEXT NOT NULL, recipe_name TEXT NOT NULL, PRIMARY KEY (tech_name, recipe_name));
            CREATE TABLE tech_effects (tech_name TEXT NOT NULL, idx INTEGER NOT NULL, effect_type TEXT NOT NULL, target TEXT, modifier REAL, raw_json TEXT NOT NULL, PRIMARY KEY (tech_name, idx));
            CREATE TABLE resources (name TEXT PRIMARY KEY, localized_name TEXT NOT NULL, category TEXT NOT NULL, mining_time REAL NOT NULL, required_fluid TEXT, fluid_amount REAL, infinite INTEGER NOT NULL, icon_path TEXT);
            CREATE TABLE resource_products (resource_name TEXT NOT NULL, idx INTEGER NOT NULL, item_kind TEXT NOT NULL, item_name TEXT NOT NULL, expected_amount REAL NOT NULL, probability REAL NOT NULL, PRIMARY KEY (resource_name, idx));
            """
        )
        mods_fp = json.dumps([["base", "2.1.28"]], separators=(",", ":"))
        conn.executemany(
            "INSERT INTO meta (key, value) VALUES (?, ?)",
            [
                ("db_schema_version", DB_SCHEMA_VERSION),
                ("save_filename", save_fp.name),
                ("save_path", str(save_fp.resolve())),
                ("save_size", str(st.st_size)),
                ("save_mtime_ns", str(st.st_mtime_ns)),
                ("map_version", "2.1.28"),
                ("game_tick", "36000"),
                ("default_force", "player"),
                ("mods_fingerprint", mods_fp),
                ("icons_dir", str(raw_dir / "icons")),
            ],
        )
        conn.execute("INSERT INTO mods VALUES ('base', '2.1.28', 1, 'builtin', 1)")
        conn.execute("INSERT INTO forces VALUES ('player', '[]', 'automation', 0.5, '[]', 0.0, 0.0)")
        conn.execute("INSERT INTO item_groups VALUES ('intermediate-products', 'Intermediate products', 'a', NULL)")
        conn.execute("INSERT INTO item_subgroups VALUES ('raw-material', 'intermediate-products', 'a')")
        conn.execute(
            "INSERT INTO items VALUES ('item', 'iron-plate', 'item', 'Iron plate', '', 'raw-material', 'a', 100, NULL, NULL, '[]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 'item/iron-plate.png')"
        )
        conn.execute(
            "INSERT INTO recipes VALUES ('iron-plate', 'Iron plate', '', 'smelting', 3.2, 1, 1, 0, NULL, 'iron-plate', 'raw-material', 'a', NULL, 1, 0, 0, 0, NULL, 1, 0.0, 'item/iron-plate.png')"
        )
        conn.execute("INSERT INTO recipe_categories VALUES ('iron-plate', 'smelting')")
        conn.execute("INSERT INTO recipe_products VALUES ('iron-plate', 0, 'item', 'iron-plate', 1, NULL, NULL, 1.0, 0.0, 1.0, NULL, 0.0, NULL)")
        conn.execute(
            "INSERT INTO technologies VALUES ('automation', 'Automation', '', 1, NULL, 0, 0, 'a', 10, NULL, 10.0, 0, NULL, 0, 1, 0.5, 'technology/automation.png')"
        )
        conn.execute("INSERT INTO tech_unlocks VALUES ('automation', 'iron-plate')")
        conn.commit()
    finally:
        conn.close()

    (store_dir / "store.json").write_text(
        json.dumps(
            {
                "exporter_schema_version": EXPORTER_SCHEMA_VERSION,
                "db_schema_version": DB_SCHEMA_VERSION,
                "save_filename": save_fp.name,
                "save_path": str(save_fp.resolve()),
                "save_size": st.st_size,
                "save_mtime_ns": st.st_mtime_ns,
                "map_version": "2.1.28",
                "mods_hash": "smokehash001",
                "mods_fingerprint": mods_fp,
                "factorio_dir": str(fdir.resolve()),
                "mods_dir": str((fdir / "mods").resolve()),
                "area": "entities",
                "pad_chunks": 2,
                "include_trees": True,
                "force_name": "player",
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return fdir, save_fp, store_dir


def main() -> int:
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <path-to-factorio-explorer-binary>", file=sys.stderr)
        return 2
    binary = Path(sys.argv[1]).resolve()
    if not binary.is_file():
        print(f"Binary not found: {binary}", file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix="fe-binary-smoke-") as tmp_str:
        work_dir = Path(tmp_str).resolve()
        isolated_cwd = work_dir / "cwd"
        isolated_cwd.mkdir()

        # 1. --help and --version
        help_res = _run([str(binary), "--help"], cwd=isolated_cwd)
        assert "build" in help_res.stdout and "serve" in help_res.stdout and "locate" in help_res.stdout
        ver_res = _run([str(binary), "--version"], cwd=isolated_cwd)
        assert "factorio-explorer" in ver_res.stdout

        # 2. Synthetic fixture: locate, info, and build --base-url /demo/ --progress-json
        fdir, save_fp, store_dir = _create_synthetic_fixture(work_dir)
        out_dir = work_dir / "public"

        loc_res = _run(
            [str(binary), "locate", "--factorio-dir", str(fdir), "--cache-dir", str(store_dir.parent), "--json"],
            cwd=isolated_cwd,
        )
        loc_json = json.loads(loc_res.stdout)
        assert loc_json["found"] is True

        info_res = _run([str(binary), "info", str(store_dir)], cwd=isolated_cwd)
        assert "SmokeSave.zip" in info_res.stdout

        build_res = _run(
            [
                str(binary),
                "build",
                str(save_fp),
                "-o",
                str(out_dir),
                "--factorio-dir",
                str(fdir),
                "--data-dir",
                str(store_dir),
                "--base-url",
                "/demo/",
                "--progress-json",
            ],
            cwd=isolated_cwd,
        )
        assert build_res.stderr == "", f"Unexpected stderr: {build_res.stderr}"
        events = [json.loads(ln) for ln in build_res.stdout.splitlines() if ln.strip()]
        assert any(ev["event"] == "summary" for ev in events), "Missing summary NDJSON event"
        for rel in ("index.html", "recipes/index.html", "tech/index.html", "pedia/index.html"):
            html = (out_dir / rel).read_text(encoding="utf-8")
            assert '"/demo/assets/' in html, f"Expected /demo/assets/ in {rel}"
            assert '"/assets/' not in html, f"Found unprefixed /assets/ in {rel}"

        print(f"SMOKE TEST PASSED: {binary} ({len(events)} NDJSON events)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
