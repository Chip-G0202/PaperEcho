#!/usr/bin/env node
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseRunnerArgs } from './args.mjs';
import { EXIT_CODES } from './constants.mjs';
import { runFixedModeLauncher } from './launcher.mjs';
import { isSupportedNodeVersion } from '../lib/node_runtime_support.mjs';

const runnerPath = fileURLToPath(new URL('./main.mjs', import.meta.url));
const loadedRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const help = `PaperEcho CLI
  check  --mode <desktop|web|local> [--config <file>]
  run    --mode <desktop|web|local> [--config <file>]
  resume <runId> --mode <desktop|web|local> [--config <file>]
  run    --mode local --input <file-or-dir> [--output-root <path>]
  doctor [--config <file>]
  status [--dsh-identity] [--user-data-root <absolute-path>]
  workbench [--no-open|--stop] [--user-data-root <absolute-path>]
  backup <absolute-path> [--password-stdin]
  migrate <absolute-backup-path> [--archive-to <absolute-path>|--prepare-to <absolute-path>] [--password-stdin]
  migrate <absolute-backup-path> --activate <selection> --source-root <absolute-path> --confirm-quiescent
  migrate <absolute-backup-path> --rollback <selection> --confirm-quiescent
  core inspect
  core inspect --candidate <windows-install-or-source-root>
  core inspect --installed
  core select <absolute-workspace>
  core bind <approved-build> --confirm-quiescent
  core switch <approved-build> <expected-revision> --confirm-quiescent
  version
`;

