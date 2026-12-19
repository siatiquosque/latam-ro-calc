/** Transport-free build operations. Browser UI and MCP call these same implementations. */

import { z } from 'zod';
import { zeroDamageReason } from '../engine/zero-damage';
import { ItemOptionMap } from 'src/app/constants/item-options-table';
import { ExtraOptionTable } from 'src/app/constants/extra-option-table';
import { randomOptionCatalogFor, randomPoolTier } from 'src/app/core/random-option-catalog';
import { enchantPoolsFor } from 'src/app/core/equipment-slot-derivation';
import { ItemTypeEnum } from 'src/app/constants/item-type.enum';
import { SKILL_ID_BY_NAME } from 'src/app/skills';
import { EQUIPMENT_SLOTS } from 'src/app/app-config/equipment-slots';
import { canUsedByClass, round } from 'src/app/utils';
import { canGradeItem } from 'src/app/utils/can-grade';
import { Dataset } from '../data/dataset';
import { ItemRow } from '../data/item-index';
import { SlotTag } from '../data/slot-classifier';
import { BuildInput, ITEM_ID_KEYS, MAIN_ITEM_SLOTS, relatedItemKeys, resolveBuild, ResolvedBuild } from '../engine/build-input';
import { rotationCallBound, DEFAULT_METRICS, Metric, Metrics, objectiveFor, Profile } from '../engine/metrics';
import { buildShareUrl, Shortener, toPreset } from '../engine/share';
import { slotCompareState } from '../engine/compare-link';
import { engineCallCount, evaluate, evaluationCache } from '../engine/evaluate';
import { JobBudget, minimumEngineCalls } from '../engine/job-budget';
// Preserve imports used by older callers while evaluation is owned by the engine layer.
export { evaluate, evaluationCache } from '../engine/evaluate';
import { applyPatch, BuildPatch, decodeOnce } from '../engine/variants';
import { MVP_CARD_IDS } from 'src/app/constants/mvp-cards';
import { adaptSpecs, goalSpecSchema, constraintSpecSchema, ConstraintSpec, GoalSpec, goalRequirements, judgedMetrics, Requirement, requireSchema, slotOfField } from '../engine/goal-spec';
import { compareStanding, constraintViolations, FeasibilityReport, goalStanding, improvesStanding, judgeFeasibility, RankedStanding, TargetReading } from '../engine/feasibility';
import { introducesHeadConflict, validateBuild } from '../engine/validate';
import { APP_VERSION } from 'src/app/core/app-version';
import { complementChoices, damageContext, keptSockets, REACHABLE_REFINE, relevantKeys, searchComplements, socketOptions, swapPatch, searchRefineFor } from '../engine/complements';
import { enchantCombinationError, refineLimitFor } from 'src/app/core/equipment-rules';
import { partnerIndex } from '../engine/item-partners';
import { candidateRecorder, FieldAudit } from '../engine/candidate-audit';
import { pacing } from '../engine/pacing';
import { procData, procEstimate, prepareProcPolicy, ProcMode } from '../engine/proc';
import { CHECK_DUMMIES, isUndefended } from '../engine/dummies';
import { AspdPotionList, AspdPotionStackable } from 'src/app/constants/aspd-potion-list';
import { targetSchema } from './calculate';
import { createBuildContext } from './context';
import { SEARCH_SLOTS } from '../engine/search-slots';
import { AnalysisRuntime } from '../runtime';
import { compact } from './compact';
import { equipmentLocks } from '../engine/equipment-locks';

type TargetArg = z.infer<typeof targetSchema>;

export { requireSchema };


function unconfirmed(rb: ResolvedBuild, changes: BuildPatch, dataset: Dataset) {
  const rolled = changes.options ?? {};
  const rows = [...ItemOptionMap].flatMap(([slot, indexes]) => {
    const id = Number((rb.model as unknown as Record<string, unknown>)[slot]);
    const options = indexes.filter(index => rolled[String(index)]).map(index => rolled[String(index)]);
    return id > 0 && options.length && randomPoolTier(id) === 'rathena' ? [{ slot, item: itemLabel(dataset, id), options }] : [];
  });
  return rows.length ? { unconfirmedRolls: { note: 'Pool do rAthena (kRO), aceito como referência do LATAM (sem confirmação regional); avise se alguma rolagem não existir no jogo.', rows } } : {};
}

export const itemLabel = (dataset: Dataset, id: number, grade?: string): string =>
  `${dataset.itemIndex.get(id)?.name ?? '?'} (${id})${grade ? ` ${grade}` : ''}`;

export const deltaPct = (value: number | undefined, base: number | undefined): number | null =>
  value === undefined || !base ? null : round(((value - base) / base) * 100, 2);

export const meets = (metrics: Metrics, rules: z.infer<typeof requireSchema>[]): boolean =>
  rules.every(({ metric, min, max }) => {
    const value = metrics[metric];

    return value !== undefined && (min === undefined || value >= min) && (max === undefined || value <= max);
  });

export const roundMetrics = (metrics: Metrics, keep: readonly Metric[]): Metrics =>
  Object.fromEntries(keep.filter((k) => metrics[k] !== undefined).map((k) => [k, round(metrics[k]!, 2)])) as Metrics;

const aegisIndexes = new WeakMap<Dataset, Map<string, number>>();

function aegisIndex(dataset: Dataset): Map<string, number> {
  let index = aegisIndexes.get(dataset);
  if (!index) {
    index = new Map();
    for (const [id, item] of Object.entries(dataset.items)) if (item?.aegisName) index.set(item.aegisName, Number(id));
    aegisIndexes.set(dataset, index);
  }

  return index;
}

const GRADES = ['', 'D', 'C', 'B', 'A'] as const;

interface Removal {
  kind: 'gear' | 'active' | 'passive' | 'buff' | 'consumable';
  name: string;
  detail?: string;
  patch: BuildPatch;
}

function removals(rb: ResolvedBuild, dataset: Dataset): Removal[] {
  const model: any = rb.model;
  const list: Removal[] = [];

  for (const key of ITEM_ID_KEYS) {
    const id = model[key];
    if (typeof id !== 'number' || id <= 0 || !rb.items[id]) continue;
    list.push({ kind: 'gear', name: rb.items[id].name ?? String(id), detail: key, patch: { gear: { [key]: null } } });
  }
  for (const [kind, map, field] of [
    ['active', model.activeSkillMap, 'active'],
    ['passive', model.passiveSkillMap, 'passive'],
    ['buff', model.skillBuffMap, 'buffs'],
  ] as const) {
    for (const [name, level] of Object.entries((map ?? {}) as Record<string, number>)) {
      if (typeof level === 'number' && level > 0) list.push({ kind, name, detail: `Nv ${level}`, patch: { skills: { [field]: { [name]: 0 } } } });
    }
  }
  for (const id of (model.consumables ?? []) as number[]) {
    list.push({ kind: 'consumable', name: dataset.itemIndex.get(id)?.name ?? String(id), patch: { consumables: (model.consumables as number[]).filter((c) => c !== id) } });
  }

  return list;
}

function contributions(
  base: BuildInput,
  rb: ResolvedBuild,
  baseValue: number | undefined,
  metric: Metric,
  monster: any,
  effects: string[],
  dataset: Dataset,
  max: number,
  config: AnalysisRuntime,
) {
  if (!baseValue) return { error: `A build não produz ${metric} para comparar: ${zeroDamageReason(rb.model)}` };

  const all = removals(rb, dataset);
  const limit = Math.min(max, config.limits.maxContributions);
  const rows = all.slice(0, config.limits.maxContributions).map((removal) => {
    const { metrics } = evaluate(base, removal.patch, dataset, monster, effects, [metric]);

    return compact({
      kind: removal.kind,
      name: removal.name,
      detail: removal.detail,
      // Negative: the build loses this much without it. Positive: it is hurting the number.
      withoutPct: deltaPct(metrics[metric] ?? 0, baseValue),
    });
  });
  rows.sort((a, b) => Math.abs((b.withoutPct as number) ?? 0) - Math.abs((a.withoutPct as number) ?? 0));

  return {
    note: 'Retirar uma peça também desfaz os conjuntos e combos dela; o valor é o efeito da peça inteira.',
    rows: rows.slice(0, limit),
    ...(all.length > rows.length ? { truncated: `${all.length - rows.length} itens ficaram de fora do limite de ${config.limits.maxContributions}` } : {}),
  };
}

function emptySocketsOf(dataset: Dataset, before: ResolvedBuild, after: ResolvedBuild): string[] | undefined {
  const model = after.model as Record<string, any>;
  const rows = MAIN_ITEM_SLOTS.flatMap((slot) => {
    const id = model[slot];
    if (typeof id !== 'number' || id <= 0 || id === (before.model as Record<string, any>)[slot]) return [];
    const item = dataset.items[id];
    const keys = relatedItemKeys(slot);
    const cardsFree = Math.max(0, (item?.slots ?? 0) - keys.filter((key) => /Card\d?$/.test(key) && model[key] > 0).length);
    const pools = (enchantPoolsFor(item) as (string[] | null | undefined)[] | undefined) ?? [];
    const enchantsFree = Math.max(0, pools.filter((pool) => pool?.length).length - keys.filter((key) => /Enchant\d$/.test(key) && model[key] > 0).length);

    return cardsFree || enchantsFree ? [`${slot} (${dataset.itemIndex.get(id)?.name}): ${cardsFree} slot(s) de carta e ${enchantsFree} encantamento(s) vazios`] : [];
  });

  return rows.length ? rows : undefined;
}

const enchantFamilies = new WeakMap<Dataset, Map<string, { id: number; level: number }[]>>();

function enchantLevels(dataset: Dataset, id: number): { id: number; level: number }[] {
  let families = enchantFamilies.get(dataset);
  const stemOf = (name: string): { stem: string; level: number } | undefined => {
    const match = /^(.*\D)\s*(?:Lv\.?\s*)?(\d+)\)?$/.exec(name.trim());
    return match ? { stem: match[1].replace(/\s*Lv\.?$/i, '').trim(), level: Number(match[2]) } : undefined;
  };
  if (!families) {
    families = new Map();
    for (const [key, item] of Object.entries(dataset.items)) {
      if (!dataset.itemIndex.get(Number(key))?.slotTags?.includes('enchant' as SlotTag)) continue;
      const parsed = stemOf(String(item?.name ?? ''));
      if (parsed) families.set(parsed.stem, [...(families.get(parsed.stem) ?? []), { id: Number(key), level: parsed.level }]);
    }
    enchantFamilies.set(dataset, families);
  }
  const own = stemOf(String(dataset.items[id]?.name ?? ''));
  return own ? (families.get(own.stem) ?? []).filter((entry) => entry.id !== id).sort((a, b) => a.level - b.level) : [];
}

function upgradeGains(base: BuildInput, rb: ResolvedBuild, baseValue: number | undefined, metric: Metric, monster: any, effects: string[], dataset: Dataset, keys: string[]) {
  if (!baseValue) return { error: `A build não produz ${metric} para comparar: ${zeroDamageReason(rb.model)}` };
  const model: any = rb.model;
  const gain = (patch: BuildPatch) => {
    try { return deltaPct(evaluate(base, patch, dataset, monster, effects, [metric]).metrics[metric], baseValue); } catch { return null; }
  };
  const rows: { slot: string; name?: string; action: string; gainPct: number }[] = [];
  const add = (slot: string, action: string, patch: BuildPatch) => {
    const value = gain(patch);
    if (value !== null) rows.push({ slot, name: dataset.itemIndex.get(model[slot])?.name, action, gainPct: value });
  };
  for (const slot of MAIN_ITEM_SLOTS) {
    const id = model[slot];
    if (typeof id !== 'number' || id <= 0) continue;
    const refine: number = model[`${slot}Refine`] ?? 0;
    const refineCap = refineLimitFor(slot, dataset.items[id]);
    if (`${slot}Refine` in model && refine < refineCap) {
      add(slot, `refino +${refine + 1}${refine >= REACHABLE_REFINE ? ' (endgame alto)' : ''}`, { gear: { [`${slot}Refine`]: refine + 1 } });
      if (refine < Math.min(REACHABLE_REFINE, refineCap) - 1) add(slot, `refino +${Math.min(REACHABLE_REFINE, refineCap)}`, { gear: { [`${slot}Refine`]: Math.min(REACHABLE_REFINE, refineCap) } });
    }
    if (canGradeItem(dataset.items[id])) {
      const at = GRADES.indexOf(model[`${slot}Grade`] ?? '');
      if (at < GRADES.length - 1) add(slot, `grau ${GRADES[at + 1]}`, { gear: { [`${slot}Grade`]: GRADES[at + 1] } });
      if (at < GRADES.length - 2) add(slot, 'grau A', { gear: { [`${slot}Grade`]: 'A' } });
    }
    for (const key of relatedItemKeys(slot).filter((field) => /Enchant\d$/.test(field))) {
      const carried = model[key];
      if (typeof carried !== 'number' || carried <= 0) continue;
      const own = enchantLevels(dataset, carried);
      const current = Number(/(\d+)\)?$/.exec(String(dataset.items[carried]?.name ?? ''))?.[1] ?? 0);
      const higher = own.filter((entry) => entry.level > current);
      if (higher[0]) add(slot, `encantamento ${dataset.items[carried]?.name} → nível ${higher[0].level}`, { gear: { [key]: higher[0].id } });
      const top = higher[higher.length - 1];
      if (top && top !== higher[0]) add(slot, `encantamento ${dataset.items[carried]?.name} → nível máximo ${top.level}`, { gear: { [key]: top.id } });
    }
    // An empty enchant socket: the best of the few legal enchants the piece accepts, scored by the build's own formula.
    for (const choices of complementChoices(dataset, slot, id, keys, new Set())) {
      const key = Object.keys(choices[0]?.gear ?? {})[0] ?? '';
      if (!/Enchant\d$/.test(key) || model[key] > 0) continue;
      const best = choices.flatMap((choice) => {
        const id = (choice.gear as Record<string, unknown> | undefined)?.[key];
        const value = typeof id === 'number' ? gain(choice) : null;
        return typeof id === 'number' && value !== null ? [{ id, value }] : [];
      }).sort((a, b) => b.value - a.value)[0];
      if (best && best.value > 0) rows.push({ slot, name: dataset.itemIndex.get(id)?.name, action: `encantar (${key}): ${dataset.items[best.id]?.name}`, gainPct: best.value });
    }
  }
  rows.sort((a, b) => b.gainPct - a.gainPct);
  return { note: 'Cada linha é uma mudança isolada sobre a build atual, na métrica pedida; não conta custo, chance de falha nem materiais. Combinações podem render mais (teste em `evaluate_variants`).', ranked: rows.slice(0, 25) };
}

function refineGains(base: BuildInput, rb: ResolvedBuild, baseValue: number | undefined, metric: Metric, monster: any, effects: string[], dataset: Dataset) {
  if (!baseValue) return { error: `A build não produz ${metric} para comparar: ${zeroDamageReason(rb.model)}` };
  const model: any = rb.model;
  const rows = MAIN_ITEM_SLOTS.filter((slot) => model[slot] > 0 && `${slot}Refine` in model && (model[`${slot}Refine`] ?? 0) < refineLimitFor(slot, dataset.items[model[slot]])).flatMap((slot) => {
    const refine: number = model[`${slot}Refine`] ?? 0;
    const gain = (levels: number) => deltaPct(evaluate(base, { gear: { [`${slot}Refine`]: Math.min(refineLimitFor(slot, dataset.items[model[slot]]), refine + levels) } }, dataset, monster, effects, [metric]).metrics[metric], baseValue);
    try {
      return [{ slot, name: dataset.itemIndex.get(model[slot])?.name, refine, plus1Pct: gain(1), ...(refine < 19 ? { plus2Pct: gain(2) } : {}) }];
    } catch { return []; }
  }).sort((a, b) => (b.plus1Pct ?? 0) - (a.plus1Pct ?? 0));

  return { note: 'Ganho de cada peça sozinha, sobre a build atual; não considera chance de falha nem custo.', rows };
}

async function notModelled(
  rb: ResolvedBuild,
  calc: any,
  baseMax: number | undefined,
  base: BuildInput,
  dataset: Dataset,
  monster: any,
  effects: string[],
  ) {
  const model: any = rb.model;
  const warnings: Record<string, unknown>[] = [];

  for (const key of ITEM_ID_KEYS) {
    const id = model[key];
    const item = typeof id === 'number' ? rb.items[id] : undefined;
    // Costume pieces are visual: an empty script there is the norm, not a gap.
    if (!item || /^costume(Upper|Middle|Lower|Garment)$/.test(key) || key === 'pet' || key === 'ammo') continue;
    if ((!item.script || Object.keys(item.script).length === 0) && !randomOptionCatalogFor(id)) {
      warnings.push({ type: 'emptyScript', slot: key, id, name: item.name, note: 'Sem bônus no calculador: se a peça tem efeito no jogo, ele não entra no número.' });
    }
  }

  const available = ((calc.chanceList ?? []) as any[]).filter((chance) => !effects.includes(chance?.name)).slice(0, 10);
  for (const chance of available) {
    const { metrics } = evaluate(base, undefined, dataset, monster, [...effects, chance.name], ['max']);
    warnings.push(compact({
      type: 'proc',
      name: chance.name,
      label: chance.label,
      gainMaxPct: deltaPct(metrics['max'], baseMax),
      note: 'Efeito de proc fora da conta. Passe o nome em `effects` para contá-lo.',
      average: procEstimate(await procData(dataset, chance), deltaPct(metrics['max'], baseMax)),
    }));
  }

  return warnings;
}

