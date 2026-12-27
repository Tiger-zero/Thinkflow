import { HocuspocusProvider, MessageType, type HocuspocusProviderConfiguration, type onMessageParameters } from '@hocuspocus/provider'
import { messageYjsSyncStep1 } from 'y-protocols/sync'
import { XmlFragment } from 'yjs'

// Require evidence of continuous editing. A single short gap can also
// occur when the writer pauses for each save confirmation.
const quickGap = 90
const burstGap = 130
const minBatchSpan = 60
const burstWindow = 100

// Fast commits can make a third editor render two streams of single keys.
// Bound the fan-out only during overlapping edits, never for idle readers.
const groupGap = 240
const groupWindow = 180
const longDocumentBlocks = 1024
const recentPeerWindow = 500

// Hocuspocus resets its outstanding count to one on reconnect. Replaying
// separately queued offline frames as well would let the first old receipt
// acknowledge all of them. Keep offline edits solely in the existing Y.Doc.
export class LiveProvider extends HocuspocusProvider {
  private receivedVector = false
  private awaitingReceipt = false
  private quickGaps = 0
  private peerBurst = false
  private groupBurst = false
  private lastPeerUpdate = -Infinity
  private batchSpan?: number

  constructor(options: HocuspocusProviderConfiguration) {
    super(options)
    // The provider emits a separate reader before applying this frame. Its
    // synchronous Step2 reply includes every edit made up to this Step1.
    this.on('message', ({message}: onMessageParameters) => {
      if (this.receivedVector || !this.isAuthenticated) return
      message.readVarString() // room
      if (message.readVarUint() === MessageType.Sync && message.readVarUint() === messageYjsSyncStep1)
        this.receivedVector = true
    })
  }

  resetPeerPace() {
    this.lastPeerUpdate = -Infinity
    this.groupBurst = false
    this.quickGaps = 0
    this.peerBurst = false
    this.batchSpan = undefined
  }

  // The application's Y.Doc listener runs before the provider accounts for
  // this edit. Pending here means an earlier local edit still needs a receipt.
  preparePeerEdit(elapsed: number, pending: boolean) {
    const root = this.document.share.get('default')
    this.groupBurst = root instanceof XmlFragment && root.length >= longDocumentBlocks &&
      elapsed <= groupGap && (this.awareness?.getStates().size ?? 0) >= 3 &&
      performance.now() - this.lastPeerUpdate <= recentPeerWindow
    if (this.groupBurst) {
      this.quickGaps = 0
      this.peerBurst = false
      this.batchSpan = undefined
      return
    }
    this.quickGaps = elapsed <= quickGap ? this.quickGaps + 1 : 0
    this.peerBurst = elapsed <= burstGap && (pending || this.peerBurst || this.quickGaps >= 3)
    if (!pending) {
      this.batchSpan = this.peerBurst ? 0 : undefined
      if (!this.peerBurst) this.flushPeerEdit()
    } else if (this.batchSpan !== undefined) {
      // This window started with no commit in flight. Release a merged
      // update early to leave time for its reply before the next key.
      // Very fast edits still share a batch, even across multiple events.
      this.batchSpan += elapsed
      if (this.batchSpan >= minBatchSpan) this.flushPeerEdit()
    }
  }

  // Called by the earlier Y.Doc listener for the first isolated edit with
  // another participant. Wait until Hocuspocus has counted and buffered it.
  // Never carry a scheduled flush across a lost connection or handshake.
  flushPeerEdit() {
    const connection = this.configuration.websocketProvider.webSocket
    if (!this.receivedVector || !this.isAuthenticated || connection?.readyState !== WebSocket.OPEN) return
    queueMicrotask(() => {
      if (this.receivedVector && this.isAuthenticated && connection.readyState === WebSocket.OPEN &&
          connection === this.configuration.websocketProvider.webSocket) this.flushPendingUpdates()
    })
  }

  override onClose() {
    this.receivedVector = false
    this.awaitingReceipt = false
    this.resetPeerPace()
    super.onClose()
  }

  override awarenessUpdateHandler(changes: {added: number[], updated: number[], removed: number[]}, origin: unknown) {
    if (changes.added.length || changes.removed.length) this.lastPeerUpdate = -Infinity
    super.awarenessUpdateHandler(changes, origin)
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown) {
    if (!this.receivedVector || !this.isAuthenticated) return
    if (origin === this) {
      // The initial state transfer also has the provider as its origin.
      if (this.synced) this.lastPeerUpdate = performance.now()
      return
    }
    const delay = this.configuration.flushDelay
    const before = this.unsyncedChanges
    const pending = before > 0
    if (!delay || (!pending && !this.peerBurst && !this.groupBurst) || (this.awareness?.getStates().size ?? 0) < 2)
      return super.documentUpdateHandler(update, origin)

    // Even if a fast server already acknowledged the previous batch, keep
    // a fixed window for overlapping group edits. Hocuspocus starts it
    // on the first buffered update. Earlier presence timers still win.
    // Outside this path, retain the receipt-or-deadline rule.
    this.configuration.flushDelay = Math.max(delay, this.groupBurst ? groupWindow : pending ? 250 : burstWindow)
    try {
      super.documentUpdateHandler(update, origin)
      // Only the first update increments the count. Keep that batch's
      // receipt policy even if activity changes before its timer fires.
      if (this.unsyncedChanges > before) this.awaitingReceipt = !this.groupBurst && pending
    } finally {
      this.configuration.flushDelay = delay
    }
  }

  override decrementUnsyncedChanges() {
    super.decrementUnsyncedChanges()
    // The buffered batch itself counts as one outstanding update. Flush as
    // soon as it is the only one left, without manufacturing a receipt.
    if (this.awaitingReceipt && this.unsyncedChanges === 1) this.flushPendingUpdates()
  }

  override flushPendingUpdates() {
    this.awaitingReceipt = false
    this.batchSpan = undefined
    super.flushPendingUpdates()
  }

  override send(...args: Parameters<HocuspocusProvider['send']>) {
    // A scheduled flush may run while the socket is closing, before onClose.
    if (this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN) super.send(...args)
  }
}
