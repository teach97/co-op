// How long hooks take with the promised waits (not the tests' longer ones), what they answer, and where the time goes.
// node scripts/hook-times.mjs [quick]. On a Mac, near Windows: HOOKTIMES_GIT_MS (each git that much later), HOOKTIMES_SPAWN_MS (each start of a
// process holds its parent that long), HOOKTIMES_BOOT_MS (each node takes that much longer to start).
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COOP, developer, makeWorld, removeTree, run, startRelay, waitFor } from '../test/helpers.mjs';

const quick = process.argv.includes('quick');
/** Main's plugin, as this branch builds it, and the one with the correction, as its branch built it. */
const PLUGINS = { before: COOP, after: fileURLToPath(new URL('./dist-after/coop.mjs', import.meta.url)) };
const stalls = process.argv.includes('stalls');
const ms = (value) => (value === undefined || Number.isNaN(value) ? '-' : String(Math.round(value)));
const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));
const now = () => performance.timeOrigin + performance.now();
const logs = mkdtempSync(join(realpathSync(tmpdir()), 'hook-times-'));
const preload = { NODE_OPTIONS: `--require "${fileURLToPath(new URL('./hook-times-preload.cjs', import.meta.url)).replaceAll('\\', '/')}"`, HOOKTIMES_DIR: logs };
const PROMISED = { COOP_TRIAL_WAIT_MS: undefined, COOP_FIRST_BOARD_MS: undefined, COOP_DAEMON_START_MS: undefined, COOP_REFUSAL_MS: undefined };
const AS_TESTED = {};

const calls = [];
const GET = 'export interface Options {\n  timeout: number;\n}\n\nexport function getTimeout(options: Options): number {\n  return options.timeout;\n}\n';
const USE = "import { getTimeout } from './get';\n\nexport const wait = () => getTimeout({ timeout: 1 });\n";
const files = (count) => Object.fromEntries([
  ['src/get.ts', GET], ['src/use.ts', 'export const wait = () => 1;\n'], ['package.json', '{ "name": "demo" }\n'],
  ...Array.from({ length: count }, (_, i) => [`src/part${i % 40}/file${i}.ts`, `import { value${Math.max(0, i - 40)} } from './file${Math.max(0, i - 40)}';\n\n${Array.from({ length: 12 }, (_, n) => `export function work${i}_${n}(a: number, b: string): string {\n  return b.repeat(a) + ${n};\n}\n`).join('\n')}\nexport const value${i} = 1;\n`]),
]);

