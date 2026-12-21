import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeReplay } from 'rrfparser';
import { loadDatasetFromDisk } from '../../../mcp/src/data/dataset.node';
import { BuildInput, resolveBuild } from '../../../mcp/src/engine/build-input';
import { solve } from '../../../mcp/src/engine/solve';
import { DamageCalculator } from 'src/app/core/damage-calculator';
import { loadReplayFixture } from 'src/app/replay/__tests__/load-fixture';
import { overRefineRolls } from 'src/app/replay/__tests__/over-refine-rolls';
import { replayToModel } from 'src/app/replay/replay-to-model';

/**
 * Cross Impact (Sicário) on Molares de Fogo (monster 21298, RES 139, Neutral 1, Medium, Brute,
 * level 212), recorded by the same character on oz_dun02. Four recordings, each pinning a
 * different part of the formula:
 *
 *  - **gc-cumulative-molares-teste13.rrf** — Lágrimas Sangrentas +0 (no refine, so no over-refine
 *    roll: every hit is the same number), Illusion Ring, Mistress Egg. Consumables added one at
 *    a time — Bênção de Tyr, Energético Físico, Enchant Deadly Poison, Aplicar Toxina — and each
 *    state is **exact to the unit** (min = max = the packet).
 *  - **gc-edp-carried-molares-teste14.rrf** — Illusion Katar of Frozen Icicle +11 with two True
 *    Eremes Guile cards, EDP first only carried over a relog (EFST 114 without 131), then cast.
 *    All 21 packets are one of the 98 rolls: EDP carried, EDP off (83-92 s) and EDP cast, whose
 *    ceiling (4.801.461) is in the file.
 *  - **gc-cross-impact-molares-oz.rrf** — the same katar, level 148/149, the full consumable set
 *    for 10 minutes (Almighty, Power Booster, Unlimited Drink, Force Booster, Elixir Rubro,
 *    Abrasive, sandwich, Sobremesa de Noel, Energético, Tyr that comes and goes), EDP cast, Aplicar
 *    Toxina. All 139 packets are one of the 98 rolls of the state they were cast in, the STR
 *    pulses (+200 STR, doubled size) and the 565-575 s stretch without EDP included.
 *
 * Cross Impact always crits, so the only roll is the over-refine bonus of the +11 katar
 * (`rnd() % over + 1`, over = 98): the damage is a uniform draw between the floor and the
 * ceiling, and each of the 98 values in between is one the engine can be asked for.
 *
 * To the unit only because the base ATK is cut to an integer before the EDP share is taken
 * (412,5 is 412): with the fraction kept, one packet in five fell between two rolls.
 *
 * The facts the recordings fixed (each was a wrong guess in the first draft of this spec):
 *  - Aplicar Toxina is **Nv 5 + Cicuta** (`'Poisonous Weapon Lv': 0`, `'Poisonous Weapon': 4`).
 *    With Pirexia the engine was 2,9% above every packet of the long recording.
 *  - The pet is at **Lealdade Alta** (intimacy 901/902): +7% damage against Normal-class
 *    monsters and no size penalty. The importer used to read it as Normal.
 *  - Bênção de Tyr is +20 equipment ATQ that EDP multiplies; the status window never shows it.
 *  - EDP cast (EFST 114 + 131) and EDP carried (114 only) are different states; carried is the
 *    `edpNoPoisonWeapon` bonus (see ShadowCross.edp-carried-basic-replay.spec.ts).
 *  - The level in the ratio is the character's current one (148 → 149 → 150 shifts the damage
 *    by 1/149 each time).
 */

const dataset: any = loadDatasetFromDisk();
const items = JSON.parse(readFileSync('src/assets/demo/data/item.json', 'utf8'));
const MOLAR = 21298;

const GEAR_KEY = /^(weapon|head|armor|garment|boot|acc|shadow|costume|pet)/;
const PASSIVES = { 'Improve Dodge': 10, 'Double Attack': 10, 'Hiding': 10, 'Katar Mastery': 10, 'Advanced Katar Mastery': 5, 'Soul Destroyer': 10 };

const TYR = 14601;
const ENERGETICO = 100232;
const NOEL = 12354;
const ELIXIR_RUBRO = 12796;
const OZ_CONSUMABLES = [12883, 14766, 23475, ENERGETICO, 102803, 12321, NOEL, ELIXIR_RUBRO, 14536];

