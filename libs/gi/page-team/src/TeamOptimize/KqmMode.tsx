import {
  InfoTooltipInline,
  SuspenseTooltip,
} from '@genshin-optimizer/common/ui'
import type { RotationEnergy } from '@genshin-optimizer/engine/energy'
import { isFavonius } from '@genshin-optimizer/engine/energy'
import type { FightEnemy, FightTeam } from '@genshin-optimizer/engine/fight'
import {
  appliedStygianPreset,
  MOONGECKO_BOSS,
  startsWithoutEnergy,
} from '@genshin-optimizer/engine/fight'
import type {
  KqmResult,
  KqmTeamOption,
} from '@genshin-optimizer/engine/optimizers/kqm'
import {
  KQM_ER_DEFAULT,
  KQM_TALENT_DEFAULT,
  kqmConstellation,
  kqmDefaultExcludedWeapons,
  kqmEnergyRequirement,
  kqmExcludedWeapons,
  kqmHasEnergyRequirement,
  kqmLockedSets,
  kqmLockedWeapons,
  kqmMemberConstellation,
  kqmMemberStandard,
  kqmTalentLevel,
  kqmTeamOverrides,
  kqmWeapons,
} from '@genshin-optimizer/engine/optimizers/kqm'
import type { TeamOptResult } from '@genshin-optimizer/engine/optimizers/team'
import type {
  FightApplications,
  TeamOptMember,
} from '@genshin-optimizer/engine/team'
import { teamOptMembers } from '@genshin-optimizer/engine/team'
import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type {
  ArtCharDatabase,
  TeamOpt,
  TeamOptKqm,
} from '@genshin-optimizer/gi/db'
import { defaultTeamOptKqm } from '@genshin-optimizer/gi/db'
import { useDatabase, useDBMeta, useTeam } from '@genshin-optimizer/gi/db-ui'
import { StatIcon } from '@genshin-optimizer/gi/svgicons'
import { giCtaSx, giTokens } from '@genshin-optimizer/gi/theme'
import type { RunEnemy, TeamData } from '@genshin-optimizer/gi/ui'
import {
  CharacterName,
  EnemyChange,
  EnemyDefeatTime,
  EnemySummary,
  sameRunEnemy,
} from '@genshin-optimizer/gi/ui'
import ArrowForwardIcon from '@mui/icons-material/ArrowForward'
import CalculateOutlinedIcon from '@mui/icons-material/CalculateOutlined'
import CloseIcon from '@mui/icons-material/Close'
import HistoryRoundedIcon from '@mui/icons-material/HistoryRounded'
import LockOutlinedIcon from '@mui/icons-material/LockOutlined'
import TrendingUpRoundedIcon from '@mui/icons-material/TrendingUpRounded'
import WarningAmberRoundedIcon from '@mui/icons-material/WarningAmberRounded'
import {
  alpha,
  Box,
  Button,
  ButtonBase,
  CircularProgress,
  Collapse,
  Drawer,
  IconButton,
  InputAdornment,
  MenuItem,
  Select,
  type SxProps,
  TextField,
  type Theme,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material'
import {
  type ReactNode,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { EnemySetup } from '../Enemy/EnemySetup'
import { EnemyScopeContext, kqmEnemyTeam } from '../Enemy/enemyScope'
import { FightTimeline } from '../Enemy/FightTimeline'
import {
  BentoGrid,
  memberTileSx,
  TileArt,
  tileInSx,
  tileStrip,
  tileSx,
} from './bento'
import { DamageShare } from './DamageShare'
import { handSetCadences } from './draftEnergy'
import { kqmEnergyEstimate } from './energyEstimate'
import { fightTeamOf, useCocoonEvaluations } from './fightTeam'
import { formatRateFull, formatRateShort, formatShare } from './format'
import { KqmBuildGear, KqmGearIcons, KqmRollLine } from './KqmBuildView'
import {
  KqmPool,
  KqmSetChooser,
  KqmWeaponChooser,
  kqmChooserCounts,
} from './KqmChoosers'
import { KqmCompare, setKqmPicks } from './KqmComparison'
import type { EnergyFight } from './KqmEnergyCalculator'
import { KqmEnergyCalculator } from './KqmEnergyCalculator'
import { KqmMemberLock } from './KqmMemberLock'
import { KqmShareMenu } from './KqmShareMenu'
import { KqmSheet } from './KqmSheet'
import {
  KqmArtifactStandard,
  KqmMemberStandard,
  kqmStandardName,
  kqmStandardsMixed,
  kqmStandardText,
  useKqmCustom,
} from './KqmStandard'
import { KqmThreads } from './KqmThreads'
import { KqmTopTeams } from './KqmTopTeams'
import {
  kqmAutomaticCalculator,
  kqmEnergyUpdate,
  kqmRotationEnergyInBackground,
  teamCalculator,
} from './kqmEnergy'
import { MemberAvatar } from './MemberAvatar'
import { MemberStatsDialog } from './MemberStatsDialog'
import { ConsBadge, erPillSx } from './memberBadges'
import {
  AnimatedNumber,
  DrawnCheck,
  Elapsed,
  ease,
  finePointer,
  ProgressBeam,
  reducedMotion,
  sheenOnceSx,
  useTitlePrefix,
} from './motion'
import { useOverrideDetails } from './ResultDetails'
import { ResultLayoutSwitch } from './ResultLayoutSwitch'
import { elementColor, RunMembers, useElementColor } from './RunMembers'
import { useResultView } from './resultView'
import { conditionsKey } from './rotationConditionsStore'
import {
  kqmRotationId,
  playedRotationKey,
  useAppliedRotation,
  useRotationSettings,
} from './rotationStore'
import { ViewStatsButton } from './TeamOptResults'
import { memberAccents, TeamShareRows } from './TeamShare'
import {
  capsLabelSx,
  FieldLabel,
  focusSx,
  hairline,
  insetSx,
  numSx,
  quickSx,
  Segmented,
  StepTitle,
  subsectionSx,
  tokens,
  type,
} from './ui'
import { useKqmProgress } from './useKqmRun'
import type { TeamOptUpdate } from './useTeamOpt'

/**
 * A member row's columns: name, constellation, artifacts, minimum ER (one line from `sm`; phones:
 * the name above the fields)
 */
const memberGrid = {
  display: 'grid',
  alignItems: 'center',
  columnGap: { xs: 1, sm: 1.5 },
  rowGap: 1,
  gridTemplateColumns: {
    // (phones: room for "ER 139.8 %" whole)
    xs: '70px minmax(0, 1fr) 122px',
    sm: 'minmax(120px, 1fr) 84px 124px 128px',
  },
  gridTemplateAreas: {
    xs: '"name name name" "cons arts er"',
    sm: '"name cons arts er"',
  },
} as const

/** A compact outlined field: 36 px tall, tabular numbers */
const compactFieldSx = {
  '& .MuiInputBase-root': { fontSize: 14 },
  '& .MuiInputBase-input': { py: 0.875, ...numSx },
  '& .MuiSelect-select': { py: 0.875, ...numSx },
} as const

type RotationWorked = {
  for: string
  replayKey: string
  energy?: RotationEnergy
  rotationTime?: number
}
const workedReplays = new WeakMap<
  ArtCharDatabase,
  Map<string, { key: string; sources: unknown[]; worked: RotationWorked }>
>()
const replaySources = (database: ArtCharDatabase, teamId: string) => [
  database.teams.get(teamId),
  ...teamOptMembers(database, teamId).flatMap((m) => [
    m.teamChar,
    database.weapons.get(m.weaponId),
    ...Object.values(m.artifactIds).map((id) =>
      id ? database.arts.get(id) : undefined
    ),
  ]),
]
function cachedReplay(database: ArtCharDatabase, teamId: string, key: string) {
  const hit = workedReplays.get(database)?.get(teamId)
  if (!hit || hit.key !== key) return undefined
  const sources = replaySources(database, teamId)
  return sources.length === hit.sources.length &&
    sources.every((s, i) => s === hit.sources[i])
    ? hit.worked
    : undefined
}

/**
 * The ER calculator's inputs as KQM plays the written rotation (at its constellations, see
 * `energyFromRotation`): worked out after the panel shows (it is a full replay), again when the
 * rotation, the members, their constellations or the Burst cadence change. Nothing written:
 * undefined.
 */
function useRotationEnergy(
  teamId: string,
  members: TeamOptMember[],
  teamOpt: TeamOpt
): {
  text: string
  /**
   * The rotation as played: its text, opener and timing settings (an opener or timing change is
   * a new rotation too); empty: nothing written
   */
  rotation: string
  energy?: RotationEnergy
  for?: string
  /** The rotation's length as KQM plays it (s): what the inputs above are per */
  rotationTime?: number
} {
  const database = useDatabase()
  const { gender } = useDBMeta()
  const { i18n } = useTranslation()
  // (with the rotation text it was worked out for: a newer text's is still on its way)
  const [worked, setWorked] = useState<RotationWorked>()
  const latest = useRef({ teamOpt, members })
  latest.current = { teamOpt, members }
  const text = useAppliedRotation(kqmRotationId(teamId))
  const team = useTeam(teamId)
  const zeroEnergy = startsWithoutEnergy(teamOpt.kqm?.enemy ?? team)
  const constellations = JSON.stringify(
    members.map((m) => kqmMemberConstellation(m.characterKey, teamOpt.kqm))
  )
  // (not the saved Burst cadence: the replay measures it from the rotation, `measuredEnergy`)
  const keys = members.map((m) => m.characterKey).join()
  // (each member's KQM weapons as candidates, as a run plays them: an energy weapon's refunds are
  // counted for the weapon a build holds)
  const weapons = JSON.stringify(
    members.map((m) =>
      kqmWeapons(m.characterKey, teamOpt.kqm).map((w) => w.key)
    )
  )
  // (the opener and the timing settings too: the replay plays them)
  const { opener, timing, frameData } = useRotationSettings(
    kqmRotationId(teamId)
  )
  const written = playedRotationKey(text, opener, timing, frameData)
  const rotation = written && zeroEnergy ? `${written}|0 Energy` : written
  // (with the Burst cadences set by hand on their chips: the replay plays them, measures the rest)
  const handSet = handSetCadences(teamOpt.kqm?.energyCalculator)
  const replayKey = JSON.stringify([
    gender,
    i18n?.language,
    rotation,
    constellations,
    keys,
    weapons,
    handSet,
  ])
  // (shown again with nothing it reads changed: the last replay at once)
  const [cached] = useState(() =>
    rotation ? cachedReplay(database, teamId, replayKey) : undefined
  )
  const shown =
    worked?.replayKey === replayKey
      ? worked
      : cached?.replayKey === replayKey
        ? cached
        : undefined
  useEffect(() => {
    if (!rotation) {
      setWorked(undefined)
      return
    }
    const hit = cachedReplay(database, teamId, replayKey)
    if (hit) {
      setWorked(hit)
      return
    }
    let cancelled = false
    let cancelReplay = () => {}
    const run = () => {
      const job = kqmRotationEnergyInBackground(
        database,
        gender,
        i18n,
        teamId,
        latest.current.teamOpt,
        latest.current.members,
        undefined,
        handSetCadences(latest.current.teamOpt.kqm?.energyCalculator)
      )
      cancelReplay = job.cancel
      void job.result.then(({ energy: next, rotationTime: seconds }) => {
        if (cancelled) return
        const result = {
          for: rotation,
          replayKey,
          energy: next,
          rotationTime: seconds,
        }
        const byTeam = workedReplays.get(database) ?? new Map()
        workedReplays.set(database, byTeam)
        byTeam.set(teamId, {
          key: replayKey,
          sources: replaySources(database, teamId),
          worked: result,
        })
        setWorked(result)
      })
    }
    // (after the page paints: a full replay, in a background worker)
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 1000 })
      return () => {
        cancelled = true
        cancelIdleCallback(id)
        cancelReplay()
      }
    }
    const id = setTimeout(run, 50)
    return () => {
      cancelled = true
      clearTimeout(id)
      cancelReplay()
    }
  }, [database, gender, i18n, teamId, rotation, replayKey])
  return {
    text,
    rotation,
    energy: shown?.energy,
    for: shown?.for,
    rotationTime: shown?.energy ? shown.rotationTime : undefined,
  }
}

