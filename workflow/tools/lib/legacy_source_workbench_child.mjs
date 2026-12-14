import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { inspectCoreFiles } from './active_core.mjs';

const [root,allowed,build,port] = process.argv.slice(2);
const reply = (id,result,error) => { if (process.connected) process.send({id,result,error}); };
let app;
let ending = false;
const grants = new Map();
async function finish() {
  ending = true;
  await app?.finish();
}
process.once('disconnect',()=>{ void finish(); });
try {
  if ((await inspectCoreFiles(root)).build !== build) throw new Error('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  const load = file => import(pathToFileURL(path.join(root,file)).href);
  const { resolveControlCenterStartup,startControlCenter } = await load('workflow/tools/web/server.mjs');
  const startup = await resolveControlCenterStartup({root,env:process.env});
  if (startup.context.layout !== 'dev' || startup.context.userDataRoot !== root) throw new Error('PAPERECHO_LEGACY_IDENTITY_UNVERIFIED');
  const {createControlServices} = await load('workflow/tools/lib/control_application_services.mjs');
  const services = createControlServices(startup);
  // Opening the embedded window must not run scheduling or Zotero backlog work.
  const automation = services.automation;
  if (automation) services.automation = {status:()=>automation.status(),reconcile:()=>automation.status()};
  const sync = services.zoteroSync;
  let starting = true;
  if (sync) {
    const request = sync.request.bind(sync);
    sync.request = () => { if (!starting) request(); };
  }
  const options = {...startup,services,allowShutdown:false,embedParents:JSON.parse(allowed)};
  try {
    app = await startControlCenter({...options,port:Number(port)}).catch(error => {
      if (error.code !== 'EADDRINUSE') throw error;
      return startControlCenter({...options,port:0});
    });
  } finally { starting = false; }
  if (ending) await finish();
  else {
    process.on('message',async ({id,operation,value}) => {
      try {
        if (operation === 'issue' && !ending) {
          const grant = app.issueEmbed(value);
          const key = randomUUID();
          grants.set(key,grant);
          reply(id,{url:grant.url,id:key});
        } else if (operation === 'revoke') {
          grants.get(value)?.revoke();
          grants.delete(value);
          reply(id,{});
        } else if (operation === 'close') {
          await finish();
          reply(id,{});
          if (process.connected) process.disconnect();
        }
      } catch { reply(id,null,'PAPERECHO_LEGACY_WORKBENCH_UNAVAILABLE'); }
    });
    reply(0,{url:app.url,identity:app.identity});
  }
} catch (error) {
  const code = error.message === 'WORKBENCH_ALREADY_RUNNING' ? 'PAPERECHO_LEGACY_OWNER_ACTIVE'
    : error.message === 'PAPERECHO_LEGACY_IDENTITY_UNVERIFIED' ? error.message : 'PAPERECHO_LEGACY_WORKBENCH_UNAVAILABLE';
  reply(0,null,code);
  if (process.connected) process.disconnect();
}
