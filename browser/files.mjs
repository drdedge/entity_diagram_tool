// Puts what comes with the program under /app. Imported first, because the engine reads its
// schemas as soon as it is loaded.
import { Buffer } from 'buffer/index.js';
import { FILES, REMOTE } from 'structchart:files';
import { mkdirSync, nodes, remote, changed } from './node/fs.mjs';
import { dirname } from './node/path.mjs';

for (const [path, data] of Object.entries(FILES)) { mkdirSync(dirname(path), { recursive: true }); nodes.set(path, { data: new Uint8Array(Buffer.from(data, 'base64')), mtimeMs: 0 }); }
for (const [path, address] of Object.entries(REMOTE)) remote.set(path, new URL(address, location.href).href);
changed.clear();