/** KQM assumptions and equipment, saved with the team as they change. */
/** The talent level last picked on any team (localStorage): new teams start with it */
const TALENTS_KEY = 'kqm_talents_last'
function lastKqmTalents(): 9 | 10 | undefined {
  try {
    const value = globalThis.localStorage?.getItem(TALENTS_KEY)
    return value === '9' ? 9 : value === '10' ? 10 : undefined
  } catch {
    // (no storage: nothing remembered)
    return undefined
  }
}
function rememberKqmTalents(level: 9 | 10) {
  try {
    globalThis.localStorage?.setItem(TALENTS_KEY, `${level}`)
  } catch {
    // (no storage: the team keeps its own setting all the same)
  }
}

export function KqmSettings({
  disabled = false,
  active = true,
  hasResult = false,
  runEr,
  runBuilds,
  canRun,
  onStart,
  teamId,
  members,
  teamData,
  teamOpt,
  setTeamOpt,
  fight,
}: {
  /** The builds shown, in their fight (a Stygian boss: how long they take to defeat it) */
  fight?: FightTeam
  disabled?: boolean
  active?: boolean
  /** There are results: its action runs again */
  hasResult?: boolean
  /** The result's ER, when it is for this setup: what its builds need */
  runEr?: KqmResult['energyRecharge']
  /** The last run's builds (for this setup or not): where Custom's rolls start */
  runBuilds?: KqmResult['builds']
  canRun: boolean
  onStart: (settings: TeamOpt) => void
  teamId: string
  members: TeamOptMember[]
  teamData: TeamData | undefined
  teamOpt: TeamOpt
  setTeamOpt: (update: TeamOptUpdate) => void
}) {
  const { t } = useTranslation('page_team')
  const { gender } = useDBMeta()
  const titleId = useId()
  const [tab, setTab] = useState(0)
  const kqm = teamOpt.kqm ?? defaultTeamOptKqm
  const memberKeys = useMemo(
    () => members.map((m) => m.characterKey),
    [members]
  )
  const [customStandards, setCustomStandards] = useKqmCustom(kqm, memberKeys)
  // a team never set to a talent level takes the one last picked on any team (else KQM's 10)
  const unsetTalents = teamOpt.kqm?.talents === undefined
  useEffect(() => {
    if (!unsetTalents || disabled) return
    const last = lastKqmTalents()
    if (!last || last === KQM_TALENT_DEFAULT) return
    setTeamOpt((o) => {
      const settings = (o.kqm ??= { ...defaultTeamOptKqm })
      if (settings.talents === undefined) settings.talents = last
    })
  }, [unsetTalents, disabled, setTeamOpt])
  const counts = useMemo(
    () => kqmChooserCounts(members, teamOpt.kqm),
    [members, teamOpt.kqm]
  )
  // every member gets a KQM build (the KQM standard is for the whole team)
  const optimized = members
  const [calculatorInputs, setCalculatorDraft] = useState(() =>
    structuredClone(
      teamCalculator(members, teamOpt, teamOpt.kqm?.energyCalculator)
    )
  )
  // (the written rotation fills in the inputs not set by hand)
  const {
    rotation: writtenRotation,
    energy: rotationEnergy,
    for: energyFor,
    rotationTime: playedTime,
  } = useRotationEnergy(teamId, members, teamOpt)
  // The rotation length above is shared by both workflows and the ER calculator; with a written
  // rotation, the length KQM plays it at (the inputs it fills in are per that rotation, as in the
  // run)
  const rotationTime = playedTime ?? teamOpt.rotationTime ?? 20
  const automatic = kqm.energySource === 'calculator'
  // (the written rotation's energy: worked out for the rotation as it is now, or on its way)
  const energyReady =
    !!writtenRotation && energyFor === writtenRotation && !!rotationEnergy
  const energyUpdating = !!writtenRotation && energyFor !== writtenRotation
  // Automatic ER: the calculator worked out from the rotation alone, as the sync below saves it
  const automaticCalculator = useMemo(() => {
    const settings = kqmAutomaticCalculator(
      members,
      teamOpt,
      energyReady ? rotationEnergy : undefined,
      (energyReady && playedTime) || (teamOpt.rotationTime ?? 20)
    )
    if (!writtenRotation) {
      delete settings.opening
      delete settings.timeline
    }
    return settings
  }, [
    members,
    teamOpt,
    energyReady,
    rotationEnergy,
    playedTime,
    writtenRotation,
  ])
  // Manual ER's calculator: changed by hand (the written rotation fills in the rest)
  const calculatorDraft = useMemo(() => {
    const settings = {
      ...teamCalculator(members, teamOpt, calculatorInputs, rotationEnergy),
      rotationTime,
    }
    if (!rotationEnergy) delete settings.timeline
    return settings
  }, [members, teamOpt, calculatorInputs, rotationTime, rotationEnergy])
  const shownCalculator = automatic ? automaticCalculator : calculatorDraft
  const [calculatorDirty, setCalculatorDirty] = useState(false)
  // (recomputed when the calculator or the KQM weapons change, not on every keystroke; the same
  // estimate as the calculator shows)
  const calculatorEstimate = useMemo(
    () =>
      kqmEnergyEstimate(
        members.map((m) => m.characterKey),
        shownCalculator,
        kqm
      ),
    [members, shownCalculator, kqm]
  )
  const automaticTargets = useMemo(
    () =>
      kqmEnergyEstimate(
        members.map((m) => m.characterKey),
        automaticCalculator,
        kqm
      ).targets,
    [members, automaticCalculator, kqm]
  )
  /**
   * Automatic ER: the rotation's targets as it is now, at once (still being worked out: the sync
   * writes them once they are)
   */
  const toAuto = () => {
    setTeamOpt((o) => {
      const settings = (o.kqm ??= { ...defaultTeamOptKqm })
      settings.energySource = 'calculator'
      if (energyUpdating) return
      settings.energyCalculator = structuredClone(automaticCalculator)
      settings.energyRecharge = { ...automaticTargets }
      if (energyReady) settings.energyRotation = writtenRotation
    })
    setCalculatorDirty(false)
  }
  /** Automatic ER's fight settings, kept on the team: the sync works the targets out again */
  const setFight = (fight: EnergyFight) =>
    setTeamOpt((o) => {
      const settings = (o.kqm ??= { ...defaultTeamOptKqm })
      settings.energyCalculator = {
        ...(settings.energyCalculator ?? structuredClone(automaticCalculator)),
        ...fight,
      }
    })
  /** Manual ER: the targets typed below (they start from the calculator's) */
  const toManual = () =>
    setTeamOpt((o) => {
      const settings = (o.kqm ??= { ...defaultTeamOptKqm })
      settings.energySource = 'manual'
    })
  /** Manual ER's calculator applied: its targets become the ones typed below */
  const applyCalculator = () => {
    const targets = calculatorEstimate.targets
    setTeamOpt((o) => {
      const settings = (o.kqm ??= { ...defaultTeamOptKqm })
      settings.energySource = 'manual'
      settings.energyCalculator = structuredClone(calculatorDraft)
      settings.energyRecharge = { ...targets }
    })
    setErText(
      Object.fromEntries(
        members.map(({ characterKey }) => [
          characterKey,
          kqmEnergyRequirement(
            { energyRecharge: targets },
            characterKey
          ).toString(),
        ])
      )
    )
    setCalculatorDirty(false)
    setTab(0)
  }
  const leaveCalculator = () => {
    setCalculatorDraft(
      structuredClone(teamCalculator(members, teamOpt, kqm.energyCalculator))
    )
    setCalculatorDirty(false)
    setTab(0)
  }
  const missingWeapons = useMemo(
    () => optimized.filter((m) => !kqmWeapons(m.characterKey, kqm).length),
    [optimized, kqm]
  )
  // (Favonius triggers on CRIT hits: the estimate assumes a CRIT Rate, each build has its own)
  const favoniusInPlay = useMemo(
    () =>
      members.some((m) =>
        kqmWeapons(m.characterKey, kqm).some((w) => isFavonius(w.key))
      ),
    [members, kqm]
  )
  const [erText, setErText] = useState<Partial<Record<CharacterKey, string>>>(
    () =>
      Object.fromEntries(
        members.map(({ characterKey }) => [
          characterKey,
          kqmEnergyRequirement(teamOpt.kqm, characterKey).toString(),
        ])
      )
  )
  // a target typed below 100% (an empty field is the 100% default, no requirement)
  const erTextInvalid = (text = '') =>
    !!text.trim() && !kqmHasEnergyRequirement(Number(text.replace(',', '.')))
  const missingEr = members.filter((m) => erTextInvalid(erText[m.characterKey]))
  const openingAtZero =
    kqm.energySource !== 'manual' &&
    energyFor === writtenRotation &&
    Object.values(calculatorEstimate.opening ?? {}).some(
      (check) => check.castTime === 0 && !Number.isFinite(check.required)
    )
  // (Automatic ER still being worked out for the rotation: its targets are the last rotation's)
  const erUpdating = automatic && energyUpdating
  const blocked =
    !optimized.length ||
    !!missingWeapons.length ||
    !!missingEr.length ||
    openingAtZero ||
    erUpdating
  const setEr = (characterKey: CharacterKey, text: string) => {
    setErText((previous) => ({ ...previous, [characterKey]: text }))
    const value = text.trim() ? Number(text.replace(',', '.')) : undefined
    setTeamOpt((o) => {
      const settings = (o.kqm ??= { ...defaultTeamOptKqm })
      const requirements = (settings.energyRecharge ??= {})
      if (kqmHasEnergyRequirement(value)) requirements[characterKey] = value
      else delete requirements[characterKey]
    })
  }
  const appliedEr = teamOpt.kqm?.energyRecharge
  const erSource = teamOpt.kqm?.energySource
  useEffect(() => {
    if (erSource === 'calculator')
      setErText(
        Object.fromEntries(
          members.map(({ characterKey }) => [
            characterKey,
            kqmEnergyRequirement(
              { energyRecharge: appliedEr },
              characterKey
            ).toString(),
          ])
        )
      )
  }, [appliedEr, erSource, members])
  // Applied ER targets stay current when the common rotation length or the written rotation's
  // inputs change. They also apply by themselves: with a written rotation (its energy worked
  // out), for a team that has not typed its own, and whenever the rotation is saved or changed
  // (over ones typed by hand: those were for the rotation before)
  const lastWritten = useRef<string>()
  useEffect(() => {
    const written = writtenRotation
    const update = kqmEnergyUpdate({
      members,
      teamOpt,
      written,
      ready: !!written && energyFor === written && !!rotationEnergy,
      updating: !!written && energyFor !== written,
      rotationEnergy,
      playedTime,
    })
    if (!update) return
    // (written once per change: if the saved settings come back different, e.g. a value the
    // database does not keep, the same inputs are not written again, or it would loop)
    if (update.key !== undefined) {
      if (update.key === lastWritten.current) return
      lastWritten.current = update.key
    }
    setTeamOpt((o) => {
      o.kqm = { ...(o.kqm ?? defaultTeamOptKqm), ...update.kqm }
    })
  }, [
    teamOpt,
    members,
    setTeamOpt,
    rotationEnergy,
    energyFor,
    writtenRotation,
    playedTime,
  ])
  const problem = !canRun
    ? t('teamOpt.kqm.addAttacks', 'Add rotation attacks above')
    : !optimized.length
      ? t('teamOpt.empty.title', 'Add the team’s members first')
      : missingWeapons.length
        ? t('teamOpt.kqm.noWeaponsShort', 'Select weapons')
        : erUpdating
          ? t('teamOpt.kqm.erUpdating', 'Working out ER for the rotation…')
          : calculatorDirty
            ? t('teamOpt.kqm.calc.review', 'Apply ER changes')
            : openingAtZero
              ? t(
                  'teamOpt.kqm.calc.openingAtZero',
                  'Add energy before the first Burst'
                )
              : missingEr.length
                ? t('teamOpt.kqm.erInvalidShort', {
                    defaultValue: '{{count}} ER targets below 100%',
                    count: missingEr.length,
                  })
                : ''
  // the first problem is ER targets below 100%: one click sets them to 100% (no requirement)
  const problemIsEr =
    !!canRun &&
    !!optimized.length &&
    !missingWeapons.length &&
    !openingAtZero &&
    !erUpdating &&
    !calculatorDirty &&
    !!missingEr.length
  const fillMissingEr = () => {
    for (const { characterKey } of missingEr) setEr(characterKey, '100')
  }
  const closePanel = () => (tab === 3 ? leaveCalculator() : setTab(0))
  // (the drawer keeps its content while it slides out)
  const lastTab = useRef(tab || 1)
  if (tab) lastTab.current = tab
  const panelTab = tab || lastTab.current
  const panelTitle =
    panelTab === 1
      ? t('teamOpt.kqm.weaponsList', 'Weapons')
      : panelTab === 2
        ? t('teamOpt.kqm.sets', 'Artifact sets')
        : t('teamOpt.kqm.calc.tab', 'ER calculator')
  const panelInfo =
    panelTab === 1
      ? t(
          'teamOpt.kqm.weaponHelp',
          'Select weapons to compare. Adjust refinement, effects and energy contribution below each weapon.'
        )
      : panelTab === 2
        ? t(
            'teamOpt.kqm.setHelp',
            'Choose sets and configure their effects for each member. Their existing set rules still apply. Clear all to compare without a set bonus.'
          )
        : t(
            'teamOpt.kqm.calc.intro',
            'Confirm skill uses, particle catching and field time for one rotation. ER is calculated for the whole team, then applied to KQM. Extra energy from abilities or effects goes in Bonus flat energy.'
          )
  const weaponsLabel = t('teamOpt.kqm.weaponsCount', {
    defaultValue: '{{count}} weapons',
    count: counts.weapons.allowed,
  })
  const setsLabel = t('teamOpt.kqm.setsCount', {
    defaultValue: '{{count}} artifact sets',
    count: counts.sets.allowed,
  })
  const calculated = kqm.energySource === 'calculator' && !calculatorDirty
  return (
    <Box
      component="fieldset"
      id={`kqm-settings-${teamId}`}
      disabled={disabled}
      aria-labelledby={titleId}
      sx={{
        border: 0,
        m: 0,
        p: { xs: 1, sm: 2 },
        minWidth: 0,
        scrollMarginTop: 88,
        opacity: disabled ? 0.55 : 1,
        pointerEvents: disabled ? 'none' : undefined,
        transition: 'opacity .18s',
      }}
    >
      {/* the title and its rules; the one main action, with what still blocks it */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 2,
          rowGap: 1.5,
          mb: 2,
        }}
      >
        <Box sx={{ flex: '1 1 260px', minWidth: 0 }}>
          <StepTitle step={2} id={titleId}>
            {t('teamOpt.kqm.setupStep', 'Setup')}
          </StepTitle>
          <KqmAssumptions
            talents={kqmTalentLevel(kqm)}
            standard={kqmStandardText(t, kqm, memberKeys)}
          />
        </Box>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1.25,
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            ml: 'auto',
          }}
        >
          {!!problem && (
            <Box
              role="status"
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 0.75,
                fontSize: 13,
                color: 'warning.main',
              }}
            >
              <WarningAmberRoundedIcon sx={{ fontSize: 16 }} />
              <span>{problem}</span>
              {problemIsEr && (
                <Button
                  size="small"
                  variant="contained"
                  color="warning"
                  onClick={fillMissingEr}
                  sx={{ minWidth: 0, px: 1, py: 0.25, ml: 0.25 }}
                >
                  {t('teamOpt.kqm.erFill', 'Set 100%')}
                </Button>
              )}
            </Box>
          )}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <FieldLabel
              tip={t(
                'teamOpt.kqm.searchTipQuick',
                'Quick tries every allowed weapon and artifact set in the first round, then only the ones near each member’s best, and lists the rest as screened out instead of ranked. Full tries all of them in every round.'
              )}
            >
              {t('teamOpt.kqm.search', 'Search')}
            </FieldLabel>
            <Segmented
              size="small"
              value={kqm.fullSearch ? 'full' : 'quick'}
              aria-label={t('teamOpt.kqm.search', 'Search')}
              options={[
                {
                  value: 'quick',
                  label: t('teamOpt.kqm.searchQuick', 'Quick'),
                },
                { value: 'full', label: t('teamOpt.kqm.searchFull', 'Full') },
              ]}
              onChange={(search) =>
                setTeamOpt((o) => {
                  const settings = (o.kqm ??= { ...defaultTeamOptKqm })
                  if (search === 'full') settings.fullSearch = true
                  else delete settings.fullSearch
                })
              }
            />
          </Box>
          <KqmThreads disabled={disabled} />
          <Button
            variant="contained"
            disabled={disabled || !canRun || blocked || calculatorDirty}
            endIcon={<ArrowForwardIcon />}
            sx={{ ...giCtaSx, minHeight: 38, px: 2.25 }}
            onClick={() => {
              setTab(0)
              onStart(teamOpt)
            }}
          >
            {hasResult
              ? t('teamOpt.result.runAgain', 'Run again')
              : t('teamOpt.kqm.generateShort', 'Generate builds')}
          </Button>
        </Box>
      </Box>

      {/* the members (their constellation and the Energy Recharge each needs) and, beside them on
          wide screens, the enemy the builds are made for */}
      <Box
        sx={{
          display: 'grid',
          gap: 1.5,
          alignItems: 'stretch',
          gridTemplateColumns: {
            xs: 'minmax(0, 1fr)',
            lg: 'minmax(0, 1.4fr) minmax(340px, 1fr)',
          },
        }}
      >
        {/* one row per member: its build, constellation and the Energy Recharge it needs */}
        <Box sx={{ ...insetSx, overflow: 'hidden' }}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 1,
              pl: 1.5,
              pr: 1,
              py: 0.75,
              minHeight: 48,
              borderBottom: hairline,
            }}
          >
            <Typography
              component="h3"
              sx={{
                ...type.title,
                display: 'flex',
                alignItems: 'center',
                gap: 0.5,
                flexGrow: 1,
              }}
            >
              {t('teamOpt.kqm.membersAll', 'Members')}
              <InfoTooltipInline
                title={t('teamOpt.kqm.membersAllHelpStandard', {
                  defaultValue:
                    'Every member gets a KQM build at the constellation shown: level 90, the talent levels set here, five +20 artifacts at the standard set here ({{standard}}).',
                  standard: kqmStandardText(t, kqm, memberKeys),
                })}
              />
            </Typography>
            <Box
              sx={{ display: 'flex', alignItems: 'center', gap: 1, mr: 0.5 }}
            >
              <FieldLabel
                tip={t(
                  'teamOpt.kqm.talentsTipStandard',
                  'Every member’s talent levels (normal attack, skill, burst; constellations add theirs on top). KQM Standards use 10/10/10. Your last pick is used for new teams.'
                )}
              >
                {t('teamOpt.kqm.talents', 'Talents')}
              </FieldLabel>
              <Segmented
                size="small"
                value={kqmTalentLevel(kqm)}
                aria-label={t('teamOpt.kqm.talents', 'Talents')}
                options={[9, 10].map((level) => ({
                  value: level as 9 | 10,
                  label: `${level}/${level}/${level}`,
                }))}
                onChange={(level) => {
                  // (saved on the team, and remembered for teams not set yet)
                  rememberKqmTalents(level)
                  setTeamOpt((o) => {
                    const settings = (o.kqm ??= { ...defaultTeamOptKqm })
                    settings.talents = level
                  })
                }}
              />
            </Box>
            <KqmArtifactStandard
              kqm={kqm}
              members={memberKeys}
              builds={runBuilds}
              custom={customStandards}
              setCustom={setCustomStandards}
              setTeamOpt={setTeamOpt}
            />
            <FieldLabel
              tip={t(
                'teamOpt.kqm.energyModeTip',
                'Automatic: the ER calculator works out each member’s minimum ER from the rotation, again for each weapon a build tries (Favonius and other energy weapons counted). Manual: the targets you type below.'
              )}
            >
              {t('teamOpt.energy.mode', 'ER')}
            </FieldLabel>
            <Segmented
              size="small"
              aria-label={t('teamOpt.energy.modeLabel', 'ER requirements')}
              value={kqm.energySource === 'calculator' ? 'auto' : 'manual'}
              onChange={(value) => (value === 'auto' ? toAuto() : toManual())}
              options={[
                { value: 'auto', label: t('teamOpt.energy.auto', 'Automatic') },
                {
                  value: 'manual',
                  label: t('teamOpt.energy.manual', 'Manual'),
                },
              ]}
            />
            <Button
              size="small"
              variant="outlined"
              color="inherit"
              startIcon={<CalculateOutlinedIcon />}
              onClick={() => setTab(3)}
            >
              {t('teamOpt.kqm.calc.open', 'Calculate ER')}
            </Button>
          </Box>
          {/* column labels (phones: each field says what it is) */}
          <Box
            sx={{
              ...memberGrid,
              display: { xs: 'none', sm: 'grid' },
              px: 1.5,
              pt: 1,
            }}
          >
            <FieldLabel
              sx={{ gridArea: 'cons' }}
              tip={t(
                'teamOpt.kqm.consTip',
                'Constellation of this KQM build. KQM standard: C6 for 4★, C0 for 5★.'
              )}
            >
              {t('teamOpt.kqm.consColumn', 'Constellation')}
            </FieldLabel>
            <FieldLabel
              sx={{ gridArea: 'arts' }}
              tip={t(
                'teamOpt.kqm.artifactsColumnTipStandard',
                'This member’s artifacts: KQM Standard, a tier (Good, Great, Top, Perfect), or Custom: how many of its 45 rolls land on wanted stats. Artifacts above sets every member’s.'
              )}
            >
              {t('teamOpt.kqm.artifactsLabel', 'Artifacts')}
            </FieldLabel>
            <FieldLabel
              sx={{ gridArea: 'er', justifySelf: 'end' }}
              tip={t(
                'teamOpt.kqm.erHelp',
                'Total ER% each member needs, or calculate it for this rotation. 100% (the default) means no extra ER. The optimizer meets ER first, then uses the remaining rolls for damage.'
              )}
            >
              {t('teamOpt.kqm.minEr', 'Min ER')}
            </FieldLabel>
          </Box>
          {members.map(({ characterKey }, index) => {
            const text = erText[characterKey] ?? ''
            const invalid = erTextInvalid(text)
            const runMinimum = runEr?.[characterKey]?.minimum
            const estimate = kqmEnergyRequirement(kqm, characterKey)
            const built =
              runMinimum !== undefined &&
              Number.isFinite(runMinimum) &&
              Math.abs(runMinimum - estimate) >= 0.05
                ? +runMinimum.toFixed(1)
                : undefined
            // (marked only when the invalid targets are what blocks Generate)
            const missing =
              problemIsEr &&
              missingEr.some((m) => m.characterKey === characterKey)
            const cons = kqmMemberConstellation(characterKey, kqm)
            const standard = kqmConstellation(characterKey)
            return (
              <Box
                key={characterKey}
                sx={(theme) => ({
                  ...memberGrid,
                  position: 'relative',
                  px: 1.5,
                  py: 1,
                  borderTop: index > 0 ? hairline : undefined,
                  transition: 'background-color .15s',
                  // the member's element along its edge on hover
                  '&::before': {
                    content: '""',
                    position: 'absolute',
                    left: 0,
                    top: 8,
                    bottom: 8,
                    width: 2.5,
                    borderRadius: 2,
                    bgcolor: elementColor(theme, characterKey),
                    transform: 'scaleY(0)',
                    transition: `transform .25s ${ease.spring}`,
                  },
                  '& img': { transition: 'filter .2s' },
                  [finePointer]: {
                    '&:hover': { bgcolor: alpha(giTokens.parchment, 0.02) },
                    '&:hover::before': { transform: 'none' },
                    '&:hover img': { filter: 'brightness(1.12)' },
                  },
                })}
              >
                <Box
                  sx={{
                    gridArea: 'name',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1.25,
                    minWidth: 0,
                  }}
                >
                  <MemberAvatar characterKey={characterKey} size={32} />
                  <Typography sx={{ fontSize: 14, fontWeight: 600 }} noWrap>
                    <CharacterName
                      characterKey={characterKey}
                      gender={gender}
                    />
                  </Typography>
                  <Box sx={{ ml: 'auto', pl: 0.5, display: 'flex' }}>
                    <KqmMemberLock
                      compact
                      characterKey={characterKey}
                      members={members}
                      kqm={kqm}
                      setTeamOpt={setTeamOpt}
                    />
                  </Box>
                </Box>
                <Box sx={{ gridArea: 'cons', minWidth: 0 }}>
                  <KqmConstellationSelect
                    value={cons}
                    standard={standard}
                    characterKey={characterKey}
                    onChange={(value) =>
                      setTeamOpt((o) => {
                        const settings = (o.kqm ??= { ...defaultTeamOptKqm })
                        const next = { ...(settings.constellations ?? {}) }
                        if (value === standard) delete next[characterKey]
                        else next[characterKey] = value
                        settings.constellations = Object.keys(next).length
                          ? next
                          : undefined
                      })
                    }
                  />
                </Box>
                <Box sx={{ gridArea: 'arts', minWidth: 0 }}>
                  <KqmMemberStandard
                    characterKey={characterKey}
                    members={memberKeys}
                    kqm={kqm}
                    builds={runBuilds}
                    custom={customStandards}
                    setCustom={setCustomStandards}
                    setTeamOpt={setTeamOpt}
                  />
                </Box>
                <Box sx={{ gridArea: 'er', minWidth: 0 }}>
                  {kqm.energySource === 'calculator' ? (
                    <Tooltip
                      arrow
                      title={
                        erUpdating
                          ? t(
                              'teamOpt.kqm.erUpdating',
                              'Working out ER for the rotation…'
                            )
                          : built !== undefined
                            ? t('teamOpt.kqm.erAutoBuilt', {
                                defaultValue:
                                  'What the generated builds need, with their own weapons and CRIT Rate (Favonius triggers on CRIT hits). Estimated before the run: {{estimate}}%.',
                                estimate,
                              })
                            : favoniusInPlay
                              ? t(
                                  'teamOpt.kqm.erAutoTargetFavonius',
                                  'Worked out by the ER calculator for this rotation, with Favonius at 50% CRIT Rate. The run works it out again with each build’s weapon and CRIT Rate. Choose Manual to type your own.'
                                )
                              : t(
                                  'teamOpt.kqm.erAutoTarget',
                                  'Worked out by the ER calculator for this rotation, and again for each weapon a build tries. Choose Manual to type your own.'
                                )
                      }
                    >
                      <Box
                        component="span"
                        tabIndex={0}
                        aria-label={t('teamOpt.kqm.erInput', {
                          defaultValue: '{{character}} minimum ER (%)',
                          character: characterKey,
                        })}
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          gap: 0.5,
                          height: 36,
                          px: { xs: 1, sm: 1.25 },
                          borderRadius: tokens.radius.control,
                          fontSize: 14,
                          fontWeight: 600,
                          color: 'text.secondary',
                          bgcolor: tokens.inset,
                          cursor: 'default',
                          ...numSx,
                          ...focusSx,
                        }}
                      >
                        <Box
                          component="span"
                          sx={{
                            ...type.label,
                            mr: 'auto',
                            display: { sm: 'none' },
                          }}
                        >
                          {t('teamOpt.kqm.erShort', 'ER')}
                        </Box>
                        {erUpdating ? '…' : (built ?? (text || KQM_ER_DEFAULT))}
                        <Box component="span" sx={type.label}>
                          %
                        </Box>
                      </Box>
                    </Tooltip>
                  ) : (
                    <Tooltip
                      arrow
                      title={
                        invalid
                          ? t('teamOpt.kqm.erInvalid', 'Enter 100 or more')
                          : ''
                      }
                    >
                      <TextField
                        size="small"
                        fullWidth
                        value={text}
                        error={invalid}
                        placeholder={`${KQM_ER_DEFAULT}`}
                        onChange={(e) => setEr(characterKey, e.target.value)}
                        inputProps={{
                          inputMode: 'decimal',
                          'aria-label': t('teamOpt.kqm.erInput', {
                            defaultValue: '{{character}} minimum ER (%)',
                            character: characterKey,
                          }),
                        }}
                        InputProps={{
                          startAdornment: (
                            <InputAdornment
                              position="start"
                              sx={{ display: { sm: 'none' } }}
                            >
                              <Box component="span" sx={type.label}>
                                {t('teamOpt.kqm.erShort', 'ER')}
                              </Box>
                            </InputAdornment>
                          ),
                          endAdornment: (
                            <InputAdornment position="end">%</InputAdornment>
                          ),
                        }}
                        sx={(theme) => ({
                          ...compactFieldSx,
                          '& .MuiInputBase-root': {
                            fontSize: 14,
                            px: { xs: 1, sm: 1.25 },
                          },
                          '& .MuiInputAdornment-positionStart': {
                            mr: { xs: 0.5, sm: 1 },
                          },
                          '& .MuiInputBase-input': {
                            py: 0.875,
                            textAlign: 'right',
                            ...numSx,
                          },
                          ...(missing && {
                            '& .MuiOutlinedInput-notchedOutline': {
                              borderColor: alpha(
                                theme.palette.warning.main,
                                0.55
                              ),
                            },
                          }),
                        })}
                      />
                    </Tooltip>
                  )}
                </Box>
              </Box>
            )
          })}
        </Box>
        <EnemyScopeContext.Provider value="kqm">
          <EnemySetup teamId={teamId} fight={fight} disabled={disabled} />
        </EnemyScopeContext.Provider>
      </Box>
      {/* what the builds may use: the weapon groups, and the drawers that choose one by one */}
      <KqmPool
        members={members}
        teamOpt={teamOpt}
        setTeamOpt={setTeamOpt}
        onWeapons={() => setTab(1)}
        onSets={() => setTab(2)}
      />
      <Drawer
        anchor="right"
        open={active && !disabled && tab !== 0}
        onClose={closePanel}
        PaperProps={{
          role: 'dialog',
          'aria-modal': true,
          'aria-label': panelTitle,
          sx: {
            width: { xs: '100%', md: 880 },
            maxWidth: '100%',
            bgcolor: tokens.panel,
            backgroundImage: 'none',
            borderLeft: hairline,
          },
        }}
      >
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            pl: { xs: 2, sm: 2.5 },
            pr: 1.25,
            minHeight: 60,
            borderBottom: hairline,
            flexShrink: 0,
          }}
        >
          <Typography
            component="h2"
            sx={{
              ...type.section,
              display: 'flex',
              alignItems: 'center',
              gap: 0.75,
              flex: 1,
              minWidth: 0,
            }}
          >
            {panelTitle}
            <InfoTooltipInline title={panelInfo} />
          </Typography>
          <IconButton
            onClick={closePanel}
            aria-label={t('teamOpt.editor.close', 'Close')}
            sx={{ ...quickSx, ...focusSx }}
          >
            <CloseIcon />
          </IconButton>
        </Box>
        <Box sx={{ p: { xs: 1.5, sm: 2.5 }, overflowY: 'auto', flex: 1 }}>
          {panelTab === 1 && (
            <>
              <KqmWeaponChooser
                embedded
                teamId={teamId}
                members={members}
                teamData={teamData}
                teamOpt={teamOpt}
                setTeamOpt={setTeamOpt}
                onOpenCalculator={() => setTab(3)}
                onClose={closePanel}
              />
            </>
          )}
          {panelTab === 2 && (
            <KqmSetChooser
              embedded
              teamId={teamId}
              members={members}
              teamData={teamData}
              teamOpt={teamOpt}
              setTeamOpt={setTeamOpt}
              onClose={closePanel}
            />
          )}
          {panelTab === 3 && (
            <KqmEnergyCalculator
              members={members}
              kqm={kqm}
              fromRotation={!!rotationEnergy}
              readOnly={automatic}
              mode={{
                automatic,
                onChange: (on) => (on ? toAuto() : toManual()),
              }}
              setFight={automatic ? setFight : undefined}
              settings={shownCalculator}
              setSettings={(update) => {
                setCalculatorDraft((previous) =>
                  update(teamCalculator(members, teamOpt, previous))
                )
                setCalculatorDirty(true)
              }}
            />
          )}
        </Box>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1.5,
            px: { xs: 2, sm: 2.5 },
            py: 1.5,
            borderTop: hairline,
            flexShrink: 0,
          }}
        >
          {panelTab === 3 ? (
            <>
              <Typography
                role="status"
                sx={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 12.5,
                  color: 'warning.main',
                }}
              >
                {calculatorEstimate.errors[0] ?? ''}
              </Typography>
              {automatic ? (
                <Button variant="contained" sx={giCtaSx} onClick={closePanel}>
                  {t('teamOpt.kqm.done', 'Done')}
                </Button>
              ) : (
                <Button
                  variant="contained"
                  sx={giCtaSx}
                  disabled={!!calculatorEstimate.errors.length}
                  onClick={applyCalculator}
                >
                  {t('teamOpt.kqm.calc.apply', 'Apply ER targets')}
                </Button>
              )}
            </>
          ) : (
            <>
              <Typography sx={{ ...type.label, ...numSx, flex: 1 }}>
                {panelTab === 1 ? weaponsLabel : setsLabel}
              </Typography>
              <Button variant="contained" sx={giCtaSx} onClick={closePanel}>
                {t('teamOpt.kqm.done', 'Done')}
              </Button>
            </>
          )}
        </Box>
      </Drawer>
    </Box>
  )
}

