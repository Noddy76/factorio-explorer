"""Unified command-line interface for Factorio Explorer."""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
import tempfile
import time
from contextlib import nullcontext
from pathlib import Path
from typing import Any

from rich.console import Console
from rich.panel import Panel
from rich.text import Text

from . import __version__
from .cache import resolve_cache_root
from .extract.mod_resolver import MOD_COMPAT_CHOICES, ModOptions
from .extract.store import Store, ensure_extracted
from .locate import FactorioEnv, locate_factorio, resolve_save_path
from .map.benchmark import run_benchmark, run_perf_benchmark
from .map.refshot import DEFAULT_PATCHES, DEFAULT_PPTS, build_shot_specs, parse_patch_spec, render_reference_shots
from .progress import JsonProgressReporter, ProgressReporter
from .serve import serve_site
from .site.builder import UnifiedBuildSummary, build_unified_site
from .site.nav import SURFACES, normalize_base_url
from .tui import DashboardReporter


def _fmt_mb(num_bytes: int) -> str:
    return f"{num_bytes / (1024 * 1024):.2f} MB"


def _resolve_env_and_save(
    save_arg: Path | str,
    *,
    factorio_dir: Path | None,
    mods_dir: Path | None,
    require_binary: bool = True,
    require_graphics: bool = True,
) -> tuple[FactorioEnv, Path]:
    env = locate_factorio(
        factorio_dir=factorio_dir,
        mods_dir=mods_dir,
        require_binary=require_binary,
        require_graphics=require_graphics,
    )
    save_path = resolve_save_path(save_arg, saves_dir=env.saves_dir)
    return env, save_path


def _mod_options_from_args(args: argparse.Namespace) -> ModOptions:
    return ModOptions.from_cli(
        compat=getattr(args, "mod_compat", "auto"),
        disable_mods=getattr(args, "disable_mod", None),
        enable_mods=getattr(args, "enable_mod", None),
        replace_mods=getattr(args, "replace_mod", None),
    )


def _format_migration_line(report: dict[str, Any] | None) -> str | None:
    if not isinstance(report, dict) or not report:
        return None
    parts: list[str] = []
    if report.get("upgraded"):
        parts.append(f"{len(report['upgraded'])} upgraded")
    if report.get("added_deps"):
        deps = ", ".join(d["name"] for d in report["added_deps"][:4])
        parts.append(f"+{len(report['added_deps'])} deps ({deps})")
    if report.get("substituted"):
        subs = ", ".join(f"{s['from']}->{s['to']}" for s in report["substituted"])
        parts.append(f"substituted: {subs}")
    if report.get("skipped_qol"):
        parts.append(f"{len(report['skipped_qol'])} QoL skipped")
    if report.get("auto_disabled"):
        parts.append(f"auto-disabled: {', '.join(d['name'] for d in report['auto_disabled'])}")
    if report.get("dropped_missing"):
        parts.append(f"dropped missing: {', '.join(d['name'] for d in report['dropped_missing'])}")
    if report.get("disabled_by_user"):
        parts.append(f"disabled: {', '.join(report['disabled_by_user'])}")
    if report.get("warnings"):
        parts.append(f"{len(report['warnings'])} warning(s)")
    if not parts:
        return None
    src_v = str(report.get("source_version") or "")
    tgt_v = str(report.get("target_version") or "")
    ver = f"v{src_v} -> v{tgt_v}" if (src_v and tgt_v and src_v != tgt_v) else (f"v{tgt_v or src_v}" if (tgt_v or src_v) else "")
    compat = str(report.get("compat") or "auto")
    prefix = f"{ver}, compat={compat}" if ver else f"compat={compat}"
    return f"Migration ({prefix}): " + "; ".join(parts)


def _store_for_args(args: argparse.Namespace, save_path: Path, cache_root: Path) -> Store:
    explicit_dir = getattr(args, "data_dir", None)
    if explicit_dir is not None:
        return Store(root=Path(explicit_dir).expanduser().resolve())
    return Store.for_save(cache_root, save_path)


