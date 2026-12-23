"""Shared static site assembly, central WebP icon pipeline, and navigation definitions."""

from .assets import atomic_replace_dir, copy_hashed_asset, hash_es_modules, render_html_template, sha256_prefix
from .icons import IconRegistry, png_rel_to_webp_rel, publish_shared_icons
from .nav import NAV_ITEMS, ROUTE_MAP, ROUTE_PEDIA, ROUTE_RECIPES, ROUTE_TECH, SURFACES, build_routes_config, build_site_nav

__all__ = [
    "IconRegistry",
    "NAV_ITEMS",
    "ROUTE_MAP",
    "ROUTE_PEDIA",
    "ROUTE_RECIPES",
    "ROUTE_TECH",
    "SURFACES",
    "atomic_replace_dir",
    "build_routes_config",
    "build_site_nav",
    "copy_hashed_asset",
    "hash_es_modules",
    "png_rel_to_webp_rel",
    "publish_shared_icons",
    "render_html_template",
    "sha256_prefix",
]
