import { describe, expect, it } from 'vitest';
import { grantedAtkSkills } from './item-granted-skills';

describe('item-granted skills', () => {
  it('gives Fire Ball level 3 only while both amulets are worn', () => {
    expect(grantedAtkSkills({ accLeft: 490150, accRight: 490151 }).map((skill) => skill.value)).toEqual(['Fire Ball==3']);
    expect(grantedAtkSkills({ accLeft: 490150 })).toEqual([]);
    expect(grantedAtkSkills({ accRight: 490151 })).toEqual([]);
  });
});

describe('Fire Ball splash edge', () => {
  it('takes 75% of the ratio', () => {
    expect(grantedAtkSkills({ accLeft: 490150, accRight: 490151 })[0].splashEdgeRatio).toBe(0.75);
  });
});
