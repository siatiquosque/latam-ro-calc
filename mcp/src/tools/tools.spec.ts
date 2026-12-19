/**
 * Tool contract tests. These call the registered handlers through a real in-memory
 * MCP client, so the zod schemas and result shapes are exercised exactly as an agent
 * would hit them — including the serialized-size ceilings, which are the regression
 * guard for token cost.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, beforeAll, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadDatasetFromDisk } from '../data/dataset.node';
import { createMcpServer } from '../mcp-server';
import { config } from '../config';
import { decodeCustomBundle } from 'src/app/core/custom-item-library';
import { CUSTOM_ITEM_MIN_ID } from 'src/app/core/custom-items';

const dataset = loadDatasetFromDisk();
let client: Client;

/** Every tool returns a single JSON text block. */
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res: any = await client.callTool({ name, arguments: args });
  const text = res.content[0].text as string;
  return { data: JSON.parse(text), bytes: text.length, isError: !!res.isError };
};

beforeAll(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'spec', version: '1.0.0' });
  await Promise.all([createMcpServer(dataset).connect(serverTransport), client.connect(clientTransport)]);
});

describe('tool surface', () => {
  it('advertises the full build schema once, so the tool list stays small', async () => {
    const list = await client.listTools();
    expect(JSON.stringify(list).length).toBeLessThan(58_000);
    const withFullBuild = list.tools.filter((tool) => JSON.stringify(tool.inputSchema).includes('"jobLevel"'));
    expect(withFullBuild.map((tool) => tool.name)).toEqual(['calculate']);
  });

  it('still validates the build against the full schema when the tool advertises the compact one', async () => {
    const result: any = await client.callTool({ name: 'optimize_slot', arguments: { build: { class: 4262, level: 999 }, slot: 'weapon', candidates: [560037] } }).catch((error) => ({ isError: true, content: [{ text: String(error) }] }));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/level|300|validation/i);
  });

  it('rejects an unknown build or target field instead of silently calculating something else', async () => {
    // `classId` instead of `class` fell back to the default class, and `target: { id }` to the defenseless dummy, both with a plausible result.
    for (const args of [{ build: { classId: 4255, level: 200 } }, { build: { class: 4255, level: 200 }, target: { id: 1039 } }, { build: { class: 4255, level: 200 }, targets: [{ monsterId: 1039 }] }]) {
      const result: any = await client.callTool({ name: 'calculate', arguments: args }).catch((error) => ({ isError: true, content: [{ text: String(error) }] }));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/desconhecido.*(classId|targets|id)\b.*v[aá]lidos/i);
    }
  });

  it('exposes the full set', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'calculate',
        'compare_builds',
        'create_custom_items',
        'damage_table',
        'get_acquisition',
        'get_custom_item_schema',
        'guide',
        'get_item',
        'get_monster',
        'get_skill',
        'get_build_context',
        'item_description',
        'list_bonus_keys',
        'list_classes',
        'list_skills',
        'evaluate_variants',
        'explain_damage',
        'find_synergies',
        'optimize_build',
        'optimize_slot',
        'optimize_stats',
        'scan_slot',
        'parse_share_link',
        'search_items',
        'search_monsters',
        'share_link',
        'slot_options',
        'uncatalogued_pools',
        'validate_build',
        'validate_custom_items',
      ].sort(),
    );
  });
});

describe('tool schemas', () => {
  it('stay in plain JSON Schema: no tuple items, no additionalItems, no propertyNames (ChatGPT validates tool schemas strictly)', async () => {
    const tools = (await client.listTools()).tools;
    const offenders: string[] = [];
    const walk = (node: unknown, where: string) => {
      if (Array.isArray(node)) { node.forEach((entry, index) => walk(entry, `${where}[${index}]`)); return; }
      if (!node || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      if (Array.isArray(record['items'])) offenders.push(`${where}: items is a list (tuple)`);
      for (const key of ['additionalItems', 'propertyNames', 'prefixItems', 'patternProperties']) if (key in record) offenders.push(`${where}: ${key}`);
      if (record['type'] === 'array' && !('items' in record)) offenders.push(`${where}: array without items`);
      for (const [key, value] of Object.entries(record)) walk(value, `${where}.${key}`);
    };
    for (const tool of tools) walk(tool.inputSchema, tool.name);
    expect(offenders).toEqual([]);
  });
});

describe('tool annotations', () => {
  it('declares the three hints ChatGPT requires on every tool, and marks only the link makers as writers', async () => {
    const tools = (await client.listTools()).tools;
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject({ destructiveHint: false, openWorldHint: false });
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
    }
    const writers = tools.filter((tool) => tool.annotations?.readOnlyHint === false).map((tool) => tool.name).sort();
    expect(writers).toEqual(['create_custom_items', 'share_link']);
  });
});

