import { CompareState } from 'src/app/core/compare-state';
import { MAIN_ITEM_SLOTS, relatedItemKeys } from './build-input';

/**
 * The comparison a share link opens on for one slot swapped: the worn build → the swapped one.
 *
 * The app rebuilds a compared slot's related fields from `model2` alone and merges the result
 * over the main model, so any card or enchant left out here would come back empty and the
 * simulated side would not match the number that was ranked. Hence every related key is
 * written, from the patch when it set it and from the base build otherwise.
 * Only main slots can be compared; the picker has no row for a card slot.
 */
export function slotCompareState(baseModel: Record<string, any>, slot: string, itemId: number, gear: Record<string, unknown> = {}): CompareState | null {
  if (!MAIN_ITEM_SLOTS.includes(slot)) return null;

  return {
    itemNames: [slot],
    model2: {
      [slot]: itemId,
      [`${slot}Refine`]: (gear[`${slot}Refine`] as number | undefined) ?? baseModel[`${slot}Refine`] ?? 0,
      [`${slot}Grade`]: (gear[`${slot}Grade`] as string | undefined) ?? baseModel[`${slot}Grade`] ?? null,
      ...Object.fromEntries(relatedItemKeys(slot).map((key) => [key, key in gear ? gear[key] ?? null : baseModel[key] ?? null])),
    },
  };
}
