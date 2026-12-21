import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { decodeReplay } from 'rrfparser';
import { loadDatasetFromDisk } from '../../../mcp/src/data/dataset.node';
import { BuildInput, resolveBuild } from '../../../mcp/src/engine/build-input';
import { solve } from '../../../mcp/src/engine/solve';
import { DamageCalculator } from 'src/app/core/damage-calculator';
import { loadReplayFixture } from 'src/app/replay/__tests__/load-fixture';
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
 *    Every cast packet is one of the 98 rolls, ceiling (4.801.461) included.
 *  - **gc-cross-impact-molares-oz.rrf** — the same katar, level 148/149, the full consumable set
 *    for 10 minutes (Almighty, Power Booster, Unlimited Drink, Force Booster, Elixir Rubro,
 *    Abrasive, sandwich, Sobremesa de Noel, Energético, Tyr that comes and goes), EDP cast, Aplicar
 *    Toxina. Every packet is one of the 98 rolls to the unit, and the smallest of each stretch
 *    is exactly the floor. The first 46 s are at base 147. Left out: five doubled-size packets of
 *    the STR pulses and one 1,5 M packet, whose states are not identified.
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

/** The engine's packet for every over-refine roll of the +11 katar, `rnd() % 98 + 1`. */
function rolls(rec: Recording, s: State) {
  const proto: any = DamageCalculator.prototype;
  const original = proto.getWeaponAtk;
  const spy = vi.spyOn(proto, 'getWeaponAtk');
  try {
    return Array.from({ length: 98 }, (_, i) => {
      spy.mockImplementation(function (this: any, p: any) {
        const weapon = p.weapon ?? this.weaponData;
        return original.call(this, { ...p, weapon: { ...weapon, data: { ...weapon.data, overUpgradeBonus: i + 1 } } });
      });
      return engine(rec, s).skillMaxDamage;
    });
  } finally {
    spy.mockRestore();
  }
}

/** The recorder's own Cross Impact on the Molares between two times (ms), misses and doubled packets aside. */
const packets = (rec: Recording, from: number, to: number, ceiling = 6_500_000) => (rec.replay.damage ?? [])
  .filter((d: any) => d.source === rec.aid && d.skillId === 2022 && rec.replay.entities.get?.(d.target)?.view === MOLAR)
  .filter((d: any) => d.time >= from && d.time < to)
  .map((d: any) => Number(d.damage))
  .filter((v: number) => v > 1_000_000 && v < ceiling);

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

  it('EDP cast (EFST 114 + 131, after 92 s): every packet is a roll, ceiling included', () => {
    const seen = packets(rec, 92_000, 200_000);
    const s = state(CONSUMABLES, true, true);
    const dmg = engine(rec, s);
    const grid = rolls(rec, s);
    expect(seen.length).toBeGreaterThan(10);
    expect(seen.filter((v) => !grid.includes(v))).toEqual([]);
    expect([grid[0], grid[97]]).toEqual([dmg.skillMinDamage, dmg.skillMaxDamage]);
    expect(Math.max(...seen)).toBe(dmg.skillMaxDamage);
  });
});

describe('Cross Impact on Molares de Fogo — the long recording (GX-OZ2, base 148/149)', () => {
  const rec = load('gc-cross-impact-molares-oz.rrf');
  const stats = { str: 116, agi: 1, vit: 22, int: 40, dex: 1, luk: 125 };
  const WITHOUT_ENERGETICO = OZ_CONSUMABLES.filter((id) => id !== ENERGETICO);

  // [name, from ms, to ms, base level, consumables, Tyr on, packet cap]. EDP is cast (114 + 131) and
  // Aplicar Toxina is up throughout; Tyr was off between 242 s and 559 s, the Energético between
  // 443 s and 563 s, and 6 M is the cut between a normal packet and the doubled ones of the STR pulses.
  it.each([
    ['46-234 s (Tyr, Energético)', 46_277, 234_000, 148, OZ_CONSUMABLES, true, 6_500_000],
    ['258-335 s (Energético)', 258_000, 334_565, 148, OZ_CONSUMABLES, false, 6_500_000],
    ['335-443 s (Energético, level 149)', 334_565, 443_064, 149, OZ_CONSUMABLES, false, 6_500_000],
    ['443-544 s (Energético off)', 443_064, 543_990, 149, WITHOUT_ENERGETICO, false, 6_000_000],
    ['576-604 s (Tyr, Energético)', 576_000, 604_343, 149, OZ_CONSUMABLES, true, 6_500_000],
  ] as [string, number, number, number, number[], boolean, number][])('%s: every packet is a roll, the smallest is the floor', (_name, from, to, level, consumables, tyr, cap) => {
    const seen = packets(rec, from, to, cap).filter((v) => v > 3_000_000);
    const s: State = { level, jobLevel: 44, stats, consumables: tyr ? [...consumables, TYR] : consumables, edp: true, toxin: true, shadowSoul: true };
    const dmg = engine(rec, s);
    const grid = rolls(rec, s);
    expect(seen.length).toBeGreaterThan(10);
    expect(seen.filter((v) => !grid.includes(v))).toEqual([]);
    expect([grid[0], grid[97]]).toEqual([dmg.skillMinDamage, dmg.skillMaxDamage]);
    expect(Math.min(...seen)).toBe(dmg.skillMinDamage);
    expect(Math.max(...seen)).toBeLessThanOrEqual(dmg.skillMaxDamage);
  });

  it('0-46 s (base 147): the seven casts before the level-up are all rolls', () => {
    const seen = packets(rec, 0, 46_277);
    const grid = rolls(rec, { level: 147, jobLevel: 44, stats, consumables: [...OZ_CONSUMABLES, TYR], edp: true, toxin: true, shadowSoul: true });
    expect(seen.length).toBe(7);
    expect(seen.filter((v) => !grid.includes(v))).toEqual([]);
  });

  // 412 base ATK (412,5 cut) + 77 refine + the roll, then EDP's quarter of it, cut again.
  it('every one of the 98 over-refine rolls gives its own weapon ATK and packet', () => {
    const s: State = { level: 148, jobLevel: 44, stats, consumables: [...OZ_CONSUMABLES, TYR], edp: true, toxin: true, shadowSoul: true };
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
      grid = rolls(rec, s);
    } finally {
      proto.getWeaponAtk = original;
    }
    const expected = Array.from({ length: 98 }, (_, i) => 489 + i + 1 + Math.floor((489 + i + 1) / 4));
    expect([...new Set(weaponAtk)]).toEqual(expected);
    expect(grid.every((v, i) => i === 0 || v > grid[i - 1])).toBe(true);
  });
});
