"""Unit tests for Factorio 2.1 hybrid 64px sprite baker and WebP atlas packer."""

from __future__ import annotations

import json
from pathlib import Path

from PIL import Image

from factorio_explorer.map.sprite_baker import bake_atlases, normalize_color


def _make_png(path: Path, size: tuple[int, int], rgba: tuple[int, int, int, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", size, rgba).save(path, format="PNG")


def test_normalize_color_scales_both_ranges() -> None:
    assert normalize_color([255, 128, 0]) == (1.0, 128 / 255.0, 0.0, 1.0)
    assert normalize_color({"r": 0.5, "g": 0.25, "b": 1.0, "a": 0.5}) == (0.5, 0.25, 1.0, 0.5)
    assert normalize_color([0, 0, 0, 255]) == (0.0, 0.0, 0.0, 1.0)


def test_bake_atlases_covers_21_graphics_patterns(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    icons_dir = tmp_path / "icons"
    cache_root = tmp_path / "atlas_cache"

    # Synthetic sprite sheets in data/base/graphics/
    _make_png(base_dir / "graphics" / "asm-base.png", (64, 64), (200, 200, 200, 255))
    _make_png(base_dir / "graphics" / "asm-mask.png", (64, 64), (255, 255, 255, 255))
    _make_png(base_dir / "graphics" / "chest-door.png", (128, 64), (80, 140, 220, 255))
    _make_png(base_dir / "graphics" / "beacon.png", (96, 96), (120, 220, 120, 255))
    _make_png(base_dir / "graphics" / "gen-n.png", (64, 128), (180, 100, 60, 255))
    _make_png(base_dir / "graphics" / "gen-e.png", (128, 64), (60, 100, 180, 255))
    _make_png(base_dir / "graphics" / "belt.png", (128, 128 * 12), (240, 200, 40, 255))
    # 4-column underground-belt hood sheet with distinct colors per column (0=N, 1=E, 2=S, 3=W)
    ug_sheet = Image.new("RGBA", (128 * 4, 128 * 2), (0, 0, 0, 0))
    col_colors = [(255, 0, 0, 255), (0, 255, 0, 255), (0, 0, 255, 255), (255, 255, 0, 255)]
    for row_idx in range(2):
        for col_idx, rgba in enumerate(col_colors):
            ug_sheet.paste(Image.new("RGBA", (128, 128), rgba), (col_idx * 128, row_idx * 128))
    ug_sheet.save(base_dir / "graphics" / "ug-hood.png", format="PNG")
    _make_png(base_dir / "graphics" / "splitter-n.png", (128, 64), (160, 160, 170, 255))
    _make_png(base_dir / "graphics" / "pipe-v.png", (128, 128), (150, 150, 160, 255))
    _make_png(base_dir / "graphics" / "loco-0.png", (128, 128), (220, 60, 60, 255))
    _make_png(base_dir / "graphics" / "rail-base.png", (128, 128), (110, 100, 90, 255))
    _make_png(base_dir / "graphics" / "rail-metal.png", (128, 128), (200, 205, 210, 255))
    _make_png(base_dir / "graphics" / "robot.png", (64 * 4, 64 * 4), (100, 170, 230, 255))
    _make_png(base_dir / "graphics" / "grass.png", (256, 256), (60, 120, 50, 255))
    _make_png(icons_dir / "entity" / "mystery-entity.png", (64, 64), (250, 200, 40, 255))
    _make_png(icons_dir / "item" / "iron-plate.png", (64, 64), (190, 195, 205, 255))

    data_raw = {
        "assembling-machine": {
            "py-asm": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "graphics_set": {
                    "animation": {
                        "layers": [
                            {
                                "filename": "__base__/graphics/asm-base.png",
                                "size": 64,
                                # Omitted scale defaults to 1.0 (32 px/tile -> 2x2 tiles)
                                "shift": [0.0, -0.25],
                            },
                            {
                                "filename": "__base__/graphics/asm-mask.png",
                                "width": 64,
                                "height": 64,
                                "tint": {"r": 1.0, "g": 0.0, "b": 0.0, "a": 0.5},
                                "shift": [0.0, -0.25],
                            },
                        ]
                    }
                },
            }
        },
        "logistic-container": {
            "requester-chest": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "robot_door": {
                    "animation": {
                        "filename": "__base__/graphics/chest-door.png",
                        "width": 64,
                        "height": 64,
                        "scale": 0.5,
                        "frame_count": 2,
                    }
                },
            }
        },
        "beacon": {
            "beacon": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "graphics_set": {
                    "animation_list": [
                        {
                            "always_draw": True,
                            "animation": {
                                "filename": "__base__/graphics/beacon.png",
                                "size": 96,
                                "scale": 0.5,
                            },
                        }
                    ]
                },
            }
        },
        "generator": {
            "steam-engine": {
                "selection_box": [[-1.5, -2.5], [1.5, 2.5]],
                "pictures": {
                    "north": {"animation": {"filename": "__base__/graphics/gen-n.png", "width": 64, "height": 128, "scale": 0.5}},
                    "east": {"animation": {"filename": "__base__/graphics/gen-e.png", "width": 128, "height": 64, "scale": 0.5}},
                },
            }
        },
        "transport-belt": {
            "transport-belt": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "belt_animation_set": {
                    "animation_set": {
                        "filename": "__base__/graphics/belt.png",
                        "size": 128,
                        "scale": 0.5,
                        "frame_count": 1,
                        "direction_count": 12,
                    }
                },
            }
        },
        "underground-belt": {
            "underground-belt": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "belt_animation_set": {
                    "animation_set": {
                        "filename": "__base__/graphics/belt.png",
                        "size": 128,
                        "scale": 0.5,
                        "frame_count": 1,
                        "direction_count": 12,
                    }
                },
                "structure": {
                    "direction_out": {
                        "sheet": {"filename": "__base__/graphics/ug-hood.png", "width": 128, "height": 128, "y": 0, "scale": 0.5}
                    },
                    "direction_in": {
                        "sheet": {"filename": "__base__/graphics/ug-hood.png", "width": 128, "height": 128, "y": 128, "scale": 0.5}
                    },
                },
            }
        },
        "splitter": {
            "splitter": {
                "selection_box": [[-1.0, -0.5], [1.0, 0.5]],
                "belt_animation_set": {
                    "animation_set": {
                        "filename": "__base__/graphics/belt.png",
                        "size": 128,
                        "scale": 0.5,
                        "frame_count": 1,
                        "direction_count": 12,
                    }
                },
                "structure": {
                    "north": {"filename": "__base__/graphics/splitter-n.png", "width": 128, "height": 64, "scale": 0.5},
                    "east": {"filename": "__base__/graphics/splitter-n.png", "width": 128, "height": 64, "scale": 0.5},
                    "south": {"filename": "__base__/graphics/splitter-n.png", "width": 128, "height": 64, "scale": 0.5},
                    "west": {"filename": "__base__/graphics/splitter-n.png", "width": 128, "height": 64, "scale": 0.5},
                },
            }
        },
        "pipe": {
            "pipe": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "pictures": {
                    "straight_vertical_single": {"filename": "__base__/graphics/pipe-v.png", "size": 128, "scale": 0.5},
                    "straight_vertical": {"filename": "__base__/graphics/pipe-v.png", "size": 128, "scale": 0.5},
                },
            }
        },
        "locomotive": {
            "locomotive": {
                "selection_box": [[-1, -3], [1, 3]],
                "pictures": {
                    "rotated": {
                        "filenames": ["__base__/graphics/loco-0.png"],
                        "width": 64,
                        "height": 64,
                        "line_length": 2,
                        "lines_per_file": 2,
                        "direction_count": 4,
                        "scale": 0.5,
                    }
                },
            }
        },
        "straight-rail": {
            "straight-rail": {
                "selection_box": [[-1, -1], [1, 1]],
                "pictures": {
                    "north": {
                        "stone_path": {"filename": "__base__/graphics/rail-base.png", "size": 128, "scale": 0.5},
                        "metals": {"filename": "__base__/graphics/rail-metal.png", "size": 128, "scale": 0.5},
                    }
                },
            }
        },
        "construction-robot": {
            "construction-robot": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "idle": {
                    "filename": "__base__/graphics/robot.png",
                    "width": 64,
                    "height": 64,
                    "line_length": 4,
                    "direction_count": 16,
                    "scale": 0.5,
                },
            }
        },
        "simple-entity-with-owner": {
            "mystery-entity": {
                "selection_box": [[-1.0, -1.0], [1.0, 1.0]],
            }
        },
        "tile": {
            "grass-1": {
                "map_color": [55, 90, 40],
                "variants": {
                    "main": [{"picture": "__base__/graphics/grass.png", "size": 4, "count": 1, "scale": 0.5}]
                },
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=icons_dir,
        placed_entities={
            "py-asm": "assembling-machine",
            "requester-chest": "logistic-container",
            "beacon": "beacon",
            "steam-engine": "generator",
            "transport-belt": "transport-belt",
            "underground-belt": "underground-belt",
            "splitter": "splitter",
            "pipe": "pipe",
            "locomotive": "locomotive",
            "straight-rail": "straight-rail",
            "construction-robot": "construction-robot",
            "mystery-entity": "simple-entity-with-owner",
        },
        placed_tiles={"grass-1"},
        referenced_icons={("item", "iron-plate")},
        cache_root=cache_root,
        mods_hash="abc123def456",
    )

    assert summary.baked_entities == 11
    assert summary.icon_fallback_entities == 1
    assert summary.tile_swatches == 1
    assert summary.icon_count == 1
    assert summary.entity_pages == 1

    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    # Verify default scale=1.0 -> 2x2 tiles for 64x64 sprite
    asm_sp = manifest["sprites"]["py-asm@default"]
    assert abs(asm_sp["ww"] - 2.0) < 0.05
    assert abs(asm_sp["wh"] - 2.0) < 0.05
    # Verify 2.1 generator north/east animation variants baked (not icon fallback!)
    assert "d0" in manifest["entity_variants"]["steam-engine"]
    assert "d4" in manifest["entity_variants"]["steam-engine"]
    assert manifest["sprites"]["steam-engine@d0"]["wh"] > manifest["sprites"]["steam-engine@d0"]["ww"]
    assert manifest["sprites"]["steam-engine@d4"]["ww"] > manifest["sprites"]["steam-engine@d4"]["wh"]
    # Verify 12-variant transport-belt, two-pass underground-belt (180deg out hood!), two-pass splitter, & pipe masks
    assert len(manifest["entity_variants"]["transport-belt"]) == 12
    assert "d0_i_base" in manifest["entity_variants"]["underground-belt"]
    assert "d0_i_top" in manifest["entity_variants"]["underground-belt"]
    assert "d0_o_base" in manifest["entity_variants"]["underground-belt"]
    assert "d0_o_top" in manifest["entity_variants"]["underground-belt"]
    # Verify d0_i_top uses col=0 (red) and d0_o_top uses col=2 (blue, 180deg opposite!)
    page0 = Image.open(summary.cache_dir / "sprites-0.webp").convert("RGBA")
    sp_in = manifest["sprites"]["underground-belt@d0_i_top"]
    sp_out = manifest["sprites"]["underground-belt@d0_o_top"]
    px_in = page0.getpixel((sp_in["x"] + sp_in["w"] // 2, sp_in["y"] + sp_in["h"] // 2))
    px_out = page0.getpixel((sp_out["x"] + sp_out["w"] // 2, sp_out["y"] + sp_out["h"] // 2))
    assert px_in[0] > 200 and px_in[2] < 50, f"Expected red col=0 for d0_i_top, got {px_in}"
    assert px_out[2] > 200 and px_out[0] < 50, f"Expected blue col=2 (180deg opposite) for d0_o_top, got {px_out}"
    assert "d0_base" in manifest["entity_variants"]["splitter"]
    assert "d0_top" in manifest["entity_variants"]["splitter"]
    assert "m0" in manifest["entity_variants"]["pipe"] and "m5" in manifest["entity_variants"]["pipe"]
    # Verify seamless 4x4 terrain tile swatch
    assert manifest["tiles"]["grass-1"]["n"] == 4
    assert manifest["tiles"]["grass-1"]["w"] == 256
    # Verify 64-angle rolling stock & 16-angle robot variants baked
    assert manifest["rolling_stock_angles"] == 64
    assert len(manifest["entity_variants"]["locomotive"]) == 64
    assert len(manifest["entity_variants"]["construction-robot"]) == 16
    assert "r0" in manifest["entity_variants"]["construction-robot"]
    # Verify two-pass rail layering (_base + _top)
    assert "d0_base" in manifest["entity_variants"]["straight-rail"]
    assert "d0_top" in manifest["entity_variants"]["straight-rail"]
    # Verify 64x64 icon atlas resolution
    assert manifest["icons"]["item:iron-plate"]["w"] == 64
    assert manifest["icons"]["item:iron-plate"]["h"] == 64
    # Verify fallback flag set on mystery-entity
    assert manifest["sprites"]["mystery-entity@default"]["fb"] is True
    # Verify WebP sprite + canvas icon atlases written (individual DOM icons are published centrally)
    assert (summary.cache_dir / "sprites-0.webp").is_file()
    assert (summary.cache_dir / "icons-0.webp").is_file()
    assert not (summary.cache_dir / "icons").exists()


def test_bake_tile_transitions_and_ore_variations(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    (base_dir / "graphics").mkdir(parents=True, exist_ok=True)
    cache_root = tmp_path / "atlas_cache"

    # Combined grayscale mask sheet matching Factorio transition-1.png geometry (2496x256)
    t1 = Image.new("L", (2496, 256), 0)
    # Mark top half of side row 0 (North edge) white at x=1152
    t1.paste(Image.new("L", (64, 32), 255), (1152, 0))
    # Mark inner_corner col 0 white at x=0
    t1.paste(Image.new("L", (64, 64), 200), (0, 0))
    t1.save(base_dir / "graphics" / "t1.png", format="PNG")

    # Split concrete mask & overlay sheets (4 dirs x 4 cols of 64x64)
    c_mask = Image.new("L", (256, 256), 0)
    c_mask.paste(Image.new("L", (256, 32), 255), (0, 0))
    c_mask.save(base_dir / "graphics" / "c-side-mask.png", format="PNG")
    _make_png(base_dir / "graphics" / "c-side-ov.png", (256, 256), (140, 140, 145, 255))

    # Water shoreline sheet (tile_height=2 for overlay & background, tile_height=1 for mask)
    wt = Image.new("RGBA", (2560, 2368), (0, 0, 0, 0))
    wt.paste(Image.new("RGBA", (64, 128), (100, 75, 45, 255)), (0, 1152))       # side overlay dir 0 (th=2)
    wt.paste(Image.new("RGBA", (64, 128), (60, 60, 65, 255)), (1024, 1152))     # side background dir 0 (th=2)
    wt.paste(Image.new("RGBA", (64, 32), (255, 255, 255, 255)), (2048, 1152))   # side mask dir 0 (th=1)
    wt.save(base_dir / "graphics" / "wt-concrete.png", format="PNG")

    # 8x8 seamless material_background (512x512) + 2-variation 4x4 natural tile (512x256) + water
    _make_png(base_dir / "graphics" / "concrete-bg.png", (512, 512), (110, 110, 110, 255))
    _make_png(base_dir / "graphics" / "dirt-main.png", (512, 256), (130, 95, 55, 255))
    _make_png(base_dir / "graphics" / "water4.png", (256, 256), (20, 80, 100, 255))

    # Resource 4x2 sheet (4 variation cols x 2 stage rows of 64x64) with transparent border + opaque-black glow sheet
    ore_sheet = Image.new("RGBA", (256, 128), (0, 0, 0, 0))
    glow_sheet = Image.new("RGBA", (256, 128), (0, 0, 0, 255))  # Opaque black bg like uranium-ore-glow.png!
    for r_idx in range(2):
        for c_idx in range(4):
            ore_sheet.paste(
                Image.new("RGBA", (40, 40), (40 + c_idx * 50, 80 + r_idx * 60, 100, 255)),
                (c_idx * 64 + 12, r_idx * 64 + 12),
            )
            glow_sheet.paste(
                Image.new("RGBA", (40, 40), (0, 200, 0, 255)),
                (c_idx * 64 + 12, r_idx * 64 + 12),
            )
    ore_sheet.save(base_dir / "graphics" / "ore.png", format="PNG")
    glow_sheet.save(base_dir / "graphics" / "ore-glow.png", format="PNG")

    data_raw = {
        "resource": {
            "test-ore": {
                "stage_counts": [5000, 500],
                "stages": {
                    "sheet": {
                        "filename": "__base__/graphics/ore.png",
                        "width": 64,
                        "height": 64,
                        "frame_count": 4,
                        "variation_count": 2,
                        "scale": 0.5,
                    }
                },
                "stages_effect": {
                    "sheet": {
                        "filename": "__base__/graphics/ore-glow.png",
                        "width": 64,
                        "height": 64,
                        "frame_count": 4,
                        "variation_count": 2,
                        "scale": 0.5,
                    }
                },
            }
        },
        "tile": {
            "water": {
                "layer": 3,
                "layer_group": "water",
                "effect": "water",
                "effect_color": [21, 147, 167],
                "variants": {
                    "empty_transitions": True,
                    "main": [{"picture": "__base__/graphics/water4.png", "size": 4, "count": 1, "scale": 0.5}],
                },
            },
            "dirt-1": {
                "layer": 19,
                "variants": {
                    "main": [{"picture": "__base__/graphics/dirt-main.png", "size": 4, "count": 2, "scale": 0.5}],
                    "transition": {
                        "spritesheet": "__base__/graphics/t1.png",
                        "layout": {
                            "scale": 0.5,
                            "count": 8,
                            "u_transition_count": 1,
                            "o_transition_count": 1,
                            "outer_corner_x": 576,
                            "side_x": 1152,
                            "u_transition_x": 1728,
                            "o_transition_x": 2304,
                            "mask": {"y_offset": 0},
                        },
                    },
                },
            },
            "concrete": {
                "layer": 13,
                "layer_group": "ground-artificial",
                "transition_overlay_layer_offset": 2,
                "variants": {
                    "material_background": {"picture": "__base__/graphics/concrete-bg.png", "count": 1, "scale": 0.5},
                    "transition": {
                        "mask_layout": {
                            "side": {"spritesheet": "__base__/graphics/c-side-mask.png", "count": 4, "scale": 0.5}
                        },
                        "overlay_layout": {
                            "side": {"spritesheet": "__base__/graphics/c-side-ov.png", "count": 4, "scale": 0.5}
                        },
                    },
                },
                "transitions": [
                    {
                        "to_tiles": ["water", "deepwater"],
                        "background_enabled": True,
                        "spritesheet": "__base__/graphics/wt-concrete.png",
                        "layout": {
                            "scale": 0.5,
                            "side_count": 4,
                            "side_y": 1152,
                            "side_tile_height": 2,
                            "overlay": {"x_offset": 0},
                            "background": {"x_offset": 1024},
                            "mask": {"x_offset": 2048},
                        },
                    }
                ],
            },
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={"test-ore": "resource"},
        placed_tiles={"water", "dirt-1", "concrete"},
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="trans1234567",
    )

    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))

    # All 2 stages x 4 variation columns baked for test-ore (+ s0/s1 aliases), tightly cropped (no opaque-black glow box!)
    vmap = manifest["entity_variants"]["test-ore"]
    for s_idx in range(2):
        assert f"s{s_idx}" in vmap
        for v_idx in range(4):
            assert f"s{s_idx}_v{v_idx}" in vmap
    sp_ore = manifest["sprites"]["test-ore@s0_v0"]
    assert sp_ore["w"] <= 42 and sp_ore["h"] <= 42, f"Expected tight 40x40 ore crop without black glow box, got {sp_ore}"

    # 8x8 concrete swatch, 2-variation 4x4 dirt swatch, water shader tinted swatch
    assert manifest["tiles"]["concrete"]["n"] == 8
    assert manifest["tiles"]["concrete"]["w"] == 512
    assert len(manifest["tiles"]["dirt-1"]["vs"]) == 2
    assert manifest["water_blend_mask"] is not None

    # Deduplicated ground masks, overlays, and water transitions with tile_height=2
    assert "m" in manifest["tiles"]["dirt-1"]["gt"]
    assert "m" in manifest["tiles"]["concrete"]["gt"]
    assert "o" in manifest["tiles"]["concrete"]["gt"]
    wid = manifest["tiles"]["concrete"]["wt"]
    wt_entry = manifest["water_transitions"][wid]
    assert wt_entry["m"]["s"]["th"] == 1
    assert wt_entry["o"]["s"]["th"] == 2
    assert wt_entry["b"]["s"]["th"] == 2

    # Verify alpha mask pixel convention (top white -> alpha ~255, bottom black -> alpha 0)
    t1_mid = manifest["tiles"]["dirt-1"]["gt"]["m"]
    s_strip = manifest["tile_masks"][t1_mid]["s"]
    page = Image.open(summary.cache_dir / manifest["entity_pages"][s_strip["p"]]).convert("RGBA")
    top_px = page.getpixel((s_strip["x"] + s_strip["pad"] + 32, s_strip["y"] + s_strip["pad"] + 10))
    bot_px = page.getpixel((s_strip["x"] + s_strip["pad"] + 32, s_strip["y"] + s_strip["pad"] + 54))
    assert top_px[3] > 230, f"Expected opaque top edge in north mask, got {top_px}"
    assert bot_px[3] < 20, f"Expected transparent bottom edge in north mask, got {bot_px}"


def test_bake_ghost_variants_strips_shadows_and_tints_cyan_translucent(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    cache_root = tmp_path / "atlas_cache"

    # Main sprite (64x64 warm grey-brown) + offset shadow extending to the right
    _make_png(base_dir / "graphics" / "body.png", (64, 64), (160, 120, 90, 255))
    _make_png(base_dir / "graphics" / "shadow.png", (64, 64), (0, 0, 0, 255))

    data_raw = {
        "assembling-machine": {
            "test-asm": {
                "selection_box": [[-1.0, -1.0], [1.0, 1.0]],
                "graphics_set": {
                    "animation": {
                        "layers": [
                            {"filename": "__base__/graphics/body.png", "size": 64, "scale": 0.5},
                            {
                                "filename": "__base__/graphics/shadow.png",
                                "size": 64,
                                "scale": 0.5,
                                "shift": [1.0, 0.0],
                                "draw_as_shadow": True,
                            },
                        ]
                    }
                },
            }
        }
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={"test-asm": "assembling-machine"},
        ghost_entities={"test-asm": "assembling-machine"},
        placed_tiles=set(),
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="ghost1234567",
    )

    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    assert "test-asm" in manifest["ghost_variants"]
    gskey = manifest["ghost_variants"]["test-asm"]["default"]
    assert gskey == "ghost:test-asm@default"

    normal_sp = manifest["sprites"]["test-asm@default"]
    shadow_sp = manifest["sprites"][manifest["entity_shadows"]["test-asm"]["default"]]
    ghost_sp = manifest["sprites"][gskey]
    # Body sprite & ghost sprite are both shadowless (1 tile wide); separated full-alpha shadow sits in entity_shadows!
    assert normal_sp["ww"] <= 1.05
    assert ghost_sp["ww"] <= 1.05
    assert shadow_sp["wx"] >= 0.45 and shadow_sp["ww"] <= 1.05
    spage = Image.open(summary.cache_dir / manifest["entity_pages"][shadow_sp["p"]]).convert("RGBA")
    sr, sg, sb, sa = spage.getpixel((shadow_sp["x"] + shadow_sp["w"] // 2, shadow_sp["y"] + shadow_sp["h"] // 2))
    assert sr == 0 and sg == 0 and sb == 0 and sa >= 245, f"Expected pure-black full-alpha shadow mask, got {(sr, sg, sb, sa)}"

    page = Image.open(summary.cache_dir / manifest["entity_pages"][ghost_sp["p"]]).convert("RGBA")
    r, g, b, a = page.getpixel((ghost_sp["x"] + ghost_sp["w"] // 2, ghost_sp["y"] + ghost_sp["h"] // 2))
    assert b > g > r, f"Expected cyan-blue ghost tint (B > G > R), got {(r, g, b, a)}"
    assert 150 <= a <= 210, f"Expected translucent ghost alpha (~72%), got {(r, g, b, a)}"


def test_bake_fluid_windows_arrows_covers_and_flipped_sprites(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    core_dir = factorio_dir / "data" / "core"
    cache_root = tmp_path / "atlas_cache"

    # Fluid & inserter utility arrows in core graphics
    _make_png(core_dir / "graphics" / "arrows" / "fluid-indication-arrow.png", (64, 64), (100, 220, 255, 255))
    _make_png(core_dir / "graphics" / "arrows" / "fluid-indication-arrow-both-ways.png", (64, 64), (100, 220, 255, 255))
    _make_png(core_dir / "graphics" / "arrows" / "indication-arrow.png", (64, 64), (255, 230, 30, 255))
    _make_png(core_dir / "graphics" / "arrows" / "indication-line.png", (64, 64), (255, 230, 30, 255))

    # Pipe pictures + windows + backgrounds
    _make_png(base_dir / "graphics" / "pipe-v.png", (128, 128), (150, 150, 160, 255))
    _make_png(base_dir / "graphics" / "pipe-vw.png", (128, 128), (140, 145, 165, 255))
    _make_png(base_dir / "graphics" / "pipe-vbg.png", (128, 128), (50, 55, 60, 255))
    _make_png(base_dir / "graphics" / "pipe-hw.png", (128, 128), (140, 145, 165, 255))
    _make_png(base_dir / "graphics" / "pipe-hbg.png", (128, 128), (50, 55, 60, 255))
    _make_png(base_dir / "graphics" / "pipe-flbg.png", (64, 64), (40, 40, 45, 255))

    # Storage tank + window background
    _make_png(base_dir / "graphics" / "tank.png", (192, 192), (180, 180, 190, 255))
    _make_png(base_dir / "graphics" / "tank-wbg.png", (64, 64), (35, 40, 45, 255))

    # Pipe pictures & covers
    _make_png(base_dir / "graphics" / "pp-n.png", (64, 64), (180, 100, 80, 255))
    _make_png(base_dir / "graphics" / "pp-s.png", (64, 64), (80, 180, 100, 255))
    _make_png(base_dir / "graphics" / "pc-n.png", (64, 64), (120, 120, 130, 255))
    _make_png(base_dir / "graphics" / "pc-s.png", (64, 64), (110, 110, 120, 255))

    # Pumpjack-like building with negative secondary_draw_order base behind green horsehead + flipped graphics_set
    _make_png(base_dir / "graphics" / "pj-base.png", (128, 128), (220, 50, 50, 255))
    _make_png(base_dir / "graphics" / "pj-head.png", (64, 64), (50, 220, 50, 255))
    _make_png(base_dir / "graphics" / "pj-head-flip.png", (64, 64), (50, 50, 220, 255))

    pp_def = {
        "north": {"filename": "__base__/graphics/pp-n.png", "size": 64, "scale": 0.5},
        "east": {"filename": "__base__/graphics/pp-n.png", "size": 64, "scale": 0.5},
        "south": {"filename": "__base__/graphics/pp-s.png", "size": 64, "scale": 0.5},
        "west": {"filename": "__base__/graphics/pp-s.png", "size": 64, "scale": 0.5},
    }
    pc_def = {
        "north": {"filename": "__base__/graphics/pc-n.png", "size": 64, "scale": 0.5},
        "east": {"filename": "__base__/graphics/pc-n.png", "size": 64, "scale": 0.5},
        "south": {"filename": "__base__/graphics/pc-s.png", "size": 64, "scale": 0.5},
        "west": {"filename": "__base__/graphics/pc-s.png", "size": 64, "scale": 0.5},
    }

    data_raw = {
        "utility-sprites": {
            "default": {
                "fluid_indication_arrow": {
                    "filename": "__core__/graphics/arrows/fluid-indication-arrow.png",
                    "size": 64,
                },
                "fluid_indication_arrow_both_ways": {
                    "filename": "__core__/graphics/arrows/fluid-indication-arrow-both-ways.png",
                    "size": 64,
                },
            }
        },
        "pipe": {
            "pipe": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "pictures": {
                    "straight_vertical_single": {"filename": "__base__/graphics/pipe-v.png", "size": 128, "scale": 0.5},
                    "straight_vertical": {"filename": "__base__/graphics/pipe-v.png", "size": 128, "scale": 0.5},
                    "straight_vertical_window": {"filename": "__base__/graphics/pipe-vw.png", "size": 128, "scale": 0.5},
                    "vertical_window_background": {"filename": "__base__/graphics/pipe-vbg.png", "size": 128, "scale": 0.5},
                    "straight_horizontal": {"filename": "__base__/graphics/pipe-v.png", "size": 128, "scale": 0.5},
                    "straight_horizontal_window": {"filename": "__base__/graphics/pipe-hw.png", "size": 128, "scale": 0.5},
                    "horizontal_window_background": {"filename": "__base__/graphics/pipe-hbg.png", "size": 128, "scale": 0.5},
                    "fluid_background": {"filename": "__base__/graphics/pipe-flbg.png", "size": 64, "scale": 0.5},
                },
            }
        },
        "storage-tank": {
            "storage-tank": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "pictures": {
                    "picture": {
                        "sheets": [{"filename": "__base__/graphics/tank.png", "size": 192, "scale": 0.5}]
                    },
                    "window_background": {"filename": "__base__/graphics/tank-wbg.png", "size": 64, "scale": 0.5},
                },
                "fluid_box": {"pipe_covers": pc_def, "pipe_connections": []},
            }
        },
        "assembling-machine": {
            "test-chem": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "graphics_set": {
                    "animation": {"filename": "__base__/graphics/pj-head.png", "size": 64, "scale": 0.5},
                    "working_visualisations": [
                        {
                            "always_draw": True,
                            "secondary_draw_order": -1,
                            "animation": {"filename": "__base__/graphics/pj-base.png", "size": 128, "scale": 0.5},
                        }
                    ],
                },
                "graphics_set_flipped": {
                    "animation": {"filename": "__base__/graphics/pj-head-flip.png", "size": 64, "scale": 0.5},
                },
                "fluid_boxes": [
                    {
                        "pipe_picture": pp_def,
                        "pipe_covers": pc_def,
                        "pipe_connections": [{"direction": 0, "position": [0, -1]}],
                    }
                ],
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={"pipe": "pipe", "storage-tank": "storage-tank", "test-chem": "assembling-machine"},
        ghost_entities={"pipe": "pipe", "test-chem": "assembling-machine"},
        placed_tiles=set(),
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="fluid1234567",
    )

    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    # Utility icons baked without distorting summary.icon_count
    assert summary.icon_count == 0
    assert "util:fluid_arrow" in manifest["icons"]
    assert "util:fluid_arrow_both" in manifest["icons"]
    assert "util:indication_arrow" in manifest["icons"]
    assert "util:indication_line" in manifest["icons"]
    assert "util:icon_shadow" in manifest["icons"]

    # Pipe window variants + ghost window variants + tank window background
    pipe_v = manifest["entity_variants"]["pipe"]
    for k in ("m5_w", "m5_bg", "m10_w", "m10_bg", "fl_bg"):
        assert k in pipe_v, f"Missing pipe variant {k}"
    assert "m5_w" in manifest["ghost_variants"]["pipe"]
    assert "m10_w" in manifest["ghost_variants"]["pipe"]
    assert "win_bg" in manifest["entity_variants"]["storage-tank"]

    # Deduplicated pipe_pictures & pipe_covers (normal + ghost) mapped via fb_sprites
    assert len(manifest["pipe_pictures"]) == 1
    assert len(manifest["pipe_covers"]) == 1
    assert len(manifest["ghost_pipe_pictures"]) == 1
    assert len(manifest["ghost_pipe_covers"]) == 1
    assert "test-chem" in manifest["fb_sprites"]
    fb0 = manifest["fb_sprites"]["test-chem"][0]
    assert fb0["pp"] in manifest["pipe_pictures"]
    assert fb0["pc"] in manifest["pipe_covers"]
    assert fb0["pp"] in manifest["ghost_pipe_pictures"]
    assert fb0["pc"] in manifest["ghost_pipe_covers"]

    # Negative secondary_draw_order base renders BEHIND main green head (center pixel is green, edge is red)
    chem_sp = manifest["sprites"]["test-chem@default"]
    page = Image.open(summary.cache_dir / manifest["entity_pages"][chem_sp["p"]]).convert("RGBA")
    cx, cy = chem_sp["x"] + chem_sp["w"] // 2, chem_sp["y"] + chem_sp["h"] // 2
    center_px = page.getpixel((cx, cy))
    edge_px = page.getpixel((chem_sp["x"] + 2, cy))
    assert center_px[1] > 180 and center_px[0] < 80, f"Expected green main head over red base, got {center_px}"
    assert edge_px[0] > 180 and edge_px[1] < 80, f"Expected red base around edge, got {edge_px}"

    # Flipped graphics_set baked as default_f (blue)
    assert "default_f" in manifest["entity_variants"]["test-chem"]
    flip_sp = manifest["sprites"]["test-chem@default_f"]
    fpage = Image.open(summary.cache_dir / manifest["entity_pages"][flip_sp["p"]]).convert("RGBA")
    fpx = fpage.getpixel((flip_sp["x"] + flip_sp["w"] // 2, flip_sp["y"] + flip_sp["h"] // 2))
    assert fpx[2] > 180 and fpx[1] < 80, f"Expected blue flipped head, got {fpx}"


def test_rolling_stock_wheels_masks_symmetry_and_train_stop(tmp_path: Path) -> None:
    from factorio_explorer.map.sprite_baker import _project_orientation

    # Verify 45-degree orthographic projection matches Factorio on cardinals and curves
    for card in (0.0, 0.25, 0.5, 0.75):
        assert abs(_project_orientation(card) - card) < 1e-9
    assert int(round(_project_orientation(0.1991) * 256)) % 256 == 46
    assert int(round(_project_orientation(0.4376) * 256)) % 256 == 116

    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    cache_root = tmp_path / "atlas_cache"

    # Distinct colors so we can assert z-order (wheels -> shadow -> body -> turret) and mask splitting
    _make_png(base_dir / "graphics" / "wheel.png", (64, 64), (40, 220, 40, 255))       # Bright green bogies
    _make_png(base_dir / "graphics" / "body.png", (64, 64), (200, 180, 160, 255))      # Warm grey chassis
    _make_png(base_dir / "graphics" / "shadow.png", (128, 320), (0, 0, 0, 255))        # Tall shadow covering wheels
    _make_png(base_dir / "graphics" / "mask.png", (64, 64), (200, 200, 200, 128))      # Greyscale overlay mask
    _make_png(base_dir / "graphics" / "glow-mask.png", (64, 64), (255, 255, 255, 200)) # Modded glow additive mask
    _make_png(base_dir / "graphics" / "turret-base.png", (48, 48), (40, 80, 220, 255)) # Blue turret
    _make_png(base_dir / "graphics" / "turret-barrel.png", (24, 24), (240, 220, 40, 255))  # Yellow barrel
    _make_png(base_dir / "graphics" / "stop-bot.png", (64, 64), (120, 120, 130, 255))
    _make_png(base_dir / "graphics" / "stop-top.png", (64, 64), (170, 170, 180, 255))
    _make_png(base_dir / "graphics" / "stop-mask.png", (64, 64), (190, 190, 190, 128))

    wheel_spec = {
        "rotated": {
            "filename": "__base__/graphics/wheel.png",
            "width": 64,
            "height": 64,
            "direction_count": 1,
            "scale": 0.5,
        }
    }

    data_raw = {
        "locomotive": {
            "locomotive": {
                "selection_box": [[-1, -3], [1, 3]],
                "joint_distance": 4.0,
                "wheels": wheel_spec,
                "pictures": {
                    "rotated": {
                        "layers": [
                            {"filename": "__base__/graphics/body.png", "width": 64, "height": 64, "direction_count": 1, "scale": 0.5},
                            {
                                "filename": "__base__/graphics/mask.png",
                                "width": 64,
                                "height": 64,
                                "direction_count": 1,
                                "scale": 0.5,
                                "apply_runtime_tint": True,
                                "tint_as_overlay": True,
                            },
                            {
                                "filename": "__base__/graphics/shadow.png",
                                "width": 128,
                                "height": 320,
                                "direction_count": 1,
                                "scale": 0.5,
                                "draw_as_shadow": True,
                            },
                        ]
                    }
                },
            },
            "mk02-locomotive": {
                "selection_box": [[-1, -3], [1, 3]],
                "joint_distance": 4.0,
                "pictures": {
                    "rotated": {
                        "layers": [
                            {"filename": "__base__/graphics/body.png", "width": 64, "height": 64, "direction_count": 1, "scale": 0.5},
                            {
                                "filename": "__base__/graphics/glow-mask.png",
                                "width": 64,
                                "height": 64,
                                "direction_count": 1,
                                "scale": 0.5,
                                "apply_runtime_tint": True,
                                "draw_as_glow": True,
                                "blend_mode": "additive",
                            },
                        ]
                    }
                },
            },
        },
        "cargo-wagon": {
            "cargo-wagon": {
                "selection_box": [[-1, -3], [1, 3]],
                "joint_distance": 4.0,
                "wheels": wheel_spec,
                "pictures": {
                    "rotated": {
                        "layers": [
                            {
                                "filename": "__base__/graphics/body.png",
                                "width": 64,
                                "height": 64,
                                "direction_count": 1,
                                "back_equals_front": True,
                                "scale": 0.5,
                            },
                            {
                                "filename": "__base__/graphics/mask.png",
                                "width": 64,
                                "height": 64,
                                "direction_count": 1,
                                "back_equals_front": True,
                                "scale": 0.5,
                                "apply_runtime_tint": True,
                                "tint_as_overlay": True,
                            },
                        ]
                    }
                },
            }
        },
        "artillery-wagon": {
            "artillery-wagon": {
                "selection_box": [[-1, -3], [1, 3]],
                "joint_distance": 4.0,
                "wheels": wheel_spec,
                "pictures": {
                    "rotated": {
                        "layers": [
                            {"filename": "__base__/graphics/body.png", "width": 64, "height": 64, "direction_count": 1, "scale": 0.5},
                        ]
                    }
                },
                "cannon_base_pictures": {
                    "rotated": {
                        "layers": [
                            {"filename": "__base__/graphics/turret-base.png", "width": 48, "height": 48, "direction_count": 1, "scale": 0.5},
                        ]
                    }
                },
                "cannon_barrel_pictures": {
                    "rotated": {
                        "layers": [
                            {"filename": "__base__/graphics/turret-barrel.png", "width": 24, "height": 24, "direction_count": 1, "scale": 0.5},
                        ]
                    }
                },
            }
        },
        "train-stop": {
            "train-stop": {
                "selection_box": [[-1, -1], [1, 1]],
                "animations": {
                    d: {"filename": "__base__/graphics/stop-bot.png", "width": 64, "height": 64, "scale": 0.5}
                    for d in ("north", "east", "south", "west")
                },
                "top_animations": {
                    d: {
                        "layers": [
                            {"filename": "__base__/graphics/stop-top.png", "width": 64, "height": 64, "scale": 0.5},
                            {
                                "filename": "__base__/graphics/stop-mask.png",
                                "width": 64,
                                "height": 64,
                                "scale": 0.5,
                                "apply_runtime_tint": True,
                                "tint_as_overlay": True,
                            },
                        ]
                    }
                    for d in ("north", "east", "south", "west")
                },
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={
            "locomotive": "locomotive",
            "mk02-locomotive": "locomotive",
            "cargo-wagon": "cargo-wagon",
            "artillery-wagon": "artillery-wagon",
            "train-stop": "train-stop",
        },
        ghost_entities={
            "locomotive": "locomotive",
            "cargo-wagon": "cargo-wagon",
        },
        placed_tiles=set(),
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="trains123456",
    )

    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    assert manifest["schema_version"] == 5
    assert manifest["rolling_stock_angles"] == 64

    # 1. Locomotive: 64 unique normal sprites + 64 overlay masks + 32 unique ghosts mapped to 64 keys
    loco_v = manifest["entity_variants"]["locomotive"]
    loco_m = manifest["entity_masks"]["locomotive"]
    loco_g = manifest["ghost_variants"]["locomotive"]
    assert len(loco_v) == 64 and len(set(loco_v.values())) == 64
    assert len(loco_m) == 64 and len(set(loco_m.values())) == 64
    assert len(loco_g) == 64 and len(set(loco_g.values())) == 32
    assert loco_g["r1"] == loco_g["r0"]
    assert manifest["sprites"][loco_m["r0"]].get("ov") == 1
    assert "add" not in manifest["sprites"][loco_m["r0"]]

    # Verify separated shadow no longer darkens the locomotive's own green bogie wheels!
    sp_loco = manifest["sprites"][loco_v["r0"]]
    assert sp_loco["wh"] >= 4.5, f"Expected wheels extending vertical span >= 4.5 tiles, got {sp_loco['wh']}"
    page = Image.open(summary.cache_dir / manifest["entity_pages"][sp_loco["p"]]).convert("RGBA")
    # Front bogie at (0, -2.25) relative to origin; sprite top is sp_loco["wy"]
    bogie_py = sp_loco["y"] + int(round((-2.25 - sp_loco["wy"]) * 64))
    bogie_px = sp_loco["x"] + int(round((0.0 - sp_loco["wx"]) * 64))
    px_bogie = page.getpixel((bogie_px, bogie_py))
    assert px_bogie[1] > 180, f"Expected unshadowed bright green wheel bogie, got {px_bogie}"
    loco_s = manifest["entity_shadows"]["locomotive"]
    assert len(loco_s) == 64 and manifest["sprites"][loco_s["r0"]]["wh"] >= 4.9

    # Verify ghost locomotive also includes wheels (tall span) without shadow
    sp_gloco = manifest["sprites"][loco_g["r0"]]
    assert sp_gloco["wh"] >= 4.5, f"Expected ghost locomotive wheels spanning >= 4.5 tiles, got {sp_gloco['wh']}"

    # 2. Symmetric cargo-wagon (back_equals_front=True): 64 keys backed by 32 normal, 32 mask, 16 ghost sprites
    cw_v = manifest["entity_variants"]["cargo-wagon"]
    cw_m = manifest["entity_masks"]["cargo-wagon"]
    cw_g = manifest["ghost_variants"]["cargo-wagon"]
    assert len(cw_v) == 64 and len(set(cw_v.values())) == 32
    assert cw_v["r32"] == cw_v["r0"] and cw_v["r48"] == cw_v["r16"]
    assert len(cw_m) == 64 and len(set(cw_m.values())) == 32
    assert cw_m["r32"] == cw_m["r0"]
    assert len(cw_g) == 64 and len(set(cw_g.values())) == 16
    assert cw_g["r32"] == cw_g["r0"] and cw_g["r33"] == cw_g["r0"]

    # 3. Modded mk02-locomotive: captures draw_as_glow + additive runtime mask with add=1
    mk_m = manifest["entity_masks"]["mk02-locomotive"]
    assert len(mk_m) == 64
    sp_mkm = manifest["sprites"][mk_m["r0"]]
    assert sp_mkm.get("add") == 1
    assert "ov" not in sp_mkm

    # 4. Artillery wagon: yellow barrel (z=2) draws over blue turret (z=1) over body (z=0)
    sp_art = manifest["sprites"][manifest["entity_variants"]["artillery-wagon"]["r0"]]
    apage = Image.open(summary.cache_dir / manifest["entity_pages"][sp_art["p"]]).convert("RGBA")
    acx = sp_art["x"] + int(round((0.0 - sp_art["wx"]) * 64))
    acy = sp_art["y"] + int(round((0.0 - sp_art["wy"]) * 64))
    px_center = apage.getpixel((acx, acy))
    assert px_center[0] > 200 and px_center[1] > 180 and px_center[2] < 80, f"Expected yellow barrel on top, got {px_center}"

    # 5. Train stop: split base (d0..d12) + top gantry arch (d0_top..d12_top) with ov=1 masks on top!
    ts_v = manifest["entity_variants"]["train-stop"]
    assert {"d0", "d4", "d8", "d12", "d0_top", "d4_top", "d8_top", "d12_top"} <= set(ts_v.keys())
    ts_m = manifest["entity_masks"]["train-stop"]
    assert set(ts_m.keys()) == {"d0_top", "d4_top", "d8_top", "d12_top"}
    assert manifest["sprites"][ts_m["d0_top"]].get("ov") == 1


def test_phase3_draw_in_states_wet_drill_integration_signals_and_item_pictures(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    cache_root = tmp_path / "atlas_cache"

    _make_png(base_dir / "graphics" / "base.png", (64, 64), (100, 100, 100, 255))
    _make_png(base_dir / "graphics" / "idle-wv.png", (64, 64), (0, 220, 0, 255))
    _make_png(base_dir / "graphics" / "work-wv.png", (64, 64), (240, 40, 40, 255))
    _make_png(base_dir / "graphics" / "wet-drill.png", (64, 64), (220, 200, 30, 255))
    _make_png(base_dir / "graphics" / "pad.png", (96, 96), (90, 90, 95, 255))
    _make_png(base_dir / "graphics" / "ore-pic-0.png", (64, 64), (180, 110, 60, 255))
    _make_png(base_dir / "graphics" / "ore-pic-1.png", (64, 64), (160, 120, 70, 255))
    sig_sheet = Image.new("RGBA", (64 * 3, 64 * 16), (0, 0, 0, 0))
    for col, rgba in enumerate(((0, 240, 0, 255), (240, 200, 0, 255), (240, 30, 30, 255))):
        sig_sheet.paste(Image.new("RGBA", (64, 64), rgba), (col * 64, 0))
    sig_sheet.save(base_dir / "graphics" / "sig.png", format="PNG")

    data_raw = {
        "assembling-machine": {
            "state-asm": {
                "selection_box": [[-1, -1], [1, 1]],
                "integration_patch": {"filename": "__base__/graphics/pad.png", "size": 96, "scale": 0.5},
                "graphics_set": {
                    "states": [
                        {"name": "idle", "next_active": "working", "next_inactive": "idle", "duration": 1},
                        {"name": "working", "next_active": "idle", "next_inactive": "idle", "duration": 10},
                    ],
                    "animation": {"filename": "__base__/graphics/base.png", "size": 64, "scale": 0.5},
                    "working_visualisations": [
                        {"always_draw": True, "draw_in_states": ["idle"], "animation": {"filename": "__base__/graphics/idle-wv.png", "size": 64, "scale": 0.5}},
                        {"always_draw": True, "draw_in_states": ["working"], "animation": {"filename": "__base__/graphics/work-wv.png", "size": 64, "scale": 0.5}},
                    ],
                },
            }
        },
        "mining-drill": {
            "test-drill": {
                "selection_box": [[-1, -1], [1, 1]],
                "graphics_set": {"animation": {"filename": "__base__/graphics/base.png", "size": 64, "scale": 0.5}},
                "wet_mining_graphics_set": {"animation": {"filename": "__base__/graphics/wet-drill.png", "size": 64, "scale": 0.5}},
            }
        },
        "rail-signal": {
            "rail-signal": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "ground_picture_set": {
                    "signal_color_to_structure_frame_index": {"green": 0, "yellow": 1, "red": 2},
                    "structure": {"filename": "__base__/graphics/sig.png", "width": 64, "height": 64, "frame_count": 3, "direction_count": 16, "scale": 0.5},
                },
            }
        },
        "item": {
            "iron-ore": {
                "pictures": [
                    {"filename": "__base__/graphics/ore-pic-0.png", "size": 64, "scale": 0.5},
                    {"filename": "__base__/graphics/ore-pic-1.png", "size": 64, "scale": 0.5},
                ]
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={"state-asm": "assembling-machine", "test-drill": "mining-drill", "rail-signal": "rail-signal"},
        placed_tiles=set(),
        referenced_icons={("item", "iron-ore")},
        cache_root=cache_root,
        mods_hash="phase3test01",
    )
    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))

    # 1. draw_in_states: idle gets green WV (not red working WV!), _wk gets red working WV, integration_patch baked!
    asm_v = manifest["entity_variants"]["state-asm"]
    assert "default" in asm_v and "default_wk" in asm_v and "default_int" in asm_v
    sp_idle = manifest["sprites"][asm_v["default"]]
    sp_work = manifest["sprites"][asm_v["default_wk"]]
    p_idle = Image.open(summary.cache_dir / manifest["entity_pages"][sp_idle["p"]]).convert("RGBA")
    p_work = Image.open(summary.cache_dir / manifest["entity_pages"][sp_work["p"]]).convert("RGBA")
    px_i = p_idle.getpixel((sp_idle["x"] + sp_idle["w"] // 2, sp_idle["y"] + sp_idle["h"] // 2))
    px_w = p_work.getpixel((sp_work["x"] + sp_work["w"] // 2, sp_work["y"] + sp_work["h"] // 2))
    assert px_i[1] > 180 and px_i[0] < 60, f"Idle state should draw green WV only, got {px_i}"
    assert px_w[0] > 180 and px_w[1] < 80, f"Working state should draw red WV only, got {px_w}"

    # 2. wet_mining_graphics_set baked as default_wet
    assert "default_wet" in manifest["entity_variants"]["test-drill"]

    # 3. rail-signal bakes all color states + d0 alias
    sig_v = manifest["entity_variants"]["rail-signal"]
    assert {"d0", "d0_s0", "d0_s1", "d0_s2"} <= set(sig_v.keys())
    assert sig_v["d0"] == sig_v["d0_s0"]

    # 4. item.pictures baked into item_pictures
    assert "iron-ore" in manifest["item_pictures"]
    assert len(manifest["item_pictures"]["iron-ore"]) == 2


def test_phase4_decoratives_tree_variations_reflections_and_tinted_tiles(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    cache_root = tmp_path / "atlas_cache"

    _make_png(base_dir / "graphics" / "deco-0.png", (64, 64), (70, 140, 50, 255))
    _make_png(base_dir / "graphics" / "deco-1.png", (64, 64), (80, 150, 55, 255))
    _make_png(base_dir / "graphics" / "trunk.png", (64, 128), (110, 75, 45, 255))
    _make_png(base_dir / "graphics" / "leaves.png", (192, 96), (220, 220, 220, 255))
    _make_png(base_dir / "graphics" / "tsh.png", (128, 64), (0, 0, 0, 255))
    _make_png(base_dir / "graphics" / "refl.png", (32, 48), (120, 160, 140, 200))
    _make_png(base_dir / "graphics" / "rock-0.png", (64, 64), (130, 120, 110, 255))
    _make_png(base_dir / "graphics" / "rock-1.png", (64, 64), (120, 115, 105, 255))
    _make_png(base_dir / "graphics" / "concrete.png", (256, 256), (180, 180, 180, 255))

    data_raw = {
        "optimized-decorative": {
            "green-carpet-grass": {
                "render_layer": "decorative",
                "pictures": [
                    {"filename": "__base__/graphics/deco-0.png", "size": 64, "scale": 0.5},
                    {"filename": "__base__/graphics/deco-1.png", "size": 64, "scale": 0.5},
                ],
            }
        },
        "tree": {
            "tree-01": {
                "colors": [[0.4, 0.7, 0.3], [0.5, 0.6, 0.25]],
                "variations": [
                    {
                        "trunk": {"filename": "__base__/graphics/trunk.png", "width": 64, "height": 128, "scale": 0.5},
                        "leaves": {"filename": "__base__/graphics/leaves.png", "width": 64, "height": 96, "frame_count": 3, "scale": 0.5},
                        "shadow": {"filename": "__base__/graphics/tsh.png", "width": 128, "height": 64, "scale": 0.5},
                        "water_reflection": {"pictures": {"filename": "__base__/graphics/refl.png", "width": 32, "height": 48, "scale": 2}},
                    },
                    {
                        "trunk": {"filename": "__base__/graphics/trunk.png", "width": 64, "height": 128, "scale": 0.5},
                        "leaves": {"filename": "__base__/graphics/leaves.png", "width": 64, "height": 96, "frame_count": 3, "scale": 0.5},
                    },
                ],
            }
        },
        "simple-entity": {
            "big-rock": {
                "pictures": [
                    {"filename": "__base__/graphics/rock-0.png", "size": 64, "scale": 0.5},
                    {"filename": "__base__/graphics/rock-1.png", "size": 64, "scale": 0.5},
                ]
            }
        },
        "tile": {
            "red-refined-concrete": {
                "layer": 15,
                "layer_group": "ground-artificial",
                "tint": [1.0, 0.25, 0.25],
                "variants": {
                    "material_background": {"picture": "__base__/graphics/concrete.png", "scale": 0.5}
                },
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={"tree-01": "tree", "big-rock": "simple-entity"},
        placed_tiles={"red-refined-concrete"},
        placed_decoratives={"green-carpet-grass"},
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="phase4test01",
    )
    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))

    # 1. Decoratives baked
    assert "green-carpet-grass" in manifest["decoratives"]
    assert len(manifest["decoratives"]["green-carpet-grass"]) == 2
    # 2. All tree variations + split leaf masks + shadow + water_reflection baked
    assert {"v0", "v1", "default"} <= set(manifest["entity_variants"]["tree-01"].keys())
    assert {"v0", "v0_s1", "v0_s2", "v1", "default"} <= set(manifest["entity_masks"]["tree-01"].keys())
    assert "v0" in manifest["entity_shadows"]["tree-01"]
    assert "v0" in manifest["entity_reflections"]["tree-01"]
    # 3. Multi-variation simple-entity baked
    assert {"v0", "v1", "default"} <= set(manifest["entity_variants"]["big-rock"].keys())
    # 4. Tile tint applied to red-refined-concrete
    rt = manifest["tiles"]["red-refined-concrete"]
    page = Image.open(summary.cache_dir / manifest["entity_pages"][rt["p"]]).convert("RGBA")
    px = page.getpixel((rt["x"] + rt["w"] // 2, rt["y"] + rt["h"] // 2))
    assert px[0] > 150 and px[1] < 80 and px[2] < 80, f"Expected red-tinted tile swatch, got {px}"


def test_phase6_endgame_and_space_age_prototypes(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    cache_root = tmp_path / "atlas_cache"

    _make_png(base_dir / "graphics" / "hp.png", (64, 64), (190, 90, 40, 255))
    _make_png(base_dir / "graphics" / "turret-base.png", (64, 64), (90, 90, 95, 255))
    _make_png(base_dir / "graphics" / "turret-head.png", (64, 64), (160, 140, 80, 255))
    _make_png(base_dir / "graphics" / "turret-mask.png", (64, 64), (200, 200, 200, 255))
    _make_png(base_dir / "graphics" / "loader.png", (256, 128), (220, 180, 50, 255))
    _make_png(base_dir / "graphics" / "belt.png", (64, 768), (110, 110, 115, 255))
    _make_png(base_dir / "graphics" / "silo-door.png", (128, 128), (220, 40, 40, 255))
    _make_png(base_dir / "graphics" / "silo-roof.png", (128, 128), (40, 180, 90, 255))
    _make_png(base_dir / "graphics" / "pad-pic.png", (512, 512), (100, 110, 120, 255))
    _make_png(base_dir / "graphics" / "pad-anim.png", (128, 80), (200, 200, 210, 255))
    _make_png(base_dir / "graphics" / "cliff.png", (128, 128), (130, 100, 75, 255))
    _make_png(base_dir / "graphics" / "gate.png", (64, 64), (140, 145, 150, 255))
    _make_png(base_dir / "graphics" / "wall.png", (64, 64), (150, 150, 155, 255))
    _make_png(base_dir / "graphics" / "pylon.png", (256, 128), (120, 125, 130, 255))
    _make_png(base_dir / "graphics" / "sig.png", (128, 1024), (80, 220, 90, 255))
    _make_png(base_dir / "graphics" / "red-refl.png", (32, 48), (255, 0, 0, 200))

    def _s64(fn: str, **kw: Any) -> dict[str, Any]:
        return {"filename": f"__base__/graphics/{fn}", "width": 64, "height": 64, "scale": 0.5, **kw}

    data_raw = {
        "heat-pipe": {
            "heat-pipe": {
                "connection_sprites": {
                    "single": _s64("hp.png"),
                    "corner_right_up": _s64("hp.png"),
                    "corner_right_down": _s64("hp.png"),
                    "corner_left_up": _s64("hp.png"),
                    "corner_left_down": _s64("hp.png"),
                    "cross": _s64("hp.png"),
                }
            }
        },
        "fluid-turret": {
            "flamethrower-turret": {
                "graphics_set": {
                    "base_visualisation": {
                        "animation": {d: _s64("turret-base.png") for d in ("north", "east", "south", "west")}
                    }
                },
                "folded_animation": {
                    d: {
                        "layers": [
                            _s64("turret-head.png"),
                            _s64("turret-mask.png", apply_runtime_tint=True),
                        ]
                    }
                    for d in ("north", "east", "south", "west")
                },
            }
        },
        "loader": {
            "loader": {
                "belt_animation_set": {"animation_set": {"filename": "__base__/graphics/belt.png", "width": 64, "height": 64, "frame_count": 1, "direction_count": 12, "scale": 0.5}},
                "structure": {
                    "direction_in": {"sheet": {"filename": "__base__/graphics/loader.png", "width": 64, "height": 64, "scale": 0.5}},
                    "direction_out": {"sheet": {"filename": "__base__/graphics/loader.png", "width": 64, "height": 64, "y": 64, "scale": 0.5}},
                },
            }
        },
        "rocket-silo": {
            "rocket-silo": {
                "door_front_sprite": {"filename": "__base__/graphics/silo-door.png", "width": 128, "height": 128, "scale": 0.5},
                "base_day_sprite": {"filename": "__base__/graphics/silo-roof.png", "width": 128, "height": 128, "scale": 0.5},
            }
        },
        "cargo-landing-pad": {
            "cargo-landing-pad": {
                "graphics_set": {
                    "picture": {"filename": "__base__/graphics/pad-pic.png", "width": 512, "height": 512, "scale": 0.5},
                    "animation": {"filename": "__base__/graphics/pad-anim.png", "width": 128, "height": 80, "scale": 0.5},
                }
            }
        },
        "cliff": {
            "cliff": {
                "orientations": {
                    "north_to_south": {"pictures": [{"filename": "__base__/graphics/cliff.png", "width": 128, "height": 128, "scale": 0.5}]},
                    "east_to_west": {"pictures": [{"filename": "__base__/graphics/cliff.png", "width": 128, "height": 128, "scale": 0.5}]},
                }
            }
        },
        "gate": {
            "gate": {
                "vertical_animation": _s64("gate.png"),
                "horizontal_animation": _s64("gate.png"),
                "vertical_rail_base": _s64("gate.png"),
                "vertical_rail_animation_left": _s64("gate.png"),
                "horizontal_rail_base": _s64("gate.png"),
                "horizontal_rail_animation_left": _s64("gate.png"),
            }
        },
        "wall": {
            "stone-wall": {
                "pictures": {
                    "single": _s64("wall.png"),
                    "filling": _s64("wall.png"),
                    "gate_connection_patch": _s64("wall.png"),
                }
            }
        },
        "rail-support": {
            "rail-support": {
                "graphics_set": {
                    "structure": {
                        "filename": "__base__/graphics/pylon.png",
                        "width": 64,
                        "height": 64,
                        "direction_count": 8,
                        "line_length": 4,
                        "scale": 0.5,
                    }
                }
            }
        },
        "rail-signal": {
            "rail-signal": {
                "ground_picture_set": {
                    "structure": {"filename": "__base__/graphics/sig.png", "width": 64, "height": 64, "frame_count": 2, "direction_count": 16, "scale": 0.5},
                    "signal_color_to_structure_frame_index": {"green": 0, "red": 1},
                },
                "elevated_picture_set": {
                    "structure": {"filename": "__base__/graphics/sig.png", "width": 64, "height": 64, "frame_count": 2, "direction_count": 16, "scale": 0.5},
                    "signal_color_to_structure_frame_index": {"green": 0, "red": 1},
                },
            }
        },
        "tree": {
            "red-mask-tree": {
                "variations": [
                    {
                        "trunk": _s64("wall.png"),
                        "water_reflection": {"pictures": {"filename": "__base__/graphics/red-refl.png", "width": 32, "height": 48, "scale": 2}},
                    }
                ]
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={
            "heat-pipe": "heat-pipe",
            "flamethrower-turret": "fluid-turret",
            "loader": "loader",
            "rocket-silo": "rocket-silo",
            "cargo-landing-pad": "cargo-landing-pad",
            "cliff": "cliff",
            "gate": "gate",
            "stone-wall": "wall",
            "rail-support": "rail-support",
            "rail-signal": "rail-signal",
            "red-mask-tree": "tree",
        },
        placed_tiles=set(),
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="phase6test01",
    )
    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    ev = manifest["entity_variants"]
    sp = manifest["sprites"]

    # 1. heat-pipe exact connection_sprites keys (m0, m3, m6, m9, m12, m15)
    assert {"m0", "m3", "m6", "m9", "m12", "m15"} <= set(ev["heat-pipe"].keys())
    # 2. flamethrower-turret 4-way + split runtime-tint mask
    assert {"d0", "d4", "d8", "d12"} <= set(ev["flamethrower-turret"].keys())
    assert {"d0", "d4", "d8", "d12"} <= set(manifest["entity_masks"]["flamethrower-turret"].keys())
    # 3. loader two-pass _i/_o x _base/_top
    assert {"d0_i_base", "d0_i_top", "d0_o_base", "d0_o_top"} <= set(ev["loader"].keys())
    # 4. rocket-silo base_day_sprite (green) composites OVER door_front_sprite (red)
    rs_sp = sp[ev["rocket-silo"]["default"]]
    page_rs = Image.open(summary.cache_dir / manifest["entity_pages"][rs_sp["p"]]).convert("RGBA")
    px_rs = page_rs.getpixel((rs_sp["x"] + rs_sp["w"] // 2, rs_sp["y"] + rs_sp["h"] // 2))
    assert px_rs[1] > 150 and px_rs[0] < 80, f"Expected green roof over red door, got {px_rs}"
    # 5. cargo-landing-pad composites full 8x8 picture (ww ~ 8.0), not tiny 2x1.25 turbine!
    pad_sp = sp[ev["cargo-landing-pad"]["default"]]
    assert pad_sp["ww"] >= 7.5 and pad_sp["wh"] >= 7.5
    # 6. cliff bakes named orientations
    assert {"o_north_to_south", "o_east_to_west", "default"} <= set(ev["cliff"].keys())
    # 7. gate rail-crossing variants & wall filling/gate patch
    assert {"d0", "d4", "d0_r", "d4_r"} <= set(ev["gate"].keys())
    assert {"w0", "w_fill", "w_gate"} <= set(ev["stone-wall"].keys())
    # 8. rail-support bakes all 16 directions (d0..d15)
    assert all(f"d{i}" in ev["rail-support"] for i in range(16))
    # 9. elevated rail-signal variants baked
    assert {"d0_el_s0", "d0_el_s1", "d0_el"} <= set(ev["rail-signal"].keys())
    # 10. pure-red water_reflection mask converted to dark aquatic teal (NOT red/pink!)
    rf_sp = sp[manifest["entity_reflections"]["red-mask-tree"]["v0"]]
    page_rf = Image.open(summary.cache_dir / manifest["entity_pages"][rf_sp["p"]]).convert("RGBA")
    px_rf = page_rf.getpixel((rf_sp["x"] + rf_sp["w"] // 2, rf_sp["y"] + rf_sp["h"] // 2))
    assert px_rf[0] < 40 and px_rf[2] >= px_rf[0] and px_rf[3] > 20, f"Expected aquatic dark teal reflection, got {px_rf}"


def test_phase2_pruned_rs_angles_32px_layers_category_groups_and_lod_pages(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    cache_root = tmp_path / "atlas_cache"

    # 128x128 @ scale=0.5 = 2x2 world tiles (64px/tile -> 128px; 32px/tile -> 64px)
    _make_png(base_dir / "graphics" / "loco.png", (128, 128), (200, 60, 60, 255))
    _make_png(base_dir / "graphics" / "loco-mask.png", (128, 128), (220, 220, 220, 200))
    _make_png(base_dir / "graphics" / "loco-sh.png", (128, 128), (0, 0, 0, 255))
    _make_png(base_dir / "graphics" / "trunk.png", (128, 128), (110, 75, 45, 255))
    _make_png(base_dir / "graphics" / "leaves.png", (128, 128), (220, 220, 220, 255))
    _make_png(base_dir / "graphics" / "deco.png", (128, 128), (80, 140, 60, 255))
    _make_png(base_dir / "graphics" / "grass.png", (256, 256), (60, 120, 50, 255))

    data_raw = {
        "locomotive": {
            "locomotive": {
                "selection_box": [[-1, -3], [1, 3]],
                "pictures": {
                    "rotated": {
                        "layers": [
                            {"filename": "__base__/graphics/loco.png", "size": 128, "direction_count": 1, "scale": 0.5},
                            {"filename": "__base__/graphics/loco-mask.png", "size": 128, "direction_count": 1, "scale": 0.5, "apply_runtime_tint": True, "tint_as_overlay": True},
                            {"filename": "__base__/graphics/loco-sh.png", "size": 128, "direction_count": 1, "scale": 0.5, "draw_as_shadow": True},
                        ]
                    },
                    "sloped": {"filename": "__base__/graphics/loco.png", "size": 128, "direction_count": 1, "scale": 0.5},
                },
            }
        },
        "tree": {
            "tree-01": {
                "colors": [[0.4, 0.7, 0.3]],
                "variations": [
                    {
                        "trunk": {"filename": "__base__/graphics/trunk.png", "size": 128, "scale": 0.5},
                        "leaves": {"filename": "__base__/graphics/leaves.png", "size": 128, "scale": 0.5},
                    }
                ],
            }
        },
        "optimized-decorative": {
            "green-tuft": {
                "pictures": [{"filename": "__base__/graphics/deco.png", "size": 128, "scale": 0.5}]
            }
        },
        "tile": {
            "grass-1": {
                "variants": {"main": [{"picture": "__base__/graphics/grass.png", "size": 4, "count": 1, "scale": 0.5}]}
            }
        },
    }

    summary = bake_atlases(
        data_raw=data_raw,
        active_mods={"base": "2.1.25"},
        factorio_dir=factorio_dir,
        icons_dir=None,
        placed_entities={"locomotive": "locomotive", "tree-01": "tree"},
        placed_tiles={"grass-1"},
        placed_decoratives={"green-tuft"},
        used_rs_angles={"locomotive": {7}},
        used_rs_sloped={"locomotive": set()},
        referenced_icons=set(),
        cache_root=cache_root,
        mods_hash="phase2test01",
    )
    manifest = json.loads((summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    sp = manifest["sprites"]

    # 1. Rolling stock pruned to used angle {7} + cardinal fallbacks {0, 16, 32, 48}, zero sloped frames
    loco_v = manifest["entity_variants"]["locomotive"]
    assert set(loco_v.keys()) == {"r0", "r7", "r16", "r32", "r48"}
    assert not any(k.startswith("sl") for k in loco_v)

    # 2. Shadows, tree foliage masks, and decoratives baked at 32 px/tile (64px for 2x2 tile sprite),
    # while locomotive body & non-tree locomotive mask stay crisp at 64 px/tile (128px)!
    assert sp[loco_v["r0"]]["w"] == 128
    assert sp[manifest["entity_masks"]["locomotive"]["r0"]]["w"] == 128
    assert sp[manifest["entity_shadows"]["locomotive"]["r0"]]["w"] == 64
    assert sp[manifest["entity_variants"]["tree-01"]["v0"]]["w"] == 128
    assert sp[manifest["entity_masks"]["tree-01"]["v0"]]["w"] == 64
    assert sp[manifest["decoratives"]["green-tuft"][0]]["w"] == 64

    # 3. Category page_groups metadata present
    pg = manifest["page_groups"]
    assert set(pg.keys()) == {"terrain", "core", "shadows", "trees", "decos", "rare"}
    assert pg["terrain"] == [0]
    assert pg["shadows"] == [0]
    assert pg["trees"] == [0]
    assert pg["decos"] == [0]
    assert pg["rare"] == [0]

    # 4. Pre-baked 0.5x LOD atlas pages emitted alongside HD pages with zero gutter alpha/color bleed on terrain swatches
    assert manifest["entity_lod_pages"] == ["sprites-lod-0.webp"]
    lod0 = Image.open(summary.cache_dir / "sprites-lod-0.webp").convert("RGBA")
    assert lod0.size == (1024, 1024)
    gt = manifest["tiles"]["grass-1"]
    assert gt["x"] % 2 == 0 and gt["y"] % 2 == 0
    lx, ly, lw, lh = gt["x"] // 2, gt["y"] // 2, gt["w"] // 2, gt["h"] // 2
    center_px = lod0.getpixel((lx + lw // 2, ly + lh // 2))
    for px_coord in (
        (lx, ly),
        (lx + lw - 1, ly),
        (lx, ly + lh - 1),
        (lx + lw - 1, ly + lh - 1),
        (lx + lw // 2, ly),
        (lx, ly + lh // 2),
        (lx + lw // 2, ly + lh - 1),
        (lx + lw - 1, ly + lh // 2),
    ):
        px = lod0.getpixel(px_coord)
        assert px[3] == 255, f"LOD terrain swatch border pixel {px_coord} leaked alpha: {px}"
        assert all(abs(px[c] - center_px[c]) <= 4 for c in range(3)), f"LOD border color bleed at {px_coord}: {px} vs {center_px}"

