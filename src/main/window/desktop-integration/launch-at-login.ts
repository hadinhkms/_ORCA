import { access, mkdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { app, shell } from 'electron'
import {
  argvRequestsStartInTray,
  START_IN_TRAY_ARG
} from '../../../shared/app-lifecycle/launch/background-open-argv'
import { mainProcessState as state } from '../../startup/main-process-state'
import {
  isBackgroundLaunch,
  isOrcadSidecarLaunch
} from '../activation/foreground-activation-policy'

const WINDOWS_DEV_STARTUP_SHORTCUT_NAME = 'Orca Dashboard Web.lnk'
const WINDOWS_DEV_STARTUP_LEGACY_VBS_NAME = 'Orca Dashboard Web.vbs'

let cachedWindowsDevSupported: boolean | null = null
let cachedWindowsDevEnabled = false
let windowsDevStateProbe: Promise<void> | null = null

function escapeDesktopExecArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function resolveLinuxAutostartPath(env: NodeJS.ProcessEnv = process.env): string {
  const configRoot = env.XDG_CONFIG_HOME?.trim() || join(os.homedir(), '.config')
  return join(configRoot, 'autostart', 'orca.desktop')
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function removeFileIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }
}

async function syncLinuxAutostart(
  enabled: boolean,
  execPath: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const desktopFilePath = resolveLinuxAutostartPath(env)
  if (!enabled) {
    await removeFileIfExists(desktopFilePath)
    return
  }
  const targetExecutable = env.APPIMAGE?.trim() || execPath
  await mkdir(dirname(desktopFilePath), { recursive: true })
  const contents = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Orca',
    `Exec=${escapeDesktopExecArg(targetExecutable)} ${START_IN_TRAY_ARG}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n')
  await writeFile(desktopFilePath, contents, 'utf8')
}

/** macOS login items cannot carry arguments, so a login launch is recognised by how the OS started it. */
export function launchRequestsStartInTray(launchAtLoginEnabled: boolean): boolean {
  return (
    argvRequestsStartInTray(process.argv) ||
    (process.platform === 'darwin' &&
      app.isPackaged &&
      launchAtLoginEnabled &&
      app.getLoginItemSettings().wasOpenedAtLogin)
  )
}

let launchAtLoginSync = Promise.resolve()

/**
 * Registers or removes Orca as an OS login item so the desktop server starts in the tray on boot.
 * Only packaged desktop launches touch OS startup entries; dev, E2E, serve, and sidecar runs skip.
 */
export function syncLaunchAtLoginSetting(enabled: boolean): Promise<void> {
  launchAtLoginSync = launchAtLoginSync.then(async () => {
    if (
      !app.isPackaged ||
      state.isServeMode ||
      isBackgroundLaunch() ||
      isOrcadSidecarLaunch() ||
      Boolean(process.env.ORCA_E2E_USER_DATA_DIR)
    ) {
      return
    }
    try {
      if (process.platform === 'linux') {
        await syncLinuxAutostart(enabled, process.execPath, process.env)
        return
      }
      if (process.platform === 'win32' || process.platform === 'darwin') {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          ...(process.platform === 'win32'
            ? { path: process.execPath }
            : { openAsHidden: enabled }),
          args: enabled ? [START_IN_TRAY_ARG] : []
        })
      }
    } catch (error) {
      console.warn('[startup] Failed to update launch-at-login setting:', error)
    }
  })
  return launchAtLoginSync
}

function resolveWindowsStartupDir(env: NodeJS.ProcessEnv = process.env): string {
  const appData = env.APPDATA?.trim() || join(os.homedir(), 'AppData', 'Roaming')
  return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
}

function getWindowsDevAutostartPaths(): {
  appRoot: string
  vbsPath: string
  iconPath: string
  startupDir: string
  shortcutPath: string
  legacyVbsPath: string
} {
  const appRoot = app.getAppPath()
  const startupDir = resolveWindowsStartupDir()
  return {
    appRoot,
    vbsPath: join(appRoot, 'start-dashboard-web.vbs'),
    iconPath: join(appRoot, 'resources', 'build', 'icon.ico'),
    startupDir,
    shortcutPath: join(startupDir, WINDOWS_DEV_STARTUP_SHORTCUT_NAME),
    legacyVbsPath: join(startupDir, WINDOWS_DEV_STARTUP_LEGACY_VBS_NAME)
  }
}

function isAutostartLaunchEligible(): boolean {
  return (
    !state.isServeMode &&
    !isBackgroundLaunch() &&
    !isOrcadSidecarLaunch() &&
    !process.env.ORCA_E2E_USER_DATA_DIR
  )
}

/** Hydrate Windows dev Startup shortcut state asynchronously so the tray menu stays non-blocking. */
export function refreshTrayAutostartState(onUpdated?: () => void): void {
  if (process.platform !== 'win32' || app.isPackaged || !isAutostartLaunchEligible()) {
    return
  }
  if (windowsDevStateProbe) {
    return
  }
  const paths = getWindowsDevAutostartPaths()
  windowsDevStateProbe = Promise.all([
    pathExists(paths.vbsPath),
    pathExists(paths.shortcutPath),
    pathExists(paths.legacyVbsPath)
  ])
    .then(([hasLauncher, hasShortcut, hasLegacyVbs]) => {
      const nextEnabled = hasLauncher && (hasShortcut || hasLegacyVbs)
      const changed =
        cachedWindowsDevSupported !== hasLauncher || cachedWindowsDevEnabled !== nextEnabled
      cachedWindowsDevSupported = hasLauncher
      cachedWindowsDevEnabled = nextEnabled
      if (changed) {
        onUpdated?.()
      }
    })
    .catch((error) => {
      console.warn('[startup] Failed to probe Windows Startup shortcut state:', error)
    })
    .finally(() => {
      windowsDevStateProbe = null
    })
}

/** True when the tray menu can read and toggle OS autostart for this launch. */
export function isTrayAutostartSupported(): boolean {
  if (!isAutostartLaunchEligible()) {
    return false
  }
  if (app.isPackaged) {
    return process.platform === 'win32' || process.platform === 'darwin'
  }
  return process.platform === 'win32' && cachedWindowsDevSupported !== false
}

export function isTrayAutostartEnabled(): boolean {
  if (!isTrayAutostartSupported()) {
    return false
  }
  if (app.isPackaged) {
    return app.getLoginItemSettings().openAtLogin
  }
  return cachedWindowsDevEnabled
}

export async function setTrayAutostartEnabled(enabled: boolean): Promise<boolean> {
  if (!isTrayAutostartSupported()) {
    return false
  }
  if (app.isPackaged) {
    await syncLaunchAtLoginSetting(enabled)
    return isTrayAutostartEnabled()
  }
  const paths = getWindowsDevAutostartPaths()
  if (!(await pathExists(paths.vbsPath))) {
    cachedWindowsDevSupported = false
    cachedWindowsDevEnabled = false
    return false
  }
  try {
    // Always remove the legacy .vbs wrapper so Windows never runs both entries.
    await removeFileIfExists(paths.legacyVbsPath)
    if (!enabled) {
      await removeFileIfExists(paths.shortcutPath)
      cachedWindowsDevEnabled = false
      return false
    }
    await mkdir(paths.startupDir, { recursive: true })
    const systemRoot = process.env.SystemRoot?.trim() || 'C:\\Windows'
    const hasIcon = await pathExists(paths.iconPath)
    const written = shell.writeShortcutLink(paths.shortcutPath, 'create', {
      target: join(systemRoot, 'System32', 'wscript.exe'),
      args: `"${paths.vbsPath}" --open`,
      cwd: paths.appRoot,
      description: 'Start Orca Host and open Web Dashboard',
      ...(hasIcon ? { icon: paths.iconPath, iconIndex: 0 } : {})
    })
    cachedWindowsDevEnabled = written && (await pathExists(paths.shortcutPath))
    return cachedWindowsDevEnabled
  } catch (error) {
    console.warn('[startup] Failed to update Windows Startup shortcut:', error)
    return cachedWindowsDevEnabled
  }
}
