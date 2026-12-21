#!/usr/bin/env python3
"""Export PT-BR names for the calculator's existing monster IDs.

The LATAM client catalog RagnarokDB publishes (client_names.py) wins over `mobs.name_ptbr`.

Usage: python tools/export-ragnarokdb-monster-names.py --project D:/Developer/RagnarokDB
Uses RagnarokDB's own connection/lock; does not fetch APIs or modify the database.
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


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

    monsters = json.loads((ROOT / 'src/assets/demo/data/monster.json').read_text(encoding='utf-8'))
    client = client_names.load('mob')
    conn = db.connect()
    try:
        conn.execute('PRAGMA query_only=ON')
        stored = {str(row['id']): (row['name_ptbr'] or '').strip() for row in conn.execute(
            'SELECT id, name_ptbr FROM mobs ORDER BY id')}
    finally:
        conn.close()
    names = {}
    for mob_id in sorted({*stored, *map(str, client)} & monsters.keys(), key=int):
        name = client.get(int(mob_id), '').strip() or stored.get(mob_id, '')
        if not client_names.is_bad_name(name):  # empty, Korean or placeholder
            names[mob_id] = name
    if not names:
        raise SystemExit('No PT-BR names found; existing export was preserved.')
    output = ROOT / 'data/monsters/ragnarokdb-names.json'
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(names, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'{len(names)} PT-BR names exported to {output.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
