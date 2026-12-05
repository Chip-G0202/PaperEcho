// Real browser UI: use the existing runtime, owners, authenticated HTTP and renderer.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
const repo = fileURLToPath(new URL('../../', import.meta.url));
function installedRuntime() {
  if (!process.versions.electron) return null;
  const root = process.platform === 'darwin' ? path.resolve(process.execPath, '../..') : path.dirname(process.execPath);
  const resources = path.join(root, process.platform === 'darwin' ? 'Resources/core' : 'resources/core');
  return ['desktop/electron/headless.mjs', 'desktop/electron-poc/headless.mjs'].some(file => fs.existsSync(path.join(resources, file))) ? { root, resources } : null;
}
function locations(applicationRoot, env) {
  const installed = installedRuntime();
  const root = applicationRoot || env.PAPERECHO_APPLICATION_ROOT || installed?.root || repo;
  const resources = env.PAPERECHO_RESOURCE_ROOT || (root === installed?.root ? installed.resources : root);
  const modules = fs.existsSync(path.join(repo, 'workflow/tools/web/server.mjs')) ? repo : resources;
  return { root, resources, modules };
}
const load = (root, file) => import(pathToFileURL(path.join(root, file)).href);
export async function matchesBrowserWorkbenchOwner(record, env) {
  const { modules } = locations(undefined, env);
  const { matchesControlCenterOwner } = await load(modules, 'workflow/tools/web/launcher.mjs');
  return matchesControlCenterOwner(record.url, record);
}
export async function browserEnvironment({ applicationRoot, env = process.env } = {}) {
  const { root, resources, modules } = locations(applicationRoot, env);
  const { resolveFormalStartupEnvironment } = await load(modules, 'workflow/tools/lib/startup_location.mjs');
  const selected = await resolveFormalStartupEnvironment({ applicationRoot: root, env });
  const next = { ...selected, PAPERECHO_LAYOUT: selected.PAPERECHO_LAYOUT || 'installed', PAPERECHO_APPLICATION_ROOT: root, PAPERECHO_RESOURCE_ROOT: resources };
  if (next.PAPERECHO_LAYOUT === 'dev') throw new Error('BROWSER_DEV_LAYOUT_FORBIDDEN');
  if (!next.PAPERECHO_DATA_ROOT && !next.PAPERECHO_WORKSPACE_ID) next.PAPERECHO_WORKSPACE_ID = 'default';
  return next;
}
export async function startBrowserWorkbench({ applicationRoot, env = process.env, port = 8765, openBrowser = false, openBrowserImpl, statusOnly = false, embedParents = [], pairOrigin } = {}) {
  const { root, modules } = locations(applicationRoot, env);
  const { isSupportedNodeVersion } = await load(modules, 'workflow/tools/lib/node_runtime_support.mjs');
  if (!isSupportedNodeVersion()) throw new Error('RUNTIME_REQUIRED');
  let runtimeEnv = await browserEnvironment({ applicationRoot: root, env });
  const bootstrap = await load(modules, 'workflow/tools/lib/runtime_config.mjs');
  const { activeCoreEnvironment } = await load(modules, 'workflow/tools/lib/active_core.mjs');
  const active = await activeCoreEnvironment(bootstrap.resolveRuntimePaths({ applicationRoot:root, env:runtimeEnv }), runtimeEnv);
  runtimeEnv = active.env;
  const core = active.binding?.resourceRoot || modules;
  const application = active.binding?.applicationRoot || root;
  // The existing dotenv module resolves its default path before checking skip.
  // Bind only the selected bootstrap paths during first import, never user secrets.
  const bootstrapKeys = ['PAPERECHO_SKIP_DOTENV','PAPERECHO_LAYOUT','PAPERECHO_APPLICATION_ROOT','PAPERECHO_RESOURCE_ROOT','PAPERECHO_DATA_ROOT','PAPERECHO_CACHE_ROOT','PAPERECHO_WORKSPACE_ID'];
  const previous = new Map(bootstrapKeys.map(key => [key, process.env[key]]));
  for (const key of bootstrapKeys) { if (runtimeEnv[key] === undefined) delete process.env[key]; else process.env[key] = runtimeEnv[key]; }
  process.env.PAPERECHO_SKIP_DOTENV = '1';
  let runtime, web, launcher, owners;
  try {
    [runtime, web, launcher, owners] = await Promise.all([
      load(core, 'workflow/tools/lib/runtime_config.mjs'), load(core, 'workflow/tools/web/server.mjs'),
      load(core, 'workflow/tools/web/launcher.mjs'),
      load(core, 'workflow/tools/lib/control_application_services.mjs'),
    ]);
  } finally { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  const paths = runtime.prepareRuntimePaths(runtime.resolveRuntimePaths({ applicationRoot: application, env: runtimeEnv }), { readOnly: statusOnly });
  const startup = await web.resolveControlCenterStartup({ root:application, env: runtimeEnv, readOnly: statusOnly });
  const instance = web.controlCenterInstance(application, startup.context);
  const ports = port === 0 ? [] : launcher.controlCenterPorts(instance, port);
  const build = await web.controlCenterBuild();
  const discover = (wait = true) => launcher.discoverWorkspaceControlCenter(startup, ports, { wait, build });
  if (statusOnly) {
    const found = await discover(false);
    return found?.status === 'same' ? { status: 'ready', url: found.url }
      : { status: found?.status === 'changed' ? 'restart_required' : found?.status === 'starting' ? 'starting' : 'not_running' };
  }
  let running;
  for (let attempt = 0; attempt < Math.max(2, ports.length); attempt++) {
    const selected = await discover() || (port === 0 ? { port: 0, status: 'vacant' } : null);
    if (!selected) throw new Error('PORT_OCCUPIED');
    if (selected.status === 'changed') throw new Error('WORKBENCH_RESTART_REQUIRED');
    if (selected.status === 'same') {
      if (pairOrigin) throw new Error('WORKBENCH_PAIRING_NEEDS_OWNER');
      const owner = await web.controlCenterOwner(application,startup.context);
      if (owner?.url !== selected.url) throw new Error('WORKBENCH_ALREADY_RUNNING');
      running = { url:selected.url, owned:false, owner, close:async () => {} };
      break;
    }
    const services = owners.createControlServices(startup);
    const automation = services.automation;
    // Browser startup/credential refresh only reads registration. Explicit user
    // automation saves retain ConfigService's existing afterSave owner and guards.
    services.automation = { status: () => automation.status(), reconcile: () => automation.status() };
    try {
      const server = await web.startControlCenter({ ...startup, services, host: '127.0.0.1', port: selected.port, allowShutdown: false, embedParents, pairOrigin });
      const finish = server.finish ?? (async () => {
        // An already bound older Core may not expose the graceful owner API.
        await services.manualRun.job?.catch(() => {});
        await server.close();
      });
      running = { ...server, owned: true, finish }; break;
    } catch (error) { if (error.code !== 'EADDRINUSE' && error.message !== 'WORKBENCH_ALREADY_RUNNING') throw error; }
  }
  if (!running) throw new Error('PORT_OCCUPIED');
  try { await launcher.waitUntilReady(() => launcher.inspectControlCenter(running.url, instance, undefined, web.controlCenterWorkspace(application, startup.context), build).then(status => status === 'same')); }
  catch (error) { await running.close(); throw error; }
  let browserOpened = false;
  if (openBrowser) {
    try { await (openBrowserImpl || launcher.openDefaultBrowser)(running.url); browserOpened = true; }
    catch { /* Keep the owned foreground backend usable at its printed URL. */ }
  }
  return { ...running, context: startup.context, paths, browserOpened };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const env = { ...process.env }, args = process.argv.slice(2);
  let statusOnly = false, openBrowser = true, pairOrigin;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--status') statusOnly = true;
    else if (args[i] === '--no-open') openBrowser = false;
    else if (args[i] === '--pair-dsh' && !pairOrigin && args[i+1] && !args[i+1].startsWith('--')) pairOrigin = args[++i];
    else if (args[i] === '--user-data-root' && path.isAbsolute(args[i + 1] || '')) {
      env.PAPERECHO_DATA_ROOT = args[++i]; env.PAPERECHO_LAYOUT = 'installed';
    } else {
      console.error('启动参数无效。数据目录必须是绝对路径。');
      process.exitCode = 1; break;
    }
  }
  if (!process.exitCode) startBrowserWorkbench({ env, openBrowser: openBrowser && !statusOnly, statusOnly, pairOrigin }).then(result => {
    if (statusOnly) { console.log(JSON.stringify(result)); return; }
    const { url, owned, close, browserOpened, invitePairing } = result;
    console.log(`PaperEcho 浏览器工作台：${url}/#home`);
    if (openBrowser && !browserOpened) console.error('无法自动打开浏览器，请复制上方地址到浏览器。');
    console.log(owned ? '停止：返回此终端按 Ctrl+C。关闭浏览器不会停止本地服务。' : '已复用现有工作空间服务；停止服务请返回原启动窗口。');
    if (pairOrigin && invitePairing) {
      const invite = () => console.log(`PaperEcho DSH 一次性配对码：${invitePairing()}`);
      invite();
      if (process.stdin.isTTY) {
        console.log('配对码五分钟内有效。按回车生成新码。');
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', invite);
      }
    }
    if (owned) { const stop = () => { process.stdin.pause(); void (pairOrigin ? result.finish() : close()); }; process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  }).catch(error => {
    const diagnostic = error.code || error.message;
    if (statusOnly) console.log(JSON.stringify({ status: 'unavailable', error: /^[A-Z][A-Z0-9_]{1,80}$/.test(diagnostic || '') ? diagnostic : 'START_FAILED' }));
    else {
      if (/^[A-Z][A-Z0-9_]{1,80}$/.test(diagnostic || '')) console.error(`错误代码：${diagnostic}`);
      const messages = { WORKBENCH_RESTART_REQUIRED: '此工作区的配置或构建不同，请从原入口停止现有服务后重开。',
        PORT_OCCUPIED: '候选端口被无法确认的程序占用，请检查端口占用后重试。',
        MIGRATION_CANONICAL_CONFIG_REQUIRED: '此工作区使用旧版配置，请参照升级文档从备份迁移。',
        MIGRATION_FEEDBACK_ADMISSIONS_REQUIRED: '请使用原加密备份重新执行 migrate --activate，再打开工作台。' };
      console.error(messages[diagnostic] || '工作台启动失败。请确认 PaperEcho 已安装，或源码环境具备 Node.js 24/26 LTS 与项目依赖。');
    }
    process.exitCode = 1;
  });
}
