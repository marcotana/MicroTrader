/**
 * Connecting to TWS when the server starts, so the bots are watching at the open even when no page is open after a
 * restart. Once asked, the TWS library keeps retrying every 15 s, so TWS may start after the server. Your last
 * Connect or Disconnect is remembered: after Disconnect the server stays disconnected until you click Connect.
 */
const KEY = 'twsWanted'

type Settings = { getSetting<T>(k: string): T | undefined; putSetting(k: string, v: unknown): void }

export const isPaperPort = (port: number) => port === 7497 || port === 4002

export function rememberConnect(db: Pick<Settings, 'putSetting'>, wanted: boolean) {
  db.putSetting(KEY, wanted)
}

export function connectAtStart(
  db: Settings & { log(level: 'info', msg: string): void },
  ib: { connect(port: number, clientId: number): void },
  s: { port: number; clientId: number },
) {
  if (db.getSetting<boolean>(KEY) === false) return
  ib.connect(s.port, s.clientId)
  db.log('info', `Server started: connecting to TWS on port ${s.port} (${isPaperPort(s.port) ? 'paper' : 'LIVE'})`)
}
