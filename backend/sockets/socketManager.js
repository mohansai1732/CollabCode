import { verifyToken } from '@clerk/express';
import { db } from '../config/firebaseAdmin.js';

let io = null;
let ySocketIO = null;

const ACCESS_CACHE_TTL_MS = 15_000;
const MAX_ACCESS_CACHE_ENTRIES = 5_000;
const roomAccessCache = new Map();

function cacheKey(roomId, userId) {
  return `${roomId}:${userId}`;
}

export function setIO(socketIO) {
  io = socketIO;
}

export function getIO() {
  return io;
}

export function setYSocketIO(ysocketioInstance) {
  ySocketIO = ysocketioInstance;
}

export function getYSocketIO() {
  return ySocketIO;
}

export function isRoomMember(room, userId) {
  if (!room || !userId) return false;
  if (room.ownerId === userId) return true;
  if (!Array.isArray(room.collaborators)) return false;
  return room.collaborators.some((c) => (typeof c === 'string' ? c : c?.userId) === userId);
}

function getMemberMuted(room, userId) {
  if (!room || room.ownerId === userId) return false;
  if (!Array.isArray(room.collaborators)) return false;
  const match = room.collaborators.find((c) => (typeof c === 'string' ? c : c?.userId) === userId);
  return Boolean(match && typeof match === 'object' && match.muted === true);
}

export function invalidateRoomAccessCache(roomId) {
  if (!roomId) return;
  const prefix = `${roomId}:`;
  for (const key of roomAccessCache.keys()) {
    if (key.startsWith(prefix)) {
      roomAccessCache.delete(key);
    }
  }
}

export function setMemberMuteInCache(roomId, userId, muted) {
  if (!roomId || !userId) return;
  const key = cacheKey(roomId, userId);
  roomAccessCache.set(key, {
    allowed: true,
    muted: Boolean(muted),
    expiresAt: Date.now() + ACCESS_CACHE_TTL_MS,
  });
}

// Fail-closed room membership & mute lookup with short-lived cache for Yjs updates.
export async function checkRoomAccess(roomId, userId, { bypassCache = false } = {}) {
  if (!roomId || !userId) return { allowed: false, muted: true };
  const key = cacheKey(roomId, userId);
  const now = Date.now();

  if (!bypassCache) {
    const cached = roomAccessCache.get(key);
    if (cached && cached.expiresAt > now) {
      return { allowed: cached.allowed, muted: cached.muted };
    }
  }

  try {
    const roomDoc = await db.collection('rooms').doc(roomId).get();
    if (!roomDoc.exists) {
      roomAccessCache.set(key, { allowed: false, muted: true, expiresAt: now + ACCESS_CACHE_TTL_MS });
      return { allowed: false, muted: true };
    }
    const room = roomDoc.data();
    const allowed = isRoomMember(room, userId);
    const muted = allowed ? getMemberMuted(room, userId) : true;

    if (roomAccessCache.size >= MAX_ACCESS_CACHE_ENTRIES && !roomAccessCache.has(key)) {
      const oldest = roomAccessCache.keys().next().value;
      if (oldest !== undefined) roomAccessCache.delete(oldest);
    }
    roomAccessCache.set(key, { allowed, muted, expiresAt: now + ACCESS_CACHE_TTL_MS });
    return { allowed, muted };
  } catch (err) {
    console.error('[SocketAuth] Room access check failed:', err.message);
    return { allowed: false, muted: true };
  }
}

function extractHandshakeToken(handshake) {
  const authToken = handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.trim();
  }
  const header = handshake?.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const bearer = header.slice(7).trim();
    if (bearer) return bearer;
  }
  return null;
}

export async function verifySocketToken(handshake) {
  const token = extractHandshakeToken(handshake);
  if (!token || !process.env.CLERK_SECRET_KEY) return null;

  try {
    const payload = await verifyToken(token, {
      secretKey: process.env.CLERK_SECRET_KEY,
      ...(process.env.CLERK_JWT_KEY ? { jwtKey: process.env.CLERK_JWT_KEY } : {}),
    });
    return typeof payload?.sub === 'string' && payload.sub.length > 0 ? payload.sub : null;
  } catch {
    return null;
  }
}

function disconnectYjsSockets(roomId, targetUserId = null) {
  if (!io) return;
  const nspName = `/yjs|${roomId}`;
  const nsp = io._nsps?.get(nspName);
  if (!nsp) return;

  for (const socket of nsp.sockets.values()) {
    if (!targetUserId || socket.userId === targetUserId) {
      socket.emit('room:removed', { roomId });
      socket.disconnect(true);
    }
  }
}

export function disconnectRoomUser(roomId, userId, hostName = 'Host') {
  invalidateRoomAccessCache(roomId);
  if (!io) return;

  for (const socket of io.sockets.sockets.values()) {
    if (socket.userId === userId && socket.roomId === roomId) {
      socket.leave(`app:${roomId}`);
      socket.roomId = null;
      socket.emit('room:removed', { roomId, hostName });
    }
  }

  disconnectYjsSockets(roomId, userId);
}

export function closeYjsRoom(roomId) {
  invalidateRoomAccessCache(roomId);
  if (io) {
    io.to(`app:${roomId}`).emit('yjs:disconnect', { roomId });
  }
  disconnectYjsSockets(roomId, null);
  if (ySocketIO?.documents?.has(roomId)) {
    const yDoc = ySocketIO.documents.get(roomId);
    ySocketIO.documents.delete(roomId);
    try {
      yDoc.destroy?.();
    } catch {
      // ignore destroy errors on already-closed docs
    }
  }
}
