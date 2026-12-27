import { useEffect, useState } from 'react'
import { message as errorText } from './Participation'

// Cancel abandoned reads, and never display the previous target's results
// during the render that switches the panel to a new page or block.
export function useRequest<T>(load: (signal: AbortSignal) => Promise<T>, describe = errorText) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{load: typeof load; attempt: number; data?: T; error?: string}>()
  useEffect(() => {
    const controller = new AbortController()
    const {signal} = controller
    load(signal).then(data => {
      if (!signal.aborted) setResult({load, attempt, data})
    }, err => {
      if (!signal.aborted) setResult({load, attempt, error: describe(err)})
    })
    return () => controller.abort()
  }, [load, attempt, describe])
  const current = result?.load === load && result.attempt === attempt ? result : undefined
  return {data: current?.data, error: current?.error, refresh: () => setAttempt(n => n + 1)}
}
