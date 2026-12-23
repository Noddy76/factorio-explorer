"""Unit tests for shared atlas packer, tech icon capping, SSR nav HTML, and offline Tech layout baker."""

from __future__ import annotations

from pathlib import Path
import shutil
import sys

import pytest
from PIL import Image

from factorio_explorer import resources
from factorio_explorer.progress import NullProgress
from factorio_explorer.site.atlas import ShelfAtlasPacker, pack_icon_atlas
from factorio_explorer.site.icons import MAX_TECH_ICON_DIM, publish_shared_icons
from factorio_explorer.site.nav import SURFACES, render_site_nav_html
from factorio_explorer.tech.layout_baker import bake_tech_layouts


def test_pack_icon_atlas_downscales_preserving_aspect(tmp_path: Path) -> None:
    src = tmp_path / "src"
    src.mkdir()
    big_sq = src / "big.png"
    small_sq = src / "small.png"
    wide_rect = src / "wide.png"
    Image.new("RGBA", (256, 256), (255, 0, 0, 255)).save(big_sq, format="PNG")
    Image.new("RGBA", (64, 64), (0, 255, 0, 255)).save(small_sq, format="PNG")
    Image.new("RGBA", (200, 100), (0, 0, 255, 255)).save(wide_rect, format="PNG")

    out_dir = tmp_path / "atlas"
    manifest = pack_icon_atlas(
        {"technology/big.webp": big_sq, "item/small.webp": small_sq, "technology/wide.webp": wide_rect},
        out_dir,
        icon_size=96,
        page_size=512,
        pad=2,
    )
    assert manifest["pages"] == ["icons-0.webp"]
    assert (out_dir / "icons-0.webp").is_file()
    assert manifest["icons"]["technology/big.webp"]["w"] == 96
    assert manifest["icons"]["technology/big.webp"]["h"] == 96
    assert manifest["icons"]["item/small.webp"]["w"] == 64
    assert manifest["icons"]["item/small.webp"]["h"] == 64
    assert manifest["icons"]["technology/wide.webp"]["w"] == 96
    assert manifest["icons"]["technology/wide.webp"]["h"] == 48

    # Verify ShelfAtlasPacker builds LOD pages cleanly when build_lod=True
    packer = ShelfAtlasPacker(page_size=256, pad=2, build_lod=True)
    entries = packer.pack_all([("a", Image.new("RGBA", (32, 32), (10, 20, 30, 255)), {})])
    assert entries["a"]["p"] == 0
    assert len(packer.pages) == 1 and len(packer.lod_pages) == 1
    assert packer.lod_pages[0].size == (128, 128)