describe('custom item tools', () => {
  const first = CUSTOM_ITEM_MIN_ID + 500;
  const second = CUSTOM_ITEM_MIN_ID + 501;
  const items = [
    { id: first, name: 'Espada MCP', kind: 'weapon', itemSubTypeId: 257, itemLevel: 5, attack: 100,
      script: { atk: [`EQUIP_ID[${second}]20`] } },
    { id: second, name: 'Carta MCP', kind: 'card', script: { cri: ['5'] } },
  ];

  it('validates and returns one portable link for a forward-reference batch', async () => {
    const validated = await call('validate_custom_items', { items });
    expect(validated.data.valid).toBe(true);
    const mocked = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 503 }));
    const created = await call('create_custom_items', { items });
    mocked.mockRestore();
    expect(created.data.valid).toBe(true);
    expect(created.data.items[0].item).toMatchObject({ id: first, name: 'Espada MCP' });
    const token = new URL(created.data.url).hash.split('customItem=')[1];
    expect(decodeCustomBundle(token).map((item) => item.id)).toEqual([first, second]);
  });

  it('keeps custom-item links on the current domain when the shortener is disabled', async () => {
    const shortUrl = 'https://short.latam-tools.com.br/itens123';
    const mocked = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ short_url: shortUrl }), { status: 200 }));
    const created = await call('create_custom_items', { items });
    expect(created.data.url).toMatch(/^https:\/\/laro-calc\.siatiquosque\.com\.br\//);
    expect(mocked).not.toHaveBeenCalled();
    mocked.mockRestore();
  });

  it('rejects a broken member without returning a partial link', async () => {
    const result = await call('create_custom_items', { items: [items[0], { ...items[1], script: { madeUp: ['1'] } }] });
    expect(result.isError).toBe(true);
    expect(result.data.valid).toBe(false);
    expect(result.data.errors[0].path).toContain('items[1]');
    expect(result.data.url).toBeUndefined();
  });

  it('uses request-local definitions in calculation and carries them into share links', async () => {
    const build = { class: 4257, level: 200, jobLevel: 50, stats: { dex: 130 },
      gear: { weapon: first }, atkSkill: 'Focused Arrow Strike==5', customItems: items };
    const calculated = await call('calculate', { build });
    expect(calculated.isError).toBe(false);
    expect(calculated.data.share).toContain('/s/');
    const fromShare = await call('calculate', { build: { share: calculated.data.share } });
    expect(fromShare.isError).toBe(false);
  });
});

describe('discovery', () => {
  it('list_classes stays small', async () => {
    const { data, bytes } = await call('list_classes');
    expect(data.classes).toHaveLength(58);
    expect(data.classes[0]).toMatchObject({ id: expect.any(Number), name: expect.any(String), maxLevel: expect.any(Number) });
    // ~150 bytes per class, so the budget tracks the roster: 58 classes since the
    // transclasses and the two expanded starters became playable.
    expect(bytes).toBeLessThan(10000);
  });

  it('search_items covers both databases and flags which is which', async () => {
    const inCalc = await call('search_items', { query: 'arco de apoio' });
    expect(inCalc.data.items.some((i: any) => i.id === 700016 && i.db === true)).toBe(true);

    // 7508 exists in latam-items.json only — the app itself cannot surface it.
    const latamOnly = await call('search_items', { query: 'allysia' });
    expect(latamOnly.data.items[0]).toMatchObject({ id: 7508, db: false });
  });

  it('search_items keeps a page of results cheap', async () => {
    const { data, bytes } = await call('search_items', { query: 'arco', limit: 20 });
    expect(data.items.length).toBeLessThanOrEqual(20);
    expect(bytes).toBeLessThan(4000);
  });

  it('get_item decodes the bonus script with pt-BR labels', async () => {
    const { data } = await call('get_item', { id: 1291 });
    expect(data.name).toBeTruthy();
    expect(data.bonuses.some((b: any) => b.key === 'dex')).toBe(true);
    // The description must be plain text, not the app's <font>-tag popover HTML.
    expect(data.description).not.toMatch(/<font|\^[0-9a-fA-F]{6}/);
  });

  it('get_item explains an item with no calculator record instead of erroring', async () => {
    const { data } = await call('get_item', { id: 7508 });
    expect(data).toMatchObject({ id: 7508, inCalcDb: false });
    expect(data.note).toMatch(/não foi cadastrado/);
  });

  it('search_monsters defaults to targets calculate can actually use', async () => {
    const { data } = await call('search_monsters', { query: 'osiris' });
    expect(data.monsters.every((m: any) => m.hasStats !== false)).toBe(true);
    expect(data.monsters.some((m: any) => m.id === 1038)).toBe(true);
  });

  it('list_skills returns values calculate accepts verbatim', async () => {
    const { data } = await call('list_skills', { classId: 4261, kind: 'atk' });
    const skill = data.skills.find((s: any) => s.value === 'Poison Burst==5');
    expect(skill).toBeTruthy();
    expect(skill.label).toBeTruthy();
  });
});

