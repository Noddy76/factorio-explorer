"""Direct Factorio 2.1 reference screenshot renderer (isolated Xvfb + game.take_screenshot)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from ..extract.factorio_runner import _discover_builtin_mods, _stage_mod_entry, _write_mod_list
from ..extract.mod_resolver import ModOptions, resolve_mod_plan
from ..extract.save_header import parse_save_header, write_mod_settings_dat
from ..locate import find_factorio_binary, normalize_install_dir

REFSHOT_MOD_NAME = "factory-map-refshot"
REFSHOT_MOD_VERSION = "0.1.0"

DEFAULT_PPTS: tuple[float, ...] = (64.0, 32.0, 16.0, 8.0, 4.0)

# Default reference patch centered on Nauvis spawn when callers omit `--patch`.
DEFAULT_PATCHES: tuple[tuple[str, float, float], ...] = (
    ("spawn", 0.0, 0.0),
)


@dataclass(frozen=True)
class ShotSpec:
    name: str
    x: float
    y: float
    ppt: float
    width: int = 1024
    height: int = 768
    surface: int | str = 1
    show_entity_info: bool = True
    daytime: float = 0.0
    water_tick: int = 0
    anti_alias: bool = False

    @property
    def zoom(self) -> float:
        return self.ppt / 32.0


@dataclass(frozen=True)
class RefshotResult:
    output_dir: Path
    manifest_path: Path
    shots: list[dict[str, Any]]
    mode_used: str
    elapsed_seconds: float


def parse_patch_spec(raw: str) -> tuple[str, float, float]:
    """Parse `name:x,y` into `(name, float(x), float(y))`."""
    if ":" not in raw or "," not in raw:
        raise ValueError(f"Invalid patch spec {raw!r}; expected 'name:x,y'")
    name, coords = raw.split(":", 1)
    xs, ys = coords.split(",", 1)
    name = name.strip()
    if not name:
        raise ValueError(f"Empty patch name in {raw!r}")
    return name, float(xs.strip()), float(ys.strip())


def build_shot_specs(
    patches: list[tuple[str, float, float]] | tuple[tuple[str, float, float], ...],
    ppts: list[float] | tuple[float, ...],
    *,
    width: int = 1024,
    height: int = 768,
    surface: int | str = 1,
    show_entity_info: bool = True,
) -> list[ShotSpec]:
    specs: list[ShotSpec] = []
    for pname, x, y in patches:
        for ppt in ppts:
            ppt_tag = str(int(ppt)) if float(ppt).is_integer() else str(ppt).replace(".", "p")
            specs.append(
                ShotSpec(
                    name=f"{pname}_z{ppt_tag}",
                    x=x,
                    y=y,
                    ppt=float(ppt),
                    width=width,
                    height=height,
                    surface=surface,
                    show_entity_info=show_entity_info,
                )
            )
    return specs


def _lua_quote(val: str) -> str:
    escaped = val.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _render_config_lua(shots: list[ShotSpec]) -> str:
    lines = ["return {"]
    for s in shots:
        surf_expr = str(s.surface) if isinstance(s.surface, int) else _lua_quote(str(s.surface))
        lines.append(
            "  {"
            f" name = {_lua_quote(s.name)},"
            f" surface = {surf_expr},"
            f" x = {s.x:.4f},"
            f" y = {s.y:.4f},"
            f" width = {int(s.width)},"
            f" height = {int(s.height)},"
            f" zoom = {s.zoom:.6f},"
            f" show_entity_info = {'true' if s.show_entity_info else 'false'},"
            f" daytime = {s.daytime:.4f},"
            f" water_tick = {int(s.water_tick)},"
            f" anti_alias = {'true' if s.anti_alias else 'false'}"
            " },"
        )
    lines.append("}\n")
    return "\n".join(lines)


_REFSHOT_CONTROL_LUA = """\
-- Isolated Factorio 2.1 reference screenshotter for factory-map visual verification.
local shots = require("config")
local stage = 0

local function write_sentinel(text)
  if helpers and helpers.write_file then
    helpers.write_file("refshots/DONE", text, false)
  elseif game and game.write_file then
    game.write_file("refshots/DONE", text, false)
  end
end

