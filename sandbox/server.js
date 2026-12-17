import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import cors from 'cors';
import { executeCode } from './runners/executeCode.js';
import {
  getChangedTxtFiles,
  getServerStatus,
  proxyToServer,
  startNodeServer,
  stopAllServers,
  stopNodeServer,
} from './runners/serverManager.js';

const app = express();

const ALLOWED_LANGUAGES = new Set([
  'c',
  'cpp',
  'c++',
  'java',
  'python',
  'py',
  'javascript',
  'js',
  'node',
  'ts',
  'typescript',
  'react',
  'jsx',
  'tsx',
]);

const MAX_CODE_LENGTH = 100_000;  // 100 KB max code string
const MAX_STDIN_LENGTH = 65_536;   // 64 KB max stdin string
const MAX_FILES_COUNT = 50;
const MAX_TOTAL_FILES_BYTES = 500_000;

function isSafeRelativePath(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed || trimmed.length > 260 || trimmed.startsWith('/') || trimmed.includes('\0') || trimmed.includes(':')) {
    return false;
  }
  const segments = trimmed.split('/');
  return segments.every((seg) => seg && seg !== '.' && seg !== '..' && seg !== 'node_modules');
}

app.use(cors());
app.use(express.json({ limit: '1mb' }));

function requireSandboxSecret(req, res, next) {
  if (process.env.SANDBOX_API_SECRET) {
    const authHeader = req.headers['x-sandbox-secret'] || req.headers['authorization'];
    if (!authHeader || authHeader !== process.env.SANDBOX_API_SECRET) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing X-Sandbox-Secret header.' });
    }
  }
  next();
}

function validateFilesPayload(entryFile, files) {
  if (entryFile !== undefined && !isSafeRelativePath(entryFile)) {
    return 'Invalid entryFile path.';
  }
  if (files !== undefined) {
    if (typeof files !== 'object' || files === null || Array.isArray(files)) {
      return 'Field "files" must be an object mapping file paths to contents.';
    }
    const entries = Object.entries(files);
    if (entries.length > MAX_FILES_COUNT) {
      return `Too many files (max ${MAX_FILES_COUNT}).`;
    }
    let totalBytes = 0;
    for (const [fPath, fContent] of entries) {
      if (!isSafeRelativePath(fPath) || typeof fContent !== 'string') {
        return `Invalid file entry: "${fPath}".`;
      }
      totalBytes += fContent.length;
      if (totalBytes > MAX_TOTAL_FILES_BYTES) {
        return `Total room files exceed ${MAX_TOTAL_FILES_BYTES} characters.`;
      }
    }
  }
  return null;
}

// Healthcheck endpoint for Docker / Kubernetes / Cloud monitoring
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'collabcode-sandbox',
    supportedLanguages: ['c', 'cpp', 'java', 'python', 'javascript', 'typescript', 'react'],
    timestamp: new Date().toISOString()
  });
});

// Code execution endpoint
app.post('/execute', requireSandboxSecret, async (req, res) => {
  try {
    const { language, code, entryFile, files, stdin = '', timeoutMs } = req.body;

    // Validate Language
    if (!language || typeof language !== 'string') {
      return res.status(400).json({ error: 'Field "language" is required (string).' });
    }

    const cleanLang = language.toLowerCase().trim();
    if (!ALLOWED_LANGUAGES.has(cleanLang)) {
      return res.status(400).json({
        error: `Unsupported language: "${language}". Supported: c, cpp, java, python, javascript, typescript, react.`,
      });
    }

    // Validate Code
    if (code === undefined || typeof code !== 'string') {
      return res.status(400).json({ error: 'Field "code" is required (string).' });
    }

    if (code.length > MAX_CODE_LENGTH) {
      return res.status(400).json({
        error: `Code exceeds maximum allowed size of ${MAX_CODE_LENGTH} characters.`,
      });
    }

    if (typeof stdin === 'string' && stdin.length > MAX_STDIN_LENGTH) {
      return res.status(400).json({
        error: `Stdin exceeds maximum allowed size of ${MAX_STDIN_LENGTH} characters.`,
      });
    }

    const filesErr = validateFilesPayload(entryFile, files);
    if (filesErr) {
      return res.status(400).json({ error: filesErr });
    }

    if (code.trim().length === 0 && !files) {
      return res.status(200).json({
        stdout: '',
        stderr: '',
        exitCode: 0,
        executionTimeMs: 0
      });
    }

    // Cap timeout safely between 1s and 10s (default 5s)
    const safeTimeout = Math.min(Math.max(Number(timeoutMs) || 5000, 1000), 10000);

    const result = await executeCode({
      language: cleanLang,
      code,
      entryFile,
      files,
      stdin: typeof stdin === 'string' ? stdin : '',
      timeoutMs: safeTimeout
    });

    res.status(200).json(result);
  } catch (err) {
    console.error('[Sandbox Error]:', err);
    res.status(500).json({
      error: 'Internal execution sandbox error',
      details: err.message
    });
  }
});

// Start persistent Node/Express server (max 10 minutes)
app.post('/server/start', requireSandboxSecret, async (req, res) => {
  try {
    const { roomId, entryFile, code, files } = req.body;
    if (code === undefined || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ error: 'Field "code" is required.' });
    }
    if (code.length > MAX_CODE_LENGTH) {
      return res.status(400).json({ error: `Code exceeds maximum allowed size of ${MAX_CODE_LENGTH} characters.` });
    }
    const filesErr = validateFilesPayload(entryFile, files);
    if (filesErr) {
      return res.status(400).json({ error: filesErr });
    }

    const result = await startNodeServer({ roomId, entryFile, code, files });
    res.status(200).json(result);
  } catch (err) {
    console.error('[Sandbox Server Start Error]:', err);
    res.status(err.status || 500).json({
      error: err.message || 'Failed to start server in sandbox.',
    });
  }
});

// Stop persistent Node/Express server
app.post('/server/stop/:serverId', requireSandboxSecret, async (req, res) => {
  try {
    const result = await stopNodeServer(req.params.serverId, 'stopped');
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get persistent Node/Express server status & logs
app.get('/server/status/:serverId', requireSandboxSecret, async (req, res) => {
  const status = await getServerStatus(req.params.serverId);
  if (!status) {
    return res.status(404).json({ running: false, error: 'Server session not found or expired.' });
  }
  res.status(200).json(status);
});

// Get changed/created .txt files produced by the running Node/Express server
app.get('/server/files/:serverId', requireSandboxSecret, async (req, res) => {
  const files = await getChangedTxtFiles(req.params.serverId);
  if (files === null) {
    return res.status(404).json({ error: 'Server session not found or expired.' });
  }
  res.status(200).json({ files });
});

// Proxy HTTP traffic to a running Node/Express server
app.all('/server/proxy/:serverId', requireSandboxSecret, (req, res) => {
  proxyToServer({ serverId: req.params.serverId, targetPath: '/', req, res });
});

app.all('/server/proxy/:serverId/*', requireSandboxSecret, (req, res) => {
  const targetPath = '/' + (req.params[0] || '');
  proxyToServer({ serverId: req.params.serverId, targetPath, req, res });
});

const PORT = Number(process.env.PORT) || 2000;
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[CollabCode Sandbox] Running on port ${PORT} (0.0.0.0)`);
});

// Graceful shutdown handling
async function shutdown() {
  console.log('[CollabCode Sandbox] Shutting down gracefully...');
  await stopAllServers();
  server.close(() => {
    console.log('[CollabCode Sandbox] HTTP server closed. Exiting process.');
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
