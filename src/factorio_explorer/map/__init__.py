"""Factory Map world compiler, 64px WebP sprite baker, and reference screenshot QA."""

from .refshot import DEFAULT_PATCHES, DEFAULT_PPTS, RefshotResult, ShotSpec, build_shot_specs, parse_patch_spec, render_reference_shots
from .sprite_baker import BakeSummary, bake_atlases
from .world_compiler import CompileResult, compile_world

__all__ = [
    "BakeSummary",
    "CompileResult",
    "DEFAULT_PATCHES",
    "DEFAULT_PPTS",
    "RefshotResult",
    "ShotSpec",
    "bake_atlases",
    "build_shot_specs",
    "compile_world",
    "parse_patch_spec",
    "render_reference_shots",
]
