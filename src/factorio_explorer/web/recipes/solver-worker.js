/* Classic Web Worker running HiGHS WASM and SolverCore off the UI thread. */
"use strict";

let db = null;
let highs = null;
let initPromise = null;
let blueprintCompilerUrl = null;

async function initializeWorker(payload) {
  const { solverCoreUrl, highsJsUrl, highsWasmUrl, prototypes, saveState } = payload;
  if (payload.blueprintCompilerUrl) {
    blueprintCompilerUrl = payload.blueprintCompilerUrl;
  }
  if (!self.SolverCore) {
    importScripts(solverCoreUrl);
  }
  if (!highs) {
    if (typeof self.Module !== "function") {
      importScripts(highsJsUrl);
    }
    highs = await self.Module({
      locateFile: () => highsWasmUrl,
      print: () => {},
      printErr: () => {},
    });
  }
  db = self.SolverCore.indexGameData(prototypes, saveState);
  return {
    highsVersion: highs.version ? highs.version.string : "unknown",
    itemCount: db.items.size,
    recipeCount: db.recipes.size,
  };
}

self.onmessage = async function (ev) {
  const msg = ev.data || {};
  const { id, type, payload } = msg;

  try {
    if (type === "init") {
      initPromise = initializeWorker(payload);
      const info = await initPromise;
      self.postMessage({ id, ok: true, result: info });
      return;
    }

    if (initPromise) {
      await initPromise;
    }
    if (!db || !highs) {
      throw new Error("Solver worker is not initialized");
    }

    if (type === "reachableTargets") {
      const ctx = self.SolverCore.createTechContext(db, payload.techSpec);
      const excluded = new Set(payload.excludedRecipes || []);
      const targets = self.SolverCore.computeReachableTargets(db, ctx, payload.inputKey, excluded);
      self.postMessage({ id, ok: true, result: { targets } });
      return;
    }

    if (type === "craftableTargets") {
      const ctx = self.SolverCore.createTechContext(db, payload.techSpec);
      const excluded = new Set(payload.excludedRecipes || []);
      const result = self.SolverCore.computeCraftableTargets(db, ctx, excluded);
      self.postMessage({ id, ok: true, result });
      return;
    }

    if (type === "discoverMilestones") {
      const targetFocus = [
        ...(payload.expandedItems || []),
        ...(payload.extractedItems || []),
      ];
      const result =
        payload.mode === "target"
          ? self.SolverCore.discoverTargetMilestones(db, payload.targetKey, targetFocus)
          : self.SolverCore.discoverMilestones(db, payload.inputKey, payload.targetKey);
      self.postMessage({ id, ok: true, result });
      return;
    }

    if (type === "solve") {
      const t0 = performance.now();
      const solution = self.SolverCore.solveChain(db, highs, payload);
      const elapsedMs = performance.now() - t0;
      self.postMessage({ id, ok: true, result: { solution, elapsedMs } });
      return;
    }

    if (type === "compareMilestones") {
      const { milestones, baseConfig } = payload;
      const rows = [];
      for (const ms of milestones || []) {
        const sol = self.SolverCore.solveChain(db, highs, {
          ...baseConfig,
          techSpec: ms.techSpec,
        });
        rows.push({
          milestoneId: ms.id,
          milestoneLabel: ms.label,
          solution: sol,
        });
      }
      self.postMessage({ id, ok: true, result: { rows } });
      return;
    }

    if (type === "compileBlueprint") {
      const url = (payload && payload.blueprintCompilerUrl) || blueprintCompilerUrl;
      if (!self.BlueprintCompiler) {
        if (!url) {
          throw new Error("Blueprint compiler URL is not configured");
        }
        importScripts(url);
      }
      const t0 = performance.now();
      const blueprint = self.BlueprintCompiler.compileBlueprint(
        db,
        payload.solution,
        payload.options || {}
      );
      const elapsedMs = performance.now() - t0;
      self.postMessage({ id, ok: true, result: { blueprint, elapsedMs } });
      return;
    }

    throw new Error(`Unknown worker message type: ${type}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
