import crypto from 'crypto';
import admin, { db } from '../config/firebaseAdmin.js';
import {
  getIO,
  disconnectRoomUser,
  closeYjsRoom,
  invalidateRoomAccessCache,
  isRoomMember,
  setMemberMuteInCache,
} from '../sockets/socketManager.js';
import { stopRoomServerForCleanup } from './executionController.js';
import { MAX_PENDING_REQUESTS, validId, requireUserId } from '../utils/validation.js';
import { generateRoomCode, newRoomCode } from '../utils/roomCode.js';

export { generateRoomCode, newRoomCode };
export const isMember = isRoomMember;

const now = () => admin.firestore.Timestamp.now();
const array = (value) => (Array.isArray(value) ? value : []);
const normalizeCollaborators = (value) => array(value).map((entry) => (typeof entry === 'string'
  ? { userId: entry, joinedAt: now(), muted: false, mutedReason: null }
  : { muted: false, mutedReason: null, ...entry }));

function publicRoom(doc) {
  return { id: doc.id, ...doc.data(), collaborators: normalizeCollaborators(doc.data().collaborators) };
}

function minimalRoomMetadata(doc, viewerId) {
  const roomData = doc.data() || {};
  return {
    id: doc.id,
    name: roomData.name,
    ownerName: roomData.ownerName || 'Host',
    language: roomData.language || 'javascript',
    isOwner: roomData.ownerId === viewerId,
  };
}

function audit(action, actorId, targetId, roomId) {
  console.info(JSON.stringify({ audit: action, actorId, targetId: targetId || null, roomId, timestamp: new Date().toISOString() }));
}

function emitRoom(roomId, event, payload) {
  getIO()?.to(`app:${roomId}`).emit(event, payload);
}

async function deleteDocsInBatches(queryRef, batchSize = 400) {
  while (true) {
    const snap = await queryRef.limit(batchSize).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    if (snap.size < batchSize) break;
  }
}

export async function getUserRooms(req, res, next) {
  try {
    const userId = req.userId;
    if (!requireUserId(userId, res)) return;
    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();
    if (!userDoc.exists) return res.json({ rooms: [] });
    const data = userDoc.data();
    const roomDocs = await Promise.all(array(data.rooms).map((id) => db.collection('rooms').doc(id).get()));
    res.json({ rooms: roomDocs.filter((doc) => doc.exists).map(publicRoom) });
  } catch (error) {
    next(error);
  }
}

export async function createRoom(req, res, next) {
  try {
    const userId = req.userId;
    if (!requireUserId(userId, res)) return;
    const name = String(req.body?.name || 'New Room').trim().slice(0, 120);
    const ownerName = String(req.body?.ownerName || 'Unknown').trim().slice(0, 120);
    if (!name) return res.status(400).json({ message: 'Room name required.' });

    const userRef = db.collection('users').doc(userId);
    let roomId = null;

    // Retry with transaction existence check so a generated code can never overwrite an existing room
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateRoomCode(6);
      const roomRef = db.collection('rooms').doc(candidate);
      const created = await db.runTransaction(async (transaction) => {
        const existing = await transaction.get(roomRef);
        if (existing.exists) return false;
        transaction.set(roomRef, {
          name,
          ownerId: userId,
          createdBy: userId,
          ownerName,
          collaborators: [],
          pendingRequests: [],
          pendingUserIds: [],
          createdAt: now(),
        });
        transaction.set(userRef, {
          fullName: ownerName,
          rooms: admin.firestore.FieldValue.arrayUnion(candidate),
        }, { merge: true });
        return true;
      });
      if (created) {
        roomId = candidate;
        break;
      }
    }

    if (!roomId) {
      return res.status(503).json({ message: 'Unable to allocate a unique room code. Please try again.' });
    }

    audit('room.create', userId, null, roomId);
    res.status(201).json({ roomId, id: roomId, name, room: { id: roomId, roomId, name } });
  } catch (error) {
    next(error);
  }
}

async function resolveRoomDoc(rawId) {
  let doc = await db.collection('rooms').doc(rawId).get();
  if (!doc.exists) {
    const upper = rawId.toUpperCase();
    const lower = rawId.toLowerCase();
    if (rawId !== upper) {
      const uDoc = await db.collection('rooms').doc(upper).get();
      if (uDoc.exists) doc = uDoc;
    }
    if (!doc.exists && rawId !== lower) {
      const lDoc = await db.collection('rooms').doc(lower).get();
      if (lDoc.exists) doc = lDoc;
    }
  }
  return doc;
}

