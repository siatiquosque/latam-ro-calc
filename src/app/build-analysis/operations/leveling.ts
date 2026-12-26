/**
 * Leveling ranking: where a build earns the most EXP per hour.
 *
 * Transport-free, like the other operations. For every farmable monster the build can hurt it measures the damage
 * the calculator already models (the build's own skill and rotation), turns it into a time to kill, and multiplies
 * by the EXP the monster really pays at the player's level (the penalty table the game publishes per monster).
 *
 * The rate is the build's own kill speed, capped by what the map can supply, then weighted by the map's monster density
 * (monsters per walkable cell against a typical map), because a denser map shows more monsters at each teleport. What it does NOT model: walking between
 * monsters, routes, teleport, other players sharing the map, drops, party or EXP-event bonuses, SP and potion costs, and
 * area damage beyond the cells a skill reaches (monsters of the map's density inside them).
 */
import { z } from 'zod';
import { Dataset } from '../data/dataset';
import { BuildInput, resolveBuild } from '../engine/build-input';
import { evaluate } from '../engine/evaluate';
import { Metric } from '../engine/metrics';
import { Shortener } from '../engine/share';
import { targetSchema } from './calculate';
import { createBuildContext } from './context';
import { AnalysisRuntime } from '../runtime';

/** One farmable monster as `tools/export-ragnarokdb-leveling.py` writes it. */
export interface LevelingMonster {
  n: string;
  l: number;
  hp: number;
  d: number;
  md: number;
  r: number;
  mr: number;
  /** STR, AGI, VIT, INT, DEX, LUK. */
  s: [number, number, number, number, number, number];
  ra: string;
  sz: string;
  el: string;
  t: 'Normal' | 'Boss' | 'MVP' | string;
  /** Base and job EXP at the monster's own level, before the penalty. */
  x: [number, number];
  /** [playerLevel, percent]: the percent holds from that level up to the next row. */
  p: [number, number][];
  /** [map, quantity, respawnMs] */
  sp: [string, number, number][];
  /** 1 when LATAM has not released the monster yet (kRO data). */
  u?: 1;
}

export type LevelingMonsters = Record<string, LevelingMonster>;

/** What the leveling export ships: the farmable monsters and the walkable area of each map ([width, height, walkable cells]). */
export interface LevelingCatalog {
  monsters: LevelingMonsters;
  areas: Record<string, [number, number, number]>;
  /** Cells each area skill reaches, by English skill name (`tools/export-skill-targets.py`). A skill that is not here hits one target. */
  skills?: Record<string, number>;
}

export const levelingArgsSchema = {
  /** Player level. Defaults to the build's own level. */
  level: z.number().int().min(1).max(260).optional(),
  /** Weight each map by its monster density (default on). */
  useDensity: z.boolean().optional(),
  /** Kills an hour measured on a map (for example in LaroTools), by map code; replaces the respawn-table estimate for that map. */
  mobsPerHour: z.record(z.string(), z.number().positive()).optional(),
  /** What to sort by. */
  sortBy: z.enum(['base', 'job']).optional(),
  /** Count only EXP paid at least this percent of the monster's table (default 60). */
  minPercent: z.number().min(1).max(200).optional(),
  includeBosses: z.boolean().optional().describe('Boss and MVP monsters too. Off by default: they are not farmed for EXP.'),
  includeUnreleased: z.boolean().optional().describe('Monsters of maps LATAM has not released, marked unreleased. Off by default.'),
  maps: z.array(z.string()).optional().describe('Only these map codes.'),
  /** EXP needed for the next level; with it each row also reports the hours to level. */
  expToNext: z.object({ base: z.number().positive().optional(), job: z.number().positive().optional() }).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  maxMonsters: z.number().int().min(10).max(2000).optional().describe('Safety cap on how many monsters are measured.'),
};

export type LevelingArgs = {
  build: BuildInput;
  effects?: string[];
  target?: z.infer<typeof targetSchema>;
} & { [K in keyof typeof levelingArgsSchema]?: z.infer<(typeof levelingArgsSchema)[K]> };

const ELEMENTS = ['Neutral', 'Water', 'Earth', 'Fire', 'Wind', 'Poison', 'Holy', 'Dark', 'Ghost', 'Undead'];
const RACES = ['Formless', 'Undead', 'Brute', 'Plant', 'Insect', 'Fish', 'Demon', 'DemiHuman', 'Angel', 'Dragon'];

