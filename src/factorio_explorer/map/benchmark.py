"""Repeatable headless-Chrome web-map capture and pixel-parity benchmark against Factorio refshots."""

from __future__ import annotations

import array
import json
import math
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops, ImageDraw, ImageMath, ImageStat

_CAPTURE_MJS = r"""
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));
const PUBLIC_DIR = path.resolve(cfg.public_dir);
const REF_DIR = path.resolve(cfg.refshots_dir);
const MANIFEST_PATH = path.join(REF_DIR, "refshots.json");
const OUT_DIR = path.resolve(cfg.web_dir);
fs.mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".bin": "application/octet-stream",
  ".woff2": "font/woff2",
};

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        let pathname = decodeURIComponent(u.pathname);
        if (pathname.endsWith("/")) pathname += "index.html";
        const filePath = path.resolve(rootDir, "." + pathname);
        if (!filePath.startsWith(rootDir)) {
          res.writeHead(403); res.end("Forbidden"); return;
        }
        fs.readFile(filePath, (err, data) => {
          if (err) { res.writeHead(err.code === "ENOENT" ? 404 : 500); res.end(err.message); return; }
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "public, max-age=3600" });
          res.end(data);
        });
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function launchChrome(chromeBin) {
  const userDataDir = fs.mkdtempSync("/tmp/factorio-web-bench-");
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--window-size=1024,768",
    "--force-device-scale-factor=1",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-gpu-vsync",
    "about:blank",
  ];
  const proc = spawn(chromeBin, args, { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Timed out launching Chrome:\n" + stderr)), 20000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve({ proc, browserWsUrl: m[1], userDataDir }); }
    });
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}):\n${stderr}`)); });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", res);
      this.ws.addEventListener("error", rej);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        const hs = this.events.get(msg.method);
        if (hs) hs.forEach((fn) => fn(msg.params));
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, new Set());
    this.events.get(method).add(fn);
  }
  async eval(expression, awaitPromise = true) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error("JS exception: " + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result?.value;
  }
  close() { this.ws.close(); }
}

async function main() {
  const refManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf-8"));
  const filterSet = cfg.shot_names && cfg.shot_names.length ? new Set(cfg.shot_names) : null;
  const shots = filterSet ? refManifest.shots.filter((s) => filterSet.has(s.name)) : refManifest.shots;

  const { server, port } = await startStaticServer(PUBLIC_DIR);
  const { proc, browserWsUrl, userDataDir } = await launchChrome(cfg.chrome_bin);
  let cdp;
  try {
    const cdpPort = browserWsUrl.match(/127\.0\.0\.1:(\d+)/)[1];
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("No page target found");

    cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const consoleErrors = [];
    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") consoleErrors.push(p.args.map((a) => a.value || a.description).join(" "));
    });
    cdp.on("Runtime.exceptionThrown", (p) => {
      consoleErrors.push(p.exceptionDetails.text + " " + (p.exceptionDetails.exception?.description || ""));
    });

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });

    const initInfo = await cdp.eval(`(async () => {
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        const root = document.getElementById("map-root");
        const fm = root && root.__factoryMap;
        if (fm && fm.renderer && fm.store) {
          const r = fm.renderer;
          const hasLazy = Boolean(r.pageManager || typeof r.isSettled === "function");
          const eOk = hasLazy || (r.entityPages.length > 0 && r.entityPages.every(Boolean));
          const iOk = r.iconPages.length > 0 && r.iconPages.every(Boolean);
          if (eOk && iOk && r.overviewImg) {
            const style = document.createElement("style");
            style.textContent = \`
              .topbar, .map-hud-bottom, #hover-tip, #search-pins-bar, #loading-overlay, #inspector { display: none !important; }
              html, body { margin: 0 !important; padding: 0 !important; width: 1024px !important; height: 768px !important; overflow: hidden !important; }
              #map-root, #map-stage { position: fixed !important; inset: 0 !important; width: 1024px !important; height: 768px !important; margin: 0 !important; padding: 0 !important; }
              #map-canvas, #map-overlay { width: 1024px !important; height: 768px !important; }
            \`;
            document.head.appendChild(style);
            await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
            r._resize();
            await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
            return {
              entityPages: r.entityPages.length,
              iconPages: r.iconPages.length,
              width: r.width,
              height: r.height,
              dpr: r.dpr,
              canvasW: r.canvas.width,
              canvasH: r.canvas.height,
              defaultLayers: { ...r.layers },
            };
          }
        }
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new Error("Timed out waiting for __factoryMap and atlases");
    })()`);

    const layerMode = cfg.layer_mode || "matched";
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const overrides = layerMode === "default"
        ? { alt: s.show_entity_info }
        : {
            alt: s.show_entity_info,
            power: true,
            circuits: true,
            stations: false,
            tags: false,
            status: true,
            players: false,
            inserterArrows: false,
            logistics: false,
            grid: false,
          };
      const res = await cdp.eval(`(async () => {
        const { renderer, store } = document.getElementById("map-root").__factoryMap;
        const layers = ${JSON.stringify(overrides)};
        for (const [k, v] of Object.entries(layers)) {
          if (k in renderer.layers) renderer.setLayer(k, v);
        }
        const beforeFrames = renderer.getPerfStats().baseFrames;
        renderer.setView(${s.x}, ${s.y}, ${s.ppt});
        const deadline = Date.now() + 30000;
        let stableCount = 0;
        let triggeredOnce = false;
        while (Date.now() < deadline) {
          await new Promise((r) => requestAnimationFrame(r));
          const stats = renderer.getPerfStats();
          const pending = stats.lastChunkStats ? stats.lastChunkStats.pending : -1;
          const loading = store.loadingRegions.size;
          const dirty = renderer._dirtyBase;
          const rendered = stats.baseFrames > beforeFrames;
          const settled = typeof renderer.isSettled === "function"
            ? renderer.isSettled()
            : (loading === 0 && pending === 0 && !dirty);
          if (settled && rendered) {
            stableCount++;
            if (stableCount === 2 && !triggeredOnce) {
              triggeredOnce = true;
              renderer.requestRender();
              stableCount = 0;
              continue;
            }
            if (stableCount >= 2 && triggeredOnce) break;
          } else {
            stableCount = 0;
          }
        }
        return { dataUrl: renderer.canvas.toDataURL("image/png") };
      })()`);
      const b64 = res.dataUrl.replace(/^data:image\/png;base64,/, "");
      fs.writeFileSync(path.join(OUT_DIR, s.file), Buffer.from(b64, "base64"));
    }

    fs.writeFileSync(
      path.join(OUT_DIR, "capture_summary.json"),
      JSON.stringify({ initInfo, consoleErrors, captured: shots.length, layerMode }, null, 2)
    );
  } finally {
    if (cdp) cdp.close();
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r) || setTimeout(r, 1500));
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
"""


