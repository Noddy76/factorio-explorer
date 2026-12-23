"""Module entrypoint enabling `python -m factorio_explorer` and PyInstaller bundling."""

from __future__ import annotations

import sys

from factorio_explorer.cli import main

if __name__ == "__main__":
    sys.exit(main())