/** The percent of its EXP a monster pays a player of `level`; undefined below the first row of its table. */
export function penaltyPercent(table: readonly [number, number][], level: number): number | undefined {
  let percent: number | undefined;
  for (const [from, value] of table) {
    if (from > level) break;
    percent = value;
  }
  return percent;
}

/** The record shape `Monster.setData` reads, built from the compact export. */
export function levelingRecord(id: number, entry: LevelingMonster) {
  const [element] = entry.el.split(' ');
  if (!ELEMENTS.includes(element)) throw new Error(`monstro ${id}: elemento desconhecido "${entry.el}"`);
  if (!RACES.includes(entry.ra)) throw new Error(`monstro ${id}: raça desconhecida "${entry.ra}"`);
  const [str, agi, vit, int, dex, luk] = entry.s;
  return {
    id, name: entry.n, dbname: '', spawn: '',
    stats: {
      level: entry.l, health: entry.hp, defense: entry.d, magicDefense: entry.md, res: entry.r, mres: entry.mr,
      str, agi, vit, int, dex, luk,
      elementName: entry.el, elementShortName: element, scaleName: entry.sz, raceName: entry.ra,
      class: entry.t === 'Normal' ? 0 : 1, mvp: entry.t === 'MVP' ? 1 : 0, attr: 0,
    },
  };
}

const round = (value: number, digits = 0) => { const k = 10 ** digits; return Math.round(value * k) / k; };

