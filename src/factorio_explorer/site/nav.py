"""Single canonical route table, URL normalization, and site navigation definitions for Factorio Explorer."""

from __future__ import annotations

from html import escape
from typing import Any

ROUTE_MAP = "/"
ROUTE_RECIPES = "/recipes/"
ROUTE_TECH = "/tech/"
ROUTE_PEDIA = "/pedia/"

SURFACES: tuple[str, ...] = ("map", "recipes", "tech", "pedia")

_NAV_SPEC: tuple[tuple[str, str, str], ...] = (
    ("map", "Factory Map", ""),
    ("recipes", "Flow Builder", "recipes/"),
    ("tech", "Tech Tree", "tech/"),
    ("pedia", "Factoriopedia", "pedia/"),
)

NAV_ITEMS: tuple[dict[str, str], ...] = tuple(
    {"id": sid, "label": label, "href": f"/{rel}"} for sid, label, rel in _NAV_SPEC
)


def normalize_base_url(raw: str | None) -> str:
    """Normalize a site base URL prefix so it always begins and ends with `/`.

    Examples:
    - `None`, `""`, `"/"` -> `"/"`
    - `"my-base"`, `"/my-base"`, `"/my-base/"` -> `"/my-base/"`
    - `"/org/my-base/"` -> `"/org/my-base/"`
    """
    if not raw:
        return "/"
    segments = [seg for seg in raw.strip().split("/") if seg]
    if not segments:
        return "/"
    return "/" + "/".join(segments) + "/"


def join_url(base_url: str, rel: str) -> str:
    """Join a normalized `base_url` with a site-relative path `rel` without duplicate slashes."""
    norm = normalize_base_url(base_url)
    clean_rel = rel.lstrip("/")
    if not clean_rel:
        return norm
    return f"{norm}{clean_rel}"


def build_site_nav(active_surface: str, base_url: str = "/") -> list[dict[str, Any]]:
    """Return the canonical navigation list with `active=True` on `active_surface`."""
    norm = normalize_base_url(base_url)
    nav: list[dict[str, Any]] = []
    for sid, label, rel in _NAV_SPEC:
        entry: dict[str, Any] = {
            "id": sid,
            "label": label,
            "href": join_url(norm, rel),
        }
        if sid == active_surface:
            entry["active"] = True
        nav.append(entry)
    return nav


def build_routes_config(base_url: str = "/") -> dict[str, str]:
    """Return canonical base-URL-prefixed surface routes shared across all surfaces."""
    norm = normalize_base_url(base_url)
    return {
        "map": join_url(norm, ""),
        "recipes": join_url(norm, "recipes/"),
        "tech": join_url(norm, "tech/"),
        "pedia": join_url(norm, "pedia/"),
    }


def render_site_nav_html(active_surface: str, base_url: str = "/") -> str:
    """Render semantic SSR navigation markup matching `shared/shell.js` to avoid CLS."""
    items = build_site_nav(active_surface, base_url=base_url)
    active_item = next((it for it in items if it.get("active")), items[0])
    btn_label = escape(f"{active_item['label']} ▾")
    menu_btn = (
        '<button type="button" class="site-nav-menu-btn" '
        'aria-controls="fe-site-nav-menu" aria-expanded="false" '
        'popovertarget="fe-site-nav-menu" popovertargetaction="toggle">'
        f"{btn_label}</button>"
    )
    li_parts: list[str] = []
    for item in items:
        href = escape(str(item["href"]), quote=True)
        label = escape(str(item["label"]))
        current = ' aria-current="page"' if item.get("active") else ""
        li_parts.append(f'<li><a class="site-nav-link" href="{href}"{current}>{label}</a></li>')
    return f'{menu_btn}<ul id="fe-site-nav-menu" class="site-nav-list">{"".join(li_parts)}</ul>'
