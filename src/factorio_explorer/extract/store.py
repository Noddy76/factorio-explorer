"""Unified single-source-of-truth extraction & compilation store (`data/<save-slug>/`)."""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..progress import ProgressReporter, resolve_progress
from .db_builder import DB_SCHEMA_VERSION, build_sqlite_db
from .factorio_runner import ExtractResult, run_unified_extract
from .mod_resolver import ModOptions, resolve_mod_plan
from .save_header import parse_save_header

EXPORTER_SCHEMA_VERSION = "8"


def slugify_save(save_path: Path | str) -> str:
    """Derive a clean directory slug from a Factorio save archive path."""
    stem = Path(save_path).stem
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", stem).strip("-").lower()
    return slug or "save"


@dataclass(frozen=True)
class Store:
    """Canonical path layout for one extracted save under `data/<save-slug>/`."""

    root: Path

    @classmethod
    def for_save(cls, data_root: Path | str, save_path: Path | str) -> Store:
        return cls(root=(Path(data_root).resolve() / slugify_save(save_path)))

    @property
    def store_json(self) -> Path:
        return self.root / "store.json"

    @property
    def raw_dir(self) -> Path:
        return self.root / "raw"

    @property
    def data_raw_path(self) -> Path:
        return self.raw_dir / "data-raw-dump.json"

    @property
    def locale_dir(self) -> Path:
        return self.raw_dir / "locale"

    @property
    def icons_dir(self) -> Path:
        return self.raw_dir / "icons"

    @property
    def save_state_path(self) -> Path:
        return self.raw_dir / "save-state.json"

    @property
    def world_dir(self) -> Path:
        return self.raw_dir / "world"

    @property
    def world_meta_path(self) -> Path:
        return self.world_dir / "meta.json"

    @property
    def db_path(self) -> Path:
        return self.root / "game_data.sqlite"

    @property
    def icon_cache_dir(self) -> Path:
        return self.root / "icon_cache"

    @property
    def atlas_cache_dir(self) -> Path:
        return self.root / "atlas_cache"

    @property
    def tech_cache_dir(self) -> Path:
        return self.root / "tech_cache"

    @property
    def compiled_dir(self) -> Path:
        return self.root / "compiled"


def read_store_meta(store: Store) -> dict[str, Any]:
    """Read `store.json` (or legacy `extract_info.json` fallback for unit tests)."""
    if store.store_json.is_file():
        return json.loads(store.store_json.read_text(encoding="utf-8"))
    legacy = store.root / "extract_info.json"
    if legacy.is_file():
        return json.loads(legacy.read_text(encoding="utf-8"))
    return {}


def write_store_meta(store: Store, payload: dict[str, Any]) -> Path:
    store.root.mkdir(parents=True, exist_ok=True)
    tmp = store.store_json.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    tmp.replace(store.store_json)
    return store.store_json


def _db_schema_ok(db_path: Path, save_path: Path, st_size: int, st_mtime_ns: int) -> bool:
    if not db_path.is_file():
        return False
    try:
        conn = sqlite3.connect(db_path)
        meta = {k: v for k, v in conn.execute("SELECT key, value FROM meta")}
        conn.close()
    except sqlite3.Error:
        return False
    return (
        meta.get("save_path") == str(save_path)
        and meta.get("save_size") == str(st_size)
        and meta.get("save_mtime_ns") == str(st_mtime_ns)
        and meta.get("db_schema_version") == DB_SCHEMA_VERSION
    )


def store_matches_save(
    store: Store,
    save_path: Path | str,
    *,
    area: str = "entities",
    pad_chunks: int = 2,
    include_trees: bool = True,
    force_name: str = "player",
    mod_options: ModOptions | None = None,
) -> bool:
    """Return True iff the unified store already holds fresh raw + SQLite + world exports for `save_path`."""
    save_fp = Path(save_path).resolve()
    if not save_fp.is_file() or not store.store_json.is_file():
        return False
    if not store.world_meta_path.is_file() or not store.save_state_path.is_file():
        return False
    if not store.data_raw_path.is_file():
        return False

    st = save_fp.stat()
    try:
        meta = read_store_meta(store)
    except Exception:
        return False

    eff_opts = mod_options or ModOptions(compat="auto")
    default_hash = ModOptions(compat="auto").options_hash
    stored_compat = meta.get("mod_compat", "auto")
    stored_opts_hash = meta.get("mod_options_hash", default_hash)

    if not (
        meta.get("save_path") == str(save_fp)
        and meta.get("save_size") == st.st_size
        and meta.get("save_mtime_ns") == st.st_mtime_ns
        and meta.get("exporter_schema_version") == EXPORTER_SCHEMA_VERSION
        and meta.get("db_schema_version") == DB_SCHEMA_VERSION
        and meta.get("area") == area
        and meta.get("pad_chunks") == int(pad_chunks)
        and meta.get("include_trees") == bool(include_trees)
        and meta.get("force_name") == force_name
        and stored_compat == eff_opts.compat
        and stored_opts_hash == eff_opts.options_hash
    ):
        return False

    return _db_schema_ok(store.db_path, save_fp, st.st_size, st.st_mtime_ns)


