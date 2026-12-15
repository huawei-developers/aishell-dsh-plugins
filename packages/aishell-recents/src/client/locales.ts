/**
 * The block's copy, in both baseline languages.
 *
 * The dictionary is registered under this plugin's own namespace: a namespace's
 * texts have one owner, and the plugin is the owner of the words it draws.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/locales
 */

export const NS = 'aishell-recents' as const

export const zh = {
  'title': '最近会话',
  'count': '{count} 个',
  'collapse': '收起最近会话',
  'expand': '展开最近会话',
  'filters': '筛选最近会话',
  'workspace': '工作区',
  'archived': '归档会话',
  'range': '时间范围',
  'allWorkspaces': '全部工作区',
  'ungrouped': '未分组',
  'archivedExclude': '仅未归档',
  'archivedInclude': '包含归档',
  'archivedOnly': '仅归档',
  'rangeAll': '全部时间',
  'rangeDay': '最近 24 小时',
  'rangeWeek': '最近 7 天',
  'empty': '暂无最近会话',
  'loading': '正在加载最近会话…',
  'refresh': '刷新会话列表',
  'newSession': '新建会话',
  'reset': '重置筛选',
  'timeNow': '刚刚',
  'timeMinutes': '{count} 分钟',
  'timeHours': '{count} 小时',
  'timeDays': '{count} 天',
  'timeMonths': '{count} 个月',
  'timeYears': '{count} 年',
} as const

export const en = {
  'title': 'Recents',
  'count': '{count}',
  'collapse': 'Collapse recents',
  'expand': 'Expand recents',
  'filters': 'Filter recents',
  'workspace': 'Workspace',
  'archived': 'Archived sessions',
  'range': 'Time range',
  'allWorkspaces': 'All workspaces',
  'ungrouped': 'Ungrouped',
  'archivedExclude': 'Active only',
  'archivedInclude': 'Include archived',
  'archivedOnly': 'Archived only',
  'rangeAll': 'Any time',
  'rangeDay': 'Last 24 hours',
  'rangeWeek': 'Last 7 days',
  'empty': 'No recent sessions',
  'loading': 'Loading recent sessions…',
  'refresh': 'Refresh session list',
  'newSession': 'New session',
  'reset': 'Reset filters',
  'timeNow': 'now',
  'timeMinutes': '{count}min',
  'timeHours': '{count}h',
  'timeDays': '{count}d',
  'timeMonths': '{count}mo',
  'timeYears': '{count}y',
} as const

export type RecentsLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'aishell-recents': RecentsLocaleKey
  }
}