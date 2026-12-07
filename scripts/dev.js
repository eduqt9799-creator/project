/**
 * Starts the Express API (server) and the Vite frontend (client) together.
 *
 * No extra dependency is required: each child process is spawned and its output
 * is line-prefixed so both logs stay readable in one terminal. Ctrl+C stops the
 * whole tree, including npm's grandchildren on Windows.
 */
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const isWindows = process.platform === 'win32';
const COLOR = { server: '\x1b[36m', client: '\x1b[35m', reset: '\x1b[0m' };

const pipe = (stream, name, color) => {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    lines.forEach((line) => {
      if (line.trim()) process.stdout.write(`${color}[${name}]${COLOR.reset} ${line}\n`);
    });
  });
  stream.on('end', () => {
    if (buffer.trim()) process.stdout.write(`${color}[${name}]${COLOR.reset} ${buffer}\n`);
  });
};

const run = (name, args) => {
  // Windows needs cmd.exe to run npm.cmd; spawning it directly keeps the
  // arguments escaped and avoids Node's shell:true deprecation warning.
  const command = isWindows ? process.env.ComSpec || 'cmd.exe' : 'npm';
  const commandArgs = isWindows ? ['/d', '/s', '/c', `npm ${args.join(' ')}`] : args;
  const child = spawn(command, commandArgs, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    windowsHide: true,
  });
  pipe(child.stdout, name, COLOR[name]);
  pipe(child.stderr, name, COLOR[name]);
  child.on('error', (error) => {
    process.stderr.write(`${COLOR[name]}[${name}]${COLOR.reset} failed to start: ${error.message}\n`);
  });
  return child;
};

const children = [
  run('server', ['--prefix', 'backend', 'run', 'dev']),
  run('client', ['--prefix', 'frontend', 'run', 'dev']),
];

let shuttingDown = false;
const stop = (code = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  children.forEach((child) => {
    if (!child || child.killed) return;
    if (isWindows && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  });
  setTimeout(() => process.exit(code), 300);
};

children.forEach((child, index) => {
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    const name = index === 0 ? 'server' : 'client';
    process.stderr.write(`\n[${name}] stopped${signal ? ` (${signal})` : ` with code ${code}`}. Shutting down both.\n`);
    stop(code || 1);
  });
});

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

process.stdout.write(
  '\nStarting Hindusthan Department ERP\n' +
  '  server (API):  http://localhost:5000\n' +
  '  client (web):  http://localhost:5173\n' +
  'Press Ctrl+C to stop both.\n\n'
);
