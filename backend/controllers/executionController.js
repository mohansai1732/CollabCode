import crypto from 'crypto';
import axios from 'axios';
import { db } from '../config/firebaseAdmin.js';
import { isRoomMember, getIO, getYSocketIO } from '../sockets/socketManager.js';
import { normalizeSafeFilename } from './fileController.js';
import {
  MAX_CODE_LENGTH,
  MAX_FILE_CONTENT_BYTES,
  MAX_ROOM_FILES,
  validId,
  validProxyToken,
  validUuid,
} from '../utils/validation.js';

// Active persistent sandbox servers keyed by roomId and live iframe proxyToken
const roomServerSessions = new Map();
const tokenToSession = new Map();
const roomFileSyncQueue = new Map();

const BLOCKED_PROXY_RESPONSE_HEADERS = new Set([
  'transfer-encoding',
  'connection',
  'content-length',
  'x-frame-options',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'set-cookie',
  'set-cookie2',
  'clear-site-data',
  'content-security-policy',
  'content-security-policy-report-only',
  'strict-transport-security',
]);

function getSandboxConfig(res) {
  const sandboxBaseUrl = (process.env.SANDBOX_SERVICE_URL || '').trim().replace(/\/+$/, '');
  if (!sandboxBaseUrl) {
    console.error('[EXECUTE] SANDBOX_SERVICE_URL is not configured in environment variables');
    res?.status(500).json({
      success: false,
      error: 'SANDBOX_SERVICE_URL is not configured in the environment variables.',
    });
    return null;
  }
  const headers = {
    'Content-Type': 'application/json',
    // SANDBOX_API_SECRET remains optional per deployment configuration.
    ...(process.env.SANDBOX_API_SECRET ? { 'x-sandbox-secret': process.env.SANDBOX_API_SECRET } : {}),
  };
  return { sandboxBaseUrl, headers };
}

async function verifyRoomMembership(roomId, userId, res) {
  if (!validId(roomId)) {
    res.status(400).json({ success: false, error: 'A valid roomId is required.' });
    return false;
  }
  const roomDoc = await db.collection('rooms').doc(roomId).get();
  if (!roomDoc.exists) {
    res.status(404).json({ success: false, error: 'Room not found.' });
    return false;
  }
  if (!isRoomMember(roomDoc.data(), userId)) {
    res.status(403).json({ success: false, error: 'You are not a member of this room.' });
    return false;
  }
  return true;
}

function handleSandboxAxiosError(err, res, startTime) {
  const elapsed = Date.now() - startTime;
  const isProd = process.env.NODE_ENV === 'production';
  console.error(`[EXECUTE] Sandbox request failed after ${elapsed}ms: ${err.message}`);

  if (err.code === 'ECONNABORTED') {
    return res.status(504).json({
      success: false,
      error: 'Code execution timed out waiting for sandbox response.',
      ...(isProd ? {} : { details: err.message }),
    });
  }

  if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
    return res.status(503).json({
      success: false,
      error: 'Code execution service is currently unreachable.',
      ...(isProd ? {} : { details: err.message }),
    });
  }

  if (err.response) {
    const status = err.response.status;
    if ([502, 503, 504].includes(status)) {
      return res.status(503).json({
        success: false,
        error: 'Execution sandbox is warming up or temporarily unavailable. Please retry shortly.',
        status,
      });
    }
    if (typeof err.response.data === 'object' && err.response.data !== null) {
      return res.status(status).json(err.response.data);
    }
    return res.status(status).json({
      success: false,
      error: 'Execution service returned an unexpected response format.',
      status,
    });
  }

  return res.status(500).json({
    success: false,
    error: 'Failed to communicate with execution sandbox.',
    ...(isProd ? {} : { details: err.message }),
  });
}

function serializeServerSession(session, extra = {}) {
  const remainingMs = extra.running === false ? 0 : Math.max(0, session.expiresAt - Date.now());
  return {
    serverId: session.serverId,
    roomId: session.roomId,
    proxyToken: session.proxyToken,
    livePath: `/api/execute/live/${session.proxyToken}`,
    entryFile: session.entryFile,
    startedBy: session.startedBy,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    remainingMs,
    running: true,
    ...extra,
  };
}

function emitRoomServerStatus(roomId, payload) {
  const io = getIO();
  if (io && roomId) {
    io.to(`app:${roomId}`).emit('server:status', payload);
  }
}

