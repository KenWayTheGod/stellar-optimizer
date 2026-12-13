import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { SimTimeline } from './simTimeline'
import type { RotationCalculation, SimContext } from './types'

type CapturedContext = Pick<
  SimContext,
  | 'onField'
  | 'healthTracked'
  | 'damageTracked'
  | 'moondrifts'
  | 'radiance'
  | 'hasStellarSwirl'
  | 'attackSpeed'
  | 'constructs'
  | 'constructsSpawned'
>

type SharedContext = Pick<
  SimContext,
  'members' | 'moonsign' | 'random' | 'constellation' | 'target' | 'swapFrames'
>
type LiveValue = 'dew' | 'isBurning' | 'isFrozen' | 'teamNightsoul'
type ContextKey = Exclude<
  keyof SimContext,
  keyof CapturedContext | keyof SharedContext | 'now'
>
type MethodKey = Exclude<ContextKey, LiveValue>
export type ContextMethods = {
  [K in ContextKey]: (t: number, actor: CharacterKey) => SimContext[K]
}

function makeContext(
  t: number,
  actor: CharacterKey,
  captured: CapturedContext,
  shared: SharedContext,
  methods: ContextMethods
): SimContext {
  return {
    now: t,
    onField: captured.onField,
    healthTracked: captured.healthTracked,
    damageTracked: captured.damageTracked,
    calculate: methods.calculate(t, actor),
    snapshot: methods.snapshot(t, actor),
    hpRatio: methods.hpRatio(t, actor),
    drainHp: methods.drainHp(t, actor),
    healPercent: methods.healPercent(t, actor),
    members: shared.members,
    moonsign: shared.moonsign,
    random: shared.random,
    moondrifts: captured.moondrifts,
    get dew() {
      return methods.dew(t, actor)
    },
    consumeDew: methods.consumeDew(t, actor),
    addMoonridgeDew: methods.addMoonridgeDew(t, actor),
    inNightsoul: methods.inNightsoul(t, actor),
    boostDew: methods.boostDew(t, actor),
    endDewBoost: methods.endDewBoost(t, actor),
    ruptureDendroCores: methods.ruptureDendroCores(t, actor),
    suppressCores: methods.suppressCores(t, actor),
    holdPolestarField: methods.holdPolestarField(t, actor),
    triggerHarmony: methods.triggerHarmony(t, actor),
    get isBurning() {
      return methods.isBurning(t, actor)
    },
    get isFrozen() {
      return methods.isFrozen(t, actor)
    },
    radiance: captured.radiance,
    hasStellarSwirl: captured.hasStellarSwirl,
    constellation: shared.constellation,
    partyCount: methods.partyCount(t, actor),
    normalSequence: methods.normalSequence(t, actor),
    target: shared.target,
    swapFrames: shared.swapFrames,
    attackSpeed: captured.attackSpeed,
    normalAttackSpeed: methods.normalAttackSpeed(t, actor),
    normalAnimationDelay: methods.normalAnimationDelay(t, actor),
    absorb: methods.absorb(t, actor),
    selfInfuse: methods.selfInfuse(t, actor),
    nightsoulBurst: methods.nightsoulBurst(t, actor),
    get teamNightsoul() {
      return methods.teamNightsoul(t, actor)
    },
    hasBuff: methods.hasBuff(t, actor),
    constructs: captured.constructs,
    constructsSpawned: captured.constructsSpawned,
    construct: methods.construct(t, actor),
    hit: methods.hit(t, actor),
    buff: methods.buff(t, actor),
    state: methods.state(t, actor),
    resource: methods.resource(t, actor),
    infuse: methods.infuse(t, actor),
    atEnemy: methods.atEnemy(t, actor),
    atCharacter: methods.atCharacter(t, actor),
    characterFrame: methods.characterFrame(t, actor),
    at: methods.at(t, actor),
    setCooldown: methods.setCooldown(t, actor),
    spendCooldown: methods.spendCooldown(t, actor),
    restartCooldown: methods.restartCooldown(t, actor),
    cooldownReadyAt: methods.cooldownReadyAt(t, actor),
    modifyCooldown: methods.modifyCooldown(t, actor),
    modifyAttackSpeed: methods.modifyAttackSpeed(t, actor),
    reduceCooldown: methods.reduceCooldown(t, actor),
    resetCooldown: methods.resetCooldown(t, actor),
    takeShards: methods.takeShards(t, actor),
    consumeNightsoul: methods.consumeNightsoul(t, actor),
    sets: methods.sets(t, actor),
    note: methods.note(t, actor),
    warn: methods.warn(t, actor),
  }
}

