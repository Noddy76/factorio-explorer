"""Single isolated, non-destructive headless Factorio 2.1 runner for unified extraction."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections import deque
from dataclasses import dataclass
from pathlib import Path

from ..locate import find_factorio_binary, normalize_install_dir
from ..progress import ProgressReporter, resolve_progress
from ..resources import exporter_mod_dir
from .save_header import (
    ResolvedMod,
    SaveHeader,
    parse_save_header,
    resolve_mods,
    write_mod_settings_dat,
)

EXPORTER_MOD_NAME = "factorio-explorer-exporter"
EXPORTER_MOD_VERSION = "0.1.0"


@dataclass(frozen=True)
class ExtractResult:
    header: SaveHeader
    resolved_mods: list[ResolvedMod]
    data_raw_path: Path
    locale_dir: Path
    icons_dir: Path | None
    save_state_path: Path
    world_dir: Path


def _discover_builtin_mods(factorio_dir: Path) -> dict[str, str]:
    """Return {mod_name: version} for all official mods in factorio/data/."""
    builtin: dict[str, str] = {}
    data_dir = factorio_dir / "data"
    if not data_dir.is_dir():
        return builtin
    for child in sorted(data_dir.iterdir()):
        info_path = child / "info.json"
        if info_path.is_file():
            info = json.loads(info_path.read_text(encoding="utf-8"))
            name = info.get("name")
            if name and name != "core":
                builtin[name] = str(info.get("version", ""))
    return builtin


def _write_mod_list(
    mod_list_path: Path,
    active_mod_names: set[str],
    builtin_mod_names: set[str],
    extra_enabled: list[str] | None = None,
) -> None:
    entries: list[dict[str, object]] = []
    seen: set[str] = set()
    for name in sorted(builtin_mod_names | active_mod_names):
        entries.append({"name": name, "enabled": name in active_mod_names})
        seen.add(name)
    for name in extra_enabled or []:
        if name not in seen:
            entries.append({"name": name, "enabled": True})
            seen.add(name)
    mod_list_path.write_text(json.dumps({"mods": entries}, indent=2) + "\n", encoding="utf-8")


def _stage_mod_entry(src: Path, dst: Path) -> None:
    """Stage a mod `.zip` or directory into `dst` cleanly across Linux, macOS, and Windows.

    Tries symlinks first, falling back on `OSError` (e.g. unprivileged Windows without
    Developer Mode) to hardlink/copy2 for files and directory junction/copytree for dirs.
    """
    is_dir = src.is_dir()
    try:
        dst.symlink_to(src, target_is_directory=is_dir)
        return
    except OSError:
        pass

    if is_dir:
        if sys.platform.startswith("win"):
            res = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(dst), str(src)],
                capture_output=True,
                text=True,
                check=False,
            )
            if res.returncode == 0 and dst.exists():
                return
        shutil.copytree(src, dst)
    else:
        try:
            os.link(src, dst)
        except OSError:
            shutil.copy2(src, dst)


def _stage_exporter_mod(
    mods_dir: Path,
    factorio_major_minor: str,
    *,
    area: str = "entities",
    pad_chunks: int = 2,
    include_trees: bool = True,
) -> Path:
    mod_folder = mods_dir / f"{EXPORTER_MOD_NAME}_{EXPORTER_MOD_VERSION}"
    mod_folder.mkdir(parents=True, exist_ok=True)
    info = {
        "name": EXPORTER_MOD_NAME,
        "version": EXPORTER_MOD_VERSION,
        "title": "Factorio Explorer Unified Save & World Exporter",
        "author": "factorio-explorer",
        "factorio_version": factorio_major_minor,
        "dependencies": ["base"],
    }
    (mod_folder / "info.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    src_mod_dir = exporter_mod_dir()
    for lua_name in ("control.lua", "export_state.lua", "export_world.lua"):
        shutil.copy2(src_mod_dir / lua_name, mod_folder / lua_name)
    cfg_lua = (
        "return {\n"
        f'  area = "{area}",\n'
        f"  pad_chunks = {int(pad_chunks)},\n"
        f"  include_trees = {'true' if include_trees else 'false'},\n"
        "}\n"
    )
    (mod_folder / "config.lua").write_text(cfg_lua, encoding="utf-8")
    return mod_folder


def _run_factorio(
    cmd: list[str],
    *,
    label: str,
    use_xvfb: bool = False,
    progress: ProgressReporter | None = None,
    step_id: str | None = None,
) -> subprocess.CompletedProcess[str]:
    full_cmd = (["xvfb-run", "-a"] + cmd) if use_xvfb else cmd
    if progress is None:
        proc = subprocess.run(full_cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            tail_out = "\n".join(proc.stdout.splitlines()[-40:])
            tail_err = "\n".join(proc.stderr.splitlines()[-40:])
            raise RuntimeError(
                f"Factorio step '{label}' failed (exit {proc.returncode}).\n"
                f"Command: {' '.join(full_cmd)}\n"
                f"--- stdout (tail) ---\n{tail_out}\n"
                f"--- stderr (tail) ---\n{tail_err}"
            )
        return proc

    progress.log(f"$ {' '.join(full_cmd)}", step_id=step_id)
    tail: deque[str] = deque(maxlen=40)
    all_lines: list[str] = []
    p = subprocess.Popen(
        full_cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        bufsize=1,
    )
    assert p.stdout is not None
    try:
        for raw_line in p.stdout:
            line = raw_line.rstrip("\r\n")
            tail.append(line)
            all_lines.append(line)
            if line:
                progress.log(line, step_id=step_id)
        returncode = p.wait()
    except BaseException:
        p.terminate()
        try:
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
        raise
    if returncode != 0:
        tail_out = "\n".join(tail)
        raise RuntimeError(
            f"Factorio step '{label}' failed (exit {returncode}).\n"
            f"Command: {' '.join(full_cmd)}\n"
            f"--- output (tail) ---\n{tail_out}"
        )
    return subprocess.CompletedProcess(full_cmd, returncode, stdout="\n".join(all_lines), stderr="")


def _try_reuse_raw_protos(
    reuse_dir: Path | None,
    dest_dir: Path,
    mods_fingerprint: str,
) -> tuple[bool, bool, bool]:
    """Check whether data-raw-dump.json, locale/, and icons/ can be reused from cache or reuse_dir."""
    has_data = False
    has_locale = False
    has_icons = False

    dest_fp = dest_dir / ".mods_fingerprint.json"
    dest_fp_ok = dest_fp.is_file() and dest_fp.read_text(encoding="utf-8").strip() == mods_fingerprint

    if dest_fp_ok and (dest_dir / "data-raw-dump.json").is_file():
        has_data = True
    if dest_fp_ok and (dest_dir / "locale").is_dir() and any((dest_dir / "locale").glob("*-locale.json")):
        has_locale = True
    icons_fp = dest_dir / "icons" / ".mods_fingerprint.json"
    if (
        icons_fp.is_file()
        and icons_fp.read_text(encoding="utf-8").strip() == mods_fingerprint
        and any((dest_dir / "icons").glob("*/*.png"))
    ):
        has_icons = True

    if reuse_dir is not None and reuse_dir.is_dir() and reuse_dir.resolve() != dest_dir.resolve():
        rdir = reuse_dir.resolve()
        rfp_icons = rdir / "icons" / ".mods_fingerprint.json"
        rfp_root = rdir / ".mods_fingerprint.json"
        reuse_matches = (
            (rfp_root.is_file() and rfp_root.read_text(encoding="utf-8").strip() == mods_fingerprint)
            or (rfp_icons.is_file() and rfp_icons.read_text(encoding="utf-8").strip() == mods_fingerprint)
        )
        if reuse_matches:
            if not has_data and (rdir / "data-raw-dump.json").is_file():
                shutil.copy2(rdir / "data-raw-dump.json", dest_dir / "data-raw-dump.json")
                has_data = True
            if not has_locale and (rdir / "locale").is_dir() and any((rdir / "locale").glob("*-locale.json")):
                if (dest_dir / "locale").exists():
                    shutil.rmtree(dest_dir / "locale")
                shutil.copytree(rdir / "locale", dest_dir / "locale")
                has_locale = True
            if not has_icons and (rdir / "icons").is_dir() and any((rdir / "icons").glob("*/*.png")):
                if (dest_dir / "icons").exists():
                    shutil.rmtree(dest_dir / "icons")
                shutil.copytree(rdir / "icons", dest_dir / "icons")
                (dest_dir / "icons" / ".mods_fingerprint.json").write_text(
                    mods_fingerprint + "\n", encoding="utf-8"
                )
                has_icons = True

    return has_data, has_locale, has_icons


def run_unified_extract(
    save_path: Path | str,
    factorio_dir: Path | str,
    raw_dir: Path | str,
    *,
    mods_dir: Path | str | None = None,
    factorio_bin: Path | str | None = None,
    area: str = "entities",
    pad_chunks: int = 2,
    include_trees: bool = True,
    dump_icons: bool = True,
    force_protos: bool = False,
    reuse_raw_dir: Path | str | None = None,
    progress: ProgressReporter | None = None,
) -> ExtractResult:
    """Run isolated headless Factorio extraction into `raw_dir`.

    - Prototype dumps (`data-raw-dump.json`, `locale/`, `icons/`) are cached by `mods_fingerprint`.
    - Live save state (`save-state.json`) and spatial world data (`world/`) are exported together
      in a SINGLE `--test-save` Factorio invocation.
    - Never writes to `factorio_dir` or modifies `save_path`.
    """
    prog = resolve_progress(progress)
    save_path = Path(save_path).resolve()
    factorio_dir = normalize_install_dir(Path(factorio_dir))
    raw_dir = Path(raw_dir).resolve()
    raw_dir.mkdir(parents=True, exist_ok=True)

    resolved_bin = Path(factorio_bin).resolve() if factorio_bin is not None else find_factorio_binary(factorio_dir)
    if resolved_bin is None or not resolved_bin.is_file():
        raise FileNotFoundError(f"Factorio binary not found under: {factorio_dir}")

    header = parse_save_header(save_path)
    resolved_mods = resolve_mods(header, factorio_dir, mods_dir=mods_dir)
    builtin_mods = _discover_builtin_mods(factorio_dir)
    active_mod_names = {m.name for m in header.mods}
    mods_fp = header.mods_fingerprint

    base_ver = builtin_mods.get("base", header.map_version_str)
    major_minor = ".".join(base_ver.split(".")[:2]) if base_ver else "2.1"

    reuse_path = Path(reuse_raw_dir).resolve() if reuse_raw_dir else None
    if force_protos:
        has_data, has_locale, has_icons = False, False, False
    else:
        has_data, has_locale, has_icons = _try_reuse_raw_protos(reuse_path, raw_dir, mods_fp)

    dest_data_raw = raw_dir / "data-raw-dump.json"
    dest_locale = raw_dir / "locale"
    dest_icons: Path | None = (raw_dir / "icons") if dump_icons else None
    dest_save_state = raw_dir / "save-state.json"
    dest_world = raw_dir / "world"

    with tempfile.TemporaryDirectory(prefix="factorio-explorer-") as tmp_str:
        tmp_dir = Path(tmp_str)
        write_data = tmp_dir / "write-data"
        write_data.mkdir()
        staged_mods_dir = tmp_dir / "mods"
        staged_mods_dir.mkdir()

        config_path = tmp_dir / "config.ini"
        config_path.write_text(
            "[path]\n"
            f"read-data={factorio_dir / 'data'}\n"
            f"write-data={write_data}\n"
            "\n"
            "[general]\n"
            "locale=en\n",
            encoding="utf-8",
        )

        for rm in resolved_mods:
            if rm.source in ("zip", "dir"):
                _stage_mod_entry(rm.path, staged_mods_dir / rm.path.name)

        write_mod_settings_dat(header, staged_mods_dir / "mod-settings.dat")
        mod_list_path = staged_mods_dir / "mod-list.json"
        _write_mod_list(mod_list_path, active_mod_names, set(builtin_mods.keys()))

        script_output = write_data / "script-output"
        base_cmd = [
            str(resolved_bin),
            "-c",
            str(config_path),
            "--mod-directory",
            str(staged_mods_dir),
            "--disable-audio",
        ]

        # Pass 1a-1c: prototype dumps (cached by mods_fingerprint)
        need_data = not has_data
        need_locale = not has_locale
        need_icons = bool(dump_icons and not has_icons)
        prog.step_start(
            "extract.protos",
            "Prototype dumps (data.raw, locale, icons)",
            parent_id="extract",
        )
        if not (need_data or need_locale or need_icons):
            prog.step_done(
                "extract.protos",
                detail=f"mods={header.mods_hash}",
                status="cached",
            )
        else:
            try:
                ran_passes: list[str] = []
                # Pass 1a: data.raw dump (cached by mods_fingerprint)
                if need_data:
                    prog.step_update("extract.protos", detail="running --dump-data")
                    _run_factorio(
                        base_cmd + ["--dump-data"],
                        label="dump-data",
                        progress=progress,
                        step_id="extract.protos",
                    )
                    src_data_raw = script_output / "data-raw-dump.json"
                    if not src_data_raw.is_file():
                        raise FileNotFoundError(f"Expected {src_data_raw} after --dump-data")
                    shutil.copy2(src_data_raw, dest_data_raw)
                    ran_passes.append("data.raw")

                # Pass 1b: prototype locales (cached by mods_fingerprint)
                if need_locale:
                    prog.step_update("extract.protos", detail="running --dump-prototype-locale")
                    _run_factorio(
                        base_cmd + ["--dump-prototype-locale"],
                        label="dump-prototype-locale",
                        progress=progress,
                        step_id="extract.protos",
                    )
                    if dest_locale.exists():
                        shutil.rmtree(dest_locale)
                    dest_locale.mkdir(parents=True)
                    locale_files = sorted(script_output.glob("*-locale.json"))
                    if not locale_files:
                        raise FileNotFoundError("Expected *-locale.json after --dump-prototype-locale")
                    for lf in locale_files:
                        shutil.copy2(lf, dest_locale / lf.name)
                    ran_passes.append("locale")

                (raw_dir / ".mods_fingerprint.json").write_text(mods_fp + "\n", encoding="utf-8")

                # Pass 1c: composited icon sprites (cached by mods_fingerprint)
                if need_icons:
                    prog.step_update("extract.protos", detail="running --dump-icon-sprites")
                    for p in list(script_output.iterdir()) if script_output.exists() else []:
                        if p.is_dir():
                            shutil.rmtree(p)
                        else:
                            p.unlink()
                    try:
                        _run_factorio(
                            base_cmd + ["--dump-icon-sprites"],
                            label="dump-icon-sprites",
                            progress=progress,
                            step_id="extract.protos",
                        )
                    except RuntimeError as icon_exc:
                        if shutil.which("xvfb-run"):
                            prog.step_update("extract.protos", detail="retrying --dump-icon-sprites (xvfb)")
                            _run_factorio(
                                base_cmd + ["--dump-icon-sprites"],
                                label="dump-icon-sprites (xvfb)",
                                use_xvfb=True,
                                progress=progress,
                                step_id="extract.protos",
                            )
                        elif (
                            sys.platform.startswith("linux")
                            and not os.environ.get("DISPLAY")
                            and not os.environ.get("WAYLAND_DISPLAY")
                        ):
                            raise RuntimeError(
                                "Factorio --dump-icon-sprites failed on a headless Linux host without a display, "
                                "and 'xvfb-run' was not found on PATH. Install xvfb (e.g. 'sudo apt install xvfb') "
                                "or run inside a graphical desktop session.\n"
                                f"Original error: {icon_exc}"
                            ) from icon_exc
                        else:
                            raise
                    icons_src = script_output / "icons"
                    assert dest_icons is not None
                    if dest_icons.exists():
                        shutil.rmtree(dest_icons)
                    if icons_src.is_dir():
                        shutil.copytree(icons_src, dest_icons)
                    else:
                        subdirs = [p for p in script_output.iterdir() if p.is_dir()]
                        if subdirs:
                            dest_icons.mkdir(parents=True)
                            for sd in subdirs:
                                shutil.copytree(sd, dest_icons / sd.name)
                        else:
                            dest_icons = None
                    if dest_icons is not None:
                        (dest_icons / ".mods_fingerprint.json").write_text(
                            mods_fp + "\n", encoding="utf-8"
                        )
                    ran_passes.append("icons")
                prog.step_done(
                    "extract.protos",
                    detail=f"dumped {', '.join(ran_passes)}",
                    status="done",
                )
            except Exception as exc:
                prog.step_fail("extract.protos", detail=str(exc).splitlines()[0])
                raise

        # Pass 2: SINGLE headless --test-save exporting BOTH live save-state AND spatial world
        prog.step_start(
            "extract.test_save",
            "Headless Factorio --test-save",
            detail=save_path.name,
            parent_id="extract",
        )
        try:
            save_copy = tmp_dir / "save_copy.zip"
            shutil.copy2(save_path, save_copy)
            _stage_exporter_mod(
                staged_mods_dir,
                major_minor,
                area=area,
                pad_chunks=pad_chunks,
                include_trees=include_trees,
            )
            _write_mod_list(
                mod_list_path,
                active_mod_names,
                set(builtin_mods.keys()),
                extra_enabled=[EXPORTER_MOD_NAME],
            )

            _run_factorio(
                base_cmd + ["--test-save", str(save_copy), "--test-ticks", "10"],
                label="test-save (unified state + world export)",
                progress=progress,
                step_id="extract.test_save",
            )

            src_root = script_output / "factorio-explorer"
            src_state = src_root / "save-state.json"
            src_world = src_root / "world"
            if not src_state.is_file():
                raise FileNotFoundError(
                    f"Expected {src_state} after --test-save; script-output has: "
                    f"{sorted(p.name for p in script_output.iterdir()) if script_output.exists() else []}"
                )
            if not (src_world / "meta.json").is_file():
                raise FileNotFoundError(
                    f"Expected {src_world / 'meta.json'} after --test-save; script-output has: "
                    f"{sorted(p.name for p in src_root.iterdir()) if src_root.exists() else []}"
                )

            shutil.copy2(src_state, dest_save_state)
            if dest_world.exists():
                shutil.rmtree(dest_world)
            shutil.copytree(src_world, dest_world)
            prog.step_done(
                "extract.test_save",
                detail=f"v{header.map_version_str}, {len(header.mods)} mods",
                status="done",
            )
        except Exception as exc:
            prog.step_fail("extract.test_save", detail=str(exc).splitlines()[0])
            raise

    return ExtractResult(
        header=header,
        resolved_mods=resolved_mods,
        data_raw_path=dest_data_raw,
        locale_dir=dest_locale,
        icons_dir=dest_icons,
        save_state_path=dest_save_state,
        world_dir=dest_world,
    )
