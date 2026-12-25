"""Extract release notes for a given git tag from CHANGELOG.md, with git-log fallback.

Used by `.github/workflows/release.yml` when publishing tagged GitHub Releases and by
`.github/workflows/sync-release-notes.yml` to keep existing GitHub Release bodies in sync
with `CHANGELOG.md`.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

_HEADING_RE = re.compile(r"^##\s+\[?(v?\d+\.\d+\.\d+(?:[-+][^\s\]]+)?)\]?(?:\s|$)")
_BUMP_ONLY_RE = re.compile(r"^(?:bump version|release)\s+(?:to\s+)?v?\d+\.\d+\.\d+\b", re.IGNORECASE)


def _normalize_tag(tag: str) -> str:
    t = tag.strip()
    return t if t.startswith("v") else f"v{t}"


def parse_changelog_sections(changelog_text: str) -> dict[str, str]:
    """Parse `## [vX.Y.Z] ...` sections from a Keep a Changelog file into `{normalized_tag: body}`."""
    sections: dict[str, list[str]] = {}
    current_tag: str | None = None
    for line in changelog_text.splitlines():
        m = _HEADING_RE.match(line)
        if m:
            current_tag = _normalize_tag(m.group(1))
            sections[current_tag] = []
            continue
        if current_tag is not None:
            sections[current_tag].append(line)

    out: dict[str, str] = {}
    for tag, lines in sections.items():
        body = "\n".join(lines).strip()
        if body:
            out[tag] = body
    return out


def _git(args: list[str], cwd: Path) -> str | None:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        return None
    return proc.stdout


def _semver_key(tag: str) -> tuple[int, int, int, str]:
    m = re.match(r"^v?(\d+)\.(\d+)\.(\d+)(.*)$", tag.strip())
    if not m:
        return (0, 0, 0, tag)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), m.group(4))


def find_previous_tag(
    tag: str,
    repo_dir: Path,
    *,
    changelog_tags: list[str] | None = None,
) -> str | None:
    """Return the version-sorted tag immediately preceding `tag` from git tags or CHANGELOG.md."""
    raw = _git(["tag", "--sort=v:refname"], cwd=repo_dir)
    tags = [t.strip() for t in (raw or "").splitlines() if t.strip()]
    if tags:
        if tag in tags:
            idx = tags.index(tag)
            return tags[idx - 1] if idx > 0 else None
        return tags[-1]
    if changelog_tags:
        ordered = sorted(set(changelog_tags), key=_semver_key)
        if tag in ordered:
            idx = ordered.index(tag)
            return ordered[idx - 1] if idx > 0 else None
        earlier = [t for t in ordered if _semver_key(t) < _semver_key(tag)]
        return earlier[-1] if earlier else None
    return None


def build_git_log_fallback(tag: str, prev_tag: str | None, repo_dir: Path) -> str:
    """Build markdown bullet notes from git commit subjects between `prev_tag` and `tag`."""
    target_ref = tag if _git(["rev-parse", "--verify", "--quiet", f"refs/tags/{tag}"], cwd=repo_dir) else "HEAD"
    rev_range = f"{prev_tag}..{target_ref}" if prev_tag else target_ref
    raw = _git(["log", "--no-merges", "--format=%h%x09%s", rev_range], cwd=repo_dir)
    if not raw:
        return ""
    rows: list[tuple[str, str]] = []
    for line in raw.splitlines():
        if "\t" not in line:
            continue
        sha, subj = line.split("\t", 1)
        rows.append((sha.strip(), subj.strip()))
    non_bump = [(sha, subj) for sha, subj in rows if not _BUMP_ONLY_RE.match(subj)]
    selected = non_bump if non_bump else rows
    if not selected:
        return ""
    bullets = "\n".join(f"- {subj} (`{sha}`)" for sha, subj in selected)
    return f"## What's Changed\n\n{bullets}"


def extract_release_notes(
    tag: str,
    *,
    changelog_path: Path | None = None,
    repo_dir: Path | None = None,
    repo_slug: str | None = None,
) -> str:
    """Extract release notes for `tag` from `CHANGELOG.md`, falling back to `git log`."""
    norm_tag = _normalize_tag(tag)
    root = (repo_dir or Path.cwd()).resolve()
    cl_path = changelog_path if changelog_path is not None else (root / "CHANGELOG.md")

    body = ""
    sections: dict[str, str] = {}
    if cl_path.is_file():
        sections = parse_changelog_sections(cl_path.read_text(encoding="utf-8"))
        body = sections.get(norm_tag, "")

    prev_tag = find_previous_tag(norm_tag, root, changelog_tags=list(sections.keys()))
    if not body:
        body = build_git_log_fallback(norm_tag, prev_tag, root)

    if not body:
        body = f"Release {norm_tag}"

    if repo_slug and "**Full Changelog**:" not in body:
        if prev_tag:
            link = f"https://github.com/{repo_slug}/compare/{prev_tag}...{norm_tag}"
        else:
            link = f"https://github.com/{repo_slug}/commits/{norm_tag}"
        body = f"{body}\n\n**Full Changelog**: {link}"

    return body.strip() + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Extract GitHub Release notes from CHANGELOG.md with git-log fallback.")
    parser.add_argument("--tag", required=True, help="Release tag (e.g. v0.3.0)")
    parser.add_argument("--changelog", default="CHANGELOG.md", help="Path to CHANGELOG.md")
    parser.add_argument("--repo-dir", default=".", help="Git repository root")
    parser.add_argument("--repo", default="", help="GitHub owner/repo slug for Full Changelog compare link")
    parser.add_argument("--output", default="", help="Optional output file path (prints to stdout if omitted)")
    args = parser.parse_args(argv)

    notes = extract_release_notes(
        args.tag,
        changelog_path=Path(args.changelog),
        repo_dir=Path(args.repo_dir),
        repo_slug=args.repo or None,
    )
    if args.output:
        Path(args.output).write_text(notes, encoding="utf-8")
    else:
        sys.stdout.write(notes)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