/** The build rules under the title, in one muted line (the full rule in its tooltip) */
function KqmAssumptions({
  talents,
  standard,
}: {
  talents: 9 | 10
  /** The artifact standard's name (Mixed when set per member) */
  standard: string
}) {
  const { t } = useTranslation('page_team')
  const labels = [
    t('teamOpt.kqm.ruleLevel', 'Lv. 90'),
    t('teamOpt.kqm.ruleConsDefaults', '4★ C6 · 5★ C0–C2'),
    t('teamOpt.kqm.ruleTalentsLevel', {
      defaultValue: 'Talents {{level}}/{{level}}/{{level}}',
      level: talents,
    }),
    t('teamOpt.kqm.ruleArtifactsStandard', {
      defaultValue: '+20 artifacts: {{standard}}',
      standard,
    }),
  ]
  return (
    <FieldLabel
      // (under the step's title, aligned with its text)
      sx={{ mt: 0.75, pl: '38px', lineHeight: 1.5 }}
      tip={t('teamOpt.kqm.subtitleConsTraveler', {
        defaultValue:
          'Standard KQM builds for this rotation: level 90; 4★ and the Traveler C6, standard 5★ C2, 5★ from the free constellation event C1, other 5★ C0 (each can be changed below); the talent levels set below; five +20 artifacts at the standard set below ({{standard}}).',
        standard,
      })}
    >
      {labels.join('  ·  ')}
    </FieldLabel>
  )
}

