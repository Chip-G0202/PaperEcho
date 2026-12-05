import { randomBytes } from 'node:crypto';

const secret = () => randomBytes(32).toString('hex');
const ID = /^[a-f0-9]{64}$/;

// A launch ticket is a one-use invitation. The separate frame session stays
// in the PaperEcho origin and is never returned to the DSH caller.
export function createEmbedOwner(origins, clock = Date.now) {
  if (!Array.isArray(origins)) throw new Error('WORKBENCH_EMBED_ORIGIN_INVALID');
  const allowed = new Set(origins);
  if ([...allowed].some(origin => origin !== 'dsh-app://app'
    && (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin))) {
    throw new Error('WORKBENCH_EMBED_ORIGIN_INVALID');
  }
  const grants = new Map();
  const sessions = new Map();
  const prune = (entries, limit) => {
    for (const [id,value] of entries) if (value.expires <= clock()) entries.delete(id);
    if (entries.size >= limit) throw new Error('WORKBENCH_EMBED_LIMIT');
  };
  return {
    issue(origin) {
      if (!allowed.has(origin)) throw new Error('WORKBENCH_EMBED_ORIGIN_INVALID');
      prune(grants,12);
      const invitation = secret();
      const grant = { origin, expires: clock() + 30000, session: null };
      grants.set(invitation, grant);
      return {
        path: '/__dsh-workbench/' + invitation,
        revoke() {
          grants.delete(invitation);
          if (grant.session) sessions.delete(grant.session);
        },
      };
    },
    redeem(invitation, headers) {
      if (!ID.test(invitation) || headers['sec-fetch-dest'] !== 'iframe') return null;
      const grant = grants.get(invitation);
      if (!grant || grant.expires <= clock()) return null;
      // The Chromium custom scheme may omit Referer. CSP confirms the
      // native ancestor before rendering, while the ticket confirms issuance.
      const referrer = headers.referer;
      if (typeof referrer === 'string') {
        try {
          const url = new URL(referrer);
          if ((url.protocol === 'dsh-app:' ? 'dsh-app://'+url.host : url.origin) !== grant.origin) return null;
        } catch { return null; }
      } else if (grant.origin !== 'dsh-app://app') return null;
      prune(sessions,16);
      grants.delete(invitation);
      const id = secret();
      grant.session = id;
      sessions.set(id, { csrf: secret(), expires: clock() + 8*60*60*1000 });
      return {origin:grant.origin,session:id};
    },
    session(id) {
      const session = typeof id === 'string' && ID.test(id) && sessions.get(id);
      return session && session.expires > clock() ? session : null;
    },
  };
}
