# Changelog

All notable changes to **Factorio Explorer** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [v0.3.0] - 2026-12-24

### Added
- **Storage Slot, Capacity, Fluid, Logistics & Train Consist Inspector (Factory Map)**:
  - Detailed item storage inspection for chests, buildings, vehicles, hubs, and train wagons: total item counts, usable/blocked slot breakdown, computed max item capacity from item `stack_size`, native `<progress>` capacity & red-bar blocked-zone indicators, aggregated item total chips, and a 10-column Factorio slot-by-slot visual grid (occupied stacks, faded filtered slots, empty slots, red X-blocked slots, stranded-behind-bar warnings, quality pips, spoilage/freshness and health bars).
  - Auto-collapsing `<details>` disclosure with scrollable slot grid for large containers (> 60 slots) while keeping totals, capacity bars, and complete untruncated slot-filter summaries visible inline.
  - Compact inline building slot rows for machine modules, input, output, fuel, and burnt-result slots with uniform 32×32px slot cells and per-slot module capacity calculation.
  - Enhanced fluid storage inspection showing empty tanks, fluid wagons, and building fluid boxes with port roles (`Input`, `Output`, `In/Out`), filter badges, temperatures, exact fill bars, and connected Factorio 2.1 pipeline segment totals/capacity.
  - Full logistic and special-container configuration display: `request_from_buffers`, `trash_not_requested`, circuit-controlled request badges, clean trash-point labeling, min–max ranges, Space Age `import_from`, ghost bar/filter configs, plus infinity, linked, and clickable proxy container targets.
  - Clickable train carriage consist switcher (`Train #ID`) to inspect and jump between locomotives, cargo wagons, fluid wagons, and artillery wagons.
- **Broad Factorio 1.1 / 2.0 / 2.1 Save Compatibility & Migration UI**:
  - Automatic mod compatibility resolver (`--mod-compat auto|strict|best-effort`) with version upgrades, transitive dependency closure, known successor substitution, safe QoL mod skipping, and explicit `--disable-mod`, `--enable-mod`, and `--replace-mod` CLI overrides.
  - Migration report surfaced in CLI build output, `info` summaries, and a web shell migration badge/popover when notable changes occurred.
  - Space Age support for plants routed into the tree layer, pumpable fluids in Flow Builder and Factoriopedia, and legacy 1.1 rail hit-priority support.

### Changed
- Bumped `EXPORTER_SCHEMA_VERSION` to `"8"` to export exact per-slot stacks (`sl`), empty primary/building inventories and fluid boxes, ghost bar/filter configs, and container metadata (`rfb`, `inf`, `lid`, `prx`, `fl.prod`).
- Content-hashed Factory Map `prototypes.<atlas_hash>.<proto_hash>.json` for safe immutable caching when prototype metadata changes.

### Fixed
- Fixed `SpatialStore.ensureDetail()` in the Factory Map frontend where an active background region worker prevented `d_<rx>_<ry>.json` detail chunks from loading when clicking entities.

## [v0.2.0] - 2026-12-24

### Added
- **SE + K2 Flow Builder Solver Improvements**:
  - Exported recipe subgroups, expanded Space Exploration / Krastorio 2 raw resource priorities, and chemical fuels.
  - Excluded barreling, delivery-cannon, salvage/recycling, landfill disposal, and K2/SE transmutation recipes by default unless explicitly targeted.
  - Net material flow traversal (`netIngKeys`/`netProdKeys`) in Input-first BFS and reagent classification so catalytic wear and self-priming loops (e.g. Holmium, Iridium, Naquium, Coal Liquefaction) solve cleanly.
  - Support for multi-output core fragment chains, HiGHS objective scaling, zero-yield guards, and dynamic tech-tree science-pack milestones.
- **Map Surface Delta-V Ordering & Grouping**:
  - Exported Space Exploration delta-V from Nauvis and Space Age space-connection distances in `export_world.lua`.
  - Grouped and sorted map surfaces into Planets & Zones (ordered by delta-V / distance / natural name), Spaceships & Platforms, and Vaults while hiding internal surfaces (`starmap-*`, `aai-signals`).

### Fixed
- Imported live schema version constants in the PyInstaller binary smoke test so frozen-binary checks stay in sync across schema bumps.

## [v0.1.0] - 2026-12-23

### Added
- Initial open-source release of **Factorio Explorer** (Apache-2.0): standalone cross-platform static site generator for Factorio 2.1+ saves with four integrated surfaces (**Factory Map**, **Flow Builder**, **Tech Tree**, and **Factoriopedia**).
- Cross-platform Factorio installation, Steam library, mods, and save auto-detection (`locate`, `extract`, `build`, `serve`, `info`).
- Subpath hosting (`--base-url`), Rich Live TUI, structured `--progress-json` NDJSON protocol, standalone Linux/Windows PyInstaller `--onedir` archives, and Python wheel/sdist packages with `SHA256SUMS.txt`.
