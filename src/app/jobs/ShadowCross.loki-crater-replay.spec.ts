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

/** Helper copied from ShadowCross.edp-carried-basic-replay.spec.ts: replays the recording at time `t` and runs the engine. */
const items = JSON.parse(readFileSync('src/assets/demo/data/item.json', 'utf8'));
const monsters = JSON.parse(readFileSync('src/assets/demo/data/monster.json', 'utf8'));
const hpSpTable = JSON.parse(readFileSync('src/assets/demo/data/hp_sp_table.json', 'utf8'));

const NEUTRO = '21077';
const TALENTS = { pow: 26, sta: 0, wis: 0, spl: 0, con: 0, crt: 0 };

interface State {
  file: string;
  t: number;
  actives?: Record<string, number>;
  skill?: string; buffs?: any; extra?: any[];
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
  
  m.consumables = [];
  m.selectedAtkSkill = state.skill ?? 'Cross Impact==5';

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
    crit: ds.skillMaxDamage as number, noCri: [ds.skillMinDamageNoCri, ds.skillMaxDamageNoCri], hits: ds.skillTotalHit, cmin: ds.skillMinDamage,
    critMin: ds.skillMinDamage as number,
    restRes: nodes.find((n) => n.id === 'restRes')?.value as number,
    window: { 6: c.maxHp, 41: c.totalStatusAtk, 45: c.softDef, 47: c.softMdef, 49: c.totalHit, 50: c.totalFlee, 225: traits.pAtk, 227: c.res, 228: c.mres, 230: traits.cRate } as Record<number, number>,
    atkEquip: calc.getTotalSummary().weapon.baseWeaponAtk + calc.getTotalSummary().weapon.refineBonus + c.totalEquipAtk,
  };
}







const FILE = 'sc-gx8-loki-crater.rrf';

/**
 * TESTE_GX8.rrf — Executor 205, Katar 28022 +0 the whole file, POD 26, no party, no EDP: the
 * only statuses on the character are Lâminas de Loki (339), pós-atraso and account perks.
 * The packets of Impacto Brutal and Impacto Cratera repeat to the unit (every one a
 * critical at max ATQ), so each fixes the skill table on its own:
 *  - Impacto Brutal Nv5: 59.050 per hit — 3 hits (177.150), 5 inside Ocultação (295.250).
 *    That is (5 × 90% + POD 31 × 5%) × 205/100 = 1.240%; the 60%/level the engine carried
 *    before gave 44.349.
 *  - Impacto Cratera Nv1: 16.776 per hit, one hit per Ponto de Rotação (10 → 167.760).
 *    (80% + POD 31 × 3%) × 205/100 = 354,65%, floored to 354% before the Katar ×1,2.
 * Lâminas de Loki is exact on its own range; Castigo de Loki grows with the rotation points.
 */
describe('TESTE_GX8 — Impacto Brutal', () => {
  it('Nv5 is 59.050 per hit, 3 hits (177.150)', () => {
    const r = simulate({ file: FILE, t: 50000, actives: {}, skill: 'Savage Impact==5' });
    expect([r.crit, r.cmin, r.hits]).toEqual([59050, 59050, 3]);
    expect(r.crit * r.hits).toBe(177150);
  });

  it('inside Ocultação it is 5 hits (295.250)', () => {
    const r = simulate({ file: FILE, t: 50000, actives: { 'Cloaking Exceed': 5 }, skill: 'Savage Impact==5' });
    expect([r.crit, r.hits]).toEqual([59050, 5]);
    expect(r.crit * r.hits).toBe(295250);
  });
});

describe('TESTE_GX8 — Impacto Cratera', () => {
  it('Nv1 with 10 rotation points is 10 hits of 16.776 (167.760)', () => {
    const r = simulate({ file: FILE, t: 50000, actives: { 'Spin Count': 10 }, skill: 'Impact Crater==1' });
    expect([r.crit, r.cmin, r.hits]).toEqual([16776, 16776, 10]);
    expect(r.crit * r.hits).toBe(167760);
  });
});

describe('TESTE_GX8 — Lâminas de Loki / Castigo de Loki', () => {
  const replay: any = decodeReplay(loadReplayFixture(FILE));
  const own = (id: number) => replay.damage.filter((e: any) => e.source === replay.sessionInfo.aid && e.skillId === id).map((e: any) => e.damage as number);

  it('Lâminas de Loki Nv5: the engine range is the recorded range to the unit', () => {
    const rec = own(2036);
    const r = simulate({ file: FILE, t: 50000, actives: {}, skill: 'Rolling Cutter==5' });
    expect([Math.min(...rec), Math.max(...rec)]).toEqual([r.cmin, r.crit]);
  });

  it('Castigo de Loki Nv5 with 10 rotation points covers every recorded packet', () => {
    const rec = own(2037);
    const r = simulate({ file: FILE, t: 50000, actives: { 'Spin Count': 10 }, skill: 'Cross Ripper Slasher==5' });
    expect(rec.length).toBeGreaterThan(0);
    for (const d of rec) {
      expect(d).toBeGreaterThanOrEqual(r.cmin);
      expect(d).toBeLessThanOrEqual(r.crit);
    }
  });
});
