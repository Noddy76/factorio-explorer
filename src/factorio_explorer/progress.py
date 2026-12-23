"""Lightweight progress reporting protocol and NDJSON `--progress-json` reporter."""

from __future__ import annotations

import json
import sys
import threading
import time
from typing import Any, Literal, Protocol, TextIO, runtime_checkable

PROTOCOL_VERSION = 1

StepStatus = Literal["pending", "running", "done", "cached", "skipped", "warning", "failed"]
DoneStatus = Literal["done", "cached", "skipped", "warning"]


@runtime_checkable
class ProgressReporter(Protocol):
    """Callback interface for reporting hierarchical task progress and log output."""

    def step_start(
        self,
        step_id: str,
        label: str,
        *,
        detail: str = "",
        parent_id: str | None = None,
    ) -> None: ...

    def step_update(
        self,
        step_id: str,
        *,
        detail: str = "",
        completed: int | None = None,
        total: int | None = None,
    ) -> None: ...

    def step_done(
        self,
        step_id: str,
        *,
        detail: str = "",
        status: DoneStatus = "done",
    ) -> None: ...

    def step_fail(self, step_id: str, *, detail: str = "") -> None: ...

    def log(self, line: str, *, step_id: str | None = None) -> None: ...


class NullProgress:
    """No-op reporter used by default when callers do not supply a ProgressReporter."""

    def step_start(
        self,
        step_id: str,
        label: str,
        *,
        detail: str = "",
        parent_id: str | None = None,
    ) -> None:
        return None

    def step_update(
        self,
        step_id: str,
        *,
        detail: str = "",
        completed: int | None = None,
        total: int | None = None,
    ) -> None:
        return None

    def step_done(
        self,
        step_id: str,
        *,
        detail: str = "",
        status: DoneStatus = "done",
    ) -> None:
        return None

    def step_fail(self, step_id: str, *, detail: str = "") -> None:
        return None

    def log(self, line: str, *, step_id: str | None = None) -> None:
        return None


NULL_PROGRESS = NullProgress()


def resolve_progress(progress: ProgressReporter | None) -> ProgressReporter:
    """Return `progress` if provided, otherwise the shared no-op `NULL_PROGRESS`."""
    return progress if progress is not None else NULL_PROGRESS


class JsonProgressReporter:
    """Thread-safe ProgressReporter emitting line-buffered v1 NDJSON events (for `--progress-json`)."""

    def __init__(self, stream: TextIO | None = None) -> None:
        self._stream: TextIO = stream if stream is not None else sys.stdout
        self._lock = threading.Lock()

    def _emit(self, payload: dict[str, Any]) -> None:
        event_obj = {"v": PROTOCOL_VERSION, **payload, "ts": round(time.time(), 3)}
        line = json.dumps(event_obj, separators=(",", ":"), ensure_ascii=False)
        with self._lock:
            self._stream.write(line + "\n")
            self._stream.flush()

    def step_start(
        self,
        step_id: str,
        label: str,
        *,
        detail: str = "",
        parent_id: str | None = None,
    ) -> None:
        payload: dict[str, Any] = {
            "event": "step_start",
            "step_id": step_id,
            "parent_id": parent_id,
            "label": label,
            "detail": detail,
        }
        self._emit(payload)

    def step_update(
        self,
        step_id: str,
        *,
        detail: str = "",
        completed: int | None = None,
        total: int | None = None,
    ) -> None:
        payload: dict[str, Any] = {
            "event": "step_update",
            "step_id": step_id,
            "detail": detail,
        }
        if completed is not None:
            payload["completed"] = int(completed)
        if total is not None:
            payload["total"] = int(total)
        self._emit(payload)

    def step_done(
        self,
        step_id: str,
        *,
        detail: str = "",
        status: DoneStatus = "done",
    ) -> None:
        self._emit(
            {
                "event": "step_done",
                "step_id": step_id,
                "status": status,
                "detail": detail,
            }
        )

    def step_fail(self, step_id: str, *, detail: str = "") -> None:
        self._emit(
            {
                "event": "step_fail",
                "step_id": step_id,
                "detail": detail,
            }
        )

    def log(self, line: str, *, step_id: str | None = None) -> None:
        clean = line.rstrip("\r\n")
        if not clean:
            return
        self._emit(
            {
                "event": "log",
                "step_id": step_id,
                "line": clean,
            }
        )

    def emit_summary(self, summary_fields: dict[str, Any]) -> None:
        """Emit the final `summary` event carrying build/extract stats."""
        self._emit({"event": "summary", **summary_fields})
