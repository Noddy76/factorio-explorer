"""Cross-platform OS user cache directory resolution for Factorio Explorer."""

from __future__ import annotations

import os
import sys
from collections.abc import Mapping
from pathlib import Path

APP_CACHE_NAME = "factorio-explorer"


def default_cache_root(
    *,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> Path:
    """Return the platform-standard per-user cache root directory (zero extra deps).

    - Linux / POSIX: `$XDG_CACHE_HOME/factorio-explorer` or `~/.cache/factorio-explorer`
    - macOS: `~/Library/Caches/factorio-explorer`
    - Windows: `%LOCALAPPDATA%\\factorio-explorer\\Cache`
    """
    plat = platform or sys.platform
    environ = env if env is not None else os.environ
    home_dir = home if home is not None else Path.home()

    if plat.startswith("win"):
        local_app_data = environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app_data) if local_app_data else (home_dir / "AppData" / "Local")
        return base / APP_CACHE_NAME / "Cache"

    if plat == "darwin":
        return home_dir / "Library" / "Caches" / APP_CACHE_NAME

    xdg = environ.get("XDG_CACHE_HOME", "").strip()
    if xdg:
        return Path(xdg).expanduser() / APP_CACHE_NAME
    return home_dir / ".cache" / APP_CACHE_NAME


def resolve_cache_root(
    cache_dir: Path | str | None = None,
    *,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> Path:
    """Resolve the active cache directory from CLI override, env var, or OS default."""
    if cache_dir is not None:
        return Path(cache_dir).expanduser().resolve()
    environ = env if env is not None else os.environ
    env_override = environ.get("FACTORIO_EXPLORER_CACHE_DIR", "").strip()
    if env_override:
        return Path(env_override).expanduser().resolve()
    return default_cache_root(platform=platform, env=environ, home=home)
