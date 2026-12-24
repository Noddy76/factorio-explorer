"""Verification tests for the compiled game_data.sqlite database."""

import json
import os
import sqlite3
from pathlib import Path

import pytest

from factorio_explorer.extract.db_builder import DB_SCHEMA_VERSION, build_sqlite_db, parse_energy_value
from factorio_explorer.extract.save_header import ModSpec, ResolvedMod, SaveHeader

_TEST_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_TEST_STORE")
GRANT_DB = (Path(_TEST_STORE_ENV) / "game_data.sqlite") if _TEST_STORE_ENV else Path("/nonexistent/game_data.sqlite")


def test_parse_energy_value() -> None:
    assert parse_energy_value("420kW") == 420_000.0
    assert parse_energy_value("10MW") == 10_000_000.0
    assert parse_energy_value("2MJ") == 2_000_000.0
    assert parse_energy_value("82.5kJ") == 82_500.0
    assert parse_energy_value("0W") == 0.0
    assert parse_energy_value(None) is None


def test_build_sqlite_db_research_queue_and_triggers(tmp_path: Path) -> None:
    fake_save = tmp_path / "dummy.zip"
    fake_save.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x12345678)
    header = SaveHeader(
        save_path=fake_save,
        source_member="level-init.dat",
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
    resolved = [ResolvedMod(spec=base_mod, source="builtin", path=tmp_path)]

    data_raw = {
        "item": {
            "iron-plate": {"stack_size": 100},
            "automation-science-pack": {"stack_size": 200},
        },
        "recipe": {},
        "technology": {
            "steam-power": {
                "research_trigger": {"type": "craft-item", "item": "iron-plate", "count": 10},
                "effects": [],
            },
            "automation": {
                "prerequisites": ["steam-power"],
                "unit": {"count": 10, "time": 10, "ingredients": [["automation-science-pack", 1]]},
                "effects": [],
            },
            "mining-productivity-4": {
                "prerequisites": ["automation"],
                "upgrade": True,
                "max_level": "infinite",
                "unit": {"count_formula": "100*L", "time": 30, "ingredients": [["automation-science-pack", 1]]},
                "effects": [{"type": "mining-drill-productivity-bonus", "modifier": 0.1}],
            },
        },
    }
    save_state = {
        "game_tick": 7200,
        "active_mods": {"base": "2.1.25"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["Alice"],
                "current_research": "automation",
                "research_progress": 0.42,
                "research_queue": [
                    {"name": "automation", "level": 1},
                    {"name": "mining-productivity-4", "level": 4},
                    {"name": "mining-productivity-4", "level": 4},
                ],
                "technologies": {
                    "steam-power": {
                        "researched": True,
                        "level": 1,
                        "enabled": True,
                        "saved_progress": 0.0,
                        "has_trigger": True,
                        "research_trigger": {"type": "craft-item", "item": "iron-plate", "count": 10},
                        "prerequisites": [],
                    },
                    "automation": {
                        "researched": False,
                        "level": 1,
                        "enabled": True,
                        "saved_progress": 0.0,
                        "research_unit_count": 10,
                        "research_unit_energy": 600,
                        "research_unit_ingredients": [{"name": "automation-science-pack", "amount": 1}],
                        "has_trigger": False,
                        "prerequisites": ["steam-power"],
                    },
                    "mining-productivity-4": {
                        "researched": False,
                        "level": 4,
                        "enabled": True,
                        "saved_progress": 0.15,
                        "research_unit_count": 400,
                        "research_unit_energy": 1800,
                        "research_unit_ingredients": [{"name": "automation-science-pack", "amount": 1}],
                        "has_trigger": False,
                        "prerequisites": ["automation"],
                    },
                },
                "recipes": {},
            }
        },
    }
    raw_path = tmp_path / "data-raw-dump.json"
    state_path = tmp_path / "save-state.json"
    raw_path.write_text(json.dumps(data_raw), encoding="utf-8")
    state_path.write_text(json.dumps(save_state), encoding="utf-8")

    db_path = build_sqlite_db(
        header=header,
        resolved_mods=resolved,
        data_raw_path=raw_path,
        save_state_path=state_path,
        locale_dir=None,
        icons_dir=None,
        db_path=tmp_path / "game_data.sqlite",
    )

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        assert meta["db_schema_version"] == DB_SCHEMA_VERSION

        force = conn.execute("SELECT * FROM forces WHERE name = 'player'").fetchone()
        rq = json.loads(force["research_queue_json"])
        assert rq == [
            {"name": "automation", "level": 1},
            {"name": "mining-productivity-4", "level": 4},
            {"name": "mining-productivity-4", "level": 5},
        ]

        trig = conn.execute(
            "SELECT has_trigger, research_trigger_json FROM technologies WHERE name = 'steam-power'"
        ).fetchone()
        assert trig["has_trigger"] == 1
        assert json.loads(trig["research_trigger_json"]) == {
            "type": "craft-item",
            "item": "iron-plate",
            "count": 10,
        }
        auto_time = conn.execute("SELECT unit_time FROM technologies WHERE name = 'automation'").fetchone()[0]
        assert auto_time == pytest.approx(10.0)
    finally:
        conn.close()


