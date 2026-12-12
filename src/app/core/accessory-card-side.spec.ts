import { cardSideMismatch, CardPosition, MVP_CARD_TAG } from '../constants/card-position.enum';
import { MVP_CARD_IDS } from '../constants/mvp-cards';
import { ITEM_DB, wornBonus } from './__tests__/worn-bonus';

/** A card made for one hand fits any accessory, but only counts worn on that side. */

const PHANTOM_WOLF = 300223; // Carta Lobo Fantasma, mão direita: melee +6
const ACC = 490863;

const melee = (t: Record<string, number>) => t.melee ?? 0;

describe('cartas de acessório de uma mão só', () => {
  it('data: Lobo Fantasma é carta de mão direita', () => {
    expect(ITEM_DB[PHANTOM_WOLF].compositionPos).toBe(CardPosition.AccR);
  });

  it('conta no acessório direito', () => {
    expect(melee(wornBonus({ accRight: ACC, accRightCard: PHANTOM_WOLF }))).toBeGreaterThanOrEqual(6);
  });

  it('não conta no acessório esquerdo', () => {
    const left = wornBonus({ accLeft: ACC, accLeftCard: PHANTOM_WOLF });
    const none = wornBonus({ accLeft: ACC });
    expect(melee(left)).toBe(melee(none));
  });

  it('cardSideMismatch só barra o lado oposto', () => {
    expect(cardSideMismatch('accLeftCard', CardPosition.AccR)).toBe(true);
    expect(cardSideMismatch('accRightCard', CardPosition.AccL)).toBe(true);
    expect(cardSideMismatch('accLeftCard', CardPosition.AccL)).toBe(false);
    expect(cardSideMismatch('accRightCard', CardPosition.Acc)).toBe(false);
    expect(cardSideMismatch('armorCard', CardPosition.AccR)).toBe(false);
  });
});

describe('tag de MVP', () => {
  it('tem tag e cartas de MVP conhecidas', () => {
    expect(MVP_CARD_TAG).toBe('[MVP]');
    expect(MVP_CARD_IDS.has(4302)).toBe(true);
  });
});