export type EvaluateVariantsArgs = {
    procMode?: ProcMode;
    procHitsPerSecond?: number;
    build: BuildInput;
    target?: TargetArg;
    /** First target owns the ranking; requirements must hold on every target. */
    targets?: { monsterId: number }[];
    validationMode?: 'strict' | 'hypothetical';
    effects?: string[];
    variants: { label: string; patch: BuildPatch }[];
    /** Strict mode rejects any MVP card; hypothetical mode only tolerates inherited ones. */
    excludeMvpCards?: boolean;
    metrics?: Metric[];
    require?: z.infer<typeof requireSchema>[];
    /** Per-target rules (judged on every target) and hard constraints; see `goal-spec.ts`. Absent: the call behaves as before. */
    goal?: GoalSpec;
    constraints?: ConstraintSpec;
    sortBy?: Metric;
    limit?: number;
  };

export type ScanSlotArgs = {
    constraints?: ConstraintSpec;
    procMode?: ProcMode;
    procHitsPerSecond?: number;
    includePatches?: boolean;
    excludeMvpCards?: boolean;
    build: BuildInput;
    slot: string;
    target?: TargetArg;
    effects?: string[];
    objective?: Metric;
    profile?: Profile;
    base?: 'current' | 'tuned';
    query?: string;
    limit?: number;
    topSockets?: number;
    /** false: the cards of the slot are left as the swap keeps them, not searched. Default true. */
    searchCards?: boolean;
    /** false: the enchantments of the slot are left as the swap keeps them, not searched. Default true. */
    searchEnchants?: boolean;
    refine?: number;
    maxGrade?: 'none' | 'D' | 'C' | 'B' | 'A';
    maxSolves?: number;
  };

export type ExplainDamageArgs = {
    build: BuildInput;
    target?: TargetArg;
    effects?: string[];
    parts?: ('stages' | 'contributions' | 'warnings' | 'refine' | 'upgrades' | 'crit')[];
    metric?: 'dps' | 'max' | 'rotationDps';
    maxContributions?: number;
  };

/** Share of a `unified` budget held back for the final socket pass. A heuristic, measured in docs/optimize/optimize-budget-benchmark.md. */
const DEFAULT_SOCKET_RESERVE = 0.15;
/** How many of the first socket pass's best measured candidates a `near` re-check keeps for a piece nothing changed on. */
const NEAR_RUNNERS_UP = 5;

export type OptimizeBuildArgs = {
    /** Optional hard limit on actual engine calls, including final verification. */
    maxEngineCalls?: number;
    /** Wall-clock allowance of this call, in seconds, at most the server's `maxSearchMs`. The walk over the pieces stops at 60% of it and the socket pass uses the rest, so a short allowance still ends with a tuned build. Absent: the server's allowance, as before. */
    maxSeconds?: number;
    /** Local worker lifecycle; never sent through the public MCP schema. */
    execution?: { signal?: AbortSignal; onCheckpoint?: (result: Record<string, unknown>) => void };
    /** Internal A/B only. Default preserves the current Greedy walk. */
    exploration?: 'greedy' | 'progressive';
    /** Internal A/B: charge every engine call (procMode off), including aggregate target reads. */
    budgetAccounting?: 'legacy' | 'engine';
    /** Legacy gives polish a separate allowance. Unified shares a cache-miss allowance with polish; neither is a hard cap on engine calls or final reports. */
    budgetMode?: 'legacy' | 'unified';
    /** Experiment, not exposed by the MCP: share of the `unified` budget held back for the final socket pass (default 0.15, 0 to 0.9). Ignored in `legacy`. */
    socketReserve?: number;
    /** Experiment, not exposed by the MCP: adds `budgetReport` (who paid for what, per phase) to the result. Nothing else changes. */
    instrument?: boolean;
    /** Experiment (with `instrument`): pieces or sockets the caller knows to be good, e.g. `{ key: 'boot', id }` or `{ key: 'accRightEnchant2', id }`; the audit says what became of each. */
    knownCandidates?: { key: string; id: number }[];
    /** Experiment, not exposed by the MCP: the budget the effort per slot is planned from (screening, tuning, shares), apart from `maxSolves`, which then only stops the search. Default: the search ceiling, so the effort follows the cap as it always did. */
    effortBudget?: number;
    /** What the second pass over the sockets re-checks (internal, not exposed by the MCP). `near` (default): every field, but the pieces the first pass did not change are re-checked only against the best few candidates it measured; `all`: every field against every candidate (the fallback and the reference); `touched`: only the fields of pieces the first pass changed (experiment; measured to miss a cross-piece dependency). */
    socketRecheck?: 'all' | 'touched' | 'near';
    /** Experiment, not exposed by the MCP: plans one of the three efforts per slot from its own budget instead of `effortBudget`, to tell which of them moves the path. */
    effortParts?: { quick?: number; full?: number; discoveryCap?: number; /** A fixed full effort (calculations of complements per finalist), the same whatever the budget. */ fullFixed?: number };
    equipmentMode?: 'current' | 'replace';
    procMode?: ProcMode;
    build: BuildInput;
    target?: TargetArg;
    targets?: { monsterId: number; weight?: number }[];
    effects?: string[];
    objective?: Metric;
    profile?: Profile;
    slots?: string[];
    lock?: string[];
    exclude?: number[];
    /** No card dropped by an MVP is recommended (same as listing them in `exclude`, and a worn one is reported). */
    excludeMvpCards?: boolean;
    /** Strict: the final build has no MVP card at all. The ones already worn are taken out first and their sockets searched again. */
    strictMvp?: boolean;
    /** Explicit policy takes precedence over the legacy flags. */
    mvpPolicy?: 'allow' | 'exclude-new' | 'none';
    candidates?: Record<string, number[]>;
    combos?: boolean;
    pairs?: string[][];
    countProcs?: boolean;
    procHitsPerSecond?: number;
    levelChecks?: boolean;
    detail?: boolean;
    complements?: boolean;
    refine?: number;
    maxGrade?: 'none' | 'D' | 'C' | 'B' | 'A';
    candidatesPerSlot?: number;
    rounds?: number;
    maxSolves?: number;
    require?: z.infer<typeof requireSchema>[];
    goal?: GoalSpec;
    constraints?: ConstraintSpec;
  };

/** The proc policy a search runs under when the caller does not name one. */
const optimizeProcMode = (procMode: ProcMode | undefined, countProcs: boolean | undefined): ProcMode =>
  procMode ?? (countProcs === undefined ? 'average' : countProcs ? 'active' : 'off');

export type SlotOptionsArgs = { itemId: number; query?: string; limit?: number; detail?: boolean };

export function createOptimizationOperations(dataset: Dataset, config: AnalysisRuntime, shortener?: Shortener) {

  const { normalizeShare, resolveTarget } = createBuildContext(config, shortener);

/** The link opens on the monster the numbers were measured against, when the caller names one. */
const shareOf = (rb: ResolvedBuild, monster?: number): string =>
  buildShareUrl(toPreset(rb.model, rb.char), config.appOrigin, null, rb.customItems, monster === undefined ? undefined : { monster });

async function evaluateVariants(args: EvaluateVariantsArgs) {
    const { goal, constraints } = args;
    const { build, target, targets, validationMode = 'strict', effects = [], variants, excludeMvpCards = false, metrics, procMode = 'off', procHitsPerSecond, require: rules = [], sortBy = 'dps', limit = 10 } = adaptSpecs(args);
    const policy = await prepareProcPolicy(dataset, procMode, procHitsPerSecond);
    const memo = evaluationCache();
    const measure = (...args: Parameters<typeof evaluate>) => { args[8] = policy; return memo.evaluate(...args); };
    if (variants.length > config.limits.maxVariants) {
      throw new Error(`No máximo ${config.limits.maxVariants} variantes por chamada (recebi ${variants.length}). Divida em lotes.`);
    }
    const shown: Metric[] = [...new Set<Metric>([...(metrics ?? DEFAULT_METRICS), sortBy])];
    const wanted: Metric[] = [...new Set<Metric>([...shown, ...rules.map((r) => r.metric), ...judgedMetrics(goal)])];

    const base = decodeOnce(await normalizeShare(build, shortener));
    if (target && targets) throw new Error('Use target ou targets, não ambos.');
    if (targets && (targets.length < 1 || targets.length > 5)) throw new Error('Use de 1 a 5 alvos.');
    const aims = (targets ?? [{ monsterId: target?.monsterId ?? config.defaultTargetId }]).map(aim => resolveTarget(dataset, aim.monsterId));
    const baselines = aims.map(aim => measure(base, undefined, dataset, aim.monster, effects, wanted));
    const baseline = baselines[0];
    const perTarget = (values: Metrics[]) => aims.map((aim, i) => ({
      monsterId: aim.id,
      metrics: roundMetrics(values[i], shown),
      deltaPct: Object.fromEntries(shown.map(k => [k, deltaPct(values[i][k], baselines[i].metrics[k])])),
    }));

    const scored: { label: string; rb: ResolvedBuild; metrics: Metrics; values: Metrics[]; notes: string[]; hypothetical: boolean; feasibility?: FeasibilityReport }[] = [];
    const errors: { label: string; status: 'invalid' | 'failed'; code: string; error: string }[] = [];
    let belowRequire = 0;
    // Only the explicit hypothetical mode can inherit errors from the base.
    const issueKey = (issue: { code: string; path: string; itemId?: number }) => `${issue.code}|${issue.path}|${issue.itemId ?? ''}`;
    const baseIssues = validateBuild(base, dataset, { excludeMvpCards });
    const known = new Set(baseIssues.errors.map(issueKey));
    for (const variant of variants) {
      try {
        // Strict mode validates the whole resulting build, including errors inherited from the base.
        const issues = validateBuild(applyPatch(base, variant.patch), dataset, { excludeMvpCards }).errors;
        const added = issues.filter(issue => !known.has(issueKey(issue)));
        // Hypothetical mode preserves the legacy experiments: inherited errors and excess point budgets are explicit.
        // New structural errors (slots, class, etc.) are still refused in either mode.
        const broken = validationMode === 'strict' ? issues : added.filter(issue => issue.code !== 'INSUFFICIENT_STAT_POINTS');
        const notes = validationMode === 'hypothetical' ? issues.map(issue => `${issue.code}: ${issue.message}`) : [];
        if (broken.length) {
          errors.push({ label: variant.label, status: 'invalid', code: broken[0].code, error: broken.slice(0, 3).map((issue) => issue.message).join(' ') });
          continue;
        }
        const measured = aims.map(aim => measure(base, variant.patch, dataset, aim.monster, effects, wanted));
        const values = measured.map(entry => entry.metrics);
        if (!goal && !constraints) {
          if (values.every(value => meets(value, rules))) scored.push({ label: variant.label, rb: measured[0].rb, metrics: values[0], values, notes, hypothetical: issues.length > 0 });
          else belowRequire++;
          continue;
        }
        // With a spec every target is judged on its own; only a fully feasible variant is ranked (unknown never counts as met).
        const feasibility = judgeFeasibility({
          dataset, base, build: applyPatch(base, variant.patch), goal, constraints, require: args.require ?? [],
          // Legality was settled above (mode-aware); the judgement adds the constraints and the goal.
          issues: [],
          readings: aims.map((aim, i) => ({ monsterId: aim.id, name: aim.monster.name, hp: aim.monster.stats?.health, metrics: values[i] })),
        });
        if (feasibility.status === 'invalid') errors.push({ label: variant.label, status: 'invalid', code: feasibility.violations[0].code, error: feasibility.violations.slice(0, 3).map(violation => violation.message).join(' ') });
        else if (feasibility.status !== 'feasible') belowRequire++;
        else scored.push({ label: variant.label, rb: measured[0].rb, metrics: values[0], values, notes, hypothetical: issues.length > 0, feasibility });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ label: variant.label, status: 'failed', code: /refino máximo/.test(message) ? 'INVALID_REFINE' : /não é permitido na posição|ncantament/.test(message) ? 'INVALID_ENCHANT' : 'INVALID_BUILD', error: message });
      }
    }

    const sortOrder = sortBy === 'hitsToKill' ? 'asc' : 'desc';
    scored.sort((a, b) => sortOrder === 'asc'
      ? (a.metrics[sortBy] ?? Infinity) - (b.metrics[sortBy] ?? Infinity)
      : (b.metrics[sortBy] ?? -Infinity) - (a.metrics[sortBy] ?? -Infinity));

    return {
      sortedBy: sortBy,
      sortOrder,
      rankingTarget: aims[0].id,
      validationMode,
      engineVersion: APP_VERSION,
      baselineValid: baseIssues.valid,
      basis: 'baseline = a build como veio no link; cada variante muda só o que o patch diz (refino e grau da peça atual ficam, salvo no patch). Ganhos de optimize_slot e scan_slot usam outra base e não são comparáveis.',
      baseline: roundMetrics(baseline.metrics, shown),
      ...(targets ? { baselinePerTarget: aims.map((aim, i) => ({ monsterId: aim.id, metrics: roundMetrics(baselines[i].metrics, shown) })) } : {}),
      ...(baseIssues.errors.length ? { baselineIssues: baseIssues.errors.slice(0, 5).map((issue) => `${issue.code} ${issue.path}: ${issue.message}`) } : {}),
      tested: variants.length,
      evaluations: { uniqueEvaluations: memo.misses, cacheHits: memo.hits },
      results: scored.slice(0, limit).map((entry, rank) =>
        compact({
          label: entry.label,
          status: entry.hypothetical ? 'hypothetical' : 'ok',
          metrics: roundMetrics(entry.metrics, shown),
          deltaPct: Object.fromEntries(shown.map((k) => [k, deltaPct(entry.metrics[k], baseline.metrics[k])])),
          perTarget: targets ? perTarget(entry.values) : undefined,
          feasibility: entry.feasibility,
          warnings: entry.rb.warnings.length || entry.notes.length ? [...entry.rb.warnings, ...entry.notes] : undefined,
          emptySockets: emptySocketsOf(dataset, baseline.rb, entry.rb),
          // A link costs a compression pass, so only the front of the ranking gets one.
          share: rank < 3 ? shareOf(entry.rb, aims[0].id) : undefined,
        }),
      ),
      ...(scored.length > limit ? { hidden: `${scored.length - limit} variante(s) além de limit=${limit} não aparecem; suba limit para ver todas.` } : {}),
      discarded: { belowRequire, invalid: errors.length },
      ...(errors.length ? { errors: errors.slice(0, 10) } : {}),
      ...(baseline.rb.warnings.length ? { warnings: baseline.rb.warnings } : {}),
    };
  }

