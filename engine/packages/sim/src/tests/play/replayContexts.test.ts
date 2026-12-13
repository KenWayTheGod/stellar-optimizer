import { expect, it } from 'vitest'
import { createSimCore } from '../../simCore'
import { createSimSnapshots } from '../../simSnapshots'
import { createSimTimeline } from '../../simTimeline'
import type { SimulationRequest } from '../../simulate'
import type { RotationCalculation, SimBuffWindow } from '../../types'

function timelineForReplay() {
  return createSimTimeline({
    members: ['Skirk', 'Furina'],
    elements: { Skirk: 'cryo', Furina: 'hydro' },
    rotation: { steps: [], warnings: [] },
    kits: {},
    constellations: {},
    reactions: undefined,
    freezeImmune: false,
    innateAura: undefined,
    auraTrace: undefined,
    auraTimeline: false,
  })
}

function replayCore(
  gear: SimulationRequest['gear'] = {},
  compactContexts = true,
  kits: SimulationRequest['kits'] = {}
) {
  const timeline = timelineForReplay()
  const snapshots = createSimSnapshots(timeline, { calculate: undefined })
  const core = createSimCore(timeline, snapshots, {
    members: ['Skirk', 'Furina'],
    elements: { Skirk: 'cryo', Furina: 'hydro' },
    kits,
    gear,
    constellations: {},
    calculate: undefined,
    normalStrings: undefined,
    random: () => 0,
    sacrificialRandom: () => 0,
    sacrificial: false,
    target: { radius: 2, distance: 2.4 },
    swapFrames: 12,
    reuseContexts: true,
    compactContexts,
  })
  return { timeline, ctxAt: core.ctxAt }
}

it('keeps candidate windows, equipped procs and same-frame stacks local to each play', () => {
  const play = (equipped: boolean, replay: boolean) => {
    const { timeline, ctxAt } = replayCore(
      {
        Skirk: {
          weapon: equipped ? 'SwordOfDescension' : undefined,
          sets: { BlizzardStrayer: 2 },
          candidates: {
            weapons: [
              'SwordOfDescension',
              'IronSting',
              'SplendorOfTranquilWaters',
            ],
            sets: [
              'BlizzardStrayer',
              'MarechausseeHunter',
              'PaleFlame',
              'DeepwoodMemories',
              'Instructor',
            ],
          },
        },
      },
      replay
    )
    const ctx = ctxAt(5, 'Skirk')
    expect(ctx.sets('Skirk')['BlizzardStrayer']).toBe(2)
    expect(ctx.sets('Skirk')['Instructor']).toBe(4)
    for (let i = 0; i < 2; i++) {
      ctx.hit(0, {
        path: ['_marker', 'hpChange'],
        tag: 'other',
        element: 'physical',
        label: 'HP',
      })
      ctx.hit(0, {
        path: ['normal', '0'],
        tag: 'normal',
        element: 'cryo',
        label: 'N1',
      })
    }
    ctx.hit(0, {
      path: ['skill', '0'],
      tag: 'skill',
      element: 'cryo',
      label: 'E',
    })
    ctx.hit(0, {
      path: ['reaction', 'hyperbloom'],
      tag: 'other',
      element: 'dendro',
      label: 'reaction',
    })
    timeline.runUntil(10)
    return {
      hits: timeline.hits,
      windows: timeline.windows.filter((w) => w.start > 0),
    }
  }
  for (const equipped of [true, false]) {
    const reference = play(equipped, false)
    expect(play(equipped, true)).toEqual(reference)
    expect(play(equipped, true)).toEqual(reference)
    expect(
      reference.hits.filter((h) => h.path[0] === 'weapon:SwordOfDescension')
    ).toHaveLength(equipped ? 1 : 0)
    expect(reference.windows.map((w) => w.path[0])).toEqual(
      expect.arrayContaining([
        'IronSting',
        'SplendorOfTranquilWaters',
        'MarechausseeHunter',
        'PaleFlame',
        'DeepwoodMemories',
        'Instructor',
      ])
    )
  }
})

it('selects damage observers after earlier listeners change state on the same frame', () => {
  const trace: string[] = []
  let eligible = false
  const { timeline, ctxAt } = replayCore({}, true, {
    Skirk: {
      characterKey: 'Skirk',
      element: 'cryo',
      source: 'test',
      act: () => ({ frames: 1 }),
      onBeforeHit() {
        eligible = !eligible
      },
      onHit() {
        trace.push(this.characterKey)
      },
    },
    Furina: {
      characterKey: 'Furina',
      element: 'hydro',
      source: 'test',
      act: () => ({ frames: 1 }),
      observesDamage() {
        return eligible
      },
      onHit() {
        trace.push(this.characterKey)
      },
      onDamage() {
        trace.push('damage')
      },
    },
  })
  for (let i = 0; i < 2; i++)
    ctxAt(5, 'Skirk').hit(0, {
      path: ['normal', '0'],
      tag: 'normal',
      element: 'cryo',
      label: 'N1',
    })
  timeline.runUntil(6)
  expect(trace).toEqual(['Skirk', 'Furina', 'damage', 'Skirk', 'Furina'])
})

