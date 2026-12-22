import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import http from 'http';
import { spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import * as esbuild from 'esbuild';
import {
  IS_WINDOWS,
  SANDBOX_NODE_MODULES,
  acquireSandboxSlot,
  buildLimitedCommand,
  chownRecursive,
  normalizeWorkspacePath,
  prepareIsolatedRunDir,
  terminateProcessTree,
} from './executeCode.js';

export const MAX_SERVER_LIFETIME_MS = 10 * 60 * 1000;
const STARTUP_WAIT_MS = 4500;
const MAX_LOG_CHARS = 32 * 1024;
const MAX_SYNC_TXT_FILES = 20;
const MAX_SYNC_TXT_BYTES = 100 * 1024;
const MAX_ACTIVE_SERVERS = Math.max(1, Number(process.env.MAX_ACTIVE_SERVERS) || 12);
const SERVER_MAX_OLD_SPACE_MB = 192;

const activeServers = new Map();
const roomToServerId = new Map();

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function waitForPortOpen(port, timeoutMs = STARTUP_WAIT_MS, childProc) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    let done = false;

    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };

    const attempt = () => {
      if (done) return;
      if (childProc && childProc.exitCode !== null) return finish(false);
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        finish(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() >= deadline) finish(false);
        else setTimeout(attempt, 120);
      });
    };

    attempt();
  });
}

async function prepareWorkspaceFiles({ realRunDir, files, entryFile, code }) {
  const safeEntry = normalizeWorkspacePath(entryFile) || 'server.js';
  const rawEntries = new Map();
  const initialTxtSnapshots = new Map();

  if (files && typeof files === 'object' && !Array.isArray(files)) {
    for (const [rawPath, content] of Object.entries(files)) {
      if (typeof content !== 'string') continue;
      const rel = normalizeWorkspacePath(rawPath);
      if (rel) rawEntries.set(rel, content);
    }
  }
  rawEntries.set(safeEntry, code);

  for (const [relPath, fileContent] of rawEntries.entries()) {
    const absPath = path.resolve(realRunDir, relPath);
    if (absPath !== realRunDir && !absPath.startsWith(realRunDir + path.sep)) continue;
    await fs.mkdir(path.dirname(absPath), { recursive: true });

    const ext = path.extname(relPath).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.ts') {
      const transformed = await esbuild.transform(fileContent, {
        loader: ext === '.ts' ? 'ts' : 'js',
        format: 'cjs',
        target: 'node22',
        sourcefile: relPath,
      });
      await fs.writeFile(absPath, transformed.code, 'utf8');
    } else {
      await fs.writeFile(absPath, fileContent, 'utf8');
      if (ext === '.txt') {
        initialTxtSnapshots.set(relPath, fileContent);
      }
    }
  }

  return { safeEntry, initialTxtSnapshots };
}

async function scanTxtFilesRecursive(rootDir, currentDir, relPrefix, depth, out) {
  if (depth > 6 || out.length >= MAX_SYNC_TXT_FILES) return;
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const dirent of entries) {
    if (out.length >= MAX_SYNC_TXT_FILES) break;
    const name = dirent.name;
    if (!name || name.startsWith('.') || name === 'node_modules' || name.startsWith('_collabcode_')) continue;
    if (dirent.isSymbolicLink()) continue;

    const absPath = path.join(currentDir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;

    if (dirent.isDirectory()) {
      await scanTxtFilesRecursive(rootDir, absPath, relPath, depth + 1, out);
      continue;
    }

    if (!dirent.isFile() || path.extname(name).toLowerCase() !== '.txt') continue;
    const safeRel = normalizeWorkspacePath(relPath);
    if (!safeRel) continue;

    try {
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.size > MAX_SYNC_TXT_BYTES) continue;
      const content = await fs.readFile(absPath, 'utf8');
      out.push({ filename: safeRel, content });
    } catch {
      // ignore transient read error while server is writing
    }
  }
}

async function collectChangedTxtFiles(entry) {
  if (!entry) return [];
  if (!entry.running) {
    const pending = entry.pendingFinalTxtFiles || [];
    entry.pendingFinalTxtFiles = [];
    return pending;
  }

  const found = [];
  await scanTxtFilesRecursive(entry.runDir, entry.runDir, '', 0, found);
  const changed = [];
  for (const file of found) {
    const prev = entry.syncedTxtSnapshots.get(file.filename);
    if (prev !== file.content) {
      entry.syncedTxtSnapshots.set(file.filename, file.content);
      changed.push(file);
    }
  }
  return changed;
}

function appendLog(entry, text) {
  if (!text) return;
  entry.logs += text;
  if (entry.logs.length > MAX_LOG_CHARS) {
    entry.logs = '[Older logs truncated]\n' + entry.logs.slice(entry.logs.length - MAX_LOG_CHARS);
  }
}