/**
 * What a KQM run is set up with, or was run with: each member's constellation and minimum ER,
 * the weapons and sets it compares, where its ER comes from. With `now`, what has changed since
 * is shown as it is now (→).
 */
/**
 * Whether the weapons a run compares were changed from KQM mode's own: the list (ticked or left
 * out) or a refinement
 */
function kqmWeaponsCustom(kqm: TeamOptKqm) {
  const excluded = kqmExcludedWeapons(kqm)
  const standard = new Set(kqmDefaultExcludedWeapons())
  const list =
    excluded.size !== standard.size ||
    [...excluded].some((key) => !standard.has(key))
  const refinements =
    (kqm.refinement5 ?? 1) !== 1 ||
    (kqm.refinement4 ?? 5) !== 5 ||
    (kqm.refinementStandard5 ?? 1) !== 1 ||
    (kqm.refinementBp ?? 1) !== 1 ||
    (kqm.refinementStandard4 ?? 5) !== 5 ||
    Object.keys(kqm.refinements ?? {}).length > 0
  const memberRestrictions =
    Object.keys(kqm.excludedWeaponMembers ?? {}).length > 0
  return list || refinements || memberRestrictions
}
/** Whether any artifact set was left out of a run's choice */
const kqmSetsCustom = (kqm: TeamOptKqm) => !!kqm.excludedSets?.length

