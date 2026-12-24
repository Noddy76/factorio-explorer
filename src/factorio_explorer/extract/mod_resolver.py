"""Dependency-aware Factorio mod indexing, compatibility resolution, and crash-blame detection."""

from __future__ import annotations

import hashlib
import json
import re
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .save_header import ModSpec, ResolvedMod, SaveHeader

MOD_COMPAT_CHOICES: tuple[str, ...] = ("auto", "strict", "best-effort")

# Known Factorio 2.0 -> 2.1 direct mod successors applied in auto/best-effort when installed.
BUILTIN_MOD_SUBSTITUTIONS: dict[str, str] = {
    "se-stack-inserters": "sei-stack-inserters-2",
}

# Pure UI / script / calculator / hotkey QoL mods that do not define placed factory entities,
# production recipes, items, fluids, or technologies required to represent the saved factory.
KNOWN_QOL_MODS: frozenset[str] = frozenset(
    {
        "AutoDeconstruct",
        "Bottleneck",
        "BottleneckLite",
        "CursorEnhancements",
        "FNEI",
        "MaxRateCalculator",
        "Milestones",
        "ModuleInserterSimplified",
        "PickerDollies",
        "QuickItemSearch",
        "RateCalculator",
        "RecipeBook",
        "SimplerStart",
        "Squeak Through",
        "Squeak-Through-2",
        "StatsGui",
        "TaskList",
        "Todo-List",
        "VehicleSnap",
        "YARM",
        "belt-visualizer",
        "better-victory-screen",
        "blueprint-request",
        "calculator-ui",
        "change-map-settings",
        "even-distribution",
        "even-pickier-dollies",
        "extended-descriptions",
        "factorio-map",
        "factory-search",
        "factoryplanner",
        "far-reach",
        "helmod",
        "pipe-visualizer",
        "power-grid-comb",
        "resourceMarker",
        "show-max-underground-distance",
        "space-exploration-scripts",
        "tapeline",
    }
)

_DEP_LINE_RE = re.compile(
    r"^\s*(!|\(\?\)|\?|~|\+)?\s*([A-Za-z0-9_ -]+?)(?:\s*(>=|<=|==|>|<|=)\s*([0-9]+(?:\.[0-9]+)*))?\s*$"
)
_DATA_STAGE_FILES = frozenset({"data.lua", "data-updates.lua", "data-final-fixes.lua"})
_PROTECTED_CORE_MODS = frozenset({"base", "space-age", "quality", "elevated-rails", "recycler"})


class ModResolutionError(FileNotFoundError):
    """Raised when save mods cannot be resolved under the active compatibility policy."""


@dataclass(frozen=True)
class DepSpec:
    kind: str  # "req" | "opt" | "incompat"
    name: str
    op: str | None
    version: tuple[int, int, int] | None
    raw: str


@dataclass(frozen=True)
class InstalledMod:
    name: str
    version: tuple[int, int, int]
    version_str: str
    factorio_version: str
    source: str  # "builtin" | "zip" | "dir"
    path: Path
    info: dict[str, Any]
    title: str


