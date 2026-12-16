import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { deployCore } from './core-payload.mjs';
import { dshCoreDirectory } from './dsh_core_location.mjs';
import { assertWindowsProgramDirectory, holdRestoreParent } from './restore_filesystem.mjs';
import { apply as installTool } from './index.js';
import { createReader, validateConfig } from './control-client.js';

export const inject = ['tools','webServer','connection'];
const dir = path.dirname(fileURLToPath(import.meta.url));
const pathFor = (root,name) => pathToFileURL(path.join(root,name)).href;

const workspaceOperations = ['associate', 'choose', 'create'];
const overlaps = (a,b) => [path.relative(a,b),path.relative(b,a)]
  .some(relative => !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep));

export async function openWorkbench(origins, operation = 'open', pair, chooseDirectory) {
  const windows = process.platform === 'win32';
  const bootstrapEnv = { HOME:os.homedir(), PATH:process.env.PATH, PAPERECHO_LAYOUT:'installed', PAPERECHO_SKIP_DOTENV:'1' };
  if (windows) for (const name of ['LOCALAPPDATA','SystemRoot','TEMP','TMP','USERPROFILE','PWSH_PATH']) {
    if (process.env[name]) bootstrapEnv[name] = process.env[name];
  }
  const distributions = dshCoreDirectory(bootstrapEnv);
  const authority = path.dirname(distributions);
  const manifest = JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8'));
  const archive = manifest.paperecho.coreSha256;
  const protectDirectory = windows ? async base => {
    await fs.mkdir(path.dirname(base),{recursive:true});
    const present = await fs.lstat(base).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    const guard = await holdRestoreParent(base,{existing:present});
    try { await assertWindowsProgramDirectory(base); return guard; }
    catch (error) { await guard.release(); throw error; }
  } : undefined;
  const program = await deployCore(await fs.readFile(path.join(dir,'core.payload.gz')),archive,distributions,protectDirectory);
  const managed = windows ? { dshDistribution:archive } : {};
  if (process.versions.electron) bootstrapEnv.ELECTRON_RUN_AS_NODE = '1';
  const { resolveFormalStartupEnvironment, startupLocationFile } = await import(pathFor(program,'workflow/tools/lib/startup_location.mjs'));
  const { resolveRuntimePaths, assertRuntimeDataPath } = await import(pathFor(program,'workflow/tools/lib/runtime_config.mjs'));
  const { activeCoreEnvironment, discoverBoundWorkspace, inspectCoreFiles, readReplacedCore } = await import(pathFor(program,'workflow/tools/lib/active_core.mjs'));
  const { bindInitialCore, selectBoundWorkspace, switchActiveCore, reassociateActiveCore } = await import(pathFor(program,'workflow/tools/lib/core_binding_service.mjs'));
  let initial = await resolveFormalStartupEnvironment({applicationRoot:program,env:bootstrapEnv});
  const selecting = workspaceOperations.includes(operation);
  if (!initial.PAPERECHO_DATA_ROOT && !selecting) {
    const workspace = await discoverBoundWorkspace(initial).catch(error => {
      if (['CORE_WORKSPACE_REPLACED','CORE_RECOVERY_REQUIRED'].includes(error.code)) throw error;
      throw new Error('PAPERECHO_WORKSPACE_BINDING_REQUIRED');
    });
    if (workspace) {
      if (operation === 'setup') throw new Error('PAPERECHO_WORKSPACE_ALREADY_SELECTED');
      initial = {...initial, PAPERECHO_DATA_ROOT:workspace};
    }
  }
  const defaultRoot = resolveRuntimePaths({applicationRoot:program,env:{...bootstrapEnv,PAPERECHO_WORKSPACE_ID:'default'}}).userDataRoot;
  const defaultSelected = initial.PAPERECHO_DATA_ROOT === defaultRoot;
  if (!windows && ['open','legacy','choose-legacy'].includes(operation)
    && (!initial.PAPERECHO_DATA_ROOT || defaultSelected)) {
    const {discoverLegacySource,hasNoLegacyHistory,openLegacySource,saveLegacySource} = await import(pathFor(program,'workflow/tools/lib/legacy_source_workbench.mjs'));
    let chosen;
    if (operation === 'choose-legacy') {
      if (!chooseDirectory) throw new Error('PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE');
      chosen = await chooseDirectory();
      if (!chosen) throw new Error('PAPERECHO_WORKSPACE_CANCELLED');
    }
    const search = !initial.PAPERECHO_DATA_ROOT || defaultSelected && await hasNoLegacyHistory(defaultRoot);
    const legacy = await discoverLegacySource(bootstrapEnv,{search,chosen});
    if (legacy?.approved || legacy && search) {
      if (!legacy.approved && (defaultSelected && operation === 'open' || pair)) {
        throw new Error('PAPERECHO_LEGACY_CONFIRM_REQUIRED');
      }
      const verifyIdleOwner = legacy.approved || operation === 'legacy' || operation === 'choose-legacy' ? async owner => {
        const config = validateConfig({allowReadAccess:true});
        const reader = createReader(config,async()=>owner);
        try {
          const {state} = await reader.inspect({action:'status'});
          return ['idle','completed','failed','interrupted','timed_out'].includes(state);
        } catch { return false; }
        finally { reader.dispose(); }
      } : undefined;
      const app = await openLegacySource(legacy.project,origins,bootstrapEnv,pair,verifyIdleOwner);
      try { if (!legacy.approved) await saveLegacySource(legacy.project,bootstrapEnv); }
      catch (error) { await app.finish?.(); throw error; }
      return app;
    }
    if (operation !== 'open') throw new Error('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  }
  let paths = resolveRuntimePaths({applicationRoot:program,env:initial});
  const setup = operation === 'setup';
  const reassociate = operation === 'reassociate';
  if (setup && initial.PAPERECHO_DATA_ROOT) throw new Error('PAPERECHO_WORKSPACE_ALREADY_SELECTED');
  if (selecting) {
    let target = paths.userDataRoot;
    if (operation === 'choose') {
      if (!chooseDirectory) throw new Error('PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE');
      target = await chooseDirectory();
      if (!target) throw new Error('PAPERECHO_WORKSPACE_CANCELLED');
    } else if (operation === 'create') {
      if (initial.PAPERECHO_DATA_ROOT) throw new Error('PAPERECHO_WORKSPACE_ALREADY_SELECTED');
      target = path.join(path.dirname(target), 'dsh-'+randomUUID());
    }
    if (!path.isAbsolute(target) || target !== path.resolve(target)
      || overlaps(target,path.dirname(startupLocationFile(bootstrapEnv)))
      || initial.PAPERECHO_DATA_ROOT && path.relative(paths.userDataRoot,target)) {
      throw new Error('PAPERECHO_WORKSPACE_PATH_UNAVAILABLE');
    }
    paths = resolveRuntimePaths({applicationRoot:program,env:{...initial,PAPERECHO_DATA_ROOT:target}});
    assertRuntimeDataPath(paths,paths.userDataRoot);
    if (operation === 'create') {
      await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
      await fs.mkdir(target,{mode:0o700});
    } else {
      const directory = await fs.lstat(target).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if (!directory?.isDirectory()) throw new Error('PAPERECHO_WORKSPACE_NOT_FOUND');
    }
  }
  const selectedEnv = {...initial,PAPERECHO_DATA_ROOT:paths.userDataRoot};
  if (reassociate) {
    if (windows || !chooseDirectory) throw new Error('PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE');
    const chosen=await chooseDirectory();
    if (!chosen) throw new Error('PAPERECHO_WORKSPACE_CANCELLED');
    if (chosen !== paths.userDataRoot) throw new Error('PAPERECHO_REASSOCIATION_TARGET_MISMATCH');
    const previous=await readReplacedCore(paths.userDataRoot,selectedEnv);
    if (!previous) throw new Error('PAPERECHO_WORKSPACE_BINDING_REQUIRED');
    const {build}=await inspectCoreFiles(program);
    await reassociateActiveCore({paths:resolveRuntimePaths({applicationRoot:program,env:selectedEnv}),env:selectedEnv,
      loadedRoot:program,expectedBuild:build,revision:previous.revision,confirmQuiescent:true});
  }
  let {binding} = await activeCoreEnvironment(paths,selectedEnv);
  if (!binding) {
    if (operation === 'switch') throw new Error('PAPERECHO_CORE_SWITCH_UNAVAILABLE');
    if (!selecting) {
      if (initial.PAPERECHO_DATA_ROOT) throw new Error('PAPERECHO_WORKSPACE_BINDING_REQUIRED');
      const present = await fs.lstat(paths.userDataRoot).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if (present && (!present.isDirectory() || (await fs.readdir(paths.userDataRoot)).length)) throw new Error('PAPERECHO_WORKSPACE_BINDING_REQUIRED');
      if (!setup) throw new Error('PAPERECHO_SETUP_REQUIRED');
      assertRuntimeDataPath(paths,paths.userDataRoot);
      await fs.mkdir(paths.userDataRoot,{recursive:true,mode:0o700});
    }
    const targetPaths = resolveRuntimePaths({ applicationRoot:program,env:selectedEnv });
    const {build} = await inspectCoreFiles(program);
    try {
      await bindInitialCore({ paths:targetPaths,env:selectedEnv,loadedRoot:program,expectedBuild:build,
        confirmQuiescent:true,firstRun:setup || operation==='create',...managed });
    } catch (error) {
      if (selecting && error.code==='CORE_WORKSPACE_CONFIG_REQUIRED') throw new Error('PAPERECHO_WORKSPACE_CONFIG_MISSING');
      if (!['CORE_BINDING_EXISTS','CORE_REVISION_CONFLICT'].includes(error.code)) throw error;
    }
    ({binding} = await activeCoreEnvironment(targetPaths,selectedEnv));
  }
  if (!binding) throw new Error('PAPERECHO_WORKSPACE_BINDING_REQUIRED');
  if (selecting) await selectBoundWorkspace({workspace:paths.userDataRoot,env:selectedEnv});
  const currentBundled = binding.kind === 'installed' && binding.applicationRoot === binding.resourceRoot
    && path.dirname(binding.resourceRoot) === distributions
    && /^[a-f0-9]{64}$/.test(path.basename(binding.resourceRoot));
  const differentBundledCore = currentBundled && binding.resourceRoot !== program;
  if ((operation === 'open' || selecting) && differentBundledCore) throw new Error('PAPERECHO_CORE_CANDIDATE_AVAILABLE');
  if (operation === 'switch') {
    if (!differentBundledCore) throw new Error('PAPERECHO_CORE_SWITCH_UNAVAILABLE');
    const { build } = await inspectCoreFiles(program);
    await switchActiveCore({ paths:resolveRuntimePaths({ applicationRoot:program,env:selectedEnv }),
      env:selectedEnv, loadedRoot:program, expectedBuild:build, revision:binding.revision, confirmQuiescent:true,...managed });
  }
  const { startBrowserWorkbench } = await import(pathFor(program,'desktop/browser-workbench/start.mjs'));
  const runtimeEnv = {...selectedEnv};
  // Only the selected workspace's formal dotenv is available to the workbench.
  if (process.env.PAPERECHO_SKIP_DOTENV !== '1') delete runtimeEnv.PAPERECHO_SKIP_DOTENV;
  const app = await startBrowserWorkbench({applicationRoot:program,env:runtimeEnv,port:0,embedParents:origins});
  async function discoverReadOwner() {
    const workspace = app.paths.userDataRoot;
    const current = await activeCoreEnvironment(app.paths, selectedEnv);
    if (!current.binding || current.binding.workspace !== workspace) return null;
    const root = current.binding.resourceRoot;
    const { controlCenterOwner, controlCenterWorkspace } = await import(pathFor(root,'workflow/tools/web/server.mjs'));
    const { workbenchReadIdentity } = await import(pathFor(root,'workflow/tools/web/read_identity.mjs'));
    const owner = await controlCenterOwner(root, {userDataRoot:workspace});
    if (!owner) return null;
    const identity = await workbenchReadIdentity(workspace);
    if (!identity) return null;
    return {...owner, endpoint:owner.url, workspace:controlCenterWorkspace(root,{userDataRoot:workspace}), publicKey:identity.publicKey};
  }
  if (!app.issueEmbed) {
    if (app.owned) {
      await app.finish();
      throw new Error('PAPERECHO_CORE_EMBED_UNAVAILABLE');
    }
    if (!pair || !app.owner) throw new Error('PAPERECHO_EXISTING_OWNER_NEEDS_EMBED');
    const { connectPairedWorkbench } = await import(pathFor(program,'workflow/tools/web/workbench_pairing.mjs'));
    const connection = await connectPairedWorkbench({url:app.url,generation:app.owner.generation,...pair})
      .catch(() => { throw new Error('PAPERECHO_PAIR_REJECTED'); });
    return {...app,...connection,discoverReadOwner};
  }
  return {...app,discoverReadOwner};
}

const postHeaders = {'Content-Type':'application/json','Cache-Control':'no-store'};
const route='/paperecho-workbench/open';
// DSH 0.2 returns a shared browser Peer. Provider-based DSH also has
// owner Peers for API credentials, so owner alone is insufficient.
function admitsBrowser(connection, request, admission, admitBrowserCredential) {
  if (!admission?.peer) return false;
  if (admission.peer === connection.browserPeer) return true;
  if (admission.peer.principal?.kind !== 'owner'
      || !admitBrowserCredential) return false;

  const {cookie,host,origin,referer,'sec-fetch-site':fetchSite} = request.headers;
  if (typeof cookie !== 'string') return false;
  // Keep only the verified host's desktop or v1 browser cookie carriers.
  // The token provider accepts v2 API cookies, so passing all cookies back
  // to admit() would not distinguish API access from a browser session.
  const browserCookies = cookie.split(';').map(part => part.trim()).filter(part =>
    /^(?:dsh-desktop-session=[A-Za-z0-9_-]{43}|dsh-auth-[A-Za-z0-9_-]{43}=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.test(part));
  if (!browserCookies.length) return false;
  const browser = admitBrowserCredential({
    headers:{host,origin,referer,'sec-fetch-site':fetchSite,cookie:browserCookies.join('; ')},
    socket:request.socket, signal:request.signal, method:request.method, url:request.url,
  });
  return browser?.peer === admission.peer;
}

export function apply(ctx, config={}) {
  const {connection,webServer}=ctx;
  if (typeof connection?.admit !== 'function' || !connection.browserPeer ||
      typeof webServer?.register !== 'function' || typeof webServer.getOrigin !== 'function') {
    throw new Error('PAPERECHO_DSH_CONTRACT_UNSUPPORTED: authenticated browser routing is required');
  }
  let admitBrowserCredential;
  let directoryCapability;
  // These are optional capabilities. Older hosts can mount the same bundle
  // without either service, and Cordis scopes access to the injected service.
  ctx.inject?.(['connection.authentication'], scope => scope.effect(() => {
    admitBrowserCredential = request => scope.connection.admit(request);
    return () => { admitBrowserCredential = undefined; };
  }));
  ctx.inject?.(['directoryPicker'], scope => scope.effect(() => {
    directoryCapability = () => scope.directoryPicker.capability?.();
    return () => { directoryCapability = undefined; };
  }));
  const tickets=new Map();
  let startup;
  let closed=false;
  installTool(ctx,config,async () => {
    const app = await startup;
    return closed ? null : app?.discoverReadOwner();
  });
  const revoke = ticket => Promise.resolve().then(() => ticket?.revoke()).catch(() => {});
  ctx.effect(()=>webServer.register({kind:'exact',path:route,auth:'required',
    async handler(req,res,carrierPeer) {
      const send=(code,result)=>res.writeHead(code,postHeaders).end(JSON.stringify(result));
      let admission, browser;
      try {
        admission = carrierPeer ? {peer:carrierPeer} : connection.admit(req);
        browser = admitsBrowser(connection, req, admission, admitBrowserCredential);
      } catch {
        return send(503,{error:'PAPERECHO_DSH_AUTH_UNAVAILABLE'});
      }
      const surface=req.headers['x-paperecho-surface'];
      const operation=req.headers['x-paperecho-operation'] || 'open';
      if (!browser || req.method!=='POST' || !['desktop','web','close'].includes(surface)
        || !['open','current','switch','setup','reassociate','legacy','choose-legacy',...workspaceOperations].includes(operation)) {
        return send(admission?.rejection || 403,{error:'PAPERECHO_BROWSER_ONLY'});
      }
      const tab=req.headers['x-paperecho-tab'];
      if (typeof tab!=='string' || !/^[a-f0-9-]{36}$/.test(tab)) return send(400,{error:'PAPERECHO_TAB_INVALID'});
      if (surface==='close') {
        const ticket = tickets.get(tab);
        tickets.delete(tab);
        await revoke(ticket);
        return send(200,{});
      }
      if (closed || tickets.size>=16 && !tickets.has(tab)) return send(503,{error:'PAPERECHO_BUSY'});
      const code = req.headers['x-paperecho-pair-code'];
      if (code !== undefined && (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code) || operation !== 'open')) {
        return send(400,{error:'PAPERECHO_PAIR_REJECTED'});
      }
      let origin;
      let origins;
      try {
        const webOrigin=webServer.getOrigin();
        origin=surface==='desktop'?'dsh-app://app':webOrigin;
        origins=['dsh-app://app',webOrigin];
        if (['switch','setup','reassociate','legacy','choose-legacy',...workspaceOperations].includes(operation) && startup) return send(409,{error:'CORE_WORKSPACE_BUSY'});
        const chooseDirectory = ['choose','reassociate','choose-legacy'].includes(operation) && surface === 'desktop' ? async () => {
          const picker = directoryCapability?.();
          if (picker?.kind !== 'native' || typeof picker.pick !== 'function') throw new Error('PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE');
          const abort = new AbortController();
          const onClose = () => abort.abort();
          res.once('close',onClose);
          try {
            const picked = await picker.pick(abort.signal);
            return abort.signal.aborted ? null : picked;
          } finally { res.removeListener('close',onClose); }
        } : undefined;
        startup ||= openWorkbench(origins,operation,code && { origin,code },chooseDirectory).catch(error=>{startup=null;throw error;});
        const app=await startup;
        if (closed || res.destroyed) return send(503,{error:'PAPERECHO_UNAVAILABLE'});
        await revoke(tickets.get(tab));
        const ticket=await app.issueEmbed(origin);
        if (closed || res.destroyed) {
          await revoke(ticket);
          return send(503,{error:'PAPERECHO_UNAVAILABLE'});
        }
        tickets.set(tab,ticket);
        return send(200,{url:ticket.url});
      } catch(error) {
        const coreCodes = ['CORE_WORKSPACE_BUSY','CORE_CANDIDATE_NOT_READY','CORE_DATA_MIGRATION_REQUIRED','CORE_WORKSPACE_CONFIG_REQUIRED',
          'CORE_REVISION_CONFLICT','CORE_SWITCH_ROLLED_BACK','CORE_RECOVERY_REQUIRED','CORE_WORKSPACE_REPLACED','CORE_WORKSPACE_BINDING_CHANGED',
          'CORE_WINDOWS_DSH_DIRECTORY_UNVERIFIED','CORE_DSH_PLATFORM_PATH_UNAVAILABLE','RESTORE_GUARD_UNAVAILABLE',
          'MIGRATION_CANONICAL_CONFIG_REQUIRED','STARTUP_LOCATION_EXISTS','CORE_WORKSPACE_UNAVAILABLE'];
        const code = coreCodes.includes(error.code) ? error.code
          : error.code === 'CONFIG_FIELD_UNKNOWN' ? 'PAPERECHO_WORKSPACE_CONFIG_INVALID'
          : /^PAPERECHO_[A-Z_]+$/.test(error.message) ? error.message : 'PAPERECHO_OPEN_FAILED';
        return send(503,{error:code});
      }
    },
  }));
  ctx.effect(()=>async()=>{
    closed=true;
    const activeTickets = [...tickets.values()];
    tickets.clear();
    const app=await startup?.catch(()=>null);
    if (app?.closePair) await Promise.resolve().then(() => app.closePair()).catch(() => {});
    else await Promise.all(activeTickets.map(revoke));
    if (app?.owned) await app.finish();
  });
}
