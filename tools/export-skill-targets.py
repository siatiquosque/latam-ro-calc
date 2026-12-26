"""How many cells each skill reaches, for the leveling ranking: data/skills/skill-targets.json.

Source order: RagnarokDB `skills` first (when its raw_json carries a splash/area field), rAthena `skill_db.yml` for the rest.
RagnarokDB's table is still empty, so today everything comes from rAthena (kRO reference, not confirmed on LATAM).

  python tools/export-skill-targets.py [--rathena path/to/skill_db.yml] [--project D:/Developer/RagnarokDB]

Output: { "<English skill name>": { "id": n, "cells": area in cells } }, only for skills that hit more than one cell.
Area: a splash of radius n covers (2n+1)^2 cells; a ground unit uses its Layout (or Range) the same way.
Per-level values keep the median: the calculator does not pick the skill level here, and the top level is often a special case.
"""
import argparse, json, sys
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parent.parent


def widest(value, key):
    """The typical value over the skill's levels (median): the last level often has a special, much larger area."""
    if isinstance(value, list):
        values = sorted(item.get(key, 0) or 0 for item in value)
        return values[len(values) // 2] if values else 0
    return value or 0


def radius(skill):
    splash = widest(skill.get('SplashArea'), 'Area')
    unit = skill.get('Unit') or {}
    layout = widest(unit.get('Layout'), 'Size')
    unit_range = widest(unit.get('Range'), 'Size')
    return max(splash, layout if layout > 0 else unit_range, 0)


def from_ragnarokdb(project):
    sys.path.insert(0, project)
    import db
    conn = db.connect()
    try:
        out = {}
        for row in conn.execute('select id, name, raw_json from skills'):
            raw = json.loads(row['raw_json'] or '{}')
            area = raw.get('splashArea') or raw.get('splash') or raw.get('area')
            if isinstance(area, int) and area > 0:
                out[row['name']] = {'id': row['id'], 'cells': (2 * area + 1) ** 2}
        return out
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--rathena', default=str(ROOT / '.scratch/skill_db.yml'))
    parser.add_argument('--project', default='D:/Developer/RagnarokDB')
    args = parser.parse_args()
    out = {}
    try:
        out.update(from_ragnarokdb(args.project))
    except Exception as error:  # the table may not exist yet
        print('RagnarokDB skills unavailable:', error)
    fromdb = len(out)
    for skill in yaml.safe_load(Path(args.rathena).read_text(encoding='utf-8'))['Body']:
        name = skill.get('Description')
        r = radius(skill)
        if name and r > 0 and name not in out:
            out[name] = {'id': skill['Id'], 'cells': (2 * r + 1) ** 2}
    target = ROOT / 'data/skills/skill-targets.json'
    target.write_text(json.dumps(dict(sorted(out.items())), ensure_ascii=False, indent=1), encoding='utf-8')
    print(f'{len(out)} area skills ({fromdb} from RagnarokDB) -> {target.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
