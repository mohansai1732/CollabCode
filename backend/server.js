import dotenv from 'dotenv';
dotenv.config();

import http from 'http';
import fs from 'fs';
import path from 'path';
import express from 'express';
import cors from 'cors';
import * as Y from 'yjs';
import routes from './routes/index.js';
import { clerkMiddleware } from '@clerk/express';
import { Server } from 'socket.io';
import { YSocketIO } from 'y-socket.io/dist/server';
import { errorHandler } from './middleware/errorHandler.js';
import {
  checkRoomAccess,
  setIO,
  setYSocketIO,
  verifySocketToken,
} from './sockets/socketManager.js';
import { validId } from './utils/validation.js';
import { db } from './config/firebaseAdmin.js';

if (!process.env.CLERK_SECRET_KEY) {
  throw new Error('CLERK_SECRET_KEY must be configured before starting the API server.');
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

function redactLogUrl(rawUrl) {
  const [pathname] = String(rawUrl || '').split('?');
  return pathname.replace(/(\/api\/execute\/live\/)[A-Za-z0-9_-]+/, '$1[REDACTED]');
}

// Security headers (skip X-Frame-Options on /api/execute/live/ which renders inside sandboxed preview iframes)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  if (!req.path.startsWith('/api/execute/live/')) {
    res.setHeader('X-Frame-Options', 'DENY');
  }
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Basic HTTP Request Logger (redacts query strings and live preview proxy tokens)
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${redactLogUrl(req.url)}`);
  next();
});

function getAllowedOrigins() {
  return (process.env.CLIENT_URL || '')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function corsOrigin(origin, callback) {
  if (!origin) {
    return callback(null, true);
  }

  const allowedOrigins = getAllowedOrigins();
  if (allowedOrigins.includes(origin.replace(/\/+$/, ''))) {
    return callback(null, true);
  }

  console.warn(`Blocked CORS request from origin: ${origin}`);
  callback(null, false);
}

app.use(
  cors((req, callback) => {
    if (req.path.startsWith('/api/execute/live/')) {
      return callback(null, {
        origin: '*',
        credentials: false,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
      });
    }
    return callback(null, {
      origin: corsOrigin,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    });
  }),
);
// Return 403 cleanly for disallowed CORS preflights instead of falling through to auth 401
app.options('*', (req, res) => {
  res.status(403).json({ error: 'CORS origin not allowed.' });
});

app.use(express.json({ limit: process.env.JSON_LIMIT || '1mb' }));

// Always authenticate HTTP requests via verified Clerk middleware (no unsigned JWT fallback)
app.use(clerkMiddleware());

app.use('/api', routes);

// Serve frontend static assets and SPA fallback in production if frontend/dist exists
const frontendDist = path.resolve(import.meta.dirname, '../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist, { redirect: false }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io') || req.path.startsWith('/yjs')) {
      return next();
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

app.use(errorHandler);

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    credentials: true,
    methods: ['GET', 'POST'],
  },
  transports: ['websocket', 'polling'],
  maxHttpBufferSize: 1_000_000,
});
setIO(io);

// Cache verified userId per handshake so YSocketIO authenticate + nsp.use don't double-verify
const verifiedHandshakeUsers = new WeakMap();

const ysocketio = new YSocketIO(io, {
  gcEnabled: true,
  authenticate: async (handshake) => {
    const userId = await verifySocketToken(handshake);
    if (!userId) return false;
    verifiedHandshakeUsers.set(handshake, userId);
    return true;
  },
});
setYSocketIO(ysocketio);

// Enforce server-side membership and mute checks on Yjs document updates
const MAX_YJS_UPDATE_BYTES = 1_000_000;
ysocketio.initSyncListeners = (socket, doc) => {
  socket.on('sync-step-1', (stateVector, callback) => {
    if (typeof callback !== 'function') return;
    try {
      const sv = stateVector instanceof Uint8Array || Buffer.isBuffer(stateVector)
        ? new Uint8Array(stateVector)
        : new Uint8Array();
      callback(Y.encodeStateAsUpdate(doc, sv));
    } catch {
      callback(new Uint8Array());
    }
  });

  socket.on('sync-update', async (update) => {
    const bytes = update instanceof Uint8Array || Buffer.isBuffer(update)
      ? new Uint8Array(update)
      : null;
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_YJS_UPDATE_BYTES) return;

    const access = await checkRoomAccess(doc.name, socket.userId);
    if (!access.allowed) {
      socket.emit('room:removed', { roomId: doc.name });
      socket.disconnect(true);
      return;
    }
    if (access.muted) {
      socket.emit('room:error', { message: 'You are muted and cannot edit this room.' });
      return;
    }

    try {
      Y.applyUpdate(doc, bytes, null);
    } catch (err) {
      console.warn(`[YSocketIO] Ignored invalid update in room ${doc.name}:`, err.message);
    }
  });
};

// Seed authoritative room Y.Doc from Firestore once before any client sync-step-1 runs
const initDocQueues = new Map();

async function seedRoomYDocFromFirestore(roomId, yDoc) {
  const langs = yDoc.getMap('langs');
  if (langs.get('__seeded')) return;

  try {
    const snapshot = await db.collection('files').where('roomId', '==', roomId).get();
    yDoc.transact(() => {
      if (langs.get('__seeded')) return;
      snapshot.docs.forEach((fileDoc) => {
        const data = fileDoc.data();
        const ytext = yDoc.getText(fileDoc.id);
        if (ytext.length === 0 && typeof data?.content === 'string' && data.content.length > 0) {
          ytext.insert(0, data.content);
        }
        langs.set(fileDoc.id, data?.language || 'javascript');
        if (data?.serverSyncedAt) {
          langs.set(`__srv_sync_${fileDoc.id}`, data.serverSyncedAt);
        }
      });
      langs.set('__seeded', true);
    });
  } catch (err) {
    console.error(`[YSocketIO] Failed to seed room ${roomId} from Firestore:`, err.message);
  }
}

const origInitDocument = ysocketio.initDocument.bind(ysocketio);
ysocketio.initDocument = async (name, namespace, gc = true) => {
  if (ysocketio.documents.has(name)) {
    const existing = ysocketio.documents.get(name);
    if (!existing.getMap('langs').get('__seeded')) {
      if (initDocQueues.has(name)) return initDocQueues.get(name);
      const p = seedRoomYDocFromFirestore(name, existing).then(() => existing).finally(() => initDocQueues.delete(name));
      initDocQueues.set(name, p);
      return p;
    }
    return existing;
  }
  if (initDocQueues.has(name)) {
    return initDocQueues.get(name);
  }
  const initPromise = (async () => {
    const yDoc = await origInitDocument(name, namespace, gc);
    await seedRoomYDocFromFirestore(name, yDoc);
    return yDoc;
  })().finally(() => {
    initDocQueues.delete(name);
  });
  initDocQueues.set(name, initPromise);
  return initPromise;
};

ysocketio.on('all-document-connections-closed', async (yDoc) => {
  if (!yDoc?.name) return;
  try {
    const langs = yDoc.getMap('langs');
    if (!langs.get('__seeded')) return;
    const snapshot = await db.collection('files').where('roomId', '==', yDoc.name).get();
    for (const fileDoc of snapshot.docs) {
      if (!langs.has(fileDoc.id)) continue;
      const data = fileDoc.data();
      const currentText = yDoc.getText(fileDoc.id).toString();
      const yServerSyncedAt = langs.get(`__srv_sync_${fileDoc.id}`) || 0;
      if ((data?.serverSyncedAt || 0) > yServerSyncedAt) continue;
      if ((data?.content ?? '') !== currentText) {
        await fileDoc.ref.update({
          content: currentText,
          updatedAt: new Date().toISOString(),
        });
      }
    }
  } catch (err) {
    console.warn(`[YSocketIO] Failed to flush room ${yDoc?.name} on close:`, err.message);
  }
});

ysocketio.initialize();

// Enforce room membership on every /yjs|<roomId> namespace connection
if (ysocketio.nsp) {
  ysocketio.nsp.use(async (socket, next) => {
    const roomId = socket.nsp.name.startsWith('/yjs|')
      ? socket.nsp.name.slice('/yjs|'.length)
      : '';
    if (!validId(roomId)) {
      return next(new Error('Invalid room identifier'));
    }

    const userId = verifiedHandshakeUsers.get(socket.handshake) || (await verifySocketToken(socket.handshake));
    if (!userId) {
      return next(new Error('Unauthorized'));
    }

    const access = await checkRoomAccess(roomId, userId, { bypassCache: true });
    if (!access.allowed) {
      return next(new Error('Forbidden'));
    }

    socket.userId = userId;
    socket.roomId = roomId;
    return next();
  });
}

function emitAppRoomCount(ioInstance, roomId) {
  const room = `app:${roomId}`;
  const size = ioInstance.sockets.adapter.rooms.get(room)?.size ?? 0;
  ioInstance.to(room).emit('room:count', { count: size });
}

// Require verified Clerk session token for main application Socket.IO connections
io.use(async (socket, next) => {
  const userId = await verifySocketToken(socket.handshake);
  if (!userId) {
    return next(new Error('Unauthorized'));
  }
  socket.userId = userId;
  return next();
});

io.on('connection', (socket) => {
  const verifiedUserId = socket.userId;
  socket.join(`user:${verifiedUserId}`);
  let joinedRoom = null;

  socket.on('room:join', async (payload) => {
    const roomId = typeof payload?.roomId === 'string' ? payload.roomId.trim() : '';
    if (!validId(roomId)) {
      return socket.emit('room:error', { message: 'A valid roomId is required.' });
    }

    const access = await checkRoomAccess(roomId, verifiedUserId, { bypassCache: true });
    if (!access.allowed) {
      return socket.emit('room:error', { message: 'You are not a collaborator in this room.' });
    }

    if (joinedRoom && joinedRoom !== roomId) {
      socket.leave(`app:${joinedRoom}`);
      emitAppRoomCount(io, joinedRoom);
    }
    joinedRoom = roomId;
    socket.roomId = roomId;
    socket.join(`app:${joinedRoom}`);
    emitAppRoomCount(io, joinedRoom);
  });

  socket.on('chat:message', async (payload) => {
    if (!joinedRoom) {
      return socket.emit('room:error', { message: 'Join a room before sending messages.' });
    }

    const requestedRoomId = typeof payload?.roomId === 'string' ? payload.roomId.trim() : joinedRoom;
    if (requestedRoomId !== joinedRoom) {
      return socket.emit('room:error', { message: 'Cannot send messages to another room.' });
    }

    const access = await checkRoomAccess(joinedRoom, verifiedUserId);
    if (!access.allowed) {
      socket.leave(`app:${joinedRoom}`);
      const prev = joinedRoom;
      joinedRoom = null;
      socket.roomId = null;
      emitAppRoomCount(io, prev);
      return socket.emit('room:removed', { roomId: prev });
    }

    const text = String(payload?.text || '').trim().slice(0, 4000);
    if (!text) return;

    const msg = {
      id: `${socket.id}-${Date.now()}`,
      userId: verifiedUserId,
      user: String(payload?.user || 'Member').trim().slice(0, 120) || 'Member',
      text,
      ts: Date.now(),
    };

    io.to(`app:${joinedRoom}`).emit('chat:message', msg);

    try {
      await db.collection('rooms').doc(joinedRoom).collection('messages').add(msg);
    } catch (err) {
      console.error('Failed to save message to Firestore:', err.message);
    }
  });

  socket.on('disconnecting', () => {
    if (!joinedRoom) return;
    const rid = joinedRoom;
    socket.once('disconnect', () => {
      emitAppRoomCount(io, rid);
    });
  });
});

const PORT = process.env.PORT;

server.listen(PORT, () => {
  console.log(`API server running on port ${PORT}`);
  console.log(`Socket.IO + Yjs namespaces: /yjs|<roomId>`);
});
