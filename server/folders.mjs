// Where themes and PowerPoint templates are kept: the workspace's own come first, then
// the built-in ones.
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function createFolders({ root, dataDir }) {
  const themeDirs = [join(dataDir, 'themes'), join(root, 'themes')];
  const templateDirs = [join(dataDir, 'templates'), join(root, 'templates')];
  const list = (dirs, re) => [...new Set(dirs.flatMap((d) => (existsSync(d) ? readdirSync(d).filter((f) => re.test(f)) : [])))].sort();
  return {
    themeDirs, templateDirs,
    themes: () => list(themeDirs, /\.yaml$/).map((f) => f.replace(/\.yaml$/, '')),
    templates: () => list(templateDirs, /\.(potx|pptx)$/i),
  };
}
