import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import { getCharStat } from '@genshin-optimizer/gi/stats'
import { setReader } from './gear/replayHits'
import { gearEffects } from './gearEffects'
import { NORMAL_START_DELAYS } from './normalDelays'
import type { RotationAction } from './parse'
import { refKey, rotationAttacks, sameRef } from './rotationAttacks'
import { type ContextMethods, createContextReader } from './simContext'
import { hitListeners } from './simHitListeners'
import type { SimSnapshots } from './simSnapshots'
import type { SimTimeline } from './simTimeline'
import type { SimulationRequest } from './simulate'
import { MELEE } from './simulationTypes'
import type { HpChange, SimBuffWindow, SimContext, SimHit } from './types'

/**
 * The kits' context (ctxAt) and what a landing hit does (land), with the gear effects, Geo
 * Resonance, healing and action readiness they share
 */
export function createSimCore(
  timeline: SimTimeline,
  snapshots: SimSnapshots,
  {
    calculate,
    constellations,
    elements,
    gear,
    kits,
    members,
    normalStrings,
    random,
    reuseContexts,
    compactContexts,
    sacrificial,
    sacrificialRandom,
    swapFrames,
    target,
  }: {
    calculate: SimulationRequest['calculate']
    constellations: SimulationRequest['constellations']
    elements: SimulationRequest['elements']
    gear: NonNullable<SimulationRequest['gear']>
    kits: NonNullable<SimulationRequest['kits']>
    members: SimulationRequest['members']
    normalStrings: SimulationRequest['normalStrings']
    random: NonNullable<SimulationRequest['random']>
    reuseContexts?: boolean
    compactContexts?: boolean
    sacrificial: NonNullable<SimulationRequest['sacrificial']>
    sacrificialRandom: NonNullable<SimulationRequest['sacrificialRandom']>
    swapFrames: NonNullable<SimulationRequest['swapFrames']>
    target: NonNullable<SimulationRequest['target']>
  }
) {
  const {
    actionModifiers,
    addWindow,
    characterFrameAt,
    characterTasks,
    codexConsumed,
    constructs,
    cooldownFrames,
    cooldowns,
    enemyTasks,
    hits,
    infusions,
    live,
    moonsign,
    notes,
    pauseEnds,
    pauseTotals,
    pendingSkillSpends,
    playerAura,
    push,
    reactions,
    selfInfuse,
    setResource,
    setState,
    speedWindows,
    states,
    warnings,
    windows,
    windowsByRef,
  } = timeline
  const { calculateAt, snapshotAt } = snapshots
  const listeners = hitListeners(members, kits, compactContexts)

  let enemyFrozenUntil = 0
  let constructsSpawned = 0
  // The per-frame Nightsoul poll usually needs only time and constellations.
  const constellation = (ck: CharacterKey) => constellations[ck] ?? 0
  const nightsoulCtx = (t: number, actor: CharacterKey): SimContext => {
    let full: SimContext | undefined
    return new Proxy({} as SimContext, {
      get: (_, key) =>
        key === 'now'
          ? t
          : key === 'constellation'
            ? constellation
            : Reflect.get((full ??= ctxAt(t, actor)), key),
    })
  }
  /** Whether a member is in their own Nightsoul's Blessing (their kit's state, else its windows) */
  const inNightsoulAt = (k: CharacterKey, t: number): boolean =>
    kits[k]?.nightsoul?.(nightsoulCtx(t, k), states.get(k)).active ??
    windows.some(
      (w) =>
        w.owner === k &&
        /nightsoul|nsBlessing/i.test(w.path[1] ?? '') &&
        w.start <= t &&
        t < w.end
    )
  /** When a member's action is ready: its cooldown and its kit's resources */
  const actionReadyAt = (
    characterKey: CharacterKey,
    action: RotationAction,
    t: number
  ) => {
    const kit = kits[characterKey]
    if (!kit) return t
    const cdKey = kit.cooldownKey
      ? kit.cooldownKey(states.get(characterKey), action, t)
      : action.kind === 'skill' || action.kind === 'burst'
        ? action.kind
        : undefined
    const cooldownReady = cdKey
      ? cooldowns.readyAt(`${characterKey}.${cdKey}`, t)
      : t
    const resourceReady =
      kit.actionReadyAt?.(
        ctxAt(t, characterKey),
        states.get(characterKey),
        action
      ) ?? t
    return Math.max(cooldownReady, resourceReady)
  }
  /**
   * The cooldowns an effect on `key` acts on at `t`: a Skill's is the kit's own key then (Kazuha's
   * and Arlecchino's 'skill<n>', which a Sacrificial reset or a cooldown cut otherwise missed)
   */
  const linkedCooldowns = (k: CharacterKey, key: string, t: number) => {
    const own =
      key === 'skill'
        ? kits[k]?.cooldownKey?.(
            states.get(k),
            { kind: 'skill' } as RotationAction,
            t
          )
        : undefined
    return [
      own && /^skill\d+$/.test(own) ? own : key,
      ...(kits[k]?.linkedCooldowns?.[key] ?? []),
    ]
  }
  // set effects the simulation plays (gearEffects.ts)
  const gearFx = gearEffects({
    members,
    gear,
    inNightsoul: (k, t) => inNightsoulAt(k, t),
    onField: live.onField,
    window: (owner, path, value, start, end, offOnly) =>
      addWindow({
        owner,
        path,
        value,
        start,
        end,
        late: true,
        ...(offOnly ? { offOnly: true } : {}),
      }),
    reduceCooldown: (k, key, frames, t) => {
      for (const linked of linkedCooldowns(k, key, t))
        cooldowns.reduce(`${k}.${linked}`, t, frames)
    },
    ...(sacrificial && {
      sacrificial: {
        random: sacrificialRandom,
        reset: (k, t) => {
          const pending = pendingSkillSpends.get(k)
          if (pending) {
            pending.cancelled = true
            pendingSkillSpends.delete(k)
            return
          }
          for (const key of linkedCooldowns(k, 'skill', t))
            cooldowns.reset(`${k}.${key}`, t)
        },
      },
    }),
    onShield: (t) => refreshGeoResonance(t),
  })
  const natlan = members.filter(
    (m) => getCharStat(m).region === 'natlan'
  ).length
  const nightsoulInterval = [0, 1080, 720, 540, 540][natlan] ?? 540
  // Enduring Rock (gcsim): while the member on the field is shielded or Moondrifts are near,
  // checked every 1 s and on each swap and shield
  const geoTeam =
    members.length === 4 &&
    members.filter((m) => elements[m] === 'geo').length >= 2
  let geoResonance = false
  let geoResonanceToken = 0
  const refreshGeoResonance = (frame: number) => {
    if (!geoTeam) return
    const token = ++geoResonanceToken
    const tick = (t: number) => {
      if (token !== geoResonanceToken) return
      geoResonance =
        gearFx.shieldedAt(live.onField, t) ||
        (reactions?.moondriftsAt?.(t) ?? 0) > 0
      ctxAt(t, live.onField).state(
        'team',
        ['resonance', 'EnduringRock'],
        geoResonance ? 'on' : ''
      )
      push(t + 60, () => tick(t + 60))
    }
    tick(frame)
  }
  let nightsoulReady = 0
  const reportedConsumption = new Map<CharacterKey, number>()
  const hpChanged = (t: number, change: HpChange) => {
    if (change.amount > 1e-9)
      ctxAt(t, change.characterKey).hit(0, {
        path: ['_marker', 'hpChange'],
        tag: 'other',
        element: 'physical',
        label: change.kind === 'drain' ? 'Tracked HP drain' : 'Tracked HP heal',
      })
    for (const member of listeners.hp)
      kits[member]?.onHpChange?.(ctxAt(t, member), states.get(member), change)
  }
  const healAt = (
    t: number,
    source: CharacterKey,
    target: CharacterKey,
    raw: number,
    party: boolean
  ) => {
    if (!live.health) return
    const outgoing = calculateAt(t, source, ['total', 'heal_']) ?? 0
    const incoming = calculateAt(t, target, ['total', 'incHeal_']) ?? 0
    live.healthFrame = t
    const result = live.health.heal(target, raw * (1 + outgoing + incoming))
    hpChanged(t, {
      ...result,
      source,
      characterKey: target,
      kind: 'heal',
      party,
    })
  }
  const sets = setReader(gear, compactContexts)
  const methods: ContextMethods = {
    calculate: (t) => (member, path) => calculateAt(t, member, path),
    snapshot:
      (t, actor) =>
      (member = actor) =>
        snapshotAt(t, member),
    hpRatio: (t) => (member) => {
      live.healthFrame = t
      return live.health?.ratio(member)
    },
    drainHp:
      (t, actor) =>
      (member, fraction, threshold = 0) => {
        if (!live.health) return 0
        live.healthFrame = t
        const result = live.health.drain(member, fraction, threshold)
        hpChanged(t, {
          ...result,
          source: actor,
          characterKey: member,
          kind: 'drain',
          party: false,
        })
        return result.amount
      },
    healPercent:
      (t) =>
      (source, fraction, targets = members) => {
        // (a heal event for what heals trigger, as kit heals are: Tidal Shadow, Dialogues; no sheet
        // node, so it heals nothing itself: the tracked HP below does)
        ctxAt(t, source).hit(0, {
          characterKey: source,
          path: ['_heal', '_percent'],
          tag: 'other',
          element: 'physical',
          healTargets: [...targets],
          label: 'Heal (Max HP %)',
        })
        for (const member of targets) {
          const max = calculateAt(t, member, ['total', 'hp'])
          if (max) healAt(t, source, member, max * fraction, targets.length > 1)
        }
      },
    dew(t) {
      return reactions?.dewAt?.(t) ?? 0
    },
    consumeDew: (t) => (amount) => {
      return reactions?.consumeDewAt?.(t, amount) ?? 0
    },
    addMoonridgeDew: () => () => {
      reactions?.addMoonridgeDew?.()
    },
    inNightsoul: (t) => (member) => inNightsoulAt(member, t),
    boostDew: (t) => (duration, rate) => {
      reactions?.boostDew?.(t, t + duration, rate)
    },
    endDewBoost: (t) => () => {
      reactions?.endDewBoost?.(t)
    },
    ruptureDendroCores: (t, actor) => () => {
      reactions?.ruptureCores?.(ctxAt(t, actor))
    },
    suppressCores: (t) => (duration) => {
      return reactions?.suppressCores?.(t, duration) ?? 0
    },
    holdPolestarField: (t, actor) => (duration) =>
      reactions?.holdPolestarField?.(ctxAt(t, actor), t + duration),
    triggerHarmony: (t, actor) => () => {
      reactions?.triggerForcedHarmony?.(ctxAt(t, actor), actor, (mHit) =>
        land({ ...mHit, onField: live.onField })
      )
    },
    isBurning(t) {
      return reactions?.burningAt?.(t) ?? false
    },
    isFrozen(t) {
      return reactions?.frozenAt?.(t) ?? false
    },
    partyCount: () => (el) => members.filter((m) => elements[m] === el).length,
    normalSequence: (_t, actor) => (length, count) => {
      normalStrings?.(actor, length)
      if (count > length)
        notes.add(
          `${actor}: N${count} is longer than the ${length}-hit Normal Attack string: the string starts again after N${length}.`
        )
      const first = live.normalCounter % length
      live.normalCounter = (first + count) % length
      return first
    },
    normalAttackSpeed: (t, actor) => (continuing) =>
      ctxAt(t, actor).attackSpeed +
      // (a weapon's Normal Attack SPD: its wielder's, or each recipient's)
      speedWindows
        .filter(
          (w) =>
            w.path[1] === '_normalAttackSpeed' &&
            (w.recipient ?? w.owner) === actor &&
            w.start <= t &&
            t < w.end
        )
        .reduce((total, w) => total + Number(w.value), 0) +
      members.reduce(
        (total, m) =>
          total +
          (kits[m]?.normalAttackSpeed?.(
            ctxAt(t, m),
            states.get(m),
            actor,
            continuing || live.lastNormalActor === actor
          ) ?? 0),
        0
      ),
    normalAnimationDelay: (t) => (member, kind) =>
      kits[member]?.normalAnimationDelay?.(
        ctxAt(t, member),
        states.get(member),
        kind
      ) ??
      NORMAL_START_DELAYS[member]?.[kind === 'xingqiu' ? 0 : 1] ??
      0,
    absorb: (t) => (priority, opts) => {
      if (!opts?.player) return reactions?.absorbAt?.(t, priority)
      // (gcsim's AbsorbCheck: for each element in turn, the enemy's aura, then the player's)
      return (priority ?? ['pyro', 'hydro', 'electro', 'cryo']).find(
        (e) => reactions?.absorbAt?.(t, [e]) === e || playerAura(e, t) > 1e-9
      )
    },
    selfInfuse: (t) => (element, durability, frames) =>
      selfInfuse(element, durability, frames, t),
    nightsoulBurst: (t, actor) => () => {
      push(t, () => {
        hits.push({
          t,
          characterKey: actor,
          onField: live.onField,
          path: ['_nightsoulBurst'],
          tag: 'other',
          element: 'physical',
          label: 'Nightsoul Burst',
        })
        for (const m of members)
          kits[m]?.onNightsoulBurst?.(ctxAt(t, m), states.get(m))
      })
    },
    teamNightsoul(t) {
      return members.reduce(
        (total, m) =>
          total +
          (kits[m]?.nightsoul?.(nightsoulCtx(t, m), states.get(m)).points ?? 0),
        0
      )
    },
    hasBuff: (t) => (owner, path) =>
      (windowsByRef.get(refKey({ owner, path })) ?? []).some(
        (w) => w.value !== '' && w.start <= t && t < w.end
      ),
    construct:
      (t) =>
      (duration, { kind, replace = true } = {}) => {
        if (kind && replace)
          for (let i = constructs.length - 1; i >= 0; i--)
            if (constructs[i].kind === kind && constructs[i].end > t) {
              constructs[i].end = t
              break
            }
        constructs.push({ end: t + duration, kind })
        constructsSpawned++
      },
    hit: (t, actor) => (delay, h) => {
      const at = t + Math.max(0, delay)
      const characterKey = h.characterKey ?? actor
      const hit: SimHit = { ...h, characterKey, t: at, onField: live.onField }
      if (h.snapshotDelay !== undefined && h.snapshotDelay <= delay) {
        const s = Math.max(0, h.snapshotDelay)
        hit.snapshotT = t + s
        hit.snapshotOnField = live.onField
        const capture = () => {
          const snapshot = snapshotAt(t + s, characterKey)
          hit.snapshotOnField = snapshot.onField
          hit.snapshotStates = snapshot.states
        }
        if (s > 0) push(t + s, capture)
        else capture()
      }
      if (hit.contributors?.length)
        for (const m of listeners.snapshot)
          kits[m]?.onReactionSnapshot?.(ctxAt(t, m), states.get(m), hit)
      push(
        at,
        () => land({ ...hit, onField: live.onField }),
        delay <= 0 && live.processingT === at ? -1 : 2
      )
    },
    buff: (t) => (owner, path, value, delay, duration, options) => {
      const start = t + Math.max(0, delay)
      const { snapshotDelay, ...opts } =
        typeof options === 'number' ? { max: options } : (options ?? {})
      const window: SimBuffWindow = {
        owner,
        path,
        value,
        start,
        end: start + duration,
        ...opts,
      }
      addWindow(window)
      if (!window.snapshot?.length) return
      const at = t + Math.max(0, snapshotDelay ?? delay)
      const capture = () => {
        window.snapshotT = at
        window.snapshotOnField = live.onField
      }
      if (at > t) push(at, capture)
      else capture()
    },
    state: (t) => (owner, path, value, snapshot) =>
      setState(t, owner, path, value, snapshot),
    resource: (t) => (owner, name, value, display) =>
      setResource(t, owner, name, value, display),
    infuse: (t, actor) => (element, delay, duration, recipient) => {
      const start = t + Math.max(0, delay)
      infusions.push({
        element,
        start,
        end: start + duration,
        recipient,
        characterEnd: recipient
          ? ctxAt(t, actor).characterFrame(recipient) +
            Math.max(0, delay) +
            duration
          : undefined,
      })
    },
    atEnemy: (t, actor) => (delay, fn) => {
      if (delay <= 0) return fn(ctxAt(t, actor))
      const task = { end: t + delay }
      enemyTasks.add(task)
      const run = (frame: number) => {
        if (frame < task.end) {
          const next = task.end
          push(next, () => run(next), 0)
          return
        }
        enemyTasks.delete(task)
        fn(ctxAt(frame, actor))
      }
      // (the frame it was queued for: a later hitlag extension reschedules it from there)
      const first = task.end
      push(first, () => run(first), 0)
    },
    atCharacter: (t, actor) => (member, delay, fn) => {
      const task = { member, end: t + Math.max(0, delay) }
      characterTasks.add(task)
      const run = (frame: number) => {
        if (frame < task.end) {
          const next = task.end
          push(next, () => run(next), 1)
          return
        }
        characterTasks.delete(task)
        fn(ctxAt(frame, actor))
      }
      const first = task.end
      push(first, () => run(first), 1)
    },
    characterFrame: (t) => (member) => characterFrameAt(member, t),
    at: (t, actor) => (delay, fn) => {
      const at = t + Math.max(0, delay)
      // (same-frame tasks run in scheduling order: lower seq first)
      push(at, () => fn(ctxAt(at, actor)))
    },
    setCooldown: (t, actor) => (key, frames, ck) => {
      cooldowns.set(
        `${ck ?? actor}.${key}`,
        t,
        cooldownFrames(key, frames, ck ?? actor, t)
      )
    },
    spendCooldown: (t, actor) => (key, frames, ck) => {
      cooldowns.spend(
        `${ck ?? actor}.${key}`,
        t,
        cooldownFrames(key, frames, ck ?? actor, t)
      )
    },
    restartCooldown: (t, actor) => (key, frames, ck) => {
      cooldowns.restart(
        `${ck ?? actor}.${key}`,
        t,
        cooldownFrames(key, frames, ck ?? actor, t)
      )
    },
    cooldownReadyAt: (t, actor) => (key, ck) =>
      cooldowns.readyAt(`${ck ?? actor}.${key}`, t),
    modifyCooldown:
      (t, actor) =>
      (source, amount, duration, recipient = actor) => {
        actionModifiers.set(`${recipient}.cooldown.${source}`, {
          type: 'cooldown',
          recipient,
          amount,
          end: characterFrameAt(recipient, t) + duration,
        })
      },
    modifyAttackSpeed:
      (t, actor) =>
      (source, amount, duration, recipient = actor) => {
        actionModifiers.set(`${recipient}.attackSpeed.${source}`, {
          type: 'attackSpeed',
          recipient,
          amount,
          end: characterFrameAt(recipient, t) + duration,
        })
      },
    reduceCooldown: (t, actor) => (key, frames, ck) => {
      for (const linked of linkedCooldowns(ck ?? actor, key, t))
        cooldowns.reduce(`${ck ?? actor}.${linked}`, t, frames)
    },
    resetCooldown: (t, actor) => (key, count, ck) => {
      for (const linked of linkedCooldowns(ck ?? actor, key, t))
        cooldowns.reset(`${ck ?? actor}.${linked}`, t, count)
    },
    takeShards: (t, actor) => (arrive) =>
      gearFx.takeShards(ctxAt(t, actor), actor, arrive),
    consumeNightsoul:
      (t, actor) =>
      (amount, member = actor) => {
        if (amount <= 0) return
        reportedConsumption.set(
          member,
          (reportedConsumption.get(member) ?? 0) + amount
        )
        if (member === live.onField) codexConsumed(member, t)
        for (const recipient of members)
          kits[recipient]?.onNightsoulConsume?.(
            ctxAt(t, recipient),
            states.get(recipient),
            member,
            amount
          )
      },
    sets: () => sets,
    note: () => (text) => notes.add(text),
    warn: () => (text) => {
      if (!warnings.includes(text)) warnings.push(text)
    },
  }

  const ctxAt = createContextReader(
    timeline,
    calculate,
    !!reuseContexts,
    () => constructsSpawned,
    { members, moonsign, random, constellation, target, swapFrames },
    methods,
    compactContexts
  )

  const dispatchGearHit = compactContexts
    ? gearFx.replayHits(ctxAt)
    : (hit: SimHit) => gearFx.onHit(ctxAt(hit.t, hit.characterKey), hit)
  const land = (hit: SimHit) => {
    // a party infusion on the on-field melee member's Physical attacks (the first one up)
    if (
      hit.element === 'physical' &&
      (hit.tag === 'normal' || hit.tag === 'charged' || hit.tag === 'plunge') &&
      hit.characterKey === hit.onField &&
      MELEE.includes(getCharStat(hit.characterKey).weaponType)
    ) {
      const inf = infusions.find(
        (i) =>
          i.start <= hit.t &&
          (!i.recipient || i.recipient === hit.characterKey) &&
          (i.recipient && i.characterEnd !== undefined
            ? ctxAt(hit.t, hit.characterKey).characterFrame(i.recipient) <
              i.characterEnd
            : hit.t < i.end)
      )
      if (inf) hit.element = inf.element
    }
    hits.push(hit)
    // Character-clock pauses carry no attack, element application, or coordinated-hit proc.
    if (hit.path.join('.') === '_marker.hitlag') {
      hit.enemyAnimationPause ??= hit.animationPause
      const oldEnd = pauseEnds.get(hit.characterKey) ?? hit.t
      const end = Math.max(oldEnd, hit.t + (hit.animationPause ?? 0))
      hit.animationPause = Math.max(0, end - Math.max(hit.t, oldEnd))
      pauseEnds.set(hit.characterKey, end)
      pauseTotals.set(
        hit.characterKey,
        (pauseTotals.get(hit.characterKey) ?? 0) + (hit.animationPause ?? 0)
      )
      for (const task of characterTasks)
        if (task.member === hit.characterKey && task.end >= hit.t)
          task.end += hit.animationPause ?? 0
      // a triggered hitlag on the acting character pauses its current action too
      if (
        hit.extendsAction &&
        live.currentAction?.actor === hit.characterKey &&
        hit.t >= live.currentAction.start &&
        hit.t < live.now
      )
        live.now += hit.animationPause ?? 0
      kits[hit.characterKey]?.onHitlag?.(
        ctxAt(hit.t, hit.characterKey),
        states.get(hit.characterKey),
        hit.animationPause ?? 0
      )
      // the enemy is frozen too (its aura decay and hitlag statuses pause) and its task queue
      // waits (gcsim: max(new, frozen) − frozen frames)
      const enemyEnd = Math.max(
        enemyFrozenUntil,
        hit.t + Math.ceil(hit.enemyAnimationPause ?? 0)
      )
      const ext = enemyEnd - Math.max(enemyFrozenUntil, hit.t)
      enemyFrozenUntil = enemyEnd
      if (ext > 0) for (const task of enemyTasks) task.end += ext
      reactions?.onHit(ctxAt(hit.t, hit.characterKey), hit)
      return
    }
    if (hit.path[0] === '_heal') {
      // (`healPercent`'s event: its heal is already done)
      if (live.health && hit.path[1] !== '_percent') {
        const source = hit.characterKey
        const value = calculateAt(hit.t, source, [
          'display',
          ...hit.path.slice(1),
        ])
        if (value !== undefined) {
          const outgoing = calculateAt(hit.t, source, ['total', 'heal_']) ?? 0
          const incoming =
            calculateAt(hit.t, source, ['total', 'incHeal_']) ?? 0
          const raw = value / (1 + outgoing + incoming)
          const targets =
            hit.healTargets ??
            ((hit.weight ?? 1) === members.length ? members : [live.onField])
          for (const target of targets)
            healAt(hit.t, source, target, raw, targets.length > 1)
        }
      }
      dispatchGearHit(hit)
      return
    }
    const index = hits.length - 1
    for (const m of listeners.before)
      kits[m]?.onBeforeHit?.(ctxAt(hit.t, m), states.get(m), hit)
    const damageListeners = listeners.damageAt(hit, ctxAt, states)
    // Capture before hit-triggered buffs change. Reaction assignment is resolved below.
    const damageAttack =
      damageListeners.length && !hit.path[0].startsWith('_')
        ? rotationAttacks(
            {
              hits: [hit],
              frames: 0,
              start: 0,
              buffWindows: windows,
              countedBuffs: members.flatMap((m) =>
                (
                  kits[m]?.countedBuffs?.(hits, constellations[m] ?? 0).buffs ??
                  []
                ).map((buff) => ({
                  ...buff,
                  hits: new Set(buff.hits.has(index) ? [0] : []),
                }))
              ),
              hitlagEvents: hits,
              notes: [],
              warnings: [],
              unsupported: [],
              actions: [],
            },
            () => '__timeline__'
          )[hit.characterKey]?.[0]
        : undefined
    for (const m of listeners.hit) {
      const kit = kits[m]
      kit?.onHit?.(ctxAt(hit.t, m), states.get(m), hit, index)
    }
    reactions?.onHit(ctxAt(hit.t, hit.characterKey), hit)
    if (damageAttack) {
      damageAttack.reaction = hit.reaction
      damageAttack.bonusStats = hit.bonusStats
      const auraStates =
        hit.states?.filter((s) =>
          [
            'resonance.ShatteringIce',
            'BlizzardStrayer.state',
            'Lavawalker.state',
            'Thundersoother.state',
          ].includes(s.path.join('.'))
        ) ?? []
      if (auraStates.length)
        damageAttack.states = [
          ...(damageAttack.states ?? []).filter(
            (s) => !auraStates.some((a) => sameRef(a, s))
          ),
          ...auraStates,
        ]
      const outcomes = calculate?.damage?.(hit.characterKey, damageAttack)
      for (const m of damageListeners)
        kits[m]?.onDamage?.(ctxAt(hit.t, m), states.get(m), hit, outcomes)
    }
    dispatchGearHit(hit)
    if (
      geoTeam &&
      geoResonance &&
      hit.characterKey === hit.onField &&
      !hit.path[0].startsWith('_')
    )
      ctxAt(hit.t, hit.characterKey).buff(
        'team',
        ['resonance', 'EnduringRockHit'],
        'on',
        1,
        900,
        { hitlag: 'recipient' }
      )
    if (
      natlan &&
      hit.element !== 'physical' &&
      !hit.path[0].startsWith('_') &&
      hit.t >= nightsoulReady
    ) {
      nightsoulReady = hit.t + nightsoulInterval
      ctxAt(hit.t, hit.characterKey).nightsoulBurst()
    }
  }

  return {
    actionReadyAt,
    ctxAt,
    gearFx,
    geoTeam,
    natlan,
    nightsoulCtx,
    refreshGeoResonance,
    reportedConsumption,
  }
}

export type SimCore = ReturnType<typeof createSimCore>
