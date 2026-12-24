"""Single isolated, non-destructive headless Factorio 2.1 runner for unified extraction."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..locate import find_factorio_binary, normalize_install_dir
from ..progress import ProgressReporter, resolve_progress
from ..resources import exporter_mod_dir
from .mod_resolver import (
    _PROTECTED_CORE_MODS,
    ModOptions,
    ModResolutionPlan,
    detect_blamed_mod,
    is_non_content_qol_mod,
    resolve_mod_plan,
    scan_installed_mods,
)
from .save_header import (
    ResolvedMod,
    SaveHeader,
    parse_save_header,
    write_mod_settings_dat,
)

EXPORTER_MOD_NAME = "factorio-explorer-exporter"
EXPORTER_MOD_VERSION = "0.2.0"

_CPP_WARNING_RE = re.compile(r"^\s*\d+(?:\.\d+)?\s+Warning\s+([A-Za-z0-9_]+\.cpp:\d+):\s*(.+)$")
_BENIGN_WARNING_CPP = frozenset(
    {
        "GlobalContext.cpp",
        "GraphicsInterfaceOpenGL.cpp",
        "SDLWindow.cpp",
        "SoundSystem.cpp",
        "SteamContext.cpp",
        "WindowHandler.cpp",
    }
)
_CONTENT_REMOVAL_RE = re.compile(
    r"(?:Removing unknown|Removed\s+\d+\s+(?:entit|item|recipe|tile|fluid)|"
    r"prototype .* not found|couldn't load entity)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ExtractResult:
    header: SaveHeader
    resolved_mods: list[ResolvedMod]
    data_raw_path: Path
    locale_dir: Path
    icons_dir: Path | None
    save_state_path: Path
    world_dir: Path
    mods_fingerprint: str = ""
    mods_hash: str = ""
    target_factorio_version: str = ""
    migration_report: dict[str, Any] = field(default_factory=dict)


def _extract_migration_warnings(stdout_text: str) -> list[str]:
    """Extract deduplicated C++ save-migration warnings from Factorio `--test-save` output."""
    warnings: list[str] = []
    seen: set[str] = set()
    for raw_line in (stdout_text or "").splitlines():
        line = raw_line.strip()
        if not line or "Script @__" in line:
            continue
        m = _CPP_WARNING_RE.match(line)
        if m:
            cpp_file = m.group(1).split(":", 1)[0]
            msg = m.group(2).strip()
            if cpp_file in _BENIGN_WARNING_CPP or not msg:
                continue
            if msg not in seen:
                seen.add(msg)
                warnings.append(msg)
        elif _CONTENT_REMOVAL_RE.search(line):
            if line not in seen:
                seen.add(line)
                warnings.append(line)
        if len(warnings) >= 20:
            break
    return warnings


def _brief_error_reason(err_text: str) -> str:
    for line in err_text.splitlines():
        s = line.strip()
        if any(tok in s for tok in ("caused a non-recoverable error", "Error while loading", "Error while running event")):
            return s
    lines = [l.strip() for l in err_text.splitlines() if l.strip()]
    return lines[0] if lines else "Factorio exited with non-zero status"


def _format_mod_failure_hint(
    *,
    blamed: str | None,
    stage: str,
    err_text: str,
    installed_version: str,
) -> str:
    if blamed == "space-exploration" and ("0.6.146" in err_text or "pre 0.7.0" in err_text):
        return (
            "Hint: Space Exploration 0.7+ does not support loading pre-0.7.0 saves directly from Factorio 1.1. "
            "Load and re-save this map once in Factorio 1.1 with Space Exploration 0.6.146 first, "
            "or pass --mod-compat best-effort to inspect non-SE entities without Space Exploration."
        )
    if blamed:
        return (
            f"Hint: Mod '{blamed}' failed during Factorio {installed_version} {stage}. "
            f"Update '{blamed}' if a newer version is available, or retry with "
            f"--disable-mod {blamed} or --mod-compat best-effort."
        )
    return ""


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
    disabled_mod_names: set[str] | None = None,
) -> None:
    entries: list[dict[str, object]] = []
    seen: set[str] = set()
    all_known = builtin_mod_names | active_mod_names | set(disabled_mod_names or ())
    for name in sorted(all_known):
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
    mod_options: ModOptions | None = None,
    progress: ProgressReporter | None = None,
) -> ExtractResult:
    """Run isolated headless Factorio extraction into `raw_dir`.

    - Resolves save mods against installed Factorio 2.1+ builtins and `mods_dir` using `mod_options`.
    - Prototype dumps (`data-raw-dump.json`, `locale/`, `icons/`) are cached by resolved `mods_fingerprint`.
    - Live save state (`save-state.json`) and spatial world data (`world/`) are exported together
      in a SINGLE `--test-save` Factorio invocation, with bounded recovery for crashing QoL mods.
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

    opts = mod_options or ModOptions(compat="auto")
    header = parse_save_header(save_path)
    catalog = scan_installed_mods(factorio_dir, mods_dir=mods_dir)
    builtin_mods = _discover_builtin_mods(factorio_dir)

    base_ver = catalog.installed_version or builtin_mods.get("base", header.map_version_str)
    major_minor = catalog.installed_major_minor or (".".join(base_ver.split(".")[:2]) if base_ver else "2.1")

    reuse_path = Path(reuse_raw_dir).resolve() if reuse_raw_dir else None
    dest_data_raw = raw_dir / "data-raw-dump.json"
    dest_locale = raw_dir / "locale"
    dest_save_state = raw_dir / "save-state.json"
    dest_world = raw_dir / "world"

    extra_disabled: set[str] = set()
    auto_disabled_entries: list[dict[str, Any]] = []
    max_attempts = 6

    for attempt in range(max_attempts):
        plan: ModResolutionPlan = resolve_mod_plan(
            header,
            factorio_dir,
            mods_dir=mods_dir,
            options=opts,
            extra_disabled=extra_disabled,
            catalog=catalog,
        )
        if auto_disabled_entries:
            plan.auto_disabled = list(auto_disabled_entries)

        if attempt == 0:
            mig_summary = plan.format_cli_summary()
            if mig_summary:
                prog.log(mig_summary, step_id="extract")

        resolved_mods = list(plan.resolved_mods)
        active_mod_names = set(plan.active_mod_names)
        mod_path_by_name = {rm.spec.name: rm.path for rm in resolved_mods}
        mod_ver_by_name = {rm.spec.name: rm.spec.version_str for rm in resolved_mods}
        mods_fp = plan.mods_fingerprint
        mods_hash = plan.mods_hash

        if force_protos:
            has_data, has_locale, has_icons = False, False, False
        else:
            has_data, has_locale, has_icons = _try_reuse_raw_protos(reuse_path, raw_dir, mods_fp)

        dest_icons: Path | None = (raw_dir / "icons") if dump_icons else None
        retry_full = False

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

            # Pass 1a-1c: prototype dumps (cached by resolved mods_fingerprint)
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
                    detail=f"mods={mods_hash}",
                    status="cached",
                )
            else:
                try:
                    ran_passes: list[str] = []
                    # Pass 1a: data.raw dump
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

                    # Pass 1b: prototype locales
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

                    # Pass 1c: composited icon sprites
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
                except RuntimeError as exc:
                    err_str = str(exc)
                    blamed = detect_blamed_mod(err_str, active_mod_names, catalog.title_to_name)
                    if (
                        blamed
                        and blamed not in _PROTECTED_CORE_MODS
                        and blamed not in extra_disabled
                        and attempt + 1 < max_attempts
                    ):
                        is_qol = is_non_content_qol_mod(blamed, mod_path_by_name.get(blamed))
                        if opts.compat == "best-effort" or (opts.compat == "auto" and is_qol):
                            reason = _brief_error_reason(err_str)
                            prog.log(
                                f"Auto-disabling crashing mod '{blamed}' ({mod_ver_by_name.get(blamed, '')}) "
                                f"during prototype load: {reason}",
                                step_id="extract.protos",
                            )
                            extra_disabled.add(blamed)
                            auto_disabled_entries.append(
                                {
                                    "name": blamed,
                                    "version": mod_ver_by_name.get(blamed, ""),
                                    "reason": reason,
                                    "stage": "data",
                                    "is_qol": is_qol,
                                }
                            )
                            retry_full = True
                    if retry_full:
                        continue
                    hint = _format_mod_failure_hint(
                        blamed=blamed,
                        stage="prototype loading",
                        err_text=err_str,
                        installed_version=base_ver,
                    )
                    prog.step_fail("extract.protos", detail=err_str.splitlines()[0])
                    if hint:
                        raise RuntimeError(f"{err_str}\n{hint}") from exc
                    raise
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
            save_copy = tmp_dir / "save_copy.zip"
            shutil.copy2(save_path, save_copy)
            _stage_exporter_mod(
                staged_mods_dir,
                major_minor,
                area=area,
                pad_chunks=pad_chunks,
                include_trees=include_trees,
            )

            test_proc: subprocess.CompletedProcess[str] | None = None
            for rt_attempt in range(max_attempts):
                _write_mod_list(
                    mod_list_path,
                    active_mod_names,
                    set(builtin_mods.keys()),
                    extra_enabled=[EXPORTER_MOD_NAME],
                    disabled_mod_names=extra_disabled,
                )
                try:
                    test_proc = _run_factorio(
                        base_cmd + ["--test-save", str(save_copy), "--test-ticks", "10"],
                        label="test-save (unified state + world export)",
                        progress=progress,
                        step_id="extract.test_save",
                    )
                    break
                except RuntimeError as exc:
                    err_str = str(exc)
                    blamed = detect_blamed_mod(err_str, active_mod_names, catalog.title_to_name)
                    if (
                        blamed
                        and blamed not in _PROTECTED_CORE_MODS
                        and blamed not in extra_disabled
                    ):
                        is_qol = is_non_content_qol_mod(blamed, mod_path_by_name.get(blamed))
                        reason = _brief_error_reason(err_str)
                        if is_qol and opts.compat in ("auto", "best-effort") and rt_attempt + 1 < max_attempts:
                            # Pure-QoL runtime crash (e.g. even-distribution 2.1.0, Milestones):
                            # retry --test-save in place without re-dumping prototypes/icons!
                            prog.log(
                                f"Auto-disabling runtime-crashing QoL mod '{blamed}' "
                                f"({mod_ver_by_name.get(blamed, '')}) and retrying --test-save: {reason}",
                                step_id="extract.test_save",
                            )
                            extra_disabled.add(blamed)
                            auto_disabled_entries.append(
                                {
                                    "name": blamed,
                                    "version": mod_ver_by_name.get(blamed, ""),
                                    "reason": reason,
                                    "stage": "runtime",
                                    "is_qol": True,
                                }
                            )
                            active_mod_names.discard(blamed)
                            # Remove the staged mod archive/dir as well as marking it disabled in mod-list.json
                            blamed_path = mod_path_by_name.get(blamed)
                            if blamed_path is not None:
                                staged_target = staged_mods_dir / blamed_path.name
                                if staged_target.is_symlink() or staged_target.is_file():
                                    staged_target.unlink()
                                elif staged_target.is_dir():
                                    shutil.rmtree(staged_target)
                            resolved_mods = [rm for rm in resolved_mods if rm.spec.name != blamed]
                            plan.resolved_mods = resolved_mods
                            plan.auto_disabled = list(auto_disabled_entries)
                            mods_fp = plan.mods_fingerprint
                            mods_hash = plan.mods_hash
                            (raw_dir / ".mods_fingerprint.json").write_text(mods_fp + "\n", encoding="utf-8")
                            if dest_icons is not None and dest_icons.is_dir():
                                (dest_icons / ".mods_fingerprint.json").write_text(
                                    mods_fp + "\n", encoding="utf-8"
                                )
                            prog.step_update("extract.test_save", detail=f"retrying without {blamed}")
                            continue
                        if not is_qol and opts.compat == "best-effort" and attempt + 1 < max_attempts:
                            # Content mod crashed at runtime in best-effort: re-resolve & re-dump cleanly
                            prog.log(
                                f"Auto-disabling runtime-crashing mod '{blamed}' "
                                f"({mod_ver_by_name.get(blamed, '')}) in best-effort mode: {reason}",
                                step_id="extract.test_save",
                            )
                            extra_disabled.add(blamed)
                            auto_disabled_entries.append(
                                {
                                    "name": blamed,
                                    "version": mod_ver_by_name.get(blamed, ""),
                                    "reason": reason,
                                    "stage": "runtime",
                                    "is_qol": False,
                                }
                            )
                            retry_full = True
                            break

                    hint = _format_mod_failure_hint(
                        blamed=blamed,
                        stage="save load (--test-save)",
                        err_text=err_str,
                        installed_version=base_ver,
                    )
                    prog.step_fail("extract.test_save", detail=err_str.splitlines()[0])
                    if hint:
                        raise RuntimeError(f"{err_str}\n{hint}") from exc
                    raise
                except Exception as exc:
                    prog.step_fail("extract.test_save", detail=str(exc).splitlines()[0])
                    raise

            if retry_full:
                continue

            assert test_proc is not None
            try:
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

                plan.warnings = _extract_migration_warnings(test_proc.stdout)
                prog.step_done(
                    "extract.test_save",
                    detail=f"v{header.map_version_str}, {len(resolved_mods)} mods",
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
            mods_fingerprint=mods_fp,
            mods_hash=mods_hash,
            target_factorio_version=base_ver,
            migration_report=plan.to_migration_report(),
        )

    raise RuntimeError(f"Extraction exceeded maximum retry attempts ({max_attempts}) for {save_path.name}")