export function KqmSetupSummary({
  members,
  settings,
  now,
  rotation,
  enemy,
  enemyNow,
  fight,
  er: runEr,
  sx,
}: {
  members: TeamOptMember[]
  settings: TeamOpt
  /** The run's ER: with Automatic ER, what its builds need (the setup's is an estimate) */
  er?: KqmResult['energyRecharge']
  /** The builds in the fight (a Stygian boss: how long they take to defeat it) */
  fight?: FightTeam
  /** The setup as it is now */
  now?: TeamOpt
  /** The enemy the run was for (absent: run before this was kept; a custom one's HP: now's) */
  enemy?: FightEnemy
  /** The team's enemy now, when it is not the same */
  enemyNow?: RunEnemy
  /** Its rotation's attacks: the written rotation as KQM played it, or the attacks entered */
  rotation?: 'played' | 'entered'
  sx?: SxProps<Theme>
}) {
  const { t } = useTranslation([
    'page_team',
    'weaponNames_gen',
    'artifactNames_gen',
  ])
  const { gender } = useDBMeta()
  const kqm = settings.kqm ?? defaultTeamOptKqm
  const nowKqm = now ? (now.kqm ?? defaultTeamOptKqm) : undefined
  const fromCalculator = kqm.energySource === 'calculator'
  const keys = members.map((m) => m.characterKey)
  // (members at different standards, in the run or now: each member's pill shows its own)
  const standardsMixed =
    kqmStandardsMixed(kqm, keys) ||
    (!!nowKqm && kqmStandardsMixed(nowKqm, keys))
  const standard = kqmStandardText(t, kqm, keys)
  const nowStandard = nowKqm && kqmStandardText(t, nowKqm, keys)
  /** What it is now, if that changed */
  const nowIs = (value: ReactNode) => (
    <Box component="span" sx={{ color: 'text.primary', fontWeight: 600 }}>
      <Box
        component="span"
        aria-hidden
        sx={{ color: 'text.secondary', fontWeight: 400 }}
      >
        {' → '}
      </Box>
      {value}
    </Box>
  )
  const item = { display: 'inline-flex', alignItems: 'center', gap: 0.75 }
  /** The weapons or sets: as KQM mode picks them, or changed by hand */
  const choiceLabel = (custom: boolean) =>
    custom
      ? t('teamOpt.kqm.custom', 'Custom')
      : t('teamOpt.kqm.default', 'Default')
  /** The ER targets: from the ER calculator, or typed in */
  const erLabel = (calculated: boolean) =>
    calculated
      ? t('teamOpt.kqm.erAuto', 'Auto-calculated')
      : t('teamOpt.kqm.custom', 'Custom')
  return (
    <Box
      sx={[
        {
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 2.5,
          rowGap: 1.25,
          ...numSx,
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {/* the members: each a pill, its constellation and the ER it was built to */}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
        {members.map(({ characterKey }) => {
          const cons = kqmMemberConstellation(characterKey, kqm)
          const nowCons = nowKqm && kqmMemberConstellation(characterKey, nowKqm)
          const er = kqmEnergyRequirement(kqm, characterKey)
          const nowEr = nowKqm && kqmEnergyRequirement(nowKqm, characterKey)
          const runMinimum =
            kqm.energySource === 'calculator'
              ? runEr?.[characterKey]?.minimum
              : undefined
          const shownEr =
            runMinimum !== undefined && Number.isFinite(runMinimum)
              ? +runMinimum.toFixed(1)
              : er
          const lockedWeapons = kqmLockedWeapons(characterKey, kqm)
          const lockedSets = kqmLockedSets(characterKey, kqm)
          const memberStandard = kqmMemberStandard(characterKey, kqm)
          const nowMemberStandard =
            nowKqm && kqmMemberStandard(characterKey, nowKqm)
          return (
            <SuspenseTooltip
              key={characterKey}
              arrow
              title={
                <>
                  <CharacterName characterKey={characterKey} gender={gender} />
                  {`: C${cons}, ${t('teamOpt.kqm.minEr', 'Min ER')} ${shownEr}%`}
                  {standardsMixed && `, ${kqmStandardName(t, memberStandard)}`}
                  {lockedWeapons &&
                    `, ${lockedWeapons.map((w) => `${t(`weaponNames_gen:${w.key}`, w.key)} R${w.refinement}`).join(' / ')} (${t('teamOpt.kqm.weaponLocked', 'Weapon locked')})`}
                  {lockedSets &&
                    `, ${lockedSets.map((k) => t(`artifactNames_gen:${k}`, k)).join(' / ')} (${t('teamOpt.kqm.setsLocked', 'Sets locked')})`}
                </>
              }
            >
              <Box
                component="span"
                sx={{
                  ...item,
                  gap: 0.75,
                  height: 32,
                  pl: 0.375,
                  pr: 1.25,
                  borderRadius: 999,
                  bgcolor: alpha(giTokens.parchment, 0.035),
                  boxShadow: `inset 0 0 0 1px ${tokens.hairline}`,
                  fontSize: 13,
                }}
              >
                <MemberAvatar characterKey={characterKey} size={24} />
                <Box
                  component="span"
                  sx={{ color: 'text.primary', fontWeight: 650 }}
                >
                  C{cons}
                </Box>
                {nowCons !== undefined &&
                  nowCons !== cons &&
                  nowIs(`C${nowCons}`)}
                <Box component="span" sx={{ color: 'text.secondary' }}>
                  {shownEr}% {t('teamOpt.kqm.erShort', 'ER')}
                </Box>
                {nowKqm && nowEr !== er && nowIs(`${nowEr}%`)}
                {standardsMixed &&
                  nowMemberStandard !== undefined &&
                  nowMemberStandard !== memberStandard &&
                  nowIs(kqmStandardName(t, nowMemberStandard))}
                {(lockedWeapons || lockedSets) && (
                  <LockOutlinedIcon
                    aria-label={t('teamOpt.kqm.locked', 'Locked')}
                    sx={{ fontSize: 14, color: 'primary.main', ml: -0.25 }}
                  />
                )}
              </Box>
            </SuspenseTooltip>
          )
        })}
      </Box>
      {/* the run's settings: small labelled figures, hairlines between them */}
      <Box
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'stretch',
          rowGap: 1,
          '& > *': { px: 1.75, borderLeft: `1px solid ${tokens.hairline}` },
          '& > *:first-of-type': { pl: { xs: 0, md: 1.75 } },
          '@media (max-width: 899.95px)': {
            '& > *:first-of-type': { borderLeft: 0 },
          },
        }}
      >
        <SpecStat label={t('teamOpt.kqm.search', 'Search')}>
          {kqm.fullSearch
            ? t('teamOpt.kqm.searchFull', 'Full')
            : t('teamOpt.kqm.searchQuick', 'Quick')}
          {nowKqm &&
            !!nowKqm.fullSearch !== !!kqm.fullSearch &&
            nowIs(
              nowKqm.fullSearch
                ? t('teamOpt.kqm.searchFull', 'Full')
                : t('teamOpt.kqm.searchQuick', 'Quick')
            )}
        </SpecStat>
        <SpecStat label={t('teamOpt.kqm.talents', 'Talents')}>
          {`${kqmTalentLevel(kqm)}/${kqmTalentLevel(kqm)}/${kqmTalentLevel(kqm)}`}
          {nowKqm &&
            kqmTalentLevel(nowKqm) !== kqmTalentLevel(kqm) &&
            nowIs(
              `${kqmTalentLevel(nowKqm)}/${kqmTalentLevel(nowKqm)}/${kqmTalentLevel(nowKqm)}`
            )}
        </SpecStat>
        <SpecStat label={t('teamOpt.kqm.artifactsLabel', 'Artifacts')}>
          {standard}
          {nowStandard && nowStandard !== standard && nowIs(nowStandard)}
        </SpecStat>
        <SpecStat label={t('teamOpt.kqm.weaponsLabel', 'Weapons')}>
          {choiceLabel(kqmWeaponsCustom(kqm))}
          {nowKqm &&
            kqmWeaponsCustom(nowKqm) !== kqmWeaponsCustom(kqm) &&
            nowIs(choiceLabel(kqmWeaponsCustom(nowKqm)))}
        </SpecStat>
        <SpecStat label={t('teamOpt.kqm.setsLabel', 'Artifact sets')}>
          {choiceLabel(kqmSetsCustom(kqm))}
          {nowKqm &&
            kqmSetsCustom(nowKqm) !== kqmSetsCustom(kqm) &&
            nowIs(choiceLabel(kqmSetsCustom(nowKqm)))}
        </SpecStat>
        <SpecStat label={t('teamOpt.kqm.erLabel', 'ER target')}>
          {erLabel(fromCalculator)}
          {nowKqm &&
            nowKqm.energySource !== kqm.energySource &&
            nowIs(erLabel(nowKqm.energySource === 'calculator'))}
        </SpecStat>
        {enemy && (
          <SpecStat label={t('teamOpt.enemy.label', 'Enemy')}>
            <EnemySummary enemy={enemy} />
            <EnemyDefeatTime enemy={enemy} team={fight} />
            {enemyNow && <EnemyChange was={enemy} now={enemyNow} />}
          </SpecStat>
        )}
        {rotation === 'played' && (
          <Tooltip
            arrow
            title={t(
              'teamOpt.kqm.rotationPlayedTip',
              'The written rotation played for these builds: at these constellations, with their weapons and artifact sets, counting the rotations chosen beside it (Steady DPS unless you chose others).'
            )}
          >
            <Box sx={{ display: 'grid', cursor: 'help' }}>
              <SpecStat label={t('teamOpt.kqm.rotationLabel', 'Rotation')}>
                {t(
                  'teamOpt.kqm.rotationPlayedValue',
                  'Played for these builds'
                )}
              </SpecStat>
            </Box>
          </Tooltip>
        )}
      </Box>
    </Box>
  )
}

/** One of the run's settings: a small label over its value */
function SpecStat({
  label,
  children,
}: {
  label: ReactNode
  children: ReactNode
}) {
  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        alignContent: 'start',
        gap: 0.25,
        minWidth: 0,
      }}
    >
      <Typography
        component="span"
        sx={{
          fontSize: 11.5,
          fontWeight: 500,
          color: 'text.secondary',
          lineHeight: 1.2,
        }}
      >
        {label}
      </Typography>
      <Typography
        component="span"
        sx={{
          fontSize: 13.5,
          fontWeight: 650,
          lineHeight: 1.3,
          display: 'inline-flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 0.75,
          rowGap: 0.25,
          minHeight: 22,
          overflowWrap: 'anywhere',
          ...numSx,
        }}
      >
        {children}
      </Typography>
    </Box>
  )
}

/**
 * What to know about the run, as chips at the bar's right: the waits a rotation keeps hitting, the
 * rotation or the setup changed since
 */
function KqmRunNotes({
  stalls,
  rotationChanged,
  stale,
}: {
  stalls?: { label: string; seconds: number }[]
  rotationChanged?: boolean
  stale?: boolean
}) {
  const { t } = useTranslation('page_team')
  const { palette } = useTheme()
  const warn = palette.warning.main
  const quiet = palette.text.secondary
  const chip = (tone: string) => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.625,
    height: 28,
    px: 1.25,
    borderRadius: 999,
    fontSize: 12.5,
    fontWeight: 600,
    color: tone,
    bgcolor: alpha(tone, 0.1),
    boxShadow: `inset 0 0 0 1px ${alpha(tone, 0.28)}`,
    whiteSpace: 'nowrap',
  })
  return (
    <>
      {!!stalls?.length && (
        <Tooltip
          arrow
          title={
            <Box>
              {t(
                'teamOpt.kqm.stallsTip',
                'Played several times in a row, the rotation reaches these before they are ready again, and waits each time (its time and DPS include the wait). Write them with a ? to use them only when ready ("Sucrose N1 E? D"), or use something else there (a Charged Attack).'
              )}
              {stalls.map(({ label, seconds }) => (
                <Box key={label} sx={{ mt: 0.5, ...numSx }}>
                  {stallLabel(label)}: {seconds.toFixed(1)} s
                </Box>
              ))}
            </Box>
          }
        >
          <Box
            component="span"
            sx={{ ...chip(warn), cursor: 'help', ...numSx }}
          >
            <WarningAmberRoundedIcon sx={{ fontSize: 15 }} />
            {t('teamOpt.kqm.stalls', {
              defaultValue: 'Waits {{seconds}} s per rotation',
              seconds: stalls.reduce((n, s) => n + s.seconds, 0).toFixed(1),
            })}
          </Box>
        </Tooltip>
      )}
      {rotationChanged && (
        <Box component="span" sx={chip(quiet)}>
          <HistoryRoundedIcon sx={{ fontSize: 15 }} />
          {t('teamOpt.kqm.rotationChanged', 'Rotation changed')}
        </Box>
      )}
      {stale && (
        <Box component="span" role="status" sx={chip(quiet)}>
          <HistoryRoundedIcon sx={{ fontSize: 15 }} />
          {t('teamOpt.kqm.staleShort', 'Setup changed. Run again to refresh.')}
        </Box>
      )}
    </>
  )
}
/** A wait's label: `<member> <action>` (the member's name, then the action) or `swap <member>` */
function StallLabel({ label }: { label: string }) {
  const { t } = useTranslation('page_team')
  const { gender } = useDBMeta()
  const [first, ...rest] = label.split(' ')
  const swap = first === 'swap'
  const characterKey = (swap ? rest[0] : first) as CharacterKey
  return (
    <>
      {swap && `${t('teamOpt.kqm.stallSwap', 'swap to')} `}
      <CharacterName characterKey={characterKey} gender={gender} />
      {!swap && ` ${rest.join(' ')}`}
    </>
  )
}
const stallLabel = (label: string) => <StallLabel label={label} />

