// Runs the text of a marked region with your own scope, so that a change in a region can be tested. Do not edit.
//   const R = regions('server-xxx.js');
//   const out = run(R.r11 + '\nreturn something;', { db, lib functions ..., other names ... });
// A name that the region uses and the scope does not have is a function that returns null. `break`, `case` or a closing
// brace without its start needs a few characters around the text (see the first and last line of the region).
import fs from 'node:fs';
export function regions(file) {
    const text = fs.readFileSync(file, 'utf8').replace(/\r/g, ''), out = {};
    for (const m of text.matchAll(/\/\/ ==== BEGIN (r\d+) .*?====\n([\s\S]*?)\/\/ ==== END \1 ====/g)) out[m[1]] = m[2];
    return out;
}
export function run(code, scope) {
    const s = { console: { log() {}, warn() {}, error() {} }, OrderStatus: new Proxy({}, { get: (_, k) => String(k) }),
        isPartObject: c => c !== null && typeof c === 'object' && !Array.isArray(c), partListOf: l => (l && Array.isArray(l.components) ? l.components : []),
        createAuditLog: (message, status, user) => ({ message, status, user }), ...scope };
    const p = new Proxy(s, { has: (t, k) => typeof k === 'string' && k !== '__s' && (k in t || !(k in globalThis)),
        get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : () => null), set: (t, k, v) => { t[k] = v; return true; } });
    return new Function('__s', `with (__s) { return (function () {\n${code}\n})(); }`)(p);
}
export function reply() { const r = { code: 200, status(c) { r.code = c; return r; }, json(b) { r.body = b; r.sent = true; return r; } }; return r; }