describe('calculate', () => {
  const build = { class: 4261, level: 230, jobLevel: 47, stats: { int: 133, spl: 100, vit: 120 }, atkSkill: 'Poison Burst==5' };

  it('reproduces the replay-validated damage and stays under the size ceiling', async () => {
    const { data, bytes } = await call('calculate', { build, target: { monsterId: 21077 } });
    expect(data.damage.skill.max).toBe(68309);
    expect(data.target).toMatchObject({ id: 21077, name: 'Dummy - Neutro' });
    expect(data.share).toMatch(/^https:\/\/laro-calc\.siatiquosque\.com\.br\/s\/[A-Za-z0-9.$-]+\/$/);
    // The default result must stay cheap — never spread getTotalSummary().
    expect(bytes).toBeLessThan(4000);
  });

  it('accepts a share link as the build, with overrides on top', async () => {
    const first = await call('calculate', { build, target: { monsterId: 21077 } });
    const viaShare = await call('calculate', { build: { share: first.data.share }, target: { monsterId: 21077 } });
    expect(viaShare.data.damage).toEqual(first.data.damage);

    const overridden = await call('calculate', { build: { share: first.data.share, level: 200 }, target: { monsterId: 21077 } });
    expect(overridden.data.build.level).toBe(200);
    expect(overridden.data.damage.skill.max).not.toBe(68309);
  });

  it('reports an unusable target as a tool error, not a crash', async () => {
    const { data, isError } = await call('calculate', { build, target: { monsterId: 999999 } });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/não tem bloco de atributos/);
  });

  it('include: tables adds the multiplier tables on request only', async () => {
    const plain = await call('calculate', { build });
    expect(plain.data.tables).toBeUndefined();
    const withTables = await call('calculate', { build, include: ['tables'] });
    expect(withTables.data.tables.element.length).toBeGreaterThan(0);
    expect(withTables.bytes).toBeGreaterThan(plain.bytes);
  });
});

describe('optimize_slot', () => {
  it('ranks candidates and arms the comparison in the returned link', async () => {
    const { data } = await call('optimize_slot', {
      build: {
        class: 4257,
        level: 200,
        jobLevel: 50,
        stats: { agi: 100, dex: 130, pow: 60, con: 40 },
        gear: { weapon: 700016, weaponRefine: 11, ammo: 1773 },
        atkSkill: 'Focused Arrow Strike==5',
      },
      slot: 'weapon',
      slotTag: 'weapon',
      query: 'arco',
      limit: 3,
    });

    expect(data.ranking.length).toBeGreaterThan(0);
    expect(data.ranking[0].dps).toBeGreaterThanOrEqual(data.ranking[data.ranking.length - 1].dps);
    expect(data.current.id).toBe(700016);

    // The link must open the app on its current → simulado view.
    const parsed = await call('parse_share_link', { share: data.share });
    expect(parsed.data.compare.slots).toEqual(['weapon']);
    expect(parsed.data.compare.items.weapon.id).toBe(data.ranking[0].id);
  });

  it('never suggests MVP cards when excludeMvpCards is set and reports coverage', async () => {
    // 4529 (Carta Celacanto Violento) is an MVP card; 4628 is the card already worn.
    const build = { class: 4257, level: 200, jobLevel: 50, stats: { agi: 100, dex: 130, pow: 60, con: 40 }, gear: { weapon: 700016, weaponRefine: 11, weaponCard1: 4628, ammo: 1773 }, atkSkill: 'Focused Arrow Strike==5' };
    const open = await call('optimize_slot', { build, slot: 'weaponCard1', candidates: [4529, 4628], complements: false });
    expect(open.data.eligibleCandidates).toBe(2);
    expect(open.data.testedCandidates).toBe(2);
    expect(open.data.complete).toBe(true);

    const strict = await call('optimize_slot', { build, slot: 'weaponCard1', candidates: [4529, 4628], complements: false, excludeMvpCards: true });
    expect(strict.data.ranking.map((row: any) => row.id)).not.toContain(4529);
    expect(strict.data.eligibleCandidates).toBe(1);
    expect(strict.data.complete).toBe(true);
  });

  it('does not rank a candidate that collides with a multi-slot head gear', async () => {
    // 2278 (Máscara Feliz) fills Middle+Lower; the worn Óculos (2203) sits in Middle, so the mask cannot be added.
    const build = { class: 4257, level: 200, jobLevel: 50, stats: { agi: 100, dex: 130, pow: 60, con: 40 }, gear: { weapon: 700016, headMiddle: 2203, ammo: 1773 }, atkSkill: 'Focused Arrow Strike==5' };
    const { data } = await call('optimize_slot', { build, slot: 'headLower', candidates: [2278], complements: false });
    expect(data.ranking).toEqual([]);
    expect(data.testedCandidates).toBe(0);
    expect(data.complete).toBe(false);
  });

  it('flags a truncated automatic candidate list as incomplete', async () => {
    const { data } = await call('optimize_slot', { build: { class: 4257, level: 200, jobLevel: 50, stats: { agi: 100, dex: 130, pow: 60, con: 40 }, gear: { weapon: 700016, ammo: 1773 }, atkSkill: 'Focused Arrow Strike==5' }, slot: 'weapon', slotTag: 'weapon', complements: false });
    expect(data.eligibleCandidates).toBeGreaterThan(data.testedCandidates);
    expect(data.complete).toBe(false);
  });
});