/** The importer's own read of a recording: gear, cards, enchants, random options, pet and its tier. */
function load(fixture: string) {
  const replay: any = decodeReplay(loadReplayFixture(fixture));
  const model: any = replayToModel(replay, items).model;
  const gear: Record<string, number> = {};
  for (const [k, v] of Object.entries(model)) if (typeof v === 'number' && v && GEAR_KEY.test(k)) gear[k] = v;
  const options: Record<string, string> = {};
  (model.rawOptionTxts as (string | null)[]).forEach((txt, i) => { if (txt) options[i] = txt; });
  return { replay, gear, options, aid: replay.sessionInfo.aid };
}

type Recording = ReturnType<typeof load>;
type State = { level: number; jobLevel: number; stats: BuildInput['stats']; consumables: number[]; edp?: boolean; toxin?: boolean; shadowSoul?: boolean };

function engine(rec: Recording, s: State) {
  const input: BuildInput = {
    class: 5, level: s.level, jobLevel: s.jobLevel, stats: s.stats,
    gear: rec.gear, options: rec.options, consumables: s.consumables, atkSkill: 'Cross Impact==5',
    skills: {
      active: {
        ...(s.edp ? { 'Enchant Deadly Poison': 1 } : {}),
        ...(s.toxin ? { 'Poisonous Weapon Lv': 0, 'Poisonous Weapon': 4 } : {}),
      },
      passive: PASSIVES,
      buffs: s.shadowSoul ? { 'Shadow Soul': 1 } : {},
    },
  };
  const calc: any = solve(resolveBuild(input, dataset), dataset, dataset.monsters[MOLAR]);
  calc.getTotalSummary();
  return calc.damageSummary as { skillMinDamage: number; skillMaxDamage: number };
}

/** The engine's packet for every over-refine roll of the +11 katar (98 of them). */
const rolls = (rec: Recording, s: State) => overRefineRolls(() => engine(rec, s).skillMaxDamage);

/** Every Cross Impact of the recorder on the Molares that hit. */
const packets = (rec: Recording): { time: number; value: number }[] => (rec.replay.damage ?? [])
  .filter((d: any) => d.source === rec.aid && d.skillId === 2022 && rec.replay.entities.get?.(d.target)?.view === MOLAR && Number(d.damage) > 0)
  .map((d: any) => ({ time: d.time, value: Number(d.damage) }));

// EFST 114 equipment ATK x4, 131 the poison share of the weapon, 341 Aplicar Toxina.
const EDP = 114;
const EDP_POISON = 131;
const TOXIN = 341;

/** A status already up when the file starts has its event at 0; one never listed was never up. */
const isOn = (rec: Recording, statusId: number, time: number) => !!(rec.replay.statusEvents ?? [])
  .filter((e: any) => e.aid === rec.aid && e.statusId === statusId && e.time <= time)
  .pop()?.isOn;

/** `rolls`, once per state; `carried` is the EDP that survived a relog (EFST 114 alone). */
function cached(rec: Recording) {
  const seen = new Map<string, number[]>();
  return (s: State, carried = false) => {
    const key = JSON.stringify([s, carried]);
    let grid = seen.get(key);
    if (!grid) {
      const proto: any = DamageCalculator.prototype;
      const original = proto.getWeaponAtk;
      if (carried) {
        proto.getWeaponAtk = function (this: any, p: any) {
          this.totalBonus.edpNoPoisonWeapon = 1;
          return original.call(this, p);
        };
      }
      try {
        grid = rolls(rec, s);
      } finally {
        proto.getWeaponAtk = original;
      }
      seen.set(key, grid);
    }
    return grid;
  };
}

describe('Cross Impact on Molares de Fogo — Lágrimas Sangrentas +0 (TESTE_GX13), exact', () => {
  const rec = load('gc-cumulative-molares-teste13.rrf');
  const base: State = { level: 150, jobLevel: 46, stats: { str: 116, agi: 1, vit: 22, int: 40, dex: 1, luk: 125 }, consumables: [TYR] };
  const seen = new Set<number>((rec.replay.damage ?? []).filter((d: any) => d.source === rec.aid && d.skillId === 2022).map((d: any) => Number(d.damage)));

  it.each([
    ['Bênção de Tyr', { ...base }, 298_193],
    ['+ Energético Físico', { ...base, consumables: [TYR, ENERGETICO] }, 329_672],
    ['+ Enchant Deadly Poison', { ...base, consumables: [TYR, ENERGETICO], edp: true }, 1_088_066],
    ['+ Aplicar Toxina (Nv 5, Cicuta)', { ...base, consumables: [TYR, ENERGETICO], edp: true, toxin: true }, 1_157_366],
  ] as [string, State, number][])('%s', (_name, state, expected) => {
    const dmg = engine(rec, state);
    expect(dmg.skillMinDamage).toBe(expected);
    expect(dmg.skillMaxDamage).toBe(expected);
    expect(seen.has(expected)).toBe(true);
  });
});