def test_build_sqlite_db_item_fuel_categories(tmp_path: Path) -> None:
    fake_save = tmp_path / "dummy.zip"
    fake_save.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x12345678)
    header = SaveHeader(
        save_path=fake_save,
        source_member="level-init.dat",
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
    resolved = [ResolvedMod(spec=base_mod, source="builtin", path=tmp_path)]

    data_raw = {
        "item": {
            "log": {"stack_size": 100, "fuel_value": "4MJ", "fuel_categories": ["biomass"]},
            "hybrid-fuel": {
                "stack_size": 50,
                "fuel_value": "10MJ",
                "fuel_categories": ["chemical", "biomass", "chemical"],
            },
            "legacy-cell": {"stack_size": 50, "fuel_value": "4GJ", "fuel_category": "nuclear"},
            "fallback-coal": {"stack_size": 50, "fuel_value": "4MJ"},
            "empty-table-coal": {"stack_size": 50, "fuel_value": "4MJ", "fuel_categories": {}},
            "zero-fuel": {"stack_size": 50, "fuel_value": "0J", "fuel_categories": ["biomass"]},
            "iron-plate": {"stack_size": 100},
        },
        "fluid": {
            "diesel": {"fuel_value": "1.5MJ", "default_temperature": 15},
        },
        "recipe": {},
        "technology": {},
    }
    save_state = {
        "game_tick": 60,
        "active_mods": {"base": "2.1.25"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["Alice"],
                "research_progress": 0.0,
                "technologies": {},
                "recipes": {},
            }
        },
    }
    raw_path = tmp_path / "data-raw-dump.json"
    state_path = tmp_path / "save-state.json"
    raw_path.write_text(json.dumps(data_raw), encoding="utf-8")
    state_path.write_text(json.dumps(save_state), encoding="utf-8")

    db_path = build_sqlite_db(
        header=header,
        resolved_mods=resolved,
        data_raw_path=raw_path,
        save_state_path=state_path,
        locale_dir=None,
        icons_dir=None,
        db_path=tmp_path / "game_data.sqlite",
    )

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        rows = {
            (r["kind"], r["name"]): (r["fuel_category"], r["fuel_categories_json"])
            for r in conn.execute("SELECT kind, name, fuel_category, fuel_categories_json FROM items")
        }
        assert rows[("item", "log")] == ("biomass", json.dumps(["biomass"]))
        assert rows[("item", "hybrid-fuel")] == ("chemical", json.dumps(["chemical", "biomass"]))
        assert rows[("item", "legacy-cell")] == ("nuclear", json.dumps(["nuclear"]))
        assert rows[("item", "fallback-coal")] == ("chemical", json.dumps(["chemical"]))
        assert rows[("item", "empty-table-coal")] == ("chemical", json.dumps(["chemical"]))
        assert rows[("item", "zero-fuel")] == (None, None)
        assert rows[("item", "iron-plate")] == (None, None)
        assert rows[("fluid", "diesel")] == (None, None)
    finally:
        conn.close()


