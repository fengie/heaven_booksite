import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
const COOKIE = 'booksite_drive_session';
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const STATE_LIFETIME = 10 * 60 * 1000;
const MAX_SESSION_LIFETIME = 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();
const key = value => hash(value).toString('hex');

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function cookie(value, seconds) {
  return COOKIE + '=' + value + '; Path=/studio/novels; Max-Age=' + seconds +
    '; HttpOnly; Secure; SameSite=Lax';
}

function browserSession(header) {
  if (typeof header !== 'string' || header.length > 8192) return null;
  const matches = header.split(';').map(x => x.trim()).filter(x => x.startsWith(COOKIE + '='));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(COOKIE.length + 1);
  return tokenPattern.test(value) ? value : null;
}

function scalar(params, name) {
  const values = params.getAll(name);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : null;
}

// A downloaded Google Web application client can be loaded for one private
// migration without granting host configuration or saving the client secret.
export function googleCallbackUri(origin) {
  const url = typeof origin === 'string' && URL.parse(origin);
  if (!url || url.protocol !== 'https:' || url.href !== url.origin + '/')
    return null;
  return url.origin + '/studio/novels?view=drive-callback';
}

export function parseGoogleWebClient(text, origin) {
  const redirectUri = googleCallbackUri(origin);
  if (!redirectUri || typeof text !== 'string' || Buffer.byteLength(text) > 32768)
    fail('DRIVE_CONFIG_INVALID');
  let value;
  try { value = JSON.parse(text); } catch { fail('DRIVE_CONFIG_INVALID'); }
  const web = value?.web;
  if (!web || typeof web !== 'object' || Array.isArray(web) ||
      typeof web.client_id !== 'string' || web.client_id.length > 512 ||
      !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(web.client_id) ||
      typeof web.client_secret !== 'string' ||
      !/^[A-Za-z0-9_.~-]{1,1024}$/.test(web.client_secret))
    fail('DRIVE_CONFIG_INVALID');
  if (!Array.isArray(web.redirect_uris) || !web.redirect_uris.includes(redirectUri))
    fail('DRIVE_REDIRECT_MISMATCH');
  // Deliberately do not consume endpoints, access tokens, or arbitrary
  // properties from uploaded JSON. Provider endpoints stay fixed in code.
  return { clientId: web.client_id, clientSecret: web.client_secret };
}

