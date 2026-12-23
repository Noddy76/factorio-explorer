"""Unit tests for cross-platform Factorio discovery (locate.py), OS cache (cache.py), and mod staging."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from factorio_explorer.cache import default_cache_root, resolve_cache_root
from factorio_explorer.extract.factorio_runner import _stage_mod_entry
from factorio_explorer.extract.save_header import ModSpec, SaveHeader, resolve_mod_sources, resolve_mods
from factorio_explorer.locate import (
    locate_factorio,
    parse_steam_library_folders,
    resolve_save_path,
)


def _make_fake_install(
    root: Path,
    *,
    binary_rel: str = "bin/x64/factorio",
    with_graphics: bool = True,
    config_path_cfg: str | None = None,
    config_ini_rel: str | None = None,
    config_ini_text: str | None = None,
) -> Path:
    bin_fp = root / binary_rel
    bin_fp.parent.mkdir(parents=True, exist_ok=True)
    bin_fp.write_bytes(b"#!/bin/sh\n")
    (root / "data" / "base").mkdir(parents=True, exist_ok=True)
    (root / "data" / "base" / "info.json").write_text(
        json.dumps({"name": "base", "version": "2.1.28"}), encoding="utf-8"
    )
    if with_graphics:
        (root / "data" / "base" / "graphics").mkdir(parents=True, exist_ok=True)
    if config_path_cfg is not None:
        (root / "config-path.cfg").write_text(config_path_cfg, encoding="utf-8")
    if config_ini_rel is not None and config_ini_text is not None:
        ini_fp = root / config_ini_rel
        ini_fp.parent.mkdir(parents=True, exist_ok=True)
        ini_fp.write_text(config_ini_text, encoding="utf-8")
    return root


def test_default_cache_root_across_platforms(tmp_path: Path) -> None:
    home = tmp_path / "home"
    assert default_cache_root(platform="linux", env={}, home=home) == home / ".cache" / "factorio-explorer"
    assert (
        default_cache_root(platform="linux", env={"XDG_CACHE_HOME": str(tmp_path / "xdg")}, home=home)
        == tmp_path / "xdg" / "factorio-explorer"
    )
    assert (
        default_cache_root(platform="darwin", env={}, home=home)
        == home / "Library" / "Caches" / "factorio-explorer"
    )
    assert (
        default_cache_root(platform="win32", env={"LOCALAPPDATA": str(tmp_path / "Local")}, home=home)
        == tmp_path / "Local" / "factorio-explorer" / "Cache"
    )
    assert (
        resolve_cache_root(None, platform="linux", env={"FACTORIO_EXPLORER_CACHE_DIR": str(tmp_path / "ov")}, home=home)
        == (tmp_path / "ov").resolve()
    )
    assert resolve_cache_root(tmp_path / "cli_cache") == (tmp_path / "cli_cache").resolve()


def test_parse_steam_library_folders_modern_and_legacy(tmp_path: Path) -> None:
    vdf = tmp_path / "libraryfolders.vdf"
    vdf.write_text(
        '"libraryfolders"\n'
        "{\n"
        '  "0"\n'
        "  {\n"
        '    "path"\t\t"/mnt/games/SteamLibrary"\n'
        "  }\n"
        '  "1"\n'
        "  {\n"
        '    "path"\t\t"D:\\\\SteamLibrary"\n'
        "  }\n"
        '  "2"\t\t"/srv/steam-legacy"\n'
        "}\n",
        encoding="utf-8",
    )
    parsed = parse_steam_library_folders(vdf)
    assert parsed == [
        Path("/mnt/games/SteamLibrary"),
        Path(r"D:\SteamLibrary"),
        Path("/srv/steam-legacy"),
    ]


def test_locate_linux_portable_and_steam_libraryfolders(tmp_path: Path) -> None:
    home = tmp_path / "home"
    portable = _make_fake_install(
        home / "factorio",
        config_path_cfg="use-system-read-write-data-directories=false\n",
    )
    (portable / "mods").mkdir()
    (portable / "saves").mkdir()

    env = locate_factorio(platform="linux", env={}, home=home)
    assert env.source == "portable"
    assert env.install_dir == portable.resolve()
    assert env.binary == (portable / "bin" / "x64" / "factorio").resolve()
    assert env.mods_dir == (portable / "mods").resolve()
    assert env.saves_dir == (portable / "saves").resolve()

    # Now test Steam with libraryfolders.vdf + system ~/.factorio user data
    home2 = tmp_path / "home2"
    steam_main = home2 / ".local" / "share" / "Steam" / "steamapps"
    steam_main.mkdir(parents=True)
    extra_lib = tmp_path / "extra_steam_lib"
    (steam_main / "libraryfolders.vdf").write_text(
        f'"libraryfolders"\n{{\n  "0"\n  {{\n    "path" "{extra_lib}"\n  }}\n}}\n',
        encoding="utf-8",
    )
    steam_install = _make_fake_install(
        extra_lib / "steamapps" / "common" / "Factorio",
        config_path_cfg="use-system-read-write-data-directories=true\n",
    )
    (home2 / ".factorio" / "mods").mkdir(parents=True)
    (home2 / ".factorio" / "saves").mkdir(parents=True)

    env2 = locate_factorio(platform="linux", env={}, home=home2)
    assert env2.source == "steam"
    assert env2.install_dir == steam_install.resolve()
    assert env2.mods_dir == (home2 / ".factorio" / "mods").resolve()
    assert env2.saves_dir == (home2 / ".factorio" / "saves").resolve()


def test_locate_macos_bundle_and_windows_steam_and_precedence(tmp_path: Path) -> None:
    # macOS .app bundle + Application Support user data
    mac_home = tmp_path / "mac_home"
    app_root = mac_home / "Applications" / "factorio.app"
    _make_fake_install(app_root / "Contents", binary_rel="MacOS/factorio")
    (mac_home / "Library" / "Application Support" / "factorio" / "mods").mkdir(parents=True)
    (mac_home / "Library" / "Application Support" / "factorio" / "saves").mkdir(parents=True)

    mac_env = locate_factorio(platform="darwin", env={}, home=mac_home)
    assert mac_env.install_dir == (app_root / "Contents").resolve()
    assert mac_env.binary == (app_root / "Contents" / "MacOS" / "factorio").resolve()
    assert mac_env.mods_dir == (mac_home / "Library" / "Application Support" / "factorio" / "mods").resolve()
    assert mac_env.saves_dir == (mac_home / "Library" / "Application Support" / "factorio" / "saves").resolve()

    # Passing `.app` root explicitly normalizes to `.app/Contents`
    mac_explicit = locate_factorio(app_root, platform="darwin", env={}, home=mac_home)
    assert mac_explicit.source == "explicit"
    assert mac_explicit.install_dir == (app_root / "Contents").resolve()

    # Windows Steam + %APPDATA%\Factorio
    win_home = tmp_path / "win_home"
    pf86 = tmp_path / "pf86"
    appdata = tmp_path / "appdata"
    win_install = _make_fake_install(
        pf86 / "Steam" / "steamapps" / "common" / "Factorio",
        binary_rel="bin/x64/factorio.exe",
    )
    (appdata / "Factorio" / "mods").mkdir(parents=True)
    (appdata / "Factorio" / "saves").mkdir(parents=True)
    win_env = locate_factorio(
        platform="win32",
        env={"ProgramFiles(x86)": str(pf86), "APPDATA": str(appdata)},
        home=win_home,
    )
    assert win_env.source == "steam"
    assert win_env.install_dir == win_install.resolve()
    assert win_env.binary.name == "factorio.exe"
    assert win_env.mods_dir == (appdata / "Factorio" / "mods").resolve()

    # Precedence: explicit > env > auto, and FACTORIO_MODS_DIR / explicit mods_dir
    custom_mods = tmp_path / "custom_mods"
    custom_mods.mkdir()
    via_env = locate_factorio(
        platform="linux",
        env={"FACTORIO_DIR": str(app_root / "Contents"), "FACTORIO_MODS_DIR": str(custom_mods)},
        home=tmp_path / "empty_home",
    )
    assert via_env.source == "env"
    assert via_env.mods_dir == custom_mods.resolve()

    override_mods = tmp_path / "override_mods"
    override_mods.mkdir()
    via_cli = locate_factorio(
        app_root / "Contents",
        mods_dir=override_mods,
        platform="darwin",
        env={"FACTORIO_MODS_DIR": str(custom_mods)},
        home=mac_home,
    )
    assert via_cli.source == "explicit"
    assert via_cli.mods_dir == override_mods.resolve()


def test_locate_rejects_headless_server_without_graphics(tmp_path: Path) -> None:
    home = tmp_path / "home"
    _make_fake_install(home / "factorio", with_graphics=False)
    with pytest.raises(FileNotFoundError, match="full Factorio 2.1\\+ client"):
        locate_factorio(platform="linux", env={}, home=home)
    with pytest.raises(FileNotFoundError, match="headless"):
        locate_factorio(home / "factorio", platform="linux", env={}, home=home)


def test_locate_config_ini_write_data_and_bare_save_resolution(tmp_path: Path) -> None:
    home = tmp_path / "home"
    custom_write = tmp_path / "custom_write"
    (custom_write / "mods").mkdir(parents=True)
    (custom_write / "saves").mkdir(parents=True)
    save_file = custom_write / "saves" / "MyFactory.zip"
    save_file.write_bytes(b"zip")

    install = _make_fake_install(
        home / "factorio",
        config_path_cfg="use-system-read-write-data-directories=false\n",
        config_ini_rel="config/config.ini",
        config_ini_text=f"[path]\nwrite-data={custom_write}\n",
    )
    env = locate_factorio(install, platform="linux", env={}, home=home)
    assert env.mods_dir == custom_write.resolve() / "mods"
    assert env.saves_dir == custom_write.resolve() / "saves"

    assert resolve_save_path(save_file, saves_dir=env.saves_dir) == save_file.resolve()
    assert resolve_save_path("MyFactory.zip", saves_dir=env.saves_dir) == save_file.resolve()
    assert resolve_save_path("MyFactory", saves_dir=env.saves_dir) == save_file.resolve()
    with pytest.raises(FileNotFoundError, match="Save file not found"):
        resolve_save_path("NoSuchSave", saves_dir=env.saves_dir)


def test_resolve_mods_with_decoupled_mods_dir(tmp_path: Path) -> None:
    install = tmp_path / "install"
    (install / "data" / "core").mkdir(parents=True)
    (install / "data" / "base").mkdir(parents=True)
    (install / "data" / "base" / "info.json").write_text(
        json.dumps({"name": "base", "version": "2.1.28"}), encoding="utf-8"
    )
    user_mods = tmp_path / "user_mods"
    user_mods.mkdir()
    mod_zip = user_mods / "my-mod_1.2.3.zip"
    mod_zip.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    header = SaveHeader(
        save_path=tmp_path / "s.zip",
        source_member="level.dat0",
        map_version=(2, 1, 28, 0),
        loaded_from=(2, 1, 28, 0),
        raw_version_prefix=b"",
        campaign="",
        scenario="freeplay",
        base_mod="base",
        mods=[
            ModSpec(name="base", version=(2, 1, 28), crc=1),
            ModSpec(name="my-mod", version=(1, 2, 3), crc=2),
        ],
        startup_settings={},
        raw_startup_settings=b"",
    )
    resolved = resolve_mods(header, install, mods_dir=user_mods)
    by_name = {rm.spec.name: rm for rm in resolved}
    assert by_name["base"].source == "builtin"
    assert by_name["my-mod"].source == "zip"
    assert by_name["my-mod"].path == mod_zip

    sources = resolve_mod_sources({"base": "2.1.28", "my-mod": "1.2.3"}, install, mods_dir=user_mods)
    assert sources["core"] == install / "data" / "core"
    assert sources["base"] == install / "data" / "base"
    assert sources["my-mod"] == mod_zip


def test_stage_mod_entry_falls_back_when_symlink_disallowed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src_file = tmp_path / "src_mod_1.0.0.zip"
    src_file.write_bytes(b"mod-bytes")
    src_dir = tmp_path / "src_mod_dir"
    src_dir.mkdir()
    (src_dir / "info.json").write_text("{}", encoding="utf-8")

    def deny_symlink(self: Path, target: Path, target_is_directory: bool = False) -> None:
        raise OSError("symlinks disabled")

    monkeypatch.setattr(Path, "symlink_to", deny_symlink)

    dst_file = tmp_path / "staged" / src_file.name
    dst_file.parent.mkdir()
    _stage_mod_entry(src_file, dst_file)
    assert dst_file.is_file() and dst_file.read_bytes() == b"mod-bytes"

    dst_dir = tmp_path / "staged" / src_dir.name
    _stage_mod_entry(src_dir, dst_dir)
    assert (dst_dir / "info.json").is_file()