def test_publish_shared_icons_caps_technology_icons_to_128px(tmp_path: Path) -> None:
    raw = tmp_path / "raw_icons"
    (raw / "technology").mkdir(parents=True)
    (raw / "item").mkdir(parents=True)
    Image.new("RGBA", (256, 256), (255, 180, 40, 255)).save(raw / "technology" / "big-tech.png", format="PNG")
    Image.new("RGBA", (256, 128), (120, 220, 80, 255)).save(raw / "technology" / "wide-tech.png", format="PNG")
    Image.new("RGBA", (256, 256), (90, 130, 220, 255)).save(raw / "item" / "big-item.png", format="PNG")

    cache_root = tmp_path / "cache"
    dest_dir = tmp_path / "dest"
    # Seed a legacy unresized 256x256 cached technology icon (no meta file) to verify auto-invalidation
    stale_cache = cache_root / "mods1" / "technology" / "big-tech.webp"
    stale_cache.parent.mkdir(parents=True)
    Image.new("RGBA", (256, 256), (255, 0, 0, 255)).save(stale_cache, format="WEBP")

    count = publish_shared_icons(
        src_icons_dir=raw,
        icon_cache_root=cache_root,
        mods_hash="mods1",
        dest_icons_dir=dest_dir,
        entries={
            "technology/big-tech.webp": "technology/big-tech.png",
            "technology/wide-tech.webp": "technology/wide-tech.png",
            "item/big-item.webp": "item/big-item.png",
        },
    )
    assert count == 3

    with Image.open(dest_dir / "technology" / "big-tech.webp") as im:
        assert im.size == (MAX_TECH_ICON_DIM, MAX_TECH_ICON_DIM)
    with Image.open(dest_dir / "technology" / "wide-tech.webp") as im:
        assert im.size == (MAX_TECH_ICON_DIM, MAX_TECH_ICON_DIM // 2)
    with Image.open(dest_dir / "item" / "big-item.webp") as im:
        assert im.size == (256, 256)


def test_render_site_nav_html_matches_all_surfaces() -> None:
    for surface in SURFACES:
        html = render_site_nav_html(surface)
        assert 'class="site-nav-menu-btn"' in html
        assert 'id="fe-site-nav-menu"' in html
        assert html.count('aria-current="page"') == 1


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")
def test_bake_tech_layouts_reduced_raw_and_cache(tmp_path: Path) -> None:
    # 1. Tree with NO transitively redundant edges -> same_as_reduced=True
    clean_techs = {
        "a": {"n": "a", "pre": [], "dep": ["b"], "ord": "a", "h": 0},
        "b": {"n": "b", "pre": ["a"], "dep": ["c"], "ord": "b", "h": 0},
        "c": {"n": "c", "pre": ["b"], "dep": [], "ord": "c", "h": 0},
    }
    cache_dir = tmp_path / "layout_cache"
    res1 = bake_tech_layouts(clean_techs, cache_dir=cache_dir)
    assert res1["same_as_reduced"] is True
    assert "LR" in res1 and "TB" in res1
    assert "LR_raw" not in res1 and "TB_raw" not in res1
    assert set(res1["LR"]["nodes"].keys()) == {"a", "b", "c"}
    assert len(res1["LR"]["edges"]) == 2
    assert res1["LR"]["nodes"]["a"][0] < res1["LR"]["nodes"]["b"][0] < res1["LR"]["nodes"]["c"][0]
    assert res1["TB"]["nodes"]["a"][1] < res1["TB"]["nodes"]["b"][1] < res1["TB"]["nodes"]["c"][1]

    # Cache file written and reused cleanly
    cache_files = list(cache_dir.glob("layouts.*.json"))
    assert len(cache_files) == 1
    res2 = bake_tech_layouts(clean_techs, cache_dir=cache_dir)
    assert res2 == res1

    # 2. Tree WITH a transitively redundant edge (a -> c alongside a -> b -> c) -> same_as_reduced=False
    redundant_techs = {
        "a": {"n": "a", "pre": [], "dep": ["b", "c"], "ord": "a", "h": 0},
        "b": {"n": "b", "pre": ["a"], "dep": ["c"], "ord": "b", "h": 0},
        "c": {"n": "c", "pre": ["a", "b"], "dep": [], "ord": "c", "h": 0},
    }
    res_red = bake_tech_layouts(redundant_techs, cache_dir=cache_dir)
    assert res_red is not None
    assert res_red["same_as_reduced"] is False
    assert len(res_red["LR"]["edges"]) == 2
    assert len(res_red["LR_raw"]["edges"]) == 3
    assert len(res_red["TB_raw"]["edges"]) == 3


def test_bake_tech_layouts_falls_back_gracefully_without_node(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    techs = {
        "a": {"n": "a", "pre": [], "dep": ["b"], "ord": "a", "h": 0},
        "b": {"n": "b", "pre": ["a"], "dep": [], "ord": "b", "h": 0},
    }
    logs: list[tuple[str | None, str]] = []

    class CaptureLog(NullProgress):
        def log(self, line: str, *, step_id: str | None = None) -> None:
            logs.append((step_id, line))

    monkeypatch.setattr(shutil, "which", lambda _cmd: None)
    res = bake_tech_layouts(techs, cache_dir=tmp_path / "cache", progress=CaptureLog())
    assert res is None
    assert any(sid == "build.tech" and "Node.js" in msg for sid, msg in logs)


def test_resources_package_root_supports_pyinstaller_meipass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert resources.web_root().is_dir()
    assert (resources.vendor_dir() / "dagre.min.js").is_file()
    assert (resources.exporter_mod_dir() / "control.lua").is_file()

    fake_bundle = tmp_path / "meipass"
    (fake_bundle / "factorio_explorer" / "web" / "shared" / "vendor").mkdir(parents=True)
    (fake_bundle / "factorio_explorer" / "extract" / "exporter_mod").mkdir(parents=True)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(fake_bundle), raising=False)
    assert resources.is_frozen() is True
    assert resources.package_root() == fake_bundle / "factorio_explorer"
    assert resources.web_root() == fake_bundle / "factorio_explorer" / "web"
    assert resources.exporter_mod_dir() == fake_bundle / "factorio_explorer" / "extract" / "exporter_mod"
