import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

const source=readFileSync(new URL('../../integrations/dsh-paperecho/client.js',import.meta.url),'utf8');
const ticket='http://127.0.0.1:51900/__dsh-workbench/'+'a'.repeat(64);

function host() {
  let Panel, effect;
  const requests=[];
  const refs=[];
  let nextRef, nextState;
  const values=[];
  const react={
    createElement:(type,props,...children)=>({type,props,children}),
    useRef(initial) { return refs[nextRef++] ??= {current:initial}; },
    useState(initial) {
      const i=nextState++;
      values[i] ??= initial;
      return [values[i],value=>{values[i]=value;}];
    },
    useEffect(run) {effect=run;},
  };
  runInNewContext(source,{
    window:{__ModuleLoader__:{load:({factory})=>factory(()=>react).apply({slots:{
      inject:(_label,register)=>register(),
      register:({name},component)=>{if(name==='main') Panel=component;},
    }})}},
    document:{documentElement:{lang:'zh-CN'}},location:{protocol:'dsh-app:'},crypto:{randomUUID},URL,queueMicrotask,
    fetch(_url,{headers}) {
      const pending=Promise.withResolvers();
      requests.push({headers,respond:(body,ok=true)=>pending.resolve({ok,json:async()=>body})});
      if(headers['X-PaperEcho-Surface']==='close') pending.resolve({ok:true});
      return pending.promise;
    },
  });
  return {requests, render(){nextRef=nextState=0;return Panel();}, mount:()=>effect()};
}

test('the selected panel opens once after replay and a replaced activation cannot render a stale iframe',async()=>{
  const app=host();
  assert.equal(app.requests.length,0);
  assert.equal(app.render().children[0].props.role,'status');
  app.mount()();
  const leave=app.mount();
  await setImmediate();
  assert.equal(app.requests.length,1);
  const first=app.requests[0];
  assert.equal(first.headers['X-PaperEcho-Operation'],'open');
  leave();
  const leaveAgain=app.mount();
  await setImmediate();
  const next=app.requests[1];
  assert.notEqual(next.headers['X-PaperEcho-Tab'],first.headers['X-PaperEcho-Tab']);
  first.respond({url:ticket});
  await setImmediate();
  assert.equal(app.render().children[0].props.role,'status');
  assert.equal(app.requests[2].headers['X-PaperEcho-Surface'],'close');
  assert.equal(app.requests[2].headers['X-PaperEcho-Tab'],first.headers['X-PaperEcho-Tab']);
  next.respond({url:ticket});
  await setImmediate();
  assert.equal(app.render().children[0].props.src,ticket);
  leaveAgain();
  await setImmediate();
  assert.equal(app.requests[3].headers['X-PaperEcho-Tab'],next.headers['X-PaperEcho-Tab']);
});

test('a failed association explains an unsupported configuration and retries the association',async()=>{
  const app=host();
  app.render();
  const leave=app.mount();
  await setImmediate();
  app.requests[0].respond({error:'PAPERECHO_WORKSPACE_BINDING_REQUIRED'},false);
  await setImmediate();
  const controls=app.render().children[0].children[1].children;
  controls[1].children[0].children[0].props.onChange({target:{checked:true}});
  app.render().children[0].children[1].children[3].props.onClick();
  app.requests[1].respond({error:'PAPERECHO_WORKSPACE_CONFIG_INVALID'},false);
  await setImmediate();
  const [message, retry]=app.render().children[0].children;
  assert.match(message.children[0],/不受支持的字段/);
  retry.props.onClick();
  assert.equal(app.requests[2].headers['X-PaperEcho-Operation'],'associate');
  app.requests[2].respond({url:ticket});
  leave();
});

test('setup, source selection, recovery and a failed open require explicit actions',async()=>{
  for (const [error,action,label] of [
    ['PAPERECHO_SETUP_REQUIRED','setup','开始设置'], ['PAPERECHO_OPEN_FAILED','open','重试'],
    ['PAPERECHO_SETUP_REQUIRED','choose-legacy','选择已有源码项目…'],
    ['PAPERECHO_LEGACY_CONFIRM_REQUIRED','legacy','连接已有项目'],
    ['PAPERECHO_LEGACY_PROJECT_AMBIGUOUS','choose-legacy','选择已有项目…'],
  ]) {
    const app=host();
    app.render();
    const leave=app.mount();
    await setImmediate();
    app.requests[0].respond({error},false);
    await setImmediate();
    const controls=app.render().children[0].children[1];
    const button=(controls.type==='button' ? [controls] : controls.children).find(child=>child.children[0]===label);
    assert.ok(button);
    assert.equal(button.children[0],label);
    assert.equal(app.requests.length,1);
    button.props.onClick();
    button.props.onClick();
    assert.equal(app.requests.length,2);
    assert.equal(app.requests[1].headers['X-PaperEcho-Operation'],action);
    app.requests[1].respond({url:ticket});
    leave();
  }
});

test('a stale workspace binding requires confirmation before requesting the native picker',async()=>{
  const app=host();
  app.render();
  const leave=app.mount();
  await setImmediate();
  app.requests[0].respond({error:'CORE_WORKSPACE_REPLACED'},false);
  await setImmediate();
  const [message,controls]=app.render().children[0].children;
  assert.match(message.children[0],/确认原工作区后可重新关联/);
  assert.equal(controls.children[1].props.disabled,true);
  controls.children[0].children[0].children[0].props.onChange({target:{checked:true}});
  const button=app.render().children[0].children[1].children[1];
  assert.equal(button.props.disabled,false);
  assert.equal(app.requests.length,1);
  button.props.onClick();
  assert.equal(app.requests[1].headers['X-PaperEcho-Operation'],'reassociate');
  app.requests[1].respond({url:ticket});
  leave();
});
