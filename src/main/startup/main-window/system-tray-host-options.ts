import { shell } from 'electron'
import { getWebSocketPort } from '../../runtime/rpc/server/pairing/network/windows-mobile-firewall'
import { rebuildSystemTrayMenu } from '../../tray/system-tray'
import type { SystemTrayMenuOptions } from '../../tray/system-tray-menu'
import {
  isTrayAutostartEnabled,
  isTrayAutostartSupported,
  refreshTrayAutostartState,
  setTrayAutostartEnabled
} from '../../window/desktop-integration/launch-at-login'
import { mainProcessState as state } from '../main-process-state'

export function buildSystemTrayHostOptions(): Pick<
  SystemTrayMenuOptions,
  'getHostPort' | 'onOpenDashboard' | 'getAutostartEnabled' | 'onToggleAutostart'
> {
  const getHostPort = (): number | null =>
    getWebSocketPort(state.core.runtimeRpc?.getWebSocketEndpoint() ?? null)

  refreshTrayAutostartState(rebuildSystemTrayMenu)

  return {
    getHostPort,
    onOpenDashboard: () => {
      const port = getHostPort()
      if (port !== null) {
        void shell.openExternal(`http://127.0.0.1:${port}/web-index.html`)
      }
    },
    ...(isTrayAutostartSupported()
      ? {
          getAutostartEnabled: isTrayAutostartEnabled,
          onToggleAutostart: () => {
            const next = !isTrayAutostartEnabled()
            void setTrayAutostartEnabled(next).then((applied) => {
              state.store?.updateSettings({ launchAtLogin: applied })
              rebuildSystemTrayMenu()
            })
          }
        }
      : {})
  }
}