def _print_db_summary(db_path: Path) -> None:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        meta = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM meta")}
        mods_total = conn.execute("SELECT COUNT(*) FROM mods").fetchone()[0]
        mods_matched = conn.execute("SELECT COUNT(*) FROM mods WHERE active_in_save = 1").fetchone()[0]
        settings_total = conn.execute("SELECT COUNT(*) FROM startup_settings").fetchone()[0]
        settings_matched = conn.execute("SELECT COUNT(*) FROM startup_settings WHERE matches_live_state = 1").fetchone()[0]
        items_cnt = conn.execute("SELECT COUNT(*) FROM items WHERE kind = 'item'").fetchone()[0]
        fluids_cnt = conn.execute("SELECT COUNT(*) FROM items WHERE kind = 'fluid'").fetchone()[0]
        machines_total = conn.execute("SELECT COUNT(*) FROM machines WHERE place_item IS NOT NULL").fetchone()[0]
        machines_unlocked = conn.execute(
            "SELECT COUNT(*) FROM machines WHERE place_item IS NOT NULL AND unlocked_in_save = 1"
        ).fetchone()[0]
        recipes_total = conn.execute("SELECT COUNT(*) FROM recipes WHERE is_parameter = 0").fetchone()[0]
        recipes_real_enabled = conn.execute(
            "SELECT COUNT(*) FROM recipes WHERE is_parameter = 0 AND is_void = 0 AND hidden = 0 AND enabled_in_save = 1"
        ).fetchone()[0]
        techs_total = conn.execute("SELECT COUNT(*) FROM technologies WHERE hidden = 0").fetchone()[0]
        techs_res = conn.execute("SELECT COUNT(*) FROM technologies WHERE researched = 1").fetchone()[0]
        force = conn.execute("SELECT * FROM forces WHERE name = ?", (meta["default_force"],)).fetchone()

        hours = int(meta["game_tick"]) / (60 * 3600)
        print(f"Save: {meta['save_filename']} | Factorio {meta['map_version']} | Playtime: {hours:.1f}h")
        if force is not None:
            print(f"Force: {force['name']} (players: {', '.join(json.loads(force['players_json']))})")
            if force["current_research"]:
                print(f"Current research: {force['current_research']} ({force['research_progress']*100:.1f}%)")
            if "research_queue_json" in force.keys():
                rq = json.loads(force["research_queue_json"] or "[]")
                queued = [entry["name"] if isinstance(entry, dict) else str(entry) for entry in rq[1:]]
                if queued:
                    print(f"Research queue ({len(queued)} upcoming): {', '.join(queued)}")
        print(
            f"Mods: {mods_matched}/{mods_total} active | Startup settings: {settings_matched}/{settings_total} | "
            f"Items: {items_cnt} | Fluids: {fluids_cnt} | Machines: {machines_unlocked}/{machines_total}"
        )
        print(
            f"Recipes: {recipes_real_enabled} enabled ({recipes_total} total) | "
            f"Technologies: {techs_res}/{techs_total} researched"
        )
        raw_mig = meta.get("migration_report_json")
        if raw_mig:
            try:
                mig_line = _format_migration_line(json.loads(raw_mig))
                if mig_line:
                    print(mig_line)
            except json.JSONDecodeError:
                pass
    finally:
        conn.close()


def _print_techs_list(db_path: Path, filter_str: str) -> None:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        pattern = f"%{filter_str.lower()}%" if filter_str else "%"
        rows = conn.execute(
            """
            SELECT name, localized_name, researched, enabled, unit_count
            FROM technologies
            WHERE hidden = 0 AND (LOWER(name) LIKE ? OR LOWER(localized_name) LIKE ?)
            ORDER BY researched DESC, name
            """,
            (pattern, pattern),
        ).fetchall()
        for r in rows:
            status = "DONE" if r["researched"] else "LOCK"
            cnt = f"{r['unit_count']}x" if r["unit_count"] is not None else "trig"
            print(f"[{status}] {r['name']:36s} {cnt:>7s}  {r['localized_name']}")
    finally:
        conn.close()


