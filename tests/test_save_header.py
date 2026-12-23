"""Tests for Factorio 2.0/2.1 binary save header parsing and mod resolution."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from factorio_explorer.extract.save_header import parse_save_header, resolve_mod_sources, resolve_mods

_ENV_TEST_SAVE = os.environ.get("FACTORIO_EXPLORER_TEST_SAVE")
TEST_SAVE = Path(_ENV_TEST_SAVE) if _ENV_TEST_SAVE else None
_ENV_FACTORIO_DIR = os.environ.get("FACTORIO_DIR")
TEST_FACTORIO_DIR = Path(_ENV_FACTORIO_DIR) if _ENV_FACTORIO_DIR else None


@pytest.mark.skipif(
    not (TEST_SAVE and TEST_SAVE.is_file()),
    reason="Set FACTORIO_EXPLORER_TEST_SAVE to run live save header tests",
)
def test_parse_live_save_header() -> None:
    assert TEST_SAVE is not None
    header = parse_save_header(TEST_SAVE)
    assert header.base_mod == "base"
    assert header.map_version[:2] == (2, 1)
    mod_names = {m.name for m in header.mods}
    assert "base" in mod_names
    assert len(header.mods_hash) == 12


@pytest.mark.skipif(
    not (TEST_SAVE and TEST_SAVE.is_file() and TEST_FACTORIO_DIR and TEST_FACTORIO_DIR.is_dir()),
    reason="Set FACTORIO_EXPLORER_TEST_SAVE and FACTORIO_DIR to run live mod resolution tests",
)
def test_resolve_mods_and_sources() -> None:
    assert TEST_SAVE is not None and TEST_FACTORIO_DIR is not None
    header = parse_save_header(TEST_SAVE)
    resolved = resolve_mods(header, TEST_FACTORIO_DIR)
    assert len(resolved) == len(header.mods)
    by_name = {rm.spec.name: rm for rm in resolved}
    assert by_name["base"].source == "builtin"

    active_mods = {m.name: m.version_str for m in header.mods}
    sources = resolve_mod_sources(active_mods, TEST_FACTORIO_DIR)
    assert "core" in sources
    assert "base" in sources
