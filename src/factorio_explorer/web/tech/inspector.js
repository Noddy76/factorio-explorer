/**
 * Right-hand Inspector panel for selected technology details, live progress,
 * full prerequisite research-chain rollup, triggers, unlocked recipes (with
 * Flow Builder deep-links), bonuses, and direct prerequisites/dependents.
 *
 * Optimizations:
 * - Uses shared `createIconImg()` so `loading="lazy"` is set before `.src`.
 * - Passes precomputed `chain` into `buildFlowBuilderHref()` (eliminating O(N) redundant chain builds).
 * - Lazily populates collapsed `<details>` lists on first open (`toggle` event) so clicking
 *   recipe-heavy technologies like `fluid-handling` builds ~40 DOM nodes instead of ~4,500.
 */

import { createIconImg } from "../shared/dom.js";
import { buildMapUrl, buildPediaUrl } from "../shared/shell.js";
import { STATUS_META } from "./graph.js";

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  let deferredSrc = null;
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (tag === "img" && k === "src") deferredSrc = String(v);
    else node.setAttribute(k, String(v));
  }
  if (deferredSrc != null) node.setAttribute("src", deferredSrc);
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function fmtNum(n) {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString();
}

function fmtAmount(n) {
  if (n == null || !Number.isFinite(n)) return "";
  if (Math.abs(n - Math.round(n)) < 1e-3) return String(Math.round(n));
  return Number(n.toFixed(2)).toString();
}