def compute_ssim(ref_rgb: Image.Image, web_rgb: Image.Image) -> float:
    """Exact local 8x8-block SSIM in [0, 1] using Pillow float32 BOX downsampling."""
    x = ref_rgb.convert("L").convert("F")
    y = web_rgb.convert("L").convert("F")
    w, h = x.size
    bw, bh = max(1, w // 8), max(1, h // 8)
    box = Image.Resampling.BOX

    mu_x = x.resize((bw, bh), box)
    mu_y = y.resize((bw, bh), box)
    mu_x2 = ImageMath.lambda_eval(lambda a: a["a"] * a["a"], a=mu_x)
    mu_y2 = ImageMath.lambda_eval(lambda a: a["a"] * a["a"], a=mu_y)
    mu_xy = ImageMath.lambda_eval(lambda a: a["a"] * a["b"], a=mu_x, b=mu_y)

    x2 = ImageMath.lambda_eval(lambda a: a["a"] * a["a"], a=x).resize((bw, bh), box)
    y2 = ImageMath.lambda_eval(lambda a: a["a"] * a["a"], a=y).resize((bw, bh), box)
    xy = ImageMath.lambda_eval(lambda a: a["a"] * a["b"], a=x, b=y).resize((bw, bh), box)

    sig_x2 = ImageMath.lambda_eval(lambda a: a["a"] - a["b"], a=x2, b=mu_x2)
    sig_y2 = ImageMath.lambda_eval(lambda a: a["a"] - a["b"], a=y2, b=mu_y2)
    sig_xy = ImageMath.lambda_eval(lambda a: a["a"] - a["b"], a=xy, b=mu_xy)

    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2

    ssim_map = ImageMath.lambda_eval(
        lambda a: ((2.0 * a["mxy"] + c1) * (2.0 * a["sxy"] + c2))
        / ((a["mx2"] + a["my2"] + c1) * (a["sx2"] + a["sy2"] + c2)),
        mxy=mu_xy,
        sxy=sig_xy,
        mx2=mu_x2,
        my2=mu_y2,
        sx2=sig_x2,
        sy2=sig_y2,
    )
    vals = array.array("f")
    vals.frombytes(ssim_map.tobytes())
    if not vals:
        return 0.0
    return float(sum(vals) / len(vals))


def compare_images(ref_rgb: Image.Image, web_rgb: Image.Image) -> dict[str, Any]:
    """Compute exact RGB MAE, RMSE, local SSIM [0..1], high-diff fractions, and RGB/luma bias."""
    if ref_rgb.size != web_rgb.size:
        raise ValueError(f"Image size mismatch: {ref_rgb.size} vs {web_rgb.size}")

    diff = ImageChops.difference(ref_rgb, web_rgb)
    st_diff = ImageStat.Stat(diff)
    mae = sum(st_diff.mean) / 3.0
    rmse = math.sqrt(sum(v * v for v in st_diff.rms) / 3.0)

    dr, dg, db = diff.split()
    dmax = ImageChops.lighter(ImageChops.lighter(dr, dg), db)
    hist = dmax.histogram()
    total_px = ref_rgb.size[0] * ref_rgb.size[1]
    pct_gt20 = sum(hist[21:]) * 100.0 / total_px
    pct_gt40 = sum(hist[41:]) * 100.0 / total_px
    pct_gt80 = sum(hist[81:]) * 100.0 / total_px

    st_ref = ImageStat.Stat(ref_rgb)
    st_web = ImageStat.Stat(web_rgb)
    rgb_bias = [round(w - r, 2) for r, w in zip(st_ref.mean, st_web.mean)]
    luma_ref = ImageStat.Stat(ref_rgb.convert("L")).mean[0]
    luma_web = ImageStat.Stat(web_rgb.convert("L")).mean[0]
    ssim = compute_ssim(ref_rgb, web_rgb)

    return {
        "mae": round(mae, 3),
        "rmse": round(rmse, 3),
        "ssim": round(ssim, 4),
        "pct_gt20": round(pct_gt20, 2),
        "pct_gt40": round(pct_gt40, 2),
        "pct_gt80": round(pct_gt80, 2),
        "luma_ref": round(luma_ref, 2),
        "luma_web": round(luma_web, 2),
        "luma_bias": round(luma_web - luma_ref, 2),
        "rgb_bias": rgb_bias,
    }


def make_sbs_composite(
    ref: Image.Image,
    web: Image.Image,
    title_left: str,
    title_right: str,
    out_path: Path,
) -> None:
    w, h = ref.size
    bar = 32
    canvas = Image.new("RGB", (w * 2 + 4, h + bar), (18, 22, 28))
    canvas.paste(ref, (0, bar))
    canvas.paste(web, (w + 4, bar))
    draw = ImageDraw.Draw(canvas)
    draw.rectangle([w, 0, w + 3, h + bar], fill=(245, 158, 11))
    draw.text((12, 8), title_left, fill=(240, 245, 255))
    draw.text((w + 16, 8), title_right, fill=(240, 245, 255))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, optimize=False)


