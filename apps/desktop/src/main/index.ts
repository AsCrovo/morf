import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { BrowserWindow, app, safeStorage, session, shell } from 'electron';

import { IPC_CHANNELS } from '../shared/channels';
import { ConfigStore } from './config-store';
import { registerIpcHandlers } from './ipc-handlers';
import { PresetStore } from './preset-store';
import { QueueService } from './queue-service';
import { SecretStore } from './secret-store';

const isDev = !app.isPackaged && Boolean(process.env['ELECTRON_RENDERER_URL']);

/**
 * Resolve the packaged/source application icon for the BrowserWindow. In a
 * packaged `asar` build `app.isPackaged` is true and build resources are
 * available through `process.resourcesPath` (extraResources) or the asar root.
 */
function resolveWindowIcon(): string | undefined {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icon.png'),
        path.join(process.resourcesPath, 'build', 'icon.png'),
        path.join(app.getAppPath(), 'build', 'icon.png'),
        path.join(__dirname, '../../build/icon.png'),
      ]
    : [
        path.join(__dirname, '../../build/icon.png'),
        path.join(__dirname, '../../../build/icon.png'),
        path.join(app.getAppPath(), 'build', 'icon.png'),
        path.join(process.cwd(), 'apps/desktop/build/icon.png'),
      ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // ignore unreadable candidate
    }
  }
  return undefined;
}

const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss: http://localhost:* http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

let mainWindow: BrowserWindow | null = null;
let queueService: QueueService | null = null;

function createWindow(): BrowserWindow {
  const iconPath = resolveWindowIcon();
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#0b0d12',
    title: 'Morf',
    ...(iconPath ? { icon: iconPath } : {}),
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  window.once('ready-to-show', () => {
    window.show();
  });

  // Never let untrusted content navigate or open new Electron windows.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', (event, url) => {
    const allowedDevUrl = process.env['ELECTRON_RENDERER_URL'];
    if (allowedDevUrl && url.startsWith(allowedDevUrl)) return;
    const rendererIndexUrl = pathToFileURL(path.join(__dirname, '../renderer/index.html')).toString();
    if (url === rendererIndexUrl || url.startsWith(`${rendererIndexUrl}#`)) return;
    event.preventDefault();
  });

  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });

  const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
  if (rendererUrl) {
    void window.loadURL(rendererUrl);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  return window;
}

function installCsp(): void {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = isDev ? DEV_CSP : PRODUCTION_CSP;
    const headers = { ...details.responseHeaders };
    // Drop any pre-existing CSP header to avoid duplicate/conflicting policies.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key];
    }
    headers['Content-Security-Policy'] = [csp];
    callback({ responseHeaders: headers });
  });
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send(channel, payload);
    } catch {
      // Window may be mid-teardown.
    }
  }
}

async function resolveSafeStorageAvailability(): Promise<boolean> {
  if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
    try {
      const available = await Promise.race([
        safeStorage.isAsyncEncryptionAvailable(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
      ]);
      return available === true;
    } catch {
      return false;
    }
  }
  try {
    return safeStorage.isEncryptionAvailable() === true;
  } catch {
    return false;
  }
}

async function bootstrap(): Promise<void> {
  const userDataDir = app.getPath('userData');
  const configStore = new ConfigStore({ userDataDir });
  configStore.load();

  // Electron 45 deprecates the synchronous availability probe; resolve it once
  // up front before any IPC channel can observe availability.
  const encryptionAvailable = await resolveSafeStorageAvailability();
  const secretStore = new SecretStore({
    userDataDir,
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (plain: string) => safeStorage.encryptString(plain),
      decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
    },
  });

  const presetStore = new PresetStore({ userDataDir });
  const service = new QueueService({
    configStore,
    secretStore,
    presetStore,
    managedBinDir: path.join(userDataDir, 'bin'),
  });
  queueService = service;

  service.subscribeQueueEvents((event) => {
    broadcast(IPC_CHANNELS.queueEvent, event);
  });
  service.subscribeSnapshots((snapshot) => {
    broadcast(IPC_CHANNELS.queueSnapshotEvent, snapshot);
  });
  service.subscribeDownloadProgress((event) => {
    broadcast(IPC_CHANNELS.envDownloadProgress, event);
  });

  registerIpcHandlers({
    configStore,
    secretStore,
    presetStore,
    queueService: service,
    getWindow: () => mainWindow,
  });

  mainWindow = createWindow();

  // Prime environment discovery in the background so the first render is fast.
  void service.detectEnvironment(false).catch(() => {
    // Environment errors are surfaced through `env:detect` to the renderer.
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.morf.desktop');
    }
    installCsp();
    await bootstrap();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    const service = queueService;
    const finish = (): void => {
      app.quit();
    };
    if (service) {
      void service.dispose().then(finish, finish);
    } else {
      finish();
    }
  });
}
