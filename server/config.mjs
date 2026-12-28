// Everything configurable, in one place, from the environment.
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { availableParallelism } from 'node:os';

const env = process.env;
const flag = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const int = (v, fallback) => (Number.isInteger(Number(v)) && v !== undefined && v !== '' ? Number(v) : fallback);

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

export const config = {
  // Loopback unless told otherwise: there is no login unless one is set up, so exposing the port is a choice.
  host: flag('host') ?? env.HOST ?? '127.0.0.1',
  port: int(flag('port') ?? env.PORT, 8321),
  dataDir: resolve(flag('data') ?? env.DATA_DIR ?? resolve(ROOT, 'data')),
  // Where charts go, when that is not a folder of the data directory; and how they are filed
  // there: by the 'date' they are made, by 'company', or 'none'.
  chartsDir: resolve(env.CHARTS_DIR ?? resolve(flag('data') ?? env.DATA_DIR ?? resolve(ROOT, 'data'), 'charts')),
  filing: ['date', 'company', 'none'].includes(env.FILING) ? env.FILING : 'date',
  // The server is on the user's own computer, so it can save files and show folders there.
  desktop: env.STRUCTCHART_DESKTOP === '1',
  chartsBlocked: env.CHARTS_BLOCKED || '',
  samplesDir: resolve(ROOT, 'samples'),
  // Host names this server answers to, comma separated. Requests for any other name are
  // refused, which stops DNS rebinding. '*' switches the check off (behind a proxy that does it).
  allowedHosts: (env.ALLOWED_HOSTS ?? 'localhost,127.0.0.1,[::1]').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  workers: Math.max(1, int(env.WORKERS, Math.min(2, availableParallelism()))),
  jobTimeoutMs: int(env.JOB_TIMEOUT_MS, 20_000),
  maxBodyBytes: int(env.MAX_BODY_MB, 25) * 1024 * 1024,
  maxTextBytes: 8 * 1024 * 1024,
  // Set by the desktop install: only a browser that was opened with this key gets in, so other
  // people signed in to the same machine cannot. Empty means no key is asked for.
  accessKey: env.ACCESS_KEY || '',
  // The header in which a sign-in proxy passes on who someone is. Only for a server that can be
  // reached through that proxy alone: anyone else could write the header themselves.
  userHeader: (env.USER_HEADER ?? '').toLowerCase(),
  assistKey: env.ANTHROPIC_API_KEY || '',
};
