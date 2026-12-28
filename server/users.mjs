// Who is asking. Three ways, from the simplest:
//   nobody is asked      one set of charts, for whoever can reach the server
//   a list of people     node server/users.mjs add alice   prints a sign-in link for alice
//   a sign-in proxy      USER_HEADER names the header in which it passes the person on
// In the last two each person has charts of their own, and there is a shared folder.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const digest = (s) => createHash('sha256').update(String(s ?? '')).digest('hex');
export const sameKey = (key, hash) => timingSafeEqual(Buffer.from(digest(key)), Buffer.from(hash));

const fileIn = (dataDir) => join(dataDir, 'users.json');
const load = (dataDir) => (existsSync(fileIn(dataDir)) ? JSON.parse(readFileSync(fileIn(dataDir), 'utf8')) : {});
function store(dataDir, users) {
  mkdirSync(dataDir, { recursive: true });
  const tmp = `${fileIn(dataDir)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(users, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, fileIn(dataDir));
}

/** The people who may use this server: { name: hash of their key }. Read again when it changes. */
export function createUsers({ dataDir }) {
  let users = {}, stamp;
  const fresh = () => {
    const at = existsSync(fileIn(dataDir)) ? statSync(fileIn(dataDir)).mtimeMs : 0;
    if (at !== stamp) { users = load(dataDir); stamp = at; }
    return users;
  };
  // An empty list lets nobody in. Only without a list is nobody asked.
  return { any: () => existsSync(fileIn(dataDir)), whoHas: (key) => (key ? Object.entries(fresh()).find(([, hash]) => sameKey(key, hash))?.[0] : undefined) };
}

/** The folder for a person's charts: readable, and different for every name. */
export const folderFor = (name) => `${name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40)}-${digest(name.normalize('NFC').toLowerCase()).slice(0, 8)}`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...words] = process.argv.slice(2), name = words.join(' ').trim();
  const dataDir = resolve(process.env.DATA_DIR ?? fileURLToPath(new URL('../data', import.meta.url))), users = load(dataDir);
  const like = Object.keys(users).find((u) => u !== name && folderFor(u) === folderFor(name));
  if (cmd === 'add' && name && like) {
    console.log(`${like} is on the list already, and capitals make no difference. Use that name for a new link, or choose another.`);
    process.exitCode = 1;
  } else if (cmd === 'add' && name) {
    const key = randomBytes(24).toString('base64url');
    const again = Object.hasOwn(users, name);
    store(dataDir, { ...users, [name]: digest(key) });
    console.log(`${again ? `${name} has a new link; the old one no longer works.` : `${name} can sign in.`} The link is shown only now:\n\n  ${process.env.PUBLIC_URL?.replace(/\/$/, '') || 'http://<this server>'}/?key=${key}\n`);
  } else if (cmd === 'remove' && Object.hasOwn(users, name)) {
    const { [name]: gone, ...rest } = users;
    store(dataDir, rest);
    console.log(`${name} can no longer sign in. The charts are kept in ${join(dataDir, 'users', folderFor(name))}.${Object.keys(rest).length ? '' : `\nNobody is on the list now, so nobody can sign in. Delete ${fileIn(dataDir)} to stop asking.`}`);
  } else if (cmd === 'list') console.log(Object.keys(users).join('\n') || (existsSync(fileIn(dataDir)) ? 'Nobody is on the list, so nobody can sign in.' : 'There is no list, so nobody is asked to sign in.'));
  else { console.log('node server/users.mjs add <name> | remove <name> | list'); process.exitCode = 1; }
}