export function createLevelingOperations(dataset: Dataset, config: AnalysisRuntime, shortener?: Shortener) {
  const { normalizeShare } = createBuildContext(config, shortener);

  async function rankLeveling({ monsters, areas, skills = {} }: LevelingCatalog, args: LevelingArgs) {
    const { build, effects = [], mobsPerHour, useDensity = true, sortBy = 'base', minPercent = 60, includeBosses = false, includeUnreleased = false,
      maps, expToNext, limit = 15, maxMonsters = 600 } = args;
    const input = await normalizeShare(build, shortener);
    const model = resolveBuild(input, dataset).model as { level: number; selectedAtkSkill?: string };
    const level = args.level ?? model.level;
    // Cells the build's skill reaches: 1 for a single-target skill. An area skill hits as many monsters as sit in those cells.
    const skillCells = skills[(model.selectedAtkSkill ?? '').split('==')[0]] ?? 1;
    const mapFilter = maps?.length ? new Set(maps) : undefined;

    const candidates = Object.entries(monsters).flatMap(([key, entry]) => {
      const percent = penaltyPercent(entry.p, level);
      if (percent === undefined || percent < minPercent) return [];
      if (!includeBosses && entry.t !== 'Normal') return [];
      if (!includeUnreleased && entry.u) return [];
      const spawns = entry.sp.filter(([map, quantity]) => quantity > 0 && (!mapFilter || mapFilter.has(map)));
      return spawns.length ? [{ id: Number(key), entry, percent, spawns }] : [];
    });
    // The closest levels first: when the cap bites it should drop the monsters furthest from the player.
    candidates.sort((a, b) => Math.abs(a.entry.l - level) - Math.abs(b.entry.l - level));
    const measured = candidates.slice(0, maxMonsters);

    const wanted: Metric[] = ['dps', 'avgHit', 'min', 'max'];
    const skipped = { noDamage: 0, overCap: candidates.length - measured.length };
    // Kills an hour the map can supply: the measured rate when the caller gives one, else quantity respawning every `respawnMs`.
    // Density weight: the chance of finding more monsters at each teleport grows with how many of them share how little
    // map. Each map is weighted by its density against that of a typical map (the median of the candidates), within 0.25x
    // and 4x so one tiny map cannot swamp the list. No time or cost is guessed: a denser map simply counts for more, so
    // it can beat a map that pays more EXP per kill but has few monsters. A measured rate already includes it (weight 1),
    // and a map without a known area counts as typical. Only single-target skills are weighted.
    const density = (map: string, quantity: number) => (areas[map]?.[2] ? quantity / areas[map][2] : undefined);
    const densities = measured.flatMap(({ spawns }) => spawns.flatMap(([map, quantity]) => density(map, quantity) ?? [])).sort((x, y) => x - y);
    const typical = densities[Math.floor(densities.length / 2)];
    const weightOf = (map: string, quantity: number) => {
      const own = density(map, quantity);
      return useDensity && own && typical ? Math.min(4, Math.max(0.25, own / typical)) : 1;
    };
    const supply = (quantity: number, respawnMs: number) => (respawnMs > 0 ? quantity * 3600000 / respawnMs : Infinity);

    const entries = measured.flatMap(({ id, entry, percent, spawns }) => {
      const { metrics } = evaluate(input, undefined, dataset, levelingRecord(id, entry), effects, wanted);
      const dps = metrics['dps'] ?? 0;
      const hit = metrics['avgHit'] ?? 0;
      // IK: one hit always kills when even the weakest hit covers the HP, sometimes when only the strongest does.
      const oneHitKill = (metrics['min'] ?? 0) >= entry.hp ? 'always' : (metrics['max'] ?? 0) >= entry.hp ? 'sometimes' : 'no';
      if (!(dps > 0) || !(hit > 0)) { skipped.noDamage++; return []; }
      // Overkill is wasted: the last hit pays a whole cycle however little of it was needed.
      const hits = Math.ceil(entry.hp / hit);
      const cycle = hit / dps;
      const perTarget = Math.max(hits * cycle, cycle);
      const [baseExp, jobExp] = entry.x.map((value) => value * percent / 100);
      return spawns.map(([map, quantity, respawnMs]) => {
        // Monsters one cast reaches here: the map's density of this monster times the skill's cells, at least the one aimed at.
        const cells = areas[map]?.[2];
        const packSize = cells && skillCells > 1 ? Math.min(quantity, Math.max(1, 1 + (skillCells - 1) * quantity / cells)) : 1;
        const killSeconds = perTarget / packSize;
        const perHour = 3600 / killSeconds;
        const measuredRate = mobsPerHour?.[map];
        const killsPerHour = Math.min(perHour, measuredRate ?? supply(quantity, respawnMs));
        // Density counts once: an area skill already gains it through the monsters each cast reaches.
        const weight = measuredRate || skillCells > 1 ? 1 : weightOf(map, quantity);
        const baseHour = killsPerHour * weight * baseExp;
        const jobHour = killsPerHour * weight * jobExp;
        const area = areas[map]?.[2];
        return {
          id, name: entry.n, level: entry.l, race: entry.ra, size: entry.sz, element: entry.el,
          ...(entry.u ? { unreleased: true } : {}),
          map, quantity, respawnSeconds: round(respawnMs / 1000, 1),
          ...(area ? { walkableCells: area, densityPer1000Cells: round(quantity * 1000 / area, 2) } : {}),
          percent, packSize: round(packSize, 2), hitsToKill: hits, oneHitKill, hitMin: round(metrics['min'] ?? 0), hitMax: round(metrics['max'] ?? 0), hitAvg: round(hit), killSeconds: round(killSeconds, 2), killsPerHour: round(killsPerHour),
          densityWeight: round(weight, 4),
          supplyLimited: killsPerHour < perHour,
          ...(measuredRate ? { measuredMobsPerHour: measuredRate } : {}),
          baseExpPerKill: round(baseExp), jobExpPerKill: round(jobExp),
          baseExpPerHour: round(baseHour), jobExpPerHour: round(jobHour),
          ...(expToNext?.base ? { hoursToBaseLevel: round(expToNext.base / baseHour, 2) } : {}),
          ...(expToNext?.job ? { hoursToJobLevel: round(expToNext.job / jobHour, 2) } : {}),
          sortValue: sortBy === 'job' ? jobHour : baseHour,
        };
      });
    });
    entries.sort((a, b) => b.sortValue - a.sortValue);
    const strip = ({ sortValue: _sortValue, ...row }: (typeof entries)[number]) => row;

    // Per monster: the best map for it. Per map: the best monster there. Fighting a mix is not modelled.
    const byMonster = new Map<number, (typeof entries)[number]>();
    const byMap = new Map<string, (typeof entries)[number]>();
    for (const row of entries) {
      if (!byMonster.has(row.id)) byMonster.set(row.id, row);
      if (!byMap.has(row.map)) byMap.set(row.map, row);
    }
    const otherMaps = (id: number) => entries.filter((row) => row.id === id).map(({ map, quantity }) => ({ map, quantity }));

    return {
      level, sortBy,
      assumptions: { skill: model.selectedAtkSkill, skillCells, useDensity, minPercent, includeBosses, includeUnreleased },
      measured: measured.length, skipped,
      monsters: [...byMonster.values()].slice(0, limit).map((row) => ({ ...strip(row), maps: otherMaps(row.id) })),
      maps: [...byMap.values()].slice(0, limit).map(strip),
      notModelled: ['caminhada entre monstros, rota e custo de teleporte (a densidade entra só como peso do mapa)', 'outros jogadores no mapa', 'drops e itens', 'bônus de grupo e eventos de EXP', 'custo de SP e poções', 'dano em área além de packSize'],
    };
  }

  return { rankLeveling };
}
