#!/usr/bin/env python3
"""Export the monsters that can be farmed (EXP, a stat block and a spawn) for the leveling ranking.

Usage: python tools/export-ragnarokdb-leveling.py --project D:/Developer/RagnarokDB
Read-only: uses RagnarokDB's own connection and lock, never writes to it.

Output: src/assets/demo/data/leveling-monsters.json = { monsters, areas }.
`areas` is data/maps/map-areas.json (node tools/export-map-areas.mjs): { map: [width, height, walkableCells] }.
`monsters` is keyed by monster id:
  { n: name, l: level, hp, d: DEF, md: MDEF, r: RES, mr: MRES, s: [STR,AGI,VIT,INT,DEX,LUK],
    ra: race, sz: size, el: "Fire 2", t: "Normal"|"Boss"|"MVP",
    u: 1 only when LATAM has not released it (absent from the client catalog),
    x: [baseExp, jobExp], p: [[playerLevel, percent], ...], sp: [[map, quantity, respawnMs], ...] }
`p` is the EXP penalty table: EXP actually earned = x * percent / 100 at that player level.
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RACES = {'Demi-Human': 'DemiHuman', 'Human': 'DemiHuman', 'Demihuman': 'DemiHuman'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', type=Path, required=True, help='RagnarokDB project containing db.py')
    args = parser.parse_args()
    project = args.project.resolve()
    if not (project / 'db.py').is_file():
        parser.error('The RagnarokDB project must contain db.py')
    sys.path.insert(0, str(project))
    import client_names
    import db

    catalog = client_names.load('mob')
    conn = db.connect()
    try:
        conn.execute('PRAGMA query_only=ON')
        spawns = {}
        for row in conn.execute('SELECT mob_id, map, quantity, respawn_time FROM mob_spawns ORDER BY mob_id, map'):
            spawns.setdefault(row['mob_id'], []).append([row['map'], row['quantity'], row['respawn_time']])
        penalties = {}
        for row in conn.execute('SELECT mob_id, player_level, percent FROM mob_exp_penalty ORDER BY mob_id, player_level'):
            penalties.setdefault(row['mob_id'], []).append([row['player_level'], row['percent']])
        out = {}
        for row in conn.execute('SELECT id, name, name_ptbr, base_exp, job_exp, raw_json FROM mobs WHERE base_exp > 0 ORDER BY id'):
            mob_id = row['id']
            if mob_id not in spawns:
                continue
            raw = json.loads(row['raw_json'])
            needed = ('level', 'health', 'def', 'mDef', 'res', 'mRes', 'str', 'agi', 'vit', 'int', 'dex', 'luk', 'race', 'size', 'element')
            if any(raw.get(key) is None for key in needed):
                continue
            name = client_names.display_name('mob', row, catalog)
            if client_names.is_bad_name(name):
                name = row['name']
            out[str(mob_id)] = {
                'n': name, 'l': raw['level'], 'hp': raw['health'], 'd': raw['def'], 'md': raw['mDef'],
                'r': raw['res'], 'mr': raw['mRes'],
                's': [raw[key] for key in ('str', 'agi', 'vit', 'int', 'dex', 'luk')],
                'ra': RACES.get(raw['race'], raw['race']), 'sz': raw['size'], 'el': raw['element'], 't': raw.get('type') or 'Normal',
                'x': [row['base_exp'], row['job_exp']], 'p': penalties.get(mob_id, []), 'sp': spawns[mob_id],
            }
            if mob_id not in catalog:
                out[str(mob_id)]['u'] = 1
    finally:
        conn.close()
    if not out:
        raise SystemExit('No farmable monsters found; existing file preserved.')
    areas_file = ROOT / 'data/maps/map-areas.json'
    areas = json.loads(areas_file.read_text(encoding='utf-8')) if areas_file.is_file() else {}
    skills_file = ROOT / 'data/skills/skill-targets.json'
    skills = {name: entry['cells'] for name, entry in json.loads(skills_file.read_text(encoding='utf-8')).items()} if skills_file.is_file() else {}
    target = ROOT / 'src/assets/demo/data/leveling-monsters.json'
    target.write_text(json.dumps({'monsters': out, 'areas': areas, 'skills': skills}, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print(f'{len(out)} monsters exported to {target.relative_to(ROOT)} ({target.stat().st_size // 1024} KB)')


if __name__ == '__main__':
    main()
