import { translateMain } from '../i18n/main-i18n'
import { pendingUpdaterSetupRegistration } from '../updater/lifecycle/updater-setup-registration'
import { quitAndStopAllSessionsMenuText } from '../menu/app-menu-quit-item'
import type { TrayMenuItem } from './mac-menu-bar-tray'

export type SystemTrayMenuOptions = {
  /** Restore + show + focus the main window (recreating it if needed). */
  onOpen: () => void
  /** Return the active local Web/RPC host port when listening, or null. */
  getHostPort?: () => number | null
  /** Open the local Orca Web Dashboard in the default browser. */
  onOpenDashboard?: () => void
  /** Read current OS autostart state for the tray toggle item. */
  getAutostartEnabled?: () => boolean
  /** Toggle OS autostart from the tray menu. */
  onToggleAutostart?: () => void
  /** Restore the main window and open its Settings surface. */
  onOpenSettings: () => void
  /** Run the existing user-initiated update check. */
  onCheckForUpdates: () => void
  /** Caller must mark quit intent; serve-mode user Quit may close only desktop windows. */
  onQuit: () => void
  /** Confirm, then quit with every terminal session stopped; omitted where the item must not show (serve mode). */
  onQuitAndStopAllSessions?: () => void
}

// Tray/menu listeners lack IPC promise guards; contain action failures rather than throw fatally into main.
export function safeTrayMenuAction(action: () => void): () => void {
  return () => {
    try {
      action()
    } catch (error) {
      console.error('[system-tray] menu action failed', error)
    }
  }
}

export function formatWindowsTrayTooltip(baseTooltip: string, hostPort: number | null): string {
  return hostPort !== null ? `${baseTooltip} (Port ${hostPort})` : baseTooltip
}

export function buildSystemTrayMenu(
  opts: SystemTrayMenuOptions,
  context: {
    baseTooltip: string
    showDevIndicator: boolean
    onMenuMutated: () => void
  }
): TrayMenuItem[] {
  const hostPort = opts.getHostPort?.() ?? null
  const statusItems: TrayMenuItem[] = [
    ...(context.showDevIndicator
      ? ([{ label: context.baseTooltip, enabled: false }] satisfies TrayMenuItem[])
      : []),
    ...(hostPort !== null
      ? ([{ label: `Orca Host (Port ${hostPort})`, enabled: false }] satisfies TrayMenuItem[])
      : [])
  ]
  const autostartItem: TrayMenuItem[] =
    opts.onToggleAutostart && opts.getAutostartEnabled
      ? [
          {
            id: 'toggle-autostart',
            label: opts.getAutostartEnabled()
              ? translateMain('tray.autostartEnabled', '✓ Auto-start Enabled')
              : translateMain('tray.enableAutostart', 'Enable Auto-start'),
            click: safeTrayMenuAction(() => {
              opts.onToggleAutostart?.()
              context.onMenuMutated()
            })
          }
        ]
      : []

  return [
    ...(statusItems.length > 0
      ? ([...statusItems, { type: 'separator' }] satisfies TrayMenuItem[])
      : []),
    {
      id: 'open',
      label: translateMain('tray.openOrca', 'Open Orca'),
      click: safeTrayMenuAction(() => opts.onOpen())
    },
    ...(opts.onOpenDashboard && hostPort !== null
      ? ([
          {
            id: 'open-dashboard',
            label: translateMain('tray.openDashboard', 'Open Dashboard'),
            click: safeTrayMenuAction(() => opts.onOpenDashboard?.())
          }
        ] satisfies TrayMenuItem[])
      : []),
    ...autostartItem,
    { type: 'separator' },
    // Share app-menu translation keys so tray labels cannot drift.
    ...(process.platform === 'darwin'
      ? ([
          {
            id: 'settings',
            label: translateMain('menu.settings', 'Settings'),
            click: safeTrayMenuAction(() => opts.onOpenSettings())
          },
          {
            id: 'updates',
            enabled: !pendingUpdaterSetupRegistration(),
            label: translateMain('menu.checkForUpdates', 'Check for Updates...'),
            click: safeTrayMenuAction(() => opts.onCheckForUpdates())
          },
          { type: 'separator' }
        ] satisfies TrayMenuItem[])
      : []),
    ...(opts.onQuitAndStopAllSessions
      ? ([
          {
            id: 'quit-completely',
            ...quitAndStopAllSessionsMenuText(),
            click: safeTrayMenuAction(opts.onQuitAndStopAllSessions)
          }
        ] satisfies TrayMenuItem[])
      : []),
    {
      id: 'quit',
      label: translateMain('tray.quit', 'Quit'),
      click: safeTrayMenuAction(() => opts.onQuit())
    }
  ]
}
