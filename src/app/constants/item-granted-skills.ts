import type { AtkSkillModel } from '../jobs/_character-base.abstract';
import { ElementType } from './element-type.const';

/**
 * Attack skills an equipment set lets the wearer cast, whatever the class. Today only the Amuleto Oriental (490150) +
 * Amuleto Ocidental (490151) set: Bolas de Fogo level 3. Ratio as in the client table (140% + 20% per level);
 * cast, after-cast delay, area and the 75% splash edge are rAthena's MG_FIREBALL (kRO reference, not measured on LATAM).
 */
const FIRE_BALL_SET: AtkSkillModel = {
  name: 'Fire Ball', label: 'Fire Ball Lv3', value: 'Fire Ball==3',
  levelList: [{ label: 'Fire Ball Nv3', value: 'Fire Ball==3' }],
  acd: 0.7, fct: 0.2, vct: 0.8, cd: 0,
  element: ElementType.Fire, isMatk: true, splashEdgeRatio: 0.75,
  formula: ({ skillLevel }) => 140 + 20 * skillLevel,
};

const SETS: { items: number[]; skill: AtkSkillModel }[] = [{ items: [490150, 490151], skill: FIRE_BALL_SET }];

export function grantedAtkSkills(model: { accLeft?: number; accRight?: number } | undefined): AtkSkillModel[] {
  const worn = new Set([model?.accLeft, model?.accRight]);
  return SETS.filter((set) => set.items.every((id) => worn.has(id))).map((set) => set.skill);
}

/** Every granted skill, for the damage engine to find a selected one by value. The pickers only offer it while worn. */
export const ITEM_GRANTED_SKILLS: AtkSkillModel[] = SETS.map((set) => set.skill);
