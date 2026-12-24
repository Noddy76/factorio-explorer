"""Unit tests for spatial world compilation, pipe/wall connectivity, wires, and multi-surface manifests."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from factorio_explorer.map.world_compiler import (
    classify_surface_metadata,
    compile_world,
    sort_surfaces_manifest,
)


def test_compile_multi_surface_world_and_connectivity(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)

    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    locale_dir = raw_dir / "locale"
    world_dir.mkdir(parents=True)
    locale_dir.mkdir(parents=True)

    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "test.zip", "mods_hash": "112233445566"}),
        encoding="utf-8",
    )

    data_raw = {
        "utility-constants": {
            "default": {
                "chart": {
                    "default_friendly_color": [0.0, 0.38, 0.57],
                    "red_wire_color": [1.0, 0.1, 0.1],
                    "green_wire_color": [0.1, 0.9, 0.1],
                    "copper_wire_color": [0.85, 0.5, 0.1],
                }
            }
        },
        "assembling-machine": {
            "assembling-machine-2": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "crafting_speed": 0.75,
                "module_slots": 2,
            }
        },
        "pipe": {"pipe": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "transport-belt": {"transport-belt": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "straight-rail": {"straight-rail": {"selection_box": [[-1.0, -1.0], [1.0, 1.0]]}},
        "construction-robot": {"construction-robot": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "container": {"steel-chest": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "recipe": {
            "iron-gear-wheel": {
                "energy_required": 0.5,
                "ingredients": [{"type": "item", "name": "iron-plate", "amount": 2}],
                "results": [{"type": "item", "name": "iron-gear-wheel", "amount": 1}],
            }
        },
        "fluid": {"water": {"base_color": [0, 0.34, 0.6], "flow_color": [0.7, 0.7, 0.7]}},
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    (locale_dir / "entity-locale.json").write_text(
        json.dumps({"names": {"assembling-machine-2": "Assembling Machine 2", "steel-chest": "Steel Chest"}}),
        encoding="utf-8",
    )

    meta = {
        "schema_version": 1,
        "game_tick": 216000,
        "ticks_played": 216000,
        "seed": 42,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "wire_types": ["copper", "red", "green"],
        "players": [{"name": "p1", "surface_index": 1, "x": 5, "y": 5}],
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
                "fluid_segments": {"9": {"name": "water", "amt": 500, "temp": 15, "cap": 1000}},
                "trains": [],
                "entity_count": 4,
                "tile_chunk_count": 1,
                "wire_count": 1,
            },
            {
                "index": 2,
                "name": "platform-1",
                "localised_name": "Orbital Alpha",
                "is_planet": False,
                "is_space_platform": True,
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
            },
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")

    # Surface 1: 1 chunk of grass, 2 adjacent pipes (at 4.5,4.5 and 5.5,4.5 -> E/W connected!), 1 assembler, 1 chest + wire
    (world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    ents = [
        {"u": 10, "n": "pipe", "t": "pipe", "x": 4.5, "y": 4.5, "fl": [{"i": 1, "seg": 9}]},
        {"u": 11, "n": "pipe", "t": "pipe", "x": 5.5, "y": 4.5, "fl": [{"i": 1, "seg": 9}]},
        {
            "u": 12,
            "n": "assembling-machine-2",
            "t": "assembling-machine",
            "x": 10.5,
            "y": 10.5,
            "st": "no_power",
            "rcp": "iron-gear-wheel",
            "inv": {"mod": {"sz": 2, "it": [["speed-module", 2]]}},
        },
        {
            "u": 13,
            "n": "steel-chest",
            "t": "container",
            "x": 14.5,
            "y": 10.5,
            "inv": {"chest": {"sz": 48, "it": [["iron-plate", 400]]}},
        },
        {
            "u": 14,
            "n": "transport-belt",
            "t": "transport-belt",
            "x": 6.5,
            "y": 6.5,
            "d": 4,
            "bl": [[1, "iron-plate", 25, "coal", 75], [2, "iron-plate", 50]],
        },
        {
            "u": 15,
            "n": "straight-rail",
            "t": "straight-rail",
            "x": 20.0,
            "y": 20.0,
            "d": 2,
        },
        {
            "u": 16,
            "n": "construction-robot",
            "t": "construction-robot",
            "x": 12.2,
            "y": 12.2,
            "o": 0.25,
        },
    ]
    (world_dir / "s1_entities.jsonl").write_text(
        "\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8"
    )
    # Factorio 2.1 wire_type=2 ("red") should normalize to canonical 0 ("red")
    (world_dir / "s1_wires.jsonl").write_text(json.dumps([12, 0, 13, 0, 2]) + "\n", encoding="utf-8")

    # Surface 2
    (world_dir / "s2_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    (world_dir / "s2_entities.jsonl").write_text("", encoding="utf-8")
    (world_dir / "s2_wires.jsonl").write_text("", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    assert res.surfaces_count == 2
    assert res.total_entities == 7

    manifest = json.loads((res.compiled_dir / "manifest.json").read_text(encoding="utf-8"))
    assert len(manifest["surfaces"]) == 2
    assert manifest["surfaces"][1]["is_space_platform"] is True
    assert (res.compiled_dir / "s1" / "overview.webp").is_file()

    # Check pipe neighbor bitmask: (4,4) connects East (2), (5,4) connects West (8)
    reg = json.loads((res.compiled_dir / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    by_u = {e[0]: e for e in reg["ents"]}
    assert by_u[10][4] == 2  # East neighbor
    assert by_u[11][4] == 8  # West neighbor
    assert by_u[10][6]["fl"] == "water"
    # Assembler has error status flag (32) + detail flag (4) + wire flag (8)
    assert (by_u[12][5] & (32 | 4 | 8)) == (32 | 4 | 8)
    assert by_u[12][6]["rcp"] == "iron-gear-wheel"
    assert by_u[13][6]["it"] == "item:iron-plate"
    # Verify exact belt-item integer-ID encoding & robot orientation
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))
    item_ids = protos["item_ids"]
    assert "coal" in item_ids and "iron-plate" in item_ids
    id_iron = item_ids.index("iron-plate")
    id_coal = item_ids.index("coal")
    assert by_u[14][6]["bl"] == [[1, id_iron, 25, id_coal, 75], [2, id_iron, 50]]
    assert by_u[16][6]["o"] == 0.25
    assert len(reg["wires"]) == 1
    assert reg["wires"][0][4] == 0  # Normalized red wire

    # Check detail chunk & search index
    det = json.loads((res.compiled_dir / "s1" / "d_0_0.json").read_text(encoding="utf-8"))
    assert "12" in det and "13" in det
    assert det["12"]["wires"][0][0] == 13
    assert det["12"]["wires"][0][1] == 0  # Normalized red wire

    search = json.loads((res.compiled_dir / "s1" / "search.json").read_text(encoding="utf-8"))
    assert search["recipes"]["iron-gear-wheel"]["c"] == 1
    assert search["items"]["iron-plate"]["t"] == 400


def test_compile_tile_priorities_and_resource_metadata(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)
    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "tile_res.zip", "mods_hash": "998877665544"}),
        encoding="utf-8",
    )

    data_raw = {
        "resource": {
            "iron-ore": {
                "stage_counts": [15000, 9500, 5500, 2900, 1300, 400, 150, 80],
                "stages": {"sheet": {"filename": "__base__/missing.png", "size": 128, "frame_count": 8, "variation_count": 8}},
            },
            "crude-oil": {
                "stage_counts": [0],
                "map_grid": False,
                "stages": {"sheet": {"filename": "__base__/missing.png", "width": 168, "height": 124, "frame_count": 4, "variation_count": 1}},
            },
        },
        "tile": {
            "deepwater": {"layer": 3, "layer_group": "water", "transition_merges_with_tile": "water", "map_color": [38, 64, 73]},
            "water": {"layer": 3, "layer_group": "water", "map_color": [51, 83, 95]},
            "landfill": {"layer": 60, "map_color": [57, 39, 26]},
            "concrete": {"layer": 13, "layer_group": "ground-artificial", "transition_overlay_layer_offset": 2, "map_color": [63, 61, 59]},
        },
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    meta = {
        "schema_version": 1,
        "game_tick": 1000,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["deepwater", "water", "landfill", "concrete"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 256], [1, 256], [2, 256], [3, 256]]}) + "\n", encoding="utf-8"
    )
    (world_dir / "s1_entities.jsonl").write_text(
        "\n".join([
            json.dumps({"n": "iron-ore", "t": "resource", "x": 10.5, "y": 10.5, "amt": 4200}),
            json.dumps({"n": "crude-oil", "t": "resource", "x": 15.5, "y": 15.5, "amt": 250000}),
        ]) + "\n",
        encoding="utf-8",
    )
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))

    # Verify concrete (ground-artificial L=13) outranks landfill (ground-natural L=60) which outranks water (water L=3)
    t = protos["tiles"]
    assert t["concrete"]["pri"] > t["landfill"]["pri"] > t["water"]["pri"]
    assert t["concrete"]["oo"] == 2
    assert t["deepwater"]["mg"] == "water"
    assert t["water"]["w"] is True

    # Verify resource stage_counts, frame_count, variation_count, and randomize_visual_position
    by_name = {e["n"]: e for e in protos["entities"]}
    assert by_name["iron-ore"]["sc"] == [15000, 9500, 5500, 2900, 1300, 400, 150, 80]
    assert by_name["iron-ore"]["fc"] == 8
    assert by_name["iron-ore"]["vc"] == 8
    assert by_name["iron-ore"].get("rvp") is True
    assert by_name["crude-oil"]["fc"] == 4
    assert by_name["crude-oil"]["vc"] == 1
    assert by_name["crude-oil"].get("rvp") is None


def test_compile_entity_ghosts_resolution_connectivity_wires_and_overview(tmp_path: Path) -> None:
    from PIL import Image

    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)
    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    locale_dir = raw_dir / "locale"
    world_dir.mkdir(parents=True)
    locale_dir.mkdir(parents=True)

    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "ghosts.zip", "mods_hash": "aabbccddeeff"}),
        encoding="utf-8",
    )

    data_raw = {
        "utility-constants": {
            "default": {
                "chart": {
                    "default_friendly_color": [0.0, 0.38, 0.57],
                    "entity_ghost_color": [0.57, 0.38, 0.57],
                }
            }
        },
        "assembling-machine": {
            "electrolyzer-mk01": {
                "selection_box": [[-3.0, -3.0], [3.0, 3.0]],
            }
        },
        "locomotive": {
            "locomotive": {
                "selection_box": [[-1.0, -3.0], [1.0, 3.0]],
            }
        },
        "pipe": {"pipe": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "electric-pole": {
            "small-electric-pole": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "connection_points": [{"wire": {"copper": [0.0, -2.5], "red": [0.2, -2.5], "green": [-0.2, -2.5]}}],
            }
        },
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    (locale_dir / "entity-locale.json").write_text(
        json.dumps({"names": {"electrolyzer-mk01": "Electrolyzer MK 01", "locomotive": "Locomotive"}}),
        encoding="utf-8",
    )

    meta = {
        "schema_version": 1,
        "game_tick": 1000,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "wire_types": ["copper", "red", "green"],
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["grass-1"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    ents = [
        # Real pipe at (4,4) next to ghost pipe at (5,4): real connects E (2), ghost connects W (8)
        {"u": 1, "n": "pipe", "t": "pipe", "x": 4.5, "y": 4.5},
        {"u": 2, "n": "entity-ghost", "t": "entity-ghost", "x": 5.5, "y": 4.5, "gn": "pipe", "gt": "pipe"},
        # Ghost electrolyzer (6x6) with recipe & mirror
        {
            "u": 3,
            "n": "entity-ghost",
            "t": "entity-ghost",
            "x": 15.0,
            "y": 15.0,
            "d": 12,
            "m": True,
            "gn": "electrolyzer-mk01",
            "gt": "assembling-machine",
            "rcp": "hydrogen",
        },
        # South-facing ghost locomotive with coal item request
        {
            "u": 4,
            "n": "entity-ghost",
            "t": "entity-ghost",
            "x": 25.0,
            "y": 15.0,
            "o": 0.5,
            "gn": "locomotive",
            "gt": "locomotive",
            "ireq": [["coal", 139]],
        },
        # Two ghost poles connected by ghost copper wire
        {"u": 5, "n": "entity-ghost", "t": "entity-ghost", "x": 8.5, "y": 8.5, "gn": "small-electric-pole", "gt": "electric-pole"},
        {"u": 6, "n": "entity-ghost", "t": "entity-ghost", "x": 10.5, "y": 8.5, "gn": "small-electric-pole", "gt": "electric-pole"},
    ]
    (world_dir / "s1_entities.jsonl").write_text("\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8")
    (world_dir / "s1_wires.jsonl").write_text(json.dumps([5, 5, 6, 5, 1]) + "\n", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))
    proto_by_pid = protos["entities"]
    assert protos["chart_colors"]["entity_ghost"] == "#916191"

    reg = json.loads((res.compiled_dir / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    by_u = {e[0]: e for e in reg["ents"]}

    # Ghost entities compile under their ghosted prototype, NOT "entity-ghost", with ghost flag (2)
    assert proto_by_pid[by_u[3][1]]["n"] == "electrolyzer-mk01"
    assert proto_by_pid[by_u[3][1]]["bw"] == 6.0
    assert (by_u[3][5] & 3) == 3  # mirrored (1) + ghost (2)
    assert by_u[3][6]["rcp"] == "hydrogen"

    assert proto_by_pid[by_u[4][1]]["n"] == "locomotive"
    assert (by_u[4][5] & 2) == 2
    assert by_u[4][6]["o"] == 0.5

    # Symmetric real-to-ghost pipe connectivity (matching Factorio 2.1): real connects East (2), ghost connects West (8)
    assert by_u[1][4] == 2
    assert by_u[2][4] == 8

    # Ghost wire uses ghost pole wire anchor (-2.5 Y) and sets ghost flag (8th element = 1)
    assert len(reg["wires"]) == 1
    w = reg["wires"][0]
    assert w[1] == 6.0 and w[3] == 6.0  # 8.5 + (-2.5)
    assert w[4] == 2  # copper
    assert w[7] == 1  # ghost wire marker

    # Detail preserves ireq for ghost locomotive
    det = json.loads((res.compiled_dir / "s1" / "d_0_0.json").read_text(encoding="utf-8"))
    assert det["4"]["ireq"] == [["coal", 139]]

    # Overview renders ghost electrolyzer footprint in purple chart.entity_ghost_color (#916191 -> ~145, 97, 145)
    ov = Image.open(res.compiled_dir / "s1" / "overview.webp").convert("RGB")
    px = ov.getpixel((30, 30))  # ov_scale=2.0 -> (15, 15) maps to (30, 30)
    assert px[0] > 120 and px[2] > 120 and px[1] < px[0] - 25, f"Expected purple ghost overview pixel, got {px}"


def test_compile_fluid_ports_windows_covers_and_ghost_buildings(tmp_path: Path) -> None:
    from PIL import Image

    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    (base_dir / "graphics").mkdir(parents=True)
    for fn in ("pp.png", "pc.png"):
        Image.new("RGBA", (64, 64), (150, 150, 160, 255)).save(base_dir / "graphics" / fn, format="PNG")

    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "fluids.zip", "mods_hash": "ffeeddccbbaa"}),
        encoding="utf-8",
    )

    pp_def = {
        "north": {"filename": "__base__/graphics/pp.png", "size": 64, "scale": 0.5},
        "east": {"filename": "__base__/graphics/pp.png", "size": 64, "scale": 0.5},
        "south": {"filename": "__base__/graphics/pp.png", "size": 64, "scale": 0.5},
        "west": {"filename": "__base__/graphics/pp.png", "size": 64, "scale": 0.5},
    }
    pc_def = {
        "north": {"filename": "__base__/graphics/pc.png", "size": 64, "scale": 0.5},
        "east": {"filename": "__base__/graphics/pc.png", "size": 64, "scale": 0.5},
        "south": {"filename": "__base__/graphics/pc.png", "size": 64, "scale": 0.5},
        "west": {"filename": "__base__/graphics/pc.png", "size": 64, "scale": 0.5},
    }

    data_raw = {
        "pipe": {
            "pipe": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "horizontal_window_bounding_box": [[-0.25, -0.28], [0.25, 0.15]],
                "vertical_window_bounding_box": [[-0.28, -0.5], [0.28, 0.2]],
                "fluid_box": {
                    "pipe_connections": [
                        {"direction": 0, "position": [0, 0]},
                        {"direction": 4, "position": [0, 0]},
                        {"direction": 8, "position": [0, 0]},
                        {"direction": 12, "position": [0, 0]},
                    ]
                },
            }
        },
        "pipe-to-ground": {
            "pipe-to-ground": {
                "selection_box": [[-0.5, -0.5], [0.5, 0.5]],
                "fluid_box": {
                    "pipe_covers": pc_def,
                    "pipe_connections": [
                        {"direction": 0, "position": [0, 0]},
                        {"connection_type": "underground", "direction": 8, "position": [0, 0], "max_underground_distance": 10},
                    ],
                },
            }
        },
        "assembling-machine": {
            "chem-plant": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "fluid_boxes_off_when_no_fluid_recipe": True,
                "fluid_boxes": [
                    {
                        "production_type": "input",
                        "pipe_picture": pp_def,
                        "pipe_covers": pc_def,
                        "pipe_connections": [{"flow_direction": "input", "direction": 0, "position": [0, -1]}],
                    },
                    {
                        "production_type": "output",
                        "pipe_picture": pp_def,
                        "pipe_covers": pc_def,
                        "pipe_connections": [{"flow_direction": "output", "direction": 8, "position": [0, 1]}],
                    },
                ],
                "energy_source": {
                    "type": "fluid",
                    "fluid_box": {
                        "filter": "steam",
                        "production_type": "input-output",
                        "pipe_covers": pc_def,
                        "pipe_connections": [{"flow_direction": "input-output", "direction": 4, "position": [1, 0]}],
                    },
                },
            }
        },
        "recipe": {
            "make-oil": {
                "ingredients": [{"type": "fluid", "name": "water", "amount": 10}],
                "results": [{"type": "fluid", "name": "crude-oil", "amount": 5}],
            },
            "solid-only": {
                "ingredients": [{"type": "item", "name": "iron-plate", "amount": 1}],
                "results": [{"type": "item", "name": "iron-gear-wheel", "amount": 1}],
            },
        },
        "fluid": {
            "water": {"base_color": [0.0, 0.34, 0.6], "flow_color": [0.7, 0.7, 0.7]},
            "crude-oil": {"base_color": [0.05, 0.05, 0.05], "flow_color": [0.5, 0.5, 0.5], "default_temperature": 10, "gas_temperature": 15},
            "steam": {"base_color": [0.5, 0.5, 0.5], "flow_color": [1.0, 1.0, 1.0], "default_temperature": 15, "gas_temperature": 15},
        },
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")

    meta = {
        "schema_version": 3,
        "game_tick": 1000,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["grass-1"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {
                    "1": {"name": "water", "amt": 200, "temp": 15, "cap": 400},
                },
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )

    ents = [
        # Straight horizontal run of 5 pipes at y=2.5, x=2.5..6.5
        {"u": 101, "n": "pipe", "t": "pipe", "x": 2.5, "y": 2.5, "fl": [{"i": 1, "seg": 1}], "pm": 2},
        {"u": 102, "n": "pipe", "t": "pipe", "x": 3.5, "y": 2.5, "fl": [{"i": 1, "seg": 1}], "pm": 10},
        {"u": 103, "n": "pipe", "t": "pipe", "x": 4.5, "y": 2.5, "fl": [{"i": 1, "seg": 1}], "pm": 10},
        {"u": 104, "n": "pipe", "t": "pipe", "x": 5.5, "y": 2.5, "fl": [{"i": 1, "seg": 1}], "pm": 10},
        {"u": 105, "n": "pipe", "t": "pipe", "x": 6.5, "y": 2.5, "fl": [{"i": 1, "seg": 1}], "pm": 8},
        # Paired pipe-to-ground (surface unconnected, underground paired to 107)
        {"u": 106, "n": "pipe-to-ground", "t": "pipe-to-ground", "x": 10.5, "y": 2.5, "d": 0, "fl": [{"i": 1, "seg": 1}], "ptg_c": 2, "ptg_u": 107},
        # Face-to-face pipe-to-ground pair (only South-facing d=8 half draws fluid icon)
        {"u": 108, "n": "pipe-to-ground", "t": "pipe-to-ground", "x": 12.5, "y": 2.5, "d": 8, "fl": [{"i": 1, "seg": 1}], "ptg_c": 3},
        {"u": 109, "n": "pipe-to-ground", "t": "pipe-to-ground", "x": 12.5, "y": 3.5, "d": 0, "fl": [{"i": 1, "seg": 1}], "ptg_c": 3},
        # Real chem-plant at (15.5, 15.5) with live fl[].pc (north connected, south unconnected, east steam)
        {
            "u": 200,
            "n": "chem-plant",
            "t": "assembling-machine",
            "x": 15.5,
            "y": 15.5,
            "d": 0,
            "rcp": "make-oil",
            "fl": [
                {"i": 1, "name": "water", "filt": "water", "pc": [[15.5, 14.5, 15.5, 13.5, "i", 1, 0, 1]]},
                {"i": 2, "filt": "crude-oil", "pc": [[15.5, 16.5, 15.5, 17.5, "o", 0, 0, 2]]},
                {"i": 3, "filt": "steam", "pc": [[16.5, 15.5, 17.5, 15.5, "b", 0, 0, 1]]},
            ],
        },
        # Ghost chem-plant at (22.5, 15.5) using prototype fallback (no pc) with real pipe directly north at (22.5, 13.5)
        {
            "u": 201,
            "n": "entity-ghost",
            "t": "entity-ghost",
            "x": 22.5,
            "y": 15.5,
            "d": 0,
            "gn": "chem-plant",
            "gt": "assembling-machine",
            "rcp": "make-oil",
        },
        {"u": 202, "n": "pipe", "t": "pipe", "x": 22.5, "y": 13.5},
        # Solid-only chem-plant (fallback should suppress crafting ports, keep energy_source steam port)
        {
            "u": 203,
            "n": "chem-plant",
            "t": "assembling-machine",
            "x": 15.5,
            "y": 24.5,
            "d": 0,
            "rcp": "solid-only",
        },
    ]
    (world_dir / "s1_entities.jsonl").write_text("\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8")
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))
    reg = json.loads((res.compiled_dir / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    det = json.loads((res.compiled_dir / "s1" / "d_0_0.json").read_text(encoding="utf-8"))
    by_u = {e[0]: e for e in reg["ents"]}

    # Fluid base_color (bc) vs flow_color (fc), liquid-below-gas_temp vs true gas, & pipe window boxes exported
    assert protos["fluids"]["water"]["bc"] == "#005799"
    assert protos["fluids"]["water"]["fc"] == "#b2b2b2"
    assert "g" not in protos["fluids"]["crude-oil"]  # default_temperature 10 < gas_temperature 15 -> liquid
    assert protos["fluids"]["steam"]["g"] is True
    pipe_p = next(e for e in protos["entities"] if e["n"] == "pipe")
    assert pipe_p["h_wb"] == [-0.25, -0.28, 0.25, 0.15]
    assert pipe_p["v_wb"] == [-0.28, -0.5, 0.28, 0.2]

    # Straight pipe run (u=102,103,104): alternating windowed (pw=1) and non-windowed (icon) segments; endings have no pw
    assert "pw" not in by_u[101][6] and "pw" not in by_u[105][6]
    win_flags = [by_u[u][6].get("pw", 0) for u in (102, 103, 104)]
    assert win_flags == [1, 0, 1], f"Expected alternating straight-pipe windows, got {win_flags}"

    # Visually verified in Factorio 2.1.25 refshots: single pipe-to-grounds show their fluid icon;
    # direct face-to-face pipe-to-ground pairs suppress the N/W half so only 1 icon draws (d=8 half)
    assert by_u[106][6].get("ptg_ic") == 1
    assert len(by_u[106][6].get("fc", [])) == 1  # North unconnected surface cover
    assert det["106"]["ptg_u"] == 107
    assert by_u[108][6].get("ptg_ic") == 1 and "ptg_ic" not in by_u[109][6]

    # Real chem-plant (u=200): 3 Alt-mode fluid ports (water in, crude-oil out, steam in-out), pc stripped from detail
    fp200 = by_u[200][6]["fp"]
    assert len(fp200) == 3
    assert (fp200[0][2], fp200[0][3], fp200[0][4]) == (0, 0, "water")
    assert (fp200[1][2], fp200[1][3], fp200[1][4]) == (8, 1, "crude-oil")
    assert (fp200[2][2], fp200[2][3], fp200[2][4]) == (4, 2, "steam")
    assert all("pc" not in f for f in det["200"]["fl"])

    # Real chem-plant fc: North has pipe_picture (connected, sdo=-1), South has pipe_picture + pipe_cover (unconnected),
    # East (energy_source) has pipe_cover (unconnected)
    fc200 = by_u[200][6]["fc"]
    assert len(fc200) == 4
    fc_north = [c for c in fc200 if c[2] == 0]
    fc_south = [c for c in fc200 if c[2] == 8]
    fc_east = [c for c in fc200 if c[2] == 4]
    assert len(fc_north) == 1 and fc_north[0][3] == 0 and fc_north[0][5] == -1
    assert [c[3] for c in fc_south] == [0, 1]  # pipe_picture then pipe_cover
    assert len(fc_east) == 1 and fc_east[0][3] == 1

    # Real pipe (u=202) north of ghost chem-plant (u=201) connects South (mask=4)!
    assert by_u[202][4] == 4
    assert len(by_u[201][6]["fp"]) == 3

    # Solid-only chem-plant (u=203) hides crafting fluid ports, keeps energy_source steam port
    fp203 = by_u[203][6]["fp"]
    assert len(fp203) == 1 and fp203[0][4] == "steam"


def test_compile_world_rolling_stock_colours_vss_and_draw_data(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)

    data_raw = {
        "locomotive": {
            "locomotive": {
                "selection_box": [[-1, -3], [1, 3]],
                "vertical_selection_shift": -0.5,
                "color": {"r": 0.92, "g": 0.07, "b": 0.0, "a": 1.0},
            }
        },
        "cargo-wagon": {
            "cargo-wagon": {
                "selection_box": [[-1, -2.703125], [1, 3.296875]],
                "vertical_selection_shift": -0.796875,
                "color": {"r": 0.43, "g": 0.23, "b": 0.0, "a": 1.0},
            }
        },
        "train-stop": {
            "train-stop": {
                "selection_box": [[-1, -1], [1, 1]],
                "color": [0.95, 0.0, 0.0, 1.0],
            }
        },
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")

    meta = {
        "schema_version": 1,
        "game_tick": 500,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["grass-1"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(
        json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8"
    )
    ents = [
        {
            "u": 301,
            "n": "locomotive",
            "t": "locomotive",
            "x": 10.0,
            "y": 10.5,
            "o": 0.0,
            "dd": [10.0, 11.0, 0.0],
            "col": [0.2, 0.8, 0.4, 0.5],
        },
        {
            "u": 302,
            "n": "cargo-wagon",
            "t": "cargo-wagon",
            "x": 10.0,
            "y": 17.5,
            "o": 0.0,
            "dd": [10.0, 18.297, 0.0],
            "col": [0.1, 0.2, 0.9, 1.0],
        },
        {
            "u": 303,
            "n": "entity-ghost",
            "t": "entity-ghost",
            "gn": "cargo-wagon",
            "gt": "cargo-wagon",
            "x": 14.0,
            "y": 17.5,
            "o": 0.0,
        },
        {
            "u": 304,
            "n": "train-stop",
            "t": "train-stop",
            "x": 8.0,
            "y": 7.0,
            "d": 0,
            "bn": "Iron Drop",
        },
    ]
    (world_dir / "s1_entities.jsonl").write_text("\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8")
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))
    reg = json.loads((res.compiled_dir / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    p_by_name = {p["n"]: p for p in protos["entities"]}
    by_u = {e[0]: e for e in reg["ents"]}

    # Prototype default colours (dc) and vertical_selection_shift (vss)
    assert p_by_name["locomotive"]["dc"] == [0.92, 0.07, 0.0, 1.0]
    assert p_by_name["locomotive"]["vss"] == -0.5
    assert p_by_name["cargo-wagon"]["dc"] == [0.43, 0.23, 0.0, 1.0]
    assert p_by_name["cargo-wagon"]["vss"] == -0.796875
    assert p_by_name["train-stop"]["dc"] == [0.95, 0.0, 0.0, 1.0]
    assert "vss" not in p_by_name["train-stop"]

    # Entity extra: dd passthrough and alpha-preserving col encoding
    assert by_u[301][6]["dd"] == [10.0, 11.0, 0.0]
    assert by_u[301][6]["col"] == "#33cc6680"
    assert by_u[302][6]["dd"] == [10.0, 18.297, 0.0]
    assert by_u[302][6]["col"] == "#1a33e6"
    assert "dd" not in (by_u[303][6] or {})


def test_compile_phase1_poles_wires_drills_tanks_heat_and_decos(tmp_path: Path) -> None:
    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)
    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "phase1.zip", "mods_hash": "001122334455"}),
        encoding="utf-8",
    )

    data_raw = {
        "electric-pole": {
            "big-electric-pole": {
                "selection_box": [[-1, -1], [1, 1]],
                "connection_points": [
                    {"wire": {"copper": [0, -3.8], "red": [0.9, -3.3], "green": [-0.9, -3.3]}, "shadow": {"copper": [3.8, -0.5], "red": [4.7, 0], "green": [3.2, 0]}},
                    {"wire": {"copper": [0.5, -3.7], "red": [0.6, -2.9], "green": [-0.6, -3.8]}, "shadow": {"copper": [4.4, -0.4], "red": [4.4, 0.4], "green": [3.2, -0.5]}},
                    {"wire": {"copper": [0.7, -3.3], "red": [0.0, -2.7], "green": [0.0, -3.9]}, "shadow": {"copper": [4.6, 0], "red": [3.8, 0.6], "green": [3.8, -0.6]}},
                    {"wire": {"copper": [0.5, -2.9], "red": [-0.6, -2.9], "green": [0.6, -3.7]}, "shadow": {"copper": [4.3, 0.4], "red": [3.2, 0.5], "green": [4.5, -0.5]}},
                ],
            }
        },
        "power-switch": {
            "power-switch": {
                "selection_box": [[-1, -1], [1, 1]],
                "left_wire_connection_point": {"wire": {"copper": [-0.8, -0.9]}, "shadow": {"copper": [-0.25, -0.06]}},
                "right_wire_connection_point": {"wire": {"copper": [0.9, -0.9]}, "shadow": {"copper": [1.4, 0.0]}},
                "circuit_wire_connection_point": {"wire": {"red": [-0.5, 0.9], "green": [-0.75, 0.9]}, "shadow": {"red": [-0.4, 1.1], "green": [-0.7, 1.1]}},
            }
        },
        "mining-drill": {
            "electric-mining-drill": {
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
                "vector_to_place_result": [0, -1.85],
                "input_fluid_box": {
                    "pipe_connections": [{"flow_direction": "input-output", "direction": 4, "position": [1, 0]}]
                },
            }
        },
        "resource": {
            "coal": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]], "minable": {"mining_time": 1}},
            "uranium-ore": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]], "minable": {"mining_time": 2, "required_fluid": "sulfuric-acid"}},
        },
        "storage-tank": {
            "tailings-pond": {
                "selection_box": [[-9, -9], [9, 9]],
                "window_bounding_box": [[-9, -9], [9, 9]],
                "pictures": {"fluid_background": {"filename": "__py__/empty.png", "width": 1, "height": 1}},
                "fluid_box": {"pipe_connections": [{"flow_direction": "input-output", "direction": 8, "position": [0, 8]}]},
            }
        },
        "boiler": {
            "coal-boiler": {"selection_box": [[-1, -1.5], [1, 1.5]], "energy_source": {"type": "burner"}},
            "heat-exchanger": {"selection_box": [[-1, -1.5], [1, 1.5]], "energy_source": {"type": "heat"}},
        },
        "heat-pipe": {"heat-pipe": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "pipe": {"pipe": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "optimized-decorative": {"green-carpet-grass": {"render_layer": "decals"}},
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")

    meta = {
        "schema_version": 1,
        "game_tick": 720000,
        "ticks_played": 216000,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "wire_types": ["copper", "red", "green"],
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["grass-1"],
                "decorative_palette": ["green-carpet-grass"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8")
    (world_dir / "s1_decoratives.jsonl").write_text(json.dumps({"cx": 0, "cy": 0, "d": [0, 3, 4, 2]}) + "\n", encoding="utf-8")

    ents = [
        # Two horizontal big-electric-poles (should compute d=8!) + closed power-switch
        {"u": 1, "n": "big-electric-pole", "t": "electric-pole", "x": 4.0, "y": 4.0},
        {"u": 2, "n": "big-electric-pole", "t": "electric-pole", "x": 14.0, "y": 4.0},
        {"u": 3, "n": "power-switch", "t": "power-switch", "x": 9.0, "y": 8.0, "ps": True},
        # Dry coal drill vs wet uranium drill
        {"u": 4, "n": "electric-mining-drill", "t": "mining-drill", "x": 4.5, "y": 14.5, "mt": "coal", "st": "working"},
        {"u": 5, "n": "electric-mining-drill", "t": "mining-drill", "x": 10.5, "y": 14.5, "mt": "uranium-ore", "fl": [{"i": 1, "name": "sulfuric-acid", "pc": [[11.5, 14.5, 12.5, 14.5, "b", 1, 0, 1]]}]},
        # Tailings pond with empty fluid_background -> should omit proto.wb & omit fluid droplet on fp port
        {"u": 6, "n": "tailings-pond", "t": "storage-tank", "x": 20.0, "y": 20.0, "fl": [{"i": 1, "name": "tar", "amt": 100, "cap": 1000, "pc": [[20.0, 28.0, 20.0, 29.0, "b", 0, 0, 1]]}]},
        # Coal boiler adjacent to heat-pipe (must NOT connect!) vs heat-exchanger adjacent to heat-pipe (MUST connect!)
        {"u": 7, "n": "coal-boiler", "t": "boiler", "x": 2.0, "y": 24.5},
        {"u": 8, "n": "heat-pipe", "t": "heat-pipe", "x": 3.5, "y": 24.5},
        {"u": 9, "n": "heat-exchanger", "t": "boiler", "x": 5.0, "y": 24.5},
        # Two adjacent real pipes with pm=0 (incompatible fluids in Factorio!) -> must NOT merge!
        {"u": 10, "n": "pipe", "t": "pipe", "x": 10.5, "y": 24.5, "pm": 0},
        {"u": 11, "n": "pipe", "t": "pipe", "x": 11.5, "y": 24.5, "pm": 0},
    ]
    (world_dir / "s1_entities.jsonl").write_text("\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8")
    wires = [
        [1, 7, 2, 7, 1],  # copper pole-to-pole horizontal
        [1, 7, 3, 8, 1],  # copper pole-1 to power-switch LEFT
        [2, 7, 3, 9, 1],  # copper pole-2 to power-switch RIGHT
    ]
    (world_dir / "s1_wires.jsonl").write_text("\n".join(json.dumps(w) for w in wires) + "\n", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    manifest = json.loads((res.compiled_dir / "manifest.json").read_text(encoding="utf-8"))
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))
    reg = json.loads((res.compiled_dir / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    by_u = {e[0]: e for e in reg["ents"]}
    p_by_name = {p["n"]: p for p in protos["entities"]}

    # playtime_hours uses ticks_played (216000 = 1.0h), NOT game_tick (720000 = 3.33h)
    assert manifest["playtime_hours"] == 1.0
    # Horizontal poles computed d=8, and power-switch left/right wire endpoints are separated + include shadow coords!
    assert by_u[1][4] in (4, 8, 12) and by_u[2][4] in (4, 8, 12)
    assert by_u[3][6]["ps"] == 1 and by_u[3][6]["wk"] == 1
    sw_wires = [w for w in reg["wires"] if w[5] == 3 or w[6] == 3]
    assert len(sw_wires) == 2 and len(sw_wires[0]) == 12
    assert sw_wires[0][2] != sw_wires[1][2]  # distinct left (-0.8) vs right (+0.9) X on power-switch!
    # Dry coal drill has NO fp arrows & wk=1; wet uranium drill has wet=1 & arrow without fluid droplet
    assert "fp" not in by_u[4][6] and by_u[4][6]["wk"] == 1
    assert by_u[5][6]["wet"] == 1 and by_u[5][6]["fp"][0][4] is None
    # Tailings pond omits degenerate/empty wb & omits droplet icon on tank fp port
    assert "wb" not in p_by_name["tailings-pond"]
    assert by_u[6][6]["fp"][0][4] is None
    # Heat-pipe connects East (bit 2) to heat-exchanger, NOT West (bit 8) to coal-boiler
    assert (by_u[8][4] & 2) != 0 and (by_u[8][4] & 8) == 0
    # Adjacent real pipes with pm=0 do NOT merge
    assert by_u[10][4] == 0 and by_u[11][4] == 0
    # Decoratives bucketed into region
    assert reg["decos"] == [[0, 0, [0, 3, 4, 2]]]


def test_compile_world_prunes_unused_rolling_stock_angles(tmp_path: Path) -> None:
    from PIL import Image

    factorio_dir = tmp_path / "factorio"
    base_dir = factorio_dir / "data" / "base"
    (base_dir / "graphics").mkdir(parents=True)
    Image.new("RGBA", (64, 64), (200, 60, 60, 255)).save(base_dir / "graphics" / "loco.png", format="PNG")

    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "rs.zip", "mods_hash": "rsprune12345"}),
        encoding="utf-8",
    )
    data_raw = {
        "locomotive": {
            "locomotive": {
                "selection_box": [[-1, -3], [1, 3]],
                "pictures": {
                    "rotated": {"filename": "__base__/graphics/loco.png", "size": 64, "direction_count": 1, "scale": 0.5}
                },
            }
        },
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    meta = {
        "schema_version": 3,
        "game_tick": 1000,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [32, 32],
                "tile_palette": ["grass-1"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8")
    # Single locomotive at curved angle o = 0.125 (r8) -> should bake only r8 + cardinals {r0, r16, r32, r48}!
    (world_dir / "s1_entities.jsonl").write_text(
        json.dumps({"u": 1, "n": "locomotive", "t": "locomotive", "x": 10.0, "y": 10.0, "o": 0.125, "dd": [10.0, 10.0, 0.125, 0.0]}) + "\n",
        encoding="utf-8",
    )
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    res = compile_world(data_dir, factorio_dir)
    atlas_manifest = json.loads((res.atlas_summary.cache_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
    assert set(atlas_manifest["entity_variants"]["locomotive"].keys()) == {"r0", "r8", "r16", "r32", "r48"}
    assert len(atlas_manifest["entity_lod_pages"]) == len(atlas_manifest["entity_pages"])


def test_compile_inserter_belt_drop_lane_offsets(tmp_path: Path) -> None:
    """Verify Factorio 2.1.25 inserter belt-lane drop targets for flipped/unflipped & all belt connectables."""
    factorio_dir = tmp_path / "factorio"
    (factorio_dir / "data" / "base").mkdir(parents=True)

    data_dir = tmp_path / "data"
    raw_dir = data_dir / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    (data_dir / "extract_info.json").write_text(
        json.dumps({"save_filename": "ins.zip", "mods_hash": "inslane12345"}),
        encoding="utf-8",
    )
    data_raw = {
        "inserter": {
            "fast-inserter": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]},
            "long-handed-inserter": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]},
        },
        "transport-belt": {"transport-belt": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "underground-belt": {"underground-belt": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "splitter": {"splitter": {"selection_box": [[-0.9, -0.5], [0.9, 0.5]]}},
        "loader": {"loader": {"selection_box": [[-0.5, -1.0], [0.5, 1.0]]}},
        "container": {"iron-chest": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    meta = {
        "schema_version": 5,
        "game_tick": 1000,
        "game_version": "2.1.25",
        "active_mods": {"base": "2.1.25"},
        "surfaces": [
            {
                "index": 1,
                "name": "nauvis",
                "world_min": [0, 0],
                "world_max": [64, 32],
                "tile_palette": ["grass-1"],
                "stations": [],
                "tags": [],
                "logistic_networks": [],
                "fluid_segments": {},
                "trains": [],
            }
        ],
    }
    (world_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (world_dir / "s1_tiles.jsonl").write_text(json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8")

    def ins_ent(u: int, x: float, y: float, d: int, pu: list[float], dr: list[float], *, m: bool = False, ghost: bool = False, name: str = "fast-inserter") -> dict:
        rec: dict = {
            "u": u,
            "n": "entity-ghost" if ghost else name,
            "t": "entity-ghost" if ghost else "inserter",
            "x": x,
            "y": y,
            "d": d,
            "ins": {"pu": pu, "dr": dr},
        }
        if ghost:
            rec["gn"] = name
            rec["gt"] = "inserter"
        if m:
            rec["m"] = True
        return rec

    ents = [
        # 1-2: Parallel AWAY (belt S=8, inserter d=0 drops S) unflipped -> West (-0.234), flipped -> East (+0.234)
        {"u": 101, "n": "transport-belt", "t": "transport-belt", "x": 2.5, "y": 3.5, "d": 8},
        ins_ent(1, 2.5, 2.5, 0, [2.5, 1.5], [2.5, 3.7], m=False),
        {"u": 102, "n": "transport-belt", "t": "transport-belt", "x": 5.5, "y": 3.5, "d": 8},
        ins_ent(2, 5.5, 2.5, 0, [5.5, 1.5], [5.5, 3.7], m=True),
        # 3-4: Parallel TOWARDS (belt N=0, inserter d=0 drops S) unflipped -> East (+0.234), flipped -> West (-0.234)
        {"u": 103, "n": "transport-belt", "t": "transport-belt", "x": 8.5, "y": 3.5, "d": 0},
        ins_ent(3, 8.5, 2.5, 0, [8.5, 1.5], [8.5, 3.7], m=False),
        {"u": 104, "n": "transport-belt", "t": "transport-belt", "x": 11.5, "y": 3.5, "d": 0},
        ins_ent(4, 11.5, 2.5, 0, [11.5, 1.5], [11.5, 3.7], m=True),
        # 5-6: Perpendicular belt (belt E=4, inserter d=0 drops S) -> BOTH snap to far lane y=3.734, x=center
        {"u": 105, "n": "transport-belt", "t": "transport-belt", "x": 14.5, "y": 3.5, "d": 4},
        ins_ent(5, 14.5, 2.5, 0, [14.5, 1.5], [14.5, 3.7], m=False),
        {"u": 106, "n": "transport-belt", "t": "transport-belt", "x": 17.5, "y": 3.5, "d": 4},
        ins_ent(6, 17.5, 2.5, 0, [17.5, 1.5], [17.5, 3.7], m=True),
        # 7-8: Curved belt left (W->N, d=0, bs=left): inserter dropping N (d=8) -> inner 45deg midpoint, identical flip/unflip
        {"u": 107, "n": "transport-belt", "t": "transport-belt", "x": 20.5, "y": 1.5, "d": 0, "bs": "left"},
        ins_ent(7, 20.5, 2.5, 8, [20.5, 3.5], [20.5, 1.3], m=False),
        {"u": 108, "n": "transport-belt", "t": "transport-belt", "x": 23.5, "y": 1.5, "d": 0, "bs": "left"},
        ins_ent(8, 23.5, 2.5, 8, [23.5, 3.5], [23.5, 1.3], m=True),
        # 9: Curved belt left, inserter dropping S (d=0) -> outer 45deg midpoint
        {"u": 109, "n": "transport-belt", "t": "transport-belt", "x": 26.5, "y": 3.5, "d": 0, "bs": "left"},
        ins_ent(9, 26.5, 2.5, 0, [26.5, 1.5], [26.5, 3.7], m=False),
        # 10-11: Underground belt (parallel away S=8, output) unflipped/flipped
        {"u": 110, "n": "underground-belt", "t": "underground-belt", "x": 29.5, "y": 3.5, "d": 8, "ug": "output"},
        ins_ent(10, 29.5, 2.5, 0, [29.5, 1.5], [29.5, 3.7], m=False),
        {"u": 111, "n": "underground-belt", "t": "underground-belt", "x": 32.5, "y": 3.5, "d": 8, "ug": "output"},
        ins_ent(11, 32.5, 2.5, 0, [32.5, 1.5], [32.5, 3.7], m=True),
        # 12-13: 2-tile Splitter at x=36.0, y=3.5 (d=8) spans tiles x=35 and x=36
        {"u": 112, "n": "splitter", "t": "splitter", "x": 36.0, "y": 3.5, "d": 8},
        ins_ent(12, 35.5, 2.5, 0, [35.5, 1.5], [35.5, 3.7], m=False),
        ins_ent(13, 36.5, 2.5, 0, [36.5, 1.5], [36.5, 3.7], m=True),
        # 14: Ghost inserter -> Ghost belt (parallel away S=8, flipped -> East lane)
        {"u": 114, "n": "entity-ghost", "t": "entity-ghost", "gn": "transport-belt", "gt": "transport-belt", "x": 39.5, "y": 3.5, "d": 8},
        ins_ent(14, 39.5, 2.5, 0, [39.5, 1.5], [39.5, 3.7], m=True, ghost=True),
        # 15: Long-handed inserter -> parallel away belt (d=8 drops N onto N-belt at y=0.5), flipped -> West lane
        {"u": 115, "n": "transport-belt", "t": "transport-belt", "x": 42.5, "y": 0.5, "d": 0},
        ins_ent(15, 42.5, 2.5, 8, [42.5, 4.5], [42.5, 0.3], m=True, name="long-handed-inserter"),
        # 16: Non-belt target (chest) -> stays 4-element ins (no belt target appended)
        {"u": 116, "n": "iron-chest", "t": "container", "x": 45.5, "y": 3.5},
        ins_ent(16, 45.5, 2.5, 0, [45.5, 1.5], [45.5, 3.7], m=True),
        # 17: 1x2 Loader at x=48.5, y=4.0 (d=8) spans tiles y=3 and y=4 -> inserter at (48.5, 2.5) drops into y=3
        {"u": 117, "n": "loader", "t": "loader", "x": 48.5, "y": 4.0, "d": 8, "ld_t": "output"},
        ins_ent(17, 48.5, 2.5, 0, [48.5, 1.5], [48.5, 3.7], m=True),
    ]
    (world_dir / "s1_entities.jsonl").write_text("\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8")
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    compile_world(data_dir, factorio_dir)
    reg = json.loads((data_dir / "compiled" / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    by_u = {e[0]: e for e in reg["ents"]}

    # Parallel away S-belt: unflipped -> West (2.5 - 0.234 = 2.266), flipped -> East (5.5 + 0.234 = 5.734)
    assert by_u[1][6]["ins"] == [2.5, 1.5, 2.5, 3.7, 2.266, 3.7]
    assert by_u[2][6]["ins"] == [5.5, 1.5, 5.5, 3.7, 5.734, 3.7]

    # Parallel towards N-belt: unflipped -> East (8.5 + 0.234 = 8.734), flipped -> West (11.5 - 0.234 = 11.266)
    assert by_u[3][6]["ins"] == [8.5, 1.5, 8.5, 3.7, 8.734, 3.7]
    assert by_u[4][6]["ins"] == [11.5, 1.5, 11.5, 3.7, 11.266, 3.7]

    # Perpendicular E-belt: both unflipped & flipped drop on far lane (y = 3.5 + 0.234 = 3.734)
    assert by_u[5][6]["ins"] == [14.5, 1.5, 14.5, 3.7, 14.5, 3.734]
    assert by_u[6][6]["ins"] == [17.5, 1.5, 17.5, 3.7, 17.5, 3.734]

    # Curved left belt (W->N): drop N picks inner 45deg midpoint (20 + 0.188, 1 + 0.188); flip has no effect
    assert by_u[7][6]["ins"] == [20.5, 3.5, 20.5, 1.3, 20.188, 1.188]
    assert by_u[8][6]["ins"] == [23.5, 3.5, 23.5, 1.3, 23.188, 1.188]
    # Curved left belt (W->N): drop S picks outer 45deg midpoint (26 + 0.519, 3 + 0.519)
    assert by_u[9][6]["ins"] == [26.5, 1.5, 26.5, 3.7, 26.519, 3.519]

    # Underground belt: same right/left lane rule
    assert by_u[10][6]["ins"] == [29.5, 1.5, 29.5, 3.7, 29.266, 3.7]
    assert by_u[11][6]["ins"] == [32.5, 1.5, 32.5, 3.7, 32.734, 3.7]

    # 2-tile Splitter: both left tile (35) and right tile (36) resolve
    assert by_u[12][6]["ins"] == [35.5, 1.5, 35.5, 3.7, 35.266, 3.7]
    assert by_u[13][6]["ins"] == [36.5, 1.5, 36.5, 3.7, 36.734, 3.7]

    # Ghost inserter -> ghost belt
    assert by_u[14][6]["ins"] == [39.5, 1.5, 39.5, 3.7, 39.734, 3.7]

    # Long-handed inserter -> N-belt flipped -> West lane (42.5 - 0.234 = 42.266)
    assert by_u[15][6]["ins"] == [42.5, 4.5, 42.5, 0.3, 42.266, 0.3]

    # Chest (non-belt): remains compact 4-element tuple
    assert by_u[16][6]["ins"] == [45.5, 1.5, 45.5, 3.7]

    # 1x2 Loader: S-moving, flipped -> East lane (48.5 + 0.234 = 48.734)
    assert by_u[17][6]["ins"] == [48.5, 1.5, 48.5, 3.7, 48.734, 3.7]


def test_surface_classification_and_delta_v_sorting() -> None:
    # Space Exploration mix with explicit delta_v, spaceships, vaults, and internal surfaces
    se_raw = [
        {"index": 11, "name": "starmap-1", "localised_name": "starmap-1", "zone_type": "starmap", "is_internal": True},
        {"index": 24, "name": "spaceship-17", "localised_name": "spaceship-17", "zone_type": "spaceship"},
        {"index": 15, "name": "Vault 1252.5", "localised_name": "Vault 1252.5", "zone_type": "vault"},
        {"index": 9, "name": "Shennong", "localised_name": "Shennong", "zone_type": "planet", "delta_v": 4500, "hierarchy_index": 20},
        {"index": 2, "name": "aai-signals", "localised_name": "aai-signals"},
        {"index": 3, "name": "Nauvis Orbit", "localised_name": "Nauvis Orbit", "zone_type": "orbit", "delta_v": 100, "hierarchy_index": 2},
        {"index": 10, "name": "spaceship-5", "localised_name": "spaceship-5", "zone_type": "spaceship"},
        {"index": 6, "name": "Eshu", "localised_name": "Eshu", "zone_type": "moon", "delta_v": 1200, "hierarchy_index": 5},
        {"index": 116, "name": "Vault 879.32", "localised_name": "Vault 879.32", "zone_type": "vault"},
        {"index": 1, "name": "nauvis", "localised_name": "nauvis", "is_planet": True, "zone_type": "planet", "delta_v": 0, "hierarchy_index": 1},
    ]
    enriched = [{**s, **classify_surface_metadata(s)} for s in se_raw]
    ordered = sort_surfaces_manifest(enriched)
    assert [s["name"] for s in ordered] == [
        "nauvis",
        "Nauvis Orbit",
        "Eshu",
        "Shennong",
        "spaceship-5",
        "spaceship-17",
        "Vault 879.32",
        "Vault 1252.5",
        "aai-signals",
        "starmap-1",
    ]
    assert [s["is_internal"] for s in ordered[-2:]] == [True, True]
    assert all(not s["is_internal"] for s in ordered[:-2])

    # Legacy export without delta_v falls back to Nauvis first, then alphabetical, then natural spaceships/vaults
    legacy_raw = [
        {"index": 4, "name": "Shennong", "localised_name": "Shennong"},
        {"index": 2, "name": "starmap-2", "localised_name": "starmap-2"},
        {"index": 3, "name": "Arkoth Orbit", "localised_name": "Arkoth Orbit"},
        {"index": 5, "name": "Arkoth", "localised_name": "Arkoth"},
        {"index": 1, "name": "nauvis", "localised_name": "nauvis", "is_planet": True},
        {"index": 9, "name": "spaceship-13", "localised_name": "spaceship-13"},
        {"index": 8, "name": "spaceship-4", "localised_name": "spaceship-4"},
    ]
    legacy_ordered = sort_surfaces_manifest([{**s, **classify_surface_metadata(s)} for s in legacy_raw])
    assert [s["name"] for s in legacy_ordered] == [
        "nauvis",
        "Arkoth",
        "Arkoth Orbit",
        "Shennong",
        "spaceship-4",
        "spaceship-13",
        "starmap-2",
    ]

    # Space Age distance_km ordering + space platforms group
    sa_raw = [
        {"index": 5, "name": "aquilo", "localised_name": "Aquilo", "is_planet": True, "space_distance_km": 45000},
        {"index": 4, "name": "platform-2", "localised_name": "Hauler 10", "is_space_platform": True},
        {"index": 2, "name": "vulcanus", "localised_name": "Vulcanus", "is_planet": True, "space_distance_km": 15000},
        {"index": 3, "name": "platform-1", "localised_name": "Hauler 2", "is_space_platform": True},
        {"index": 1, "name": "nauvis", "localised_name": "Nauvis", "is_planet": True, "space_distance_km": 0},
    ]
    sa_ordered = sort_surfaces_manifest([{**s, **classify_surface_metadata(s)} for s in sa_raw])
    assert [s["name"] for s in sa_ordered] == ["nauvis", "vulcanus", "aquilo", "platform-1", "platform-2"]


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required")
def test_map_app_surface_selector_grouping_js(tmp_path: Path) -> None:
    map_app_js = Path(__file__).resolve().parents[1] / "src" / "factorio_explorer" / "web" / "map" / "app.js"
    runner = tmp_path / "test_surface_selector.mjs"
    runner.write_text(
        f"""
