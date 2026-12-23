# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller --onedir build specification for Factorio Explorer."""

from pathlib import Path
from PyInstaller.utils.hooks import collect_submodules

ROOT = Path(SPECPATH).resolve().parent
SRC_DIR = ROOT / "src"
PKG_DIR = SRC_DIR / "factorio_explorer"

datas = [
    (str(PKG_DIR / "web"), "factorio_explorer/web"),
    (str(PKG_DIR / "extract" / "exporter_mod"), "factorio_explorer/extract/exporter_mod"),
    (str(ROOT / "LICENSE"), "."),
    (str(ROOT / "NOTICE"), "."),
]

hiddenimports = [
    *collect_submodules("rich._unicode_data"),
    *collect_submodules("factorio_explorer"),
]

excludes = [
    "pytest",
    "_pytest",
    "tkinter",
    "_tkinter",
]

a = Analysis(
    [str(PKG_DIR / "__main__.py")],
    pathex=[str(SRC_DIR)],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="factorio-explorer",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="factorio-explorer",
)