describe('regressions', () => {
  const windhawk = {
    class: 4257,
    level: 200,
    jobLevel: 50,
    stats: { agi: 100, dex: 130, pow: 60, con: 40 },
    gear: { weapon: 700016, weaponRefine: 11, weaponCard1: 4628, ammo: 1773 },
    atkSkill: 'Focused Arrow Strike==5',
  };

  it('damage_table honours HP Increase Potion (L) like calculate does', async () => {
    // Tiger Cannon's base damage is literally a function of maxHp (Sura.ts:232), so
    // it is the skill that exposes the flag. The per-target recompute used to hardcode
    // isUseHpL:false, making this tool disagree with `calculate` for the same build.
    const build = { class: 13, level: 200, jobLevel: 50, stats: { str: 110, vit: 100, dex: 90 }, atkSkill: 'Tiger Cannon==10', consumables: [12424] };
    const single = await call('calculate', { build, target: { monsterId: 21077 } });
    const table = await call('damage_table', { build, monsterIds: [21077] });

    // Guard that the fixture actually exercises the flag: without the potion the
    // damage must differ, otherwise this test could never fail.
    const noPotion = await call('calculate', { build: { ...build, consumables: [] }, target: { monsterId: 21077 } });
    expect(single.data.damage.skill.max).not.toBe(noPotion.data.damage.skill.max);

    expect(table.data.rows[0].max).toBe(single.data.damage.skill.max);
  });

  it('damage_table survives an unknown id in the first position', async () => {
    const { data } = await call('damage_table', { build: windhawk, monsterIds: [999999, 21077] });
    expect(data.rows).toHaveLength(2);
    expect(data.rows[0]).toMatchObject({ id: 999999, error: expect.any(String) });
    expect(data.rows[1].max).toBeGreaterThan(0);
  });

  it('optimize_slot rejects a slot that is not an equipment field', async () => {
    // Previously this silently scored every candidate as the untouched base build.
    const { data, isError } = await call('optimize_slot', { build: windhawk, slot: 'boots', candidates: [700016], target: { monsterId: 21077 } });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/não é um slot de equipamento/);
  });

  it('optimize_slot carries the slot cards into the emitted comparison', async () => {
    // The app rebuilds a compared slot's related fields from model2 alone, so a card
    // left out here comes back as null and the simulated side stops matching the rank.
    const { data } = await call('optimize_slot', { build: windhawk, slot: 'weapon', candidates: [18186], target: { monsterId: 21077 }, limit: 1, complements: false });
    const parsed = await call('parse_share_link', { share: data.share });
    expect(parsed.data.compare.items.weapon.id).toBe(18186);
    expect(parsed.data.compare.items.weaponCard1.id).toBe(4628);
  });

  it('optimize_slot tests each candidate with its own sockets and drops the ones it cannot hold', async () => {
    // Soqueira Invernal (no card slot) and Vil Invernal (one slot, other enchants) share ATK and script: only the sockets tell them apart.
    const build = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560032, weaponRefine: 15 },
      stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };
    const { data } = await call('optimize_slot', { build, slot: 'weapon', candidates: [560032, 560037, 700016] });
    const vil = data.ranking.find((row: any) => row.id === 560037);
    expect(vil.sockets?.length).toBeGreaterThan(0);
    expect(vil.dps).toBeGreaterThan(vil.withoutSockets);
    expect(data.skippedNotInLatam ?? []).toEqual([]);
  });

  it('ranks the next investments: refine, grade, enchant level and an empty enchant socket', async () => {
    const build = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560037, weaponRefine: 10, weaponGrade: 'D', weaponEnchant1: 311449 },
      stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };
    const { data } = await call('explain_damage', { build, parts: ['upgrades'] });
    const actions = data.upgrades.ranked.map((row: any) => row.action);
    expect(actions.some((a: string) => /^refino/.test(a))).toBe(true);
    expect(actions.some((a: string) => /^grau/.test(a))).toBe(true);
    expect(actions.some((a: string) => /nível/.test(a))).toBe(true);
    expect(data.upgrades.ranked[0].gainPct).toBeGreaterThanOrEqual(data.upgrades.ranked[data.upgrades.ranked.length - 1].gainPct);
  });

  it('optimize_slot defaults to the ideal refine and grade, and a cap limits them', async () => {
    const build = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560037, weaponRefine: 10 },
      stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };
    const ideal = await call('optimize_slot', { build, slot: 'weapon', candidates: [560037], complements: false });
    const capped = await call('optimize_slot', { build, slot: 'weapon', candidates: [560037], complements: false, refine: 10, maxGrade: 'none' });
    expect(ideal.data.limits).toEqual({ refine: 12, maxGrade: 'A' });
    expect(ideal.data.ranking[0].dps).toBeGreaterThan(capped.data.ranking[0].dps);
    expect(capped.data.ranking[0].deltaPct).toBe(0);
  });

  it('optimize_build shows the result against each target, so a normal monster and a boss can be told apart', async () => {
    const { data } = await call('optimize_build', { build: windhawk, slots: ['boot'], candidates: { boot: [470069] }, targets: [{ monsterId: 21077 }, { monsterId: 3507 }], maxSolves: 60 });
    expect(data.perTarget).toHaveLength(2);
    expect(data.perTarget.every((row: any) => typeof row.final === 'number' && typeof row.baseline === 'number')).toBe(true);
    expect(data.perTarget.map((row: any) => row.name).length).toBe(2);
  });

  it('optimize_build tunes the worn pieces (rolls, cards) before comparing replacements with them', async () => {
    // The link brings Selo de Loki and Selo de Copas with no rolls; the Máscara de Pesar (Meio + Baixo) must not win just because
    // the walk reaches the Meio slot before the Copas has had its rolls.
    const build = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560037, weaponRefine: 12, headMiddle: 410233, headLower: 420210 },
      stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };
    const { data } = await call('optimize_build', { build, slots: ['headMiddle', 'headLower'], candidates: { headMiddle: [436031] }, objective: 'max', maxSolves: 400 });
    const tuned = data.steps.filter((step: any) => step.atual);
    expect(tuned.length).toBeGreaterThan(0);
    expect(tuned[0].from).toBe(tuned[0].to);
    expect(Object.keys(data.patch.options ?? {}).length).toBeGreaterThan(0);
  });

  it('optimize_build tells whether a new piece wins at the current refine and grade, only when evolved, or not at all', async () => {
    const build = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560032, weaponRefine: 8, weaponGrade: 'D' },
      stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };
    const { data } = await call('optimize_build', { build, slots: ['weapon'], candidates: { weapon: [560037] }, objective: 'max', maxSolves: 600 });
    const weapon = data.levelCheck.find((entry: any) => entry.slot === 'weapon');
    const row = weapon.rows.find((entry: any) => /Vil Invernal/.test(entry.item));
    expect(typeof row.now).toBe('number');
    expect(typeof row.evolved).toBe('number');
    expect(['melhor nos dois níveis', 'só vence evoluída', 'vence agora, perde evoluída', 'não vence']).toContain(row.verdict);
}, 60_000);

  it('repeats the result against defended dummies when the target has no defenses, and reads breakpoints and objective notes', async () => {
    const build = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560037, weaponRefine: 12 },
      stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };
    const { data } = await call('optimize_build', { build, slots: ['boot'], candidates: { boot: [470069] }, objective: 'max', maxSolves: 60 });
    expect(data.alerts.join(' ')).toMatch(/9000001/);
    expect(data.defendedCheck).toHaveLength(2);
    expect(data.defendedCheck[0].baseline).toBeLessThan(data.defendedCheck[0].final + 1);
    expect(data.alerts.join(' ')).toMatch(/dps/);
    const full = await call('optimize_build', { build, slots: ['boot'], candidates: { boot: [470069] }, objective: 'max', maxSolves: 60, detail: true });
    expect(full.data.context.breakpoints).toMatchObject({ aspdCap: 193 });
    const defended = await call('optimize_build', { build, slots: ['boot'], candidates: { boot: [470069] }, objective: 'dps', maxSolves: 60, target: { monsterId: 9000002 } });
    expect(defended.data.defendedCheck).toBeUndefined();
    const defendedFull = await call('optimize_build', { build, slots: ['boot'], candidates: { boot: [470069] }, objective: 'dps', maxSolves: 60, target: { monsterId: 9000002 }, detail: true });
    expect(defendedFull.data.context.target.name).toMatch(/Chefe Médio/);
    expect(defendedFull.data.context.target.def).toBe(512);
  });

  it('avgHit is the average hit with crit and accuracy, between min and max', async () => {
    const { data } = await call('evaluate_variants', { build: windhawk, validationMode: 'hypothetical', variants: [{ label: 'base', patch: {} }], metrics: ['avgHit', 'min', 'max'], target: { monsterId: 21077 } });
    const m = data.results[0].metrics;
    expect(m.avgHit).toBeGreaterThan(0);
    expect(m.avgHit).toBeLessThanOrEqual(m.max * 1.5);
  });

  const inquisitor = { class: 4262, level: 250, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', gear: { weapon: 560032, weaponRefine: 8, weaponGrade: 'D' },
    stats: { str: 130, agi: 50, vit: 50, int: 1, dex: 80, luk: 30, pow: 100, sta: 50, con: 50 } };

  it('scan_slot measures every usable item of a slot, tunes the best ones and lists set partners', async () => {
    const { data } = await call('scan_slot', { build: inquisitor, slot: 'weapon', query: 'Soqueira', limit: 5, topSockets: 4 });
    expect(data.eligible).toBeGreaterThan(3);
    expect(data.scanned).toBe(data.eligible);
    expect(data.ranking.length).toBeGreaterThan(1);
    expect(data.ranking[0].value).toBeGreaterThanOrEqual(data.ranking[data.ranking.length - 1].value);
    expect(data.reference.basis).toMatch(/melhores soquetes/);
    expect(data.ranking.some((row: any) => row.id === 560037)).toBe(true);
    expect(data.context.undefendedNote).toBeTruthy();
  }, 60_000);

  it('scan_slot gives each of the best pieces a link that opens on the current → piece comparison', async () => {
    const { data } = await call('scan_slot', { build: inquisitor, slot: 'weapon', query: 'Soqueira', limit: 6, topSockets: 4 });
    const withLink = data.ranking.filter((row: any) => row.compareShare);
    expect(withLink.length).toBeGreaterThan(0);
    expect(withLink.length).toBeLessThanOrEqual(5);
    expect(data.ranking.filter((row: any) => row.worn).every((row: any) => !row.compareShare)).toBe(true);
    const row = withLink[0];
    const parsed = await call('parse_share_link', { share: row.compareShare });
    expect(parsed.data.compare.slots).toEqual(['weapon']);
    expect(parsed.data.compare.items.weapon.id).toBe(row.id);
  }, 60_000);

  it('scan_slot compare link carries the monster tested', async () => {
    const { data } = await call('scan_slot', { build: inquisitor, slot: 'weapon', query: 'Soqueira', limit: 4, topSockets: 2, target: { monsterId: 1086 } });
    const row = data.ranking.find((entry: any) => entry.compareShare);
    const parsed = await call('parse_share_link', { share: row.compareShare });
    expect(JSON.stringify(parsed.data)).toMatch(/1086/);
  }, 60_000);

  it('scan_slot leaves cards and enchantments alone when told not to search them', async () => {
    const free = await call('scan_slot', { build: inquisitor, slot: 'weapon', query: 'Soqueira', limit: 5, topSockets: 4 });
    const kept = await call('scan_slot', { build: inquisitor, slot: 'weapon', query: 'Soqueira', limit: 5, topSockets: 4, searchCards: false, searchEnchants: false, includePatches: true });
    expect(free.data.ranking.some((row: any) => row.sockets?.length)).toBe(true);
    expect(kept.data.ranking.length).toBeGreaterThan(0);
    expect(kept.data.ranking.every((row: any) => !row.sockets?.length)).toBe(true);
  }, 90_000);

  it('scan_slot finds a piece whose value is in its sockets, not in its bare stats', async () => {
    // Soqueira Vil Invernal has the same ATK and script as the Invernal: bare it ties with dozens of weapons, with sockets it wins.
    const { data } = await call('scan_slot', { build: { ...inquisitor, rotation: undefined }, slot: 'weapon', limit: 6 });
    const vil = data.ranking.findIndex((row: any) => row.id === 560037);
    expect(vil).toBeGreaterThanOrEqual(0);
    expect(vil).toBeLessThanOrEqual(1);
    expect(data.ranking[vil].sockets.length).toBeGreaterThan(0);
  }, 60_000);

  it('optimize_build offers the higher-level sibling of the worn piece, which no script key would find', async () => {
    const { data } = await call('optimize_build', { build: { ...inquisitor, rotation: undefined }, slots: ['weapon'], maxSolves: 400, detail: true });
    expect(data.candidateIds.weapon).toContain(560037);
  }, 60_000);

  it('evaluate_variants warns when a swapped-in piece is left with empty sockets', async () => {
    const { data } = await call('evaluate_variants', { build: { ...inquisitor, rotation: undefined }, validationMode: 'hypothetical', variants: [{ label: 'vil', patch: { gear: { weapon: 560037 } } }, { label: 'base', patch: {} }] });
    const vil = data.results.find((row: any) => row.label === 'vil');
    const base = data.results.find((row: any) => row.label === 'base');
    expect(vil.emptySockets.join(' ')).toMatch(/Vil Invernal.*carta.*encantamento/);
    expect(base.emptySockets).toBeUndefined();
  }, 60_000);

  it('optimize_build converges on a build with a rotation and finds the socketed upgrade of the worn weapon', async () => {
    const build = { ...inquisitor, rotation: ['Third Flame Bomb==5', 'Third Punish==5'], gear: { ...inquisitor.gear, headMiddle: 410233 } };
    // The suite runs many workers at once: give the search the time it would have on an idle server.
    const limit = config.limits.maxSearchMs;
    config.limits.maxSearchMs = 100_000;
    const { data } = await call('optimize_build', { build, slots: ['weapon', 'headMiddle'], maxSeconds: 100 }).finally(() => { config.limits.maxSearchMs = limit; });
    expect(data.stopped).toBeUndefined();
    expect(data.patch.gear.weapon).toBe(560037);
    expect(data.objective).toBe('rotationDps');
  }, 120_000);

  it('optimize_build splits the gain by kind, lists the changes in words and flags a drop in HP', async () => {
    const build = { ...inquisitor, rotation: undefined, gear: { weapon: 560032, weaponRefine: 8, weaponGrade: 'D', boot: 470073, bootRefine: 11, bootGrade: 'C' } };
    const { data } = await call('optimize_build', { build, slots: ['weapon', 'boot'], target: { monsterId: 9000002 }, maxSolves: 400 });
    expect(Object.keys(data.gainByKind).every((kind) => ['ajuste', 'refinoGrau', 'troca'].includes(kind))).toBe(true);
    expect(data.steps.every((step: any) => ['ajuste', 'refinoGrau', 'troca'].includes(step.kind))).toBe(true);
    expect(data.changes.length).toBeGreaterThan(0);
    for (const change of data.changes) expect(typeof change.slot).toBe('string');
    const weapon = data.changes.find((change: any) => change.slot === 'weapon');
    expect(weapon.refine).toMatch(/→/);
    expect(JSON.stringify(data.changes)).not.toMatch(/undefined/);
  }, 60_000);

  it('scan_slot skips items LATAM has not shipped and rejects a slot that is not equipment', async () => {
    const { data } = await call('scan_slot', { build: inquisitor, slot: 'boot', limit: 40, topSockets: 0 });
    expect(data.ranking.map((row: any) => row.id)).not.toContain(470328);
    const bad = await call('scan_slot', { build: inquisitor, slot: 'boots' });
    expect(bad.isError).toBe(true);
  });

  it('judges a build by the profile: sustained and burst use different metrics and both come back', async () => {
    const rotation = ['Third Flame Bomb==5', 'Third Punish==5', 'Third Flame Bomb==5'];
    const sustained = await call('optimize_build', { build: { ...inquisitor, rotation }, slots: ['boot'], candidates: { boot: [470069] }, maxSolves: 80 });
    const burst = await call('optimize_build', { build: { ...inquisitor, rotation }, slots: ['boot'], candidates: { boot: [470069] }, maxSolves: 80, profile: 'burst' });
    expect(sustained.data.objective).toBe('rotationDps');
    expect(burst.data.objective).toBe('burstDps');
    expect(sustained.data.profiles.sustained.metric).toBe('rotationDps');
    expect(sustained.data.profiles.burst.metric).toBe('burstDps');
    expect(burst.data.profiles.burst.baseline).toBeGreaterThan(0);
    const bare = await call('optimize_build', { build: inquisitor, slots: ['boot'], candidates: { boot: [470069] }, maxSolves: 60, profile: 'burst' });
    expect(bare.data.objective).toBe('avgHit');
  });

  it('optimize_slot reports the size penalty and penetration the ranking is made under', async () => {
    const { data } = await call('optimize_slot', { build: windhawk, slot: 'weapon', candidates: [700016, 18186], target: { monsterId: 21077 } });
    expect(data.context.target.size).toBeTruthy();
    expect(typeof data.context.sizePenaltyPct).toBe('number');
    expect(typeof data.context.penetrationPct).toBe('number');
  });

  it('optimize_slot reports items LATAM has not shipped instead of ranking them', async () => {
    const { data } = await call('optimize_slot', { build: windhawk, slot: 'boot', candidates: [470328, 470069], target: { monsterId: 21077 } });
    expect(data.skippedNotInLatam).toEqual([470328]);
    expect(data.ranking.map((row: any) => row.id)).not.toContain(470328);
  });

  it('parse_share_link does not report consumables as equipped gear', async () => {
    const { data: made } = await call('share_link', { build: { ...windhawk, aspdPotion: 645 } });
    const { data } = await call('parse_share_link', { share: made.url });
    expect(data.gear.weapon.id).toBe(700016);
    expect(data.gear.aspdPotion).toBeUndefined();
  });

  it('search_monsters does not invent a type for monsters with no stat block', async () => {
    const { data } = await call('search_monsters', { query: 'poring', hasStats: false, limit: 25 });
    const statless = data.monsters.find((m: any) => m.hasStats === false);
    expect(statless).toBeTruthy();
    expect(statless.type).toBeUndefined();
  });
});

