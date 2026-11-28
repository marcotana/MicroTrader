/** One price bar. `t` is the bar's start, epoch milliseconds. */
export interface Bar {
  t: number
  o: number
  h: number
  l: number
  c: number
  v: number
  /** Cash dividend whose ex-date is this bar's day (daily bars from Yahoo, or merged in for income strategies) */
  div?: number
}

export type Timeframe = '5m' | '1d'

/** A number a bot reads; every one is adjustable in the Bots page. */
export interface BotParam {
  key: string
  label: string
  min: number
  max: number
  step: number
  hint: string
}

/** What a bot wants to do, decided at the close of bar `i`. Long only. */
export interface Signal {
  entry: number
  stop: number
  target: number
  /** Plain-language reasons, shown on the proposal card */
  why: string[]
}

export interface BotContext {
  /** Intraday: whether the market (QQQ) is above its session VWAP at this bar. undefined = unknown. */
  marketOk?: boolean
}

/** A bot's style label. A strategy suggests one and starting numbers for each. */
export type Profile = 'aggressive' | 'balanced' | 'conservative' | 'income'

/** Trading rules in code. The owner's bots are instances of these (settings.bots), each with its own numbers. */
export interface Strategy {
  id: string
  name: string
  timeframe: Timeframe
  /** intraday trades are closed by 3:55 pm ET; swing trades are held for days */
  style: 'intraday' | 'swing'
  /** The style a new bot on this strategy starts with */
  suggests: Profile
  /** Starting numbers per style, over `defaults`; a style without an entry starts from the defaults */
  presets?: Partial<Record<Profile, Record<string, number>>>
  /** Reads dividends (bars carry `div`); the engine merges them in and skips a symbol whose dividends can't be read */
  needsDividends?: true
  summary: string
  /** How it decides, step by step */
  rules: string[]
  params: BotParam[]
  defaults: Record<string, number>
  /** A signal at the close of bar i, or null. Must look only at bars[0..i]. */
  evaluate(bars: Bar[], i: number, p: Record<string, number>, ctx?: BotContext): Signal | null
  /** Optional exit before stop/target, checked at each bar's close while in a trade (e.g. close above the 5-day average). */
  exitAt?(bars: Bar[], i: number, p: Record<string, number>, entry: number): string | null
  /**
   * Intraday: why the setup has failed at bar i's close (e.g. back below VWAP), or null. Used when the bot's "Sell when
   * the setup fails" is on, live and in the backtest.
   */
  reversalAt?(bars: Bar[], i: number, p: Record<string, number>, entry: number): string | null
  /** Most bars to hold (swing) before exiting at the close */
  maxHold?(p: Record<string, number>): number
  /**
   * Swing bots watching a big group: how close bar i is to a signal, read before the open to pick which symbols get
   * fresh bars near the close. null = not close; lower = closer; 0 = it would signal now. Without it every symbol is kept.
   */
  nearSetup?(bars: Bar[], i: number, p: Record<string, number>): number | null
}

export interface Limits {
  /** Largest position, dollars */
  maxPosition: number
  /** All open positions and pending entries together, dollars */
  maxTotal: number
  /** Stop for the day once the day's P&L reaches minus this */
  dailyLoss: number
  /** Most a trade may lose if its stop is hit, dollars */
  riskPerTrade: number
  /** Most new trades in a day */
  maxTradesPerDay: number
  /** A proposal older than this can't be approved, minutes */
  proposalTtlMin: number
  /** Price may have moved this far from the proposal's entry and still be approved, percent */
  maxDriftPct: number
  /** Most new money all bots together put into entries per calendar day / week / month (ET), dollars; null = no cap */
  newPerDay: number | null
  newPerWeek: number | null
  newPerMonth: number | null
}

export const DEFAULT_LIMITS: Limits = {
  maxPosition: 2000,
  maxTotal: 6000,
  dailyLoss: 300,
  riskPerTrade: 150,
  maxTradesPerDay: 6,
  proposalTtlMin: 10,
  maxDriftPct: 0.5,
  newPerDay: null,
  newPerWeek: null,
  newPerMonth: null,
}