/** A member's KQM constellation: the standard one (marked) or any other, C0–C6 */
function KqmConstellationSelect({
  value,
  standard,
  disabled,
  characterKey,
  onChange,
}: {
  value: number
  standard: number
  disabled?: boolean
  characterKey: CharacterKey
  onChange: (value: number) => void
}) {
  const { t } = useTranslation('page_team')
  return (
    <Select
      size="small"
      fullWidth
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value))}
      inputProps={{
        'aria-label': t('teamOpt.kqm.consLabel', {
          defaultValue: '{{character}} constellation',
          character: characterKey,
        }),
      }}
      renderValue={(v) => (
        <Box
          component="span"
          key={v}
          sx={{
            display: 'inline-block',
            '@keyframes kqmConsPop': {
              from: { transform: 'scale(.7)', opacity: 0.4 },
              to: { transform: 'none', opacity: 1 },
            },
            animation: `kqmConsPop .26s ${ease.spring} backwards`,
            [reducedMotion]: { animation: 'none' },
          }}
        >
          C{v}
        </Box>
      )}
      MenuProps={{ PaperProps: { sx: { minWidth: 180 } } }}
      sx={(theme) => ({
        ...compactFieldSx,
        // (another constellation than the standard one: an edited value)
        ...(value !== standard && {
          color: 'primary.main',
          '& .MuiOutlinedInput-notchedOutline': {
            borderColor: alpha(theme.palette.primary.main, 0.6),
          },
        }),
      })}
    >
      {[0, 1, 2, 3, 4, 5, 6].map((c) => (
        <MenuItem key={c} value={c} sx={numSx}>
          C{c}
          {c === standard && (
            <Box component="span" sx={{ ...type.label, ml: 'auto', pl: 2 }}>
              {t('teamOpt.kqm.consStandard', 'KQM standard')}
            </Box>
          )}
        </MenuItem>
      ))}
    </Select>
  )
}

/** A figure's place in a run's progress line: as wide as it gets, so the line does not move */
const metaSlot = (minWidth: string) =>
  ({ display: 'inline-block', minWidth, textAlign: 'end' }) as const

const compactCount = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
})

/**
 * A KQM run's progress in the run bar: the round, the member and what is being searched for it
 * (weapons, then artifacts), then the rankings; the members done; the estimated progress line
 */
export function KqmProgress({
  teamId,
  members,
  startTime,
}: {
  teamId: string
  members: CharacterKey[]
  startTime: number
}) {
  const { t } = useTranslation('page_team')
  const { gender } = useDBMeta()
  const step = useKqmProgress(teamId)
  const progress = step?.progress ?? 0
  const ranking = step?.phase === 'ranking'
  const at = step ? members.indexOf(step.characterKey) : -1
  useTitlePrefix(`⏳ ${Math.round(progress * 100)}%`)
  const memberState = (i: number) =>
    !step
      ? 'pending'
      : ranking
        ? i < step.step
          ? 'done'
          : 'pending'
        : i < at
          ? 'done'
          : i === at
            ? 'current'
            : 'pending'
  const color = useElementColor(
    step && !ranking ? step.characterKey : undefined
  )
  const counts =
    step?.total !== undefined && step.total > 0
      ? ` ${Math.min(step.done ?? 0, step.total)}/${step.total}`
      : ''
  const what = !step
    ? t('teamOpt.kqm.progress.start', 'Building the team')
    : ranking
      ? `${t('teamOpt.kqm.progress.ranking', 'Ranking sets and weapons')}${counts}`
      : step.stage === 'artifacts'
        ? `${t('teamOpt.kqm.progress.artifacts', 'searching artifacts')}${counts}`
        : `${t('teamOpt.kqm.progress.weapons', 'trying weapons')}${counts}`
  return (
    <>
      {/* the searched member's colour, glowing in from the bar's edge */}
      <Box
        key={step && !ranking ? step.characterKey : ''}
        aria-hidden
        sx={{
          position: 'absolute',
          inset: 0,
          zIndex: -1,
          pointerEvents: 'none',
          background: `radial-gradient(90% 160% at 0% 50%, ${alpha(color, 0.13)}, transparent 60%)`,
          '@keyframes runGlowIn': { from: { opacity: 0 }, to: { opacity: 1 } },
          animation: 'runGlowIn .6s ease both',
          [reducedMotion]: { animation: 'none' },
        }}
      />
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1.25,
          minWidth: 0,
          flexGrow: 1,
        }}
        role="status"
        aria-live="polite"
      >
        <Box sx={{ display: { xs: 'none', sm: 'flex' } }}>
          <RunMembers
            members={members.map((characterKey, i) => ({
              characterKey,
              state: memberState(i),
            }))}
          />
        </Box>
        {step && !ranking && (
          <Box sx={{ display: { xs: 'flex', sm: 'none' }, flexShrink: 0 }}>
            <RunMembers
              members={[{ characterKey: step.characterKey, state: 'current' }]}
              size={24}
            />
          </Box>
        )}
        <Typography noWrap sx={{ ...type.body, ...numSx, minWidth: 0 }}>
          {step && !ranking && (
            <>
              <Box component="span" sx={{ fontWeight: 600 }}>
                {step.improving
                  ? t('teamOpt.kqm.progress.improving', 'Improving')
                  : t('teamOpt.kqm.progress.round', {
                      defaultValue: 'Round {{round}}',
                      round: step.round,
                    })}
                {' · '}
                <CharacterName
                  characterKey={step.characterKey}
                  gender={gender}
                />
              </Box>
              {' · '}
            </>
          )}
          <Box
            component="span"
            sx={{ fontWeight: ranking || !step ? 600 : 400 }}
          >
            {what}
          </Box>
        </Typography>
        <Tooltip
          title={t('teamOpt.kqm.progress.tried', {
            defaultValue: '{{count}} builds tried',
            count: step?.tried ?? 0,
          })}
        >
          <Box
            component="span"
            sx={{
              ...type.label,
              ...numSx,
              flexShrink: 0,
              ml: 'auto',
              pl: 1,
              whiteSpace: 'nowrap',
            }}
          >
            <Box component="span" sx={metaSlot('4ch')}>
              <AnimatedNumber
                value={Math.round(progress * 100)}
                duration={450}
                reserve="end"
                format={(v) => `${Math.round(v)}%`}
              />
            </Box>
            <Box
              component="span"
              sx={{ display: { xs: 'none', md: 'inline' } }}
            >
              {' · '}
              <Box component="span" sx={metaSlot('12ch')}>
                <AnimatedNumber
                  value={step?.tried ?? 0}
                  duration={450}
                  reserve="end"
                  format={(v) =>
                    t('teamOpt.kqm.progress.builds', {
                      defaultValue: '{{n}} builds',
                      n: compactCount.format(v),
                      count: Math.round(v),
                    })
                  }
                />
              </Box>
            </Box>
            {' · '}
            <Box component="span" sx={metaSlot('4ch')}>
              <Elapsed
                startTime={startTime}
                format={(seconds) => `${seconds} s`}
              />
            </Box>
          </Box>
        </Tooltip>
      </Box>
      <ProgressBeam value={progress} color={color} />
    </>
  )
}

/** A compact team overview; the selected member is explored in a single inspector. */
/** A member's Energy Recharge as a tag: amber below its requirement (the requirement on hover) */
function ErTag({ er }: { er: { value: number; minimum: number } }) {
  const { t } = useTranslation('page_team')
  const short = er.value + 1e-6 < er.minimum
  const label = t('teamOpt.kqm.erResult', {
    defaultValue: 'ER {{value}}% / {{minimum}}% required',
    value: +er.value.toFixed(1),
    minimum: +er.minimum.toFixed(1),
  })
  return (
    <Tooltip arrow title={label}>
      <Box
        component="span"
        aria-label={label}
        sx={(theme) => erPillSx(theme, short ? 'short' : 'met')}
      >
        <StatIcon statKey="enerRech_" />
        {t('teamOpt.kqm.erShort', {
          defaultValue: 'ER {{value}}%',
          value: er.value.toFixed(0),
        })}
      </Box>
    </Tooltip>
  )
}

function ConstellationPill({ value }: { value: number }) {
  return <ConsBadge value={value} />
}

/**
 * Above preliminary results: they are the run's best so far, not final (with its progress), and
 * once its result replaces them, a moment, that they are final. Its own component: the progress
 * redraws it, not the results.
 */
function KqmPreliminary({ teamId, final }: { teamId: string; final: boolean }) {
  const { t } = useTranslation('page_team')
  const step = useKqmProgress(teamId)
  const progress = step?.progress ?? 0
  const tone = final ? 'success.main' : tokens.gold
  return (
    <Box
      role="status"
      aria-live="polite"
      sx={{
        position: 'relative',
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        mb: 2,
        px: 1.5,
        py: 1,
        borderRadius: tokens.radius.inset,
        border: '1px solid',
        borderColor: final
          ? (theme) => alpha(theme.palette.success.main, 0.4)
          : alpha(tokens.gold, 0.45),
        bgcolor: final
          ? (theme) => alpha(theme.palette.success.main, 0.08)
          : alpha(tokens.gold, 0.08),
        transition: 'border-color .5s, background-color .5s',
        // the builds settling: a light sweeps across once
        ...(final && {
          '&::after': {
            content: '""',
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            background: (theme) =>
              `linear-gradient(100deg, transparent 30%, ${alpha(theme.palette.success.main, 0.28)} 50%, transparent 70%)`,
            backgroundSize: '260% 100%',
            animation: 'kqmSettled .9s cubic-bezier(.3,.6,.3,1) both',
          },
          '@keyframes kqmSettled': {
            from: { backgroundPosition: '130% 0', opacity: 1 },
            to: { backgroundPosition: '-30% 0', opacity: 0 },
          },
          [reducedMotion]: { '&::after': { display: 'none' } },
        }),
      }}
    >
      {final ? (
        <DrawnCheck size={18} />
      ) : (
        <CircularProgress size={14} thickness={5} sx={{ color: tone }} />
      )}
      <Typography sx={{ ...type.body, fontWeight: 600, color: tone }}>
        {final
          ? t('teamOpt.kqm.finalBuilds', 'Final builds')
          : t('teamOpt.kqm.preliminary', 'Preliminary builds')}
      </Typography>
      {!final && (
        <>
          <Typography sx={type.label}>
            {t('teamOpt.kqm.stillImproving', 'still improving')}
          </Typography>
          <InfoTooltipInline
            title={t(
              'teamOpt.kqm.preliminaryTip',
              'The best builds found so far. The run is still trying better weapons, sets and teammates’ builds: the figures, builds and rankings here can still change, and update when it finds better ones.'
            )}
          />
          <Typography sx={{ ...type.label, ...numSx, ml: 'auto' }}>
            <AnimatedNumber
              value={Math.round(progress * 100)}
              duration={450}
              reserve="end"
              format={(v) => `${Math.round(v)}%`}
            />
          </Typography>
          <ProgressBeam value={progress} color={tokens.gold} />
        </>
      )}
    </Box>
  )
}

