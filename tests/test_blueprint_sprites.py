"""Unit and integration tests for the unlocked Flow Builder Blueprint Sprite Atlas baker."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from PIL import Image

from factorio_explorer.extract.db_builder import build_sqlite_db
from factorio_explorer.extract.save_header import ModSpec, ResolvedMod, SaveHeader
from factorio_explorer.extract.store import Store
from factorio_explorer.recipes.blueprint_sprites import (
    bake_blueprint_sprites,
    collect_unlocked_blueprint_entities,
)

_TEST_STORE_ENV = os.environ.get("FACTORIO_EXPLORER_TEST_STORE")
GRANT_STORE = Store(root=Path(_TEST_STORE_ENV)) if _TEST_STORE_ENV else Store(root=Path("/nonexistent/store"))
_ENV_FACTORIO_DIR = os.environ.get("FACTORIO_DIR")
FACTORIO_DIR = Path(_ENV_FACTORIO_DIR) if _ENV_FACTORIO_DIR else Path("/nonexistent/factorio")


def test_bake_blueprint_sprites_synthetic_and_caching(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    gfx_dir = factorio_dir / "data" / "base" / "graphics"
    gfx_dir.mkdir(parents=True)
    # Minimal 64x64 machine sprite and 64x64 pipe sprite
    Image.new("RGBA", (64, 64), (210, 140, 40, 255)).save(gfx_dir / "asm.png", format="PNG")
    Image.new("RGBA", (64, 64), (100, 180, 230, 255)).save(gfx_dir / "pipe.png", format="PNG")

    save_fp = tmp_path / "mini.zip"
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 18)
    base_mod = ModSpec(name="base", version=(2, 1, 25), crc=0x1111)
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

    data_raw = {
        "item": {
            "asm-1": {"stack_size": 50, "place_result": "asm-1"},
            "asm-locked": {"stack_size": 50, "place_result": "asm-locked"},
            "pipe": {"stack_size": 100, "place_result": "pipe"},
        },
        "assembling-machine": {
            "asm-1": {
                "crafting_speed": 1.0,
                "crafting_categories": ["crafting"],
                "collision_box": [[-1.2, -1.2], [1.2, 1.2]],
                "energy_usage": "75kW",
                "energy_source": {"type": "electric"},
                "graphics_set": {
                    "animation": {
                        "filename": "__base__/graphics/asm.png",
                        "width": 64,
                        "height": 64,
                    }
                },
            },
            "asm-locked": {
                "crafting_speed": 2.0,
                "crafting_categories": ["crafting"],
                "collision_box": [[-1.2, -1.2], [1.2, 1.2]],
                "energy_usage": "150kW",
                "energy_source": {"type": "electric"},
                "graphics_set": {
                    "animation": {
                        "filename": "__base__/graphics/asm.png",
                        "width": 64,
                        "height": 64,
                    }
                },
            },
        },
        "pipe": {
            "pipe": {
                "collision_box": [[-0.1, -0.1], [0.1, 0.1]],
                "pictures": {
                    "straight_vertical_single": {
                        "filename": "__base__/graphics/pipe.png",
                        "width": 64,
                        "height": 64,
                    }
                },
            }
        },
        "recipe": {
            "asm-1": {"ingredients": [], "results": [{"type": "item", "name": "asm-1", "amount": 1}]},
            "asm-locked": {"enabled": False, "ingredients": [], "results": [{"type": "item", "name": "asm-locked", "amount": 1}]},
            "pipe": {"ingredients": [], "results": [{"type": "item", "name": "pipe", "amount": 1}]},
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
                    "asm-1": {"enabled": True, "hidden": False},
                    "asm-locked": {"enabled": False, "hidden": False},
                    "pipe": {"enabled": True, "hidden": False},
                },
            }
        },
    }
    raw_fp = tmp_path / "data-raw-dump.json"
    state_fp = tmp_path / "save-state.json"
    raw_fp.write_text(json.dumps(data_raw), encoding="utf-8")
    state_fp.write_text(json.dumps(save_state), encoding="utf-8")
    db_fp = build_sqlite_db(
        header=header,
        resolved_mods=[ResolvedMod(spec=base_mod, source="builtin", path=factorio_dir / "data" / "base")],
        data_raw_path=raw_fp,
        save_state_path=state_fp,
        locale_dir=None,
        icons_dir=None,
        db_path=tmp_path / "game_data.sqlite",
    )

    entities, _, _ = collect_unlocked_blueprint_entities(db_fp)
    assert "asm-1" in entities
    assert "pipe" in entities
    assert "asm-locked" not in entities

    # Graceful None when factorio_dir missing
    assert bake_blueprint_sprites(db_fp, raw_fp, tmp_path / "missing-dir", tmp_path / "cache") is None

    res1 = bake_blueprint_sprites(db_fp, raw_fp, factorio_dir, tmp_path / "cache")
    assert res1 is not None
    assert res1.baked_entities == 2
    assert len(res1.entity_pages) >= 1
    assert len(res1.entity_lod_pages) == len(res1.entity_pages)
    manifest = json.loads(res1.manifest_path.read_text(encoding="utf-8"))
    assert "asm-1" in manifest["entity_variants"]
    assert "pipe" in manifest["entity_variants"]
    assert "asm-locked" not in manifest["entity_variants"]

    # Second run hits cache cleanly
    res2 = bake_blueprint_sprites(db_fp, raw_fp, factorio_dir, tmp_path / "cache")
    assert res2 is not None
    assert res2.cache_hash == res1.cache_hash
    assert res2.manifest_path == res1.manifest_path


@pytest.mark.skipif(
    not (GRANT_STORE.db_path.is_file() and GRANT_STORE.data_raw_path.is_file() and FACTORIO_DIR.is_dir()),
    reason="Set FACTORIO_EXPLORER_TEST_STORE and FACTORIO_DIR to run real-save blueprint sprite tests",
)
def test_bake_blueprint_sprites_grantpyshort(tmp_path: Path) -> None:
    res = bake_blueprint_sprites(
        GRANT_STORE.db_path,
        GRANT_STORE.data_raw_path,
        FACTORIO_DIR,
        tmp_path / "bp_cache",
    )
    assert res is not None
    assert res.baked_entities >= 60
    assert len(res.entity_pages) >= 1
    manifest = json.loads(res.manifest_path.read_text(encoding="utf-8"))
    assert "transport-belt" in manifest["entity_variants"]
    assert "pipe" in manifest["entity_variants"]
    assert "pipe-to-ground" in manifest["entity_variants"]
    assert "medium-electric-pole" in manifest["entity_variants"]
    assert "smelter-mk01" in manifest["entity_variants"]
