// The same, for callers that wait.
import * as fs from './fs.mjs';

const later = (fn) => async (...args) => fn(...args);
export const [mkdir, readFile, writeFile, rename, readdir, rm, rmdir, stat, unlink, link, utimes] = [fs.mkdirSync, fs.readFileSync, fs.writeFileSync, fs.renameSync,
  fs.readdirSync, fs.rmSync, fs.rmdirSync, fs.statSync, fs.unlinkSync, fs.linkSync, fs.utimesSync].map(later);
export const lstat = stat;
export const realpath = async (p) => { fs.statSync(p); return String(p); };
export const open = async (p) => { fs.statSync(p); return { readFile: async () => fs.readFileSync(p), close: async () => {} }; };
