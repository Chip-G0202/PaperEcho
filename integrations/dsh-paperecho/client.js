window.__ModuleLoader__.load({
  id:'@paperecho/dsh-paperecho',
  factory(require) {
    const React=require('react');
    const h=React.createElement;
    const id='paperecho';
    const chinese=()=>document.documentElement.lang.toLowerCase().startsWith('zh');
    function Icon() {
      return h('svg',{viewBox:'0 0 32 32',width:16,height:16,'aria-hidden':true},
        h('path',{d:'M4 10h2v12H4zM10 6h2v20h-2zM16 2h2v28h-2zM22 6h2v20h-2zM28 10h2v12h-2z',fill:'currentColor'}));
    }
    function Panel() {
      const [state,setState]=React.useState({kind:'loading'});
      const [confirmed,setConfirmed]=React.useState(false);
      const active=React.useRef(null);
      const request=(tab,surface,operation,code)=>fetch('/paperecho-workbench/open',{method:'POST',headers:{
        'X-PaperEcho-Surface':surface,'X-PaperEcho-Tab':tab,...(operation && {'X-PaperEcho-Operation':operation}),
        ...(code && {'X-PaperEcho-Pair-Code':code}),
      }});
      React.useEffect(()=>{
        const activation={tab:crypto.randomUUID(),pending:null,started:false};
        active.current=activation;
        // DSH mounts this keyed slot only when selected. Defer past effect replay.
        queueMicrotask(()=>{
          if (active.current===activation) open('open');
        });
        return ()=>{
          active.current=null;
          if (activation.started) {
            void Promise.resolve(activation.pending).then(()=>request(activation.tab,'close')).catch(()=>{});
          }
        };
      },[]);
      function open(operation,code) {
        const activation=active.current;
        if (!activation || activation.pending) return;
        setState({kind:'loading'});
        activation.started=true;
        activation.pending=load(activation,operation,code).finally(()=>{activation.pending=null;});
      }
      async function load(activation,operation,code) {
        try {
          const response=await request(activation.tab,location.protocol==='dsh-app:'?'desktop':'web',operation,code);
          const data=await response.json();
          if (!response.ok) throw new Error(data.error);
          const parsed=new URL(data.url);
          if (parsed.hostname!=='127.0.0.1' || parsed.protocol!=='http:' || !/^\/__dsh-workbench\/[a-f0-9]{64}$/.test(parsed.pathname)) throw new Error('PAPERECHO_OPEN_FAILED');
          if (active.current===activation) setState({kind:'ready',url:parsed.href});
        } catch(error) {
          if (active.current===activation) setState({kind:'error',code:error.message,operation});
        }
      }
      const zh=chinese();
      const messages={
        PAPERECHO_BROWSER_ONLY:zh?'DSH 未授权当前浏览器会话。请重新打开 DSH。':'DSH did not authorize this browser session. Reopen DSH.',
        PAPERECHO_DSH_AUTH_UNAVAILABLE:zh?'DSH 的浏览器认证接口不可用。请重新打开 DSH。':'DSH browser authentication is unavailable. Reopen DSH.',
        PAPERECHO_CORE_CANDIDATE_AVAILABLE:zh?'此插件随附另一版本的 PaperEcho 核心。':'This plugin includes a different PaperEcho Core build.',
        CORE_WORKSPACE_BUSY:zh?'PaperEcho 正在工作。请等待任务完成并退出原工作台，再重试切换。':'Finish running tasks and close the original workbench before switching.',
        CORE_WORKSPACE_CONFIG_REQUIRED:zh?'请打开当前工作台，完成首次配置后再更新。':'Open the current workbench and finish setup before updating.',
        CORE_DATA_MIGRATION_REQUIRED:zh?'此核心需要先迁移工作区。':'This Core requires a workspace migration first.',
        CORE_RECOVERY_REQUIRED:zh?'核心切换需要恢复。请先在 PaperEcho 中检查工作区。':'Inspect the workspace in PaperEcho before continuing.',
        CORE_WORKSPACE_REPLACED:zh?'无法核验已关联工作区的目录身份。确认原工作区后可重新关联。':'The bound directory identity could not be verified. Confirm the original workspace to reconnect it.',
        PAPERECHO_REASSOCIATION_TARGET_MISMATCH:zh?'请选择原来关联的工作区目录。':'Select the directory of the originally bound workspace.',
        CORE_WORKSPACE_BINDING_CHANGED:zh?'工作区关联已经变化，请重新打开。':'The workspace binding has changed. Open the workbench again.',

        PAPERECHO_EXISTING_OWNER_NEEDS_EMBED:zh?'当前工作台由其他入口运行。请输入原工作台终端显示的配对码。':'Enter the pairing code shown in the workbench’s original terminal.',
        PAPERECHO_LEGACY_CONFIRM_REQUIRED:zh?'发现已有 PaperEcho 项目。连接会复用原有文献和设置，空闲的原网页工作台可能短暂重启。':'Connect to use the existing project and its settings. An idle browser workbench may briefly restart.',
        PAPERECHO_LEGACY_OWNER_ACTIVE:zh?'连接前需确认原网页工作台可安全重启。若任务正在运行，请稍后重试。':'Connecting requires the original workbench to be idle and safe to restart. Try again after running work finishes.',
        PAPERECHO_LEGACY_PROJECT_AMBIGUOUS:zh?'发现多个已有项目，需要确认使用哪一个。':'Multiple existing projects were found. Confirm which one to use.',
        PAPERECHO_LEGACY_IDENTITY_UNVERIFIED:zh?'无法核验原项目身份，已保留原工作区。':'The original project could not be verified. Your workspace has been preserved.',
        PAPERECHO_LEGACY_WORKBENCH_UNAVAILABLE:zh?'无法启动原项目的工作台，请检查原网页工作台。':'The existing project could not start. Check its original workbench.',
        PAPERECHO_PAIR_REJECTED:zh?'配对未获授权。请核对原工作台的配对码及有效期。':'Pairing was declined. Check the original workbench’s pairing code and expiry.',
        PAPERECHO_CORE_EMBED_UNAVAILABLE:zh?'当前核心版本无法内嵌工作台。请通过 PaperEcho 检查更新。':'Check for updates in PaperEcho to use the embedded workbench.',
        PAPERECHO_SETUP_REQUIRED:zh?'首次使用 PaperEcho，请先设置工作区。':'Set up your workspace to get started with PaperEcho.',
        PAPERECHO_WORKSPACE_BINDING_REQUIRED:zh?'选择已有工作区，或新建独立工作区。':'Select an existing workspace or create a separate workspace.',
        PAPERECHO_WORKSPACE_CANCELLED:zh?'已取消目录选择。':'Directory selection cancelled.',
        PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE:zh?'当前窗口无法选择目录，可关联默认工作区。':'Directory selection is unavailable here. You can attach the default workspace.',
        PAPERECHO_WORKSPACE_NOT_FOUND:zh?'找不到该工作区。':'This workspace does not exist.',
        PAPERECHO_WORKSPACE_CONFIG_MISSING:zh?'此目录缺少 PaperEcho 工作区配置。':'This folder lacks PaperEcho workspace configuration.',
        PAPERECHO_WORKSPACE_CONFIG_INVALID:zh?'工作区配置包含不受支持的字段。请修正配置后重试。':'The workspace configuration contains unsupported fields. Fix the configuration and retry.',
        PAPERECHO_WORKSPACE_PATH_UNAVAILABLE:zh?'无法关联此目录，请核对当前已选择的工作区。':'This folder cannot be attached. Check the currently selected workspace.',
        PAPERECHO_WORKSPACE_ALREADY_SELECTED:zh?'已有工作区选择，打开现有工作区即可。':'A workspace is already selected. Open the existing workspace.',
        STARTUP_LOCATION_EXISTS:zh?'工作区选择已变化，请重新连接。':'The selected workspace changed. Reconnect to continue.',
        CORE_WORKSPACE_UNAVAILABLE:zh?'工作区正处于恢复或迁移状态。':'This workspace is being recovered or migrated.',
        MIGRATION_CANONICAL_CONFIG_REQUIRED:zh?'这是旧版工作区。请先备份并完成正式迁移，再选择迁移后的工作区。':'Back up and migrate this legacy workspace, then select the migrated workspace.',
        CORE_DSH_PLATFORM_PATH_UNAVAILABLE:zh?'无法确认此平台的本地核心目录。':'The local Core directory could not be verified.',
        CORE_WINDOWS_DSH_DIRECTORY_UNVERIFIED:zh?'无法确认 Windows 核心目录权限。':'Windows Core directory permissions could not be verified.',
        RESTORE_GUARD_UNAVAILABLE:zh?'无法保护 Windows 核心目录。请检查 PowerShell 7 和 NTFS。':'Check PowerShell 7 and NTFS before deploying the Core.',
      };
      const reassociate = state.code==='CORE_WORKSPACE_REPLACED' || state.operation==='reassociate' &&
        ['PAPERECHO_WORKSPACE_CANCELLED','PAPERECHO_REASSOCIATION_TARGET_MISMATCH','CORE_WORKSPACE_BUSY','CORE_WORKSPACE_UNAVAILABLE'].includes(state.code);
      const workspaceBusy = state.code==='CORE_WORKSPACE_BUSY' && ['associate','choose','create','reassociate'].includes(state.operation);
      const chooseCore = state.kind==='error' && !workspaceBusy &&
        ['PAPERECHO_CORE_CANDIDATE_AVAILABLE','CORE_WORKSPACE_BUSY','CORE_CANDIDATE_NOT_READY','CORE_SWITCH_ROLLED_BACK'].includes(state.code);
      const setupRequired = state.kind==='error' && state.code==='CORE_WORKSPACE_CONFIG_REQUIRED';
      const pair = state.kind==='error' && ['PAPERECHO_EXISTING_OWNER_NEEDS_EMBED','PAPERECHO_PAIR_REJECTED'].includes(state.code);
      const retryOperation = ['associate','choose','setup','current'].includes(state.operation) ? state.operation : 'open';
      const chooseWorkspace = state.kind==='error' && (workspaceBusy || ['PAPERECHO_WORKSPACE_BINDING_REQUIRED','PAPERECHO_WORKSPACE_CANCELLED',
        'PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE','PAPERECHO_WORKSPACE_NOT_FOUND','PAPERECHO_WORKSPACE_CONFIG_MISSING',
        'PAPERECHO_WORKSPACE_PATH_UNAVAILABLE','PAPERECHO_WORKSPACE_ALREADY_SELECTED','STARTUP_LOCATION_EXISTS',
        'CORE_WORKSPACE_UNAVAILABLE','MIGRATION_CANONICAL_CONFIG_REQUIRED'].includes(state.code));
      return h('section',{style:{boxSizing:'border-box',height:'100%',paddingTop:'var(--dsh-frame-top-clearance, 0px)',display:'grid',placeItems:'center'}},
        state.kind==='ready'
          ? h('iframe',{src:state.url,title:'PaperEcho',sandbox:'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox',
            referrerPolicy:'origin',style:{border:0,width:'100%',height:'100%',minHeight:0}})
          : state.kind==='loading'
            ? h('p',{role:'status'},zh?'正在打开 PaperEcho…':'Opening PaperEcho…')
            : h('div',null,
            state.kind==='error'&&h('p',{role:'alert'},messages[state.code] || (zh?'无法打开 PaperEcho，请重试。':'Could not open PaperEcho. Try again.')),
            state.code==='PAPERECHO_SETUP_REQUIRED'
              ? h('div',null,
                h('button',{type:'button',onClick:()=>open('setup')},zh?'开始设置':'Start setup'),
                location.protocol==='dsh-app:' && h('button',{type:'button',onClick:()=>open('choose-legacy')},zh?'选择已有源码项目…':'Choose an existing source project…'))
              : state.code==='PAPERECHO_LEGACY_PROJECT_AMBIGUOUS' && location.protocol==='dsh-app:'
              ? h('button',{type:'button',onClick:()=>open('choose-legacy')},zh?'选择已有项目…':'Choose existing project…')
              : ['PAPERECHO_LEGACY_CONFIRM_REQUIRED','PAPERECHO_LEGACY_OWNER_ACTIVE'].includes(state.code)
              ? h('button',{type:'button',onClick:()=>open('legacy')},zh?'连接已有项目':'Connect existing project')
              : setupRequired
              ? h('button',{type:'button',onClick:()=>open('current')},zh?'打开当前工作台':'Open current workbench')
              : chooseCore
              ? h('div',null,
                h('button',{type:'button',onClick:()=>open('current')},zh?'打开当前核心':'Open current Core'),
                h('button',{type:'button',onClick:()=>open('switch')},zh?'切换至随附核心':'Switch to bundled Core'))
              : pair
                ? h('form',{onSubmit:event=>{
                  event.preventDefault();
                  const code=new FormData(event.currentTarget).get('pairCode')?.trim();
                  if (/^[a-f0-9]{64}$/.test(code || '')) open('open',code);
                }},h('label',null,zh?'配对码':'Pairing code',' ',
                  h('input',{name:'pairCode',type:'password',autoComplete:'off',required:true,minLength:64,maxLength:64,pattern:'[a-f0-9]{64}'})),
                  h('button',{type:'submit'},zh?'连接现有工作台':'Connect workbench'))
                : reassociate && location.protocol==='dsh-app:'
                  ? h('div',null,
                    h('p',null,h('label',null,h('input',{type:'checkbox',checked:confirmed,onChange:event=>setConfirmed(event.target.checked)}),
                      zh?'这是原工作区，我已退出原工作台，并暂停该工作区的任务和调度。':'This is the original workspace. I have closed its workbench and paused its jobs and schedules.')),
                    h('button',{type:'button',disabled:!confirmed,onClick:()=>open('reassociate')},zh?'重新关联原工作区…':'Reconnect original workspace…'))
                : reassociate
                  ? h('p',null,zh?'请在 DSH 桌面端确认并重新关联。':'Reconnect the original workspace in DSH Desktop.')
                : chooseWorkspace
                  ? h('div',null,
                    state.code==='MIGRATION_CANONICAL_CONFIG_REQUIRED' && h('a',{href:'https://github.com/Chip-G0202/PaperEcho/blob/build/v3.0.0-windows/docs/upgrade-acceptance.md',target:'_blank',rel:'noreferrer'},zh?'查看备份与迁移步骤':'Backup and migration guide'),
                    h('p',null,h('label',null,h('input',{type:'checkbox',checked:confirmed,onChange:event=>setConfirmed(event.target.checked)}),
                      zh?'我已退出原工作台，并暂停该工作区的任务和调度。':'I have closed the original workbench and paused its jobs and schedules.')),
                    location.protocol==='dsh-app:' && state.code!=='PAPERECHO_DIRECTORY_PICKER_UNAVAILABLE'
                      && h('button',{type:'button',disabled:!confirmed,onClick:()=>open('choose')},zh?'选择已有工作区…':'Choose existing workspace…'),
                    h('button',{type:'button',disabled:!confirmed,onClick:()=>open('associate')},zh?'关联默认或已选工作区':'Attach default or selected workspace'),
                    h('button',{type:'button',onClick:()=>{if(window.confirm(zh?'在独立目录创建工作区？':'Create a workspace in a separate folder?'))open('create');}},zh?'创建独立工作区':'Create separate workspace'),
                    h('button',{type:'button',onClick:()=>{setConfirmed(false);setState({kind:'retry'});}},zh?'返回':'Back'))
                  : h('button',{type:'button',onClick:()=>open(retryOperation)},zh?'重试':'Retry')));
    }
    return {inject:['slots'],apply(ctx){
      ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:id},Panel));
      ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id,label:'PaperEcho'},Icon));
    }};
  },
});
