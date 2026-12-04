import { app, BrowserWindow, session, ipcMain, dialog, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sandboxWorkspace, acquireServer, allowedDocument, allowedExternalLink, allowedSupportDownload, preferences, failurePage, trustedFirstRunFrame, selectFirstRunDirectory, trustedDesktopSettingsFrame, loginStartup, startupDiagnostic } from './shell.mjs';
let runtimeLog;
let packagedPaths; let startupEnv;

export async function prepareShell({ workspace } = {}) {
  if (app.isPackaged) {
    startupEnv = { ...process.env };
    const { preparePackagedStartup } = await import(pathToFileURL(path.join(process.resourcesPath, 'core/desktop/electron/runtime.mjs')).href);
    const paths = await preparePackagedStartup();
    packagedPaths = paths;
    for (const [key, directory] of [['userData', 'electron-profile'], ['sessionData', 'electron-session'], ['crashDumps', 'crashes']]) {
      const value = path.join(paths.cacheRoot, directory); await fs.mkdir(value, { recursive: true }); app.setPath(key, value);
    }
    app.setAppLogsPath(path.join(paths.cacheRoot, 'logs'));
    const { RuntimeLog } = await import(pathToFileURL(path.join(process.resourcesPath, 'core/workflow/tools/lib/runtime_logging.mjs')).href);
    runtimeLog = new RuntimeLog({ env: process.env, warning: code => process.stderr.write(`[logging] ${code}\n`) });
    await runtimeLog.write('GUI_STARTED', { subsystem: 'gui' });
    return paths.userDataRoot;
  }
  const root = await sandboxWorkspace(workspace);
  await Promise.all(['electron-profile', 'electron-session', 'crashes', '.cache/native-debug'].map(name => fs.mkdir(path.join(root, name), { recursive: true })));
  app.setPath('userData', path.join(root, 'electron-profile'));
  app.setPath('sessionData', path.join(root, 'electron-session'));
  app.setPath('crashDumps', path.join(root, 'crashes'));
  app.setAppLogsPath(path.join(root, '.cache/native-debug'));
  const { RuntimeLog } = await import('../../workflow/tools/lib/runtime_logging.mjs');
  runtimeLog = new RuntimeLog({ applicationRoot: root, env: { PAPERECHO_APPLICATION_ROOT: root }, warning: code => process.stderr.write(`[logging] ${code}\n`) });
  await runtimeLog.write('GUI_STARTED', { subsystem: 'gui' });
  return root;
}
export async function startShell({ root, show = true } = {}) {
  // The profile gives each sandbox workspace its own Electron single-instance lock.
  if (!app.requestSingleInstanceLock()) { app.quit(); return null; }
  let window; let lease; let quitting = false; let relaunch = false; let selectingDirectory = false;
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
  app.on('before-quit', event => {
    if (quitting) return;
    event.preventDefault(); quitting = true;
    Promise.resolve(lease?.close()).finally(async () => {
      await runtimeLog?.write('GUI_EXIT', { subsystem: 'gui' });
      if (relaunch) {
        // Drop only internally derived bootstrap overrides after old-owner logging ends.
        for (const key of ['PAPERECHO_LAYOUT', 'PAPERECHO_DATA_ROOT', 'PAPERECHO_WORKSPACE_ID', 'PAPERECHO_CACHE_ROOT', 'PAPERECHO_APPLICATION_ROOT', 'PAPERECHO_RESOURCE_ROOT']) {
          if (startupEnv[key] === undefined) delete process.env[key]; else process.env[key] = startupEnv[key];
        }
        try { app.relaunch({ args: process.argv.slice(1) }); }
        catch { dialog.showErrorBox('需要重新启动', '启动位置已保存。请关闭后重新打开 PaperEcho；旧目录和数据保持不变。'); }
      }
      app.quit();
    });
  });
  app.on('window-all-closed', () => app.quit());
  await app.whenReady();
  const partition = session.fromPartition('paperecho-poc'); // Memory-only cookies, no shared browser profile.
  partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', (event, item, source) => {
    const allowed = source === window?.webContents && allowedSupportDownload({ url: item.getURL(), mime: item.getMimeType(),
      filename: item.getFilename(), bytes: item.getTotalBytes(), documentURL: source.getURL() }, origin);
    if (!allowed) { event.preventDefault(); return; }
    item.setSaveDialogOptions({ title: '保存 PaperEcho 诊断包', filters: [{ name: 'ZIP 诊断包', extensions: ['zip'] }] });
  });
  window = new BrowserWindow({ width: 1366, height: 768, minWidth: 390, minHeight: 600, show, autoHideMenuBar: true, icon: app.isPackaged ? path.join(process.resourcesPath, 'core/desktop/electron/icons/paperecho.png') : path.join(app.getAppPath(), 'icons/paperecho.png'), webPreferences: { ...preferences, session: partition, preload: path.join(app.getAppPath(), 'preload.cjs') } });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (origin && allowedExternalLink(url, window.webContents.getURL(), origin)) {
      void shell.openExternal(url).catch(() => dialog.showErrorBox('无法打开浏览器', '请稍后重试，或在浏览器中打开 PaperEcho 的 GitHub 页面。'));
    }
    return { action: 'deny' };
  });
  window.webContents.on('render-process-gone', () => { void runtimeLog?.write('GUI_RENDERER_GONE', { subsystem: 'gui' }); });
  app.on('child-process-gone', () => { void runtimeLog?.write('GUI_CHILD_GONE', { subsystem: 'gui' }); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  let origin;
  ipcMain.handle('login-startup', (event, action, enabled) => {
    if (!trustedDesktopSettingsFrame(event, window.webContents, origin) || !['status', 'set'].includes(action) || action === 'set' && typeof enabled !== 'boolean') return { available: false, error: 'LOGIN_STARTUP_UNAVAILABLE' };
    return loginStartup(app, action === 'set' ? { enabled } : {});
  });
  ipcMain.handle('first-run-directory', async (event, action) => {
    if (!app.isPackaged || !['darwin', 'win32'].includes(process.platform) || !lease?.owned || !trustedFirstRunFrame(event, window.webContents, origin) || !['status', 'choose'].includes(action)) return { available: false, error: 'STARTUP_SELECTION_UNAVAILABLE' };
    if (selectingDirectory) return { available: false, error: 'STARTUP_SELECTION_BUSY' };
    try {
      const owner = await import(pathToFileURL(path.join(process.resourcesPath, 'core/workflow/tools/lib/startup_location.mjs')).href);
      if (owner.explicitStartupLocation(startupEnv)) return { available: false };
      await owner.assertFirstRunBlank(packagedPaths);
      if (action === 'status') return { available: true };
      selectingDirectory = true;
      return await selectFirstRunDirectory({ paths: packagedPaths, env: startupEnv, owner,
        choose: () => dialog.showOpenDialog(window, { title: '选择数据目录', properties: ['openDirectory', 'dontAddToRecent'] }),
        confirm: async target => (await dialog.showMessageBox(window, { type: 'question', title: '确认数据目录', message: '保存位置并重新启动 PaperEcho？', detail: `新目录：${target}\n请选择空白目录或已确认核心的工作区。保存后将重启。`, buttons: ['取消', '保存并重新启动'], defaultId: 0, cancelId: 0 })).response === 1,
        restart: async () => { await lease.close(); lease = null; relaunch = true; setImmediate(() => app.quit()); },
      });
    } catch (error) {
      const code = error.code || error.message;
      return { available: false, error: /^(STARTUP_|RUNTIME_|CREDENTIAL_|INSPECTION_)[A-Z_]+$/.test(code || '') ? code : 'STARTUP_SELECTION_FAILED' };
    } finally { selectingDirectory = false; }
  });
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) window.webContents.on(name, (event, url) => {
    if (!origin || !allowedDocument(event.url || url, origin)) event.preventDefault();
  });
  let startupStage = 'service';
  let errorPage = failurePage;
  try {
    lease = await acquireServer(root, app.isPackaged ? { env: process.env } : {});
    origin = new URL(lease.url).origin;
    partition.webRequest.onBeforeRequest((details, callback) => {
      // No remote network, file:, web sockets or alternate loopback listeners.
      callback({ cancel: details.url !== errorPage && new URL(details.url).origin !== origin });
    });
    startupStage = 'page';
    await window.loadURL(lease.url);
    await runtimeLog?.write('GUI_READY', { subsystem: 'gui' });
  } catch (error) {
    const diagnostic = startupDiagnostic(error, startupStage);
    errorPage = diagnostic.page;
    process.stderr.write(JSON.stringify({ event: 'GUI_LOAD_FAILED', stage: startupStage, category: diagnostic.kind, code: diagnostic.detail }) + '\n');
    await runtimeLog?.write('GUI_LOAD_FAILED', { subsystem: 'gui' });
    await lease?.close(); lease = null;
    await window.loadURL(errorPage);
  }
  return { window, lease, root };
}
if (import.meta.url.startsWith(pathToFileURL(app.getAppPath()).href + '/') || process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (app.isPackaged && process.argv[1] === '--headless') {
    // Native executable entry: no shell, BrowserWindow, UI setup or single-instance
    // GUI lock. Production children use the already verified RunAsNode fuse.
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS; delete env.NODE_PATH;
    // Block the browser event loop until the embedded Node entry exits, before
    // Electron reaches ready. Runner owns workflow timeouts and child cleanup.
    const child = spawnSync(process.execPath, [path.join(process.resourcesPath, 'core/desktop/electron/headless.mjs'), ...process.argv.slice(2)], { env, shell: false, windowsHide: true, stdio: 'inherit' });
    app.exit(child.status ?? 2);
  } else {
  const root = await prepareShell();
  if (app.isPackaged && process.argv.includes('--smoke')) {
    const { smoke } = await import(pathToFileURL(path.join(process.resourcesPath, 'core/tests/helpers/electron_smoke.mjs')).href);
    // The diagnostic runs only against an explicitly provisioned dummy workspace.
    if (await fs.readFile(path.join(root, '.packaged-smoke-fixture'), 'utf8') !== 'dummy-only') throw new Error('SMOKE_FIXTURE_REQUIRED');
    const outputRoot = process.argv.includes('--smoke-restore') ? path.join(process.env.PAPERECHO_CACHE_ROOT, 'smoke') : path.join(root, 'smoke');
    void smoke({ root, outputRoot, prepare: false, startShellImpl: startShell });
  } else {
  // Resolve the ESM entry before waiting for ready; only path setup is top-level awaited.
  startShell({ root }).catch(() => { process.stderr.write('PAPERECHO_POC_START_FAILED\n'); app.exit(1); });
  }
  }
}
