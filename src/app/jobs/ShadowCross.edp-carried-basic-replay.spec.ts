import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeReplay } from 'rrfparser';
import { ElementType } from 'src/app/constants';
import { JobBuffs } from 'src/app/constants/job-buffs';
import { Calculator } from 'src/app/core/calculator';
import { CalculatorController, collectBuffBonuses, collectConsumables } from 'src/app/core/calculator-controller';
import { parseOptionScripts } from 'src/app/core/option-scripts';
import { loadReplayFixture } from 'src/app/replay/__tests__/load-fixture';
import { replayToModel } from 'src/app/replay/replay-to-model';
import { SKILL_ID_BY_NAME } from 'src/app/skills';
import { ShadowCross } from './ShadowCross';

/**
 * Shadow Cross Poisoned-Weapon and EDP basic-attack recordings (Ynk, 12/11/2026): Neutral
 * training dummy (21077), Executor 205, POD 26, no buffs, no food, no toxin. Every basic hit is
 * a critical, so each phase is one packet value and a single number to match.
 *
 *  - **sc-edp-carried-gear-steps.rrf** — EDP is up from the first frame (EFST 114 only: it was
 *    carried over a relog, so the 131 a cast brings along never shows). The packets carry **no
 *    +25% poison part on the weapon** — only the equipment ATQ ×4 — and the Infiltrador is
 *    then dressed piece by piece: Botas, Processador, Cota, Coroa, Cachecol, Anel, Asa. Eight
 *    exact numbers, one per piece. The dropdown option "Sim (sem arma de veneno)" is that state.
 *  - **sc-edp-transcendent-set.rrf** — the Transcendental set plus the Infiltrador, then the
 *    Infiltrador alone, then EDP *cast* (EFST 114 + 131, the weapon's +25% poison part back).
 */
const items = JSON.parse(readFileSync('src/assets/demo/data/item.json', 'utf8'));
const monsters = JSON.parse(readFileSync('src/assets/demo/data/monster.json', 'utf8'));
const hpSpTable = JSON.parse(readFileSync('src/assets/demo/data/hp_sp_table.json', 'utf8'));

const NEUTRO = '21077';
const TALENTS = { pow: 26, sta: 0, wis: 0, spl: 0, con: 0, crt: 0 };

interface State {
  file: string;
  t: number;
  actives?: Record<string, number>;
}

function simulate(state: State) {
  const replay: any = decodeReplay(loadReplayFixture(state.file));
  const inv = new Map<any, any>([...replay.initialInventory].map(([k, r]: any) => [k, { ...r, cards: [...(r.cards ?? [])] }]));
  for (const e of replay.equipChanges ?? []) {
    if (e.time > state.t) break;
    const rec = inv.get(e.slot) ?? { slot: e.slot, qty: 1, options: [] };
    inv.set(e.slot, {
      ...rec, itemId: e.itemId, refine: e.refine, grade: e.grade, cards: [...(e.cards ?? [])],
      options: e.options?.length ? e.options : rec.options ?? [], equipped: e.equipped ? e.location : 0,
    });
  }
  const m: any = replayToModel({ ...replay, initialInventory: inv }, items).model;
  Object.assign(m, TALENTS);
  m.class = 4254;
  // Recorded before the 28/10/2026 client, so Adulterar Veneno still ignored 3% TEN per level.
  m.skillFormulaVersion = 'pre-rebalance';
  
  m.consumables = [];
  m.selectedAtkSkill = 'Cross Impact==5';

  const cls: any = new ShadowCross();
  const b = cls.getJobBonusStatus(m.jobLevel);
  Object.assign(m, {
    jobStr: b.str, jobAgi: b.agi, jobVit: b.vit, jobInt: b.int, jobDex: b.dex, jobLuk: b.luk,
    jobPow: b.pow, jobSta: b.sta, jobWis: b.wis, jobSpl: b.spl, jobCon: b.con, jobCrt: b.crt,
  });

  const learned: Record<number, number> = {};
  for (const [id, lv] of replay.learnedSkills) learned[id] = lv;
  const passiveIds = cls.passiveSkills.map((p: any) => {
    const sid = SKILL_ID_BY_NAME[p.name];
    return sid ? learned[sid] ?? 0 : 0;
  });
  // Aplicar Toxina value 2 is Cogumelo Mágico — see the header.
  // The UI has one EDP toggle. The two EFSTs a weapon swap can leave behind are replay-only
  // states: 2 = EFST 114 alone (equipment ×4), 3 = EFST 131 alone (poison part of the weapon).
  const actives = { ...state.actives };
  const edpState = actives['Enchant Deadly Poison'] ?? 0;
  if (edpState >= 2) actives['Enchant Deadly Poison'] = 1;
  const activeIds = cls.activeSkills.map((a: any) => actives[a.name] ?? 0);
  const { equipAtks, masteryAtks, activeSkillNames, learnedSkillMap } = cls
    .setLearnSkills({ activeSkillIds: activeIds, passiveSkillIds: passiveIds })
    .getSkillBonusAndName();
  if (edpState === 2) equipAtks['Enchant Deadly Poison'] = { edp: 1, edpNoPoisonWeapon: 1 };
  if (edpState === 3) equipAtks['Enchant Deadly Poison'] = { edpWeaponOnly: 1 };

  const buffs = { ...state.buffs };
  const { equipAtk: buffEquips, masteryAtk: buffMasterys }: any = collectBuffBonuses(
    JobBuffs as any,
    JobBuffs.map((x: any) => buffs[x.name] ?? 0),
    activeSkillNames,
  );

  // The Baby Shark event bonuses are dated; judge them on the night of the recording.
  const recordedAt = new Date(replay.sessionInfo.recordedAt);
  const calc = new Calculator().setMasterItems(items).setHpSpTable(hpSpTable).setClass(cls).setClock(() => recordedAt);
  calc.loadItemFromModel(m);
  new CalculatorController().runChain(calc, {
    monster: monsters[NEUTRO], equipAtks, masteryAtks, buffEquips, buffMasterys,
    consumeData: collectConsumables(m, items).scripts, aspdPotion: m.aspdPotion,
    extraOptionScripts: [
      ...parseOptionScripts((m.rawOptionTxts ?? []).filter(Boolean)),
      ...(state.extra ?? []),
    ],
    activeSkillNames, learnedSkillMap, selectedAtkSkill: m.selectedAtkSkill, selectedChances: [], usedHpL: false,
  } as any);

  const ds: any = (calc as any).damageSummary;
  const c: any = calc.getTotalSummary().calc;
  const nodes: any[] = ds.skillFormulaGraph?.max?.nodes ?? [];
  const traits = (calc as any).dmgCalculator.traitBonus;
  return {
    basic: ds.criMaxDamage as number,
    basicMin: ds.criMinDamage as number,
    replay,
    critRate: ds.skillCriRateToMonster as number,
    crit: ds.skillMaxDamage as number,
    critMin: ds.skillMinDamage as number,
    restRes: nodes.find((n) => n.id === 'restRes')?.value as number,
    window: { 6: c.maxHp, 41: c.totalStatusAtk, 45: c.softDef, 47: c.softMdef, 49: c.totalHit, 50: c.totalFlee, 225: traits.pAtk, 227: c.res, 228: c.mres, 230: traits.cRate } as Record<number, number>,
    atkEquip: calc.getTotalSummary().weapon.baseWeaponAtk + calc.getTotalSummary().weapon.refineBonus + c.totalEquipAtk,
  };
}