def ensure_extracted(
    save_path: Path | str,
    factorio_dir: Path | str,
    store: Store,
    *,
    mods_dir: Path | str | None = None,
    factorio_bin: Path | str | None = None,
    area: str = "entities",
    pad_chunks: int = 2,
    include_trees: bool = True,
    force_name: str = "player",
    dump_icons: bool = True,
    force_extract: bool = False,
    force_protos: bool = False,
    reuse_raw_dir: Path | str | None = None,
    reuse_raw_only: bool = False,
    mod_options: ModOptions | None = None,
    progress: ProgressReporter | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Ensure `store` contains fresh raw dumps, world NDJSON, and `game_data.sqlite` for `save_path`.

    Returns `(ran_extract, store_meta)`. When the save archive is unchanged and schemas match,
    launches zero Factorio processes and reuses the store as-is.
    """
    prog = resolve_progress(progress)
    save_fp = Path(save_path).resolve()
    factorio_fp = Path(factorio_dir).resolve()
    mods_fp = Path(mods_dir).resolve() if mods_dir is not None else (factorio_fp / "mods")
    eff_opts = mod_options or ModOptions(compat="auto")

    if (
        not force_extract
        and not force_protos
        and not reuse_raw_only
        and store_matches_save(
            store,
            save_fp,
            area=area,
            pad_chunks=pad_chunks,
            include_trees=include_trees,
            force_name=force_name,
            mod_options=eff_opts,
        )
    ):
        meta = read_store_meta(store)
        prog.log(f"Save unchanged ({meta.get('save_filename', save_fp.name)}); reusing {store.root}", step_id="extract")
        return False, meta

    if reuse_raw_only:
        header = parse_save_header(save_fp)
        plan = resolve_mod_plan(header, factorio_fp, mods_dir=mods_fp, options=eff_opts)
        resolved_mods = plan.resolved_mods
        mods_hash = plan.mods_hash
        mods_fingerprint = plan.mods_fingerprint
        target_factorio_version = plan.target_factorio_version
        migration_report = plan.to_migration_report()
        data_raw_path = store.data_raw_path
        save_state_path = store.save_state_path
        locale_dir = store.locale_dir if store.locale_dir.is_dir() else None
        icons_dir = store.icons_dir if store.icons_dir.is_dir() else None
    else:
        res: ExtractResult = run_unified_extract(
            save_path=save_fp,
            factorio_dir=factorio_fp,
            raw_dir=store.raw_dir,
            mods_dir=mods_fp,
            factorio_bin=factorio_bin,
            area=area,
            pad_chunks=pad_chunks,
            include_trees=include_trees,
            dump_icons=dump_icons,
            force_protos=force_protos,
            reuse_raw_dir=reuse_raw_dir,
            mod_options=eff_opts,
            progress=progress,
        )
        header = res.header
        resolved_mods = res.resolved_mods
        mods_hash = res.mods_hash or header.mods_hash
        mods_fingerprint = res.mods_fingerprint or header.mods_fingerprint
        target_factorio_version = res.target_factorio_version
        migration_report = res.migration_report
        data_raw_path = res.data_raw_path
        save_state_path = res.save_state_path
        locale_dir = res.locale_dir
        icons_dir = res.icons_dir

    prog.step_start("extract.sqlite", "Build SQLite database", parent_id="extract")
    try:
        build_sqlite_db(
            header=header,
            resolved_mods=resolved_mods,
            data_raw_path=data_raw_path,
            save_state_path=save_state_path,
            locale_dir=locale_dir,
            icons_dir=icons_dir,
            db_path=store.db_path,
            force_name=force_name,
            migration_report=migration_report,
            target_factorio_version=target_factorio_version,
        )
        prog.step_done("extract.sqlite", detail=store.db_path.name, status="done")
    except Exception as exc:
        prog.step_fail("extract.sqlite", detail=str(exc).splitlines()[0])
        raise

    st = save_fp.stat()
    meta = {
        "exporter_schema_version": EXPORTER_SCHEMA_VERSION,
        "db_schema_version": DB_SCHEMA_VERSION,
        "extracted_at": datetime.now(timezone.utc).isoformat(),
        "save_filename": save_fp.name,
        "save_path": str(save_fp),
        "save_size": st.st_size,
        "save_mtime_ns": st.st_mtime_ns,
        "map_version": header.map_version_str,
        "target_factorio_version": target_factorio_version,
        "mods_hash": mods_hash,
        "mods_fingerprint": mods_fingerprint,
        "mod_compat": eff_opts.compat,
        "mod_options_hash": eff_opts.options_hash,
        "migration_report": migration_report,
        "factorio_dir": str(factorio_fp),
        "mods_dir": str(mods_fp),
        "force_name": force_name,
        "area": area,
        "pad_chunks": int(pad_chunks),
        "include_trees": bool(include_trees),
    }
    write_store_meta(store, meta)
    return True, meta
