"""Factorio 2.0/2.1 binary save header parser and mod-settings.dat serializer."""

from __future__ import annotations

import hashlib
import json
import struct
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class ModSpec:
    name: str
    version: tuple[int, int, int]
    crc: int

    @property
    def version_str(self) -> str:
        return f"{self.version[0]}.{self.version[1]}.{self.version[2]}"


@dataclass(frozen=True)
class SaveHeader:
    save_path: Path
    source_member: str
    map_version: tuple[int, int, int, int]
    loaded_from: tuple[int, int, int, int]
    raw_version_prefix: bytes
    campaign: str
    scenario: str
    base_mod: str
    mods: list[ModSpec]
    startup_settings: dict[str, Any]
    raw_startup_settings: bytes

    @property
    def map_version_str(self) -> str:
        return f"{self.map_version[0]}.{self.map_version[1]}.{self.map_version[2]}"

    @property
    def mods_fingerprint(self) -> str:
        return json.dumps(
            [[m.name, m.version_str] for m in sorted(self.mods, key=lambda x: x.name)],
            separators=(",", ":"),
        )

    @property
    def mods_hash(self) -> str:
        return hashlib.sha256(self.mods_fingerprint.encode("utf-8")).hexdigest()[:12]


@dataclass(frozen=True)
class ResolvedMod:
    spec: ModSpec
    source: str  # "builtin" | "zip" | "dir"
    path: Path


class _BinaryReader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def read_bytes(self, n: int) -> bytes:
        end = self.pos + n
        if end > len(self.data):
            raise EOFError(f"Unexpected EOF reading {n} bytes at offset {self.pos}")
        chunk = self.data[self.pos : end]
        self.pos = end
        return chunk

    def u8(self) -> int:
        val = self.data[self.pos]
        self.pos += 1
        return val

    def u16(self) -> int:
        return struct.unpack("<H", self.read_bytes(2))[0]

    def u32(self) -> int:
        return struct.unpack("<I", self.read_bytes(4))[0]

    def i64(self) -> int:
        return struct.unpack("<q", self.read_bytes(8))[0]

    def u64(self) -> int:
        return struct.unpack("<Q", self.read_bytes(8))[0]

    def f64(self) -> float:
        return struct.unpack("<d", self.read_bytes(8))[0]

    def opt_u16(self) -> int:
        b = self.u8()
        return self.u16() if b == 255 else b

    def opt_u32(self) -> int:
        b = self.u8()
        return self.u32() if b == 255 else b

    def string(self) -> str:
        length = self.opt_u32()
        return self.read_bytes(length).decode("utf-8")

    def pt_string(self) -> str:
        is_empty = self.u8()
        if is_empty:
            return ""
        length = self.opt_u32()
        return self.read_bytes(length).decode("utf-8")

    def property_tree(self) -> Any:
        pt_type = self.u8()
        _any_flag = self.u8()
        if pt_type == 0:  # none
            return None
        if pt_type == 1:  # bool
            return bool(self.u8())
        if pt_type == 2:  # double
            return self.f64()
        if pt_type == 3:  # string
            return self.pt_string()
        if pt_type == 4:  # list
            count = self.u32()
            result = []
            for _ in range(count):
                _key = self.pt_string()
                result.append(self.property_tree())
            return result
        if pt_type == 5:  # dictionary
            count = self.u32()
            result_dict: dict[str, Any] = {}
            for _ in range(count):
                key = self.pt_string()
                result_dict[key] = self.property_tree()
            return result_dict
        if pt_type == 6:  # signed int64
            return self.i64()
        if pt_type == 7:  # unsigned int64
            return self.u64()
        raise ValueError(f"Unknown Factorio PropertyTree type {pt_type} at offset {self.pos - 2}")


def _encode_opt_u32(val: int) -> bytes:
    if val < 255:
        return bytes([val])
    return b"\xff" + struct.pack("<I", val)


def _encode_pt_string(text: str) -> bytes:
    if not text:
        return b"\x01"
    raw = text.encode("utf-8")
    return b"\x00" + _encode_opt_u32(len(raw)) + raw


