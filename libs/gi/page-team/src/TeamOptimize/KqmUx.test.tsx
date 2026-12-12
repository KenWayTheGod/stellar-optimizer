// @vitest-environment jsdom

import type {
  KqmBuild,
  KqmResult,
} from '@genshin-optimizer/engine/optimizers/kqm'
import type { TeamOptMember } from '@genshin-optimizer/engine/team'
import type { TeamOpt } from '@genshin-optimizer/gi/db'
import {
  createTheme,
  ThemeProvider,
  ToggleButtonGroup,
  Tooltip,
} from '@mui/material'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { KqmCompare } from './KqmComparison'
import { KqmMemberLock } from './KqmMemberLock'
import { KqmResults, KqmSettings } from './KqmMode'
import { useKqmRun } from './useKqmRun'

const mocks = vi.hoisted(() => {
  // the saved last runs (`database.teamKqmResults`), as the browser's storage keeps them
  const saved: {
    runs: Record<string, any>
    summaries: Record<string, any>
  } = { runs: {}, summaries: {} }
  return {
    compare: vi.fn(),
    optimize: vi.fn(),
    saved,
    database: {
      weapons: { get: () => ({ key: 'AmenomaKageuchi', refinement: 5 }) },
      chars: { get: () => ({ constellation: 0 }) },
      buildTcs: { get: () => undefined },
      teams: {
        get: () => ({ loadoutData: [] }),
        getRotationField: () => undefined,
        follow: () => () => {},
      },
      teamKqmResults: {
        get: () => saved,
        getRun: (teamId: string) =>
          saved.runs[teamId] && JSON.parse(JSON.stringify(saved.runs[teamId])),
        setRun: (teamId: string, run: unknown) => {
          if (run) saved.runs[teamId] = JSON.parse(JSON.stringify(run))
          else delete saved.runs[teamId]
        },
        getSummary: (teamId: string) => saved.summaries[teamId],
        setSummary: (teamId: string, summary: unknown) => {
          if (summary) saved.summaries[teamId] = summary
          else delete saved.summaries[teamId]
        },
      },
    },
  }
})
vi.mock('@genshin-optimizer/gi/db-ui', () => ({
  useDatabase: () => mocks.database,
  useDBMeta: () => ({ gender: 'F' }),
  // (no team: the setup's enemy shows nothing)
  useTeam: () => undefined,
}))
vi.mock('@genshin-optimizer/gi/db', () => ({
  defaultTeamOptKqm: { refinement4: 5, refinement5: 1 },
}))
vi.mock('@genshin-optimizer/gi/theme', () => ({
  giCtaSx: {},
  isHolidaySeason: () => false,
  // (the shared building blocks in ./ui read the surface tokens)
  giTokens: {
    hairline: 'rgba(236, 229, 216, 0.08)',
    hairlineStrong: 'rgba(236, 229, 216, 0.16)',
    panel: '#19191c',
    panelDark: '#141416',
    panelRaised: '#212124',
    panelHover: '#2a2a2e',
    parchment: '#ece5d8',
    gold: '#d3bc8e',
    signal: '#34d399',
  },
}))
vi.mock('@genshin-optimizer/gi/assets', () => ({
  artifactAsset: () => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  artifactDefIcon: () => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  characterAsset: () => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  weaponAsset: () => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  imgAssets: { weaponTypes: {} },
}))
vi.mock('@genshin-optimizer/gi/util', () => ({ getMainStatValue: () => 0.466 }))
vi.mock('@genshin-optimizer/gi/i18n', () => ({
  preloadNamespaces: () => {},
  Translate: () => null,
}))
vi.mock('@genshin-optimizer/common/ui', () => ({
  ModalWrapper: ({
    open,
    children,
    'aria-label': label,
  }: {
    open: boolean
    children: React.ReactNode
    'aria-label'?: string
  }) =>
    open ? (
      <div role="dialog" aria-label={label}>
        {children}
      </div>
    ) : null,
  CardThemed: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  InfoTooltipInline: () => <span role="img" aria-label="Info" />,
  SolidToggleButtonGroup: (props: object) => <ToggleButtonGroup {...props} />,
  BootstrapTooltip: (props: object) => <Tooltip {...props} />,
  SuspenseTooltip: Tooltip,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      let text =
        typeof options === 'string'
          ? options
          : String(options?.['defaultValue'] ?? key.split('.').at(-1))
      if (typeof options === 'object')
        for (const [k, v] of Object.entries(options))
          text = text.replaceAll(`{{${k}}}`, String(v))
      return text
    },
  }),
}))
vi.mock('@genshin-optimizer/gi/ui', () => ({
  TILE: '#1c1c20',
  BENTO_EASE: 'ease',
  bentoTileSx: {},
  bentoTileInSx: {},
  bentoActionTileSx: () => ({}),
  MemberArt: () => null,
  CharacterName: ({ characterKey }: { characterKey: string }) => (
    <>{characterKey}</>
  ),
  WeaponName: ({ weaponKey }: { weaponKey: string }) => <>{weaponKey}</>,
  ArtifactSetName: ({ setKey }: { setKey: string }) => <>{setKey}</>,
  ArtifactSetTooltip: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  statName: (key: string) => key,
  quickTooltipProps: {},
  weaponSheetNs: (key: string) => `weapon_${key}_gen`,
  runEnemyOf: () => undefined,
  KQM_FIXED_ROLLS: 2,
  KQM_SUBSTAT_ROLLS: { critRate_: 0.0331, critDMG_: 0.0662, atk_: 0.0496 },
}))
vi.mock('@genshin-optimizer/engine/energy', () => ({
  isFavonius: (key?: string) => !!key?.startsWith('Favonius'),
  syncEnergyCalculator: (
    keys: string[],
    saved: object | undefined,
    rotationTime: number
  ) =>
    saved ?? {
      rotationTime,
      members: Object.fromEntries(keys.map((key) => [key, { fieldTime: 25 }])),
    },
  withRotationEnergy: (settings: object) => settings,
  // (Automatic ER: the rotation's alone, nothing of the saved members kept)
  automaticEnergyCalculator: (
    keys: string[],
    _saved: object | undefined,
    rotationTime: number
  ) => ({
    rotationTime,
    members: Object.fromEntries(keys.map((key) => [key, { fieldTime: 25 }])),
  }),
}))
vi.mock('@genshin-optimizer/engine/fight', () => ({
  startsWithoutEnergy: () => false,
}))
vi.mock('@genshin-optimizer/engine/optimizers/kqm', () => ({
  kqmTeamOverrides: () => ({}),
  kqmConstellation: (key: string) => (key === 'Bennett' ? 6 : 0),
  KQM_TALENT_DEFAULT: 10,
  kqmThreadPlan: () => ({
    mode: 'auto',
    builders: 4,
    searches: 3,
    capacity: 8,
  }),
  kqmBuildWorkers: {},
  setKqmThreads: () => undefined,
  kqmTalentLevel: (kqm?: { talents?: 9 | 10 }) => kqm?.talents ?? 10,
  kqmMemberConstellation: (
    key: string,
    kqm?: { constellations?: Record<string, number> }
  ) => kqm?.constellations?.[key] ?? (key === 'Bennett' ? 6 : 0),
  kqmHasEnergyRequirement: (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 100,
  KQM_ER_DEFAULT: 100,
  kqmEnergyRequirement: (
    kqm: { energyRecharge?: Record<string, number> } | undefined,
    key: string
  ) => {
    const value = kqm?.energyRecharge?.[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 100
      ? value
      : 100
  },
  kqmWeapons: (_key: string, _kqm: unknown, options?: { all?: boolean }) =>
    options?.all
      ? [
          { key: 'AmenomaKageuchi', refinement: 5 },
          { key: 'MistsplitterReforged', refinement: 1 },
          { key: 'ExaiphanesBlade', refinement: 1 },
        ]
      : [{ key: 'AmenomaKageuchi', refinement: 5 }],
  KQM_ONE_COPY: ['ExaiphanesBlade'],
  kqmSets: () => ['BlizzardStrayer', 'GladiatorsFinale', 'EmblemOfSeveredFate'],
  kqmMemberStandard: (
    key: string,
    kqm?: { standard?: string; memberStandards?: Record<string, string> }
  ) => kqm?.memberStandards?.[key] ?? kqm?.standard ?? 'kqms',
  kqmChosenRolls: (build: { rolls: object }) => build.rolls,
  // (a KQMS build's: 2 fixed of every substat and the ones placed)
  kqmBuildRollTotals: (build: { rolls: Record<string, number> }) =>
    Object.fromEntries(
      [
        'hp',
        'hp_',
        'atk',
        'atk_',
        'def',
        'def_',
        'eleMas',
        'enerRech_',
        'critRate_',
        'critDMG_',
      ].map((k) => [k, 2 + (build.rolls[k] ?? 0)])
    ),
  kqmRollCounts: () => undefined,
  kqmResultStandardChanged: () => false,
  kqmLockedWeapons: (
    key: string,
    kqm?: {
      lockedWeapons?: Record<string, { key: string; refinement?: number }[]>
      refinements?: Record<string, number>
    }
  ) => {
    const locked = kqm?.lockedWeapons?.[key]
    return locked?.length
      ? locked.map((w) => ({
          key: w.key,
          refinement: w.refinement ?? kqm?.refinements?.[w.key] ?? 5,
        }))
      : undefined
  },
  kqmLockedSets: (
    key: string,
    kqm?: { lockedSets?: Record<string, string[]> }
  ) => (kqm?.lockedSets?.[key]?.length ? kqm.lockedSets[key] : undefined),
  kqmExcludedWeapons: () => new Set<string>(),
  kqmDefaultExcludedWeapons: () => [],
  kqmSetsId: (sets: object) =>
    Object.entries(sets)
      .map(([key, n]) => `${key}:${n}`)
      .sort()
      .join('+'),
  kqmWeaponData: (weapon: object) => weapon,
  kqmBuildRarity: () => ({ four: 0, subScale: 1, rolls: 20 }),
  kqmArtifactStats: () => [
    {
      key: 'critRate_',
      main: 0.311,
      fixed: 0.0662,
      distributed: 0.1,
      rolls: 3,
      total: 0.4772,
    },
    {
      key: 'critDMG_',
      main: 0,
      fixed: 0.1324,
      distributed: 0.6,
      rolls: 9,
      total: 0.7324,
    },
  ],
  kqmTopTeams: (result: {
    builds: Record<string, { weapon: object; sets: object }>
    after: { total: number }
    rankings: Record<
      string,
      { weapons: { weapon: object; sets: object; total: number }[] }
    >
  }) => [
    { builds: result.builds, total: result.after.total },
    ...Object.entries(result.rankings).flatMap(([ck, r]) =>
      r.weapons.slice(1).map((o) => ({
        changed: ck,
        builds: { ...result.builds, [ck]: { weapon: o.weapon, sets: o.sets } },
        total: o.total,
      }))
    ),
  ],
  compareTeamKqm: mocks.compare,
  optimizeTeamKqm: mocks.optimize,
}))
vi.mock('@genshin-optimizer/engine/optimizers/rotation', () => ({
  allRotationEdits: { order: true, visits: true, attacks: true, actions: true },
  erCostOf: () => () => 0,
  kqmErPrices: async () => ({}),
}))
vi.mock('@genshin-optimizer/engine/optimizers/team', () => ({
  TeamOptCancelled: class extends Error {},
}))
vi.mock('@genshin-optimizer/engine/team', () => ({
  getTeamDataWith: () => undefined,
  teamOptMembers: () => [{ characterKey: 'KamisatoAyaka' }],
  parseTiming: () => ({ edits: {} }),
  parseFrameData: () => ({}),
}))
// (the timeline names its tracks from the sheets: not needed here)
vi.mock('./buffs', () => ({
  describe: () => ({ name: '', teamBuff: false }),
  useTeamBuffs: () => [],
  useTeamOptBuffs: () => [],
  useKqmTeamBuffs: () => [],
  buffsForAttacker: () => [],
  buffEffects: () => [],
  useAttackTeamData: () => undefined,
  teamBuffsOf: () => [],
}))
// (the writer's timeline figures bring the attack editor's whole module graph)
vi.mock('./TimelineFigures', () => ({
  useTimelineFigures: () => ({}),
  useMomentFigures: () => ({}),
}))
vi.mock('./KqmChoosers', () => ({
  kqmChooserCounts: () => ({ weapons: { allowed: 3 }, sets: { allowed: 3 } }),
  KqmWeaponChooser: () => <div>Weapon options</div>,
  KqmPool: ({
    onWeapons,
    onSets,
  }: {
    onWeapons: () => void
    onSets: () => void
  }) => (
    <>
      <button type="button" onClick={onWeapons}>
        Choose weapons
      </button>
      <button type="button" onClick={onSets}>
        Choose sets
      </button>
    </>
  ),
  KqmSetChooser: () => <div>Set options</div>,
}))
vi.mock('./CountedPassives', () => ({
  PassiveTag: () => null,
  useCountedPassives: () => () => [],
}))
vi.mock('./KqmEnergyCalculator', () => ({
  KqmEnergyCalculator: () => <div>Team ER calculator</div>,
}))
vi.mock('./energyEstimate', () => ({
  kqmEnergyEstimate: () => ({
    targets: {
      KamisatoAyaka: 135,
      Shenhe: 140,
      KaedeharaKazuha: 150,
      Bennett: 160,
    },
    errors: [],
  }),
}))
vi.mock('./MemberAvatar', () => ({
  MemberAvatar: ({ characterKey }: { characterKey: string }) => (
    <span>{characterKey} portrait</span>
  ),
}))
vi.mock('./TeamOptResults', () => ({
  WeaponThumb: () => <span />,
  WeaponDetails: () => <span />,
  elementColor: () => '#888',
  ViewStatsButton: ({ onClick }: { onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      View stats
    </button>
  ),
}))
vi.mock('./MemberStatsDialog', () => ({
  MemberStatsDialog: ({ characterKey }: { characterKey?: string }) =>
    characterKey ? <div role="dialog">{`Stats of ${characterKey}`}</div> : null,
}))

const keys = ['KamisatoAyaka', 'Shenhe', 'KaedeharaKazuha', 'Bennett'] as const
const members = keys.map((characterKey) => ({
  characterKey,
  weaponId: characterKey,
})) as TeamOptMember[]
const initial = () =>
  ({
    attacks: {},
    keep: [],
    weaponEnergy: {},
    rotationTime: 20,
    kqm: { refinement4: 5, refinement5: 1 },
  }) as TeamOpt
const build: KqmBuild = {
  weapon: { key: 'AmenomaKageuchi', refinement: 5 },
  sets: { BlizzardStrayer: 4 },
  mains: { sands: 'atk_', goblet: 'cryo_dmg_', circlet: 'critRate_' },
  rolls: { critRate_: 3, critDMG_: 10, enerRech_: 7 },
}
function sampleResult(): KqmResult {
  const option = { ...build, total: 1000, unmet: false }
  return {
    builds: { KamisatoAyaka: build },
    optimized: ['KamisatoAyaka'],
    after: { total: 1000, members: { KamisatoAyaka: 1000 }, unmet: {} },
    rankings: {
      KamisatoAyaka: {
        weapons: [
          option,
          {
            ...option,
            weapon: { key: 'TheBlackSword', refinement: 1 },
            total: 900,
            behind: {
              status: 'matched',
              count: 1.5,
              target: 1000,
              total: 1000,
              rolls: { critDMG_: 1.5 },
            },
          },
        ],
        sets: [
          option,
          { ...option, sets: { GladiatorsFinale: 4 }, total: 800 },
        ],
      },
    },
    constellations: { KamisatoAyaka: 0 },
    energyRecharge: {
      KamisatoAyaka: { value: 138.6, target: 135, minimum: 135 },
    },
    assumed: {},
    rounds: 1,
  } as KqmResult
}
const theme = createTheme({ palette: { mode: 'dark' } })
const wrap = ({ children }: { children: React.ReactNode }) => (
  <ThemeProvider theme={theme}>{children}</ThemeProvider>
)
function Setup({
  active = true,
  start = vi.fn(),
  begin = initial,
  runEr,
  runBuilds,
}: {
  active?: boolean
  start?: (settings: TeamOpt) => void
  begin?: () => TeamOpt
  runEr?: KqmResult['energyRecharge']
  runBuilds?: KqmResult['builds']
}) {
  const [settings, setSettings] = useState(begin)
  return (
    <KqmSettings
      active={active}
      runEr={runEr}
      runBuilds={runBuilds}
      canRun
      onStart={start}
      teamId="ui"
      members={members}
      teamData={undefined}
      teamOpt={settings}
      setTeamOpt={(update) =>
        setSettings((previous) => {
          const next = structuredClone(previous)
          return update(next) ?? next
        })
      }
    />
  )
}
/** The members' lock pickers, one per member, on their own */
function Locks({
  onChange,
  start = initial,
}: {
  onChange?: (settings: TeamOpt) => void
  start?: () => TeamOpt
}) {
  const [settings, setSettings] = useState(start)
  return (
    <>
      {members.map(({ characterKey }) => (
        <KqmMemberLock
          key={characterKey}
          characterKey={characterKey}
          members={members}
          kqm={settings.kqm!}
          setTeamOpt={(update) =>
            setSettings((previous) => {
              const next = structuredClone(previous)
              const updated = update(next) ?? next
              onChange?.(updated)
              return updated
            })
          }
        />
      ))}
    </>
  )
}
beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  window.requestAnimationFrame = (cb) => window.setTimeout(cb, 0)
})
afterEach(() => {
  cleanup()
  mocks.compare.mockReset()
  mocks.optimize.mockReset()
})

describe('KQM first-time setup', () => {
  it('starts every ER target at 100%, blocks one typed below it, and runs with the targets typed', () => {
    const start = vi.fn()
    render(<Setup start={start} />, { wrapper: wrap })
    const generate = screen.getByRole('button', {
      name: 'Generate builds',
    }) as HTMLButtonElement
    const input = (key: string) =>
      screen.getByLabelText(`${key} minimum ER (%)`) as HTMLInputElement
    for (const key of keys) expect(input(key).value).toBe('100')
    expect(generate.disabled).toBe(false)
    expect(screen.queryByRole('tab')).toBeNull()
    fireEvent.change(input(keys[0]), { target: { value: '90' } })
    expect(generate.disabled).toBe(true)
    for (const key of keys)
      fireEvent.change(input(key), { target: { value: '140' } })
    expect(generate.disabled).toBe(false)
    fireEvent.click(generate)
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        kqm: expect.objectContaining({
          energyRecharge: Object.fromEntries(keys.map((key) => [key, 140])),
        }),
      })
    )
  })
  it('sets every member’s artifacts from the header, one in its row (Mixed), and types them in with Custom', async () => {
    const start = vi.fn()
    render(<Setup start={start} runBuilds={{ KamisatoAyaka: build }} />, {
      wrapper: wrap,
    })
    const all = () =>
      screen.getByRole('combobox', { name: 'Every member’s artifacts' })
    const row = (key: string) =>
      screen.queryByRole('combobox', { name: `${key} artifacts` })
    const box = (key: string) =>
      screen.queryByLabelText(`${key} substat rolls`) as HTMLInputElement | null
    const choose = async (combo: HTMLElement, option: RegExp) => {
      fireEvent.mouseDown(combo)
      fireEvent.click(await screen.findByRole('option', { name: option }))
    }
    const generated = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Generate builds' }))
      return start.mock.lastCall![0].kqm
    }
    expect(all().textContent).toBe('KQM Standard')
    for (const key of keys) expect(row(key)!.textContent).toBe('KQMS')
    // (each standard says what its artifacts are; no free number of rolls)
    fireEvent.mouseDown(all())
    const options = (await screen.findAllByRole('option')).map(
      (o) => o.textContent
    )
    expect(options.filter(Boolean)).toHaveLength(7)
    expect(options.find((o) => /^Casual/.test(o ?? ''))).toMatch(
      /20 useful rolls/
    )
    expect(options.find((o) => /^Custom/.test(o ?? ''))).toMatch(
      /rolls of every substat/
    )
    expect(options.find((o) => /^Perfect/.test(o ?? ''))).toMatch(
      /highest value/
    )
    fireEvent.keyDown(screen.getAllByRole('listbox')[0], { key: 'Escape' })
    await choose(all(), /^Great/)
    for (const key of keys) expect(row(key)!.textContent).toBe('Great')
    await choose(row('KamisatoAyaka')!, /^Top/)
    expect(row('KamisatoAyaka')!.textContent).toBe('Top')
    expect(row('Shenhe')!.textContent).toBe('Great')
    expect(all().textContent).toBe('Mixed')
    expect(generated()).toMatchObject({
      standard: 'great',
      memberStandards: { KamisatoAyaka: 'top' },
    })
    // (all the same again: one standard for the team)
    await choose(row('KamisatoAyaka')!, /^Great/)
    expect(all().textContent).toBe('Great')
    expect(generated().memberStandards).toBeUndefined()
    // Custom: a box per member, each starting from its build in the last run (KQMS: its 2 fixed
    // rolls of every substat with the ones placed), none without one
    await choose(all(), /^Custom/)
    for (const key of keys) expect(row(key)).toBeNull()
    expect(box('KamisatoAyaka')!.value).toBe('40 rolls')
    expect(box('Shenhe')!.value).toBe('0 rolls')
    const custom = generated()
    expect(custom.standard).toBeUndefined()
    expect(custom.memberStandards).toEqual({
      KamisatoAyaka: {
        subs: {
          hp: 2,
          hp_: 2,
          atk: 2,
          atk_: 2,
          def: 2,
          def_: 2,
          eleMas: 2,
          enerRech_: 9,
          critRate_: 5,
          critDMG_: 12,
        },
      },
      Shenhe: { subs: {} },
      KaedeharaKazuha: { subs: {} },
      Bennett: { subs: {} },
    })
    await choose(all(), /^KQM Standard/)
    for (const key of keys) {
      expect(box(key)).toBeNull()
      expect(row(key)!.textContent).toBe('KQMS')
    }
    const back = generated()
    expect(back.standard).toBeUndefined()
    expect(back.memberStandards).toBeUndefined()
  })
  it('sets a member’s Custom rolls of each substat, checked against what five artifacts hold', async () => {
    const start = vi.fn()
    render(<Setup start={start} runBuilds={{ KamisatoAyaka: build }} />, {
      wrapper: wrap,
    })
    const generated = () => {
      // (an open editor hides the page from the accessibility tree)
      fireEvent.click(
        screen.getByRole('button', { name: 'Generate builds', hidden: true })
      )
      return start.mock.lastCall![0].kqm
    }
    fireEvent.mouseDown(
      screen.getByRole('combobox', { name: 'Every member’s artifacts' })
    )
    fireEvent.click(await screen.findByRole('option', { name: /^Custom/ }))
    fireEvent.click(screen.getByLabelText('Shenhe substat rolls'))
    const editor = await screen.findByRole('dialog', {
      name: 'Custom artifacts for Shenhe',
    })
    const input = (stat: string) =>
      within(editor).getByLabelText(`${stat} rolls`, {
        selector: 'input',
      }) as HTMLInputElement
    const type = (stat: string, value: string) =>
      fireEvent.change(input(stat), { target: { value } })
    const status = () => within(editor).getByRole('status').textContent
    // (none to start from: Shenhe was not in the last run)
    expect(
      within(editor).queryByRole('button', { name: 'From the last run' })
    ).toBeNull()
    type('CR', '10')
    fireEvent.click(within(editor).getByRole('button', { name: 'CD rolls +1' }))
    fireEvent.click(within(editor).getByRole('button', { name: 'CD rolls +1' }))
    expect(status()).toBe('12 of 45 rolls')
    expect(within(editor).getByText('+33.1%')).toBeTruthy()
    expect(generated().memberStandards.Shenhe).toEqual({
      subs: { critRate_: 10, critDMG_: 2 },
    })
    fireEvent.click(within(editor).getByRole('radio', { name: 'Max' }))
    expect(within(editor).getByText('+38.9%')).toBeTruthy()
    expect(generated().memberStandards.Shenhe).toEqual({
      subs: { critRate_: 10, critDMG_: 2 },
      highest: true,
    })
    // (wrong rolls are marked and the last right ones kept: one substat holds 30 at most, the
    // set 45, and its 25 upgrades go on its own lines)
    type('CR', '31')
    expect(input('CR').getAttribute('aria-invalid')).toBe('true')
    expect(status()).toBe('CR: 30 at most on five artifacts')
    type('CR', '30')
    type('CD', '16')
    expect(status()).toBe('46 rolls: five artifacts hold 45')
    type('CD', '15')
    expect(status()).toMatch(/^These rolls do not fit on five artifacts/)
    // (CR 30 with CD 2 held, so it was kept)
    expect(generated().memberStandards.Shenhe).toEqual({
      subs: { critRate_: 30, critDMG_: 2 },
      highest: true,
    })
    type('CD', '5')
    expect(status()).toBe('35 of 45 rolls')
    expect(generated().memberStandards.Shenhe.subs).toEqual({
      critRate_: 30,
      critDMG_: 5,
    })
    fireEvent.click(within(editor).getByRole('button', { name: 'Clear' }))
    expect(generated().memberStandards.Shenhe.subs).toEqual({})
  })
  it('starts Custom from the last run’s build, and keeps one saved as wanted rolls until changed', async () => {
    const start = vi.fn()
    render(
      <Setup
        start={start}
        runBuilds={{ KamisatoAyaka: build }}
        begin={() => ({
          ...initial(),
          kqm: {
            refinement4: 5,
            refinement5: 1,
            memberStandards: { KamisatoAyaka: 35 },
          },
        })}
      />,
      { wrapper: wrap }
    )
    const generated = () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Generate builds', hidden: true })
      )
      return start.mock.lastCall![0].kqm
    }
    // (Custom saved before as 35 wanted rolls: its box shows them until it is changed)
    const field = screen.getByLabelText(
      'KamisatoAyaka substat rolls'
    ) as HTMLInputElement
    expect(field.value).toBe('35')
    fireEvent.click(field)
    const editor = await screen.findByRole('dialog', {
      name: 'Custom artifacts for KamisatoAyaka',
    })
    const input = (stat: string) =>
      within(editor).getByLabelText(`${stat} rolls`, {
        selector: 'input',
      }) as HTMLInputElement
    expect(input('CR').value).toBe('5')
    expect(input('ER').value).toBe('9')
    expect(generated().memberStandards.KamisatoAyaka).toBe(35)
    fireEvent.click(within(editor).getByRole('button', { name: 'Use these' }))
    expect(generated().memberStandards.KamisatoAyaka.subs).toMatchObject({
      critRate_: 5,
      critDMG_: 12,
      enerRech_: 9,
    })
    fireEvent.click(within(editor).getByRole('button', { name: 'Clear' }))
    fireEvent.click(
      within(editor).getByRole('button', { name: 'From the last run' })
    )
    expect(input('CD').value).toBe('12')
    expect(generated().memberStandards.KamisatoAyaka.subs.critDMG_).toBe(12)
  })
  it('locks a member to weapons (Any by default), each at its refinement, and unlocks them with Any', async () => {
    const seen: TeamOpt[] = []
    render(<Locks onChange={(o) => seen.push(o)} />, { wrapper: wrap })
    // (an open picker hides the page from the accessibility tree)
    const field = (key: string) =>
      screen.getByRole('button', {
        name: new RegExp(`^${key} locks: `),
        hidden: true,
      })
    const open = async (key: string) => {
      fireEvent.click(field(key))
      return screen.findByRole('dialog', { name: `Locks for ${key}` })
    }
    for (const key of keys)
      expect(field(key).getAttribute('aria-label')).toBe(`${key} locks: Any`)
    const picker = await open('KamisatoAyaka')
    fireEvent.click(
      within(picker).getByRole('option', { name: /MistsplitterReforged/ })
    )
    // (it stays open: another one, then each one's refinement)
    fireEvent.click(
      within(picker).getByRole('option', { name: /AmenomaKageuchi/ })
    )
    await waitFor(() =>
      expect(field('KamisatoAyaka').getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: MistsplitterReforged R5, AmenomaKageuchi R5'
      )
    )
    fireEvent.click(
      within(
        within(picker).getByRole('radiogroup', {
          name: 'MistsplitterReforged refinement',
        })
      ).getByRole('radio', { name: 'R1' })
    )
    await waitFor(() =>
      expect(field('KamisatoAyaka').getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: MistsplitterReforged R1, AmenomaKageuchi R5'
      )
    )
    fireEvent.click(within(picker).getByRole('button', { name: 'Done' }))
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Locks for KamisatoAyaka' })
      ).toBeNull()
    )
    expect(seen.at(-1)?.kqm?.lockedWeapons).toEqual({
      KamisatoAyaka: [
        { key: 'MistsplitterReforged', refinement: 1 },
        { key: 'AmenomaKageuchi' },
      ],
    })
    fireEvent.click(
      within(await open('KamisatoAyaka')).getByRole('option', { name: /^Any/ })
    )
    await waitFor(() =>
      expect(field('KamisatoAyaka').getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: Any'
      )
    )
    expect(seen.at(-1)?.kqm?.lockedWeapons).toBeUndefined()
  })
  it('a locked one-copy weapon another member is locked to alone says whose it is, and with none left the member is warned', async () => {
    const start = () => {
      const settings = initial()
      settings.kqm!.lockedWeapons = {
        KamisatoAyaka: [{ key: 'ExaiphanesBlade' }, { key: 'AmenomaKageuchi' }],
        KaedeharaKazuha: [{ key: 'ExaiphanesBlade' }],
      }
      return settings
    }
    render(<Locks start={start} />, { wrapper: wrap })
    fireEvent.click(
      screen.getByRole('button', {
        name: /^KamisatoAyaka locks: /,
        hidden: true,
      })
    )
    const picker = await screen.findByRole('dialog', {
      name: 'Locks for KamisatoAyaka',
    })
    const row = within(picker).getByRole('option', { name: /ExaiphanesBlade/ })
    expect(row.textContent).toContain('Locked for KaedeharaKazuha')
    expect((row as HTMLButtonElement).disabled).toBe(false)
    expect(within(picker).queryByRole('alert')).toBeNull()
    fireEvent.click(
      within(picker).getByRole('option', { name: /AmenomaKageuchi/ })
    )
    await waitFor(() =>
      expect(within(picker).getByRole('alert').textContent).toContain(
        'another member’s only weapon'
      )
    )
  })
  it('locks a member to artifact sets in the Artifacts tab, one removed from its chip', async () => {
    const seen: TeamOpt[] = []
    render(<Locks onChange={(o) => seen.push(o)} />, { wrapper: wrap })
    const field = () =>
      screen.getByRole('button', {
        name: /^KamisatoAyaka locks: /,
        hidden: true,
      })
    fireEvent.click(field())
    const picker = await screen.findByRole('dialog', {
      name: 'Locks for KamisatoAyaka',
    })
    fireEvent.click(within(picker).getByRole('tab', { name: /Artifacts/ }))
    fireEvent.click(
      within(picker).getByRole('option', { name: /BlizzardStrayer/ })
    )
    fireEvent.click(
      within(picker).getByRole('option', { name: /GladiatorsFinale/ })
    )
    await waitFor(() =>
      expect(field().getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: BlizzardStrayer, GladiatorsFinale'
      )
    )
    expect(
      within(picker).getByRole('tab', { name: /Artifacts/ }).textContent
    ).toContain('2')
    fireEvent.click(
      within(picker).getByRole('button', { name: 'Unlock BlizzardStrayer' })
    )
    await waitFor(() =>
      expect(seen.at(-1)?.kqm?.lockedSets).toEqual({
        KamisatoAyaka: ['GladiatorsFinale'],
      })
    )
    fireEvent.click(within(picker).getByRole('option', { name: /^Any set/ }))
    await waitFor(() =>
      expect(field().getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: Any'
      )
    )
    expect(seen.at(-1)?.kqm?.lockedSets).toBeUndefined()
  })
  it('locks from the keyboard: a search, the arrow keys and Enter', async () => {
    render(<Locks />, { wrapper: wrap })
    const field = (key: string) =>
      screen.getByRole('button', {
        name: new RegExp(`^${key} locks: `),
        hidden: true,
      })
    fireEvent.click(field('KamisatoAyaka'))
    const dialog = await screen.findByRole('dialog', {
      name: 'Locks for KamisatoAyaka',
    })
    const search = within(dialog).getByRole('textbox', {
      name: 'Search weapons',
    })
    fireEvent.change(search, { target: { value: 'mistsplitter' } })
    await waitFor(() =>
      expect(search.getAttribute('aria-activedescendant')).toBeTruthy()
    )
    const first = search.getAttribute('aria-activedescendant')!
    expect(document.getElementById(first)?.textContent).toContain(
      'MistsplitterReforged'
    )
    fireEvent.keyDown(search, { key: 'Enter' })
    await waitFor(() =>
      expect(field('KamisatoAyaka').getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: MistsplitterReforged R5'
      )
    )
    // (Any first while nothing is searched; Down moves to it)
    fireEvent.change(search, { target: { value: '' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(
      document.getElementById(search.getAttribute('aria-activedescendant')!)
        ?.textContent
    ).toMatch(/^Any/)
    fireEvent.keyDown(search, { key: 'Enter' })
    await waitFor(() =>
      expect(field('KamisatoAyaka').getAttribute('aria-label')).toBe(
        'KamisatoAyaka locks: Any'
      )
    )
  })
  it('keeps a one-copy weapon that is all one member is locked to from the others', async () => {
    render(<Locks />, { wrapper: wrap })
    const field = (key: string) =>
      screen.getByRole('button', {
        name: new RegExp(`^${key} locks: `),
        hidden: true,
      })
    fireEvent.click(field('KamisatoAyaka'))
    fireEvent.click(
      within(
        await screen.findByRole('dialog', { name: 'Locks for KamisatoAyaka' })
      ).getByRole('option', { name: /ExaiphanesBlade/ })
    )
    await waitFor(() =>
      expect(field('KamisatoAyaka').getAttribute('aria-label')).toContain(
        'ExaiphanesBlade'
      )
    )
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
    })
    fireEvent.click(field('KaedeharaKazuha'))
    const blade = within(
      await screen.findByRole('dialog', { name: 'Locks for KaedeharaKazuha' })
    ).getByRole('option', { name: /ExaiphanesBlade/ })
    expect((blade as HTMLButtonElement).disabled).toBe(true)
    expect(blade.textContent).toContain('Locked for KamisatoAyaka')
  })
  it('opens the calculator directly and applies its targets as Manual ER without a save step', async () => {
    render(<Setup />, { wrapper: wrap })
    fireEvent.click(screen.getByRole('button', { name: 'Calculate ER' }))
    expect(
      await screen.findByRole('dialog', { name: 'ER calculator' })
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Apply ER targets' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // (applied from the calculator: Manual ER, its targets to type over)
    expect(
      screen.getByRole('radio', { name: 'Manual' }).getAttribute('aria-checked')
    ).toBe('true')
    await waitFor(() =>
      expect(
        (
          screen.getByLabelText(
            'KamisatoAyaka minimum ER (%)'
          ) as HTMLInputElement
        ).value
      ).toBe('135')
    )
    expect(
      (
        screen.getByRole('button', {
          name: 'Generate builds',
        }) as HTMLButtonElement
      ).disabled
    ).toBe(false)
  })
  it('shows what the generated builds need as Automatic ER, the estimate before a run', async () => {
    const automatic = () => {
      const settings = initial()
      settings.kqm = { ...settings.kqm, energySource: 'calculator' }
      return settings
    }
    const cell = () => screen.getByLabelText('KamisatoAyaka minimum ER (%)')
    const ui = render(<Setup begin={automatic} />, { wrapper: wrap })
    await waitFor(() => expect(cell().textContent).toMatch(/(^|[^\d.])135%$/))
    ui.rerender(
      <Setup
        begin={automatic}
        runEr={{
          KamisatoAyaka: { value: 138.6, target: 132.44, minimum: 132.44 },
        }}
      />
    )
    expect(cell().textContent).toMatch(/(^|[^\d.])132\.4%$/)
    fireEvent.mouseOver(cell())
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'Estimated before the run: 135%'
    )
    ui.rerender(<Setup begin={automatic} />)
    expect(cell().textContent).toMatch(/(^|[^\d.])135%$/)
  })
  it('puts optional filters in a labelled panel and hides them when this page becomes inactive', async () => {
    const ui = render(<Setup />, { wrapper: wrap })
    fireEvent.click(screen.getByRole('button', { name: 'Choose weapons' }))
    expect(await screen.findByRole('dialog', { name: 'Weapons' })).toBeTruthy()
    expect(screen.getByText('Weapon options')).toBeTruthy()
    ui.rerender(<Setup active={false} />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('KQM focused results', () => {
  it('shows one inspector with the weapons and sets ranked side by side', async () => {
    const result = sampleResult()
    mocks.compare.mockImplementation(async ({ weapon, sets }) => ({
      ...result,
      builds: { KamisatoAyaka: { ...build, weapon, sets } },
    }))
    render(
      <KqmCompare
        teamId="ui"
        runSettings={initial()}
        result={result}
        characterKey="KamisatoAyaka"
        rotationTime={20}
      />,
      { wrapper: wrap }
    )
    expect(
      screen.getAllByRole('region', { name: 'Artifact totals' })
    ).toHaveLength(1)
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.getByRole('region', { name: 'Weapons' })).toBeTruthy()
    const sets = screen.getByRole('region', { name: 'Artifact sets' })
    fireEvent.click(
      within(sets).getByRole('button', { name: /GladiatorsFinale/ })
    )
    await waitFor(() =>
      expect(mocks.compare).toHaveBeenCalledWith(
        expect.objectContaining({
          sets: { GladiatorsFinale: 4 },
          weapon: build.weapon,
        })
      )
    )
  })
  it('shows what switching changes, and how far each option is from #1', () => {
    const result = sampleResult()
    render(
      <KqmCompare
        teamId="ui-behind"
        runSettings={initial()}
        result={result}
        characterKey="KamisatoAyaka"
        rotationTime={20}
      />,
      { wrapper: wrap }
    )
    // (the weapons' ranking; the sets' beside it reads the same)
    const weapons = within(screen.getByRole('region', { name: 'Weapons' }))
    expect(weapons.getByText('vs picked')).toBeTruthy()
    expect(weapons.getByText('Picked')).toBeTruthy()
    expect(weapons.queryByText('vs best')).toBeNull()
    // (1.5 rolls behind #1 under its name, the stat mix in its tooltip)
    expect(weapons.getByText('1.5 rolls behind')).toBeTruthy()
    expect(screen.queryByText('To rank above')).toBeNull()
  })
  it('says whose requirement an option misses: a teammate’s ER (a player report)', async () => {
    const result = sampleResult()
    result.rankings.KamisatoAyaka!.weapons.push({
      ...build,
      weapon: { key: 'AmosBow', refinement: 1 },
      total: 1200,
      unmet: true,
      shortfalls: [
        {
          characterKey: 'Shenhe',
          path: ['basic', 'enerRech_'],
          value: 2.124,
          min: 2.168,
        },
      ],
    })
    render(
      <KqmCompare
        teamId="ui-whose"
        runSettings={initial()}
        result={result}
        characterKey="KamisatoAyaka"
        rotationTime={20}
      />,
      { wrapper: wrap }
    )
    const weapons = within(screen.getByRole('region', { name: 'Weapons' }))
    fireEvent.mouseOver(weapons.getByLabelText('Requirements unmet'))
    const tip = await screen.findByRole('tooltip')
    expect(tip.textContent).toContain('Shenhe')
    expect(tip.textContent).toContain('enerRech_')
  })
  it('remembers the selected weapon when the member inspector is reopened', async () => {
    const result = sampleResult()
    mocks.compare.mockImplementation(async ({ weapon, sets }) => ({
      ...result,
      builds: { KamisatoAyaka: { ...build, weapon, sets } },
    }))
    const props = {
      teamId: 'ui',
      runSettings: initial(),
      result,
      characterKey: 'KamisatoAyaka' as const,
      rotationTime: 20,
    }
    const ui = render(<KqmCompare {...props} />, { wrapper: wrap })
    fireEvent.click(screen.getByRole('button', { name: /TheBlackSword/ }))
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Weapon' }).textContent
      ).toContain('TheBlackSword')
    )
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
    )
    ui.unmount()
    render(<KqmCompare {...props} />, { wrapper: wrap })
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Weapon' }).textContent
      ).toContain('TheBlackSword')
    )
  })
  it('shows a pick’s team before its rankings, and takes another pick meanwhile', async () => {
    const result = sampleResult()
    let finish: (() => void) | undefined
    mocks.compare.mockImplementation(
      ({ weapon, sets, onPreview, isCancelled }) => {
        const team = {
          ...result,
          builds: { KamisatoAyaka: { ...build, weapon, sets } },
          after: { ...result.after, total: 950 },
        }
        onPreview?.({ ...team, rankings: {} })
        return new Promise((resolve, reject) => {
          finish = () =>
            isCancelled() ? reject(new Error('cancelled')) : resolve(team)
        })
      }
    )
    const onView = vi.fn()
    render(
      <KqmCompare
        teamId="ui"
        runSettings={initial()}
        result={result}
        characterKey="KamisatoAyaka"
        rotationTime={20}
        onView={onView}
      />,
      { wrapper: wrap }
    )
    fireEvent.click(screen.getByRole('button', { name: /TheBlackSword/ }))
    // the team's figures first, the rankings still being worked out (the ones before shown)
    await waitFor(() =>
      expect(onView).toHaveBeenLastCalledWith(
        expect.objectContaining({
          after: expect.objectContaining({ total: 950 }),
        })
      )
    )
    expect(
      screen.getAllByRole('progressbar', { name: 'Updating rankings' }).length
    ).toBeGreaterThan(0)
    const original = screen.getByRole('button', { name: /AmenomaKageuchi/ })
    expect(original.hasAttribute('disabled')).toBe(false)
    // another pick meanwhile replaces it (back to the run's: its own figures)
    fireEvent.click(original)
    await waitFor(() => expect(onView).toHaveBeenLastCalledWith(undefined))
    finish?.()
    await waitFor(() =>
      expect(
        screen.queryByRole('progressbar', { name: 'Updating rankings' })
      ).toBeNull()
    )
    expect(onView).toHaveBeenLastCalledWith(undefined)
  })
  it("opens a member's stats window from its tile, as Team optimize's", () => {
    render(
      <KqmResults
        teamId="ui"
        runSettings={initial()}
        members={members}
        result={sampleResult()}
        seconds={1}
        rotationTime={20}
        onDiscard={vi.fn()}
      />,
      { wrapper: wrap }
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'View stats' })[0])
    expect(screen.getByRole('dialog').textContent).toBe(
      'Stats of KamisatoAyaka'
    )
  })
  it('replaces four repeated stat cards with compact member selection and one artifact view', () => {
    const result = sampleResult()
    render(
      <KqmResults
        teamId="ui"
        runSettings={initial()}
        members={members}
        result={result}
        seconds={1}
        rotationTime={20}
        onDiscard={vi.fn()}
      />,
      { wrapper: wrap }
    )
    expect(screen.getByRole('tablist', { name: 'Team builds' })).toBeTruthy()
    expect(
      screen.getAllByRole('region', { name: 'Artifact totals' })
    ).toHaveLength(1)
    // (the setup above runs again: the results only offer to discard them)
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy()
  })
  it('marks preliminary results as not final, then says once that they are', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const result = sampleResult()
      const props = {
        teamId: 'ui-prelim',
        runSettings: initial(),
        members,
        result,
        seconds: 1,
        rotationTime: 20,
        onDiscard: vi.fn(),
      }
      const view = render(<KqmResults {...props} running improving />, {
        wrapper: wrap,
      })
      expect(screen.getByText('Preliminary builds')).toBeTruthy()
      expect(screen.getByText('still improving')).toBeTruthy()
      expect(screen.getByText('team DPS so far')).toBeTruthy()
      // the run's result replaces them: final, for a moment
      view.rerender(<KqmResults {...props} />)
      expect(screen.queryByText('Preliminary builds')).toBeNull()
      expect(screen.getByText('Final builds')).toBeTruthy()
      expect(screen.queryByText('team DPS so far')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(4500)
      })
      // (then it folds away)
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.queryByText('Final builds')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
  it('lists the top teams, and picking one shows that team', async () => {
    const result = sampleResult()
    mocks.compare.mockImplementation(async ({ weapon, sets }) => ({
      ...result,
      builds: { KamisatoAyaka: { ...build, weapon, sets } },
      after: {
        ...result.after,
        total: 900,
        members: { KamisatoAyaka: 900 },
        attacks: { KamisatoAyaka: [810, 90] },
      },
      played: {
        rotationTime: 18,
        attacks: {
          KamisatoAyaka: [
            {
              path: ['burst', 'dmg'],
              hits: 1,
              hitMode: 'avgHit',
              element: 'cryo',
            },
            {
              path: ['normal', '0'],
              hits: 1,
              hitMode: 'avgHit',
              element: 'physical',
            },
          ],
        },
      },
    }))
    render(
      <KqmResults
        teamId="ui-top"
        runSettings={initial()}
        members={members}
        result={result}
        seconds={1}
        rotationTime={20}
        onDiscard={vi.fn()}
      />,
      { wrapper: wrap }
    )
    const list = screen.getByRole('region', { name: 'Top builds' })
    const rows = within(list).getAllByRole('button', { name: /^Rank \d/ })
    expect(rows).toHaveLength(2)
    // the run's own team first, and shown now
    expect(rows[0].getAttribute('aria-pressed')).toBe('true')
    expect(rows[1].textContent).toContain('−10.0%')
    fireEvent.click(rows[1])
    await waitFor(() =>
      expect(mocks.compare).toHaveBeenCalledWith(
        expect.objectContaining({
          characterKey: 'KamisatoAyaka',
          weapon: { key: 'TheBlackSword', refinement: 1 },
        })
      )
    )
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Top builds' }))
          .getAllByRole('button', { name: /^Rank \d/ })[1]
          .getAttribute('aria-pressed')
      ).toBe('true')
    )
    // (the inspector follows: the picked weapon)
    expect(
      screen.getByRole('combobox', { name: 'Weapon' }).textContent
    ).toContain('TheBlackSword')
    expect(
      screen.getByRole('img', { name: 'By element: Cryo 90%, Physical 10%' })
    ).toBeTruthy()
    const physical = screen.getByText('Physical').closest('li')!
    expect(within(physical).getByText('5')).toBeTruthy()
    // back to the best team
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Top builds' })).getAllByRole(
        'button',
        { name: /^Rank \d/ }
      )[0]
    )
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Weapon' }).textContent
      ).toContain('AmenomaKageuchi')
    )
  })
  it('shows the first top teams on the page and all of them in a window', async () => {
    const result = sampleResult()
    // (8 weapons ranked: the run's team and 7 one-member changes)
    const ranking = result.rankings.KamisatoAyaka!
    ranking.weapons = [
      ranking.weapons[0],
      ...[
        'TheBlackSword',
        'FinaleOfTheDeep',
        'FavoniusSword',
        'SacrificialSword',
        'TheFlute',
        'IronSting',
        'PrototypeRancour',
      ].map((key, i) => ({
        ...ranking.weapons[0],
        weapon: { key, refinement: 5 } as KqmBuild['weapon'],
        total: 990 - i * 10,
      })),
    ]
    mocks.compare.mockImplementation(async ({ weapon, sets }) => ({
      ...result,
      builds: { KamisatoAyaka: { ...build, weapon, sets } },
      after: { ...result.after, total: 930 },
    }))
    render(
      <KqmResults
        teamId="ui-top50"
        runSettings={initial()}
        members={members}
        result={result}
        seconds={1}
        rotationTime={20}
        onDiscard={vi.fn()}
      />,
      { wrapper: wrap }
    )
    const list = screen.getByRole('region', { name: 'Top builds' })
    expect(
      within(list).getAllByRole('button', { name: /^Rank \d/ })
    ).toHaveLength(5)
    fireEvent.click(within(list).getByRole('button', { name: 'Show top 8' }))
    const dialog = screen.getByRole('dialog', { name: 'Top builds' })
    const rows = within(dialog).getAllByRole('button', { name: /^Rank \d/ })
    expect(rows).toHaveLength(8)
    // a team picked in the window: shown on the page, the window closed
    fireEvent.click(rows[7])
    expect(screen.queryByRole('dialog', { name: 'Top builds' })).toBeNull()
    await waitFor(() =>
      expect(mocks.compare).toHaveBeenCalledWith(
        expect.objectContaining({
          weapon: { key: 'PrototypeRancour', refinement: 5 },
        })
      )
    )
  })
  it('keeps the previous result available while recalculating and clears it on discard', async () => {
    const first = sampleResult()
    mocks.optimize.mockResolvedValueOnce(first)
    const hook = renderHook(() => useKqmRun('ui-rerun'))
    await act(async () => {
      await hook.result.current.run(initial())
    })
    expect(hook.result.current.lastResult?.result).toBe(first)
    let finish!: (value: KqmResult) => void
    mocks.optimize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    act(() => {
      void hook.result.current.run(initial())
    })
    expect(hook.result.current.state.type).toBe('running')
    expect(hook.result.current.lastResult?.result).toBe(first)
    // (the run starts after a frame, so the running state paints first)
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    await act(async () => {
      finish(sampleResult())
    })
    await waitFor(() => expect(hook.result.current.state.type).toBe('done'))
    act(() => hook.result.current.clear())
    expect(hook.result.current.lastResult).toBeUndefined()
  })

  it('saves the last result for after a reload, and forgets it on discard', async () => {
    const first = sampleResult()
    mocks.optimize.mockResolvedValueOnce(first)
    const hook = renderHook(() => useKqmRun('ui-saved'))
    await act(async () => {
      await hook.result.current.run(initial())
    })
    // (saved once the page shows it)
    await waitFor(() => expect(mocks.saved.runs['ui-saved']).toBeDefined())
    const saved = mocks.saved.runs['ui-saved']
    expect(saved.savedAt).toBe(hook.result.current.lastResult?.savedAt)
    expect(saved.run.result).toEqual(JSON.parse(JSON.stringify(first)))
    // a reload: nothing in the page's memory for the team, the saved run comes back
    mocks.saved.runs['ui-reloaded'] = saved
    const reloaded = renderHook(() => useKqmRun('ui-reloaded'))
    expect(reloaded.result.current.state.type).toBe('done')
    expect(reloaded.result.current.lastResult?.result).toEqual(saved.run.result)
    // (shown again, not saved again)
    expect(reloaded.result.current.lastResult?.savedAt).toBe(saved.savedAt)
    act(() => reloaded.result.current.clear())
    expect(mocks.saved.runs['ui-reloaded']).toBeUndefined()
    expect(reloaded.result.current.lastResult).toBeUndefined()
  })

  it('goes on when the page is left, and shows the result when it comes back', async () => {
    const first = sampleResult()
    let finish!: (value: KqmResult) => void
    mocks.optimize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const page = renderHook(() => useKqmRun('ui-background'))
    act(() => {
      void page.result.current.run(initial())
    })
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    // another page (or tab) is shown: the run is not cancelled
    page.unmount()
    const elsewhere = renderHook(() => useKqmRun('ui-background'))
    expect(elsewhere.result.current.state.type).toBe('running')
    elsewhere.unmount()
    await act(async () => {
      finish(first)
    })
    const back = renderHook(() => useKqmRun('ui-background'))
    await waitFor(() => expect(back.result.current.state.type).toBe('done'))
    expect(back.result.current.lastResult?.result).toBe(first)
  })

  it('does not bring back a saved result for other members', () => {
    mocks.saved.runs['ui-other'] = {
      savedAt: 1,
      members: ['Bennett'],
      run: { type: 'done', result: sampleResult(), teamOpt: initial() },
    }
    const hook = renderHook(() => useKqmRun('ui-other'))
    expect(hook.result.current.state.type).toBe('idle')
    expect(mocks.saved.runs['ui-other']).toBeUndefined()
  })
})