function clearRoomServerSession(roomId, stopReason = 'stopped') {
  const existing = roomServerSessions.get(roomId);
  if (!existing) return null;
  if (existing.ttlTimer) clearTimeout(existing.ttlTimer);
  roomServerSessions.delete(roomId);
  tokenToSession.delete(existing.proxyToken);
  return { ...serializeServerSession(existing, { running: false, stopReason }) };
}

export async function stopRoomServerForCleanup(roomId) {
  const session = roomServerSessions.get(roomId);
  if (!session) return;
  const cfg = getSandboxConfig(null);
  if (cfg && validUuid(session.serverId)) {
    try {
      await axios.post(
        `${cfg.sandboxBaseUrl}/server/stop/${encodeURIComponent(session.serverId)}`,
        {},
        { timeout: 5000, headers: cfg.headers }
      );
    } catch {
      // ignore stale cleanup errors
    }
  }
  clearRoomServerSession(roomId, 'deleted');
}

function enqueueRoomSync(roomId, taskFn) {
  const prev = roomFileSyncQueue.get(roomId) || Promise.resolve();
  const next = prev.then(taskFn, taskFn).finally(() => {
    if (roomFileSyncQueue.get(roomId) === next) {
      roomFileSyncQueue.delete(roomId);
    }
  });
  roomFileSyncQueue.set(roomId, next);
  return next;
}

async function syncChangedTxtFilesToRoom(roomId, changedTxtFiles) {
  if (!validId(roomId) || !Array.isArray(changedTxtFiles) || changedTxtFiles.length === 0) {
    return [];
  }

  return enqueueRoomSync(roomId, async () => {
    const snapshot = await db.collection('files').where('roomId', '==', roomId).get();
    const byFilename = new Map();
    snapshot.docs.forEach((docSnap) => {
      const data = docSnap.data();
      if (data?.filename) {
        byFilename.set(data.filename, { id: docSnap.id, ref: docSnap.ref, data });
      }
    });

    let totalFiles = snapshot.size;
    const synced = [];

    for (const item of changedTxtFiles) {
      if (!item || typeof item.filename !== 'string' || typeof item.content !== 'string') continue;
      if (Buffer.byteLength(item.content, 'utf8') > MAX_FILE_CONTENT_BYTES) continue;
      const { filename: cleanFilename, ext, error: nameError } = normalizeSafeFilename(item.filename);
      if (nameError || ext !== 'txt') continue;

      const existing = byFilename.get(cleanFilename);
      const nowIso = new Date().toISOString();
      const serverSyncedAt = Date.now();

      if (existing) {
        if ((existing.data?.content ?? '') === item.content) continue;
        await existing.ref.update({
          content: item.content,
          updatedAt: nowIso,
          serverSyncedAt,
        });
        const updatedRecord = {
          id: existing.id,
          ...existing.data,
          content: item.content,
          updatedAt: nowIso,
          serverSyncedAt,
        };
        existing.data = updatedRecord;
        synced.push(updatedRecord);
      } else {
        if (totalFiles >= MAX_ROOM_FILES) continue;
        const ref = db.collection('files').doc();
        const newFile = {
          roomId,
          filename: cleanFilename,
          language: 'text',
          content: item.content,
          createdAt: nowIso,
          updatedAt: nowIso,
          serverSyncedAt,
        };
        await ref.set(newFile);
        const createdRecord = { id: ref.id, ...newFile };
        byFilename.set(cleanFilename, { id: ref.id, ref, data: createdRecord });
        totalFiles += 1;
        synced.push(createdRecord);
      }
    }

    if (synced.length > 0) {
      const yio = getYSocketIO();
      const yDoc = yio?.documents?.get(roomId);
      if (yDoc) {
        yDoc.transact(() => {
          const langs = yDoc.getMap('langs');
          for (const f of synced) {
            langs.set(f.id, f.language || 'text');
            if (f.serverSyncedAt) {
              langs.set(`__srv_sync_${f.id}`, f.serverSyncedAt);
            }
            const ytext = yDoc.getText(f.id);
            const nextContent = typeof f.content === 'string' ? f.content : '';
            if (ytext.toString() !== nextContent) {
              if (ytext.length > 0) ytext.delete(0, ytext.length);
              if (nextContent) ytext.insert(0, nextContent);
            }
          }
        });
      }

      const io = getIO();
      if (io) {
        io.to(`app:${roomId}`).emit('room:files-synced', { roomId, files: synced });
      }
    }

    return synced;
  });
}

