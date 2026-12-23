"""Reusable flicker-free inline Rich Live TUI dashboard for Factorio Explorer."""

from __future__ import annotations

import re
import sys
import threading
import time
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterator, TextIO

from rich.console import COLOR_SYSTEMS, Console, Group, RenderableType
from rich.panel import Panel
from rich.segment import Segment
from rich.table import Table
from rich.text import Text

from .progress import DoneStatus, StepStatus

_SPINNER_FRAMES = ("⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏")
_ANSI_RE = re.compile(
    r"\x1b\[[0-9;?]*[ -/]*[@-~]"
    r"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|\x1b[@-Z\\-_]"
)

_SYNC_START = "\x1b[?2026h"
_SYNC_END = "\x1b[?2026l"
_HIDE_CURSOR = "\x1b[?25l"
_SHOW_CURSOR = "\x1b[?25h"
_ERASE_TO_EOL = "\x1b[K"
_ERASE_TO_EOS = "\x1b[J"


def strip_ansi(text: str) -> str:
    """Remove ANSI/VT100 escape sequences from terminal output."""
    return _ANSI_RE.sub("", text)


def _fmt_elapsed(seconds: float) -> str:
    if seconds < 60:
        return f"{seconds:5.1f}s"
    mins, secs = divmod(seconds, 60)
    return f"{int(mins)}m{secs:04.1f}s"


def build_inline_frame_diff(
    prev_lines: list[str],
    prev_size: tuple[int, int] | None,
    new_lines: list[str],
    new_widths: list[int],
    new_size: tuple[int, int],
) -> str:
    """Compute minimal, flicker-free ANSI diff bytes transitioning from prev_lines to new_lines.

    Maintains the cursor invariant: when the rendered block has M > 0 rows (indexed 0..M-1),
    the cursor rests on row M - 1 after each frame. Never pre-erases rows before overwriting;
    appends EL 0 (\\x1b[K) only when a line's visible width is strictly less than terminal width
    so VT100 pending-wrap at column W - 1 never erases the rightmost border cell.
    """
    width, height = new_size
    n_prev = len(prev_lines)
    n_new = len(new_lines)

    if n_prev == 0:
        if n_new == 0:
            return ""
        out: list[str] = [_SYNC_START]
        for i in range(n_new):
            out.append("\r" if i == 0 else "\r\n")
            out.append(new_lines[i])
            if new_widths[i] < width:
                out.append(_ERASE_TO_EOL)
        out.append(_SYNC_END)
        return "".join(out)

    # Identical frame (and terminal didn't change width or shrink below previous height): emit nothing
    if prev_size is not None and prev_size[0] == width and height >= n_prev and new_lines == prev_lines:
        return ""

    # Terminal resized (width changed, or height shrunk below previous render):
    # repaint atomically inside a synchronized update.
    if prev_size is not None and (prev_size[0] != width or height < n_prev):
        up = min(n_prev - 1, max(0, height - 1)) if height > 0 else n_prev - 1
        out = [_SYNC_START]
        out.append(f"\r\x1b[{up}A" if up > 0 else "\r")
        out.append(_ERASE_TO_EOS)
        for i in range(n_new):
            if i > 0:
                out.append("\r\n")
            out.append(new_lines[i])
            if new_widths[i] < width:
                out.append(_ERASE_TO_EOL)
        out.append(_SYNC_END)
        return "".join(out)

    # Incremental diff: only touch changed rows in place, never pre-blanking the display
    out = [_SYNC_START]
    cur_row = n_prev - 1

    def move_to(target: int) -> None:
        nonlocal cur_row
        if target < cur_row:
            out.append(f"\r\x1b[{cur_row - target}A")
        elif target > cur_row:
            out.append(f"\r\x1b[{target - cur_row}B")
        else:
            out.append("\r")
        cur_row = target

    overlap = min(n_prev, n_new)
    for i in range(overlap):
        if new_lines[i] != prev_lines[i]:
            move_to(i)
            out.append(new_lines[i])
            if new_widths[i] < width:
                out.append(_ERASE_TO_EOL)

    if n_new > n_prev:
        if cur_row != n_prev - 1:
            move_to(n_prev - 1)
        for i in range(n_prev, n_new):
            out.append("\r\n")
            out.append(new_lines[i])
            if new_widths[i] < width:
                out.append(_ERASE_TO_EOL)
            cur_row = i
    elif n_new < n_prev:
        if n_new == 0:
            move_to(0)
            out.append(_ERASE_TO_EOS)
            cur_row = 0
        else:
            move_to(n_new)
            out.append(_ERASE_TO_EOS)
            out.append("\r\x1b[1A")
            cur_row = n_new - 1
    elif cur_row != n_new - 1:
        move_to(n_new - 1)

    if len(out) == 1:
        return ""
    out.append(_SYNC_END)
    return "".join(out)