it('keeps captured values stable while retained methods read live windows', () => {
  const { timeline, ctxAt } = replayCore()
  const first = ctxAt(5, 'Skirk')
  const { snapshot } = first
  const saved = snapshot()
  first.state('Furina', ['Furina', 'burstFanfare'], '100')
  expect(ctxAt(5, 'Skirk')).toBe(first)
  expect(Object.isFrozen(first)).toBe(true)
  const fanfare = (s: ReturnType<typeof snapshot>) =>
    s.states?.find((state) => state.path[1] === 'burstFanfare')
  expect(fanfare(snapshot())?.value).toBe('100')
  expect(fanfare(saved)).toBeUndefined()
  first.modifyAttackSpeed('test', 0.2, 10)
  const faster = ctxAt(5, 'Skirk')
  expect(faster.attackSpeed).toBe(0.2)
  expect(ctxAt(5, 'Furina').attackSpeed).toBe(0)
  faster.construct(5)
  expect(ctxAt(5, 'Skirk').constructs).toBe(1)
  timeline.live.onField = 'Furina'
  expect(ctxAt(5, 'Skirk').onField).toBe('Furina')
  expect(ctxAt(10, 'Skirk').constructs).toBe(0)
  expect(first).toMatchObject({ now: 5, onField: 'Skirk', attackSpeed: 0 })
  expect(faster.constructs).toBe(0)
  expect(snapshot().t).toBe(5)
})

it('binds lazy methods to their original dispatch and keeps getters live', () => {
  const { timeline, ctxAt } = replayCore()
  let dew = 3
  timeline.reactions.dewAt = (t) => t + dew
  const first = ctxAt(5, 'Skirk')
  expect(Object.hasOwn(first, 'hit')).toBe(false)
  expect(first.dew).toBe(8)
  const { at, hit } = first
  ctxAt(6, 'Skirk')
  timeline.live.onField = 'Furina'
  dew = 4
  expect(first.dew).toBe(9)
  expect(first.hit).toBe(hit)
  const frames: number[] = []
  at(2, (next) => {
    frames.push(next.now)
    expect(next.onField).toBe('Furina')
    expect(next).toBe(ctxAt(7, 'Skirk'))
    hit(3, {
      path: ['normal', '0'],
      element: 'cryo',
      tag: 'normal',
      label: 'retained',
    })
  })
  timeline.runUntil(8, true)
  expect(frames).toEqual([7])
  expect(timeline.hits[0]).toMatchObject({
    characterKey: 'Skirk',
    onField: 'Furina',
    t: 8,
  })
})

it('provides spreadable action contexts even after a same-frame listener', () => {
  const { ctxAt } = replayCore()
  const listener = ctxAt(5, 'Skirk')
  const action = ctxAt(5, 'Skirk', true)
  expect(Object.isFrozen(action)).toBe(true)
  expect(ctxAt(5, 'Skirk')).toBe(action)
  const copy = { ...action }
  copy.modifyAttackSpeed('test', 0.3, 5)
  expect(copy.snapshot().t).toBe(5)
  expect(ctxAt(5, 'Skirk').attackSpeed).toBe(0.3)
  expect(listener.attackSpeed).toBe(0)
})

it('projects live sheets across hitlag, early ends and late hit states', () => {
  const timeline = timelineForReplay()
  const calculate: RotationCalculation = () => undefined
  const sheets = new Set(['Furina'])
  calculate.fromSnapshot = (member, _, active, t, read) => {
    const projected = read(t, member, sheets)
    expect(active).toBe('Skirk')
    expect(projected).toEqual(
      read(t, member).filter((s) => sheets.has(s.path[0]))
    )
    return Number(projected[0].value)
  }
  const { calculateAt, snapshotAt } = createSimSnapshots(timeline, {
    calculate,
  })
  const buff: SimBuffWindow = {
    owner: 'Furina',
    path: ['Furina', 'stacks'],
    value: '1',
    recipient: 'Skirk',
    hitlag: 'recipient',
    start: 0,
    end: 10,
  }
  timeline.addWindow({ ...buff, path: ['Other', 'buff'] })
  timeline.addWindow(buff)
  const stacks = () => calculateAt(10, 'Skirk', ['total', 'hp'])
  expect(stacks()).toBe(0)
  timeline.hits.push({
    t: 8,
    characterKey: 'Skirk',
    path: ['_marker', 'hitlag'],
    tag: 'other',
    element: 'physical',
    label: 'hitlag',
    animationPause: 3,
  })
  expect(stacks()).toBe(1)
  timeline.addWindow({ ...buff, end: 20 })
  expect(stacks()).toBe(2)
  expect(calculateAt(10, 'Furina', ['total', 'hp'])).toBe(0)
  buff.end = 8
  timeline.hits[0].states = [
    { owner: 'team', path: ['Furina', 'late'], value: 'on' },
  ]
  expect(stacks()).toBe(1)
  expect(snapshotAt(10, 'Skirk').states.at(-1)).toEqual({
    owner: 'team',
    path: ['Furina', 'late'],
    value: '',
  })
})
