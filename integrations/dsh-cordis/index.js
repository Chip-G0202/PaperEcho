import {createReader, validateConfig} from './control-client.js';

export const inject = ['tools'];
const mounted = new WeakMap();
const messages = {
  ARGUMENT_INVALID: 'Invalid read-only action / 只允许查询 availability、status 或 summary。',
  READ_ACCESS_REQUIRED: 'Authorize local read access in the bundle configuration first / 请先在插件配置中明确授权本地只读访问。',
  PLUGIN_DISABLED: 'Plugin disabled / 插件已停用。',
  CANCELED: 'Query canceled / 查询已取消。',
  TIMEOUT: 'PaperEcho query timed out / PaperEcho 查询超时。',
  BUSY: 'Too many pending queries / 等待中的查询过多，请稍后重试。',
  UNAVAILABLE: 'Start the native PaperEcho Control Center and check its port / 请启动原生 PaperEcho Control Center 并核对端口。',
  PROTOCOL_UNSUPPORTED: 'Unsupported PaperEcho protocol / PaperEcho 接口版本不兼容。',
  IDENTITY_REQUIRED: 'Open the selected PaperEcho workbench to verify its read connection / 请打开已选 PaperEcho 工作台，完成只读连接验证。',
  IDENTITY_UNVERIFIED: 'Cannot verify the PaperEcho service / 无法核验 PaperEcho 服务身份。',
  WORKSPACE_MISMATCH: 'PaperEcho workspace does not match / PaperEcho 工作区与授权配置不符。',
  SERVICE_CHANGED: 'PaperEcho restarted during the query; retry / 查询期间 PaperEcho 已重启，请重试。',
  NOT_READY: 'PaperEcho is not ready / PaperEcho 尚未就绪。',
  SESSION_REJECTED: 'PaperEcho local session rejected / PaperEcho 本地会话被拒绝。',
  CONTROL_API_ERROR: 'PaperEcho query failed / PaperEcho 查询失败。',
  RESPONSE_INVALID: 'Unexpected PaperEcho response / PaperEcho 响应格式异常。',
  RESPONSE_TOO_LARGE: 'PaperEcho response exceeds the safe limit / PaperEcho 响应超过安全上限。',
};

export function apply(ctx, config = {}, discover) {
  if (!ctx || typeof ctx.effect !== 'function' || typeof ctx.tools?.register !== 'function') throw new Error('PAPERECHO_DSH_CONTRACT_UNSUPPORTED');
  if (mounted.has(ctx)) throw new Error('PAPERECHO_DSH_ALREADY_ACTIVE');
  const checked = validateConfig(config);
  ctx.effect(() => {
    const reader = createReader(checked, discover);
    let unregister;
    const cleanup = () => { reader.dispose();if (unregister) { const release=unregister;unregister=undefined;release(); }mounted.delete(ctx); };
    try {
      unregister = ctx.tools.register({
        name: 'paperecho_inspect',
        description: 'Read PaperEcho availability, current task status, or aggregate report counts. Requires local read authorization; never executes workflows or changes data.',
        parameters: { type:'object', properties:{ action:{type:'string',enum:['availability','status','summary']} }, required:['action'], additionalProperties:false },
        output: { schema:{type:'object',properties:{ok:{type:'boolean'},code:{type:'string'},message:{type:'string'},data:{type:'object'}},required:['ok'],additionalProperties:false},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}] },
        timeoutMs: checked.timeoutMs + 1000,
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          try { return {ok:true,data:await reader.inspect(args, exec?.signal)}; }
          catch (error) { const code=Object.hasOwn(messages,error.code)?error.code:'UNAVAILABLE';return {ok:false,code,message:messages[code]}; }
        },
      });
      if (typeof unregister !== 'function') throw new Error('PAPERECHO_DSH_CONTRACT_UNSUPPORTED');
      mounted.set(ctx,cleanup);
      return cleanup;
    } catch (error) { cleanup();throw error; }
  });
}