@dataclass(frozen=True)
class ModOptions:
    """User-configurable mod resolution and compatibility overrides."""

    compat: str = "auto"
    disable_mods: tuple[str, ...] = ()
    enable_mods: tuple[str, ...] = ()
    replace_mods: tuple[tuple[str, str], ...] = ()

    def __post_init__(self) -> None:
        if self.compat not in MOD_COMPAT_CHOICES:
            raise ValueError(f"Unsupported mod compat policy {self.compat!r}; expected one of {MOD_COMPAT_CHOICES}")

    @classmethod
    def from_cli(
        cls,
        *,
        compat: str = "auto",
        disable_mods: list[str] | tuple[str, ...] | None = None,
        enable_mods: list[str] | tuple[str, ...] | None = None,
        replace_mods: list[str] | tuple[str, ...] | None = None,
    ) -> ModOptions:
        dis = tuple(dict.fromkeys(m.strip() for m in (disable_mods or ()) if m and m.strip()))
        ena = tuple(dict.fromkeys(m.strip() for m in (enable_mods or ()) if m and m.strip()))
        rep_map: dict[str, str] = {}
        for spec in replace_mods or ():
            raw = spec.strip()
            if not raw:
                continue
            if "=" not in raw:
                raise ValueError(f"Invalid --replace-mod value {spec!r}; expected OLD=NEW")
            old_name, new_name = (part.strip() for part in raw.split("=", 1))
            if not old_name or not new_name:
                raise ValueError(f"Invalid --replace-mod value {spec!r}; expected OLD=NEW")
            rep_map[old_name] = new_name
        return cls(
            compat=compat,
            disable_mods=dis,
            enable_mods=ena,
            replace_mods=tuple(sorted(rep_map.items())),
        )

    @property
    def replace_map(self) -> dict[str, str]:
        return dict(self.replace_mods)

    @property
    def options_hash(self) -> str:
        payload = {
            "compat": self.compat,
            "disable": sorted(self.disable_mods),
            "enable": sorted(self.enable_mods),
            "replace": sorted(self.replace_mods),
        }
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:12]


@dataclass
class ModCatalog:
    installed_version: str
    installed_major_minor: str
    builtins: dict[str, InstalledMod]
    compatible: dict[str, list[InstalledMod]]
    incompatible: dict[str, list[InstalledMod]]
    title_to_name: dict[str, str]


@dataclass
class ModResolutionPlan:
    resolved_mods: list[ResolvedMod]
    requested_mods: list[ModSpec]
    source_map_version: str
    target_factorio_version: str
    compat: str
    upgraded: list[dict[str, str]] = field(default_factory=list)
    added_deps: list[dict[str, str]] = field(default_factory=list)
    substituted: list[dict[str, str]] = field(default_factory=list)
    skipped_qol: list[dict[str, str]] = field(default_factory=list)
    dropped_missing: list[dict[str, str]] = field(default_factory=list)
    auto_disabled: list[dict[str, str]] = field(default_factory=list)
    disabled_by_user: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def active_mod_names(self) -> set[str]:
        return {rm.spec.name for rm in self.resolved_mods}

    @property
    def mods_fingerprint(self) -> str:
        return json.dumps(
            [[rm.spec.name, rm.spec.version_str] for rm in sorted(self.resolved_mods, key=lambda x: x.spec.name)],
            separators=(",", ":"),
        )

    @property
    def mods_hash(self) -> str:
        return hashlib.sha256(self.mods_fingerprint.encode("utf-8")).hexdigest()[:12]

    @property
    def has_notable_changes(self) -> bool:
        return bool(
            self.substituted
            or self.skipped_qol
            or self.dropped_missing
            or self.auto_disabled
            or self.disabled_by_user
            or self.warnings
        )

    @property
    def severity(self) -> str:
        if self.dropped_missing or self.warnings:
            return "warn"
        if any(not entry.get("is_qol") for entry in self.auto_disabled):
            return "warn"
        if self.has_notable_changes:
            return "info"
        return "clean"

    def to_migration_report(self) -> dict[str, Any]:
        return {
            "source_version": self.source_map_version,
            "target_version": self.target_factorio_version,
            "compat": self.compat,
            "has_notable_changes": self.has_notable_changes,
            "severity": self.severity,
            "upgraded": list(self.upgraded),
            "added_deps": list(self.added_deps),
            "substituted": list(self.substituted),
            "skipped_qol": list(self.skipped_qol),
            "dropped_missing": list(self.dropped_missing),
            "auto_disabled": list(self.auto_disabled),
            "disabled_by_user": list(self.disabled_by_user),
            "warnings": list(self.warnings),
        }

    def format_cli_summary(self) -> str | None:
        parts: list[str] = []
        if self.upgraded:
            parts.append(f"{len(self.upgraded)} upgraded")
        if self.added_deps:
            parts.append(f"+{len(self.added_deps)} deps ({', '.join(d['name'] for d in self.added_deps[:4])})")
        if self.substituted:
            subs = ", ".join(f"{s['from']}->{s['to']}" for s in self.substituted)
            parts.append(f"substituted: {subs}")
        if self.skipped_qol:
            parts.append(f"{len(self.skipped_qol)} QoL skipped")
        if self.auto_disabled:
            parts.append(f"auto-disabled: {', '.join(d['name'] for d in self.auto_disabled)}")
        if self.dropped_missing:
            parts.append(f"dropped missing: {', '.join(d['name'] for d in self.dropped_missing)}")
        if self.disabled_by_user:
            parts.append(f"disabled: {', '.join(self.disabled_by_user)}")
        if self.warnings:
            parts.append(f"{len(self.warnings)} warning(s)")
        if not parts:
            return None
        ver_note = (
            f"v{self.source_map_version} -> v{self.target_factorio_version}"
            if self.source_map_version != self.target_factorio_version
            else f"v{self.target_factorio_version}"
        )
        return f"Migration ({ver_note}, compat={self.compat}): " + "; ".join(parts)