async function scenario(label, count, body) {
  const began = now();
  const world = await makeWorld(files(count), ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok', { env: preload });
  const make = (name, waits) => {
    const env = { COOP_SHARE_CODE: 'true', ...preload, ...waits };
    const dev = developer(name, world.clones[name], relay, 'tok', env);
    dev.build = 'before';
    const all = { COOP_SERVER: relay.url, COOP_TOKEN: 'tok', COOP_USER: name, ...(waits === AS_TESTED ? { COOP_TRIAL_WAIT_MS: '8000', COOP_FIRST_BOARD_MS: '8000', COOP_DAEMON_START_MS: '10000', COOP_REFUSAL_MS: '500' } : {}), ...env };
    /** One hook as the agent's program calls it. `way`: the row of the table it counts in. */
    dev.time = async (way, event, tool, file, toolInput, expect, session) => {
      const id = `${calls.length}`;
      const call = { id, way: `${label}: ${way}`, build: dev.build, event, tool, who: name, expect };
      calls.push(call);
      const input = { session_id: session ?? `s${id}`, cwd: dev.clone, hook_event_name: event, ...(event === 'SessionStart' ? { source: 'startup' } : {}), ...(tool ? { tool_name: tool, tool_input: { ...(file ? { file_path: join(dev.clone, file) } : {}), ...toolInput } } : {}) };
      call.from = now();
      const { stdout } = await run(process.execPath, [PLUGINS[dev.build], 'hook', event], { cwd: dev.clone, env: { ...all, HOOKTIMES_CALL: id }, input: JSON.stringify(input) });
      call.to = now();
      call.said = !stdout ? 'nothing' : expect?.test(stdout) ? 'told' : `other: ${stdout.slice(0, 150)}`;
      return call;
    };
    dev.uses = (way) => dev.time(way, 'PreToolUse', 'Write', 'src/use.ts', { content: USE }, /no longer has/);
    /** After a call that was let through without a word: the agent edits, and ends its turn. Is it told now? */
    dev.goesOn = async (call) => {
      if (call.said !== 'nothing') return call;
      const [file, text] = call.tool === 'Write' ? ['src/use.ts', USE] : ['src/get.ts', GET.replace('return options.timeout;', 'return options.timeout * 2;')];
      const before = readFileSync(join(dev.clone, file), 'utf8');
      writeFileSync(join(dev.clone, file), text);
      const about = /no longer has|would not merge|conflicts at merge time/;
      const after = await dev.time('the hook after a silent edit', 'PostToolUse', call.tool, file, {}, about, `s${call.id}`);
      const end = await dev.time('the end of the turn after a silent edit', 'Stop', undefined, undefined, undefined, about, `s${call.id}`);
      call.later = after.said === 'told' ? 'after the edit' : end.said === 'told' ? 'at the end' : 'never';
      writeFileSync(join(dev.clone, file), before);
      return call;
    };
    dev.conflicts = (way) => dev.time(way, 'PreToolUse', 'Edit', 'src/get.ts', { old_string: 'return options.timeout;', new_string: 'return options.timeout * 2;' }, /"deny"/);
    return dev;
  };
  const [alice, tested, bob] = [make('alice', PROMISED), make('alice', AS_TESTED), make('bob', PROMISED)];
  let saves = 0;
  /** Bob renames what alice uses, and his agent's hook says so. */
  const save = async () => {
    saves++;
    writeFileSync(join(bob.clone, 'src/get.ts'), GET.replaceAll('getTimeout', 'getDelay').replace('return options.timeout;', `return options.timeout + ${saves};`));
    await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/get.ts' });
  };
  const seen = () => waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.some((light) => light.path === 'src/get.ts' && light.symbols?.includes('getDelay'))), { timeoutMs: 60_000, what: 'bob on the board' });
  try {
    await bob.hook('SessionStart');
    await save();
    await waitFor(async () => { const board = await bob.who(); return board.connected && board.own.some((light) => light.symbols?.length) && !board.graph?.loading; }, { timeoutMs: 60_000, what: 'bob to be ready' });
    await body({ alice, tested, bob, save, seen });
  } catch (error) {
    console.log(`\n${label}: stopped: ${error.stack}`);
  } finally {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    for (const dev of [alice, bob]) {
      try {
        const log = readFileSync(join(dev.clone, '.git', 'coop', 'daemon.log'), 'utf8').split('\n').filter((line) => /failed|could not|fatal|cannot/.test(line) && !/started by a hook/.test(line));
        if (log.length) console.log(`\n${label}, ${dev.name}'s daemon.log:\n${log.slice(-20).join('\n')}`);
      } catch {}
    }
    await relay.stop();
    try { world.cleanup(); } catch (error) { console.log(String(error)); }
    console.log(`${label}: ${ms((now() - began) / 1000)} s in all`);
  }
}

/** What is left is not begun once the budget is over, so that the tables are printed before the machine is taken away. */
const stopAt = now() + (Number(process.env.HOOKTIMES_BUDGET_S) || 3600) * 1000;
const times = async (count, action) => { for (let i = 0; i < count && now() < stopAt; i++) await action(i); };
const few = (count) => (quick ? Math.min(2, count) : count);

async function cost(name, command, args) {
  const took = [];
  for (let i = 0; i < 10; i++) { const from = now(); await run(command, args); took.push(now() - from); }
  took.sort((a, b) => a - b);
  console.log(`${name}: median ${ms(took[5])} ms, worst ${ms(took[9])} ms`);
}

// Programs that keep the processors busy, as a build or a test run beside the agent does.
const busy = Array.from({ length: Number(process.env.HOOKTIMES_BUSY) || 0 }, () => spawn(process.execPath, ['-e', 'for (;;);'], { stdio: 'ignore' }));
process.on('exit', () => busy.forEach((child) => child.kill()));
console.log(`${process.platform}, node ${process.version}, ${cpus().length} processors`);
await cost('git version', 'git', ['version']);
await cost('node -e 0', process.execPath, ['-e', '0']);