async function scanSlot({ build, slot, target, effects = [], objective: objectiveArg, profile = 'sustained', base: baseMode = 'tuned', query, limit = 15, topSockets = 12, searchCards = true, searchEnchants = true, refine, maxGrade, maxSolves, includePatches = false, excludeMvpCards = false, procMode = 'off', procHitsPerSecond, constraints }: ScanSlotArgs) {
    if (constraints) constraints = constraintSpecSchema.parse(constraints);
    const noCards = excludeMvpCards ? new Set(MVP_CARD_IDS) : new Set<number>();
    const policy = await prepareProcPolicy(dataset, procMode, procHitsPerSecond);
    const measure = (...args: Parameters<typeof evaluate>) => {
      if (introducesHeadConflict(args[0], args[1], dataset)) throw new Error('head slot conflict');
      args[8] = policy; return evaluate(...args);
    };
    if (!MAIN_ITEM_SLOTS.includes(slot)) throw new Error(`"${slot}" não é um slot de equipamento. Use um destes: ${MAIN_ITEM_SLOTS.join(', ')}.`);
    const budget = Math.min(maxSolves ?? config.limits.maxSolves, config.limits.maxSolves);
    const pace = pacing(config.limits.maxSearchMs);
    const input = decodeOnce(await normalizeShare(build, shortener));
    const { id: targetId, monster } = resolveTarget(dataset, target?.monsterId);
    const hasRotation = (((resolveBuild(input, dataset).model as { rotation?: string[] }).rotation) ?? []).length > 0;
    const objective: Metric = objectiveArg ?? objectiveFor(profile, hasRotation);
    const wanted: Metric[] = [objective, 'dps', 'max'];
    const baseline = measure(input, undefined, dataset, monster, effects, wanted);
    const baseValue = baseline.metrics[objective];
    if (!baseValue) throw new Error(`A build não produz ${objective} para varrer: ${zeroDamageReason(baseline.rb.model)}`);

    const rb = baseline.rb;
    const locks = equipmentLocks(rb.model, constraints);
    const inherited = new Set(constraintViolations(constraints ?? {}, dataset, rb.model, rb.model).map(v => `${v.code}:${v.message}`));
    const descriptor = EQUIPMENT_SLOTS.find((entry) => entry.key === slot);
    // Fields the caller asked not to search: the swap keeps what fits, and nothing is tried in them.
    const frozen = new Set<string>([...(searchCards ? [] : descriptor?.cardFields ?? []), ...(searchEnchants ? [] : (descriptor?.enchantFields ?? []).flatMap((field) => field ? [String(field)] : []))]);
    const choicesFor = (id: number) => locks.choices(complementChoices(dataset, slot, id, keys, noCards))
      .map((group) => group.filter((patch) => !Object.keys(patch.gear ?? {}).some((field) => frozen.has(field)))).filter((group) => group.length);
    const worn = (rb.model as Record<string, any>)[slot] as number;
    const canWear = canUsedByClass(rb.char);
    const found = dataset.itemIndex.search({ slot: slot as SlotTag, maxLevel: rb.model.level, inCalcDb: true, limit: 4000, query }, rb.char).rows
      .map((row) => row.id)
      .filter((id) => locks.permitsItem(slot, id) && dataset.items[id] && canWear(dataset.items[id]) && (dataset.items[id].requiredLevel ?? 0) <= rb.model.level);

    const keys = relevantKeys(baseline.solved.calc);
    const skillId = SKILL_ID_BY_NAME[String(rb.model.selectedAtkSkill ?? '').split('==')[0] as keyof typeof SKILL_ID_BY_NAME];
    if (skillId) keys.push(String(skillId), `cd__${skillId}`, `chance__${skillId}`);

    let solves = 1;
    let stopped = false;
    const run = (patch: BuildPatch) => {
      if (solves >= budget || pace.timeUp()) { stopped = true; return null; }
      solves++;
      try {
        if (!locks.permits(patch)) return null;
        const result = measure(input, patch, dataset, monster, effects, wanted);
        return constraintViolations(constraints ?? {}, dataset, rb.model, result.rb.model).some(v => !inherited.has(`${v.code}:${v.message}`)) ? null : result;
      } catch { return null; }
    };

    // 1) Every candidate, bare (the ideal refine and grade, no sockets).
    const bare: { id: number; patch: BuildPatch; value: number }[] = [];
    for (const id of found) {
      await pace.breathe();
      const patch = locks.preserve(swapPatch(dataset, rb, slot, id, { refine, maxGrade }));
      const result = run(patch);
      const value = result?.metrics[objective];
      if (result && value !== undefined) bare.push({ id, patch, value });
      if (stopped) break;
    }
    bare.sort((a, b) => b.value - a.value);

    // 2) Sockets. Ranking the bare pieces cannot see a piece whose value is in its cards and enchants (a Soqueira Vil Invernal is
    //    "equal" to the Invernal until it is enchanted), so it is done in two stages: a quick pass over every piece that has
    //    sockets or enchants and is not hopeless bare, then the full search on the best of those.
    const tune = (id: number, patch: BuildPatch, value: number, effort: number) => {
      const first = run(patch);
      if (!first) return { patch, value, result: undefined };
      const tuned = searchComplements({ patch, result: first }, choicesFor(id), objective, (candidate) => run(candidate), effort);

      return { patch: tuned.patch, value: tuned.result.metrics[objective] ?? value, result: tuned.result };
    };
    const hasSockets = (id: number) => {
      const item = dataset.items[id];
      const pools = enchantPoolsFor(item) as (string[] | null | undefined)[] | undefined;

      return (item?.slots ?? 0) > 0 || !!pools?.some((pool) => pool?.length);
    };
    const bestBare = bare[0]?.value ?? 0;
    const QUICK_LIMIT = 60;
    const quickPool = [...new Map([
      ...bare.slice(0, topSockets),
      ...bare.filter((entry) => hasSockets(entry.id) && entry.value >= 0.4 * bestBare).slice(0, QUICK_LIMIT),
    ].map((entry) => [entry.id, entry])).values()];
    // With socket search disabled, the bare ranking is already the final ranking.
    let finalists = bare.slice(0, topSockets > 0 ? topSockets : limit);
    if (topSockets > 0) {
      const quick: { id: number; patch: BuildPatch; value: number }[] = [];
      for (const entry of quickPool) {
        await pace.breathe();
        const out = tune(entry.id, entry.patch, entry.value, 8);
        // The value of the tuned piece goes with the patch that made it: keeping the bare patch here handed out a number the patch
        // could not reproduce once the budget ended before the full search.
        quick.push({ id: entry.id, patch: out.patch, value: out.value });
      }
      quick.sort((a, b) => b.value - a.value);
      finalists = quick.slice(0, topSockets);
    }
    if (worn > 0 && !finalists.some((entry) => entry.id === worn)) {
      const wornPatch = locks.preserve(swapPatch(dataset, rb, slot, worn, { refine, maxGrade }));
      const first = run(wornPatch);
      if (first && first.metrics[objective] !== undefined) finalists.push({ id: worn, patch: wornPatch, value: first.metrics[objective]! });
    }
    const bareOf = new Map(bare.map((entry) => [entry.id, entry.value]));
    const tunedRows: { id: number; patch: BuildPatch; value: number; bare: number }[] = [];
    for (const entry of finalists) {
      await pace.breathe();
      const fields = choicesFor(entry.id);
      const full = topSockets > 0 ? tune(entry.id, bare.find((candidate) => candidate.id === entry.id)?.patch ?? entry.patch, entry.value,
        Math.max(48, fields.reduce((sum, field) => sum + field.length, 0) * 2)) : { patch: entry.patch, value: entry.value, result: undefined };
      // No budget for the full search (`result` is empty): the quick stage's patch and value are the pair that was measured.
      const out = topSockets > 0 && !full.result ? { patch: entry.patch, value: entry.value } : full;
      tunedRows.push({ id: entry.id, patch: out.patch, value: out.value, bare: bareOf.get(entry.id) ?? entry.value });
    }
    // Whatever the search path, a row is announced with the number its own patch gives: each returned patch is measured once more
    // (a handful of calculations, outside the budget) and the ranking is made on that.
    for (const row of tunedRows) {
      try { row.value = measure(input, row.patch, dataset, monster, effects, wanted).metrics[objective] ?? row.value; } catch { /* keeps the searched value */ }
    }
    const wornRow = tunedRows.find((row) => row.id === worn);
    const reference = baseMode === 'tuned' && wornRow ? wornRow.value : baseValue;
    tunedRows.sort((a, b) => b.value - a.value);
    const partners = partnerIndex(dataset);

    const COMPARE_LINKS = 5;
    const top = tunedRows.slice(0, limit).map((row, index) => {
      const gear = (row.patch.gear ?? {}) as Record<string, unknown>;
      const sockets = relatedItemKeys(slot).flatMap((key) => typeof gear[key] === 'number' ? [`${key}: ${dataset.itemIndex.get(gear[key] as number)?.name ?? gear[key]}`] : []);
      const setPartners = partners.of(row.id).flatMap((partner) => {
        const partnerSlot = partners.slotOf(partner);
        return partnerSlot && partnerSlot !== slot ? [{ id: partner, name: dataset.itemIndex.get(partner)?.name, slot: partnerSlot }] : [];
      }).slice(0, 3);

      return compact({
        id: row.id,
        name: dataset.itemIndex.get(row.id)?.name,
        value: round(row.value, 2),
        deltaPct: deltaPct(row.value, reference),
        bare: topSockets > 0 ? round(row.bare, 2) : undefined,
        worn: row.id === worn ? true : undefined,
        ...(includePatches ? { patch: row.patch } : {}),
        // The link opens on the current → this piece comparison, for the pieces worth showing.
        ...(index < COMPARE_LINKS && row.id !== worn
          ? { compareShare: buildShareUrl(toPreset(rb.model, rb.char), config.appOrigin, slotCompareState(rb.model as Record<string, any>, slot, row.id, gear), rb.customItems, { monster: targetId, ...(effects.length ? { effects, compareEffects: effects } : {}) }) }
          : {}),
        sockets: sockets.length ? sockets : undefined,
        partners: setPartners.length ? setPartners : undefined,
      });
    });

    return {
      slot,
      objective,
      reference: { item: worn ? itemLabel(dataset, worn) : null, value: round(reference, 2), basis: baseMode === 'tuned' && wornRow ? 'peça atual com os melhores soquetes' : 'build como veio no link', ...(includePatches && baseMode === 'tuned' && wornRow ? { patch: wornRow.patch } : {}) },
      scanned: bare.length,
      eligible: found.length,
      ranking: top,
      share: shareOf(rb, targetId),
      context: damageContext(baseline.solved.calc),
      solves,
      ...(stopped ? { stopped: `orçamento de cálculos ou de tempo esgotado (${solves} de ${budget}): ${found.length - bare.length} itens não foram medidos. Use \`query\` para restringir ou aumente \`maxSolves\`.` } : {}),
      note: 'Cada item entra no resto da build como ela está; conjuntos que dependem de outro slot aparecem em `partners` e só valem testados juntos (`evaluate_variants` ou `optimize_build` com `pairs`).',
    };
  }

async function explainDamage({ build, target, effects = [], parts, metric = 'dps', maxContributions = 25 }: ExplainDamageArgs) {
    const want = new Set(parts ?? ['stages', 'contributions', 'warnings', 'crit']);
    const base = decodeOnce(await normalizeShare(build, shortener));
    const { monster } = resolveTarget(dataset, target?.monsterId);

    const baseline = evaluate(base, undefined, dataset, monster, effects, [metric, 'max']);
    const out: Record<string, unknown> = { metric, value: round(baseline.metrics[metric] ?? 0, 2) };

    if (want.has('stages')) {
      const trace = (baseline.solved.calc.getTotalSummary() as any).dmg?.skillFormulaTrace;
      out['stages'] = (trace?.max ?? []).map((step: any) => compact({ label: step.label, value: step.value, keys: step.keys }));
    }

    if (want.has('crit')) {
      // The chance the skill really rolls against this target, with every term the engine used (the character's crit, the skill's own
      // share of it, the target's shield), not the character's crit stat: a skill that crits "half as much" or a target with a crit
      // shield shows here and nowhere in the stats.
      const dmg = (baseline.solved.calc.getTotalSummary() as any).dmg ?? {};
      const breakdown = dmg.skillCriRateBreakdown as { total?: number; effective?: number; isCapped?: boolean; lostToTarget?: number; steps?: { label: string; value: number; kind: string; detail?: string }[] } | undefined;
      out['crit'] = {
        skillChancePct: round(dmg.skillCriRateToMonster ?? 0, 2),
        ...(breakdown?.isCapped ? { cappedAt100: true } : {}),
        // Points the target's crit shield took off the chance (0 when it took none), so the reader sees what the target cost.
        lostToTargetPct: round(breakdown?.lostToTarget ?? 0, 2),
        basicAttackChancePct: round(dmg.basicCriRate ?? 0, 2),
        steps: (breakdown?.steps ?? []).map((step) => compact({ label: step.label, value: step.value, kind: step.kind, detail: step.detail })),
        note: (dmg.skillCriRateToMonster ?? 0) === 0
          ? 'Chance 0: a habilidade não critica, ou o escudo de crítico do alvo anula o crítico da build (veja os passos).'
          : 'Chance por uso contra este alvo; o dano crítico entra no cálculo do dano médio e do DPS.',
      };
    }

    if (want.has('contributions')) out['contributions'] = contributions(base, baseline.rb, baseline.metrics[metric], metric, monster, effects, dataset, maxContributions, config);

    if (want.has('refine')) out['refine'] = refineGains(base, baseline.rb, baseline.metrics[metric], metric, monster, effects, dataset);

    if (want.has('upgrades')) out['upgrades'] = upgradeGains(base, baseline.rb, baseline.metrics[metric], metric, monster, effects, dataset, relevantKeys(baseline.solved.calc));

    if (want.has('warnings')) out['warnings'] = await notModelled(baseline.rb, baseline.solved.calc, baseline.metrics['max'], base, dataset, monster, effects);

    return out;
  }

