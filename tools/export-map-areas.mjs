#!/usr/bin/env node
// Walkable area of each farmable map, read from the LATAM client's data.grf (.gat files).
//
// RagnarokDB has no map geometry, and the leveling ranking needs it: how far apart the monsters of a map are decides
// the time between kills. Only the maps that appear in src/assets/demo/data/leveling-monsters.json are read.
//
// Usage: node tools/export-map-areas.mjs [--client C:/Gravity/Ragnarok]
// Output: data/maps/map-areas.json  { "<map>": [width, height, walkableCells] }
// Maps the client does not carry (content LATAM has not released) are left out; the ranking treats them as unknown.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeGrf, extractFile, normalize, openGrf } from './lib/grf.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const client = argv.includes('--client') ? argv[argv.indexOf('--client') + 1] : 'C:/Gravity/Ragnarok';

const monsters = JSON.parse(readFileSync(join(ROOT, 'src/assets/demo/data/leveling-monsters.json'), 'utf8'));
const maps = [...new Set(Object.values(monsters).flatMap((entry) => entry.sp.map((spawn) => spawn[0])))].sort();

const grf = openGrf(join(client, 'data.grf'));
try {
  const byName = new Map();
  for (const file of grf.files) if (file.flags & 1) byName.set(normalize(file.filename), file);
  /** rAthena cell types that can be walked on: ground, shallow water and the snipable ground. */
  const WALKABLE = new Set([0, 3, 5]);
  const out = {};
  const missing = [];
  for (const map of maps) {
    const entry = byName.get(`data/${map.toLowerCase()}.gat`);
    if (!entry) { missing.push(map); continue; }
    const gat = Buffer.from(extractFile(grf, entry));
    if (gat.toString('latin1', 0, 4) !== 'GRAT') throw new Error(`${map}: not a GAT file`);
    const width = gat.readInt32LE(6);
    const height = gat.readInt32LE(10);
    let walkable = 0;
    for (let cell = 0, offset = 14; cell < width * height; cell++, offset += 20) {
      if (WALKABLE.has(gat.readUInt32LE(offset + 16))) walkable++;
    }
    out[map] = [width, height, walkable];
  }
  mkdirSync(join(ROOT, 'data/maps'), { recursive: true });
  writeFileSync(join(ROOT, 'data/maps/map-areas.json'), JSON.stringify(out, null, 0) + '\n');
  console.log(`${Object.keys(out).length}/${maps.length} maps read; missing from the client: ${missing.join(', ') || 'none'}`);
} finally {
  closeGrf(grf);
}
