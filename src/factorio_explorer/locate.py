"""Cross-platform Factorio 2.1+ installation, mods, and saves discovery (Linux, macOS, Windows)."""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

_VDF_KV_RE = re.compile(r'"([^"]+)"\s+"([^"]+)"')


@dataclass(frozen=True)
class FactorioEnv:
    """Resolved Factorio 2.1+ full-client environment with decoupled user-data directories."""

    install_dir: Path
    binary: Path
    data_dir: Path
    mods_dir: Path
    saves_dir: Path | None
    source: str  # "explicit" | "env" | "steam" | "portable" | "system"


def normalize_install_dir(path: Path) -> Path:
    """Normalize a Factorio install path (handling macOS `.app` bundle roots)."""
    expanded = path.expanduser()
    if expanded.name.endswith(".app") and (expanded / "Contents").is_dir():
        return (expanded / "Contents").resolve()
    return expanded.resolve()


def find_factorio_binary(install_dir: Path, *, platform: str | None = None) -> Path | None:
    """Locate the Factorio executable inside `install_dir` across Linux, macOS, and Windows."""
    plat = platform or sys.platform
    root = normalize_install_dir(install_dir)

    if plat.startswith("win"):
        candidates = (
            root / "bin" / "x64" / "factorio.exe",
            root / "bin" / "x64" / "Factorio.exe",
            root / "bin" / "x64" / "factorio",
        )
    elif plat == "darwin":
        candidates = (
            root / "MacOS" / "factorio",
            root / "Contents" / "MacOS" / "factorio",
            root / "bin" / "x64" / "factorio",
        )
    else:
        candidates = (
            root / "bin" / "x64" / "factorio",
            root / "MacOS" / "factorio",
            root / "bin" / "x64" / "factorio.exe",
        )

    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def validate_full_client(data_dir: Path) -> None:
    """Verify `data_dir` belongs to a full Factorio client (not the headless server archive)."""
    base_dir = data_dir / "base"
    graphics_dir = base_dir / "graphics"
    if graphics_dir.is_dir():
        return
    if base_dir.is_dir():
        raise FileNotFoundError(
            f"Factorio graphics assets not found at {graphics_dir}. "
            "The headless Factorio server package omits sprite graphics; "
            "Factorio Explorer requires a full Factorio 2.1+ client installation."
        )
    raise FileNotFoundError(
        f"Factorio base data directory not found at {base_dir}. "
        "Pass --factorio-dir (or set FACTORIO_DIR) pointing to your Factorio 2.1+ installation."
    )