def capture_web_refshots(
    public_dir: Path,
    refshots_dir: Path,
    web_dir: Path,
    *,
    layer_mode: str = "matched",
    shot_names: list[str] | None = None,
    chrome_bin: str | None = None,
) -> dict[str, Any]:
    """Capture web-renderer PNGs matching `refshots_dir/refshots.json` via headless Chrome CDP."""
    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("node is required for web refshot capture")
    chrome = chrome_bin or shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
    if not chrome:
        raise RuntimeError("google-chrome or chromium is required for web refshot capture")

    web_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="fexp-bench-") as tmp:
        tmp_path = Path(tmp)
        script_path = tmp_path / "capture.mjs"
        cfg_path = tmp_path / "cfg.json"
        script_path.write_text(_CAPTURE_MJS, encoding="utf-8")
        cfg_path.write_text(
            json.dumps(
                {
                    "public_dir": str(public_dir.resolve()),
                    "refshots_dir": str(refshots_dir.resolve()),
                    "web_dir": str(web_dir.resolve()),
                    "layer_mode": layer_mode,
                    "shot_names": shot_names or [],
                    "chrome_bin": chrome,
                }
            ),
            encoding="utf-8",
        )
        proc = subprocess.run([node_bin, str(script_path), str(cfg_path)], capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(f"Web capture failed ({proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

    summary_path = web_dir / "capture_summary.json"
    return json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.is_file() else {}


def run_benchmark(
    public_dir: Path,
    refshots_dir: Path,
    *,
    web_dir: Path | None = None,
    out_metrics: Path | None = None,
    baseline_metrics: Path | None = None,
    sbs_dir: Path | None = None,
    layer_mode: str = "matched",
    skip_capture: bool = False,
    shot_names: list[str] | None = None,
) -> dict[str, Any]:
    """Capture web renders and score them against ground-truth Factorio reference PNGs."""
    t0 = time.monotonic()
    refshots_dir = refshots_dir.resolve()
    web_out = (web_dir or (refshots_dir / ("web_default" if layer_mode == "default" else "web"))).resolve()
    capture_info: dict[str, Any] = {}
    if not skip_capture:
        capture_info = capture_web_refshots(
            public_dir=public_dir,
            refshots_dir=refshots_dir,
            web_dir=web_out,
            layer_mode=layer_mode,
            shot_names=shot_names,
        )

    manifest = json.loads((refshots_dir / "refshots.json").read_text(encoding="utf-8"))
    filter_set = set(shot_names) if shot_names else None
    shots = [s for s in manifest["shots"] if not filter_set or s["name"] in filter_set]

    records: list[dict[str, Any]] = []
    for s in shots:
        ref_path = refshots_dir / s["file"]
        web_path = web_out / s["file"]
        if not ref_path.is_file() or not web_path.is_file():
            continue
        ref_img = Image.open(ref_path).convert("RGB")
        web_img = Image.open(web_path).convert("RGB")
        m = compare_images(ref_img, web_img)
        rec = {
            "name": s["name"],
            "base": s["name"].rsplit("_z", 1)[0],
            "ppt": int(s["ppt"]),
            "alt": bool(s["show_entity_info"]),
            **m,
        }
        records.append(rec)
        if sbs_dir is not None and (s["ppt"] == 32.0 or not s["show_entity_info"] or s["ppt"] in (8.0, 4.0)):
            make_sbs_composite(
                ref_img,
                web_img,
                f"FACTORIO 2.1.25 REF: {s['name']}",
                f"WEB ({layer_mode}): MAE={m['mae']} SSIM={m['ssim']} >40={m['pct_gt40']}% bias={m['rgb_bias']}",
                sbs_dir / s["file"],
            )

    by_zoom: dict[str, dict[str, Any]] = {}
    for ppt in (64, 32, 16, 8, 4):
        sub = [r for r in records if r["ppt"] == ppt and r["alt"]]
        if not sub:
            continue
        by_zoom[f"z{ppt}"] = {
            "count": len(sub),
            "mae": round(sum(r["mae"] for r in sub) / len(sub), 3),
            "ssim": round(sum(r["ssim"] for r in sub) / len(sub), 4),
            "pct_gt40": round(sum(r["pct_gt40"] for r in sub) / len(sub), 2),
            "luma_bias": round(sum(r["luma_bias"] for r in sub) / len(sub), 2),
        }

    overall_mae = round(sum(r["mae"] for r in records) / len(records), 3) if records else 0.0
    overall_ssim = round(sum(r["ssim"] for r in records) / len(records), 4) if records else 0.0

    delta_summary: dict[str, Any] | None = None
    if baseline_metrics is not None and baseline_metrics.is_file():
        base_data = json.loads(baseline_metrics.read_text(encoding="utf-8"))
        base_list = base_data.get("shots") or base_data.get("matched") or []
        base_map = {r["name"]: r for r in base_list}
        deltas = []
        for r in records:
            b = base_map.get(r["name"])
            if b:
                deltas.append((r["mae"] - b["mae"], r["name"], b["mae"], r["mae"]))
        if deltas:
            deltas.sort()
            delta_summary = {
                "mean_mae_delta": round(sum(d[0] for d in deltas) / len(deltas), 3),
                "top_improvements": [
                    {"name": n, "before": bm, "after": am, "delta": round(d, 2)} for d, n, bm, am in deltas[:10]
                ],
                "top_regressions": [
                    {"name": n, "before": bm, "after": am, "delta": round(d, 2)} for d, n, bm, am in reversed(deltas[-5:])
                ],
            }

    payload = {
        "layer_mode": layer_mode,
        "elapsed_seconds": round(time.monotonic() - t0, 2),
        "capture": capture_info,
        "overall": {"count": len(records), "mae": overall_mae, "ssim": overall_ssim},
        "by_zoom": by_zoom,
        "delta": delta_summary,
        "shots": records,
    }
    if out_metrics is not None:
        out_metrics.parent.mkdir(parents=True, exist_ok=True)
        out_metrics.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return payload


_PERF_MJS = r"""
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));
const PUBLIC_DIR = path.resolve(cfg.public_dir);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".bin": "application/octet-stream",
  ".woff2": "font/woff2",
};

function startStaticServer(rootDir, trackerRef) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        let pathname = decodeURIComponent(u.pathname);
        if (pathname.endsWith("/")) pathname += "index.html";
        const filePath = path.resolve(rootDir, "." + pathname);
        if (!filePath.startsWith(rootDir)) {
          res.writeHead(403); res.end("Forbidden"); return;
        }
        const tr = trackerRef.current;
        if (tr) tr.onStart();
        fs.readFile(filePath, (err, data) => {
          if (err) {
            if (tr) tr.onDone(pathname, 0);
            res.writeHead(err.code === "ENOENT" ? 404 : 500);
            res.end(err.message);
            return;
          }
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-store",
          });
          res.end(data, () => {
            if (tr) tr.onDone(pathname, data.length);
          });
        });
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function launchChrome(chromeBin, width, height, dpr) {
  const userDataDir = fs.mkdtempSync("/tmp/factorio-web-perf-");
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    `--force-device-scale-factor=${dpr}`,
    "--enable-precise-memory-info",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-gpu-vsync",
    "about:blank",
  ];
  const proc = spawn(chromeBin, args, { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Timed out launching Chrome:\n" + stderr)), 20000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve({ proc, browserWsUrl: m[1], userDataDir }); }
    });
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}):\n${stderr}`)); });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", res);
      this.ws.addEventListener("error", rej);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        const hs = this.events.get(msg.method);
        if (hs) hs.forEach((fn) => fn(msg.params));
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, new Set());
    this.events.get(method).add(fn);
  }
  async eval(expression, awaitPromise = true) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error("JS exception: " + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result?.value;
  }
  close() { this.ws.close(); }
}

function classifyUrl(url) {
  if (/sprites-lod-\d+\.webp/i.test(url)) return "atlas_lod";
  if (/sprites-\d+\.webp/i.test(url)) return "atlas_hd";
  if (/icons-\d+\.webp/i.test(url)) return "icons";
  if (/overview\.webp/i.test(url)) return "overview";
  if (/\/r_-?\d+_-?\d+\.json/i.test(url)) return "regions";
  if (/\.json(\?|$)/i.test(url)) return "meta_json";
  if (/\.(js|mjs|css)(\?|$)/i.test(url)) return "js_css";
  return "other";
}

async function runProfile(port, profile, trackerRef) {
  const { name, width, height, dpr } = profile;
  const { proc, browserWsUrl, userDataDir } = await launchChrome(cfg.chrome_bin, width, height, dpr);
  let cdp;
  try {
    const cdpPort = browserWsUrl.match(/127\.0\.0\.1:(\d+)/)[1];
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("No page target found");

    cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });

    // Track exact HTTP bytes at the static server so fetches from BOTH page and Dedicated Web Workers are captured!
    const netBytes = {
      total: 0,
      atlas_hd: 0,
      atlas_lod: 0,
      icons: 0,
      overview: 0,
      regions: 0,
      meta_json: 0,
      js_css: 0,
      other: 0,
    };
    const netCounts = { atlas_hd: 0, atlas_lod: 0, regions: 0 };
    let lastNetAt = Date.now();
    let inFlightNet = 0;

    trackerRef.current = {
      onStart() {
        inFlightNet++;
        lastNetAt = Date.now();
      },
      onDone(url, bytes) {
        inFlightNet = Math.max(0, inFlightNet - 1);
        lastNetAt = Date.now();
        if (bytes <= 0) return;
        const cat = classifyUrl(url);
        netBytes.total += bytes;
        netBytes[cat] = (netBytes[cat] || 0) + bytes;
        if (cat in netCounts) netCounts[cat]++;
      },
    };

    const consoleErrors = [];
    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") consoleErrors.push(p.args.map((a) => a.value || a.description).join(" "));
    });
    cdp.on("Runtime.exceptionThrown", (p) => {
      consoleErrors.push(p.exceptionDetails.text + " " + (p.exceptionDetails.exception?.description || ""));
    });

    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });

    const tNavStart = Date.now();
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });

    // Wait for overviewImg ready at Map View
    await cdp.eval(`(async () => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const root = document.getElementById("map-root");
        const fm = root && root.__factoryMap;
        if (fm && fm.renderer && fm.renderer.overviewImg) {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return true;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for overviewImg");
    })()`);
    const coldMapReadyMs = Date.now() - tNavStart;

    // Give background requests up to 1.5s (or until network idles for 300ms) to measure Map View download footprint
    const mapWaitDeadline = Date.now() + 1500;
    while (Date.now() < mapWaitDeadline) {
      if (inFlightNet === 0 && Date.now() - lastNetAt > 300) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const coldMapNetMB = {
      total: Number((netBytes.total / (1024 * 1024)).toFixed(2)),
      atlas_hd: Number((netBytes.atlas_hd / (1024 * 1024)).toFixed(2)),
      atlas_lod: Number((netBytes.atlas_lod / (1024 * 1024)).toFixed(2)),
      atlas_total: Number(((netBytes.atlas_hd + netBytes.atlas_lod) / (1024 * 1024)).toFixed(2)),
      hd_pages: netCounts.atlas_hd,
      lod_pages: netCounts.atlas_lod,
    };

    // Hide HUD and size viewport cleanly, install lightweight instrumentation
    await cdp.eval(`(async () => {
      const { renderer } = document.getElementById("map-root").__factoryMap;
      const style = document.createElement("style");
      style.textContent = \`
        .topbar, .map-hud-bottom, #hover-tip, #search-pins-bar, #loading-overlay, #inspector { display: none !important; }
        html, body { margin: 0 !important; padding: 0 !important; width: ${width}px !important; height: ${height}px !important; overflow: hidden !important; }
        #map-root, #map-stage { position: fixed !important; inset: 0 !important; width: ${width}px !important; height: ${height}px !important; margin: 0 !important; padding: 0 !important; }
        #map-canvas, #map-overlay { width: ${width}px !important; height: ${height}px !important; }
      \`;
      document.head.appendChild(style);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      renderer._resize();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const cc = renderer.chunkCache;
      const counters = {
        drawSpriteMs: 0,
        drawDecoMs: 0,
        tintMaskMs: 0,
        terrainMs: 0,
        mip2Misses: 0,
        tintMisses: 0,
        workerTintBase: 0,
      };
      window.__perfCounters = counters;
      window.__resetPerfCounters = () => {
        counters.drawSpriteMs = 0;
        counters.drawDecoMs = 0;
        counters.tintMaskMs = 0;
        counters.terrainMs = 0;
        counters.mip2Misses = 0;
        counters.tintMisses = 0;
        counters.workerTintBase = renderer._workerStats ? (renderer._workerStats.tintMisses || 0) : 0;
      };
      window.__getTintMisses = () => {
        if (renderer._useWorker && renderer._workerStats) {
          return Math.max(0, (renderer._workerStats.tintMisses || 0) - counters.workerTintBase);
        }
        return counters.tintMisses;
      };

      if (cc) {
        if (typeof cc._drawSprite === "function") {
          const orig = cc._drawSprite.bind(cc);
          cc._drawSprite = function(...args) {
            const t0 = performance.now();
            const r = orig(...args);
            counters.drawSpriteMs += performance.now() - t0;
            return r;
          };
        }
        if (typeof cc._drawDecoratives === "function") {
          const orig = cc._drawDecoratives.bind(cc);
          cc._drawDecoratives = function(...args) {
            const t0 = performance.now();
            const r = orig(...args);
            counters.drawDecoMs += performance.now() - t0;
            return r;
          };
        }
        if (typeof cc._getTintedMask === "function") {
          const orig = cc._getTintedMask.bind(cc);
          cc._getTintedMask = function(...args) {
            const beforeMiss = typeof cc._tintCacheMisses === "number" ? cc._tintCacheMisses : -1;
            const t0 = performance.now();
            const r = orig(...args);
            counters.tintMaskMs += performance.now() - t0;
            if (beforeMiss >= 0) {
              if (cc._tintCacheMisses > beforeMiss) counters.tintMisses++;
            } else if (r) {
              counters.tintMisses++;
            }
            return r;
          };
        }
        if (typeof cc._getPageMip2 === "function") {
          const orig = cc._getPageMip2.bind(cc);
          cc._getPageMip2 = function(pageIdx, page) {
            const had = cc._pageMip2 && cc._pageMip2.has(pageIdx);
            const r = orig(pageIdx, page);
            if (!had && r) counters.mip2Misses++;
            return r;
          };
        }
        if (cc.terrain && typeof cc.terrain.paintChunk === "function") {
          const orig = cc.terrain.paintChunk.bind(cc.terrain);
          cc.terrain.paintChunk = function(...args) {
            const t0 = performance.now();
            const r = orig(...args);
            counters.terrainMs += performance.now() - t0;
            return r;
          };
        }
      }

      window.__sampleVram = () => {
        const stats = renderer.getPerfStats();
        const chunkMB = stats.vramMB || 0;
        let atlasBytes = 0;
        if (typeof stats.atlasVramMB === "number") {
          atlasBytes = stats.atlasVramMB * 1024 * 1024;
        } else {
          const countArr = (arr) => {
            if (!arr) return;
            for (let i = 0; i < arr.length; i++) {
              const img = arr[i];
              if (!img) continue;
              const w = img.naturalWidth || img.width || 0;
              const h = img.naturalHeight || img.height || 0;
              atlasBytes += w * h * 4;
            }
          };
          countArr(renderer.entityPages);
          countArr(renderer.entityLodPages);
          countArr(renderer.iconPages);
          if (renderer.overviewImg) {
            const w = renderer.overviewImg.naturalWidth || renderer.overviewImg.width || 0;
            const h = renderer.overviewImg.naturalHeight || renderer.overviewImg.height || 0;
            atlasBytes += w * h * 4;
          }
          if (cc && cc._pageMip2) {
            for (const m of cc._pageMip2.values()) {
              if (m && m.width && m.height) atlasBytes += m.width * m.height * 4;
            }
          }
          if (cc && cc._maskTintCache) {
            for (const e of cc._maskTintCache.values()) {
              if (e && e.canvas) atlasBytes += (e.canvas.width || 0) * (e.canvas.height || 0) * 4;
            }
          }
        }
        const atlasMB = Number((atlasBytes / (1024 * 1024)).toFixed(2));
        const jsHeapMB = performance.memory
          ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2))
          : null;
        return {
          chunkMB,
          atlasMB,
          totalMB: Number((chunkMB + atlasMB).toFixed(2)),
          jsHeapMB,
        };
      };

      window.__isSettled = () => {
        if (typeof renderer.isSettled === "function") return renderer.isSettled();
        const stats = renderer.getPerfStats();
        const pending = stats.lastChunkStats ? stats.lastChunkStats.pending : -1;
        const loading = document.getElementById("map-root").__factoryMap.store.loadingRegions.size;
        return loading === 0 && pending === 0 && !renderer._dirtyBase;
      };

      window.__waitSettled = async (timeoutMs = 30000) => {
        const deadline = Date.now() + timeoutMs;
        let stable = 0;
        const frames = [];
        const tWall0 = performance.now();
        let prevBaseFrames = renderer.getPerfStats().baseFrames;
        let firstSpriteMs = null;
        while (Date.now() < deadline) {
          await new Promise((r) => requestAnimationFrame(r));
          const stats = renderer.getPerfStats();
          if (stats.baseFrames > prevBaseFrames) {
            prevBaseFrames = stats.baseFrames;
            const fms = (stats.lastBaseMs || 0) + (stats.lastOverlayMs || 0);
            frames.push(fms);
            if (firstSpriteMs === null && stats.lastChunkStats && (stats.lastChunkStats.hits + stats.lastChunkStats.builtNow > 0)) {
              firstSpriteMs = performance.now() - tWall0;
            }
          }
          if (window.__isSettled()) {
            stable++;
            if (stable >= 2) break;
          } else {
            stable = 0;
          }
        }
        const wallMs = performance.now() - tWall0;
        const sorted = frames.slice().sort((a, b) => a - b);
        const pct = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
        const cs = renderer.getPerfStats().lastChunkStats || {};
        return {
          wallMs: Number(wallMs.toFixed(1)),
          firstSpriteMs: firstSpriteMs !== null ? Number(firstSpriteMs.toFixed(1)) : null,
          frames: frames.length,
          p50Ms: Number(pct(0.5).toFixed(2)),
          p95Ms: Number(pct(0.95).toFixed(2)),
          maxMs: Number((sorted.length ? sorted[sorted.length - 1] : 0).toFixed(2)),
          gt16ms: frames.filter((x) => x > 16.6).length,
          visibleChunks: cs.visibleCount || 0,
          tierId: cs.tierId ?? -1,
          vram: window.__sampleVram(),
        };
      };
    })()`);

    // Step 1: Cold transition to hub_z8 (first sprite view)
    const coldSprite = await cdp.eval(`(async () => {
      const { renderer } = document.getElementById("map-root").__factoryMap;
      renderer.setView(-8, -6, 8);
      return await window.__waitSettled(45000);
    })()`);
    const coldSpriteNetMB = {
      total: Number((netBytes.total / (1024 * 1024)).toFixed(2)),
      atlas_hd: Number((netBytes.atlas_hd / (1024 * 1024)).toFixed(2)),
      atlas_lod: Number((netBytes.atlas_lod / (1024 * 1024)).toFixed(2)),
      atlas_total: Number(((netBytes.atlas_hd + netBytes.atlas_lod) / (1024 * 1024)).toFixed(2)),
      regions: Number((netBytes.regions / (1024 * 1024)).toFixed(2)),
      hd_pages: netCounts.atlas_hd,
      lod_pages: netCounts.atlas_lod,
    };

    // Wait for eager legacy atlases (if Phase 0-2 eager loading is active) so warm settle tests are clean
    await cdp.eval(`(async () => {
      const { renderer } = document.getElementById("map-root").__factoryMap;
      if (typeof renderer.isSettled === "function") return;
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        const eOk = renderer.entityPages.length > 0 && renderer.entityPages.every(Boolean);
        const iOk = renderer.iconPages.length > 0 && renderer.iconPages.every(Boolean);
        if (eOk && iOk) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    })()`);

    const peak = { chunkMB: 0, atlasMB: 0, totalMB: 0, jsHeapMB: 0 };
    const recordPeak = (v) => {
      if (!v) return;
      if (v.chunkMB > peak.chunkMB) peak.chunkMB = v.chunkMB;
      if (v.atlasMB > peak.atlasMB) peak.atlasMB = v.atlasMB;
      if (v.totalMB > peak.totalMB) peak.totalMB = v.totalMB;
      if (v.jsHeapMB && v.jsHeapMB > peak.jsHeapMB) peak.jsHeapMB = v.jsHeapMB;
    };
    recordPeak(coldSprite.vram);

    // Step 2: Settle views (pre-warm regions/atlases for each view, then clear chunk cache and time cold bake settle)
    const settleSpecs = [
      { name: "hub_z4", x: -8, y: -6, ppt: 4 },
      { name: "hub_z8", x: -8, y: -6, ppt: 8 },
      { name: "hub_z16", x: -8, y: -6, ppt: 16 },
      { name: "hub_z32", x: -8, y: -6, ppt: 32 },
      { name: "mall_z16", x: -302, y: 206, ppt: 16 },
      { name: "forest_z8", x: 268, y: -1008.5, ppt: 8 },
      { name: "forest_z16", x: 268, y: -1008.5, ppt: 16 },
      { name: "shore_z8", x: 434, y: -922, ppt: 8 },
    ];
    const settleResults = {};
    for (const sp of settleSpecs) {
      const r = await cdp.eval(`(async () => {
        const { renderer } = document.getElementById("map-root").__factoryMap;
        // Pre-warm regions & needed atlas pages for this camera
        renderer.setView(${sp.x}, ${sp.y}, ${sp.ppt});
        await window.__waitSettled(30000);
        // Clear chunk cache + mip2/tint caches to time repeatable bake settle
        if (typeof renderer.clearChunkCache === "function") {
          await renderer.clearChunkCache();
        } else if (renderer.chunkCache) {
          renderer.chunkCache.clear();
        }
        window.__resetPerfCounters();
        renderer.setView(${sp.x}, ${sp.y}, ${sp.ppt});
        const res = await window.__waitSettled(30000);
        res.subsystems = {
          drawSpriteMs: Number(window.__perfCounters.drawSpriteMs.toFixed(1)),
          drawDecoMs: Number(window.__perfCounters.drawDecoMs.toFixed(1)),
          tintMaskMs: Number(window.__perfCounters.tintMaskMs.toFixed(1)),
          terrainMs: Number(window.__perfCounters.terrainMs.toFixed(1)),
          mip2Misses: window.__perfCounters.mip2Misses,
          tintMisses: window.__getTintMisses(),
        };
        return res;
      })()`);
      recordPeak(r.vram);
      settleResults[sp.name] = r;
    }

    // Step 3: 30-step interactive forest pan at z12
    const forestPan = await cdp.eval(`(async () => {
      const { renderer } = document.getElementById("map-root").__factoryMap;
      renderer.setView(268, -1008.5, 12);
      await window.__waitSettled(30000);
      window.__resetPerfCounters();
      const frameMs = [];
      let prevFrames = renderer.getPerfStats().baseFrames;
      for (let i = 0; i < 30; i++) {
        renderer._lastInputAt = performance.now();
        renderer.camX += 3.0;
        renderer.camY += 1.5;
        renderer._notifyCamera();
        renderer.requestRender();
        await new Promise((r) => requestAnimationFrame(r));
        const st = renderer.getPerfStats();
        if (st.baseFrames > prevFrames) {
          prevFrames = st.baseFrames;
          frameMs.push((st.lastBaseMs || 0) + (st.lastOverlayMs || 0));
        } else {
          frameMs.push(0);
        }
      }
      const postSettle = await window.__waitSettled(30000);
      const sorted = frameMs.slice().sort((a, b) => a - b);
      const pct = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
      return {
        steps: frameMs.length,
        p50Ms: Number(pct(0.5).toFixed(2)),
        p95Ms: Number(pct(0.95).toFixed(2)),
        maxMs: Number((sorted.length ? sorted[sorted.length - 1] : 0).toFixed(2)),
        gt16ms: frameMs.filter((x) => x > 16.6).length,
        postSettleWallMs: postSettle.wallMs,
        mip2Misses: window.__perfCounters.mip2Misses,
        tintMisses: window.__getTintMisses(),
        vram: window.__sampleVram(),
      };
    })()`);
    recordPeak(forestPan.vram);

    // Step 4: 30-step interactive zoom sweep z4 -> z64 at hub
    const zoomSweep = await cdp.eval(`(async () => {
      const { renderer } = document.getElementById("map-root").__factoryMap;
      renderer.setView(-8, -6, 4);
      await window.__waitSettled(30000);
      window.__resetPerfCounters();
      const factor = Math.pow(16, 1 / 30);
      const frameMs = [];
      let prevFrames = renderer.getPerfStats().baseFrames;
      for (let i = 0; i < 30; i++) {
        renderer.zoomBy(factor);
        await new Promise((r) => requestAnimationFrame(r));
        const st = renderer.getPerfStats();
        if (st.baseFrames > prevFrames) {
          prevFrames = st.baseFrames;
          frameMs.push((st.lastBaseMs || 0) + (st.lastOverlayMs || 0));
        } else {
          frameMs.push(0);
        }
      }
      const postSettle = await window.__waitSettled(30000);
      const sorted = frameMs.slice().sort((a, b) => a - b);
      const pct = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
      return {
        steps: frameMs.length,
        p50Ms: Number(pct(0.5).toFixed(2)),
        p95Ms: Number(pct(0.95).toFixed(2)),
        maxMs: Number((sorted.length ? sorted[sorted.length - 1] : 0).toFixed(2)),
        gt16ms: frameMs.filter((x) => x > 16.6).length,
        postSettleWallMs: postSettle.wallMs,
        mip2Misses: window.__perfCounters.mip2Misses,
        tintMisses: window.__getTintMisses(),
        vram: window.__sampleVram(),
      };
    })()`);
    recordPeak(zoomSweep.vram);

    const sessionNetMB = {
      total: Number((netBytes.total / (1024 * 1024)).toFixed(2)),
      atlas_hd: Number((netBytes.atlas_hd / (1024 * 1024)).toFixed(2)),
      atlas_lod: Number((netBytes.atlas_lod / (1024 * 1024)).toFixed(2)),
      atlas_total: Number(((netBytes.atlas_hd + netBytes.atlas_lod) / (1024 * 1024)).toFixed(2)),
      regions: Number((netBytes.regions / (1024 * 1024)).toFixed(2)),
      icons: Number((netBytes.icons / (1024 * 1024)).toFixed(2)),
      hd_pages: netCounts.atlas_hd,
      lod_pages: netCounts.atlas_lod,
      region_files: netCounts.regions,
    };

    return {
      profile: { name, width, height, dpr },
      cold_map: { ready_ms: coldMapReadyMs, download_mb: coldMapNetMB },
      cold_first_sprite: { ...coldSprite, download_mb: coldSpriteNetMB },
      settle: settleResults,
      forest_pan_z12: forestPan,
      zoom_sweep_z4_z64: zoomSweep,
      session_download_mb: sessionNetMB,
      peak_memory: peak,
      console_errors: consoleErrors,
    };
  } finally {
    trackerRef.current = null;
    if (cdp) cdp.close();
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r) || setTimeout(r, 1500));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function main() {
  const trackerRef = { current: null };
  const { server, port } = await startStaticServer(PUBLIC_DIR, trackerRef);
  try {
    const results = {};
    for (const prof of cfg.profiles) {
      results[prof.name] = await runProfile(port, prof, trackerRef);
    }
    fs.writeFileSync(cfg.out_path, JSON.stringify({ profiles: results }, null, 2));
  } finally {
    server.close();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
"""


DEFAULT_PERF_PROFILES: tuple[dict[str, Any], ...] = (
    {"name": "dpr1", "width": 1280, "height": 800, "dpr": 1},
    {"name": "dpr2", "width": 1440, "height": 900, "dpr": 2},
)


def run_perf_benchmark(
    public_dir: Path,
    *,
    out_metrics: Path | None = None,
    profiles: list[dict[str, Any]] | None = None,
    chrome_bin: str | None = None,
) -> dict[str, Any]:
    """Run repeatable headless-Chrome performance & VRAM benchmarks over `public_dir`."""
    t0 = time.monotonic()
    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("node is required for perf benchmark")
    chrome = chrome_bin or shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
    if not chrome:
        raise RuntimeError("google-chrome or chromium is required for perf benchmark")

    use_profiles = profiles if profiles else [dict(p) for p in DEFAULT_PERF_PROFILES]
    with tempfile.TemporaryDirectory(prefix="fexp-perf-") as tmp:
        tmp_path = Path(tmp)
        script_path = tmp_path / "perf.mjs"
        cfg_path = tmp_path / "cfg.json"
        out_path = tmp_path / "out.json"
        script_path.write_text(_PERF_MJS, encoding="utf-8")
        cfg_path.write_text(
            json.dumps(
                {
                    "public_dir": str(public_dir.resolve()),
                    "profiles": use_profiles,
                    "chrome_bin": chrome,
                    "out_path": str(out_path),
                }
            ),
            encoding="utf-8",
        )
        proc = subprocess.run([node_bin, str(script_path), str(cfg_path)], capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(f"Perf benchmark failed ({proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        payload = json.loads(out_path.read_text(encoding="utf-8"))

    payload["elapsed_seconds"] = round(time.monotonic() - t0, 2)
    if out_metrics is not None:
        out_metrics.parent.mkdir(parents=True, exist_ok=True)
        out_metrics.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return payload
