/* Pure JavaScript Factorio/Pyanodon tech-aware LP production solver core.
 * Loaded in a classic Web Worker via importScripts() or in Node/tests via globalThis.SolverCore.
 */
(function (root) {
  "use strict";

  const EXCLUDED_CATEGORIES = new Set([
    "py-barreling",
    "py-unbarreling",
    "barreling",
    "ground-borer",
  ]);

  const BARREL_SUBGROUPS = new Set(["fill-barrel", "empty-barrel"]);

  const K2_MATTER_SUBGROUPS = new Set([
    "basic-matter-conversion",
    "basic-matter-deconversion",
    "kr-matter-conversion",
    "kr-matter-deconversion",
  ]);

  const K2_MATTER_MEDIA = new Set([
    "fluid:kr-matter",
    "item:kr-matter-cube",
  ]);

  const SE_STREAM_SUBGROUPS = new Set([
    "materialisation",
    "advanced-particle-stream",
  ]);

  const SE_STREAM_MEDIA = new Set([
    "fluid:se-particle-stream",
    "fluid:se-antimatter-stream",
  ]);

  const MOD_ITEM_PREFIX_RE = /^(kr-|se-)/;

  // Core external boundary materials: utilities, waste streams, bulk minerals, fuels,
  // solvents, and cross-ore raw inputs/plates that should not pull in unrelated subfactories.
  const CORE_EXTERNAL_MATERIALS = new Set([
    // Water, steam, gases, air, coolants & space utilities
    "water", "steam", "oxygen", "hydrogen", "nitrogen", "carbon-dioxide",
    "pressured-air", "flue-gas", "acidgas", "chlorine", "hydrogen-chloride",
    "coal-gas", "syngas", "refsyngas", "coke-oven-gas", "olefin",
    "ammonia", "nitric-acid", "heavy-water", "methane-gas", "space-water",
    "contaminated-space-water", "pyroflux",
    "space-coolant", "space-coolant-hot", "space-coolant-warm",
    "space-coolant-cold", "space-coolant-supercooled", "cryonite-slush",
    // Waste / sludges / tailings / space data & reusable media
    "tailings", "muddy-sludge", "dirty-water", "dirty-water-light", "dirty-water-heavy",
    "waste-water", "water-saline", "al-tailings", "ti-overflow-waste",
    "coal-slime-overflow", "thickened-coal-fines", "ash", "slag",
    "scrap", "contaminated-scrap", "barrel",
    "empty-data", "junk-data", "broken-data", "significant-data",
    "data-storage-substrate", "data-storage-substrate-cleaned",
    "bio-sludge", "contaminated-bio-sludge", "chemical-gel", "nutrient-gel",
    "vitalic-reagent", "vitalic-acid", "fertilizer", "biomass",
    "kr-basic-stabilizer", "kr-charged-basic-stabilizer",
    "matter-stabilizer", "charged-matter-stabilizer",
    "cryonite-ion-exchange-beads", "vulcanite-ion-exchange-beads",
    // Bulk minerals, earths & fuels
    "stone", "gravel", "sand", "pure-sand", "soil", "crushed-stone",
    "limestone", "lime", "borax", "salt", "soda-ash", "sand-casting",
    "quartz", "silicon", "lithium", "lithium-chloride",
    "coal", "raw-coal", "coke", "coal-dust", "coal-slurry", "coarse",
    "rich-dust", "pyrite", "sulfur", "iron-oxide", "iron-stick",
    "filtration-media", "nichrome", "active-carbon",
    "vulcanite-block", "cryonite-rod", "vitamelange-extract", "vitamelange-spice",
    // Petrochemicals, solvents, organics & bio-products
    "tar", "creosote", "crude-oil", "heavy-oil", "light-oil", "petroleum-gas",
    "aromatics", "kerosene", "diesel", "methanol", "biomethanol", "glycerol", "oleochemicals",
    "sulfuric-acid", "boric-acid", "sodium-hydroxide", "sodium-chlorate",
    "acid-solvent", "organic-solvent", "industrial-solvent", "grease",
    "lubricant", "mibc", "armac-12", "alamac", "starch", "z3-reagent",
    "organics", "log", "wood", "ralesia", "ralesia-seeds", "fawogae",
    "mukmoux-fat", "biofilm",
    // Universal transmutation media
    "matter", "particle-stream", "plasma-stream",
    // Cross-ore raw ores & plates/metals
    "iron-ore", "copper-ore", "ore-aluminium", "ore-chromium", "ore-lead",
    "ore-nickel", "ore-tin", "ore-quartz", "nexelit-ore", "ore-titanium",
    "ore-zinc", "uranium-ore", "uranium-238", "uranium-235",
    "iron-plate", "copper-plate", "aluminium-plate", "chromium",
    "lead-plate", "nickel-plate", "tin-plate", "glass", "nexelit-plate",
    "titanium-plate", "zinc-plate", "silver-plate", "steel-plate",
    "copper-cable",
    "rare-metals", "imersite-powder", "imersite-crystal",
    "beryllium-plate", "holmium-plate", "iridium-plate", "naquium-plate",
  ]);

  // Materials inside CORE_EXTERNAL_MATERIALS that are legitimate processing intermediates
  // when bridging arbitrary Input -> Target pairs (e.g. raw-coal -> coal -> coke,
  // stone -> gravel -> sand -> glass, iron-ore -> iron-plate -> electronic-circuit).
  const BRIDGEABLE_MATERIALS = new Set([
    "stone", "gravel", "sand", "pure-sand", "crushed-stone", "limestone", "lime", "soil",
    "quartz", "silicon", "lithium", "lithium-chloride",
    "coal", "raw-coal", "coke", "coal-dust", "coal-slurry", "coarse", "rich-dust",
    "tar", "creosote", "coal-gas", "syngas", "refsyngas", "coke-oven-gas", "olefin",
    "aromatics", "heavy-oil", "light-oil", "petroleum-gas", "methanol", "biomethanol", "kerosene",
    "diesel", "sulfur", "pyrite", "methane-gas", "pyroflux",
    "iron-plate", "copper-plate", "aluminium-plate", "chromium", "lead-plate",
    "nickel-plate", "tin-plate", "glass", "nexelit-plate", "titanium-plate",
    "zinc-plate", "silver-plate", "steel-plate", "copper-cable", "iron-stick",
    "iron-oxide", "wood", "log", "uranium-238", "uranium-235",
    "rare-metals", "imersite-powder", "imersite-crystal",
    "beryllium-plate", "holmium-plate", "iridium-plate", "naquium-plate",
    "vulcanite-block", "cryonite-rod", "vitamelange-extract", "vitamelange-spice",
  ]);

  // Bulk waste/mineral byproducts that should only be promoted when NO direct chain exists
  // (e.g. stone -> glass), never during upgrade probing on ore-to-plate chains (where they
  // are instead controlled by Byproduct Export / Void / Use).
  const MINERAL_BYPRODUCT_NAMES = new Set([
    "stone", "gravel", "sand", "pure-sand", "crushed-stone", "ash", "slag", "tailings",
    "dirty-water",
  ]);

  function stripModItemPrefix(name) {
    return name ? name.replace(MOD_ITEM_PREFIX_RE, "") : "";
  }

  function isCoreExternalName(name) {
    return CORE_EXTERNAL_MATERIALS.has(name) || CORE_EXTERNAL_MATERIALS.has(stripModItemPrefix(name));
  }

  function isBridgeableName(name, extraBridgeables) {
    if (extraBridgeables && extraBridgeables.has(name)) return true;
    return BRIDGEABLE_MATERIALS.has(name) || BRIDGEABLE_MATERIALS.has(stripModItemPrefix(name));
  }

  function isMineralByproductName(name) {
    return MINERAL_BYPRODUCT_NAMES.has(name) || MINERAL_BYPRODUCT_NAMES.has(stripModItemPrefix(name));
  }

  function isBarrelItemKey(key) {
    return Boolean(key && key.startsWith("item:") && key.endsWith("-barrel"));
  }

  function isDeliveryPackageKey(key) {
    return Boolean(
      key &&
      (key.startsWith("item:se-delivery-cannon-package-") || key === "item:se-delivery-cannon-capsule")
    );
  }

  function isBarrelRecipe(r) {
    if (r.sg && BARREL_SUBGROUPS.has(r.sg)) return true;
    if (r.sg == null) {
      if (r.n.endsWith("-barrel") && (r.n.startsWith("empty-") || r.n.startsWith("fill-"))) return true;
      if (
        r.n.endsWith("-barrel") &&
        r.out.length === 1 &&
        r.out[0][1].endsWith("-barrel") &&
        r.in.some((ing) => ing[0] === "item" && ing[1] === "barrel")
      ) {
        return true;
      }
    }
    return false;
  }

  function isRecyclingRecipe(r) {
    if (r.isPrimaryRawRecycling) return false;
    if (r.sg === "recycling" || r.pc === "recycling") return true;
    if (r.sg == null) {
      if (r.pc === "hard-recycling" && !r.n.startsWith("landfill-")) return true;
      if (r.pc === "kr-crushing" && r.n.startsWith("kr-crush-")) return true;
    }
    return false;
  }

  function isLandfillDisposalRecipe(r) {
    return r.pc === "hard-recycling" && (r.sg === "landfill" || r.n.startsWith("landfill-"));
  }

  function isK2MatterRecipe(r) {
    if (r.sg && K2_MATTER_SUBGROUPS.has(r.sg)) return true;
    if (r.sg == null && /^(kr-|se-kr-).*(-to-matter|matter-to-)/.test(r.n)) return true;
    return false;
  }

  function isSEStreamTransmutationRecipe(r) {
    if (r.sg && SE_STREAM_SUBGROUPS.has(r.sg)) return true;
    if (r.sg == null && /^se-(kr-)?matter-fusion-/.test(r.n)) return true;
    return false;
  }

  /**
   * Context-aware recipe filter excluding barreling, delivery-cannon packaging, salvage/recycling
   * loops, landfill-from-ore disposal, and universal matter/particle transmutation unless the
   * user explicitly selects a relevant input or target item.
   */
  function isRecipeExcludedForContext(r, ctx) {
    if (!r || r.h || r.v || EXCLUDED_CATEGORIES.has(r.pc)) return true;
    const inputKey = ctx && ctx.inputKey ? ctx.inputKey : null;
    const targetKey = ctx && ctx.targetKey ? ctx.targetKey : null;

    if (isBarrelRecipe(r)) {
      if (!isBarrelItemKey(inputKey) && !isBarrelItemKey(targetKey)) return true;
    }
    if (r.pc === "delivery-cannon") {
      if (!isDeliveryPackageKey(inputKey) && !isDeliveryPackageKey(targetKey)) return true;
    }
    if (isRecyclingRecipe(r)) {
      const explicitRecycleInput = Boolean(inputKey && r.ingKeys.includes(inputKey));
      if (!explicitRecycleInput) return true;
    }
    if (isLandfillDisposalRecipe(r)) {
      if (targetKey !== "item:landfill") return true;
    }
    if (isK2MatterRecipe(r)) {
      const explicitMatter =
        (inputKey && K2_MATTER_MEDIA.has(inputKey)) ||
        (targetKey && K2_MATTER_MEDIA.has(targetKey));
      if (!explicitMatter) return true;
    }
    if (isSEStreamTransmutationRecipe(r)) {
      const explicitStream =
        (inputKey && SE_STREAM_MEDIA.has(inputKey)) ||
        (targetKey && SE_STREAM_MEDIA.has(targetKey));
      if (!explicitStream) return true;
    }
    return false;
  }

  const SCIENCE_PACK_ORDER = [
    "automation-science-pack",
    "logistic-science-pack",
    "military-science-pack",
    "chemical-science-pack",
    "production-science-pack",
    "utility-science-pack",
    "space-science-pack",
    "metallurgic-science-pack",
    "agricultural-science-pack",
    "electromagnetic-science-pack",
    "cryogenic-science-pack",
    "promethium-science-pack",
  ];

  const SCIENCE_PACK_SHORT = {
    "automation-science-pack": "Automation",
    "logistic-science-pack": "Logistic",
    "military-science-pack": "Military",
    "chemical-science-pack": "Chemical",
    "production-science-pack": "Production",
    "utility-science-pack": "Utility",
    "space-science-pack": "Space",
    "metallurgic-science-pack": "Metallurgic",
    "agricultural-science-pack": "Agricultural",
    "electromagnetic-science-pack": "Electromagnetic",
    "cryogenic-science-pack": "Cryogenic",
    "promethium-science-pack": "Promethium",
  };

  const ABUNDANT_UTILITY_FLUIDS = new Set([
    "water",
    "steam",
    "pressured-air",
    "oxygen",
    "nitrogen",
    "carbon-dioxide",
  ]);

  const TARGET_SUGGESTION_PRIORITY = [
    "item:automation-science-pack",
    "item:logistic-science-pack",
    "item:py-science-pack-1",
    "item:kr-basic-tech-card",
    "item:military-science-pack",
    "item:chemical-science-pack",
    "item:se-rocket-science-pack",
    "item:py-science-pack-2",
    "item:production-science-pack",
    "item:utility-science-pack",
    "item:space-science-pack",
    "item:electronic-circuit",
    "item:advanced-circuit",
    "item:processing-unit",
    "item:iron-plate",
    "item:copper-plate",
    "item:steel-plate",
    "item:glass",
    "item:kr-glass",
    "item:flask",
    "item:aluminium-plate",
    "item:tin-plate",
    "item:lead-plate",
    "item:coke",
    "item:kr-coke",
    "item:kr-silicon",
    "item:kr-rare-metals",
    "item:se-vulcanite-block",
    "item:se-cryonite-rod",
    "item:se-beryllium-plate",
    "item:wood",
    "item:iron-gear-wheel",
    "item:copper-cable",
    "item:transport-belt",
    "item:inserter",
    "item:stone-brick",
    "item:battery",
    "fluid:syngas",
    "fluid:coal-gas",
  ];

  const HIGH_MODEL_STATUS = {
    0: "Unknown / Solver Error",
    7: "Optimal",
    8: "Infeasible",
    9: "Unbounded or Infeasible",
    10: "Unbounded",
    15: "Unknown",
  };

  function itemKey(kind, name) {
    return `${kind}:${name}`;
  }

  function itemNameOf(key) {
    const i = key.indexOf(":");
    return i >= 0 ? key.slice(i + 1) : key;
  }

  function itemKindOf(key) {
    const i = key.indexOf(":");
    return i >= 0 ? key.slice(0, i) : "item";
  }

  function effectiveProductAmount(prod, productivity) {
    // prod = [kind, name, expected_amount, probability, ignored_by_productivity]
    const expected = prod[2];
    if (productivity <= 0) return expected;
    const ignored = prod[4] || 0;
    const eligible = Math.max(0, expected - ignored);
    return expected + productivity * eligible;
  }

  function indexGameData(proto, saveState) {
    const items = new Map();
    const itemsByName = new Map();
    for (const [k, it] of Object.entries(proto.items || {})) {
      items.set(k, it);
      let arr = itemsByName.get(it.n);
      if (!arr) {
        arr = [];
        itemsByName.set(it.n, arr);
      }
      arr.push(k);
    }

    const machines = new Map();
    const machinesByCategory = new Map();
    for (const [name, m] of Object.entries(proto.machines || {})) {
      machines.set(name, m);
      for (const c of m.cats || []) {
        let list = machinesByCategory.get(c);
        if (!list) {
          list = [];
          machinesByCategory.set(c, list);
        }
        list.push(m);
      }
    }

    const modules = proto.modules || [];
    const modulesByName = new Map(modules.map((m) => [m.n, m]));

    const beacons = proto.beacons || [];
    const beaconsByName = new Map(beacons.map((b) => [b.n, b]));

    const recipes = new Map();
    const voidRecipesByItem = new Map();
    const allRecipesList = [];
    for (const [name, r] of Object.entries(proto.recipes || {})) {
      const ingAmts = new Map();
      for (const ing of r.in || []) {
        const k = itemKey(ing[0], ing[1]);
        ingAmts.set(k, (ingAmts.get(k) || 0) + ing[2]);
      }
      const prodAmts = new Map();
      for (const p of r.out || []) {
        const k = itemKey(p[0], p[1]);
        prodAmts.set(k, (prodAmts.get(k) || 0) + p[2]);
      }
      const ingKeys = [...ingAmts.keys()];
      const prodKeys = [...prodAmts.keys()];
      // Net-consumed / net-produced keys exclude catalytic self-returns (out <= in) from graph traversal
      const netIngKeys = ingKeys.filter((k) => (ingAmts.get(k) || 0) > (prodAmts.get(k) || 0) + 1e-12);
      const netProdKeys = prodKeys.filter((k) => (prodAmts.get(k) || 0) > (ingAmts.get(k) || 0) + 1e-12);
      const rec = {
        ...r,
        ingKeys,
        prodKeys,
        netIngKeys,
        netProdKeys,
      };
      recipes.set(name, rec);
      allRecipesList.push(rec);
      if (rec.v && rec.in.length === 1) {
        const ik = rec.ingKeys[0];
        if (!voidRecipesByItem.has(ik)) {
          voidRecipesByItem.set(ik, rec);
        }
      }
    }

    // Mark primary raw-resource recycling recipes (e.g. Fulgora `scrap-recycling`), whose sole input
    // is a raw mineable resource not crafted by any normal recipe and which yields distinct products.
    const rawResourceSet = new Set(proto.raw_resources || []);
    const normalProducedKeys = new Set();
    for (const rec of allRecipesList) {
      if (rec.h || rec.v || rec.pc === "recycling" || rec.sg === "recycling") continue;
      for (const pk of rec.prodKeys) {
        normalProducedKeys.add(pk);
      }
    }
    for (const rec of allRecipesList) {
      if ((rec.pc === "recycling" || rec.sg === "recycling") && rec.ingKeys.length === 1) {
        const soleIn = rec.ingKeys[0];
        if (
          rawResourceSet.has(soleIn) &&
          !normalProducedKeys.has(soleIn) &&
          rec.prodKeys.some((pk) => pk !== soleIn)
        ) {
          rec.isPrimaryRawRecycling = true;
        }
      }
    }

    const technologies = new Map();
    for (const [name, t] of Object.entries(proto.technologies || {})) {
      technologies.set(name, t);
    }

    // Derive dynamic science-pack progression order from the tech tree (vanilla/Py/SE/K2/Space Age)
    const techDepthMemo = new Map();
    const techVisiting = new Set();
    function computeTechDepth(tname) {
      if (techDepthMemo.has(tname)) return techDepthMemo.get(tname);
      if (techVisiting.has(tname)) return 0;
      const t = technologies.get(tname);
      if (!t || !t.pre || !t.pre.length) {
        techDepthMemo.set(tname, 0);
        return 0;
      }
      techVisiting.add(tname);
      let maxD = 0;
      for (const p of t.pre) {
        const d = computeTechDepth(p) + 1;
        if (d > maxD) maxD = d;
      }
      techVisiting.delete(tname);
      techDepthMemo.set(tname, maxD);
      return maxD;
    }

    const packStats = new Map();
    for (const [tname, t] of technologies) {
      if (!t || t.tr || !t.ing || !t.ing.length) continue;
      const depth = computeTechDepth(tname);
      const packCount = t.ing.length;
      for (const [pack] of t.ing) {
        let st = packStats.get(pack);
        if (!st) {
          st = { minDepth: depth, minPacks: packCount, count: 0 };
          packStats.set(pack, st);
        } else {
          if (depth < st.minDepth) st.minDepth = depth;
          if (packCount < st.minPacks) st.minPacks = packCount;
        }
        st.count += 1;
      }
    }

    const sciencePackOrder = [...packStats.keys()].sort((a, b) => {
      const va = SCIENCE_PACK_ORDER.indexOf(a);
      const vb = SCIENCE_PACK_ORDER.indexOf(b);
      if (va >= 0 && vb >= 0) return va - vb;
      const sa = packStats.get(a);
      const sb = packStats.get(b);
      if (sa.minDepth !== sb.minDepth) return sa.minDepth - sb.minDepth;
      if (sa.minPacks !== sb.minPacks) return sa.minPacks - sb.minPacks;
      if (va >= 0) return -1;
      if (vb >= 0) return 1;
      return a.localeCompare(b);
    });
    const sciencePackRank = new Map(sciencePackOrder.map((p, idx) => [p, idx]));

    const saveResearched = new Set(saveState.researched_techs || []);
    const saveEnabledRecipes = new Set(saveState.enabled_recipes || []);
    const saveProdBonuses = new Map(Object.entries(saveState.recipe_productivity_bonuses || {}));
    const saveUnlockedMachines = new Set(saveState.unlocked_machines || []);
    const saveUnlockedModules = new Set(saveState.unlocked_modules || []);
    const saveUnlockedBeacons = new Set(saveState.unlocked_beacons || []);

    return {
      proto,
      saveState,
      items,
      itemsByName,
      machines,
      machinesByCategory,
      modules,
      modulesByName,
      beacons,
      beaconsByName,
      recipes,
      allRecipesList,
      voidRecipesByItem,
      technologies,
      sciencePackOrder,
      sciencePackRank,
      saveResearched,
      saveEnabledRecipes,
      saveProdBonuses,
      saveUnlockedMachines,
      saveUnlockedModules,
      saveUnlockedBeacons,
    };
  }

  function techSciencePackRank(db, tech) {
    if (!tech || !tech.ing || !tech.ing.length) return 0;
    const rankMap = db && db.sciencePackRank;
    let best = 0;
    for (const [pack] of tech.ing) {
      const idx = rankMap && rankMap.has(pack) ? rankMap.get(pack) : SCIENCE_PACK_ORDER.indexOf(pack);
      if (idx > best) best = idx;
    }
    return best;
  }

  function sciencePackShortLabel(db, packName) {
    if (SCIENCE_PACK_SHORT[packName]) return SCIENCE_PACK_SHORT[packName];
    const it = db && db.items ? db.items.get(`item:${packName}`) : null;
    const raw = (it && it.l) || packName.replace(/^(kr-|se-|py-)/, "").replace(/-/g, " ");
    const cleaned = raw
      .replace(/\s+science\s+pack\b/i, "")
      .replace(/\s+tech\s+card\b/i, "")
      .trim();
    return cleaned || raw;
  }

  function collectTechPrereqClosure(db, targetTechs, alreadyUnlocked) {
    const needed = [];
    const visited = new Set();
    function dfs(tname) {
      if (visited.has(tname) || alreadyUnlocked.has(tname)) return;
      const t = db.technologies.get(tname);
      if (!t) return;
      visited.add(tname);
      for (const p of t.pre || []) {
        dfs(p);
      }
      needed.push(tname);
    }
    for (const tn of targetTechs) dfs(tn);
    return needed;
  }

  function recomputeUnlockedEntities(db, enabledRecipes, baseMachines, baseModules, baseBeacons) {
    const craftable = new Set();
    for (const rname of enabledRecipes) {
      const r = db.recipes.get(rname);
      if (!r) continue;
      for (const p of r.out) {
        if (p[0] === "item") craftable.add(p[1]);
      }
    }
    const unlockedMachines = new Set(baseMachines);
    for (const [mname, m] of db.machines) {
      if (m.pi && craftable.has(m.pi)) unlockedMachines.add(mname);
    }
    const unlockedModules = new Set(baseModules);
    for (const mod of db.modules) {
      if (craftable.has(mod.n)) unlockedModules.add(mod.n);
    }
    const unlockedBeacons = new Set(baseBeacons);
    for (const b of db.beacons) {
      if (b.pi && craftable.has(b.pi)) unlockedBeacons.add(b.n);
    }
    return { unlockedMachines, unlockedModules, unlockedBeacons };
  }

  function createTechContext(db, techSpec) {
    const spec = techSpec || { kind: "current" };
    const extraTechs = Array.isArray(spec.extraTechs) ? spec.extraTechs : [];

    // Base save enabled non-hidden, non-void recipes
    const baseRecipes = new Set();
    for (const rname of db.saveEnabledRecipes) {
      const r = db.recipes.get(rname);
      if (r && !r.h && !r.v) baseRecipes.add(rname);
    }

    if (spec.kind === "all") {
      const allTechs = new Set(db.technologies.keys());
      const allRecipes = new Set();
      for (const r of db.allRecipesList) {
        if (!r.h && !r.v) allRecipes.add(r.n);
      }
      const allMachines = new Set(db.machines.keys());
      const allModules = new Set(db.modules.map((m) => m.n));
      const allBeacons = new Set(db.beacons.map((b) => b.n));
      return {
        label: spec.label || "All Techs Unlocked",
        kind: "all",
        unlockedTechs: allTechs,
        enabledRecipes: allRecipes,
        unlockedMachines: allMachines,
        unlockedModules: allModules,
        unlockedBeacons: allBeacons,
        addedTechs: [],
        addedSciencePacks: {},
        baseSaveRecipes: baseRecipes,
      };
    }

    let unlockedTechs = new Set(db.saveResearched);
    let enabledRecipes = new Set(baseRecipes);
    let targetUnlockTechs = [...extraTechs];
    let disabledTechs = new Set();
    let label = spec.label || "Current Save Tech";

    if (spec.kind === "stage" && spec.prefix != null && spec.stage != null) {
      const re = new RegExp(`^${spec.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-mk0?(\\d+)$`);
      for (const tname of db.technologies.keys()) {
        const m = re.exec(tname);
        if (!m) continue;
        const num = parseInt(m[1], 10);
        if (num > spec.stage) {
          disabledTechs.add(tname);
        } else if (num <= spec.stage && !unlockedTechs.has(tname)) {
          targetUnlockTechs.push(tname);
        }
      }
      label = spec.label || `Stage ${spec.stage}`;
    } else if (spec.kind === "tier" && spec.maxPack) {
      const maxRank =
        db.sciencePackRank && db.sciencePackRank.has(spec.maxPack)
          ? db.sciencePackRank.get(spec.maxPack)
          : SCIENCE_PACK_ORDER.indexOf(spec.maxPack);
      if (maxRank >= 0) {
        for (const [tname, t] of db.technologies) {
          if (unlockedTechs.has(tname)) continue;
          if (!t.tr && techSciencePackRank(db, t) <= maxRank) {
            targetUnlockTechs.push(tname);
          }
        }
      }
      label = spec.label || `+${sciencePackShortLabel(db, spec.maxPack)} Sci`;
    }

    const needed = collectTechPrereqClosure(db, targetUnlockTechs, unlockedTechs);
    const addedSciencePacks = {};
    for (const tn of needed) {
      unlockedTechs.add(tn);
      const t = db.technologies.get(tn);
      if (!t) continue;
      for (const rname of t.un || []) {
        const r = db.recipes.get(rname);
        if (r && !r.h && !r.v) enabledRecipes.add(rname);
      }
      if (t.uc) {
        for (const [pack, amt] of t.ing || []) {
          addedSciencePacks[pack] = (addedSciencePacks[pack] || 0) + t.uc * amt;
        }
      }
    }

    for (const tn of disabledTechs) {
      unlockedTechs.delete(tn);
      const t = db.technologies.get(tn);
      if (!t) continue;
      for (const rname of t.un || []) {
        enabledRecipes.delete(rname);
      }
    }

    const { unlockedMachines, unlockedModules, unlockedBeacons } = recomputeUnlockedEntities(
      db,
      enabledRecipes,
      db.saveUnlockedMachines,
      db.saveUnlockedModules,
      db.saveUnlockedBeacons
    );

    if (spec.kind === "current" && needed.length > 0 && !spec.label) {
      label = `Save + ${needed.length} What-If`;
    }

    return {
      label,
      kind: spec.kind || "current",
      unlockedTechs,
      enabledRecipes,
      unlockedMachines,
      unlockedModules,
      unlockedBeacons,
      addedTechs: needed,
      addedSciencePacks,
      baseSaveRecipes: baseRecipes,
    };
  }

  function buildConsumerIndex(db, techCtx, excludedRecipes, filterCtx) {
    const consumers = new Map();
    const enabledPool = new Map();
    for (const rname of techCtx.enabledRecipes) {
      if (excludedRecipes && excludedRecipes.has(rname)) continue;
      const r = db.recipes.get(rname);
      if (isRecipeExcludedForContext(r, filterCtx)) continue;
      if (!r.out.length) continue;
      enabledPool.set(rname, r);
      for (const ik of r.netIngKeys) {
        let arr = consumers.get(ik);
        if (!arr) {
          arr = [];
          consumers.set(ik, arr);
        }
        arr.push(r);
      }
    }
    return { consumers, enabledPool };
  }

  function buildProducerIndex(db, techCtx, excludedRecipes, filterCtx) {
    const producers = new Map();
    const fallbackProducers = new Map();
    const enabledPool = new Map();
    for (const rname of techCtx.enabledRecipes) {
      if (excludedRecipes && excludedRecipes.has(rname)) continue;
      const r = db.recipes.get(rname);
      if (!r || r.h || r.v || EXCLUDED_CATEGORIES.has(r.pc)) continue;
      if (!r.out.length) continue;
      const excludedByCtx = isRecipeExcludedForContext(r, filterCtx);
      if (!excludedByCtx) {
        enabledPool.set(rname, r);
        for (const pk of r.prodKeys) {
          let arr = producers.get(pk);
          if (!arr) {
            arr = [];
            producers.set(pk, arr);
          }
          arr.push(r);
        }
      } else {
        for (const pk of r.prodKeys) {
          let arr = fallbackProducers.get(pk);
          if (!arr) {
            arr = [];
            fallbackProducers.set(pk, arr);
          }
          arr.push(r);
        }
      }
    }
    return { producers, fallbackProducers, enabledPool };
  }

  /**
   * Find unlocked non-void net-producing recipes for itemKey with Pyanodon's byproduct guard:
   * prefer sole-product, main_product-matching, or co-product (!mpr) recipes; fall back to
   * all unlocked net producers only if no primary/co-product recipe exists.
   */
  function findTargetProducersForItem(producersMap, key, fallbackProducersMap) {
    const selectFrom = (map) => {
      const raw = map ? map.get(key) : null;
      if (!raw || !raw.length) return [];

      const eligible = [];
      for (const r of raw) {
        let inAmt = 0;
        for (const ing of r.in) {
          if (itemKey(ing[0], ing[1]) === key) inAmt += ing[2];
        }
        let outAmt = 0;
        for (const prod of r.out) {
          if (itemKey(prod[0], prod[1]) === key) outAmt += prod[2];
        }
        if (outAmt > inAmt + 1e-12) {
          eligible.push(r);
        }
      }
      if (!eligible.length) return [];

      const iName = itemNameOf(key);
      const primary = eligible.filter(
        (r) => r.out.length === 1 || (r.mpr && r.mpr === iName) || !r.mpr
      );
      return primary.length ? primary : eligible;
    };

    const normal = selectFrom(producersMap);
    if (normal.length || !fallbackProducersMap) return normal;
    return selectFrom(fallbackProducersMap);
  }

  /**
   * Return all non-hidden items/fluids that have at least 1 unlocked non-void producer recipe,
   * plus curated quick-pick target suggestions (science packs, circuits, plates, intermediates).
   */
  function computeCraftableTargets(db, techCtx, excludedRecipes) {
    const { producers, fallbackProducers } = buildProducerIndex(db, techCtx, excludedRecipes, null);
    const allKeys = new Set([...producers.keys(), ...fallbackProducers.keys()]);
    const craftable = [];
    for (const key of allKeys) {
      const it = db.items.get(key);
      if (!it || it.h) continue;
      if (findTargetProducersForItem(producers, key, fallbackProducers).length > 0) {
        craftable.push(key);
      }
    }
    craftable.sort((a, b) => db.items.get(a).l.localeCompare(db.items.get(b).l));

    const craftableSet = new Set(craftable);
    const suggested = [];
    const seen = new Set();
    for (const key of TARGET_SUGGESTION_PRIORITY) {
      if (craftableSet.has(key) && !seen.has(key)) {
        seen.add(key);
        suggested.push(key);
      }
      if (suggested.length >= 16) break;
    }
    if (suggested.length < 16) {
      const fallbackPatterns = [
        /(-science-pack|-tech-card)$/,
        /-circuit$/,
        /(-plate|-ingot)$/,
        /(-block|-rod|-gear-wheel|-cable|-brick|glass|coke)$/,
      ];
      const extras = craftable
        .filter((k) => !seen.has(k))
        .map((k) => {
          const n = db.items.get(k).n;
          const idx = fallbackPatterns.findIndex((re) => re.test(n));
          return { k, rank: idx === -1 ? 99 : idx, loc: db.items.get(k).l };
        })
        .filter((x) => x.rank < 99)
        .sort((a, b) => a.rank - b.rank || a.loc.localeCompare(b.loc));
      for (const x of extras) {
        if (suggested.length >= 16) break;
        seen.add(x.k);
        suggested.push(x.k);
      }
    }

    return { targets: craftable, suggested };
  }

  function targetImportWeight(db, key) {
    const it = db.items.get(key);
    if (!it || it.k === "item") return 1.0;
    if (ABUNDANT_UTILITY_FLUIDS.has(it.n) || ABUNDANT_UTILITY_FLUIDS.has(stripModItemPrefix(it.n))) return 0.002;
    return 0.02;
  }

  /**
   * Demand-driven candidate recipe discovery for Target-first mode.
   * Expands recipes for targetKey, any extraSeeds (e.g. extracted intermediates),
   * and any reachable item in localCraftSet.
   */
  function discoverTargetCandidates(producers, targetKey, localCraftSet, extraSeeds, fallbackProducers) {
    const candidatesMap = new Map();
    const visitedLocal = new Set([targetKey]);
    const queue = [targetKey];
    if (extraSeeds) {
      for (const sk of extraSeeds) {
        if (sk && !visitedLocal.has(sk) && findTargetProducersForItem(producers, sk, fallbackProducers).length > 0) {
          visitedLocal.add(sk);
          queue.push(sk);
        }
      }
    }
    let head = 0;

    while (head < queue.length) {
      const k = queue[head++];
      const prods = findTargetProducersForItem(producers, k, fallbackProducers);
      for (const r of prods) {
        candidatesMap.set(r.n, r);
        for (const ik of r.ingKeys) {
          if (localCraftSet.has(ik) && !visitedLocal.has(ik)) {
            if (findTargetProducersForItem(producers, ik, fallbackProducers).length > 0) {
              visitedLocal.add(ik);
              queue.push(ik);
            }
          }
        }
      }
    }

    return { candidatesMap, visitedLocal };
  }

  /**
   * Collect raw resource names directly produced by 1-hop consumers of inputKey
   * (e.g., SE core fragments emitting iron-ore / se-vulcanite / se-core-fragment-omni),
   * so Input-first bridging & reachability can traverse them without unlocking cross-ore leaks.
   */
  function collectDirectRawBridgeables(db, consumers, inputKey) {
    const rawNames = new Set((db.proto.raw_resources || []).map(itemNameOf));
    const direct = new Set();
    const inputName = itemNameOf(inputKey);
    for (const r of consumers.get(inputKey) || []) {
      for (const pk of r.prodKeys) {
        const pn = itemNameOf(pk);
        if (pn !== inputName && rawNames.has(pn)) {
          direct.add(pn);
        }
      }
    }
    // If a specialized core fragment emits se-core-fragment-omni, also allow bridging omni outputs
    if (direct.has("se-core-fragment-omni")) {
      for (const r of consumers.get("item:se-core-fragment-omni") || []) {
        for (const pk of r.prodKeys) {
          const pn = itemNameOf(pk);
          if (pn !== inputName && rawNames.has(pn)) {
            direct.add(pn);
          }
        }
      }
    }
    return direct;
  }

  function buildInputBlockedNames(db, inputKey, targetKey, userExternalNames, userLocalNames) {
    const blockedNames = new Set();
    for (const name of CORE_EXTERNAL_MATERIALS) blockedNames.add(name);
    for (const rk of db.proto.raw_resources || []) blockedNames.add(itemNameOf(rk));
    // Also populate exact modded item names in db whose stripped name is a core external material
    for (const it of db.items.values()) {
      if (isCoreExternalName(it.n)) {
        blockedNames.add(it.n);
      }
    }
    if (userExternalNames) {
      for (const n of userExternalNames) blockedNames.add(n);
    }
    if (userLocalNames) {
      for (const n of userLocalNames) blockedNames.delete(n);
    }
    if (inputKey) blockedNames.delete(itemNameOf(inputKey));
    if (targetKey) blockedNames.delete(itemNameOf(targetKey));
    return blockedNames;
  }

  /**
   * Compute all target item/fluid keys reachable from inputKey under techCtx,
   * traversing non-utility items and bridgeable intermediates (never hard utilities).
   */
  function computeReachableTargets(db, techCtx, inputKey, excludedRecipes) {
    if (!db.items.has(inputKey)) return [];
    const { consumers } = buildConsumerIndex(db, techCtx, excludedRecipes, { inputKey });

    const inputName = itemNameOf(inputKey);
    const directRawBridgeables = collectDirectRawBridgeables(db, consumers, inputKey);

    // Block other raw ores from bleeding across chains during reachability browsing
    const rawSet = new Set((db.proto.raw_resources || []).map(itemNameOf));
    rawSet.delete(inputName);
    rawSet.delete("coal");
    rawSet.delete("stone");
    for (const rn of directRawBridgeables) rawSet.delete(rn);

    const visited = new Set([inputKey]);
    const reachable = new Set();
    const queue = [inputKey];
    let head = 0;

    while (head < queue.length) {
      const curr = queue[head++];
      const list = consumers.get(curr);
      if (!list) continue;
      for (const r of list) {
        for (const pk of r.netProdKeys) {
          if (pk === inputKey) continue;
          reachable.add(pk);
          if (visited.has(pk)) continue;
          const pName = itemNameOf(pk);
          const isHardBlocked =
            pName !== inputName &&
            isCoreExternalName(pName) &&
            !isBridgeableName(pName, directRawBridgeables);
          if (!isHardBlocked && !rawSet.has(pName)) {
            visited.add(pk);
            queue.push(pk);
          }
        }
      }
    }

    return [...reachable]
      .filter((k) => db.items.has(k) && !db.items.get(k).h)
      .sort((a, b) => db.items.get(a).l.localeCompare(db.items.get(b).l));
  }

  /**
   * Standard forward+backward BFS subgraph extraction using an explicit blocked item-name set.
   * Optional extraBackwardSeeds (e.g. extracted intermediates) are admitted as forward sinks
   * and seeded into backward discovery so their producers remain in the candidate subgraph.
   */
  function runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blockedNames, forceIncludeRecipes, extraBackwardSeeds) {
    const fwdItems = new Set([inputKey]);
    const fwdRecipes = new Set();
    const q = [inputKey];
    let head = 0;

    while (head < q.length) {
      const curr = q[head++];
      if (curr === targetKey) continue;
      if (extraBackwardSeeds && extraBackwardSeeds.has(curr)) continue;
      const list = consumers.get(curr);
      if (!list) continue;
      for (const r of list) {
        fwdRecipes.add(r.n);
        for (const pk of r.netProdKeys) {
          if (fwdItems.has(pk)) continue;
          const isExtraSeed = Boolean(extraBackwardSeeds && extraBackwardSeeds.has(pk));
          if (pk === targetKey || isExtraSeed || !blockedNames.has(itemNameOf(pk))) {
            fwdItems.add(pk);
            if (pk !== targetKey && !isExtraSeed) q.push(pk);
          }
        }
      }
    }

    if (forceIncludeRecipes) {
      for (const rn of forceIncludeRecipes) {
        const r = enabledPool.get(rn);
        if (r) {
          fwdRecipes.add(rn);
          for (const pk of r.netProdKeys) fwdItems.add(pk);
        }
      }
    }

    // Backward BFS from targetKey (and reachable extraBackwardSeeds) using only fwdRecipes
    const producersInFwd = new Map();
    for (const rn of fwdRecipes) {
      const r = enabledPool.get(rn);
      for (const pk of r.netProdKeys) {
        let arr = producersInFwd.get(pk);
        if (!arr) {
          arr = [];
          producersInFwd.set(pk, arr);
        }
        arr.push(r);
      }
    }

    const bwdItems = new Set([targetKey]);
    const bwdRecipes = new Set();
    const bq = [targetKey];
    if (extraBackwardSeeds) {
      for (const sk of extraBackwardSeeds) {
        if (sk && sk !== inputKey && sk !== targetKey && fwdItems.has(sk) && !bwdItems.has(sk)) {
          bwdItems.add(sk);
          bq.push(sk);
        }
      }
    }
    let bhead = 0;

    while (bhead < bq.length) {
      const curr = bq[bhead++];
      const plist = producersInFwd.get(curr);
      if (!plist) continue;
      for (const r of plist) {
        if (bwdRecipes.has(r.n)) continue;
        bwdRecipes.add(r.n);
        for (const ik of r.netIngKeys) {
          if (fwdItems.has(ik) && !bwdItems.has(ik)) {
            bwdItems.add(ik);
            bq.push(ik);
          }
        }
      }
    }

    if (forceIncludeRecipes) {
      for (const rn of forceIncludeRecipes) {
        if (enabledPool.has(rn)) bwdRecipes.add(rn);
      }
    }

    const chainIntermediates = new Set();
    for (const k of bwdItems) {
      if (k === inputKey || k === targetKey) continue;
      if (!blockedNames.has(itemNameOf(k))) {
        chainIntermediates.add(k);
      }
    }

    const candidates = [...bwdRecipes].sort().map((rn) => enabledPool.get(rn));
    return { candidates, chainIntermediates, fwdItems };
  }

  /**
   * 0-1 BFS to find minimal bridge items (from BRIDGEABLE_MATERIALS or direct raw bridges)
   * connecting inputKey -> targetKey when the direct blocked pass found no path
   * (e.g. stone -> sand, stone -> glass, iron-ore -> electronic-circuit, core-fragment -> iron-plate).
   */
  function findShortestBridgeMaterials(consumers, inputKey, targetKey, blockedNames, userExternalNames, extraBridgeables) {
    // 0-1 BFS where entering a non-blocked item costs 0, entering a bridgeable blocked item costs 1.
    const dist = new Map([[inputKey, 0]]);
    const parents = new Map(); // key -> Set<parentKey>
    const deque = [inputKey];
    const inputName = itemNameOf(inputKey);

    while (deque.length > 0) {
      const u = deque.shift();
      const du = dist.get(u);
      if (u === targetKey) continue;
      if (dist.has(targetKey) && du > dist.get(targetKey)) continue;

      const list = consumers.get(u);
      if (!list) continue;
      for (const r of list) {
        for (const v of r.netProdKeys) {
          if (v === u || v === inputKey) continue;
          const vName = itemNameOf(v);
          let stepCost = 0;
          if (v !== targetKey && vName !== inputName && blockedNames.has(vName)) {
            if (!isBridgeableName(vName, extraBridgeables) || userExternalNames.has(vName)) {
              continue;
            }
            stepCost = 1;
          }
          const nd = du + stepCost;
          if (nd > 3) continue; // cap at 3 bridge hops so we never wander across the whole modpack
          const prev = dist.get(v);
          if (prev === undefined || nd < prev) {
            dist.set(v, nd);
            parents.set(v, new Set([u]));
            if (stepCost === 0) deque.unshift(v);
            else deque.push(v);
          } else if (nd === prev && parents.has(v)) {
            parents.get(v).add(u);
          }
        }
      }
    }

    if (!dist.has(targetKey)) return new Set();

    // Collect all bridgeable blocked names lying on any shortest-bridge path
    const promoted = new Set();
    const seen = new Set([targetKey]);
    const stack = [targetKey];
    while (stack.length > 0) {
      const curr = stack.pop();
      const cName = itemNameOf(curr);
      if (
        curr !== inputKey &&
        curr !== targetKey &&
        blockedNames.has(cName) &&
        isBridgeableName(cName, extraBridgeables)
      ) {
        promoted.add(cName);
      }
      const pset = parents.get(curr);
      if (!pset) continue;
      for (const p of pset) {
        if (!seen.has(p)) {
          seen.add(p);
          stack.push(p);
        }
      }
    }
    return promoted;
  }

  /**
   * Check for 1-bridge-material upgrades (e.g. raw-coal -> [coal] -> coke,
   * raw-coal -> [tar] -> [coal-gas] -> combustion-mixture1,
   * se-core-fragment-iron-ore -> [se-core-fragment-omni] -> iron-ore) where a
   * non-mineral bridgeable material is directly produced from inputKey and feeds targetKey.
   * forbiddenKeys prevents bouncing back through inputKey or turning an existing direct
   * chain's required external co-reagents into no-import chain intermediates.
   */
  function findDirectUpgradeBridges(
    db,
    consumers,
    inputKey,
    targetKey,
    blockedNames,
    userExternalNames,
    extraBridgeables,
    forbiddenKeys,
    existingPromotedNames
  ) {
    const blockedReturn = new Set([inputKey]);
    if (forbiddenKeys) {
      for (const k of forbiddenKeys) blockedReturn.add(k);
    }

    // 1. Forward from inputKey through non-blocked items, recording hit bridgeable items
    const fwdSeen = new Set([inputKey]);
    const hitBridges = new Set();
    const q = [inputKey];
    let head = 0;
    while (head < q.length) {
      const curr = q[head++];
      if (curr === targetKey) continue;
      for (const r of consumers.get(curr) || []) {
        for (const pk of r.netProdKeys) {
          if (pk === inputKey || pk === targetKey) continue;
          const pName = itemNameOf(pk);
          if (blockedNames.has(pName)) {
            if (
              !blockedReturn.has(pk) &&
              isBridgeableName(pName, extraBridgeables) &&
              !isMineralByproductName(pName) &&
              !userExternalNames.has(pName)
            ) {
              hitBridges.add(pk);
            }
          } else if (!fwdSeen.has(pk) && !blockedReturn.has(pk)) {
            fwdSeen.add(pk);
            q.push(pk);
          }
        }
      }
    }

    const canReachTarget = (startKey, allowedBridges) => {
      if (blockedReturn.has(startKey)) return false;
      const seen = new Set(blockedReturn);
      seen.add(startKey);
      const bq = [startKey];
      let bh = 0;
      while (bh < bq.length) {
        const curr = bq[bh++];
        for (const r of consumers.get(curr) || []) {
          for (const pk of r.netProdKeys) {
            if (pk === targetKey) return true;
            if (seen.has(pk)) continue;
            const pName = itemNameOf(pk);
            if (!blockedNames.has(pName) || (allowedBridges && allowedBridges.has(pName))) {
              seen.add(pk);
              bq.push(pk);
            }
          }
        }
      }
      return false;
    };

    // 2. Pass 1: promote bridgeable items that reach targetKey via non-blocked steps
    //    (skipped when chaining onto existingPromotedNames from shortest-bridge fallback)
    const promoted = new Set();
    if (!existingPromotedNames || existingPromotedNames.size === 0) {
      for (const bk of hitBridges) {
        if (canReachTarget(bk, null)) {
          promoted.add(itemNameOf(bk));
        }
      }
    }

    // 3. Pass 2: when extending shortest-bridge fallback for combustion-mixture targets,
    //    allow non-raw fluid fuel bridgeables (e.g. Py tar -> coal-gas -> combustion-mixture1)
    //    to chain into the already-promoted bridges without pulling in raw resources like coal.
    if (
      existingPromotedNames &&
      existingPromotedNames.size > 0 &&
      itemNameOf(targetKey).startsWith("combustion-mixture")
    ) {
      const rawNames = new Set((db && db.proto && db.proto.raw_resources || []).map(itemNameOf));
      for (const bk of hitBridges) {
        const bName = itemNameOf(bk);
        if (existingPromotedNames.has(bName) || rawNames.has(bName) || itemKindOf(bk) !== "fluid") continue;
        if (canReachTarget(bk, existingPromotedNames)) {
          promoted.add(bName);
        }
      }
    }
    return promoted;
  }

  /**
   * Discover clean 1-to-1 conversion chains turning local byproducts (e.g. stone -> gravel -> sand)
   * into external reagents already required by the chain.
   */
  function discoverByproductRecyclingRecipes(enabledPool, seedKeys, neededReagents, excludedRecipeNames, maxHops) {
    const hops = maxHops || 3;
    const seeds = new Set();
    for (const k of seedKeys) {
      if (!neededReagents.has(k)) seeds.add(k);
    }
    if (!seeds.size || !neededReagents.size) {
      return { recipes: [], intermediates: new Set() };
    }

    const oneToOne = [];
    for (const [rname, r] of enabledPool) {
      if (excludedRecipeNames && excludedRecipeNames.has(rname)) continue;
      if (r.in.length === 1 && r.out.length === 1) {
        oneToOne.push(r);
      }
    }

    const reachable = new Set(seeds);
    const stepRecipes = new Map();
    for (let step = 0; step < hops; step++) {
      let added = false;
      for (const r of oneToOne) {
        if (stepRecipes.has(r.n)) continue;
        const ik = r.ingKeys[0];
        const pk = r.prodKeys[0];
        if (reachable.has(ik) && pk !== ik && (neededReagents.has(pk) || !reachable.has(pk))) {
          stepRecipes.set(r.n, r);
          if (!reachable.has(pk)) {
            reachable.add(pk);
            added = true;
          }
        }
      }
      if (!added) break;
    }

    const hitReagents = new Set();
    for (const k of reachable) {
      if (neededReagents.has(k)) hitReagents.add(k);
    }
    if (!hitReagents.size) return { recipes: [], intermediates: new Set() };

    // Backward prune from hitReagents
    const prodsMap = new Map();
    for (const r of stepRecipes.values()) {
      const pk = r.prodKeys[0];
      let arr = prodsMap.get(pk);
      if (!arr) {
        arr = [];
        prodsMap.set(pk, arr);
      }
      arr.push(r);
    }

    const keptRecipes = new Set();
    const keptIntermediates = new Set();
    const q = [...hitReagents];
    const seen = new Set(hitReagents);
    let head = 0;
    while (head < q.length) {
      const curr = q[head++];
      for (const r of prodsMap.get(curr) || []) {
        if (keptRecipes.has(r.n)) continue;
        keptRecipes.add(r.n);
        const ik = r.ingKeys[0];
        if (!hitReagents.has(ik)) keptIntermediates.add(ik);
        if (!seen.has(ik)) {
          seen.add(ik);
          q.push(ik);
        }
      }
    }

    return {
      recipes: [...keptRecipes].sort().map((rn) => stepRecipes.get(rn)),
      intermediates: keptIntermediates,
    };
  }

  function isEnergyTarget(it) {
    return Boolean(it && (it.fv > 0 || (it.n && it.n.startsWith("combustion-mixture"))));
  }

  /**
   * LP import cost for external reagents in Input-first mode.
   * On energy/fuel-target chains (fuel value > 0 or combustion mixtures), penalize importing
   * external fuel feedstocks (fv > 0) unless explicitly pinned to external_import by the user,
   * preventing massive imported-fuel hijacks (e.g. hydrogen-combustion / supercritical-combustion).
   */
  function inputReagentImportCost(db, reagentKey, targetKey, userExternalItems, applyFuelGuard) {
    if (!applyFuelGuard || (userExternalItems && userExternalItems.has(reagentKey))) {
      return 1e-5;
    }
    const targetIt = db.items.get(targetKey);
    if (!isEnergyTarget(targetIt)) return 1e-5;
    const reagentIt = db.items.get(reagentKey);
    if (!reagentIt || !(reagentIt.fv > 0)) return 1e-5;

    const targetEnergyJ = targetIt.fv > 0 ? targetIt.fv : 200000;
    const energyRatio = reagentIt.fv / targetEnergyJ;
    if (reagentIt.k === "fluid" && targetIt.k === "fluid") {
      return Math.max(0.5, energyRatio);
    }
    return energyRatio;
  }

  /**
   * Discover clean local byproduct conversion & recycling chains for a set of seed byproducts.
   * Combines:
   *  1. Classic 1-to-1 reagent recycling into neededReagents (e.g. stone -> gravel -> sand, steam -> water).
   *  2. Shortest-hop, utility-gated multi-product conversion per seed into chainTargets
   *     (active reagents, active chain intermediates, or target — e.g. coal -> coal-gas + tar + coke).
   */
  function discoverByproductConversions(
    db,
    enabledPool,
    seedKeys,
    neededReagents,
    chainTargets,
    existingRecipes,
    maxHops,
    opts
  ) {
    const hops = maxHops || 3;
    const inputKey = opts && opts.inputKey ? opts.inputKey : null;
    const targetKey = opts && opts.targetKey ? opts.targetKey : null;
    const energyTarget = Boolean(opts && opts.energyTarget);
    const allowedReagents = (opts && opts.allowedReagents) || neededReagents || new Set();
    const chainOnlyGoals = (opts && opts.chainOnlyGoals) || new Set();

    const allGoals = new Set();
    if (neededReagents) {
      for (const g of neededReagents) allGoals.add(g);
    }
    if (chainTargets) {
      for (const g of chainTargets) allGoals.add(g);
    }
    if (inputKey) allGoals.delete(inputKey);

    const allKeptRecipes = new Map();
    const allKeptIntermediates = new Set();
    const hintsBySeed = new Map();

    if (!seedKeys || !allGoals.size) {
      return { recipes: [], intermediates: allKeptIntermediates, hintsBySeed };
    }

    const eligibleRecipes = [];
    for (const [rname, r] of enabledPool) {
      if (existingRecipes && existingRecipes.has(rname)) continue;
      if (r.v || !r.in.length || !r.out.length) continue;
      if (inputKey && r.ingKeys.includes(inputKey)) continue;
      let selfLoop = false;
      for (const ik of r.ingKeys) {
        if (r.prodKeys.includes(ik)) {
          selfLoop = true;
          break;
        }
      }
      if (selfLoop) continue;
      eligibleRecipes.push(r);
    }

    const isAllowedAuxIngredient = (ik) => {
      const name = itemNameOf(ik);
      if (ABUNDANT_UTILITY_FLUIDS.has(name) || ABUNDANT_UTILITY_FLUIDS.has(stripModItemPrefix(name))) return true;
      if (!allowedReagents.has(ik)) return false;
      if (energyTarget) {
        const it = db.items.get(ik);
        if (it && it.fv > 0) return false;
      }
      return true;
    };

    const canExpandIntermediate = (pk) => {
      if (inputKey && pk === inputKey) return false;
      const name = itemNameOf(pk);
      if (ABUNDANT_UTILITY_FLUIDS.has(name) || ABUNDANT_UTILITY_FLUIDS.has(stripModItemPrefix(name))) return false;
      if (isMineralByproductName(name)) return false;
      if (isCoreExternalName(name) && !isBridgeableName(name)) return false;
      return true;
    };

    for (const sk of seedKeys) {
      if (!sk || sk === inputKey) continue;

      const seedRecipes = new Map();
      const seedHitTargets = new Set();
      let seedHitsChain = false;

      // 1. Classic 1-to-1 reagent recycling (handles stone -> gravel -> sand, steam -> water)
      const oneToOneRec = discoverByproductRecyclingRecipes(
        enabledPool,
        new Set([sk]),
        neededReagents || new Set(),
        existingRecipes,
        hops
      );
      for (const r of oneToOneRec.recipes) {
        seedRecipes.set(r.n, r);
        allKeptRecipes.set(r.n, r);
        for (const pk of r.prodKeys) {
          if (neededReagents && neededReagents.has(pk) && pk !== sk) {
            seedHitTargets.add(pk);
          }
        }
      }
      for (const k of oneToOneRec.intermediates) {
        allKeptIntermediates.add(k);
      }

      // 2. Shortest-hop utility-gated multi-product conversion for this seed.
      // When 1-to-1 already found a clean reagent recycling path, only probe chainOnlyGoals
      // so clean 1-to-1 recycling isn't polluted by unrelated multi-output recipes.
      const seedGoals = new Set(oneToOneRec.recipes.length > 0 ? chainOnlyGoals : allGoals);
      seedGoals.delete(sk);
      if (inputKey) seedGoals.delete(inputKey);

      if (seedGoals.size > 0) {
        const isGoalAtHop = (pk, hopNum) => {
          if (!seedGoals.has(pk)) return false;
          // Utility fluids (water/steam/air/etc.) are only valid multi-product targets at 1 hop
          // (unless they are the chain target itself), preventing multi-hop detours just to emit steam.
          if (hopNum > 1 && pk !== targetKey && ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(pk))) {
            return false;
          }
          return true;
        };

        const reachable = new Set([sk]);
        const itemDepth = new Map([[sk, 0]]);
        let frontier = new Set([sk]);
        const stepRecipes = new Map();
        const recipeHop = new Map();
        const hitGoals = new Set();

        for (let step = 0; step < hops; step++) {
          if (!frontier.size) break;
          const hopNum = step + 1;
          const nextFrontier = new Set();
          const hopAddedRecipes = [];

          for (const r of eligibleRecipes) {
            if (stepRecipes.has(r.n)) continue;
            let usesFrontier = false;
            let allIngsOk = true;
            for (const ik of r.ingKeys) {
              if (frontier.has(ik)) {
                usesFrontier = true;
              } else if (!reachable.has(ik) && !isAllowedAuxIngredient(ik)) {
                allIngsOk = false;
                break;
              }
            }
            if (!usesFrontier || !allIngsOk) continue;

            let useful = false;
            for (const pk of r.prodKeys) {
              if (isGoalAtHop(pk, hopNum) || (!reachable.has(pk) && canExpandIntermediate(pk))) {
                useful = true;
                break;
              }
            }
            if (!useful) continue;

            stepRecipes.set(r.n, r);
            recipeHop.set(r.n, hopNum);
            hopAddedRecipes.push(r);
          }

          if (!hopAddedRecipes.length) break;

          for (const r of hopAddedRecipes) {
            for (const pk of r.prodKeys) {
              if (isGoalAtHop(pk, hopNum)) {
                hitGoals.add(pk);
                reachable.add(pk);
                if (!itemDepth.has(pk)) itemDepth.set(pk, hopNum);
              } else if (!reachable.has(pk) && canExpandIntermediate(pk)) {
                reachable.add(pk);
                itemDepth.set(pk, hopNum);
                nextFrontier.add(pk);
              }
            }
          }

          if (hitGoals.size > 0) break;
          frontier = nextFrontier;
        }

        if (hitGoals.size > 0) {
          const prodsMap = new Map();
          for (const r of stepRecipes.values()) {
            for (const pk of r.prodKeys) {
              let arr = prodsMap.get(pk);
              if (!arr) {
                arr = [];
                prodsMap.set(pk, arr);
              }
              arr.push(r);
            }
          }

          const keptRecipes = new Set();
          const q = [...hitGoals];
          const seen = new Set(hitGoals);
          let head = 0;
          while (head < q.length) {
            const curr = q[head++];
            const currDepth = itemDepth.get(curr) || hops;
            for (const r of prodsMap.get(curr) || []) {
              if (keptRecipes.has(r.n)) continue;
              const rHop = recipeHop.get(r.n) || hops;
              if (rHop > currDepth) continue;
              keptRecipes.add(r.n);
              for (const ik of r.ingKeys) {
                if (ik === sk) {
                  allKeptIntermediates.add(ik);
                } else if (reachable.has(ik) && !hitGoals.has(ik) && (itemDepth.get(ik) || 0) < rHop) {
                  if (!neededReagents?.has(ik) && !ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(ik))) {
                    allKeptIntermediates.add(ik);
                  }
                  if (!seen.has(ik)) {
                    seen.add(ik);
                    q.push(ik);
                  }
                }
              }
            }
          }

          for (const rn of [...keptRecipes].sort()) {
            const r = stepRecipes.get(rn);
            seedRecipes.set(rn, r);
            allKeptRecipes.set(rn, r);
          }
          for (const gk of hitGoals) {
            seedHitTargets.add(gk);
            if (chainOnlyGoals.has(gk)) seedHitsChain = true;
          }
        }
      }

      if (seedRecipes.size > 0) {
        const sortedTargetKeys = [...seedHitTargets].sort((a, b) => {
          const aChain = chainOnlyGoals.has(a) ? 0 : 1;
          const bChain = chainOnlyGoals.has(b) ? 0 : 1;
          return aChain - bChain || a.localeCompare(b);
        });
        const targetLabels = sortedTargetKeys
          .slice(0, 3)
          .map((k) => (db.items.has(k) ? db.items.get(k).l : k));
        const recipeLabels = [...seedRecipes.values()]
          .sort((a, b) => a.n.localeCompare(b.n))
          .slice(0, 3)
          .map((r) => r.l || r.n);
        hintsBySeed.set(sk, {
          kind: seedHitsChain ? "chain" : "reagent",
          hits_chain: seedHitsChain,
          target_labels: targetLabels,
          recipe_labels: recipeLabels,
        });
      }
    }

    return {
      recipes: [...allKeptRecipes.keys()].sort().map((rn) => allKeptRecipes.get(rn)),
      intermediates: allKeptIntermediates,
      hintsBySeed,
    };
  }

  function extractActiveGoalsFromSolution(sol, inputKey, targetKey) {
    const activeReagents = new Set((sol.reagents || []).map((r) => r.key));
    const processIds = new Set();
    for (const n of sol.nodes || []) {
      if (n.kind === "recipe" && !n.synthetic_kind) {
        processIds.add(n.id);
      }
    }
    const chainOnlyGoals = new Set([targetKey]);
    for (const e of sol.edges || []) {
      if (
        processIds.has(e.src) &&
        processIds.has(e.dst) &&
        e.item_key !== targetKey &&
        e.item_key !== inputKey &&
        !ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(e.item_key))
      ) {
        chainOnlyGoals.add(e.item_key);
      }
    }
    if (inputKey) chainOnlyGoals.delete(inputKey);
    const chainTargets = new Set([...activeReagents, ...chainOnlyGoals]);
    if (inputKey) chainTargets.delete(inputKey);
    return { activeReagents, chainOnlyGoals, chainTargets };
  }

  function stripUseItemModes(itemModes) {
    const out = {};
    for (const [k, m] of Object.entries(itemModes || {})) {
      if (m !== "use") out[k] = m;
    }
    return out;
  }

  /**
   * Probe post-LP byproducts against the active flow graph (active reagents, active process
   * intermediates, and targetKey) so UI action flags (can_use, use_hint, can_promote) never
   * report phantom routes into unused candidate branches.
   */
  function probeActiveByproductActions(params) {
    const {
      db,
      enabledPool,
      baseCandidatesMap,
      activeNodes,
      edges,
      reagentsOut,
      byproductsOut,
      userUseItems,
      virtualSteamMeta,
      extractedSet,
      inputKey,
      targetKey,
      blockedNames,
      tol,
    } = params;

    const activeReagents = new Set(reagentsOut.keys());
    const processRecipeIds = new Set();
    for (const rn of activeNodes) {
      if (!rn.isVoid && !rn.recipe.syntheticKind) {
        processRecipeIds.add(`recipe:${rn.recipe.n}`);
      }
    }

    const activeIntermediates = new Set();
    for (const e of edges) {
      if (
        processRecipeIds.has(e.src) &&
        processRecipeIds.has(e.dst) &&
        e.item_key !== targetKey &&
        e.item_key !== inputKey &&
        !virtualSteamMeta.has(e.item_key)
      ) {
        activeIntermediates.add(e.item_key);
      }
    }

    const probeKeys = new Set();
    for (const bk of byproductsOut.keys()) probeKeys.add(bk);
    for (const rn of activeNodes) {
      if (
        (rn.recipe.syntheticKind === "burn_boiler" || rn.recipe.syntheticKind === "void_boiler") &&
        rn.recipe.syntheticFuelKey
      ) {
        probeKeys.add(rn.recipe.syntheticFuelKey);
      } else if (rn.isVoid && !rn.recipe.syntheticKind && rn.recipe.in.length === 1) {
        probeKeys.add(rn.recipe.ingKeys[0]);
      }
    }
    for (const bk of userUseItems) {
      if (byproductsOut.has(bk) || !db.items.has(bk)) continue;
      const consumedRate = edges
        .filter((e) => e.item_key === bk && e.src.startsWith("recipe:") && e.dst.startsWith("recipe:"))
        .reduce((a, e) => a + e.rate_per_sec, 0);
      if (consumedRate > tol) probeKeys.add(bk);
    }
    if (inputKey) probeKeys.delete(inputKey);
    probeKeys.delete(targetKey);
    for (const ek of extractedSet) probeKeys.delete(ek);

    const chainOnlyGoals = new Set([targetKey]);
    for (const k of activeIntermediates) {
      if (!ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(k))) {
        chainOnlyGoals.add(k);
      }
    }
    if (inputKey) chainOnlyGoals.delete(inputKey);
    const chainTargets = new Set([...activeReagents, ...chainOnlyGoals]);
    if (inputKey) chainTargets.delete(inputKey);

    const recyclableByproducts = new Set();
    const useHintsByItem = new Map();
    const promotableByproducts = new Set();

    if (probeKeys.size > 0) {
      const probed = discoverByproductConversions(
        db,
        enabledPool,
        probeKeys,
        activeReagents,
        chainTargets,
        baseCandidatesMap,
        3,
        {
          inputKey,
          targetKey,
          energyTarget: isEnergyTarget(db.items.get(targetKey)),
          allowedReagents: activeReagents,
          chainOnlyGoals,
        }
      );
      for (const [bk, hint] of probed.hintsBySeed.entries()) {
        recyclableByproducts.add(bk);
        useHintsByItem.set(bk, hint);
        if (blockedNames) {
          const name = itemNameOf(bk);
          if (
            blockedNames.has(name) &&
            isBridgeableName(name) &&
            !isMineralByproductName(name) &&
            hint.hits_chain
          ) {
            promotableByproducts.add(bk);
          }
        }
      }
    }

    return { recyclableByproducts, useHintsByItem, promotableByproducts };
  }

  /**
   * Find enabled non-void recipes that produce an external reagent locally when the user
   * explicitly clicks "Craft Locally" on a reagent node.
   */
  function discoverLocalReagentRecipes(enabledPool, reagentKey, existingRecipeNames, inputKey, targetKey) {
    const matches = [];
    for (const [rname, r] of enabledPool) {
      if (existingRecipeNames.has(rname)) continue;
      // Avoid recipes that also consume the reagent itself (catalytic loops) or produce the target directly
      if (r.ingKeys.includes(reagentKey)) continue;
      if (r.prodKeys.includes(targetKey)) continue;
      if (r.prodKeys.includes(reagentKey)) {
        matches.push(r);
      }
    }
    if (!matches.length) return [];
    // Prefer recipes where reagentKey is the primary/only product (avoid pulling huge unrelated byproduct recipes)
    const primaryMatches = matches.filter((r) => r.out.length === 1 || r.prodKeys[0] === reagentKey);
    const chosen = primaryMatches.length ? primaryMatches : matches;
    // Also skip recipes whose ingredient IS the primary input if they'd distort raw-ore consumption
    return chosen.filter((r) => !r.ingKeys.includes(inputKey)).length
      ? chosen.filter((r) => !r.ingKeys.includes(inputKey))
      : chosen;
  }

  function itemFuelCategories(it) {
    if (!it || it.k !== "item" || !(it.fv > 0)) return [];
    if (Array.isArray(it.fcs) && it.fcs.length) return it.fcs;
    return it.fc ? [it.fc] : [];
  }

  function getCompatibleBoilers(db, techCtx, fuelItem) {
    const fcs = itemFuelCategories(fuelItem);
    if (!fcs.length) return { unlocked: [], locked: [] };
    const fcSet = new Set(fcs);
    const unlocked = [];
    const locked = [];
    for (const m of db.machines.values()) {
      if (m.et !== "boiler" || m.es !== "burner") continue;
      if (!(m.eu > 0) || !(m.tt > 0) || !m.iff || !m.off) continue;
      if (!db.items.has(`fluid:${m.iff}`) || !db.items.has(`fluid:${m.off}`)) continue;
      const mCats = Array.isArray(m.fc) ? m.fc : [];
      if (!mCats.some((c) => fcSet.has(c))) continue;
      if (techCtx.unlockedMachines.has(m.n)) unlocked.push(m);
      else locked.push(m);
    }
    const sortBoilers = (a, b) => (b.ef || 1) - (a.ef || 1) || b.eu - a.eu || a.n.localeCompare(b.n);
    unlocked.sort(sortBoilers);
    locked.sort(sortBoilers);
    return { unlocked, locked };
  }

  function computeBoilerThermodynamics(db, fuelItem, boiler) {
    if (!fuelItem || !boiler) return null;
    const inFluidKey = `fluid:${boiler.iff}`;
    const outFluidKey = `fluid:${boiler.off}`;
    const inFluid = db.items.get(inFluidKey);
    const outFluid = db.items.get(outFluidKey);
    if (!inFluid || !outFluid || !(fuelItem.fv > 0) || !(boiler.eu > 0)) return null;

    const baseTemp = Number.isFinite(inFluid.dt) ? inFluid.dt : 15;
    const targetTemp = boiler.tt;
    const deltaT = targetTemp - baseTemp;
    if (!(deltaT > 0)) return null;

    const heatCap =
      Number.isFinite(outFluid.hc) && outFluid.hc > 0
        ? outFluid.hc
        : Number.isFinite(inFluid.hc) && inFluid.hc > 0
          ? inFluid.hc
          : 200;
    const energyPerFluidJ = deltaT * heatCap;
    const eff = boiler.ef > 0 ? boiler.ef : 1.0;
    const usableHeatJ = fuelItem.fv * eff;
    const fluidPerFuel = usableHeatJ / energyPerFluidJ;
    const craftTimeSec = usableHeatJ / boiler.eu;
    const burntResultKey = fuelItem.br && db.items.has(`item:${fuelItem.br}`) ? `item:${fuelItem.br}` : null;

    return {
      inFluidKey,
      outFluidKey,
      inFluid,
      outFluid,
      baseTemp,
      targetTemp,
      heatCap,
      energyPerFluidJ,
      fluidPerFuel,
      craftTimeSec,
      thermalInputJ: fuelItem.fv,
      usableHeatJ,
      burntResultKey,
    };
  }

  function computeGeneratorThermodynamics(db, boiler, generator) {
    if (!boiler || !generator || !boiler.off) return null;
    const steamFluid = db.items.get(`fluid:${boiler.off}`);
    if (!steamFluid || !(generator.fupt > 0) || !(generator.ef > 0)) return null;
    const baseTemp = Number.isFinite(steamFluid.dt) ? steamFluid.dt : 15;
    const maxGenTemp = Number.isFinite(generator.mt) ? generator.mt : boiler.tt;
    const effectiveTemp = Math.min(boiler.tt, maxGenTemp);
    const deltaT = effectiveTemp - baseTemp;
    if (!(deltaT > 0)) return null;

    const heatCap = Number.isFinite(steamFluid.hc) && steamFluid.hc > 0 ? steamFluid.hc : 200;
    const energyPerUnitJ = deltaT * heatCap * generator.ef;
    const maxSteamPerSec = generator.fupt * 60.0;
    const uncappedPowerW = maxSteamPerSec * energyPerUnitJ;
    let powerPerMachineW = uncappedPowerW;
    let steamPerMachineSec = maxSteamPerSec;
    if (Number.isFinite(generator.mpo) && generator.mpo > 0 && uncappedPowerW > generator.mpo) {
      powerPerMachineW = generator.mpo;
      if (generator.sfu) {
        steamPerMachineSec = generator.mpo / energyPerUnitJ;
      }
    }
    const joulesPerSteamOut = powerPerMachineW / steamPerMachineSec;
    return {
      effectiveTemp,
      steamPerMachineSec,
      powerPerMachineW,
      joulesPerSteamOut,
      craftTimeSec: 1.0,
      steamPerCraft: steamPerMachineSec,
    };
  }

  function getCompatibleSteamGenerators(db, techCtx, boiler) {
    if (!boiler || !boiler.off) return { unlocked: [], locked: [] };
    const unlocked = [];
    const locked = [];
    for (const m of db.machines.values()) {
      if (m.et !== "generator" || m.bf) continue;
      if (m.iff !== boiler.off) continue;
      if (!computeGeneratorThermodynamics(db, boiler, m)) continue;
      if (techCtx.unlockedMachines.has(m.n)) unlocked.push(m);
      else locked.push(m);
    }
    const sortGens = (a, b) => {
      const ta = computeGeneratorThermodynamics(db, boiler, a);
      const tb = computeGeneratorThermodynamics(db, boiler, b);
      return (
        tb.joulesPerSteamOut - ta.joulesPerSteamOut ||
        tb.powerPerMachineW - ta.powerPerMachineW ||
        a.n.localeCompare(b.n)
      );
    };
    unlocked.sort(sortGens);
    locked.sort(sortGens);
    return { unlocked, locked };
  }

  function selectBoilerForFuel(db, techCtx, fuelItem, overrideKey, machineOverrides) {
    const { unlocked, locked } = getCompatibleBoilers(db, techCtx, fuelItem);
    const candidates = unlocked.length ? unlocked : locked;
    if (!candidates.length) return null;
    const override = machineOverrides && overrideKey ? machineOverrides[overrideKey] : null;
    if (override) {
      const all = [...unlocked, ...locked];
      const match = all.find((m) => m.n === override);
      if (match) return match;
    }
    return candidates[0];
  }

  function selectGeneratorForSteam(db, techCtx, boiler, overrideKey, machineOverrides) {
    const { unlocked, locked } = getCompatibleSteamGenerators(db, techCtx, boiler);
    const candidates = unlocked.length ? unlocked : locked;
    if (!candidates.length) return null;
    const override = machineOverrides && overrideKey ? machineOverrides[overrideKey] : null;
    if (override) {
      const all = [...unlocked, ...locked];
      const match = all.find((m) => m.n === override);
      if (match) return match;
    }
    return candidates[0];
  }

  function resolveDisplayItem(db, key, virtualSteamMeta) {
    if (virtualSteamMeta && virtualSteamMeta.has(key)) {
      return virtualSteamMeta.get(key);
    }
    const it = db.items.get(key);
    if (!it) {
      return {
        k: itemKindOf(key),
        n: itemNameOf(key),
        l: itemNameOf(key),
        i: null,
        realKey: key,
      };
    }
    return { ...it, realKey: key };
  }

  function inspectByproductDisposalOptions(db, techCtx, key, rate, machineOverrides, preferElectric) {
    const it = db.items.get(key);
    if (!it) {
      return { canVoid: false, canBurn: false, voidHint: null, burnHint: null };
    }

    const vr = db.voidRecipesByItem.get(key);
    const vm = vr ? selectMachine(db, techCtx, vr, machineOverrides, preferElectric) : null;
    let voidHint = null;
    let canVoid = false;

    if (vr && vm) {
      canVoid = true;
      const vcps = rate > 0 ? rate / vr.in[0][2] : 0;
      const vcnt = (vcps * vr.t) / (vm.sp || 1.0);
      voidHint = {
        void_type: vr.vt,
        machine_name: vm.n,
        machine_localized: vm.l,
        machine_count: vcnt,
        machine_count_ceil: Math.ceil(vcnt - 1e-9),
      };
    }

    let canBurn = false;
    let burnHint = null;
    const burnBoiler = selectBoilerForFuel(db, techCtx, it, `__burn_boiler:${key}`, machineOverrides);
    const boilerThermo = burnBoiler ? computeBoilerThermodynamics(db, it, burnBoiler) : null;

    if (burnBoiler && boilerThermo) {
      const gen = selectGeneratorForSteam(db, techCtx, burnBoiler, `__burn_gen:${burnBoiler.n}`, machineOverrides);
      const genThermo = gen ? computeGeneratorThermodynamics(db, burnBoiler, gen) : null;
      if (gen && genThermo) {
        canBurn = true;
        const boilerCnt = rate * boilerThermo.craftTimeSec;
        const steamRate = rate * boilerThermo.fluidPerFuel;
        const genCnt = steamRate / genThermo.steamPerMachineSec;
        const genMw = (genCnt * genThermo.powerPerMachineW) / 1e6;
        const burntObj = boilerThermo.burntResultKey ? db.items.get(boilerThermo.burntResultKey) : null;
        burnHint = {
          boiler_name: burnBoiler.n,
          boiler_localized: burnBoiler.l,
          boiler_count: boilerCnt,
          boiler_count_ceil: Math.ceil(boilerCnt - 1e-9),
          generator_name: gen.n,
          generator_localized: gen.l,
          generator_count: genCnt,
          generator_count_ceil: Math.ceil(genCnt - 1e-9),
          electric_gen_mw: genMw,
          thermal_mw: (rate * boilerThermo.thermalInputJ) / 1e6,
          water_per_sec: steamRate,
          steam_temp: boilerThermo.targetTemp,
          burnt_result: boilerThermo.burntResultKey,
          burnt_result_localized: burntObj ? burntObj.l : null,
        };
      }

      if (!canVoid) {
        const voidBoiler = selectBoilerForFuel(db, techCtx, it, `__void_boiler:${key}`, machineOverrides) || burnBoiler;
        const voidThermo = computeBoilerThermodynamics(db, it, voidBoiler);
        const steamVoidRec = voidThermo ? db.voidRecipesByItem.get(voidThermo.outFluidKey) : null;
        const steamVoidMach = steamVoidRec
          ? selectMachine(db, techCtx, steamVoidRec, machineOverrides, preferElectric)
          : null;
        if (voidBoiler && voidThermo && steamVoidRec && steamVoidMach) {
          canVoid = true;
          const bcnt = rate * voidThermo.craftTimeSec;
          const burntObj = voidThermo.burntResultKey ? db.items.get(voidThermo.burntResultKey) : null;
          voidHint = {
            void_type: "boiler_vent",
            machine_name: voidBoiler.n,
            machine_localized: `${voidBoiler.l} → ${steamVoidMach.l}`,
            boiler_localized: voidBoiler.l,
            vent_localized: steamVoidMach.l,
            machine_count: bcnt,
            machine_count_ceil: Math.ceil(bcnt - 1e-9),
            burnt_result: voidThermo.burntResultKey,
            burnt_result_localized: burntObj ? burntObj.l : null,
          };
        }
      }
    }

    return { canVoid, canBurn, voidHint, burnHint };
  }

  function applyFuelDisposalCandidates(params) {
    const {
      db,
      techCtx,
      candidatesMap,
      baseProduced,
      baseByproducts,
      userBurnItems,
      userVoidItems,
      excludedRecipes,
      machineOverrides,
      preferElectric,
      protectedKeys,
    } = params;

    const virtualSteamMeta = new Map();
    const burnedItemKeys = new Set();
    const boilerVoidedItemKeys = new Set();
    const burnGenByBoiler = new Map();
    const voidSteamByBoiler = new Map();

    // 1. Burn for electric power: Boiler -> Steam generator (e.g. Steam engine / Steam turbine)
    for (const bk of userBurnItems) {
      if (protectedKeys.has(bk) || !baseProduced.has(bk)) continue;
      const fuelItem = db.items.get(bk);
      const boilerRecName = `__burn_boiler:${bk}`;
      const boiler = selectBoilerForFuel(db, techCtx, fuelItem, boilerRecName, machineOverrides);
      const thermo = boiler ? computeBoilerThermodynamics(db, fuelItem, boiler) : null;
      if (!boiler || !thermo) continue;

      const genRecName = `__burn_gen:${boiler.n}`;
      const gen = selectGeneratorForSteam(db, techCtx, boiler, genRecName, machineOverrides);
      const genThermo = gen ? computeGeneratorThermodynamics(db, boiler, gen) : null;
      if (!gen || !genThermo) continue;

      const steamKind = "__burn_steam";
      const steamKey = itemKey(steamKind, boiler.n);
      if (!virtualSteamMeta.has(steamKey)) {
        virtualSteamMeta.set(steamKey, {
          k: "fluid",
          n: thermo.outFluid.n,
          l: `${thermo.outFluid.l} (${Math.round(thermo.targetTemp)}°C)`,
          i: thermo.outFluid.i,
          realKey: thermo.outFluidKey,
          temp: thermo.targetTemp,
        });
      }

      const { unlocked: bUnl, locked: bLock } = getCompatibleBoilers(db, techCtx, fuelItem);
      const boilerAvail = bUnl.length ? bUnl : bLock;
      const inList = [
        ["item", fuelItem.n, 1.0],
        ["fluid", thermo.inFluid.n, thermo.fluidPerFuel],
      ];
      const outList = [[steamKind, boiler.n, thermo.fluidPerFuel, 1.0, 0.0]];
      if (thermo.burntResultKey) {
        outList.push(["item", fuelItem.br, 1.0, 1.0, 0.0]);
        baseByproducts.add(thermo.burntResultKey);
      }

      const boilerRec = {
        n: boilerRecName,
        l: `Burn ${fuelItem.l}`,
        pc: "boiler-power",
        cats: ["boiler-power"],
        t: thermo.craftTimeSec,
        ap: 0,
        mp: null,
        mpr: null,
        pe: 1,
        h: 0,
        v: 0,
        vt: null,
        ut: boiler.ut || [],
        i: fuelItem.i || boiler.i,
        in: inList,
        out: outList,
        ingKeys: inList.map((x) => itemKey(x[0], x[1])),
        prodKeys: outList.map((x) => itemKey(x[0], x[1])),
        syntheticKind: "burn_boiler",
        syntheticMachine: boiler,
        syntheticAvailableMachines: boilerAvail,
        syntheticFuelKey: bk,
        syntheticThermalJ: thermo.thermalInputJ,
        syntheticSteamTemp: thermo.targetTemp,
        syntheticBoilerThermo: thermo,
      };
      candidatesMap.set(boilerRec.n, boilerRec);
      burnedItemKeys.add(bk);

      if (!burnGenByBoiler.has(boiler.n)) {
        const { unlocked: gUnl, locked: gLock } = getCompatibleSteamGenerators(db, techCtx, boiler);
        const genAvail = gUnl.length ? gUnl : gLock;
        const genIn = [[steamKind, boiler.n, genThermo.steamPerCraft]];
        const genRec = {
          n: genRecName,
          l: gen.l,
          pc: "steam-power",
          cats: ["steam-power"],
          t: genThermo.craftTimeSec,
          ap: 0,
          mp: null,
          mpr: null,
          pe: 1,
          h: 0,
          v: 0,
          vt: null,
          ut: gen.ut || [],
          i: gen.i || thermo.outFluid.i,
          in: genIn,
          out: [],
          ingKeys: [steamKey],
          prodKeys: [],
          syntheticKind: "burn_generator",
          syntheticMachine: gen,
          syntheticAvailableMachines: genAvail,
          syntheticFuelKeys: [bk],
          syntheticPowerGenW: genThermo.powerPerMachineW,
          syntheticGenThermo: genThermo,
          syntheticSteamTemp: thermo.targetTemp,
          syntheticBoilerName: boiler.n,
        };
        candidatesMap.set(genRec.n, genRec);
        burnGenByBoiler.set(boiler.n, genRec);
      } else {
        burnGenByBoiler.get(boiler.n).syntheticFuelKeys.push(bk);
      }
    }

    // 2. Boiler-vent voiding for solid fuels lacking a direct Py void recipe
    for (const bk of userVoidItems) {
      if (protectedKeys.has(bk) || !baseProduced.has(bk)) continue;
      if (burnedItemKeys.has(bk)) continue;
      const directVoid = db.voidRecipesByItem.get(bk);
      if (directVoid && !excludedRecipes.has(directVoid.n)) continue;

      const fuelItem = db.items.get(bk);
      const boilerRecName = `__void_boiler:${bk}`;
      const boiler = selectBoilerForFuel(db, techCtx, fuelItem, boilerRecName, machineOverrides);
      const thermo = boiler ? computeBoilerThermodynamics(db, fuelItem, boiler) : null;
      if (!boiler || !thermo) continue;

      const steamVoidRec = db.voidRecipesByItem.get(thermo.outFluidKey);
      if (!steamVoidRec || excludedRecipes.has(steamVoidRec.n)) continue;
      const steamVoidMach = selectMachine(db, techCtx, steamVoidRec, machineOverrides, preferElectric);
      if (!steamVoidMach) continue;

      const steamKind = "__void_steam";
      const steamKey = itemKey(steamKind, boiler.n);
      if (!virtualSteamMeta.has(steamKey)) {
        virtualSteamMeta.set(steamKey, {
          k: "fluid",
          n: thermo.outFluid.n,
          l: `${thermo.outFluid.l} (${Math.round(thermo.targetTemp)}°C)`,
          i: thermo.outFluid.i,
          realKey: thermo.outFluidKey,
          temp: thermo.targetTemp,
        });
      }

      const { unlocked: bUnl, locked: bLock } = getCompatibleBoilers(db, techCtx, fuelItem);
      const boilerAvail = bUnl.length ? bUnl : bLock;
      const inList = [
        ["item", fuelItem.n, 1.0],
        ["fluid", thermo.inFluid.n, thermo.fluidPerFuel],
      ];
      const outList = [[steamKind, boiler.n, thermo.fluidPerFuel, 1.0, 0.0]];
      if (thermo.burntResultKey) {
        outList.push(["item", fuelItem.br, 1.0, 1.0, 0.0]);
        baseByproducts.add(thermo.burntResultKey);
      }

      const boilerRec = {
        n: boilerRecName,
        l: `Void ${fuelItem.l}`,
        pc: "boiler-void",
        cats: ["boiler-void"],
        t: thermo.craftTimeSec,
        ap: 0,
        mp: null,
        mpr: null,
        pe: 1,
        h: 0,
        v: 1,
        vt: "boiler_vent",
        ut: boiler.ut || [],
        i: fuelItem.i || boiler.i,
        in: inList,
        out: outList,
        ingKeys: inList.map((x) => itemKey(x[0], x[1])),
        prodKeys: outList.map((x) => itemKey(x[0], x[1])),
        syntheticKind: "void_boiler",
        syntheticMachine: boiler,
        syntheticAvailableMachines: boilerAvail,
        syntheticFuelKey: bk,
        syntheticThermalJ: thermo.thermalInputJ,
        syntheticSteamTemp: thermo.targetTemp,
        syntheticVentLocalized: steamVoidMach.l,
      };
      candidatesMap.set(boilerRec.n, boilerRec);
      boilerVoidedItemKeys.add(bk);

      if (!voidSteamByBoiler.has(boiler.n)) {
        const ventRecName = `__void_steam:${boiler.n}`;
        const { unlocked: vUnl, locked: vLock } = getAvailableMachinesForRecipe(db, techCtx, steamVoidRec);
        const ventAvail = vUnl.length ? vUnl : vLock;
        const ventIn = [[steamKind, boiler.n, steamVoidRec.in[0][2]]];
        const ventRec = {
          n: ventRecName,
          l: steamVoidRec.l,
          pc: steamVoidRec.pc,
          cats: steamVoidRec.cats,
          t: steamVoidRec.t,
          ap: 0,
          mp: null,
          mpr: null,
          pe: 1,
          h: 0,
          v: 1,
          vt: steamVoidRec.vt,
          ut: steamVoidRec.ut || [],
          i: steamVoidRec.i || thermo.outFluid.i,
          in: ventIn,
          out: [],
          ingKeys: [steamKey],
          prodKeys: [],
          syntheticKind: "void_steam",
          syntheticMachine: steamVoidMach,
          syntheticAvailableMachines: ventAvail,
          syntheticFuelKeys: [bk],
          syntheticSteamTemp: thermo.targetTemp,
        };
        candidatesMap.set(ventRec.n, ventRec);
        voidSteamByBoiler.set(boiler.n, ventRec);
      } else {
        voidSteamByBoiler.get(boiler.n).syntheticFuelKeys.push(bk);
      }
    }

    return { virtualSteamMeta, burnedItemKeys, boilerVoidedItemKeys, burnGenByBoiler };
  }

  function buildActiveNodeRecord(db, techCtx, r, m, eff, rate) {
    const mCnt = (rate * r.t) / (eff.effectiveSpeed || 1.0);
    const mCeil = Math.ceil(mCnt - 1e-9);

    let elecW = 0;
    let fuelW = 0;
    let elecGenW = 0;
    let thermalW = 0;

    if (r.syntheticKind === "burn_boiler" || r.syntheticKind === "void_boiler") {
      thermalW = rate * (r.syntheticThermalJ || 0);
    } else if (r.syntheticKind === "burn_generator") {
      elecGenW = mCnt * (r.syntheticPowerGenW || 0);
    } else if (m) {
      if (m.es === "electric") {
        elecW =
          mCnt * (m.eu * eff.effectiveConsumption) +
          Math.max(0, mCeil - mCnt) * m.dr +
          eff.beaconPowerW;
      } else if (m.es === "burner" || m.es === "fluid") {
        fuelW = (mCnt * (m.eu * eff.effectiveConsumption)) / (m.ef || 1.0);
        elecW = eff.beaconPowerW;
      } else {
        elecW = eff.beaconPowerW;
      }
    }

    const isPower = r.syntheticKind === "burn_boiler" || r.syntheticKind === "burn_generator";
    const isVoid = Boolean(r.v);
    const isNew = r.syntheticKind
      ? Boolean(m && !db.saveUnlockedMachines.has(m.n))
      : !r.v && !techCtx.baseSaveRecipes.has(r.n);

    return {
      recipe: r,
      machine: m,
      effects: eff,
      craftsPerSec: rate,
      machineCount: mCnt,
      machineCountCeil: mCeil,
      electricPowerW: elecW,
      electricPowerGenW: elecGenW,
      burnerFuelW: fuelW,
      thermalPowerW: thermalW,
      isNewlyUnlocked: isNew,
      isPower,
      isVoid,
      stageDepth: 0,
    };
  }

  function serializeActiveRecipeNode(db, techCtx, rn, virtualSteamMeta) {
    const layer = Math.max(1, rn.stageDepth);
    const m = rn.machine;
    const { unlocked: availUnlocked, locked: availLocked } = getAvailableMachinesForRecipe(db, techCtx, rn.recipe);
    const boilerForGen =
      rn.recipe.syntheticKind === "burn_generator" && rn.recipe.syntheticBoilerName
        ? db.machines.get(rn.recipe.syntheticBoilerName)
        : null;
    const availMachines = (availUnlocked.length ? availUnlocked : availLocked).map((mm) => {
      const entry = {
        name: mm.n,
        localized: mm.l,
        speed: mm.sp,
        energy_source: mm.es,
        module_slots: mm.ms,
      };
      if (boilerForGen) {
        const gt = computeGeneratorThermodynamics(db, boilerForGen, mm);
        entry.effectivity = mm.ef;
        entry.power_per_machine_w = gt ? gt.powerPerMachineW : 0;
      }
      return entry;
    });
    const voidItemKey =
      rn.recipe.syntheticKind === "void_boiler"
        ? rn.recipe.syntheticFuelKey
        : rn.isVoid && !rn.recipe.syntheticKind && rn.recipe.ingKeys.length === 1
          ? rn.recipe.ingKeys[0]
          : null;
    const fuelItemKeys = rn.recipe.syntheticFuelKeys
      ? [...rn.recipe.syntheticFuelKeys]
      : rn.recipe.syntheticFuelKey
        ? [rn.recipe.syntheticFuelKey]
        : [];
    return {
      id: `recipe:${rn.recipe.n}`,
      kind: rn.isPower ? "power" : rn.isVoid ? "void" : "recipe",
      recipe_name: rn.recipe.n,
      title: rn.recipe.l,
      category: rn.recipe.pc,
      energy_required: rn.recipe.t,
      icon_path:
        rn.recipe.i ||
        (rn.isVoid && rn.recipe.ingKeys.length === 1 && db.items.has(rn.recipe.ingKeys[0])
          ? db.items.get(rn.recipe.ingKeys[0]).i
          : null),
      crafts_per_sec: rn.craftsPerSec,
      machine_name: m ? m.n : null,
      machine_localized: m ? m.l : rn.recipe.pc,
      machine_icon: m ? m.i : null,
      machine_speed: rn.effects.effectiveSpeed,
      machine_base_speed: m ? m.sp : 1.0,
      machine_energy_source: m ? m.es : "void",
      machine_module_slots: m ? m.ms : 0,
      machine_allowed_effects: m ? m.ae : null,
      allow_productivity: Boolean(rn.recipe.ap),
      effective_productivity: rn.effects.effectiveProductivity,
      applied_modules: rn.effects.appliedModules,
      applied_beacon: rn.effects.appliedBeacon,
      available_machines: availMachines,
      machine_count: rn.machineCount,
      machine_count_ceil: rn.machineCountCeil,
      electric_power_w: rn.electricPowerW,
      electric_power_gen_w: rn.electricPowerGenW,
      burner_fuel_w: rn.burnerFuelW,
      thermal_power_w: rn.thermalPowerW,
      power_per_machine_w: rn.recipe.syntheticPowerGenW || 0,
      steam_temp: rn.recipe.syntheticSteamTemp || null,
      synthetic_kind: rn.recipe.syntheticKind || null,
      fuel_item_key: rn.recipe.syntheticFuelKey || null,
      fuel_item_keys: fuelItemKeys,
      unlock_techs: rn.recipe.ut,
      is_newly_unlocked: rn.isNewlyUnlocked,
      is_power: rn.isPower,
      is_void: rn.isVoid,
      void_item_key: voidItemKey,
      ingredients: rn.recipe.in.map((ing) => {
        const ik = itemKey(ing[0], ing[1]);
        const iObj = resolveDisplayItem(db, ik, virtualSteamMeta);
        return {
          key: iObj.realKey,
          kind: iObj.k,
          name: iObj.n,
          localized: iObj.l,
          per_craft: ing[2],
          per_sec: ing[2] * rn.craftsPerSec,
        };
      }),
      products: rn.recipe.out.map((p) => {
        const pk = itemKey(p[0], p[1]);
        const pObj = resolveDisplayItem(db, pk, virtualSteamMeta);
        const effAmt = effectiveProductAmount(p, rn.effects.effectiveProductivity);
        return {
          key: pObj.realKey,
          kind: pObj.k,
          name: pObj.n,
          localized: pObj.l,
          per_craft: p[2],
          probability: p[3],
          per_sec: effAmt * rn.craftsPerSec,
        };
      }),
      layer,
    };
  }

  function buildBuildingAndDisposalSummaries(params) {
    const {
      db,
      techCtx,
      activeNodes,
      sortedByproducts,
      byproductsOut,
      edges,
      userUseItems,
      recyclableByproducts,
      useHintsByItem,
      promotableByproducts,
      machineOverrides,
      preferElectric,
      tol,
    } = params;
    const hintsMap = useHintsByItem || new Map();
    const promotableSet = promotableByproducts || new Set();

    const bldgMap = new Map();
    let totalExact = 0;
    let totalCeil = 0;
    let totalElecW = 0;
    let totalElecGenW = 0;
    let totalFuelW = 0;

    for (const rn of activeNodes) {
      totalExact += rn.machineCount;
      totalCeil += rn.machineCountCeil;
      totalElecW += rn.electricPowerW;
      totalElecGenW += rn.electricPowerGenW;
      totalFuelW += rn.burnerFuelW;
      const mname = rn.machine ? rn.machine.n : rn.recipe.pc;
      let entry = bldgMap.get(mname);
      if (!entry) {
        entry = {
          name: mname,
          localized: rn.machine ? rn.machine.l : mname,
          icon_path: rn.machine ? rn.machine.i : null,
          energy_source: rn.machine ? rn.machine.es : "void",
          exact: 0,
          ceil_sum: 0,
          electric_w: 0,
          electric_gen_w: 0,
          burner_w: 0,
        };
        bldgMap.set(mname, entry);
      }
      entry.exact += rn.machineCount;
      entry.ceil_sum += rn.machineCountCeil;
      entry.electric_w += rn.electricPowerW;
      entry.electric_gen_w += rn.electricPowerGenW;
      entry.burner_w += rn.burnerFuelW;
    }

    const activeGenByBoiler = new Map();
    for (const rn of activeNodes) {
      if (rn.recipe.syntheticKind === "burn_generator" && rn.recipe.syntheticBoilerName) {
        activeGenByBoiler.set(rn.recipe.syntheticBoilerName, rn);
      }
    }

    const exportedSummary = sortedByproducts.map(([k, rate]) => {
      const it = db.items.get(k);
      const opts = inspectByproductDisposalOptions(db, techCtx, k, rate, machineOverrides, preferElectric);
      return {
        key: k,
        kind: it.k,
        name: it.n,
        localized: it.l,
        rate_per_sec: rate,
        icon_path: it.i,
        can_void: opts.canVoid,
        can_burn: opts.canBurn,
        can_use: recyclableByproducts.has(k),
        can_promote: promotableSet.has(k),
        mode: userUseItems.has(k) ? "use" : "export",
        void_hint: opts.voidHint,
        burn_hint: opts.burnHint,
        use_hint: hintsMap.get(k) || null,
      };
    });

    const burnedSummary = [];
    for (const rn of activeNodes) {
      if (rn.recipe.syntheticKind !== "burn_boiler" || !rn.recipe.syntheticFuelKey) continue;
      const bk = rn.recipe.syntheticFuelKey;
      const it = db.items.get(bk);
      if (!it) continue;
      const rate = rn.craftsPerSec;
      const opts = inspectByproductDisposalOptions(db, techCtx, bk, rate, machineOverrides, preferElectric);
      const genRn = rn.machine ? activeGenByBoiler.get(rn.machine.n) : null;
      const bThermo = rn.recipe.syntheticBoilerThermo;
      const gThermo = genRn ? genRn.recipe.syntheticGenThermo : null;
      const genMw =
        bThermo && gThermo ? (rate * bThermo.fluidPerFuel * gThermo.joulesPerSteamOut) / 1e6 : 0;
      burnedSummary.push({
        key: bk,
        kind: it.k,
        name: it.n,
        localized: it.l,
        icon_path: it.i,
        rate_per_sec: rate,
        boiler_localized: rn.machine ? rn.machine.l : rn.recipe.pc,
        boiler_count: rn.machineCount,
        generator_localized: genRn && genRn.machine ? genRn.machine.l : null,
        electric_gen_mw: genMw,
        can_void: opts.canVoid,
        can_burn: true,
        can_use: recyclableByproducts.has(bk),
        can_promote: promotableSet.has(bk),
        void_hint: opts.voidHint,
        burn_hint: opts.burnHint,
        use_hint: hintsMap.get(bk) || null,
      });
    }

    const voidedSummary = [];
    for (const rn of activeNodes) {
      if (rn.recipe.syntheticKind === "void_boiler" && rn.recipe.syntheticFuelKey) {
        const bk = rn.recipe.syntheticFuelKey;
        const it = db.items.get(bk);
        if (!it) continue;
        const rate = rn.craftsPerSec;
        const opts = inspectByproductDisposalOptions(db, techCtx, bk, rate, machineOverrides, preferElectric);
        voidedSummary.push({
          key: bk,
          kind: it.k,
          name: it.n,
          localized: it.l,
          icon_path: it.i,
          rate_per_sec: rate,
          machine_localized: rn.machine
            ? `${rn.machine.l} → ${rn.recipe.syntheticVentLocalized || "Vent"}`
            : rn.recipe.pc,
          machine_count: rn.machineCount,
          void_type: "boiler_vent",
          can_burn: opts.canBurn,
          can_use: recyclableByproducts.has(bk),
          can_promote: promotableSet.has(bk),
          void_hint: opts.voidHint,
          burn_hint: opts.burnHint,
          use_hint: hintsMap.get(bk) || null,
        });
        continue;
      }
      if (!rn.isVoid || rn.recipe.syntheticKind || rn.recipe.in.length !== 1) continue;
      const bk = rn.recipe.ingKeys[0];
      const it = db.items.get(bk);
      if (!it) continue;
      const rate = rn.recipe.in[0][2] * rn.craftsPerSec;
      const opts = inspectByproductDisposalOptions(db, techCtx, bk, rate, machineOverrides, preferElectric);
      voidedSummary.push({
        key: bk,
        kind: it.k,
        name: it.n,
        localized: it.l,
        icon_path: it.i,
        rate_per_sec: rate,
        machine_localized: rn.machine ? rn.machine.l : rn.recipe.pc,
        machine_count: rn.machineCount,
        void_type: rn.recipe.vt || "void",
        can_burn: opts.canBurn,
        can_use: recyclableByproducts.has(bk),
        can_promote: promotableSet.has(bk),
        void_hint: opts.voidHint,
        burn_hint: opts.burnHint,
        use_hint: hintsMap.get(bk) || null,
      });
    }

    const recycledSummary = [];
    for (const bk of userUseItems) {
      if (byproductsOut.has(bk) || !db.items.has(bk)) continue;
      const it = db.items.get(bk);
      const consumedRate = edges
        .filter((e) => e.item_key === bk && e.src.startsWith("recipe:") && e.dst.startsWith("recipe:"))
        .reduce((a, e) => a + e.rate_per_sec, 0);
      if (consumedRate > tol) {
        const opts = inspectByproductDisposalOptions(db, techCtx, bk, consumedRate, machineOverrides, preferElectric);
        recycledSummary.push({
          key: bk,
          kind: it.k,
          name: it.n,
          localized: it.l,
          icon_path: it.i,
          rate_per_sec: consumedRate,
          can_void: opts.canVoid,
          can_burn: opts.canBurn,
          can_use: true,
          can_promote: promotableSet.has(bk),
          void_hint: opts.voidHint,
          burn_hint: opts.burnHint,
          use_hint: hintsMap.get(bk) || null,
        });
      }
    }

    return {
      totalExact,
      totalCeil,
      totalElecW,
      totalElecGenW,
      totalFuelW,
      buildingSummary: [...bldgMap.values()].sort((a, b) => b.exact - a.exact),
      exportedSummary,
      burnedSummary,
      voidedSummary,
      recycledSummary,
    };
  }

  function buildExtractedOutputsSummary(db, extractedSet, extractedOut, allItemsSet, tol) {
    const list = [];
    for (const k of extractedSet) {
      const it = db.items.get(k);
      if (!it) continue;
      const rate = extractedOut.get(k) || 0;
      const active = rate > tol;
      const status = active ? "exported" : allItemsSet.has(k) ? "bypassed" : "unavailable";
      const fuelMj = it.fv > 0 ? it.fv / 1e6 : null;
      const fuelMw = it.fv > 0 && active ? (it.fv * rate) / 1e6 : 0;
      list.push({
        key: k,
        kind: it.k,
        name: it.n,
        localized: it.l,
        icon_path: it.i,
        rate_per_sec: rate,
        active,
        status,
        fuel_mj: fuelMj,
        fuel_mw: fuelMw,
      });
    }
    list.sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        b.rate_per_sec - a.rate_per_sec ||
        a.localized.localeCompare(b.localized)
    );
    return list;
  }

  function getAvailableMachinesForRecipe(db, techCtx, recipe) {
    if (recipe && recipe.syntheticAvailableMachines) {
      const unlocked = [];
      const locked = [];
      for (const m of recipe.syntheticAvailableMachines) {
        if (techCtx.unlockedMachines.has(m.n)) unlocked.push(m);
        else locked.push(m);
      }
      return { unlocked, locked };
    }
    const unlocked = [];
    const locked = [];
    const seen = new Set();
    for (const cat of recipe.cats || [recipe.pc]) {
      for (const m of db.machinesByCategory.get(cat) || []) {
        if (seen.has(m.n)) continue;
        if (m.et !== "assembling-machine" && m.et !== "furnace" && m.et !== "rocket-silo") continue;
        seen.add(m.n);
        if (techCtx.unlockedMachines.has(m.n)) unlocked.push(m);
        else locked.push(m);
      }
    }
    return { unlocked, locked };
  }

  function selectMachine(db, techCtx, recipe, machineOverrides, preferElectric) {
    if (recipe && recipe.syntheticMachine) {
      return recipe.syntheticMachine;
    }
    const override = machineOverrides && (machineOverrides[recipe.n] || machineOverrides[recipe.pc]);
    if (override && db.machines.has(override)) {
      return db.machines.get(override);
    }

    const { unlocked, locked } = getAvailableMachinesForRecipe(db, techCtx, recipe);
    const candidates = unlocked.length ? unlocked : locked;
    if (!candidates.length) return null;

    const esRank = { electric: 3, void: 2, fluid: 1, burner: 0 };
    const sorted = [...candidates].sort((a, b) => {
      const ea = esRank[a.es] ?? 0;
      const eb = esRank[b.es] ?? 0;
      if (preferElectric) {
        if (eb !== ea) return eb - ea;
        if (b.sp !== a.sp) return b.sp - a.sp;
        return a.eu - b.eu;
      }
      if (b.sp !== a.sp) return b.sp - a.sp;
      if (eb !== ea) return eb - ea;
      return a.eu - b.eu;
    });
    return sorted[0];
  }

  function computeMachineEffects(db, recipe, machine, modOverride) {
    if (recipe && recipe.syntheticKind) {
      return {
        effectiveSpeed: recipe.syntheticKind === "void_steam" && machine ? machine.sp || 1.0 : 1.0,
        effectiveProductivity: 0.0,
        effectiveConsumption: 1.0,
        beaconPowerW: 0.0,
        appliedModules: [],
        appliedBeacon: null,
      };
    }
    const baseRecipeProd = db.saveProdBonuses.get(recipe.n) || 0;
    const baseMachineProd = machine && recipe.ap ? (machine.bp || 0) : 0;

    if (!machine) {
      return {
        effectiveSpeed: 1.0,
        effectiveProductivity: baseRecipeProd,
        effectiveConsumption: 1.0,
        beaconPowerW: 0.0,
        appliedModules: [],
        appliedBeacon: null,
      };
    }

    const machineAllows = (eff) => !machine.ae || machine.ae.includes(eff);
    let speedBonus = 0;
    let prodBonus = 0;
    let consBonus = 0;
    const appliedModules = [];

    if (modOverride && Array.isArray(modOverride.modules)) {
      const limit = Math.min(machine.ms || 0, modOverride.modules.length);
      for (let i = 0; i < limit; i++) {
        const mn = modOverride.modules[i];
        if (!mn) continue;
        const mod = db.modulesByName.get(mn);
        if (!mod) continue;
        if (mod.pr > 0 && (!recipe.ap || !machineAllows("productivity"))) continue;
        appliedModules.push(mn);
        if (machineAllows("speed")) speedBonus += mod.sp;
        if (recipe.ap && machineAllows("productivity")) prodBonus += mod.pr;
        if (machineAllows("consumption")) consBonus += mod.co;
      }
    }

    let beaconPowerW = 0;
    let appliedBeacon = null;
    if (modOverride && modOverride.beacon && modOverride.beacon.name && modOverride.beacon.count > 0) {
      const b = db.beaconsByName.get(modOverride.beacon.name);
      if (b) {
        const count = Math.max(0, Math.floor(modOverride.beacon.count));
        const beaconAllows = (eff) => !b.ae || b.ae.includes(eff);
        const profileMult =
          Array.isArray(b.pf) && b.pf.length > 0
            ? b.pf[Math.min(count, b.pf.length) - 1]
            : 1.0;
        const scale = b.de * count * profileMult;
        const bMods = [];
        const bModList = Array.isArray(modOverride.beacon.modules) ? modOverride.beacon.modules : [];
        const bLimit = Math.min(b.ms || 0, bModList.length);
        for (let i = 0; i < bLimit; i++) {
          const mn = bModList[i];
          if (!mn) continue;
          const mod = db.modulesByName.get(mn);
          if (!mod) continue;
          if (mod.pr > 0 && !beaconAllows("productivity")) continue;
          bMods.push(mn);
          if (beaconAllows("speed") && machineAllows("speed")) speedBonus += mod.sp * scale;
          if (beaconAllows("consumption") && machineAllows("consumption")) consBonus += mod.co * scale;
          if (beaconAllows("productivity") && machineAllows("productivity") && recipe.ap) {
            prodBonus += mod.pr * scale;
          }
        }
        beaconPowerW = count * (b.eu || 0);
        appliedBeacon = { name: b.n, localized: b.l, count, modules: bMods, scale };
      }
    }

    const effectiveSpeed = (machine.sp || 1.0) * Math.max(0.2, 1.0 + speedBonus);
    const effectiveConsumption = Math.max(0.2, 1.0 + consBonus);
    const rawProd = baseRecipeProd + baseMachineProd + prodBonus;
    const maxProd = recipe.mp != null ? recipe.mp : 3.0;
    const effectiveProductivity = Math.max(0, Math.min(maxProd, rawProd));

    return {
      effectiveSpeed,
      effectiveProductivity,
      effectiveConsumption,
      beaconPowerW,
      appliedModules,
      appliedBeacon,
    };
  }

  function canReachNode(adj, start, goal, allowed) {
    const seen = new Set([start]);
    const q = [start];
    let head = 0;
    while (head < q.length) {
      const u = q[head++];
      for (const e of adj.get(u) || []) {
        const v = e.dst;
        if (v === goal) return true;
        if (allowed.has(v) && !seen.has(v)) {
          seen.add(v);
          q.push(v);
        }
      }
    }
    return false;
  }

  function assignLayersAndRoles(recipeNodes, edges, inputId, targetId) {
    const recipeById = new Map(recipeNodes.map((rn) => [`recipe:${rn.recipe.n}`, rn]));
    const outEdges = new Map();
    for (const e of edges) {
      let arr = outEdges.get(e.src);
      if (!arr) {
        arr = [];
        outEdges.set(e.src, arr);
      }
      arr.push(e);
    }

    const dist = new Map();
    const q = [];
    if (inputId) {
      dist.set(inputId, 0);
      q.push(inputId);
    } else {
      const reagentIds = new Set();
      const recipeHasInbound = new Set();
      for (const e of edges) {
        if (e.src.startsWith("reagent:")) reagentIds.add(e.src);
        if (recipeById.has(e.dst) && (e.src.startsWith("reagent:") || recipeById.has(e.src))) {
          recipeHasInbound.add(e.dst);
        }
      }
      for (const rid of reagentIds) {
        dist.set(rid, 0);
        q.push(rid);
      }
      for (const rid of recipeById.keys()) {
        if (!recipeHasInbound.has(rid)) {
          dist.set(rid, 1);
          q.push(rid);
        }
      }
    }
    let head = 0;
    while (head < q.length) {
      const u = q[head++];
      for (const e of outEdges.get(u) || []) {
        const v = e.dst;
        if (recipeById.has(v) && !dist.has(v)) {
          dist.set(v, dist.get(u) + 1);
          q.push(v);
        }
      }
    }

    for (const [rid, rn] of recipeById) {
      rn.stageDepth = dist.has(rid) ? dist.get(rid) : 1;
    }

    const allowedIds = new Set(recipeById.keys());
    for (let iter = 0; iter < recipeNodes.length + 2; iter++) {
      let changed = false;
      for (const e of edges) {
        if (recipeById.has(e.src) && recipeById.has(e.dst)) {
          const srcNode = recipeById.get(e.src);
          const dstNode = recipeById.get(e.dst);
          if (srcNode.stageDepth >= dstNode.stageDepth && dstNode.stageDepth < recipeNodes.length + 2) {
            if (!canReachNode(outEdges, e.dst, e.src, allowedIds)) {
              dstNode.stageDepth = srcNode.stageDepth + 1;
              changed = true;
            }
          }
        }
      }
      if (!changed) break;
    }

    const directEdges = new Set();
    const inRecipes = new Map();
    const outRecipes = new Map();
    for (const e of edges) {
      const srcRn = recipeById.get(e.src);
      const dstRn = recipeById.get(e.dst);
      if (
        srcRn &&
        dstRn &&
        !srcRn.isPower &&
        !srcRn.isVoid &&
        !srcRn.recipe.v &&
        !dstRn.isPower &&
        !dstRn.isVoid &&
        !dstRn.recipe.v
      ) {
        directEdges.add(`${e.src}->${e.dst}`);
        if (!outRecipes.has(e.src)) outRecipes.set(e.src, new Set());
        if (!inRecipes.has(e.dst)) inRecipes.set(e.dst, new Set());
        outRecipes.get(e.src).add(e.dst);
        inRecipes.get(e.dst).add(e.src);
      }
    }

    const recoveryNodes = new Set();
    for (const [u, uNode] of recipeById) {
      const parents = inRecipes.get(u) || new Set();
      const children = outRecipes.get(u) || new Set();
      for (const p of parents) {
        if (children.has(p) && recipeById.get(p).stageDepth < uNode.stageDepth) {
          recoveryNodes.add(u);
        }
        for (const v of children) {
          if (v !== p && directEdges.has(`${p}->${v}`)) {
            recoveryNodes.add(u);
          }
        }
      }
    }

    for (const e of edges) {
      const dstRn = recipeById.get(e.dst);
      if (e.src.startsWith("reagent:")) {
        e.role = "reagent";
      } else if (e.dst.startsWith("extract:")) {
        e.role = "extracted_export";
      } else if (e.dst.startsWith("byproduct:")) {
        e.role = "byproduct_export";
      } else if (dstRn && dstRn.isPower) {
        e.role = "power";
      } else if (dstRn && (dstRn.isVoid || dstRn.recipe.v)) {
        e.role = "void";
      } else if (e.dst === targetId) {
        e.role = "output";
      } else if (inputId && e.src === inputId) {
        e.role = "primary";
      } else {
        const isBackArc =
          recipeById.has(e.src) &&
          recipeById.has(e.dst) &&
          recipeById.get(e.src).stageDepth >= recipeById.get(e.dst).stageDepth;
        const isRecovery = recoveryNodes.has(e.src) || recoveryNodes.has(e.dst);
        const iName = e.item_name;
        const isReject =
          iName.includes("reject") ||
          iName.includes("low-dust") ||
          iName.includes("low-grade") ||
          iName.includes("tailings-dust");
        const isReagentRecycle = Boolean(inputId) && isCoreExternalName(iName);
        e.role = isBackArc || isRecovery || isReject || isReagentRecycle ? "recycled" : "primary";
      }
    }
  }

  /**
   * Discover dynamic tech milestones & relevant locked techs for any Input -> Target pair.
   */
  function discoverMilestones(db, inputKey, targetKey) {
    const currentCtx = createTechContext(db, { kind: "current" });
    const allCtx = createTechContext(db, { kind: "all" });

    // Discover broad candidate recipes under All Techs to see which technologies touch this chain
    const { consumers, enabledPool } = buildConsumerIndex(db, allCtx, null, { inputKey, targetKey });
    const blocked = buildInputBlockedNames(db, inputKey, targetKey, null, null);
    const extraBridgeables = collectDirectRawBridgeables(db, consumers, inputKey);

    let bfs = runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blocked, null);
    if (!bfs.candidates.length) {
      const bridges = findShortestBridgeMaterials(consumers, inputKey, targetKey, blocked, new Set(), extraBridgeables);
      for (const b of bridges) blocked.delete(b);
      bfs = runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blocked, null);
    } else {
      const upgrades = findDirectUpgradeBridges(db, consumers, inputKey, targetKey, blocked, new Set(), extraBridgeables);
      for (const b of upgrades) blocked.delete(b);
      if (upgrades.size) {
        bfs = runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blocked, null);
      }
    }

    // Collect all technologies unlocking recipes on this chain
    const chainTechs = new Set();
    const mkFamilies = new Map(); // prefix -> Set<stageNum>
    const mkRe = /^([a-z0-9-]+)-mk0?(\d+)$/;

    for (const r of bfs.candidates) {
      for (const tn of r.ut || []) {
        if (!db.technologies.has(tn)) continue;
        chainTechs.add(tn);
        const m = mkRe.exec(tn);
        if (m) {
          const prefix = m[1];
          const num = parseInt(m[2], 10);
          if (!mkFamilies.has(prefix)) mkFamilies.set(prefix, new Set());
          mkFamilies.get(prefix).add(num);
        }
      }
    }

    // Also include sibling mk0X stages in any matched family (e.g. if current chain uses mk02, discover mk03/mk04 too)
    for (const prefix of [...mkFamilies.keys()]) {
      const prefRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-mk0?(\\d+)$`);
      for (const tn of db.technologies.keys()) {
        const m = prefRe.exec(tn);
        if (m) mkFamilies.get(prefix).add(parseInt(m[1], 10));
      }
    }

    // Score mk families: prefer one matching input or target name stem and having >= 2 stages
    const inNorm = itemNameOf(inputKey).replace(/^ore-|-ore$|^raw-/g, "");
    const outNorm = itemNameOf(targetKey).replace(/-plate$|-ore$/g, "");
    let bestPrefix = null;
    let bestScore = -1;
    for (const [prefix, nums] of mkFamilies) {
      if (nums.size < 2) continue;
      let score = nums.size;
      if (prefix === inNorm || prefix === outNorm) score += 20;
      else if (inNorm.includes(prefix) || outNorm.includes(prefix)) score += 10;
      if (score > bestScore) {
        bestScore = score;
        bestPrefix = prefix;
      }
    }

    const milestones = [];

    if (bestPrefix) {
      const stages = [...mkFamilies.get(bestPrefix)].sort((a, b) => a - b);
      const researchedStages = stages.filter((s) => currentCtx.unlockedTechs.has(`${bestPrefix}-mk0${s}`) || currentCtx.unlockedTechs.has(`${bestPrefix}-mk${s}`));
      const curStage = researchedStages.length ? Math.max(...researchedStages) : 0;

      // Test if Stage 0 actually produces a chain
      const stage0Ctx = createTechContext(db, { kind: "stage", prefix: bestPrefix, stage: 0 });
      const { consumers: c0, enabledPool: p0 } = buildConsumerIndex(db, stage0Ctx, null, { inputKey, targetKey });
      const b0 = new Set(blocked);
      const bfs0 = runForwardBackwardBFS(p0, c0, inputKey, targetKey, b0, null);
      if (bfs0.candidates.length > 0 && curStage >= 0) {
        milestones.push({
          id: `stage:${bestPrefix}:0`,
          label: curStage === 0 ? "Stage 0 (Current)" : "Stage 0",
          techSpec: curStage === 0 ? { kind: "current", label: "Stage 0 (Current)" } : { kind: "stage", prefix: bestPrefix, stage: 0, label: "Stage 0 (Base)" },
          isCurrent: curStage === 0,
        });
      }

      for (const s of stages) {
        if (s > curStage + 1 && s > 4) continue;
        if (s < curStage) {
          milestones.push({
            id: `stage:${bestPrefix}:${s}`,
            label: `Stage ${s}`,
            techSpec: { kind: "stage", prefix: bestPrefix, stage: s, label: `Stage ${s}` },
            isCurrent: false,
          });
        } else if (s === curStage) {
          milestones.push({
            id: "current",
            label: `Stage ${s} (Current)`,
            techSpec: { kind: "current", label: `Stage ${s} (Current)` },
            isCurrent: true,
          });
        } else if (s === curStage + 1) {
          const nextName = db.technologies.has(`${bestPrefix}-mk0${s}`) ? `${bestPrefix}-mk0${s}` : `${bestPrefix}-mk${s}`;
          const isWip = db.saveState.save.current_research === nextName;
          const pct = isWip ? ` ${Math.round((db.saveState.save.research_progress || 0) * 100)}%` : "";
          milestones.push({
            id: `stage:${bestPrefix}:${s}`,
            label: `Stage ${s} (${isWip ? `WIP${pct}` : "Next"})`,
            techSpec: { kind: "stage", prefix: bestPrefix, stage: s, label: `Stage ${s} (What-If)` },
            isCurrent: false,
            isNext: true,
          });
        } else if (s <= 4) {
          milestones.push({
            id: `stage:${bestPrefix}:${s}`,
            label: `Stage ${s}`,
            techSpec: { kind: "stage", prefix: bestPrefix, stage: s, label: `Stage ${s} (What-If)` },
            isCurrent: false,
          });
        }
      }
      // Guarantee current tab exists if curStage wasn't in stages (e.g. stage 0 had no chain)
      if (!milestones.some((m) => m.isCurrent)) {
        milestones.unshift({
          id: "current",
          label: "Current Save",
          techSpec: { kind: "current", label: "Current Save Tech" },
          isCurrent: true,
        });
      }
      milestones.push({
        id: "all",
        label: "All Techs",
        techSpec: { kind: "all", label: "All Techs Unlocked" },
        isCurrent: false,
      });
    } else {
      milestones.push({
        id: "current",
        label: "Current Save",
        techSpec: { kind: "current", label: "Current Save Tech" },
        isCurrent: true,
      });

      // Group unresearched chain technologies by science-pack tier
      const packOrder = db.sciencePackOrder && db.sciencePackOrder.length ? db.sciencePackOrder : SCIENCE_PACK_ORDER;
      const lockedTiers = new Set();
      for (const tn of chainTechs) {
        if (currentCtx.unlockedTechs.has(tn)) continue;
        const t = db.technologies.get(tn);
        if (!t || t.tr) continue;
        const rank = techSciencePackRank(db, t);
        if (rank >= 0 && rank < packOrder.length) {
          lockedTiers.add(rank);
        }
      }
      for (const rank of [...lockedTiers].sort((a, b) => a - b).slice(0, 3)) {
        const pack = packOrder[rank];
        const shortName = sciencePackShortLabel(db, pack);
        milestones.push({
          id: `tier:${pack}`,
          label: `+${shortName} Sci`,
          techSpec: { kind: "tier", maxPack: pack, label: `+${shortName} Science` },
          isCurrent: false,
        });
      }
      milestones.push({
        id: "all",
        label: "All Techs",
        techSpec: { kind: "all", label: "All Techs Unlocked" },
        isCurrent: false,
      });
    }

    // Build relevant locked tech list for Advanced What-If picker
    const relevantLockedTechs = [];
    for (const tn of chainTechs) {
      if (currentCtx.unlockedTechs.has(tn)) continue;
      const t = db.technologies.get(tn);
      if (!t) continue;
      relevantLockedTechs.push({
        name: t.n,
        localized: t.l,
        rank: techSciencePackRank(db, t),
        unit_count: t.uc,
        ingredients: t.ing,
      });
    }
    relevantLockedTechs.sort((a, b) => a.rank - b.rank || a.localized.localeCompare(b.localized));

    return { milestones, relevantLockedTechs, detectedPrefix: bestPrefix };
  }

  /**
   * Discover dynamic tech milestones & relevant locked techs for Target-first mode
   * based on recipes producing targetKey and any expanded locally-crafted items.
   */
  function discoverTargetMilestones(db, targetKey, expandedItems) {
    const currentCtx = createTechContext(db, { kind: "current" });
    const allCtx = createTechContext(db, { kind: "all" });
    const { producers: allProducers, fallbackProducers: allFallbackProducers } = buildProducerIndex(
      db,
      allCtx,
      null,
      { targetKey }
    );

    const focusItems = new Set([targetKey]);
    for (const k of expandedItems || []) {
      if (k && db.items.has(k)) focusItems.add(k);
    }

    const touchedRecipes = new Map();
    for (const k of focusItems) {
      for (const r of findTargetProducersForItem(allProducers, k, allFallbackProducers)) {
        touchedRecipes.set(r.n, r);
      }
    }

    const chainTechs = new Set();
    const mkFamilies = new Map();
    const mkRe = /^([a-z0-9-]+)-mk0?(\d+)$/;

    for (const r of touchedRecipes.values()) {
      for (const tn of r.ut || []) {
        if (!db.technologies.has(tn)) continue;
        chainTechs.add(tn);
        const m = mkRe.exec(tn);
        if (m) {
          const prefix = m[1];
          const num = parseInt(m[2], 10);
          if (!mkFamilies.has(prefix)) mkFamilies.set(prefix, new Set());
          mkFamilies.get(prefix).add(num);
        }
      }
      // Also surface machine-upgrade techs for the recipe categories used
      for (const cat of r.cats || [r.pc]) {
        for (const mach of db.machinesByCategory.get(cat) || []) {
          if (mach.et !== "assembling-machine" && mach.et !== "furnace" && mach.et !== "rocket-silo") continue;
          for (const tn of mach.ut || []) {
            if (db.technologies.has(tn)) chainTechs.add(tn);
          }
        }
      }
    }

    // Include sibling mk0X stages in matched families
    for (const prefix of [...mkFamilies.keys()]) {
      const prefRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-mk0?(\\d+)$`);
      for (const tn of db.technologies.keys()) {
        const m = prefRe.exec(tn);
        if (m) mkFamilies.get(prefix).add(parseInt(m[1], 10));
      }
    }

    const outNorm = itemNameOf(targetKey).replace(/-plate$|-ore$/g, "");
    const expandedNorms = [...focusItems]
      .filter((k) => k !== targetKey)
      .map((k) => itemNameOf(k).replace(/^ore-|-ore$|-plate$|^molten-/g, ""));

    let bestPrefix = null;
    let bestScore = -1;
    for (const [prefix, nums] of mkFamilies) {
      if (nums.size < 2) continue;
      let score = nums.size;
      if (prefix === outNorm) score += 25;
      else if (outNorm.includes(prefix)) score += 12;
      else if (expandedNorms.some((en) => en === prefix)) score += 15;
      else if (expandedNorms.some((en) => en.includes(prefix))) score += 8;
      if (score > bestScore) {
        bestScore = score;
        bestPrefix = prefix;
      }
    }

    const milestones = [];

    if (bestPrefix) {
      const stages = [...mkFamilies.get(bestPrefix)].sort((a, b) => a - b);
      const researchedStages = stages.filter(
        (s) =>
          currentCtx.unlockedTechs.has(`${bestPrefix}-mk0${s}`) ||
          currentCtx.unlockedTechs.has(`${bestPrefix}-mk${s}`)
      );
      const curStage = researchedStages.length ? Math.max(...researchedStages) : 0;

      const stage0Ctx = createTechContext(db, { kind: "stage", prefix: bestPrefix, stage: 0 });
      const { producers: p0, fallbackProducers: fp0 } = buildProducerIndex(db, stage0Ctx, null, { targetKey });
      if (findTargetProducersForItem(p0, targetKey, fp0).length > 0 && curStage >= 0) {
        milestones.push({
          id: `stage:${bestPrefix}:0`,
          label: curStage === 0 ? "Stage 0 (Current)" : "Stage 0",
          techSpec:
            curStage === 0
              ? { kind: "current", label: "Stage 0 (Current)" }
              : { kind: "stage", prefix: bestPrefix, stage: 0, label: "Stage 0 (Base)" },
          isCurrent: curStage === 0,
        });
      }

      for (const s of stages) {
        if (s > curStage + 1 && s > 4) continue;
        if (s < curStage) {
          milestones.push({
            id: `stage:${bestPrefix}:${s}`,
            label: `Stage ${s}`,
            techSpec: { kind: "stage", prefix: bestPrefix, stage: s, label: `Stage ${s}` },
            isCurrent: false,
          });
        } else if (s === curStage) {
          milestones.push({
            id: "current",
            label: `Stage ${s} (Current)`,
            techSpec: { kind: "current", label: `Stage ${s} (Current)` },
            isCurrent: true,
          });
        } else if (s === curStage + 1) {
          const nextName = db.technologies.has(`${bestPrefix}-mk0${s}`)
            ? `${bestPrefix}-mk0${s}`
            : `${bestPrefix}-mk${s}`;
          const isWip = db.saveState.save.current_research === nextName;
          const pct = isWip ? ` ${Math.round((db.saveState.save.research_progress || 0) * 100)}%` : "";
          milestones.push({
            id: `stage:${bestPrefix}:${s}`,
            label: `Stage ${s} (${isWip ? `WIP${pct}` : "Next"})`,
            techSpec: { kind: "stage", prefix: bestPrefix, stage: s, label: `Stage ${s} (What-If)` },
            isCurrent: false,
            isNext: true,
          });
        } else if (s <= 4) {
          milestones.push({
            id: `stage:${bestPrefix}:${s}`,
            label: `Stage ${s}`,
            techSpec: { kind: "stage", prefix: bestPrefix, stage: s, label: `Stage ${s} (What-If)` },
            isCurrent: false,
          });
        }
      }
      if (!milestones.some((m) => m.isCurrent)) {
        milestones.unshift({
          id: "current",
          label: "Current Save",
          techSpec: { kind: "current", label: "Current Save Tech" },
          isCurrent: true,
        });
      }
      milestones.push({
        id: "all",
        label: "All Techs",
        techSpec: { kind: "all", label: "All Techs Unlocked" },
        isCurrent: false,
      });
    } else {
      milestones.push({
        id: "current",
        label: "Current Save",
        techSpec: { kind: "current", label: "Current Save Tech" },
        isCurrent: true,
      });

      const packOrder = db.sciencePackOrder && db.sciencePackOrder.length ? db.sciencePackOrder : SCIENCE_PACK_ORDER;
      const lockedTiers = new Set();
      for (const tn of chainTechs) {
        if (currentCtx.unlockedTechs.has(tn)) continue;
        const t = db.technologies.get(tn);
        if (!t || t.tr) continue;
        const rank = techSciencePackRank(db, t);
        if (rank >= 0 && rank < packOrder.length) {
          lockedTiers.add(rank);
        }
      }
      for (const rank of [...lockedTiers].sort((a, b) => a - b).slice(0, 3)) {
        const pack = packOrder[rank];
        const shortName = sciencePackShortLabel(db, pack);
        milestones.push({
          id: `tier:${pack}`,
          label: `+${shortName} Sci`,
          techSpec: { kind: "tier", maxPack: pack, label: `+${shortName} Science` },
          isCurrent: false,
        });
      }
      milestones.push({
        id: "all",
        label: "All Techs",
        techSpec: { kind: "all", label: "All Techs Unlocked" },
        isCurrent: false,
      });
    }

    const relevantLockedTechs = [];
    for (const tn of chainTechs) {
      if (currentCtx.unlockedTechs.has(tn)) continue;
      const t = db.technologies.get(tn);
      if (!t) continue;
      relevantLockedTechs.push({
        name: t.n,
        localized: t.l,
        rank: techSciencePackRank(db, t),
        unit_count: t.uc,
        ingredients: t.ing,
      });
    }
    relevantLockedTechs.sort((a, b) => a.rank - b.rank || a.localized.localeCompare(b.localized));

    return { milestones, relevantLockedTechs, detectedPrefix: bestPrefix };
  }

  /**
   * Solve demand-driven Target-first production flow using HiGHS raw CSC LP API.
   * Minimizes fluid-calibrated external imports first, breaking ties by fewest buildings.
   */
  function solveTargetChain(db, highs, config) {
    const targetKey = config.targetKey;
    const targetRate = Number(config.targetRate ?? config.inputRate) || 10;
    const preferElectric = config.preferElectric !== false;
    const excludedRecipes = new Set(config.excludedRecipes || []);
    const itemModes = config.itemModes || {};
    const machineOverrides = config.machineOverrides || {};
    const moduleOverrides = config.moduleOverrides || {};
    const extractedSet = new Set();
    for (const k of config.extractedItems || []) {
      if (k && k !== targetKey && db.items.has(k)) {
        extractedSet.add(k);
      }
    }

    if (!db.items.has(targetKey)) {
      return { ok: false, error: `Unknown target item: ${targetKey}` };
    }
    if (!Number.isFinite(targetRate) || targetRate <= 0) {
      return { ok: false, error: "Target output rate must be greater than zero." };
    }

    const techCtx = createTechContext(db, config.techSpec);
    const { producers, fallbackProducers, enabledPool } = buildProducerIndex(db, techCtx, excludedRecipes, {
      targetKey,
    });

    const userExternalItems = new Set();
    const userLocalItems = new Set();
    const userVoidItems = new Set();
    const userBurnItems = new Set();
    const userUseItems = new Set();
    const userExportItems = new Set();

    for (const [k, mode] of Object.entries(itemModes)) {
      if (mode === "external_import") userExternalItems.add(k);
      else if (mode === "local_craft") userLocalItems.add(k);
      else if (mode === "void") userVoidItems.add(k);
      else if (mode === "burn") userBurnItems.add(k);
      else if (mode === "use") userUseItems.add(k);
      else if (mode === "export") userExportItems.add(k);
    }

    const localCraftSet = new Set([targetKey]);
    for (const k of userLocalItems) {
      if (k !== targetKey && !userExternalItems.has(k) && db.items.has(k)) {
        localCraftSet.add(k);
      }
    }
    for (const k of extractedSet) {
      localCraftSet.add(k);
    }

    if (findTargetProducersForItem(producers, targetKey, fallbackProducers).length === 0) {
      return {
        ok: false,
        error: `No unlocked recipe produces ${db.items.get(targetKey).l} under ${techCtx.label}. Try switching to All Techs or clearing recipe exclusions.`,
        techLabel: techCtx.label,
      };
    }

    const { candidatesMap, visitedLocal } = discoverTargetCandidates(
      producers,
      targetKey,
      localCraftSet,
      extractedSet,
      fallbackProducers
    );
    if (candidatesMap.size === 0) {
      return {
        ok: false,
        error: `No unlocked recipe produces ${db.items.get(targetKey).l} under ${techCtx.label}. Try switching to All Techs or clearing recipe exclusions.`,
        techLabel: techCtx.label,
      };
    }

    const byproductOnlyIntermediates = new Set();

    // Base production / consumption sets prior to byproduct disposal & recycling
    const baseProduced = new Set();
    const baseConsumed = new Set();
    for (const r of candidatesMap.values()) {
      for (const pk of r.prodKeys) baseProduced.add(pk);
      for (const ik of r.ingKeys) baseConsumed.add(ik);
    }
    const baseByproducts = new Set();
    const baseReagents = new Set();
    for (const pk of baseProduced) {
      if (!visitedLocal.has(pk)) baseByproducts.add(pk);
    }
    for (const ik of baseConsumed) {
      if (!visitedLocal.has(ik)) baseReagents.add(ik);
    }

    // Phase 3a: Solid-fuel burning ("burn") & boiler-vent voiding ("void" fallback for solid fuels)
    // Processed before recycling & direct voiding so burnt_result (e.g. Ash) becomes a first-class byproduct.
    const { virtualSteamMeta, burnedItemKeys, boilerVoidedItemKeys } = applyFuelDisposalCandidates({
      db,
      techCtx,
      candidatesMap,
      baseProduced,
      baseByproducts,
      userBurnItems,
      userVoidItems,
      excludedRecipes,
      machineOverrides,
      preferElectric,
      protectedKeys: new Set([targetKey, ...extractedSet]),
    });

    // Snapshot base candidates before Phase 3b adds byproduct conversion recipes
    const baseCandidatesMap = new Map(candidatesMap);

    // Phase 3b: Byproduct conversion / recycling ("use")
    let phase3bReagents = baseReagents;
    let phase3bChainOnly = new Set(
      [...visitedLocal].filter((k) => k === targetKey || !ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(k)))
    );
    let phase3bTargets = new Set([...phase3bReagents, ...phase3bChainOnly]);
    const hasCandidateUseSeed = [...userUseItems].some(
      (bk) => baseProduced.has(bk) && !visitedLocal.has(bk) && !extractedSet.has(bk)
    );
    if (hasCandidateUseSeed && !config._skipBaseProbe) {
      const baseSol = solveTargetChain(db, highs, {
        ...config,
        itemModes: stripUseItemModes(itemModes),
        _skipBaseProbe: true,
      });
      if (baseSol && baseSol.ok) {
        const active = extractActiveGoalsFromSolution(baseSol, null, targetKey);
        phase3bReagents = active.activeReagents;
        phase3bChainOnly = active.chainOnlyGoals;
        phase3bTargets = active.chainTargets;
      }
    }
    const expandedUseSeeds = new Set();
    const knownProduced = new Set(baseProduced);
    for (let pass = 0; pass < 3; pass++) {
      const useSeeds = new Set();
      for (const bk of userUseItems) {
        if (knownProduced.has(bk) && !expandedUseSeeds.has(bk) && !visitedLocal.has(bk) && !extractedSet.has(bk)) {
          useSeeds.add(bk);
          expandedUseSeeds.add(bk);
        }
      }
      if (!useSeeds.size) break;
      const conv = discoverByproductConversions(
        db,
        enabledPool,
        useSeeds,
        phase3bReagents,
        phase3bTargets,
        candidatesMap,
        3,
        {
          inputKey: null,
          targetKey,
          energyTarget: isEnergyTarget(db.items.get(targetKey)),
          allowedReagents: phase3bReagents,
          chainOnlyGoals: phase3bChainOnly,
        }
      );
      if (!conv.recipes.length) break;
      for (const r of conv.recipes) {
        candidatesMap.set(r.n, r);
        for (const pk of r.prodKeys) knownProduced.add(pk);
      }
      for (const k of conv.intermediates) byproductOnlyIntermediates.add(k);
      for (const bk of conv.hintsBySeed.keys()) {
        if (!ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(bk))) {
          phase3bChainOnly.add(bk);
          phase3bTargets.add(bk);
        }
      }
    }

    // Phase 4: Direct byproduct voiding ("void" via Py Sinkhole / Exhaust pipe / Burner)
    const voidedItemKeys = new Set(boilerVoidedItemKeys);
    for (const bk of userVoidItems) {
      if (bk === targetKey || extractedSet.has(bk) || burnedItemKeys.has(bk) || boilerVoidedItemKeys.has(bk)) continue;
      const vr = db.voidRecipesByItem.get(bk);
      if (vr && !excludedRecipes.has(vr.n)) {
        candidatesMap.set(vr.n, vr);
        voidedItemKeys.add(bk);
      }
    }

    const disposedItemKeys = new Set([...voidedItemKeys, ...burnedItemKeys]);

    const candidates = [...candidatesMap.values()].sort((a, b) => a.n.localeCompare(b.n));

    const allItemsSet = new Set([targetKey]);
    for (const r of candidates) {
      for (const ik of r.ingKeys) allItemsSet.add(ik);
      for (const pk of r.prodKeys) allItemsSet.add(pk);
    }
    const allItems = [...allItemsSet].sort();
    const itemIdx = new Map(allItems.map((k, i) => [k, i]));

    const producedKeys = new Set();
    const netProducedKeys = new Set();
    const consumedKeys = new Set();
    const multiOutProducedKeys = new Set();
    for (const r of candidates) {
      for (const pk of r.prodKeys) {
        producedKeys.add(pk);
        if (r.out.length > 1) multiOutProducedKeys.add(pk);
      }
      for (const pk of r.netProdKeys || r.prodKeys) netProducedKeys.add(pk);
      for (const ik of r.ingKeys) consumedKeys.add(ik);
    }

    // Classify LP boundary roles for every item
    const reagentKeys = [];
    const byproductKeys = [];
    for (const k of allItems) {
      if (k === targetKey) continue;

      if (virtualSteamMeta.has(k)) {
        // Isolated boiler -> generator / vent steam channel: strict internal balance
        continue;
      }

      if (extractedSet.has(k)) {
        // Extracted intermediate: never imported, always exportable (downstream consumers zero-bounded below).
        if (producedKeys.has(k)) {
          byproductKeys.push(k);
        }
        continue;
      }

      if (disposedItemKeys.has(k)) {
        // Must be burned/voided (or consumed internally), never freely exported.
        // Allow import only if the base chain already consumes it as an external reagent.
        if (baseConsumed.has(k) && !visitedLocal.has(k)) {
          reagentKeys.push(k);
        }
        continue;
      }

      if (visitedLocal.has(k)) {
        // Expanded local intermediate: imp = 0 (never imported).
        // Allow penalized surplus export only if explicitly marked "export" or produced by a co-product recipe.
        if (userExportItems.has(k) || multiOutProducedKeys.has(k)) {
          byproductKeys.push(k);
        }
        continue;
      }

      if (byproductOnlyIntermediates.has(k)) {
        byproductKeys.push(k);
      } else {
        if (consumedKeys.has(k)) reagentKeys.push(k);
        if (producedKeys.has(k)) byproductKeys.push(k);
      }
    }

    const selectedMachines = candidates.map((r) =>
      selectMachine(db, techCtx, r, machineOverrides, preferElectric)
    );
    const machineEffects = candidates.map((r, j) =>
      computeMachineEffects(db, r, selectedMachines[j], moduleOverrides[r.n])
    );

    const nR = candidates.length;
    const nImp = reagentKeys.length;
    const exportKeys = [targetKey, ...byproductKeys.filter((k) => k !== targetKey)];
    const nExp = exportKeys.length;
    const numCols = nR + nImp + nExp;
    const numRows = allItems.length;

    const colCost = new Float64Array(numCols);
    const colLower = new Float64Array(numCols);
    const colUpper = new Float64Array(numCols);
    colUpper.fill(highs.infinity);

    const rowLower = new Float64Array(numRows);
    const rowUpper = new Float64Array(numRows);

    // Pin target export column to exact targetRate
    colLower[nR + nImp + 0] = targetRate;
    colUpper[nR + nImp + 0] = targetRate;
    colCost[nR + nImp + 0] = 0.0;

    // Objective (minimize):
    // 1. Minimize fluid-calibrated imports (solid = 1.0, fluid = 0.02, utility fluid = 0.002)
    for (let i = 0; i < nImp; i++) {
      colCost[nR + i] = targetImportWeight(db, reagentKeys[i]);
    }
    // 2. Surplus export tie-breakers (extracted = 1e-6, recycled/expanded = 1e-4, general byproduct = 1e-5)
    for (let e = 1; e < nExp; e++) {
      const ek = exportKeys[e];
      if (extractedSet.has(ek)) {
        colCost[nR + nImp + e] = 1e-6;
      } else if (byproductOnlyIntermediates.has(ek) || userUseItems.has(ek) || visitedLocal.has(ek)) {
        colCost[nR + nImp + e] = 1e-4;
      } else {
        colCost[nR + nImp + e] = 1e-5;
      }
    }
    // 3. Building count tie-breaker (1e-5 * machinesPerCraft; void/synthetic disposal recipes 2e-5)
    //    and zero upper bound on any recipe consuming an extracted intermediate ("Export All").
    for (let j = 0; j < nR; j++) {
      const r = candidates[j];
      const eff = machineEffects[j];
      const machinesPerCraft = r.t / (eff.effectiveSpeed || 1.0);
      colCost[j] = Math.max(1e-6, (r.v || r.syntheticKind ? 2e-5 : 1e-5) * machinesPerCraft);
      if (extractedSet.size > 0 && r.ingKeys.some((ik) => extractedSet.has(ik))) {
        colUpper[j] = 0.0;
      }
    }

    // Build CSC sparse matrix
    const starts = new Int32Array(numCols + 1);
    const indicesList = [];
    const valuesList = [];

    for (let j = 0; j < nR; j++) {
      starts[j] = indicesList.length;
      const r = candidates[j];
      const eff = machineEffects[j];
      const colEntries = new Map();

      for (const ing of r.in) {
        const row = itemIdx.get(itemKey(ing[0], ing[1]));
        colEntries.set(row, (colEntries.get(row) || 0) - ing[2]);
      }
      for (const prod of r.out) {
        const row = itemIdx.get(itemKey(prod[0], prod[1]));
        const amt = effectiveProductAmount(prod, eff.effectiveProductivity);
        colEntries.set(row, (colEntries.get(row) || 0) + amt);
      }

      const sortedRows = [...colEntries.keys()].sort((a, b) => a - b);
      for (const row of sortedRows) {
        const val = colEntries.get(row);
        if (Math.abs(val) > 1e-15) {
          indicesList.push(row);
          valuesList.push(val);
        }
      }
    }

    for (let i = 0; i < nImp; i++) {
      starts[nR + i] = indicesList.length;
      indicesList.push(itemIdx.get(reagentKeys[i]));
      valuesList.push(1.0);
    }

    for (let e = 0; e < nExp; e++) {
      starts[nR + nImp + e] = indicesList.length;
      indicesList.push(itemIdx.get(exportKeys[e]));
      valuesList.push(-1.0);
    }
    starts[numCols] = indicesList.length;

    const lpRaw = highs.raw.lpCall({
      numCols,
      numRows,
      sense: 1, // minimize
      offset: 0,
      colCost,
      colLower,
      colUpper,
      rowLower,
      rowUpper,
      matrix: {
        format: "csc",
        numRows,
        numCols,
        starts,
        indices: Int32Array.from(indicesList),
        values: Float64Array.from(valuesList),
      },
    });

    const lpResult = lpRaw && lpRaw.value ? lpRaw.value : lpRaw;
    if (!lpResult || lpResult.modelStatus !== 7 || !lpResult.solution) {
      const mStatus = lpResult ? lpResult.modelStatus : undefined;
      const statusLabel = HIGH_MODEL_STATUS[mStatus] || `Status ${mStatus}`;
      let hint = "";
      if (mStatus === 8) {
        hint = " Constraints cannot be balanced (e.g., an extracted intermediate is required to craft the target, an expanded item forms a closed loop without external feedstock, or a required recipe was excluded).";
      }
      return {
        ok: false,
        error: `LP solver failed (${statusLabel}).${hint}`,
        modelStatus: mStatus,
        techLabel: techCtx.label,
      };
    }

    const sol = lpResult.solution.colValue;

    // Verify exact mass balance residual: |A * sol - 0|
    const residuals = new Float64Array(numRows);
    for (let c = 0; c < numCols; c++) {
      const v = sol[c];
      if (v === 0) continue;
      for (let p = starts[c]; p < starts[c + 1]; p++) {
        residuals[indicesList[p]] += valuesList[p] * v;
      }
    }
    let maxErr = 0;
    for (let r = 0; r < numRows; r++) {
      const err = Math.abs(residuals[r] - rowLower[r]);
      if (err > maxErr) maxErr = err;
    }

    const tol = 1e-9;
    const activeNodes = [];
    for (let j = 0; j < nR; j++) {
      const rate = sol[j];
      if (rate <= tol) continue;
      activeNodes.push(
        buildActiveNodeRecord(db, techCtx, candidates[j], selectedMachines[j], machineEffects[j], rate)
      );
    }

    const reagentsOut = new Map();
    for (let i = 0; i < nImp; i++) {
      const v = sol[nR + i];
      if (v > tol) reagentsOut.set(reagentKeys[i], v);
    }

    const solvedTargetRate = sol[nR + nImp + 0];
    const extractedOut = new Map();
    const byproductsOut = new Map();
    for (let e = 1; e < nExp; e++) {
      const v = sol[nR + nImp + e];
      if (v > tol) {
        const ek = exportKeys[e];
        if (extractedSet.has(ek)) extractedOut.set(ek, v);
        else byproductsOut.set(ek, v);
      }
    }

    // Build proportional flow edges
    const edges = [];
    const targetId = `out:${targetKey}`;

    for (const k of allItems) {
      const sources = [];
      if (reagentsOut.has(k)) sources.push([`reagent:${k}`, reagentsOut.get(k)]);
      for (const rn of activeNodes) {
        let outAmt = 0;
        for (const p of rn.recipe.out) {
          if (itemKey(p[0], p[1]) === k) {
            outAmt += effectiveProductAmount(p, rn.effects.effectiveProductivity);
          }
        }
        if (outAmt > tol) {
          sources.push([`recipe:${rn.recipe.n}`, outAmt * rn.craftsPerSec]);
        }
      }

      const sinks = [];
      for (const rn of activeNodes) {
        let inAmt = 0;
        for (const ing of rn.recipe.in) {
          if (itemKey(ing[0], ing[1]) === k) inAmt += ing[2];
        }
        if (inAmt > tol) {
          sinks.push([`recipe:${rn.recipe.n}`, inAmt * rn.craftsPerSec]);
        }
      }
      if (k === targetKey && solvedTargetRate > tol) sinks.push([targetId, solvedTargetRate]);
      if (extractedOut.has(k)) sinks.push([`extract:${k}`, extractedOut.get(k)]);
      if (byproductsOut.has(k)) sinks.push([`byproduct:${k}`, byproductsOut.get(k)]);

      const totalSup = sources.reduce((a, x) => a + x[1], 0);
      const totalDem = sinks.reduce((a, x) => a + x[1], 0);
      if (totalSup <= tol || totalDem <= tol) continue;

      const itObj = resolveDisplayItem(db, k, virtualSteamMeta);
      for (const [srcId, sRate] of sources) {
        for (const [dstId, dRate] of sinks) {
          if (srcId === dstId) continue;
          const flow = sRate * (dRate / totalDem);
          if (flow > tol) {
            edges.push({
              src: srcId,
              dst: dstId,
              item_key: itObj.realKey,
              item_kind: itObj.k,
              item_name: itObj.n,
              item_localized: itObj.l,
              icon_path: itObj.i,
              rate_per_sec: flow,
              role: "primary",
            });
          }
        }
      }
    }

    assignLayersAndRoles(activeNodes, edges, null, targetId);
    activeNodes.sort(
      (a, b) => a.stageDepth - b.stageDepth || b.machineCount - a.machineCount || a.recipe.n.localeCompare(b.recipe.n)
    );

    let addedTechList = techCtx.addedTechs;
    let addedPacksMap = techCtx.addedSciencePacks;
    if (techCtx.kind === "all") {
      const neededForActive = [];
      for (const rn of activeNodes) {
        if (rn.isNewlyUnlocked && rn.recipe.ut.length) {
          neededForActive.push(rn.recipe.ut[0]);
        }
      }
      addedTechList = collectTechPrereqClosure(db, neededForActive, db.saveResearched);
      addedPacksMap = {};
      for (const tn of addedTechList) {
        const t = db.technologies.get(tn);
        if (t && t.uc) {
          for (const [pk, amt] of t.ing || []) {
            addedPacksMap[pk] = (addedPacksMap[pk] || 0) + t.uc * amt;
          }
        }
      }
    }

    const rawSet = new Set(db.proto.raw_resources || []);
    const nodes = [];
    const outObj = db.items.get(targetKey);

    const sortedReagents = [...reagentsOut.entries()].sort((a, b) => b[1] - a[1]);
    let totalImportItems = 0;
    let totalImportFluids = 0;
    const reagentSummaries = [];

    for (const [k, rate] of sortedReagents) {
      const it = db.items.get(k);
      if (it.k === "fluid") totalImportFluids += rate;
      else totalImportItems += rate;
      const prods = findTargetProducersForItem(producers, k, fallbackProducers);
      const isRaw = rawSet.has(k);
      const canCraftLocally = prods.length > 0;
      nodes.push({
        id: `reagent:${k}`,
        kind: "reagent",
        title: it.l,
        subtitle: canCraftLocally ? "Imported Input" : (isRaw ? "Raw Import" : "External Import"),
        item_key: k,
        item_name: it.n,
        item_kind: it.k,
        icon_path: it.i,
        rate_per_sec: rate,
        can_craft_locally: canCraftLocally,
        producer_count: prods.length,
        is_raw: isRaw,
        layer: 0,
      });
      reagentSummaries.push({
        key: k,
        kind: it.k,
        name: it.n,
        localized: it.l,
        rate_per_sec: rate,
        icon_path: it.i,
        can_craft_locally: canCraftLocally,
        producer_count: prods.length,
        is_raw: isRaw,
      });
    }

    let maxLayer = 1;
    for (const rn of activeNodes) {
      const nodeObj = serializeActiveRecipeNode(db, techCtx, rn, virtualSteamMeta);
      if (nodeObj.layer > maxLayer) maxLayer = nodeObj.layer;
      nodes.push(nodeObj);
    }

    const outLayer = maxLayer + 1;
    nodes.push({
      id: targetId,
      kind: "output",
      title: outObj.l,
      subtitle: "Target Output",
      item_key: targetKey,
      item_name: outObj.n,
      item_kind: outObj.k,
      icon_path: outObj.i,
      rate_per_sec: solvedTargetRate,
      layer: outLayer,
    });

    const extractedOutputsSummary = buildExtractedOutputsSummary(db, extractedSet, extractedOut, allItemsSet, tol);
    for (const ex of extractedOutputsSummary) {
      if (!ex.active) continue;
      nodes.push({
        id: `extract:${ex.key}`,
        kind: "extracted",
        title: ex.localized,
        subtitle: "Extracted Export",
        item_key: ex.key,
        item_name: ex.name,
        item_kind: ex.kind,
        icon_path: ex.icon_path,
        rate_per_sec: ex.rate_per_sec,
        fuel_mj: ex.fuel_mj,
        fuel_mw: ex.fuel_mw,
        layer: outLayer,
      });
    }

    const { recyclableByproducts, useHintsByItem, promotableByproducts } = probeActiveByproductActions({
      db,
      enabledPool,
      baseCandidatesMap,
      activeNodes,
      edges,
      reagentsOut,
      byproductsOut,
      userUseItems,
      virtualSteamMeta,
      extractedSet,
      inputKey: null,
      targetKey,
      blockedNames: null,
      tol,
    });

    const sortedByproducts = [...byproductsOut.entries()].sort((a, b) => b[1] - a[1]);
    const summaries = buildBuildingAndDisposalSummaries({
      db,
      techCtx,
      activeNodes,
      sortedByproducts,
      byproductsOut,
      edges,
      userUseItems,
      recyclableByproducts,
      useHintsByItem,
      promotableByproducts,
      machineOverrides,
      preferElectric,
      tol,
    });

    for (const b of summaries.exportedSummary) {
      nodes.push({
        id: `byproduct:${b.key}`,
        kind: "byproduct",
        title: b.localized,
        subtitle: "Exported Byproduct",
        item_key: b.key,
        item_name: b.name,
        item_kind: b.kind,
        icon_path: b.icon_path,
        rate_per_sec: b.rate_per_sec,
        can_void: b.can_void,
        can_burn: b.can_burn,
        can_use: b.can_use,
        can_promote: b.can_promote,
        mode: b.mode,
        void_hint: b.void_hint,
        burn_hint: b.burn_hint,
        use_hint: b.use_hint,
        layer: outLayer,
      });
    }

    // Expanded locally-crafted items summary (with active internal production rate)
    const expandedItemsOut = [];
    const expandedKeySet = new Set([...userLocalItems, ...extractedSet]);
    for (const k of expandedKeySet) {
      if (k === targetKey || (userExternalItems.has(k) && !extractedSet.has(k)) || !db.items.has(k)) continue;
      const it = db.items.get(k);
      let prodRate = 0;
      for (const rn of activeNodes) {
        for (const p of rn.recipe.out) {
          if (itemKey(p[0], p[1]) === k) {
            prodRate += effectiveProductAmount(p, rn.effects.effectiveProductivity) * rn.craftsPerSec;
          }
        }
      }
      expandedItemsOut.push({
        key: k,
        kind: it.k,
        name: it.n,
        localized: it.l,
        icon_path: it.i,
        rate_per_sec: prodRate,
        active: prodRate > tol,
        is_extracted: extractedSet.has(k),
        in_candidate_graph: visitedLocal.has(k),
        producer_count: findTargetProducersForItem(producers, k, fallbackProducers).length,
      });
    }
    expandedItemsOut.sort(
      (a, b) => Number(b.active) - Number(a.active) || b.rate_per_sec - a.rate_per_sec || a.localized.localeCompare(b.localized)
    );

    const totalElecMw = summaries.totalElecW / 1e6;
    const totalElecGenMw = summaries.totalElecGenW / 1e6;

    return {
      ok: true,
      mode: "target",
      label: techCtx.label,
      input: null,
      target: {
        key: targetKey,
        kind: outObj.k,
        name: outObj.n,
        localized: outObj.l,
        rate_per_sec: solvedTargetRate,
        icon_path: outObj.i,
      },
      metrics: {
        yield_per_input: null,
        input_per_target: null,
        total_import_items_per_sec: totalImportItems,
        total_import_fluids_per_sec: totalImportFluids,
        total_buildings_exact: summaries.totalExact,
        total_buildings_ceil: summaries.totalCeil,
        total_electric_mw: totalElecMw,
        total_electric_gen_mw: totalElecGenMw,
        net_electric_mw: totalElecMw - totalElecGenMw,
        total_burner_fuel_mw: summaries.totalFuelW / 1e6,
        max_balance_error: maxErr,
      },
      added_techs: addedTechList.map((tn) => ({
        name: tn,
        localized: db.technologies.has(tn) ? db.technologies.get(tn).l : tn,
      })),
      added_science_packs: Object.entries(addedPacksMap)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([pk, amt]) => {
          const it = db.items.get(`item:${pk}`);
          return {
            name: pk,
            localized: it ? it.l : pk,
            amount: amt,
            icon_path: it ? it.i : null,
          };
        }),
      reagents: reagentSummaries,
      expanded_items: expandedItemsOut,
      extracted_outputs: extractedOutputsSummary,
      exported_byproducts: summaries.exportedSummary,
      burned_byproducts: summaries.burnedSummary,
      voided_byproducts: summaries.voidedSummary,
      recycled_byproducts: summaries.recycledSummary,
      recyclable_byproducts: [...recyclableByproducts],
      unlocked_modules: [...techCtx.unlockedModules],
      unlocked_beacons: [...techCtx.unlockedBeacons],
      building_summary: summaries.buildingSummary,
      nodes,
      edges,
      auto_promoted_bridges: [],
    };
  }

  /**
   * Solve production chain using HiGHS raw CSC LP API.
   * Dispatches to Target-first solver when config.mode === "target".
   */
  function solveChain(db, highs, config) {
    if (config && config.mode === "target") {
      return solveTargetChain(db, highs, config);
    }
    const inputKey = config.inputKey;
    const targetKey = config.targetKey;
    const inputRate = Number(config.inputRate) || 60;
    const preferElectric = config.preferElectric !== false;
    const excludedRecipes = new Set(config.excludedRecipes || []);
    const itemModes = config.itemModes || {}; // itemKey -> "external_import" | "local_craft" | "export" | "void" | "burn" | "use"
    const machineOverrides = config.machineOverrides || {};
    const moduleOverrides = config.moduleOverrides || {};
    const extractedSet = new Set();
    for (const k of config.extractedItems || []) {
      if (k && k !== inputKey && k !== targetKey && db.items.has(k)) {
        extractedSet.add(k);
      }
    }

    if (!db.items.has(inputKey)) {
      return { ok: false, error: `Unknown input item: ${inputKey}` };
    }
    if (!db.items.has(targetKey)) {
      return { ok: false, error: `Unknown target item: ${targetKey}` };
    }
    if (inputKey === targetKey) {
      return { ok: false, error: "Input and target must be different items." };
    }

    const techCtx = createTechContext(db, config.techSpec);
    const { consumers, enabledPool } = buildConsumerIndex(db, techCtx, excludedRecipes, { inputKey, targetKey });

    const userExternalItems = new Set();
    const userLocalItems = new Set();
    const userVoidItems = new Set();
    const userBurnItems = new Set();
    const userUseItems = new Set();
    const userExportItems = new Set();

    for (const [k, mode] of Object.entries(itemModes)) {
      if (mode === "external_import") userExternalItems.add(k);
      else if (mode === "local_craft") userLocalItems.add(k);
      else if (mode === "void") userVoidItems.add(k);
      else if (mode === "burn") userBurnItems.add(k);
      else if (mode === "use") userUseItems.add(k);
      else if (mode === "export") userExportItems.add(k);
    }

    const userExternalNames = new Set([...userExternalItems].map(itemNameOf));
    const userLocalNames = new Set([...userLocalItems].map(itemNameOf));

    const blockedNames = buildInputBlockedNames(db, inputKey, targetKey, userExternalNames, userLocalNames);
    const extraBridgeables = collectDirectRawBridgeables(db, consumers, inputKey);

    // Phase 1: Direct forward+backward discovery
    const extraSeeds = extractedSet.size > 0 ? extractedSet : null;
    let discovery = runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blockedNames, null, extraSeeds);
    const autoPromoted = new Set();

    if (discovery.candidates.length === 0) {
      // Fallback: shortest-bridge path-aware promotion
      const bridges = findShortestBridgeMaterials(
        consumers,
        inputKey,
        targetKey,
        blockedNames,
        userExternalNames,
        extraBridgeables
      );
      if (bridges.size > 0) {
        // Also check non-raw fluid bridgeables that chain into the promoted bridges
        // (e.g. Py raw-coal -> [tar] -> [coal-gas] -> combustion-mixture1) BEFORE
        // unblocking bridges so hitBridges stays scoped to direct 1-hop byproducts.
        const chainedUpgrades = findDirectUpgradeBridges(
          db,
          consumers,
          inputKey,
          targetKey,
          blockedNames,
          userExternalNames,
          extraBridgeables,
          null,
          bridges
        );
        for (const b of bridges) {
          blockedNames.delete(b);
          autoPromoted.add(b);
        }
        for (const b of chainedUpgrades) {
          blockedNames.delete(b);
          autoPromoted.add(b);
        }
        discovery = runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blockedNames, null, extraSeeds);
      }
    } else {
      // Collect external co-reagents of the already-discovered direct chain so upgrade probing
      // never promotes a catalytic wear byproduct back into a required co-reagent (e.g. SE
      // Naquium consuming se-iridium-plate and emitting trace se-iridium-powder).
      const directExternalReagents = new Set();
      for (const r of discovery.candidates) {
        for (const ik of r.ingKeys) {
          if (ik !== inputKey && ik !== targetKey && !discovery.chainIntermediates.has(ik)) {
            directExternalReagents.add(ik);
          }
        }
      }
      // Upgrade check: promote clean 1-hop non-mineral bridges (e.g. raw-coal -> [coal] -> coke,
      // se-core-fragment-iron-ore -> [se-core-fragment-omni] -> iron-ore)
      const upgrades = findDirectUpgradeBridges(
        db,
        consumers,
        inputKey,
        targetKey,
        blockedNames,
        userExternalNames,
        extraBridgeables,
        directExternalReagents,
        null
      );
      for (const b of upgrades) {
        blockedNames.delete(b);
        autoPromoted.add(b);
      }
      if (upgrades.size > 0) {
        discovery = runForwardBackwardBFS(enabledPool, consumers, inputKey, targetKey, blockedNames, null, extraSeeds);
      }
    }

    if (discovery.candidates.length === 0) {
      return {
        ok: false,
        error: `No unlocked recipe chain connects ${db.items.get(inputKey).l} to ${db.items.get(targetKey).l} under ${techCtx.label}. Try switching to a higher tech stage or clearing recipe exclusions.`,
        techLabel: techCtx.label,
      };
    }

    let candidatesMap = new Map(discovery.candidates.map((r) => [r.n, r]));
    const chainIntermediates = new Set(discovery.chainIntermediates);
    const byproductOnlyIntermediates = new Set();

    // Phase 2: Expand external reagents explicitly toggled to "local_craft"
    for (const rk of userLocalItems) {
      if (rk === inputKey || rk === targetKey) continue;
      // Check if rk is consumed by current candidates but not yet produced locally
      const producedNow = [...candidatesMap.values()].some((r) => r.prodKeys.includes(rk));
      if (!producedNow) {
        const extra = discoverLocalReagentRecipes(enabledPool, rk, candidatesMap, inputKey, targetKey);
        for (const r of extra) {
          candidatesMap.set(r.n, r);
        }
        if (extra.length > 0) {
          chainIntermediates.add(rk);
        }
      }
    }

    // Base production / consumption sets prior to byproduct disposal & recycling
    const baseProduced = new Set();
    const baseConsumed = new Set();
    for (const r of candidatesMap.values()) {
      for (const pk of r.prodKeys) baseProduced.add(pk);
      for (const ik of r.ingKeys) baseConsumed.add(ik);
    }
    const baseByproducts = new Set();
    const baseReagents = new Set();
    for (const pk of baseProduced) {
      if (pk !== inputKey && pk !== targetKey && !chainIntermediates.has(pk) && !extractedSet.has(pk)) baseByproducts.add(pk);
    }
    for (const ik of baseConsumed) {
      if (ik !== inputKey && ik !== targetKey && !chainIntermediates.has(ik) && !extractedSet.has(ik)) baseReagents.add(ik);
    }

    // Phase 3a: Solid-fuel burning ("burn") & boiler-vent voiding ("void" fallback for solid fuels)
    const { virtualSteamMeta, burnedItemKeys, boilerVoidedItemKeys } = applyFuelDisposalCandidates({
      db,
      techCtx,
      candidatesMap,
      baseProduced,
      baseByproducts,
      userBurnItems,
      userVoidItems,
      excludedRecipes,
      machineOverrides,
      preferElectric,
      protectedKeys: new Set([inputKey, targetKey, ...extractedSet]),
    });

    // Snapshot base candidates before Phase 3b adds byproduct conversion recipes
    const baseCandidatesMap = new Map(candidatesMap);

    // Phase 3b: Byproduct conversion / recycling ("use") — discover conversion chains for byproducts set to "use"
    let phase3bReagents = baseReagents;
    let phase3bChainOnly = new Set(
      [...chainIntermediates, targetKey].filter(
        (k) => k !== inputKey && (k === targetKey || !ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(k)))
      )
    );
    let phase3bTargets = new Set([...phase3bReagents, ...phase3bChainOnly]);
    phase3bTargets.delete(inputKey);
    const hasCandidateUseSeed = [...userUseItems].some(
      (bk) =>
        baseProduced.has(bk) &&
        bk !== inputKey &&
        bk !== targetKey &&
        !chainIntermediates.has(bk) &&
        !extractedSet.has(bk)
    );
    if (hasCandidateUseSeed && !config._skipBaseProbe) {
      const baseSol = solveChain(db, highs, {
        ...config,
        itemModes: stripUseItemModes(itemModes),
        _skipBaseProbe: true,
      });
      if (baseSol && baseSol.ok) {
        const active = extractActiveGoalsFromSolution(baseSol, inputKey, targetKey);
        phase3bReagents = active.activeReagents;
        phase3bChainOnly = active.chainOnlyGoals;
        phase3bTargets = active.chainTargets;
      }
    }
    const expandedUseSeeds = new Set();
    const knownProduced = new Set(baseProduced);
    for (let pass = 0; pass < 3; pass++) {
      const useSeeds = new Set();
      for (const bk of userUseItems) {
        if (
          knownProduced.has(bk) &&
          !expandedUseSeeds.has(bk) &&
          bk !== inputKey &&
          bk !== targetKey &&
          !chainIntermediates.has(bk) &&
          !extractedSet.has(bk)
        ) {
          useSeeds.add(bk);
          expandedUseSeeds.add(bk);
        }
      }
      if (!useSeeds.size) break;
      const conv = discoverByproductConversions(
        db,
        enabledPool,
        useSeeds,
        phase3bReagents,
        phase3bTargets,
        candidatesMap,
        3,
        {
          inputKey,
          targetKey,
          energyTarget: isEnergyTarget(db.items.get(targetKey)),
          allowedReagents: phase3bReagents,
          chainOnlyGoals: phase3bChainOnly,
        }
      );
      if (!conv.recipes.length) break;
      for (const r of conv.recipes) {
        candidatesMap.set(r.n, r);
        for (const pk of r.prodKeys) knownProduced.add(pk);
      }
      for (const k of conv.intermediates) byproductOnlyIntermediates.add(k);
      for (const bk of conv.hintsBySeed.keys()) {
        if (!ABUNDANT_UTILITY_FLUIDS.has(itemNameOf(bk))) {
          phase3bChainOnly.add(bk);
          phase3bTargets.add(bk);
        }
      }
    }

    // Phase 4: Direct byproduct voiding ("void") — add real Py void recipes (Sinkhole / Exhaust pipe / Burner)
    const voidedItemKeys = new Set(boilerVoidedItemKeys);
    for (const bk of userVoidItems) {
      if (bk === inputKey || bk === targetKey || extractedSet.has(bk) || burnedItemKeys.has(bk) || boilerVoidedItemKeys.has(bk)) continue;
      const vr = db.voidRecipesByItem.get(bk);
      if (vr && !excludedRecipes.has(vr.n)) {
        candidatesMap.set(vr.n, vr);
        voidedItemKeys.add(bk);
      }
    }

    const disposedItemKeys = new Set([...voidedItemKeys, ...burnedItemKeys]);

    const candidates = [...candidatesMap.values()].sort((a, b) => a.n.localeCompare(b.n));

    // Collect all items touched by candidates
    const allItemsSet = new Set([inputKey, targetKey]);
    for (const r of candidates) {
      for (const ik of r.ingKeys) allItemsSet.add(ik);
      for (const pk of r.prodKeys) allItemsSet.add(pk);
    }
    const allItems = [...allItemsSet].sort();
    const itemIdx = new Map(allItems.map((k, i) => [k, i]));

    const producedKeys = new Set();
    const netProducedKeys = new Set();
    const consumedKeys = new Set();
    const multiOutProducedKeys = new Set();
    for (const r of candidates) {
      for (const pk of r.prodKeys) {
        producedKeys.add(pk);
        if (r.out.length > 1) multiOutProducedKeys.add(pk);
      }
      for (const pk of r.netProdKeys || r.prodKeys) netProducedKeys.add(pk);
      for (const ik of r.ingKeys) consumedKeys.add(ik);
    }

    // Classify LP boundary roles for every item
    const reagentKeys = [];
    const byproductKeys = [];
    for (const k of allItems) {
      if (k === inputKey || k === targetKey) continue;
      const kName = itemNameOf(k);

      if (virtualSteamMeta.has(k)) {
        // Isolated boiler -> generator / vent steam channel: strict internal balance
        continue;
      }

      if (extractedSet.has(k)) {
        // Extracted intermediate: never imported, always exportable (downstream consumers zero-bounded below).
        if (producedKeys.has(k)) {
          byproductKeys.push(k);
        }
        continue;
      }

      if (disposedItemKeys.has(k)) {
        // Must be burned/voided (or consumed internally), never freely exported.
        if (baseConsumed.has(k) && (!chainIntermediates.has(k) || userExternalItems.has(k))) {
          reagentKeys.push(k);
        }
        continue;
      }

      if (chainIntermediates.has(k) && !userExternalItems.has(k)) {
        // Never import chain intermediates (prevents unbounded bypass).
        // Allow penalized surplus export if explicitly marked "export" or produced by a
        // multi-output recipe (prevents false LP infeasibility on stoichiometric co-products).
        if (userExportItems.has(k) || multiOutProducedKeys.has(k)) {
          byproductKeys.push(k);
        }
        continue;
      }

      if (byproductOnlyIntermediates.has(k)) {
        // Never import stone/gravel just to crush it; allow surplus export if excess
        byproductKeys.push(k);
      } else if (userExternalItems.has(k)) {
        reagentKeys.push(k);
        if (producedKeys.has(k)) byproductKeys.push(k);
      } else if (userExportItems.has(k) || (producedKeys.has(k) && !consumedKeys.has(k))) {
        byproductKeys.push(k);
      } else if (consumedKeys.has(k) && !netProducedKeys.has(k)) {
        reagentKeys.push(k);
      } else {
        // Both produced and consumed outside chainIntermediates (e.g. sand recycled from grade-2)
        if (isCoreExternalName(kName) || userExternalItems.has(k)) {
          reagentKeys.push(k);
          byproductKeys.push(k);
        } else {
          byproductKeys.push(k);
        }
      }
    }

    // Assign machines & compute module/beacon effects upfront
    const selectedMachines = candidates.map((r) =>
      selectMachine(db, techCtx, r, machineOverrides, preferElectric)
    );
    const machineEffects = candidates.map((r, j) =>
      computeMachineEffects(db, r, selectedMachines[j], moduleOverrides[r.n])
    );

    // Variable layout:
    //   [0 .. nR - 1]                       : x_r (recipe crafts/sec)
    //   [nR .. nR + nImp - 1]               : imp_k (reagent import rates)
    //   [nR + nImp .. nR + nImp + nExp - 1] : exp_k (target + byproduct export rates)
    const nR = candidates.length;
    const nImp = reagentKeys.length;
    const exportKeys = [targetKey, ...byproductKeys.filter((k) => k !== targetKey)];
    const nExp = exportKeys.length;
    const numCols = nR + nImp + nExp;
    const numRows = allItems.length;

    const colCost = new Float64Array(numCols);
    const colLower = new Float64Array(numCols);
    const colUpper = new Float64Array(numCols);
    colUpper.fill(highs.infinity);

    const rowLower = new Float64Array(numRows);
    const rowUpper = new Float64Array(numRows);
    // Primary input enters at +inputRate => sum_r (P - I) x_r = -inputRate
    const inRow = itemIdx.get(inputKey);
    rowLower[inRow] = -inputRate;
    rowUpper[inRow] = -inputRate;

    for (let j = 0; j < nR; j++) {
      const r = candidates[j];
      if (extractedSet.size > 0 && r.ingKeys.some((ik) => extractedSet.has(ik))) {
        colUpper[j] = 0.0;
      }
    }

    // Build CSC sparse matrix
    const starts = new Int32Array(numCols + 1);
    const indicesList = [];
    const valuesList = [];

    for (let j = 0; j < nR; j++) {
      starts[j] = indicesList.length;
      const r = candidates[j];
      const eff = machineEffects[j];
      const colEntries = new Map();

      for (const ing of r.in) {
        const row = itemIdx.get(itemKey(ing[0], ing[1]));
        colEntries.set(row, (colEntries.get(row) || 0) - ing[2]);
      }
      for (const prod of r.out) {
        const row = itemIdx.get(itemKey(prod[0], prod[1]));
        const amt = effectiveProductAmount(prod, eff.effectiveProductivity);
        colEntries.set(row, (colEntries.get(row) || 0) + amt);
      }

      const sortedRows = [...colEntries.keys()].sort((a, b) => a - b);
      for (const row of sortedRows) {
        const val = colEntries.get(row);
        if (Math.abs(val) > 1e-15) {
          indicesList.push(row);
          valuesList.push(val);
        }
      }
    }

    for (let i = 0; i < nImp; i++) {
      starts[nR + i] = indicesList.length;
      indicesList.push(itemIdx.get(reagentKeys[i]));
      valuesList.push(1.0);
    }

    for (let e = 0; e < nExp; e++) {
      starts[nR + nImp + e] = indicesList.length;
      indicesList.push(itemIdx.get(exportKeys[e]));
      valuesList.push(-1.0);
    }
    starts[numCols] = indicesList.length;

    const matrixIndices = Int32Array.from(indicesList);
    const matrixValues = Float64Array.from(valuesList);

    // Objective (minimize colCost^T v), scaled by 100 so all nonzero weights stay >= 1e-6 (avoiding HiGHS small-cost warnings):
    // 1. Maximize target export (-100.0)
    // 2. Penalize external reagent imports (+1e-3, or energy-calibrated fuel guard * 100 on energy targets)
    // 3. Penalize surplus exports of multi-output chain intermediates (+1e-2) and recycled intermediates (+1e-4)
    // 4. Tiny tiebreaker on building count (+max(1e-6, 1e-5 * machines_per_craft))
    const OBJ_SCALE = 100.0;
    let fuelGuardActive = false;
    function runInputLp(applyFuelGuard) {
      fuelGuardActive = false;
      colCost.fill(0);
      colCost[nR + nImp + 0] = -OBJ_SCALE;
      for (let i = 0; i < nImp; i++) {
        const rawCost = inputReagentImportCost(db, reagentKeys[i], targetKey, userExternalItems, applyFuelGuard);
        if (rawCost > 1e-5) fuelGuardActive = true;
        colCost[nR + i] = rawCost * OBJ_SCALE;
      }
      for (let e = 1; e < nExp; e++) {
        const ek = exportKeys[e];
        if (chainIntermediates.has(ek) && !userExportItems.has(ek)) {
          colCost[nR + nImp + e] = 1e-2;
        } else if (byproductOnlyIntermediates.has(ek) || userUseItems.has(ek)) {
          colCost[nR + nImp + e] = 1e-4;
        }
      }
      for (let j = 0; j < nR; j++) {
        const r = candidates[j];
        const eff = machineEffects[j];
        const machinesPerCraft = r.t / (eff.effectiveSpeed || 1.0);
        colCost[j] = Math.max(1e-6, 1e-5 * machinesPerCraft);
      }
      return highs.raw.lpCall({
        numCols,
        numRows,
        sense: 1, // minimize
        offset: 0,
        colCost,
        colLower,
        colUpper,
        rowLower,
        rowUpper,
        matrix: {
          format: "csc",
          numRows,
          numCols,
          starts,
          indices: matrixIndices,
          values: matrixValues,
        },
      });
    }

    let lpRaw = runInputLp(true);
    let lpResult = lpRaw && lpRaw.value ? lpRaw.value : lpRaw;
    if (
      fuelGuardActive &&
      lpResult &&
      lpResult.modelStatus === 7 &&
      lpResult.solution &&
      lpResult.solution.colValue[nR + nImp + 0] <= 1e-9
    ) {
      // Fallback: if external-fuel routes are the only remaining way to produce any target, re-solve without guard.
      lpRaw = runInputLp(false);
      lpResult = lpRaw && lpRaw.value ? lpRaw.value : lpRaw;
    }
    if (!lpResult || lpResult.modelStatus !== 7 || !lpResult.solution) {
      const mStatus = lpResult ? lpResult.modelStatus : undefined;
      const statusLabel = HIGH_MODEL_STATUS[mStatus] || `Status ${mStatus}`;
      let hint = "";
      if (mStatus === 10 || mStatus === 9) {
        hint = " An external import override creates a path to the target that bypasses your primary input. Try keeping that intermediate local.";
      } else if (mStatus === 8) {
        hint = " Constraints cannot be balanced (e.g., an extracted intermediate is required along the only route to the target, a required byproduct cannot be exported or voided, or a necessary recipe was excluded).";
      }
      return {
        ok: false,
        error: `LP solver failed (${statusLabel}).${hint}`,
        modelStatus: mStatus,
        techLabel: techCtx.label,
      };
    }

    const sol = lpResult.solution.colValue;

    // Verify exact mass balance residual: |A * sol - b|
    const residuals = new Float64Array(numRows);
    for (let c = 0; c < numCols; c++) {
      const v = sol[c];
      if (v === 0) continue;
      for (let p = starts[c]; p < starts[c + 1]; p++) {
        residuals[indicesList[p]] += valuesList[p] * v;
      }
    }
    let maxErr = 0;
    for (let r = 0; r < numRows; r++) {
      const err = Math.abs(residuals[r] - rowLower[r]);
      if (err > maxErr) maxErr = err;
    }

    const tol = 1e-9;
    const activeNodes = [];
    for (let j = 0; j < nR; j++) {
      const rate = sol[j];
      if (rate <= tol) continue;
      activeNodes.push(
        buildActiveNodeRecord(db, techCtx, candidates[j], selectedMachines[j], machineEffects[j], rate)
      );
    }

    const reagentsOut = new Map();
    for (let i = 0; i < nImp; i++) {
      const v = sol[nR + i];
      if (v > tol) reagentsOut.set(reagentKeys[i], v);
    }

    const targetRate = sol[nR + nImp + 0];
    if (!(targetRate > tol)) {
      return {
        ok: false,
        error: `No feasible production route yields ${db.items.get(targetKey).l} from ${db.items.get(inputKey).l} under ${techCtx.label}. Try marking a missing co-ingredient as External Import or clearing recipe exclusions.`,
        techLabel: techCtx.label,
      };
    }
    const extractedOut = new Map();
    const byproductsOut = new Map();
    for (let e = 1; e < nExp; e++) {
      const v = sol[nR + nImp + e];
      if (v > tol) {
        const ek = exportKeys[e];
        if (extractedSet.has(ek)) extractedOut.set(ek, v);
        else byproductsOut.set(ek, v);
      }
    }

    // Build proportional flow edges
    const edges = [];
    const inputId = `in:${inputKey}`;
    const targetId = `out:${targetKey}`;

    for (const k of allItems) {
      const sources = [];
      if (k === inputKey) sources.push([inputId, inputRate]);
      if (reagentsOut.has(k)) sources.push([`reagent:${k}`, reagentsOut.get(k)]);
      for (const rn of activeNodes) {
        let outAmt = 0;
        for (const p of rn.recipe.out) {
          if (itemKey(p[0], p[1]) === k) {
            outAmt += effectiveProductAmount(p, rn.effects.effectiveProductivity);
          }
        }
        if (outAmt > tol) {
          sources.push([`recipe:${rn.recipe.n}`, outAmt * rn.craftsPerSec]);
        }
      }

      const sinks = [];
      for (const rn of activeNodes) {
        let inAmt = 0;
        for (const ing of rn.recipe.in) {
          if (itemKey(ing[0], ing[1]) === k) inAmt += ing[2];
        }
        if (inAmt > tol) {
          sinks.push([`recipe:${rn.recipe.n}`, inAmt * rn.craftsPerSec]);
        }
      }
      if (k === targetKey && targetRate > tol) sinks.push([targetId, targetRate]);
      if (extractedOut.has(k)) sinks.push([`extract:${k}`, extractedOut.get(k)]);
      if (byproductsOut.has(k)) sinks.push([`byproduct:${k}`, byproductsOut.get(k)]);

      const totalSup = sources.reduce((a, x) => a + x[1], 0);
      const totalDem = sinks.reduce((a, x) => a + x[1], 0);
      if (totalSup <= tol || totalDem <= tol) continue;

      const itObj = resolveDisplayItem(db, k, virtualSteamMeta);
      for (const [srcId, sRate] of sources) {
        for (const [dstId, dRate] of sinks) {
          if (srcId === dstId) continue;
          const flow = sRate * (dRate / totalDem);
          if (flow > tol) {
            edges.push({
              src: srcId,
              dst: dstId,
              item_key: itObj.realKey,
              item_kind: itObj.k,
              item_name: itObj.n,
              item_localized: itObj.l,
              icon_path: itObj.i,
              rate_per_sec: flow,
              role: "primary",
            });
          }
        }
      }
    }

    assignLayersAndRoles(activeNodes, edges, inputId, targetId);
    activeNodes.sort((a, b) => a.stageDepth - b.stageDepth || b.machineCount - a.machineCount || a.recipe.n.localeCompare(b.recipe.n));

    // For "all" tech mode, compute minimal added techs needed specifically for active newly-unlocked recipes
    let addedTechList = techCtx.addedTechs;
    let addedPacksMap = techCtx.addedSciencePacks;
    if (techCtx.kind === "all") {
      const neededForActive = [];
      for (const rn of activeNodes) {
        if (rn.isNewlyUnlocked && rn.recipe.ut.length) {
          // Pick the first unlocking tech for that recipe
          neededForActive.push(rn.recipe.ut[0]);
        }
      }
      addedTechList = collectTechPrereqClosure(db, neededForActive, db.saveResearched);
      addedPacksMap = {};
      for (const tn of addedTechList) {
        const t = db.technologies.get(tn);
        if (t && t.uc) {
          for (const [pk, amt] of t.ing || []) {
            addedPacksMap[pk] = (addedPacksMap[pk] || 0) + t.uc * amt;
          }
        }
      }
    }

    // Build serialized solution structure for main thread & renderer
    const nodes = [];
    const inObj = db.items.get(inputKey);
    const outObj = db.items.get(targetKey);

    nodes.push({
      id: inputId,
      kind: "input",
      title: inObj.l,
      subtitle: "Primary Input",
      item_key: inputKey,
      item_name: inObj.n,
      item_kind: inObj.k,
      icon_path: inObj.i,
      rate_per_sec: inputRate,
      layer: 0,
    });

    const sortedReagents = [...reagentsOut.entries()].sort((a, b) => b[1] - a[1]);
    for (const [k, rate] of sortedReagents) {
      const it = db.items.get(k);
      const canCraftLocally = discoverLocalReagentRecipes(enabledPool, k, candidatesMap, inputKey, targetKey).length > 0;
      nodes.push({
        id: `reagent:${k}`,
        kind: "reagent",
        title: it.l,
        subtitle: "External Reagent",
        item_key: k,
        item_name: it.n,
        item_kind: it.k,
        icon_path: it.i,
        rate_per_sec: rate,
        can_craft_locally: canCraftLocally,
        layer: 0,
      });
    }

    let maxLayer = 1;
    for (const rn of activeNodes) {
      const nodeObj = serializeActiveRecipeNode(db, techCtx, rn, virtualSteamMeta);
      if (nodeObj.layer > maxLayer) maxLayer = nodeObj.layer;
      nodes.push(nodeObj);
    }

    const outLayer = maxLayer + 1;
    nodes.push({
      id: targetId,
      kind: "output",
      title: outObj.l,
      subtitle: "Target Output",
      item_key: targetKey,
      item_name: outObj.n,
      item_kind: outObj.k,
      icon_path: outObj.i,
      rate_per_sec: targetRate,
      layer: outLayer,
    });

    const extractedOutputsSummary = buildExtractedOutputsSummary(db, extractedSet, extractedOut, allItemsSet, tol);
    for (const ex of extractedOutputsSummary) {
      if (!ex.active) continue;
      nodes.push({
        id: `extract:${ex.key}`,
        kind: "extracted",
        title: ex.localized,
        subtitle: "Extracted Export",
        item_key: ex.key,
        item_name: ex.name,
        item_kind: ex.kind,
        icon_path: ex.icon_path,
        rate_per_sec: ex.rate_per_sec,
        fuel_mj: ex.fuel_mj,
        fuel_mw: ex.fuel_mw,
        layer: outLayer,
      });
    }

    const { recyclableByproducts, useHintsByItem, promotableByproducts } = probeActiveByproductActions({
      db,
      enabledPool,
      baseCandidatesMap,
      activeNodes,
      edges,
      reagentsOut,
      byproductsOut,
      userUseItems,
      virtualSteamMeta,
      extractedSet,
      inputKey,
      targetKey,
      blockedNames,
      tol,
    });

    const sortedByproducts = [...byproductsOut.entries()].sort((a, b) => b[1] - a[1]);
    const summaries = buildBuildingAndDisposalSummaries({
      db,
      techCtx,
      activeNodes,
      sortedByproducts,
      byproductsOut,
      edges,
      userUseItems,
      recyclableByproducts,
      useHintsByItem,
      promotableByproducts,
      machineOverrides,
      preferElectric,
      tol,
    });

    for (const b of summaries.exportedSummary) {
      nodes.push({
        id: `byproduct:${b.key}`,
        kind: "byproduct",
        title: b.localized,
        subtitle: "Exported Byproduct",
        item_key: b.key,
        item_name: b.name,
        item_kind: b.kind,
        icon_path: b.icon_path,
        rate_per_sec: b.rate_per_sec,
        can_void: b.can_void,
        can_burn: b.can_burn,
        can_use: b.can_use,
        can_promote: b.can_promote,
        mode: b.mode,
        void_hint: b.void_hint,
        burn_hint: b.burn_hint,
        use_hint: b.use_hint,
        layer: outLayer,
      });
    }

    const totalElecMw = summaries.totalElecW / 1e6;
    const totalElecGenMw = summaries.totalElecGenW / 1e6;

    return {
      ok: true,
      mode: "input",
      label: techCtx.label,
      input: {
        key: inputKey,
        kind: inObj.k,
        name: inObj.n,
        localized: inObj.l,
        rate_per_sec: inputRate,
        icon_path: inObj.i,
      },
      target: {
        key: targetKey,
        kind: outObj.k,
        name: outObj.n,
        localized: outObj.l,
        rate_per_sec: targetRate,
        icon_path: outObj.i,
      },
      metrics: {
        yield_per_input: inputRate > 0 ? targetRate / inputRate : 0,
        input_per_target: targetRate > 0 ? inputRate / targetRate : Infinity,
        total_buildings_exact: summaries.totalExact,
        total_buildings_ceil: summaries.totalCeil,
        total_electric_mw: totalElecMw,
        total_electric_gen_mw: totalElecGenMw,
        net_electric_mw: totalElecMw - totalElecGenMw,
        total_burner_fuel_mw: summaries.totalFuelW / 1e6,
        max_balance_error: maxErr,
      },
      added_techs: addedTechList.map((tn) => ({
        name: tn,
        localized: db.technologies.has(tn) ? db.technologies.get(tn).l : tn,
      })),
      added_science_packs: Object.entries(addedPacksMap)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([pk, amt]) => {
          const it = db.items.get(`item:${pk}`);
          return {
            name: pk,
            localized: it ? it.l : pk,
            amount: amt,
            icon_path: it ? it.i : null,
          };
        }),
      reagents: sortedReagents.map(([k, rate]) => {
        const it = db.items.get(k);
        return {
          key: k,
          kind: it.k,
          name: it.n,
          localized: it.l,
          rate_per_sec: rate,
          icon_path: it.i,
          can_craft_locally: discoverLocalReagentRecipes(enabledPool, k, candidatesMap, inputKey, targetKey).length > 0,
        };
      }),
      extracted_outputs: extractedOutputsSummary,
      exported_byproducts: summaries.exportedSummary,
      burned_byproducts: summaries.burnedSummary,
      voided_byproducts: summaries.voidedSummary,
      recycled_byproducts: summaries.recycledSummary,
      recyclable_byproducts: [...recyclableByproducts],
      unlocked_modules: [...techCtx.unlockedModules],
      unlocked_beacons: [...techCtx.unlockedBeacons],
      building_summary: summaries.buildingSummary,
      nodes,
      edges,
      auto_promoted_bridges: [...autoPromoted],
    };
  }

  root.SolverCore = {
    indexGameData,
    createTechContext,
    computeReachableTargets,
    computeCraftableTargets,
    discoverMilestones,
    discoverTargetMilestones,
    solveChain,
    solveTargetChain,
    SCIENCE_PACK_ORDER,
    SCIENCE_PACK_SHORT,
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
