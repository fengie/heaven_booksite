import { promisify } from 'node:util';
import { scrypt } from 'node:crypto';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const memberHandle = /^[a-z][a-z0-9-]{2,31}$/;
export const commentId = /^[0-9]{13}-[a-f0-9]{16}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const derive = promisify(scrypt);
async function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  const bytes = await derive(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 });
  return 'scrypt-v1:' + salt + ':' + bytes.toString('hex');
}
const lifespan = 12 * 60 * 60;
const idleMs = 30 * 60 * 1000;
const touchIntervalMs = 60 * 1000;
const sweepIntervalMs = 5 * 60 * 1000;
const maxSessions = 4096;
const matches = (left, right) => typeof right === 'string' && left.length === right.length &&
  timingSafeEqual(Buffer.from(left), Buffer.from(right));

async function read(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function persist(directory, name, value, replace = false) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, '.' + randomBytes(16).toString('hex') + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    const path = join(directory, name + '.json');
    if (replace) await rename(temp, path);
    else await link(temp, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

export function createCommunity(directory, ownerToken, secure, { now = Date.now, localEdition = false } = {}) {
  const root = join(directory, '.community');
  const accounts = join(root, 'accounts');
  const sessions = join(root, 'sessions');
  const cookieName = secure ? '__Host-booksite-member' : 'booksite-member';
  const key = ownerToken && createHmac('sha256', ownerToken).update('booksite/session/v2').digest();
  const owner = { handle: 'owner', name: 'YouHui WuGui', keyHash: ownerToken && sha(ownerToken) };
  const lookup = handle => handle === owner.handle ? owner :
    typeof handle === 'string' && memberHandle.test(handle) ? read(join(accounts, handle + '.json')) : null;
  const publicMember = account => account ? { handle: account.handle, name: account.name } : null;
  const binding = account => createHmac('sha256', key)
    .update([account.handle, account.keyHash, account.sessionEpoch ?? ''].join('.')).digest('hex');
  const cookie = (value, age) => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  const thread = target => join(root, 'comments', sha(target));
  const writes = new Map();
  let nextSweep = -Infinity, sessionCount = 0;
  const isClosed = async dir => (await read(join(dir, 'settings.json')))?.closed === true;
  function writeRecord(id, action) {
    const previous = writes.get(id) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(action);
    writes.set(id, operation);
    return operation.finally(() => {
      if (writes.get(id) === operation) writes.delete(id);
    });
  }
  const writeThread = (target, action) => writeRecord('thread:' + target, () => action(thread(target)));

  function sessionDigest(header) {
    if (!key || !header || header.length > 8192) return null;
    const values = header.split(';').map(part => part.trim()).filter(part => part.startsWith(cookieName + '='));
    if (values.length !== 1) return null;
    const ticket = values[0].slice(cookieName.length + 1);
    return /^[a-zA-Z0-9_-]{43}$/.test(ticket) ? sha(ticket) : null;
  }
  const sessionPath = id => join(sessions, id + '.json');
  const expired = (session, time) => !session || !(session.expiresAt > time) || !(session.lastSeen > time - idleMs);
  async function removeSession(id) {
    try {
      await unlink(sessionPath(id));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  }
  async function revokeSession(header) {
    const id = sessionDigest(header);
    if (id) await writeRecord('session:' + id, () => removeSession(id));
  }
  async function sweepSessions(time) {
    const names = await readdir(sessions).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    const ids = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0, -5));
    let remaining = 0;
    for (const id of ids) {
      await writeRecord('session:' + id, async () => {
        const session = await read(sessionPath(id));
        if (expired(session, time)) await removeSession(id);
        else remaining++;
      });
    }
    sessionCount = remaining;
    nextSweep = time + sweepIntervalMs;
  }

  return {
    enabled: Boolean(key),
    async member(handle) {
      const account = await lookup(handle);
      return account && !account.suspended ? publicMember(account) : null;
    },
    async register(name, password) {
      const handle = name.toLowerCase();
      if (!localEdition || !key || !memberHandle.test(handle) || handle === owner.handle ||
          /^(con|prn|aux|nul|com\d|lpt\d)$/.test(handle) ||
          typeof password !== 'string' || [...password].length < 12 || password.length > 128) return false;
      return writeRecord('local-password', async () => {
        if (await lookup(handle)) return false;
        return persist(accounts, handle, { handle, name, keyHash: await passwordHash(password) });
      });
    },
    async invite(handle, name) {
      if (!key || typeof handle !== 'string' || !memberHandle.test(handle) || handle === owner.handle) return null;
      const accessKey = randomBytes(24).toString('base64url');
      const account = { handle, name, keyHash: sha(accessKey) };
      return await persist(accounts, handle, account) ? accessKey : null;
    },
    async reset(handle) {
      if (!key || handle === owner.handle) return null;
      return writeRecord('account:' + handle, async () => {
        const account = await lookup(handle);
        if (!account) return null;
        const accessKey = randomBytes(24).toString('base64url');
        await persist(accounts, handle, { ...account, keyHash: sha(accessKey) }, true);
        return accessKey;
      });
    },
    setSuspended(handle, suspended) {
      if (!key || handle === owner.handle) return false;
      return writeRecord('account:' + handle, async () => {
        const account = await lookup(handle);
        if (!account) return false;
        if (Boolean(account.suspended) === suspended) return true;
        return persist(accounts, handle, { ...account, suspended, sessionEpoch: randomBytes(16).toString('hex') }, true);
      });
    },
    async authenticate(handle, accessKey, previousCookie) {
      if (!key || typeof handle !== 'string' || !memberHandle.test(handle) ||
          typeof accessKey !== 'string' || !accessKey || accessKey.length > 128) return null;
      const account = await lookup(handle);
      const expected = account?.keyHash ?? '0'.repeat(64);
      const salt = localEdition && /^scrypt-v1:([a-f0-9]{32}):[a-f0-9]{64}$/.exec(expected);
      if (!salt && !/^[a-zA-Z0-9_-]{32,128}$/.test(accessKey)) return null;
      const candidate = salt ? await writeRecord('local-password', () => passwordHash(accessKey, salt[1])) : sha(accessKey);
      if (!matches(candidate, expected) || !account || account.suspended) return null;
      return writeRecord('session-capacity', async () => {
        const time = now();
        if (time >= nextSweep) await sweepSessions(time);
        if (sessionCount >= maxSessions) return null;
        const ticket = randomBytes(32).toString('base64url');
        const id = sha(ticket);
        if (!await persist(sessions, id, { handle, binding: binding(account), expiresAt: time + lifespan * 1000, lastSeen: time }))
          return null;
        sessionCount++;
        await revokeSession(previousCookie);
        return cookie(ticket, lifespan);
      });
    },
    async endSession(header) {
      await revokeSession(header);
      return cookie('', 0);
    },
    async session(header) {
      const id = sessionDigest(header);
      if (!id) return null;
      return writeRecord('session:' + id, async () => {
        const session = await read(sessionPath(id));
        const time = now();
        if (expired(session, time)) return null;
        const account = await lookup(session.handle);
        if (!account || account.suspended || !matches(binding(account), session.binding)) return null;
        if (session.lastSeen <= time - touchIntervalMs)
          await persist(sessions, id, { ...session, lastSeen: time }, true);
        return publicMember(account);
      });
    },
    async list(target, before) {
      const dir = thread(target);
      const names = await readdir(dir).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const ids = names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))
        .filter(id => commentId.test(id) && (!commentId.test(before) || id < before)).sort().reverse().slice(0, 31);
      const rows = await Promise.all(ids.slice(0, 30).map(id => read(join(dir, id + '.json'))));
      return { rows: rows.filter(Boolean), next: ids.length > 30 ? ids[29] : null, closed: await isClosed(dir) };
    },
    comment(target, member, body) {
      return writeThread(target, async dir => {
        if (await isClosed(dir)) return false;
        const now = new Date();
        const id = String(now.getTime()).padStart(13, '0') + '-' + randomBytes(8).toString('hex');
        if (!await persist(dir, id, { id, member, body, created: now.toISOString() }))
          throw new Error('The comment address was already in use.');
        return true;
      });
    },
    setDiscussionClosed(target, member, targetOwner, closed) {
      if (member.handle !== owner.handle && member.handle !== targetOwner) return false;
      return writeThread(target, dir => persist(dir, 'settings', { closed }, true));
    },
    async remove(target, member, id, targetOwner = owner.handle) {
      if (!commentId.test(id)) return false;
      const path = join(thread(target), id + '.json');
      const comment = await read(path);
      if (!comment || ![owner.handle, targetOwner, comment.member.handle].includes(member.handle)) return false;
      try { await unlink(path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return true;
    }
  };
}
