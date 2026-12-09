export const SETTING_SECTION_IDS = [
  'general',
  'milestones',
  'members',
  'crm',
  'approval',
  'portal',
  'agency',
  'github',
  'slack',
  'video-conference',
  'api',
  'export',
  'storage',
  'danger',
] as const

export type SettingSectionId = (typeof SETTING_SECTION_IDS)[number]

/** URL の ?section= の値を項目に直す。知らない値・無いときは undefined */
export function parseSettingSection(value: unknown): SettingSectionId | undefined {
  return typeof value === 'string' && (SETTING_SECTION_IDS as readonly string[]).includes(value)
    ? (value as SettingSectionId)
    : undefined
}

export type ConnectionStatus = 'connected' | 'disconnected' | 'warning' | 'none'