def parse_version(version_str: str | None) -> tuple[int, int, int]:
    """Parse a Factorio version string like '2.1.28' or '0.7' into a 3-int tuple."""
    nums = [int(tok) for tok in re.findall(r"\d+", version_str or "0")]
    while len(nums) < 3:
        nums.append(0)
    return (nums[0], nums[1], nums[2])


def format_version(version: tuple[int, int, int]) -> str:
    return f"{version[0]}.{version[1]}.{version[2]}"


def version_satisfies(
    version: tuple[int, int, int],
    op: str | None,
    required: tuple[int, int, int] | None,
) -> bool:
    if not op or required is None:
        return True
    if op == ">=":
        return version >= required
    if op == ">":
        return version > required
    if op == "<=":
        return version <= required
    if op == "<":
        return version < required
    if op in ("=", "=="):
        return version == required
    return True


def parse_dependencies(info: dict[str, Any]) -> list[DepSpec]:
    """Parse Factorio `info.json` `dependencies` entries into structured `DepSpec` items."""
    out: list[DepSpec] = []
    for raw in info.get("dependencies") or ():
        if not isinstance(raw, str):
            continue
        m = _DEP_LINE_RE.match(raw)
        if not m:
            continue
        prefix, name, op, vstr = m.groups()
        clean_name = name.strip()
        if not clean_name:
            continue
        if prefix == "!":
            kind = "incompat"
        elif prefix in ("?", "(?)"):
            kind = "opt"
        else:
            kind = "req"
        out.append(
            DepSpec(
                kind=kind,
                name=clean_name,
                op=op,
                version=parse_version(vstr) if vstr else None,
                raw=raw.strip(),
            )
        )
    return out


def archive_is_script_only_qol(path: Path | None) -> bool:
    """Return True if an installed mod archive/dir defines zero data-stage prototype files."""
    if path is None or not path.exists():
        return False
    try:
        if path.is_dir():
            return not any((path / fname).is_file() for fname in _DATA_STAGE_FILES)
        if path.suffix == ".zip" and path.is_file():
            with zipfile.ZipFile(path, "r") as zf:
                for member in zf.namelist():
                    parts = member.split("/", 1)
                    if len(parts) == 2 and parts[1] in _DATA_STAGE_FILES:
                        return False
                return True
    except (OSError, zipfile.BadZipFile):
        return False
    return False


def is_non_content_qol_mod(name: str, archive_path: Path | None = None) -> bool:
    """Return True when `name` is known to be pure UI/script QoL or has no data-stage files."""
    if name in _PROTECTED_CORE_MODS:
        return False
    if name in KNOWN_QOL_MODS:
        return True
    return archive_is_script_only_qol(archive_path)


_ZIP_NAME_VER_RE = re.compile(r"^(.+)_(\d+(?:\.\d+)*)$")


