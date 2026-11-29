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
  const activeKey = enabled ? key : null
  const cached = activeKey ? (queryCache.get(activeKey) as CacheEntry<T> | undefined) : undefined

  const [state, setState] = useState<{ key: string | null; data: T | undefined }>(() => ({
    key: activeKey,
    data: initialData ?? cached?.data
  }))
  const [error, setError] = useState<{ key: string | null; message: string | null }>({
    key: activeKey,
    message: null
  })
  const [loading, setLoading] = useState<boolean>(() => Boolean(activeKey && !initialData && !cached))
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
      if (!activeKey) return
      const existing = queryCache.get(activeKey) as CacheEntry<T> | undefined
      if (!force && existing && Date.now() - existing.updatedAt < staleTimeMs) {
        if (mounted.current) {
          setState({ key: activeKey, data: existing.data })
          setLoading(false)
          setRefreshing(false)
          setError({ key: activeKey, message: null })
        }
        return
      }

      const seq = ++reqCounter.current
      if (mounted.current) {
        if (existing) {
          setRefreshing(true)
        } else {
          setLoading(true)
        }
        setError({ key: activeKey, message: null })
      }

      let lastErr: unknown = null
      for (let attempt = 0; attempt <= retryCount; attempt++) {
        try {
          const result = await fetcherRef.current()
          if (!mounted.current || seq !== reqCounter.current) return
          queryCache.set(activeKey, { data: result, updatedAt: Date.now() })
          setState({ key: activeKey, data: result })
          setError({ key: activeKey, message: null })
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
      setError({
        key: activeKey,
        message: lastErr instanceof Error ? lastErr.message : String(lastErr)
      })
      setLoading(false)
      setRefreshing(false)
    },
    [activeKey, staleTimeMs, retryCount]
  )

  useEffect(() => {
    // Invalidate any in-flight request for a previous key
    reqCounter.current++
    if (!activeKey) {
      setState({ key: null, data: undefined })
      setError({ key: null, message: null })
      setLoading(false)
      setRefreshing(false)
      return
    }
    const existing = queryCache.get(activeKey) as CacheEntry<T> | undefined
    if (existing) {
      setState({ key: activeKey, data: existing.data })
      setError({ key: activeKey, message: null })
      setLoading(false)
    } else if (initialData !== undefined) {
      setState({ key: activeKey, data: initialData })
      setError({ key: activeKey, message: null })
      setLoading(false)
      return
    } else {
      setState({ key: activeKey, data: undefined })
      setError({ key: activeKey, message: null })
      setLoading(true)
      setRefreshing(false)
    }
    void run(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey])

  const refetch = useCallback(async () => {
    await run(true)
  }, [run])

  // Synchronously bind returned data/error/loading to activeKey to prevent stale state flash
  const effectiveData: T | undefined = !activeKey
    ? undefined
    : state.key === activeKey
      ? state.data
      : cached?.data ?? initialData
  const effectiveError: string | null = !activeKey
    ? null
    : error.key === activeKey
      ? error.message
      : null
  const effectiveLoading: boolean = !activeKey
    ? false
    : state.key === activeKey
      ? loading
      : effectiveData === undefined

  return {
    data: effectiveData,
    error: effectiveError,
    loading: effectiveLoading,
    refreshing: state.key === activeKey ? refreshing : false,
    refetch
  }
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
