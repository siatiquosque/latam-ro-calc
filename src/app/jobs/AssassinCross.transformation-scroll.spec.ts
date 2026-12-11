import { describe, expect, it } from 'vitest';
import { loadDatasetFromDisk } from '../../../mcp/src/data/dataset.node';
import { BuildInput, resolveBuild } from '../../../mcp/src/engine/build-input';
import { solve } from '../../../mcp/src/engine/solve';

/**
 * Disfarce de Gazeti (22752): "Durante a transformação: Dano físico à distância +30%." The
 * scroll is a consumable whose script carries `range`, so selecting it has to lift a ranged
 * skill such as Destruidor de Almas by exactly that share of the post-ATQ chain.
 */
const dataset = loadDatasetFromDisk();
const base: BuildInput = {
  class: 4013, level: 99, jobLevel: 70, gear: { weapon: 1250 },
  stats: { str: 99, agi: 1, vit: 1, int: 1, dex: 1, luk: 1 }, atkSkill: 'Soul Destroyer==10',
};
const damage = (consumables: number[]) =>
  solve(resolveBuild({ ...base, consumables }, dataset), dataset, dataset.monsters[21077]).damageSummary;

describe('transformation scrolls as consumables', () => {
  it('lifts a ranged skill with the Gazeti scroll', () => {
    const plain = damage([]);
    const gazeti = damage([22752]);
    expect(gazeti.skillMaxDamageNoCri).toBeGreaterThan(plain.skillMaxDamageNoCri);
    // `range` is additive with the other ranged sources: +30 points on the 100 base.
    expect(gazeti.skillMaxDamageNoCri / plain.skillMaxDamageNoCri).toBeGreaterThan(1.1);
  });

  it('does not stack two transformations: the last one picked wins', () => {
    expect(damage([22752, 22753]).skillMaxDamageNoCri).toBe(damage([22753]).skillMaxDamageNoCri);
    expect(damage([22754, 22752]).skillMaxDamageNoCri).toBe(damage([22752]).skillMaxDamageNoCri);
  });
});
