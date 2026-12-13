'use strict';
// Private data storage. Lives OUTSIDE the web root (~/stock-bot-data by default)
// so nothing here can ever be served by Apache.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DATA_DIR = process.env.SSS_DATA_DIR || path.join(os.homedir(), 'stock-bot-data');
const RUNS_DIR = path.join(DATA_DIR, 'runs');

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(RUNS_DIR, { recursive: true, mode: 0o700 });
}

function readJSON(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'));
  } catch {
    return typeof fallback === 'function' ? fallback() : fallback;
  }
}

function writeJSON(name, obj) {
  const p = path.join(DATA_DIR, name);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function update(name, fallback, fn) {
  const cur = readJSON(name, fallback);
  const next = fn(cur) || cur;
  writeJSON(name, next);
  return next;
}

// Simple cross-process lock (Passenger can run more than one process).
function acquireLock(name, staleMs = 25 * 60 * 1000) {
  ensureDirs();
  const p = path.join(DATA_DIR, `${name}.lock`);
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(p); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(p).mtimeMs;
        if (age > staleMs) { fs.unlinkSync(p); continue; }
      } catch {}
      return null;
    }
  }
  return null;
}

function isLocked(name) {
  return fs.existsSync(path.join(DATA_DIR, `${name}.lock`));
}

// One-time seed file (setup code + tick token) written next to the app on deploy.
// It is moved into the private data folder on first boot and deleted from the web root.
function importSeed(appDir) {
  ensureDirs();
  const seedPath = path.join(appDir, 'seed.json');
  let secrets = readJSON('secrets.json', {});
  if (fs.existsSync(seedPath)) {
    try {
      const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
      secrets = { ...secrets, ...seed };
      writeJSON('secrets.json', secrets);
    } catch {}
    try { fs.unlinkSync(seedPath); } catch {}
  }
  if (!secrets.sessionSecret) secrets.sessionSecret = crypto.randomBytes(32).toString('hex');
  if (!secrets.tickToken) secrets.tickToken = crypto.randomBytes(24).toString('hex');
  writeJSON('secrets.json', secrets);
  return secrets;
}

function saveRun(run) {
  ensureDirs();
  const file = path.join(RUNS_DIR, `${run.id}.json`);
  fs.writeFileSync(file, JSON.stringify(run, null, 2), { mode: 0o600 });
}

function loadRun(id) {
  if (!/^[\w-]+$/.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(RUNS_DIR, `${id}.json`), 'utf8')); } catch { return null; }
}

module.exports = { DATA_DIR, ensureDirs, readJSON, writeJSON, update, acquireLock, isLocked, importSeed, saveRun, loadRun };
