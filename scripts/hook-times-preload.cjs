// Loaded into every process that hook-times.mjs starts (NODE_OPTIONS), so that plugin/dist/coop.mjs is measured as it is.
// Writes what happened and when, in ms since 1970, to one file per process.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const net = require('node:net');
const { syncBuiltinESMExports } = require('node:module');

const now = () => performance.timeOrigin + performance.now();
const dir = process.env.HOOKTIMES_DIR;
const argv = process.argv.slice(1);
const role = argv.includes('daemon') ? 'daemon' : argv.includes('hook') ? 'hook' : /coop-server/.test(argv[0] ?? '') ? 'relay' : 'other';

if (dir && role !== 'other') {
  const block = (ms) => ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const root = argv[argv.indexOf('--root') + 1];
  const who = role === 'daemon' ? path.basename(root) : role === 'hook' ? path.basename(process.cwd()) : role;
  const file = path.join(dir, `${role}-${who}-${process.pid}-${Math.round(performance.timeOrigin)}.jsonl`);
  let lines = [];
  const log = (what, more = {}) => lines.push(JSON.stringify({ at: now(), pid: process.pid, role, who, call: role === 'hook' ? process.env.HOOKTIMES_CALL : undefined, what, ...more }));
  const flush = () => {
    if (!lines.length) return;
    const text = lines.join('\n') + '\n';
    lines = [];
    try { fs.appendFileSync(file, text); } catch {}
  };
  process.on('exit', () => { log('exit'); flush(); });
  log('boot', { origin: performance.timeOrigin });
  // As a virus scanner would at the start of a program.
  block(Number(process.env.HOOKTIMES_BOOT_MS));

  const slow = process.platform !== 'win32' && Number(process.env.HOOKTIMES_GIT_MS);
  const sync = Number(process.env.HOOKTIMES_SPAWN_MS);
  const nameOf = (args) => {
    const rest = [...args].slice(1);
    while (rest.length && rest[0].startsWith('-')) rest.splice(0, /^(-C|-c|--git-dir|--work-tree)$/.test(rest[0]) ? 2 : 1);
    return rest.slice(0, 3).join(' ').slice(0, 60);
  };
  const spawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function (options) {
    const isGit = /git(\.exe)?$/.test(options.file);
    const name = isGit ? `git ${nameOf(options.args)}` : path.basename(options.file);
    const from = now();
    if (isGit && slow) {
      options.args = ['/bin/sh', '-c', `sleep ${slow / 1000}; exec "$0" "$@"`, options.file, ...options.args.slice(1)];
      options.file = '/bin/sh';
    }
    block(sync);
    const result = spawn.call(this, options);
    const took = now() - from;
    this.once('exit', (code) => log('child', { name, git: isGit, from, sync: took, ms: now() - from, code }));
    return result;
  };
  const spawnSync = cp.spawnSync;
  cp.spawnSync = (...args) => {
    const from = now();
    const result = spawnSync(...args);
    log('child', { name: `SYNC ${args[0]} ${nameOf(['', ...(args[1] ?? [])])}`, git: true, from, sync: now() - from, ms: now() - from, code: result.status });
    return result;
  };

  let sockets = 0;
  const connect = net.connect;
  net.connect = (...args) => {
    const socket = connect(...args);
    const n = ++sockets;
    const from = now();
    let asked = '';
    const write = socket.write;
    socket.write = (...data) => {
      asked ||= String(data[0]).slice(0, 80).split(/[ ?]/).slice(0, 2).join(' ');
      return write.apply(socket, data);
    };
    const on = { from };
    for (const event of ['connect', 'end']) socket.once(event, () => (on[event] = now()));
    socket.once('error', (error) => (on.error = error.message));
    socket.once('close', () => log('request', { n, asked, ...on, ms: now() - from }));
    return socket;
  };
  syncBuiltinESMExports();

  if (role !== 'hook') {
    setInterval(flush, 100).unref();
    let last = now();
    setInterval(() => {
      const at = now();
      if (at - last > 70) log('stall', { from: last, ms: at - last });
      last = at;
    }, 10).unref();
  }
  if (role === 'daemon') {
    const channel = require('node:diagnostics_channel');
    const began = new WeakMap();
    channel.subscribe('http.server.request.start', ({ request }) => began.set(request, now()));
    channel.subscribe('http.server.response.finish', ({ request }) => log('served', { asked: `${request.method} ${request.url.split('?')[0]}`, from: began.get(request), ms: now() - began.get(request) }));
    const kind = (text) => /"t":"([a-z-]+)"/.exec(String(text).slice(0, 200))?.[1];
    const { prototype } = globalThis.WebSocket;
    const send = prototype.send;
    prototype.send = function (text) {
      log('sent', { kind: kind(text) });
      return send.call(this, text);
    };
    prototype.addEventListener = function (type, listener, options) {
      const heard = type === 'message' ? (event) => (log('heard', { kind: kind(event.data) }), listener(event)) : listener;
      return EventTarget.prototype.addEventListener.call(this, type, heard, options);
    };
  }
}
