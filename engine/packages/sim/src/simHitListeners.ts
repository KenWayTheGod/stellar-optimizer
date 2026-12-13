import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { KitModel, SimContext, SimHit } from './types'

export function hitListeners(
  members: CharacterKey[],
  kits: Partial<Record<CharacterKey, KitModel>>,
  replay = false
) {
  // Built-in kits have fixed methods. Custom kits can change their callbacks during play.
  const listening = (event: keyof KitModel) =>
    replay ? members.filter((m) => kits[m]?.[event]) : members
  const damage = listening('onDamage')
  const conditional = !replay || damage.some((m) => kits[m]?.observesDamage)
  return {
    before: listening('onBeforeHit'),
    hit: listening('onHit'),
    hp: listening('onHpChange'),
    snapshot: listening('onReactionSnapshot'),
    damageAt(
      hit: SimHit,
      ctxAt: (t: number, actor: CharacterKey) => SimContext,
      states: Map<CharacterKey, unknown>
    ) {
      if (!conditional) return damage
      // Evaluate after onBeforeHit, before any onHit can change the observed state.
      return damage.filter(
        (m) =>
          kits[m]?.onDamage &&
          (kits[m]?.observesDamage?.(ctxAt(hit.t, m), states.get(m), hit) ??
            true)
      )
    },
  }
}