import assert from "node:assert/strict";
import {{ organizeSurfacesForSelector, formatSurfaceOptionLabel }} from {json.dumps(map_app_js.as_uri())};

const seSurfaces = [
  {{ index: 2, name: "aai-signals", localised_name: "aai-signals" }},
  {{ index: 5, name: "starmap-2", localised_name: "starmap-2" }},
  {{ index: 24, name: "spaceship-17", localised_name: "spaceship-17" }},
  {{ index: 10, name: "spaceship-5", localised_name: "spaceship-5" }},
  {{ index: 15, name: "Vault 1252.5", localised_name: "Vault 1252.5" }},
  {{ index: 116, name: "Vault 879.32", localised_name: "Vault 879.32" }},
  {{ index: 9, name: "Shennong", localised_name: "Shennong", delta_v: 4500 }},
  {{ index: 3, name: "Nauvis Orbit", localised_name: "Nauvis Orbit", delta_v: 100 }},
  {{ index: 1, name: "nauvis", localised_name: "nauvis", is_planet: true, delta_v: 0 }},
];

const res = organizeSurfacesForSelector(seSurfaces);
assert.deepEqual(
  res.visibleSurfaces.map((s) => s.name),
  ["nauvis", "Nauvis Orbit", "Shennong", "spaceship-5", "spaceship-17", "Vault 879.32", "Vault 1252.5"],
);
assert.deepEqual(res.groups.map((g) => g.label), ["Planets & Zones", "Spaceships", "Vaults"]);
assert.equal(formatSurfaceOptionLabel(res.groups[0].items[0].surface, res.groups[0].items[0].meta, true), "nauvis");
assert.equal(formatSurfaceOptionLabel(res.groups[0].items[1].surface, res.groups[0].items[1].meta, true), "Nauvis Orbit (100 Δv)");
assert.equal(formatSurfaceOptionLabel(res.groups[0].items[2].surface, res.groups[0].items[2].meta, true), "Shennong (4,500 Δv)");

