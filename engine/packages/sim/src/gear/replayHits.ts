import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { SimContext, SimGear, SimHit } from '../types'
import { isReactionEvent, type WeaponHitKind } from '../weaponEffects'
import { GOLDEN_MAJESTY, HEALED_WEAPONS } from './constants'
import type { GearState } from './gearState'
import {
  anyHitEffects,
  damageEffects,
  healEffects,
  markerEffects,
  reactionDamageEffects,
  reactionEffects,
} from './hitEffects'

export function setReader(
  gear: Partial<Record<CharacterKey, SimGear>>,
  replay = false
): SimContext['sets'] {
  // Aura checks use actual piece counts even when a partial set is also a candidate.
  const read = (k: CharacterKey) => ({
    ...Object.fromEntries(
      (gear[k]?.candidates?.sets ?? []).map((set) => [set, 4])
    ),
    ...(gear[k]?.sets ?? {}),
  })
  if (!replay) return read
  const sets = new Map<CharacterKey, ReturnType<typeof read>>()
  return (k) => {
    let value = sets.get(k)
    if (!value) sets.set(k, (value = Object.freeze(read(k))))
    return value
  }
}

function weaponKind(hit: SimHit): WeaponHitKind {
  const [kind, name] = hit.path
  if (kind === '_heal') return 'heal'
  if (kind === '_marker' && (name === 'hpChange' || name === 'bondOfLife'))
    return name
  if (isReactionEvent(hit)) return 'reaction'
  return kind.startsWith('_') || kind === 'reaction' ? 'other' : 'damage'
}

// Only gear eligibility is fixed. Stacks, field ownership and cooldowns stay in hitEffects.
function eligibility(g: GearState, k: CharacterKey) {
  return {
    anyDamage:
      GOLDEN_MAJESTY.some((w) => g.holds(k, w)) ||
      g.holds(k, 'AThousandBlazingSuns') ||
      g.opens(k, 'PaleFlame'),
    stellar: g.opens(k, 'HeartOfTheFurnace'),
    hpLoss: g.opens(k, 'VermillionHereafter'),
    heal: g.wears(k, 'OceanHuedClam'),
    charged:
      g.holds(k, 'ClashOfKings') || g.opens(k, 'DesertPavilionChronicle'),
    bond: g.opens(k, 'FragmentOfHarmonicWhimsy'),
    hpChange: g.opens(k, 'MarechausseeHunter'),
    elemental: g.opens(k, 'SilkenMoonsSerenade'),
    damage:
      g.holds(k, 'BeaconOfTheReedSea') ||
      g.holds(k, 'RainbowSerpentsRainBow') ||
      g.sac?.has(k) ||
      g.opens(k, 'DeepwoodMemories') ||
      g.opens(k, 'ADayCarvedFromRisingWinds') ||
      g.opens(k, 'NymphsDream') ||
      g.opens(k, 'LongNightsOath') ||
      g.opens(k, 'DisenchantmentInDeepShadow') ||
      g.opens(k, 'FinaleOfTheDeepGalleries') ||
      g.opens(k, 'TenacityOfTheMillelith'),
  }
}

export type ContextAt = (t: number, actor: CharacterKey) => SimContext

export function replayHits(g: GearState, ctxAt: ContextAt) {
  const listeners = g.weapons.replayListeners()
  const owners = new Map(g.members.map((k) => [k, eligibility(g, k)]))
  const afterHeal = g.members.some((k) =>
    HEALED_WEAPONS.some((w) => g.holds(k, w))
  )
  return (hit: SimHit) => {
    const k = hit.characterKey
    const fx = owners.get(k) ?? eligibility(g, k)
    const weapons = listeners[weaponKind(hit)]
    const [kind, name] = hit.path
    const marker = kind === '_marker'
    const shield = marker && name === 'shield'
    const damage = !kind.startsWith('_')
    const ordinary = damage && kind !== 'reaction'
    const any =
      (damage && fx.anyDamage) ||
      (fx.stellar &&
        (hit.tag === 'directStellarConduct' ||
          hit.tag === 'directStellarSwirl')) ||
      (fx.hpLoss && hit.path.join('.') === '_marker.hpLoss') ||
      kind === '_reaction'
    const heal = kind === '_heal' && (fx.heal || afterHeal)
    const marks =
      (ordinary && fx.charged && hit.tag === 'charged') ||
      (marker &&
        ((fx.bond && name === 'bondOfLife') ||
          (fx.hpChange && name === 'hpChange'))) ||
      (fx.elemental && (ordinary || (marker && hit.applies)))
    const deal = ordinary && fx.damage
    // Built-in context captures are pure reads. Custom reaction readers still run on every hit.
    if (
      !weapons.length &&
      !shield &&
      !any &&
      !heal &&
      !marks &&
      !deal &&
      kind !== 'reaction'
    )
      return
    const ctx = ctxAt(hit.t, k)
    for (const handler of weapons) handler.onHit!(ctx, hit)
    if (shield) return g.shieldCreated(ctx, hit)
    if (any) anyHitEffects(g, ctx, hit)
    if (heal) healEffects(g, ctx, hit)
    else if (kind === '_reaction') reactionEffects(g, ctx, hit)
    else if (kind === 'reaction') reactionDamageEffects(g, ctx, hit)
    else {
      if (marks) markerEffects(g, ctx, hit)
      if (deal) damageEffects(g, ctx, hit)
    }
  }
}