async function cleanupServerEntry(serverId, reason = 'stopped') {
  const entry = activeServers.get(serverId);
  if (!entry) return null;

  if (entry.ttlTimer) {
    clearTimeout(entry.ttlTimer);
    entry.ttlTimer = null;
  }

  if (entry.child && entry.child.exitCode === null) {
    terminateProcessTree(entry.child, entry.child.pid);
  }

  if (entry.running) {
    const finalChanges = await collectChangedTxtFiles(entry);
    if (finalChanges.length > 0) {
      entry.pendingFinalTxtFiles = [...(entry.pendingFinalTxtFiles || []), ...finalChanges];
    }
  }

  entry.running = false;
  entry.stopReason = entry.stopReason || reason;

  if (entry.roomId && roomToServerId.get(entry.roomId) === serverId) {
    roomToServerId.delete(entry.roomId);
  }

  await fs.rm(entry.runDir, { recursive: true, force: true }).catch(() => {});
  entry.slot?.release();
  entry.slot = null;

  return entry;
}

function formatStatus(entry) {
  const now = Date.now();
  const remainingMs = entry.running ? Math.max(0, entry.expiresAt - now) : 0;
  return {
    serverId: entry.serverId,
    roomId: entry.roomId || null,
    entryFile: entry.entryFile,
    running: entry.running,
    startedAt: entry.startedAt,
    expiresAt: entry.expiresAt,
    remainingMs,
    maxLifetimeMs: MAX_SERVER_LIFETIME_MS,
    logs: entry.logs,
    exitCode: entry.exitCode,
    stopReason: entry.stopReason || null,
  };
}