const ways = (first) => async ({ alice, save, seen }) => {
  for (const build of ['before', 'after']) {
    await alice.stop();
    alice.build = build;
    await times(few(first), async () => { await alice.stop(); await alice.goesOn(await alice.uses('first call after a start')); });
    await times(few(first), async () => { await alice.stop(); await alice.goesOn(await alice.conflicts('first call, a conflict')); });
    await times(few(3), async () => { await alice.stop(); await alice.time('session start', 'SessionStart'); await alice.goesOn(await alice.uses('edit right after the session start')); });
    await seen();
    await times(few(8), () => alice.uses('in a row'));
    await times(few(6), async () => { await save(); await alice.uses('right after bob saved'); });
    await times(few(6), async () => { await save(); await alice.conflicts('right after bob saved, a conflict'); });
    await times(few(2), () => Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? alice.uses('six at once') : alice.conflicts('six at once')))));
    await times(few(2), async () => { await alice.stop(); await Promise.all(Array.from({ length: 6 }, () => alice.uses('six at once, no daemon'))); });
  }
};
if (stalls) {
  // The same first call again and again, by turns with each build: once in some dozens of tries a daemon is held for seconds.
  await scenario('small', 0, ({ alice }) => times(quick ? 4 : 1000, async (i) => {
    await alice.stop();
    alice.build = i % 2 ? 'after' : 'before';
    await alice.goesOn(await alice.uses('first call after a start'));
  }));
} else {
  await scenario('small', 0, ways(10));
  await scenario('2,000 files', 2000, ways(8));
}

// ---- what was written down ----
busy.forEach((child) => child.kill());
const events = readdirSync(logs).flatMap((name) => readFileSync(join(logs, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))).sort((a, b) => a.at - b.at);
const during = (call, test) => events.filter((event) => event.at >= call.from && (event.from ?? event.at) <= call.to && test(event));
for (const call of calls) {
  const mine = events.filter((event) => event.role === 'hook' && event.call === call.id);
  const boot = mine.find((event) => event.what === 'boot');
  const asked = mine.find((event) => event.what === 'request' && event.asked === 'POST /hook');
  const exit = mine.find((event) => event.what === 'exit');
  const gits = (who) => during(call, (event) => event.role === 'daemon' && event.who === who && event.what === 'child' && event.git);
  Object.assign(call, {
    ms: call.to - call.from,
    boot: boot?.at - call.from,
    find: (asked?.from ?? exit?.at) - boot?.at,
    connect: asked?.connect - asked?.from,
    answer: (asked?.end ?? asked?.at) - asked?.connect,
    leave: call.to - (asked?.at ?? exit?.at),
    gaveUp: !asked ? 'no daemon' : asked.error ?? '',
    git: gits(call.who), theirs: gits('bob'),
    stall: Math.max(0, ...during(call, (event) => event.role === 'daemon' && event.who === call.who && event.what === 'stall').map((event) => event.ms)),
  });
}
const at = (list, part) => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * part))];
const sum = (list) => list.reduce((total, one) => total + one, 0);
const table = (rows) => { const wide = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length))); for (const row of rows) console.log(row.map((cell, i) => (i ? String(cell).padStart(wide[i]) : String(cell).padEnd(wide[i]))).join('  ')); };
console.log(`\n${calls.length} hooks. Times in ms; where the time went is the median of each part.\n`);
table([
  ['way', 'build', 'hooks', 'median', '90%', 'worst', 'over 1.5 s', 'told', 'silent', 'told later', 'gave up', '| start', 'find daemon', 'connect', 'answer', 'end', '| git here', 'ms each', 'git of bob', 'longest stall'],
  ...[...new Set(calls.map((call) => call.way))].flatMap((way) => Object.keys(PLUGINS).map((build) => [way, build])).filter(([way, build]) => calls.some((call) => call.way === way && call.build === build)).map(([way, build]) => {
    const those = calls.filter((call) => call.way === way && call.build === build);
    const mid = (key) => ms(at(those.map((call) => call[key]).filter((value) => !Number.isNaN(value)), 0.5));
    const all = those.flatMap((call) => call.git);
    return [way, build, those.length, mid('ms'), ms(at(those.map((call) => call.ms), 0.9)), ms(Math.max(...those.map((call) => call.ms))), those.filter((call) => call.ms > 1500).length,
      those.filter((call) => call.said === 'told').length, those.filter((call) => call.expect && call.said === 'nothing').length, those.some((call) => call.later) ? those.filter((call) => call.later && call.later !== 'never').length : '-', those.filter((call) => call.gaveUp).length,
      `| ${mid('boot')}`, mid('find'), mid('connect'), mid('answer'), mid('leave'), `| ${Math.round(all.length / those.length)}`, ms(at(all.map((one) => one.ms), 0.5)), Math.round(sum(those.map((call) => call.theirs.length)) / those.length), ms(Math.max(...those.map((call) => call.stall)))];
  }),
]);
const odd = [...new Set(calls.filter((call) => call.said.startsWith('other')).map((call) => `${call.way}: ${call.said}`))];
if (odd.length) console.log(`\nAnswers that were not the expected one:\n${odd.slice(0, 12).join('\n')}`);

