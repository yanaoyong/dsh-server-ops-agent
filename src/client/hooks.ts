import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { HealthState } from '../shared/protocol.js'
import { createHttpOpsApi, type DshClientServices, type OpsApiClient } from './api.js'

// ---------------------------------------------------------------------------
// API & DSH Client Context
// ---------------------------------------------------------------------------

export interface OpsRuntimeContextValue {
  api: OpsApiClient
  dshClient?: DshClientServices
}

const defaultApi = createHttpOpsApi()

export const OpsRuntimeContext = createContext<OpsRuntimeContextValue>({
  api: defaultApi
})

export function useApi(): OpsApiClient {
  return useContext(OpsRuntimeContext).api
}

export function useDshClient(): DshClientServices | undefined {
  return useContext(OpsRuntimeContext).dshClient
}

// ---------------------------------------------------------------------------
// Lightweight Query Cache (Stale-While-Revalidate + Race Protection + Retry)
// ---------------------------------------------------------------------------

interface CacheEntry<T> {
  data: T
  updatedAt: number
}

const queryCache = new Map<string, CacheEntry<unknown>>()

export function invalidateBridgeQuery(prefix: string): void {
  for (const key of queryCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}:`)) {
      queryCache.delete(key)
    }
  }
}

export function clearBridgeQueryCache(): void {
  queryCache.clear()
}

export interface BridgeQueryOptions<T> {
  enabled?: boolean
  initialData?: T
  staleTimeMs?: number
  retryCount?: number
}

export interface BridgeQueryResult<T> {
  data: T | undefined
  error: string | null
  loading: boolean
  refreshing: boolean
  refetch: () => Promise<void>
}

export function useBridgeQuery<T>(
  key: string | null,
  fetcher: () => Promise<T>,
  options: BridgeQueryOptions<T> = {}
): BridgeQueryResult<T> {
  const { enabled = true, initialData, staleTimeMs = 10_000, retryCount = 0 } = options
  const cached = key ? (queryCache.get(key) as CacheEntry<T> | undefined) : undefined

  const [data, setData] = useState<T | undefined>(() => initialData ?? cached?.data)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState<boolean>(() => Boolean(enabled && key && !initialData && !cached))
  const [refreshing, setRefreshing] = useState<boolean>(false)

  const reqCounter = useRef(0)
  const mounted = useRef(true)
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const run = useCallback(
    async (force = false) => {
      if (!key || !enabled) return
      const existing = queryCache.get(key) as CacheEntry<T> | undefined
      if (!force && existing && Date.now() - existing.updatedAt < staleTimeMs) {
        if (mounted.current) {
          setData(existing.data)
          setLoading(false)
          setError(null)
        }
        return
      }

      const seq = ++reqCounter.current
      if (mounted.current) {
        if (existing || data !== undefined) {
          setRefreshing(true)
        } else {
          setLoading(true)
        }
        setError(null)
      }

      let lastErr: unknown = null
      for (let attempt = 0; attempt <= retryCount; attempt++) {
        try {
          const result = await fetcherRef.current()
          if (!mounted.current || seq !== reqCounter.current) return
          queryCache.set(key, { data: result, updatedAt: Date.now() })
          setData(result)
          setError(null)
          setLoading(false)
          setRefreshing(false)
          return
        } catch (err) {
          lastErr = err
          if (attempt < retryCount) {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
          }
        }
      }

      if (!mounted.current || seq !== reqCounter.current) return
      setError(lastErr instanceof Error ? lastErr.message : String(lastErr))
      setLoading(false)
      setRefreshing(false)
    },
    [key, enabled, staleTimeMs, retryCount, data]
  )

  useEffect(() => {
    if (!key || !enabled) return
    const existing = queryCache.get(key) as CacheEntry<T> | undefined
    if (existing) {
      setData(existing.data)
    } else if (initialData !== undefined) {
      setData(initialData)
      return
    }
    void run(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])

  const refetch = useCallback(async () => {
    await run(true)
  }, [run])

  return { data, error, loading, refreshing, refetch }
}

// ---------------------------------------------------------------------------
// Debounce Hook (300ms Search in Time Machine)
// ---------------------------------------------------------------------------

export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])

  return debounced
}

// ---------------------------------------------------------------------------
// Sidebar Badge Reactive Store (Works for SidebarIcon + optional trailing slot)
// ---------------------------------------------------------------------------

export interface SidebarBadgeSnapshot {
  status: HealthState
  unreadAlerts: number
}

let sidebarSnapshot: SidebarBadgeSnapshot = { status: 'unknown', unreadAlerts: 0 }
const sidebarListeners = new Set<() => void>()

export function publishSidebarBadge(next: SidebarBadgeSnapshot): void {
  if (
    sidebarSnapshot.status === next.status &&
    sidebarSnapshot.unreadAlerts === next.unreadAlerts
  ) {
    return
  }
  sidebarSnapshot = next
  for (const listener of sidebarListeners) {
    listener()
  }
}

export function useSidebarBadge(): SidebarBadgeSnapshot {
  const [snap, setSnap] = useState<SidebarBadgeSnapshot>(sidebarSnapshot)
  useEffect(() => {
    const onChange = () => setSnap(sidebarSnapshot)
    sidebarListeners.add(onChange)
    onChange()
    return () => {
      sidebarListeners.delete(onChange)
    }
  }, [])
  return snap
}
