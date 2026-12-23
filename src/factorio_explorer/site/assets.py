"""Shared content-hashing, ES module import rewriting, and HTML template helpers."""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path


def sha256_prefix(data: bytes, length: int = 10) -> str:
    return hashlib.sha256(data).hexdigest()[:length]


def copy_hashed_asset(src: Path, dst_dir: Path, stem_override: str | None = None) -> str:
    """Copy `src` into `dst_dir` with a 10-char SHA-256 content hash and return its filename."""
    data = src.read_bytes()
    h = sha256_prefix(data, length=10)
    if stem_override is not None:
        name = f"{stem_override}.{h}{src.suffix}"
    elif src.name.endswith(".min.js"):
        base = src.name[: -len(".min.js")]
        name = f"{base}.{h}.min.js"
    else:
        name = f"{src.stem}.{h}{src.suffix}"
    dst_dir.mkdir(parents=True, exist_ok=True)
    (dst_dir / name).write_bytes(data)
    return name


def hash_es_modules(
    src_dir: Path,
    filenames: list[str],
    dst_dir: Path,
    *,
    import_rewrites: dict[str, str] | None = None,
) -> dict[str, str]:
    """Content-hash CSS/JS files in topological dependency order, rewriting ES imports before hashing.

    Local `./dep.js` imports are rewritten to `./dep.<hash>.js`, and any keys in
    `import_rewrites` (e.g. `"../shared/shell.js"` -> `"/assets/immutable/shell.<hash>.js"`)
    are substituted before hashing so downstream updates cascade cleanly.
    """
    dst_dir.mkdir(parents=True, exist_ok=True)
    hashed: dict[str, str] = {}
    ext_rewrites = import_rewrites or {}

    for fname in filenames:
        src = src_dir / fname
        if not src.is_file():
            raise FileNotFoundError(f"Missing web source file: {src}")
        if fname.endswith(".js"):
            text = src.read_text(encoding="utf-8")
            for old_spec, new_spec in ext_rewrites.items():
                text = text.replace(f'"{old_spec}"', f'"{new_spec}"')
                text = text.replace(f"'{old_spec}'", f"'{new_spec}'")
            for dep, dep_hashed in hashed.items():
                if dep.endswith(".js"):
                    text = text.replace(f'"./{dep}"', f'"./{dep_hashed}"')
                    text = text.replace(f"'./{dep}'", f"'./{dep_hashed}'")
            data = text.encode("utf-8")
            h = sha256_prefix(data, length=10)
            out_name = f"{src.stem}.{h}{src.suffix}"
            (dst_dir / out_name).write_bytes(data)
            hashed[fname] = out_name
        else:
            hashed[fname] = copy_hashed_asset(src, dst_dir)

    return hashed


def render_html_template(template_path: Path, replacements: dict[str, str]) -> str:
    """Substitute all `__PLACEHOLDER__` tokens in an HTML template, asserting none are missing."""
    html = template_path.read_text(encoding="utf-8")
    for token, value in replacements.items():
        if token not in html:
            raise RuntimeError(f"Expected placeholder {token!r} in {template_path}")
        html = html.replace(token, value)
    return html


def atomic_replace_dir(src_tmp: Path, dest: Path) -> None:
    """Atomically replace `dest` directory with `src_tmp`."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest)
    src_tmp.rename(dest)