const show = calls.filter((call) => call.ms > 1500 || call.gaveUp || (call.expect && call.said === 'nothing')).sort((a, b) => b.ms - a.ms);
const most = Number(process.env.HOOKTIMES_SHOW) || 25;
console.log(`\nThe ${Math.min(show.length, most)} slowest of ${show.length} hooks that took over 1.5 s, gave up or said nothing. "+" is ms since the call; a line stands where the thing ended, and says how long it took.`);
for (const call of show.slice(0, most)) {
  console.log(`\n#${call.id} ${call.way} (${call.event} ${call.tool ?? ''}): ${ms(call.ms)} ms, build ${call.build}, said ${call.said}${call.later ? `, told later: ${call.later}` : ''}${call.gaveUp ? `, GAVE UP: ${call.gaveUp}` : ''}`);
  const lines = during(call, (event) => event.role !== 'hook' || event.call === call.id);
  for (const event of lines.slice(0, 140)) {
    const took = event.ms === undefined ? '' : ` took ${ms(event.ms)}`;
    const text = { child: `${event.name}${took}${event.sync > 30 ? ` (held the process ${ms(event.sync)})` : ''}${event.code ? ` exit ${event.code}` : ''}`, request: `asked ${event.asked}${took}, connected after ${ms(event.connect - event.from)}${event.error ? `, ERROR ${event.error}` : ''}`, served: `answered ${event.asked}${took}`, stall: `did nothing else for ${ms(event.ms)}${event.beats == null ? '' : `, its other thread ticked ${event.beats} times`}`, stack: `stood in: ${event.text}`, held: `HELD by ${event.name}${took}`, sent: `to the relay: ${event.kind}`, heard: `from the relay: ${event.kind}` }[event.what] ?? event.what;
    console.log(`  +${ms(event.at - call.from).padStart(5)}  ${`${event.role === 'hook' ? 'hook' : `${event.who}${event.role === 'daemon' ? `'s daemon` : ''}`} ${event.pid}`.padEnd(22)} ${text}`);
  }
  if (lines.length > 140) console.log(`  … ${lines.length - 140} more`);
}
const held = events.filter((event) => (event.what === 'stall' && event.ms > 1000) || event.what === 'stack' || (event.what === 'held' && event.ms > 300));
console.log(`\nEvery time a process did nothing else for over a second, and every file call over 300 ms (${held.length} lines):`);
for (const event of held.slice(0, 120)) console.log(`  ${new Date(event.at).toISOString().slice(11, 23)} ${event.who}'s ${event.role} ${event.pid}: ${event.what === 'stall' ? `did nothing else for ${ms(event.ms)}, its other thread ticked ${event.beats} times` : event.what === 'stack' ? `stood in: ${event.text}` : `HELD by ${event.name} took ${ms(event.ms)}`}`);
removeTree(logs);
