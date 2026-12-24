# Factorio Explorer

Generate a fast, self-contained static web application from **Factorio 1.1, 2.0, and 2.1+** save files — modded or vanilla — featuring four tightly integrated surfaces:

- **Factory Map (`/`)** — High-DPI Canvas 2D world viewer with 64 px/tile baked entity sprites, Alt-mode overlays, inserter pickup/drop arrows, train routes, power & circuit networks, and instant entity/recipe/station search.
- **Flow Builder (`/recipes/`)** — Interactive supply-first (`Input → Target`) and demand-first (`For Target ← Imports`) production planner solved in-browser with vendored HiGHS WASM, stage comparison, and example split-bus blueprint visualization.
- **Tech Tree (`/tech/`)** — Interactive DAG explorer with live research queue, prerequisite chain isolation, science-pack breakdown, and cross-links to Flow Builder and Factoriopedia.
- **Factoriopedia (`/pedia/`)** — Complete browsable prototype encyclopedia for items, fluids, machines, resources, recipes, modules, and beacons with save-aware unlock status.

Works completely offline once built and hosts cleanly on **any static host** (GitHub Pages, Cloudflare Pages, Netlify, Firebase Hosting, S3, Nginx, or `factorio-explorer serve`).

---

## Requirements

- **Factorio 2.1+** full client installation (the headless Linux server archive does not include graphics sprites needed for map/icon baking). Older Factorio 1.1 and 2.0 saves are automatically migrated via Factorio 2.1 under `--mod-compat auto`.
- Works on **Linux**, **macOS**, and **Windows**. Automatically detects standalone/portable installs, Steam libraries (including `libraryfolders.vdf`), and OS user-data `mods/` + `saves/` directories.
- On headless Linux servers without a display, install `xvfb` (`xvfb-run`) so Factorio can dump composited icon sprites.
- *Optional:* If `node` (Node.js) is on `PATH`, Tech Tree layouts are precomputed at build time; otherwise the browser computes them automatically in a Web Worker with zero runtime dependencies.

---

## Installation

### Option 1: Standalone Release Archive (Linux & Windows, no Python required)

Download the archive for your OS (`linux-x86_64.tar.gz` or `windows-x86_64.zip`) from the GitHub Releases page, extract it, and run the binary inside:

```bash
# Linux
./factorio-explorer/factorio-explorer build MySave.zip -o ./site

# Windows (PowerShell)
.\factorio-explorer\factorio-explorer.exe build MySave.zip -o .\site
```

### Option 2: Run with `uv` / `uvx` or Python 3.12+ (macOS, Linux, Windows)

```bash
# Run directly without cloning (requires uv)
uvx --from git+https://github.com/Noddy76/factorio-explorer factorio-explorer locate
uvx --from git+https://github.com/Noddy76/factorio-explorer factorio-explorer build MySave.zip -o ./site --serve

# Or from a source checkout
uv sync
uv run factorio-explorer locate
uv run factorio-explorer build MySave.zip -o ./site --serve
```

---

## Quickstart

```bash
# 1. Verify auto-detected Factorio 2.1 install, mods/, saves/, and cache paths
factorio-explorer locate

# 2. Build all 4 surfaces from a save file (bare names are resolved inside your saves/ dir)
factorio-explorer build MyFactory.zip -o ./public

# 3. Preview locally in your browser
factorio-explorer serve ./public --open
```

### Subpath Hosting (`--base-url`)

To host under a subpath such as GitHub Pages (`https://user.github.io/my-factory/`):

```bash
factorio-explorer build MyFactory.zip -o ./dist --base-url /my-factory/
factorio-explorer serve ./dist --base-url /my-factory/ --open
```

---

## CLI Reference

| Command | Description |
| --- | --- |
| `factorio-explorer build <save> -o <dir>` | Extract (cached when save is unchanged) and build the static site into `<dir>`. |
| `factorio-explorer serve <dir>` | Serve a built site locally (`--host`, `--port`, `--base-url`, `--open`). |
| `factorio-explorer extract <save>` | Run isolated headless extraction & build `game_data.sqlite` in the cache store. |
| `factorio-explorer info <target>` | Inspect save metadata, mod counts, and optional `--techs [filter]` from a store or SQLite DB. |
| `factorio-explorer locate` | Print auto-detected Factorio binary, `data/`, `mods/`, `saves/`, and cache directories. |

### Useful `build` Flags

- `--factorio-dir <path>` / `FACTORIO_DIR` — Override auto-detected Factorio installation path.
- `--mods-dir <path>` / `FACTORIO_MODS_DIR` — Override auto-detected mods directory.
- `--cache-dir <path>` — Override the OS cache directory (`$XDG_CACHE_HOME/factorio-explorer`, `~/Library/Caches/factorio-explorer`, or `%LOCALAPPDATA%\factorio-explorer\Cache`).
- `--no-cache` — Build using a temporary cache directory deleted upon completion.
- `--base-url <path>` — Mount path prefix for subpath hosting (default: `/`).
- `--only <map|recipes|tech|pedia>` or `--skip-map` / `--skip-recipes` / `--skip-tech` / `--skip-pedia` — Build a subset of surfaces.
- `--mod-compat <auto|strict|best-effort>` — Mod compatibility policy for older/drifted saves (default: `auto`, which upgrades to compatible 2.1 versions, closes transitive dependencies, substitutes known successors, and safely skips pure-QoL mods while failing on missing content mods; use `best-effort` to migrate even when content mods are absent, or `strict` for exact versions + required builtin deps).
- `--disable-mod <name>`, `--enable-mod <name>`, `--replace-mod <old>=<new>` — Explicit repeatable mod overrides during extraction.
- `--force-extract`, `--force-protos`, `--force-bake`, `--force-icons` — Bypass specific cache layers.
- `--plain` — Plain timestamped output instead of the live Rich TUI.
- `--progress-json` — Emit structured NDJSON (protocol v1) progress and summary events on `stdout` for wrapper scripts and CI pipelines.
- `--serve` — Start a local preview server immediately after building.

---

## Static Hosting Tips

Generated assets are split into two cache tiers:

- `<base-url>/assets/immutable/**` — Content-hashed CSS, JS, WebP atlases, icons, and prototype JSON (`Cache-Control: public, max-age=31536000, immutable`).
- `<base-url>/assets/data/**` and `index.html` pages — Per-save state & entry HTML (`Cache-Control: no-cache`).

### GitHub Pages
Build with `--base-url /<repo-name>/` and deploy the output directory with `actions/deploy-pages`.

### Cloudflare Pages / Netlify / Firebase Hosting
Build with the default `--base-url /` and point your static host at the output directory, setting immutable caching on `/assets/immutable/*` and `no-cache` on `/assets/data/*` and HTML entrypoints.

---

## License

Licensed under the **Apache License 2.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE) for third-party browser library attributions (`highs`, `@dagrejs/dagre`).
