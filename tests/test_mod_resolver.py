"""Unit tests for dependency-aware mod resolution, crash recovery, and Factorio 1.1 header settings."""

from __future__ import annotations

import json
import struct
import subprocess
import zipfile
import zlib
from pathlib import Path
from typing import Any

import pytest

from factorio_explorer.extract import factorio_runner
from factorio_explorer.extract.mod_resolver import (
    ModOptions,
    ModResolutionError,
    detect_blamed_mod,
    is_non_content_qol_mod,
    parse_dependencies,
    parse_version,
    resolve_mod_plan,
    scan_installed_mods,
    version_satisfies,
)
from factorio_explorer.extract.save_header import (
    ModSpec,
    SaveHeader,
    _encode_opt_u32,
    _encode_pt_string,
    parse_save_header,
    resolve_mod_sources,
)


def _write_builtin(data_dir: Path, name: str, version: str, deps: list[str] | None = None, title: str | None = None) -> None:
    d = data_dir / name
    d.mkdir(parents=True, exist_ok=True)
    info = {
        "name": name,
        "version": version,
        "title": title or name,
        "factorio_version": ".".join(version.split(".")[:2]),
        "dependencies": deps or [],
    }
    (d / "info.json").write_text(json.dumps(info), encoding="utf-8")


def _write_mod_zip(
    mods_dir: Path,
    name: str,
    version: str,
    *,
    factorio_version: str = "2.1",
    deps: list[str] | None = None,
    title: str | None = None,
    has_data_lua: bool = True,
) -> Path:
    mods_dir.mkdir(parents=True, exist_ok=True)
    zpath = mods_dir / f"{name}_{version}.zip"
    root = f"{name}_{version}"
    info = {
        "name": name,
        "version": version,
        "title": title or name,
        "factorio_version": factorio_version,
        "dependencies": deps or ["base"],
    }
    with zipfile.ZipFile(zpath, "w") as zf:
        zf.writestr(f"{root}/info.json", json.dumps(info))
        zf.writestr(f"{root}/control.lua", "-- control\n")
        if has_data_lua:
            zf.writestr(f"{root}/data.lua", "-- data\n")
    return zpath


def _make_header(
    tmp_path: Path,
    map_version: tuple[int, int, int, int],
    mods: list[tuple[str, tuple[int, int, int]]],
) -> SaveHeader:
    return SaveHeader(
        save_path=tmp_path / "save.zip",
        source_member="save/level.dat0",
        map_version=map_version,
        loaded_from=map_version,
        raw_version_prefix=b"",
        campaign="",
        scenario="freeplay",
        base_mod="base",
        mods=[ModSpec(name=n, version=v, crc=i + 1) for i, (n, v) in enumerate(mods)],
        startup_settings={},
        raw_startup_settings=b"\x05\x00\x00\x00\x00\x00",
    )


def _make_synthetic_11_save(save_path: Path, startup_settings: dict[str, Any] | None = None) -> Path:
    """Build a minimal valid Factorio 1.1.109 level.dat0 save archive with optional startup settings."""
    buf = bytearray()
    # map_version = (1, 1, 109, 0) + quality_flag (0)
    buf.extend(struct.pack("<HHHHB", 1, 1, 109, 0, 0))

    def _s(text: str) -> bytes:
        raw = text.encode("utf-8")
        return _encode_opt_u32(len(raw)) + raw

    buf.extend(_s(""))  # campaign
    buf.extend(_s("freeplay"))  # scenario
    buf.extend(_s("base"))  # base_mod
    # difficulty, finished, player_won, next_level, can_continue, finished_but_continuing,
    # saving_replay, allow_non_admin_debug
    buf.extend(bytes([0, 0, 0]))
    buf.extend(_s(""))
    buf.extend(bytes([1, 0, 0, 0]))
    # loaded_from (1, 1, 109) opt_u16 + build u16 + allowed_commands u8
    buf.extend(bytes([1, 1, 109]))
    buf.extend(struct.pack("<H", 0))
    buf.extend(bytes([1]))
    # NOTE: no 6-byte extra_2x in Factorio 1.1!
    # mods: base 1.1.109 + Krastorio2 1.3.24
    buf.extend(_encode_opt_u32(2))
    for mname, mver, crc in (("base", (1, 1, 109), 0x11111111), ("Krastorio2", (1, 3, 24), 0x22222222)):
        buf.extend(_s(mname))
        buf.extend(bytes(mver))
        buf.extend(struct.pack("<I", crc))

    if startup_settings is not None:
        buf.extend(struct.pack("<I", 0xDEADBEEF))  # startup crc
        # dictionary property_tree: type=5, any_flag=0, count=u32
        buf.extend(b"\x05\x00")
        buf.extend(struct.pack("<I", len(startup_settings)))
        for k, v in startup_settings.items():
            buf.extend(_encode_pt_string(k))
            # wrapped in {"value": v} dictionary just like Factorio level.dat0
            buf.extend(b"\x05\x00")
            buf.extend(struct.pack("<I", 1))
            buf.extend(_encode_pt_string("value"))
            if isinstance(v, bool):
                buf.extend(b"\x01\x00" + (b"\x01" if v else b"\x00"))
            elif isinstance(v, (int, float)):
                buf.extend(b"\x02\x00" + struct.pack("<d", float(v)))
            else:
                buf.extend(b"\x03\x00" + _encode_pt_string(str(v)))

    with zipfile.ZipFile(save_path, "w") as zf:
        zf.writestr("test11/level.dat0", zlib.compress(bytes(buf)))
    return save_path