describe('Cross Impact on Molares de Fogo — Gélida +11 with 2 Eremes (TESTE_GX14)', () => {
  const rec = load('gc-edp-carried-molares-teste14.rrf');
  const state = (consumables: number[], shadowSoul: boolean, edp: boolean): State =>
    ({ level: 150, jobLevel: 46, stats: { str: 116, agi: 1, vit: 22, int: 40, dex: 1, luk: 125 }, consumables, shadowSoul, edp });
  const CONSUMABLES = [ENERGETICO, NOEL, ELIXIR_RUBRO];

  it('every packet of the recording is a roll of its state', () => {
    const rolled = cached(rec);
    const missing = packets(rec).filter(({ time, value }) => {
      const edp = isOn(rec, EDP, time);
      // Carried over the relog: EFST 114 without 131.
      const carried = edp && !isOn(rec, EDP_POISON, time);
      // The scroll used at 39,8 s (item 100061, equipment ATQ 718 → 748) is the Elixir Rubro's +30.
      const s = state(time < 39_811 ? [ENERGETICO] : CONSUMABLES, true, edp);
      return !rolled(s, carried).includes(value);
    });
    expect(packets(rec).length).toBe(21);
    expect(missing).toEqual([]);
  });

  it('EDP cast: the ceiling of the range is in the file', () => {
    const dmg = engine(rec, state(CONSUMABLES, true, true));
    expect(Math.max(...packets(rec).map((d) => d.value))).toBe(dmg.skillMaxDamage);
  });
});

describe('Cross Impact on Molares de Fogo — the long recording (GX-OZ2)', () => {
  const rec = load('gc-cross-impact-molares-oz.rrf');

  /** The state of a cast. EDP, poison and STR come from the file; level and food from their times. */
  function stateAt(time: number): State {
    const tyr = time < 242_000 || time >= 559_000;
    const energetico = time < 443_064 || time >= 563_000;
    const consumables = OZ_CONSUMABLES.filter((id) => energetico || id !== ENERGETICO);
    // Status 13 is STR: `plus` 219 instead of 19 is the +200 pulse.
    const str = (rec.replay.coupleStatus ?? []).filter((c: any) => c.statusId === 13 && c.time <= time).pop();
    return {
      level: time < 46_277 ? 147 : time < 334_565 ? 148 : time < 605_000 ? 149 : 150,
      jobLevel: 44,
      stats: { str: str?.plus > 200 ? 316 : 116, agi: 1, vit: 22, int: 40, dex: 1, luk: 125 },
      consumables: tyr ? [...consumables, TYR] : consumables,
      edp: isOn(rec, EDP, time),
      toxin: isOn(rec, TOXIN, time),
      shadowSoul: true,
    };
  }

  it('every packet of the recording is a roll of its state', () => {
    const rolled = cached(rec);
    const all = packets(rec);
    expect(all.length).toBe(139);
    expect(all.filter(({ time, value }) => !rolled(stateAt(time)).includes(value))).toEqual([]);
  });

  it.each([
    [46_277, 234_000],
    [258_000, 334_565],
    [334_565, 443_064],
    [443_064, 543_990],
    [576_000, 604_343],
  ])('%i-%i ms: the smallest packet is exactly the floor', (from, to) => {
    const seen = packets(rec).filter((d) => d.time >= from && d.time < to && d.value > 3_000_000);
    const smallest = seen.reduce((a, b) => (b.value < a.value ? b : a));
    expect(smallest.value).toBe(engine(rec, stateAt(smallest.time)).skillMinDamage);
  });

  // 412 base ATK (412,5 cut) + 77 refine + the roll, then EDP's quarter of it, cut again.
  it('every one of the 98 over-refine rolls gives its own weapon ATK and packet', () => {
    const weaponAtk: number[] = [];
    const proto: any = DamageCalculator.prototype;
    const original = proto.getWeaponAtk;
    proto.getWeaponAtk = function (this: any, p: any) {
      const result = original.call(this, p);
      weaponAtk.push(result.totalMaxOver);
      return result;
    };
    let grid: number[];
    try {
      grid = rolls(rec, stateAt(100_000));
    } finally {
      proto.getWeaponAtk = original;
    }
    const expected = Array.from({ length: 98 }, (_, i) => 489 + i + 1 + Math.floor((489 + i + 1) / 4));
    expect([...new Set(weaponAtk)].sort((a, b) => a - b)).toEqual(expected);
    expect(grid.every((v, i) => i === 0 || v > grid[i - 1])).toBe(true);
  });
});