script.on_event(defines.events.on_tick, function()
  if stage == 0 then
    stage = 1
    for i = 1, #shots do
      local s = shots[i]
      local surf = game.surfaces[s.surface] or game.surfaces[1]
      if surf then
        game.take_screenshot{
          surface = surf,
          position = { x = s.x, y = s.y },
          resolution = { x = s.width, y = s.height },
          zoom = s.zoom,
          path = "refshots/" .. s.name .. ".png",
          show_gui = false,
          show_entity_info = s.show_entity_info,
          anti_alias = s.anti_alias,
          hide_clouds = true,
          hide_fog = true,
          hide_health_bars = true,
          daytime = s.daytime,
          water_tick = s.water_tick,
          force_render = true,
        }
      end
    end
    if game.set_wait_for_screenshots_to_finish then
      game.set_wait_for_screenshots_to_finish()
    end
  elseif stage == 1 then
    stage = 2
    write_sentinel("ok\\n")
  end
end)
"""


def _stage_refshot_mod(
    mods_dir: Path,
    factorio_major_minor: str,
    shots: list[ShotSpec],
) -> Path:
    mod_folder = mods_dir / f"{REFSHOT_MOD_NAME}_{REFSHOT_MOD_VERSION}"
    mod_folder.mkdir(parents=True, exist_ok=True)
    info = {
        "name": REFSHOT_MOD_NAME,
        "version": REFSHOT_MOD_VERSION,
        "title": "Factory Map Reference Screenshotter",
        "author": "factory-map",
        "factorio_version": factorio_major_minor,
        "dependencies": ["base"],
    }
    (mod_folder / "info.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    (mod_folder / "config.lua").write_text(_render_config_lua(shots), encoding="utf-8")
    (mod_folder / "control.lua").write_text(_REFSHOT_CONTROL_LUA, encoding="utf-8")
    return mod_folder


def _build_xvfb_env() -> dict[str, str]:
    env = os.environ.copy()
    env.pop("WAYLAND_DISPLAY", None)
    env.pop("EGL_PLATFORM", None)
    env.pop("XAUTHORITY", None)
    env["SDL_VIDEODRIVER"] = "x11"
    return env


def _collect_expected_pngs(refshot_dir: Path, shots: list[ShotSpec]) -> list[Path]:
    return [refshot_dir / f"{s.name}.png" for s in shots if (refshot_dir / f"{s.name}.png").is_file()]


def render_reference_shots(
    save_path: Path | str,
    factorio_dir: Path | str,
    output_dir: Path | str,
    shots: list[ShotSpec],
    *,
    mods_dir: Path | str | None = None,
    factorio_bin: Path | str | None = None,
    timeout_seconds: int = 240,
    mod_options: ModOptions | None = None,
) -> RefshotResult:
    """Render reference PNGs directly via Factorio 2.1 under isolated Xvfb.

    Never writes to `factorio_dir` or modifies `save_path`.
    Tries `--benchmark-graphics` first (auto-exits cleanly after rendering); if that mode
    suppresses screenshot writes, falls back cleanly to `--load-game` + sentinel shutdown.
    """
    if not shots:
        raise ValueError("At least one ShotSpec is required.")

    t0 = time.monotonic()
    save_path = Path(save_path).resolve()
    factorio_dir = normalize_install_dir(Path(factorio_dir))
    out_dir = Path(output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    resolved_bin = Path(factorio_bin).resolve() if factorio_bin is not None else find_factorio_binary(factorio_dir)
    if resolved_bin is None or not resolved_bin.is_file():
        raise FileNotFoundError(f"Factorio binary not found under: {factorio_dir}")
    if not shutil.which("xvfb-run"):
        raise RuntimeError("xvfb-run is required for isolated graphical Factorio reference renders.")

    header = parse_save_header(save_path)
    plan = resolve_mod_plan(
        header,
        factorio_dir,
        mods_dir=mods_dir,
        options=mod_options or ModOptions(compat="auto"),
    )
    resolved_mods = plan.resolved_mods
    builtin_mods = _discover_builtin_mods(factorio_dir)
    active_mod_names = set(plan.active_mod_names)
    base_ver = plan.target_factorio_version or builtin_mods.get("base", header.map_version_str)
    major_minor = ".".join(base_ver.split(".")[:2]) if base_ver else "2.1"

    env = _build_xvfb_env()
    mode_used = "benchmark-graphics"

    with tempfile.TemporaryDirectory(prefix="factory-map-refshot-") as tmp_str:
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
            "locale=en\n"
            "\n"
            "[graphics]\n"
            "graphics-quality=high\n"
            "video-memory-usage=all\n"
            "show-clouds=false\n"
            "show-smoke=false\n"
            "show-decoratives=true\n"
            "fullscreen=false\n"
            "max-texture-size=4096\n",
            encoding="utf-8",
        )

        for rm in resolved_mods:
            if rm.source in ("zip", "dir"):
                _stage_mod_entry(rm.path, staged_mods_dir / rm.path.name)

        write_mod_settings_dat(header, staged_mods_dir / "mod-settings.dat")
        _stage_refshot_mod(staged_mods_dir, major_minor, shots)
        _write_mod_list(
            staged_mods_dir / "mod-list.json",
            active_mod_names,
            set(builtin_mods.keys()),
            extra_enabled=[REFSHOT_MOD_NAME],
        )

        save_copy = tmp_dir / "save_copy.zip"
        shutil.copy2(save_path, save_copy)

        script_output = write_data / "script-output" / "refshots"
        xvfb_prefix = ["xvfb-run", "-a", "-s", "-screen 0 1280x720x24"]
        base_cmd = xvfb_prefix + [
            str(resolved_bin),
            "-c",
            str(config_path),
            "--mod-directory",
            str(staged_mods_dir),
            "--disable-audio",
            "--disable-migration-window",
            "--window-size",
            "1280x720",
        ]

        # Attempt 1: --benchmark-graphics (runs full graphics pipeline for N ticks and exits automatically)
        bench_cmd = base_cmd + [
            "--benchmark-graphics",
            str(save_copy),
            "--benchmark-ticks",
            "6",
        ]
        bench_proc = subprocess.run(
            bench_cmd,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            check=False,
        )
        found = _collect_expected_pngs(script_output, shots)

        # Attempt 2: --load-game fallback (waits for sentinel + all expected PNGs, then sends SIGTERM)
        if len(found) < len(shots):
            mode_used = "load-game"
            if script_output.exists():
                shutil.rmtree(script_output)
            load_cmd = base_cmd + ["--load-game", str(save_copy)]
            proc = subprocess.Popen(
                load_cmd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            deadline = time.monotonic() + timeout_seconds
            sentinel = script_output / "DONE"
            try:
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        break
                    found = _collect_expected_pngs(script_output, shots)
                    if sentinel.is_file() and len(found) >= len(shots):
                        # Brief settle for async PNG writer flush
                        time.sleep(0.75)
                        break
                    time.sleep(0.5)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)

            stdout_tail = "\n".join((proc.stdout.read() if proc.stdout else "").splitlines()[-30:])
            stderr_tail = "\n".join((proc.stderr.read() if proc.stderr else "").splitlines()[-30:])
            found = _collect_expected_pngs(script_output, shots)
            if not found:
                bench_tail = "\n".join(bench_proc.stdout.splitlines()[-25:])
                raise RuntimeError(
                    "Factorio reference screenshot rendering produced 0 PNGs in both "
                    "--benchmark-graphics and --load-game modes.\n"
                    f"--- benchmark-graphics (rc={bench_proc.returncode}) ---\n{bench_tail}\n"
                    f"--- load-game stdout ---\n{stdout_tail}\n"
                    f"--- load-game stderr ---\n{stderr_tail}"
                )

        # Copy rendered PNGs into output_dir and emit manifest
        manifest_shots: list[dict[str, Any]] = []
        for s in shots:
            src_png = script_output / f"{s.name}.png"
            dst_png = out_dir / f"{s.name}.png"
            entry = asdict(s)
            entry["zoom"] = s.zoom
            if src_png.is_file():
                shutil.copy2(src_png, dst_png)
                entry["file"] = dst_png.name
                entry["bytes"] = dst_png.stat().st_size
            else:
                entry["file"] = None
                entry["bytes"] = 0
            manifest_shots.append(entry)

    manifest_path = out_dir / "refshots.json"
    manifest_payload = {
        "save_filename": save_path.name,
        "save_path": str(save_path),
        "map_version": header.map_version_str,
        "mode_used": mode_used,
        "shots": manifest_shots,
    }
    manifest_path.write_text(json.dumps(manifest_payload, indent=2) + "\n", encoding="utf-8")

    return RefshotResult(
        output_dir=out_dir,
        manifest_path=manifest_path,
        shots=manifest_shots,
        mode_used=mode_used,
        elapsed_seconds=time.monotonic() - t0,
    )
