import {
  kqmThreadPlan,
  setKqmThreads,
} from '@genshin-optimizer/engine/optimizers/kqm'
import { Box, MenuItem, Select, Typography } from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FieldLabel } from './ui'

export function KqmThreads({ disabled }: { disabled?: boolean }) {
  const { t } = useTranslation('page_team')
  const [plan, setPlan] = useState(() => kqmThreadPlan())
  const { mode, builders, searches, capacity } = plan
  const change = (choice: Parameters<typeof setKqmThreads>[0]) => {
    setKqmThreads(choice)
    setPlan(kqmThreadPlan())
  }
  const label = t('teamOpt.kqm.threads', 'Threads')
  const customCount = (pool: 'builders' | 'searches', name: string) => (
    <Box
      component="label"
      sx={{ display: 'flex', alignItems: 'center', gap: 0.5, fontSize: 13 }}
    >
      {name}
      <Select
        size="small"
        disabled={disabled}
        value={plan[pool]}
        inputProps={{ 'aria-label': name }}
        onChange={(e) => {
          const count = Number(e.target.value)
          change({
            mode: 'custom',
            builders:
              pool === 'builders'
                ? count
                : Math.min(builders, capacity - count),
            searches:
              pool === 'searches'
                ? count
                : Math.min(searches, capacity - count),
          })
        }}
      >
        {Array.from({ length: capacity - 1 }, (_, i) => (
          <MenuItem key={i} value={i + 1}>
            {i + 1}
          </MenuItem>
        ))}
      </Select>
    </Box>
  )
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        flexWrap: 'wrap',
      }}
    >
      <FieldLabel
        tip={t(
          'teamOpt.kqm.threadPlanTip',
          'Auto considers memory. Performance leaves one logical CPU free when possible. Custom shares up to {{capacity}} workers between both pools. Rotation replay runs separately.',
          { capacity }
        )}
      >
        {label}
      </FieldLabel>
      <Select
        size="small"
        disabled={disabled}
        value={mode}
        inputProps={{ 'aria-label': label }}
        onChange={(e) => {
          const next = e.target.value
          if (next === 'custom') change({ mode: 'custom', builders, searches })
          else if (next === 'auto' || next === 'performance')
            change({ mode: next })
        }}
      >
        <MenuItem value="auto">{t('teamOpt.kqm.threadAuto', 'Auto')}</MenuItem>
        <MenuItem value="performance">
          {t('teamOpt.kqm.threadPerformance', 'Performance')}
        </MenuItem>
        <MenuItem value="custom">
          {t('teamOpt.kqm.threadCustom', 'Custom')}
        </MenuItem>
      </Select>
      {mode === 'custom' ? (
        <>
          {customCount('builders', t('teamOpt.kqm.threadBuilders', 'Builders'))}
          {customCount(
            'searches',
            t('teamOpt.kqm.threadSearches', 'Search workers')
          )}
        </>
      ) : (
        <Typography variant="caption" color="text.secondary">
          {t(
            'teamOpt.kqm.threadSplit',
            '{{builders}} build · {{searches}} search',
            { builders, searches }
          )}
        </Typography>
      )}
      {mode !== 'auto' && (
        <Typography
          variant="caption"
          color="warning.main"
          sx={{ flexBasis: '100%' }}
          role="status"
        >
          {t(
            'teamOpt.kqm.threadWarning',
            'High worker counts can exhaust memory and crash this tab. Switch to Auto if unstable.'
          )}
        </Typography>
      )}
    </Box>
  )
}
