"""Tests for packaging/extract_release_notes.py and CHANGELOG.md release-note extraction."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = REPO_ROOT / "packaging" / "extract_release_notes.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("extract_release_notes", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_parse_repo_changelog_covers_all_released_tags() -> None:
    mod = _load_module()
    changelog = REPO_ROOT / "CHANGELOG.md"
    assert changelog.is_file()
    sections = mod.parse_changelog_sections(changelog.read_text(encoding="utf-8"))

    for tag in ("v0.1.0", "v0.2.0", "v0.3.0"):
        assert tag in sections, f"Missing {tag} in CHANGELOG.md"
        assert len(sections[tag]) > 80

    notes_v3 = mod.extract_release_notes(
        "v0.3.0",
        changelog_path=changelog,
        repo_dir=REPO_ROOT,
        repo_slug="Noddy76/factorio-explorer",
    )
    assert "Storage Slot, Capacity, Fluid, Logistics & Train Consist Inspector" in notes_v3
    assert "SpatialStore.ensureDetail()" in notes_v3
    assert "**Full Changelog**: https://github.com/Noddy76/factorio-explorer/compare/v0.2.0...v0.3.0" in notes_v3

    notes_v1 = mod.extract_release_notes(
        "v0.1.0",
        changelog_path=changelog,
        repo_dir=REPO_ROOT,
        repo_slug="Noddy76/factorio-explorer",
    )
    assert "Initial open-source release" in notes_v1
    assert "**Full Changelog**: https://github.com/Noddy76/factorio-explorer/commits/v0.1.0" in notes_v1


def test_changelog_previous_tag_fallback_without_git_tags(tmp_path: Path) -> None:
    """Shallow CI clones without git tags still compute compare links from CHANGELOG.md headings."""
    mod = _load_module()
    changelog = REPO_ROOT / "CHANGELOG.md"
    notes_v3 = mod.extract_release_notes(
        "v0.3.0",
        changelog_path=changelog,
        repo_dir=tmp_path,
        repo_slug="Noddy76/factorio-explorer",
    )
    assert "**Full Changelog**: https://github.com/Noddy76/factorio-explorer/compare/v0.2.0...v0.3.0" in notes_v3
    notes_v1 = mod.extract_release_notes(
        "v0.1.0",
        changelog_path=changelog,
        repo_dir=tmp_path,
        repo_slug="Noddy76/factorio-explorer",
    )
    assert "**Full Changelog**: https://github.com/Noddy76/factorio-explorer/commits/v0.1.0" in notes_v1


def test_parse_changelog_heading_variants() -> None:
    mod = _load_module()
    sample = """# Changelog

## [v1.2.0] - 2026-05-01
### Added
- Bracketed v-tag

## [1.1.0] - 2026-04-01
- Bracketed bare version

## v1.0.0
- Unbracketed v-tag
"""
    sections = mod.parse_changelog_sections(sample)
    assert "Bracketed v-tag" in sections["v1.2.0"]
    assert "Bracketed bare version" in sections["v1.1.0"]
    assert "Unbracketed v-tag" in sections["v1.0.0"]


def test_git_log_fallback_and_cli_output(tmp_path: Path) -> None:
    def _git(*args: str) -> None:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"git {args} failed: {proc.stderr}"

    _git("init", "-q")
    _git("config", "user.email", "test@example.com")
    _git("config", "user.name", "Test User")

    (tmp_path / "a.txt").write_text("1\n", encoding="utf-8")
    _git("add", "a.txt")
    _git("commit", "-q", "-m", "Initial commit")
    _git("tag", "v0.1.0")

    (tmp_path / "a.txt").write_text("2\n", encoding="utf-8")
    _git("add", "a.txt")
    _git("commit", "-q", "-m", "Add shiny storage inspector")

    (tmp_path / "a.txt").write_text("3\n", encoding="utf-8")
    _git("add", "a.txt")
    _git("commit", "-q", "-m", "Bump version to v0.2.0")
    _git("tag", "v0.2.0")

    out_file = tmp_path / "notes.md"
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPT_PATH),
            "--tag",
            "v0.2.0",
            "--changelog",
            str(tmp_path / "CHANGELOG.md"),
            "--repo-dir",
            str(tmp_path),
            "--repo",
            "owner/demo",
            "--output",
            str(out_file),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    rendered = out_file.read_text(encoding="utf-8")
    assert "## What's Changed" in rendered
    assert "Add shiny storage inspector" in rendered
    assert "Bump version to v0.2.0" not in rendered
    assert "**Full Changelog**: https://github.com/owner/demo/compare/v0.1.0...v0.2.0" in rendered