def parse_save_header(save_path: Path | str) -> SaveHeader:
    """Parse active mods and startup mod settings from a Factorio save archive (`level.dat0`)."""
    path = Path(save_path)
    with zipfile.ZipFile(path, "r") as zf:
        dat0_candidates = [n for n in zf.namelist() if n.endswith("/level.dat0")]
        if not dat0_candidates:
            raise ValueError(f"No level.dat0 found inside save archive: {path}")
        member = dat0_candidates[0]
        raw_compressed = zf.read(member)

    import zlib

    data = zlib.decompress(raw_compressed)
    r = _BinaryReader(data)
    map_version = (r.u16(), r.u16(), r.u16(), r.u16())
    _quality_flag = r.u8()
    raw_version_prefix = data[: r.pos]

    campaign = r.string()
    scenario = r.string()
    base_mod = r.string()

    _difficulty = r.u8()
    _finished = r.u8()
    _player_won = r.u8()
    _next_level = r.string()
    _can_continue = r.u8()
    _finished_but_continuing = r.u8()
    _saving_replay = r.u8()
    _allow_non_admin_debug = r.u8()
    loaded_from_3 = (r.opt_u16(), r.opt_u16(), r.opt_u16())
    loaded_from_build = r.u16()
    loaded_from = (*loaded_from_3, loaded_from_build)
    _allowed_commands = r.u8()

    if map_version[:2] >= (2, 0):
        _extra_2x = r.read_bytes(6)

    mod_count = r.opt_u32()
    mods: list[ModSpec] = []
    for _ in range(mod_count):
        m_name = r.string()
        m_ver = (r.opt_u16(), r.opt_u16(), r.opt_u16())
        m_crc = r.u32() if map_version >= (0, 15, 0, 91) else 0
        mods.append(ModSpec(name=m_name, version=m_ver, crc=m_crc))

    if not mods:
        mods.append(
            ModSpec(
                name=base_mod or "base",
                version=map_version[:3],
                crc=0,
            )
        )

    startup_settings: dict[str, Any] = {}
    raw_startup_settings = b"\x05\x00\x00\x00\x00\x00"
    if map_version[:2] >= (2, 0):
        _startup_crc = r.u32()
        pt_start = r.pos
        parsed_startup = r.property_tree()
        pt_end = r.pos
        raw_startup_settings = data[pt_start:pt_end]
        if isinstance(parsed_startup, dict):
            for k, v in parsed_startup.items():
                if isinstance(v, dict) and "value" in v:
                    startup_settings[k] = v["value"]
                else:
                    startup_settings[k] = v

    return SaveHeader(
        save_path=path,
        source_member=member,
        map_version=map_version,
        loaded_from=loaded_from,
        raw_version_prefix=raw_version_prefix,
        campaign=campaign,
        scenario=scenario,
        base_mod=base_mod,
        mods=mods,
        startup_settings=startup_settings,
        raw_startup_settings=raw_startup_settings,
    )


def write_mod_settings_dat(header: SaveHeader, output_path: Path | str) -> None:
    """Serialize a Factorio 2.0/2.1 mod-settings.dat reproducing the save's exact startup settings."""
    empty_dict = b"\x05\x00\x00\x00\x00\x00"
    payload = bytearray()
    payload.extend(header.raw_version_prefix)
    payload.extend(b"\x05\x00")
    payload.extend(struct.pack("<I", 3))
    payload.extend(_encode_pt_string("startup"))
    payload.extend(header.raw_startup_settings)
    payload.extend(_encode_pt_string("runtime-global"))
    payload.extend(empty_dict)
    payload.extend(_encode_pt_string("runtime-per-user"))
    payload.extend(empty_dict)
    Path(output_path).write_bytes(bytes(payload))


def resolve_mods(
    header: SaveHeader,
    factorio_dir: Path | str,
    mods_dir: Path | str | None = None,
) -> list[ResolvedMod]:
    """Resolve every mod required by `header` against `factorio_dir/data` and `mods_dir`."""
    fdir = Path(factorio_dir)
    data_dir = fdir / "data"
    mdir = Path(mods_dir) if mods_dir is not None else (fdir / "mods")

    resolved: list[ResolvedMod] = []
    missing: list[str] = []

    for mod in header.mods:
        builtin_info = data_dir / mod.name / "info.json"
        if builtin_info.is_file():
            info = json.loads(builtin_info.read_text(encoding="utf-8"))
            if info.get("name") == mod.name:
                resolved.append(
                    ResolvedMod(spec=mod, source="builtin", path=data_dir / mod.name)
                )
                continue

        zip_path = mdir / f"{mod.name}_{mod.version_str}.zip"
        if zip_path.is_file():
            resolved.append(
                ResolvedMod(spec=mod, source="zip", path=zip_path)
            )
            continue

        matched_dir: ResolvedMod | None = None
        for candidate in (mdir / f"{mod.name}_{mod.version_str}", mdir / mod.name):
            info_path = candidate / "info.json"
            if info_path.is_file():
                info = json.loads(info_path.read_text(encoding="utf-8"))
                if info.get("name") == mod.name and info.get("version") == mod.version_str:
                    matched_dir = ResolvedMod(spec=mod, source="dir", path=candidate)
                    break
        if matched_dir is not None:
            resolved.append(matched_dir)
            continue

        missing.append(f"{mod.name}=={mod.version_str}")

    if missing:
        raise FileNotFoundError(
            f"Missing exact mod version(s) in {mdir} required by {header.save_path.name}: "
            + ", ".join(missing)
        )

    return resolved


def resolve_mod_sources(
    active_mods: dict[str, str],
    factorio_dir: Path | str,
    mods_dir: Path | str | None = None,
) -> dict[str, Path]:
    """Map every mod name (including `core`) to its local directory or `.zip` archive."""
    fdir = Path(factorio_dir)
    data_dir = fdir / "data"
    mdir = Path(mods_dir) if mods_dir is not None else (fdir / "mods")
    sources: dict[str, Path] = {}

    if (data_dir / "core").is_dir():
        sources["core"] = data_dir / "core"

    for name, version in active_mods.items():
        if (data_dir / name).is_dir():
            sources[name] = data_dir / name
            continue
        zip_path = mdir / f"{name}_{version}.zip"
        if zip_path.is_file():
            sources[name] = zip_path
            continue
        for candidate in (mdir / f"{name}_{version}", mdir / name):
            if candidate.is_dir():
                sources[name] = candidate
                break
        else:
            matches = sorted(mdir.glob(f"{name}_*.zip")) if mdir.is_dir() else []
            if matches:
                sources[name] = matches[-1]

    return sources