def test_version_and_dependency_parsers() -> None:
    assert parse_version("2.1.28") == (2, 1, 28)
    assert parse_version("0.7") == (0, 7, 0)
    assert version_satisfies((2, 1, 28), ">=", (2, 1, 0)) is True
    assert version_satisfies((2, 0, 9), "<", (2, 0, 19)) is True
    assert version_satisfies((0, 7, 60), ">=", (0, 7, 64)) is False

    deps = parse_dependencies(
        {
            "dependencies": [
                "base >= 2.1.0",
                "+ quality >= 2.1.0",
                "~ flib >= 0.16.0",
                "? alien-biomes >= 0.8.0",
                "(?) Krastorio2",
                "! conflicting-mod",
            ]
        }
    )
    by_name = {d.name: d for d in deps}
    assert by_name["base"].kind == "req" and by_name["base"].op == ">=" and by_name["base"].version == (2, 1, 0)
    assert by_name["quality"].kind == "req"
    assert by_name["flib"].kind == "req"
    assert by_name["alien-biomes"].kind == "opt"
    assert by_name["Krastorio2"].kind == "opt"
    assert by_name["conflicting-mod"].kind == "incompat"


def test_strict_enables_builtin_recycler_for_space_age_20(tmp_path: Path) -> None:
    fdir = tmp_path / "factorio"
    data = fdir / "data"
    _write_builtin(data, "base", "2.1.28")
    _write_builtin(data, "elevated-rails", "2.1.28", ["base >= 2.1.0"])
    _write_builtin(data, "recycler", "2.1.28", ["base >= 2.1.0"])
    _write_builtin(data, "quality", "2.1.28", ["base >= 2.1.0", "recycler >= 2.1.0"])
    _write_builtin(data, "space-age", "2.1.28", ["base >= 2.1.0", "elevated-rails >= 2.1.0", "+ quality >= 2.1.0", "recycler >= 2.1.0"])

    header = _make_header(
        tmp_path,
        (2, 0, 20, 0),
        [("base", (2, 0, 20)), ("elevated-rails", (2, 0, 20)), ("quality", (2, 0, 20)), ("space-age", (2, 0, 20))],
    )
    plan = resolve_mod_plan(header, fdir, options=ModOptions(compat="strict"))
    assert "recycler" in plan.active_mod_names
    assert any(d["name"] == "recycler" for d in plan.added_deps)
    # Pure builtin dependency addition is clean (no dropped/substituted mods)
    assert plan.has_notable_changes is False


