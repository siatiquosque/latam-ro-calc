import { BETELGEUSE_ID, withBetelgeuseHp } from 'src/app/constants/betelgeuse-hp';
import { normalizeMonsterRelieveLevel } from 'src/app/constants/monster-relieve';
import { Dataset } from '../data/dataset';
import { BuildInput, ResolvedBuild } from '../engine/build-input';
import { resolveIfShort, Shortener } from '../engine/share';
import { AnalysisRuntime } from '../runtime';

/** Input/target resolution shared by all operations, independent of result presentation. */
export function createBuildContext(config: Pick<AnalysisRuntime, 'shortenerUrl' | 'defaultTargetId'>, shortener?: Shortener) {
  const normalizeShare = async (input: BuildInput, resolver = shortener): Promise<BuildInput> =>
    input.share ? { ...input, share: await resolveIfShort(input.share, config.shortenerUrl, resolver) } : input;

  function resolveTarget(dataset: Dataset, monsterId?: number) {
    const id = monsterId ?? config.defaultTargetId;
    const monster = dataset.monsters[id];
    if (!monster) throw new Error(`Monstro ${id} não tem bloco de atributos no calculador e não pode ser alvo. Use search_monsters.`);
    return { id, monster };
  }

  /**
   * What a calculation runs against: what the caller asked for, then what the build's own
   * link was shared with. The link's Aliviar level and Betelgeuse HP describe the link's
   * target, so they are dropped when the caller points the build at another monster.
   */
  function resolveBattle(
    dataset: Dataset,
    rb: ResolvedBuild,
    target?: { monsterId?: number; relieveLevel?: number },
    effects?: string[],
  ) {
    const linked = rb.battle;
    const linkedId = linked?.monster !== undefined && dataset.monsters[linked.monster] ? linked.monster : undefined;
    const { id, monster } = resolveTarget(dataset, target?.monsterId ?? linkedId);
    const sameTarget = id === linkedId;
    const relieveLevel = normalizeMonsterRelieveLevel(id, target?.relieveLevel ?? (sameTarget ? linked?.relieveLevel ?? 0 : 0));
    const betelgeuseHp = sameTarget && id === BETELGEUSE_ID ? linked?.betelgeuseHp : undefined;

    return {
      id,
      monster: betelgeuseHp ? withBetelgeuseHp(monster, betelgeuseHp) : monster,
      relieveLevel,
      betelgeuseHp,
      effects: effects ?? linked?.effects ?? [],
    };
  }

  return { normalizeShare, resolveTarget, resolveBattle };
}
