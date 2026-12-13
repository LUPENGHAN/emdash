import { join } from 'node:path';
import { app, BrowserWindow, shell } from 'electron';
import { requestNormalStart } from '@main/bootstrap/core/boot-guard';
import { getLogFilePath } from '@main/host/file-logger';
import { log } from '@main/lib/logger';
import { injectBootstrap, type RecoveryState } from './recovery-bootstrap';
import recoveryHtmlTemplate from './recovery.html?raw';

export type RecoveryWindowOptions = {
  errorMessage: string;
  timedOut?: boolean;
};

let recoveryWindow: BrowserWindow | undefined;

export async function showRecoveryWindow(options: RecoveryWindowOptions): Promise<BrowserWindow> {
  if (recoveryWindow && !recoveryWindow.isDestroyed()) {
    recoveryWindow.show();
    recoveryWindow.focus();
    return recoveryWindow;
  }

  function buildState(): RecoveryState {
    return {
      errorMessage: options.errorMessage,
      timedOut: options.timedOut ?? false,
      version: app.getVersion(),
      updaterActive: false,
      updateStatus: 'idle',
      availableVersion: undefined,
      downloadProgress: undefined,
      error: undefined,
    };
  }

  // Inject the initial state synchronously so the page renders immediately
  // without any async round-trip.
  const html = injectBootstrap(recoveryHtmlTemplate, buildState());

  const window = new BrowserWindow({
    width: 560,
    height: 480,
    minWidth: 440,
    minHeight: 380,
    title: 'Emdash Recovery',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // sandbox: true removes the need for a preload file entirely. The page
      // communicates via emdash-recovery:// navigation URLs instead of IPC.
      sandbox: true,
    },
  });
  recoveryWindow = window;

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Actions are encoded as emdash-recovery://<action> navigation URLs set by
  // the page. The scheme is intentionally unregistered: will-navigate fires
  // before Chromium resolves it, and preventDefault() keeps the page in place.
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    const prefix = 'emdash-recovery://';
    if (!url.startsWith(prefix)) return;
    const action = url.slice(prefix.length);
    void dispatchAction(action);
  });

  async function dispatchAction(action: string): Promise<void> {
    switch (action) {
      case 'restart':
        requestNormalStart();
        app.relaunch();
        app.exit(0);
        break;

      case 'open-logs': {
        const logFilePath = getLogFilePath();
        if (logFilePath) {
          shell.showItemInFolder(logFilePath);
        } else {
          await shell.openPath(join(app.getPath('userData'), 'logs'));
        }
        break;
      }

      case 'quit':
        app.quit();
        break;

      default:
        log.warn('Recovery: unknown action', { action });
    }
  }

  window.on('closed', () => {
    if (recoveryWindow === window) recoveryWindow = undefined;
    app.quit();
  });
  window.once('ready-to-show', () => window.show());

  // Load as a data URL — no file on disk to mis-resolve. The full HTML is
  // already inlined as a string by the ?raw import at build time.
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  return window;
}