async function searchBuild({ build, target, targets, maxEngineCalls, maxSeconds, execution, effects = [], objective: objectiveArg, profile = 'sustained', slots, lock = [], exclude = [], excludeMvpCards: avoidMvp = false, strictMvp = false, mvpPolicy, budgetMode = 'legacy', exploration = 'greedy', budgetAccounting = 'legacy', socketReserve = DEFAULT_SOCKET_RESERVE, instrument = false, knownCandidates = [], effortBudget, socketRecheck = 'near', effortParts, candidates, combos = true, pairs = [], countProcs, procMode, procHitsPerSecond, equipmentMode = 'replace', levelChecks = true, detail = false, complements = true, refine, maxGrade, candidatesPerSlot = 12, rounds = 2, maxSolves, require: rules = [], goal, constraints }: OptimizeBuildArgs) {
    if (!(socketReserve >= 0 && socketReserve <= 0.9)) throw new Error('socketReserve deve estar entre 0 e 0,9.');
    const startedAt = Date.now();
    const limitMs = Math.min(config.limits.maxSearchMs, (maxSeconds ?? Infinity) * 1000);
    const pace = pacing(limitMs);
    const searchEnd = maxSeconds === undefined ? Infinity : startedAt + limitMs * 0.6;
    mvpPolicy ??= strictMvp ? 'none' : avoidMvp ? 'exclude-new' : 'allow';
    strictMvp = mvpPolicy === 'none';
    avoidMvp = mvpPolicy !== 'allow';
    const resolvedProcMode = optimizeProcMode(procMode, countProcs);
    const procPolicy = await prepareProcPolicy(dataset, resolvedProcMode, procHitsPerSecond);
    const targetBudget = budgetAccounting === 'engine';
    if (targetBudget && (budgetMode !== 'unified' || resolvedProcMode !== 'off')) throw new Error('engine accounting requires unified and procMode off');
    if (exploration === 'progressive' && !targetBudget) throw new Error('progressive requires engine accounting');
    let realSpent = 0;
    let jobBudget: JobBudget | undefined;
    const memo = evaluationCache();
    // Budget ledger: who paid for what. Unit of the budget (`solves`): one evaluation that the cache did not have, that is one build
    // against the first target (extra targets and averaged procs add engine calls to it, not budget). The ledger keeps four things
    // apart: unique evaluations (cache misses), uncached evaluations (calls that skip the cache), cache hits and engine calls.
    const PHASES = ['baseline', 'discovery', 'search', 'socket', 'levelCheck', 'report'] as const;
    type Phase = (typeof PHASES)[number];
    const ledger = Object.fromEntries(PHASES.map((name) => [name, { unique: 0, uncached: 0, cacheHits: 0, engineCalls: 0 }])) as Record<Phase, { unique: number; uncached: number; cacheHits: number; engineCalls: number }>;
    const phaseEngineMs = Object.fromEntries(PHASES.map(name => [name, 0])) as Record<Phase, number>;
    let phase: Phase = 'baseline';
    /** Every complete build the search accepted, with what it had spent by then: the best result up to each budget. */
    const checkpoints: { spent: number; phase: Phase; value: number }[] = [];
    const slotLog: Record<string, unknown>[] = [];
    const socketLog: { slot: string; field: string; candidates: number; tried: number; winnerRank: number | null; gainPct: number | null; firstPassRank: number | null }[] = [];
    /** Where the second socket pass started (instrument only): value, unique evaluations and clock, to compare the re-check modes from the same state. */
    let secondPass: { startedWith: number; uniqueBefore: number; startedAt: number } | undefined;
    const measured = <T>(cached: boolean, run: () => T): T => {
      const hits = memo.hits, misses = memo.misses, calls = engineCallCount(), started = performance.now();
      if (jobBudget) jobBudget.phase = phase;
      try { return run(); } finally {
        phaseEngineMs[phase] += performance.now() - started;
        if (phase !== 'report') realSpent += engineCallCount() - calls;
        const row = ledger[phase];
        row.cacheHits += memo.hits - hits; row.unique += memo.misses - misses; row.engineCalls += engineCallCount() - calls;
        if (!cached && engineCallCount() > calls) row.uncached++;
      }
    };
    let stopCause: string | undefined;
    const stopCauses = new Set<string>();
    const stopFor = (cause: string) => { stopCause ??= cause; stopCauses.add(cause); return true; };
    // What the search has calculated, counted where the calculation happens (a cache hit costs nothing, and the final socket pass has
    // its own allowance and is reported apart): one number for the budget, the answer and the coverage. It used to be attempts minus
    // hits, which went negative once the pass that does not count attempts began to hit the cache (`solves: -2`).
    let polishFresh = 0;
    /** Evaluations that read the goal on the other targets. They are real engine work, so they spend the budget (and are reported apart). */
    let sideFresh = 0;
    /** Targets whose goal reading was skipped because the stage had no budget left: that candidate cannot be judged feasible. */
    let sideSkipped = 0;
    const spent = () => targetBudget ? realSpent : 1 + memo.misses - polishFresh;
    const evalBuild = (...args: Parameters<typeof evaluate>) => {
      if (introducesHeadConflict(args[0], args[1], dataset)) throw new Error('head slot conflict');
      args[8] = procPolicy; args[9] = jobBudget; args[10] = constraints?.forbiddenEffects; return measured(true, () => memo.evaluate(...args));
    };
    const evalFresh = (...args: Parameters<typeof evaluate>) => { args[8] = procPolicy; args[9] = jobBudget; args[10] = constraints?.forbiddenEffects; return measured(false, () => evaluate(...args)); };
    /** `evaluate` without the cache and with the caller's own proc policy (reports after the search): still on the ledger. */
    const evalRaw = (...args: Parameters<typeof evaluate>) => { args[9] = jobBudget; args[10] = constraints?.forbiddenEffects; return measured(false, () => evaluate(...args)); };
    const requestedBudget = Math.min(maxSolves ?? config.limits.maxSolves, config.limits.maxSolves);
    const base = decodeOnce(await normalizeShare(build, shortener));
    const baseModel = resolveBuild(base, dataset).model;
    const rotation = (baseModel as { rotation?: string[] }).rotation ?? [];
    const hasRotation = rotation.length > 0;
    const conflicts = constraints ? constraintViolations(constraints, dataset, baseModel, baseModel, effects).filter(v => v.code !== 'MVP_CARD_EXCLUDED' || constraints.mvpPolicy !== 'none') : [];
    if (conflicts.length) throw new Error(`Conflito na build inicial: ${conflicts.map(v => `${v.code}: ${v.message}`).join('; ')}`);
    const objective: Metric = objectiveArg ?? objectiveFor(profile, hasRotation);
    // A rotation costs a calculation per step: search on the chosen skill's DPS and measure only the finalists on the real objective.
    const proxy: Metric | undefined = objective === 'rotationDps' || objective === 'burstDps' ? 'dps' : undefined;
    const rankMetric: Metric = proxy ?? objective;
    const profileObjectives = { sustained: objectiveFor('sustained', hasRotation), burst: objectiveFor('burst', hasRotation) };
    const shown: Metric[] = [...new Set<Metric>([objective, 'max', 'dps', 'hp'])];
    const goalOn = goalRequirements(goal).length > 0;
    // The minimum hit lets the ranking read HP / min, which moves where `hitsToKill` (an integer) does not.
    const goalWanted: Metric[] = goalOn ? [...new Set<Metric>([...judgedMetrics(goal), 'min'])] : [];
    const wanted: Metric[] = [...new Set<Metric>([...shown, ...rules.map((r) => r.metric), ...goalWanted])];
    const searchWanted: Metric[] = proxy ? [...new Set<Metric>([...wanted.filter((metric) => metric !== objective), proxy])] : wanted;

    const aims = (targets ?? [{ monsterId: target?.monsterId ?? config.defaultTargetId }]).map((aim) => {
      const resolved = resolveTarget(dataset, aim.monsterId);

      return { id: resolved.id, monster: resolved.monster, weight: (aim as { weight?: number }).weight ?? 1 };
    });
    const monster = aims[0].monster;
    const more = aims.slice(1);
    if (maxEngineCalls !== undefined) {
      // At most three independent procs (8 states), or two solves for legacy active procs.
      const perTarget = typeof procPolicy === 'object' ? 8 : procPolicy === true ? 2 : 1;
      const reserve = 2 * aims.length * perTarget;
      const minimum = minimumEngineCalls(aims.length, typeof procPolicy === 'object' ? 'average' : procPolicy === true ? 'active' : 'off', proxy ? rotationCallBound(rotation) : 0);
      if (!Number.isSafeInteger(maxEngineCalls) || maxEngineCalls < minimum) throw new Error(`maxEngineCalls insuficiente: mínimo conservador ${minimum}, incluindo verificações.`);
      jobBudget = new JobBudget(maxEngineCalls, reserve);
    }
    const baseline = evalFresh(base, undefined, dataset, monster, effects, wanted, more, aims[0].weight, countProcs);
    // Both limits apply; a wall-clock stop returns the best measured build so far.
    const unified = budgetMode === 'unified';
    // Unified: the search stops at (1 - socketReserve) of the budget and the final socket pass spends the rest; the stages after it stop at the full budget.
    const budget = unified && complements ? Math.floor(requestedBudget * (1 - socketReserve)) : requestedBudget;
    if (effortBudget !== undefined && !(effortBudget > 0)) throw new Error('effortBudget deve ser positivo.');
    const plan = effortBudget ?? budget;
    const outOfBudget = () => (execution?.signal?.aborted && stopFor('cancelled')) || (jobBudget && jobBudget.remainingSearch <= 0 && stopFor('engine-budget')) || (spent() + (targetBudget ? aims.length - 1 : 0) >= budget && stopFor('search-budget')) || (pace.timeUp() && stopFor('time')) || (Date.now() > searchEnd && stopFor('time'));
    const outOfTotalBudget = () => (execution?.signal?.aborted && stopFor('cancelled')) || (jobBudget && jobBudget.remainingSearch <= 0 && stopFor('engine-budget')) || (spent() + (targetBudget ? aims.length - 1 : 0) >= requestedBudget && stopFor('total-budget')) || (pace.timeUp() && stopFor('time')) || (Date.now() > searchEnd && stopFor('time'));
    const gradeLimit = maxGrade === 'none' ? 0 : GRADES.indexOf(maxGrade as typeof GRADES[number]);
    if (maxGrade !== undefined) {
      const above = MAIN_ITEM_SLOTS.filter(slot => GRADES.indexOf(baseline.rb.model[`${slot}Grade`] ?? '') > gradeLimit);
      if (above.length) throw new Error(`A build base excede o grau máximo ${maxGrade}: ${above.join(', ')}. Ajuste os graus da base antes da busca; slots travados também devem respeitar o teto.`);
    }
    const baseValue = baseline.metrics[objective];
    if (!baseValue) throw new Error(`A build não produz ${objective} para otimizar: ${zeroDamageReason(baseline.rb.model)}`);

    const locked = new Set(lock);
    // Field locks: the field stays as the base has it and the rest of its slot stays open. A locked card, enchant, refine or grade only makes
    // sense on the piece that carries it, so that piece is pinned (its sockets, refine and grade are searched, the item is not swapped).
    const equipmentLockPolicy = equipmentLocks(baseline.rb.model, constraints);
    const fieldLocks = equipmentLockPolicy.fields;
    const strayLocks = [...fieldLocks].filter((field) => !slotOfField(field));
    if (strayLocks.length) throw new Error(`lockedFields: não são campos de equipamento: ${strayLocks.join(', ')}.`);
    const pinned = equipmentLockPolicy.pinned;
    const lockedByField = (patch: BuildPatch) => Object.keys(patch.gear ?? {}).some((key) => fieldLocks.has(key));
    if (equipmentMode === 'current') { combos = false; if (pairs.length) throw new Error('equipmentMode current mantém as peças; não aceita pairs.'); }
    const walk = (slots ?? SEARCH_SLOTS).filter((slot) => !locked.has(slot));
    const badPair = pairs.find(([a, b]) => a === b || ![a, b].every(slot => walk.includes(slot)));
    if (badPair) throw new Error(`Par ${badPair.join('+')} inválido: dois slots diferentes, ambos entre os percorridos e não travados.`);
    const unknown = [...walk, ...Object.keys(candidates ?? {})].filter((slot) => !MAIN_ITEM_SLOTS.includes(slot));
    if (unknown.length) throw new Error(`Não são slots de equipamento: ${unknown.join(', ')}. Use: ${MAIN_ITEM_SLOTS.join(', ')}.`);

    // Candidates are fixed once, from the baseline's own formula: which items could matter, best-matching first.
    const keys = relevantKeys(baseline.solved.calc, aims.map(aim => aim.monster));
    const skillId = SKILL_ID_BY_NAME[String(baseline.rb.model.selectedAtkSkill ?? '').split('==')[0] as keyof typeof SKILL_ID_BY_NAME];
    if (skillId) keys.push(String(skillId), `cd__${skillId}`, `chance__${skillId}`);
    const excludeMvpCards = avoidMvp || strictMvp;
    const banned = new Set([...exclude, ...(excludeMvpCards ? MVP_CARD_IDS : [])]);
    const partners = partnerIndex(dataset);
    const skippedNotInLatam: number[] = [];
    const complementPools = new Map<string, BuildPatch[][]>();
    const complementsFor = (slot: string, id: number) => {
      const key = `${slot}:${id}`;
      if (!complementPools.has(key)) complementPools.set(key, complementChoices(dataset, slot, id, keys, banned).map((choices) => choices.filter((choice) => !lockedByField(choice))).filter((choices) => choices.length));
      return complementPools.get(key)!;
    };
    const canWear = canUsedByClass(baseline.rb.char);
    const eligible = (id: number, slot: string) => {
      const item = dataset.items[id];
      return !!item && canWear(item) && (item.requiredLevel ?? 0) <= baseline.rb.model.level
        && !!dataset.itemIndex.get(id)?.latam
        && !!dataset.itemIndex.get(id)?.slotTags.includes(slot as SlotTag);
    };
    /** Calculations spent finding out what each candidate is worth (discovery) against refining the ones that matter (evaluation). */
    let discovery = 0;
    const screening: Record<string, { eligible: number; tested: number }> = {};
    const pools = new Map<string, number[]>();
    const audit = candidateRecorder();
    const excludedIds = new Set(exclude);
    const discoverPools = async () => {
    // Screening (every eligible item measured bare) is the discovery phase and has its own budget: 35% of the calculations, shared
    // out slot by slot with what an earlier slot did not use passed on. Without it the first slots (the weapon has hundreds of
    // candidates) took the whole of a short budget and the later slots, and the search itself, never started.
    const discoveryBudget = Math.floor(plan * 0.35);
    phase = 'discovery';
    const screeningStart = spent();
    for (const [slotPosition, slot] of walk.entries()) {
      const worn = baseline.rb.model[slot];
      if (equipmentMode === 'current' || pinned.has(slot)) { audit.fix(slot, pinned.has(slot) ? 'pinned' : 'equipmentMode'); pools.set(slot, worn ? [worn] : []); continue; }
      if (candidates?.[slot]) {
        audit.fix(slot, 'callerList');
        skippedNotInLatam.push(...candidates[slot].filter((id) => !dataset.itemIndex.get(id)?.latam));
        pools.set(slot, candidates[slot].filter((id) => (id !== worn || maxGrade === undefined || canGradeItem(dataset.items[id])) && !banned.has(id) && eligible(id, slot)));
        continue;
      }
      const common = { slot: slot as SlotTag, maxLevel: baseline.rb.model.level, inCalcDb: true, limit: 4000 };
      const found = new Map<number, ItemRow>();
      const searches = [dataset.itemIndex.search({ ...common, bonus: keys, bonusMode: 'any' }, baseline.rb.char)];
      if (skillId) searches.push(dataset.itemIndex.search({ ...common, skill: String(skillId) }, baseline.rb.char));
      for (const { rows } of searches) for (const row of rows) found.set(row.id, row);
      // A plain parent can derive its value entirely from enchants (Wolf/Nebula/Varmundt among others).
      const everyRow = dataset.itemIndex.search(common, baseline.rb.char).rows;
      audit.open(slot, everyRow.map((row) => row.id), (id) => (excludedIds.has(id) ? 'unavailable' : excludeMvpCards && MVP_CARD_IDS.has(id) ? 'mvp' : undefined));
      for (const row of everyRow) {
        if (enchantPoolsFor(dataset.items[row.id])?.some(pool => pool?.length)) found.set(row.id, row);
      }

      const matches = (id: number): number => Object.keys(dataset.items[id]?.script ?? {}).filter((key) => keys.includes(key)).length;
      const ordered = [...found.values()]
        .filter((row) => row.id !== worn && !banned.has(row.id))
        .sort((a, b) => matches(b.id) - matches(a.id) || (b.reqLv ?? 0) - (a.reqLv ?? 0));
      for (const row of ordered) audit.reach(slot, row.id, 'screenCut');
      const scored: { id: number; value: number }[] = [];
      const slotShare = targetBudget
        ? Math.max(1, Math.floor((discoveryBudget - (spent() - screeningStart)) / ((walk.length - slotPosition) * aims.length)))
        : Math.max(6, Math.floor((discoveryBudget - discovery) / (walk.length - slotPosition)));
      for (const row of ordered.slice(0, slotShare)) {
        if (outOfBudget()) break;
        await pace.breathe();
        discovery++;
        try {
          const trial = evalBuild(base, swapPatch(dataset, baseline.rb, slot, row.id, { refine, maxGrade }), dataset, monster, effects, searchWanted, more, aims[0].weight, countProcs);
          scored.push({ id: row.id, value: trial.metrics[rankMetric] ?? -Infinity });
          audit.reach(slot, row.id, 'bareCut');
        } catch { /* an incompatible candidate is not a recommendation */ }
      }
      screening[slot] = { eligible: ordered.length, tested: scored.length };
      scored.sort((a, b) => b.value - a.value);
      const ranked = scored.slice(0, candidatesPerSlot).map(row => row.id);
      // Preserve a representative of every enchant family, so bare damage cannot eliminate its potential.
      const families = new Set<string>();
      for (const row of scored) {
        const pools = enchantPoolsFor(dataset.items[row.id]);
        if (!pools?.some(pool => pool?.length)) continue;
        const family = JSON.stringify(pools);
        if (!families.has(family)) { families.add(family); if (!ranked.includes(row.id)) ranked.push(row.id); }
      }
      // Upgrades of the worn piece: the same script at a higher level (Soqueira Invernal → Vil Invernal) differs only in sockets and
      // enchants, which no script key shows, so the keyword search never offers it.
      const wornScript = worn > 0 ? JSON.stringify(dataset.items[worn]?.script ?? {}) : '';
      if (wornScript && wornScript !== '{}') {
        const wornLevel = dataset.items[worn]?.requiredLevel ?? 0;
        const siblings = dataset.itemIndex.search({ ...common, limit: 4000 }, baseline.rb.char).rows
          .filter((row) => row.id !== worn && !ranked.includes(row.id) && !banned.has(row.id) && (row.reqLv ?? 0) >= wornLevel
            && JSON.stringify(dataset.items[row.id]?.script ?? {}) === wornScript && dataset.items[row.id]?.attack === dataset.items[worn]?.attack)
          .sort((a, b) => (b.reqLv ?? 0) - (a.reqLv ?? 0)).slice(0, 3).map((row) => row.id);
        ranked.push(...siblings);
      }
      pools.set(slot, ranked);
      for (const id of ranked) audit.reach(slot, id, 'pooled');
      if ((maxGrade === undefined || canGradeItem(dataset.items[worn])) && worn > 0 && !banned.has(worn)) ranked.unshift(worn);
    }

    // A piece the build already wears can name a partner that completes a set (the Garra Primordial-LT
    // names the Bota Primordial-LT): that partner is a candidate for its own slot, whatever its own script says.
    if (combos && !candidates) {
      for (const key of ITEM_ID_KEYS) {
        const id = baseline.rb.model[key];
        if (typeof id !== 'number' || id <= 0) continue;
        for (const partner of partners.of(id)) {
          const slot = partners.slotOf(partner);
          if (slot && walk.includes(slot) && !pinned.has(slot) && eligible(partner, slot) && baseline.rb.model[slot] !== partner && !banned.has(partner) && !pools.get(slot)?.includes(partner)) { pools.get(slot)!.push(partner); audit.reach(slot, partner, 'pooled'); }
        }
      }
    }

    };
    if (!jobBudget && !execution) await discoverPools();

    interface Move { anchor: string; changes: [string, number][]; grades: Record<string, string> }
    /** One move per grade combination the cap allows; a new item never inherits the old item's grade. */
    const expandMove = (anchor: string, changes: [string, number][]): Move[] => {
      let variants: Record<string, string>[] = [{}];
      for (const [slot, item] of changes) {
        // Higher grades only add bonuses: measure the highest grade the caller allows.
        const grades = equipmentMode === 'current' || fieldLocks.has(`${slot}Grade`) ? [baseline.rb.model[`${slot}Grade`] ?? ''] : canGradeItem(dataset.items[item]) ? [maxGrade === 'none' ? '' : maxGrade ?? 'A']
          : [rb.model[slot] === item ? rb.model[`${slot}Grade`] ?? '' : ''];
        variants = variants.flatMap(v => grades.map(grade => ({ ...v, [slot]: grade })));
      }
      return variants.map(grades => ({ anchor, changes, grades }));
    };
    const movesFor = (anchor: string): Move[] => {
      const moves: Move[] = [];
      const seen = new Set<string>();
      const add = (changes: [string, number][]) => {
        for (const move of expandMove(anchor, changes)) {
          // The worn piece at its own refine and grade is the baseline: only worth a calculation when its sockets are searched.
          if (!complements && move.changes.every(([slot, item]) => rb.model[slot] === item && (refineFor(slot, item) === undefined || rb.model[`${slot}Refine`] === refineFor(slot, item))
            && move.grades[slot] === (rb.model[`${slot}Grade`] ?? ''))) continue;
          const id = move.changes.map(([slot, item]) => `${slot}:${item}:${move.grades[slot]}`).sort().join('|');
          if (!seen.has(id)) { seen.add(id); moves.push(move); }
        }
      };
      for (const item of [...new Set([...(complements && baseline.rb.model[anchor] ? [baseline.rb.model[anchor]] : []), ...(pools.get(anchor) ?? [])])]) {
        add([[anchor, item]]);
        if (!combos) continue;
        for (const partner of partners.of(item)) {
          const slot = partners.slotOf(partner);
          if (slot && slot !== anchor && walk.includes(slot) && !pinned.has(slot) && eligible(partner, slot) && !banned.has(partner)) add([[anchor, item], [slot, partner]]);
        }
        // A set of three or more pieces can pay only when worn whole: also try the item with every piece its set names (one per slot).
        const whole = new Map<string, number>([[anchor, item]]);
        for (const [slot, partner] of partners.wholeSet(item, (partner, slot) => slot !== anchor && walk.includes(slot) && !pinned.has(slot) && eligible(partner, slot) && !banned.has(partner))) if (slot !== anchor && partner !== item) whole.set(slot, partner);
        if (whole.size >= 3) add([...whole.entries()]);
      }

      return moves;
    };

    /** The ideal refine unless the caller capped it; pieces with no refine field are left alone. */
    const refineFor = (target: string, item: number): number | undefined => equipmentMode === 'current' || fieldLocks.has(`${target}Refine`) ? baseline.rb.model[`${target}Refine`] : searchRefineFor(rb, target, item, refine);
    const patchFor = (move: Move): BuildPatch => ({
      gear: Object.fromEntries(move.changes.flatMap(([target, id]) => [
        [target, id],
        ...(refineFor(target, id) !== undefined ? [[`${target}Refine`, refineFor(target, id)]] : []),
        // A new item is not automatically the old item's grade.
        ...(`${target}Grade` in rb.model || canGradeItem(dataset.items[id]) ? [[`${target}Grade`, move.grades[target]]] : []),
        ...keptSockets(dataset, rb, target, id).clear.map((key) => [key, null]),
      ])),
      options: Object.fromEntries(move.changes.flatMap(([target, id]) => rb.model[target] === id ? []
        : (ItemOptionMap.get(target as ItemTypeEnum) ?? []).map(index => [String(index), null]))),
    });

    let current = base;
    let value = baseValue;
    let metrics = baseline.metrics;
    let rb = baseline.rb;

    // Goal: hard constraints and `require` stay filters; the goal is a ranking (see `compareStanding`). Without goal rules none of this runs.
    // What the running stage may still spend: the search stops at `budget`, the socket pass at the full budget (legacy mode gives it its own allowance).
    const stageRoom = () => Math.min(jobBudget?.remainingSearch ?? Infinity, phase === 'socket' && !unified ? Infinity : (phase === 'socket' ? requestedBudget : budget) - spent());
    const standingFor = (patch: BuildPatch | undefined, tried: { metrics: Metrics }, objectiveValue: number, mandatory = false): RankedStanding & { complete?: boolean } => {
      if (!goalOn) return { feasible: true, worst: 0, total: 0, value: objectiveValue };
      // The objective can be a weighted aggregate. Goal rules, including the damage margin,
      // must instead use each target's own metrics, including the first target.
      let complete = true;
      let firstMetrics = tried.metrics;
      if (more.length) {
        if (!mandatory && stageRoom() <= 0) { sideSkipped++; complete = false; firstMetrics = {}; }
        else {
          try { firstMetrics = evalBuild(current, patch, dataset, monster, effects, goalWanted, [], 1, countProcs).metrics; }
          catch { complete = false; firstMetrics = {}; }
        }
      }
      const readings: TargetReading[] = [{ monsterId: aims[0].id, hp: monster.stats?.health, metrics: firstMetrics }];
      // Each other target is read on its own (a weighted average would hide a failing one) and each fresh read spends the budget. A stage
      // with no budget left reads no more: the target stays unreadable (the worst gap) and the candidate cannot win. Only the baseline is mandatory.
      for (const aim of aims.slice(1)) {
        if (!mandatory && stageRoom() <= 0) {
          sideSkipped++; complete = false;
          readings.push({ monsterId: aim.id, metrics: {} });
          continue;
        }
        const before = memo.misses;
        try {
          readings.push({ monsterId: aim.id, hp: aim.monster.stats?.health, metrics: evalBuild(current, patch, dataset, aim.monster, effects, goalWanted, [], 1, countProcs).metrics });
        } catch { complete = false; readings.push({ monsterId: aim.id, metrics: {} }); }
        sideFresh += memo.misses - before;
      }

      return { ...goalStanding(readings, goal), value: objectiveValue, complete };
    };
    let standing: RankedStanding = standingFor(undefined, baseline, baseValue, true);
    const goalTrace = { startedFeasible: standing.feasible, firstFeasible: standing.feasible ? { evaluations: spent(), unique: memo.misses, phase: 'baseline' as string } : undefined };
    // A constraint the base already breaks cannot be repaired by the search; only a new violation makes a candidate illegal.
    const inheritedViolations = new Set(constraints ? constraintViolations(constraints, dataset, baseline.rb.model, baseline.rb.model, effects).map((violation) => `${violation.code}:${violation.message}`) : []);
    const lawful = (model: Parameters<typeof constraintViolations>[3]) => !constraints || constraintViolations(constraints, dataset, baseline.rb.model, model, effects).every((violation) => inheritedViolations.has(`${violation.code}:${violation.message}`));
    /** Whether `candidate` replaces what the search holds: the objective alone without a goal, the lexicographic order with one. */
    const takes = (candidate: Chosen) => (!(jobBudget || execution?.onCheckpoint) || (candidate.standing as RankedStanding & { complete?: boolean }).complete !== false)
      && (goalOn ? improvesStanding(candidate.standing, standing) : candidate.value > value * 1.001);
    const ahead = (candidate: Chosen, incumbent: Chosen | null) => !incumbent || (goalOn ? compareStanding(candidate.standing, incumbent.standing) > 0 : candidate.value > incumbent.value);
    let changes: BuildPatch = { gear: {} };
    const steps: Record<string, unknown>[] = [];
    /** For each slot, how its alternatives scored the last time the slot was evaluated: what lost, and by how much. */
    const considered = new Map<string, { to: [string, number][]; grades: Record<string, string>; value: number; against: number }[]>();
    let exhausted = false;
    let tunedSlots = 0;
    const slotCoverage = new Map<string, { available: number; measured: number }>();

    type Chosen = { move: Move; patch: BuildPatch; value: number; metrics: Metrics; rb: ResolvedBuild; standing: RankedStanding };
    let lastCheckpoint: Record<string, any> | undefined;
    let checkpointBaseline: FeasibilityReport | undefined;
    const verifiedCheckpoint = (patch: BuildPatch | undefined, nextMetrics: Metrics, nextRb: ResolvedBuild) => {
      if (!jobBudget && !execution?.onCheckpoint) return true;
      try {
        const build = patch ? applyPatch(current, patch) : current;
        const wantedForCheck = [...new Set<Metric>([...judgedMetrics(goal, rules), objective])];
        const check = jobBudget ? evalBuild : evalFresh;
        const readings: TargetReading[] = aims.map(aim => ({ monsterId: aim.id, name: aim.monster.name, hp: aim.monster.stats?.health,
          metrics: check(current, patch, dataset, aim.monster, effects, wantedForCheck, [], 1, countProcs).metrics }));
        if (readings.some(reading => reading.metrics[objective] === undefined || !meets(reading.metrics, rules))) return false;
        const report = judgeFeasibility({ dataset, base, build, goal, constraints, effects, require: rules, readings });
        if (report.status === 'invalid' || report.targets.some(target => target.status === 'unknown')) return false;
        if (!patch && current === base) checkpointBaseline = report;
        const nextPatch = patch ? applyPatch(changes, patch) : changes;
        lastCheckpoint = { objective, baseline: roundMetrics(baseline.metrics, shown), final: roundMetrics(nextMetrics, shown),
          deltaPct: Object.fromEntries(shown.map(key => [key, deltaPct(nextMetrics[key], baseline.metrics[key])])),
          patch: nextPatch, share: shareOf(nextRb, aims[0].id), feasibility: { ...(checkpointBaseline ? { baseline: checkpointBaseline } : {}), final: report },
          solves: spent(), budgetUsage: { stoppedBy: 'cancelled', stoppedReasons: ['cancelled'],
            engineCalls: jobBudget?.calls ?? Object.values(ledger).reduce((sum, row) => sum + row.engineCalls, 0), hardTotalLimit: !!jobBudget } };
        return true;
      } catch { return false; }
    };
    const publishCheckpoint = () => { if (lastCheckpoint) { try { execution?.onCheckpoint?.(lastCheckpoint); } catch { /* notification is optional */ } } };
    const accept = (best: Chosen) => {
      if (!verifiedCheckpoint(best.patch, best.metrics, best.rb)) return false;
      checkpoints.push({ spent: spent(), phase, value: best.value });
      if (best.standing.feasible && !goalTrace.firstFeasible) goalTrace.firstFeasible = { evaluations: spent(), unique: memo.misses, phase };
      standing = best.standing;
      const swaps = best.move.changes.map(([target, id]) => {
        const from = rb.model[target];
        const { dropped } = keptSockets(dataset, rb, target, id);

        return {
          slot: target,
          from: from ? itemLabel(dataset, from, rb.model[`${target}Grade`]) : null,
          to: itemLabel(dataset, id, best.move.grades[target]),
          ...(dropped.length ? { dropped } : {}),
        };
      });
      steps.push({
        ...(swaps.length > 1 ? { combo: swaps } : swaps[0]),
        kind: best.move.changes.every(([target, id]) => rb.model[target] === id)
          ? best.move.changes.some(([target]) => best.patch.gear?.[`${target}Refine`] !== undefined && best.patch.gear[`${target}Refine`] !== rb.model[`${target}Refine`]
            || best.patch.gear?.[`${target}Grade`] !== undefined && best.patch.gear[`${target}Grade`] !== rb.model[`${target}Grade`]) ? 'refinoGrau' : 'ajuste' : 'troca',
        gainPct: deltaPct(best.value, value),
        totalPct: deltaPct(best.value, baseValue),
      });
      current = applyPatch(current, best.patch);
      changes = applyPatch(changes, best.patch);
      value = best.value;
      metrics = best.metrics;
      rb = best.rb;
      publishCheckpoint();
      return true;
    };

    // The build only changes when a move is accepted. A slot already searched against the current build, and a combined
    // move already solved against it from another slot, would give the same numbers again: skip them (exact, not a cut).
    let version = 0;
    const searchedAt = new Map<string, number>();
    const solvedMoves = new Set<string>();
    const moveKey = (move: Move) => move.changes.map(([slot, item]) => `${slot}:${item}:${move.grades[slot]}`).sort().join('|');

    // Strict mode: the MVP cards the build already wears come out before anything is compared, so the answer cannot keep one. The
    // round that tunes the worn pieces then searches the emptied sockets with the MVP cards banned. A locked piece cannot be changed,
    // so an MVP card on it makes the request impossible and it is said so, not quietly ignored.
    if (strictMvp) {
      const wornMvp = ITEM_ID_KEYS.filter((key) => MVP_CARD_IDS.has(rb.model[key]));
      const owner = (field: string) => EQUIPMENT_SLOTS.find((descriptor) => (descriptor.cardFields as readonly string[]).includes(field))?.key;
      const blocked = wornMvp.filter((field) => locked.has(String(owner(field))) || fieldLocks.has(field));
      if (blocked.length) throw new Error(`strictMvp: ${blocked.map((field) => `${dataset.items[rb.model[field]]?.name} (${owner(field)})`).join(', ')} está em peça travada (lock) e é carta de MVP. Destrave o slot ou use excludeMvpCards.`);
      if (wornMvp.length) {
        const patch: BuildPatch = { gear: Object.fromEntries(wornMvp.map((field) => [field, null])) };
        const start = evalFresh(current, patch, dataset, monster, effects, wanted, more, aims[0].weight, countProcs);
        const startValue = start.metrics[objective];
        if (startValue === undefined) throw new Error('strictMvp: a build sem as cartas de MVP não produz o objetivo.');
        steps.push({ kind: 'semMvp', mvp: wornMvp.map((field) => `${dataset.items[rb.model[field]]?.name} (${field})`), gainPct: deltaPct(startValue, value), note: 'Cartas de MVP retiradas (strictMvp); os soquetes são procurados de novo sem elas.' });
        current = applyPatch(current, patch);
        changes = applyPatch(changes, patch);
        value = startValue;
        metrics = start.metrics;
        rb = start.rb;
        // The incumbent and its goal standing must describe the same MVP-free build.
        standing = standingFor(undefined, start, startValue, true);
        goalTrace.startedFeasible = standing.feasible;
        goalTrace.firstFeasible = standing.feasible ? { evaluations: spent(), unique: memo.misses, phase: 'baseline' } : undefined;
      }
    }

    verifiedCheckpoint(undefined, metrics, rb);
    publishCheckpoint();
    if (jobBudget) jobBudget.shouldStop = () => execution?.signal?.aborted ? 'cancelled' : pace.timeUp() ? 'time' : undefined;
    if (jobBudget || execution) await discoverPools();

    // Round -1 tunes what the build already wears (best cards, enchants and catalogued rolls) before anything is compared with it:
    // otherwise a worn piece the link left bare loses to a replacement that the walk happened to reach first.
    let valueAfterTuning: number | undefined;
    const progressive = exploration === 'progressive';
    // Survey scores are gains over the incumbent at that slot, not absolute scores
    // from different build versions (which would systematically favor later slots).
    const promise = new Map<string, { feasible: number; worst: number; total: number; value: number }>();
    for (let round = progressive ? -2 : complements ? -1 : 0; round < rounds && !exhausted; round++) {
      if (progressive && round === -1) continue;
      const survey = round === -2;
      const tuning = round === -1;
      if (!tuning) valueAfterTuning ??= value;
      let improved = false;
      const orderedWalk = progressive && !survey ? [...walk].sort((a, b) => {
        const x = promise.get(a), y = promise.get(b);
        return x && y ? y.feasible - x.feasible || y.worst - x.worst || y.total - x.total || y.value - x.value : x ? -1 : y ? 1 : 0;
      }) : walk;
      for (const [slotIndex, slot] of orderedWalk.entries()) {
        if (searchedAt.get(slot) === version) continue;
        // Discovery (35%) and tuning what is worn (40% more) leave a quarter of the calculations for the walk: a short budget spent
        // on the sockets of the current pieces never looks at a replacement. What was not reached is reported in `coverage`.
        if (tuning && spent() >= Math.floor(plan * 0.75)) break;
        let best: Chosen | null = null;
        const seen: { to: [string, number][]; grades: Record<string, string>; value: number; against: number }[] = [];
        if (!tuning) considered.set(slot, seen);
        const moves = tuning ? movesFor(slot).filter((move) => move.changes.length === 1 && move.changes[0][1] === rb.model[slot]) : movesFor(slot);
        if (!moves.length) continue;
        if (tuning) tunedSlots++;
        const remainingSlots = walk.length - slotIndex + (rounds - round - 1) * walk.length;
        const shareAt = (budgetFor: number) => Math.max(0, Math.floor((budgetFor - spent()) / Math.max(1, remainingSlots)));
        const surveyCost = Math.max(1, aims.length * (goalOn ? 2 : 1) - (goalOn && aims.length === 1 ? 1 : 0));
        const share = survey ? Math.max(surveyCost, Math.floor((budget - spent()) * 0.5 / (walk.length - slotIndex))) : shareAt(plan);
        const localEnd = survey ? Math.min(budget, spent() + share) : budget;
        // Three stages, so every candidate is judged with the same care as the piece it competes with: all of them bare, a quick
        // search of sockets and rolls for the best dozen, the full search for the best few. A small even share for each candidate
        // (what this used to give) cannot find the right enchant among eight, and the worn piece, which had the full search, won.
        const quickEffort = tuning ? 0 : Math.max(4, Math.min(8, Math.floor(shareAt(effortParts?.quick ?? plan) / (2 * Math.max(1, Math.min(12, moves.length))))));
        const fullEffort = Math.max(0, tuning ? share - 1 : effortParts?.fullFixed ?? Math.floor(shareAt(effortParts?.full ?? plan) / 3));
        const solveFor = (candidatePatch: BuildPatch) => {
          if (survey && spent() + aims.length > localEnd) return null;
          if (outOfBudget()) { exhausted = true; return null; }
          for (const [key, value] of Object.entries(candidatePatch.gear ?? {})) audit.tryField(key, value);
          try { return evalBuild(current, candidatePatch, dataset, monster, effects, searchWanted, more, aims[0].weight, countProcs); } catch { return null; }
        };
        type Tried = ReturnType<typeof evalBuild>;
        const entries: { move: Move; patch: BuildPatch; tried: Tried; fields: BuildPatch[][] }[] = [];
        // Discovery (measuring every candidate bare) may take at most half of the slot's share, so a long list of candidates cannot
        // leave nothing for the sockets of the ones that matter. What the cap leaves unmeasured is reported in `coverage`.
        const discoveryCap = survey ? Math.max(1, Math.floor(share / surveyCost)) : tuning ? Infinity : Math.max(12, Math.floor(shareAt(effortParts?.discoveryCap ?? plan) / 2));
        let discovered = 0;
        let selectedCount = 0;
        phase = 'discovery';
        for (const move of moves) {
          await pace.breathe();
          const key = moveKey(move);
          if (solvedMoves.has(key)) continue;
          if (outOfBudget()) { exhausted = true; break; }
          if (discovered >= discoveryCap) break;
          discovered++;
          discovery++;
          if (!survey) solvedMoves.add(key);
          for (const [target, item] of move.changes) audit.reach(target, item, 'evaluated');
          try {
            const patch = patchFor(move);
            const tried = evalBuild(current, patch, dataset, monster, effects, searchWanted, more, aims[0].weight, countProcs);
            entries.push({ move, patch, tried, fields: complements ? move.changes.flatMap(([target, id]) => complementsFor(target, id)) : [] });
          } catch {
            /* a candidate that does not resolve is simply not a candidate */
          }
        }
        phase = 'search';
        if (!tuning) slotCoverage.set(slot, { available: moves.length, measured: Math.max(slotCoverage.get(slot)?.measured ?? 0, entries.length) });
        const valueOf = (entry: { tried: Tried }) => entry.tried.metrics[rankMetric] ?? -Infinity;
        const refineEntry = (entry: (typeof entries)[number], effort: number) => {
          if (effort <= 0 || !entry.fields.length) return;
          const coverage = Math.max(48, entry.fields.reduce((sum, field) => sum + field.length, 0) * 2);
          const refined = searchComplements({ patch: entry.patch, result: entry.tried }, entry.fields, rankMetric, solveFor, Math.min(effort, coverage));
          entry.patch = refined.patch;
          entry.tried = refined.result;
        };
        if (complements && !exhausted && !survey) {
          entries.sort((x, y) => valueOf(y) - valueOf(x));
          // A bare score cannot compare different enchant families. Give the best representative
          // of each family a socket search before allowing damage ranking to prune it.
          const withFamilies = (ranked: typeof entries, limit: number) => {
            const selected = ranked.slice(0, limit);
            const families = new Set<string>();
            for (const entry of ranked) {
              const family = JSON.stringify(entry.move.changes.map(([, id]) => enchantPoolsFor(dataset.items[id]) ?? []));
              if (families.has(family)) continue;
              families.add(family);
              if (!selected.includes(entry)) selected.push(entry);
            }
            return selected;
          };
          if (!tuning) {
            // Pieces with sockets first: a bare tie says nothing about them.
            const withSockets = entries.filter((entry) => entry.fields.length);
            for (const entry of withFamilies(withSockets, 12)) { await pace.breathe(); refineEntry(entry, quickEffort); }
            entries.sort((x, y) => valueOf(y) - valueOf(x));
          }
          const finalists = entries.filter((candidate) => candidate.fields.length);
          const selected = tuning ? finalists.slice(0, 1) : withFamilies(finalists, 3);
          selectedCount = selected.length;
          const effort = tuning ? fullEffort : Math.floor(fullEffort * 3 / Math.max(1, selected.length));
          for (const entry of selected) { await pace.breathe(); refineEntry(entry, effort); }
        }
        // With a rotation the ranking above used the chosen skill's DPS (a third of the cost); only the best few are measured on
        // the real objective, and only those can be accepted.
        let contenders = entries;
        if (proxy) {
          entries.sort((x, y) => valueOf(y) - valueOf(x));
          contenders = [];
          for (const [rank, entry] of entries.slice(0, tuning ? 1 : 3).entries()) {
            // The leader of the proxy ranking is measured on the real objective even when the budget is spent (one calculation): stopping
            // here would throw away the best candidate found so far.
            if (outOfBudget()) { exhausted = true; if (rank > 0) break; }
            try { entry.tried = evalBuild(current, entry.patch, dataset, monster, effects, wanted, more, aims[0].weight, countProcs); contenders.push(entry); } catch { /* not a candidate */ }
          }
        }
        for (const entry of contenders) {
          const candidate = entry.tried.metrics[objective];
          if (candidate === undefined || !meets(entry.tried.metrics, rules) || !lawful(entry.tried.rb.model)) continue;
          seen.push({ to: entry.move.changes, grades: entry.move.grades, value: candidate, against: value });
          const chosen: Chosen = { move: entry.move, patch: entry.patch, value: candidate, metrics: entry.tried.metrics, rb: entry.tried.rb, standing: standingFor(entry.patch, entry.tried, candidate) };
          if (jobBudget && (chosen.standing as RankedStanding & { complete?: boolean }).complete === false) continue;
          if (ahead(chosen, best)) best = chosen;
        }
        // 0,1% is the floor: below it the "gain" is rounding in the engine, and the walk would chase noise.
        if (best && survey) promise.set(slot, {
          feasible: Number(best.standing.feasible) - Number(standing.feasible),
          worst: standing.worst - best.standing.worst,
          total: standing.total - best.standing.total,
          value: (best.value - value) / Math.max(1, Math.abs(value)),
        });
        if (!exhausted && !tuning && !survey) searchedAt.set(slot, version);
        const before = value;
        const accepted = !!best && takes(best) && accept(best);
        slotLog.push({ round, slot, spent: spent(), share, quick: quickEffort, full: fullEffort, discoveryCap: tuning ? null : discoveryCap, moves: moves.length, discovered, selected: selectedCount, best: best ? JSON.stringify(best.move.changes) : null, bestValue: best?.value ?? null, before, accepted });
        if (accepted) {
          improved = true; version++; solvedMoves.clear();
          // Raising refine or grade of the worn piece stays `refinoGrau`: folding it into `ajuste` hid it from gainByKind.
          if (tuning) { steps[steps.length - 1]['atual'] = true; if (steps[steps.length - 1]['kind'] !== 'refinoGrau') steps[steps.length - 1]['kind'] = 'ajuste'; }
        }
        if (exhausted) break;
      }
      if (!improved && !tuning && !survey) break;
    }
    valueAfterTuning ??= value;
    phase = 'search';

    // Pairs the user names: the best few candidates of each slot, every combination, applied only if both together beat the build.
    const PAIR_TOP = 4;
    for (const [first, second] of pairs) {
      if (exhausted) break;
      const top = (slot: string) => (pools.get(slot) ?? []).filter(id => id !== rb.model[slot]).slice(0, PAIR_TOP);
      let best: Chosen | null = null;
      search: for (const a of top(first)) for (const b of top(second)) for (const move of expandMove(first, [[first, a], [second, b]])) {
        await pace.breathe();
        if (outOfBudget()) { exhausted = true; break search; }
        try {
          const patch = patchFor(move);
          const tried = evalBuild(current, patch, dataset, monster, effects, wanted, more, aims[0].weight, countProcs);
          const candidate = tried.metrics[objective];
          if (candidate !== undefined && meets(tried.metrics, rules) && lawful(tried.rb.model)) {
            const chosen: Chosen = { move, patch, value: candidate, metrics: tried.metrics, rb: tried.rb, standing: standingFor(patch, tried, candidate) };
            if (ahead(chosen, best)) best = chosen;
          }
        } catch { /* not a candidate */ }
      }
      if (best && takes(best)) accept(best);
    }

    // Last pass over the sockets. The search ranks cards and enchants by the script keys it expects to matter and tries the best
    // few; a card that wins for a reason the ranking does not see (Carta Derreting scales with HP) is never tried, and the answer
    // keeps a worse one. So the build it ends with is checked field by field against every legal card and enchant, in the time
    // the search left, with its own allowance so a long walk cannot starve it.
    const polish = { fields: 0, total: 0, tried: 0, improved: 0, goalBlocked: 0 };
    const polishFrom = memo.misses;
    const valueBeforeSocket = value;
    const spentBeforeSocket = spent();
    let fieldTimeCuts = 0;
    phase = 'socket';
    if (complements) {
      const polishPace = pace;
      const polishEnd = Date.now() + pace.remainingMs();
      const relevant = new Set(relevantKeys(baseline.solved.calc, aims.map((aim) => aim.monster)));
      const score = (id: number) => Object.keys(dataset.items[id]?.script ?? {}).filter((key) => relevant.has(key) || key.startsWith('chance__')).length;
      const touchedSlots = new Set<string>();
      // The best few candidates the first pass measured for each field: a change elsewhere can only reorder what was already close.
      const near = new Map<string, number[]>();
      for (let pass = 0; pass < 2; pass++) {
        if (pass === 1) secondPass = { startedWith: value, uniqueBefore: memo.misses, startedAt: Date.now() };
        let changed = false;
        // Every socket gets an equal share of what is left, so the first slots cannot spend the allowance (a weapon has hundreds of
        // legal cards) and leave the garment and the boots unchecked.
        const fields = walk.filter((slot) => pass === 0 || socketRecheck !== 'touched' || touchedSlots.has(slot)).flatMap((slot) => (rb.model[slot] > 0 ? socketOptions(dataset, slot, rb.model[slot]).filter((option) => !fieldLocks.has(option.field)).map((option) => ({ slot, option })) : []));
        if (pass === 0) polish.total = fields.length;
        for (const [position, { slot, option }] of fields.entries()) {
          if ((execution?.signal?.aborted && stopFor('cancelled')) || (jobBudget && jobBudget.remainingSearch <= 0 && stopFor('engine-budget')) || (polishPace.timeUp() && stopFor('time:socket')) || (unified && outOfTotalBudget())) break;
          const itemId = rb.model[slot];
          if (!(itemId > 0) || !socketOptions(dataset, slot, itemId).some((entry) => entry.field === option.field)) continue;
          const fieldEnd = Date.now() + Math.max(250, (polishEnd - Date.now()) / (fields.length - position));
          polish.fields++;
          const triedBefore = polish.tried;
          const current_ = (rb.model as unknown as Record<string, number | undefined>)[option.field];
          let best: { id: number; ranked: number } | undefined;
          const fieldKey = `${slot}.${option.field}`;
          const ordered = option.ids.filter((id) => id !== current_ && !banned.has(id)).sort((a, b) => score(b) - score(a) || a - b);
          const candidates = pass > 0 && socketRecheck === 'near' && !touchedSlots.has(slot) && near.has(fieldKey) ? ordered.filter((id) => near.get(fieldKey)!.slice(0, NEAR_RUNNERS_UP).includes(id)) : ordered;
          const measuredHere: { id: number; ranked: number }[] = [];
          for (const id of candidates) {
            if ((execution?.signal?.aborted && stopFor('cancelled')) || (jobBudget && jobBudget.remainingSearch <= 0 && stopFor('engine-budget')) || (polishPace.timeUp() && stopFor('time:socket')) || (Date.now() > fieldEnd && ++fieldTimeCuts) || (unified && outOfTotalBudget())) break;
            await polishPace.breathe();
            const patch: BuildPatch = { gear: { [option.field]: id } };
            if (option.kind === 'enchant') {
              const item = dataset.items[itemId];
              const enchants = (EQUIPMENT_SLOTS.find((entry) => entry.key === slot)?.enchantFields ?? []).map((field) => (field === option.field ? id : (rb.model as unknown as Record<string, number | undefined>)[field ?? ''])).filter((enchantId): enchantId is number => !!enchantId && enchantId > 0).map((enchantId) => dataset.items[enchantId]);
              if (enchantCombinationError(item, enchants)) continue;
            }
            polish.tried++;
            audit.tryField(option.field, id);
            try {
              // Scanned without the proc average (it doubles the cost of a build with a proc); the winner is measured in full below.
              const tried = measured(true, () => memo.evaluate(current, patch, dataset, monster, effects, searchWanted, more, aims[0].weight, false, jobBudget, constraints?.forbiddenEffects));
              const ranked = tried.metrics[rankMetric];
              if (ranked !== undefined) measuredHere.push({ id, ranked });
              if (ranked !== undefined && (!best || ranked > best.ranked)) best = { id, ranked };
            } catch { /* not a candidate */ }
          }
          if (pass === 0) near.set(fieldKey, measuredHere.sort((a, b) => b.ranked - a.ranked).map((entry) => entry.id));
          const logged = { slot, field: option.field, candidates: candidates.length, tried: polish.tried - triedBefore, winnerRank: best ? candidates.indexOf(best.id) : null, gainPct: null as number | null, firstPassRank: pass > 0 && best ? (near.get(fieldKey)?.indexOf(best.id) ?? -1) + 1 : null };
          socketLog.push(logged);
          if (!best) continue;
          const patch: BuildPatch = { gear: { [option.field]: best.id } };
          if (targetBudget && spent() + aims.length > requestedBudget) break;
          let full: ReturnType<typeof evalBuild>;
          try { full = evalBuild(current, patch, dataset, monster, effects, wanted, more, aims[0].weight, countProcs); } catch { continue; }
          const candidate = full.metrics[objective];
          if (candidate === undefined || !meets(full.metrics, rules) || !lawful(full.rb.model)) continue;
          const chosen: Chosen = { move: { anchor: slot, changes: [[slot, itemId]], grades: { [slot]: (rb.model as unknown as Record<string, string>)[`${slot}Grade`] ?? '' } }, patch, value: candidate, metrics: full.metrics, rb: full.rb, standing: standingFor(patch, full, candidate) };
          if (!takes(chosen)) {
            // The field's best by DPS was refused; with a goal, count the ones the goal refused (the ranking above is still by DPS).
            if (goalOn && candidate > value * 1.001) polish.goalBlocked++;
            continue;
          }
          if (!accept(chosen)) continue;
          steps[steps.length - 1]['kind'] = 'ajuste';
          steps[steps.length - 1]['polish'] = `${option.field}: ${dataset.items[best.id]?.name}`;
          polish.improved++;
          touchedSlots.add(slot);
          logged.gainPct = steps[steps.length - 1]['gainPct'] as number | null;
          changed = true;
        }
        if (!changed) break;
      }
    }

    const polishEndedAt = Date.now();
    const polishEndedMisses = memo.misses;
    polishFresh = unified ? 0 : memo.misses - polishFrom;
    const valueAfterSocket = value;
    phase = 'levelCheck';

    // The walk compares everything at the ideal refine and grade. A piece can lose to the worn one at the level the player has
    // today and win once both are raised (a better enchant, a bonus that unlocks at a grade), or the other way round: for the
    // slots that changed, and the best runner-up, measure both levels against the worn piece, each tuned the same way.
    const levelCheck: Record<string, unknown>[] = [];
    if (levelChecks && complements) {
      const original = baseline.rb.model as Record<string, any>;
      const levelBudget = 12;
      const gradeIdeal = (id: number) => (canGradeItem(dataset.items[id]) ? (maxGrade === undefined ? 'A' : maxGrade === 'none' ? '' : maxGrade) : undefined);
      /** `base` with `id` in `slot` at the player's current refine and grade ('now') or at the ideal ones, sockets and rolls tuned. */
      const valueAt = (slot: string, id: number, level: 'now' | 'ideal'): number | undefined => {
        if (outOfTotalBudget()) { exhausted = true; return undefined; }
        const worn = original[slot] === id;
        const refineTo = level === 'now' ? original[`${slot}Refine`] : refineFor(slot, id);
        const gradeTo = level === 'now' ? (canGradeItem(dataset.items[id]) ? original[`${slot}Grade`] ?? '' : undefined) : gradeIdeal(id);
        const patch: BuildPatch = {
          gear: Object.fromEntries([
            ...(worn ? [] : [[slot, id], ...keptSockets(dataset, baseline.rb, slot, id).clear.map((key) => [key, null])]),
            ...(refineTo !== undefined && `${slot}Refine` in original ? [[`${slot}Refine`, refineTo]] : []),
            ...(gradeTo !== undefined && (`${slot}Grade` in original || canGradeItem(dataset.items[id])) ? [[`${slot}Grade`, gradeTo]] : worn ? [] : [[`${slot}Grade`, '']]),
          ]),
          ...(worn ? {} : { options: Object.fromEntries((ItemOptionMap.get(slot as ItemTypeEnum) ?? []).map((index) => [String(index), null])) }),
        };
        try {
          const first = evalBuild(base, patch, dataset, monster, effects, wanted, more, aims[0].weight, countProcs);
          const tuned = searchComplements({ patch, result: first }, complementsFor(slot, id), objective, (candidatePatch) => {
            if (outOfTotalBudget()) { exhausted = true; return null; }
  try { return evalBuild(base, candidatePatch, dataset, monster, effects, wanted, more, aims[0].weight, countProcs); } catch { return null; }
          }, levelBudget);
          return tuned.result.metrics[objective];
        } catch { return undefined; }
      };
      const changedSlots = walk.filter((slot) => rb.model[slot] !== original[slot]);
      for (const slot of changedSlots) {
        await pace.breathe();
        const worn = original[slot] as number;
        const rivals = [rb.model[slot] as number, ...[...(considered.get(slot) ?? [])]
          .filter((row) => row.to.length === 1 && row.to[0][1] !== worn && row.to[0][1] !== rb.model[slot])
          .sort((a, b) => b.value - a.value).map((row) => row.to[0][1])].filter((id, index, all) => id > 0 && all.indexOf(id) === index).slice(0, 3);
        const wornNow = worn > 0 ? valueAt(slot, worn, 'now') : baseline.metrics[objective];
        const wornIdeal = worn > 0 ? valueAt(slot, worn, 'ideal') : baseline.metrics[objective];
        if (wornNow === undefined || wornIdeal === undefined) continue;
        const rows = rivals.flatMap((id) => {
          const now = valueAt(slot, id, 'now');
          const ideal = valueAt(slot, id, 'ideal');
          if (now === undefined || ideal === undefined) return [];
          const nowPct = deltaPct(now, wornNow);
          const idealPct = deltaPct(ideal, wornIdeal);
          const better = (pct: number | null) => (pct ?? 0) > 0.1;
          return [{ item: itemLabel(dataset, id), now: nowPct, evolved: idealPct,
            verdict: better(nowPct) && better(idealPct) ? 'melhor nos dois níveis' : !better(nowPct) && better(idealPct) ? 'só vence evoluída' : better(nowPct) ? 'vence agora, perde evoluída' : 'não vence' }];
        });
        if (rows.length) levelCheck.push({ slot, worn: worn > 0 ? itemLabel(dataset, worn) : null, rows });
      }
    }

    // The search is over: what the profiles, targets and reports below calculate is not part of what the budget paid for.
    if (pace.timeUp()) stopFor('time');
    const searchedCalcs = spent();
    const missesAtSearchEnd = memo.misses;
    phase = 'report';

    // A hard-budget or cancelled job returns only the complete, independently judged incumbent.
    // Optional explanatory reports can cost unbounded proc/target evaluations and are omitted.
    if (jobBudget || execution?.signal?.aborted) {
      if (!lastCheckpoint) throw new Error('Nenhuma build completa e verificada foi encontrada antes da interrupção ou do orçamento.');
      const reason = execution?.signal?.aborted ? 'cancelled' : stopCause ?? (jobBudget && (jobBudget.exhausted || jobBudget.remainingSearch <= 0) ? 'engine-budget' : 'completed');
      const searchable = walk.filter(slot => (pools.get(slot)?.length ?? 0) > 0);
      const unreached = searchable.filter(slot => !slotCoverage.has(slot));
      const partial = [...slotCoverage].filter(([, entry]) => entry.measured < entry.available);
      return {
        ...lastCheckpoint, objective, baseline: roundMetrics(baseline.metrics, shown), final: roundMetrics(metrics, shown),
        patch: changes, share: shareOf(rb, aims[0].id), mvpPolicy, steps, solves: searchedCalcs,
        ...(reason !== 'completed' ? { stopped: `Busca interrompida: ${reason}.` } : {}),
        coverage: { complete: reason === 'completed' && !unreached.length && !partial.length && (!complements || polish.fields >= polish.total),
          slots: { searched: searchable.length - unreached.length, total: searchable.length, ...(unreached.length ? { notReached: unreached } : {}) },
          candidates: { measured: [...slotCoverage.values()].reduce((sum, entry) => sum + entry.measured, 0), available: [...slotCoverage.values()].reduce((sum, entry) => sum + entry.available, 0) } },
        ...(goalOn ? { goalSearch: { feasible: standing.feasible, startedFeasible: goalTrace.startedFeasible,
          ...(goalTrace.firstFeasible ? { firstFeasible: goalTrace.firstFeasible } : {}),
          ...(standing.feasible ? {} : { bestGap: { worst: round(standing.worst, 4), total: round(standing.total, 4) } }),
          stoppedBy: reason, stoppedReasons: reason === 'completed' ? [] : [reason], evaluations: { counted: searchedCalcs, unique: memo.completed } } } : {}),
        budgetUsage: { mode: budgetMode, semantics: 'engine-calls-total', requested: maxEngineCalls ?? null,
          effectiveLimit: maxEngineCalls ?? null, counted: searchedCalcs, cacheHits: memo.hits, cacheMisses: memo.misses,
          completedEvaluations: memo.completed, incompleteEvaluations: memo.misses - memo.completed,
          uncachedEvaluations: Object.values(ledger).reduce((sum, row) => sum + row.uncached, 0),
          engineCalls: jobBudget?.calls ?? Object.values(ledger).reduce((sum, row) => sum + row.engineCalls, 0),
          phases: ledger, feasibilityVerificationCalls: 0, reservedVerificationCalls: jobBudget?.reserved ?? 0,
          stoppedBy: reason, stoppedReasons: reason === 'completed' ? [] : [reason], hardTotalLimit: !!jobBudget },
        ...(instrument ? { budgetReport: { phases: ledger, phaseEngineMs, stoppedReason: reason, wallClockMs: Date.now() - startedAt } } : {}),
        __jobBudget: jobBudget,
        candidateIds: Object.fromEntries(pools),
      };
    }


    // Both kinds of build side by side: a piece can win the opening and lose the long fight.
    const profiles = Object.fromEntries((['sustained', 'burst'] as const).map((name) => {
      const metric = profileObjectives[name];
      try {
        const before = evalBuild(base, undefined, dataset, monster, effects, [metric]).metrics[metric];
        const after = evalBuild(current, undefined, dataset, monster, effects, [metric]).metrics[metric];
        return [name, compact({ metric, baseline: before === undefined ? undefined : round(before, 2), final: after === undefined ? undefined : round(after, 2), deltaPct: deltaPct(after, before) })];
      } catch { return [name, { metric }]; }
    }));

    // What the ranking cannot see on its own: a target without defenses, an objective that ignores crits, an ASPD potion left out.
    const context = damageContext(baseline.solved.calc);
    const defendedCheck = isUndefended(context.target) ? CHECK_DUMMIES.flatMap((id) => {
      try {
        const dummy = resolveTarget(dataset, id).monster;
        const before = evalBuild(base, undefined, dataset, dummy, effects, [objective]).metrics[objective];
        const after = evalBuild(current, undefined, dataset, dummy, effects, [objective]).metrics[objective];
        return [compact({ target: dummy.name, id, baseline: before === undefined ? undefined : round(before, 2), final: after === undefined ? undefined : round(after, 2), deltaPct: deltaPct(after, before) })];
      } catch { return []; }
    }) : undefined;
    const objectiveNote = objective === 'max'
      ? '`max` é o golpe máximo, sem média de crítico nem de acerto: builds que dependem de crítico aparecem erradas. Prefira `dps`, `avgHit` (dano médio por golpe) ou `rotationDps`.'
      : objective === 'dps' && ((rb.model as { rotation?: string[] }).rotation?.length ?? 0) > 1
        ? 'A build tem uma rotação: `rotationDps` mede o ciclo inteiro (buffs, recargas); `dps` mede só a habilidade escolhida.' : undefined;
    let aspdPotionCheck: Record<string, unknown> | undefined;
    if (!['max', 'min', 'hitsToKill'].includes(objective)) {
      try {
        const now = evalBuild(current, undefined, dataset, monster, effects, [objective, 'aspd']);
        if ((now.metrics.aspd ?? 0) < 193 && now.metrics[objective]) {
          const options = [...AspdPotionList, ...AspdPotionStackable].flatMap((potion) => {
            if (potion.value === (current as { aspdPotion?: number }).aspdPotion) return [];
            const gain = deltaPct(evalBuild(current, { aspdPotion: potion.value }, dataset, monster, effects, [objective]).metrics[objective], now.metrics[objective]);
            return gain !== null && gain > 0.5 ? [{ potion: potion.label, id: potion.value, gainPct: gain }] : [];
          }).sort((a, b) => b.gainPct - a.gainPct).slice(0, 3);
          if (options.length) aspdPotionCheck = { aspd: now.metrics.aspd, note: 'Ganho de trocar a poção de velocidade de ataque da build final (a busca de peças não a escolhe).', options };
        }
      } catch { /* optional report */ }
    }

    // Procs the search did not count, measured on the build it ended with: a piece may be worth more when its proc is on.
    const procs: { effect: string; label?: string; gainPct: number | null; average?: ReturnType<typeof procEstimate> }[] = [];
    let countedProcs: string[] | undefined;
    const lostProcs: string[] = [];
    try {
      const last = evalRaw(current, undefined, dataset, monster, effects, [objective], more, aims[0].weight, false);
      const firstOff = evalRaw(base, undefined, dataset, monster, effects, [objective], more, aims[0].weight, false);
      const keptProcs = new Set(((last.solved.calc.chanceList ?? []) as { name?: string }[]).map((chance) => chance?.name));
      for (const chance of ((baseline.solved.calc.chanceList ?? []) as any[]).filter((entry) => entry?.name && !keptProcs.has(entry.name) && !effects.includes(entry.name)).slice(0, 5)) {
        const withProc = evalRaw(base, undefined, dataset, monster, [...effects, chance.name], [objective], more, aims[0].weight, false).metrics[objective];
        const gain = deltaPct(withProc, firstOff.metrics[objective]);
        const average = procEstimate(await procData(dataset, chance), gain, procHitsPerSecond ?? 3);
        const expected = average?.expectedGainPct ? Object.values(average.expectedGainPct)[0] : undefined;
        lostProcs.push(`Você deixa de usar o proc de ${chance.name}: +${gain}% com ele ligado${expected !== undefined ? `, em média +${expected}% a ${procHitsPerSecond ?? 3} ataques/s (${average?.chancePct}% por ataque, ${average?.durationSeconds}s)` : ''}. Política da busca: ${resolvedProcMode}; confira as premissas em procContext.`);
      }
      if (resolvedProcMode === 'active') countedProcs = evalFresh(current, undefined, dataset, monster, effects, [objective]).solved.effects;
      else for (const chance of ((last.solved.calc.chanceList ?? []) as any[]).filter(chance => chance?.name && !effects.includes(chance.name)).slice(0, 10)) {
        if (outOfTotalBudget()) break;
        const withProc = evalRaw(current, undefined, dataset, monster, [...effects, chance.name], [objective], more, aims[0].weight, false).metrics[objective];
        const gainPct = deltaPct(withProc, last.metrics[objective]);
        const average = procEstimate(await procData(dataset, chance), gainPct, procHitsPerSecond);
        procs.push({ effect: chance.name, label: chance.label, gainPct, ...(average ? { average } : {}) });
      }
    } catch { /* the report is optional */ }

    const uncatalogued = (() => {
      const ids = [...new Set([...pools.values()].flat().concat(walk.map(slot => rb.model[slot])))].filter(id => id && !randomOptionCatalogFor(id)
        && (ExtraOptionTable[dataset.items[id]?.aegisName] || dataset.items[id]?.itemTypeId === 1 || dataset.items[id]?.itemTypeId === 10));
      return { count: ids.length, ...(ids.length ? { sample: ids.slice(0, 8), see: 'uncatalogued_pools' } : {}) };
    })();


    // How much of the gain is swapping pieces and how much is raising refine and grade of what is already worn: the default tests
    // everything at +12 and grade A, so without this split a +116% reads like a shopping list.
    const gainByKind: Record<string, number> = {};
    for (const step of steps) {
      const kind = String(step['kind'] ?? 'troca');
      gainByKind[kind] = round(((1 + (gainByKind[kind] ?? 0) / 100) * (1 + (Number(step['gainPct']) || 0) / 100) - 1) * 100, 2);
    }
    const model = (side: ResolvedBuild) => side.model as unknown as Record<string, any>;
    const nameOf = (id: unknown) => (typeof id === 'number' && id > 0 ? (dataset.itemIndex.get(id)?.name ?? String(id)) : null);
    /** The final build against the original, in words: what to put where, at which refine and grade, with which sockets and rolls. */
    const changeList = MAIN_ITEM_SLOTS.flatMap((slot) => {
      const before = model(baseline.rb);
      const after = model(rb);
      const sockets = relatedItemKeys(slot).filter((key) => before[key] !== after[key]);
      const indexes = ItemOptionMap.get(slot as ItemTypeEnum) ?? [];
      const rolls = indexes.map((index) => (changes.options ?? {})[String(index)]).filter((roll): roll is string => !!roll);
      const rolled = rolls.length > 0 && JSON.stringify(rolls) !== JSON.stringify(indexes.map((index) => before['rawOptionTxts']?.[index]).filter(Boolean));
      const moved = before[slot] !== after[slot] || before[`${slot}Refine`] !== after[`${slot}Refine`] || (before[`${slot}Grade`] ?? '') !== (after[`${slot}Grade`] ?? '') || sockets.length > 0;
      if (!moved && !rolled) return [];

      return [compact({
        slot,
        from: nameOf(before[slot]),
        to: nameOf(after[slot]),
        refine: before[`${slot}Refine`] !== after[`${slot}Refine`] ? `${before[`${slot}Refine`] ?? 0} → ${after[`${slot}Refine`] ?? 0}` : undefined,
        grade: (before[`${slot}Grade`] ?? '') !== (after[`${slot}Grade`] ?? '') ? `${before[`${slot}Grade`] || '-'} → ${after[`${slot}Grade`] || '-'}` : undefined,
        sockets: sockets.length ? sockets.map((key) => `${key.replace(slot, '')}: ${nameOf(after[key]) ?? 'vazio'}`) : undefined,
        rolls: rolls.length ? rolls : undefined,
      })];
    });
    const hpBefore = baseline.metrics.hp;
    const hpAfter = metrics.hp;

    // The answer is short by default: the numbers, the path, and the few things that change how to read them (`alerts`). The
    // explanations and the target block come with `detail` (and are in the `guide` tool).
    const alerts = [
      context.undefendedNote,
      context.classNote,
      context.hint,
      ...(context.breakpoints?.notes ?? []),
      objectiveNote,
      ...(complements && !skillId ? ['Sem habilidade ofensiva escolhida (`atkSkill`): encantamentos e cartas de habilidade não são ranqueados.'] : []),
      ...(uncatalogued.count ? [`${uncatalogued.count} item(ns) sem pool de rolagens confirmado ficam fora da busca de rolagens (\`uncatalogued_pools\`).`] : []),
      ...(hpBefore && hpAfter && hpAfter < hpBefore * 0.95 ? [`O HP cai ${round((1 - hpAfter / hpBefore) * 100, 1)}% (${Math.round(hpBefore)} → ${Math.round(hpAfter)}): se a build precisa aguentar, repita com \`require: [{ metric: "hp", min: ${Math.round(hpBefore)} }]\`.`] : []),
      ...((gainByKind['refinoGrau'] ?? 0) > 10 ? [`${gainByKind['refinoGrau']}% do ganho é subir refino e grau das peças que você já usa (para +${REACHABLE_REFINE}/A); só trocar peças rende ${gainByKind['troca'] ?? 0}% (\`gainByKind\`).`] : []),
      ...lostProcs,
      ...(excludeMvpCards && !strictMvp && ITEM_ID_KEYS.some((key) => MVP_CARD_IDS.has(rb.model[key]))
        ? [`A build final ainda usa carta de MVP que você já tinha: ${ITEM_ID_KEYS.filter((key) => MVP_CARD_IDS.has(rb.model[key])).map((key) => `${dataset.items[rb.model[key]]?.name} (${key})`).join(', ')}. A busca não recomenda carta de MVP nova, mas mantém a sua; para tirá-la, teste a troca em \`evaluate_variants\`.`] : []),
      ...(profile === 'burst' && !hasRotation ? ['Sem rotação no link: burst e sustentado medem quase o mesmo. Passe `rotation` para separá-los.'] : []),
    ].filter((entry): entry is string => !!entry);

    const tuned = steps.filter((step) => step['kind'] === 'ajuste');
    const pathSteps = tuned.length > 1
      ? [{ kind: 'ajuste', slots: [...new Set(tuned.map((step) => step['slot']))], ...(tuned.some((step) => step['polish']) ? { polish: tuned.map((step) => step['polish']).filter(Boolean) } : {}), gainPct: round((tuned.reduce((product, step) => product * (1 + (Number(step['gainPct']) || 0) / 100), 1) - 1) * 100, 2), atual: true }, ...steps.filter((step) => step['kind'] !== 'ajuste')]
      : steps;

    // What the search looked at and what it did not: a result is "the best found among these", and this says how many these were.
    const searchable = walk.filter((slot) => (pools.get(slot)?.length ?? 0) > 0);
    const unreached = searchable.filter((slot) => !slotCoverage.has(slot));
    const partial = [...slotCoverage].filter(([, entry]) => entry.measured < entry.available).map(([slot, entry]) => [slot, entry.available - entry.measured] as const);
    if (unreached.length) alerts.push(`A busca parou antes de olhar ${unreached.length} de ${searchable.length} slots (${unreached.join(', ')}): o resultado é o melhor entre o que foi medido. Para cobrir todos, chame de novo com maxSeconds maior (cerca de 90, a busca leva perto de 1 min) ou use slots para os que faltam.`);
    const total = searchedCalcs;
    const coverage = {
      slots: { searched: searchable.length - unreached.length, total: searchable.length, ...(unreached.length ? { notReached: unreached } : {}) },
      candidates: { measured: [...slotCoverage.values()].reduce((sum, entry) => sum + entry.measured, 0), available: [...slotCoverage.values()].reduce((sum, entry) => sum + entry.available, 0), ...(partial.length ? { notMeasured: Object.fromEntries(partial) } : {}) },
      ...(complements ? { worn: { tuned: tunedSlots, total: walk.filter((slot) => rb.model[slot] > 0).length }, sockets: { checked: Math.min(polish.fields, polish.total), total: polish.total } } : {}),
      calculations: { discovery, evaluation: Math.max(0, total - discovery), ...(polishFresh ? { socketPass: polishFresh } : {}), ...(memo.hits ? { reused: memo.hits } : {}) },
      complete: !exhausted && !unreached.length && !partial.length && (!complements || polish.fields >= polish.total),
    };

    const finalProcEvaluation = evalBuild(current, undefined, dataset, monster, effects, [objective]).procEvaluation;
    return {
      objective,
      mvpPolicy,
      baseline: roundMetrics(baseline.metrics, shown),
      final: roundMetrics(metrics, shown),
      deltaPct: Object.fromEntries(shown.map((k) => [k, deltaPct(metrics[k], baseline.metrics[k])])),
      steps: pathSteps,
      gainByKind,
      changes: changeList,
      patch: changes,
      share: shareOf(rb, aims[0].id),
      profiles,
      // The weighted figure hides that a build can be strong on one kind of target and weak on another: show each.
      perTarget: aims.length > 1 ? aims.map((aim, i) => {
        const before = evalBuild(base, undefined, dataset, aim.monster, effects, [objective]).metrics[objective];
        const after = evalBuild(current, undefined, dataset, aim.monster, effects, [objective]).metrics[objective];
        return compact({ monsterId: (targets ?? [])[i]?.monsterId, name: aim.monster.name, class: aim.monster.type, baseline: before === undefined ? undefined : round(before, 2), final: after === undefined ? undefined : round(after, 2), deltaPct: deltaPct(after, before) });
      }) : undefined,
      ...(defendedCheck?.length ? { defendedCheck: detail ? { note: 'O alvo não tem defesas; o resultado em dummies com defesa de chefe mostra o que a penetração e a TEN valem de verdade.', rows: defendedCheck } : defendedCheck } : {}),
      ...(levelCheck.length ? { levelCheck: detail ? { note: '`now`: ganho da peça sobre a atual, ambas no refino e grau que você tem hoje; `evolved`: o mesmo com as duas no refino e grau ideais. Cada lado com os melhores cartas, encantamentos e rolagens.', slots: levelCheck } : levelCheck } : {}),
      ...(aspdPotionCheck ? { aspdPotionCheck } : {}),
      ...unconfirmed(rb, changes, dataset),
      ...(procs.length ? { procs: detail ? { note: 'Ganho individual contra a mesma build sem o proc (`gainPct`: sempre ativo; `average`: estimativa por frequência de ataques). A política usada para ordenar a busca aparece em procContext.', options: procs } : procs } : {}),
      ...(countedProcs?.length ? { countedProcs } : {}),
      ...(skippedNotInLatam.length ? { skippedNotInLatam } : {}),
      ...(alerts.length ? { alerts } : {}),
      solves: searchedCalcs,
      ...(goalOn ? { goalSearch: {
        feasible: standing.feasible,
        startedFeasible: goalTrace.startedFeasible,
        ...(goalTrace.firstFeasible ? { firstFeasible: goalTrace.firstFeasible } : {}),
        ...(standing.feasible ? {} : { bestGap: { worst: round(standing.worst, 4), total: round(standing.total, 4) } }),
        stoppedBy: stopCause ?? 'completed',
        stoppedReasons: [...stopCauses],
        // `counted` is what the budget paid (`solves`) and it includes `otherTargets`, the fresh reads of the goal on the other targets.
        // `afterSearch` is what the reports calculated once the search was over; `finalChecks` (the independent judgement of the base and of
        // the answer) is added by `optimizeBuild`. Neither spends the budget. `unique` is every fresh evaluation of the cache.
        evaluations: { counted: searchedCalcs, otherTargets: sideFresh, skippedForBudget: sideSkipped, afterSearch: memo.misses - missesAtSearchEnd, unique: memo.misses },
        socketFieldsRefusedByGoal: polish.goalBlocked,
        note: standing.feasible ? 'A meta foi cumprida em todos os alvos.' : 'A meta não foi cumprida com o que a busca percorreu; bestGap é a menor distância encontrada (0 = cumprida, 1 = ilegível). Não é prova de que a meta seja impossível.',
      } } : {}),
      ...(memo.hits ? { reused: memo.hits } : {}),
      screening,
      procContext: { mode: resolvedProcMode, hitsPerSecond: procHitsPerSecond ?? 3,
        counted: finalProcEvaluation.counted,
        uncounted: finalProcEvaluation.uncounted,
        baselineOff: evalRaw(base, undefined, dataset, monster, effects, [objective], more, aims[0].weight).metrics[objective],
        finalOff: evalRaw(current, undefined, dataset, monster, effects, [objective], more, aims[0].weight).metrics[objective],
        note: 'Média estimada por estados ativo/inativo de até 3 procs com chance e duração conhecidas, independentes e ataques regulares. HP mínimo é verificado sem os procs adicionais. A comparação visual usa os efeitos explicitamente selecionados.' },
      limits: { refine: refine ?? REACHABLE_REFINE, maxGrade: maxGrade ?? 'A' },
      coverage,
      ...(instrument ? { candidateAudit: (() => {
        const model = rb.model as unknown as Record<string, number | undefined>;
        const fields: FieldAudit[] = walk.flatMap((slot) => (rb.model[slot] > 0 ? socketOptions(dataset, slot, rb.model[slot]).map((option) => ({
          field: option.field,
          legal: option.ids.length,
          offered: Math.max(0, (complementsFor(slot, rb.model[slot]).find((list) => list.some((choice) => option.field in (choice.gear ?? {})))?.length ?? 0) - 1),
          tried: audit.triedCount(option.field),
          locked: fieldLocks.has(option.field),
        })) : []));
        const known = knownCandidates.map(({ key, id }) => {
          const slot = slotOfField(key);
          const name = dataset.itemIndex.get(id)?.name;
          const isPiece = MAIN_ITEM_SLOTS.includes(key);
          let fate: string;
          if (!slot) fate = 'unknownField';
          else if (locked.has(slot)) fate = 'slotLocked';
          else if (fieldLocks.has(key)) fate = 'fieldLocked';
          else if (model[key] === id) fate = 'accepted';
          else if (isPiece) fate = audit.fateOf(key, id);
          else if (excludedIds.has(id) || (excludeMvpCards && MVP_CARD_IDS.has(id))) fate = 'excluded';
          else if (!(model[slot] as number > 0) || !socketOptions(dataset, slot, model[slot] as number).some((option) => option.field === key && option.ids.includes(id))) fate = 'notLegalOnTheAnswerPiece';
          else if (audit.hasTried(key, id)) fate = 'tried';
          else fate = fields.find((entry) => entry.field === key)?.offered ? 'legalNotTried' : 'legalNotOffered';
          return { key, id, name, fate };
        });
        return { note: 'Candidatos DISTINTOS por estação (um cache hit ou movimento repetido não conta duas vezes). accepted = a resposta usa a peça (inclui a que já estava).', pieces: audit.report((slot, id) => rb.model[slot] === id), notSearched: { ...audit.fixedSlots(), ...Object.fromEntries([...locked].map((slot) => [slot, 'locked'])) }, fields, ...(known.length ? { known } : {}) };
      })() } : {}),
      ...(instrument ? { budgetReport: (() => {
        const rows = PHASES.map((name) => ledger[name]);
        const sum = (pick: (row: (typeof rows)[number]) => number) => rows.reduce((total, row) => total + pick(row), 0);
        const verification = { unique: ledger.levelCheck.unique + ledger.report.unique, uncached: ledger.levelCheck.uncached + ledger.report.uncached };
        return {
          unit: targetBudget ? 'engine calls including all targets; reports and final checks outside cap' : 'solves: evaluations the cache did not have (one build against the first target); engine calls are counted apart',
          mode: budgetMode,
          requested: requestedBudget,
          searchBudget: budget,
          socketReserve: unified && complements ? socketReserve : null,
          effortBudget: plan,
          wallClockMs: Date.now() - startedAt,
          stoppedReason: stopCause ?? 'completed',
          totalEngineCalls: sum((row) => row.engineCalls),
          uniqueEvaluations: memo.misses,
          uncachedEvaluations: sum((row) => row.uncached),
          cacheHits: memo.hits,
          discoveryEvaluations: ledger.discovery.unique,
          searchEvaluations: ledger.search.unique,
          socketEvaluations: ledger.socket.unique,
          finalVerificationEvaluations: verification.unique + verification.uncached,
          phases: ledger,
          phaseEngineMs,
          // `inCap` is what the cap counted; `socketOutsideCap` is the legacy pass, which has its own allowance.
          budgeted: { inCap: searchedCalcs, socketOutsideCap: polishFresh, effective: searchedCalcs + polishFresh, unused: Math.max(0, requestedBudget - searchedCalcs - polishFresh) },
          socket: { availableAtStart: unified ? Math.max(0, requestedBudget - spentBeforeSocket) : null, used: ledger.socket.unique, fields: polish.fields, totalFields: polish.total, fieldTimeCuts },
          checkpoints,
          socketLog,
          secondPass: secondPass ? { startedWith: secondPass.startedWith, evaluations: polishEndedMisses - secondPass.uniqueBefore, ms: polishEndedAt - secondPass.startedAt, uniqueBefore: secondPass.uniqueBefore } : null,
          slotLog,
          bestScoreByPhase: { baseline: baseValue, discovery: baseValue, tuning: valueAfterTuning ?? baseValue, search: valueBeforeSocket, socket: valueAfterSocket, final: value },
        };
      })() } : {}),
      ...(strictMvp ? { mvpFree: !ITEM_ID_KEYS.some((key) => MVP_CARD_IDS.has(rb.model[key])) } : {}),
      ...(exhausted ? { stopped: `orçamento de cálculos ou de tempo esgotado (${searchedCalcs} de ${budget}): pode haver trocas melhores que a busca não alcançou. Restrinja \`slots\`, fixe \`candidates\`, use \`complements: false\` ou aumente \`maxSolves\` para a busca caber.` } : {}),
      ...(baseline.rb.warnings.length ? { warnings: baseline.rb.warnings } : {}),
      ...(detail ? {
        context,
        targets: aims.length > 1 ? aims.map((aim, i) => ({ monsterId: (targets ?? [])[i]?.monsterId, name: aim.monster.name, weight: aim.weight })) : undefined,
        candidates: Object.fromEntries([...pools].map(([slot, ids]) => [slot, ids.length])),
        candidateIds: Object.fromEntries(pools),
        alternatives: Object.fromEntries([...considered].flatMap(([slot, rows]) => {
          const top = rows
            .filter((row) => row.to.some(([target, id]) => rb.model[target] !== id))
            .sort((a, b) => b.value - a.value).slice(0, 3)
            .map((row) => ({ to: row.to.map(([target, id]) => itemLabel(dataset, id, row.grades[target])), vsBuildThenPct: deltaPct(row.value, row.against) }));
          return top.length ? [[slot, top]] : [];
        })),
        complementSearch: { enabled: complements, uncataloguedRandomItems: uncatalogued, note: 'Itens sem pool confirmado ficam fora da busca de rolagens. Orçamento: até 48 cálculos de complementos por movimento.' },
        note: 'Heurística (peças, conjuntos, graus e complementos); patch/link incluem cartas, encantamentos e rolagens. Antes de comparar, a peça que a build já usa é ajustada com os melhores cartas, encantamentos e rolagens catalogadas (passos com `atual`), mesmo que o link não os traga. Não prova ótimo global.',
      } : {}),
      budgetUsage: {
        mode: budgetMode,
        semantics: targetBudget ? 'engine-calls-search-only' : 'legacy-cache-misses',
        requested: maxSolves ?? config.limits.maxSolves,
        effectiveLimit: requestedBudget,
        counted: searchedCalcs,
        cacheHits: memo.hits,
        cacheMisses: memo.misses,
        uncachedEvaluations: Object.values(ledger).reduce((sum, row) => sum + row.uncached, 0),
        engineCalls: Object.values(ledger).reduce((sum, row) => sum + row.engineCalls, 0),
        phases: ledger,
        feasibilityVerificationCalls: 0,
        stoppedBy: stopCause ?? 'completed',
        stoppedReasons: [...stopCauses],
        hardTotalLimit: false,
      },
    };
  }