export function KqmResults({
  teamId,
  runSettings,
  members,
  result,
  seconds,
  rotationTime,
  stale,
  now,
  setup,
  rotation,
  stalls,
  running,
  improving,
  fresh,
  onDiscard,
  actions,
  onCompareInvestments,
  onView,
  teamData,
  timeline,
  enemy,
  enemyNow,
  applications,
}: {
  teamId: string
  runSettings: TeamOpt
  /** The written rotation's element applications per second (a Stygian boss's mechanics) */
  applications?: FightApplications
  /** The enemy it was found for (absent: found before this was kept) */
  enemy?: RunEnemy
  /** The team's enemy now, when it is not the same */
  enemyNow?: RunEnemy
  /** Under the results: the written rotation's timeline as these builds play it */
  timeline?: ReactNode
  /** The members' data: only which element each attack deals (the damage share by element) */
  teamData?: TeamData
  /** The setup as it is now (what changed since the run is shown) */
  now?: TeamOpt
  /** The setup as it was set for the run (`runSettings` has the rotation it played) */
  setup?: TeamOpt
  /** The rotation's attacks: the written rotation as KQM played it, or the attacks entered */
  rotation?: 'played' | 'entered'
  /** What each rotation waited for to be ready, played as KQM plays it */
  stalls?: { label: string; seconds: number }[]
  members: TeamOptMember[]
  result: KqmResult
  seconds: number
  rotationTime?: number
  stale?: boolean
  running?: boolean
  /** The run's builds so far: it is still looking for better ones (its members can be viewed) */
  improving?: boolean
  /** Just found: its figures count up and a light sweeps it as it appears */
  fresh?: boolean
  onDiscard: () => void
  /** More actions beside Share (the team's versions) */
  actions?: ReactNode
  /** Scroll to / focus the interactive Investment comparison panel */
  onCompareInvestments?: () => void
  /** The builds shown now: the run's, or the team with other equipment picked here */
  onView?: (view: KqmResult) => void
}) {
  const { t } = useTranslation('page_team')
  const { gender } = useDBMeta()
  const database = useDatabase()
  const team = useTeam(teamId)
  const kqmTeam = useMemo(() => team && kqmEnemyTeam(team), [team])
  const [shown, setShown] = useState<CharacterKey | undefined>(
    result.optimized[0]
  )
  // (as it first shows: later builds of the same run roll from the figures shown)
  const [reveal] = useState(!!fresh)
  // Fight settings follow the live enemy while it takes the same damage.
  const fightEnemy = useMemo(
    () => (enemy && kqmTeam && sameRunEnemy(enemy, kqmTeam) ? kqmTeam : enemy),
    [enemy, kqmTeam]
  )
  const opening = startsWithoutEnergy(fightEnemy)
    ? applications?.opening
    : undefined
  // the builds in the Moongecko's Radiant Cocoon and Disentangled, when the run's enemy is it
  const cocoonSettings = useMemo(
    () =>
      enemy && (appliedStygianPreset(enemy) || opening)
        ? (() => {
            const overrides = kqmTeamOverrides(
              database,
              teamId,
              runSettings,
              result
            )
            return {
              ...overrides,
              arts: overrides.arts ?? {},
              attacks: runSettings.attacks,
            }
          })()
        : undefined,
    [enemy, opening, database, teamId, runSettings, result]
  )
  const moongecko =
    !!enemy && appliedStygianPreset(enemy)?.boss.id === MOONGECKO_BOSS
  const cocoon = useCocoonEvaluations(teamId, cocoonSettings, {
    cocoon: moongecko,
    opening: opening?.attacks,
  })
  const compared =
    shown && result.optimized.includes(shown) ? shown : result.optimized[0]
  // (the member tiles' icons a size smaller on a phone)
  const theme = useTheme()
  const narrow = useMediaQuery(theme.breakpoints.down('sm'))
  // other equipment picked in the inspector: the team as it plays with it (the figures above follow)
  const [comparing, setComparing] = useState<KqmResult>()
  // a top team picked: its inspector compares on the run's own team (not on other picks), while
  // the figures shown stay until its team is worked out
  const [fromRun, setFromRun] = useState(false)
  const showView = useCallback((next: KqmResult | undefined) => {
    setFromRun(false)
    setComparing(next)
  }, [])
  // (a new run starts from its own builds)
  useEffect(() => setComparing(undefined), [result])
  const view = comparing ?? result
  const dataEnemy = team?.enemyOverride
  const fight = useMemo(
    () =>
      // (the Moongecko's fight needs its cocoon evaluations: no estimate without them)
      enemy && (!moongecko || cocoon)
        ? fightTeamOf({
            members: members.map((m) => m.characterKey),
            evaluation: result.after,
            attacks: runSettings.attacks,
            teamData,
            rotationTime,
            enemyOverride: enemy.enemyOverride,
            dataEnemy,
            applications,
            cocoon,
          })
        : undefined,
    [
      enemy,
      moongecko,
      members,
      result.after,
      runSettings.attacks,
      teamData,
      rotationTime,
      dataEnemy,
      applications,
      cocoon,
    ]
  )
  useEffect(() => onView?.(view), [onView, view])
  // a top team picked: its member's equipment, as picked in the inspector (the others the run's)
  const [picked, setPicked] = useState(0)
  const pickTeam = (option: KqmTeamOption) => {
    setKqmPicks(
      result,
      option.changed ? { [option.changed]: option.builds[option.changed]! } : {}
    )
    setFromRun(true)
    if (option.changed) setShown(option.changed)
    // (the inspector reads the picks when it opens: open it again)
    setPicked((n) => n + 1)
  }
  const accents = useMemo(
    () => memberAccents(members.map((m) => m.characterKey)),
    [members]
  )
  // (largest damage first: the first gets the large tile)
  const ordered = useMemo(
    () =>
      [...members].sort(
        (a, b) =>
          (view.after.members[b.characterKey] ?? 0) -
          (view.after.members[a.characterKey] ?? 0)
      ),
    [members, view.after.members]
  )
  // a member's stats window, as Team optimize's (its build's pieces and final stats with the
  // builds shown), worked out once it opens
  const [statsOf, setStatsOf] = useState<CharacterKey>()
  // (deferred: the window opens at once, the builds' overrides are made in the render after)
  const statsOpen = useDeferredValue(statsOf !== undefined)
  const statsOverrides = useMemo(
    () =>
      statsOpen
        ? kqmTeamOverrides(database, teamId, runSettings, view)
        : undefined,
    [statsOpen, database, teamId, runSettings, view]
  )
  const statsDetails = useOverrideDetails(
    teamId,
    statsOverrides,
    view.played?.attacks ?? runSettings.attacks,
    statsOpen
  )
  const unit = rotationTime
    ? t('teamOpt.kqm.dpsUnit', 'DPS')
    : t('teamOpt.kqm.dmgUnit', 'DMG')
  // the layout (the player's choice, the same as Team optimize's): compact and the sheet put the
  // figure on one line across the row
  const [resultView] = useResultView()
  const compact = resultView === 'compact'
  const sheet = resultView === 'sheet'
  const wide = compact || sheet
  // the run's result replacing its preliminary builds: said for a moment, then the note folds away.
  // (decided while rendering: decided in an effect, the note left for a frame and the results
  // jumped up and back)
  const [banner, setBanner] = useState<'improving' | 'final'>()
  const [wasImproving, setWasImproving] = useState(false)
  if (!!improving !== wasImproving) {
    setWasImproving(!!improving)
    setBanner(improving ? 'improving' : wasImproving ? 'final' : undefined)
  }
  useEffect(() => {
    if (banner !== 'final') return undefined
    const id = setTimeout(() => setBanner(undefined), 4000)
    return () => clearTimeout(id)
  }, [banner])
  return (
    <Box
      id={`kqm-results-${teamId}`}
      sx={{
        p: { xs: 1, sm: 2 },
        scrollMarginTop: 88,
        containerType: 'inline-size',
      }}
    >
      {/* the team's result, and what to do with it */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          columnGap: 2,
          rowGap: 1.5,
          flexWrap: 'wrap',
          mb: 2,
        }}
      >
        <Box sx={{ flex: '1 1 240px', minWidth: 0 }}>
          <StepTitle step={3} result>
            {t('teamOpt.kqm.teamBuilds', 'Team builds')}
          </StepTitle>
        </Box>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 1,
            ml: 'auto',
          }}
        >
          <ResultLayoutSwitch />
          {actions}
          {onCompareInvestments && (
            <Tooltip
              arrow
              title={t(
                'teamOpt.invest.jumpTip',
                'Compare pull budgets across constellations, signature refinements, and conditional rotations'
              )}
            >
              <span>
                <Button
                  variant="outlined"
                  color="inherit"
                  disabled={running}
                  startIcon={<TrendingUpRoundedIcon sx={{ fontSize: 18 }} />}
                  onClick={onCompareInvestments}
                  sx={{
                    height: 40,
                    px: 1.75,
                    borderRadius: 999,
                    textTransform: 'none',
                    fontSize: 13.5,
                    fontWeight: 600,
                    borderColor: tokens.hairlineStrong,
                    color: 'text.primary',
                    bgcolor: alpha(giTokens.parchment, 0.04),
                    ...quickSx,
                    ...focusSx,
                    '&:hover': {
                      borderColor: alpha(giTokens.parchment, 0.28),
                      bgcolor: alpha(giTokens.parchment, 0.06),
                    },
                  }}
                >
                  {t('teamOpt.invest.buttonShort', 'Investments')}
                </Button>
              </span>
            </Tooltip>
          )}
          <KqmShareMenu
            teamId={teamId}
            result={result}
            shown={view}
            setup={setup ?? runSettings}
            members={members}
            characterKey={compared}
            rotationTime={rotationTime}
            disabled={running || stale}
          />
          <Tooltip arrow title={t('teamOpt.result.discard', 'Discard')}>
            <span>
              <IconButton
                size="small"
                disabled={running}
                onClick={onDiscard}
                aria-label={t('teamOpt.result.discard', 'Discard')}
                sx={{ ...quickSx, ...focusSx }}
              >
                <CloseIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </Tooltip>
        </Box>
      </Box>
      {/* while the run improves on them: these are not final; then, a moment, that they are (under
          the step's title, which leads the step as the others do) */}
      <Collapse in={!!banner} timeout={320} unmountOnExit>
        <KqmPreliminary teamId={teamId} final={banner !== 'improving'} />
      </Collapse>
      {/* the result as a bento: the figure and who deals it, then one tile per member (the
          largest damage first, large): pick whose build to inspect */}
      <BentoGrid members={members.length} accents={accents}>
        <Box
          className={wide ? 'bento-hero bento-full' : 'bento-hero'}
          sx={{
            ...tileSx,
            ...tileInSx,
            ...(reveal && sheenOnceSx),
            display: 'flex',
            flexDirection: 'column',
            gap: 2.5,
            p: wide ? { xs: 2, sm: 2.5 } : { xs: 2, sm: 3 },
          }}
        >
          <Box>
            {/* the headline figure */}
            <Typography component="p" sx={capsLabelSx}>
              {improving
                ? rotationTime
                  ? t('teamOpt.kqm.teamDpsSoFar', 'team DPS so far')
                  : t('teamOpt.kqm.teamDmgSoFar', 'team DMG so far')
                : rotationTime
                  ? t('teamOpt.kqm.teamDps', 'team DPS')
                  : t('teamOpt.kqm.teamDmg', 'team DMG')}
            </Typography>
            <Box
              sx={{
                display: 'flex',
                alignItems: 'baseline',
                columnGap: 1.5,
                rowGap: 0.25,
                mt: 1,
                flexWrap: 'wrap',
              }}
            >
              <Typography
                sx={{
                  ...numSx,
                  fontSize: wide ? { xs: 30, sm: 34 } : { xs: 36, sm: 46 },
                  fontWeight: 700,
                  letterSpacing: '-0.045em',
                  lineHeight: 1,
                }}
              >
                <AnimatedNumber
                  value={view.after.total}
                  from={reveal ? 0 : undefined}
                  duration={reveal ? 900 : 600}
                  reserve="start"
                  format={(v) => formatRateFull(v, rotationTime)}
                />
              </Typography>
              {comparing && (
                <Tooltip
                  arrow
                  title={t('teamOpt.kqm.vsBestTip', {
                    defaultValue: 'The run’s best builds: {{total}}',
                    total: formatRateFull(result.after.total, rotationTime),
                  })}
                >
                  <Typography
                    sx={{
                      ...type.label,
                      ...numSx,
                      cursor: 'help',
                      color:
                        comparing.after.total >= result.after.total
                          ? 'success.main'
                          : 'text.secondary',
                    }}
                  >
                    {t('teamOpt.kqm.vsBest', {
                      defaultValue: '{{diff}} vs best',
                      diff: `${comparing.after.total >= result.after.total ? '+' : '−'}${Math.abs((comparing.after.total / result.after.total - 1) * 100).toFixed(1)}%`,
                    })}
                  </Typography>
                </Tooltip>
              )}
            </Box>
          </Box>
          {!wide && (
            <TeamShareRows
              members={members.map((m) => m.characterKey)}
              damage={view.after.members}
              total={view.after.total}
              accents={accents}
            />
          )}
        </Box>
        {sheet && (
          <KqmSheet
            teamId={teamId}
            members={members}
            view={view}
            result={result}
            setup={setup ?? runSettings}
            enemy={enemy}
            rotationTime={rotationTime}
            selected={compared}
            onSelect={(ck) => startTransition(() => setShown(ck))}
            disabled={running && !improving}
          />
        )}
        <Box
          role="tablist"
          aria-label={t('teamOpt.kqm.teamBuilds', 'Team builds')}
          sx={{ display: sheet ? 'none' : 'contents' }}
        >
          {(compact ? members : ordered).map(({ characterKey }, i) => {
            // (with the equipment picked in the inspector, when it is not the run's)
            const build = view.builds[characterKey]
            const er = view.energyRecharge[characterKey]
            const share =
              view.after.total > 0
                ? (view.after.members[characterKey] ?? 0) / view.after.total
                : 0
            const selected = compared === characterKey
            const variant = compact ? 'compact' : i === 0 ? 'carry' : 'support'
            const carry = variant === 'carry'
            const strip = tileStrip(variant)
            const tags = (
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  columnGap: 0.625,
                  rowGap: 0.5,
                  mt: 0.625,
                }}
              >
                <ConstellationPill
                  value={result.constellations[characterKey] ?? 0}
                />
                {er && <ErTag er={er} />}
                {!build && (
                  <Typography
                    sx={{ ...type.label, fontSize: 12, lineHeight: 1.4 }}
                  >
                    {t('teamOpt.result.kept', 'Kept')}
                  </Typography>
                )}
              </Box>
            )
            const dps = (
              <AnimatedNumber
                value={view.after.members[characterKey] ?? Number.NaN}
                from={reveal ? 0 : undefined}
                duration={reveal ? 900 : 600}
                reserve="end"
                format={(v) => formatRateShort(v, rotationTime)}
              />
            )
            const disabled = !build || (running && !improving)
            return (
              <Box
                key={characterKey}
                role="presentation"
                className={`bento-member bento-${variant}`}
                data-member={characterKey}
                sx={(theme) => ({
                  ...memberTileSx(theme, selected, 120 + i * 80),
                  display: 'flex',
                  flexDirection: 'column',
                  ...(disabled && { opacity: build ? 0.6 : 0.5 }),
                  // (its View stats, a pill in the corner, rises on hover or focus only, taking
                  // no room: a picture of the tiles stays clean; a touch screen shows it on the
                  // tile tapped)
                  '& .tile-stats': {
                    opacity: 0,
                    transform: 'translateY(6px)',
                    pointerEvents: 'none',
                    transition: `opacity .18s, transform .22s ${ease.silk}`,
                  },
                  '&:hover .tile-stats, &:focus-within .tile-stats': {
                    opacity: 1,
                    transform: 'none',
                    pointerEvents: 'auto',
                  },
                  ...(selected && {
                    '@media (hover: none)': {
                      '& .tile-stats': {
                        opacity: 1,
                        transform: 'none',
                        pointerEvents: 'auto',
                      },
                    },
                  }),
                  '@media (prefers-reduced-motion: reduce)': {
                    '& .tile-stats': { transition: 'none' },
                  },
                })}
              >
                <ButtonBase
                  role="tab"
                  aria-selected={selected}
                  aria-label={characterKey}
                  disabled={disabled}
                  // (its inspector follows as a transition: the tap paints at once)
                  onClick={() => startTransition(() => setShown(characterKey))}
                  sx={{
                    flex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'stretch',
                    justifyContent: 'flex-start',
                    textAlign: 'left',
                    p: compact ? 1.5 : 2,
                    borderRadius: 'inherit',
                    ...focusSx,
                  }}
                >
                  {variant !== 'compact' && (
                    <TileArt characterKey={characterKey} variant={variant} />
                  )}
                  <Box
                    sx={{
                      position: 'relative',
                      zIndex: 1,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: compact ? 1.25 : 1.5,
                      width: '100%',
                      textShadow: compact
                        ? 'none'
                        : '0 2px 18px rgba(0, 0, 0, .55)',
                      ...(carry && {
                        '@container (min-width: 600px)': { maxWidth: '58%' },
                      }),
                    }}
                  >
                    {carry ? (
                      <Box
                        sx={{
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'flex-end',
                          minHeight: strip - 24,
                          '@container (min-width: 600px)': {
                            minHeight: 0,
                            justifyContent: 'flex-start',
                            pt: 0.5,
                          },
                        }}
                      >
                        <Box
                          sx={{ display: 'flex', alignItems: 'center', gap: 1 }}
                        >
                          <Box
                            component="span"
                            sx={{
                              fontSize: 10.5,
                              fontWeight: 750,
                              letterSpacing: '0.09em',
                              textTransform: 'uppercase',
                              lineHeight: 1,
                              px: 0.875,
                              py: 0.5,
                              borderRadius: '6px',
                              color: '#0b0b0e',
                              bgcolor:
                                accents[characterKey] ?? giTokens.parchment,
                              textShadow: 'none',
                            }}
                          >
                            {t('teamOpt.result.mainDps', 'Main DPS')}
                          </Box>
                          <Box
                            component="span"
                            sx={{
                              ...capsLabelSx,
                              ...numSx,
                              color: 'text.secondary',
                            }}
                          >
                            {t('teamOpt.result.shareOfTeam', {
                              defaultValue: '{{share}} of team',
                              share: formatShare(share),
                            })}
                          </Box>
                        </Box>
                        <Typography
                          noWrap
                          sx={{
                            mt: 1.5,
                            fontSize: { xs: 26, sm: 32 },
                            fontWeight: 750,
                            letterSpacing: '-0.03em',
                            lineHeight: 1.05,
                          }}
                        >
                          <CharacterName
                            characterKey={characterKey}
                            gender={gender}
                          />
                        </Typography>
                        {tags}
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'baseline',
                            columnGap: 1,
                            mt: 1.75,
                            ...numSx,
                          }}
                        >
                          <Typography
                            component="span"
                            sx={{
                              ...numSx,
                              fontSize: { xs: 34, sm: 44 },
                              fontWeight: 750,
                              letterSpacing: '-0.045em',
                              lineHeight: 1,
                            }}
                          >
                            {dps}
                          </Typography>
                          <Typography
                            component="span"
                            sx={{
                              fontSize: 14,
                              fontWeight: 550,
                              color: 'text.secondary',
                            }}
                          >
                            {unit}
                          </Typography>
                        </Box>
                      </Box>
                    ) : (
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 1.5,
                          // (compact: room for a second row of badges, so the cards' gear lines up)
                          minHeight: compact ? 66 : strip - 28,
                        }}
                      >
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 1.25,
                            minWidth: 0,
                          }}
                        >
                          {compact && (
                            <MemberAvatar
                              characterKey={characterKey}
                              size={40}
                            />
                          )}
                          <Box sx={{ minWidth: 0 }}>
                            <Typography
                              noWrap
                              sx={{
                                fontSize: compact ? 16 : 19,
                                fontWeight: 750,
                                letterSpacing: '-0.02em',
                                lineHeight: 1.15,
                              }}
                            >
                              <CharacterName
                                characterKey={characterKey}
                                gender={gender}
                              />
                            </Typography>
                            {tags}
                          </Box>
                        </Box>
                        <Box
                          sx={{ flexShrink: 0, textAlign: 'right', ...numSx }}
                        >
                          <Typography
                            component="span"
                            sx={{
                              ...numSx,
                              display: 'block',
                              fontSize: compact ? 20 : 24,
                              fontWeight: 750,
                              letterSpacing: '-0.035em',
                              lineHeight: 1.1,
                            }}
                          >
                            {dps}
                          </Typography>
                          <Typography
                            component="span"
                            sx={{
                              ...numSx,
                              display: 'block',
                              mt: 0.25,
                              fontSize: 12,
                              fontWeight: 550,
                              whiteSpace: 'nowrap',
                              color: 'text.secondary',
                            }}
                          >
                            {unit} · {formatShare(share)}
                          </Typography>
                        </Box>
                      </Box>
                    )}
                    {build && (
                      <Box sx={{ textShadow: 'none' }}>
                        <KqmGearIcons
                          characterKey={characterKey}
                          build={build}
                          size={narrow ? 32 : 40}
                        />
                      </Box>
                    )}
                    {build && (
                      <Box
                        sx={{
                          pt: 1.25,
                          borderTop: hairline,
                          textShadow: 'none',
                        }}
                      >
                        <KqmRollLine build={build} />
                      </Box>
                    )}
                  </Box>
                </ButtonBase>
                {build && (
                  <Box
                    className="tile-stats"
                    sx={{
                      position: 'absolute',
                      right: 12,
                      bottom: 12,
                      zIndex: 2,
                    }}
                  >
                    <ViewStatsButton
                      compact
                      disabled={disabled}
                      onClick={() => setStatsOf(characterKey)}
                    />
                  </Box>
                )}
              </Box>
            )
          })}
        </Box>
      </BentoGrid>
      <MemberStatsDialog
        characterKey={statsOf}
        members={ordered}
        onChange={setStatsOf}
        onClose={() => setStatsOf(undefined)}
        // (its header reads the team's damage only: the builds are KQM's, shown by `buildOf`)
        result={view as unknown as TeamOptResult}
        details={statsDetails}
        teamOpt={runSettings}
        rotationTime={rotationTime}
        compare={false}
        teamData={teamData}
        buffs={[]}
        onField={runSettings.onField}
        damage={false}
        buildOf={(m) => {
          const build = view.builds[m.characterKey]
          return build ? (
            <KqmBuildGear
              characterKey={m.characterKey}
              build={build}
              saveAs={{
                teamId,
                teamCharId: m.teamCharId,
                constellation:
                  view.constellations[m.characterKey] ??
                  kqmMemberConstellation(m.characterKey, runSettings.kqm),
                talent: kqmTalentLevel(runSettings.kqm),
              }}
            />
          ) : null
        }}
      />
      {/* what these builds were run with (what has changed since: → now), and what to know about the
          run, as chips at its right */}
      <Box
        sx={{
          ...insetSx,
          display: 'grid',
          gap: 1.25,
          px: { xs: 1.5, sm: 2 },
          py: 1.5,
          mt: 2,
          mb: 2.5,
        }}
      >
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            columnGap: 1,
            rowGap: 0.75,
            minHeight: 28,
          }}
        >
          <FieldLabel
            tip={t(
              'teamOpt.kqm.runWithTip',
              'The setup these builds were made with. A value after → is what it is now: run again to use it.'
            )}
          >
            {t('teamOpt.kqm.runWith', 'Run with')}
          </FieldLabel>
          <Box
            sx={{
              ml: 'auto',
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'flex-end',
              gap: 0.75,
            }}
          >
            <KqmRunNotes
              stalls={stalls}
              stale={stale}
              rotationChanged={
                !!stale &&
                !!now &&
                JSON.stringify(now.attacks) !==
                  JSON.stringify((setup ?? runSettings).attacks)
              }
            />
          </Box>
        </Box>
        <KqmSetupSummary
          members={members}
          settings={setup ?? runSettings}
          er={result.energyRecharge}
          now={stale ? now : undefined}
          rotation={rotation}
          enemy={fightEnemy}
          enemyNow={enemyNow}
          fight={fight}
        />
      </Box>
      {compared && (
        <KqmCompare
          key={`${compared}-${seconds}-${picked}`}
          teamId={teamId}
          runSettings={runSettings}
          disabled={stale || running}
          result={result}
          characterKey={compared}
          rotationTime={rotationTime}
          base={fromRun ? undefined : comparing}
          onView={showView}
        />
      )}
      {/* (supplemental, below the inspector: the best teams that change one member, and how the
          shown team's damage splits; side by side where there is room, else one under the other) */}
      <Box
        sx={{
          ...subsectionSx,
          display: 'grid',
          columnGap: 3,
          rowGap: 4,
          alignItems: 'stretch',
          gridTemplateColumns:
            'repeat(auto-fit, minmax(min(100%, 440px), 1fr))',
        }}
      >
        <KqmTopTeams
          result={result}
          view={view}
          rotationTime={rotationTime}
          disabled={stale || running}
          onPick={pickTeam}
        />
        <DamageShare
          members={members.map((m) => m.characterKey)}
          evaluation={view.after}
          attacks={view.played?.attacks ?? runSettings.attacks}
          teamData={teamData}
          rotationTime={view.played?.rotationTime ?? rotationTime}
          conditionsKey={conditionsKey(teamId, 'kqm')}
        />
      </Box>
      {timeline}
      {/* the enemy's HP over the fight (a Stygian boss: its states too) */}
      {fightEnemy && <FightTimeline enemy={fightEnemy} team={fight} />}
    </Box>
  )
}
