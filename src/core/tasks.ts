import type { PageId } from './nav'

/** Work the server is doing in the background right now, as the header shows it. */
export interface BgTask {
  id: 'autoTest' | 'backtest' | 'advisor' | 'topGroups' | 'shortlist' | 'scan' | 'news'
  label: string
  /** How far along it is, when the server knows */
  detail: string | null
  /** Where its result shows up */
  page: PageId
  sub: string | null
  /** Gets a "finished" notice in the header: work you started or wait on, not the scans that repeat all day */
  notify: boolean
}

export interface TaskFlags {
  autoTest: { stage: 'history' | 'replay'; done: number; total: number } | null
  /** Names of the bots being backtested on the Backtest page */
  backtests: string[]
  advisor: boolean
  topGroups: boolean
  shortlist: boolean
  scanning: boolean
  news: boolean
}

/** The running tasks, the ones worth waiting for first. */
export function bgTasks(f: TaskFlags): BgTask[] {
  const out: BgTask[] = []
  if (f.autoTest) {
    const { stage, done, total } = f.autoTest
    const detail = stage === 'replay' ? `replaying run ${Math.min(done + 1, total)} of ${total}` : total ? `reading history, ${done} of ${total}` : 'checking kept history'
    out.push({ id: 'autoTest', label: 'Auto-bot test', detail, page: 'auto', sub: 'backtest', notify: true })
  }
  if (f.backtests.length) out.push({ id: 'backtest', label: 'Backtest', detail: [...new Set(f.backtests)].join(', '), page: 'backtest', sub: null, notify: true })
  if (f.advisor) out.push({ id: 'advisor', label: 'Advisor', detail: 'asking the AI and testing its answer', page: 'advisor', sub: null, notify: true })
  if (f.topGroups) out.push({ id: 'topGroups', label: 'Most-traded groups', detail: 'rebuilding from Yahoo', page: 'groups', sub: 'top', notify: true })
  if (f.shortlist) out.push({ id: 'shortlist', label: 'Swing shortlist', detail: 'building', page: 'bots', sub: 'swing', notify: false })
  if (f.scanning) out.push({ id: 'scan', label: 'Scanner', detail: 'scanning', page: 'proposals', sub: null, notify: false })
  if (f.news) out.push({ id: 'news', label: 'News', detail: 'reading headlines', page: 'news', sub: 'headlines', notify: false })
  return out
}

/** The tasks that were running at the last look and aren't now, among those that get a notice. */
export const finishedTasks = (before: BgTask[], now: BgTask[]): BgTask[] => before.filter((b) => b.notify && !now.some((n) => n.id === b.id))

/** Whether the page being shown is where a task's result is, so its notice has been seen. */
export const showsTask = (t: Pick<BgTask, 'page' | 'sub'>, page: string, sub: string | null) => t.page === page && (t.sub == null || t.sub === sub)