// Short-lived server-side OAuth transaction and token cache. This is not
// Booksite sign-in: all callers, including callbacks, must already pass the
// existing owner authentication boundary. Start and disconnect must be POST
// and same-origin. Only the exact fixed owner callback is accepted.
export function createDriveAuthorization({ clientId, clientSecret, origin, desktop = false,
  fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const enabled = Boolean(clientId && clientSecret);
  const redirect = enabled && URL.parse(origin);
  if (enabled && (typeof clientId !== 'string' || clientId.length > 512 ||
      typeof clientSecret !== 'string' || clientSecret.length > 1024 ||
      !redirect || (desktop ? !/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(origin) : redirect.protocol !== 'https:') ||
      redirect.href !== redirect.origin + '/' ||
      typeof fetchImpl !== 'function')) fail('DRIVE_CONFIG_INVALID');
  const redirectUri = enabled ? (desktop ? redirect.href : googleCallbackUri(redirect.origin)) : null;
  const pending = new Map();
  const sessions = new Map();

  function sweep() {
    const at = now();
    for (const [id, entry] of pending) if (entry.expires <= at) pending.delete(id);
    for (const [id, entry] of sessions) if (entry.expires <= at) sessions.delete(id);
  }

  function disconnect(header) {
    const browser = browserSession(header);
    if (browser) {
      const id = key(browser);
      sessions.delete(id);
      // A callback response may still be delivering the rotated cookie.
      for (const [session, entry] of sessions) if (entry.initiatingBrowser === id) sessions.delete(session);
      for (const [state, entry] of pending) if (entry.browser === id) pending.delete(state);
    }
    return cookie('', 0);
  }

  function start(header) {
    if (!enabled) fail('DRIVE_NOT_CONFIGURED');
    sweep();
    disconnect(header);
    if (pending.size + sessions.size >= MAX_SESSIONS) fail('DRIVE_SESSION_LIMIT');
    const browser = random();
    const state = random();
    const verifier = random();
    pending.set(key(state), { browser: key(browser), verifier, expires: now() + STATE_LIFETIME });
    const url = new URL(AUTH);
    for (const [name, value] of Object.entries({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: DRIVE_READONLY, access_type: 'online', include_granted_scopes: 'false',
      prompt: 'select_account', state, code_challenge_method: 'S256',
      code_challenge: hash(verifier).toString('base64url'),
    })) url.searchParams.set(name, value);
    return { location: url.href, cookie: cookie(browser, STATE_LIFETIME / 1000) };
  }

  async function complete(params, header) {
    if (!enabled) fail('DRIVE_NOT_CONFIGURED');
    sweep();
    const browser = browserSession(header);
    const state = scalar(params, 'state');
    if (!browser || !state || !tokenPattern.test(state)) fail('DRIVE_STATE_INVALID');
    const stateKey = key(state);
    const entry = pending.get(stateKey);
    if (!entry?.verifier || !timingSafeEqual(Buffer.from(entry.browser, 'hex'), hash(browser)))
      fail('DRIVE_STATE_INVALID');
    // Consume the state before any network request. Replays, including lost
    // replies and denied consent, must start a new explicit transaction.
    pending.delete(stateKey);
    if (params.has('error')) fail('DRIVE_CONSENT_DENIED');
    const code = scalar(params, 'code');
    if (!code || code.length > 4096 || /[\u0000-\u001F\u007F]/.test(code))
      fail('DRIVE_CODE_INVALID');
    const body = new URLSearchParams({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
      grant_type: 'authorization_code', code_verifier: entry.verifier,
    });
    // Keep a bounded, non-replayable entry so disconnect can revoke this exchange.
    const exchange = { browser: entry.browser, expires: entry.expires };
    pending.set(stateKey, exchange);
    let result;
    let stillPending;
    try {
      const response = await fetchImpl(TOKEN, { method: 'POST', body, redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        fail('DRIVE_TOKEN_EXCHANGE_FAILED');
      }
      // A token response is tiny; cap streamed bytes before decoding.
      const reader = response.body.getReader();
      const chunks = [];
      let bytes = 0;
      try {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          bytes += item.value.byteLength;
          if (bytes > 32768) {
            await reader.cancel();
            fail('DRIVE_TOKEN_EXCHANGE_FAILED');
          }
          chunks.push(Buffer.from(item.value));
        }
      } finally { reader.releaseLock(); }
      result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch { fail('DRIVE_TOKEN_EXCHANGE_FAILED'); }
    finally {
      stillPending = pending.get(stateKey) === exchange;
      if (stillPending) pending.delete(stateKey);
    }
    if (!stillPending || exchange.expires <= now()) fail('DRIVE_STATE_INVALID');
    if (typeof result?.access_token !== 'string' || !result.access_token ||
        result.access_token.length > 8192 || /[\s\u0000-\u001F\u007F]/.test(result.access_token) ||
        typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer' ||
        !Number.isSafeInteger(result.expires_in) || result.expires_in < 1)
      fail('DRIVE_TOKEN_INVALID');
    if (typeof result.scope !== 'string' || result.scope.trim() !== DRIVE_READONLY)
      fail('DRIVE_SCOPE_MISMATCH');
    // No refresh token is requested or retained. A new browser identifier
    // is issued after consent, and it is useless without owner authentication.
    sweep();
    if (pending.size + sessions.size >= MAX_SESSIONS) fail('DRIVE_SESSION_LIMIT');
    const fresh = random();
    const lifetime = Math.min(result.expires_in * 1000, MAX_SESSION_LIFETIME);
    sessions.set(key(fresh), {
      token: result.access_token, expires: now() + lifetime, initiatingBrowser: exchange.browser,
    });
    return { cookie: cookie(fresh, Math.floor(lifetime / 1000)) };
  }

  function accessToken(header) {
    sweep();
    const browser = browserSession(header);
    return browser ? sessions.get(key(browser))?.token ?? null : null;
  }

  return Object.freeze({ enabled, redirectUri, start, complete, disconnect, accessToken });
}