def test_build_sqlite_db_schema_v4_groups_and_optional_columns(tmp_path: Path) -> None:
    assert int(DB_SCHEMA_VERSION) >= 4
    fake_save = tmp_path / "dummy.zip"
    fake_save.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    locale_dir = tmp_path / "locale"
    icons_dir = tmp_path / "icons"
    locale_dir.mkdir()
    (icons_dir / "item-group").mkdir(parents=True)
    (locale_dir / "item-group-locale.json").write_text(
        json.dumps({"names": {"logistics": "Logistics", "production": "Production"}}),
        encoding="utf-8",
    )
    (icons_dir / "item-group" / "logistics.png").write_bytes(b"\x89PNG\r\n\x1a\n")

    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x12345678)
    header = SaveHeader(
        save_path=fake_save,
        source_member="level-init.dat",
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
    resolved = [ResolvedMod(spec=base_mod, source="builtin", path=tmp_path)]

    data_raw = {
        "item-group": {
            "production": {"order": "b"},
            "logistics": {"order": "a"},
        },
        "item-subgroup": {
            "production-machine": {"group": "production", "order": "c"},
            "belt": {"group": "logistics", "order": "b"},
        },
        "item": {
            "spoil-fruit": {
                "stack_size": 50,
                "subgroup": "belt",
                "order": "a",
                "weight": 1000,
                "spoil_ticks": 3600,
                "spoil_result": "spoilage",
                "rocket_launch_products": [{"type": "item", "name": "space-science-pack", "amount": 10}],
            },
            "assembling-machine-1": {
                "stack_size": 50,
                "subgroup": "production-machine",
                "order": "a[assembling-machine-1]",
                "place_result": "assembling-machine-1",
            },
        },
        "assembling-machine": {
            "assembling-machine-1": {
                "crafting_speed": 0.5,
                "crafting_categories": ["crafting"],
                "energy_usage": "75kW",
                "energy_source": {"type": "electric"},
                "collision_box": [[-1.2, -1.2], [1.2, 1.2]],
            }
        },
        "recipe": {
            "special-recipe": {
                "category": "crafting",
                "energy_required": 2.0,
                "allow_quality": False,
                "hide_from_player_crafting": True,
                "surface_conditions": [{"property": "pressure", "min": 1000, "max": 1000}],
                "ingredients": [],
                "results": [{"type": "item", "name": "spoil-fruit", "amount": 1}],
            }
        },
        "technology": {},
    }
    save_state = {
        "game_tick": 60,
        "active_mods": {"base": "2.1.25"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["Alice"],
                "research_progress": 0.0,
                "technologies": {},
                "recipes": {"special-recipe": {"enabled": True, "hidden": False, "productivity_bonus": 0.0}},
            }
        },
    }
    raw_path = tmp_path / "data-raw-dump.json"
    state_path = tmp_path / "save-state.json"
    raw_path.write_text(json.dumps(data_raw), encoding="utf-8")
    state_path.write_text(json.dumps(save_state), encoding="utf-8")

    db_path = build_sqlite_db(
        header=header,
        resolved_mods=resolved,
        data_raw_path=raw_path,
        save_state_path=state_path,
        locale_dir=locale_dir,
        icons_dir=icons_dir,
        db_path=tmp_path / "game_data.sqlite",
    )

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        assert meta["db_schema_version"] == DB_SCHEMA_VERSION

        groups = {r["name"]: dict(r) for r in conn.execute("SELECT * FROM item_groups")}
        assert groups["logistics"]["localized_name"] == "Logistics"
        assert groups["logistics"]["group_order"] == "a"
        assert groups["logistics"]["icon_path"] == "item-group/logistics.png"

        subgroups = {r["name"]: dict(r) for r in conn.execute("SELECT * FROM item_subgroups")}
        assert subgroups["production-machine"]["group_name"] == "production"
        assert subgroups["belt"]["subgroup_order"] == "b"

        fruit = dict(conn.execute("SELECT * FROM items WHERE kind = 'item' AND name = 'spoil-fruit'").fetchone())
        assert fruit["weight"] == pytest.approx(1000.0)
        assert fruit["spoil_ticks"] == 3600
        assert fruit["spoil_result"] == "spoilage"
        assert json.loads(fruit["rocket_launch_products_json"]) == [
            {"type": "item", "name": "space-science-pack", "amount": 10}
        ]

        rec = dict(conn.execute("SELECT * FROM recipes WHERE name = 'special-recipe'").fetchone())
        assert rec["allow_quality"] == 0
        assert rec["hide_from_player_crafting"] == 1
        assert json.loads(rec["surface_conditions_json"]) == [
            {"property": "pressure", "min": 1000, "max": 1000}
        ]

        mach = dict(conn.execute("SELECT * FROM machines WHERE name = 'assembling-machine-1'").fetchone())
        assert mach["subgroup"] == "production-machine"
        assert mach["entity_order"] == "a[assembling-machine-1]"
        assert mach["collision_width"] == pytest.approx(2.4)
        assert mach["collision_height"] == pytest.approx(2.4)
    finally:
        conn.close()


