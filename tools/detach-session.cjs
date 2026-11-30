#!/usr/bin/env node
'use strict';

// Portable `setsid --fork --wait`, used by start.sh where util-linux setsid is
// missing (every macOS install, and minimal Linux images such as Alpine
// without util-linux).
//
// It runs argv as the leader of a NEW session and process group — Node's
// detached spawn calls setsid(2) on every POSIX platform — and stays alive as
// that leader's direct parent until it exits, then exits with the same status.
// start.sh depends on both properties: the server must lead its own group so
// one signal stops the whole tree, and the retained parent is how start.sh
// proves the PID handed back to it is really the child it launched.

const { spawn } = require('node:child_process');
const os = require('node:os');

const [file, ...args] = process.argv.slice(2);
if (!file) {
  process.stderr.write('usage: detach-session.cjs <command> [args...]\n');
  process.exit(64);
}

// Node resets SIGHUP to its default action at startup, so the nohup in front
// of this launcher does not protect it. Closing the terminal must not take the
// retained parent away; the detached server has no terminal and is unaffected.
process.on('SIGHUP', () => {});

const child = spawn(file, args, { detached: true, stdio: 'inherit' });
child.on('error', (err) => {
  process.stderr.write(`[RelayBridge] detach-session: ${err.message}\n`);
  process.exit(127);
});
child.on('exit', (code, signal) => {
  if (code !== null) process.exit(code);
  process.exit(128 + (os.constants.signals[signal] || 0));
});
