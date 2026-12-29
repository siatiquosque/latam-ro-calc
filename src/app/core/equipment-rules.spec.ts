import { describe, expect, it } from 'vitest';
import { enchantCombinationError, refineLimitFor } from './equipment-rules';

const orb = (n: number) => ({ aegisName: `Automatic_Orb${n}`, name: `Módulo ${n}` });
describe('NPC equipment limits', () => {
  it('caps shadows at +10 while normal gear can reach +20', () => {
    expect(refineLimitFor('shadowWeapon')).toBe(10);
    expect(refineLimitFor('shadowPendant')).toBe(10);
    expect(refineLimitFor('weapon')).toBe(20);
  });
  it('rejects duplicated P-Geral, allows two B-VIT but not three', () => {
    const item = { aegisName: 'Auto_B_L' };
    expect(enchantCombinationError(item, [orb(39), orb(39)])).toContain('máximo 1');
    expect(enchantCombinationError(item, [orb(3), orb(3), orb(39)])).toBeUndefined();
    expect(enchantCombinationError(item, [orb(3), orb(3), orb(3)])).toContain('máximo 2');
  });
  it('allows two different Fantásticos, rejects three or repeats', () => {
    const item = { aegisName: 'Auto_Leg_A' };
    expect(enchantCombinationError(item, [orb(40), orb(43), orb(15)])).toBeUndefined();
    expect(enchantCombinationError(item, [orb(40), orb(41), orb(43)])).toContain('2 encantamentos');
    expect(enchantCombinationError(item, [orb(40), orb(40)])).toContain('máximo 1');
  });
  it('uses the shield-specific repeat limit for M-Rapidez', () => {
    expect(enchantCombinationError({ aegisName: 'Auto_Shield_A_LT' }, [orb(21), orb(21)])).toContain('máximo 1');
    expect(enchantCombinationError({ aegisName: 'Auto_Engine_A' }, [orb(21), orb(21)])).toBeUndefined();
  });
  const named = (aegisName: string) => ({ aegisName, name: aegisName });
  const times = (n: number, aegisName: string) => Array.from({ length: n }, () => named(aegisName));

  it('applies the same limits to the [Apoio] pieces', () => {
    expect(enchantCombinationError({ aegisName: 'E_Auto_Armor_B' }, [orb(62), orb(62), orb(62)])).toContain('máximo 2');
    expect(enchantCombinationError({ aegisName: 'E_Auto_Leg_B' }, [orb(41), orb(41)])).toContain('máximo 1');
  });
  it('caps Ilusión enchants per browiki and leaves the unlisted shield alone', () => {
    expect(enchantCombinationError({ aegisName: 'E_Illusion_Armor_A' }, times(3, 'Improve_Orb_Matk'))).toContain('máximo 2');
    expect(enchantCombinationError({ aegisName: 'Illusion_Armor_A' }, times(3, '마력석_초록'))).toBeUndefined();
    expect(enchantCombinationError({ aegisName: 'Illusion_B_R' }, times(2, 'Spell5'))).toContain('máximo 1');
    expect(enchantCombinationError({ aegisName: 'Illusion_Leg_A' }, [named('Improve_Orb_L_STR'), named('Improve_Orb_L_AGI')])).toContain('1 encantamento Lendário');
    expect(enchantCombinationError({ aegisName: 'Illusion_Shield_B' }, times(2, 'Improve_Orb_Matk'))).toContain('no máximo 1');
    expect(enchantCombinationError({ aegisName: 'Illusion_Shield_A' }, times(3, '마력석_초록'))).toBeUndefined();
  });
  it('caps Excelion by piece', () => {
    expect(enchantCombinationError({ aegisName: 'Excelion_Suit' }, times(3, 'Reactor_A_ATK'))).toBeUndefined();
    expect(enchantCombinationError({ aegisName: 'Excelion_Boots' }, times(2, 'Reactor_A_ATK'))).toContain('máximo 1');
    expect(enchantCombinationError({ aegisName: 'Excelion_Boots' }, times(3, 'Reactor_Cure_101'))).toBeUndefined();
    expect(enchantCombinationError({ aegisName: 'Excelion_Wing' }, times(2, 'Reactor_A_AVOI'))).toContain('máximo 1');
  });
  it('takes X twice and Q once on the Motor Desbravador', () => {
    const item = { aegisName: 'Explorer_Engine_LT' };
    expect(enchantCombinationError(item, times(2, 'Release_Of_Magic'))).toBeUndefined();
    expect(enchantCombinationError(item, times(2, '마법석'))).toContain('máximo 1');
  });
});

describe('Coelho Macabro-LT', () => {
  it('takes a single enchant', () => {
    const shield = { aegisName: 'Mad_Bunny_K_LT' };
    const orb = { aegisName: 'Mad_Bunny_Enchant_7_3' };
    expect(enchantCombinationError(shield, [orb])).toBeUndefined();
    expect(enchantCombinationError(shield, [orb, orb])).toBe('Coelho Macabro-LT: aceita só 1 encantamento.');
  });
});
