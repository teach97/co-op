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
  const append = fs.appendFileSync;
  const flush = () => {
    if (!lines.length) return;
    const text = lines.join('\n') + '\n';
    lines = [];
    try { append(file, text); } catch {}
  };
  process.on('exit', () => { log('exit'); flush(); });
  log('boot', { origin: performance.timeOrigin });
  // As a virus scanner would at the start of a program.
  block(Number(process.env.HOOKTIMES_BOOT_MS));

  // Which file calls held the process, and for how long.
  for (const name of Object.keys(fs).filter((key) => key.endsWith('Sync') && typeof fs[key] === 'function')) {
    const call = fs[name];
    const timed = function (...args) {
      const from = now();
      if (process.env.HOOKTIMES_HOLD && role === 'daemon' && String(args[0]).endsWith(process.env.HOOKTIMES_HOLD) && name === 'writeFileSync') block(3000);
      try {
        return call.apply(this, args);
      } finally {
        if (now() - from > 50) log('held', { name: `${name} ${String(args[0]).slice(-70)}`, from, ms: now() - from });
      }
    };
    fs[name] = Object.assign(timed, call);
  }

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

  // Only what a signal ends, without a word, writes before its end: a daemon is not to be held by this file.
  if (role === 'relay') setInterval(flush, 100).unref();
  if (role !== 'hook') {
    /** Ticks also while this thread is held: else the whole process was, or the machine. */
    let beats = null;
    let session = null;
    if (role === 'daemon') {
      beats = new Int32Array(new SharedArrayBuffer(4));
      const { Worker } = require('node:worker_threads');
      new Worker('const b = require("node:worker_threads").workerData; setInterval(() => Atomics.add(b, 0, 1), 10);', { eval: true, workerData: beats, execArgv: [], env: {} }).unref();
      session = new (require('node:inspector').Session)();
      session.connect();
      session.post('Profiler.enable');
      session.post('Profiler.setSamplingInterval', { interval: 5000 });
      session.post('Profiler.start');
    }
    let last = now();
    let beat = 0;
    setInterval(() => {
      const at = now();
      const gone = at - last;
      if (gone > 70) log('stall', { from: last, ms: gone, beats: beats && Atomics.load(beats, 0) - beat });
      if (gone > 1000 && session) {
        session.post('Profiler.stop', (error, result) => {
          if (error) return log('stack', { text: String(error) });
          const { nodes, samples, timeDeltas } = result.profile;
          const own = new Map();
          samples.forEach((id, i) => own.set(id, (own.get(id) ?? 0) + timeDeltas[i] / 1000));
          const above = new Map(nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node])));
          for (const node of nodes.filter((node) => !/^\((idle|root)\)$/.test(node.callFrame.functionName)).sort((a, b) => (own.get(b.id) ?? 0) - (own.get(a.id) ?? 0)).slice(0, 3).filter((node) => own.get(node.id) > 200)) {
            const stack = [];
            for (let one = node; one && stack.length < 14; one = above.get(one.id)) stack.push(`${one.callFrame.functionName || '(anonymous)'} ${one.callFrame.url.split('/').pop()}:${one.callFrame.lineNumber + 1}`);
            log('stack', { text: `${Math.round(own.get(node.id) ?? 0)} ms in ${stack.join(' < ')}` });
          }
        });
        session.post('Profiler.start');
      }
      last = now();
      beat = beats && Atomics.load(beats, 0);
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
