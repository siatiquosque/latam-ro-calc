import { describe, expect, it } from 'vitest';
import items from '../../assets/demo/data/item.json';
import { MVP_CARD_IDS } from './mvp-cards';

const db = items as unknown as Record<string, { name: string; itemTypeId: number }>;

describe('MVP card list', () => {
  it('only holds real cards', () => {
    for (const id of MVP_CARD_IDS) expect(db[id], String(id)).toBeDefined();
  });

  it('includes the cards of MVPs outside the browiki list', () => {
    // 20892 Sakray, 20893 Tiara, 21360 Schulang, 21361 Freyja, 21996 Snowstorm Angel, 21980 Sanctuary Cleaning Chief,
    // plus the golden, space and shadow variants.
    for (const id of [300192, 300193, 300227, 300228, 300473, 300474, 300175, 300217, 300297, 4456, 4509, 4647, 4650]) {
      expect(MVP_CARD_IDS.has(id), String(id)).toBe(true);
    }
  });
});