export async function cliMain(argv, { stdout = process.stdout, stderr = process.stderr, launch = runFixedModeLauncher, env = process.env } = {}) {
  const [command, ...args] = argv;
  const fail = code => {
    stderr.write(JSON.stringify({ schemaVersion: 1, type: 'cli-error', code }) + '\n');
    return EXIT_CODES.configuration;
  };
  if (!isSupportedNodeVersion()) return fail('NODE_24_OR_26_REQUIRED');
  if (argv.length === 1 && ['help', '--help'].includes(command) || !argv.length) {
    stdout.write(help);
    return EXIT_CODES.success;
  }
  if (command === 'version' && !args.length) {
    const pkg = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
    stdout.write(JSON.stringify({ schemaVersion: 1, type: 'version', version: pkg.version }) + '\n');
    return EXIT_CODES.success;
  }
  const explicitTarget = args.some(arg => /^--(?:user-data-root|config|output-root)(?:=|$)/.test(arg));
  if (env.PAPERECHO_WORKSPACE_SELECTION && command !== 'migrate' && explicitTarget) return fail('MIGRATION_SELECTION_CONFLICT');
  if (command !== 'migrate' && !(command === 'core' && args[0] === 'inspect')
    && (env.PAPERECHO_WORKSPACE_SELECTION || env.PAPERECHO_LAYOUT === 'installed' && !explicitTarget)) {
    const { resolveFormalStartupEnvironment } = await import('../lib/startup_location.mjs');
    try { env = await resolveFormalStartupEnvironment({ applicationRoot: env.PAPERECHO_APPLICATION_ROOT, env }); }
    catch (error) { return fail(/^(?:MIGRATION|STARTUP|RUNTIME|INSPECTION|CREDENTIAL)_[A-Z_]+$/.test(error.code || error.message) ? error.code || error.message : 'STARTUP_SELECTION_UNAVAILABLE'); }
  }
  if (command === 'core') {
    const { inspectCoreFiles } = await import('../lib/active_core.mjs');
    try {
      let candidate;
      if (process.platform === 'win32' && ['inspect','bind','switch'].includes(args[0])) {
        const explicit = args.indexOf('--candidate');
        const installed = args.indexOf('--installed');
        const { inspectWindowsCandidate } = await import('../lib/windows_core_candidate.mjs');
        if ((explicit >= 0 && (installed >= 0 || !args[explicit+1] || args.lastIndexOf('--candidate') !== explicit))
          || (installed >= 0 && args.lastIndexOf('--installed') !== installed)) return fail('CLI_ARGUMENT_INVALID');
        let requested = env.PAPERECHO_APPLICATION_ROOT || loadedRoot;
        if (explicit >= 0) requested = args.splice(explicit,2)[1];
        if (installed >= 0) {
          args.splice(installed,1);
          requested = undefined;
        }
        candidate = await inspectWindowsCandidate(requested);
      }
      if (args.length === 1 && args[0] === 'inspect') {
        stdout.write(JSON.stringify(candidate || await inspectCoreFiles(loadedRoot)) + '\n');
      } else if (args.length === 2 && args[0] === 'select') {
        const { selectBoundWorkspace } = await import('../lib/core_binding_service.mjs');
        stdout.write(JSON.stringify(await selectBoundWorkspace({ workspace:args[1], env })) + '\n');
      } else if (/^[a-f0-9]{64}$/.test(args[1] || '') && args.at(-1) === '--confirm-quiescent'
        && (args[0] === 'bind' && args.length === 3 || args[0] === 'switch' && args.length === 4 && /^[1-9]\d*$/.test(args[2]))) {
        const { resolveRuntimePaths } = await import('../lib/runtime_config.mjs');
        const { bindInitialCore, switchActiveCore } = await import('../lib/core_binding_service.mjs');
        if (candidate) env = { ...env, PAPERECHO_APPLICATION_ROOT:candidate.applicationRoot, PAPERECHO_RESOURCE_ROOT:candidate.resourceRoot };
        const paths = resolveRuntimePaths({ applicationRoot:loadedRoot, env });
        const operation = args[0] === 'switch' ? switchActiveCore : bindInitialCore;
        stdout.write(JSON.stringify(await operation({ paths, env, loadedRoot, expectedBuild:args[1], revision:Number(args[2]), confirmQuiescent:true })) + '\n');
      } else return fail('CLI_ARGUMENT_INVALID');
      return EXIT_CODES.success;
    } catch (error) { return fail(/^(CORE|STARTUP)_[A-Z_]+$/.test(error.code) ? error.code : 'CORE_SETUP_FAILED'); }
  }
  if (env.PAPERECHO_LAYOUT === 'installed' && command !== 'migrate' && !explicitTarget) {
    try {
      const { resolveRuntimePaths } = await import('../lib/runtime_config.mjs');
      const { activeCoreEnvironment } = await import('../lib/active_core.mjs');
      const active = await activeCoreEnvironment(resolveRuntimePaths({ applicationRoot:loadedRoot, env }), env);
      if (active.binding && path.relative(active.binding.resourceRoot, loadedRoot) !== '') {
        const target = path.join(active.binding.resourceRoot, 'workflow/tools/runner/cli.mjs');
        const entry = await import(pathToFileURL(target).href);
        return await entry.cliMain(argv, { stdout, stderr, env:active.env });
      }
      env = active.env;
    } catch (error) { return fail(/^CORE_[A-Z_]+$/.test(error.code) ? error.code : 'CORE_BINDING_UNAVAILABLE'); }
  }
  if (command === 'doctor') {
    const validConfig = args.length === 0 || args.length === 1 && /^--config=.+$/.test(args[0])
      || args.length === 2 && args[0] === '--config' && Boolean(args[1]) && !args[1].startsWith('--');
    if (!validConfig) return fail('CLI_ARGUMENT_INVALID');
    const { doctorMain } = await import('./doctor.mjs');
    return doctorMain(['--doctor', ...args], { env, stdout });
  }
  if (command === 'backup') {
    const { backupMain } = await import('./backup.mjs');
    return backupMain(['--backup', ...args], { env, stdout, stderr });
  }
  if (command === 'migrate') {
    const [input, ...rest] = args;
    const pipe = rest.at(-1) === '--password-stdin';
    if (pipe) rest.pop();
    const [action, target, sourceFlag, sourceRoot, confirm] = rest;
    const pathsOnly = ['--archive-to', '--prepare-to'].includes(action) && rest.length === 2;
    const activate = action === '--activate' && rest.length === 5 && sourceFlag === '--source-root' && path.isAbsolute(sourceRoot) && confirm === '--confirm-quiescent';
    const rollback = action === '--rollback' && rest.length === 3 && sourceFlag === '--confirm-quiescent';
    if (!path.isAbsolute(input || '') || rest.length && (!path.isAbsolute(target || '') || !(pathsOnly || activate || rollback))) {
      return fail('CLI_ARGUMENT_INVALID');
    }
    const { readBackupPassword } = await import('./backup.mjs');
    let password;
    try {
      password = await readBackupPassword(process.stdin, stderr, pipe);
      let result;
      if (activate || rollback) {
        const { switchHistoricalWorkspace } = await import('../recovery/workspace_migration_switch.mjs');
        result = await switchHistoricalWorkspace({ selection: target, input, password, sourceRoot: activate ? sourceRoot : undefined,
          rollback, confirmQuiescent: true, env });
      } else {
        const { historicalBackupImport, prepareHistoricalWorkspace } = await import('../recovery/historical_backup_import.mjs');
        const prepare = action === '--prepare-to' ? prepareHistoricalWorkspace : historicalBackupImport;
        result = await prepare({ input, password, target, env });
      }
      stdout.write(JSON.stringify(result) + '\n');
      return EXIT_CODES.success;
    } catch (error) {
      return fail(/^(?:MIGRATION|HISTORY|BACKUP)_[A-Z_]+$/.test(error.code) ? error.code
        : ['ENOSPC', 'EPERM', 'EACCES'].includes(error.code) ? 'HISTORY_' + error.code : 'HISTORY_IMPORT_FAILED');
    } finally { password?.fill(0); }
  }
  if (command === 'status' || command === 'workbench') {
    const runtimeEnv = { ...env };
    const distinct = new Set();
    let open = true;
    let dshIdentity = false;
    let stop = false;
    let port;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (distinct.has(arg)) return fail('CLI_ARGUMENT_INVALID');
      distinct.add(arg);
      if (arg === '--user-data-root') {
        const root = args[++index] || '';
        if (!path.isAbsolute(root)) return fail('CLI_ARGUMENT_INVALID');
        Object.assign(runtimeEnv, { PAPERECHO_LAYOUT: 'installed', PAPERECHO_DATA_ROOT: root });
        delete runtimeEnv.PAPERECHO_CACHE_ROOT;
      } else if (arg === '--port') {
        const value = args[++index] || '';
        if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) return fail('CLI_ARGUMENT_INVALID');
        port = Number(value);
      } else if (command === 'status' && arg === '--dsh-identity') dshIdentity = true;
      else if (command === 'workbench' && arg === '--no-open') open = false;
      else if (command === 'workbench' && arg === '--stop') stop = true;
      else return fail('CLI_ARGUMENT_INVALID');
    }
    if (stop && !open) return fail('CLI_ARGUMENT_INVALID');
    const { LAUNCH_ERRORS } = await import('../web/launcher.mjs');
    try {
      const { resolveRuntimePaths } = await import('../lib/runtime_config.mjs');
      const { activeCoreEnvironment } = await import('../lib/active_core.mjs');
      const active = await activeCoreEnvironment(resolveRuntimePaths({ applicationRoot:loadedRoot, env:runtimeEnv }), runtimeEnv);
      const entry = new URL('../web/launcher.mjs', import.meta.url);
      const { launchControlCenter } = await import(active.binding
        ? pathToFileURL(path.join(active.binding.resourceRoot, 'workflow/tools/web/launcher.mjs')).href : entry.href);
      const result = await launchControlCenter({ root: active.env.PAPERECHO_APPLICATION_ROOT,
        env: active.env, stop, statusOnly: command === 'status', dshIdentity, port, ...(open ? {} : { openBrowser: async () => {} }) });
      stdout.write(JSON.stringify({ schemaVersion: 1, type: 'workbench', ...result }) + '\n');
      return EXIT_CODES.success;
    } catch (error) {
      const code = /^CORE_[A-Z_]+$/.test(error.code) ? error.code : Object.hasOwn(LAUNCH_ERRORS, error.message) ? error.message : 'START_FAILED';
      stderr.write(JSON.stringify({ schemaVersion: 1, type: 'cli-error', code, ...(code === 'BROWSER_FAILED' ? { url: error.workspaceUrl } : {}) }) + '\n');
      return (LAUNCH_ERRORS[code] || LAUNCH_ERRORS.START_FAILED)[0];
    }
  }
  if (!['check', 'run', 'resume'].includes(command)) return fail('CLI_ARGUMENT_INVALID');

  const runId = command === 'resume' ? args.shift() : null;
  const modeAt = args.findIndex(value => value === '--mode' || value.startsWith('--mode='));
  if (modeAt < 0 || command === 'resume' && !runId) return fail('CLI_ARGUMENT_INVALID');
  const action = command === 'check' ? '--check' : '--run';
  if (args.some(value => /^--(?:run|check|resume|fixed-mode|scheduled-daily)(?:=|$)/.test(value))) return fail('CLI_ARGUMENT_INVALID');
  const runnerArgs = [action, ...(runId ? ['--resume', runId] : []), ...args];
  let parsed;
  try { parsed = parseRunnerArgs(['--fixed-mode', ...runnerArgs]); }
  catch { return fail('CLI_ARGUMENT_INVALID'); }
  runnerArgs.splice(modeAt + (runId ? 3 : 1), args[modeAt] === '--mode' ? 2 : 1);
  try { return await launch({ mode: parsed.mode, runnerPath, argv: runnerArgs, env }); }
  catch { return fail('CLI_RUNNER_START_FAILED'); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await cliMain(process.argv.slice(2));
}
