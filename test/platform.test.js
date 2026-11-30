'use strict';
require('./helpers/isolated-env').scrubInheritedEnv();

// Platform abstraction for the WSL/Linux/macOS port. These tests run on the
// TARGET platform (the CI sandbox is Linux), so the POSIX paths here are
// exercised for real — not simulated the way the Windows paths must be.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('child_process');

const P = require('../lib/platform');
const { isolatedEnv } = require('./helpers/isolated-env');

const posixOnly = process.platform === 'win32' ? test.skip : test;

function resolvePosixCommand(name) {
  const result = spawn('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], { env: isolatedEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  result.stdout.on('data', (chunk) => { stdout += chunk; });
  return new Promise((resolve, reject) => {
    result.once('error', reject);
    result.once('close', (code) => code === 0
      ? resolve(stdout.trim())
      : reject(new Error(`could not resolve ${name}`)));
  });
}

async function createStartRegistryFixture(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relaybridge-start-registry-'));
  const binDir = path.join(tempRoot, 'bin');
  fs.mkdirSync(path.join(tempRoot, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, 'lib'), { recursive: true });
  fs.mkdirSync(binDir);
  for (const file of ['start.sh', 'tools/migrate-github-registry.cjs',
    'tools/prepare-build-info.cjs',
    'lib/github-tracker.js', 'lib/platform.js']) {
    const target = path.join(tempRoot, file);
    fs.copyFileSync(path.join(__dirname, '..', file), target);
  }
  for (const command of ['cat', 'dirname', 'grep', 'rm', 'seq']) {
    fs.symlinkSync(await resolvePosixCommand(command), path.join(binDir, command));
  }
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));

  const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: isolatedEnv(),
    stdio: 'ignore',
  });
  const port = 62000 + Math.floor(Math.random() * 2000);
  fs.writeFileSync(path.join(tempRoot, `.bridge.${port}.pid`), `${sentinel.pid}\n`);
  t.after(() => {
    if (sentinel.exitCode === null && sentinel.signalCode === null) sentinel.kill('SIGKILL');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  return { tempRoot, binDir, sentinel, port };
}

async function runRejectedStart(t, registryFile, expected) {
  const fixture = await createStartRegistryFixture(t);
  const child = spawn('/bin/bash', [path.join(fixture.tempRoot, 'start.sh')], {
    env: isolatedEnv({
      PATH: fixture.binDir,
      PORT: String(fixture.port),
      RELAYBRIDGE_PORT: String(fixture.port),
      RELAYBRIDGE_GITHUB_REPOS: registryFile,
      RELAYBRIDGE_ALLOW_SLOW_WSL_FS: '0',
      WSL_DISTRO_NAME: 'RelayBridge-Test',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.notEqual(code, 0);
  assert.match(output, expected);
  assert.doesNotThrow(() => process.kill(fixture.sentinel.pid, 0),
    'registry preflight must fail before replacing the port-scoped process');
}

// ---- detection -------------------------------------------------------------

test('platform detection is coherent', () => {
  const d = P.detectPlatform();
  assert.equal(d.os, process.platform);
  assert.equal([d.isWindows, d.isMac, d.isLinux].filter(Boolean).length, 1,
    'exactly one OS flag is set');
  if (d.isWSL) assert.ok(d.isLinux, 'WSL is Linux to Node');
  assert.ok(d.label.length > 0);
});

test('WSL bootstrap installs the active Linux port, not the retired fuel-gauge branch', () => {
  const setup = fs.readFileSync(path.join(__dirname, '..', 'setup-wsl.sh'), 'utf8');
  assert.doesNotMatch(setup, /BRANCH=.*feat\/usage-fuel-gauge/);
  assert.match(setup, /BRANCH="\$\{RELAYBRIDGE_BRANCH:-main\}"/);
});

test('WSL bootstrap verifies that /dev/tty opens before allowing sudo to prompt', () => {
  const setup = fs.readFileSync(path.join(__dirname, '..', 'setup-wsl.sh'), 'utf8');
  assert.doesNotMatch(setup, /\[\[ -r \/dev\/tty \]\]/,
    'device permissions do not prove this process owns a controlling terminal');
  assert.match(setup, /\(: < \/dev\/tty\) 2>\/dev\/null/);
});

test('WSL native-runtime policy rejects /mnt state and Windows-side Node', () => {
  assert.equal(P.isSlowWslInteropPath('/mnt/c/Users/example/project'), true);
  assert.equal(P.isSlowWslInteropPath('/home/example/project'), false);
  const status = P.wslNativeRuntimeStatus({
    checkout: '/home/example/project',
    data: '/mnt/c/relay-data',
    token: '/home/example/project/.bridge-token',
    githubRegistry: '/mnt/c/relay-data/github-repos.json',
    node: '/mnt/c/Program Files/nodejs/node.exe',
  }, { platform: { isWSL: true }, allowSlow: false });
  assert.equal(status.applicable, true);
  assert.equal(status.enforced, true);
  assert.equal(status.ok, false);
  assert.deepEqual(status.issues, ['data', 'githubRegistry', 'node']);
  assert.equal(status.nativeFilesystem, false);
  assert.equal(status.nativeNode, false);
});

test('non-WSL hosts are unaffected by the WSL-native policy', () => {
  const status = P.wslNativeRuntimeStatus({ checkout: '/mnt/c/project' }, {
    platform: { isWSL: false }, allowSlow: false,
  });
  assert.equal(status.applicable, false);
  assert.equal(status.ok, true);
});

posixOnly('start.sh rejects a malformed GitHub registry before replacing a bridge', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaybridge-bad-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'github-repos.json');
  fs.writeFileSync(registry, '{ definitely not JSON');
  await runRejectedStart(t, registry, /not valid JSON/);
});

posixOnly('start.sh rejects an explicit /mnt GitHub registry before replacing a bridge', async (t) => {
  await runRejectedStart(t, '/mnt/c/relaybridge-test/github-repos.json',
    /refusing slow WSL \/mnt execution for: github-registry/);
});

posixOnly('start.sh rejects a symlink-hidden /mnt GitHub registry before replacing a bridge', async (t) => {
  if (!fs.existsSync('/mnt')) {
    t.skip('requires /mnt to exercise a symlink-hidden WSL path');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaybridge-linked-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const linked = path.join(dir, 'mounted');
  fs.symlinkSync('/mnt', linked, 'dir');
  await runRejectedStart(t, path.join(linked, 'relaybridge-test', 'github-repos.json'),
    /GitHub registry must use the WSL Linux filesystem, not \/mnt/);
});

// ---- shells ----------------------------------------------------------------

posixOnly('a POSIX system resolves a real default shell', () => {
  const s = P.defaultShell();
  assert.ok(s, 'bash or sh must exist on any POSIX system running Node');
  assert.ok(['bash', 'zsh', 'sh'].includes(s.kind), s.kind);
  assert.ok(require('fs').existsSync(s.exe), `${s.exe} must be a real path`);
});

posixOnly('a powershell request on POSIX falls back with an explanation, not an error', () => {
  // Every existing client of the Windows bridge sends shell:"powershell".
  // Breaking them all would make the port a regression.
  const s = P.resolveShell('powershell');
  assert.ok(s.exe, 'must still run the command');
  if (s.kind !== 'pwsh') {
    assert.match(s.fallbackNote, /not available/, 'the caller is told about the substitution');
    assert.match(s.fallbackNote, /ran with/);
  }
});

test('an unknown shell name falls back rather than throwing', () => {
  const s = P.resolveShell('quantumshell');
  assert.ok(s.exe);
  assert.match(s.fallbackNote, /quantumshell/);
});

posixOnly('the command travels as a single argv element — no interpolation layer', () => {
  const evil = `echo "a b" 'c d' $(echo nope) ; & | \n newline`;
  const built = P.buildExecSpawn(evil, { shell: 'bash' });
  assert.equal(built.args[built.args.length - 1], evil,
    'the exact string, byte for byte, as the last argv element');
  assert.equal(built.args.filter((a) => a.includes('nope')).length, 1,
    'appears exactly once — never re-quoted or expanded by us');
});

posixOnly('a real command with hostile quoting survives end to end', async () => {
  const built = P.buildExecSpawn(`printf '%s' "it's \\"fine\\""`, { shell: 'bash' });
  const out = await new Promise((resolve) => {
    // env-isolation: options are the P.buildExecSpawn output under test; the command is a local printf.
    const c = spawn(built.exe, built.args, built.options);
    let s = '';
    c.stdout.on('data', (d) => { s += d; });
    c.on('close', () => resolve(s));
  });
  assert.equal(out, `it's "fine"`, 'quoting hell is the thing this port escapes');
});

posixOnly('bash exec uses a login shell so CLIs in profile PATH are found', () => {
  // Model CLIs live in ~/.local/bin or nvm shims, which only enter PATH via
  // profile files. A non-login bash -c fails every provider call with ENOENT.
  const built = P.buildExecSpawn('claude --version', { shell: 'bash' });
  assert.ok(built.args.includes('-lc'), JSON.stringify(built.args));
});

posixOnly('exec spawns detached on POSIX so the tree can be group-killed', () => {
  assert.equal(P.buildExecSpawn('sleep 1').options.detached, true);
});

posixOnly('the PTY session entry matches the cli-config shape', () => {
  const e = P.platformShellEntry();
  assert.ok(Array.isArray(e.safe) && e.safe.length >= 1);
  assert.ok(require('fs').existsSync(e.safe[0]), 'session command must be a real executable');
  assert.match(e.label, /Shell \(/);
});

// ---- CPU accounting --------------------------------------------------------

test('ps TIME parsing covers Linux and macOS shapes', () => {
  assert.equal(P.parsePsTimeMs('0:03'), 3000);
  assert.equal(P.parsePsTimeMs('1:02:03'), 3723000);
  assert.equal(P.parsePsTimeMs('2-01:00:00'), 176400000, 'Linux dd-hh:mm:ss');
  assert.equal(P.parsePsTimeMs('0:01.50'), 1500, 'macOS centiseconds');
  assert.equal(P.parsePsTimeMs('garbage'), null);
});

posixOnly('CPU time of a busy tree is measured, not null', async () => {
  // The whole point of the port: this returned null everywhere but Windows,
  // leaving the supervisor blind to "thinking vs wedged".
  //
  // ps reports TIME at 1-second granularity, so a fixed early sample can
  // legitimately read 0 on a loaded box. Poll until the counter ticks over —
  // that is also how the supervisor consumes this signal: as a delta over
  // time, never a single absolute read.
  const child = spawn('bash', ['-c',
    'end=$((SECONDS+6)); while [ $SECONDS -lt $end ]; do :; done'], { env: isolatedEnv(), detached: true });
  let ms = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    ms = await P.sampleTreeCpuMs(child.pid);
    if (ms !== null && ms >= 1000) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  assert.ok(ms !== null, 'must measure on POSIX now');
  assert.ok(ms >= 1000, `a busy loop must show CPU burn within 5s, got ${ms}`);
});

posixOnly('CPU time of a vanished tree resolves null, never throws', async () => {
  assert.equal(await P.sampleTreeCpuMs(999999), null);
});

// ---- process trees ---------------------------------------------------------

posixOnly('killTree takes out grandchildren, not just the direct child', async () => {
  // The old POSIX path was proc.kill('SIGTERM') — the CLI died, its node
  // subprocess kept running and holding the port/file locks.
  const root = spawn('bash', ['-c', 'sleep 30 & sleep 30 & wait'], { env: isolatedEnv(), detached: true });
  await new Promise((r) => setTimeout(r, 300));
  const before = P.collectTreePids(root.pid);
  assert.ok(before.length >= 3, `expected root+2 sleeps, saw ${before.length}`);

  P.killTree(root);
  await new Promise((r) => setTimeout(r, 500));
  // kill(pid, 0) succeeds on zombies — dead but unreaped — so ask ps for the
  // state and only count processes actually running.
  const { spawnSync } = require('child_process');
  const ps = spawnSync('ps', ['-Ao', 'pid=,state='], { env: isolatedEnv(), encoding: 'utf8' });
  const running = new Set((ps.stdout || '').split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\S+)/))
    .filter((m) => m && !m[2].startsWith('Z'))
    .map((m) => Number(m[1])));
  const alive = before.filter((pid) => running.has(pid));
  assert.deepEqual(alive, [], `still alive after killTree: ${alive.join(', ')}`);
});

posixOnly('killTree on an already-dead pid is a no-op, not a crash', () => {
  P.killTree(999999);
  P.killTree(null);
  P.killTree({});
});

posixOnly('start.sh never trusts the shared legacy pidfile without a port inspector', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relaybridge-start-pid-'));
  const binDir = path.join(tempRoot, 'bin');
  const scriptPath = path.join(tempRoot, 'start.sh');
  const port = 62179;
  fs.mkdirSync(binDir);
  fs.copyFileSync(path.join(__dirname, '..', 'start.sh'), scriptPath);
  for (const command of ['cat', 'dirname', 'rm']) {
    fs.symlinkSync(await resolvePosixCommand(command), path.join(binDir, command));
  }

  const sentinel = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: isolatedEnv(),
    stdio: 'ignore',
  });
  const legacy = sentinel();
  const scoped = sentinel();
  t.after(() => {
    for (const child of [legacy, scoped]) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(tempRoot, '.bridge.pid'), `${legacy.pid}\n`);
  let stopped = spawn('/bin/bash', [scriptPath, '--stop'], {
    env: isolatedEnv({ PATH: binDir, PORT: String(port), RELAYBRIDGE_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  stopped.stdout.on('data', (chunk) => { output += chunk; });
  assert.equal(await new Promise((resolve) => stopped.once('close', resolve)), 0);
  assert.match(output, /nothing listening/);
  assert.doesNotThrow(() => process.kill(legacy.pid, 0),
    'an unverifiable legacy pid must never be signalled');

  fs.writeFileSync(path.join(tempRoot, `.bridge.${port}.pid`), `${scoped.pid}\n`);
  stopped = spawn('/bin/bash', [scriptPath, '--stop'], {
    env: isolatedEnv({ PATH: binDir, PORT: String(port), RELAYBRIDGE_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  output = '';
  stopped.stdout.on('data', (chunk) => { output += chunk; });
  assert.equal(await new Promise((resolve) => stopped.once('close', resolve)), 0);
  assert.match(output, new RegExp(`stopped pid ${scoped.pid}`));
  if (scoped.exitCode === null && scoped.signalCode === null) {
    await new Promise((resolve) => scoped.once('close', resolve));
  }
  assert.equal(fs.existsSync(path.join(tempRoot, `.bridge.${port}.pid`)), false);
  assert.equal(fs.readFileSync(path.join(tempRoot, '.bridge.pid'), 'utf8').trim(), String(legacy.pid),
    'stopping a scoped pid must preserve a different legacy hint');
});

posixOnly('node-pty spawn-helper regains its execute bit', (t) => {
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'relaybridge-pty-helper-'));
  t.after(() => fs.rmSync(pkg, { recursive: true, force: true }));
  const prebuilt = path.join(pkg, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
  const built = path.join(pkg, 'build', 'Release', 'spawn-helper');
  fs.mkdirSync(path.dirname(prebuilt), { recursive: true });
  fs.mkdirSync(path.dirname(built), { recursive: true });
  // npm unpacks the darwin prebuild like this; a source build is already fine.
  fs.writeFileSync(prebuilt, '#!/bin/sh\n', { mode: 0o644 });
  fs.writeFileSync(built, '#!/bin/sh\n', { mode: 0o755 });
  fs.chmodSync(prebuilt, 0o644);
  fs.chmodSync(built, 0o755);

  const first = P.ensurePtySpawnHelperExecutable(pkg);
  assert.deepEqual(first.checked.sort(), [built, prebuilt].sort());
  assert.deepEqual(first.fixed, [prebuilt]);
  assert.deepEqual(first.failed, []);
  assert.equal(fs.statSync(prebuilt).mode & 0o777, 0o755);

  const second = P.ensurePtySpawnHelperExecutable(pkg);
  assert.deepEqual(second.fixed, [], 'an executable helper is left alone');
  assert.deepEqual(P.ensurePtySpawnHelperExecutable(pkg, { platform: 'win32' }).checked, [],
    'Windows uses ConPTY and has no spawn-helper');
});

posixOnly('detach-session launcher leads a new session and keeps the parent', async (t) => {
  const tool = path.join(__dirname, '..', 'tools', 'detach-session.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaybridge-detach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = path.join(dir, 'report');
  const launcher = spawn(process.execPath, [tool, 'sh', '-c',
    'ps -o pid=,ppid=,pgid=,stat= -p $$ > "$1"; exit 7', 'probe', report], {
    env: isolatedEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const code = await new Promise((resolve) => launcher.once('close', resolve));
  assert.equal(code, 7, 'the launcher exits with the child status');
  const [pid, ppid, pgid, stat] = fs.readFileSync(report, 'utf8').trim().split(/\s+/);
  assert.equal(ppid, String(launcher.pid), 'the launcher is the direct parent');
  assert.equal(pgid, pid, 'the child leads its own process group');
  assert.match(stat, /s/, 'the child is a session leader');
});
