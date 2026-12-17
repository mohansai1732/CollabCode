import express from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { rateLimit } from '../middleware/rateLimit.js';
import {
  executeCode,
  getActiveServer,
  liveServerProxy,
  proxyAuthenticatedServerRequest,
  startServer,
  stopServer,
} from '../controllers/executionController.js';

const router = express.Router();

// Live preview/API token proxy for sandboxed React/Express preview iframes
router.all('/live/:proxyToken', liveServerProxy);
router.all('/live/:proxyToken/*', liveServerProxy);

// Require authentication for all room execution and server control routes
router.use(requireAuth);

// Rate limit: max 20 code runs per minute per user/IP
router.post('/', rateLimit({ windowMs: 60_000, max: 20 }), executeCode);
router.post('/server/start', rateLimit({ windowMs: 60_000, max: 10 }), startServer);
router.post('/server/stop', stopServer);
router.get('/server/:roomId/active', getActiveServer);
router.all('/server/:roomId/:serverId/request', proxyAuthenticatedServerRequest);
router.all('/server/:roomId/:serverId/request/*', proxyAuthenticatedServerRequest);

export default router;