/** The goal and constraints against the build the search started from and the one it ended with, each target judged on its own. */
async function judgeSearch(args: OptimizeBuildArgs, result: { patch: BuildPatch }, explicit: Requirement[], jobBudget?: JobBudget) {
    const { goal, constraints, effects = [], require: rules = [] } = args;
    const base = decodeOnce(await normalizeShare(args.build, shortener));
    const final = applyPatch(base, result.patch);
    const policy = await prepareProcPolicy(dataset, optimizeProcMode(args.procMode, args.countProcs), args.procHitsPerSecond);
    const wanted = judgedMetrics(goal, rules);
    const aims = (args.targets ?? [{ monsterId: args.target?.monsterId ?? config.defaultTargetId }]).map((aim) => resolveTarget(dataset, aim.monsterId));
    if (jobBudget) { jobBudget.verifying = true; jobBudget.phase = 'feasibility'; }
    let finalEngineCalls = 0;
    let finalEngineMs = 0;
    const readTarget = (build: BuildInput, monster: any) => {
      const calls = engineCallCount(), started = performance.now();
      try { return evaluate(build, undefined, dataset, monster, effects, wanted, [], 1, policy, jobBudget, constraints?.forbiddenEffects).metrics; }
      finally { finalEngineCalls += engineCallCount() - calls; finalEngineMs += performance.now() - started; }
    };
    const judge = (build: BuildInput, tolerateInherited: boolean) => judgeFeasibility({
      dataset, base, build, goal, constraints, effects, require: explicit, tolerateInherited,
      readings: aims.map(({ id, monster }): TargetReading => ({ monsterId: id, name: monster.name, hp: monster.stats?.health, metrics: readTarget(build, monster) })),
    });

    // The base's own errors cannot be repaired by a search, so the final build is not called invalid for them; the baseline is judged as it is.
    // `finalChecks`: the engine runs of this judgement (one per target for the base and for the answer, no cache): mandatory, outside the budget.
    const baseline = judge(base, false), checked = judge(final, true);
    return { baseline, final: checked, finalChecks: 2 * aims.length, finalEngineCalls, finalEngineMs };
  }

