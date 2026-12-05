window.__ModuleLoader__.load({
  id:'@paperecho/dsh-cordis',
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
      const tab=React.useRef(crypto.randomUUID()).current;
      const [state,setState]=React.useState({kind:'initial'});
      const active=React.useRef(true);
      const request=(surface,operation,code)=>fetch('/paperecho-workbench/open',{method:'POST',headers:{
        'X-PaperEcho-Surface':surface,'X-PaperEcho-Tab':tab,...(operation && {'X-PaperEcho-Operation':operation}),
        ...(code && {'X-PaperEcho-Pair-Code':code}),
      }});
      const pending=React.useRef(null);
      React.useEffect(()=>{
        active.current=true;
        return ()=>{
          active.current=false;
          if (pending.current) void pending.current.finally(()=>request('close')).catch(()=>{});
        };
      },[]);
      function open(operation,code) {
        if (pending.current && state.kind==='loading') return;
        setState({kind:'loading'});
        pending.current=load(operation,code);
      }
      async function load(operation,code) {
        try {
          const response=await request(location.protocol==='dsh-app:'?'desktop':'web',operation,code);
          const data=await response.json();
          if (!response.ok) throw new Error(data.error);
          const parsed=new URL(data.url);
          if (parsed.hostname!=='127.0.0.1' || parsed.protocol!=='http:' || !/^\/__dsh-workbench\/[a-f0-9]{64}$/.test(parsed.pathname)) throw new Error('PAPERECHO_OPEN_FAILED');
          if (active.current) setState({kind:'ready',url:parsed.href});
        } catch(error) {
          if (active.current) setState({kind:'error',code:error.message});
        }
      }
      const zh=chinese();
      const messages={
        PAPERECHO_CORE_CANDIDATE_AVAILABLE:zh?'此插件随附另一版本的 PaperEcho 核心。':'This plugin includes a different PaperEcho Core build.',
        CORE_WORKSPACE_BUSY:zh?'PaperEcho 正在工作。请等待任务完成并退出原工作台，再重试切换。':'Finish running tasks and close the original workbench before switching.',
        CORE_WORKSPACE_CONFIG_REQUIRED:zh?'请打开当前工作台，完成首次配置后再更新。':'Open the current workbench and finish setup before updating.',
        CORE_DATA_MIGRATION_REQUIRED:zh?'此核心需要先迁移工作区。':'This Core requires a workspace migration first.',
        CORE_RECOVERY_REQUIRED:zh?'核心切换需要恢复。请先在 PaperEcho 中检查工作区。':'Inspect the workspace in PaperEcho before continuing.',

        PAPERECHO_EXISTING_OWNER_NEEDS_EMBED:zh?'当前工作台由其他入口运行。请输入原工作台终端显示的配对码。':'Enter the pairing code shown in the workbench’s original terminal.',
        PAPERECHO_PAIR_REJECTED:zh?'配对未获授权。请核对原工作台的配对码及有效期。':'Pairing was declined. Check the original workbench’s pairing code and expiry.',
        PAPERECHO_CORE_EMBED_UNAVAILABLE:zh?'当前核心版本无法内嵌工作台。请通过 PaperEcho 检查更新。':'Check for updates in PaperEcho to use the embedded workbench.',
        PAPERECHO_WORKSPACE_BINDING_REQUIRED:zh?'请先通过 PaperEcho 选择并关联已有工作区。':'Select and bind your existing workspace in PaperEcho.',
        CORE_DSH_PLATFORM_PATH_UNAVAILABLE:zh?'无法确认此平台的本地核心目录。':'The local Core directory could not be verified.',
        CORE_WINDOWS_DSH_DIRECTORY_UNVERIFIED:zh?'无法确认 Windows 核心目录权限。':'Windows Core directory permissions could not be verified.',
        RESTORE_GUARD_UNAVAILABLE:zh?'无法保护 Windows 核心目录。请检查 PowerShell 7 和 NTFS。':'Check PowerShell 7 and NTFS before deploying the Core.',
      };
      const chooseCore = state.kind==='error' && ['PAPERECHO_CORE_CANDIDATE_AVAILABLE','CORE_WORKSPACE_BUSY','CORE_CANDIDATE_NOT_READY','CORE_SWITCH_ROLLED_BACK'].includes(state.code);
      const setupRequired = state.kind==='error' && state.code==='CORE_WORKSPACE_CONFIG_REQUIRED';
      const pair = state.kind==='error' && ['PAPERECHO_EXISTING_OWNER_NEEDS_EMBED','PAPERECHO_PAIR_REJECTED'].includes(state.code);
      return h('section',{style:{boxSizing:'border-box',height:'100%',paddingTop:'var(--dsh-frame-top-clearance, 0px)',display:'grid',placeItems:'center'}},
        state.kind==='ready'
          ? h('iframe',{src:state.url,title:'PaperEcho',sandbox:'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox',
            referrerPolicy:'origin',style:{border:0,width:'100%',height:'100%',minHeight:0}})
          : h('div',null,
            state.kind==='error'&&h('p',{role:'alert'},messages[state.code] || (zh?'无法打开 PaperEcho，请重试。':'Could not open PaperEcho. Try again.')),
            setupRequired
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
                : h('button',{type:'button',onClick:()=>open('open'),disabled:state.kind==='loading'},state.kind==='loading'?(zh?'正在打开…':'Opening…'):(zh?'打开 PaperEcho':'Open PaperEcho'))));
    }
    return {inject:['slots'],apply(ctx){
      ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:id},Panel));
      ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id,label:'PaperEcho'},Icon));
    }};
  },
});
