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

const liveProxyLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  keyPrefix: '/api/execute/live',
});

// Live preview/API token proxy for sandboxed React/Express preview iframes
router.all('/live/:proxyToken', liveProxyLimiter, liveServerProxy);
router.all('/live/:proxyToken/*', liveProxyLimiter, liveServerProxy);

// Require authentication for all room execution and server control routes
router.use(requireAuth);

router.post('/', rateLimit({ windowMs: 60_000, max: 20 }), executeCode);
router.post('/server/start', rateLimit({ windowMs: 60_000, max: 10 }), startServer);
router.post('/server/stop', rateLimit({ windowMs: 60_000, max: 20 }), stopServer);
router.get('/server/:roomId/active', rateLimit({ windowMs: 60_000, max: 60 }), getActiveServer);
router.all('/server/:roomId/:serverId/request', rateLimit({ windowMs: 60_000, max: 60 }), proxyAuthenticatedServerRequest);
router.all('/server/:roomId/:serverId/request/*', rateLimit({ windowMs: 60_000, max: 60 }), proxyAuthenticatedServerRequest);

export default router;
