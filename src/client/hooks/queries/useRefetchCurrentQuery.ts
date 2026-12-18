/**
 * useRefetchCurrentQuery - the observer's refetch, aimed at the committed query
 *
 * TanStack Query hands a changed query key to its observer in a passive
 * effect. Between React's commit and that effect the observer still holds the
 * previous query, so a refetch made then (a Refresh click, a ref call, an
 * interval tick) would fetch the previous query and leave the new one to its
 * own fetch. While the observer is behind the committed key, a refetch waits
 * for it. At any other time it refetches at once, whichever render it came from.
 * A layout effect of a component below the caller runs before this hook records
 * the new key, so a refetch from there still fetches the previous query.
 *
 * Call it after `useQuery`, with the same key, so its passive effect runs after
 * the observer takes the new options.
 */

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { QueryKey, RefetchOptions } from '@tanstack/react-query'
import { stableStringify } from '../../shared/queryKey.js'

export function useRefetchCurrentQuery<TResult>(
  refetch: (options?: RefetchOptions) => Promise<TResult>,
  queryKey: QueryKey
): (options?: RefetchOptions) => Promise<TResult> {
  const keyHash = stableStringify(queryKey)
  const committedKeyHash = useRef<string | null>(null)
  const observedKeyHash = useRef<string | null>(null)
  const waiting = useRef<Array<() => void>>([])

  useLayoutEffect(() => {
    committedKeyHash.current = keyHash
  }, [keyHash])

  useEffect(() => {
    observedKeyHash.current = keyHash
    const start = waiting.current
    waiting.current = []
    start.forEach(run => run())
  }, [keyHash])

  return useCallback((options?: RefetchOptions) => {
    if (committedKeyHash.current === observedKeyHash.current) return refetch(options)
    return new Promise<TResult>(resolve => {
      waiting.current.push(() => resolve(refetch(options)))
    })
  }, [refetch])
}