def test_auto_upgrades_closes_deps_substitutes_and_skips_qol(tmp_path: Path) -> None:
    fdir = tmp_path / "factorio"
    data = fdir / "data"
    mdir = fdir / "mods"
    _write_builtin(data, "base", "2.1.28")

    # Install 2.0 and 2.1 versions (including lexicographic trap 2.0.9 vs 2.0.19)
    _write_mod_zip(mdir, "Krastorio2", "2.0.9", factorio_version="2.0")
    _write_mod_zip(mdir, "Krastorio2", "2.0.19", factorio_version="2.0")
    _write_mod_zip(mdir, "Krastorio2", "2.1.2", factorio_version="2.1", deps=["base >= 2.1.0", "Krastorio2MenuSimulations"])
    _write_mod_zip(mdir, "Krastorio2", "2.1.4", factorio_version="2.1", deps=["base >= 2.1.0", "Krastorio2MenuSimulations"])
    _write_mod_zip(mdir, "Krastorio2MenuSimulations", "2.1.0", factorio_version="2.1")
    _write_mod_zip(mdir, "space-exploration", "0.7.60", factorio_version="2.1")
    _write_mod_zip(mdir, "space-exploration", "0.7.64", factorio_version="2.1")
    _write_mod_zip(mdir, "space-exploration-postprocess", "0.7.8", factorio_version="2.1", deps=["space-exploration >= 0.7.64"])
    _write_mod_zip(mdir, "se-stack-inserters", "1.0.1", factorio_version="2.0")
    _write_mod_zip(mdir, "stack-inserters", "1.1.0", factorio_version="2.1")
    _write_mod_zip(mdir, "sei-stack-inserters-2", "1.1.0", factorio_version="2.1", deps=["stack-inserters >= 1.1.0"])
    _write_mod_zip(mdir, "MaxRateCalculator", "200.0.53", factorio_version="2.0")
    # Script-only unlisted QoL mod (no data.lua!)
    _write_mod_zip(mdir, "custom-script-helper", "1.0.0", factorio_version="2.0", has_data_lua=False)

    header = _make_header(
        tmp_path,
        (2, 0, 69, 0),
        [
            ("base", (2, 0, 69)),
            ("Krastorio2", (2, 0, 19)),
            ("space-exploration", (0, 7, 55)),
            ("space-exploration-postprocess", (0, 7, 4)),
            ("se-stack-inserters", (1, 0, 1)),
            ("MaxRateCalculator", (200, 0, 53)),
            ("custom-script-helper", (1, 0, 0)),
        ],
    )

    plan = resolve_mod_plan(header, fdir, mods_dir=mdir, options=ModOptions(compat="auto"))
    by_name = {rm.spec.name: rm for rm in plan.resolved_mods}
    assert by_name["Krastorio2"].spec.version_str == "2.1.4"
    assert by_name["Krastorio2"].requested_version_str == "2.0.19"
    assert "Krastorio2MenuSimulations" in by_name
    assert by_name["space-exploration"].spec.version_str == "0.7.64"
    assert "sei-stack-inserters-2" in by_name
    assert "stack-inserters" in by_name
    assert "se-stack-inserters" not in by_name
    assert {q["name"] for q in plan.skipped_qol} == {"MaxRateCalculator", "custom-script-helper"}
    assert plan.has_notable_changes is True
    assert plan.severity == "info"
    # mods_fingerprint reflects RESOLVED versions, not save-header versions
    assert '"Krastorio2","2.1.4"' in plan.mods_fingerprint
    assert '"sei-stack-inserters-2","1.1.0"' in plan.mods_fingerprint

    # Also verify numeric version sorting in resolve_mod_sources()
    sources = resolve_mod_sources({"Krastorio2": "9.9.9"}, fdir, mods_dir=mdir)
    assert sources["Krastorio2"].name == "Krastorio2_2.1.4.zip"


def test_auto_fails_on_missing_content_mod_while_best_effort_proceeds(tmp_path: Path) -> None:
    fdir = tmp_path / "factorio"
    _write_builtin(fdir / "data", "base", "2.1.28")
    mdir = fdir / "mods"
    _write_mod_zip(mdir, "EverythingOnNauvis", "1.0.0", factorio_version="2.0", has_data_lua=True)

    header = _make_header(
        tmp_path,
        (2, 0, 43, 0),
        [("base", (2, 0, 43)), ("EverythingOnNauvis", (1, 0, 0))],
    )

    with pytest.raises(ModResolutionError) as exc_info:
        resolve_mod_plan(header, fdir, mods_dir=mdir, options=ModOptions(compat="auto"))
    msg = str(exc_info.value)
    assert "EverythingOnNauvis" in msg
    assert "only Factorio 2.0" in msg
    assert "--mod-compat best-effort" in msg

    plan_be = resolve_mod_plan(header, fdir, mods_dir=mdir, options=ModOptions(compat="best-effort"))
    assert plan_be.active_mod_names == {"base"}
    assert len(plan_be.dropped_missing) == 1
    assert plan_be.dropped_missing[0]["name"] == "EverythingOnNauvis"
    assert plan_be.severity == "warn"
    assert plan_be.has_notable_changes is True