const FULL_EDP = { 'Enchant Deadly Poison': 1 };
const CARRIED_EDP = { 'Enchant Deadly Poison': 2 };

/** [file, time the phase starts, recorded critical packet, EDP state] — read off the recordings. */
const PHASES: Array<[string, number, number, Record<string, number>]> = [
  ['sc-edp-carried-gear-steps.rrf', 0, 4151, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 19023, 4751, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 32400, 5020, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 44057, 5684, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 52724, 12331, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 62819, 12927, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 71786, 13487, CARRIED_EDP],
  ['sc-edp-carried-gear-steps.rrf', 80987, 14749, CARRIED_EDP],
  ['sc-edp-transcendent-set.rrf', 3242, 2293, {}],
  ['sc-edp-transcendent-set.rrf', 28466, 2111, {}],
  ['sc-edp-transcendent-set.rrf', 50075, 4831, FULL_EDP],
];

describe('Shadow Cross basic crits — EDP carried vs cast, gear piece by piece', () => {
  it('the recordings carry exactly those packets', () => {
    for (const file of ['sc-edp-carried-gear-steps.rrf', 'sc-edp-transcendent-set.rrf']) {
      const replay: any = decodeReplay(loadReplayFixture(file));
      const me = replay.sessionInfo.aid;
      const values = new Set(replay.damage.filter((d: any) => d.source === me && d.skillId === 0).map((d: any) => Number(d.damage)));
      for (const [f, , packet] of PHASES) if (f === file) expect(values.has(packet)).toBe(true);
    }
  });

  for (const [file, t, packet, actives] of PHASES) {
    it(`${file} from ${t} ms: ${packet}`, () => {
      const r = simulate({ file, t, actives });
      expect([r.basicMin, r.basic]).toEqual([packet, packet]);
    });
  }
});

/**
 * Full gear (Katar Patent Shiver +11, Asa +9, Coroa +12...) — every basic hit is a critical
 * that rolls the weapon's variance, so the recording is a span, not a number: the highest
 * packet is the engine's maximum to the point, and the lowest sits inside the engine's range
 * (only 56 / 48 hits, so the roll never reaches the floor).
 */
