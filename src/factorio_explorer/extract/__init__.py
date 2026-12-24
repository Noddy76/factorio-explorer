"""Shared Factorio 2.1 extraction pipeline, binary save header parser, and canonical store."""

from .db_builder import DB_SCHEMA_VERSION, build_sqlite_db
from .factorio_runner import ExtractResult, run_unified_extract
from .mod_resolver import (
    BUILTIN_MOD_SUBSTITUTIONS,
    KNOWN_QOL_MODS,
    MOD_COMPAT_CHOICES,
    ModOptions,
    ModResolutionError,
    ModResolutionPlan,
    detect_blamed_mod,
    resolve_mod_plan,
    scan_installed_mods,
)
from .save_header import (
    ModSpec,
    ResolvedMod,
    SaveHeader,
    parse_save_header,
    resolve_mod_sources,
    resolve_mods,
    write_mod_settings_dat,
)
from .store import (
    EXPORTER_SCHEMA_VERSION,
    Store,
    ensure_extracted,
    read_store_meta,
    slugify_save,
    store_matches_save,
    write_store_meta,
)

__all__ = [
    "BUILTIN_MOD_SUBSTITUTIONS",
    "DB_SCHEMA_VERSION",
    "EXPORTER_SCHEMA_VERSION",
    "ExtractResult",
    "KNOWN_QOL_MODS",
    "MOD_COMPAT_CHOICES",
    "ModOptions",
    "ModResolutionError",
    "ModResolutionPlan",
    "ModSpec",
    "ResolvedMod",
    "SaveHeader",
    "Store",
    "build_sqlite_db",
    "detect_blamed_mod",
    "ensure_extracted",
    "parse_save_header",
    "read_store_meta",
    "resolve_mod_plan",
    "resolve_mod_sources",
    "resolve_mods",
    "run_unified_extract",
    "scan_installed_mods",
    "slugify_save",
    "store_matches_save",
    "write_mod_settings_dat",
    "write_store_meta",
]
