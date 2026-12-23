"""PyInstaller-safe bundled resource path resolution for Factorio Explorer."""

from __future__ import annotations

import sys
from pathlib import Path


def is_frozen() -> bool:
    """Return True when running inside a PyInstaller frozen bundle."""
    return bool(getattr(sys, "frozen", False) and getattr(sys, "_MEIPASS", None))


def package_root() -> Path:
    """Return the root directory of the `factorio_explorer` package data.

    In a PyInstaller frozen build, checks `<sys._MEIPASS>/factorio_explorer` first
    (where `packaging/factorio_explorer.spec` bundles `web/` and `extract/exporter_mod/`),
    falling back to `Path(__file__).resolve().parent` for source/wheel installs.
    """
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidate = Path(meipass) / "factorio_explorer"
        if candidate.is_dir():
            return candidate
        return Path(meipass)
    return Path(__file__).resolve().parent


def web_root() -> Path:
    """Return the bundled `web/` frontend asset directory."""
    return package_root() / "web"


def shared_web_dir() -> Path:
    """Return the bundled `web/shared/` directory."""
    return web_root() / "shared"


def vendor_dir() -> Path:
    """Return the bundled `web/shared/vendor/` directory."""
    return shared_web_dir() / "vendor"


def exporter_mod_dir() -> Path:
    """Return the bundled `extract/exporter_mod/` Lua mod directory."""
    return package_root() / "extract" / "exporter_mod"
