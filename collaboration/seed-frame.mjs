import * as Y from 'yjs'

// In the pinned Yjs V1 format clients are written in descending order.
// With 1..127 clients, none numbered zero, and no deletions, a snapshot is
// [one-byte count][other clients][initial client 1][zero]. Only cache that
// final client frame, never a peer's payload or another room's state.
function eligible(draft) {
  const { clients } = draft.store
  if (clients.size > 127 || clients.has(0) || !clients.has(1)) return false
  for (const items of clients.values()) {
    if (items.some(item => item.deleted)) return false
  }
  return true
}

function otherClients(draft, vector) {
  const update = Y.encodeStateAsUpdate(draft, vector)
  if (update[0] === draft.store.clients.size - 1 && update.at(-1) === 0) return update
}

// Called only on checked, cacheable plain documents. Compare the prefix
// against Yjs itself before taking a private copy of the remaining frame.
export function captureSeed(draft, state) {
  const items = draft.store.clients.get(1)
  if (!items || items.length < 1024 || items.length > 24000 || !eligible(draft) ||
      state[0] !== draft.store.clients.size || state.at(-1) !== 0) return
  const clock = Y.getState(draft.store, 1)
  const vector = Y.encodeStateVector(new Map([[1, clock]]))
  const other = otherClients(draft, vector)
  if (!other || other.length >= state.length ||
      !Buffer.from(state.buffer, state.byteOffset + 1, other.length - 2)
        .equals(other.subarray(1, -1))) return
  return { items: items.slice(), clock, vector, frame: state.slice(other.length - 1, -1) }
}

// A Yjs insert in the middle of a seed string can split its Item without
// advancing client 1's clock. Require the original Items in their exact
// order as well as an unchanged clock, and exclude GC / deletion entirely.
export function encodeWithSeed(draft, seed) {
  const items = draft.store.clients.get(1)
  if (items?.length !== seed.items.length || Y.getState(draft.store, 1) !== seed.clock ||
      !items.every((item, i) => item === seed.items[i]) || !eligible(draft)) return
  const other = otherClients(draft, seed.vector)
  if (!other) return
  const state = new Uint8Array(other.length + seed.frame.length)
  state.set(other)
  state[0]++
  state.set(seed.frame, other.length - 1)
  return state
}
