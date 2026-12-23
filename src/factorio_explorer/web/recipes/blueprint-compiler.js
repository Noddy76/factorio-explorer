/* Split-Bus Blueprint Compiler & Structural Verifier for Factorio Explorer Flow Builder.
 *
 * Pure deterministic JavaScript (classic script attaching `root.BlueprintCompiler`), runnable in
 * both the Flow Builder Web Worker (`importScripts`) and Node.js test harnesses.
 *
 * Compiles a solved Current-Save-Tech Flow Builder graph into a tile-accurate Factorio 2.1
 * Split-Bus layout (`BlueprintIR`) with:
 *   - Site-dependent extractors (`mining-drill`, `offshore-pump`) as labeled external bus intake stubs
 *   - Real machine footprints & Factorio 2.1 fluid-box `(dir, mirror)` port binding (incl. 3-/4-sided ports)
 *   - Burner fuel + burnt-result (`ash`) handling and fluid-energy-source port plumbing
 *   - Zero-mix horizontal pipe manifolds & 2-tile-spaced pipe bus trunks
 *   - 4-belt-2-gap Factorio main-bus spine with underground crossings, splitters & recycled priority splitters
 *   - Half-belt 2-to-1 side-loading mergers, sub-row wrapping for wide/bulk builds, & 100% power coverage
 *   - Built-in Structural Verifier checking collisions, fluid isolation, underground reach, fluid ports, & power
 */