export async function startNodeServer({ roomId, entryFile = 'server.js', code, files }) {
  if (!code || typeof code !== 'string') {
    const err = new Error('Server entry code is required.');
    err.status = 400;
    throw err;
  }

  if (roomId && roomToServerId.has(roomId)) {
    const prevId = roomToServerId.get(roomId);
    await stopNodeServer(prevId, 'replaced');
  }

  const runningCount = Array.from(activeServers.values()).filter((s) => s.running).length;
  if (runningCount >= MAX_ACTIVE_SERVERS) {
    const err = new Error('Sandbox server capacity reached. Stop an existing server and try again.');
    err.status = 503;
    throw err;
  }

  const slot = acquireSandboxSlot();
  if (!slot) {
    const err = new Error('Sandbox is currently at capacity. Please retry shortly.');
    err.status = 503;
    throw err;
  }

  const serverId = uuidv4();
  let runDir = null;

  try {
    runDir = await prepareIsolatedRunDir('collabcode_servers', serverId, slot);
    const realRunDir = await fs.realpath(runDir);

    let safeEntry;
    let initialTxtSnapshots;
    try {
      ({ safeEntry, initialTxtSnapshots } = await prepareWorkspaceFiles({ realRunDir, files, entryFile, code }));
    } catch (compileErr) {
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
      slot.release();
      const msg = Array.isArray(compileErr?.errors) && compileErr.errors.length > 0
        ? compileErr.errors.map((e) => {
          const loc = e.location ? `${e.location.file}:${e.location.line}:${e.location.column}: ` : '';
          return `${loc}${e.text}`;
        }).join('\n')
        : (compileErr?.message || 'Compilation failed');
      return { compileError: msg, exitCode: 1, running: false };
    }

    const allocatedPort = await allocateLoopbackPort();
    const bootstrapPath = path.join(realRunDir, '_collabcode_server_bootstrap.cjs');
    const entryTargetPath = path.resolve(realRunDir, safeEntry);

    const bootstrapCode = [
      `const net = require('net');`,
      `const Module = require('module');`,
      `process.env.NODE_PATH = ${JSON.stringify(SANDBOX_NODE_MODULES)};`,
      `process.env.PORT = ${JSON.stringify(String(allocatedPort))};`,
      `Module._initPaths();`,
      `const ALLOCATED_PORT = ${allocatedPort};`,
      `const origListen = net.Server.prototype.listen;`,
      `net.Server.prototype.listen = function (...args) {`,
      `  if (args.length > 0 && typeof args[0] === 'object' && args[0] !== null) {`,
      `    args[0] = { ...args[0], port: ALLOCATED_PORT, host: '127.0.0.1' };`,
      `  } else {`,
      `    const cb = args.find((a) => typeof a === 'function');`,
      `    args = cb ? [ALLOCATED_PORT, '127.0.0.1', cb] : [ALLOCATED_PORT, '127.0.0.1'];`,
      `  }`,
      `  return origListen.apply(this, args);`,
      `};`,
      `require(${JSON.stringify(entryTargetPath)});`,
    ].join('\n');

    await fs.writeFile(bootstrapPath, bootstrapCode, 'utf8');
    await chownRecursive(realRunDir, slot.uid, slot.gid);

    const limited = buildLimitedCommand('node', [bootstrapPath]);
    const child = spawn(limited.command, limited.args, {
      cwd: realRunDir,
      detached: !IS_WINDOWS,
      env: {
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        NODE_ENV: 'development',
        NODE_OPTIONS: `--max-old-space-size=${SERVER_MAX_OLD_SPACE_MB}`,
        PORT: String(allocatedPort),
        TMPDIR: realRunDir,
        HOME: realRunDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(slot.uid !== null && slot.gid !== null ? { uid: slot.uid, gid: slot.gid } : {}),
    });

    const startedAt = Date.now();
    const expiresAt = startedAt + MAX_SERVER_LIFETIME_MS;
    const entry = {
      serverId,
      roomId: roomId || null,
      entryFile: safeEntry,
      port: allocatedPort,
      runDir: realRunDir,
      slot,
      child,
      startedAt,
      expiresAt,
      running: true,
      logs: '',
      exitCode: null,
      stopReason: null,
      ttlTimer: null,
      syncedTxtSnapshots: initialTxtSnapshots,
      pendingFinalTxtFiles: [],
    };

    activeServers.set(serverId, entry);
    if (roomId) {
      roomToServerId.set(roomId, serverId);
    }

    child.stdout?.on('data', (chunk) => appendLog(entry, chunk.toString()));
    child.stderr?.on('data', (chunk) => appendLog(entry, chunk.toString()));
    child.on('close', async (codeVal) => {
      entry.exitCode = codeVal;
      if (entry.running) {
        await cleanupServerEntry(serverId, codeVal === 0 ? 'exited' : 'crashed');
      }
    });

    entry.ttlTimer = setTimeout(async () => {
      appendLog(entry, '\n[CollabCode Sandbox] Server reached 10-minute maximum runtime and was stopped.\n');
      await cleanupServerEntry(serverId, 'expired');
    }, MAX_SERVER_LIFETIME_MS);
    entry.ttlTimer.unref?.();

    const bound = await waitForPortOpen(allocatedPort, STARTUP_WAIT_MS, child);
    if (!bound || !entry.running || child.exitCode !== null) {
      const crashLogs = entry.logs || 'Server exited before listening on a port. Ensure app.listen(...) or server.listen(...) is called.';
      await cleanupServerEntry(serverId, 'startup_failed');
      activeServers.delete(serverId);
      return { running: false, exitCode: entry.exitCode ?? 1, stderr: crashLogs };
    }

    const initialFiles = await collectChangedTxtFiles(entry);
    return { ...formatStatus(entry), changedTxtFiles: initialFiles };
  } catch (err) {
    if (runDir && !activeServers.has(serverId)) {
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
      slot.release();
    }
    throw err;
  }
}

export async function stopNodeServer(serverId, reason = 'stopped') {
  const entry = await cleanupServerEntry(serverId, reason);
  if (!entry) {
    return { found: false, running: false, changedTxtFiles: [] };
  }
  const changedTxtFiles = entry.pendingFinalTxtFiles || [];
  entry.pendingFinalTxtFiles = [];
  const status = formatStatus(entry);
  activeServers.delete(serverId);
  return { found: true, ...status, changedTxtFiles };
}

export async function getServerStatus(serverId) {
  const entry = activeServers.get(serverId);
  if (!entry) return null;
  const changedTxtFiles = await collectChangedTxtFiles(entry);
  const status = formatStatus(entry);
  if (!entry.running) {
    activeServers.delete(serverId);
  }
  return { ...status, changedTxtFiles };
}

export async function getChangedTxtFiles(serverId) {
  const entry = activeServers.get(serverId);
  if (!entry) return null;
  return collectChangedTxtFiles(entry);
}

export async function stopAllServers() {
  const ids = Array.from(activeServers.keys());
  await Promise.allSettled(ids.map((id) => stopNodeServer(id, 'shutdown')));
}

export function proxyToServer({ serverId, targetPath = '/', req, res }) {
  const entry = activeServers.get(serverId);
  if (!entry || !entry.running) {
    return res.status(404).json({
      error: 'Running server session not found or has expired (10-minute limit).',
    });
  }

  const normalizedPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  const queryStart = req.originalUrl.indexOf('?');
  const search = queryStart !== -1 ? req.originalUrl.slice(queryStart) : '';

  const forwardHeaders = { ...req.headers };
  delete forwardHeaders.host;
  delete forwardHeaders.connection;
  delete forwardHeaders['content-length'];
  delete forwardHeaders['x-sandbox-secret'];
  delete forwardHeaders.authorization;

  let payloadBuffer = null;
  if (!['GET', 'HEAD'].includes(req.method) && req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) {
      payloadBuffer = req.body;
    } else if (typeof req.body === 'string') {
      payloadBuffer = Buffer.from(req.body, 'utf8');
    } else {
      payloadBuffer = Buffer.from(JSON.stringify(req.body), 'utf8');
      if (!forwardHeaders['content-type']) {
        forwardHeaders['content-type'] = 'application/json';
      }
    }
    forwardHeaders['content-length'] = String(payloadBuffer.length);
  }

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: entry.port,
      path: `${normalizedPath}${search}`,
      method: req.method,
      headers: forwardHeaders,
      timeout: 15000,
    },
    (proxyRes) => {
      res.status(proxyRes.statusCode || 200);
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'connection') continue;
        if (v !== undefined) res.setHeader(k, v);
      }
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({ error: 'Upstream user Express server timed out.' });
    }
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({ error: `Failed to reach running server: ${err.message}` });
    }
  });

  if (payloadBuffer) {
    proxyReq.write(payloadBuffer);
  }
  proxyReq.end();
}
