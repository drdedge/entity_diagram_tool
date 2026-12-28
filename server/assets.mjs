// Themes and PowerPoint templates: the built-in ones plus any the workspace adds.
// Names from a model are looked up in these two folders only, never used as paths.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createFolders } from './folders.mjs';
import { loadTheme } from '../src/core/theme.mjs';

const DEFAULT_TEMPLATE = 'house-deck.potx';

export function createAssets({ root, dataDir }) {
  const { themeDirs, templateDirs, themes, templates } = createFolders({ root, dataDir });
  const cache = new Map();

  function theme(pin = 'house-default@1.0') {
    const file = `${basename(String(pin))}.yaml`;
    const dir = themeDirs.find((d) => existsSync(join(d, file))) ?? themeDirs[1];
    const path = join(dir, file);
    const stamp = existsSync(path) ? statSync(path).mtimeMs : 0;
    const hit = cache.get(path);
    if (hit && hit.stamp === stamp) return hit.theme;
    const loaded = loadTheme(basename(String(pin)), dir);
    delete loaded.__file;
    cache.set(path, { stamp, theme: loaded });
    return loaded;
  }

  function template(name) {
    const file = basename(String(name || DEFAULT_TEMPLATE));
    const dir = templateDirs.find((d) => existsSync(join(d, file)));
    if (!dir) throw Object.assign(new Error(`the PowerPoint template "${file}" is not installed`), { code: 'template-not-found' });
    return readFileSync(join(dir, file));
  }

  return { theme, template, themes, templates };
}