function prettyName(slug) {
  return String(slug || "")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

/**
 * Format a Factorio technology effect into clear human-readable text.
 */
export function formatEffect(eff) {
  const t = eff.t;
  const g = eff.g ? prettyName(eff.g) : null;
  const m = eff.m;
  const pct = typeof m === "number" ? `${m >= 0 ? "+" : ""}${Math.round(m * 100)}%` : null;
  const signed = typeof m === "number" ? `${m >= 0 ? "+" : ""}${fmtAmount(m)}` : null;

  switch (t) {
    case "ammo-damage":
      return `${g || "Ammo"} damage: ${pct ?? signed}`;
    case "gun-speed":
      return `${g || "Weapon"} shooting speed: ${pct ?? signed}`;
    case "turret-attack":
      return `${g || "Turret"} damage: ${pct ?? signed}`;
    case "artillery-range":
      return `Artillery shell range: ${pct ?? signed}`;
    case "laboratory-speed":
      return `Laboratory research speed: ${pct ?? signed}`;
    case "laboratory-productivity":
      return `Laboratory productivity: ${pct ?? signed}`;
    case "mining-drill-productivity-bonus":
      return `Mining drill productivity: ${pct ?? signed}`;
    case "train-braking-force-bonus":
      return `Train braking force: ${pct ?? signed}`;
    case "worker-robot-speed":
      return `Worker robot speed: ${pct ?? signed}`;
    case "worker-robot-storage":
      return `Worker robot cargo size: ${signed}`;
    case "worker-robot-battery":
      return `Worker robot battery: ${pct ?? signed}`;
    case "bulk-inserter-capacity-bonus":
      return `Bulk inserter capacity: ${signed}`;
    case "inserter-stack-size-bonus":
      return `Inserter capacity: ${signed}`;
    case "belt-stack-size-bonus":
      return `Belt stack size: ${signed}`;
    case "maximum-following-robots-count":
      return `Follower robot count: ${signed}`;
    case "character-mining-speed":
      return `Character mining speed: ${pct ?? signed}`;
    case "character-inventory-slots-bonus":
      return `Character inventory slots: ${signed}`;
    case "character-logistic-trash-slots":
      return `Character trash slots: ${signed}`;
    case "character-logistic-requests":
      return "Unlock character logistic requests";
    case "unlock-circuit-network":
      return "Unlock circuit network";
    case "unlock-logistic-network":
      return "Unlock logistic network";
    case "vehicle-logistics":
      return "Unlock vehicle logistics";
    case "mining-with-fluid":
      return "Enable mining with fluid";
    case "cliff-deconstruction-enabled":
      return "Enable cliff deconstruction";
    case "create-ghost-on-entity-death":
      return "Create ghost on entity death";
    case "rail-planner-allow-elevated-rails":
      return "Enable elevated rails";
    default: {
      const label = prettyName(t);
      if (g && signed) return `${label} (${g}): ${signed}`;
      if (signed) return `${label}: ${signed}`;
      if (g) return `${label}: ${g}`;
      return label;
    }
  }
}

/**
 * Format a Factorio ResearchTrigger object into `{ text, icon }`.
 */
export function formatTrigger(tr, graph) {
  if (!tr || typeof tr !== "object") return { text: "Special research trigger", icon: null };
  const items = graph.items;
  const itemInfo = (kind, raw) => {
    const name = typeof raw === "string" ? raw : raw?.name;
    if (!name) return { label: "item", icon: null };
    const hit = items[`${kind}:${name}`] || items[`item:${name}`] || items[`fluid:${name}`] || items[`entity:${name}`];
    return { label: hit?.l || prettyName(name), icon: hit?.i || null };
  };

  switch (tr.type) {
    case "craft-item": {
      const info = itemInfo("item", tr.item);
      const cnt = tr.count != null ? `${fmtNum(tr.count)}× ` : "";
      return { text: `Craft ${cnt}${info.label}`, icon: info.icon };
    }
    case "craft-fluid": {
      const info = itemInfo("fluid", tr.fluid);
      const amt = tr.amount != null ? `${fmtNum(tr.amount)} ` : "";
      return { text: `Produce ${amt}${info.label}`, icon: info.icon };
    }
    case "send-item-to-orbit": {
      const info = itemInfo("item", tr.item);
      return { text: `Send ${info.label} to orbit`, icon: info.icon };
    }
    case "build-entity": {
      const info = itemInfo("entity", tr.entity);
      return { text: `Build ${info.label}`, icon: info.icon };
    }
    case "mine-entity": {
      const list = Array.isArray(tr.entities) ? tr.entities : tr.entity ? [tr.entity] : [];
      const first = list.length ? itemInfo("entity", list[0]) : { label: "entity", icon: null };
      const labels = list.map((e) => itemInfo("entity", e).label);
      return { text: `Mine ${labels.join(" or ") || first.label}`, icon: first.icon };
    }
    case "capture-spawner": {
      const info = tr.entity ? itemInfo("entity", tr.entity) : { label: "spawner", icon: null };
      return { text: `Capture ${info.label}`, icon: info.icon };
    }
    case "create-space-platform":
      return { text: "Create a space platform", icon: null };
    default:
      return { text: `Trigger: ${prettyName(tr.type || "special")}`, icon: null };
  }
}

function makeStatusBadge(st) {
  const meta = STATUS_META[st.status] || STATUS_META.locked;
  let text = `${meta.icon} ${meta.label}`;
  if (st.status === "active") {
    text = `${meta.icon} Researching (${Math.round(st.progress * 100)}%)`;
  } else if (st.status === "queued") {
    const slots = st.queuedPositions.map((p) => `#${p}`).join(", ");
    text = `${meta.icon} Queued ${slots}`;
  }
  return el("span", { className: `status-badge ${st.status}`, textContent: text });
}

function makeTechChip(name, graph, iconsBase, onSelect) {
  const t = graph.techs[name];
  const st = graph.stateByTech.get(name);
  if (!t || !st) return null;
  const meta = STATUS_META[st.status] || STATUS_META.locked;
  const title = st.isInfinite ? `${t.l} ${st.level}` : t.l;
  return el(
    "button",
    {
      type: "button",
      className: "tech-chip",
      dataset: { status: st.status },
      title: `${title} (${meta.label})`,
      onClick: () => onSelect(name),
    },
    t.i ? createIconImg({ src: `${iconsBase}${t.i}`, width: 16, height: 16, lazy: true }) : null,
    el("span", { className: "tech-chip-text", textContent: title }),
    el("span", { className: `node-tag ${st.status}`, textContent: st.status === "queued" ? `#${st.firstQueuePos}` : meta.short })
  );
}

function createLazyDetails({ summaryText, initiallyOpen, buildBody }) {
  const body = el("div", { className: "insp-details-body" });
  const details = el(
    "details",
    { className: "insp-details", open: initiallyOpen ? "" : null },
    el("summary", { textContent: summaryText }),
    body
  );
  let populated = false;
  const populate = () => {
    if (populated) return;
    populated = true;
    const content = buildBody();
    if (content) body.append(content);
  };
  if (initiallyOpen) {
    populate();
  } else {
    details.addEventListener("toggle", () => {
      if (details.open) populate();
    });
  }
  return details;
}

export function renderInspector(container, graph, techName, ctx) {
  container.textContent = "";
  const t = graph.techs[techName];
  const st = graph.stateByTech.get(techName);
  if (!t || !st) return;

  const iconsBase = graph.proto.icons_base || "";
  const {
    mode,
    chainTarget,
    includeResearched,
    routes,
    onClose,
    onSelectTech,
    onIsolateChain,
    onExitChainMode,
    onToggleIncludeResearched,
    onCenter,
    onCopyLink,
  } = ctx;

  const displayTitle = st.isInfinite ? `${t.l} ${st.level}` : t.l;
  const chain = graph.computeResearchChain(techName, { includeResearched });

  // 1. Header
  const header = el(
    "div",
    { className: "insp-header" },
    t.i ? createIconImg({ src: `${iconsBase}${t.i}`, width: 56, height: 56, className: "insp-icon", lazy: false }) : null,
    el(
      "div",
      { className: "insp-title-col" },
      el(
        "div",
        { className: "insp-title-row" },
        el("h2", { className: "insp-title", textContent: displayTitle }),
        el("button", { type: "button", className: "insp-close", "aria-label": "Close inspector", textContent: "×", onClick: onClose })
      ),
      el("span", { className: "insp-code", textContent: t.n }),
      el(
        "div",
        { className: "insp-badges" },
        makeStatusBadge(st),
        st.isInfinite ? el("span", { className: "status-badge locked", textContent: "Infinite" }) : null,
        t.tr ? el("span", { className: "status-badge available", textContent: "Trigger Tech" }) : null
      )
    )
  );
  container.append(header);

  if (t.d) {
    container.append(el("p", { className: "insp-desc", textContent: t.d }));
  }

  // Active or saved progress bar
  if (st.progress > 1e-4 && st.status !== "researched") {
    const pct = Math.min(100, Math.round(st.progress * 100));
    const remUnits = t.uc != null ? Math.ceil(t.uc * Math.max(0, 1 - st.progress)) : null;
    container.append(
      el(
        "div",
        { className: "insp-progress-card" },
        el(
          "div",
          { className: "insp-progress-head" },
          el("span", { textContent: st.status === "active" ? "Current research progress" : "Saved partial progress" }),
          el("span", { className: "mono", textContent: remUnits != null ? `${pct}% (${fmtNum(remUnits)} units left)` : `${pct}%` })
        ),
        el("progress", { className: "insp-progress-bar", value: pct, max: 100 })
      )
    );
  }

  // 2. Action Buttons
  const isIsolatedThis = mode === "chain" && chainTarget === techName;
  const actions = el(
    "div",
    { className: "insp-actions" },
    isIsolatedThis
      ? el("button", {
          type: "button",
          className: "ctrl-btn",
          textContent: "← Show Full Tree",
          onClick: onExitChainMode,
        })
      : el("button", {
          type: "button",
          className: "ctrl-btn accent-btn",
          textContent: "Isolate Research Chain",
          onClick: () => onIsolateChain(techName),
        }),
    el("button", {
      type: "button",
      className: "ctrl-btn",
      textContent: "Center",
      onClick: () => onCenter(techName),
    }),
    el("button", {
      type: "button",
      className: "ctrl-btn",
      textContent: "Copy link",
      onClick: onCopyLink,
    })
  );
  container.append(actions);

  // 3. Research Cost / Trigger (for THIS technology)
  const costSec = el("section", { className: "insp-section" }, el("h3", { textContent: t.tr ? "Unlock Trigger" : "Research Cost" }));
  if (t.tr) {
    const trig = formatTrigger(t.tr, graph);
    costSec.append(
      el(
        "div",
        { className: "trigger-card" },
        el(
          "div",
          { className: "trigger-row" },
          trig.icon ? createIconImg({ src: `${iconsBase}${trig.icon}`, width: 24, height: 24, lazy: false }) : null,
          el("span", { textContent: trig.text })
        )
      )
    );
  } else {
    const unitCount = t.uc;
    const remUnits = unitCount != null && st.status !== "researched" && st.progress > 1e-4
      ? Math.ceil(unitCount * Math.max(0, 1 - st.progress))
      : unitCount;
    const packPills = (t.ing || []).map(([pname, amt]) => {
      const sp = graph.sciencePackMap.get(pname);
      const it = graph.items[`item:${pname}`];
      const packLabel = sp?.l || it?.l || pname;
      const packIcon = sp?.i || it?.i || null;
      const totalAmt = unitCount != null ? Math.round(unitCount * amt) : null;
      const pillText = totalAmt != null ? `${fmtNum(totalAmt)}` : `${fmtAmount(amt)}/unit`;
      return el(
        "span",
        { className: "pack-total-pill", title: `${packLabel} (${fmtAmount(amt)} per unit)` },
        packIcon ? createIconImg({ src: `${iconsBase}${packIcon}`, width: 20, height: 20, lazy: false }) : null,
        el("span", { textContent: pillText })
      );
    });
    const metaRow = el("div", { className: "cost-meta-row" });
    if (unitCount != null) {
      metaRow.append(el("span", {}, "Units: ", el("strong", { className: "mono", textContent: fmtNum(unitCount) })));
    }
    if (t.ut != null) {
      metaRow.append(el("span", {}, "Time / unit: ", el("strong", { className: "mono", textContent: `${fmtAmount(t.ut)}s` })));
    }
    if (t.ucf) {
      metaRow.append(el("span", { className: "muted mono", textContent: `Formula: ${t.ucf}` }));
    }
    const costCard = el("div", { className: "cost-card" }, metaRow);
    if (packPills.length) costCard.append(el("div", { className: "pack-totals-grid" }, packPills));
    if (remUnits != null && unitCount != null && remUnits < unitCount) {
      costCard.append(el("div", { className: "muted", textContent: `${fmtNum(remUnits)} units remaining after saved progress.` }));
    }
    costSec.append(costCard);
  }
  container.append(costSec);

  // 4. Research Chain to Unlock (core requirement)
  if (chain) {
    const chainSec = el("section", { className: "insp-section" }, el("h3", { textContent: "Research Chain to Unlock" }));

    if (chain.counts.remaining === 0) {
      chainSec.append(
        el(
          "div",
          { className: "chain-summary-card" },
          el("strong", { textContent: "✓ Already researched!" }),
          el("span", {
            className: "muted",
            textContent:
              chain.counts.totalInChain > 1
                ? `All ${chain.counts.totalInChain - 1} prerequisite technologies in this chain are complete.`
                : "Root technology with no prerequisites.",
          }),
          chain.counts.totalInChain > 1
            ? el("button", {
                type: "button",
                className: "ctrl-btn",
                textContent: isIsolatedThis ? "Viewing full prerequisite history" : "View full prerequisite history on graph",
                onClick: () => {
                  if (!includeResearched) onToggleIncludeResearched(true);
                  if (!isIsolatedThis) onIsolateChain(techName);
                },
              })
            : null
        )
      );
    } else {
      const activeQueuedCnt = chain.counts.active + chain.counts.queued;
      const statsGrid = el(
        "div",
        { className: "chain-stats-grid" },
        el(
          "div",
          { className: "chain-stat-box" },
          el("span", { className: "chain-stat-val", textContent: String(chain.counts.remaining) }),
          el("span", { className: "chain-stat-lbl", textContent: chain.counts.remaining === 1 ? "Tech remaining (just this)" : "Techs remaining (incl. target)" })
        ),
        el(
          "div",
          { className: "chain-stat-box" },
          el("span", { className: "chain-stat-val", textContent: `${chain.counts.available} ready · ${activeQueuedCnt} active/q` }),
          el("span", { className: "chain-stat-lbl", textContent: `${chain.counts.alreadyResearched} prerequisites already done` })
        )
      );

      const summaryCard = el("div", { className: "chain-summary-card" }, statsGrid);

      if (chain.packBreakdown.length > 0) {
        summaryCard.append(
          el("div", {
            className: "filter-label",
            textContent: chain.subtractedPartialProgress
              ? "Total remaining science packs (net of progress)"
              : "Total remaining science packs",
          }),
          el(
            "div",
            { className: "pack-totals-grid" },
            chain.packBreakdown.map((p) =>
              el(
                "span",
                {
                  className: `pack-total-pill${p.alreadyUnlocked ? "" : " is-ununlocked"}`,
                  title: p.alreadyUnlocked
                    ? `${p.label}: ${fmtNum(p.total)}`
                    : `${p.label}: ${fmtNum(p.total)} — science pack not yet unlocked`,
                },
                p.icon ? createIconImg({ src: `${iconsBase}${p.icon}`, width: 20, height: 20, lazy: false }) : null,
                el("span", { textContent: fmtNum(p.total) })
              )
            )
          )
        );
      }

      if (chain.ununlockedPacks.length > 0) {
        const names = chain.ununlockedPacks
          .map((p) => `${p.label}${p.unlockedInChain ? " (unlocked along chain)" : " (unlock separately)"}`)
          .join("; ");
        summaryCard.append(
          el("div", {
            className: "pack-warn-note",
            textContent: `Requires unresearched science pack tier: ${names}.`,
          })
        );
      }

      if (chain.requiredTriggers.length > 0) {
        summaryCard.append(el("div", { className: "filter-label", textContent: "Required triggers along chain" }));
        for (const rt of chain.requiredTriggers) {
          const trig = formatTrigger(rt.trigger, graph);
          const owner = graph.techs[rt.techName];
          summaryCard.append(
            el(
              "div",
              { className: "trigger-row" },
              trig.icon ? createIconImg({ src: `${iconsBase}${trig.icon}`, width: 20, height: 20, lazy: true }) : null,
              el("span", { textContent: `${owner?.l || rt.techName}: ${trig.text}` })
            )
          );
        }
      }

      chainSec.append(summaryCard);

      // Step-by-step ordered waves (lazily populated when initially collapsed)
      const buildWaveList = () => {
        const waveList = el("div", { className: "wave-list" });
        chain.remainingWaves.forEach((wave, idx) => {
          const isFinalWave = idx === chain.remainingWaves.length - 1 && wave.techs.length === 1 && wave.techs[0] === techName;
          const headingText = isFinalWave
            ? `Step ${idx + 1} — Target Technology`
            : idx === 0
              ? `Step 1 — Start Here (Ready / Active)`
              : `Step ${idx + 1} — Unlocks Next`;

          const ul = el("ol", { className: "chain-step-list" });
          for (const name of wave.techs) {
            const wt = graph.techs[name];
            const wst = graph.stateByTech.get(name);
            const meta = STATUS_META[wst.status] || STATUS_META.locked;
            const badgeText =
              wst.status === "active"
                ? `▶ ${Math.round(wst.progress * 100)}%`
                : wst.status === "queued"
                  ? `⏱ #${wst.firstQueuePos}`
                  : `${meta.short} ${meta.label}`;
            const stepTitle = wst.isInfinite ? `${wt.l} ${wst.level}` : wt.l;
            const costHint = wt.tr ? "Trigger" : wt.uc != null ? `${fmtNum(wt.uc)}×` : "";

            ul.append(
              el(
                "li",
                {},
                el(
                  "button",
                  {
                    type: "button",
                    className: `chain-step-btn${name === techName ? " is-target" : ""}`,
                    onClick: () => onSelectTech(name),
                  },
                  wt.i ? createIconImg({ src: `${iconsBase}${wt.i}`, width: 22, height: 22, lazy: true }) : null,
                  el("span", { className: "chain-step-name", textContent: stepTitle }),
                  costHint ? el("span", { className: "chain-step-cost", textContent: costHint }) : null,
                  el("span", { className: `status-badge ${wst.status}`, textContent: badgeText })
                )
              )
            );
          }
          waveList.append(
            el(
              "div",
              { className: "wave-group" },
              el("div", { className: "wave-heading" }, el("span", { textContent: headingText }), el("span", { className: "mono", textContent: `${wave.techs.length}` })),
              ul
            )
          );
        });
        return waveList;
      };

      chainSec.append(
        createLazyDetails({
          summaryText: `Ordered research steps (${chain.counts.remaining} technologies across ${chain.remainingWaves.length} waves)`,
          initiallyOpen: chain.counts.remaining <= 16,
          buildBody: buildWaveList,
        })
      );
    }

    container.append(chainSec);
  }

  // 5. Unlocks: Recipes & Bonuses
  const unlockedRecipes = t.un || [];
  const effects = t.eff || [];
  if (unlockedRecipes.length > 0 || effects.length > 0) {
    const unlocksSec = el("section", { className: "insp-section" }, el("h3", { textContent: "Unlocks" }));

    if (unlockedRecipes.length > 0) {
      const buildRecipeList = () => {
        if (!graph.hasDetails) {
          return el("p", { className: "muted", textContent: "Loading recipe details…" });
        }
        const rList = el("ul", { className: "recipe-list" });
        const recipesBaseUrl = routes ? routes.recipes : "/recipes/";
        for (const rname of unlockedRecipes) {
          const rec = graph.recipes[rname];
          if (!rec) continue;
          const inSummary = (rec.in || [])
            .slice(0, 3)
            .map(([k, n, a]) => `${fmtAmount(a)} ${graph.items[`${k}:${n}`]?.l || n}`)
            .join(", ");
          const outSummary = (rec.out || [])
            .slice(0, 2)
            .map(([k, n, a]) => `${fmtAmount(a)} ${graph.items[`${k}:${n}`]?.l || n}`)
            .join(", ");
          const ioText = inSummary && outSummary ? `${inSummary} → ${outSummary}` : outSummary || inSummary;
          const flowHref = graph.buildFlowBuilderHref(recipesBaseUrl, rname, techName, chain);
          const mapHref = buildMapUrl(routes, { recipe: rname });
          const pediaHref = buildPediaUrl(routes, { type: "recipe", name: rname });

          rList.append(
            el(
              "li",
              { className: "recipe-row" },
              rec.i ? createIconImg({ src: `${iconsBase}${rec.i}`, width: 24, height: 24, lazy: true }) : null,
              el(
                "div",
                { className: "recipe-info" },
                el("span", { className: "recipe-name", textContent: rec.l, title: rec.l }),
                ioText ? el("span", { className: "recipe-io", textContent: ioText, title: ioText }) : null
              ),
              el(
                "div",
                { className: "recipe-links" },
                el("a", {
                  className: "recipe-flow-link",
                  href: pediaHref,
                  "aria-label": `Inspect ${rec.l} in Factoriopedia`,
                  textContent: "Pedia →",
                }),
                flowHref
                  ? el("a", {
                      className: "recipe-flow-link",
                      href: flowHref,
                      "aria-label": `Explore ${rec.l} in Flow Builder`,
                      textContent: "Flow →",
                    })
                  : null,
                el("a", {
                  className: "recipe-flow-link",
                  href: mapHref,
                  "aria-label": `Find ${rec.l} machines on Factory Map`,
                  textContent: "Map →",
                })
              )
            )
          );
        }
        return rList;
      };

      unlocksSec.append(
        createLazyDetails({
          summaryText: `Recipes (${unlockedRecipes.length})`,
          initiallyOpen: unlockedRecipes.length <= 8,
          buildBody: buildRecipeList,
        })
      );
    }

    if (effects.length > 0) {
      const eList = el(
        "ul",
        { className: "effect-list" },
        effects.map((eff) => el("li", { className: "effect-row", textContent: formatEffect(eff) }))
      );
      unlocksSec.append(
        el(
          "details",
          { className: "insp-details", open: "" },
          el("summary", { textContent: `Bonuses & Effects (${effects.length})` }),
          el("div", { className: "insp-details-body" }, eList)
        )
      );
    }

    container.append(unlocksSec);
  }

  // 6. Direct Prerequisites
  if ((t.pre || []).length > 0) {
    const preSec = el(
      "section",
      { className: "insp-section" },
      el("h3", { textContent: `Direct Prerequisites (${t.pre.length})` }),
      el("div", { className: "tech-chip-list" }, t.pre.map((p) => makeTechChip(p, graph, iconsBase, onSelectTech)))
    );
    container.append(preSec);
  }

  // 7. Direct Dependents (Unlocks Technologies)
  if ((t.dep || []).length > 0) {
    const depSec = el(
      "section",
      { className: "insp-section" },
      el("h3", { textContent: `Leads To (${t.dep.length})` }),
      el("div", { className: "tech-chip-list" }, t.dep.map((d) => makeTechChip(d, graph, iconsBase, onSelectTech)))
    );
    container.append(depSec);
  }
}