def test_cli_replace_disable_enable_and_incompatibility(tmp_path: Path) -> None:
    fdir = tmp_path / "factorio"
    _write_builtin(fdir / "data", "base", "2.1.28")
    mdir = fdir / "mods"
    _write_mod_zip(mdir, "new-inserter", "1.2.0", factorio_version="2.1")
    _write_mod_zip(mdir, "extra-tool", "0.5.0", factorio_version="2.1")
    _write_mod_zip(mdir, "main-mod", "1.0.0", factorio_version="2.1", deps=["base", "! even-distribution"])
    _write_mod_zip(mdir, "even-distribution", "2.1.0", factorio_version="2.1")

    header = _make_header(
        tmp_path,
        (2, 1, 28, 0),
        [
            ("base", (2, 1, 28)),
            ("old-inserter", (1, 0, 0)),
            ("main-mod", (1, 0, 0)),
            ("even-distribution", (2, 1, 0)),
        ],
    )
    opts = ModOptions.from_cli(
        compat="auto",
        replace_mods=["old-inserter=new-inserter"],
        enable_mods=["extra-tool"],
    )
    plan = resolve_mod_plan(header, fdir, mods_dir=mdir, options=opts)
    assert plan.active_mod_names == {"base", "new-inserter", "main-mod", "extra-tool"}
    assert any(s["from"] == "old-inserter" and s["to"] == "new-inserter" and s["source"] == "cli" for s in plan.substituted)
    # Incompatibility with QoL mod skips QoL cleanly in auto mode
    assert any(q["name"] == "even-distribution" for q in plan.skipped_qol)


def test_detect_blamed_mod_patterns() -> None:
    active = {"base", "even-distribution", "Milestones", "bztin", "Krastorio2", "space-exploration"}
    titles = {
        "Even Distribution": "even-distribution",
        "Milestones": "Milestones",
        "Tin": "bztin",
        "Krastorio 2": "Krastorio2",
        "Space Exploration": "space-exploration",
    }

    assert (
        detect_blamed_mod(
            "Error while running event even-distribution::on_configuration_changed",
            active,
            titles,
        )
        == "even-distribution"
    )
    assert (
        detect_blamed_mod(
            "5.732 Error RunTest.cpp:101: Error at tick 1641455: The mod Milestones (1.5.2) caused a non-recoverable error.",
            active,
            titles,
        )
        == "Milestones"
    )
    assert (
        detect_blamed_mod(
            "Error while loading recipe prototype 'dirty-water-filtration-tin': Modifications: Base mod › Krastorio 2 › Tin",
            active,
            titles,
        )
        == "bztin"
    )
    assert (
        detect_blamed_mod(
            "__space-exploration__/scripts/migrate.lua:314: WARNING: pre 0.7.0",
            active,
            titles,
        )
        == "space-exploration"
    )
    # Must ignore benign Checksum / Script log lines preceding an unrelated error
    assert (
        detect_blamed_mod(
            "2.118 Script @__even-distribution__/framework.lua:22: ok\n"
            "2.126 Checksum for script __Krastorio2__/control.lua: 12345\n"
            "2.382 Error RunTest.cpp:67: Generic failure\n",
            {"base", "Krastorio2"},
            titles,
        )
        is None
    )