def _read_mod_info(path: Path, *, fallback_fv: str | None = None) -> dict[str, Any] | None:
    try:
        if path.is_dir():
            inf = path / "info.json"
            if inf.is_file():
                return json.loads(inf.read_text(encoding="utf-8"))
        elif path.suffix == ".zip" and path.is_file():
            with zipfile.ZipFile(path, "r") as zf:
                infos = [n for n in zf.namelist() if n.endswith("/info.json") and n.count("/") == 1]
                if infos:
                    return json.loads(zf.read(infos[0]).decode("utf-8"))
            if fallback_fv is not None:
                m = _ZIP_NAME_VER_RE.match(path.stem)
                if m:
                    return {
                        "name": m.group(1),
                        "version": m.group(2),
                        "factorio_version": fallback_fv,
                        "dependencies": [],
                    }
    except (OSError, zipfile.BadZipFile, UnicodeDecodeError, json.JSONDecodeError):
        return None
    return None


def scan_installed_mods(
    factorio_dir: Path | str,
    mods_dir: Path | str | None = None,
) -> ModCatalog:
    """Index all builtin mods under `factorio_dir/data` and external mods under `mods_dir`."""
    fdir = Path(factorio_dir)
    data_dir = fdir / "data"
    mdir = Path(mods_dir) if mods_dir is not None else (fdir / "mods")

    builtins: dict[str, InstalledMod] = {}
    title_to_name: dict[str, str] = {}
    installed_version = "2.1.0"

    if data_dir.is_dir():
        for child in sorted(data_dir.iterdir()):
            if not child.is_dir():
                continue
            info = _read_mod_info(child)
            if not isinstance(info, dict):
                continue
            name = str(info.get("name") or "")
            if not name or name == "core":
                continue
            vstr = str(info.get("version") or "2.1.0")
            ver = parse_version(vstr)
            if name == "base":
                installed_version = vstr
            fv = str(info.get("factorio_version") or f"{ver[0]}.{ver[1]}")
            title = str(info.get("title") or name)
            builtins[name] = InstalledMod(
                name=name,
                version=ver,
                version_str=format_version(ver),
                factorio_version=fv,
                source="builtin",
                path=child,
                info=info,
                title=title,
            )
            title_to_name[title] = name

    base_ver_tuple = parse_version(installed_version)
    installed_major_minor = f"{base_ver_tuple[0]}.{base_ver_tuple[1]}"

    compatible: dict[str, list[InstalledMod]] = {}
    incompatible: dict[str, list[InstalledMod]] = {}

    if mdir.is_dir():
        for child in sorted(mdir.iterdir()):
            if child.suffix != ".zip" and not child.is_dir():
                continue
            info = _read_mod_info(child, fallback_fv=installed_major_minor)
            if not isinstance(info, dict):
                continue
            name = str(info.get("name") or "")
            vstr_raw = str(info.get("version") or "")
            if not name or not vstr_raw:
                continue
            ver = parse_version(vstr_raw)
            fv = str(info.get("factorio_version") or installed_major_minor)
            title = str(info.get("title") or name)
            entry = InstalledMod(
                name=name,
                version=ver,
                version_str=format_version(ver),
                factorio_version=fv,
                source="zip" if child.is_file() else "dir",
                path=child,
                info=info,
                title=title,
            )
            if fv == installed_major_minor:
                compatible.setdefault(name, []).append(entry)
                title_to_name[title] = name
            else:
                incompatible.setdefault(name, []).append(entry)
                title_to_name.setdefault(title, name)

    for bucket in (compatible, incompatible):
        for name in bucket:
            # Prefer zip over dir on exact same version, sort ascending by numeric version tuple
            bucket[name].sort(key=lambda m: (m.version, 1 if m.source == "zip" else 0))

    return ModCatalog(
        installed_version=installed_version,
        installed_major_minor=installed_major_minor,
        builtins=builtins,
        compatible=compatible,
        incompatible=incompatible,
        title_to_name=title_to_name,
    )


