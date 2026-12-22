import express from 'express';
import { rateLimit } from '../middleware/rateLimit.js';
import { requireAuth } from '../middleware/authMiddleware.js';
import {
  getUserRooms,
  createRoom,
  deleteRoom,
  getRoomById,
  requestJoin,
  listRequests,
  fetchMyRequests,
  decideRequest,
  cancelJoinRequest,
  removeCollaborator,
  setMute,
  leaveRoom,
  getRoomInviteInfo,
} from '../controllers/roomController.js';

const router = express.Router();

// Require authentication for all room routes
router.use(requireAuth);

router.get('/find/:roomId', rateLimit({ windowMs: 60_000, max: 30 }), getRoomById);

router.get('/invite/:roomId', rateLimit({ windowMs: 60_000, max: 30 }), getRoomInviteInfo);

router.get('/my-requests/:userId', rateLimit({ windowMs: 60_000, max: 60 }), fetchMyRequests);

router.get('/:roomId/requests', rateLimit({ windowMs: 60_000, max: 30 }), listRequests);

router.get('/:userId', rateLimit({ windowMs: 60_000, max: 60 }), getUserRooms);

router.post('/', rateLimit(), createRoom);

router.post('/join', rateLimit(), requestJoin);

router.delete('/my-requests/:requestId', rateLimit(), cancelJoinRequest);

router.post('/:roomId/requests/:userId', rateLimit(), decideRequest);

router.delete('/:roomId', rateLimit(), deleteRoom);

router.delete('/:roomId/leave', rateLimit(), leaveRoom);

router.delete('/:roomId/collaborators/:userId', rateLimit(), removeCollaborator);

router.patch('/:roomId/collaborators/:userId/mute', rateLimit(), setMute);

export default router;