def test_run_unified_extract_recovers_qol_crash_and_blocks_se_overhaul_crash(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fdir = tmp_path / "factorio"
    _write_builtin(fdir / "data", "base", "2.1.28")
    fbin = fdir / "bin" / "x64" / "factorio"
    fbin.parent.mkdir(parents=True, exist_ok=True)
    fbin.write_text("#!/bin/sh\n", encoding="utf-8")

    mdir = fdir / "mods"
    _write_mod_zip(mdir, "even-distribution", "2.1.0", factorio_version="2.1", title="Even Distribution")
    _write_mod_zip(mdir, "space-exploration", "0.7.64", factorio_version="2.1", title="Space Exploration")
    _write_mod_zip(mdir, "bztin", "2.1.16", factorio_version="2.1", title="Tin")

    # 1. Auto mode recovers in-place from even-distribution runtime crash without re-dumping prototypes
    save_path = _make_synthetic_11_save(tmp_path / "qol_test.zip", {"kr-flag": True})
    # Patch parse_save_header to return a save with base + even-distribution
    hdr_qol = _make_header(tmp_path, (2, 1, 20, 0), [("base", (2, 1, 20)), ("even-distribution", (2, 1, 0))])
    hdr_qol = SaveHeader(**{**hdr_qol.__dict__, "save_path": save_path})
    monkeypatch.setattr(factorio_runner, "parse_save_header", lambda _p: hdr_qol)

    calls: list[str] = []

    def fake_run(cmd: list[str], *, label: str, **kw: Any) -> subprocess.CompletedProcess[str]:
        calls.append(label)
        cfg_idx = cmd.index("-c") + 1
        cfg_text = Path(cmd[cfg_idx]).read_text(encoding="utf-8")
        write_data = Path([l.split("=", 1)[1] for l in cfg_text.splitlines() if l.startswith("write-data=")][0])
        so = write_data / "script-output"
        so.mkdir(parents=True, exist_ok=True)
        mod_dir = Path(cmd[cmd.index("--mod-directory") + 1])
        mod_list = json.loads((mod_dir / "mod-list.json").read_text(encoding="utf-8"))
        enabled = {m["name"] for m in mod_list["mods"] if m["enabled"]}

        if "--dump-data" in cmd:
            (so / "data-raw-dump.json").write_text("{}", encoding="utf-8")
        elif "--dump-prototype-locale" in cmd:
            (so / "item-locale.json").write_text("{}", encoding="utf-8")
        elif "--test-save" in cmd:
            if "even-distribution" in enabled or (mod_dir / "even-distribution_2.1.0.zip").exists():
                raise RuntimeError(
                    "Factorio step 'test-save' failed (exit 1).\n"
                    "The mod Even Distribution (2.1.0) caused a non-recoverable error.\n"
                    "Error while running event even-distribution::on_configuration_changed"
                )
            # Verify disabled mod is explicitly marked enabled=false in mod-list.json too
            mod_entries = {m["name"]: m["enabled"] for m in mod_list["mods"]}
            assert mod_entries.get("even-distribution") is False
            fe_root = so / "factorio-explorer"
            (fe_root / "world").mkdir(parents=True, exist_ok=True)
            (fe_root / "save-state.json").write_text('{"active_mods":{"base":"2.1.28"},"forces":{}}', encoding="utf-8")
            (fe_root / "world" / "meta.json").write_text('{"schema_version":1,"surfaces":[]}', encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(factorio_runner, "_run_factorio", fake_run)

    raw_dir = tmp_path / "raw_qol"
    res = factorio_runner.run_unified_extract(
        save_path=save_path,
        factorio_dir=fdir,
        raw_dir=raw_dir,
        mods_dir=mdir,
        factorio_bin=fbin,
        dump_icons=False,
        mod_options=ModOptions(compat="auto"),
    )
    assert calls.count("dump-data") == 1
    assert calls.count("test-save (unified state + world export)") == 2
    assert [rm.spec.name for rm in res.resolved_mods] == ["base"]
    assert res.migration_report["auto_disabled"][0]["name"] == "even-distribution"
    assert res.migration_report["auto_disabled"][0]["is_qol"] is True
    assert '"even-distribution"' not in (raw_dir / ".mods_fingerprint.json").read_text(encoding="utf-8")

    # 2. Auto mode does NOT auto-disable space-exploration on 0.6.146 migration error
    hdr_se = _make_header(tmp_path, (1, 1, 110, 0), [("base", (1, 1, 110)), ("space-exploration", (0, 6, 138))])
    hdr_se = SaveHeader(**{**hdr_se.__dict__, "save_path": save_path})
    monkeypatch.setattr(factorio_runner, "parse_save_header", lambda _p: hdr_se)

    def fake_run_se(cmd: list[str], *, label: str, **kw: Any) -> subprocess.CompletedProcess[str]:
        cfg_idx = cmd.index("-c") + 1
        cfg_text = Path(cmd[cfg_idx]).read_text(encoding="utf-8")
        write_data = Path([l.split("=", 1)[1] for l in cfg_text.splitlines() if l.startswith("write-data=")][0])
        so = write_data / "script-output"
        so.mkdir(parents=True, exist_ok=True)
        if "--dump-data" in cmd:
            (so / "data-raw-dump.json").write_text("{}", encoding="utf-8")
        elif "--dump-prototype-locale" in cmd:
            (so / "item-locale.json").write_text("{}", encoding="utf-8")
        elif "--test-save" in cmd:
            raise RuntimeError(
                "The mod Space Exploration (0.7.64) caused a non-recoverable error.\n"
                "WARNING: Space Exploration does not support loading pre 0.7.0 saves directly into Factorio 2.0. "
                "Please migrate to 0.6.146 first."
            )
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(factorio_runner, "_run_factorio", fake_run_se)
    with pytest.raises(RuntimeError) as se_exc:
        factorio_runner.run_unified_extract(
            save_path=save_path,
            factorio_dir=fdir,
            raw_dir=tmp_path / "raw_se",
            mods_dir=mdir,
            factorio_bin=fbin,
            dump_icons=False,
            mod_options=ModOptions(compat="auto"),
        )
    assert "0.6.146" in str(se_exc.value)
    assert "--mod-compat best-effort" in str(se_exc.value)

    # 3. Best-effort mode recovers from bztin data-stage prototype crash
    hdr_bz = _make_header(tmp_path, (2, 0, 60, 0), [("base", (2, 0, 60)), ("bztin", (2, 0, 1))])
    hdr_bz = SaveHeader(**{**hdr_bz.__dict__, "save_path": save_path})
    monkeypatch.setattr(factorio_runner, "parse_save_header", lambda _p: hdr_bz)

    def fake_run_bz(cmd: list[str], *, label: str, **kw: Any) -> subprocess.CompletedProcess[str]:
        cfg_idx = cmd.index("-c") + 1
        cfg_text = Path(cmd[cfg_idx]).read_text(encoding="utf-8")
        write_data = Path([l.split("=", 1)[1] for l in cfg_text.splitlines() if l.startswith("write-data=")][0])
        so = write_data / "script-output"
        so.mkdir(parents=True, exist_ok=True)
        mod_dir = Path(cmd[cmd.index("--mod-directory") + 1])
        enabled = {m["name"] for m in json.loads((mod_dir / "mod-list.json").read_text())["mods"] if m["enabled"]}
        if "--dump-data" in cmd:
            if "bztin" in enabled:
                raise RuntimeError("Error loading recipe: Modifications: Base mod › Tin")
            (so / "data-raw-dump.json").write_text("{}", encoding="utf-8")
        elif "--dump-prototype-locale" in cmd:
            (so / "item-locale.json").write_text("{}", encoding="utf-8")
        elif "--test-save" in cmd:
            fe_root = so / "factorio-explorer"
            (fe_root / "world").mkdir(parents=True, exist_ok=True)
            (fe_root / "save-state.json").write_text('{"active_mods":{"base":"2.1.28"},"forces":{}}', encoding="utf-8")
            (fe_root / "world" / "meta.json").write_text('{"schema_version":1,"surfaces":[]}', encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(factorio_runner, "_run_factorio", fake_run_bz)
    res_bz = factorio_runner.run_unified_extract(
        save_path=save_path,
        factorio_dir=fdir,
        raw_dir=tmp_path / "raw_bz",
        mods_dir=mdir,
        factorio_bin=fbin,
        dump_icons=False,
        mod_options=ModOptions(compat="best-effort"),
    )
    assert [rm.spec.name for rm in res_bz.resolved_mods] == ["base"]
    assert res_bz.migration_report["auto_disabled"][0]["name"] == "bztin"
    assert res_bz.migration_report["severity"] == "warn"


def test_parse_factorio_11_save_startup_settings_and_eof_fallback(tmp_path: Path) -> None:
    save_with_settings = _make_synthetic_11_save(
        tmp_path / "k2_11.zip",
        {"kr-stack-size": "No changes", "kr-containers": True, "kr-multiplier": 2.5},
    )
    hdr = parse_save_header(save_with_settings)
    assert hdr.map_version == (1, 1, 109, 0)
    assert [m.name for m in hdr.mods] == ["base", "Krastorio2"]
    assert hdr.startup_settings == {"kr-stack-size": "No changes", "kr-containers": True, "kr-multiplier": 2.5}
    assert len(hdr.raw_startup_settings) > 6

    # Truncated 1.1 save without startup settings bytes falls back gracefully
    save_no_settings = _make_synthetic_11_save(tmp_path / "trunc_11.zip", startup_settings=None)
    hdr_trunc = parse_save_header(save_no_settings)
    assert hdr_trunc.map_version == (1, 1, 109, 0)
    assert hdr_trunc.startup_settings == {}
    assert hdr_trunc.raw_startup_settings == b"\x05\x00\x00\x00\x00\x00"


def test_qol_classification_checks_script_only_archive(tmp_path: Path) -> None:
    z_script = _write_mod_zip(tmp_path, "pure-script-mod", "1.0.0", has_data_lua=False)
    z_content = _write_mod_zip(tmp_path, "real-content-mod", "1.0.0", has_data_lua=True)
    assert is_non_content_qol_mod("even-distribution") is True
    assert is_non_content_qol_mod("pure-script-mod", z_script) is True
    assert is_non_content_qol_mod("real-content-mod", z_content) is False
    assert is_non_content_qol_mod("base", z_script) is False