async function fetchAndSyncServerTxtFiles({ sandboxBaseUrl, headers: sandboxHeaders, serverId, roomId }) {
  if (!validId(roomId) || !validUuid(serverId) || !sandboxBaseUrl) return [];
  try {
    const res = await axios.get(`${sandboxBaseUrl}/server/files/${encodeURIComponent(serverId)}`, {
      timeout: 5000,
      headers: sandboxHeaders,
    });
    const files = res.data?.files;
    if (Array.isArray(files) && files.length > 0) {
      return await syncChangedTxtFilesToRoom(roomId, files);
    }
  } catch {
    // Non-fatal: periodic status poll / stop will still sync remaining changes
  }
  return [];
}

async function forwardProxyHttp({ sandboxBaseUrl, sandboxHeaders, serverId, roomId, targetPath, req, res }) {
  if (!validUuid(serverId)) {
    return res.status(400).json({ error: 'Invalid server session identifier.' });
  }

  const queryStart = req.originalUrl.indexOf('?');
  const search = queryStart !== -1 ? req.originalUrl.slice(queryStart) : '';
  const cleanTarget = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  const downstreamUrl = `${sandboxBaseUrl}/server/proxy/${encodeURIComponent(serverId)}${cleanTarget}${search}`;

  const headers = {};
  if (process.env.SANDBOX_API_SECRET) {
    headers['x-sandbox-secret'] = process.env.SANDBOX_API_SECRET;
  }
  if (req.headers['content-type']) {
    headers['content-type'] = req.headers['content-type'];
  }
  if (req.headers.accept) {
    headers.accept = req.headers.accept;
  }

  let data;
  const hasContent =
    Number(req.headers['content-length'] || 0) > 0 ||
    (typeof req.body === 'string' && req.body.length > 0) ||
    (Buffer.isBuffer(req.body) && req.body.length > 0) ||
    (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0);
  if (!['GET', 'HEAD'].includes(req.method) && hasContent) {
    data = req.body;
  }

  const response = await axios.request({
    url: downstreamUrl,
    method: req.method,
    headers,
    data,
    responseType: 'arraybuffer',
    validateStatus: () => true,
    timeout: 20000,
    maxRedirects: 0,
  });

  if (roomId && !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || '').toUpperCase())) {
    await fetchAndSyncServerTxtFiles({
      sandboxBaseUrl,
      headers: sandboxHeaders || headers,
      serverId,
      roomId,
    });
  }

  res.status(response.status);
  for (const [k, v] of Object.entries(response.headers || {})) {
    const lower = k.toLowerCase();
    if (BLOCKED_PROXY_RESPONSE_HEADERS.has(lower)) continue;
    // Allow only relative path redirects within the app, never arbitrary external URLs
    if (lower === 'location' && typeof v === 'string' && (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\'))) {
      continue;
    }
    if (v !== undefined) res.setHeader(k, v);
  }

  // Sandbox untrusted server responses even when opened directly in a top-level tab
  res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  return res.send(Buffer.from(response.data));
}

export async function executeCode(req, res, next) {
  const startTime = Date.now();

  try {
    const { roomId, language, code, entryFile, files, stdin = '', broadcast = false } = req.body || {};

    if (!language || typeof language !== 'string') {
      return res.status(400).json({ success: false, error: 'Language is required.' });
    }

    const cleanLang = language.toLowerCase().trim();
    if (['text', 'plaintext', 'txt', 'css', 'json'].includes(cleanLang)) {
      return res.status(400).json({ success: false, error: `${cleanLang.toUpperCase()} files cannot be executed directly.` });
    }

    if (code === undefined || typeof code !== 'string') {
      return res.status(400).json({ success: false, error: 'Code is required.' });
    }
    if (code.length > MAX_CODE_LENGTH) {
      return res.status(400).json({ success: false, error: `Code exceeds maximum allowed length of ${MAX_CODE_LENGTH} characters.` });
    }

    if (!(await verifyRoomMembership(roomId, req.userId, res))) return;

    const cfg = getSandboxConfig(res);
    if (!cfg) return;

    let sandboxResponse;
    try {
      sandboxResponse = await axios.post(
        `${cfg.sandboxBaseUrl}/execute`,
        {
          language,
          code,
          entryFile,
          files,
          stdin: typeof stdin === 'string' ? stdin : '',
          timeoutMs: 5000,
        },
        {
          timeout: 40000,
          headers: cfg.headers,
        }
      );
    } catch (err) {
      return handleSandboxAxiosError(err, res, startTime);
    }

    const result = sandboxResponse.data;
    if (broadcast === true) {
      const io = getIO();
      if (io) {
        io.to(`app:${roomId}`).emit('code:output', {
          userId: req.userId,
          language,
          ...result,
          ts: Date.now(),
        });
      }
    }

    return res.status(200).json(result);
  } catch (err) {
    console.error('[EXECUTE] Execution failed with unexpected error:', err);
    next(err);
  }
}