def detect_blamed_mod(
    err_text: str,
    active_mod_names: set[str],
    title_to_name: dict[str, str] | None = None,
) -> str | None:
    """Identify the mod blamed in a Factorio prototype or runtime error message."""
    if not err_text:
        return None
    titles = title_to_name or {}

    # 1. Runtime script event blame: `Error while running event <mod>::...`
    m = re.search(r"Error while running event\s+([A-Za-z0-9_ -]+?)::", err_text)
    if m:
        cand = m.group(1).strip()
        if cand in active_mod_names:
            return cand

    # 2. Factorio non-recoverable mod error: `The mod <Title> (<ver>) caused a non-recoverable error.`
    m = re.search(r"The mod\s+(.+?)\s+\([^)]+\)\s+caused a non-recoverable error", err_text)
    if m:
        title = m.group(1).strip()
        if title in titles and titles[title] in active_mod_names:
            return titles[title]
        if title in active_mod_names:
            return title

    # 3. Data-stage prototype blame: `Modifications: Base mod › Krastorio 2 › Tin`
    m = re.search(r"Modifications:\s*(.+)", err_text)
    if m:
        chain = [part.strip() for part in m.group(1).strip().split("›") if part.strip()]
        for part in reversed(chain):
            if part in titles and titles[part] in active_mod_names:
                return titles[part]
            if part in active_mod_names:
                return part

    # 4. Direct Lua mod path blame inside error/traceback lines only (ignore Checksum / Script startup logs)
    err_lines = err_text.splitlines()
    err_start = 0
    for idx, line in enumerate(err_lines):
        if "Error " in line or "stack traceback:" in line:
            err_start = idx
            break
    for line in err_lines[err_start:]:
        if "Checksum for script" in line or "Script @__" in line:
            continue
        for m in re.finditer(r"__([A-Za-z0-9_ -]+?)__/", line):
            cand = m.group(1).strip()
            if cand in active_mod_names and cand != "factorio-explorer-exporter":
                return cand

    return None


def _pick_candidate(
    cands: list[InstalledMod],
    requested: tuple[int, int, int] | None,
    *,
    prefer_latest: bool,
) -> InstalledMod:
    if not prefer_latest and requested is not None:
        exact = [c for c in cands if c.version == requested]
        if exact:
            return exact[-1]
    return cands[-1]


def _format_missing_detail(name: str, ver_str: str, catalog: ModCatalog) -> str:
    incomp = catalog.incompatible.get(name)
    if incomp:
        fvs = sorted({c.factorio_version for c in incomp})
        latest = incomp[-1].version_str
        return f"{name}=={ver_str} (only Factorio {'/'.join(fvs)} v{latest} installed; needs {catalog.installed_major_minor})"
    return f"{name}=={ver_str}"


