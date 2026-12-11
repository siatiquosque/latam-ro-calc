import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeReplay } from 'rrfparser';
import { Calculator } from 'src/app/core/calculator';
import { CalculatorController } from 'src/app/core/calculator-controller';
import { parseOptionScripts } from 'src/app/core/option-scripts';
import { SKILL_ID_BY_NAME } from 'src/app/skills';
import { loadReplayFixture } from 'src/app/replay/__tests__/load-fixture';
import { replayToModel } from 'src/app/replay/replay-to-model';
import { AssassinCross } from './AssassinCross';

/**
 * Freyanovice_AC09, Algoz Nv 99/70, Katar Rubi, on tra_fild against the Neutral training
 * dummy (21077). 17 Destruidor de Almas Nv 10 packets: 9 before Veneno Mortal (EFST 114 and
 * 131 switch on together at 168 443 ms, a Nv 5 Encantar com Veneno Mortal) and 8 after.
 *
 * The importer reads the stats off the session header (all 1), but the recorder spent the
 * points on camera: `ZC_COUPLESTATUS` carries STR base 99 at 35 498 ms and LUK base 96 at
 * 28 100 ms, so both are overridden here. INT stays 1, which is why this file confirms the
 * STR term but cannot say anything about the INT one.
 *
 * Nothing else is on: no buff beyond EFST 114/131 and the bookkeeping ids.
 */

const items = JSON.parse(readFileSync('src/assets/demo/data/item.json', 'utf8'));
const monsters = JSON.parse(readFileSync('src/assets/demo/data/monster.json', 'utf8'));
const hpSpTable = JSON.parse(readFileSync('src/assets/demo/data/hp_sp_table.json', 'utf8'));

const SOUL_DESTROYER = 379;
const EDP_ON_MS = 168443;
const DUMMY = '21077';

const replay: any = decodeReplay(loadReplayFixture('ac-soul-destroyer-edp.rrf'));

function sim(edp: number) {
  const m = replayToModel(replay, items).model as any;
  const cls: any = new AssassinCross();
  const b = cls.getJobBonusStatus(m.jobLevel);
  Object.assign(m, {
    str: 99, luk: 96,
    jobStr: b.str, jobAgi: b.agi, jobVit: b.vit, jobInt: b.int, jobDex: b.dex, jobLuk: b.luk,
    jobPow: b.pow, jobSta: b.sta, jobWis: b.wis, jobSpl: b.spl, jobCon: b.con, jobCrt: b.crt,
  });
  const learned: Record<number, number> = {};
  for (const [id, lv] of replay.learnedSkills) learned[id] = lv;
  const passiveIds = cls.passiveSkills.map((p: any) => {
    const sid = SKILL_ID_BY_NAME[p.name];
    return sid ? learned[sid] ?? 0 : 0;
  });
  const activeIds = cls.activeSkills.map((a: any) => (a.name === 'Enchant Deadly Poison' ? edp : 0));
  const { equipAtks, masteryAtks, activeSkillNames, learnedSkillMap } = cls
    .setLearnSkills({ activeSkillIds: activeIds, passiveSkillIds: passiveIds }).getSkillBonusAndName();
  const value = 'Soul Destroyer==10';
  m.selectedAtkSkill = value;
  const calc = new Calculator().setMasterItems(items).setHpSpTable(hpSpTable).setClass(cls);
  calc.loadItemFromModel(m);
  new CalculatorController().runChain(calc, {
    monster: monsters[DUMMY], equipAtks, masteryAtks, buffEquips: {}, buffMasterys: {},
    consumeData: [], aspdPotion: undefined,
    extraOptionScripts: parseOptionScripts((m.rawOptionTxts ?? []).filter(Boolean)),
    activeSkillNames, learnedSkillMap, selectedAtkSkill: value, selectedChances: [], usedHpL: false,
  } as any);
  const ds: any = (calc as any).damageSummary;
  const tot: any = calc.getTotalSummary();
  return {
    atkStatus: tot.calc.totalStatusAtk as number,
    equipAtk: ((tot.weapon?.baseWeaponAtk ?? 0) + (tot.weapon?.refineBonus ?? 0) + tot.calc.totalEquipAtk) as number,
    ratio: ds.baseSkillDamage as number,
    noCri: [Math.round(ds.skillMinDamageNoCri), Math.round(ds.skillMaxDamageNoCri)] as [number, number],
    cri: [Math.round(ds.skillMinDamage), Math.round(ds.skillMaxDamage)] as [number, number],
  };
}

const packets: any[] = (replay.damage ?? []).filter(
  (d: any) => d.source === replay.sessionInfo.aid && d.skillId === SOUL_DESTROYER,
);

describe('Algoz — Destruidor de Almas Nv 10 against the recording (Freyanovice_AC09)', () => {
  it('has 9 packets before Veneno Mortal and 8 after, one hit each', () => {
    expect(packets.filter((d) => d.time < EDP_ON_MS)).toHaveLength(9);
    expect(packets.filter((d) => d.time > EDP_ON_MS)).toHaveLength(8);
    expect(packets.every((d) => d.hits === 1)).toBe(true);
  });

  it('reproduces the status window the client sent (ATQ 215, ATQ Equip. 425)', () => {
    const { atkStatus, equipAtk } = sim(0);
    expect(atkStatus).toBe(215);
    expect(equipAtk).toBe(425);
  });

  it('reads the ratio as floor((10 x 150 + STR 109 + INT 1) x 99 / 100) = 1593%', () => {
    expect(sim(0).ratio).toBe(1593);
  });

  it.each([
    { fase: 'sem Veneno Mortal', edp: 0, inPhase: (t: number) => t < EDP_ON_MS },
    { fase: 'com Veneno Mortal', edp: 1, inPhase: (t: number) => t > EDP_ON_MS },
  ])('brackets every packet $fase, crit and non-crit', ({ edp, inPhase }) => {
    const { noCri, cri } = sim(edp);
    const phase = packets.filter((d) => inPhase(d.time));
    expect(phase.length).toBeGreaterThan(0);
    for (const d of phase) {
      const [lo, hi] = d.damage > noCri[1] ? cri : noCri;
      expect(d.damage, `${d.time} ms`).toBeGreaterThanOrEqual(lo);
      expect(d.damage, `${d.time} ms`).toBeLessThanOrEqual(hi);
    }
    // Both outcomes are present, so each range is exercised and not only one of them.
    expect(phase.some((d) => d.damage > noCri[1])).toBe(true);
    expect(phase.some((d) => d.damage <= noCri[1])).toBe(true);
  });

  /**
   * The STR term is what the packets can prove: it is 109 of 1610, so dropping it moves the
   * crit midpoint by 6,8% while the recorded crits sit within 0,4% of the engine's midpoint.
   */
  it('puts the recorded crits on the engine midpoint, which a ratio without STR would miss by 6,8%', () => {
    for (const edp of [0, 1]) {
      const { cri } = sim(edp);
      const mid = (cri[0] + cri[1]) / 2;
      const crits = packets.filter((d) => (edp ? d.time > EDP_ON_MS : d.time < EDP_ON_MS) && d.damage > mid * 0.75);
      const mean = crits.reduce((s, d) => s + d.damage, 0) / crits.length;
      expect(Math.abs(mean / mid - 1)).toBeLessThan(0.02);
    }
  });
});
