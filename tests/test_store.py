"""Unit tests for the unified single-source-of-truth Store and central WebP IconRegistry."""

from __future__ import annotations

import json
from pathlib import Path

from PIL import Image

from factorio_explorer.extract.db_builder import DB_SCHEMA_VERSION, build_sqlite_db
from factorio_explorer.extract.mod_resolver import ModOptions
from factorio_explorer.extract.save_header import ModSpec, ResolvedMod, SaveHeader
from factorio_explorer.extract.store import (
    EXPORTER_SCHEMA_VERSION,
    Store,
    slugify_save,
    store_matches_save,
    write_store_meta,
)
from factorio_explorer.site.icons import IconRegistry, publish_shared_icons


def _make_png(path: Path, rgba: tuple[int, int, int, int] = (200, 140, 40, 255)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (64, 64), rgba).save(path, format="PNG")


def test_slugify_and_store_freshness_checks(tmp_path: Path) -> None:
    assert slugify_save("MyFactory.zip") == "myfactory"
    assert slugify_save("0034 - Py Multiplayer 2026-12-10.zip") == "0034-py-multiplayer-2026-12-10"

    save_fp = tmp_path / "MyFactory.zip"
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    store = Store.for_save(tmp_path / "data", save_fp)
    store.world_dir.mkdir(parents=True)
    store.data_raw_path.write_text(json.dumps({"item": {}, "recipe": {}, "technology": {}}), encoding="utf-8")
    store.save_state_path.write_text(
        json.dumps({"game_tick": 60, "active_mods": {"base": "2.1.25"}, "startup_settings": {}, "forces": {"player": {"name": "player", "players": [], "research_progress": 0, "technologies": {}, "recipes": {}}}}),
        encoding="utf-8",
    )
    store.world_meta_path.write_text(json.dumps({"schema_version": 1, "surfaces": []}), encoding="utf-8")

    mod = ModSpec(name="base", version=(2, 1, 25), crc=1)
    header = SaveHeader(
        save_path=save_fp,
        source_member="level.dat0",
        map_version=(2, 1, 25, 0),
        loaded_from=(2, 1, 25, 0),
        raw_version_prefix=b"",
        campaign="",
        scenario="freeplay",
        base_mod="base",
        mods=[mod],
        startup_settings={},
        raw_startup_settings=b"",
    )
    build_sqlite_db(
        header=header,
        resolved_mods=[ResolvedMod(spec=mod, source="builtin", path=tmp_path)],
        data_raw_path=store.data_raw_path,
        save_state_path=store.save_state_path,
        locale_dir=None,
        icons_dir=None,
        db_path=store.db_path,
    )

    st = save_fp.stat()
    write_store_meta(
        store,
        {
            "exporter_schema_version": EXPORTER_SCHEMA_VERSION,
            "db_schema_version": DB_SCHEMA_VERSION,
            "save_path": str(save_fp.resolve()),
            "save_size": st.st_size,
            "save_mtime_ns": st.st_mtime_ns,
            "area": "entities",
            "pad_chunks": 2,
            "include_trees": True,
            "force_name": "player",
            "mods_hash": header.mods_hash,
        },
    )

    assert store_matches_save(store, save_fp) is True
    assert store_matches_save(store, save_fp, area="all") is False
    assert store_matches_save(store, save_fp, include_trees=False) is False
    assert store_matches_save(store, save_fp, mod_options=ModOptions(compat="best-effort")) is False
    assert store_matches_save(store, save_fp, mod_options=ModOptions(compat="auto", disable_mods=("foo",))) is False

    # Mutating save size invalidates freshness immediately
    save_fp.write_bytes(b"PK\x05\x06" + b"\x00" * 24)
    assert store_matches_save(store, save_fp) is False


def test_icon_registry_deduplication_and_webp_cache(tmp_path: Path) -> None:
    raw_icons = tmp_path / "raw_icons"
    _make_png(raw_icons / "item" / "iron-plate.png", (180, 190, 200, 255))
    _make_png(raw_icons / "virtual-signal" / "signal-A.png", (240, 80, 80, 255))
    _make_png(raw_icons / "technology" / "automation.png", (250, 200, 50, 255))

    reg = IconRegistry(raw_icons)
    assert reg.register_raw_rel("item/iron-plate.png") == "item/iron-plate.webp"
    # Map 'recipe' fallback resolves to item/iron-plate.webp without duplicating file
    assert reg.resolve_and_register("recipe", "iron-plate") == "item/iron-plate.webp"
    # Virtual signal maps cleanly to virtual-signal/
    assert reg.resolve_and_register("virtual", "signal-A") == "virtual-signal/signal-A.webp"
    assert reg.register_raw_rel("technology/automation.png") == "technology/automation.webp"
    assert len(reg.entries) == 3

    cache_root = tmp_path / "icon_cache"
    dest_dir = tmp_path / "public" / "assets" / "immutable" / "icons" / "abc123"
    count = publish_shared_icons(
        src_icons_dir=raw_icons,
        icon_cache_root=cache_root,
        mods_hash="abc123",
        dest_icons_dir=dest_dir,
        entries=reg.entries,
    )
    assert count == 3
    assert (dest_dir / "item" / "iron-plate.webp").is_file()
    assert (dest_dir / "virtual-signal" / "signal-A.webp").is_file()
    assert (dest_dir / "technology" / "automation.webp").is_file()
    # Verify cached in icon_cache for instant reuse
    assert (cache_root / "abc123" / "item" / "iron-plate.webp").is_file()
