import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";

import { EXIT_CODES, MODES } from "./constants.mjs";

export function buildLauncherInvocation({ mode, runnerPath, argv = process.argv.slice(2), nodePath = process.execPath, env } = {}) {
  if (!MODES.has(mode)) throw new Error(`RUNNER_MODE_INVALID:${mode || "missing"}`);
  if (!String(runnerPath || "").trim()) throw new Error("RUNNER_PATH_REQUIRED");
  if (argv.some((value) => value === "--mode" || String(value).startsWith("--mode="))) {
    throw new Error("LAUNCHER_MODE_OVERRIDE_FORBIDDEN");
  }
  return {
    command: nodePath,
    args: [runnerPath, "--mode", mode, "--fixed-mode", ...argv],
    options: { shell: false, stdio: ["inherit", "inherit", "inherit", "ipc"], windowsHide: true, ...(env ? { env } : {}) },
  };
}
export async function installedHeadlessInvocation(invocation, binding, platform = process.platform) {
  const { applicationRoot, resourceRoot } = binding;
  const resources = path.join(applicationRoot, platform === 'darwin' ? 'Resources' : 'resources', 'core');
  if (!['darwin','win32'].includes(platform) || path.relative(resources,resourceRoot) !== '') throw new Error('HEADLESS_INSTALL_LAYOUT_UNAVAILABLE');
  const command = path.join(applicationRoot, platform === 'darwin' ? 'MacOS/PaperEcho' : 'PaperEcho.exe');
  const entry = path.join(resourceRoot,'desktop/electron/headless.mjs');
  for (const file of [command,entry]) {
    if (!(await fs.lstat(file)).isFile() || path.relative(await fs.realpath(file),file) !== '') throw new Error('HEADLESS_INSTALL_ENTRY_UNVERIFIED');
  }
  if (platform === 'win32' && binding.artifactId) {
    const { verifyWindowsArtifactReceipt } = await import('../lib/windows_core_candidate.mjs');
    await verifyWindowsArtifactReceipt(applicationRoot,resourceRoot,binding.artifactId,{ launch:true });
  }
  // Use the installed runtime's own Headless module with the existing IPC
  // contract so Ctrl+C is delivered to the owned Runner, including from Skills.
  const env = { ...invocation.options.env, ELECTRON_RUN_AS_NODE:'1' };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return { command, args:[entry,...invocation.args.slice(1)],
    options:{ ...invocation.options, env } };
}

export async function runFixedModeLauncher(options = {}, dependencies = {}) {
  let env = options.env || process.env;
  const explicitTarget = options.argv?.some(arg => /^--(?:config|output-root)(?:=|$)/.test(arg));
  if (env.PAPERECHO_WORKSPACE_SELECTION && explicitTarget) throw new Error('MIGRATION_SELECTION_CONFLICT');
  if (env.PAPERECHO_WORKSPACE_SELECTION || env.PAPERECHO_LAYOUT === 'installed' && !explicitTarget) {
    const { resolveFormalStartupEnvironment } = await import('../lib/startup_location.mjs');
    env = await resolveFormalStartupEnvironment({ applicationRoot: env.PAPERECHO_APPLICATION_ROOT, env });
  }
  let { runnerPath } = options;
  let nativeBinding;
  if (env.PAPERECHO_LAYOUT === 'installed' && runnerPath) {
    const localRoot = path.resolve(path.dirname(runnerPath), '../../..');
    const { resolveRuntimePaths } = await import('../lib/runtime_config.mjs');
    const { activeCoreEnvironment } = await import('../lib/active_core.mjs');
    const active = await activeCoreEnvironment(resolveRuntimePaths({ applicationRoot:localRoot, env }), env);
    if (active.binding) {
      runnerPath = path.join(active.binding.resourceRoot, 'workflow/tools/runner/main.mjs');
      if (active.binding.kind === 'installed' && !active.binding.dshDistribution && !process.versions.electron) nativeBinding = active.binding;
      env = active.env;
    }
  }
  const fixed = buildLauncherInvocation({ ...options, runnerPath, env });
  const invocation = nativeBinding ? await installedHeadlessInvocation(fixed,nativeBinding) : fixed;
  const spawnImpl = dependencies.spawnImpl || spawn;
  return new Promise((resolve, reject) => {
    const child = spawnImpl(invocation.command, invocation.args, invocation.options);
    const processApi = dependencies.processApi || process;
    const interrupt = () => { if (child.connected) { try { child.send({ type: "paperecho_cancel", status: "interrupted" }, () => {}); } catch {} } };
    const cleanup = () => { processApi.removeListener("SIGINT", interrupt); processApi.removeListener("SIGTERM", interrupt); };
    processApi.on("SIGINT", interrupt); processApi.on("SIGTERM", interrupt);
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("close", (code, signal) => { cleanup(); resolve(signal ? EXIT_CODES.canceled : Number(code ?? EXIT_CODES.pipeline)); });
  });
}