describe('bridge', () => {
  // The link is what the person opens to check the number, so it has to open on the
  // target, Aliviar level and procs the number was calculated with.
  describe('the battle context a link carries', () => {
    const posted = readFileSync('src/app/replay/__tests__/fixtures/se-betelgeuse-firmamento-build.txt', 'utf8').trim();
    const target = { monsterId: 20994, relieveLevel: 5 };

    it('calculate hands back a link that reproduces its own number', async () => {
      const { data: first } = await call('calculate', { build: { share: posted }, target, effects: ['Carta Jitterbug'] });
      const { data: again } = await call('calculate', { build: { share: first.share } });

      expect(first.target).toMatchObject({ id: 20994, relieveLevel: 5 });
      expect(again.target).toMatchObject({ id: 20994, relieveLevel: 5 });
      expect(again.damage.skill).toEqual(first.damage.skill);
      expect(again.share).toBe(first.share);

      // Both the proc and Aliviar are in that number.
      const { data: bare } = await call('calculate', { build: { share: posted }, target: { monsterId: 20994 } });
      expect(first.damage.skill.max / bare.damage.skill.max).toBeGreaterThan(0.95);
      expect(first.damage.skill.max / bare.damage.skill.max).toBeLessThan(1.05);
    });

    it('parse_share_link reports the target, Aliviar level and procs by name', async () => {
      const { data: calc } = await call('calculate', { build: { share: posted }, target, effects: ['Carta Jitterbug', 'not a proc'] });
      const { data } = await call('parse_share_link', { share: calc.share });

      expect(data.battle).toEqual({ target: { monsterId: 20994, name: 'Betelgeuse' }, relieveLevel: 5, effects: ['Carta Jitterbug'] });
    });

    it('drops the link’s Aliviar level when the caller points the build at another monster', async () => {
      const { data: calc } = await call('calculate', { build: { share: posted }, target });
      const { data } = await call('calculate', { build: { share: calc.share }, target: { monsterId: 21067 } });

      expect(data.target.id).toBe(21067);
      expect(data.target.relieveLevel).toBeUndefined();
    });

    it('share_link states a target only when one was named', async () => {
      const { data: plain } = await call('share_link', { build: { share: posted } });
      const { data: aimed } = await call('share_link', { build: { share: posted }, target, effects: ['FOR Ancestral'] });

      expect((await call('parse_share_link', { share: plain.url })).data.battle).toBeUndefined();
      expect((await call('parse_share_link', { share: aimed.url })).data.battle).toMatchObject({
        target: { monsterId: 20994 }, relieveLevel: 5, effects: ['FOR Ancestral'],
      });
    });
  });

  it('parse_share_link resolves ids to names and summarises the build', async () => {
    const { data: calc } = await call('calculate', {
      build: { class: 4257, level: 200, jobLevel: 50, gear: { weapon: 700016, weaponRefine: 11 }, atkSkill: 'Focused Arrow Strike==5' },
    });
    const { data } = await call('parse_share_link', { share: calc.share });

    expect(data.build.className).toBe('Falcão do Vento');
    expect(data.gear.weapon).toMatchObject({ id: 700016, name: 'Arco de Apoio Certeiro', refine: 11 });
    expect(data.summary).toMatch(/Falcão do Vento nível 200\/50/);
    // The raw preset is 5 KB nobody needs (every tool takes the `share`): only on request.
    expect(data.buildInput).toBeUndefined();
    const raw = await call('parse_share_link', { share: calc.share, raw: true });
    expect(raw.data.buildInput.preset).toBeTruthy();
    expect(raw.bytes).toBeGreaterThan(data ? JSON.stringify(data).length : 0);
  });

  it('optimize_build warns about a proc it walks away from, and collapses the tuning of worn pieces into one step', async () => {
    // Bota Desconhecida VIT carries a 5% / 10 s proc the search does not count; the Greva de Runas wins without it.
    const build = { class: 4262, level: 236, jobLevel: 50, atkSkill: 'Third Flame Bomb==5', stats: { str: 120, agi: 50, vit: 120, int: 80, dex: 120, luk: 63, pow: 100, con: 43 },
      gear: { weapon: 560027, weaponRefine: 11, boot: 470073, bootRefine: 11, headMiddle: 410233, headLower: 420210 } };
    const { data } = await call('optimize_build', { build, slots: ['weapon', 'boot', 'headMiddle', 'headLower'], target: { monsterId: 9000002 }, maxSolves: 500 });
    expect(data.steps.filter((step: any) => step.kind === 'ajuste').length).toBeLessThanOrEqual(1);
    const lost = (data.alerts as string[]).find((alert) => /deixa de usar o proc/.test(alert));
    if (data.patch.gear.boot !== 470073) expect(lost).toMatch(/Bota Desconhecida VIT/);
  }, 90_000);

  it('share_link can arm a comparison without solving', async () => {
    const { data } = await call('share_link', {
      build: { class: 4257, level: 200, jobLevel: 50, gear: { weapon: 700016 } },
      compare: { slots: ['weapon'], gear: { weapon: 18186 } },
    });
    const parsed = await call('parse_share_link', { share: data.url });
    expect(parsed.data.compare.items.weapon.id).toBe(18186);
  });

  it('rejects a malformed link with a readable message', async () => {
    const { data, isError } = await call('parse_share_link', { share: 'https://laro-calc.siatiquosque.com.br/#/?b=garbage' });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/inválido|corrompido/);
  });
});