export async function getRoomById(req, res, next) {
  try {
    const rawId = req.params.roomId;
    if (!validId(rawId)) return res.status(400).json({ message: 'Invalid room ID.' });

    const doc = await resolveRoomDoc(rawId);
    if (!doc.exists) return res.status(404).json({ message: 'Room not found.' });

    const userId = req.userId;
    if (!requireUserId(userId, res)) return;

    if (!isMember(doc.data(), userId)) {
      return res.status(403).json({
        message: 'You are not a collaborator in this room.',
        room: minimalRoomMetadata(doc, userId),
      });
    }
    res.json({ room: publicRoom(doc) });
  } catch (error) {
    next(error);
  }
}

export async function requestJoin(req, res, next) {
  try {
    const userId = req.userId;
    const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
    if (!requireUserId(userId, res)) return;
    if (!roomId) return res.status(400).json({ message: 'Missing: roomId.' });
    if (!validId(roomId)) return res.status(400).json({ message: 'Invalid room ID.' });

    let ownerId;
    await db.runTransaction(async (transaction) => {
      const ref = db.collection('rooms').doc(roomId);
      const doc = await transaction.get(ref);
      if (!doc.exists) {
        const error = new Error('Room not found.');
        error.status = 404;
        throw error;
      }
      const room = doc.data();
      ownerId = room.ownerId;
      const pending = array(room.pendingRequests);
      if (isMember(room, userId) || pending.some((r) => r.userId === userId)) return;
      if (pending.length >= MAX_PENDING_REQUESTS) {
        const error = new Error('This room has reached its pending request limit.');
        error.status = 429;
        throw error;
      }

      transaction.update(ref, {
        pendingRequests: [...pending, { id: crypto.randomUUID(), userId, requestedAt: now() }],
        pendingUserIds: admin.firestore.FieldValue.arrayUnion(userId),
      });
    });

    emitRoom(roomId, 'room:request-created', { roomId, userId, ownerId });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
}

export async function listRequests(req, res, next) {
  try {
    const roomId = req.params.roomId;
    if (!validId(roomId)) return res.status(400).json({ message: 'Invalid room ID.' });
    const doc = await db.collection('rooms').doc(roomId).get();
    if (!doc.exists) return res.status(404).json({ message: 'Room not found.' });
    const userId = req.userId;
    if (!requireUserId(userId, res)) return;
    if (doc.data().ownerId !== userId) return res.status(403).json({ message: 'Only the room owner can view requests.' });
    res.json({ requests: array(doc.data().pendingRequests) });
  } catch (error) {
    next(error);
  }
}

export async function fetchMyRequests(req, res, next) {
  try {
    const userId = req.userId;
    if (!requireUserId(userId, res)) return;

    const snapshot = await db.collection('rooms')
      .where('pendingUserIds', 'array-contains', userId)
      .get();

    const requests = [];
    snapshot.docs.forEach((doc) => {
      const room = doc.data();
      const request = array(room.pendingRequests).find((r) => r.userId === userId);
      if (!request) return;

      requests.push({
        id: request.id,
        roomId: doc.id,
        roomName: room.name || 'Unnamed Room',
        ownerName: room.ownerName || 'Unknown',
        requestedAt: request.requestedAt,
      });
    });

    res.json({ requests });
  } catch (error) {
    next(error);
  }
}

export async function decideRequest(req, res, next) {
  try {
    const { roomId, userId: targetUserId } = req.params;
    const actorId = req.userId;
    const accepted = req.body?.accept === true;
    if (!validId(roomId) || !validId(targetUserId) || !requireUserId(actorId, res)) {
      return res.status(400).json({ message: 'Invalid identifier.' });
    }
    let collaborators;
    await db.runTransaction(async (transaction) => {
      const ref = db.collection('rooms').doc(roomId);
      const doc = await transaction.get(ref);
      if (!doc.exists) {
        const error = new Error('Room not found.');
        error.status = 404;
        throw error;
      }
      const room = doc.data();
      if (room.ownerId !== actorId) {
        const error = new Error('Only the room owner can manage requests.');
        error.status = 403;
        throw error;
      }
      const pending = array(room.pendingRequests);
      if (!pending.some((r) => r.userId === targetUserId)) return;
      collaborators = normalizeCollaborators(room.collaborators);
      if (accepted) {
        collaborators.push({ userId: targetUserId, joinedAt: now(), muted: false, mutedReason: null });
        transaction.set(db.collection('users').doc(targetUserId), { rooms: admin.firestore.FieldValue.arrayUnion(roomId) }, { merge: true });
      }
      transaction.update(ref, {
        pendingRequests: pending.filter((r) => r.userId !== targetUserId),
        pendingUserIds: admin.firestore.FieldValue.arrayRemove(targetUserId),
        collaborators,
      });
    });

    invalidateRoomAccessCache(roomId);
    audit(accepted ? 'request.accept' : 'request.reject', actorId, targetUserId, roomId);
    emitRoom(roomId, accepted ? 'room:member-joined' : 'room:request-rejected', { roomId, userId: targetUserId, collaborators });
    getIO()?.to(`user:${targetUserId}`).emit(accepted ? 'room:request-accepted' : 'room:request-rejected', { roomId });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
}

export async function cancelJoinRequest(req, res, next) {
  try {
    const requestId = req.params.requestId;
    const actorId = req.userId;
    if (!validId(requestId) || !requireUserId(actorId, res)) {
      return res.status(400).json({ message: 'Invalid identifier.' });
    }
    let roomId;
    await db.runTransaction(async (transaction) => {
      const roomsSnapshot = await transaction.get(db.collection('rooms').where('pendingUserIds', 'array-contains', actorId));
      const roomDoc = roomsSnapshot.docs.find((doc) => array(doc.data().pendingRequests).some((r) => r.userId === actorId && r.id === requestId));
      if (!roomDoc) {
        const error = new Error('Join request not found.');
        error.status = 404;
        throw error;
      }
      roomId = roomDoc.id;
      const pending = array(roomDoc.data().pendingRequests);
      transaction.update(roomDoc.ref, {
        pendingRequests: pending.filter((r) => r.userId !== actorId || r.id !== requestId),
        pendingUserIds: admin.firestore.FieldValue.arrayRemove(actorId),
      });
    });
    audit('request.cancel', actorId, null, roomId);
    emitRoom(roomId, 'room:request-cancelled', { roomId, userId: actorId });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
}

export async function removeCollaborator(req, res, next) {
  try {
    const { roomId, userId } = req.params;
    const actorId = req.userId;
    if (!validId(roomId) || !validId(userId)) return res.status(400).json({ message: 'Invalid identifier.' });
    if (!requireUserId(actorId, res)) return;
    if (actorId === userId) return res.status(400).json({ message: 'Room owners cannot remove themselves.' });
    let ownerName = 'Host';
    await db.runTransaction(async (transaction) => {
      const ref = db.collection('rooms').doc(roomId);
      const doc = await transaction.get(ref);
      if (!doc.exists) {
        const error = new Error('Room not found.');
        error.status = 404;
        throw error;
      }
      const room = doc.data();
      ownerName = room.ownerName || 'Host';
      if (room.ownerId !== actorId) {
        const error = new Error('Only the room owner can remove collaborators.');
        error.status = 403;
        throw error;
      }
      transaction.update(ref, { collaborators: normalizeCollaborators(room.collaborators).filter((c) => c.userId !== userId) });
      transaction.set(db.collection('users').doc(userId), { rooms: admin.firestore.FieldValue.arrayRemove(roomId) }, { merge: true });
    });
    audit('collaborator.remove', actorId, userId, roomId);
    getIO()?.to(`user:${userId}`).emit('room:removed', { roomId, hostName: ownerName });
    disconnectRoomUser(roomId, userId, ownerName);
    emitRoom(roomId, 'room:member-removed', { roomId, userId });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
}

export async function setMute(req, res, next) {
  try {
    const { roomId, userId } = req.params;
    const actorId = req.userId;
    const muted = req.body?.muted === true;
    if (!validId(roomId) || !validId(userId)) return res.status(400).json({ message: 'Invalid identifier.' });
    if (!requireUserId(actorId, res)) return;
    if (actorId === userId) return res.status(400).json({ message: 'Room owners cannot mute themselves.' });
    let collaborator;
    await db.runTransaction(async (transaction) => {
      const ref = db.collection('rooms').doc(roomId);
      const doc = await transaction.get(ref);
      if (!doc.exists) {
        const error = new Error('Room not found.');
        error.status = 404;
        throw error;
      }
      const room = doc.data();
      if (room.ownerId !== actorId) {
        const error = new Error('Only the room owner can mute collaborators.');
        error.status = 403;
        throw error;
      }
      const collaborators = normalizeCollaborators(room.collaborators);
      collaborator = collaborators.find((c) => c.userId === userId);
      if (!collaborator) {
        const error = new Error('Collaborator not found.');
        error.status = 404;
        throw error;
      }
      collaborator.muted = muted;
      collaborator.mutedReason = muted ? 'host' : null;
      transaction.update(ref, { collaborators });
    });
    setMemberMuteInCache(roomId, userId, muted);
    audit(muted ? 'collaborator.mute' : 'collaborator.unmute', actorId, userId, roomId);
    emitRoom(roomId, 'room:member-updated', { roomId, collaborator });
    res.json({ ok: true, collaborator });
  } catch (error) {
    next(error);
  }
}

export async function deleteRoom(req, res, next) {
  try {
    const roomId = req.params.roomId;
    const actorId = req.userId;
    if (!validId(roomId)) return res.status(400).json({ message: 'Invalid room ID.' });
    if (!requireUserId(actorId, res)) return;

    let userIds = [];
    await db.runTransaction(async (transaction) => {
      const ref = db.collection('rooms').doc(roomId);
      const doc = await transaction.get(ref);
      if (!doc.exists) {
        const error = new Error('Room not found.');
        error.status = 404;
        throw error;
      }
      const room = doc.data();
      if (room.ownerId !== actorId) {
        const error = new Error('Only the room owner can delete a room.');
        error.status = 403;
        throw error;
      }
      userIds = [room.ownerId, ...normalizeCollaborators(room.collaborators).map((c) => c.userId)];
      userIds.forEach((id) => transaction.set(db.collection('users').doc(id), { rooms: admin.firestore.FieldValue.arrayRemove(roomId) }, { merge: true }));
      transaction.delete(ref);
    });

    // Clean up orphaned files, chat history, and any running sandbox server session
    await Promise.allSettled([
      stopRoomServerForCleanup(roomId),
      deleteDocsInBatches(db.collection('files').where('roomId', '==', roomId)),
      deleteDocsInBatches(db.collection('rooms').doc(roomId).collection('messages')),
    ]);

    audit('room.delete', actorId, null, roomId);
    userIds.forEach((id) => getIO()?.to(`user:${id}`).emit('room:deleted', { roomId }));
    emitRoom(roomId, 'room:deleted', { roomId });
    closeYjsRoom(roomId);
    res.json({ ok: true, action: 'deleted' });
  } catch (error) {
    next(error);
  }
}

export async function leaveRoom(req, res, next) {
  try {
    const roomId = req.params.roomId;
    const userId = req.userId;
    if (!validId(roomId)) return res.status(400).json({ message: 'Invalid room ID.' });
    if (!requireUserId(userId, res)) return;

    await db.runTransaction(async (transaction) => {
      const ref = db.collection('rooms').doc(roomId);
      const doc = await transaction.get(ref);
      if (!doc.exists) {
        const error = new Error('Room not found.');
        error.status = 404;
        throw error;
      }
      const room = doc.data();
      if (room.ownerId === userId) {
        const error = new Error('Room owners cannot leave their own room.');
        error.status = 400;
        throw error;
      }
      const collaborators = normalizeCollaborators(room.collaborators);
      transaction.update(ref, { collaborators: collaborators.filter((c) => c.userId !== userId) });
      transaction.set(
        db.collection('users').doc(userId),
        { rooms: admin.firestore.FieldValue.arrayRemove(roomId) },
        { merge: true }
      );
    });

    audit('room.leave', userId, null, roomId);
    getIO()?.to(`user:${userId}`).emit('room:removed', { roomId });
    disconnectRoomUser(roomId, userId);
    emitRoom(roomId, 'room:member-removed', { roomId, userId });
    res.json({ ok: true, action: 'left' });
  } catch (error) {
    next(error);
  }
}

// Fetch minimal metadata for invite links without exposing owner user IDs
export const getRoomInviteInfo = async (req, res) => {
  try {
    const rawId = req.params.roomId;
    if (!validId(rawId)) {
      return res.status(400).json({ message: 'Invalid room ID.' });
    }
    const snap = await resolveRoomDoc(rawId);
    if (!snap.exists) {
      return res.status(404).json({ message: 'Room not found' });
    }
    return res.json({ room: minimalRoomMetadata(snap, req.userId) });
  } catch (err) {
    console.error('Error fetching invite room info:', err);
    return res.status(500).json({ message: 'Failed to fetch room metadata' });
  }
};