async function optimizeBuild(args: OptimizeBuildArgs) {
    args = { ...args, ...(args.goal ? { goal: goalSpecSchema.parse(args.goal) } : {}), ...(args.constraints ? { constraints: constraintSpecSchema.parse(args.constraints) } : {}) };
    const adapted = adaptSpecs(args);
    if (adapted.target && adapted.targets) throw new Error('Use target ou targets, não ambos.');
    if (adapted.targets) goalSpecSchema.parse({ targets: adapted.targets });
    // The goal's rules rank candidates inside the search; only what the caller put in `require` filters them.
    const { goalSearch, __jobBudget, ...result } = (await searchBuild({ ...adapted, require: args.require ?? [] })) as Awaited<ReturnType<typeof searchBuild>> & { goalSearch?: { evaluations: Record<string, number> }; __jobBudget?: JobBudget };
    if (!args.goal && !args.constraints && !__jobBudget) return result;
    const { finalChecks, finalEngineCalls, finalEngineMs, ...judged } = await judgeSearch(adapted, result, args.require ?? [], __jobBudget);

    return { ...result, budgetUsage: { ...result.budgetUsage, engineCalls: result.budgetUsage.engineCalls + finalEngineCalls,
      uncachedEvaluations: result.budgetUsage.uncachedEvaluations + finalChecks,
      phases: { ...result.budgetUsage.phases, feasibility: { unique: 0, uncached: finalChecks, cacheHits: 0, engineCalls: finalEngineCalls } },
      feasibilityVerificationCalls: finalEngineCalls },
      ...(result.budgetReport ? { budgetReport: { ...result.budgetReport, phaseEngineMs: { ...result.budgetReport.phaseEngineMs, feasibility: finalEngineMs } } } : {}),
      feasibility: { ...judged, ...(goalSearch ? { search: { ...goalSearch, evaluations: { ...goalSearch.evaluations, finalChecks } } } : {}) } };
  }

