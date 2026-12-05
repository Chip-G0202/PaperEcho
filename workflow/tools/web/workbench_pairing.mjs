import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const identifier = /^[a-f0-9]{64}$/;
const channelHeartbeat = 15000;
const channelGrace = 3 * channelHeartbeat;
const random = () => randomBytes(32).toString('hex');
const proof = (key, fields) => createHmac('sha256', Buffer.from(key,'hex')).update(JSON.stringify(fields)).digest('hex');
const matches = (value, expected) => typeof value === 'string' && identifier.test(value)
  && timingSafeEqual(Buffer.from(value,'hex'), Buffer.from(expected,'hex'));

export const WORKBENCH_PAIR_ROUTE = '/__dsh-owner-bridge';

// The foreground owner displays this capability only in its own terminal.
// Browser sessions and the read-only bridge cannot display or issue codes.
export function createWorkbenchPairing({ origin, generation, embed, clock = Date.now }) {
  let invitation;
  const channels = new Map();
  const revokeChannel = channel => { for (const grant of channel.grants.values()) grant.revoke(); };
  const prune = () => {
    const now = clock();
    for (const [key,channel] of channels) {
      if (channel.expires > now && channel.aliveUntil > now) continue;
      revokeChannel(channel);
      channels.delete(key);
    }
  };
  return {
    prune,
    invite() {
      const code = random();
      invitation = { code, expires:clock() + 5 * 60_000 };
      return code;
    },
    close() {
      invitation = undefined;
      for (const channel of channels.values()) revokeChannel(channel);
      channels.clear();
    },
    request(input) {
      if (input.origin !== origin || input.generation !== generation) return null;
      prune();
      if (input.action === 'connect') {
        if (!identifier.test(input.nonce || '') || !invitation || invitation.expires <= clock() || channels.size >= 4
          || !matches(input.proof, proof(invitation.code,['connect',generation,origin,input.nonce]))) return null;
        const token = random();
        const attestation = proof(invitation.code,['connected',generation,origin,input.nonce,token]);
        invitation = undefined;
        channels.set(token,{ expires:clock() + 8 * 60 * 60_000, aliveUntil:clock() + channelGrace, grants:new Map() });
        return { token, attestation };
      }
      const channel = typeof input.token === 'string' && channels.get(input.token);
      if (!channel) return null;
      if (input.action === 'renew') {
        channel.aliveUntil = clock() + channelGrace;
        return { renewed:true };
      }
      if (input.action === 'disconnect') {
        revokeChannel(channel);
        channels.delete(input.token);
        return { closed:true };
      }
      if (input.action === 'revoke' && identifier.test(input.id || '')) {
        channel.grants.get(input.id)?.revoke();
        channel.grants.delete(input.id);
        return { revoked:true };
      }
      if (input.action !== 'issue' || channel.grants.size >= 12) return null;
      const id = random();
      const grant = embed.issue(origin);
      channel.grants.set(id,grant);
      return { id, path:grant.path };
    },
  };
}

export async function connectPairedWorkbench({ url, generation, origin, code, fetchImpl = globalThis.fetch }) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || target.origin !== url
    || !/^[a-f0-9]{32}$/.test(generation) || typeof code !== 'string' || !identifier.test(code)) {
    throw new Error('WORKBENCH_PAIR_REJECTED');
  }
  const send = async input => {
    const response = await fetchImpl(url + WORKBENCH_PAIR_ROUTE, { method:'POST',
      headers:{'Content-Type':'application/json','X-PaperEcho-Owner-Bridge':'1'},
      body:JSON.stringify({ ...input,generation,origin }), redirect:'error', signal:AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error('WORKBENCH_PAIR_REJECTED');
    return response.json();
  };
  const nonce = random();
  const { token, attestation } = await send({ action:'connect',nonce,proof:proof(code,['connect',generation,origin,nonce]) });
  if (typeof token !== 'string' || !identifier.test(token)
    || !matches(attestation,proof(code,['connected',generation,origin,nonce,token]))) {
    throw new Error('WORKBENCH_PAIR_REJECTED');
  }
  const heartbeat = setInterval(() => { void send({action:'renew',token}).catch(() => {}); },channelHeartbeat);
  heartbeat.unref();
  return {
    async issueEmbed(parent) {
      if (parent !== origin) throw new Error('WORKBENCH_PAIR_REJECTED');
      const { id, path } = await send({action:'issue',token});
      if (!identifier.test(id) || !/^\/__dsh-workbench\/[a-f0-9]{64}$/.test(path)) throw new Error('WORKBENCH_PAIR_REJECTED');
      return { url:url+path, revoke:() => send({action:'revoke',token,id}) };
    },
    closePair() { clearInterval(heartbeat); return send({action:'disconnect',token}); },
  };
}