// Space Age platforms get Space Platforms group label and km suffix
const saRes = organizeSurfacesForSelector([
  {{ index: 3, name: "platform-1", localised_name: "Cargo 1", is_space_platform: true }},
  {{ index: 2, name: "vulcanus", localised_name: "Vulcanus", is_planet: true, space_distance_km: 15000 }},
  {{ index: 1, name: "nauvis", localised_name: "Nauvis", is_planet: true, space_distance_km: 0 }},
]);
assert.deepEqual(saRes.groups.map((g) => g.label), ["Planets & Zones", "Space Platforms"]);
assert.equal(formatSurfaceOptionLabel(saRes.groups[0].items[1].surface, saRes.groups[0].items[1].meta, true), "Vulcanus (15,000 km)");

console.log("MAP_SURFACE_SELECTOR_OK");
""",
        encoding="utf-8",
    )
    proc = subprocess.run(["node", str(runner)], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Map surface selector JS test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}"
    assert "MAP_SURFACE_SELECTOR_OK" in proc.stdout


def test_world_compiler_routes_space_age_plants_into_tree_layer(tmp_path: Path) -> None:
    """Space Age `plant` entities (e.g. Gleba yumako-tree) bucket into `trees` with variation & tint fields."""
    from factorio_explorer.map.world_compiler import compile_world

    raw_dir = tmp_path / "raw"
    world_dir = raw_dir / "world"
    world_dir.mkdir(parents=True)
    fdir = tmp_path / "factorio"
    (fdir / "data" / "core").mkdir(parents=True)
    (fdir / "data" / "base").mkdir(parents=True)

    data_raw = {
        "tile": {"grass-1": {"map_color": [50, 90, 40]}},
        "plant": {
            "yumako-tree": {
                "name": "yumako-tree",
                "type": "plant",
                "collision_box": [[-0.4, -0.4], [0.4, 0.4]],
                "selection_box": [[-0.9, -2.0], [0.9, 0.4]],
                "map_color": [120, 180, 70],
            }
        },
        "assembling-machine": {
            "assembling-machine-1": {
                "name": "assembling-machine-1",
                "type": "assembling-machine",
                "collision_box": [[-1.2, -1.2], [1.2, 1.2]],
                "selection_box": [[-1.5, -1.5], [1.5, 1.5]],
            }
        },
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    (world_dir / "meta.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "game_tick": 60,
                "ticks_played": 60,
                "seed": 1,
                "game_version": "2.1.28",
                "active_mods": {"base": "2.1.28"},
                "surfaces": [
                    {
                        "index": 1,
                        "name": "gleba",
                        "localised_name": "Gleba",
                        "is_planet": True,
                        "world_min": [0, 0],
                        "world_max": [32, 32],
                        "tile_palette": ["grass-1"],
                        "decorative_palette": [],
                        "stations": [],
                        "tags": [],
                        "logistic_networks": [],
                        "fluid_segments": {},
                        "trains": [],
                        "entity_count": 2,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (world_dir / "s1_tiles.jsonl").write_text(json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8")
    (world_dir / "s1_decoratives.jsonl").write_text("", encoding="utf-8")
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")
    (world_dir / "s1_entities.jsonl").write_text(
        json.dumps({"n": "yumako-tree", "t": "plant", "x": 5.5, "y": 6.5, "gv": 2, "tc": 1, "ts": 0, "tg": 0}) + "\n"
        + json.dumps({"n": "assembling-machine-1", "t": "assembling-machine", "x": 12.5, "y": 12.5, "u": 10}) + "\n",
        encoding="utf-8",
    )

    compile_world(data_dir=tmp_path, factorio_dir=fdir)
    reg = json.loads((tmp_path / "compiled" / "s1" / "r_0_0.json").read_text(encoding="utf-8"))
    assert len(reg["trees"]) == 1
    assert reg["trees"][0][1:5] == [5.5, 6.5, 2, 1]
    assert len(reg["ents"]) == 1  # Only assembling-machine-1 in factory entities!

    # Also verify legacy 1.1 rails are present in web/map/spatial.js HIT_PRIORITY
    spatial_js = (
        Path(__file__).resolve().parents[1] / "src" / "factorio_explorer" / "web" / "map" / "spatial.js"
    ).read_text(encoding="utf-8")
    assert '"legacy-straight-rail": 30' in spatial_js
    assert '"legacy-curved-rail": 30' in spatial_js


def test_compile_world_storage_slots_stack_sizes_empty_fluids_and_train_consist(tmp_path: Path) -> None:
    """Verify item stack_size (ss), inv.sl, rfb/inf/lid/prx, empty non-pipe fluids, and train car_list."""
    from PIL import Image

    fdir = tmp_path / "factorio"
    (fdir / "data" / "base").mkdir(parents=True)

    raw_dir = tmp_path / "raw"
    world_dir = raw_dir / "world"
    icons_dir = raw_dir / "icons"
    world_dir.mkdir(parents=True)
    for sub in ("item", "entity"):
        (icons_dir / sub).mkdir(parents=True)
    for icon_rel in (
        "item/iron-plate.png",
        "item/firearm-magazine.png",
        "item/speed-module.png",
        "item/automation-science-pack.png",
        "item/copper-plate.png",
        "item/steel-plate.png",
        "entity/steel-chest.png",
    ):
        Image.new("RGBA", (32, 32), (180, 140, 80, 255)).save(icons_dir / icon_rel, format="PNG")

    (tmp_path / "store.json").write_text(
        json.dumps({"save_filename": "storage.zip", "mods_hash": "stor12345678"}),
        encoding="utf-8",
    )
    data_raw = {
        "tile": {"grass-1": {"map_color": [55, 85, 40]}},
        "item": {
            "iron-plate": {"name": "iron-plate", "type": "item", "stack_size": 100},
            "copper-plate": {"name": "copper-plate", "type": "item", "stack_size": 100},
            "steel-plate": {"name": "steel-plate", "type": "item", "stack_size": 100},
        },
        "ammo": {"firearm-magazine": {"name": "firearm-magazine", "type": "ammo", "stack_size": 200}},
        "module": {"speed-module": {"name": "speed-module", "type": "module", "stack_size": 50}},
        "tool": {"automation-science-pack": {"name": "automation-science-pack", "type": "tool", "stack_size": 200}},
        "container": {"steel-chest": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "logistic-container": {"requester-chest": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "infinity-container": {"infinity-chest": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "linked-container": {"linked-chest": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "proxy-container": {"proxy-container": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "storage-tank": {"storage-tank": {"selection_box": [[-1.5, -1.5], [1.5, 1.5]]}},
        "pipe": {"pipe": {"selection_box": [[-0.5, -0.5], [0.5, 0.5]]}},
        "locomotive": {"locomotive": {"selection_box": [[-1, -3], [1, 3]]}},
        "cargo-wagon": {"cargo-wagon": {"selection_box": [[-1, -3], [1, 3]]}},
        "fluid-wagon": {"fluid-wagon": {"selection_box": [[-1, -3], [1, 3]]}},
    }
    (raw_dir / "data-raw-dump.json").write_text(json.dumps(data_raw), encoding="utf-8")
    (world_dir / "meta.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "game_tick": 60,
                "ticks_played": 60,
                "seed": 1,
                "game_version": "2.1.28",
                "active_mods": {"base": "2.1.28"},
                "surfaces": [
                    {
                        "index": 1,
                        "name": "nauvis",
                        "localised_name": "Nauvis",
                        "is_planet": True,
                        "world_min": [0, 0],
                        "world_max": [64, 64],
                        "tile_palette": ["grass-1"],
                        "decorative_palette": [],
                        "stations": [],
                        "tags": [],
                        "logistic_networks": [],
                        "fluid_segments": {"99": {"amt": 0, "cap": 50000}},
                        "trains": [
                            {
                                "id": 42,
                                "state": "wait_station",
                                "cars": [201, 202, 203],
                                "it": [["iron-plate", 200]],
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (world_dir / "s1_tiles.jsonl").write_text(json.dumps({"cx": 0, "cy": 0, "rle": [[0, 1024]]}) + "\n", encoding="utf-8")
    (world_dir / "s1_decoratives.jsonl").write_text("", encoding="utf-8")
    (world_dir / "s1_wires.jsonl").write_text("", encoding="utf-8")

    ents = [
        # Chest with per-slot stack items (some ONLY in sl to test Pass 1 icon registration)
        {
            "u": 101,
            "n": "steel-chest",
            "t": "container",
            "x": 2.5,
            "y": 2.5,
            "inv": {
                "chest": {
                    "sz": 48,
                    "bar": 10,
                    "it": [["iron-plate", 100], ["firearm-magazine", 50], ["speed-module", 4], ["automation-science-pack", 20]],
                    "sl": [
                        [1, "iron-plate", 100],
                        [2, "firearm-magazine", 50],
                        [3, "speed-module", 4],
                        [4, "automation-science-pack", 20],
                        [5, "copper-plate", 10],
                    ],
                }
            },
        },
        # Requester with rfb
        {"u": 102, "n": "requester-chest", "t": "logistic-container", "x": 4.5, "y": 2.5, "rfb": True, "inv": {"chest": {"sz": 48}}},
        # Infinity container with filter item ONLY referenced in inf.flt
        {
            "u": 103,
            "n": "infinity-chest",
            "t": "infinity-container",
            "x": 6.5,
            "y": 2.5,
            "inf": {"rm": True, "flt": [{"name": "steel-plate", "count": 500, "mode": "at-least"}]},
            "inv": {"chest": {"sz": 48}},
        },
        # Linked container & proxy container
        {"u": 104, "n": "linked-chest", "t": "linked-container", "x": 8.5, "y": 2.5, "lid": 7, "inv": {"chest": {"sz": 16}}},
        {
            "u": 105,
            "n": "proxy-container",
            "t": "proxy-container",
            "x": 10.5,
            "y": 2.5,
            "prx": {"u": 101, "n": "steel-chest", "x": 2.5, "y": 2.5, "inv": "chest"},
        },
        # Empty storage tank (cap>0, no fluid) + empty plain pipe (cap>0, must NOT retain empty fl in detail)
        {
            "u": 106,
            "n": "storage-tank",
            "t": "storage-tank",
            "x": 15.5,
            "y": 5.5,
            "fl": [{"i": 1, "cap": 25000, "prod": "io", "seg": 99, "pc": [[15.5, 4.5, 15.5, 3.5, "b", 1, 0, 1]]}],
        },
        {"u": 107, "n": "pipe", "t": "pipe", "x": 15.5, "y": 3.5, "fl": [{"i": 1, "cap": 100}]},
        # Train carriages (loco + cargo wagon + empty fluid wagon)
        {"u": 201, "n": "locomotive", "t": "locomotive", "x": 20.0, "y": 20.0, "tid": 42, "inv": {"fuel": {"sz": 3}}},
        {"u": 202, "n": "cargo-wagon", "t": "cargo-wagon", "x": 27.0, "y": 20.0, "tid": 42, "inv": {"chest": {"sz": 40}}},
        {"u": 203, "n": "fluid-wagon", "t": "fluid-wagon", "x": 34.0, "y": 20.0, "tid": 42, "fl": [{"i": 1, "cap": 50000}]},
    ]
    (world_dir / "s1_entities.jsonl").write_text("\n".join(json.dumps(e) for e in ents) + "\n", encoding="utf-8")

    res = compile_world(data_dir=tmp_path, factorio_dir=fdir)
    protos = json.loads((res.compiled_dir / "prototypes.json").read_text(encoding="utf-8"))
    manifest = json.loads((res.compiled_dir / "manifest.json").read_text(encoding="utf-8"))
    detail = json.loads((res.compiled_dir / "s1" / "d_0_0.json").read_text(encoding="utf-8"))

    # Item stack sizes populated across item, ammo, module, tool categories
    assert protos["items"]["iron-plate"]["ss"] == 100
    assert protos["items"]["firearm-magazine"]["ss"] == 200
    assert protos["items"]["speed-module"]["ss"] == 50
    assert protos["items"]["automation-science-pack"]["ss"] == 200
    # Pass 1 registered icons from inv.sl (copper-plate), inf.flt (steel-plate), and prx.n (steel-chest)
    assert "item:copper-plate" in protos["icon_paths"]
    assert "item:steel-plate" in protos["icon_paths"]
    assert "entity:steel-chest" in protos["icon_paths"]

    # Detail payloads pass through sl, rfb, inf, lid, prx
    assert detail["101"]["inv"]["chest"]["sl"][0] == [1, "iron-plate", 100]
    assert detail["102"]["rfb"] is True
    assert detail["103"]["inf"] == {"rm": True, "flt": [{"name": "steel-plate", "count": 500, "mode": "at-least"}]}
    assert detail["104"]["lid"] == 7
    assert detail["105"]["prx"] == {"u": 101, "n": "steel-chest", "x": 2.5, "y": 2.5, "inv": "chest"}

    # Empty non-pipe storage tank & fluid wagon keep fl (with pc stripped), empty plain pipe omits fl
    assert detail["106"]["fl"] == [{"i": 1, "cap": 25000, "prod": "io", "seg": 99}]
    assert "107" not in detail or "fl" not in detail["107"]
    assert detail["203"]["fl"] == [{"i": 1, "cap": 50000}]

    # Train consist enriched with car_list from unit_pos
    tr42 = manifest["surfaces"][0]["trains"]["42"]
    assert tr42["car_list"] == [
        [201, "locomotive", "locomotive", 20.0, 20.0],
        [202, "cargo-wagon", "cargo-wagon", 27.0, 20.0],
        [203, "fluid-wagon", "fluid-wagon", 34.0, 20.0],
    ]