@pytest.mark.skipif(not GRANT_DB.is_file(), reason="Set FACTORIO_EXPLORER_TEST_STORE to run real-save DB tests")
def test_grantpyshort_database_integrity_and_modules_beacons() -> None:
    conn = sqlite3.connect(GRANT_DB)
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        assert meta["map_version"].startswith("2.1.")
        assert meta["save_filename"] == "GrantPyShort.zip"
        assert "mods_fingerprint" in meta
        mods_fp = json.loads(meta["mods_fingerprint"])
        assert len(mods_fp) == 22

        # All 22 mods verified active in live save
        mods_total, mods_active = conn.execute(
            "SELECT COUNT(*), SUM(active_in_save) FROM mods"
        ).fetchone()
        assert mods_total == 22
        assert mods_active == 22

        # All 32 startup settings match live save state
        s_total, s_matched = conn.execute(
            "SELECT COUNT(*), SUM(matches_live_state) FROM startup_settings"
        ).fetchone()
        assert s_total == 32
        assert s_matched == 32

        # Probabilistic & catalyst recipes captured accurately
        u235 = conn.execute(
            "SELECT probability, expected_amount FROM recipe_products WHERE recipe_name = 'uranium-processing' AND item_name = 'uranium-235'"
        ).fetchone()
        assert u235 is not None
        assert abs(u235["probability"] - 0.007) < 1e-6

        cat = conn.execute(
            "SELECT amount, ignored_by_productivity FROM recipe_products WHERE recipe_name = 'coal-liquefaction' AND item_name = 'heavy-oil'"
        ).fetchone()
        assert cat is not None
        assert cat["amount"] == 90.0
        assert cat["ignored_by_productivity"] == 25.0

        # Localized names & icons populated
        iron = conn.execute(
            "SELECT localized_name, icon_path FROM items WHERE kind = 'item' AND name = 'iron-ore'"
        ).fetchone()
        assert iron["localized_name"] == "Iron ore"
        assert iron["icon_path"] == "item/iron-ore.png"

        # Item fuel categories extracted accurately (schema v3+)
        if int(meta.get("db_schema_version", "0")) >= 3:
            fuel_cats = {
                r["name"]: (r["fuel_category"], json.loads(r["fuel_categories_json"]))
                for r in conn.execute(
                    "SELECT name, fuel_category, fuel_categories_json FROM items "
                    "WHERE kind = 'item' AND fuel_category IS NOT NULL"
                )
            }
            assert fuel_cats["log"] == ("biomass", ["biomass"])
            assert fuel_cats["organics"] == ("biomass", ["biomass"])
            assert fuel_cats["active-carbon"] == ("chemical", ["chemical"])
            assert fuel_cats["fuelrod-mk01"] == ("fuelrod", ["fuelrod"])
            assert fuel_cats["coal-gas-canister"] == ("jerry", ["jerry"])
            assert fuel_cats["uranium-fuel-cell"] == ("nuclear", ["nuclear"])
            assert fuel_cats["drill-head"] == ("drill", ["drill"])

        # Void recipes flagged properly
        voids = {
            r["void_type"]: r["cnt"]
            for r in conn.execute(
                "SELECT void_type, COUNT(*) AS cnt FROM recipes WHERE is_void = 1 GROUP BY void_type"
            )
        }
        assert voids["incineration"] > 800
        assert voids["runoff"] > 200
        assert voids["venting"] > 30

        # Modules extracted with Pyanodon effects
        modules = {
            r["name"]: dict(r)
            for r in conn.execute("SELECT * FROM modules")
        }
        assert len(modules) == 9
        assert modules["productivity-module"]["productivity_bonus"] == pytest.approx(0.1)
        assert modules["productivity-module"]["speed_bonus"] == pytest.approx(-0.25)
        assert modules["speed-module"]["speed_bonus"] == pytest.approx(0.4)
        assert modules["efficiency-module"]["consumption_bonus"] == pytest.approx(-0.3)

        # Beacons extracted with distribution effectivity & profile
        beacons = {
            r["name"]: dict(r)
            for r in conn.execute("SELECT * FROM beacons")
        }
        assert "beacon" in beacons
        assert beacons["beacon"]["distribution_effectivity"] == pytest.approx(1.5)
        assert beacons["beacon"]["module_slots"] == 2
        profile = json.loads(beacons["beacon"]["profile_json"])
        assert isinstance(profile, list) and profile[0] == pytest.approx(1.0)
        assert "beacon-AM1-FM1" in beacons

        # Schema v6 tables & columns verified on GrantPyShort
        assert meta["db_schema_version"] == DB_SCHEMA_VERSION
        g_cnt = conn.execute("SELECT COUNT(*) FROM item_groups").fetchone()[0]
        sg_cnt = conn.execute("SELECT COUNT(*) FROM item_subgroups").fetchone()[0]
        assert g_cnt == 15
        assert sg_cnt >= 200
        logi_grp = conn.execute("SELECT * FROM item_groups WHERE name = 'logistics'").fetchone()
        assert logi_grp["localized_name"] == "Logistics"
        assert logi_grp["icon_path"] == "item-group/logistics.png"

        asm1 = conn.execute(
            "SELECT subgroup, collision_width, collision_height FROM machines WHERE name = 'assembling-machine-1'"
        ).fetchone()
        assert asm1["subgroup"] == "production-machine"
        assert asm1["collision_width"] == pytest.approx(2.4)
        assert asm1["collision_height"] == pytest.approx(2.4)

        boiler = conn.execute(
            "SELECT entity_type, energy_usage_w, target_temperature, input_fluid_filter, output_fluid_filter, unlocked_in_save "
            "FROM machines WHERE name = 'boiler'"
        ).fetchone()
        assert boiler is not None
        assert boiler["entity_type"] == "boiler"
        assert boiler["energy_usage_w"] == pytest.approx(3_701_250.0)
        assert boiler["target_temperature"] == pytest.approx(250.0)
        assert boiler["input_fluid_filter"] == "water"
        assert boiler["output_fluid_filter"] == "steam"
        assert boiler["unlocked_in_save"] == 1

        steam_engine = conn.execute(
            "SELECT entity_type, effectivity, fluid_usage_per_tick, max_temperature, input_fluid_filter, unlocked_in_save "
            "FROM machines WHERE name = 'steam-engine'"
        ).fetchone()
        assert steam_engine is not None
        assert steam_engine["entity_type"] == "generator"
        assert steam_engine["effectivity"] == pytest.approx(0.5)
        assert steam_engine["fluid_usage_per_tick"] == pytest.approx(0.25)
        assert steam_engine["max_temperature"] == pytest.approx(500.0)
        assert steam_engine["input_fluid_filter"] == "steam"
        assert steam_engine["unlocked_in_save"] == 1

        steam_turbine = conn.execute(
            "SELECT entity_type, effectivity, fluid_usage_per_tick, max_temperature, input_fluid_filter, unlocked_in_save "
            "FROM machines WHERE name = 'steam-turbine'"
        ).fetchone()
        assert steam_turbine is not None
        assert steam_turbine["entity_type"] == "generator"
        assert steam_turbine["effectivity"] == pytest.approx(5.0)
        assert steam_turbine["fluid_usage_per_tick"] == pytest.approx(1.0)
        assert steam_turbine["max_temperature"] == pytest.approx(2000.0)
        assert steam_turbine["input_fluid_filter"] == "steam"
    finally:
        conn.close()