def _summary_to_json_dict(
    summary: UnifiedBuildSummary,
    elapsed_seconds: float,
    base_url: str,
    migration_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    out = {
        "output_dir": str(summary.output_dir),
        "base_url": base_url,
        "surfaces": list(summary.surfaces),
        "mods_hash": summary.mods_hash,
        "atlas_hash": summary.atlas_hash,
        "shared_icon_count": summary.shared_icon_count,
        "total_files": summary.total_files,
        "total_bytes": summary.total_bytes,
        "map_entities": summary.map_entities,
        "recipe_count": summary.recipe_count,
        "tech_count": summary.tech_count,
        "tech_researched": summary.tech_researched,
        "pedia_items": summary.pedia_items,
        "pedia_recipes": summary.pedia_recipes,
        "pedia_machines": summary.pedia_machines,
        "pedia_resources": summary.pedia_resources,
        "elapsed_seconds": round(elapsed_seconds, 2),
    }
    if migration_report:
        out["migration"] = migration_report
    return out


def _cmd_locate(args: argparse.Namespace) -> int:
    cache_root = resolve_cache_root(args.cache_dir)
    try:
        env = locate_factorio(factorio_dir=args.factorio_dir, mods_dir=args.mods_dir)
    except FileNotFoundError as exc:
        if args.json:
            print(json.dumps({"found": False, "error": str(exc), "cache_dir": str(cache_root)}))
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(
            json.dumps(
                {
                    "found": True,
                    "source": env.source,
                    "install_dir": str(env.install_dir),
                    "binary": str(env.binary),
                    "data_dir": str(env.data_dir),
                    "mods_dir": str(env.mods_dir),
                    "saves_dir": str(env.saves_dir) if env.saves_dir is not None else None,
                    "cache_dir": str(cache_root),
                },
                indent=2,
            )
        )
        return 0

    print(f"Source:      {env.source}")
    print(f"Install dir: {env.install_dir}")
    print(f"Binary:      {env.binary}")
    print(f"Data dir:    {env.data_dir}")
    print(f"Mods dir:    {env.mods_dir}")
    print(f"Saves dir:   {env.saves_dir if env.saves_dir is not None else '(not found)'}")
    print(f"Cache dir:   {cache_root}")
    return 0


def _cmd_extract(args: argparse.Namespace) -> int:
    t0 = time.monotonic()
    json_mode = bool(args.progress_json)
    plain_mode = bool(args.plain or not sys.stdout.isatty())

    json_rep: JsonProgressReporter | None = JsonProgressReporter(sys.stdout) if json_mode else None
    dash: DashboardReporter | None = None
    out_console = Console(force_terminal=not plain_mode) if not json_mode else None

    try:
        mod_options = _mod_options_from_args(args)
        env, save_path = _resolve_env_and_save(
            args.save,
            factorio_dir=args.factorio_dir,
            mods_dir=args.mods_dir,
            require_binary=not args.reuse_raw,
            require_graphics=not args.reuse_raw,
        )
    except Exception as exc:
        if json_rep is not None:
            json_rep.step_start("extract", "Extract save data", detail=str(args.save))
            json_rep.step_fail("extract", detail=str(exc).splitlines()[0])
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    cache_root = resolve_cache_root(args.cache_dir)
    store = _store_for_args(args, save_path, cache_root)

    if json_rep is not None:
        reporter: ProgressReporter = json_rep
    else:
        assert out_console is not None
        dash = DashboardReporter(
            title="Factorio Explorer — Extract",
            subtitle=save_path.name,
            console=out_console,
            plain=plain_mode,
            show_console=not args.no_console,
        )
        dash.register_step("extract", "Extract save data", status="pending")
        dash.start_live()
        reporter = dash

    try:
        reporter.step_start("extract", "Extract save data", detail=save_path.name)
        ran, meta = ensure_extracted(
            save_path=save_path,
            factorio_dir=env.install_dir,
            store=store,
            mods_dir=env.mods_dir,
            factorio_bin=env.binary,
            area=args.area,
            pad_chunks=args.pad_chunks,
            include_trees=not args.no_trees,
            force_name=args.force,
            dump_icons=not args.no_icons,
            force_extract=args.force_extract,
            force_protos=args.force_protos,
            reuse_raw_dir=args.reuse_raw_dir,
            reuse_raw_only=args.reuse_raw,
            mod_options=mod_options,
            progress=reporter,
        )
        if ran:
            reporter.step_done(
                "extract",
                detail=f"{meta['save_filename']}, mods={meta['mods_hash']}",
                status="done",
            )
        else:
            reporter.step_done(
                "extract",
                detail=f"{meta['save_filename']} (unchanged)",
                status="cached",
            )
    except KeyboardInterrupt:
        if dash is not None:
            dash.fail_running_steps(detail="interrupted")
            dash.mark_finished()
            dash.close()
        if json_rep is not None:
            json_rep.step_fail("extract", detail="interrupted")
        return 130
    except Exception as exc:
        reporter.step_fail("extract", detail=str(exc).splitlines()[0])
        if dash is not None:
            dash.mark_finished()
            dash.close()
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    finally:
        if dash is not None:
            dash.mark_finished()
            dash.close()

    dt = time.monotonic() - t0
    if json_rep is not None:
        ext_summary: dict[str, Any] = {
            "store_dir": str(store.root),
            "save_filename": meta.get("save_filename", save_path.name),
            "map_version": meta.get("map_version", ""),
            "mods_hash": meta.get("mods_hash", ""),
            "ran_extract": ran,
            "elapsed_seconds": round(dt, 2),
        }
        if meta.get("migration_report"):
            ext_summary["migration"] = meta["migration_report"]
        json_rep.emit_summary(ext_summary)
        return 0

    _print_db_summary(store.db_path)
    print(f"Store: {store.root} ({dt:.1f}s)")
    return 0


def _cmd_build(args: argparse.Namespace) -> int:
    t_start = time.monotonic()
    norm_base = normalize_base_url(args.base_url)
    json_mode = bool(args.progress_json)
    plain_mode = bool(args.plain or not sys.stdout.isatty())

    # Determine enabled surfaces
    if args.only:
        surfaces = {args.only}
    else:
        surfaces = set(SURFACES)
        if args.skip_map:
            surfaces.discard("map")
        if args.skip_recipes:
            surfaces.discard("recipes")
        if args.skip_tech:
            surfaces.discard("tech")
        if args.skip_pedia:
            surfaces.discard("pedia")

    if not surfaces:
        if not json_mode:
            print("Nothing to build (all surfaces skipped).")
        return 0

    json_rep: JsonProgressReporter | None = JsonProgressReporter(sys.stdout) if json_mode else None
    dash: DashboardReporter | None = None
    out_console = Console(force_terminal=not plain_mode) if not json_mode else None

    try:
        mod_options = _mod_options_from_args(args)
        env, save_path = _resolve_env_and_save(
            args.save,
            factorio_dir=args.factorio_dir,
            mods_dir=args.mods_dir,
            require_binary=not args.reuse_raw,
            require_graphics=not args.reuse_raw,
        )
    except Exception as exc:
        if json_rep is not None:
            json_rep.step_start("extract", "Extract save data", detail=str(args.save))
            json_rep.step_fail("extract", detail=str(exc).splitlines()[0])
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    cache_ctx = (
        tempfile.TemporaryDirectory(prefix="factorio-explorer-cache-")
        if args.no_cache
        else nullcontext(None)
    )

    if json_rep is not None:
        reporter: ProgressReporter = json_rep
    else:
        assert out_console is not None
        dash = DashboardReporter(
            title="Factorio Explorer",
            subtitle=save_path.name,
            console=out_console,
            plain=plain_mode,
            show_console=not args.no_console,
        )
        dash.register_step("extract", "Extract save data", status="pending")
        dash.register_step("build", "Build static site", status="pending")
        dash.start_live()
        reporter = dash

    active_stage = "extract"
    summary: UnifiedBuildSummary | None = None

    try:
        with cache_ctx as tmp_cache_str:
            cache_root = Path(tmp_cache_str) if tmp_cache_str is not None else resolve_cache_root(args.cache_dir)
            store = _store_for_args(args, save_path, cache_root)

            # 1. Extract (cached if save unchanged)
            reporter.step_start("extract", "Extract save data", detail=save_path.name)
            ran_extract, meta = ensure_extracted(
                save_path=save_path,
                factorio_dir=env.install_dir,
                store=store,
                mods_dir=env.mods_dir,
                factorio_bin=env.binary,
                area=args.area,
                pad_chunks=args.pad_chunks,
                include_trees=not args.no_trees,
                force_name=args.force,
                dump_icons=not args.no_icons,
                force_extract=args.force_extract,
                force_protos=args.force_protos,
                reuse_raw_dir=args.reuse_raw_dir,
                reuse_raw_only=args.reuse_raw,
                mod_options=mod_options,
                progress=reporter,
            )
            if ran_extract:
                reporter.step_done(
                    "extract",
                    detail=f"{meta['save_filename']}, mods={meta['mods_hash']}",
                    status="done",
                )
            else:
                reporter.step_done(
                    "extract",
                    detail=f"{meta['save_filename']} (unchanged)",
                    status="cached",
                )

            # 2. Build static site
            active_stage = "build"
            surfaces_label = ", ".join(s for s in SURFACES if s in surfaces)
            reporter.step_start("build", "Build static site", detail=surfaces_label)
            summary = build_unified_site(
                store=store,
                output_dir=args.output_dir,
                surfaces=surfaces,
                factorio_dir=env.install_dir,
                mods_dir=env.mods_dir,
                base_url=norm_base,
                force_bake=args.force_bake,
                force_icons=args.force_icons,
                progress=reporter,
            )
            reporter.step_done(
                "build",
                detail=f"{summary.total_files:,} files, {_fmt_mb(summary.total_bytes)}",
                status="done",
            )
            reporter.log(
                f"Built unified site -> {summary.output_dir} "
                f"({summary.total_files:,} files, {_fmt_mb(summary.total_bytes)})",
                step_id="build",
            )
    except KeyboardInterrupt:
        if dash is not None:
            dash.fail_running_steps(detail="interrupted")
            dash.mark_finished()
            dash.close()
        if json_rep is not None:
            json_rep.step_fail(active_stage, detail="interrupted")
        return 130
    except Exception as exc:
        first_line = str(exc).splitlines()[0] if str(exc) else exc.__class__.__name__
        reporter.step_fail(active_stage, detail=first_line)
        tail_lines: list[str] = []
        if dash is not None:
            tail_lines = (
                dash.get_step_tail("extract.test_save", 30)
                or dash.get_step_tail("extract.protos", 30)
                or str(exc).splitlines()[-30:]
            )
            dash.mark_finished()
            dash.close()
            assert out_console is not None
            out_console.print(
                Panel(
                    Text("\n".join(tail_lines), style="white"),
                    title=f"Failed: {active_stage}",
                    title_align="left",
                    border_style="bold red",
                    padding=(0, 1),
                )
            )
            out_console.print(f"[bold red]Error:[/bold red] {exc}")
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1
    finally:
        if dash is not None:
            dash.mark_finished()
            dash.close()

    assert summary is not None
    elapsed = time.monotonic() - t_start

    if json_rep is not None:
        json_rep.emit_summary(
            _summary_to_json_dict(summary, elapsed, norm_base, migration_report=meta.get("migration_report"))
        )
        return 0

    assert out_console is not None
    mig_line = _format_migration_line(meta.get("migration_report"))
    if mig_line:
        out_console.print(f"[bold yellow]{mig_line}[/bold yellow]", soft_wrap=True)
    parts: list[str] = [f"surfaces={','.join(summary.surfaces)}", f"icons={summary.shared_icon_count:,}"]
    if summary.map_entities is not None:
        parts.append(f"map_entities={summary.map_entities:,} (atlas={summary.atlas_hash})")
    if summary.recipe_count is not None:
        parts.append(f"recipes={summary.recipe_count:,}")
    if summary.tech_count is not None:
        parts.append(f"techs={summary.tech_researched}/{summary.tech_count}")
    if summary.pedia_items is not None:
        parts.append(
            f"pedia={summary.pedia_items:,} items/{summary.pedia_recipes:,} recipes/"
            f"{summary.pedia_machines:,} machines/{summary.pedia_resources:,} resources"
        )
    out_console.print(f"[bold green]Build:[/bold green] {', '.join(parts)}", soft_wrap=True)
    out_console.print(
        f"[bold green]Output:[/bold green] {summary.output_dir} "
        f"({summary.total_files:,} files, {_fmt_mb(summary.total_bytes)}, {elapsed:.1f}s)",
        soft_wrap=True,
    )

    if args.serve:
        return serve_site(
            summary.output_dir,
            host=args.host,
            port=args.port,
            base_url=norm_base,
            open_browser=args.open,
        )

    base_hint = f" --base-url {norm_base}" if norm_base != "/" else ""
    out_console.print(
        f"[dim]Preview locally:[/dim] factorio-explorer serve {summary.output_dir}{base_hint}",
        soft_wrap=True,
    )
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    try:
        return serve_site(
            args.directory,
            host=args.host,
            port=args.port,
            base_url=args.base_url,
            open_browser=args.open,
        )
    except FileNotFoundError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


def _cmd_info(args: argparse.Namespace) -> int:
    target = Path(args.target).expanduser().resolve()
    db_path = target / "game_data.sqlite" if target.is_dir() else target
    if not db_path.is_file():
        print(f"Error: SQLite database not found: {db_path}", file=sys.stderr)
        return 1
    if args.techs is not None:
        _print_techs_list(db_path, args.techs)
    else:
        _print_db_summary(db_path)
    return 0


def _cmd_refshots(args: argparse.Namespace) -> int:
    mod_options = _mod_options_from_args(args)
    env, save_path = _resolve_env_and_save(
        args.save,
        factorio_dir=args.factorio_dir,
        mods_dir=args.mods_dir,
    )
    patches = [parse_patch_spec(p) for p in args.patch] if args.patch else list(DEFAULT_PATCHES)
    ppts = [float(z) for z in args.ppts.split(",") if z.strip()] if args.ppts else list(DEFAULT_PPTS)
    shots = build_shot_specs(
        patches,
        ppts,
        width=args.width,
        height=args.height,
        surface=args.surface,
        show_entity_info=not args.no_alt,
    )
    res = render_reference_shots(
        save_path=save_path,
        factorio_dir=env.install_dir,
        output_dir=args.output_dir,
        shots=shots,
        mods_dir=env.mods_dir,
        factorio_bin=env.binary,
        timeout_seconds=args.timeout,
        mod_options=mod_options,
    )
    ok_count = sum(1 for s in res.shots if s.get("file"))
    print(
        f"Rendered {ok_count}/{len(res.shots)} Factorio reference PNGs via {res.mode_used} "
        f"in {res.elapsed_seconds:.1f}s -> {res.output_dir}"
    )
    return 0


def _cmd_benchmark(args: argparse.Namespace) -> int:
    res = run_benchmark(
        public_dir=args.public_dir,
        refshots_dir=args.refshots_dir,
        web_dir=args.web_dir,
        out_metrics=args.out_metrics,
        baseline_metrics=args.baseline,
        sbs_dir=args.sbs_dir,
        layer_mode=args.layer_mode,
        skip_capture=args.skip_capture,
    )
    ov = res["overall"]
    print(
        f"Benchmark ({res['layer_mode']}, n={ov['count']}) in {res['elapsed_seconds']:.1f}s: "
        f"MAE={ov['mae']:.3f}, SSIM={ov['ssim']:.4f}"
    )
    for zk, zv in res["by_zoom"].items():
        print(
            f"  {zk:<4} (n={zv['count']:2d}): MAE={zv['mae']:6.3f}  SSIM={zv['ssim']:.4f}  "
            f">40={zv['pct_gt40']:5.2f}%  luma_bias={zv['luma_bias']:+5.2f}"
        )
    if res.get("delta"):
        d = res["delta"]
        print(f"  Mean MAE delta vs baseline: {d['mean_mae_delta']:+.3f}")
        for item in d["top_improvements"][:5]:
            print(f"    IMPROVED {item['name']:<30} {item['before']:5.2f} -> {item['after']:5.2f} ({item['delta']:+.2f})")
    return 0


def _cmd_perf_benchmark(args: argparse.Namespace) -> int:
    profiles = None
    if args.profile:
        presets = {
            "dpr1": {"name": "dpr1", "width": 1280, "height": 800, "dpr": 1},
            "dpr2": {"name": "dpr2", "width": 1440, "height": 900, "dpr": 2},
        }
        profiles = [presets[p] for p in args.profile]
    res = run_perf_benchmark(
        public_dir=args.public_dir,
        out_metrics=args.out_metrics,
        profiles=profiles,
    )
    print(f"Perf benchmark finished in {res['elapsed_seconds']:.1f}s")
    for pname, pdata in res["profiles"].items():
        prof = pdata["profile"]
        cm = pdata["cold_map"]
        cs = pdata["cold_first_sprite"]
        pan = pdata["forest_pan_z12"]
        zoom = pdata["zoom_sweep_z4_z64"]
        mem = pdata["peak_memory"]
        net = pdata["session_download_mb"]
        print(f"\n[{pname}] {prof['width']}x{prof['height']} @ DPR={prof['dpr']}")
        print(
            f"  Cold Map View: ready={cm['ready_ms']}ms  dl={cm['download_mb']['total']}MB "
            f"(atlas={cm['download_mb']['atlas_total']}MB, hd={cm['download_mb']['hd_pages']}, lod={cm['download_mb']['lod_pages']})"
        )
        print(
            f"  Cold hub_z8:   first={cs['firstSpriteMs']}ms  settle={cs['wallMs']}ms  "
            f"dl={cs['download_mb']['total']}MB (atlas={cs['download_mb']['atlas_total']}MB, hd={cs['download_mb']['hd_pages']}, lod={cs['download_mb']['lod_pages']})"
        )
        for sname, sv in pdata["settle"].items():
            sub = sv.get("subsystems", {})
            print(
                f"  Settle {sname:<11} wall={sv['wallMs']:6.1f}ms  p50={sv['p50Ms']:5.1f}ms  max={sv['maxMs']:5.1f}ms  "
                f"chunks={sv['visibleChunks']:3d}  mip2M={sub.get('mip2Misses', 0):2d}  tintM={sub.get('tintMisses', 0):3d}"
            )
        print(
            f"  Forest pan z12: p50={pan['p50Ms']}ms  p95={pan['p95Ms']}ms  max={pan['maxMs']}ms  "
            f">16.6ms={pan['gt16ms']}/{pan['steps']}  settle={pan['postSettleWallMs']}ms  tintM={pan['tintMisses']}"
        )
        print(
            f"  Zoom z4->z64:   p50={zoom['p50Ms']}ms  p95={zoom['p95Ms']}ms  max={zoom['maxMs']}ms  "
            f">16.6ms={zoom['gt16ms']}/{zoom['steps']}  settle={zoom['postSettleWallMs']}ms"
        )
        print(
            f"  Peak memory:    totalVRAM={mem['totalMB']}MB (atlas={mem['atlasMB']}MB, chunk={mem['chunkMB']}MB)  "
            f"jsHeap={mem['jsHeapMB']}MB"
        )
        print(
            f"  Session dl:     total={net['total']}MB (atlas={net['atlas_total']}MB: hd={net['atlas_hd']}MB[{net['hd_pages']}p], "
            f"lod={net['atlas_lod']}MB[{net['lod_pages']}p], regions={net['regions']}MB[{net['region_files']}f])"
        )
        if pdata.get("console_errors"):
            print(f"  Console errors: {len(pdata['console_errors'])} ({pdata['console_errors'][0]})")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="factorio-explorer",
        description=(
            "Generate a fast static web explorer (Factory Map, Flow Builder, Tech Tree, Factoriopedia) "
            "from any Factorio 2.1+ save."
        ),
    )
    p.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    def add_extract_args(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("save", type=str, help="Path to Factorio save .zip archive (or bare save name inside saves/)")
        sp.add_argument(
            "--factorio-dir",
            type=Path,
            default=None,
            help="Path to Factorio 2.1+ installation (auto-detected if omitted)",
        )
        sp.add_argument(
            "--mods-dir",
            type=Path,
            default=None,
            help="Path to Factorio mods directory (auto-detected if omitted)",
        )
        sp.add_argument(
            "--cache-dir",
            type=Path,
            default=None,
            help="Root directory for cached per-save extraction/atlas stores (default: OS user cache dir)",
        )
        sp.add_argument(
            "--data-dir",
            type=Path,
            default=None,
            help="Explicit store directory override (bypasses per-save slug under cache dir)",
        )
        sp.add_argument(
            "--mod-compat",
            choices=list(MOD_COMPAT_CHOICES),
            default="auto",
            help=(
                "Mod resolution policy for older/drifted saves: "
                "'auto' upgrades to 2.1, closes deps, substitutes known successors, and skips pure-QoL mods "
                "while failing on missing content mods; 'strict' requires exact mod versions (+ required builtin deps); "
                "'best-effort' migrates even when content mods are missing/broken (default: auto)"
            ),
        )
        sp.add_argument(
            "--disable-mod",
            action="append",
            default=[],
            metavar="NAME",
            help="Explicitly disable a mod during extraction (repeatable)",
        )
        sp.add_argument(
            "--enable-mod",
            action="append",
            default=[],
            metavar="NAME",
            help="Explicitly enable an installed compatible mod during extraction (repeatable)",
        )
        sp.add_argument(
            "--replace-mod",
            action="append",
            default=[],
            metavar="OLD=NEW",
            help="Substitute a save mod with an installed compatible replacement (repeatable)",
        )
        sp.add_argument("--force", default="player", help="Force name to inspect (default: player)")
        sp.add_argument("--area", choices=["entities", "all"], default="entities", help="World export bounds mode")
        sp.add_argument("--pad-chunks", type=int, default=2, help="Chunk padding around factory entities")
        sp.add_argument("--no-trees", action="store_true", help="Exclude trees from world export")
        sp.add_argument("--no-icons", action="store_true", help="Skip dumping icon sprites")
        sp.add_argument("--force-extract", action="store_true", help="Force re-extraction even when save is unchanged")
        sp.add_argument("--force-protos", action="store_true", help="Re-dump data.raw, locale, and icons even if cached")
        sp.add_argument("--reuse-raw", action="store_true", help="Rebuild SQLite from existing raw/ without running Factorio")
        sp.add_argument("--reuse-raw-dir", type=Path, default=None, help="Seed prototype cache from an existing raw/ directory")
        sp.add_argument("--plain", action="store_true", help="Disable live TUI and print plain timestamped status lines")
        sp.add_argument("--no-console", action="store_true", help="Hide the rolling command output panel in live TUI")
        sp.add_argument(
            "--progress-json",
            action="store_true",
            help="Emit structured v1 NDJSON progress and summary events on stdout",
        )

    sp_build = sub.add_parser("build", help="Extract (cached) and build the static explorer site")
    add_extract_args(sp_build)
    sp_build.add_argument("-o", "--output-dir", type=Path, required=True, help="Target static site output directory")
    sp_build.add_argument("--no-cache", action="store_true", help="Use an ephemeral temporary cache directory deleted after build")
    sp_build.add_argument("--base-url", default="/", help="Base URL subpath prefix for hosting (default: /)")
    sp_build.add_argument("--only", choices=list(SURFACES), default=None, help="Build only a single surface")
    sp_build.add_argument("--skip-map", action="store_true", help="Skip Factory Map surface (/)")
    sp_build.add_argument("--skip-recipes", action="store_true", help="Skip Flow Builder surface (/recipes/)")
    sp_build.add_argument("--skip-tech", action="store_true", help="Skip Tech Tree surface (/tech/)")
    sp_build.add_argument("--skip-pedia", action="store_true", help="Skip Factoriopedia surface (/pedia/)")
    sp_build.add_argument("--force-bake", action="store_true", help="Force rebaking 64px map sprite atlases")
    sp_build.add_argument("--force-icons", action="store_true", help="Force reconverting central WebP icons")
    sp_build.add_argument("--serve", action="store_true", help="Start a local HTTP preview server after building")
    sp_build.add_argument("--host", default="127.0.0.1", help="Host address when --serve is enabled (default: 127.0.0.1)")
    sp_build.add_argument("--port", type=int, default=8080, help="Port when --serve is enabled (default: 8080)")
    sp_build.add_argument("--open", action="store_true", help="Open browser automatically when --serve is enabled")
    sp_build.set_defaults(func=_cmd_build)

    sp_serve = sub.add_parser("serve", help="Serve a built static site locally (supports --base-url)")
    sp_serve.add_argument("directory", type=Path, help="Built static site directory to serve")
    sp_serve.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    sp_serve.add_argument("--port", type=int, default=8080, help="Bind port (default: 8080; 0 for ephemeral)")
    sp_serve.add_argument("--base-url", default="/", help="Subpath mount prefix (default: /)")
    sp_serve.add_argument("--open", action="store_true", help="Open the preview URL in the default browser")
    sp_serve.set_defaults(func=_cmd_serve)

    sp_ext = sub.add_parser("extract", help="Run unified single-pass headless extraction into the cache store")
    add_extract_args(sp_ext)
    sp_ext.set_defaults(func=_cmd_extract)

    sp_info = sub.add_parser("info", help="Inspect an extracted store directory or game_data.sqlite")
    sp_info.add_argument("target", type=Path, help="Path to extracted store directory or game_data.sqlite")
    sp_info.add_argument(
        "--techs",
        nargs="?",
        const="",
        default=None,
        metavar="FILTER",
        help="List technologies and research status (optional substring filter)",
    )
    sp_info.set_defaults(func=_cmd_info)

    sp_loc = sub.add_parser("locate", help="Print auto-detected Factorio 2.1+, mods, saves, and cache paths")
    sp_loc.add_argument("--factorio-dir", type=Path, default=None, help="Explicit Factorio install directory to check")
    sp_loc.add_argument("--mods-dir", type=Path, default=None, help="Explicit mods directory to check")
    sp_loc.add_argument("--cache-dir", type=Path, default=None, help="Explicit cache directory override")
    sp_loc.add_argument("--json", action="store_true", help="Output detected paths as JSON")
    sp_loc.set_defaults(func=_cmd_locate)

    # Developer / visual-parity maintenance commands
    sp_ref = sub.add_parser("refshots", help="Render multi-zoom reference PNGs directly via Factorio")
    sp_ref.add_argument("save", type=str, help="Path to Factorio save .zip archive")
    sp_ref.add_argument("--factorio-dir", type=Path, default=None, help="Path to Factorio installation (auto-detected if omitted)")
    sp_ref.add_argument("--mods-dir", type=Path, default=None, help="Path to Factorio mods directory (auto-detected if omitted)")
    sp_ref.add_argument("--output-dir", type=Path, required=True, help="Output directory for reference PNGs")
    sp_ref.add_argument("--patch", action="append", default=[], help="Patch spec 'name:x,y' (default: spawn:0,0)")
    sp_ref.add_argument("--ppts", type=str, default="64,32,16,8,4", help="Comma-separated pixels-per-tile zoom levels")
    sp_ref.add_argument("--width", type=int, default=1024, help="Screenshot width in px")
    sp_ref.add_argument("--height", type=int, default=768, help="Screenshot height in px")
    sp_ref.add_argument("--surface", type=int, default=1, help="Surface index")
    sp_ref.add_argument("--no-alt", action="store_true", help="Disable Alt-mode overlays")
    sp_ref.add_argument("--timeout", type=int, default=240, help="Timeout in seconds")
    sp_ref.add_argument("--mod-compat", choices=list(MOD_COMPAT_CHOICES), default="auto", help="Mod resolution policy (default: auto)")
    sp_ref.add_argument("--disable-mod", action="append", default=[], metavar="NAME", help="Disable a mod (repeatable)")
    sp_ref.add_argument("--enable-mod", action="append", default=[], metavar="NAME", help="Enable a mod (repeatable)")
    sp_ref.add_argument("--replace-mod", action="append", default=[], metavar="OLD=NEW", help="Substitute a mod (repeatable)")
    sp_ref.set_defaults(func=_cmd_refshots)

    sp_bench = sub.add_parser("benchmark", help="Capture web renders and score pixel parity against refshots")
    sp_bench.add_argument("--public-dir", type=Path, required=True, help="Built static site directory")
    sp_bench.add_argument("--refshots-dir", type=Path, required=True, help="Directory with refshots.json & reference PNGs")
    sp_bench.add_argument("--web-dir", type=Path, default=None, help="Output directory for captured web PNGs")
    sp_bench.add_argument("--out-metrics", type=Path, default=None, help="Write JSON metrics report to this path")
    sp_bench.add_argument("--baseline", type=Path, default=None, help="Compare MAE deltas against prior metrics JSON")
    sp_bench.add_argument("--sbs-dir", type=Path, default=None, help="Optional output directory for side-by-side PNGs")
    sp_bench.add_argument("--layer-mode", choices=["matched", "default"], default="matched", help="Web layer preset")
    sp_bench.add_argument("--skip-capture", action="store_true", help="Reuse existing captured web PNGs")
    sp_bench.set_defaults(func=_cmd_benchmark)

    sp_perf = sub.add_parser("perf-benchmark", help="Run headless-Chrome performance, jank, bandwidth & VRAM benchmarks")
    sp_perf.add_argument("--public-dir", type=Path, required=True, help="Built static site directory")
    sp_perf.add_argument("--out-metrics", type=Path, default=None, help="Write JSON perf report to this path")
    sp_perf.add_argument("--profile", action="append", choices=["dpr1", "dpr2"], default=[], help="Profile(s) to run (default: both)")
    sp_perf.set_defaults(func=_cmd_perf_benchmark)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
