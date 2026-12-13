import { createServer } from 'node:http';
import { once } from 'node:events';
import { createDriveAuthorization } from '../document-sources/google-authorization.mjs';

export class InvalidDesktopClient extends Error {}

// One ephemeral authorization per local app process. The callback listener
// cannot serve Booksite pages and never receives the device key.
export function desktopDrive(fetchImpl = globalThis.fetch) {
  let current;
  let generation = 0;
  function scopedFetch(controller) {
    return (url, options) => {
      const { signal } = controller;
      signal.throwIfAborted();
      return fetchImpl(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
    };
  }
  function forToken(token) {
    if (!current || !token || token !== accessToken()) throw Error('Drive disconnected');
    const tx = current;
    return (url, options) => {
      if (tx !== current || accessToken() !== token) throw Error('Drive disconnected');
      return tx.request(url, options);
    };
  }
  function disconnect() {
    generation++;
    const old = current;
    current = undefined;
    if (old) {
      old.controller.abort();
      clearTimeout(old.timer);
      old.server.close();
      old.auth.disconnect(old.cookie);
    }
    return 'booksite_drive_session=; Path=/studio/novels; Max-Age=0; HttpOnly; SameSite=Lax';
  }
  function accessToken() { return current?.auth.accessToken(current.cookie) ?? null; }
  async function start(json) {
    let client;
    try { client = JSON.parse(json)?.installed; }
    catch { throw new InvalidDesktopClient('Invalid client JSON.'); }
    if (typeof client?.client_id !== 'string' || client.client_id.length > 512 ||
        !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(client.client_id) ||
        typeof client.client_secret !== 'string' || !/^[A-Za-z0-9_.~-]{1,1024}$/.test(client.client_secret))
      throw new InvalidDesktopClient('Choose a Desktop OAuth client JSON file.');
    disconnect();
    const attempt = generation;
    const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    if (generation !== attempt) {
      server.close();
      throw Error('Connection superseded');
    }
    const controller = new AbortController();
    const request = scopedFetch(controller);
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    const auth = createDriveAuthorization({ desktop: true, origin, clientId: client.client_id,
      clientSecret: client.client_secret, fetchImpl: request });
    const started = auth.start();
    const state = new URL(started.location).searchParams.get('state');
    const tx = current = { server, controller, request, auth, cookie: started.cookie.split(';')[0] };
    tx.timer = setTimeout(() => { if (current === tx) disconnect(); }, 600000).unref();
    server.on('request', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Connection', 'close');
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      const url = URL.parse(req.url, origin);
      if (req.method !== 'GET' || req.headers.host !== host || url?.origin !== origin || url.pathname !== '/' ||
          current !== tx || tx.used || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) {
        res.writeHead(403).end('Invalid sign-in request.');
        return;
      }
      tx.used = true;
      try {
        const result = await auth.complete(url.searchParams, tx.cookie);
        if (current !== tx) throw Error('Expired');
        tx.cookie = result.cookie.split(';')[0];
        res.end('Drive connected. Return to Booksite Local. You can close this tab.');
      } catch {
        if (current === tx) disconnect();
        res.writeHead(400).end('Connection cancelled or unavailable. Return to Booksite to try again.');
      } finally {
        clearTimeout(tx.timer);
        server.close();
      }
    });
    return started.location;
  }
  return { desktop: true, enabled: true, forToken, start, disconnect, accessToken,
    status: () => accessToken() ? 'connected' : current && !current.used ? 'waiting' :
      current?.used && current.server.listening ? 'waiting' : 'idle' };
}