def test_build_sqlite_db_boiler_and_generator_specs(tmp_path: Path) -> None:
    assert int(DB_SCHEMA_VERSION) >= 5
    fake_save = tmp_path / "dummy.zip"
    fake_save.write_bytes(b"PK\x05\x06" + b"\x00" * 18)
    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x12345678)
    header = SaveHeader(
        save_path=fake_save,
        source_member="level-init.dat",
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
    resolved = [ResolvedMod(spec=base_mod, source="builtin", path=tmp_path)]

    data_raw = {
        "item": {
            "boiler": {"stack_size": 50, "place_result": "boiler"},
            "steam-engine": {"stack_size": 10, "place_result": "steam-engine"},
        },
        "fluid": {
            "water": {"default_temperature": 15, "max_temperature": 100, "heat_capacity": "2kJ"},
            "steam": {"default_temperature": 15, "max_temperature": 1000, "heat_capacity": "2kJ"},
        },
        "boiler": {
            "boiler": {
                "energy_consumption": "1.8MW",
                "target_temperature": 165,
                "energy_source": {"type": "burner", "fuel_categories": ["chemical"], "effectivity": 1.0},
                "fluid_box": {"filter": "water"},
                "output_fluid_box": {"filter": "steam"},
            }
        },
        "generator": {
            "steam-engine": {
                "effectivity": 1.0,
                "fluid_usage_per_tick": 0.5,
                "maximum_temperature": 165,
                "max_power_output": "900kW",
                "burns_fluid": False,
                "scale_fluid_usage": True,
                "energy_source": {"type": "electric"},
                "fluid_box": {"filter": "steam"},
            }
        },
        "recipe": {
            "boiler": {"ingredients": [], "results": [{"type": "item", "name": "boiler", "amount": 1}]},
            "steam-engine": {"ingredients": [], "results": [{"type": "item", "name": "steam-engine", "amount": 1}]},
        },
        "technology": {},
    }
    save_state = {
        "game_tick": 60,
        "active_mods": {"base": "2.1.25"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["Alice"],
                "technologies": {},
                "recipes": {
                    "boiler": {"enabled": True, "hidden": False},
                    "steam-engine": {"enabled": True, "hidden": False},
                },
            }
        },
    }
    raw_path = tmp_path / "data-raw-dump.json"
    state_path = tmp_path / "save-state.json"
    raw_path.write_text(json.dumps(data_raw), encoding="utf-8")
    state_path.write_text(json.dumps(save_state), encoding="utf-8")

    db_path = build_sqlite_db(
        header=header,
        resolved_mods=resolved,
        data_raw_path=raw_path,
        save_state_path=state_path,
        locale_dir=None,
        icons_dir=None,
        db_path=tmp_path / "game_data.sqlite",
    )
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        b = conn.execute("SELECT * FROM machines WHERE name = 'boiler'").fetchone()
        assert b["entity_type"] == "boiler"
        assert b["energy_usage_w"] == pytest.approx(1_800_000.0)
        assert b["target_temperature"] == pytest.approx(165.0)
        assert b["input_fluid_filter"] == "water"
        assert b["output_fluid_filter"] == "steam"
        assert b["unlocked_in_save"] == 1

        g = conn.execute("SELECT * FROM machines WHERE name = 'steam-engine'").fetchone()
        assert g["entity_type"] == "generator"
        assert g["effectivity"] == pytest.approx(1.0)
        assert g["fluid_usage_per_tick"] == pytest.approx(0.5)
        assert g["max_temperature"] == pytest.approx(165.0)
        assert g["max_power_output_w"] == pytest.approx(900_000.0)
        assert g["scale_fluid_usage"] == 1
        assert g["burns_fluid"] == 0
        assert g["input_fluid_filter"] == "steam"
        assert g["unlocked_in_save"] == 1
    finally:
        conn.close()


