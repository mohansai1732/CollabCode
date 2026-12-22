import express from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { rateLimit } from '../middleware/rateLimit.js';
import {
  listFiles,
  createFile,
  updateFile,
  deleteFile,
} from '../controllers/fileController.js';

const router = express.Router();

// Require authentication for all file operations
router.use(requireAuth);

router.get('/', rateLimit({ windowMs: 60_000, max: 60 }), listFiles);
router.post('/', rateLimit({ windowMs: 60_000, max: 30 }), createFile);
router.put('/:id', rateLimit({ windowMs: 60_000, max: 120 }), updateFile);
router.delete('/:id', rateLimit({ windowMs: 60_000, max: 30 }), deleteFile);

export default router;