class _LogStreamProxy:
    """Redirects stray stdout/stderr writes into the dashboard log while live rendering is active."""

    def __init__(self, wrapped: TextIO, on_line: Callable[[str], None]) -> None:
        self.rich_proxied_file = wrapped
        self._on_line = on_line
        self._buf = ""

    def write(self, text: str) -> int:
        if not text:
            return 0
        self._buf += text
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            line = line.rstrip("\r")
            if line:
                self._on_line(line)
        return len(text)

    def flush(self) -> None:
        if self._buf:
            line = self._buf.rstrip("\r\n")
            self._buf = ""
            if line:
                self._on_line(line)

    def __getattr__(self, name: str) -> Any:
        return getattr(self.rich_proxied_file, name)


class InlineDiffLive:
    """Flicker-free inline live renderer for Rich renderables using line diffing + DEC Mode 2026."""

    def __init__(
        self,
        renderable: RenderableType,
        *,
        console: Console,
        refresh_per_second: float = 10.0,
        on_stray_line: Callable[[str], None] | None = None,
    ) -> None:
        assert refresh_per_second > 0, "refresh_per_second must be > 0"
        self._renderable = renderable
        self._console = console
        self._refresh_per_second = refresh_per_second
        self._on_stray_line = on_stray_line

        self._lock = threading.RLock()
        self._started = False
        self._stop_event: threading.Event | None = None
        self._thread: threading.Thread | None = None
        self._prev_lines: list[str] = []
        self._prev_size: tuple[int, int] | None = None
        self._cursor_hidden = False
        self._restore_stdout: TextIO | None = None
        self._restore_stderr: TextIO | None = None

    @property
    def is_started(self) -> bool:
        return self._started

    def _is_interactive_tty(self) -> bool:
        return bool(
            self._console.is_terminal
            and not self._console.is_dumb_terminal
            and not self._console.legacy_windows
        )

    def _enable_redirect_io(self) -> None:
        if self._on_stray_line is None or not self._is_interactive_tty():
            return
        # Only redirect process stdio when console is bound to default stdout/stderr (not a test buffer)
        if self._console._file is not None:
            return
        if not isinstance(sys.stdout, _LogStreamProxy):
            self._restore_stdout = sys.stdout
            sys.stdout = _LogStreamProxy(sys.stdout, self._on_stray_line)  # type: ignore[assignment]
        if not isinstance(sys.stderr, _LogStreamProxy):
            self._restore_stderr = sys.stderr
            sys.stderr = _LogStreamProxy(sys.stderr, self._on_stray_line)  # type: ignore[assignment]

    def _disable_redirect_io(self) -> None:
        if self._restore_stdout is not None:
            cur = sys.stdout
            sys.stdout = self._restore_stdout
            self._restore_stdout = None
            if isinstance(cur, _LogStreamProxy):
                cur.flush()
        if self._restore_stderr is not None:
            cur = sys.stderr
            sys.stderr = self._restore_stderr
            self._restore_stderr = None
            if isinstance(cur, _LogStreamProxy):
                cur.flush()

    def _render_to_ansi_lines(
        self, *, allow_overflow: bool = False
    ) -> tuple[list[str], list[int], tuple[int, int]]:
        options = self._console.options
        size = (options.size.width, options.size.height)
        seg_lines = self._console.render_lines(
            self._renderable, options, pad=False, new_lines=False
        )
        if not allow_overflow and size[1] > 0 and len(seg_lines) > size[1]:
            if size[1] == 1:
                seg_lines = seg_lines[:1]
            else:
                overflow_text = Text("...", overflow="crop", justify="center", end="", style="dim")
                ellipsis_segs = list(self._console.render(overflow_text, options))
                seg_lines = seg_lines[: size[1] - 1] + [ellipsis_segs]

        color_system = (
            COLOR_SYSTEMS.get(self._console.color_system)
            if (self._console.color_system and not self._console.no_color)
            else None
        )
        legacy_windows = self._console.legacy_windows
        not_terminal = not self._console.is_terminal

        rendered: list[str] = []
        widths: list[int] = []
        for seg_line in seg_lines:
            widths.append(Segment.get_line_length(seg_line))
            parts: list[str] = []
            for text, style, control in Segment.simplify(seg_line):
                if style:
                    parts.append(
                        style.render(
                            text,
                            color_system=color_system,
                            legacy_windows=legacy_windows,
                        )
                    )
                elif not (not_terminal and control):
                    parts.append(text)
            rendered.append("".join(parts))
        return rendered, widths, size

    def _write_raw(self, payload: str) -> None:
        if not payload:
            return
        stream = self._console.file
        stream.write(payload)
        stream.flush()

    def start(self, refresh: bool = False) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
            self._prev_lines = []
            self._prev_size = None
            if self._is_interactive_tty():
                self._write_raw(_HIDE_CURSOR)
                self._cursor_hidden = True
                self._enable_redirect_io()
            if refresh:
                try:
                    self.refresh()
                except Exception:
                    self.stop()
                    raise
            stop_event = threading.Event()
            self._stop_event = stop_event
            interval = 1.0 / self._refresh_per_second

            def _loop() -> None:
                while not stop_event.wait(interval):
                    with self._lock:
                        if not stop_event.is_set() and self._started:
                            self.refresh()

            thread = threading.Thread(target=_loop, name="tui-refresh", daemon=True)
            self._thread = thread
            thread.start()

    def refresh(self, *, allow_overflow: bool = False) -> None:
        with self._lock:
            if not self._is_interactive_tty():
                return
            new_lines, new_widths, new_size = self._render_to_ansi_lines(
                allow_overflow=allow_overflow
            )
            payload = build_inline_frame_diff(
                self._prev_lines,
                self._prev_size,
                new_lines,
                new_widths,
                new_size,
            )
            if payload:
                self._write_raw(payload)
            self._prev_lines = new_lines
            self._prev_size = new_size

    def stop(self) -> None:
        with self._lock:
            if not self._started:
                return
            self._started = False
            stop_event = self._stop_event
            thread = self._thread
            self._stop_event = None
            self._thread = None
            if stop_event is not None:
                stop_event.set()

        # Join outside self._lock so an in-flight tick can finish without deadlocking
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=2.0)

        with self._lock:
            try:
                if self._is_interactive_tty():
                    self.refresh(allow_overflow=True)
                else:
                    self._console.print(self._renderable)
            finally:
                self._disable_redirect_io()
                tail: list[str] = []
                if self._is_interactive_tty() and self._prev_lines:
                    tail.append("\r\n")
                if self._cursor_hidden:
                    tail.append(_SHOW_CURSOR)
                    self._cursor_hidden = False
                if tail:
                    self._write_raw("".join(tail))
                self._prev_lines = []
                self._prev_size = None