// Hit and HP listeners often need only the captured values and constellation.
class ReplayContext implements SimContext {
  readonly now: number
  readonly onField: SimContext['onField']
  readonly healthTracked: SimContext['healthTracked']
  readonly damageTracked: SimContext['damageTracked']
  readonly moondrifts: SimContext['moondrifts']
  readonly radiance: SimContext['radiance']
  readonly hasStellarSwirl: SimContext['hasStellarSwirl']
  readonly attackSpeed: SimContext['attackSpeed']
  readonly constructs: SimContext['constructs']
  readonly constructsSpawned: SimContext['constructsSpawned']
  readonly members: SimContext['members']
  readonly moonsign: SimContext['moonsign']
  readonly random: SimContext['random']
  readonly constellation: SimContext['constellation']
  readonly target: SimContext['target']
  readonly swapFrames: SimContext['swapFrames']

  readonly #actor: CharacterKey
  readonly #methods: ContextMethods
  #bound?: Partial<Pick<SimContext, MethodKey>>

  constructor(
    t: number,
    actor: CharacterKey,
    captured: CapturedContext,
    shared: SharedContext,
    methods: ContextMethods
  ) {
    this.now = t
    this.#actor = actor
    this.#methods = methods
    this.onField = captured.onField
    this.healthTracked = captured.healthTracked
    this.damageTracked = captured.damageTracked
    this.moondrifts = captured.moondrifts
    this.radiance = captured.radiance
    this.hasStellarSwirl = captured.hasStellarSwirl
    this.attackSpeed = captured.attackSpeed
    this.constructs = captured.constructs
    this.constructsSpawned = captured.constructsSpawned
    this.members = shared.members
    this.moonsign = shared.moonsign
    this.random = shared.random
    this.constellation = shared.constellation
    this.target = shared.target
    this.swapFrames = shared.swapFrames
  }

