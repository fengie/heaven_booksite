import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const memberHandle = /^[a-z][a-z0-9-]{2,31}$/;
export const commentId = /^[0-9]{13}-[a-f0-9]{16}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const lifespan = 12 * 60 * 60;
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

export function createCommunity(directory, ownerToken, secure) {
  const root = join(directory, '.community');
  const accounts = join(root, 'accounts');
  const revocations = join(root, 'revocations');
  const cookieName = secure ? '__Host-booksite-member' : 'booksite-member';
  const key = ownerToken && createHmac('sha256', ownerToken).update('booksite/session/v1').digest();
  const sign = value => createHmac('sha256', key).update(value).digest('hex');
  const owner = { handle: 'owner', name: 'YouHui WuGui', keyHash: ownerToken && sha(ownerToken) };
  const lookup = handle => handle === owner.handle ? owner :
    typeof handle === 'string' && memberHandle.test(handle) ? read(join(accounts, handle + '.json')) : null;
  const publicMember = account => account ? { handle: account.handle, name: account.name } : null;
  const sessionInput = (value, account) => value + '.' + account.keyHash + (account.sessionEpoch ? '.' + account.sessionEpoch : '');
  const cookie = (value, age) => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  const thread = target => join(root, 'comments', sha(target));
  const writes = new Map();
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

  async function authenticatedSession(header) {
    if (!key || !header || header.length > 8192) return null;
    const values = header.split(';').map(part => part.trim()).filter(part => part.startsWith(cookieName + '='));
    if (values.length !== 1) return null;
    const ticket = values[0].slice(cookieName.length + 1);
    const parts = ticket.split('.');
    const signature = parts.pop();
    const [handle, expiry, nonce] = parts;
    if ((parts.length !== 2 && parts.length !== 3) || !memberHandle.test(handle) ||
        !/^\d{10}$/.test(expiry) || Number(expiry) <= Date.now() / 1000 ||
        (nonce !== undefined && !/^[a-f0-9]{32}$/.test(nonce)) || !/^[a-f0-9]{64}$/.test(signature)) return null;
    const account = await lookup(handle);
    if (!account || account.suspended || !matches(sign(sessionInput(parts.join('.'), account)), signature)) return null;
    return { account, handle, digest: sha(ticket), expiry: Number(expiry) };
  }
  const revokedFor = handle => read(join(revocations, handle + '.json'));

  return {
    enabled: Boolean(key),
    async member(handle) {
      const account = await lookup(handle);
      return account && !account.suspended ? publicMember(account) : null;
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
    async authenticate(handle, accessKey) {
      if (!key || typeof handle !== 'string' || !memberHandle.test(handle) ||
          typeof accessKey !== 'string' || !/^[a-zA-Z0-9_-]{32,128}$/.test(accessKey)) return null;
      const account = await lookup(handle);
      const expected = account?.keyHash ?? '0'.repeat(64);
      if (!matches(sha(accessKey), expected) || !account || account.suspended) return null;
      const value = `${handle}.${Math.floor(Date.now() / 1000) + lifespan}.${randomBytes(16).toString('hex')}`;
      return cookie(`${value}.${sign(sessionInput(value, account))}`, lifespan);
    },
    async endSession(header) {
      const active = await authenticatedSession(header);
      if (active) {
        const { handle } = active;
        await writeRecord('revocations:' + handle, async () => {
          const now = Date.now() / 1000;
          const previous = await revokedFor(handle);
          const current = Object.fromEntries(Object.entries(previous ?? {}).filter(([, expiry]) => expiry > now));
          if (Object.hasOwn(current, active.digest)) return;
          current[active.digest] = active.expiry;
          await persist(revocations, handle, current, true);
        });
      }
      return cookie('', 0);
    },
    async session(header) {
      const active = await authenticatedSession(header);
      if (!active) return null;
      const revoked = await revokedFor(active.handle);
      return revoked && Object.hasOwn(revoked, active.digest) ? null : publicMember(active.account);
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