@dataclass
class TaskNode:
    step_id: str
    label: str
    parent_id: str | None = None
    status: StepStatus = "pending"
    detail: str = ""
    completed: int | None = None
    total: int | None = None
    started_at: float | None = None
    finished_at: float | None = None
    children: list[str] = field(default_factory=list)


class DashboardReporter:
    """Thread-safe ProgressReporter rendering a flicker-free inline Rich dashboard + optional log file."""

    def __init__(
        self,
        *,
        title: str,
        subtitle: str = "",
        console: Console,
        log_path: Path | None = None,
        display_root: Path | None = None,
        plain: bool = False,
        show_console: bool = True,
        console_lines: int = 7,
    ) -> None:
        self.title = title
        self.subtitle = subtitle
        self.log_path = log_path
        self.display_root = display_root
        self.console = console
        self.plain = plain
        self.show_console = show_console
        self.console_lines = console_lines

        self._lock = threading.RLock()
        self._run_started = time.monotonic()
        self._nodes: dict[str, TaskNode] = {}
        self._roots: list[str] = []
        self._console_buf: deque[str] = deque(maxlen=console_lines)
        self._console_step_id: str | None = None
        self._step_tails: dict[str, deque[str]] = {}
        self._live: InlineDiffLive | None = None
        self._finished = False

        self._log_fh: TextIO | None = None
        if self.log_path is not None:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            self._log_fh = self.log_path.open("a", encoding="utf-8", buffering=1)
            self._write_log_line("runner", f"=== {title} ({subtitle}) ===")

    def close(self) -> None:
        with self._lock:
            self._finished = True
            live = self._live
            self._live = None
        if live is not None:
            live.stop()
        with self._lock:
            if self._log_fh is not None and not self._log_fh.closed:
                self._log_fh.flush()
                self._log_fh.close()

    def start_live(self) -> None:
        if self.plain:
            return
        with self._lock:
            if self._live is not None:
                return
            live = InlineDiffLive(
                self,
                console=self.console,
                refresh_per_second=10,
                on_stray_line=lambda ln: self.log(ln, show_in_console=True),
            )
            self._live = live
        live.start(refresh=True)

    @contextmanager
    def suspend_live(self) -> Iterator[None]:
        """Temporarily pause Live rendering so an interactive TTY command can run cleanly."""
        with self._lock:
            live = self._live
        was_running = bool(live is not None and live.is_started)
        if was_running and live is not None:
            live.stop()
        try:
            yield
        finally:
            if was_running and live is not None:
                with self._lock:
                    should_restart = self._live is live and not self._finished
                if should_restart:
                    live.start(refresh=True)

    def mark_finished(self) -> None:
        with self._lock:
            self._finished = True
            live = self._live
        if live is not None:
            live.refresh()

    def register_step(
        self,
        step_id: str,
        label: str,
        *,
        parent_id: str | None = None,
        status: StepStatus = "pending",
        detail: str = "",
        elapsed: float | None = None,
    ) -> None:
        with self._lock:
            if step_id in self._nodes:
                node = self._nodes[step_id]
                node.label = label
                if detail:
                    node.detail = detail
                return
            now = time.monotonic()
            started_at = (now - elapsed) if elapsed is not None else (now if status == "running" else None)
            finished_at = now if status in ("done", "cached", "skipped", "warning", "failed") else None
            node = TaskNode(
                step_id=step_id,
                label=label,
                parent_id=parent_id,
                status=status,
                detail=detail,
                started_at=started_at,
                finished_at=finished_at,
            )
            self._nodes[step_id] = node
            if parent_id is not None and parent_id in self._nodes:
                if step_id not in self._nodes[parent_id].children:
                    self._nodes[parent_id].children.append(step_id)
            else:
                if step_id not in self._roots:
                    self._roots.append(step_id)
            if self.plain and status in ("done", "cached", "warning") and elapsed is not None:
                glyph = {"done": "✓", "cached": "⚡", "warning": "!"}[status]
                extra = f" — {detail}" if detail else ""
                tag = f" [{status}]" if status in ("cached", "warning") else ""
                self._plain_print(f"{glyph} {label}{tag} ({elapsed:.1f}s){extra}")

    def step_start(
        self,
        step_id: str,
        label: str,
        *,
        detail: str = "",
        parent_id: str | None = None,
    ) -> None:
        with self._lock:
            now = time.monotonic()
            node = self._nodes.get(step_id)
            if node is None:
                self.register_step(step_id, label, parent_id=parent_id, status="running", detail=detail)
                node = self._nodes[step_id]
                node.started_at = now
                node.finished_at = None
            else:
                node.label = label
                node.status = "running"
                node.detail = detail
                if node.started_at is None:
                    node.started_at = now
                node.finished_at = None
            self._write_log_line(step_id, f"START {label}" + (f" — {detail}" if detail else ""))
            if self.plain:
                indent = "  " * self._depth(step_id)
                suffix = f" ({detail})" if detail else ""
                self._plain_print(f"{indent}▶ {label}{suffix}")

    def step_update(
        self,
        step_id: str,
        *,
        detail: str = "",
        completed: int | None = None,
        total: int | None = None,
    ) -> None:
        with self._lock:
            node = self._nodes.get(step_id)
            if node is None:
                return
            if detail:
                node.detail = detail
            if completed is not None:
                node.completed = completed
            if total is not None:
                node.total = total

    def step_done(
        self,
        step_id: str,
        *,
        detail: str = "",
        status: DoneStatus = "done",
    ) -> None:
        with self._lock:
            node = self._nodes.get(step_id)
            if node is None:
                return
            now = time.monotonic()
            node.status = status
            if detail:
                node.detail = detail
            node.completed = None
            node.total = None
            if node.started_at is None:
                node.started_at = now
            node.finished_at = now
            elapsed = node.finished_at - node.started_at
            self._write_log_line(
                step_id,
                f"{status.upper()} {node.label} ({elapsed:.1f}s)" + (f" — {node.detail}" if node.detail else ""),
            )
            if self.plain:
                glyph = {"done": "✓", "cached": "⚡", "skipped": "–", "warning": "!"}[status]
                indent = "  " * self._depth(step_id)
                extra = f" — {node.detail}" if node.detail else ""
                tag = f" [{status}]" if status in ("cached", "warning") else ""
                self._plain_print(f"{indent}{glyph} {node.label}{tag} ({elapsed:.1f}s){extra}")

    def step_fail(self, step_id: str, *, detail: str = "") -> None:
        with self._lock:
            node = self._nodes.get(step_id)
            if node is None:
                return
            now = time.monotonic()
            node.status = "failed"
            if detail:
                node.detail = detail
            if node.started_at is None:
                node.started_at = now
            node.finished_at = now
            for child_id in self._descendants(step_id):
                cnode = self._nodes[child_id]
                if cnode.status == "running":
                    cnode.status = "failed"
                    cnode.finished_at = now
            elapsed = node.finished_at - node.started_at
            self._write_log_line(
                step_id,
                f"FAILED {node.label} ({elapsed:.1f}s)" + (f" — {node.detail}" if node.detail else ""),
            )
            if self.plain:
                indent = "  " * self._depth(step_id)
                extra = f" — {node.detail}" if node.detail else ""
                self._plain_print(f"{indent}✗ {node.label} ({elapsed:.1f}s){extra}")

    def log(
        self,
        line: str,
        *,
        step_id: str | None = None,
        show_in_console: bool = True,
    ) -> None:
        clean = strip_ansi(line).rstrip()
        if not clean:
            return
        with self._lock:
            tag = step_id or "runner"
            self._write_log_line(tag, clean)
            buf = self._step_tails.setdefault(tag, deque(maxlen=60))
            buf.append(clean)
            if show_in_console:
                self._console_buf.append(clean)
                if step_id is not None:
                    self._console_step_id = step_id

    def set_console_focus(self, step_id: str) -> None:
        """Focus the rolling console box on a specific step's recent output."""
        with self._lock:
            self._console_step_id = step_id
            tail = self._step_tails.get(step_id)
            if tail:
                self._console_buf.clear()
                for line in list(tail)[-self.console_lines :]:
                    self._console_buf.append(line)

    def get_step_tail(self, step_id: str, max_lines: int = 30) -> list[str]:
        with self._lock:
            tail = self._step_tails.get(step_id)
            if not tail:
                return []
            return list(tail)[-max_lines:]

    def get_node(self, step_id: str) -> TaskNode | None:
        with self._lock:
            return self._nodes.get(step_id)

    def fail_running_steps(self, detail: str = "interrupted") -> None:
        with self._lock:
            now = time.monotonic()
            for node in self._nodes.values():
                if node.status == "running":
                    node.status = "failed"
                    if not node.detail:
                        node.detail = detail
                    node.finished_at = now

    def _depth(self, step_id: str) -> int:
        d = 0
        cur = self._nodes.get(step_id)
        while cur is not None and cur.parent_id is not None:
            d += 1
            cur = self._nodes.get(cur.parent_id)
        return d

    def _descendants(self, step_id: str) -> list[str]:
        out: list[str] = []
        node = self._nodes.get(step_id)
        if node is None:
            return out
        for cid in node.children:
            out.append(cid)
            out.extend(self._descendants(cid))
        return out

    def _has_running_child(self, node: TaskNode) -> bool:
        for cid in node.children:
            child = self._nodes.get(cid)
            if child is not None and (child.status == "running" or self._has_running_child(child)):
                return True
        return False

    def _write_log_line(self, tag: str, message: str) -> None:
        if self._log_fh is None or self._log_fh.closed:
            return
        ts = datetime.now().strftime("%H:%M:%S")
        self._log_fh.write(f"[{ts}] [{tag}] {message}\n")
        self._log_fh.flush()

    def _plain_print(self, message: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        line = Text()
        line.append(f"[{ts}] ", style="dim")
        line.append(message)
        self.console.print(line, soft_wrap=True)

    def _iter_visible_nodes(self) -> list[tuple[int, TaskNode]]:
        rows: list[tuple[int, TaskNode]] = []

        def visit(step_id: str, depth: int) -> None:
            node = self._nodes.get(step_id)
            if node is None:
                return
            rows.append((depth, node))
            for cid in node.children:
                visit(cid, depth + 1)

        for rid in self._roots:
            visit(rid, 0)
        return rows

    def __rich__(self) -> RenderableType:
        with self._lock:
            now = time.monotonic()
            spinner_idx = int(now * 10) % len(_SPINNER_FRAMES)
            spinner = _SPINNER_FRAMES[spinner_idx]
            total_elapsed = now - self._run_started

            header = Table.grid(expand=True)
            header.add_column(ratio=1)
            header.add_column(justify="right")
            title_txt = Text()
            title_txt.append(self.title, style="bold white")
            if self.subtitle:
                title_txt.append(f"  ({self.subtitle})", style="dim")
            header.add_row(title_txt, Text(_fmt_elapsed(total_elapsed), style="dim cyan"))

            table = Table.grid(expand=True, padding=(0, 1))
            table.add_column(ratio=3, no_wrap=True, overflow="ellipsis")
            table.add_column(ratio=2, justify="left", no_wrap=True, overflow="ellipsis")
            table.add_column(width=8, justify="right", no_wrap=True)

            for depth, node in self._iter_visible_nodes():
                indent = "  " * (depth + 1)
                label_cell = Text()
                label_cell.append(indent)

                if node.status == "pending":
                    label_cell.append("○  ", style="dim")
                    label_cell.append(node.label, style="dim")
                elif node.status == "running":
                    if self._has_running_child(node):
                        label_cell.append("▸  ", style="bold cyan")
                        label_cell.append(node.label, style="bold white")
                    else:
                        label_cell.append(f"{spinner}  ", style="bold cyan")
                        label_cell.append(node.label, style="bold white")
                elif node.status == "done":
                    label_cell.append("✓  ", style="bold green")
                    label_cell.append(node.label, style="white" if depth == 0 else "dim white")
                elif node.status == "cached":
                    label_cell.append("⚡ ", style="green")
                    label_cell.append(node.label, style="dim white")
                elif node.status == "skipped":
                    label_cell.append("–  ", style="dim")
                    label_cell.append(node.label, style="dim")
                elif node.status == "warning":
                    label_cell.append("!  ", style="bold yellow")
                    label_cell.append(node.label, style="yellow")
                elif node.status == "failed":
                    label_cell.append("✗  ", style="bold red")
                    label_cell.append(node.label, style="bold red")

                detail_cell = Text()
                if node.status == "cached":
                    detail_cell.append("cached", style="dim green")
                    if node.detail:
                        detail_cell.append(f" · {node.detail}", style="dim")
                elif node.status == "skipped":
                    detail_cell.append(node.detail or "skipped", style="dim")
                elif node.status == "warning":
                    detail_cell.append(node.detail, style="yellow")
                elif node.status == "failed":
                    detail_cell.append(node.detail, style="red")
                elif node.status == "running":
                    if node.detail:
                        detail_cell.append(node.detail, style="cyan")
                    elif node.completed is not None and node.total:
                        detail_cell.append(f"{node.completed}/{node.total}", style="cyan")
                else:
                    if node.detail:
                        detail_cell.append(node.detail, style="dim")

                elapsed_str = ""
                if node.started_at is not None and node.status != "skipped":
                    end_t = node.finished_at if node.finished_at is not None else now
                    elapsed_str = _fmt_elapsed(max(0.0, end_t - node.started_at))
                elapsed_style = "cyan" if node.status == "running" else "dim"
                table.add_row(label_cell, detail_cell, Text(elapsed_str, style=elapsed_style))

            parts: list[RenderableType] = [
                Panel(
                    Group(header, Text(""), table),
                    border_style="cyan" if not self._finished else "dim",
                    padding=(0, 1),
                )
            ]

            if self.show_console and not self._finished:
                width_limit = max(40, self.console.width - 6)
                visible_lines = list(self._console_buf)[-self.console_lines :]
                if not visible_lines:
                    visible_lines = ["(waiting for command output…)"]
                padded = visible_lines + [""] * max(0, self.console_lines - len(visible_lines))
                rendered_lines = [
                    (ln[: width_limit - 1] + "…") if len(ln) > width_limit else ln for ln in padded
                ]
                panel_title = "Console Output"
                if self._console_step_id and self._console_step_id in self._nodes:
                    panel_title = f"Console Output · {self._nodes[self._console_step_id].label}"
                parts.append(
                    Panel(
                        Text("\n".join(rendered_lines), style="dim"),
                        title=panel_title,
                        title_align="left",
                        border_style="dim",
                        padding=(0, 1),
                    )
                )

            if not self._finished and self.log_path is not None:
                log_label = str(self.log_path)
                if self.display_root is not None:
                    try:
                        log_label = str(self.log_path.relative_to(self.display_root))
                    except ValueError:
                        pass
                parts.append(Text(f"Log: {log_label}", style="dim"))

            return Group(*parts)