def resolve_mod_plan(
    header: SaveHeader,
    factorio_dir: Path | str,
    mods_dir: Path | str | None = None,
    *,
    options: ModOptions | None = None,
    extra_disabled: set[str] | None = None,
    catalog: ModCatalog | None = None,
) -> ModResolutionPlan:
    """Resolve save mods against `factorio_dir/data` and `mods_dir` under `options.compat`."""
    opts = options or ModOptions(compat="auto")
    cat = catalog or scan_installed_mods(factorio_dir, mods_dir=mods_dir)
    mdir = Path(mods_dir) if mods_dir is not None else (Path(factorio_dir) / "mods")

    user_disabled = set(opts.disable_mods)
    excluded = user_disabled | set(extra_disabled or ())
    replace_map = opts.replace_map

    installed_ver_tuple = parse_version(cat.installed_version)
    save_ver_tuple = header.map_version[:3]
    # When migrating from an older Factorio build, prefer latest compatible 2.1 mod versions
    # to avoid early-2.1 API breaks (e.g. Krastorio2 2.1.2 on Factorio 2.1.28).
    prefer_latest = opts.compat != "strict" and save_ver_tuple < installed_ver_tuple

    chosen: dict[str, InstalledMod] = {}
    requested_by_name: dict[str, ModSpec] = {}
    upgraded: list[dict[str, str]] = []
    added_deps: list[dict[str, str]] = []
    substituted: list[dict[str, str]] = []
    skipped_qol: list[dict[str, str]] = []
    dropped_missing: list[dict[str, str]] = []
    disabled_by_user: list[str] = []
    blocking_missing: list[str] = []
    conflicts: list[str] = []

    def _select_mod(name: str, req_spec: ModSpec | None, *, exact_only: bool) -> InstalledMod | None:
        if name in cat.builtins:
            return cat.builtins[name]
        cands = cat.compatible.get(name, [])
        if not cands:
            return None
        if exact_only and req_spec is not None:
            exact = [c for c in cands if c.version == req_spec.version]
            return exact[-1] if exact else None
        return _pick_candidate(cands, req_spec.version if req_spec else None, prefer_latest=prefer_latest)

    # Pass 1: resolve every requested mod in header.mods
    for mod in header.mods:
        if mod.name in excluded:
            if mod.name in user_disabled:
                disabled_by_user.append(mod.name)
            continue

        # Explicit CLI substitution (`--replace-mod old=new`)
        if mod.name in replace_map:
            target = replace_map[mod.name]
            if target in excluded:
                continue
            pick = _select_mod(target, None, exact_only=False)
            if pick is None:
                blocking_missing.append(
                    f"{target} (replacement for {mod.name}=={mod.version_str} not installed for Factorio {cat.installed_major_minor})"
                )
                continue
            chosen[target] = pick
            requested_by_name[target] = mod
            substituted.append(
                {
                    "from": mod.name,
                    "from_version": mod.version_str,
                    "to": target,
                    "to_version": pick.version_str,
                    "source": "cli",
                }
            )
            continue

        if opts.compat == "strict":
            pick = _select_mod(mod.name, mod, exact_only=True)
            if pick is None:
                blocking_missing.append(_format_missing_detail(mod.name, mod.version_str, cat))
                continue
            chosen[mod.name] = pick
            requested_by_name[mod.name] = mod
            continue

        # auto / best-effort
        pick = _select_mod(mod.name, mod, exact_only=False)
        if pick is not None:
            chosen[mod.name] = pick
            requested_by_name[mod.name] = mod
            if pick.source != "builtin" and pick.version != mod.version:
                upgraded.append({"name": mod.name, "from": mod.version_str, "to": pick.version_str})
            continue

        # Built-in 2.0 -> 2.1 successor map (only when successor is installed & not disabled)
        builtin_sub = BUILTIN_MOD_SUBSTITUTIONS.get(mod.name)
        if builtin_sub and builtin_sub not in excluded:
            sub_pick = _select_mod(builtin_sub, None, exact_only=False)
            if sub_pick is not None:
                chosen[builtin_sub] = sub_pick
                requested_by_name[builtin_sub] = mod
                substituted.append(
                    {
                        "from": mod.name,
                        "from_version": mod.version_str,
                        "to": builtin_sub,
                        "to_version": sub_pick.version_str,
                        "source": "builtin",
                    }
                )
                continue

        # Missing for target Factorio version: classify QoL vs content
        incomp_list = cat.incompatible.get(mod.name)
        incomp_path = incomp_list[-1].path if incomp_list else None
        if is_non_content_qol_mod(mod.name, incomp_path):
            reason = (
                f"no Factorio {cat.installed_major_minor} version installed (QoL)"
                if incomp_list
                else "not installed (QoL)"
            )
            skipped_qol.append({"name": mod.name, "version": mod.version_str, "reason": reason})
            continue

        if opts.compat == "best-effort":
            reason = (
                f"no Factorio {cat.installed_major_minor} version installed"
                if incomp_list
                else "not installed"
            )
            dropped_missing.append({"name": mod.name, "version": mod.version_str, "reason": reason})
        else:
            blocking_missing.append(_format_missing_detail(mod.name, mod.version_str, cat))

    # Pass 2: explicit `--enable-mod` additions
    for em in opts.enable_mods:
        if em in excluded or em in chosen:
            continue
        pick = _select_mod(em, None, exact_only=False)
        if pick is None:
            blocking_missing.append(
                f"{em} (requested via --enable-mod, not installed for Factorio {cat.installed_major_minor})"
            )
            continue
        chosen[em] = pick
        added_deps.append({"name": em, "version": pick.version_str, "required_by": "--enable-mod"})

    # Pass 3: fixed-point transitive dependency closure & version constraint satisfaction
    for _ in range(12):
        changed = False
        for mname in list(chosen.keys()):
            if mname not in chosen:
                continue
            mod_entry = chosen[mname]
            for dep in parse_dependencies(mod_entry.info):
                if dep.name == "core":
                    continue
                if dep.kind == "req":
                    if dep.name in excluded:
                        if opts.compat == "best-effort" or is_non_content_qol_mod(mname, mod_entry.path):
                            del chosen[mname]
                            bucket = skipped_qol if is_non_content_qol_mod(mname, mod_entry.path) else dropped_missing
                            bucket.append(
                                {
                                    "name": mname,
                                    "version": mod_entry.version_str,
                                    "reason": f"requires disabled mod {dep.name}",
                                }
                            )
                            changed = True
                            break
                        blocking_missing.append(f"{mname} requires disabled dependency {dep.name}")
                        break

                    if dep.name not in chosen:
                        # Always allow auto-enabling required builtin dependencies (e.g. `recycler` in 2.1)
                        if dep.name in cat.builtins and version_satisfies(
                            cat.builtins[dep.name].version, dep.op, dep.version
                        ):
                            b = cat.builtins[dep.name]
                            chosen[dep.name] = b
                            added_deps.append({"name": dep.name, "version": b.version_str, "required_by": mname})
                            changed = True
                            continue

                        if opts.compat == "strict":
                            blocking_missing.append(f"{dep.raw} (required by {mname})")
                            continue

                        cands = [
                            c
                            for c in cat.compatible.get(dep.name, [])
                            if version_satisfies(c.version, dep.op, dep.version)
                        ]
                        if cands:
                            pick = cands[-1]
                            chosen[dep.name] = pick
                            added_deps.append({"name": dep.name, "version": pick.version_str, "required_by": mname})
                            changed = True
                            continue

                        # Unsatisfied external required dependency
                        if is_non_content_qol_mod(mname, mod_entry.path):
                            del chosen[mname]
                            skipped_qol.append(
                                {
                                    "name": mname,
                                    "version": mod_entry.version_str,
                                    "reason": f"missing required dependency {dep.raw}",
                                }
                            )
                            changed = True
                            break
                        if opts.compat == "best-effort":
                            del chosen[mname]
                            dropped_missing.append(
                                {
                                    "name": mname,
                                    "version": mod_entry.version_str,
                                    "reason": f"missing required dependency {dep.raw}",
                                }
                            )
                            changed = True
                            break
                        blocking_missing.append(f"{dep.raw} (required by {mname})")
                        break

                    # Dependency is active; verify version bound
                    if not version_satisfies(chosen[dep.name].version, dep.op, dep.version):
                        if opts.compat != "strict":
                            cands = [
                                c
                                for c in cat.compatible.get(dep.name, [])
                                if version_satisfies(c.version, dep.op, dep.version)
                            ]
                            if cands:
                                old_v = chosen[dep.name].version_str
                                pick = cands[-1]
                                chosen[dep.name] = pick
                                # Update or record upgrade
                                existing_up = next((u for u in upgraded if u["name"] == dep.name), None)
                                if existing_up is not None:
                                    existing_up["to"] = pick.version_str
                                else:
                                    req_orig = requested_by_name.get(dep.name)
                                    upgraded.append(
                                        {
                                            "name": dep.name,
                                            "from": req_orig.version_str if req_orig else old_v,
                                            "to": pick.version_str,
                                        }
                                    )
                                changed = True
                                continue
                        if opts.compat == "best-effort":
                            del chosen[mname]
                            dropped_missing.append(
                                {
                                    "name": mname,
                                    "version": mod_entry.version_str,
                                    "reason": f"unsatisfied dependency {dep.raw} (active: {chosen[dep.name].version_str})",
                                }
                            )
                            changed = True
                            break
                        blocking_missing.append(
                            f"{dep.raw} (required by {mname}, active: {chosen[dep.name].version_str})"
                        )
                        break

                elif dep.kind == "incompat" and dep.name in chosen:
                    if version_satisfies(chosen[dep.name].version, dep.op, dep.version):
                        # If one side is pure QoL, quietly skip the QoL side in auto/best-effort
                        if opts.compat != "strict" and is_non_content_qol_mod(dep.name, chosen[dep.name].path):
                            bad = chosen.pop(dep.name)
                            skipped_qol.append(
                                {
                                    "name": dep.name,
                                    "version": bad.version_str,
                                    "reason": f"incompatible with {mname}",
                                }
                            )
                            changed = True
                            break
                        if opts.compat != "strict" and is_non_content_qol_mod(mname, mod_entry.path):
                            del chosen[mname]
                            skipped_qol.append(
                                {
                                    "name": mname,
                                    "version": mod_entry.version_str,
                                    "reason": f"incompatible with {dep.name}",
                                }
                            )
                            changed = True
                            break
                        conflicts.append(f"{mname} is incompatible with {dep.name}")
        if not changed:
            break

    if blocking_missing or conflicts:
        lines: list[str] = []
        if blocking_missing:
            dedup_missing = list(dict.fromkeys(blocking_missing))
            lines.append(
                f"Missing or incompatible mod(s) in {mdir} required by {header.save_path.name} "
                f"(Factorio {cat.installed_version}, --mod-compat {opts.compat}): "
                + ", ".join(dedup_missing)
            )
        if conflicts:
            lines.append("Mod conflicts: " + "; ".join(dict.fromkeys(conflicts)))
        if opts.compat == "strict":
            lines.append("Hint: retry with --mod-compat auto (default) or --mod-compat best-effort.")
        elif opts.compat == "auto":
            lines.append(
                "Hint: install Factorio "
                f"{cat.installed_major_minor} versions of the missing content mod(s), "
                "pass --replace-mod OLD=NEW / --disable-mod NAME, "
                "or pass --mod-compat best-effort to migrate without them."
            )
        raise ModResolutionError("\n".join(lines))

    # Build final ResolvedMod list carrying ACTUAL loaded versions + optional requested_version
    resolved_mods: list[ResolvedMod] = []
    # Preserve header order first, then any newly added dependencies sorted by name
    seen_order: set[str] = set()
    ordered_names: list[str] = []
    for m in header.mods:
        eff_name = replace_map.get(m.name) or (
            BUILTIN_MOD_SUBSTITUTIONS.get(m.name) if m.name not in chosen else m.name
        ) or m.name
        if eff_name in chosen and eff_name not in seen_order:
            seen_order.add(eff_name)
            ordered_names.append(eff_name)
    for mname in sorted(chosen.keys()):
        if mname not in seen_order:
            seen_order.add(mname)
            ordered_names.append(mname)

    for mname in ordered_names:
        ent = chosen[mname]
        req = requested_by_name.get(mname)
        spec = ModSpec(
            name=mname,
            version=ent.version,
            crc=req.crc if (req and req.name == mname and req.version == ent.version) else 0,
        )
        req_ver = req.version if (req and req.name == mname and req.version != ent.version) else None
        resolved_mods.append(
            ResolvedMod(
                spec=spec,
                source=ent.source,
                path=ent.path,
                requested_version=req_ver,
            )
        )

    return ModResolutionPlan(
        resolved_mods=resolved_mods,
        requested_mods=list(header.mods),
        source_map_version=header.map_version_str,
        target_factorio_version=cat.installed_version,
        compat=opts.compat,
        upgraded=upgraded,
        added_deps=added_deps,
        substituted=substituted,
        skipped_qol=skipped_qol,
        dropped_missing=dropped_missing,
        disabled_by_user=disabled_by_user,
    )
