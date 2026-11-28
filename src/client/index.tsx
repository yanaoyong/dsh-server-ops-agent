import { OpsApp, type OpsAppProps, type OpsTab } from './App.js'
import type { DshClientServices } from './api.js'
import { useSidebarBadge } from './hooks.js'

export type { OpsTab, OpsAppProps }
export { OpsApp }

export function OpsWorkbenchPage(props: OpsAppProps = {}) {
  return <OpsApp {...props} />
}

export function SidebarIcon({ size = 18 }: { size?: number; active?: boolean }) {
  const badge = useSidebarBadge()
  const showDot = badge.unreadAlerts > 0 || badge.status === 'bad' || badge.status === 'warn'
  const dotColor =
    badge.status === 'bad' || badge.unreadAlerts > 0
      ? 'var(--dsw-alias-state-error-primary, #ec1313)'
      : 'var(--dsw-alias-state-warn-primary, #f59e0b)'

  return (
    <span
      className="dsh-ops-sidebar-icon"
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2.5" y="3" width="15" height="5.5" rx="1.5" />
        <rect x="2.5" y="11.5" width="15" height="5.5" rx="1.5" />
        <circle cx="5.75" cy="5.75" r="0.8" fill="currentColor" stroke="none" />
        <circle cx="5.75" cy="14.25" r="0.8" fill="currentColor" stroke="none" />
        <line x1="9" y1="5.75" x2="14.5" y2="5.75" />
        <line x1="9" y1="14.25" x2="14.5" y2="14.25" />
      </svg>
      {showDot && (
        <span
          aria-label={badge.unreadAlerts > 0 ? `${badge.unreadAlerts} 条未读告警` : '状态需关注'}
          style={{
            position: 'absolute',
            top: -1,
            right: -1,
            width: 7,
            height: 7,
            borderRadius: '999px',
            backgroundColor: dotColor,
            boxShadow: '0 0 0 1.5px var(--dsw-alias-bg-base, #ffffff)'
          }}
        />
      )}
    </span>
  )
}

function SidebarTrailingBadge() {
  const badge = useSidebarBadge()
  if (badge.unreadAlerts <= 0) return null
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        minWidth: 18,
        height: 18,
        padding: '0 5px',
        borderRadius: '999px',
        fontSize: 11,
        fontWeight: 600,
        lineHeight: 1,
        color: 'var(--dsw-alias-label-on-color, #ffffff)',
        backgroundColor: 'var(--dsw-alias-state-error-primary, #ec1313)'
      }}
    >
      {badge.unreadAlerts > 99 ? '99+' : badge.unreadAlerts}
    </span>
  )
}

export interface ClientSlotRegistry {
  inject: (slot: string, fn: () => unknown) => void
  register: (meta: Record<string, unknown>, component: (props?: Record<string, unknown>) => unknown) => unknown
}

export interface ClientPluginContext extends DshClientServices {
  slots: ClientSlotRegistry
}

export const name = 'server-operations'
export const inject = ['slots', 'layout', 'sessions', 'workspaces', 'uiWorkspace'] as const

const PANEL_KEY = 'server-operations'

export function apply(ctx: ClientPluginContext): void {
  const dshClient: DshClientServices = {
    sessions: ctx.sessions,
    workspaces: ctx.workspaces,
    uiWorkspace: ctx.uiWorkspace,
    layout: ctx.layout
  }

  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => <OpsWorkbenchPage dshClient={dshClient} />)
  )

  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_KEY,
        order: 42,
        label: () => '服务器运维'
      },
      (props) => <SidebarIcon size={typeof props?.size === 'number' ? props.size : 18} active={Boolean(props?.active)} />
    )
  )

  // Optional progressive enhancement: native dsh-client-ui-sidebar@0.2.2-rc.5 does not
  // declare sidebar.panellist.trailing; register asynchronously inside try/catch so it
  // silently degrades on unpatched hosts while showing count badges when supported.
  void Promise.resolve().then(() => {
    try {
      ctx.slots.inject('sidebar.panellist.trailing', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist.trailing', only: PANEL_KEY },
          () => <SidebarTrailingBadge />
        )
      )
    } catch {
      // Optional slot not present on host; SidebarIcon dot already handles status display.
    }
  })
}
