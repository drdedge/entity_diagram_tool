// What Node has everywhere and a browser does not.
export { Buffer } from 'buffer/index.js';
export const process = { argv: [], env: {}, platform: 'browser', cwd: () => '/' };