def default_user_data_dir(
    *,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> Path:
    """Return the OS-standard Factorio user data directory (`~/.factorio`, AppData, Application Support)."""
    plat = platform or sys.platform
    environ = env if env is not None else os.environ
    home_dir = home if home is not None else Path.home()

    if plat.startswith("win"):
        appdata = environ.get("APPDATA", "").strip()
        base = Path(appdata) if appdata else (home_dir / "AppData" / "Roaming")
        return base / "Factorio"
    if plat == "darwin":
        return home_dir / "Library" / "Application Support" / "factorio"
    return home_dir / ".factorio"


def parse_steam_library_folders(vdf_path: Path) -> list[Path]:
    """Parse Steam `libraryfolders.vdf` and return deduplicated Steam library root paths."""
    if not vdf_path.is_file():
        return []
    try:
        text = vdf_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []

    seen: set[str] = set()
    roots: list[Path] = []
    for match in _VDF_KV_RE.finditer(text):
        key, raw_val = match.group(1), match.group(2)
        if key == "path" or (key.isdigit() and ("/" in raw_val or "\\" in raw_val)):
            unescaped = raw_val.replace("\\\\", "\\")
            norm = unescaped.strip()
            if norm and norm not in seen:
                seen.add(norm)
                roots.append(Path(norm))
    return roots


def _expand_factorio_path_macros(raw_value: str, *, binary: Path, sys_write_data: Path) -> Path:
    val = raw_value.strip()
    val = val.replace("__PATH__executable__", str(binary.parent))
    val = val.replace("__PATH__system-write-data__", str(sys_write_data))
    return Path(os.path.normpath(os.path.expanduser(val)))


def _parse_config_path_cfg(
    install_dir: Path,
    *,
    binary: Path,
    sys_write_data: Path,
) -> tuple[bool | None, Path | None]:
    """Parse `config-path.cfg` for `use-system-read-write-data-directories` and `config-path`."""
    cfg_file = install_dir / "config-path.cfg"
    if not cfg_file.is_file():
        return None, None
    use_system: bool | None = None
    cfg_dir: Path | None = None
    try:
        for raw_line in cfg_file.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or line.startswith(";") or "=" not in line:
                continue
            key, val = (part.strip() for part in line.split("=", 1))
            if key == "use-system-read-write-data-directories":
                low = val.lower()
                if low == "true":
                    use_system = True
                elif low == "false":
                    use_system = False
            elif key == "config-path" and val:
                cfg_dir = _expand_factorio_path_macros(val, binary=binary, sys_write_data=sys_write_data)
    except OSError:
        return None, None
    return use_system, cfg_dir


def _parse_write_data_from_config_ini(
    config_ini: Path,
    *,
    binary: Path,
    sys_write_data: Path,
) -> Path | None:
    """Read `[path] write-data=...` from Factorio's `config.ini` when explicitly configured."""
    if not config_ini.is_file():
        return None
    in_path_section = False
    try:
        for raw_line in config_ini.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or line.startswith(";"):
                continue
            if line.startswith("[") and line.endswith("]"):
                in_path_section = line[1:-1].strip().lower() == "path"
                continue
            if in_path_section and "=" in line:
                key, val = (part.strip() for part in line.split("=", 1))
                if key == "write-data" and val:
                    return _expand_factorio_path_macros(val, binary=binary, sys_write_data=sys_write_data)
    except OSError:
        return None
    return None


def resolve_user_data_dirs(
    install_dir: Path,
    binary: Path,
    *,
    mods_dir: Path | str | None = None,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> tuple[Path, Path | None]:
    """Determine `(mods_dir, saves_dir)` respecting portable configs, `config.ini`, and OS defaults."""
    environ = env if env is not None else os.environ
    sys_write_data = default_user_data_dir(platform=platform, env=environ, home=home)
    use_system, cfg_dir = _parse_config_path_cfg(install_dir, binary=binary, sys_write_data=sys_write_data)

    # Check config.ini for explicit [path] write-data override
    config_candidates: list[Path] = []
    if cfg_dir is not None:
        config_candidates.append(cfg_dir / "config.ini")
    if use_system is False:
        config_candidates.append(install_dir / "config" / "config.ini")
    elif use_system is True:
        config_candidates.append(sys_write_data / "config" / "config.ini")
    else:
        config_candidates.append(install_dir / "config" / "config.ini")
        config_candidates.append(sys_write_data / "config" / "config.ini")

    write_data: Path | None = None
    for cfg_ini in config_candidates:
        parsed = _parse_write_data_from_config_ini(cfg_ini, binary=binary, sys_write_data=sys_write_data)
        if parsed is not None:
            write_data = parsed
            break

    if write_data is None:
        if use_system is False:
            write_data = install_dir
        elif use_system is True:
            write_data = sys_write_data
        elif (install_dir / "mods").is_dir():
            write_data = install_dir
        else:
            write_data = sys_write_data

    # Mods dir precedence: explicit arg > FACTORIO_MODS_DIR env > inferred write_data/mods
    if mods_dir is not None:
        resolved_mods = Path(mods_dir).expanduser().resolve()
    else:
        env_mods = environ.get("FACTORIO_MODS_DIR", "").strip()
        if env_mods:
            resolved_mods = Path(env_mods).expanduser().resolve()
        else:
            resolved_mods = write_data / "mods"

    saves_candidate = write_data / "saves"
    if saves_candidate.is_dir():
        resolved_saves: Path | None = saves_candidate
    elif (sys_write_data / "saves").is_dir():
        resolved_saves = sys_write_data / "saves"
    elif (install_dir / "saves").is_dir():
        resolved_saves = install_dir / "saves"
    else:
        resolved_saves = None

    return resolved_mods, resolved_saves


def _windows_steam_roots_from_registry() -> list[Path]:
    """Query Steam install paths from the Windows Registry (no-op on non-Windows)."""
    if not sys.platform.startswith("win"):
        return []
    try:
        import winreg  # type: ignore[import-not-found]
    except ImportError:
        return []

    roots: list[Path] = []
    queries = (
        (winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam", "SteamPath"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Valve\Steam", "InstallPath"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Valve\Steam", "InstallPath"),
    )
    for hive, subkey, val_name in queries:
        try:
            with winreg.OpenKey(hive, subkey) as key:
                val, _ = winreg.QueryValueEx(key, val_name)
                if isinstance(val, str) and val.strip():
                    roots.append(Path(val.strip()))
        except OSError:
            continue
    return roots


def _candidate_install_dirs(
    *,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> list[tuple[Path, str]]:
    """Return ordered `(install_dir, source)` candidates for the target OS."""
    plat = platform or sys.platform
    environ = env if env is not None else os.environ
    home_dir = home if home is not None else Path.home()

    candidates: list[tuple[Path, str]] = []
    seen: set[str] = set()

    def add(path: Path, source: str) -> None:
        key = str(path)
        if key not in seen:
            seen.add(key)
            candidates.append((path, source))

    def add_steam_roots(steam_roots: list[Path], *, macos_bundle: bool = False) -> None:
        expanded_libs: list[Path] = []
        lib_seen: set[str] = set()
        for sr in steam_roots:
            for lib in [sr, *parse_steam_library_folders(sr / "steamapps" / "libraryfolders.vdf")]:
                k = str(lib)
                if k not in lib_seen:
                    lib_seen.add(k)
                    expanded_libs.append(lib)
        for lib in expanded_libs:
            base = lib / "steamapps" / "common" / "Factorio"
            if macos_bundle:
                add(base / "factorio.app" / "Contents", "steam")
            else:
                add(base, "steam")

    if plat.startswith("win"):
        pf86 = environ.get("ProgramFiles(x86)", "").strip() or r"C:\Program Files (x86)"
        pf = environ.get("ProgramFiles", "").strip() or r"C:\Program Files"
        steam_roots = [
            *_windows_steam_roots_from_registry(),
            Path(pf86) / "Steam",
            Path(pf) / "Steam",
        ]
        add_steam_roots(steam_roots)
        add(Path(pf) / "Factorio", "system")
        add(home_dir / "factorio", "portable")
    elif plat == "darwin":
        add_steam_roots([home_dir / "Library" / "Application Support" / "Steam"], macos_bundle=True)
        add(Path("/Applications/factorio.app/Contents"), "system")
        add(home_dir / "Applications" / "factorio.app" / "Contents", "system")
    else:
        add(home_dir / "factorio", "portable")
        steam_roots = [
            home_dir / ".local" / "share" / "Steam",
            home_dir / ".steam" / "steam",
            home_dir / ".steam" / "root",
            home_dir / ".var" / "app" / "com.valvesoftware.Steam" / ".local" / "share" / "Steam",
            home_dir / ".var" / "app" / "com.valvesoftware.Steam" / ".steam" / "steam",
        ]
        add_steam_roots(steam_roots)
        add(Path("/opt/factorio"), "system")
        add(Path("/usr/share/factorio"), "system")

    return candidates


def _build_env(
    install_dir: Path,
    *,
    source: str,
    mods_dir: Path | str | None = None,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
    require_binary: bool = True,
    require_graphics: bool = True,
) -> FactorioEnv:
    norm_dir = normalize_install_dir(install_dir)
    data_dir = norm_dir / "data"
    binary = find_factorio_binary(norm_dir, platform=platform)
    if require_binary and binary is None:
        raise FileNotFoundError(
            f"Factorio binary not found under {norm_dir}. "
            "Pass --factorio-dir (or set FACTORIO_DIR) pointing to your Factorio 2.1+ installation."
        )
    if require_graphics:
        validate_full_client(data_dir)
    effective_binary = binary if binary is not None else (norm_dir / "bin" / "x64" / "factorio")
    resolved_mods, resolved_saves = resolve_user_data_dirs(
        norm_dir,
        effective_binary,
        mods_dir=mods_dir,
        platform=platform,
        env=env,
        home=home,
    )
    return FactorioEnv(
        install_dir=norm_dir,
        binary=effective_binary,
        data_dir=data_dir,
        mods_dir=resolved_mods,
        saves_dir=resolved_saves,
        source=source,
    )


def locate_factorio(
    factorio_dir: Path | str | None = None,
    *,
    mods_dir: Path | str | None = None,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
    require_binary: bool = True,
    require_graphics: bool = True,
) -> FactorioEnv:
    """Locate a Factorio 2.1+ full client installation and its `mods/` + `saves/` directories.

    Resolution precedence:
    1. Explicit `factorio_dir` argument (`--factorio-dir`)
    2. `FACTORIO_DIR` environment variable
    3. Platform auto-detection (portable, Steam + `libraryfolders.vdf`, system installs)
    """
    environ = env if env is not None else os.environ

    if factorio_dir is not None:
        return _build_env(
            Path(factorio_dir),
            source="explicit",
            mods_dir=mods_dir,
            platform=platform,
            env=environ,
            home=home,
            require_binary=require_binary,
            require_graphics=require_graphics,
        )

    env_dir = environ.get("FACTORIO_DIR", "").strip()
    if env_dir:
        return _build_env(
            Path(env_dir),
            source="env",
            mods_dir=mods_dir,
            platform=platform,
            env=environ,
            home=home,
            require_binary=require_binary,
            require_graphics=require_graphics,
        )

    headless_seen: Path | None = None
    candidates = _candidate_install_dirs(platform=platform, env=environ, home=home)
    for cand_dir, source in candidates:
        if not cand_dir.is_dir():
            continue
        binary = find_factorio_binary(cand_dir, platform=platform)
        if require_binary and binary is None:
            continue
        data_dir = normalize_install_dir(cand_dir) / "data"
        if require_graphics and not (data_dir / "base" / "graphics").is_dir():
            if (data_dir / "base").is_dir() and headless_seen is None:
                headless_seen = cand_dir
            continue
        return _build_env(
            cand_dir,
            source=source,
            mods_dir=mods_dir,
            platform=platform,
            env=environ,
            home=home,
            require_binary=require_binary,
            require_graphics=require_graphics,
        )

    if headless_seen is not None:
        raise FileNotFoundError(
            f"Found a headless Factorio installation at {headless_seen}, which lacks "
            f"{headless_seen / 'data' / 'base' / 'graphics'}. "
            "Factorio Explorer requires the full Factorio 2.1+ client installation for sprite graphics. "
            "Pass --factorio-dir (or set FACTORIO_DIR) pointing to a full client install."
        )

    raise FileNotFoundError(
        "Could not auto-detect a Factorio 2.1+ full client installation. "
        "Pass --factorio-dir <path> or set the FACTORIO_DIR environment variable."
    )


def resolve_save_path(save_arg: Path | str, *, saves_dir: Path | None = None) -> Path:
    """Resolve a save path directly or as a bare name inside `saves_dir` (with optional `.zip`)."""
    raw = Path(save_arg).expanduser()
    if raw.is_file():
        return raw.resolve()

    checked: list[Path] = [raw]
    if saves_dir is not None and saves_dir.is_dir():
        cand = saves_dir / save_arg
        checked.append(cand)
        if cand.is_file():
            return cand.resolve()
        if not str(save_arg).lower().endswith(".zip"):
            cand_zip = saves_dir / f"{save_arg}.zip"
            checked.append(cand_zip)
            if cand_zip.is_file():
                return cand_zip.resolve()

    locations = ", ".join(str(p) for p in checked)
    raise FileNotFoundError(f"Save file not found (checked: {locations})")
