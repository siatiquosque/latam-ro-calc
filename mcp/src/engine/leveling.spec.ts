import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import fixture from './__tests__/fixtures/inquisitor-fogueira-optimization.json';
import { loadDatasetFromDisk } from '../data/dataset.node';
import { config } from '../config';
import { createLevelingOperations, LevelingCatalog, penaltyPercent } from 'src/app/build-analysis/operations/leveling';

const dataset = loadDatasetFromDisk();
const catalog = JSON.parse(readFileSync(resolve(__dirname, '../../../src/assets/demo/data/leveling-monsters.json'), 'utf8')) as LevelingCatalog;
const ops = createLevelingOperations(dataset, config);
const build = { preset: fixture.preset };

describe('penaltyPercent', () => {
  const table: [number, number][] = [[197, 40], [198, 115], [213, 100], [244, 10]];
  it('holds a row until the next one and refuses levels below the table', () => {
    expect(penaltyPercent(table, 196)).toBeUndefined();
    expect(penaltyPercent(table, 197)).toBe(40);
    expect(penaltyPercent(table, 210)).toBe(115);
    expect(penaltyPercent(table, 250)).toBe(10);
  });
});

describe('leveling ranking', () => {
  it('ranks farmable monsters by EXP per hour from real data', async () => {
    const result = await ops.rankLeveling(catalog, { build, level: 200, limit: 8 });
    expect(result.monsters.length).toBeGreaterThan(0);
    const exp = result.monsters.map((row) => row.baseExpPerHour);
    expect(exp).toEqual([...exp].sort((a, b) => b - a));
    for (const row of result.monsters) {
      expect(row.percent).toBeGreaterThanOrEqual(60);
      expect(row.killsPerHour).toBeGreaterThan(0);
      expect(Math.abs(row.baseExpPerHour / (row.killsPerHour * row.densityWeight * row.baseExpPerKill) - 1)).toBeLessThan(0.001);
    }
    expect(result.maps[0].baseExpPerHour).toBe(result.monsters[0].baseExpPerHour);
  }, 120_000);

  it('uses the measured kills per hour of a map and the map filter narrows the result', async () => {
    const base = await ops.rankLeveling(catalog, { build, level: 200, limit: 1 });
    const top = base.monsters[0];
    const capped = await ops.rankLeveling(catalog, { build, level: 200, limit: 100, mobsPerHour: { [top.map]: 10 } });
    const same = capped.maps.find((row: any) => row.map === top.map) as any;
    expect(same.killsPerHour).toBeLessThanOrEqual(10);
    expect(same.measuredMobsPerHour).toBe(10);
    const filtered = await ops.rankLeveling(catalog, { build, level: 200, maps: [top.map], limit: 50 });
    expect(filtered.monsters.every((row) => row.map === top.map)).toBe(true);
  }, 120_000);

  it('weights a map by its density, so a denser map can beat one that pays more EXP per kill', async () => {
    // Only a single-target skill is weighted: the fixture's own skill reaches an area.
    const single = { ...catalog, skills: {} };
    const weighted = await ops.rankLeveling(single, { build, level: 200, limit: 100 });
    const plain = await ops.rankLeveling(single, { build, level: 200, limit: 100, useDensity: false });
    const rows = weighted.maps.filter((row: any) => row.densityPer1000Cells != null) as any[];
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.densityPer1000Cells).toBeCloseTo(row.quantity * 1000 / catalog.areas[row.map][2], 1);
      expect(row.densityWeight).toBeGreaterThanOrEqual(0.25);
      expect(row.densityWeight).toBeLessThanOrEqual(4);
      const flat = plain.maps.find((other: any) => other.map === row.map) as any;
      // Same map and monster: the weight is the only difference.
      if (flat && flat.id === row.id) expect(Math.abs(row.baseExpPerHour / (flat.baseExpPerHour * row.densityWeight) - 1)).toBeLessThan(0.01);
    }
    expect(rows.some((row) => row.densityWeight !== 1)).toBe(true);
    expect(plain.maps.every((row: any) => row.densityWeight === 1)).toBe(true);
    // A measured rate already carries the density.
    const top = weighted.maps[0] as any;
    const measured = await ops.rankLeveling(single, { build, level: 200, limit: 100, mobsPerHour: { [top.map]: 100000 } });
    expect((measured.maps.find((row: any) => row.map === top.map) as any).densityWeight).toBe(1);
  }, 120_000);

  it('leaves out maps LATAM has not released unless asked', async () => {
    const released = await ops.rankLeveling(catalog, { build, level: 240, limit: 100 });
    expect(released.monsters.some((row) => (row as { unreleased?: boolean }).unreleased)).toBe(false);
    expect(released.monsters.map((row) => row.id)).not.toContain(21967);
    const all = await ops.rankLeveling(catalog, { build, level: 240, limit: 100, includeUnreleased: true });
    expect(all.monsters.find((row) => row.id === 21967)).toMatchObject({ unreleased: true });
  }, 120_000);

  it('reports the hours to level when the EXP needed is given', async () => {
    const result = await ops.rankLeveling(catalog, { build, level: 200, limit: 1, expToNext: { base: 1_000_000_000 } });
    expect(result.monsters[0].hoursToBaseLevel).toBeCloseTo(1_000_000_000 / result.monsters[0].baseExpPerHour, 1);
  }, 120_000);
});

describe('area skills', () => {
  it('reaches more monsters per cast on a dense map and none on a single-target skill', async () => {
    const single = await ops.rankLeveling({ ...catalog, skills: {} }, { build, level: 200, limit: 5 });
    expect(single.assumptions.skillCells).toBe(1);
    expect(single.monsters.every((row) => row.packSize === 1)).toBe(true);

    // The build carries `Name==level`; the area table is keyed by the name.
    const area = await ops.rankLeveling({ ...catalog, skills: { [(single.assumptions.skill as string).split('==')[0]]: 169 } }, { build, level: 200, limit: 200 });
    expect(area.assumptions.skillCells).toBe(169);
    // Density counts once: through the pack, never through the map weight as well.
    expect(area.monsters.every((row) => row.densityWeight === 1)).toBe(true);
    const packs = area.monsters.map((row) => row.packSize);
    expect(Math.max(...packs)).toBeGreaterThan(1);
    // Never more monsters than the map holds, and never fewer than the one aimed at.
    for (const row of area.monsters) {
      expect(row.packSize).toBeGreaterThanOrEqual(1);
      expect(row.packSize).toBeLessThanOrEqual(row.quantity);
    }
  }, 120_000);
});