export async function startServer(req, res, next) {
  const startTime = Date.now();
  try {
    const { roomId, entryFile = 'server.js', code, files } = req.body || {};
    if (!validId(roomId)) {
      return res.status(400).json({ success: false, error: 'Valid roomId is required to start a server.' });
    }
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, error: 'Server entry code is required.' });
    }
    if (code.length > MAX_CODE_LENGTH) {
      return res.status(400).json({ success: false, error: `Code exceeds maximum allowed length of ${MAX_CODE_LENGTH} characters.` });
    }
    if (!(await verifyRoomMembership(roomId, req.userId, res))) return;

    const cfg = getSandboxConfig(res);
    if (!cfg) return;

    const prevSession = roomServerSessions.get(roomId);
    if (prevSession && validUuid(prevSession.serverId)) {
      try {
        await axios.post(
          `${cfg.sandboxBaseUrl}/server/stop/${encodeURIComponent(prevSession.serverId)}`,
          {},
          { timeout: 5000, headers: cfg.headers }
        );
      } catch {
        // ignore stale stop errors
      }
      clearRoomServerSession(roomId, 'replaced');
    }

    let sandboxResponse;
    try {
      sandboxResponse = await axios.post(
        `${cfg.sandboxBaseUrl}/server/start`,
        { roomId, entryFile, code, files },
        { timeout: 40000, headers: cfg.headers }
      );
    } catch (err) {
      return handleSandboxAxiosError(err, res, startTime);
    }

    const data = sandboxResponse.data;
    if (!data?.running || !validUuid(data?.serverId)) {
      return res.status(200).json(data);
    }

    const { changedTxtFiles, ...serverData } = data;
    if (Array.isArray(changedTxtFiles) && changedTxtFiles.length > 0) {
      await syncChangedTxtFilesToRoom(roomId, changedTxtFiles);
    }

    const proxyToken = crypto.randomBytes(24).toString('hex');
    const session = {
      serverId: serverData.serverId,
      roomId,
      proxyToken,
      entryFile: serverData.entryFile || entryFile,
      startedBy: req.userId,
      startedAt: serverData.startedAt || Date.now(),
      expiresAt: serverData.expiresAt || (Date.now() + 10 * 60 * 1000),
      ttlTimer: null,
    };

    const ttlMs = Math.max(1000, session.expiresAt - Date.now());
    session.ttlTimer = setTimeout(() => {
      const expiredPayload = clearRoomServerSession(roomId, 'expired');
      if (expiredPayload) emitRoomServerStatus(roomId, expiredPayload);
    }, ttlMs);
    session.ttlTimer.unref?.();

    roomServerSessions.set(roomId, session);
    tokenToSession.set(proxyToken, session);

    const payload = serializeServerSession(session, {
      running: true,
      logs: serverData.logs || '',
      maxLifetimeMs: serverData.maxLifetimeMs || 10 * 60 * 1000,
    });
    emitRoomServerStatus(roomId, payload);

    return res.status(200).json(payload);
  } catch (err) {
    console.error('[SERVER START] Unexpected error:', err);
    next(err);
  }
}

export async function stopServer(req, res, next) {
  try {
    const { roomId, serverId } = req.body || {};
    if (!(await verifyRoomMembership(roomId, req.userId, res))) return;

    const session = roomServerSessions.get(roomId);
    if (!session) {
      return res.status(200).json({ running: false, stopReason: 'stopped' });
    }
    // Strictly bind stop requests to this room's tracked serverId (prevent cross-tenant stop/exfil)
    if (serverId !== undefined && serverId !== session.serverId) {
      return res.status(403).json({ success: false, error: 'Server session does not belong to this room.' });
    }
    if (!validUuid(session.serverId)) {
      clearRoomServerSession(roomId, 'stopped');
      return res.status(200).json({ running: false, stopReason: 'stopped' });
    }

    const cfg = getSandboxConfig(res);
    if (!cfg) return;

    try {
      const stopRes = await axios.post(
        `${cfg.sandboxBaseUrl}/server/stop/${encodeURIComponent(session.serverId)}`,
        {},
        { timeout: 10000, headers: cfg.headers }
      );
      if (Array.isArray(stopRes.data?.changedTxtFiles) && stopRes.data.changedTxtFiles.length > 0) {
        await syncChangedTxtFilesToRoom(roomId, stopRes.data.changedTxtFiles);
      }
    } catch {
      // treat missing/already stopped server cleanly
    }

    const cleared = clearRoomServerSession(roomId, 'stopped');
    emitRoomServerStatus(roomId, cleared);
    return res.status(200).json(cleared);
  } catch (err) {
    next(err);
  }
}

