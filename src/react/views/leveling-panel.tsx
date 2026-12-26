import { useEffect, useRef, useState } from 'react';
import { useText } from '../state/use-text';
import { CalculatorSession } from '../state/calculator-session';
import { BuildAnalysis } from '../services/build-analysis';

/** Monsters of that type per 1000 walkable cells; unknown when the client has no map file. The weight is how much the map counts for. */
const density = (row: any) => row.densityPer1000Cells == null ? '—' : `${format(row.densityPer1000Cells)} (×${format(row.densityWeight)})`;
/** "map 1800" lines to a map -> mobs per hour record. */
const parseRates = (text: string) => Object.fromEntries(text.split('\n').map(line => line.trim().split(/[\s=:;]+/)).filter(([map, rate]) => map && Number(rate) > 0).map(([map, rate]) => [map, Number(rate)]));
const format = (value: number | undefined) => value == null || !Number.isFinite(value) ? '—' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);

/** Where the current build earns the most EXP an hour. The engine is `build-analysis/operations/leveling.ts`. */
export default function LevelingPanel({ vm, runner }: { vm: CalculatorSession; runner: BuildAnalysis }) {
  const t = useText();
  const [level, setLevel] = useState(vm.model.level);
  const [rates, setRates] = useState('');
  const [sortBy, setSortBy] = useState<'base' | 'job'>('base');
  const [minPercent, setMinPercent] = useState(60);
  const [bosses, setBosses] = useState(false);
  const [unreleased, setUnreleased] = useState(false);
  const [useDensity, setUseDensity] = useState(true);
  const [expToNext, setExpToNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Record<string, any>>();
  const runId = useRef(0);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; runner.cancel(); }; }, [runner]);

  const run = async () => {
    const id = ++runId.current;
    setError(''); setResult(undefined); setBusy(true);
    try {
      const snapshot = vm.analysisSnapshot();
      const needed = Number(expToNext.replace(/\D/g, ''));
      const output = await runner.run({ mode: 'leveling', maxSearchMs: 60_000, maxSolves: 10_000, args: {
        build: snapshot.build, effects: snapshot.effects, level, useDensity, ...(Object.keys(parseRates(rates)).length ? { mobsPerHour: parseRates(rates) } : {}), sortBy, minPercent,
        includeBosses: bosses, includeUnreleased: unreleased, limit: 15, ...(needed > 0 ? { expToNext: sortBy === 'job' ? { job: needed } : { base: needed } } : {}),
      } });
      if (active.current && id === runId.current) setResult(output);
    } catch (cause) {
      if (active.current && id === runId.current && (cause as Error).name !== 'AbortError') setError((cause as Error).message);
    } finally { if (active.current && id === runId.current) setBusy(false); }
  };

  const monsters: any[] = result?.['monsters'] ?? [];
  const hoursKey = sortBy === 'job' ? 'hoursToJobLevel' : 'hoursToBaseLevel';
  return <section className="leveling-panel">
    <p>{t('level.intro')}</p>
    <p>{t('improve.evaluatedSkill')}: {vm.model.selectedAtkSkill}</p>
    <form onChange={() => setResult(undefined)} onSubmit={event => { event.preventDefault(); void run(); }}>
      <fieldset disabled={busy} className="improve-controls">
        <label>{t('level.playerLevel')}<input type="number" min={1} max={260} required value={level} onChange={e => setLevel(Number(e.target.value))} /></label>
        <label>{t('level.sortBy')}<select value={sortBy} onChange={e => setSortBy(e.target.value as typeof sortBy)}><option value="base">{t('level.sort.base')}</option><option value="job">{t('level.sort.job')}</option></select></label>
      </fieldset>
      <details><summary>{t('level.advanced')}</summary>
      <fieldset disabled={busy} className="improve-controls">
        <label>{t('level.minPercent')}<input type="number" min={1} max={200} required value={minPercent} onChange={e => setMinPercent(Number(e.target.value))} /></label>
        <label>{t('level.expToNext')}<input inputMode="numeric" value={expToNext} onChange={e => setExpToNext(e.target.value)} placeholder="1000000000" /></label>
        <label className="improve-check"><input type="checkbox" checked={useDensity} onChange={e => setUseDensity(e.target.checked)} />{t('level.useDensity')}</label>
        <label className="improve-check"><input type="checkbox" checked={bosses} onChange={e => setBosses(e.target.checked)} />{t('level.bosses')}</label>
        <label className="improve-check"><input type="checkbox" checked={unreleased} onChange={e => setUnreleased(e.target.checked)} />{t('level.unreleased')}</label>
      </fieldset>
      <label>{t('level.rates')}<textarea rows={3} value={rates} onChange={e => setRates(e.target.value)} placeholder={'jor_back2 1800\nbl_grass 2400'} /></label>
      </details>
      <div className="improve-actions"><button type="submit" className="ui-button" disabled={busy}>{t('level.run')}</button></div>
    </form>
    {busy && <p role="status">{t('level.running')}</p>}
    {error && <p role="alert" className="improve-alert">{error}</p>}
    {result && <section aria-label={t('improve.results')} className="improve-results">
      <h3>{t('improve.results')}</h3>
      <p>{t('level.summary', { level: result['level'], count: result['measured'] })}</p>
      {!monsters.length && <p role="status">{t('level.empty')}</p>}
      {!!monsters.length && <>
        <h4>{t('level.byMap')}</h4>
        <div className="improve-table"><table><thead><tr><th>{t('level.col.map')}</th><th>{t('level.col.monster')}</th><th>{t('level.col.density')}</th><th>{t('level.col.killsHour')}</th><th>{t('level.col.baseHour')}</th><th>{t('level.col.jobHour')}</th></tr></thead><tbody>
          {(result['maps'] as any[]).map(row => <tr key={row.map}><th scope="row">{row.map}</th><td>{row.name}</td><td>{density(row)}</td><td>{format(row.killsPerHour)}</td><td>{format(row.baseExpPerHour)}</td><td>{format(row.jobExpPerHour)}</td></tr>)}</tbody></table></div>
        <h4>{t('level.byMonster')}</h4>
        <div className="improve-table"><table><thead><tr><th>{t('level.col.monster')}</th><th>{t('level.col.level')}</th><th>{t('level.col.percent')}</th><th>{t('level.col.damage')}</th><th>{t('level.col.pack')}</th><th>{t('level.col.killSeconds')}</th><th>{t('level.col.density')}</th><th>{t('level.col.killsHour')}</th><th>{t('level.col.baseHour')}</th><th>{t('level.col.jobHour')}</th>{result['monsters'][0][hoursKey] != null && <th>{t('level.col.hours')}</th>}<th>{t('level.col.maps')}</th></tr></thead><tbody>
          {monsters.map(row => <tr key={row.id}>
            <th scope="row">{row.name} <small>({row.element}, {row.race})</small>{row.unreleased && <> <span className="improve-alert">{t('level.unreleasedTag')}</span></>}</th>
            <td>{row.level}</td><td>{row.percent}%</td><td>{format(row.hitAvg)} <small>({format(row.hitMin)}–{format(row.hitMax)})</small> {row.oneHitKill !== 'no' && <strong title={t(`level.ik.${row.oneHitKill}` as any)}>IK{row.oneHitKill === 'sometimes' ? '?' : ''}</strong>}</td><td>{format(row.packSize)}</td><td>{format(row.killSeconds)}{row.hitsToKill > 1 ? ` (${row.hitsToKill}×)` : ''}</td><td>{density(row)}</td>
            <td>{format(row.killsPerHour)}{row.supplyLimited ? ' ⚑' : ''}{row.measuredMobsPerHour ? ' ✎' : ''}</td><td>{format(row.baseExpPerHour)}</td><td>{format(row.jobExpPerHour)}</td>
            {result['monsters'][0][hoursKey] != null && <td>{format(row[hoursKey])}</td>}
            <td>{[row.map, ...row.maps.map((spawn: any) => spawn.map).filter((map: string) => map !== row.map)].join(', ')}</td></tr>)}</tbody></table></div>
        <p>{t('level.supplyNote')}</p>
      </>}
      <p>{t('level.assumptions', { skill: result['assumptions'].skill, cells: result['assumptions'].skillCells })}</p>
      <p className="text-color-secondary">{t('level.notModelled')}</p>
    </section>}
  </section>;
}
