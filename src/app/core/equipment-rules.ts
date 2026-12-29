import { SLOTS_BY_KEY } from '../app-config/equipment-slots';
import { ItemModel } from '../models/item.model';

/** Game limits, independent of a search's chosen investment level. */
export function refineLimitFor(slot: string, item?: Partial<ItemModel>): number {
  const rule = SLOTS_BY_KEY.get(slot as any)?.refine;
  if (rule === 'shadow') return 10;
  if (rule === 'none') return item?.isRefinable ? 20 : 0;
  if (!rule || rule === 'accessory' && !item?.isRefinable) return 0;
  return 20;
}

/**
 * Repeat limits of the enchant NPCs: the per-position pools (enchantPoolsFor) say what a socket offers, these say how
 * many copies one piece takes. Source: the "xN" cells of browiki's table for each family. A family or piece with no
 * published table has no entry here and stays unrestricted — never guess a limit.
 */
interface EnchantFamily {
  label: string;
  /** Matched against the item's aegisName without the `E_` ([Apoio]) prefix, as getEnchants does. */
  item: RegExp;
  /** Copies of one enchant the piece takes. */
  cap(enchant: string, item: string): number;
  /** A ceiling shared by a whole group of enchants. */
  group?: { member: RegExp; max: number; message: string };
}

const ILLUSION_TWICE = new Set([
  'Improve_Orb_Atk', 'Improve_Orb_Matk', 'Improve_Orb_Archer', 'Improve_Orb_Speed', 'Improve_Orb_Cast', 'Improve_Orb_Cri',
  'Improve_Orb_Health', 'Improve_Orb_Heal', '마력석_파랑', '청록색보석', '파란색보석',
]);
const ILLUSION_ONCE = new Set([
  'Improve_Orb_Delay', 'Improve_Orb_Fix', 'Improve_Orb_Above', '마법석화', '마법석풍', '마법석성', '마법석암',
  'Spell5', 'Expert_Archer5', 'Attack_Delay_4', 'Fatal4',
]);

const FAMILIES: EnchantFamily[] = [
  {
    // https://browiki.org/wiki/Equipamentos_Automatron
    label: 'Automatron',
    item: /^Auto_(Armor|Engine|Leg|Shield|B_|BC_)/,
    cap: (enchant, item) => {
      const n = Number(/^Automatic_Orb(\d+)$/.exec(enchant)?.[1]);
      if (!n) return Infinity;
      if (n <= 2) return 3;
      if (n === 21 && item.includes('Shield')) return 1;
      return (n >= 3 && n <= 10) || (n >= 15 && n <= 23) || (n >= 46 && n <= 96) ? 2 : 1;
    },
    group: { member: /^Automatic_Orb4[0-5]$/, max: 2, message: 'Automatron: no máximo 2 encantamentos Fantásticos diferentes por equipamento.' },
  },
  {
    // https://browiki.org/wiki/Equipamentos_Ilusión — the shields have their own table, below.
    label: 'Ilusión',
    item: /^Illusion_(Armor|Engine|Leg|B_|BC_)/,
    cap: (enchant) => {
      if (ILLUSION_TWICE.has(enchant)) return 2;
      return ILLUSION_ONCE.has(enchant) || enchant.startsWith('Improve_Orb_L_') ? 1 : 3;
    },
    group: { member: /^Improve_Orb_L_/, max: 1, message: 'Ilusión: no máximo 1 encantamento Lendário por equipamento.' },
  },
  {
    // https://browiki.org/wiki/Passe_de_Batalha_1 — N- x3, S-HPMax/SPMax/Cura x2, the rest x1.
    label: 'Escudo Ilusión',
    item: /^Illusion_Shield/,
    cap: (enchant) => {
      if (enchant === '마력석_초록' || enchant === '마력석_검정') return 3;
      return ['Improve_Orb_Health', '마력석_파랑', 'Improve_Orb_Heal'].includes(enchant) ? 2 : 1;
    },
  },
  {
    // https://browiki.org/wiki/Equipamento_Excelion
    label: 'Excelion',
    item: /^Excelion_(Suit|Wing|Shield|Boots)/,
    cap: (enchant, item) => {
      if (/^Reactor_(Cure_|T_)/.test(enchant)) return 3;
      if (/^Reactor_A_(DEF|ATK|MATK|MHP|MSP)$/.test(enchant)) return /Suit|Wing/.test(item) ? 3 : 1;
      return 1;
    },
  },
  {
    // https://browiki.org/wiki/Liga_dos_Desbravadores — X- twice, Q- once.
    label: 'Motor Desbravador',
    item: /^Explorer_Engine_LT/,
    cap: (enchant) => ['CastFixed_Delay50', 'Release_Of_Magic', 'Black_Winged_Apostle', 'EternalCity_of_Heaven'].includes(enchant) ? 2 : 1,
  },
  {
    // https://browiki.org/wiki/Predefini%C3%A7%C3%A3o:Coelho_Macabro — one socket; older saves may carry two.
    label: 'Coelho Macabro-LT',
    item: /^Mad_Bunny_K_LT$/,
    cap: () => Infinity,
    group: { member: /^Mad_Bunny_Enchant_/, max: 1, message: 'Coelho Macabro-LT: aceita só 1 encantamento.' },
  },
];

const familyOf = (item: Pick<ItemModel, 'aegisName'> | undefined) => {
  const aegis = item?.aegisName?.replace(/^E_/, '') ?? '';
  const family = FAMILIES.find((entry) => entry.item.test(aegis));
  return family && { family, aegis };
};

export const hasEnchantLimits = (item: Pick<ItemModel, 'aegisName'> | undefined): boolean => !!familyOf(item);

/** Why this set of enchants cannot exist on the piece, or undefined. */
export function enchantCombinationError(item: Pick<ItemModel, 'aegisName'> | undefined, enchants: readonly (Partial<ItemModel> | undefined)[]): string | undefined {
  const match = familyOf(item);
  if (!match) return undefined;
  const { family, aegis } = match;
  const counts = new Map<string, number>();
  let grouped = 0;
  for (const enchant of enchants) {
    const name = enchant?.aegisName;
    if (!name) continue;
    const cap = family.cap(name, aegis);
    const count = (counts.get(name) ?? 0) + 1;
    counts.set(name, count);
    if (count > cap) return `${enchant.name ?? name}: no máximo ${cap} por equipamento ${family.label}.`;
    if (family.group?.member.test(name) && ++grouped > family.group.max) return family.group.message;
  }
  return undefined;
}