async function slotOptions({ itemId, query, limit = 40, detail = false }: SlotOptionsArgs) {
    const { compactCatalog, compactUpstream, randomOptionReferencesFor } = await import('../data/random-options');
    const item = dataset.items[itemId];
    if (!item) throw new Error(`Item ${itemId} não está no banco do calculador.`);

    const needle = (query ?? '').trim().toLowerCase();
    const aegis = aegisIndex(dataset);

    const pools = enchantPoolsFor(item) as (string[] | null | undefined)[] | undefined;
    const randomCapacity = item.itemTypeId === 1 ? 3 : item.itemTypeId === 10 ? 2 : ExtraOptionTable[item.aegisName] ?? 0;
    const randomCatalog = randomOptionCatalogFor(itemId);
    const randomReferences = randomOptionReferencesFor(itemId);
    const randomPositions = (dataset.itemIndex.get(itemId)?.slotTags ?? [])
      .filter(slot => MAIN_ITEM_SLOTS.includes(slot))
      .map(slot => ({ slot, positions: (ItemOptionMap.get(slot as ItemTypeEnum) ?? []).slice(0, randomCapacity) }));
    const enchants = (pools ?? []).flatMap((pool, index) => {
      if (!pool?.length) return [];
      const options = [...new Set(pool)]
        .map((aegisName) => ({ id: aegis.get(aegisName), name: aegisName }))
        .filter((o): o is { id: number; name: string } => o.id !== undefined)
        .map((o) => ({ id: o.id, name: dataset.itemIndex.get(o.id)?.name ?? o.name }))
        .filter((o) => !needle || o.name.toLowerCase().includes(needle));

      return [{ position: index, total: options.length, options: options.slice(0, limit), ...(options.length > limit ? { truncated: true } : {}) }];
    }).reduce<{ position: number; positions?: number[]; total: number; options: { id: number; name: string }[]; truncated?: boolean }[]>((groups, entry) => {
      // Sockets that offer the same list (Automatron's three) are said once, not three times.
      const same = groups.find(group => group.options.length === entry.options.length && group.options.every((o, i) => o.id === entry.options[i].id));
      if (same) same.positions = [...(same.positions ?? [same.position]), entry.position];
      else groups.push(entry);
      return groups;
    }, []);

    return compact({
      id: itemId,
      name: dataset.itemIndex.get(itemId)?.name ?? item.name,
      cardSlots: item.slots || 0,
      cardSearch: 'search_items com `slot` = weaponCard, headCard, shieldCard, armorCard, garmentCard, bootCard ou accCard.',
      enchants,
      ...(randomCapacity || randomReferences?.references.length ? { randomOptions: {
        capacity: randomCapacity, slots: randomPositions,
        validation: randomCatalog ? 'reference-ranges' : 'capacity-only', poolSource: randomPoolTier(itemId), automaticRollSearch: !!randomCatalog,
        ...(randomCatalog ? { catalog: detail ? randomCatalog : compactCatalog(randomCatalog) } : {}),
        ...(randomReferences ? { upstream: detail ? randomReferences : compactUpstream(randomReferences) } : {}),
        input: 'Passe options com o número da posição e o bônus rolado (ex.: "melee:5"). optimize_build busca rolagens só com catalog. `detail: true` devolve os pools brutos.',
      } } : {}),
      ...(pools ? {} : { note: randomCapacity
        ? 'Esta peça usa bônus aleatórios, não itens de encantamento. Declare as rolagens em options ao comparar configurações.'
        : 'Esta peça não tem soquetes de encantamento no calculador.' }),
    });
  }

return { evaluateVariants, scanSlot, explainDamage, optimizeBuild, slotOptions, shareOf };
}