describe('Shadow Cross basic crits — full gear, EDP cast at 29.712 ms', () => {
  const replay: any = decodeReplay(loadReplayFixture('sc-edp-full-gear-basic.rrf'));
  const me = replay.sessionInfo.aid;
  const hits = replay.damage.filter((d: any) => d.source === me && d.skillId === 0);
  const span = (from: number, to: number) => {
    const v = hits.filter((d: any) => d.time >= from && d.time < to).map((d: any) => Number(d.damage));
    return [Math.min(...v), Math.max(...v)];
  };

  it.each([
    ['without EDP', 0, 29712, {}, 9741],
    ['with EDP cast', 29712, 1e9, FULL_EDP, 29703],
  ] as const)('%s', (_label, from, to, actives, recordedMax) => {
    const [lo, hi] = span(from, to);
    const r = simulate({ file: 'sc-edp-full-gear-basic.rrf', t: from, actives: { ...actives } });
    expect(hi).toBe(recordedMax);
    expect(r.basic).toBe(hi);
    expect(lo).toBeGreaterThanOrEqual(r.basicMin);
  });
});

/**
 * sc-edp-weapon-only-swap.rrf (Ynk, 12/11/2026): after a weapon swap only EFST 131 stays up — the +25%
 * poison part of the weapon, without the equipment ATQ x4 that EFST 114 brings. The two effects are
 * independent, which the dropdown option "Sim (só arma de veneno)" (`edpWeaponOnly`) models. Cross
 * Impact 5 on the Neutral dummy: the critical packets (the over-refine roll makes them vary) all
 * land inside the engine's critical range with it, while the no-EDP model topped out at 335,027,
 * more than 10% under what the recording shows.
 */
describe('Shadow Cross Cross Impact — EFST 131 alone after a weapon swap', () => {
  const file = 'sc-edp-weapon-only-swap.rrf';
  const replay: any = decodeReplay(loadReplayFixture(file));
  const crits: number[] = replay.damage
    .filter((d: any) => d.skillId === 2022 && d.time >= 89174 && d.time <= 122346 && d.damage > 300000)
    .map((d: any) => d.damage);

  // Katar folds into the skill ratio (floor(4407% × 1.2) = 5288%); it used to overshoot by 7-grid steps. The Katar output needs
  // to be ~14 lower in both cases (equivalent to ratio ~4406,6 instead of 4407) — see memory notes.
  // Flips to a failure the day it is fixed, so convert to `it` then.
  it('matches the constant critical at 58.321 ms exactly', () => {
    const r = simulate({ file, t: 58321, actives: { 'Enchant Deadly Poison': 1 } });
    expect(r.crit).toBe(215950);
  });

  // TESTE_GX6.rrf: same Katar (28022 +0), full gear. A dagger (13050) + shadow 13079 is exact; the Katar overshoots by 28 (4 grid steps).
  it('GX7: Katar Metálico, 28022 and bare-handed criticals are exact', () => {
    const f = 'sc-gx7-metalic-katar.rrf';
    expect(simulate({ file: f, t: 11784, actives: {} }).crit).toBe(341103);
    expect(simulate({ file: f, t: 25128, actives: {} }).crit).toBe(399056);
    expect(simulate({ file: f, t: 47036, actives: {} }).crit).toBe(229509);
  });
  it('GX6: dagger + shadow weapon critical is exact', () => {
    expect(simulate({ file: 'sc-gx6-two-katars.rrf', t: 97525, actives: {} }).crit).toBe(284956);
  });

  // Katar Dínamo +11 (610078): its text carries "a cada 10 níveis de base (até o 140): ATQ +3", +5% on
  // Lâminas Retalhadoras / Lâminas de Loki at +9 and +5% against all races at +11 — none of it was in the
  // item. Without them the engine's range tops at 468.125, below all four recorded Cross Impact crits.
  it('GX6: Katar Dínamo +11 crits fall inside the engine range', () => {
    const r = simulate({ file: 'sc-gx6-two-katars.rrf', t: 101725, actives: {} });
    for (const v of [494158, 473942, 475244, 479717]) {
      expect(v).toBeGreaterThanOrEqual(r.critMin);
      expect(v).toBeLessThanOrEqual(r.crit);
    }
  });

  it('GX6: Illusion Infiltrator [2] critical is exact (recorded 399.056)', () => {
    expect(simulate({ file: 'sc-gx6-two-katars.rrf', t: 67056, actives: {} }).crit).toBe(399056);
  });

  it('matches the GX5 control (no EDP, Impositio Manus 5) exactly', () => {
    const g = simulate({ file: 'sc-gx5-cross-impact-control.rrf', t: 1e9, buffs: { 'Impositio Manus': 5 } } as any);
    expect(g.crit).toBe(406651);
  });

  it('has the recorded critical packets', () => {
    expect(crits.length).toBeGreaterThanOrEqual(10);
  });

  it('keeps every recorded critical inside the engine range with the poison weapon alone', () => {
    const r = simulate({ file, t: 93538, actives: { 'Enchant Deadly Poison': 3 } });
    for (const v of crits) {
      expect(v).toBeGreaterThanOrEqual(r.critMin);
      expect(v).toBeLessThanOrEqual(r.crit);
    }
  });
});
