import { ipcMain, shell, app } from 'electron'
import os from 'node:os'
import path from 'path'
import fs from 'node:fs'
import { diagnosticsService } from '../services/DiagnosticsService.js'
import { getDataDirectory, getLogDirectory } from '../paths.js'

const LINUX_AUTOSTART_FILE = () => path.join(os.homedir(), '.config', 'autostart', 'facenox.desktop')

function getLinuxOpenAtLogin(): boolean {
  try {
    return fs.existsSync(LINUX_AUTOSTART_FILE())
  } catch {
    return false
  }
}

function setLinuxOpenAtLogin(enabled: boolean): void {
  const desktopFile = LINUX_AUTOSTART_FILE()
  if (!enabled) {
    if (fs.existsSync(desktopFile)) fs.unlinkSync(desktopFile)
    return
  }
  fs.mkdirSync(path.dirname(desktopFile), { recursive: true })
  const execPath = process.env.APPIMAGE || process.execPath
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Facenox',
    `Exec="${execPath}"`,
    'X-GNOME-Autostart-enabled=true',
    'Terminal=false',
    ''
  ].join('\n')
  fs.writeFileSync(desktopFile, entry, 'utf8')
}

export function registerSystemHandlers() {
  ipcMain.handle('system:get-stats', () => {
    const cpu = process.getCPUUsage()
    const memory = process.getSystemMemoryInfo()

    return {
      cpu: cpu.percentCPUUsage,
      memory: {
        total: memory.total,
        free: memory.free,
        appUsage: process.memoryUsage().rss
      }
    }
  })

  ipcMain.handle('system:export-health', async () => {
    const report = await diagnosticsService.generateHealthReport()
    const path = await diagnosticsService.exportReportToDisk(report)
    shell.showItemInFolder(path)
    return { success: true, path }
  })

  ipcMain.handle('system:open-data-dir', async () => {
    const dataPath = getDataDirectory()
    fs.mkdirSync(dataPath, { recursive: true })
    const error = await shell.openPath(dataPath)
    return error ? { success: false, path: dataPath, error } : { success: true, path: dataPath }
  })

  ipcMain.handle('system:open-install-dir', async () => {
    const installPath = app.isPackaged ? path.dirname(process.execPath) : app.getAppPath()
    await shell.openPath(installPath)
    return { success: true, path: installPath }
  })

  ipcMain.handle('system:open-log-file', async () => {
    const logDir = getLogDirectory()
    const logFile = path.join(logDir, 'facenox.log')
    if (!fs.existsSync(logFile)) {
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true })
      }
      fs.writeFileSync(logFile, '')
    }
    const errorMsg = await shell.openPath(logFile)
    if (errorMsg) {
      shell.showItemInFolder(logFile)
    }
    return errorMsg ? { success: false, path: logFile, error: errorMsg } : { success: true, path: logFile }
  })

  ipcMain.handle('system:get-open-at-login', () => {
    if (process.platform === 'linux') {
      return { supported: true, openAtLogin: getLinuxOpenAtLogin() }
    }
    if (process.platform === 'win32' || process.platform === 'darwin') {
      return { supported: true, openAtLogin: Boolean(app.getLoginItemSettings().openAtLogin) }
    }
    return { supported: false, openAtLogin: false }
  })

  ipcMain.handle('system:set-open-at-login', (_event, enabled: boolean) => {
    const next = Boolean(enabled)
    try {
      if (process.platform === 'linux') {
        setLinuxOpenAtLogin(next)
        return { success: true, supported: true, openAtLogin: getLinuxOpenAtLogin() }
      }
      if (process.platform === 'win32' || process.platform === 'darwin') {
        app.setLoginItemSettings({ openAtLogin: next })
        return { success: true, supported: true, openAtLogin: Boolean(app.getLoginItemSettings().openAtLogin) }
      }
      return { success: false, supported: false, openAtLogin: false }
    } catch (error) {
      return {
        success: false,
        supported: true,
        openAtLogin: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })
}