def test_build_sqlite_db_schema_v6_fluid_boxes_and_logistics(tmp_path: Path) -> None:
    assert int(DB_SCHEMA_VERSION) >= 6
    fake_save = tmp_path / "dummy.zip"
    fake_save.write_bytes(b"PK\x05\x06" + b"\x00" * 18)
    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x12345678)
    header = SaveHeader(
        save_path=fake_save,
        source_member="level-init.dat",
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
    resolved = [ResolvedMod(spec=base_mod, source="builtin", path=tmp_path)]

    data_raw = {
        "item": {
            "chem-plant": {"stack_size": 10, "place_result": "chem-plant"},
            "transport-belt": {"stack_size": 100, "place_result": "transport-belt"},
            "underground-belt": {"stack_size": 50, "place_result": "underground-belt"},
            "splitter": {"stack_size": 50, "place_result": "splitter"},
            "fast-inserter": {"stack_size": 50, "place_result": "fast-inserter"},
            "niobium-pipe": {"stack_size": 100, "place_result": "niobium-pipe"},
            "niobium-pipe-to-ground": {"stack_size": 50, "place_result": "niobium-pipe-to-ground"},
            "medium-electric-pole": {"stack_size": 50, "place_result": "medium-electric-pole"},
        },
        "fluid": {
            "water": {"default_temperature": 15, "max_temperature": 100},
            "syngas": {"default_temperature": 15, "max_temperature": 100},
        },
        "assembling-machine": {
            "chem-plant": {
                "crafting_speed": 1.0,
                "crafting_categories": ["chemistry"],
                "collision_box": [[-2.2, -2.2], [2.2, 2.2]],
                "energy_usage": "200kW",
                "energy_source": {
                    "type": "fluid",
                    "fluid_box": {
                        "production_type": "input",
                        "pipe_connections": [{"position": [0, -2], "direction": 0}],
                    },
                },
                "fluid_boxes": [
                    {
                        "production_type": "input",
                        "pipe_connections": [{"position": [-2, 0], "direction": 12}],
                    },
                    {
                        "production_type": "output",
                        "pipe_connections": [{"position": [2, 0], "direction": 4}],
                    },
                ],
            }
        },
        "transport-belt": {
            "transport-belt": {"speed": 0.03125, "collision_box": [[-0.4, -0.4], [0.4, 0.4]]}
        },
        "underground-belt": {
            "underground-belt": {"speed": 0.03125, "max_distance": 9, "collision_box": [[-0.4, -0.4], [0.4, 0.4]]}
        },
        "splitter": {
            "splitter": {"speed": 0.03125, "collision_box": [[-0.9, -0.4], [0.9, 0.4]]}
        },
        "inserter": {
            "fast-inserter": {
                "pickup_position": [0, -1],
                "insert_position": [0, 1.2],
                "rotation_speed": 0.04,
                "extension_speed": 0.1,
                "filter_count": 4,
                "energy_source": {"type": "electric"},
            }
        },
        "pipe": {
            "niobium-pipe": {
                "fluid_box": {
                    "pipe_connections": [
                        {"direction": 0, "position": [0, 0], "connection_category": ["niobium-pipe"]}
                    ]
                }
            }
        },
        "pipe-to-ground": {
            "niobium-pipe-to-ground": {
                "fluid_box": {
                    "pipe_connections": [
                        {"direction": 0, "position": [0, 0], "connection_category": ["niobium-pipe"]},
                        {
                            "direction": 8,
                            "position": [0, 0],
                            "connection_type": "underground",
                            "max_underground_distance": 32,
                            "connection_category": ["niobium-pipe"],
                        },
                    ]
                }
            }
        },
        "electric-pole": {
            "medium-electric-pole": {
                "supply_area_distance": 3.5,
                "maximum_wire_distance": 9.0,
                "collision_box": [[-0.15, -0.15], [0.15, 0.15]],
            }
        },
        "recipe": {
            "make-syngas": {
                "category": "chemistry",
                "energy_required": 2.0,
                "ingredients": [{"type": "fluid", "name": "water", "amount": 50, "fluidbox_index": 1}],
                "results": [{"type": "fluid", "name": "syngas", "amount": 25, "fluidbox_index": 1}],
            },
            "transport-belt": {
                "ingredients": [],
                "results": [{"type": "item", "name": "transport-belt", "amount": 2}],
            },
            "niobium-pipe-to-ground": {
                "ingredients": [],
                "results": [{"type": "item", "name": "niobium-pipe-to-ground", "amount": 2}],
            },
        },
        "technology": {},
    }
    save_state = {
        "game_tick": 60,
        "active_mods": {"base": "2.1.25"},
        "startup_settings": {},
        "forces": {
            "player": {
                "name": "player",
                "players": ["Alice"],
                "technologies": {},
                "recipes": {
                    "make-syngas": {"enabled": True, "hidden": False},
                    "transport-belt": {"enabled": True, "hidden": False},
                    "niobium-pipe-to-ground": {"enabled": True, "hidden": False},
                },
            }
        },
    }
    raw_path = tmp_path / "data-raw-dump.json"
    state_path = tmp_path / "save-state.json"
    raw_path.write_text(json.dumps(data_raw), encoding="utf-8")
    state_path.write_text(json.dumps(save_state), encoding="utf-8")

    db_path = build_sqlite_db(
        header=header,
        resolved_mods=resolved,
        data_raw_path=raw_path,
        save_state_path=state_path,
        locale_dir=None,
        icons_dir=None,
        db_path=tmp_path / "game_data.sqlite",
    )
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        cp = conn.execute("SELECT fluid_boxes_json, can_mirror FROM machines WHERE name = 'chem-plant'").fetchone()
        assert cp["can_mirror"] == 1
        fbs = json.loads(cp["fluid_boxes_json"])
        assert len(fbs) == 3
        assert fbs[0][0] == "i" and fbs[0][2] == [[-2.0, 0.0, 12]]
        assert fbs[1][0] == "o" and fbs[1][2] == [[2.0, 0.0, 4]]
        assert fbs[2][0] == "e" and fbs[2][2] == [[0.0, -2.0, 0]]

        ing_fbi = conn.execute("SELECT fluidbox_index FROM recipe_ingredients WHERE recipe_name = 'make-syngas'").fetchone()[0]
        prod_fbi = conn.execute("SELECT fluidbox_index FROM recipe_products WHERE recipe_name = 'make-syngas'").fetchone()[0]
        assert ing_fbi == 1 and prod_fbi == 1

        ug = conn.execute("SELECT max_distance, speed FROM logistics_entities WHERE name = 'underground-belt'").fetchone()
        assert ug["max_distance"] == 9
        assert ug["speed"] == pytest.approx(0.03125)

        nug = conn.execute(
            "SELECT max_distance, connection_categories_json, unlocked_in_save FROM logistics_entities WHERE name = 'niobium-pipe-to-ground'"
        ).fetchone()
        assert nug["max_distance"] == 32
        assert json.loads(nug["connection_categories_json"]) == ["niobium-pipe"]
        assert nug["unlocked_in_save"] == 1

        pole = conn.execute(
            "SELECT supply_area_distance, maximum_wire_distance FROM logistics_entities WHERE name = 'medium-electric-pole'"
        ).fetchone()
        assert pole["supply_area_distance"] == pytest.approx(3.5)
        assert pole["maximum_wire_distance"] == pytest.approx(9.0)
    finally:
        conn.close()


@pytest.mark.skipif(not GRANT_DB.is_file(), reason="Set FACTORIO_EXPLORER_TEST_STORE to run real-save DB tests")
def test_grantpyshort_db_v6_pyanodons_logistics_distances() -> None:
    conn = sqlite3.connect(GRANT_DB)
    conn.row_factory = sqlite3.Row
    try:
        ug_belts = {
            r["name"]: r["max_distance"]
            for r in conn.execute("SELECT name, max_distance FROM logistics_entities WHERE entity_type = 'underground-belt'")
        }
        assert ug_belts["underground-belt"] == 9
        assert ug_belts["fast-underground-belt"] == 17
        assert ug_belts["express-underground-belt"] == 33

        ug_pipes = {
            r["name"]: (r["max_distance"], r["unlocked_in_save"])
            for r in conn.execute("SELECT name, max_distance, unlocked_in_save FROM logistics_entities WHERE entity_type = 'pipe-to-ground'")
        }
        assert ug_pipes["pipe-to-ground"] == (10, 1)
        assert ug_pipes["niobium-pipe-to-ground"] == (32, 1)

        smelter = conn.execute("SELECT fluid_boxes_json FROM machines WHERE name = 'smelter-mk01'").fetchone()
        fbs = json.loads(smelter["fluid_boxes_json"])
        assert any(fb[0] == "e" for fb in fbs)
    finally:
        conn.close()


def test_db_builder_space_age_prototypes_pumpable_fluids_and_migration_meta(tmp_path: Path) -> None:
    save_fp = tmp_path / "sa.zip"
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    header = SaveHeader(
        save_path=save_fp,
        source_member="sa/level.dat0",
        map_version=(2, 0, 20, 0),
        loaded_from=(2, 0, 20, 0),
        raw_version_prefix=b"",
        campaign="",
        scenario="freeplay",
        base_mod="base",
        mods=[ModSpec(name="base", version=(2, 0, 20), crc=1), ModSpec(name="space-age", version=(2, 0, 20), crc=2)],
        startup_settings={},
        raw_startup_settings=b"",
    )
    resolved = [
        ResolvedMod(spec=ModSpec(name="base", version=(2, 1, 28), crc=0), source="builtin", path=tmp_path, requested_version=(2, 0, 20)),
        ResolvedMod(spec=ModSpec(name="space-age", version=(2, 1, 28), crc=0), source="builtin", path=tmp_path, requested_version=(2, 0, 20)),
        ResolvedMod(spec=ModSpec(name="recycler", version=(2, 1, 28), crc=0), source="builtin", path=tmp_path),
    ]
    data_raw = {
        "item": {
            "nuclear-reactor": {"name": "nuclear-reactor", "stack_size": 10, "place_result": "nuclear-reactor"},
            "fusion-reactor": {"name": "fusion-reactor", "stack_size": 5, "place_result": "fusion-reactor"},
            "fusion-generator": {"name": "fusion-generator", "stack_size": 5, "place_result": "fusion-generator"},
            "agricultural-tower": {"name": "agricultural-tower", "stack_size": 20, "place_result": "agricultural-tower"},
            "asteroid-collector": {"name": "asteroid-collector", "stack_size": 10, "place_result": "asteroid-collector"},
            "lightning-rod": {"name": "lightning-rod", "stack_size": 20, "place_result": "lightning-rod"},
            "thruster": {"name": "thruster", "stack_size": 10, "place_result": "thruster"},
        },
        "space-platform-starter-pack": {
            "space-platform-starter-pack": {"name": "space-platform-starter-pack", "stack_size": 1},
        },
        "fluid": {
            "water": {"name": "water", "default_temperature": 15},
            "lava": {"name": "lava", "default_temperature": 1500},
            "ammoniacal-solution": {"name": "ammoniacal-solution", "default_temperature": -50},
            "fusion-plasma": {"name": "fusion-plasma", "default_temperature": 1000000},
        },
        "tile": {
            "water": {"name": "water", "fluid": "water"},
            "lava": {"name": "lava", "fluid": "lava"},
            "ammoniacal-ocean": {"name": "ammoniacal-ocean", "fluid": "ammoniacal-solution"},
        },
        "reactor": {
            "nuclear-reactor": {"name": "nuclear-reactor", "consumption": "40MW", "energy_source": {"type": "burner", "fuel_categories": ["nuclear"]}},
        },
        "fusion-reactor": {
            "fusion-reactor": {"name": "fusion-reactor", "power_input": "10MW", "max_fluid_usage": 4, "energy_source": {"type": "electric"}},
        },
        "fusion-generator": {
            "fusion-generator": {
                "name": "fusion-generator",
                "max_fluid_usage": 2,
                "max_power_output": "50MW",
                "input_fluid_box": {"filter": "fusion-plasma"},
                "energy_source": {"type": "electric"},
            },
        },
        "agricultural-tower": {
            "agricultural-tower": {"name": "agricultural-tower", "energy_usage": "100kW", "energy_source": {"type": "electric"}},
        },
        "asteroid-collector": {
            "asteroid-collector": {"name": "asteroid-collector", "passive_energy_usage": "60kW", "energy_source": {"type": "electric"}},
        },
        "lightning-attractor": {
            "lightning-rod": {"name": "lightning-rod", "energy_source": {"type": "electric"}},
        },
        "thruster": {
            "thruster": {"name": "thruster", "fuel_fluid_box": {"filter": "water"}},
        },
        "recipe": {},
        "technology": {},
    }
    save_state = {
        "game_tick": 60,
        "active_mods": {"base": "2.1.28", "space-age": "2.1.28", "recycler": "2.1.28"},
        "startup_settings": {},
        "forces": {"player": {"name": "player", "players": [], "technologies": {}, "recipes": {}}},
    }
    raw_path = tmp_path / "data-raw-dump.json"
    state_path = tmp_path / "save-state.json"
    raw_path.write_text(json.dumps(data_raw), encoding="utf-8")
    state_path.write_text(json.dumps(save_state), encoding="utf-8")

    mig = {"source_version": "2.0.20", "target_version": "2.1.28", "compat": "auto", "has_notable_changes": False}
    db_path = build_sqlite_db(
        header=header,
        resolved_mods=resolved,
        data_raw_path=raw_path,
        save_state_path=state_path,
        locale_dir=None,
        icons_dir=None,
        db_path=tmp_path / "game_data.sqlite",
        migration_report=mig,
        target_factorio_version="2.1.28",
    )
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        assert json.loads(meta["pumpable_fluids_json"]) == ["ammoniacal-solution", "lava", "water"]
        assert meta["target_factorio_version"] == "2.1.28"
        assert json.loads(meta["migration_report_json"])["source_version"] == "2.0.20"

        item_names = {r["name"] for r in conn.execute("SELECT name FROM items WHERE kind = 'item'")}
        assert "space-platform-starter-pack" in item_names

        machs = {r["name"]: dict(r) for r in conn.execute("SELECT * FROM machines")}
        assert machs["nuclear-reactor"]["energy_usage_w"] == pytest.approx(40e6)
        assert machs["fusion-reactor"]["energy_usage_w"] == pytest.approx(10e6)
        assert machs["fusion-reactor"]["fluid_usage_per_tick"] == pytest.approx(4.0)
        assert machs["fusion-generator"]["max_power_output_w"] == pytest.approx(50e6)
        assert machs["fusion-generator"]["input_fluid_filter"] == "fusion-plasma"
        assert machs["agricultural-tower"]["energy_usage_w"] == pytest.approx(100e3)
        assert machs["asteroid-collector"]["energy_usage_w"] == pytest.approx(60e3)
        assert "lightning-rod" in machs
        assert "thruster" in machs

        mod_rows = {r["name"]: (r["version"], r["requested_version"]) for r in conn.execute("SELECT name, version, requested_version FROM mods")}
        assert mod_rows["space-age"] == ("2.1.28", "2.0.20")
        assert mod_rows["recycler"] == ("2.1.28", None)
    finally:
        conn.close()
