import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {resolveRuntimePaths} from '../../workflow/tools/lib/runtime_config.mjs';
import {fixtureBase,homeEnvironment,assertIsolatedPath,assertRuntimeTargets} from './isolated_runtime_fixture.mjs';

// Static path planning only: does not create the hypothetical fixture or start services.
export function preflight(){
  const root=path.join(fixtureBase,'preflight-not-created'),applicationRoot=path.join(root,'program'),home=homeEnvironment(root);
  const plans=[];
  for(const layout of ['dev','portable','installed']){
    const env={...home,PAPERECHO_LAYOUT:layout,PAPERECHO_APPLICATION_ROOT:applicationRoot,PAPERECHO_WORKSPACE_ID:'research-a'};
    const planned=resolveRuntimePaths({env,homeDir:home.HOME});assertRuntimeTargets(root,planned);plans.push(planned);
    const injected=layout==='installed'?{...env,PAPERECHO_DATA_ROOT:planned.userDataRoot,PAPERECHO_CACHE_ROOT:planned.cacheRoot}:env;
    // Even with the real host home, explicit installed roots cannot fall back to it.
    if(layout==='installed')assertRuntimeTargets(root,resolveRuntimePaths({env:injected}));
  }
  for(const target of [...Object.values(home).filter(value=>path.isAbsolute(value)),path.join(home.LOCALAPPDATA,'PaperEcho/startup/location.json')])assertIsolatedPath(root,target);
  return {layouts:plans.length,targetsConfined:true,writes:0};
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)console.log(JSON.stringify(preflight()));
