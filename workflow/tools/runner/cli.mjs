#!/usr/bin/env node
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseRunnerArgs } from './args.mjs';
import { EXIT_CODES } from './constants.mjs';
import { runFixedModeLauncher } from './launcher.mjs';
import { isSupportedNodeVersion } from '../lib/node_runtime_support.mjs';

const runnerPath = fileURLToPath(new URL('./main.mjs', import.meta.url));
const help = `PaperEcho CLI
  check  --mode <desktop|web|local> [--config <file>]
  run    --mode <desktop|web|local> [--config <file>]
  resume <runId> --mode <desktop|web|local> [--config <file>]
  run    --mode local --input <file-or-dir> [--output-root <path>]
  doctor [--config <file>]
  status [--user-data-root <absolute-path>]
  workbench [--no-open|--stop] [--user-data-root <absolute-path>]
  backup <absolute-path> [--password-stdin]
  migrate <absolute-backup-path> [--archive-to <absolute-path>|--prepare-to <absolute-path>] [--password-stdin]
  migrate <absolute-backup-path> --activate <selection> --source-root <absolute-path> --confirm-quiescent
  migrate <absolute-backup-path> --rollback <selection> --confirm-quiescent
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
  if (env.PAPERECHO_WORKSPACE_SELECTION && command !== 'migrate') {
    if (args.some(arg => /^--(?:user-data-root|config|output-root)(?:=|$)/.test(arg))) return fail('MIGRATION_SELECTION_CONFLICT');
    const { resolveStartupEnvironment } = await import('../lib/startup_location.mjs');
    try { env = await resolveStartupEnvironment({ applicationRoot: env.PAPERECHO_APPLICATION_ROOT, env }); }
    catch (error) { return fail(/^MIGRATION_[A-Z_]+$/.test(error.code) ? error.code : 'MIGRATION_SELECTION_UNAVAILABLE'); }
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
      } else if (command === 'workbench' && arg === '--no-open') open = false;
      else if (command === 'workbench' && arg === '--stop') stop = true;
      else return fail('CLI_ARGUMENT_INVALID');
    }
    if (stop && !open) return fail('CLI_ARGUMENT_INVALID');
    const { launchControlCenter, LAUNCH_ERRORS } = await import('../web/launcher.mjs');
    try {
      const result = await launchControlCenter({ root: runtimeEnv.PAPERECHO_APPLICATION_ROOT,
        env: runtimeEnv, stop, statusOnly: command === 'status', port, ...(open ? {} : { openBrowser: async () => {} }) });
      stdout.write(JSON.stringify({ schemaVersion: 1, type: 'workbench', ...result }) + '\n');
      return EXIT_CODES.success;
    } catch (error) {
      const code = Object.hasOwn(LAUNCH_ERRORS, error.message) ? error.message : 'START_FAILED';
      stderr.write(JSON.stringify({ schemaVersion: 1, type: 'cli-error', code, ...(code === 'BROWSER_FAILED' ? { url: error.workspaceUrl } : {}) }) + '\n');
      return LAUNCH_ERRORS[code][0];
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