(function (root) {
  "use strict";

  const DIR_VEC = {
    0: [0, -1],
    4: [1, 0],
    8: [0, 1],
    12: [-1, 0],
  };

  const OPP_DIR = { 0: 8, 4: 12, 8: 0, 12: 4 };
  const DIR_BIT = { 0: 1, 4: 2, 8: 4, 12: 8 };
  const CARDINALS = [0, 4, 8, 12];

  const EXTRACTOR_TYPES = new Set(["mining-drill", "offshore-pump"]);
  const BUILDABLE_KINDS = new Set(["recipe", "void", "power"]);

  function tileKey(gx, gy) {
    return `${gx},${gy}`;
  }

  function rotateOffset(px, py, dir) {
    const d4 = ((dir || 0) / 4) & 3;
    if (d4 === 0) return [px, py];
    if (d4 === 1) return [-py, px];
    if (d4 === 2) return [-px, -py];
    return [py, -px];
  }

  function transformFluidConn(conn, ex, ey, ed, mirror) {
    const d4 = ((ed || 0) / 4) & 3;
    let rx, ry;
    if (conn.length >= 4 && Array.isArray(conn[3]) && conn[3].length >= 4) {
      rx = conn[3][d4][0];
      ry = conn[3][d4][1];
    } else {
      const r = rotateOffset(conn[0], conn[1], ed);
      rx = r[0];
      ry = r[1];
    }
    let outDir = (Math.floor(((conn[2] || 0) + ed) % 16 / 4) * 4 + 16) % 16;
    if (mirror) {
      if (d4 % 2 === 0) {
        rx = -rx;
        if (outDir === 4) outDir = 12;
        else if (outDir === 12) outDir = 4;
      } else {
        ry = -ry;
        if (outDir === 0) outDir = 8;
        else if (outDir === 8) outDir = 0;
      }
    }
    const px = ex + rx;
    const py = ey + ry;
    const dv = DIR_VEC[outDir] || [0, -1];
    const tx = px + dv[0];
    const ty = py + dv[1];
    return {
      portX: Math.floor(px),
      portY: Math.floor(py),
      extX: Math.floor(tx),
      extY: Math.floor(ty),
      dir: outDir,
    };
  }

  function rotatedDims(tw, th, dir) {
    const d4 = ((dir || 0) / 4) & 3;
    return d4 % 2 === 1 ? { rotW: th, rotH: tw } : { rotW: tw, rotH: th };
  }

  // ---------------------------------------------------------------------------
  // Logistics catalog resolution (strictly unlocked tiers in Current Save Tech)
  // ---------------------------------------------------------------------------

  const FALLBACK_LOGISTICS = {
    belts: {
      "transport-belt": { n: "transport-belt", l: "Transport belt", sp: 15, i: null },
    },
    undergrounds: {
      "underground-belt": { n: "underground-belt", l: "Underground belt", sp: 15, md: 9, i: null },
    },
    splitters: {
      splitter: { n: "splitter", l: "Splitter", sp: 15, tw: 2, th: 1, i: null },
    },
    inserters: {
      inserter: { n: "inserter", l: "Inserter", px: 0, py: -1, ix: 0, iy: 1.2, rs: 0.02, ex: 0.035, fc: 2, es: "electric", i: null },
      "fast-inserter": { n: "fast-inserter", l: "Fast inserter", px: 0, py: -1, ix: 0, iy: 1.2, rs: 0.04, ex: 0.1, fc: 4, es: "electric", i: null },
      "long-handed-inserter": { n: "long-handed-inserter", l: "Long-handed inserter", px: 0, py: -2, ix: 0, iy: 2.2, rs: 0.02, ex: 0.05, fc: 3, es: "electric", i: null },
    },
    pipes: {
      pipe: { n: "pipe", l: "Pipe", cc: ["default"], i: null },
    },
    pipe_undergrounds: {
      "pipe-to-ground": { n: "pipe-to-ground", l: "Pipe to ground", md: 10, cc: ["default"], i: null },
    },
    poles: {
      "small-electric-pole": { n: "small-electric-pole", l: "Small electric pole", tw: 1, th: 1, sad: 2.5, mwd: 7.5, i: null },
      "medium-electric-pole": { n: "medium-electric-pole", l: "Medium electric pole", tw: 1, th: 1, sad: 3.5, mwd: 9, i: null },
    },
  };

  function getUnlockedLogisticsOptions(db) {
    const rawLog = (db && db.proto && db.proto.logistics) || {};
    const unlockedSet = new Set((db && db.saveState && db.saveState.unlocked_logistics) || []);
    const filterMap = (bucketName) => {
      const src = rawLog[bucketName] || {};
      const allEntries = Object.values(src);
      if (!allEntries.length) {
        return Object.values(FALLBACK_LOGISTICS[bucketName] || {});
      }
      if (unlockedSet.size === 0) return allEntries;
      const unlocked = allEntries.filter((e) => unlockedSet.has(e.n));
      return unlocked.length ? unlocked : allEntries.slice(0, 1);
    };

    const belts = filterMap("belts").sort((a, b) => (a.sp || 15) - (b.sp || 15));
    const undergrounds = filterMap("undergrounds").sort((a, b) => (a.sp || 15) - (b.sp || 15));
    const splitters = filterMap("splitters").sort((a, b) => (a.sp || 15) - (b.sp || 15));
    const inserters = filterMap("inserters");
    const pipes = filterMap("pipes");
    const pipeUndergrounds = filterMap("pipe_undergrounds").sort((a, b) => (a.md || 10) - (b.md || 10));
    const poles = filterMap("poles").sort((a, b) => (a.sad || 2.5) - (b.sad || 2.5));

    // Build pipe tiers pairing each pipe-to-ground with its compatible straight pipe
    const pipeTiers = pipeUndergrounds.map((ug) => {
      const ugCats = new Set(ug.cc || ["default"]);
      const matchedPipe =
        pipes.find((p) => (p.cc || ["default"]).some((c) => ugCats.has(c))) ||
        pipes[0] ||
        FALLBACK_LOGISTICS.pipes.pipe;
      return {
        id: ug.n,
        label: ug.l || ug.n,
        pipe: matchedPipe,
        underground: ug,
        maxDistance: ug.md || 10,
      };
    });

    // Pair belts with matching speed underground & splitter
    const beltTiers = belts.map((b) => {
      const matchedUg =
        undergrounds.find((u) => Math.abs((u.sp || 15) - (b.sp || 15)) < 0.1) ||
        undergrounds[0] ||
        FALLBACK_LOGISTICS.undergrounds["underground-belt"];
      const matchedSp =
        splitters.find((s) => Math.abs((s.sp || 15) - (b.sp || 15)) < 0.1) ||
        splitters[0] ||
        FALLBACK_LOGISTICS.splitters.splitter;
      return {
        id: b.n,
        label: b.l || b.n,
        speed: b.sp || 15,
        belt: b,
        underground: matchedUg,
        splitter: matchedSp,
      };
    });

    return { beltTiers, pipeTiers, poles, inserters };
  }

  function selectLogistics(db, options) {
    const opts = options || {};
    const avail = getUnlockedLogisticsOptions(db);

    const beltTier =
      (opts.beltTier && avail.beltTiers.find((t) => t.id === opts.beltTier)) ||
      avail.beltTiers[avail.beltTiers.length - 1];

    // Prefer niobium pipe if unlocked and not overridden? Actually prefer highest reach unlocked pipe tier
    // (or default pipe if user chooses). Defaulting to standard pipe if reach <= 10 is fine, or niobium if unlocked!
    const pipeTier =
      (opts.pipeTier && avail.pipeTiers.find((t) => t.id === opts.pipeTier)) ||
      avail.pipeTiers.find((t) => t.id === "pipe-to-ground") ||
      avail.pipeTiers[avail.pipeTiers.length - 1];

    // Pick best distribution pole (prefer 1x1 medium-electric-pole > substation > small-electric-pole, avoiding big-electric-pole unless only option)
    const distPoles = avail.poles.filter((p) => p.n !== "big-electric-pole");
    const poleCandidates = distPoles.length ? distPoles : avail.poles;
    const pole =
      (opts.poleTier && avail.poles.find((p) => p.n === opts.poleTier)) ||
      poleCandidates.find((p) => p.n === "medium-electric-pole") ||
      poleCandidates.find((p) => p.n === "substation") ||
      poleCandidates[poleCandidates.length - 1] ||
      FALLBACK_LOGISTICS.poles["medium-electric-pole"];

    // Short inserter (reach ~1): prefer fast-inserter > bulk-inserter > inserter > burner-inserter
    const shortCandidates = avail.inserters.filter(
      (ins) => Math.abs(ins.py || -1) <= 1.15 && Math.abs(ins.iy || 1.2) <= 1.35
    );
    const shortElectric = shortCandidates.filter((ins) => ins.es === "electric");
    const shortPool = shortElectric.length ? shortElectric : shortCandidates;
    const shortInserter =
      (opts.inserterTier && shortPool.find((ins) => ins.n === opts.inserterTier)) ||
      shortPool.find((ins) => ins.n === "fast-inserter") ||
      shortPool.find((ins) => ins.n === "inserter") ||
      shortPool.sort((a, b) => (b.rs || 0) - (a.rs || 0))[0] ||
      FALLBACK_LOGISTICS.inserters.inserter;

    // Long-handed inserter (reach ~2)
    const longInserter =
      avail.inserters.find((ins) => ins.n === "long-handed-inserter") ||
      avail.inserters.find((ins) => Math.abs(ins.py || -1) >= 1.8) ||
      FALLBACK_LOGISTICS.inserters["long-handed-inserter"];

    // Estimate practical inserter items/sec (conservative for stack=1..2)
    const shortRate = Math.max(0.8, (shortInserter.rs || 0.02) * 58);
    const longRate = Math.max(0.8, (longInserter.rs || 0.02) * 58);

    return {
      belt: beltTier.belt,
      undergroundBelt: beltTier.underground,
      splitter: beltTier.splitter,
      beltSpeed: beltTier.speed || 15,
      beltUgMaxDist: beltTier.underground.md || 9,
      pipe: pipeTier.pipe,
      pipeToGround: pipeTier.underground,
      pipeUgMaxDist: pipeTier.maxDistance || 10,
      pole,
      shortInserter,
      longInserter,
      shortRate,
      longRate,
      available: avail,
    };
  }

  // ---------------------------------------------------------------------------
  // Stage 1: Flow normalization, extractor conversion, burner fuel/ash & lanes
  // ---------------------------------------------------------------------------

  function pickBurnerFuel(db, machine, preferredFuelName) {
    const fuels = (db && db.proto && db.proto.fuels) || [];
    const allowedCats = new Set((machine && machine.fc && machine.fc.length) ? machine.fc : ["chemical"]);
    const checkFuel = (fname) => {
      if (!fname) return null;
      const it = db.items.get(`item:${fname}`);
      if (!it || !(it.fv > 0)) return null;
      const fcs = (it.fcs && it.fcs.length) ? it.fcs : (it.fc ? [it.fc] : ["chemical"]);
      if (fcs.some((c) => allowedCats.has(c))) return it;
      return null;
    };
    const pref = checkFuel(preferredFuelName);
    if (pref) return pref;
    for (const f of fuels) {
      const found = checkFuel(f.n);
      if (found) return found;
    }
    for (const it of db.items.values()) {
      if (it.k === "item" && it.fv > 0 && !it.h) {
        const fcs = (it.fcs && it.fcs.length) ? it.fcs : (it.fc ? [it.fc] : ["chemical"]);
        if (fcs.some((c) => allowedCats.has(c))) return it;
      }
    }
    return null;
  }

  function resolveMachineProto(db, node) {
    if (node.machine_name && db.machines.has(node.machine_name)) {
      return db.machines.get(node.machine_name);
    }
    return {
      n: node.machine_name || "assembling-machine-1",
      et: "assembling-machine",
      l: node.machine_localized || node.machine_name || "Machine",
      tw: 3,
      th: 3,
      es: "electric",
      ef: 1.0,
      fb: [],
      mir: 1,
      i: node.machine_icon_path || null,
    };
  }

  function normalizeFlow(db, solution, logistics, options) {
    const nodes = solution.nodes || [];
    const edges = solution.edges || [];
    const botItems = new Set(options.botItems || []);
    const preferredFuel = options.fuelName || solution.fuel_name || null;

    const strips = [];
    const stripById = new Map();
    const externalInputs = new Map(); // itemKey -> { key, kind, name, localized, icon, rate, sourceKind, sourceLabel }
    const externalOutputs = new Map(); // itemKey -> { key, kind, name, localized, icon, rate, sinkKind, sinkLabel }
    const recycledItems = new Set();

    const addExternal = (map, itemKey, rate, roleKind, roleLabel) => {
      if (!(rate > 1e-9)) return;
      const it = db.items.get(itemKey);
      const kind = it ? it.k : (itemKey.startsWith("fluid:") ? "fluid" : "item");
      const name = it ? it.n : itemKey.split(":").slice(1).join(":");
      const prev = map.get(itemKey);
      if (prev) {
        prev.rate += rate;
        if (roleKind === "drill" || roleKind === "pump") {
          prev.roleKind = roleKind;
          prev.roleLabel = roleLabel;
        }
      } else {
        map.set(itemKey, {
          key: itemKey,
          kind,
          name,
          localized: it ? it.l : name,
          icon: it ? it.i : null,
          rate,
          roleKind,
          roleLabel,
        });
      }
    };

    for (const e of edges) {
      if (e.kind === "recycled" && e.item_key) {
        recycledItems.add(e.item_key);
      }
    }

    // Track which items are produced by buildable strips (to know whether burner fuel is external)
    const internallyProduced = new Set();
    const internallyConsumed = new Set();

    for (const node of nodes) {
      if (BUILDABLE_KINDS.has(node.kind)) {
        const mach = resolveMachineProto(db, node);
        // Drills, miners & offshore pumps are represented as labeled external intake stubs, NOT placed buildings!
        if (EXTRACTOR_TYPES.has(mach.et)) {
          const cnt = Math.max(1, Math.ceil(node.machine_count || node.machine_count_ceil || 1));
          const roleKind = mach.et === "offshore-pump" ? "pump" : "drill";
          const roleLabel = `${cnt}× ${mach.l || mach.n}`;
          for (const p of node.products || []) {
            addExternal(externalInputs, p.key, p.per_sec || 0, roleKind, roleLabel);
          }
          for (const ing of node.ingredients || []) {
            addExternal(externalOutputs, ing.key, ing.per_sec || 0, "extractor-feed", `To ${roleLabel}`);
          }
          continue;
        }

        const recipeProto = node.recipe_name ? db.recipes.get(node.recipe_name) : null;
        const count = Math.max(1, node.machine_count_ceil || Math.ceil(node.machine_count || 1));

        // Build exact input & output stream maps, preserving fluidbox_index from recipe proto
        const ingFbiByKey = new Map();
        const prodFbiByKey = new Map();
        if (recipeProto) {
          for (const ing of recipeProto.in || []) {
            if (ing.length >= 4 && ing[3] != null) {
              ingFbiByKey.set(`${ing[0]}:${ing[1]}`, ing[3]);
            }
          }
          for (const pr of recipeProto.out || []) {
            if (pr.length >= 6 && pr[5] != null) {
              prodFbiByKey.set(`${pr[0]}:${pr[1]}`, pr[5]);
            }
          }
        }

        const solidInputs = [];
        const solidOutputs = [];
        const fluidInputs = [];
        const fluidOutputs = [];

        const pushStream = (list, key, kind, name, localized, rate, fbi, isFuel, isAsh) => {
          if (!(rate > 1e-9)) return;
          const existing = list.find((s) => s.key === key && s.fbi === fbi);
          if (existing) {
            existing.rate += rate;
            return;
          }
          const it = db.items.get(key);
          list.push({
            key,
            kind,
            name,
            localized: localized || (it ? it.l : name),
            icon: it ? it.i : null,
            rate,
            fbi: fbi != null ? fbi : null,
            isFuel: Boolean(isFuel),
            isAsh: Boolean(isAsh),
            isBot: botItems.has(key),
          });
        };

        for (const ing of node.ingredients || []) {
          const fbi = ingFbiByKey.get(ing.key);
          if (ing.kind === "fluid") {
            pushStream(fluidInputs, ing.key, "fluid", ing.name, ing.localized, ing.per_sec, fbi, false, false);
          } else {
            pushStream(solidInputs, ing.key, "item", ing.name, ing.localized, ing.per_sec, null, false, false);
          }
          internallyConsumed.add(ing.key);
        }

        for (const prod of node.products || []) {
          const fbi = prodFbiByKey.get(prod.key);
          if (prod.kind === "fluid") {
            pushStream(fluidOutputs, prod.key, "fluid", prod.name, prod.localized, prod.per_sec, fbi, false, false);
          } else {
            pushStream(solidOutputs, prod.key, "item", prod.name, prod.localized, prod.per_sec, null, false, false);
          }
          internallyProduced.add(prod.key);
        }

        // Burner fuel + burnt result (ash) injection for crafting/void burner machines
        // (Skip synthetic burn_boiler / void_boiler where the fuel is already in node.ingredients!)
        let fuelItem = null;
        if (
          mach.es === "burner" &&
          node.burner_fuel_w > 1e-6 &&
          node.synthetic_kind !== "burn_boiler" &&
          node.synthetic_kind !== "void_boiler"
        ) {
          fuelItem = pickBurnerFuel(db, mach, preferredFuel);
          if (fuelItem && fuelItem.fv > 0) {
            const fKey = `item:${fuelItem.n}`;
            const fuelRate = node.burner_fuel_w / (fuelItem.fv * (mach.ef || 1.0));
            pushStream(solidInputs, fKey, "item", fuelItem.n, fuelItem.l, fuelRate, null, true, false);
            if (fuelItem.br) {
              const ashKey = `item:${fuelItem.br}`;
              const ashIt = db.items.get(ashKey);
              pushStream(
                solidOutputs,
                ashKey,
                "item",
                fuelItem.br,
                ashIt ? ashIt.l : fuelItem.br,
                fuelRate,
                null,
                false,
                true
              );
            }
          }
        }

        // Fluid-fueled machine (e.g., smelter-mk01 with energy_source.fluid_box)
        let energyFluidKey = null;
        if (mach.es === "fluid" && Array.isArray(mach.fb)) {
          const esFb = mach.fb.find((b) => b[0] === "e");
          if (esFb) {
            // Determine fluid key: explicit filter, node.fuel_item_key, or default fuel fluid if burner_fuel_w > 0
            if (esFb[1]) {
              energyFluidKey = `fluid:${esFb[1]}`;
            } else if (node.fuel_item_key && node.fuel_item_key.startsWith("fluid:")) {
              energyFluidKey = node.fuel_item_key;
            } else if (node.burner_fuel_w > 1e-6) {
              // Pick a fluid fuel if any exists in solution inputs, else label generic fuel fluid
              const fuelFluid = [...db.items.values()].find((it) => it.k === "fluid" && it.fv > 0 && !it.h);
              if (fuelFluid) energyFluidKey = `fluid:${fuelFluid.n}`;
            }
            if (energyFluidKey) {
              const fObj = db.items.get(energyFluidKey);
              const fRate =
                fObj && fObj.fv > 0 && node.burner_fuel_w > 0
                  ? node.burner_fuel_w / (fObj.fv * (mach.ef || 1.0))
                  : 1.0;
              if (!fluidInputs.some((f) => f.key === energyFluidKey && f.isFuel)) {
                pushStream(
                  fluidInputs,
                  energyFluidKey,
                  "fluid",
                  fObj ? fObj.n : energyFluidKey.slice(6),
                  fObj ? fObj.l : energyFluidKey.slice(6),
                  fRate,
                  null,
                  true,
                  false
                );
              }
            }
          }
        }

        const strip = {
          nodeId: node.id,
          node,
          recipeName: node.recipe_name || null,
          title: node.title || node.recipe_name || node.id,
          machine: mach,
          count,
          exactCount: node.machine_count || count,
          layer: node.layer != null ? node.layer : 1,
          solidInputs,
          solidOutputs,
          fluidInputs,
          fluidOutputs,
          energyFluidKey,
          modules: node.applied_modules || [],
        };
        strips.push(strip);
        stripById.set(node.id, strip);
      } else if (node.kind === "input" || node.kind === "reagent") {
        addExternal(
          externalInputs,
          node.item_key,
          node.rate_per_sec || 0,
          node.kind,
          node.kind === "input" ? "Primary Input" : "Reagent Input"
        );
      } else if (node.kind === "output" || node.kind === "extracted" || node.kind === "byproduct") {
        addExternal(
          externalOutputs,
          node.item_key,
          node.rate_per_sec || 0,
          node.kind,
          node.kind === "output" ? "Target Output" : node.kind === "extracted" ? "Extracted" : "Byproduct"
        );
      }
    }

    // Ensure injected burner/fluid fuels & ash outputs that aren't produced/consumed internally get bus stubs
    for (const s of strips) {
      for (const si of s.solidInputs) {
        if (si.isFuel && !internallyProduced.has(si.key) && !externalInputs.has(si.key)) {
          addExternal(externalInputs, si.key, si.rate, "fuel", "Burner Fuel");
        } else if (si.isFuel && !internallyProduced.has(si.key) && externalInputs.has(si.key)) {
          // Only add fuel rate if not already counted via flow edges
          const hasEdge = edges.some((e) => e.dst === s.nodeId && e.item_key === si.key);
          if (!hasEdge) externalInputs.get(si.key).rate += si.rate;
        }
      }
      for (const fi of s.fluidInputs) {
        if (fi.isFuel && !internallyProduced.has(fi.key)) {
          const hasEdge = edges.some((e) => e.dst === s.nodeId && e.item_key === fi.key);
          if (!hasEdge) addExternal(externalInputs, fi.key, fi.rate, "fuel", "Fluid Fuel");
        }
      }
      for (const so of s.solidOutputs) {
        if (so.isAsh && !internallyConsumed.has(so.key)) {
          const hasEdge = edges.some((e) => e.src === s.nodeId && e.item_key === so.key);
          if (!hasEdge) addExternal(externalOutputs, so.key, so.rate, "ash", "Burnt Ash");
        }
      }
    }

    return {
      strips,
      stripById,
      externalInputs,
      externalOutputs,
      recycledItems,
      edges,
    };
  }

  // ---------------------------------------------------------------------------
  // Stage 2: Standard-cell strip synthesis (fluid binding, orientation, belts, pipes, poles)
  // ---------------------------------------------------------------------------

  function bindActiveFluidPorts(strip) {
    const mach = strip.machine;
    const fbs = Array.isArray(mach.fb) ? mach.fb : [];
    const bindings = []; // { fbIdx, fluidKey, localized, flow: "in"|"out", isFuel, conns }
    if (!fbs.length) return bindings;

    const usedFb = new Set();
    const inputBoxes = [];
    const outputBoxes = [];
    const energyBoxes = [];
    for (let i = 0; i < fbs.length; i++) {
      const [pcode, filt, conns] = fbs[i];
      if (!conns || !conns.length) continue;
      const rec = { fbIdx: i, pcode, filt, conns };
      if (pcode === "e") energyBoxes.push(rec);
      else {
        if (pcode === "i" || pcode === "io" || pcode === "n") inputBoxes.push(rec);
        if (pcode === "o" || pcode === "io" || pcode === "n") outputBoxes.push(rec);
      }
    }

    const bindOne = (stream, flow, boxPool) => {
      // 1. Energy fluid box first if this is a fluid fuel
      if (stream.isFuel && energyBoxes.length) {
        const eb = energyBoxes.find((b) => !usedFb.has(b.fbIdx) && (!b.filt || b.filt === stream.name));
        if (eb) {
          usedFb.add(eb.fbIdx);
          bindings.push({
            fbIdx: eb.fbIdx,
            fluidKey: stream.key,
            fluidName: stream.name,
            localized: stream.localized,
            flow: "in",
            isFuel: true,
            conns: eb.conns,
          });
          return;
        }
      }

      // 2. Explicit 1-based fluidbox_index
      if (stream.fbi != null && stream.fbi >= 1) {
        const strictPool = boxPool.filter((b) =>
          flow === "in" ? b.pcode === "i" || b.pcode === "io" : b.pcode === "o" || b.pcode === "io"
        );
        const idx = stream.fbi - 1;
        const target = strictPool[idx] || boxPool[idx];
        if (target && !usedFb.has(target.fbIdx) && (!target.filt || target.filt === stream.name)) {
          usedFb.add(target.fbIdx);
          bindings.push({
            fbIdx: target.fbIdx,
            fluidKey: stream.key,
            fluidName: stream.name,
            localized: stream.localized,
            flow,
            isFuel: Boolean(stream.isFuel),
            conns: target.conns,
          });
          return;
        }
      }

      // 3. Matching explicit prototype filter
      const filtMatch = boxPool.find((b) => !usedFb.has(b.fbIdx) && b.filt === stream.name);
      if (filtMatch) {
        usedFb.add(filtMatch.fbIdx);
        bindings.push({
          fbIdx: filtMatch.fbIdx,
          fluidKey: stream.key,
          fluidName: stream.name,
          localized: stream.localized,
          flow,
          isFuel: Boolean(stream.isFuel),
          conns: filtMatch.conns,
        });
        return;
      }

      // 4. First free unfiltered box preferring strict 'i'/'o' before 'io'/'n'
      const strictCode = flow === "in" ? "i" : "o";
      const pick =
        boxPool.find((b) => !usedFb.has(b.fbIdx) && !b.filt && b.pcode === strictCode) ||
        boxPool.find((b) => !usedFb.has(b.fbIdx) && !b.filt && b.pcode === "io") ||
        boxPool.find((b) => !usedFb.has(b.fbIdx) && !b.filt) ||
        boxPool.find((b) => !usedFb.has(b.fbIdx));
      if (pick) {
        usedFb.add(pick.fbIdx);
        bindings.push({
          fbIdx: pick.fbIdx,
          fluidKey: stream.key,
          fluidName: stream.name,
          localized: stream.localized,
          flow,
          isFuel: Boolean(stream.isFuel),
          conns: pick.conns,
        });
      }
    };

    // Bind explicit fluidbox_index streams first so sequential binds don't steal their slots
    const sortedIn = [...strip.fluidInputs].sort((a, b) => (a.fbi != null ? 0 : 1) - (b.fbi != null ? 0 : 1));
    const sortedOut = [...strip.fluidOutputs].sort((a, b) => (a.fbi != null ? 0 : 1) - (b.fbi != null ? 0 : 1));
    for (const fi of sortedIn) bindOne(fi, "in", inputBoxes);
    for (const fo of sortedOut) bindOne(fo, "out", outputBoxes);

    return bindings;
  }

  function chooseMachineOrientation(strip, bindings) {
    const mach = strip.machine;
    const tw = mach.tw || 3;
    const th = mach.th || 3;
    const canMirror = mach.mir !== 0 && mach.mir !== false;
    const mirrorOpts = canMirror ? [false, true] : [false];

    let best = null;
    for (const dir of CARDINALS) {
      const { rotW, rotH } = rotatedDims(tw, th, dir);
      const ex = rotW / 2;
      const ey = rotH / 2;
      for (const mirror of mirrorOpts) {
        let ewOnlyCount = 0;
        let northCount = 0;
        let southCount = 0;
        let eastCount = 0;
        let westCount = 0;
        let inSouthPenalty = 0;
        const resolved = [];

        for (const b of bindings) {
          const tConns = b.conns.map((c) => transformFluidConn(c, ex, ey, dir, mirror));
          // Prefer an N or S connection if the fluid box has multiple (e.g. pass-through boiler/steam-engine)
          const nsConns = tConns.filter((c) => c.dir === 0 || c.dir === 8);
          let chosen;
          if (nsConns.length) {
            chosen =
              nsConns.find((c) => (b.flow === "in" ? c.dir === 0 : c.dir === 8)) || nsConns[0];
          } else {
            ewOnlyCount++;
            chosen = tConns[0];
          }
          if (chosen.dir === 0) northCount++;
          else if (chosen.dir === 8) southCount++;
          else if (chosen.dir === 4) eastCount++;
          else if (chosen.dir === 12) westCount++;

          if (b.flow === "in" && chosen.dir === 8) inSouthPenalty++;
          if (b.flow === "out" && chosen.dir === 0) inSouthPenalty++;

          resolved.push({
            ...b,
            chosen,
            allConns: tConns,
          });
        }

        // Check for duplicate external tiles across bindings
        const extSet = new Set();
        let extCollisions = 0;
        for (const r of resolved) {
          const k = `${r.chosen.extX},${r.chosen.extY}`;
          if (extSet.has(k)) extCollisions++;
          extSet.add(k);
        }

        // Score: lower is better
        const score =
          extCollisions * 10000 +
          ewOnlyCount * 1000 +
          rotH * 20 +
          inSouthPenalty * 5 +
          (mirror ? 1 : 0) +
          (dir === 0 ? 0 : 0.2);

        if (!best || score < best.score) {
          best = {
            score,
            dir,
            mirror,
            rotW,
            rotH,
            northCount,
            southCount,
            eastCount,
            westCount,
            resolved,
          };
        }
      }
    }
    return best;
  }

  function packSolidStreamsToBelts(streams, beltSpeed, flowRole) {
    // Returns array of belt specs: { role: "in"|"out", items: [{ key, name, localized, icon, rate, isFuel, isAsh }] }
    const fullBelts = [];
    const halfCandidates = [];
    const halfCap = beltSpeed * 0.5;

    for (const s of streams) {
      if (s.isBot) continue; // Reserved future bot-feeding bypass
      if (s.rate <= halfCap + 1e-9) {
        halfCandidates.push({ ...s });
      } else {
        const numFull = Math.max(1, Math.ceil(s.rate / beltSpeed - 1e-9));
        const perBelt = s.rate / numFull;
        for (let i = 0; i < numFull; i++) {
          fullBelts.push({
            role: flowRole,
            isHalfPaired: false,
            items: [{ ...s, rate: perBelt }],
            totalRate: perBelt,
          });
        }
      }
    }

    // Pair compatible low-rate streams onto shared 2-lane half-belts (descending rate greedy pairing)
    halfCandidates.sort((a, b) => b.rate - a.rate);
    const pairedBelts = [];
    let lo = 0;
    let hi = halfCandidates.length - 1;
    while (lo < hi) {
      pairedBelts.push({
        role: flowRole,
        isHalfPaired: true,
        items: [halfCandidates[lo], halfCandidates[hi]],
        totalRate: halfCandidates[lo].rate + halfCandidates[hi].rate,
      });
      lo++;
      hi--;
    }
    if (lo === hi) {
      pairedBelts.push({
        role: flowRole,
        isHalfPaired: false,
        items: [halfCandidates[lo]],
        totalRate: halfCandidates[lo].rate,
      });
    }

    return [...fullBelts, ...pairedBelts];
  }

  function synthesizeStrip(strip, logistics, maxRowTiles) {
    const bindings = bindActiveFluidPorts(strip);
    const orient = chooseMachineOrientation(strip, bindings);
    const { dir, mirror, rotW, rotH, resolved } = orient;

    // Determine horizontal spacing `gap` between machines in a sub-row:
    // - If active East AND West ports exist: gap = 3 (East tap col + empty separator col + West tap col)
    // - If only East OR only West active ports exist: gap = 2 (tap col + empty separator col)
    // - If E/W has vertically adjacent ports of different fluids, add +2 columns for horizontal jump-out
    const eastPorts = resolved.filter((r) => r.chosen.dir === 4);
    const westPorts = resolved.filter((r) => r.chosen.dir === 12);
    const hasAdjVertical = (ports) => {
      const ys = ports.map((p) => p.chosen.extY).sort((a, b) => a - b);
      for (let i = 1; i < ys.length; i++) {
        if (ys[i] - ys[i - 1] <= 1) return true;
      }
      return false;
    };
    const eastCols = eastPorts.length ? (hasAdjVertical(eastPorts) ? 3 : 1) : 0;
    const westCols = westPorts.length ? (hasAdjVertical(westPorts) ? 3 : 1) : 0;
    // Always keep at least 1 tile separator if either side has E/W ports, or 1 tile gap for poles if machines are small
    let gap = 0;
    if (eastCols > 0 || westCols > 0) {
      gap = eastCols + westCols + 1;
    } else if (rotW <= 3) {
      gap = 1; // clean 1-tile pole/breather gap between compact 3x3 machines
    }
    const stride = rotW + gap;

    // Determine sub-row count: split wide strips or bulk multi-belt streams into parallel sub-rows
    const maxPerRow = Math.max(1, Math.floor((maxRowTiles + gap) / Math.max(1, stride)));
    let maxSolidBeltsNeeded = 1;
    for (const s of [...strip.solidInputs, ...strip.solidOutputs]) {
      if (!s.isBot) {
        const need = Math.ceil(s.rate / logistics.beltSpeed - 1e-9);
        if (need > maxSolidBeltsNeeded) maxSolidBeltsNeeded = need;
      }
    }
    const numSubRows = Math.min(
      strip.count,
      Math.max(Math.ceil(strip.count / maxPerRow), maxSolidBeltsNeeded)
    );

    const rowCounts = [];
    for (let r = 0; r < numSubRows; r++) {
      rowCounts.push(Math.floor(strip.count / numSubRows) + (r < strip.count % numSubRows ? 1 : 0));
    }

    // Build each sub-row in local coordinates (origin x=0 at the bus-facing side — will mirror/shift on placement)
    const subRows = [];
    for (let rIdx = 0; rIdx < numSubRows; rIdx++) {
      const mCount = rowCounts[rIdx];
      const frac = mCount / strip.count;
      const scaledSolidIn = strip.solidInputs.map((s) => ({ ...s, rate: s.rate * frac }));
      const scaledSolidOut = strip.solidOutputs.map((s) => ({ ...s, rate: s.rate * frac }));

      const inBelts = packSolidStreamsToBelts(scaledSolidIn, logistics.beltSpeed, "in");
      const outBelts = packSolidStreamsToBelts(scaledSolidOut, logistics.beltSpeed, "out");

      // Assign belt rows to North (up to 3) and South (up to 3):
      // Prefer placing inputs on North and outputs on South, balancing if > 2 on one side
      const northBelts = [];
      const southBelts = [];
      for (const b of inBelts) {
        if (northBelts.length < 2) northBelts.push(b);
        else if (southBelts.length < 2) southBelts.push(b);
        else northBelts.push(b);
      }
      for (const b of outBelts) {
        if (southBelts.length < 2) southBelts.push(b);
        else if (northBelts.length < 2) northBelts.push(b);
        else southBelts.push(b);
      }

      // Assign each active fluid to either the North or South pipe alley
      const northFluids = [];
      const southFluids = [];
      const fluidAlleySide = new Map(); // fluidKey -> "N"|"S"
      for (const b of resolved) {
        if (fluidAlleySide.has(b.fluidKey)) continue;
        let side;
        if (b.chosen.dir === 0) side = "N";
        else if (b.chosen.dir === 8) side = "S";
        else {
          // E/W port: route to closer alley (upper half -> N, lower half -> S)
          side = b.chosen.extY < rotH / 2 ? "N" : "S";
        }
        fluidAlleySide.set(b.fluidKey, side);
        if (side === "N") northFluids.push(b);
        else southFluids.push(b);
      }

      // Vertical layout of one sub-row in local y:
      //   North pipe manifolds: each fluid gets 2 rows (y_man, y_surf)
      //   North belt rows: bN rows (mTop - 2, mTop - 3, [mTop - 4])
      //   North inserter row: mTop - 1 (always reserved if northBelts > 0 or northFluids > 0 or electric poles needed)
      //   Machines: [mTop .. mTop + rotH - 1]
      //   South inserter row: mTop + rotH
      //   South belt rows: bS rows (mTop + rotH + 1, mTop + rotH + 2, [mTop + rotH + 3])
      //   South pipe manifolds: each fluid gets 2 rows (y_surf, y_man)
      const bN = northBelts.length;
      const bS = southBelts.length;
      const needNorthInsRow = bN > 0 || northFluids.length > 0 || strip.machine.es === "electric" || eastPorts.length > 0 || westPorts.length > 0;
      const needSouthInsRow = bS > 0 || southFluids.length > 0 || strip.machine.es === "electric";

      const northBeltPad = bN;
      const northFluidRows = northFluids.length * 2;
      const northMargin = (needNorthInsRow ? 1 : 0) + northBeltPad + northFluidRows;

      const mTop = northMargin;
      const mBot = mTop + rotH - 1;
      const southBeltPad = bS;
      const southFluidRows = southFluids.length * 2;
      const subHeight = mTop + rotH + (needSouthInsRow ? 1 : 0) + southBeltPad + southFluidRows;

      // Machine x origins inside sub-row: leave `westCols` margin on the left and `eastCols` margin on the right
      const leftMargin = westCols;
      const rightMargin = eastCols;
      const machXs = [];
      for (let i = 0; i < mCount; i++) {
        machXs.push(leftMargin + i * stride);
      }
      const subWidth = leftMargin + mCount * rotW + Math.max(0, mCount - 1) * gap + rightMargin;

      subRows.push({
        rIdx,
        mCount,
        machXs,
        mTop,
        mBot,
        rotW,
        rotH,
        dir,
        mirror,
        subWidth,
        subHeight,
        northBelts,
        southBelts,
        northFluids,
        southFluids,
        fluidAlleySide,
        resolvedFluids: resolved,
        eastCols,
        westCols,
      });
    }

    const totalHeight =
      subRows.reduce((acc, sr) => acc + sr.subHeight, 0) + Math.max(0, subRows.length - 1) * 2;
    const totalWidth = Math.max(1, ...subRows.map((sr) => sr.subWidth));

    return {
      strip,
      orient,
      gap,
      stride,
      subRows,
      width: totalWidth,
      height: totalHeight,
    };
  }

  // Emit all entities for a synthesized strip placed at global `(originX, originY)` on `side` (-1 = Left of bus, +1 = Right of bus).
  // Returns `{ beltPorts: [...], pipePorts: [...], poles: [...] }` where every port is on the bus-facing edge of the strip!
  function emitStripEntities(ctx, synth, originX, originY, side) {
    const { strip, subRows } = synth;
    const { logistics } = ctx;
    const mach = strip.machine;
    const isLeft = side < 0;
    const busEdgeX = isLeft ? originX + synth.width - 1 : originX;
    const towardBusDir = isLeft ? 4 : 12; // East if strip is on Left, West if strip is on Right
    const awayBusDir = OPP_DIR[towardBusDir];

    const beltPorts = []; // { y, edgeX, role: "in"|"out", beltSpec, subRowIdx }
    const pipePorts = []; // { y, edgeX, fluidKey, fluidName, localized, flow, subRowIdx }
    const stripPoles = [];

    let curY = originY;
    for (const sr of subRows) {
      const mTopG = curY + sr.mTop;
      const mBotG = curY + sr.mBot;
      const srMinX = originX;
      const srMaxX = originX + synth.width - 1;
      // Align sub-rows flush against the bus-facing edge so all bus ports line up cleanly
      const xShift = isLeft ? (synth.width - sr.subWidth) : 0;

      const placedMachines = [];
      const blockedNorthInsX = new Set();
      const blockedSouthInsX = new Set();

      // 1. Place machines
      for (let i = 0; i < sr.mCount; i++) {
        const mx0 = originX + xShift + sr.machXs[i];
        const my0 = mTopG;
        const mEnt = ctx.addEntity({
          name: mach.n,
          kind: "machine",
          entityType: mach.et,
          tx0: mx0,
          ty0: my0,
          tw: sr.rotW,
          th: sr.rotH,
          dir: sr.dir,
          mirror: sr.mirror,
          recipe: strip.recipeName,
          nodeId: strip.nodeId,
          modules: strip.modules,
          itemKeys: [
            ...strip.solidInputs.map((s) => s.key),
            ...strip.solidOutputs.map((s) => s.key),
            ...strip.fluidInputs.map((s) => s.key),
            ...strip.fluidOutputs.map((s) => s.key),
          ],
          activeFluidPorts: sr.resolvedFluids.map((rf) => ({
            fbIdx: rf.fbIdx,
            fluidKey: rf.fluidKey,
            flow: rf.flow,
            portX: mx0 + rf.chosen.portX,
            portY: my0 + rf.chosen.portY,
            extX: mx0 + rf.chosen.extX,
            extY: my0 + rf.chosen.extY,
            dir: rf.chosen.dir,
          })),
        });
        placedMachines.push({ ent: mEnt, mx0, my0 });
      }

      // 2. Compute North & South pipe manifold rows
      const bN = sr.northBelts.length;
      const bS = sr.southBelts.length;
      const northManifoldY = new Map(); // fluidKey -> { surfY, manY, flow, fluidName, localized }
      const southManifoldY = new Map();

      for (let f = 0; f < sr.northFluids.length; f++) {
        const rf = sr.northFluids[f];
        const surfY = mTopG - 2 - bN - f * 2;
        const manY = surfY - 1;
        northManifoldY.set(rf.fluidKey, {
          surfY,
          manY,
          flow: rf.flow,
          fluidName: rf.fluidName,
          localized: rf.localized,
        });
      }
      for (let f = 0; f < sr.southFluids.length; f++) {
        const rf = sr.southFluids[f];
        const surfY = mBotG + 2 + bS + f * 2;
        const manY = surfY + 1;
        southManifoldY.set(rf.fluidKey, {
          surfY,
          manY,
          flow: rf.flow,
          fluidName: rf.fluidName,
          localized: rf.localized,
        });
      }

      // 3. Connect every machine's active fluid ports to its assigned horizontal pipe manifold
      // Track horizontal manifold x-extents per fluid
      const manifoldXs = new Map(); // fluidKey -> { y, minX, maxX, side: "N"|"S", meta }
      const registerManifoldX = (fKey, manY, gx, sideNS, meta) => {
        const prev = manifoldXs.get(fKey);
        if (prev) {
          if (gx < prev.minX) prev.minX = gx;
          if (gx > prev.maxX) prev.maxX = gx;
        } else {
          manifoldXs.set(fKey, { y: manY, minX: gx, maxX: gx, side: sideNS, meta });
        }
      };

      const placeVerticalPipeDive = (gx, startY, endY, fKey) => {
        // Connect vertical underground run from `startY` (closer to machine) to `endY` (surfY adjacent to manifold).
        // If going North (endY < startY): startY has dir=8 (mouth South, ug North), endY has dir=0 (mouth North, ug South).
        // If going South (endY > startY): startY has dir=0 (mouth North, ug South), endY has dir=8 (mouth South, ug North).
        const goingNorth = endY < startY;
        const startDir = goingNorth ? 8 : 0;
        const endDir = goingNorth ? 0 : 8;
        const dist = Math.abs(endY - startY);
        const maxD = logistics.pipeUgMaxDist;

        if (dist <= maxD) {
          ctx.addEntity({
            name: logistics.pipeToGround.n,
            kind: "pipe-to-ground",
            tx0: gx,
            ty0: startY,
            tw: 1,
            th: 1,
            dir: startDir,
            fluidKey: fKey,
            itemKeys: [fKey],
            nodeId: strip.nodeId,
          });
          ctx.addEntity({
            name: logistics.pipeToGround.n,
            kind: "pipe-to-ground",
            tx0: gx,
            ty0: endY,
            tw: 1,
            th: 1,
            dir: endDir,
            fluidKey: fKey,
            itemKeys: [fKey],
            nodeId: strip.nodeId,
          });
        } else {
          // Relay hop in an intermediate empty row if > maxD (rare >4 fluids on one side with iron pipe)
          const delta = goingNorth ? -1 : 1;
          let cur = startY;
          let safety = 0;
          while (Math.abs(endY - cur) > maxD && safety < 8) {
            safety++;
            let mid = cur + delta * Math.min(maxD, Math.abs(endY - cur) - 2);
            // Walk back toward `cur` (bounded strictly between `cur` and `endY`) to find a free 2-tile relay slot
            let found = false;
            while (Math.abs(mid - cur) >= 2) {
              if (!ctx.isOccupied(gx, mid) && !ctx.isOccupied(gx, mid + delta)) {
                found = true;
                break;
              }
              mid -= delta;
            }
            if (!found) break;
            ctx.addEntity({
              name: logistics.pipeToGround.n,
              kind: "pipe-to-ground",
              tx0: gx,
              ty0: cur,
              tw: 1,
              th: 1,
              dir: startDir,
              fluidKey: fKey,
              itemKeys: [fKey],
              nodeId: strip.nodeId,
            });
            ctx.addEntity({
              name: logistics.pipeToGround.n,
              kind: "pipe-to-ground",
              tx0: gx,
              ty0: mid,
              tw: 1,
              th: 1,
              dir: endDir,
              fluidKey: fKey,
              itemKeys: [fKey],
              nodeId: strip.nodeId,
            });
            cur = mid + delta;
          }
          ctx.addEntity({
            name: logistics.pipeToGround.n,
            kind: "pipe-to-ground",
            tx0: gx,
            ty0: cur,
            tw: 1,
            th: 1,
            dir: startDir,
            fluidKey: fKey,
            itemKeys: [fKey],
            nodeId: strip.nodeId,
          });
          ctx.addEntity({
            name: logistics.pipeToGround.n,
            kind: "pipe-to-ground",
            tx0: gx,
            ty0: endY,
            tw: 1,
            th: 1,
            dir: endDir,
            fluidKey: fKey,
            itemKeys: [fKey],
            nodeId: strip.nodeId,
          });
        }
      };

      for (const pm of placedMachines) {
        const eastUsedY = new Set();
        const westUsedY = new Set();
        for (const rf of sr.resolvedFluids) {
          const extX = pm.mx0 + rf.chosen.extX;
          const extY = pm.my0 + rf.chosen.extY;
          const pdir = rf.chosen.dir;
          const sideNS = sr.fluidAlleySide.get(rf.fluidKey);
          const meta = sideNS === "N" ? northManifoldY.get(rf.fluidKey) : southManifoldY.get(rf.fluidKey);

          if (pdir === 0) {
            // North face port: pipe-to-ground at (extX, mTopG - 1) dives straight North to surfY!
            blockedNorthInsX.add(extX);
            placeVerticalPipeDive(extX, extY, meta.surfY, rf.fluidKey);
            registerManifoldX(rf.fluidKey, meta.manY, extX, "N", meta);
          } else if (pdir === 8) {
            // South face port: pipe-to-ground at (extX, mBotG + 1) dives straight South to surfY!
            blockedSouthInsX.add(extX);
            placeVerticalPipeDive(extX, extY, meta.surfY, rf.fluidKey);
            registerManifoldX(rf.fluidKey, meta.manY, extX, "S", meta);
          } else {
            // East (4) or West (12) port: step out into gap column, then dive vertically to North or South alley!
            const isEast = pdir === 4;
            const usedSet = isEast ? eastUsedY : westUsedY;
            const stepX = isEast ? 1 : -1;
            const hasVertNeighbor = usedSet.has(extY - 1) || usedSet.has(extY + 1);
            usedSet.add(extY);

            let tapColX = extX;
            if (hasVertNeighbor && !ctx.isOccupied(extX + stepX * 2, extY)) {
              // Vertically adjacent E/W port: jump 2 tiles horizontally via pipe-to-ground so the two fluids NEVER touch!
              ctx.addEntity({
                name: logistics.pipeToGround.n,
                kind: "pipe-to-ground",
                tx0: extX,
                ty0: extY,
                tw: 1,
                th: 1,
                dir: isEast ? 12 : 4, // mouth faces machine, underground shoots outward
                fluidKey: rf.fluidKey,
                itemKeys: [rf.fluidKey],
                nodeId: strip.nodeId,
              });
              ctx.addEntity({
                name: logistics.pipeToGround.n,
                kind: "pipe-to-ground",
                tx0: extX + stepX * 2,
                ty0: extY,
                tw: 1,
                th: 1,
                dir: isEast ? 4 : 12, // underground from machine, mouth faces outward into tapCol
                fluidKey: rf.fluidKey,
                itemKeys: [rf.fluidKey],
                nodeId: strip.nodeId,
              });
              tapColX = extX + stepX * 3;
            }
            // Place corner pipe at (tapColX, extY) and dive vertically from extY - 1 (North) or extY + 1 (South)
            ctx.addEntity({
              name: logistics.pipe.n,
              kind: "pipe",
              tx0: tapColX,
              ty0: extY,
              tw: 1,
              th: 1,
              dir: 0,
              fluidKey: rf.fluidKey,
              itemKeys: [rf.fluidKey],
              nodeId: strip.nodeId,
            });
            const diveStartY = sideNS === "N" ? extY - 1 : extY + 1;
            if (diveStartY === mTopG - 1) blockedNorthInsX.add(tapColX);
            if (diveStartY === mBotG + 1) blockedSouthInsX.add(tapColX);
            placeVerticalPipeDive(tapColX, diveStartY, meta.surfY, rf.fluidKey);
            registerManifoldX(rf.fluidKey, meta.manY, tapColX, sideNS, meta);
          }
        }
      }

      // Emit horizontal pipe manifolds extending cleanly to `busEdgeX`
      for (const [fKey, mInfo] of manifoldXs.entries()) {
        const xStart = Math.min(mInfo.minX, busEdgeX);
        const xEnd = Math.max(mInfo.maxX, busEdgeX);
        for (let gx = xStart; gx <= xEnd; gx++) {
          ctx.addEntity({
            name: logistics.pipe.n,
            kind: "pipe",
            tx0: gx,
            ty0: mInfo.y,
            tw: 1,
            th: 1,
            dir: 0,
            fluidKey: fKey,
            itemKeys: [fKey],
            nodeId: strip.nodeId,
          });
        }
        pipePorts.push({
          y: mInfo.y,
          edgeX: busEdgeX,
          fluidKey: fKey,
          fluidName: mInfo.meta.fluidName,
          localized: mInfo.meta.localized,
          flow: mInfo.meta.flow,
          subRowIdx: sr.rIdx,
        });
      }

      // 4. Place North & South solid belt tracks and inserters
      const emitBeltSide = (belts, isNorth) => {
        if (!belts.length) return;
        const insY = isNorth ? mTopG - 1 : mBotG + 1;
        const blockedX = isNorth ? blockedNorthInsX : blockedSouthInsX;
        const rowYs = belts.map((_, idx) => (isNorth ? mTopG - 2 - idx : mBotG + 2 + idx));

        // Track where 3rd-row long-handed inserters need an underground pocket on row 0
        const row0UndergroundXs = new Set();
        const thirdRowInserters = [];

        // Place inserters for each machine first so we know exact underground pockets for 3rd belt row
        for (const pm of placedMachines) {
          const freeSlots = [];
          for (let dx = 0; dx < sr.rotW; dx++) {
            const gx = pm.mx0 + dx;
            if (!blockedX.has(gx) && !ctx.isOccupied(gx, insY)) {
              freeSlots.push(gx);
            }
          }
          // Allocate inserter slots across belts on this side (giving more inserters to higher-rate streams)
          let slotCursor = 0;
          const neededPerBelt = belts.map((b, bIdx) => {
            const perMachRate = b.totalRate / sr.mCount;
            const ratePerIns = bIdx === 0 ? logistics.shortRate : logistics.longRate;
            return Math.max(1, Math.min(3, Math.ceil(perMachRate / ratePerIns)));
          });
          // Cap total slots to available face width
          const totalNeeded = neededPerBelt.reduce((a, b) => a + b, 0);
          const alloc = neededPerBelt.map((n) => (totalNeeded <= freeSlots.length ? n : 1));

          for (let bIdx = 0; bIdx < belts.length; bIdx++) {
            const bSpec = belts[bIdx];
            const isInput = bSpec.role === "in";
            const insDir = isNorth ? (isInput ? 0 : 8) : (isInput ? 8 : 0);
            const useLong = bIdx >= 1;
            const insProto = useLong ? logistics.longInserter : logistics.shortInserter;
            const itemKeys = bSpec.items.map((it) => it.key);

            if (bIdx === 2) {
              // 3rd belt row on same side: place long-handed inserter on row 0 (mTop - 2), belt 0 hops underneath!
              const pocketX = pm.mx0 + Math.floor(sr.rotW / 2);
              row0UndergroundXs.add(pocketX);
              thirdRowInserters.push({
                tx0: pocketX,
                ty0: rowYs[0],
                dir: insDir,
                insProto,
                itemKeys,
                bSpec,
              });
              continue;
            }

            const countForBelt = Math.max(1, alloc[bIdx]);
            for (let k = 0; k < countForBelt && slotCursor < freeSlots.length; k++) {
              const gx = freeSlots[slotCursor++];
              ctx.addEntity({
                name: insProto.n,
                kind: "inserter",
                tx0: gx,
                ty0: insY,
                tw: 1,
                th: 1,
                dir: insDir,
                itemKeys,
                filters: bSpec.isHalfPaired ? itemKeys : null,
                nodeId: strip.nodeId,
                inserterRole: bSpec.role,
                inserterReach: useLong ? 2 : 1,
              });
            }
          }
        }

        // Now place the horizontal belts along rowYs[bIdx], creating underground hops over any row-2 inserter pockets
        for (let bIdx = 0; bIdx < belts.length; bIdx++) {
          const bSpec = belts[bIdx];
          const by = rowYs[bIdx];
          const bDir = bSpec.role === "in" ? awayBusDir : towardBusDir;
          const itemKeys = bSpec.items.map((it) => it.key);
          const xStart = srMinX;
          const xEnd = srMaxX;

          if (bIdx === 0 && row0UndergroundXs.size > 0) {
            // Place belts with underground hops spanning each pocketX
            const ugInSet = new Set();
            const ugOutSet = new Set();
            for (const px of row0UndergroundXs) {
              const prevX = bDir === 4 ? px - 1 : px + 1;
              const nextX = bDir === 4 ? px + 1 : px - 1;
              ugInSet.add(prevX);
              ugOutSet.add(nextX);
            }
            for (let gx = xStart; gx <= xEnd; gx++) {
              if (row0UndergroundXs.has(gx)) continue;
              if (ugInSet.has(gx)) {
                ctx.addEntity({
                  name: logistics.undergroundBelt.n,
                  kind: "underground-belt",
                  tx0: gx,
                  ty0: by,
                  tw: 1,
                  th: 1,
                  dir: bDir,
                  undergroundType: "input",
                  itemKeys,
                  rate: bSpec.totalRate,
                  nodeId: strip.nodeId,
                });
              } else if (ugOutSet.has(gx)) {
                ctx.addEntity({
                  name: logistics.undergroundBelt.n,
                  kind: "underground-belt",
                  tx0: gx,
                  ty0: by,
                  tw: 1,
                  th: 1,
                  dir: bDir,
                  undergroundType: "output",
                  itemKeys,
                  rate: bSpec.totalRate,
                  nodeId: strip.nodeId,
                });
              } else {
                ctx.addEntity({
                  name: logistics.belt.n,
                  kind: "transport-belt",
                  tx0: gx,
                  ty0: by,
                  tw: 1,
                  th: 1,
                  dir: bDir,
                  itemKeys,
                  rate: bSpec.totalRate,
                  nodeId: strip.nodeId,
                });
              }
            }
            for (const ti of thirdRowInserters) {
              ctx.addEntity({
                name: ti.insProto.n,
                kind: "inserter",
                tx0: ti.tx0,
                ty0: ti.ty0,
                tw: 1,
                th: 1,
                dir: ti.dir,
                itemKeys: ti.itemKeys,
                filters: ti.bSpec.isHalfPaired ? ti.itemKeys : null,
                nodeId: strip.nodeId,
                inserterRole: ti.bSpec.role,
                inserterReach: 2,
              });
            }
          } else {
            for (let gx = xStart; gx <= xEnd; gx++) {
              ctx.addEntity({
                name: logistics.belt.n,
                kind: "transport-belt",
                tx0: gx,
                ty0: by,
                tw: 1,
                th: 1,
                dir: bDir,
                itemKeys,
                rate: bSpec.totalRate,
                nodeId: strip.nodeId,
              });
            }
          }

          beltPorts.push({
            y: by,
            edgeX: busEdgeX,
            role: bSpec.role,
            beltSpec: bSpec,
            subRowIdx: sr.rIdx,
          });
        }
      };

      emitBeltSide(sr.northBelts, true);
      emitBeltSide(sr.southBelts, false);

      // 5. Place electric poles to guarantee 100% power coverage of every electric machine & electric inserter in this sub-row
      const poleProto = logistics.pole;
      const pW = poleProto.tw || 1;
      const pH = poleProto.th || 1;
      const sad = poleProto.sad || 3.5;

      const electricTargets = [];
      if (mach.es === "electric") {
        for (const pm of placedMachines) {
          electricTargets.push({ x0: pm.mx0, y0: pm.my0, x1: pm.mx0 + sr.rotW, y1: pm.my0 + sr.rotH });
        }
      }
      // Also include all electric inserters belonging to this strip in this sub-row y range
      for (const ent of ctx.entities) {
        if (
          ent.kind === "inserter" &&
          ent.nodeId === strip.nodeId &&
          ent.ty0 >= curY &&
          ent.ty0 < curY + sr.subHeight
        ) {
          const insProto = (dbHasInserter(ctx.db, ent.name) && ctx.db.proto.logistics.inserters[ent.name]) || null;
          if (!insProto || insProto.es === "electric") {
            electricTargets.push({ x0: ent.tx0, y0: ent.ty0, x1: ent.tx0 + 1, y1: ent.ty0 + 1 });
          }
        }
      }

      const isCoveredByPoles = (t, polesList) => {
        for (const p of polesList) {
          const px0 = p.x - sad;
          const px1 = p.x + sad;
          const py0 = p.y - sad;
          const py1 = p.y + sad;
          // Entity bbox intersects pole supply box
          if (t.x1 > px0 + 1e-6 && t.x0 < px1 - 1e-6 && t.y1 > py0 + 1e-6 && t.y0 < py1 - 1e-6) {
            return true;
          }
        }
        return false;
      };

      const tryPlacePoleAt = (gx, gy) => {
        for (let dy = 0; dy < pH; dy++) {
          for (let dx = 0; dx < pW; dx++) {
            if (ctx.isOccupied(gx + dx, gy + dy)) return null;
          }
        }
        const ent = ctx.addEntity({
          name: poleProto.n,
          kind: "electric-pole",
          tx0: gx,
          ty0: gy,
          tw: pW,
          th: pH,
          dir: 0,
          nodeId: strip.nodeId,
          supplyArea: sad,
          wireDistance: poleProto.mwd || 9,
        });
        stripPoles.push(ent);
        return ent;
      };

      // Candidate pole rows: North inserter row, South inserter row, then outer margins
      const prefRows = [mTopG - 1, mBotG + 1, curY - 1, curY + sr.subHeight];
      for (const target of electricTargets) {
        if (isCoveredByPoles(target, stripPoles)) continue;
        // Search outward from target center for nearest valid unoccupied pole slot that covers `target`
        const cx = Math.floor((target.x0 + target.x1) / 2);
        const cy = Math.floor((target.y0 + target.y1) / 2);
        const maxR = Math.max(2, Math.floor(sad) + 1);
        let placed = null;

        // First prefer aligned inserter rows for a clean Factorio look
        for (const ry of prefRows) {
          if (Math.abs(ry + pH / 2 - (cy + 0.5)) > sad + (target.y1 - target.y0) / 2) continue;
          for (let dr = 0; dr <= maxR; dr++) {
            const cands = dr === 0 ? [cx] : [cx + dr, cx - dr];
            for (const rx of cands) {
              if (rx < srMinX - 1 || rx > srMaxX + 1) continue;
              const testPole = { x: rx + pW / 2, y: ry + pH / 2 };
              if (isCoveredByPoles(target, [testPole])) {
                placed = tryPlacePoleAt(rx, ry);
                if (placed) break;
              }
            }
            if (placed) break;
          }
          if (placed) break;
        }

        // General radial fallback if inserter rows were packed full
        if (!placed) {
          outer: for (let r = 1; r <= maxR + 2; r++) {
            for (let dy = -r; dy <= r; dy++) {
              for (let dx = -r; dx <= r; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const rx = cx + dx;
                const ry = cy + dy;
                const testPole = { x: rx + pW / 2, y: ry + pH / 2 };
                if (isCoveredByPoles(target, [testPole])) {
                  placed = tryPlacePoleAt(rx, ry);
                  if (placed) break outer;
                }
              }
            }
          }
        }
      }

      curY += sr.subHeight + 2;
    }

    return { beltPorts, pipePorts, poles: stripPoles };
  }

  function dbHasInserter(db, name) {
    return Boolean(db && db.proto && db.proto.logistics && db.proto.logistics.inserters && db.proto.logistics.inserters[name]);
  }

  // ---------------------------------------------------------------------------
  // Stage 3: Split-Bus Macro Placement & Interval-Coloring Bus Track Packing
  // ---------------------------------------------------------------------------

  function orderAndSplitStrips(synthesized, edges) {
    if (synthesized.length <= 1) {
      return synthesized.map((s) => ({ synth: s, side: 1, relY: 0 }));
    }

    // Initial order: topological layer ascending, then larger flow/rate first
    const ordered = [...synthesized].sort((a, b) => {
      if (a.strip.layer !== b.strip.layer) return a.strip.layer - b.strip.layer;
      return b.strip.count - a.strip.count || a.strip.nodeId.localeCompare(b.strip.nodeId);
    });

    // Build undirected coupling weights between strips
    const idToIdx = () => new Map(ordered.map((s, idx) => [s.strip.nodeId, idx]));
    const couplings = [];
    for (const e of edges) {
      if (e.src !== e.dst) {
        couplings.push({ a: e.src, b: e.dst, w: Math.max(0.1, e.rate_per_sec || 1) });
      }
    }

    const totalCost = () => {
      const idxMap = idToIdx();
      let cost = 0;
      for (const c of couplings) {
        const ia = idxMap.get(c.a);
        const ib = idxMap.get(c.b);
        if (ia != null && ib != null) {
          cost += c.w * Math.abs(ia - ib);
        }
      }
      return cost;
    };

    // Fast adjacent-swap refinement within same or neighboring layers (keeps general top-down flow)
    for (let pass = 0; pass < 6; pass++) {
      let improved = false;
      for (let i = 0; i < ordered.length - 1; i++) {
        if (Math.abs(ordered[i].strip.layer - ordered[i + 1].strip.layer) > 1) continue;
        const before = totalCost();
        const tmp = ordered[i];
        ordered[i] = ordered[i + 1];
        ordered[i + 1] = tmp;
        const after = totalCost();
        if (after < before - 1e-6) {
          improved = true;
        } else {
          ordered[i + 1] = ordered[i];
          ordered[i] = tmp;
        }
      }
      if (!improved) break;
    }

    // Assign Left (-1) or Right (+1) to balance height and place coupled pairs opposite each other
    const sideOf = new Map();
    let leftH = 0;
    let rightH = 0;
    const STRIP_VGAP = 5;
    const assigned = [];

    for (const s of ordered) {
      let prefLeft = 0;
      let prefRight = 0;
      for (const c of couplings) {
        const other = c.a === s.strip.nodeId ? c.b : c.b === s.strip.nodeId ? c.a : null;
        if (!other || !sideOf.has(other)) continue;
        // Prefer opposite side of coupled neighbor to keep cross-bus tap runs short
        if (sideOf.get(other) < 0) prefRight += c.w;
        else prefLeft += c.w;
      }
      let side;
      if (Math.abs(leftH - rightH) > 10) {
        side = leftH <= rightH ? -1 : 1;
      } else if (Math.abs(prefLeft - prefRight) > 0.5) {
        side = prefLeft >= prefRight ? -1 : 1;
      } else {
        side = leftH <= rightH ? -1 : 1;
      }
      sideOf.set(s.strip.nodeId, side);
      const y0 = side < 0 ? leftH : rightH;
      if (side < 0) leftH += s.height + STRIP_VGAP;
      else rightH += s.height + STRIP_VGAP;
      assigned.push({ synth: s, side, relY: y0 });
    }

    return assigned;
  }

  function packIntervalsLeftEdge(tracks, minGap) {
    // Each track: { id, yMin, yMax, ... }
    // Sort by yMin ascending, assign each to lowest column where last yMax + minGap <= yMin
    const sorted = [...tracks].sort((a, b) => a.yMin - b.yMin || a.yMax - b.yMax);
    const colEndY = [];
    for (const tr of sorted) {
      let placedCol = -1;
      for (let c = 0; c < colEndY.length; c++) {
        if (colEndY[c] + minGap <= tr.yMin) {
          placedCol = c;
          break;
        }
      }
      if (placedCol < 0) {
        placedCol = colEndY.length;
        colEndY.push(tr.yMax);
      } else {
        colEndY[placedCol] = tr.yMax;
      }
      tr.colIdx = placedCol;
    }
    return colEndY.length;
  }

  // ---------------------------------------------------------------------------
  // Stage 4: Orthogonal Bus-to-Strip Tap Routing & Junction Synthesis
  // ---------------------------------------------------------------------------

  function allocateBusColumns(solidTracks, fluidTracks, beltUgMaxDist) {
    const beltGroupSize = Math.min(4, Math.max(2, beltUgMaxDist - 2));
    const numBeltCols = packIntervalsLeftEdge(solidTracks, 4);
    const numPipeCols = packIntervalsLeftEdge(fluidTracks, 4);

    // Belt columns laid out in groups of `beltGroupSize` separated by 2-tile alleys!
    // Leftmost alley starts at x = 0..1 (so even column 0 has a 2-tile alley to its left for undergrounds/splitters)
    const beltColX = [];
    let cursorX = 2;
    for (let c = 0; c < numBeltCols; c++) {
      if (c > 0 && c % beltGroupSize === 0) {
        cursorX += 2; // 2-tile underground landing alley between 4-belt groups
      }
      beltColX.push(cursorX);
      cursorX += 1;
    }
    const beltZoneRight = numBeltCols > 0 ? cursorX + 2 : 2; // 2-tile alley right of belt bus

    // Pipe columns laid out with 2-tile spacing (1 pipe col + 1 empty air gap) so distinct fluids NEVER touch!
    const pipeColX = [];
    let pCursor = beltZoneRight + 1;
    for (let c = 0; c < numPipeCols; c++) {
      pipeColX.push(pCursor);
      pCursor += 2;
    }
    const busTotalWidth = Math.max(6, (numPipeCols > 0 ? pCursor + 1 : beltZoneRight + 1));

    for (const tr of solidTracks) {
      tr.x = beltColX[tr.colIdx];
      tr.groupIdx = Math.floor(tr.colIdx / beltGroupSize);
    }
    for (const tr of fluidTracks) {
      tr.x = pipeColX[tr.colIdx];
    }

    return {
      beltGroupSize,
      beltColX,
      pipeColX,
      busLeftX: 0,
      busRightX: busTotalWidth - 1,
      busTotalWidth,
    };
  }

  function routeHorizontalSpan(ctx, y, xFrom, xTo, kind, flowDir, proto, ugProto, maxDist, itemKeys, fluidKey, nodeId) {
    // Route cleanly from `xFrom` to `xTo` along row `y`, automatically using matched underground pairs
    // over any occupied tiles (e.g. vertical bus columns). `xFrom` and `xTo` themselves are assumed free or
    // we stop right before an already-placed endpoint.
    if (xFrom === xTo) return;
    const step = xTo > xFrom ? 1 : -1;
    const isBelt = kind === "belt";

    // Collect ordered tile sequence [xFrom .. xTo]
    const xs = [];
    for (let x = xFrom; x !== xTo + step; x += step) xs.push(x);

    let i = 0;
    while (i < xs.length) {
      const gx = xs[i];
      if (ctx.isOccupied(gx, y)) {
        i++;
        continue;
      }

      const nextBlocked =
        i + 1 < xs.length &&
        (ctx.isOccupied(xs[i + 1], y) || (!isBelt && wouldPipeMixAt(ctx, xs[i + 1], y, fluidKey, null)));
      const selfPipeMix = !isBelt && wouldPipeMixAt(ctx, gx, y, fluidKey, null);

      // Start a matched underground jump when the next tile (or current pipe tile) is blocked / foreign-fluid-adjacent
      if (nextBlocked || selfPipeMix) {
        const entryClean = isBelt || !wouldPipeMixAt(ctx, gx, y, fluidKey, OPP_DIR[flowDir]);
        let landIdx = -1;
        if (entryClean) {
          for (let j = i + 2; j < xs.length && j - i <= maxDist; j++) {
            if (!ctx.isOccupied(xs[j], y)) {
              if (!isBelt && wouldPipeMixAt(ctx, xs[j], y, fluidKey, flowDir)) {
                continue;
              }
              // Prefer jumping past an entire contiguous obstacle/foreign block if still within maxDist
              const afterBlocked =
                j + 1 < xs.length &&
                (ctx.isOccupied(xs[j + 1], y) || (!isBelt && wouldPipeMixAt(ctx, xs[j + 1], y, fluidKey, null)));
              landIdx = j;
              if (!afterBlocked) break;
            }
          }
        }
        if (landIdx > i) {
          const lx = xs[landIdx];
          if (isBelt) {
            ctx.addEntity({
              name: ugProto.n,
              kind: "underground-belt",
              tx0: gx,
              ty0: y,
              tw: 1,
              th: 1,
              dir: flowDir,
              undergroundType: "input",
              itemKeys,
              nodeId,
            });
            ctx.addEntity({
              name: ugProto.n,
              kind: "underground-belt",
              tx0: lx,
              ty0: y,
              tw: 1,
              th: 1,
              dir: flowDir,
              undergroundType: "output",
              itemKeys,
              nodeId,
            });
          } else {
            ctx.addEntity({
              name: ugProto.n,
              kind: "pipe-to-ground",
              tx0: gx,
              ty0: y,
              tw: 1,
              th: 1,
              dir: OPP_DIR[flowDir],
              fluidKey,
              itemKeys: [fluidKey],
              nodeId,
            });
            ctx.addEntity({
              name: ugProto.n,
              kind: "pipe-to-ground",
              tx0: lx,
              ty0: y,
              tw: 1,
              th: 1,
              dir: flowDir,
              fluidKey,
              itemKeys: [fluidKey],
              nodeId,
            });
          }
          i = landIdx + 1;
          continue;
        }
        if (selfPipeMix) {
          i++;
          continue;
        }
      }

      // Place normal surface belt or pipe
      if (isBelt) {
        ctx.addEntity({
          name: proto.n,
          kind: "transport-belt",
          tx0: gx,
          ty0: y,
          tw: 1,
          th: 1,
          dir: flowDir,
          itemKeys,
          nodeId,
        });
      } else {
        ctx.addEntity({
          name: proto.n,
          kind: "pipe",
          tx0: gx,
          ty0: y,
          tw: 1,
          th: 1,
          dir: 0,
          fluidKey,
          itemKeys: [fluidKey],
          nodeId,
        });
      }
      i++;
    }
  }

  function wouldPipeMixAt(ctx, gx, gy, fluidKey, onlyNormalDir) {
    // Check if placing a pipe (onlyNormalDir == null) or pipe-to-ground (onlyNormalDir != null)
    // at (gx, gy) would form a fluid connection to a DIFFERENT fluid.
    for (const d of CARDINALS) {
      if (onlyNormalDir != null && d !== onlyNormalDir) continue;
      const [dx, dy] = DIR_VEC[d];
      const nb = ctx.getEntityAt(gx + dx, gy + dy);
      if (!nb) continue;
      if (nb.kind === "pipe") {
        if (nb.fluidKey && nb.fluidKey !== fluidKey) return true;
      } else if (nb.kind === "pipe-to-ground") {
        // Connects only if neighbor's above-ground mouth faces back toward us
        if (nb.dir === OPP_DIR[d] && nb.fluidKey && nb.fluidKey !== fluidKey) return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Main Compiler Entry Point
  // ---------------------------------------------------------------------------

  function compileBlueprint(db, solution, options) {
    const opts = options || {};
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const logistics = selectLogistics(db, opts);
    const maxRowTiles = opts.maxRowTiles || 64;

    if (!solution || !solution.ok) {
      return {
        ok: false,
        error: "No valid Flow Builder solution to compile",
      };
    }

    // Stage 1: Normalize Flow
    const flow = normalizeFlow(db, solution, logistics, opts);

    // Stage 2: Synthesize each buildable strip
    const synthesized = flow.strips.map((s) => synthesizeStrip(s, logistics, maxRowTiles));

    // Stage 3: Order & Split Left/Right of central bus
    const placedSpecs = orderAndSplitStrips(synthesized, flow.edges);

    // Reserve top header height for Top Intake Stubs
    const TOP_HEADER_Y = 0;
    const STRIP_START_Y = 7;

    // Collect every stream crossing the bus and its vertical interval `[yMin, yMax]`
    // First compute approximate strip port y-ranges before finalizing bus width
    const stripPortEstimates = new Map(); // strip -> { yTop, yBot }
    let maxStripBottom = STRIP_START_Y + 6;
    for (const ps of placedSpecs) {
      const y0 = STRIP_START_Y + ps.relY;
      const y1 = y0 + ps.synth.height;
      stripPortEstimates.set(ps.synth.strip.nodeId, { y0, y1 });
      if (y1 > maxStripBottom) maxStripBottom = y1;
    }
    const BOTTOM_FOOTER_Y = maxStripBottom + 6;

    // Build vertical bus tracks:
    // Each unique solid item or fluid that connects external I/O or >= 2 strips (or a single strip to external I/O)
    const solidStreamIntervals = new Map(); // itemKey -> { key, rate, yMin, yMax, isRecycled, lanes, extIn, extOut }
    const fluidStreamIntervals = new Map(); // fluidKey -> { key, rate, yMin, yMax, extIn, extOut }

    const touchInterval = (map, key, rate, y, isRecycled) => {
      const it = db.items.get(key);
      const prev = map.get(key);
      if (prev) {
        if (y < prev.yMin) prev.yMin = y;
        if (y > prev.yMax) prev.yMax = y;
        if (rate > prev.rate) prev.rate = rate;
        if (isRecycled) prev.isRecycled = true;
      } else {
        map.set(key, {
          key,
          name: it ? it.n : key.split(":").slice(1).join(":"),
          localized: it ? it.l : key,
          icon: it ? it.i : null,
          rate: rate || 0,
          yMin: y,
          yMax: y,
          isRecycled: Boolean(isRecycled),
          extIn: false,
          extOut: false,
        });
      }
    };

    for (const [k, ext] of flow.externalInputs.entries()) {
      const map = ext.kind === "fluid" ? fluidStreamIntervals : solidStreamIntervals;
      touchInterval(map, k, ext.rate, TOP_HEADER_Y + 2, flow.recycledItems.has(k));
      map.get(k).extIn = true;
      map.get(k).extInMeta = ext;
    }
    for (const [k, ext] of flow.externalOutputs.entries()) {
      const map = ext.kind === "fluid" ? fluidStreamIntervals : solidStreamIntervals;
      touchInterval(map, k, ext.rate, BOTTOM_FOOTER_Y - 2, flow.recycledItems.has(k));
      map.get(k).extOut = true;
      map.get(k).extOutMeta = ext;
    }
    for (const ps of placedSpecs) {
      const st = ps.synth.strip;
      const est = stripPortEstimates.get(st.nodeId);
      const yMid = Math.floor((est.y0 + est.y1) / 2);
      for (const si of st.solidInputs) {
        if (!si.isBot) touchInterval(solidStreamIntervals, si.key, si.rate, est.y0, flow.recycledItems.has(si.key));
      }
      for (const so of st.solidOutputs) {
        if (!so.isBot) touchInterval(solidStreamIntervals, so.key, so.rate, est.y1, flow.recycledItems.has(so.key));
      }
      for (const fi of st.fluidInputs) {
        touchInterval(fluidStreamIntervals, fi.key, fi.rate, yMid, false);
      }
      for (const fo of st.fluidOutputs) {
        touchInterval(fluidStreamIntervals, fo.key, fo.rate, yMid, false);
      }
    }

    // Expand multi-lane bulk solid items into parallel bus tracks
    const solidTracks = [];
    for (const info of solidStreamIntervals.values()) {
      const lanes = Math.max(1, Math.ceil((info.rate || 0.1) / logistics.beltSpeed - 1e-9));
      for (let l = 0; l < lanes; l++) {
        solidTracks.push({
          ...info,
          laneIdx: l,
          laneCount: lanes,
          kind: "belt",
          id: `${info.key}#${l}`,
          dir: 8, // Southbound primary bus
        });
      }
    }
    const fluidTracks = [];
    for (const info of fluidStreamIntervals.values()) {
      fluidTracks.push({
        ...info,
        laneIdx: 0,
        laneCount: 1,
        kind: "pipe",
        id: info.key,
      });
    }

    const busGeom = allocateBusColumns(solidTracks, fluidTracks, logistics.beltUgMaxDist);
    const BUS_MARGIN_X = 5; // Clean horizontal routing corridor between strip bus-edge and bus spine for T-mergers & bends

    // Global spatial context
    let nextEntityId = 1;
    const entities = [];
    const tileGrid = new Map(); // "gx,gy" -> entity

    const ctx = {
      db,
      logistics,
      entities,
      tileGrid,
      isOccupied(gx, gy) {
        return tileGrid.has(tileKey(gx, gy));
      },
      getEntityAt(gx, gy) {
        return tileGrid.get(tileKey(gx, gy)) || null;
      },
      removeEntityAt(gx, gy) {
        const k = tileKey(gx, gy);
        const old = tileGrid.get(k);
        if (!old) return null;
        for (let dy = 0; dy < old.th; dy++) {
          for (let dx = 0; dx < old.tw; dx++) {
            tileGrid.delete(tileKey(old.tx0 + dx, old.ty0 + dy));
          }
        }
        const idx = entities.indexOf(old);
        if (idx >= 0) entities.splice(idx, 1);
        return old;
      },
      addEntity(spec) {
        const tw = spec.tw || 1;
        const th = spec.th || 1;
        const ent = {
          id: nextEntityId++,
          name: spec.name,
          kind: spec.kind,
          entityType: spec.entityType || spec.kind,
          tx0: spec.tx0,
          ty0: spec.ty0,
          tw,
          th,
          x: spec.tx0 + tw / 2,
          y: spec.ty0 + th / 2,
          dir: spec.dir || 0,
          mirror: Boolean(spec.mirror),
          recipe: spec.recipe || null,
          nodeId: spec.nodeId || null,
          itemKeys: spec.itemKeys ? [...new Set(spec.itemKeys)] : [],
          fluidKey: spec.fluidKey || null,
          rate: spec.rate || null,
          undergroundType: spec.undergroundType || null,
          splitterPriority: spec.splitterPriority || null,
          filters: spec.filters || null,
          modules: spec.modules || null,
          activeFluidPorts: spec.activeFluidPorts || null,
          supplyArea: spec.supplyArea || null,
          wireDistance: spec.wireDistance || null,
          inserterRole: spec.inserterRole || null,
          inserterReach: spec.inserterReach || null,
          beltShape: "s",
          pipeMask: 0,
        };
        entities.push(ent);
        for (let dy = 0; dy < th; dy++) {
          for (let dx = 0; dx < tw; dx++) {
            tileGrid.set(tileKey(ent.tx0 + dx, ent.ty0 + dy), ent);
          }
        }
        return ent;
      },
    };

    // Place all strips on Left (`x < busLeftX - BUS_MARGIN_X`) and Right (`x > busRightX + BUS_MARGIN_X`)
    const zones = [];
    const allStripBeltPorts = [];
    const allStripPipePorts = [];
    const allPoles = [];

    for (const ps of placedSpecs) {
      const originY = STRIP_START_Y + ps.relY;
      const originX =
        ps.side < 0
          ? busGeom.busLeftX - BUS_MARGIN_X - ps.synth.width
          : busGeom.busRightX + 1 + BUS_MARGIN_X;

      const emitted = emitStripEntities(ctx, ps.synth, originX, originY, ps.side);
      zones.push({
        nodeId: ps.synth.strip.nodeId,
        title: ps.synth.strip.title,
        recipeName: ps.synth.strip.recipeName,
        machineName: ps.synth.strip.machine.n,
        machineLocalized: ps.synth.strip.machine.l,
        machineCount: ps.synth.strip.count,
        exactCount: ps.synth.strip.exactCount,
        side: ps.side < 0 ? "left" : "right",
        x0: originX,
        y0: originY,
        x1: originX + ps.synth.width,
        y1: originY + ps.synth.height,
      });

      for (const bp of emitted.beltPorts) {
        allStripBeltPorts.push({ ...bp, side: ps.side, nodeId: ps.synth.strip.nodeId });
      }
      for (const pp of emitted.pipePorts) {
        allStripPipePorts.push({ ...pp, side: ps.side, nodeId: ps.synth.strip.nodeId });
      }
      allPoles.push(...emitted.poles);
    }

    // Refine exact track yMin/yMax from actual emitted strip port coordinates
    const solidTracksByKey = new Map();
    for (const tr of solidTracks) {
      if (!solidTracksByKey.has(tr.key)) solidTracksByKey.set(tr.key, []);
      solidTracksByKey.get(tr.key).push(tr);
    }
    const fluidTrackByKey = new Map(fluidTracks.map((tr) => [tr.key, tr]));

    for (const bp of allStripBeltPorts) {
      for (const it of bp.beltSpec.items) {
        const list = solidTracksByKey.get(it.key);
        if (!list) continue;
        const tr = list[bp.subRowIdx % list.length];
        if (bp.y < tr.yMin) tr.yMin = bp.y;
        if (bp.y > tr.yMax) tr.yMax = bp.y;
      }
    }
    for (const pp of allStripPipePorts) {
      const tr = fluidTrackByKey.get(pp.fluidKey);
      if (!tr) continue;
      if (pp.y < tr.yMin) tr.yMin = pp.y;
      if (pp.y > tr.yMax) tr.yMax = pp.y;
    }

    // Emit central vertical Belt Bus trunks and Pipe Bus trunks
    const ioStubs = [];
    for (const tr of solidTracks) {
      const yTop = tr.extIn ? TOP_HEADER_Y + 1 : tr.yMin;
      const yBot = tr.extOut ? BOTTOM_FOOTER_Y - 1 : tr.yMax;
      tr.actualYMin = yTop;
      tr.actualYMax = yBot;
      for (let gy = yTop; gy <= yBot; gy++) {
        if (!ctx.isOccupied(tr.x, gy)) {
          ctx.addEntity({
            name: logistics.belt.n,
            kind: "transport-belt",
            tx0: tr.x,
            ty0: gy,
            tw: 1,
            th: 1,
            dir: tr.dir,
            itemKeys: [tr.key],
            rate: tr.rate / tr.laneCount,
          });
        }
      }
      if (tr.extIn) {
        ioStubs.push({
          id: `in:${tr.id}`,
          kind: "input",
          roleKind: tr.extInMeta ? tr.extInMeta.roleKind : "input",
          roleLabel: tr.extInMeta ? tr.extInMeta.roleLabel : "Input",
          itemKey: tr.key,
          itemKind: "item",
          name: tr.name,
          localized: tr.localized,
          icon: tr.icon,
          rate: tr.rate / tr.laneCount,
          laneIdx: tr.laneIdx,
          laneCount: tr.laneCount,
          x: tr.x + 0.5,
          y: yTop - 0.5,
          dir: 8,
        });
      }
      if (tr.extOut) {
        ioStubs.push({
          id: `out:${tr.id}`,
          kind: "output",
          roleKind: tr.extOutMeta ? tr.extOutMeta.roleKind : "output",
          roleLabel: tr.extOutMeta ? tr.extOutMeta.roleLabel : "Output",
          itemKey: tr.key,
          itemKind: "item",
          name: tr.name,
          localized: tr.localized,
          icon: tr.icon,
          rate: tr.rate / tr.laneCount,
          laneIdx: tr.laneIdx,
          laneCount: tr.laneCount,
          x: tr.x + 0.5,
          y: yBot + 1.5,
          dir: 8,
        });
      }
    }

    for (const tr of fluidTracks) {
      const yTop = tr.extIn ? TOP_HEADER_Y + 1 : tr.yMin;
      const yBot = tr.extOut ? BOTTOM_FOOTER_Y - 1 : tr.yMax;
      tr.actualYMin = yTop;
      tr.actualYMax = yBot;
      for (let gy = yTop; gy <= yBot; gy++) {
        if (!ctx.isOccupied(tr.x, gy)) {
          ctx.addEntity({
            name: logistics.pipe.n,
            kind: "pipe",
            tx0: tr.x,
            ty0: gy,
            tw: 1,
            th: 1,
            dir: 0,
            fluidKey: tr.key,
            itemKeys: [tr.key],
            rate: tr.rate,
          });
        }
      }
      if (tr.extIn) {
        ioStubs.push({
          id: `in:${tr.id}`,
          kind: "input",
          roleKind: tr.extInMeta ? tr.extInMeta.roleKind : "input",
          roleLabel: tr.extInMeta ? tr.extInMeta.roleLabel : "Fluid Input",
          itemKey: tr.key,
          itemKind: "fluid",
          name: tr.name,
          localized: tr.localized,
          icon: tr.icon,
          rate: tr.rate,
          laneIdx: 0,
          laneCount: 1,
          x: tr.x + 0.5,
          y: yTop - 0.5,
          dir: 8,
        });
      }
      if (tr.extOut) {
        ioStubs.push({
          id: `out:${tr.id}`,
          kind: "output",
          roleKind: tr.extOutMeta ? tr.extOutMeta.roleKind : "output",
          roleLabel: tr.extOutMeta ? tr.extOutMeta.roleLabel : "Fluid Output",
          itemKey: tr.key,
          itemKind: "fluid",
          name: tr.name,
          localized: tr.localized,
          icon: tr.icon,
          rate: tr.rate,
          laneIdx: 0,
          laneCount: 1,
          x: tr.x + 0.5,
          y: yBot + 1.5,
          dir: 8,
        });
      }
    }

    // Track used tap rows globally so NO two horizontal bus taps collide on the same row `y`,
    // pipe tap rows stay >= 2 tiles apart (zero fluid mixing across adjacent rows!),
    // AND belt taps into the same 4-belt group keep >= 3 tiles vertical spacing for clean vertical underground dips!
    const usedTapRows = new Set();
    const usedPipeTapRows = new Set();
    const usedGroupTapRows = new Map(); // groupIdx -> Set<y>

    const claimTapRow = (preferredY, groupIdx, isPipe) => {
      const gSet = groupIdx != null ? (usedGroupTapRows.get(groupIdx) || new Set()) : null;
      const isOk = (y) => {
        if (usedTapRows.has(y)) return false;
        if (isPipe) {
          if (usedPipeTapRows.has(y - 1) || usedPipeTapRows.has(y + 1)) return false;
        }
        if (gSet) {
          for (const gy of gSet) {
            if (Math.abs(gy - y) < 3) return false;
          }
        }
        return true;
      };
      for (let d = 0; d < 120; d++) {
        const cands = d === 0 ? [preferredY] : [preferredY + d, preferredY - d];
        for (const cy of cands) {
          if (cy < TOP_HEADER_Y + 2 || cy > BOTTOM_FOOTER_Y - 2) continue;
          if (isOk(cy)) {
            usedTapRows.add(cy);
            if (isPipe) usedPipeTapRows.add(cy);
            if (groupIdx != null) {
              if (!usedGroupTapRows.has(groupIdx)) usedGroupTapRows.set(groupIdx, new Set());
              usedGroupTapRows.get(groupIdx).add(cy);
            }
            return cy;
          }
        }
      }
      return preferredY;
    };

    // 4a. Route Pipe Taps (strip pipe port -> vertical pipe bus column)
    for (const pp of allStripPipePorts) {
      const tr = fluidTrackByKey.get(pp.fluidKey);
      if (!tr) continue;
      const tapY = claimTapRow(pp.y, null, true);
      const isLeft = pp.side < 0;
      const corridorX = isLeft ? pp.edgeX + 2 : pp.edgeX - 2;

      // Step out from strip edge to corridorX, vertically to tapY, then horizontally to tr.x!
      const stepFromStrip = isLeft ? 1 : -1;
      for (let gx = pp.edgeX + stepFromStrip; gx !== corridorX + stepFromStrip; gx += stepFromStrip) {
        if (!ctx.isOccupied(gx, pp.y) && !wouldPipeMixAt(ctx, gx, pp.y, pp.fluidKey, null)) {
          ctx.addEntity({
            name: logistics.pipe.n,
            kind: "pipe",
            tx0: gx,
            ty0: pp.y,
            tw: 1,
            th: 1,
            dir: 0,
            fluidKey: pp.fluidKey,
            itemKeys: [pp.fluidKey],
            nodeId: pp.nodeId,
          });
        }
      }

      // Vertical jog in corridorX if tapY !== pp.y
      if (tapY !== pp.y) {
        const vStep = tapY > pp.y ? 1 : -1;
        for (let gy = pp.y + vStep; gy !== tapY + vStep; gy += vStep) {
          if (!ctx.isOccupied(corridorX, gy) && !wouldPipeMixAt(ctx, corridorX, gy, pp.fluidKey, null)) {
            ctx.addEntity({
              name: logistics.pipe.n,
              kind: "pipe",
              tx0: corridorX,
              ty0: gy,
              tw: 1,
              th: 1,
              dir: 0,
              fluidKey: pp.fluidKey,
              itemKeys: [pp.fluidKey],
              nodeId: pp.nodeId,
            });
          }
        }
      }

      // Horizontal run across bus to `tr.x`!
      // CRITICAL: stop 1 tile BEFORE `tr.x` (`joinX = tr.x + (corridorX < tr.x ? -1 : 1)`):
      // At `joinX`, place a `pipe-to-ground` facing `tr.x` if there's another fluid column on the far side of `joinX`,
      // otherwise place a plain `pipe` or let `routeHorizontalSpan` bridge cleanly!
      const approachDir = corridorX < tr.x ? 4 : 12; // East if coming from Left, West if from Right
      const joinX = tr.x - (corridorX < tr.x ? 1 : -1);

      // Ensure (tr.x, tapY) has our bus pipe
      if (!ctx.isOccupied(tr.x, tapY)) {
        ctx.addEntity({
          name: logistics.pipe.n,
          kind: "pipe",
          tx0: tr.x,
          ty0: tapY,
          tw: 1,
          th: 1,
          dir: 0,
          fluidKey: pp.fluidKey,
          itemKeys: [pp.fluidKey],
        });
      }

      // Check if joinX is between two distinct pipe columns (i.e. adjacent to a different fluid!)
      const foreignAtJoin = wouldPipeMixAt(ctx, joinX, tapY, pp.fluidKey, null);
      if (foreignAtJoin && !ctx.isOccupied(joinX, tapY)) {
        // Find matching entry pipe-to-ground going back toward corridorX within maxDist BEFORE placing joinX
        const backStep = -(corridorX < tr.x ? 1 : -1);
        let entryX = null;
        for (let d = 2; d <= logistics.pipeUgMaxDist; d++) {
          const cx = joinX + backStep * d;
          if ((backStep < 0 && cx < corridorX) || (backStep > 0 && cx > corridorX)) break;
          if (!ctx.isOccupied(cx, tapY) && !wouldPipeMixAt(ctx, cx, tapY, pp.fluidKey, OPP_DIR[approachDir])) {
            entryX = cx;
            const nextBack = cx + backStep;
            const nbEnt = ctx.getEntityAt(nextBack, tapY);
            if (nbEnt && (nbEnt.kind === "pipe" || nbEnt.kind === "pipe-to-ground") && nbEnt.fluidKey !== pp.fluidKey) {
              continue;
            }
            break;
          }
        }
        if (entryX != null) {
          ctx.addEntity({
            name: logistics.pipeToGround.n,
            kind: "pipe-to-ground",
            tx0: joinX,
            ty0: tapY,
            tw: 1,
            th: 1,
            dir: approachDir,
            fluidKey: pp.fluidKey,
            itemKeys: [pp.fluidKey],
            nodeId: pp.nodeId,
          });
          ctx.addEntity({
            name: logistics.pipeToGround.n,
            kind: "pipe-to-ground",
            tx0: entryX,
            ty0: tapY,
            tw: 1,
            th: 1,
            dir: OPP_DIR[approachDir],
            fluidKey: pp.fluidKey,
            itemKeys: [pp.fluidKey],
            nodeId: pp.nodeId,
          });
          if (Math.abs(entryX - corridorX) > 1) {
            routeHorizontalSpan(
              ctx,
              tapY,
              corridorX + (corridorX < entryX ? 1 : -1),
              entryX - (corridorX < entryX ? 1 : -1),
              "pipe",
              approachDir,
              logistics.pipe,
              logistics.pipeToGround,
              logistics.pipeUgMaxDist,
              [pp.fluidKey],
              pp.fluidKey,
              pp.nodeId
            );
          }
        }
      } else {
        routeHorizontalSpan(
          ctx,
          tapY,
          corridorX + (corridorX < tr.x ? 1 : -1),
          joinX,
          "pipe",
          approachDir,
          logistics.pipe,
          logistics.pipeToGround,
          logistics.pipeUgMaxDist,
          [pp.fluidKey],
          pp.fluidKey,
          pp.nodeId
        );
      }
    }

    // 4b. Route Belt Taps (strip belt port -> vertical belt bus column with splitters & 2-to-1 half-belt mergers)
    for (const bp of allStripBeltPorts) {
      const isLeft = bp.side < 0;
      const isInput = bp.role === "in";
      const items = bp.beltSpec.items;

      // Route each item carried on this strip belt (1 item for full/single belt, 2 items for half-paired belt)
      for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
        const it = items[itemIdx];
        const trList = solidTracksByKey.get(it.key);
        if (!trList || !trList.length) continue;
        const tr = trList[bp.subRowIdx % trList.length];

        // Pick tap row `tapY`: for 2nd item of a half-belt, offset cleanly by 3 tiles so it side-loads onto the main belt!
        const desiredY = itemIdx === 0 ? bp.y : (bp.y + 3 <= BOTTOM_FOOTER_Y - 2 ? bp.y + 3 : bp.y - 3);
        const tapY = claimTapRow(desiredY, tr.groupIdx);

        // Compute horizontal flow direction between strip and bus
        const stripToBusDir = isLeft ? 4 : 12;
        const flowDir = isInput ? OPP_DIR[stripToBusDir] : stripToBusDir;
        const approachFromLeft = isLeft;

        // Place splitter or turn at `(tr.x, tapY)` on the bus:
        // First duck any OTHER vertical belt columns in the SAME 4-belt group on the approach side
        const gStart = tr.groupIdx * busGeom.beltGroupSize;
        const gEnd = Math.min(busGeom.beltColX.length - 1, gStart + busGeom.beltGroupSize - 1);
        const duckCols = [];
        for (let c = gStart; c <= gEnd; c++) {
          const cx = busGeom.beltColX[c];
          if (cx === tr.x) continue;
          if (approachFromLeft ? cx < tr.x : cx > tr.x) {
            duckCols.push(cx);
          }
        }

        // Check if we can place a 2x1 splitter straddling `(tr.x, tapY)` and its neighbor toward the strip (`sideX`)
        const sideX = approachFromLeft ? tr.x - 1 : tr.x + 1;
        const splitterLeftX = Math.min(tr.x, sideX);
        const sideIsInSameGroup = duckCols.includes(sideX);

        // Duck vertical belts in `duckCols` from `tapY - 1` to `tapY + 1` via underground-belt pairs
        for (const cx of duckCols) {
          const midEnt = ctx.getEntityAt(cx, tapY);
          if (midEnt && midEnt.kind === "transport-belt") {
            const cItems = midEnt.itemKeys;
            const cDir = midEnt.dir;
            ctx.removeEntityAt(cx, tapY);
            const upEnt = ctx.getEntityAt(cx, tapY - 1);
            const dnEnt = ctx.getEntityAt(cx, tapY + 1);
            if (upEnt && upEnt.kind === "transport-belt") ctx.removeEntityAt(cx, tapY - 1);
            if (dnEnt && dnEnt.kind === "transport-belt") ctx.removeEntityAt(cx, tapY + 1);
            if (!ctx.isOccupied(cx, tapY - 1) && !ctx.isOccupied(cx, tapY + 1)) {
              ctx.addEntity({
                name: logistics.undergroundBelt.n,
                kind: "underground-belt",
                tx0: cx,
                ty0: tapY - 1,
                tw: 1,
                th: 1,
                dir: cDir,
                undergroundType: cDir === 8 ? "input" : "output",
                itemKeys: cItems,
              });
              ctx.addEntity({
                name: logistics.undergroundBelt.n,
                kind: "underground-belt",
                tx0: cx,
                ty0: tapY + 1,
                tw: 1,
                th: 1,
                dir: cDir,
                undergroundType: cDir === 8 ? "output" : "input",
                itemKeys: cItems,
              });
            }
          }
        }

        // Replace bus belt at (tr.x, tapY) with a 2x1 splitter if sideX is clear!
        const busEnt = ctx.getEntityAt(tr.x, tapY);
        const sideEnt = ctx.getEntityAt(sideX, tapY);
        let tapStartX = sideX;
        if ((!busEnt || busEnt.kind === "transport-belt") && !sideEnt) {
          if (busEnt) ctx.removeEntityAt(tr.x, tapY);
          const prioritySide = tr.isRecycled ? (approachFromLeft ? "left" : "right") : null;
          ctx.addEntity({
            name: logistics.splitter.n,
            kind: "splitter",
            tx0: splitterLeftX,
            ty0: tapY,
            tw: 2,
            th: 1,
            dir: tr.dir,
            itemKeys: [tr.key],
            splitterPriority: prioritySide,
            nodeId: bp.nodeId,
          });
          // Place turn belt immediately below/above splitter's side port to head horizontally toward/from strip
          const turnY = isInput ? tapY + 1 : tapY - 1;
          const turnX = sideX;
          if (!ctx.isOccupied(turnX, turnY) && !sideIsInSameGroup) {
            ctx.addEntity({
              name: logistics.belt.n,
              kind: "transport-belt",
              tx0: turnX,
              ty0: turnY,
              tw: 1,
              th: 1,
              dir: isInput ? flowDir : tr.dir,
              itemKeys: [tr.key],
              nodeId: bp.nodeId,
            });
          }
          tapStartX = approachFromLeft ? splitterLeftX - 1 : splitterLeftX + 2;
        }

        // Route horizontally between `corridorX` (near strip edge) and `tapStartX` along `tapY`
        const corridorX = isLeft ? bp.edgeX + (itemIdx === 0 ? 1 : 3) : bp.edgeX - (itemIdx === 0 ? 1 : 3);
        const xA = isInput ? tapStartX : corridorX;
        const xB = isInput ? corridorX : tapStartX;
        routeHorizontalSpan(
          ctx,
          tapY,
          xA,
          xB,
          "belt",
          flowDir,
          logistics.belt,
          logistics.undergroundBelt,
          logistics.beltUgMaxDist,
          [it.key],
          null,
          bp.nodeId
        );

        // Connect corridorX vertically to bp.y (and side-load item 1 onto item 0's horizontal entrance belt!)
        if (tapY !== bp.y) {
          const vDir = isInput ? (bp.y > tapY ? 8 : 0) : (tapY > bp.y ? 8 : 0);
          const yFrom = isInput ? tapY : bp.y;
          const yTo = isInput ? bp.y : tapY;
          const vStep = yTo > yFrom ? 1 : -1;
          for (let gy = yFrom; gy !== yTo + vStep; gy += vStep) {
            if (!ctx.isOccupied(corridorX, gy)) {
              ctx.addEntity({
                name: logistics.belt.n,
                kind: "transport-belt",
                tx0: corridorX,
                ty0: gy,
                tw: 1,
                th: 1,
                dir: gy === bp.y && itemIdx === 0 ? flowDir : vDir,
                itemKeys: [it.key],
                nodeId: bp.nodeId,
              });
            }
          }
        }
        // Short bridge from corridorX into strip port (bp.edgeX, bp.y)
        const bridgeStep = isLeft ? -1 : 1;
        for (let gx = corridorX; gx !== bp.edgeX; gx += bridgeStep) {
          if (!ctx.isOccupied(gx, bp.y)) {
            ctx.addEntity({
              name: logistics.belt.n,
              kind: "transport-belt",
              tx0: gx,
              ty0: bp.y,
              tw: 1,
              th: 1,
              dir: flowDir,
              itemKeys: bp.beltSpec.items.map((x) => x.key),
              nodeId: bp.nodeId,
            });
          }
        }
      }
    }

    // 4c. Vertical power backbone along the bus spine connecting all strips into one electric network
    const poleProto = logistics.pole;
    const mwd = poleProto.mwd || 9;
    const poleStep = Math.max(4, Math.floor(mwd) - 1);
    const spinePoleX = busGeom.busLeftX; // Leftmost bus alley (guaranteed free of vertical bus columns!)
    for (let gy = TOP_HEADER_Y + 2; gy <= BOTTOM_FOOTER_Y - 2; gy += poleStep) {
      let placed = false;
      for (const ox of [spinePoleX, spinePoleX + 1, busGeom.busRightX]) {
        if (!ctx.isOccupied(ox, gy) && (poleProto.tw || 1) === 1 && (poleProto.th || 1) === 1) {
          const p = ctx.addEntity({
            name: poleProto.n,
            kind: "electric-pole",
            tx0: ox,
            ty0: gy,
            tw: 1,
            th: 1,
            dir: 0,
            supplyArea: poleProto.sad || 3.5,
            wireDistance: mwd,
          });
          allPoles.push(p);
          placed = true;
          break;
        }
      }
      if (!placed && poleProto.tw > 1) {
        // 2x2 substation on outer bus alley
        const sx = busGeom.busLeftX - 2;
        if (
          !ctx.isOccupied(sx, gy) &&
          !ctx.isOccupied(sx + 1, gy) &&
          !ctx.isOccupied(sx, gy + 1) &&
          !ctx.isOccupied(sx + 1, gy + 1)
        ) {
          const p = ctx.addEntity({
            name: poleProto.n,
            kind: "electric-pole",
            tx0: sx,
            ty0: gy,
            tw: 2,
            th: 2,
            dir: 0,
            supplyArea: poleProto.sad || 9,
            wireDistance: mwd,
          });
          allPoles.push(p);
        }
      }
    }

    // Build copper wire graph between poles within maximum_wire_distance (clean MST + short links)
    const wires = buildPoleWireGraph(allPoles);

    // Post-process belt curves (`beltShape`) and pipe neighbor masks (`pipeMask`) for authentic Factorio sprites
    computeBeltShapesAndPipeMasks(ctx);

    // Compute world bounds
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const e of entities) {
      if (e.tx0 < minX) minX = e.tx0;
      if (e.ty0 < minY) minY = e.ty0;
      if (e.tx0 + e.tw > maxX) maxX = e.tx0 + e.tw;
      if (e.ty0 + e.th > maxY) maxY = e.ty0 + e.th;
    }
    for (const st of ioStubs) {
      if (st.x - 1 < minX) minX = Math.floor(st.x - 1);
      if (st.x + 1 > maxX) maxX = Math.ceil(st.x + 1);
      if (st.y - 1 < minY) minY = Math.floor(st.y - 1);
      if (st.y + 1 > maxY) maxY = Math.ceil(st.y + 1);
    }
    if (!Number.isFinite(minX)) {
      minX = 0; minY = 0; maxX = 16; maxY = 16;
    }

    // Build Bill of Materials
    const bom = buildBom(db, entities);

    // Run Built-In Structural Verifier
    const verification = verifyBlueprint({ entities, wires, logistics, db });

    const busTracks = [
      ...solidTracks.map((tr) => ({
        id: tr.id,
        kind: "belt",
        itemKey: tr.key,
        name: tr.name,
        localized: tr.localized,
        icon: tr.icon,
        x: tr.x,
        y0: tr.actualYMin,
        y1: tr.actualYMax,
        rate: tr.rate / tr.laneCount,
        isRecycled: tr.isRecycled,
      })),
      ...fluidTracks.map((tr) => ({
        id: tr.id,
        kind: "pipe",
        itemKey: tr.key,
        name: tr.name,
        localized: tr.localized,
        icon: tr.icon,
        x: tr.x,
        y0: tr.actualYMin,
        y1: tr.actualYMax,
        rate: tr.rate,
        isRecycled: false,
      })),
    ];

    const elapsedMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;

    return {
      ok: true,
      schemaVersion: 1,
      elapsedMs,
      bounds: {
        minX,
        minY,
        maxX,
        maxY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      },
      busBounds: {
        x0: busGeom.busLeftX,
        x1: busGeom.busRightX + 1,
        y0: TOP_HEADER_Y,
        y1: BOTTOM_FOOTER_Y,
      },
      logisticsUsed: {
        belt: logistics.belt.n,
        undergroundBelt: logistics.undergroundBelt.n,
        splitter: logistics.splitter.n,
        pipe: logistics.pipe.n,
        pipeToGround: logistics.pipeToGround.n,
        pole: logistics.pole.n,
        shortInserter: logistics.shortInserter.n,
        longInserter: logistics.longInserter.n,
        beltSpeed: logistics.beltSpeed,
        beltUgMaxDist: logistics.beltUgMaxDist,
        pipeUgMaxDist: logistics.pipeUgMaxDist,
      },
      entities,
      zones,
      busTracks,
      ioStubs,
      wires,
      bom,
      verification,
    };
  }

  function buildPoleWireGraph(poles) {
    if (poles.length < 2) return [];
    const wires = [];
    const seen = new Set();
    const edgeKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

    // Connect each pole to up to 3 nearest neighbors within min(mwdA, mwdB)
    for (let i = 0; i < poles.length; i++) {
      const a = poles[i];
      const maxA = a.wireDistance || 9;
      const cands = [];
      for (let j = 0; j < poles.length; j++) {
        if (i === j) continue;
        const b = poles[j];
        const maxD = Math.min(maxA, b.wireDistance || 9);
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist <= maxD + 1e-6) {
          cands.push({ j, dist });
        }
      }
      cands.sort((u, v) => u.dist - v.dist);
      for (let k = 0; k < Math.min(3, cands.length); k++) {
        const b = poles[cands[k].j];
        const ek = edgeKey(a.id, b.id);
        if (!seen.has(ek)) {
          seen.add(ek);
          wires.push({ a: a.id, b: b.id, ax: a.x, ay: a.y, bx: b.x, by: b.y });
        }
      }
    }
    return wires;
  }

  function computeBeltShapesAndPipeMasks(ctx) {
    // 1. Build active machine port lookup: "extX,extY" -> Set<dir into machine>
    const machinePortInto = new Map(); // "extX,extY" -> [{ dirToMachine, fluidKey }]
    for (const ent of ctx.entities) {
      if (ent.kind === "machine" && ent.activeFluidPorts) {
        for (const p of ent.activeFluidPorts) {
          const k = tileKey(p.extX, p.extY);
          if (!machinePortInto.has(k)) machinePortInto.set(k, []);
          machinePortInto.get(k).push({ dirToMachine: OPP_DIR[p.dir], fluidKey: p.fluidKey });
        }
      }
    }

    // 2. Pipe 4-bit masks (N=1, E=2, S=4, W=8)
    for (const ent of ctx.entities) {
      if (ent.kind !== "pipe") continue;
      let mask = 0;
      const gx = ent.tx0;
      const gy = ent.ty0;
      for (const d of CARDINALS) {
        const [dx, dy] = DIR_VEC[d];
        const nb = ctx.getEntityAt(gx + dx, gy + dy);
        if (nb) {
          if (nb.kind === "pipe" && (!ent.fluidKey || !nb.fluidKey || nb.fluidKey === ent.fluidKey)) {
            mask |= DIR_BIT[d];
          } else if (
            nb.kind === "pipe-to-ground" &&
            nb.dir === OPP_DIR[d] &&
            (!ent.fluidKey || !nb.fluidKey || nb.fluidKey === ent.fluidKey)
          ) {
            mask |= DIR_BIT[d];
          }
        }
      }
      const mPorts = machinePortInto.get(tileKey(gx, gy));
      if (mPorts) {
        for (const mp of mPorts) {
          if (!ent.fluidKey || !mp.fluidKey || mp.fluidKey === ent.fluidKey) {
            mask |= DIR_BIT[mp.dirToMachine];
          }
        }
      }
      ent.pipeMask = mask;
    }

    // 3. Transport belt curves (`"s"`, `"l"`, `"r"`) matching Factorio 2.1 `BELT_ROW_MAP`
    const beltFeedsInto = (nb, targetX, targetY) => {
      if (!nb) return null;
      if (nb.kind === "transport-belt") {
        const [dx, dy] = DIR_VEC[nb.dir] || [0, 0];
        if (nb.tx0 + dx === targetX && nb.ty0 + dy === targetY) return nb.dir;
      } else if (nb.kind === "underground-belt" && nb.undergroundType === "output") {
        const [dx, dy] = DIR_VEC[nb.dir] || [0, 0];
        if (nb.tx0 + dx === targetX && nb.ty0 + dy === targetY) return nb.dir;
      } else if (nb.kind === "splitter") {
        const [dx, dy] = DIR_VEC[nb.dir] || [0, 0];
        for (let oy = 0; oy < nb.th; oy++) {
          for (let ox = 0; ox < nb.tw; ox++) {
            if (nb.tx0 + ox + dx === targetX && nb.ty0 + oy + dy === targetY) return nb.dir;
          }
        }
      }
      return null;
    };

    for (const ent of ctx.entities) {
      if (ent.kind !== "transport-belt") continue;
      const gx = ent.tx0;
      const gy = ent.ty0;
      const outDir = ent.dir;
      const backDir = OPP_DIR[outDir];
      const [bdx, bdy] = DIR_VEC[backDir];
      const hasBackFeed = beltFeedsInto(ctx.getEntityAt(gx + bdx, gy + bdy), gx, gy) != null;
      if (hasBackFeed) {
        ent.beltShape = "s";
        continue;
      }
      const sideDirs = [];
      for (const d of CARDINALS) {
        if (d === outDir || d === backDir) continue;
        const [dx, dy] = DIR_VEC[d];
        const inDir = beltFeedsInto(ctx.getEntityAt(gx + dx, gy + dy), gx, gy);
        if (inDir != null) sideDirs.push(inDir);
      }
      if (sideDirs.length === 1) {
        const turn = (outDir - sideDirs[0] + 16) % 16;
        ent.beltShape = turn === 4 ? "l" : turn === 12 ? "r" : "s";
      } else {
        ent.beltShape = "s";
      }
    }
  }

  function buildBom(db, entities) {
    const counts = new Map();
    const logProtoByName = new Map();
    if (db && db.proto && db.proto.logistics) {
      for (const bucket of Object.values(db.proto.logistics)) {
        for (const [k, v] of Object.entries(bucket || {})) {
          logProtoByName.set(k, v);
        }
      }
    }
    for (const e of entities) {
      let rec = counts.get(e.name);
      if (!rec) {
        const mp = db && db.machines && db.machines.get(e.name);
        const lp = logProtoByName.get(e.name);
        const it = db && db.items && db.items.get(`item:${e.name}`);
        rec = {
          name: e.name,
          kind: e.kind,
          localized: (mp && mp.l) || (lp && lp.l) || (it && it.l) || e.name,
          icon: (mp && mp.i) || (lp && lp.i) || (it && it.i) || null,
          count: 0,
        };
        counts.set(e.name, rec);
      }
      rec.count += 1;
    }
    const kindOrder = {
      machine: 0,
      "transport-belt": 1,
      "underground-belt": 2,
      splitter: 3,
      inserter: 4,
      pipe: 5,
      "pipe-to-ground": 6,
      "electric-pole": 7,
    };
    return [...counts.values()].sort(
      (a, b) => (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || b.count - a.count || a.name.localeCompare(b.name)
    );
  }

  // ---------------------------------------------------------------------------
  // Built-in Structural Verifier
  // ---------------------------------------------------------------------------

  function verifyBlueprint({ entities, wires, logistics, db }) {
    const errors = [];
    const warnings = [];
    const tileMap = new Map();

    // 1. Collision overlap check
    let overlapCount = 0;
    for (const e of entities) {
      for (let dy = 0; dy < e.th; dy++) {
        for (let dx = 0; dx < e.tw; dx++) {
          const k = tileKey(e.tx0 + dx, e.ty0 + dy);
          if (tileMap.has(k)) {
            overlapCount++;
            if (errors.length < 10) {
              const other = tileMap.get(k);
              errors.push(`Overlap at (${e.tx0 + dx},${e.ty0 + dy}): ${other.name} vs ${e.name}`);
            }
          } else {
            tileMap.set(k, e);
          }
        }
      }
    }

    // 2. Fluid isolation check (zero mixing between distinct fluids across normal & underground connections)
    let fluidMixCount = 0;
    for (const e of entities) {
      if (e.kind !== "pipe" && e.kind !== "pipe-to-ground") continue;
      if (!e.fluidKey) continue;
      for (const d of CARDINALS) {
        if (e.kind === "pipe-to-ground" && d !== e.dir) continue;
        const [dx, dy] = DIR_VEC[d];
        const nb = tileMap.get(tileKey(e.tx0 + dx, e.ty0 + dy));
        if (!nb || !nb.fluidKey || nb.fluidKey === e.fluidKey) continue;
        if (nb.kind === "pipe" || (nb.kind === "pipe-to-ground" && nb.dir === OPP_DIR[d])) {
          fluidMixCount++;
          if (errors.length < 15) {
            errors.push(
              `Fluid mix at (${e.tx0},${e.ty0}) ${e.fluidKey} <-> (${nb.tx0},${nb.ty0}) ${nb.fluidKey}`
            );
          }
        }
      }
    }

    // 3. Underground belt & pipe-to-ground pair reach check
    let badUndergroundCount = 0;
    const beltUgMax = (logistics && logistics.beltUgMaxDist) || 9;
    const pipeUgMax = (logistics && logistics.pipeUgMaxDist) || 10;

    for (const e of entities) {
      if (e.kind === "underground-belt" && e.undergroundType === "input") {
        const [dx, dy] = DIR_VEC[e.dir] || [0, 0];
        let matched = false;
        for (let step = 1; step <= beltUgMax; step++) {
          const nb = tileMap.get(tileKey(e.tx0 + dx * step, e.ty0 + dy * step));
          if (nb && nb.kind === "underground-belt" && nb.name === e.name && nb.dir === e.dir) {
            if (nb.undergroundType === "output") {
              matched = true;
            }
            break;
          }
        }
        if (!matched) {
          badUndergroundCount++;
          if (errors.length < 20) {
            errors.push(`Unpaired underground-belt at (${e.tx0},${e.ty0}) dir=${e.dir}`);
          }
        }
      } else if (e.kind === "pipe-to-ground") {
        // Underground tail shoots in OPP_DIR[e.dir]
        const ugDir = OPP_DIR[e.dir];
        const [dx, dy] = DIR_VEC[ugDir] || [0, 0];
        let matched = false;
        for (let step = 1; step <= pipeUgMax; step++) {
          const nb = tileMap.get(tileKey(e.tx0 + dx * step, e.ty0 + dy * step));
          if (nb && nb.kind === "pipe-to-ground" && nb.name === e.name) {
            if (nb.dir === ugDir) {
              if (nb.fluidKey && e.fluidKey && nb.fluidKey !== e.fluidKey) {
                fluidMixCount++;
                errors.push(`Underground pipe fluid mix at (${e.tx0},${e.ty0}) <-> (${nb.tx0},${nb.ty0})`);
              }
              matched = true;
            }
            break;
          }
        }
        if (!matched) {
          badUndergroundCount++;
          if (errors.length < 20) {
            errors.push(`Unpaired pipe-to-ground at (${e.tx0},${e.ty0}) dir=${e.dir}`);
          }
        }
      }
    }

    // 4. Active machine fluid port connection check
    let unconnectedPorts = 0;
    let totalFluidPorts = 0;
    for (const e of entities) {
      if (e.kind !== "machine" || !e.activeFluidPorts) continue;
      for (const p of e.activeFluidPorts) {
        totalFluidPorts++;
        const nb = tileMap.get(tileKey(p.extX, p.extY));
        const okPipe =
          nb &&
          nb.fluidKey === p.fluidKey &&
          (nb.kind === "pipe" || (nb.kind === "pipe-to-ground" && nb.dir === OPP_DIR[p.dir]));
        if (!okPipe) {
          unconnectedPorts++;
          if (errors.length < 25) {
            errors.push(
              `Unconnected fluid port ${p.fluidKey} on ${e.name} at ext (${p.extX},${p.extY})`
            );
          }
        }
      }
    }

    // 5. Electric power coverage check
    const poles = entities.filter((e) => e.kind === "electric-pole");
    let electricEntities = 0;
    let uncoveredElectric = 0;
    for (const e of entities) {
      let needsPower = false;
      if (e.kind === "machine") {
        const mp = db && db.machines && db.machines.get(e.name);
        needsPower = !mp || mp.es === "electric";
      } else if (e.kind === "inserter") {
        const lp = dbHasInserter(db, e.name) ? db.proto.logistics.inserters[e.name] : null;
        needsPower = !lp || lp.es === "electric";
      }
      if (!needsPower) continue;
      electricEntities++;
      const covered = poles.some((p) => {
        const sad = p.supplyArea || 3.5;
        return (
          e.tx0 + e.tw > p.x - sad + 1e-6 &&
          e.tx0 < p.x + sad - 1e-6 &&
          e.ty0 + e.th > p.y - sad + 1e-6 &&
          e.ty0 < p.y + sad - 1e-6
        );
      });
      if (!covered) {
        uncoveredElectric++;
        if (errors.length < 30) {
          errors.push(`Unpowered ${e.name} at (${e.tx0},${e.ty0})`);
        }
      }
    }

    const ok =
      overlapCount === 0 &&
      fluidMixCount === 0 &&
      badUndergroundCount === 0 &&
      unconnectedPorts === 0 &&
      uncoveredElectric === 0;

    return {
      ok,
      errors,
      warnings,
      stats: {
        entities: entities.length,
        overlaps: overlapCount,
        fluidMixes: fluidMixCount,
        badUndergrounds: badUndergroundCount,
        fluidPortsTotal: totalFluidPorts,
        unconnectedFluidPorts: unconnectedPorts,
        electricEntities,
        uncoveredElectric,
        poles: poles.length,
        wires: (wires || []).length,
      },
    };
  }

  root.BlueprintCompiler = {
    compileBlueprint,
    verifyBlueprint,
    getUnlockedLogisticsOptions,
    transformFluidConn,
    rotatedDims,
  };
})(typeof self !== "undefined" ? self : typeof globalThis !== "undefined" ? globalThis : this);
