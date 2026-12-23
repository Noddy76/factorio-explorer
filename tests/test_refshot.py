"""Unit tests for the Factorio 2.1 direct reference screenshot helper."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from PIL import Image

from factorio_explorer.map.benchmark import compare_images, compute_ssim
from factorio_explorer.map.refshot import (
    _render_config_lua,
    _stage_refshot_mod,
    build_shot_specs,
    parse_patch_spec,
)


def test_parse_patch_spec_and_build_shots() -> None:
    assert parse_patch_spec("concrete_road:-346.5,237") == ("concrete_road", -346.5, 237.0)
    with pytest.raises(ValueError):
        parse_patch_spec("missing_colon")
    with pytest.raises(ValueError):
        parse_patch_spec(":10,20")

    shots = build_shot_specs([("hub", 10.0, -20.0)], [64.0, 16.0, 4.0], width=800, height=600)
    assert [s.name for s in shots] == ["hub_z64", "hub_z16", "hub_z4"]
    assert [s.zoom for s in shots] == [2.0, 0.5, 0.125]
    assert shots[0].width == 800 and shots[0].height == 600


def test_stage_refshot_mod_writes_valid_lua_and_info(tmp_path: Path) -> None:
    shots = build_shot_specs([("shore", 434.0, -922.0)], [32.0, 8.0])
    lua = _render_config_lua(shots)
    assert 'name = "shore_z32"' in lua
    assert "zoom = 1.000000" in lua
    assert "zoom = 0.250000" in lua

    mod_dir = _stage_refshot_mod(tmp_path, "2.1", shots)
    info = json.loads((mod_dir / "info.json").read_text(encoding="utf-8"))
    assert info["name"] == "factory-map-refshot"
    assert info["factorio_version"] == "2.1"
    assert (mod_dir / "config.lua").is_file()
    ctrl = (mod_dir / "control.lua").read_text(encoding="utf-8")
    assert "game.take_screenshot" in ctrl
    assert "set_wait_for_screenshots_to_finish" in ctrl


def test_benchmark_ssim_and_mae() -> None:
    a = Image.new("RGB", (64, 64), (100, 120, 140))
    b = Image.new("RGB", (64, 64), (100, 120, 140))
    c = Image.new("RGB", (64, 64), (20, 20, 20))
    assert compute_ssim(a, b) == pytest.approx(1.0, abs=1e-4)
    m_same = compare_images(a, b)
    assert m_same["mae"] == 0.0 and m_same["ssim"] == pytest.approx(1.0, abs=1e-4)
    m_diff = compare_images(a, c)
    assert m_diff["mae"] == pytest.approx(100.0, abs=0.1)
    assert 0.0 <= m_diff["ssim"] < 0.6

