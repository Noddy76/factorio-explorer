"""Lightweight local HTTP preview server supporting `--base-url` subpath mounts."""

from __future__ import annotations

import mimetypes
import posixpath
import sys
import urllib.parse
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .site.nav import normalize_base_url

_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".webp": "image/webp",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".map": "application/json; charset=utf-8",
}


def guess_content_type(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in _MIME_TYPES:
        return _MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


def create_preview_server(
    directory: Path | str,
    *,
    host: str = "127.0.0.1",
    port: int = 8080,
    base_url: str = "/",
    quiet: bool = False,
) -> tuple[ThreadingHTTPServer, str]:
    """Create a `ThreadingHTTPServer` serving `directory` mounted at `base_url`.

    Returns `(server, url)`. Passing `port=0` binds an ephemeral free port.
    """
    root_dir = Path(directory).expanduser().resolve()
    if not root_dir.is_dir():
        raise FileNotFoundError(f"Directory does not exist: {root_dir}")

    norm_base = normalize_base_url(base_url)
    base_no_slash = norm_base.rstrip("/")

    class _PreviewHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            if not quiet:
                super().log_message(format, *args)

        def do_HEAD(self) -> None:
            self._handle_request(send_body=False)

        def do_GET(self) -> None:
            self._handle_request(send_body=True)

        def _send_redirect(self, location: str, status: HTTPStatus = HTTPStatus.FOUND) -> None:
            self.send_response(status)
            self.send_header("Location", location)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def _handle_request(self, *, send_body: bool) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            raw_path = urllib.parse.unquote(parsed.path)
            qs = f"?{parsed.query}" if parsed.query else ""

            if norm_base != "/":
                if raw_path == "/" or raw_path == base_no_slash:
                    self._send_redirect(norm_base + qs, HTTPStatus.FOUND)
                    return
                if not raw_path.startswith(norm_base):
                    self.send_error(HTTPStatus.NOT_FOUND, "Not Found")
                    return
                site_rel = raw_path[len(norm_base) :]
            else:
                site_rel = raw_path.lstrip("/")

            # Normalize POSIX segments and prevent path traversal
            had_trailing_slash = raw_path.endswith("/")
            clean_rel = posixpath.normpath("/" + site_rel).lstrip("/")
            if clean_rel == ".":
                clean_rel = ""

            candidate = (root_dir / clean_rel).resolve() if clean_rel else root_dir
            try:
                candidate.relative_to(root_dir)
            except ValueError:
                self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
                return

            if candidate.is_dir():
                if not had_trailing_slash:
                    target = (norm_base + clean_rel + "/") if clean_rel else norm_base
                    self._send_redirect(target + qs, HTTPStatus.MOVED_PERMANENTLY)
                    return
                candidate = candidate / "index.html"

            if not candidate.is_file():
                self.send_error(HTTPStatus.NOT_FOUND, "File not found")
                return

            try:
                data = candidate.read_bytes()
            except OSError:
                self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Failed to read file")
                return

            rel_posix = candidate.relative_to(root_dir).as_posix()
            cache_ctrl = (
                "public, max-age=31536000, immutable"
                if rel_posix.startswith("assets/immutable/")
                else "no-cache"
            )
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", guess_content_type(candidate))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", cache_ctrl)
            self.end_headers()
            if send_body:
                self.wfile.write(data)

    class _ReusableThreadingHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    server = _ReusableThreadingHTTPServer((host, int(port)), _PreviewHandler)
    actual_host, actual_port = server.server_address[:2]
    display_host = "127.0.0.1" if actual_host in ("0.0.0.0", "") else str(actual_host)
    url = f"http://{display_host}:{actual_port}{norm_base}"
    return server, url


def serve_site(
    directory: Path | str,
    *,
    host: str = "127.0.0.1",
    port: int = 8080,
    base_url: str = "/",
    open_browser: bool = False,
    quiet: bool = False,
) -> int:
    """Serve a built Factorio Explorer static site until interrupted (Ctrl+C)."""
    server, url = create_preview_server(
        directory,
        host=host,
        port=port,
        base_url=base_url,
        quiet=quiet,
    )
    print(f"Serving {Path(directory).expanduser().resolve()} at {url}", file=sys.stderr if quiet else sys.stdout, flush=True)
    print("Press Ctrl+C to stop.", file=sys.stderr if quiet else sys.stdout, flush=True)
    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped preview server.")
    finally:
        server.server_close()
    return 0