export async function getActiveServer(req, res, next) {
  try {
    const { roomId } = req.params;
    if (!(await verifyRoomMembership(roomId, req.userId, res))) return;

    const session = roomServerSessions.get(roomId);
    if (!session) {
      return res.status(200).json({ running: false });
    }

    if (Date.now() >= session.expiresAt) {
      const expired = clearRoomServerSession(roomId, 'expired');
      if (expired) emitRoomServerStatus(roomId, expired);
      return res.status(200).json({ running: false, stopReason: 'expired' });
    }

    const cfg = getSandboxConfig(res);
    if (!cfg) return;

    try {
      const statusRes = await axios.get(
        `${cfg.sandboxBaseUrl}/server/status/${encodeURIComponent(session.serverId)}`,
        {
          timeout: 10000,
          headers: cfg.headers,
        }
      );
      const { changedTxtFiles, ...liveData } = statusRes.data || {};
      if (Array.isArray(changedTxtFiles) && changedTxtFiles.length > 0) {
        await syncChangedTxtFilesToRoom(roomId, changedTxtFiles);
      }
      if (!liveData?.running) {
        const cleared = clearRoomServerSession(roomId, liveData?.stopReason || 'stopped');
        if (cleared) emitRoomServerStatus(roomId, { ...cleared, logs: liveData?.logs || '' });
        return res.status(200).json({ ...cleared, logs: liveData?.logs || '' });
      }
      return res.status(200).json(serializeServerSession(session, liveData));
    } catch (err) {
      if (err?.response?.status === 404) {
        const cleared = clearRoomServerSession(roomId, 'expired');
        if (cleared) emitRoomServerStatus(roomId, cleared);
        return res.status(200).json({ running: false, stopReason: 'expired' });
      }
      return handleSandboxAxiosError(err, res, Date.now());
    }
  } catch (err) {
    next(err);
  }
}

export async function proxyAuthenticatedServerRequest(req, res, next) {
  try {
    const { roomId, serverId } = req.params;
    if (!(await verifyRoomMembership(roomId, req.userId, res))) return;
    if (!validUuid(serverId)) {
      return res.status(400).json({ error: 'Invalid server session identifier.' });
    }

    const session = roomServerSessions.get(roomId);
    if (!session || session.serverId !== serverId || Date.now() >= session.expiresAt) {
      return res.status(404).json({ error: 'Running server session not found or expired.' });
    }

    const cfg = getSandboxConfig(res);
    if (!cfg) return;

    const targetPath = '/' + (req.params[0] || '');
    return await forwardProxyHttp({
      sandboxBaseUrl: cfg.sandboxBaseUrl,
      sandboxHeaders: cfg.headers,
      serverId: session.serverId,
      roomId,
      targetPath,
      req,
      res,
    });
  } catch (err) {
    if (err.code || err.response) {
      return handleSandboxAxiosError(err, res, Date.now());
    }
    next(err);
  }
}

export async function liveServerProxy(req, res, next) {
  try {
    const { proxyToken } = req.params;
    if (!validProxyToken(proxyToken)) {
      return res.status(404).json({ error: 'Live server preview expired or stopped.' });
    }
    const session = tokenToSession.get(proxyToken);
    if (!session || Date.now() >= session.expiresAt) {
      if (session) {
        const expired = clearRoomServerSession(session.roomId, 'expired');
        if (expired) emitRoomServerStatus(session.roomId, expired);
      }
      return res.status(404).json({ error: 'Live server preview expired or stopped.' });
    }

    const cfg = getSandboxConfig(res);
    if (!cfg) return;

    const targetPath = '/' + (req.params[0] || '');
    return await forwardProxyHttp({
      sandboxBaseUrl: cfg.sandboxBaseUrl,
      sandboxHeaders: cfg.headers,
      serverId: session.serverId,
      roomId: session.roomId,
      targetPath,
      req,
      res,
    });
  } catch (err) {
    if (err.code || err.response) {
      return handleSandboxAxiosError(err, res, Date.now());
    }
    next(err);
  }
}
