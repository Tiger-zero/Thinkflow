// Local to one document. Nothing here is persisted or sent to a server.
export type SaveEvent = {
  writer: number, seq: number, attempt: number, at: number,
  failedPhase?: 'draft' | 'checkpoint' | 'send' | 'cache',
  phase: 'edit' | 'draft' | 'checkpoint' | 'send' | 'ack' | 'cache' | 'failed'
}
export type SaveMark = (event: SaveEvent) => void

declare global {
  interface Window { __thinkflowSaveMark?: SaveMark }
}

export const saveTimingEnabled = import.meta.env.VITE_SAVE_TIMING === '1'
let nextWriter = 0

export class SaveTiming {
  private writer = ++nextWriter
  attempt = 0
  private sending?: number

  mark(phase: SaveEvent['phase'], seq: number, attempt = 0, failedPhase?: SaveEvent['failedPhase']) {
    try {
      window.__thinkflowSaveMark?.({
        writer: this.writer, seq, attempt, at: performance.now(), phase,
        ...(failedPhase && {failedPhase}),
      })
    } catch { /* A listener cannot affect durability, retries or the UI. */ }
  }

  send(seq: number) {
    this.sending = seq
    this.mark('send', seq, this.attempt)
  }

  finish(confirmed: boolean) {
    if (this.sending === undefined) return
    if (confirmed) this.mark('ack', this.sending, this.attempt)
    else this.mark('failed', this.sending, this.attempt, 'send')
    this.sending = undefined
  }
}
