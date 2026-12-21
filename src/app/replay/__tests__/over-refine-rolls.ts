import { DamageCalculator } from 'src/app/core/damage-calculator';

/**
 * `damage()` once for every over-refine roll, `rnd() % over + 1`, of the weapon in hand. A critical
 * whose only random part is that roll must land on one of these values, to the unit.
 */
export function overRefineRolls(damage: () => number): number[] {
  const proto: any = DamageCalculator.prototype;
  const original = proto.getWeaponAtk;
  let over = 0;
  let forced: number | undefined;
  proto.getWeaponAtk = function (this: any, p: any) {
    const weapon = p.weapon ?? this.weaponData;
    over = weapon.data.overUpgradeBonus;
    return original.call(this, forced ? { ...p, weapon: { ...weapon, data: { ...weapon.data, overUpgradeBonus: forced } } } : p);
  };
  try {
    damage();
    return Array.from({ length: over }, (_, i) => {
      forced = i + 1;
      return damage();
    });
  } finally {
    proto.getWeaponAtk = original;
  }
}