  // Detached callbacks must keep their original actor and time, even after another dispatch.
  #method<K extends MethodKey>(key: K): SimContext[K] {
    const bound = (this.#bound ??= {})
    return (bound[key] ??= this.#methods[key](this.now, this.#actor))
  }

  get dew() {
    return this.#methods.dew(this.now, this.#actor)
  }
  get isBurning() {
    return this.#methods.isBurning(this.now, this.#actor)
  }
  get isFrozen() {
    return this.#methods.isFrozen(this.now, this.#actor)
  }
  get teamNightsoul() {
    return this.#methods.teamNightsoul(this.now, this.#actor)
  }
  get calculate() {
    return this.#method('calculate')
  }
  get snapshot() {
    return this.#method('snapshot')
  }
  get hpRatio() {
    return this.#method('hpRatio')
  }
  get drainHp() {
    return this.#method('drainHp')
  }
  get healPercent() {
    return this.#method('healPercent')
  }
  get consumeDew() {
    return this.#method('consumeDew')
  }
  get addMoonridgeDew() {
    return this.#method('addMoonridgeDew')
  }
  get inNightsoul() {
    return this.#method('inNightsoul')
  }
  get boostDew() {
    return this.#method('boostDew')
  }
  get endDewBoost() {
    return this.#method('endDewBoost')
  }
  get ruptureDendroCores() {
    return this.#method('ruptureDendroCores')
  }
  get suppressCores() {
    return this.#method('suppressCores')
  }
  get holdPolestarField() {
    return this.#method('holdPolestarField')
  }
  get triggerHarmony() {
    return this.#method('triggerHarmony')
  }
  get partyCount() {
    return this.#method('partyCount')
  }
  get normalSequence() {
    return this.#method('normalSequence')
  }
  get normalAttackSpeed() {
    return this.#method('normalAttackSpeed')
  }
  get normalAnimationDelay() {
    return this.#method('normalAnimationDelay')
  }
  get absorb() {
    return this.#method('absorb')
  }
  get selfInfuse() {
    return this.#method('selfInfuse')
  }
  get nightsoulBurst() {
    return this.#method('nightsoulBurst')
  }
  get hasBuff() {
    return this.#method('hasBuff')
  }
  get construct() {
    return this.#method('construct')
  }
  get hit() {
    return this.#method('hit')
  }
  get buff() {
    return this.#method('buff')
  }
  get state() {
    return this.#method('state')
  }
  get resource() {
    return this.#method('resource')
  }
  get infuse() {
    return this.#method('infuse')
  }
  get atEnemy() {
    return this.#method('atEnemy')
  }
  get atCharacter() {
    return this.#method('atCharacter')
  }
  get characterFrame() {
    return this.#method('characterFrame')
  }
  get at() {
    return this.#method('at')
  }
  get setCooldown() {
    return this.#method('setCooldown')
  }
  get spendCooldown() {
    return this.#method('spendCooldown')
  }
  get restartCooldown() {
    return this.#method('restartCooldown')
  }
  get cooldownReadyAt() {
    return this.#method('cooldownReadyAt')
  }
  get modifyCooldown() {
    return this.#method('modifyCooldown')
  }
  get modifyAttackSpeed() {
    return this.#method('modifyAttackSpeed')
  }
  get reduceCooldown() {
    return this.#method('reduceCooldown')
  }
  get resetCooldown() {
    return this.#method('resetCooldown')
  }
  get takeShards() {
    return this.#method('takeShards')
  }
  get consumeNightsoul() {
    return this.#method('consumeNightsoul')
  }
  get sets() {
    return this.#method('sets')
  }
  get note() {
    return this.#method('note')
  }
  get warn() {
    return this.#method('warn')
  }
}
Object.freeze(ReplayContext.prototype)

export function createContextReader(
  timeline: SimTimeline,
  calculate: RotationCalculation | undefined,
  reuse: boolean,
  spawned: () => number,
  shared: SharedContext,
  methods: ContextMethods,
  compact = false
) {
  const { live, reactions, constructs, speedWindows, actionModifierAt } =
    timeline
  const last = reuse ? new Map<CharacterKey, SimContext>() : undefined
  return (t: number, actor: CharacterKey, action = false): SimContext => {
    const { onField } = live
    const healthTracked = !!live.health
    const damageTracked = !!calculate?.damage
    const moondrifts = reactions?.moondriftsAt?.(t) ?? 0
    const radiance = reactions?.radianceAt?.(t)
    const hasStellarSwirl =
      reactions?.stellarSwirlAt?.(t) ?? reactions?.radianceAt?.(t) === 'swirl'
    let attackSpeed = timeline.actionModifiers.size
      ? actionModifierAt('attackSpeed', actor, t)
      : 0
    for (const w of speedWindows)
      if (
        (w.path[1] === '_attackSpeed' ||
          (w.path[1] === '_selfAttackSpeed' && w.owner === actor)) &&
        w.start <= t &&
        t < w.end &&
        (!w.recipient || w.recipient === actor)
      )
        attackSpeed += Number(w.value)
    let count = 0
    for (const x of constructs) if (x.end > t) count++
    const constructsSpawned = spawned()

    // Methods and getters read live state. Only these values are fixed at dispatch.
    const previous = last?.get(actor)
    if (
      previous &&
      Object.is(previous.now, t) &&
      previous.onField === onField &&
      previous.healthTracked === healthTracked &&
      previous.damageTracked === damageTracked &&
      Object.is(previous.moondrifts, moondrifts) &&
      previous.radiance === radiance &&
      previous.hasStellarSwirl === hasStellarSwirl &&
      Object.is(previous.attackSpeed, attackSpeed) &&
      previous.constructs === count &&
      previous.constructsSpawned === constructsSpawned &&
      (!action || !(previous instanceof ReplayContext))
    )
      return previous

    const captured = {
      onField,
      healthTracked,
      damageTracked,
      moondrifts,
      radiance,
      hasStellarSwirl,
      attackSpeed,
      constructs: count,
      constructsSpawned,
    }
    const ctx =
      compact && !action
        ? new ReplayContext(t, actor, captured, shared, methods)
        : makeContext(t, actor, captured, shared, methods)
    // A kit can retain an earlier context or a detached method across callbacks.
    if (last) last.set(actor, Object.freeze(ctx))
    return ctx
  }
}
