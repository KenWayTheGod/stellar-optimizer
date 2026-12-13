import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import { type createEnergyPlan, isSkillAgain } from './energyWait'
import { kitFramesInto } from './kits'
import { playedText, type RotationAction } from './parse'
import type { SimCore } from './simCore'
import { createNightsoulPoll } from './simNightsoul'
import type { SimTimeline } from './simTimeline'
import type { SimulationRequest } from './simulate'
import type { SimulationResult } from './simulationTypes'
import { actionFrameKey } from './simulationTypes'
import type { ActionResult } from './types'
import { FPS } from './types'

/** A frame count to use: a non-number (NaN, Infinity) would never end a wait or an action */
const finiteFrames = (frames: number) => (Number.isFinite(frames) ? frames : 0)

/**
 * Plays the written rotation's actions in order, each when the previous one can be cancelled into
 * it, and polls the members' Nightsoul
 */
export function createSimPlay(
  timeline: SimTimeline,
  core: SimCore,
  {
    energy,
    frameData,
    frameOverrides,
    keep,
    keepLast,
    kits,
    members,
    repeats,
    rotation,
    skipOptionalBursts,
    swapFrames,
  }: {
    energy: ReturnType<typeof createEnergyPlan>
    frameData: NonNullable<SimulationRequest['frameData']>
    frameOverrides: NonNullable<SimulationRequest['frameOverrides']>
    keep: NonNullable<SimulationRequest['keep']>
    keepLast: number
    kits: NonNullable<SimulationRequest['kits']>
    members: SimulationRequest['members']
    repeats: number
    rotation: SimulationRequest['rotation']
    skipOptionalBursts: (opener: boolean) => boolean
    swapFrames: NonNullable<SimulationRequest['swapFrames']>
  }
) {
  const {
    addWindow,
    cooldownFrames,
    cooldowns,
    events,
    live,
    moonsign,
    notes,
    pendingSkillSpends,
    push,
    runUntil,
    states,
    warnings,
    failedAt,
    windows,
  } = timeline
  const { actionReadyAt, ctxAt, gearFx, geoTeam, refreshGeoResonance } = core

  const flat: { characterKey: CharacterKey; action: RotationAction }[] = []
  for (const step of rotation.steps)
    for (const action of step.actions)
      flat.push({ characterKey: step.characterKey, action })
  const loopTo = rotation.loopsTo ?? rotation.steps[0]?.characterKey
  // (after the last action: the swap back, with the first action only when it is that member's)
  const loopNext = loopTo && {
    characterKey: loopTo,
    action: loopTo === flat[0]?.characterKey ? flat[0].action : undefined,
  }
  const openerFlat: typeof flat = (rotation.opener ?? []).flatMap((step) =>
    step.actions.map((action) => ({ characterKey: step.characterKey, action }))
  )

  const bounds: number[] = []
  const nightsoulSpans = createNightsoulPoll(timeline, core, { kits, members })
  if (geoTeam) refreshGeoResonance(0)
  const actions: SimulationResult['actions'] = []
  const skillUses: NonNullable<SimulationResult['skillUses']> = []
  const optionalSkills: NonNullable<SimulationResult['optionalSkills']> = []
  const skippedOptionalBursts: NonNullable<
    SimulationResult['skippedOptionalBursts']
  > = []
  const waits: SimulationResult['actions'] = []
  const swaps: NonNullable<SimulationResult['swaps']> = []
  /** Waits for readiness: what waited, when it began, how long */
  const stalled: NonNullable<SimulationResult['stallSpans']> = []
  const actionData: NonNullable<SimulationResult['actionData']> = {}
  /** Groups ("[Q EEE]?"): whether each one's first action played this time */
  const groupsPlayed = new Map<number, boolean>()
  /** An optional action already found not ready when the action before it was cancelled */
  let decidedNotReady: RotationAction | undefined
  let swapReadyAt = 0
  /** The action before a written wait: the action after the wait respects its cancels */
  let animationLock:
    | { start: number; result: ActionResult; actor: CharacterKey }
    | undefined
  // one written action: the opener's (played once before the loops) or the loop's
  const play = (
    list: typeof flat,
    i: number,
    r: number,
    opener: boolean,
    /** An optional action's alternative: what comes after it (the action after the optional) */
    alternative?: { next: (typeof flat)[number] | undefined }
  ) => {
    const { characterKey, action } = list[i]
    // (a group's first action is not played until it is; an inner group's, left out with the
    // group around it, leaves its own out too)
    if (action.group !== undefined) groupsPlayed.set(action.group, false)
    // (the rest of a group, "[Q EEE]?": only when its first action played)
    if (action.inGroup !== undefined && !groupsPlayed.get(action.inGroup))
      return
    // (an alternative's own frames and timeline place: none of the written list's)
    const own = !opener && !alternative
    const kit = kits[characterKey]
    const recordOptionalSkill = (played: boolean) => {
      if (action.optional && action.kind === 'skill')
        optionalSkills.push({
          characterKey,
          text: action.text,
          t: live.now,
          rotationStart: bounds[r] ?? -1,
          played,
        })
    }
    // an action's alternative ("Q/N3": N3 when Q is not played), then on to what follows it
    const playOtherwise = (otherwise: RotationAction[]) => {
      // (a group's alternative is followed by what comes after the whole group, its inner
      // groups too)
      const inside = new Set(action.group === undefined ? [] : [action.group])
      const after =
        list.slice(i + 1).find((x) => {
          if (!inside.has(x.action.inGroup ?? -1)) return true
          if (x.action.group !== undefined) inside.add(x.action.group)
          return false
        }) ??
        (alternative
          ? alternative.next
          : opener
            ? flat[0]
            : loopNext || undefined)
      const alt = otherwise.map((a) => ({ characterKey, action: a }))
      for (const j of alt.keys())
        play(alt, j, r, opener, { next: alt[j + 1] ?? after })
    }
    // (a triggered hitlag on the acting character can lengthen the previous action: settle it)
    for (let settled = -1; settled !== live.now; ) {
      settled = live.now
      runUntil(live.now, true)
    }
    // after a wait, the next action still waits for the action before the wait to allow it
    if (animationLock && action.kind !== 'wait') {
      const lock = animationLock
      animationLock = undefined
      const until =
        lock.start +
        kitFramesInto(
          lock.result,
          characterKey !== lock.actor ? 'swap' : action.kind
        )
      if (until > live.now) {
        live.now = until
        runUntil(live.now, true)
      }
    }
    // A Burst every Nth rotation, not in this copy: only the member's short Burst plays (Varesa's
    // Volcanic Kablam, Flins' Thunderous Symphony, which spend part of the Energy); the full one is
    // left out, before any swap to it
    if (action.kind === 'burst' && action.onlyShort) {
      const short = kit?.shortBurstVariant
      const variant = short
        ? kit?.variant?.(
            ctxAt(live.now, characterKey),
            states.get(characterKey),
            action
          )
        : undefined
      if (!short || variant?.key !== short) {
        if (action.optional)
          skippedOptionalBursts.push({ characterKey, t: live.now })
        // (its alternative, "Q/N1", instead: the Burst is not used in this rotation)
        if (action.otherwise?.length) {
          if (r === Math.min(1, repeats - 1) || keep !== 'middle')
            notes.add(
              `${characterKey}'s ${action.text}: ${action.otherwise
                .filter((a) => a.inGroup === undefined)
                .map((a) => a.text)
                .join(' ')} was played in the rotations without the Burst.`
            )
          playOtherwise(action.otherwise)
        }
        return
      }
    }
    if (characterKey !== live.onField) {
      const swapWaitStart = live.now
      for (;;) {
        const inReady =
          kit?.swapReadyAt?.(states.get(characterKey), live.now) ?? live.now
        const outReady =
          kits[live.onField]?.swapOutReadyAt?.(
            ctxAt(live.now, live.onField),
            states.get(live.onField)
          ) ?? live.now
        const until = Math.max(inReady, outReady)
        if (until <= live.now || live.now - swapWaitStart >= 30 * FPS) break
        live.now = Math.min(until, ...events.map((e) => e.t))
        runUntil(live.now, true)
      }
      if (live.now > swapWaitStart) {
        stalled.push({
          label: `swap ${characterKey}`,
          t: swapWaitStart,
          frames: live.now - swapWaitStart,
        })
        if (r === Math.min(1, repeats - 1))
          notes.add(
            `Waited ${((live.now - swapWaitStart) / FPS).toFixed(1)} s before swapping from ${live.onField} to ${characterKey}.`
          )
      }
      // Swapping has a 1 s cooldown. The old member stays active until the swap completes.
      const swapStart = Math.max(live.now, swapReadyAt)
      swaps.push({
        from: live.onField,
        to: characterKey,
        start: swapStart,
        frames: swapFrames,
        cooldown: swapStart - live.now,
      })
      live.now = swapStart + swapFrames
      runUntil(live.now, true)
      const prev = kits[live.onField]
      prev?.onSwapOut?.(ctxAt(live.now, live.onField), states.get(live.onField))
      gearFx.onSwap(
        live.now,
        live.onField,
        characterKey,
        ctxAt(live.now, live.onField)
      )
      const from = live.onField
      live.onField = characterKey
      refreshGeoResonance(live.now)
      for (const member of members)
        kits[member]?.onPartySwap?.(
          ctxAt(live.now, member),
          states.get(member),
          from,
          live.onField
        )
      live.normalCounter = 0
      live.lastNormalActor = undefined
      swapReadyAt = live.now + FPS
      const entry = kit?.onSwapIn?.(
        ctxAt(live.now, characterKey),
        states.get(characterKey)
      )
      if (entry) {
        const frames = kitFramesInto(
          entry,
          action.kind === 'swap' ? 'swap' : action.kind
        )
        actions.push({ characterKey, text: 'Entry', start: live.now, frames })
        live.now += frames
        runUntil(live.now, true)
      } else if (
        (action.kind === 'swap' || action.kind === 'wait') &&
        r === Math.min(1, repeats - 1)
      ) {
        const why = kit?.noEntryReason?.(states.get(characterKey), live.now)
        if (why)
          notes.add(`${characterKey}: no entry action on this swap-in: ${why}.`)
      }
      // Zero-delay swap/entry tasks resolve before the new member's first
      // action. Otherwise a queued passive can observe a buff that the
      // following action creates and retroactively enable itself.
      runUntil(live.now, true)
    }
    if (!kit) return
    // a swap-only step: the swap (and any swap-in effect) was all of it
    if (action.kind === 'swap') {
      live.lastNormalActor = undefined
      return
    }
    if (action.kind === 'wait') {
      live.lastNormalActor = undefined
      // a walk ends the Normal Attack string (gcsim resets it on any action but an attack); idle
      // time does not
      if (action.walk) live.normalCounter = 0
      const defaultFrames = finiteFrames(Math.round((action.count ?? 0) * FPS))
      // (a length that is not a number would never end the wait: 0 instead)
      const frames = finiteFrames(
        Math.max(0, (own ? frameOverrides[i] : undefined) ?? defaultFrames)
      )
      waits.push({
        characterKey,
        text: action.text,
        start: live.now,
        frames,
        index: own ? i : undefined,
        ...(opener && !alternative && { openerIndex: i }),
        ...(action.outOfRange && { outOfRange: true }),
        defaultFrames,
      })
      const during = kit.waitDuring?.(states.get(characterKey), live.now)
      if (during) waits[waits.length - 1].during = during
      kit.onWait?.(
        ctxAt(live.now, characterKey),
        states.get(characterKey),
        frames,
        action
      )
      live.now += frames
      return
    }
    // Cooldowns and resource gates both wait, as native ActionReady does. A queued
    // reaction can fill a resource, expire a mode, or change the cooldown being checked.
    const waitStart = live.now
    const notReady =
      decidedNotReady === action ||
      (skipOptionalBursts(opener) && action.kind === 'burst' && action.optional)
    // (only a Burst that would play takes the replay's skip: its attempts count only those)
    const short =
      !notReady &&
      actionReadyAt(characterKey, action, live.now) <= live.now &&
      energy.skips(characterKey, action, actions, !!alternative)
    let decided = notReady || short
    decidedNotReady = undefined
    for (;;) {
      const readyAt = decided
        ? Number.POSITIVE_INFINITY
        : actionReadyAt(characterKey, action, live.now)
      if (readyAt <= live.now) break
      // "E!": its Sacrificial weapon is taken to have reset the Skill (when it could have)
      if (action.assumeReset && action.kind === 'skill') {
        const reset = gearFx.assumeSacrificialReset(
          ctxAt(live.now, characterKey),
          characterKey
        )
        if (reset === 'reset' && !(decided = false)) continue
        if (r === Math.min(1, repeats - 1) || keep !== 'middle')
          notes.add(
            reset === 'none'
              ? `${characterKey}'s ${action.text}: no Sacrificial weapon to reset the Skill, so it plays as E?.`
              : `${characterKey}'s ${action.text}: the Sacrificial weapon's own cooldown was not over, so it plays as E?.`
          )
      }
      // an optional action ("E?"), or a Burst short of Energy (`energySkips`): used when ready,
      // else left out (as a sim's "if .skill.ready")
      if (
        action.optional ||
        short ||
        (alternative && action.kind === 'burst')
      ) {
        recordOptionalSkill(false)
        if (action.kind === 'burst') {
          const short = kit.shortBurstVariant
          const variant = short
            ? kit.variant?.(
                ctxAt(live.now, characterKey),
                states.get(characterKey),
                action
              )
            : undefined
          if (!short || variant?.key !== short)
            skippedOptionalBursts.push({ characterKey, t: live.now })
        }
        if (action.otherwise?.length) {
          // its alternative instead ("Q?/N3"), then on to what follows it
          if (r === Math.min(1, repeats - 1) || keep !== 'middle')
            notes.add(
              `${characterKey}'s ${action.text}: ${action.otherwise
                .filter((a) => a.inGroup === undefined)
                .map((a) => a.text)
                .join(' ')} was played when it was not ready.`
            )
          playOtherwise(action.otherwise)
          return
        }
        if (r === Math.min(1, repeats - 1) || keep !== 'middle')
          notes.add(
            `${characterKey}'s ${action.text} was left out when it was not ready.`
          )
        return
      }
      if (live.now - waitStart >= 30 * FPS) {
        warnings.push(
          `${characterKey}: ${action.text} could not become ready within 30 seconds.`
        )
        return
      }
      live.now = Math.min(readyAt, ...events.map((e) => e.t))
      runUntil(live.now, true)
    }
    if (live.now > waitStart) {
      stalled.push({
        label: `${characterKey} ${action.text}`,
        t: waitStart,
        frames: live.now - waitStart,
      })
      if (r === Math.min(1, repeats - 1))
        notes.add(
          `Waited ${((live.now - waitStart) / FPS).toFixed(1)} s for ${characterKey}'s ${action.text}.`
        )
      // (a charge spent in the first rotations runs out later: Steady DPS waits from the 3rd)
      if (r === Math.min(1, repeats - 1) || keep !== 'middle') {
        const why = kit.waitNote?.(
          states.get(characterKey),
          action,
          waitStart,
          list
            .slice(0, i)
            .some(
              (x) =>
                x.characterKey === characterKey && x.action.kind === action.kind
            )
        )
        if (why) notes.add(why)
      }
    }
    const again = energy.skillsBefore(characterKey, action, actions)
    if (again.length)
      notes.add(
        `${characterKey} used E again while ${action.text} waited for Energy.`
      )
    for (const j of again.keys())
      play(again, j, r, opener, { next: again[j + 1] ?? list[i] })
    energy.waitFor(timeline, characterKey, action, actions, stalled)
    // Kits and frame edits can spread the action context to override methods.
    const actCtx = ctxAt(live.now, characterKey, true)
    // a mode or stance's version of the action has its own frame data and edits
    const variant = kit.variant?.(actCtx, states.get(characterKey), action)
    const frameKey = actionFrameKey(action, variant)
    const edit = frameData[characterKey]?.[frameKey]
    gearFx.beforeAction(actCtx, characterKey, action)
    if (
      action.kind === 'plunge' &&
      (action.height || action.collision) &&
      !kit.plungeHeights
    )
      notes.add(
        `${characterKey}: high and low plunges and the collision hit are not modelled for this character; "${action.text}" played as the kit's usual plunge.`
      )
    // "N3-4": the string carries on from its 3rd hit, whatever came before
    if (action.kind === 'normal' && action.from)
      live.normalCounter = action.from - 1
    const kitResult = kit.act(
      edit?.hitDelay
        ? {
            ...actCtx,
            hit: (d, h) => actCtx.hit(d + edit.hitDelay!, h),
          }
        : actCtx,
      states.get(characterKey),
      action,
      list[i - 1]?.action
    )
    if (!kitResult.failed) {
      const data = (actionData[characterKey] ??= {})
      data[frameKey] ??= {
        frames: kitResult.frames,
        framesInto: { ...kitResult.framesInto },
        action: {
          kind: action.kind,
          count: action.count,
          hold: action.hold,
          text: action.text,
        },
        ...(variant && { variant }),
      }
    }
    // An edited length shifts the action's own cancels by as much (unless a cancel is edited)
    const shift =
      edit?.frames !== undefined ? edit.frames - kitResult.frames : 0
    const result: ActionResult = edit
      ? {
          ...kitResult,
          frames: edit.frames ?? kitResult.frames,
          ...(kitResult.walkFrames !== undefined && {
            walkFrames: Math.max(0, kitResult.walkFrames + shift),
          }),
          framesInto: {
            ...Object.fromEntries(
              Object.entries(kitResult.framesInto ?? {}).map(([k, v]) => [
                k,
                Math.max(0, (v ?? 0) + shift),
              ])
            ),
            ...edit.framesInto,
          },
        }
      : kitResult
    if (action.kind !== 'normal') live.normalCounter = 0
    if (result.failed) {
      if (
        keep === 'all' ||
        keep === 'play' ||
        (keep === 'last2'
          ? r >= repeats - keepLast
          : r === Math.min(1, repeats - 1))
      ) {
        failedAt.push({ warning: warnings.length, rotation: r })
        warnings.push(result.failed)
      }
      return
    }
    if (action.group !== undefined) groupsPlayed.set(action.group, true)
    // Moonsign: Ascendant Gleam. With two or more Moonsign members, a member who is not one
    // gives the party Lunar reaction DMG (from its own stats) for 20 s after its Skill or Burst;
    // one at a time, the latest one's (kqmsim: the newest replaces it)
    if (
      moonsign >= 2 &&
      !kits[characterKey]?.moonsign &&
      (action.kind === 'skill' || action.kind === 'burst')
    ) {
      for (const w of windows)
        if (
          w.path[1] === 'moonsignAfterSkillBurst' &&
          w.owner !== characterKey &&
          w.start <= live.now &&
          live.now < w.end
        )
          w.end = live.now
      addWindow({
        owner: characterKey,
        path: [characterKey, 'moonsignAfterSkillBurst'],
        value: 'on',
        start: live.now,
        end: live.now + 20 * FPS,
      })
    }
    live.lastNormalActor = action.kind === 'normal' ? characterKey : undefined
    if (result.cooldown) {
      const { key, frames, delay = 0, use } = result.cooldown
      const at = live.now + delay
      // (the Skill's cooldown: 'skill', or 'skill<n>' for a kit whose Burst resets it, Kazuha's and
      // Arlecchino's; not Cyno's 'skillB' or Xilonen's 'skillRecast', which kits set themselves)
      const skill = /^skill\d*$/.test(key)
      if (skill && use !== false)
        skillUses.push({ characterKey, t: at, hold: !!action.hold })
      const spend = () =>
        cooldowns.spend(
          `${characterKey}.${key}`,
          at,
          cooldownFrames(key, frames, characterKey, at)
        )
      if (delay && skill) {
        const pending = { cancelled: false }
        pendingSkillSpends.set(characterKey, pending)
        push(at, () => {
          if (pendingSkillSpends.get(characterKey) === pending)
            pendingSkillSpends.delete(characterKey)
          if (!pending.cancelled) spend()
        })
      } else if (delay) push(at, spend)
      else spend()
    }
    const next =
      list[i + 1] ??
      (alternative
        ? alternative.next
        : opener
          ? flat[0]
          : loopNext || undefined)
    const nextKind =
      next && next.characterKey !== characterKey ? 'swap' : next?.action?.kind
    gearFx.onAction(
      ctxAt(live.now, characterKey),
      characterKey,
      action,
      result.normalStarts
    )
    let frames = kitFramesInto(result, nextKind)
    let stateFrames = frames
    // gcsim queues the next item once the action reaches its earliest cancel (CanQueueAfter):
    // a written wait starts there, and the action after it is held until this one allows it
    if (
      nextKind === 'wait' &&
      (next?.action?.walk || result.walkFrames !== undefined)
    ) {
      // (a wait that is a walk: it starts at the action's walk cancel and ends it there, as an
      // action of its own)
      frames = result.walkFrames ?? result.frames
      stateFrames = frames
    } else if (nextKind === 'wait' && !result.duration) {
      frames = Math.min(
        result.frames,
        ...Object.values(result.framesInto ?? {}).filter(
          (n): n is number => n !== undefined
        )
      )
      animationLock = { start: live.now, result, actor: characterKey }
      // its state (e.g. a normal attack's) lasts through the wait to the animation's end (gcsim
      // ends it once the time passed exceeds AnimationLength: one frame after)
      stateFrames = Math.max(frames, result.frames) + 1
    }
    // Notify action watchers before a growing channel runs any events, so Raincutter/Oz
    // stop observing the previous normal-attack state immediately.
    for (const m of members)
      kits[m]?.onPartyAction?.(
        ctxAt(live.now, m),
        states.get(m),
        characterKey,
        action,
        frames,
        result.normalStarts,
        stateFrames
      )
    if (result.duration) {
      for (;;) {
        runUntil(live.now + frames, true)
        const updated = result.duration(nextKind)
        if (updated <= frames) break
        frames = updated
      }
    }
    // the next action is optional and has an alternative ("N2 D?/CA"): gcsim decides it when this
    // one can be cancelled, then cancels into what is played (the Charged Attack's frames)
    const alt = next?.action?.otherwise?.[0]
    if (
      next?.action?.optional &&
      alt &&
      nextKind === next.action.kind &&
      !result.duration
    ) {
      // (no event past where the fallback would start: it may start earlier)
      runUntil(
        live.now + Math.min(frames, kitFramesInto(result, alt.kind)),
        true
      )
      // ("E E!/N2": a Skill its Sacrificial weapon is taken to reset is played, after this one's
      // own cancel into it)
      const resets =
        !!next.action.assumeReset &&
        next.action.kind === 'skill' &&
        gearFx.canAssumeSacrificialReset(
          ctxAt(live.now + frames, characterKey),
          characterKey
        )
      if (
        !resets &&
        actionReadyAt(characterKey, next.action, live.now + frames) >
          live.now + frames
      ) {
        frames = kitFramesInto(result, alt.kind)
        decidedNotReady = next.action
      }
    }
    const defaultFrames = frames
    const edited = own ? frameOverrides[i] : undefined
    if (edited !== undefined && Number.isFinite(edited))
      frames = Math.max(1, Math.round(edited))
    actions.push({
      characterKey,
      text: playedText(action),
      start: live.now,
      frames,
      index: own ? i : undefined,
      ...(opener && !alternative && { openerIndex: i }),
      defaultFrames,
      frameKey,
      ...(variant && { variant }),
      ...(action.optional && { optional: true }),
      ...(alternative && action.kind === 'burst' && { fallback: true }),
      ...(isSkillAgain(action) && { energySkill: true }),
    })
    recordOptionalSkill(true)
    live.currentAction = { actor: characterKey, start: live.now }
    live.now += frames
    if (result.forcedSwap && result.forcedSwap !== live.onField) {
      swaps.push({
        from: live.onField,
        to: result.forcedSwap,
        start: live.now,
        frames: swapFrames,
        cooldown: 0,
        forced: true,
      })
      live.now += swapFrames
      runUntil(live.now, true)
      kits[live.onField]?.onSwapOut?.(
        ctxAt(live.now, live.onField),
        states.get(live.onField)
      )
      gearFx.onSwap(
        live.now,
        live.onField,
        result.forcedSwap,
        ctxAt(live.now, live.onField)
      )
      const from = live.onField
      live.onField = result.forcedSwap
      refreshGeoResonance(live.now)
      for (const member of members)
        kits[member]?.onPartySwap?.(
          ctxAt(live.now, member),
          states.get(member),
          from,
          live.onField
        )
      live.normalCounter = 0
      swapReadyAt = live.now + FPS
      const entry = kits[live.onField]?.onSwapIn?.(
        ctxAt(live.now, live.onField),
        states.get(live.onField)
      )
      if (entry) {
        live.now += kitFramesInto(
          entry,
          next?.characterKey === live.onField ? next.action.kind : 'swap'
        )
        runUntil(live.now, true)
      }
    }
  }
  const recordOmittedBursts = (omitted = rotation.omittedOptionalBursts) => {
    for (const ck of Object.keys(omitted ?? {}) as CharacterKey[])
      for (let k = 0; k < (omitted?.[ck] ?? 0); k++)
        skippedOptionalBursts.push({ characterKey: ck, t: live.now })
  }

  return {
    actionData,
    actions,
    bounds,
    flat,
    nightsoulSpans,
    openerFlat,
    optionalSkills,
    play,
    recordOmittedBursts,
    skillUses,
    skippedOptionalBursts,
    stalled,
    swaps,
    waits,
  }
}

export type SimPlay = ReturnType<typeof createSimPlay>
