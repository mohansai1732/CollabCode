import dotenv from 'dotenv';
dotenv.config();

import crypto from 'crypto';
import express from 'express';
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
app.disable('x-powered-by');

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

const MAX_CODE_LENGTH = 100_000;
const MAX_STDIN_LENGTH = 65_536;
const MAX_FILES_COUNT = 50;
const MAX_TOTAL_FILES_BYTES = 500_000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

function isSafeRelativePath(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed || trimmed.length > 260 || trimmed.startsWith('/') || trimmed.includes('\0') || trimmed.includes(':')) {
    return false;
  }
  const segments = trimmed.split('/');
  return segments.every((seg) => seg && seg !== '.' && seg !== '..' && seg !== 'node_modules');
}

function secretsMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Server-to-server service: do not expose browser CORS headers.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(express.json({ limit: '1mb' }));

// SANDBOX_API_SECRET remains optional; when configured, validate in constant time.
function requireSandboxSecret(req, res, next) {
  const expected = process.env.SANDBOX_API_SECRET;
  if (expected) {
    const authHeader = req.headers['x-sandbox-secret'] || req.headers.authorization;
    if (!authHeader || !secretsMatch(String(authHeader), expected)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing X-Sandbox-Secret header.' });
    }
  }
  next();
}

function validateServerIdParam(req, res, next) {
  if (!isValidUuid(req.params.serverId)) {
    return res.status(400).json({ error: 'Invalid serverId parameter.' });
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

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'collabcode-sandbox',
    supportedLanguages: ['c', 'cpp', 'java', 'python', 'javascript', 'typescript', 'react'],
    timestamp: new Date().toISOString(),
  });
});

app.post('/execute', requireSandboxSecret, async (req, res) => {
  try {
    const { language, code, entryFile, files, stdin = '', timeoutMs } = req.body || {};

    if (!language || typeof language !== 'string') {
      return res.status(400).json({ error: 'Field "language" is required (string).' });
    }

    const cleanLang = language.toLowerCase().trim();
    if (!ALLOWED_LANGUAGES.has(cleanLang)) {
      return res.status(400).json({
        error: `Unsupported language: "${language}". Supported: c, cpp, java, python, javascript, typescript, react.`,
      });
    }

    if (code === undefined || typeof code !== 'string') {
      return res.status(400).json({ error: 'Field "code" is required (string).' });
    }
    if (code.length > MAX_CODE_LENGTH) {
      return res.status(400).json({ error: `Code exceeds maximum allowed size of ${MAX_CODE_LENGTH} characters.` });
    }
    if (typeof stdin === 'string' && stdin.length > MAX_STDIN_LENGTH) {
      return res.status(400).json({ error: `Stdin exceeds maximum allowed size of ${MAX_STDIN_LENGTH} characters.` });
    }

    const filesErr = validateFilesPayload(entryFile, files);
    if (filesErr) {
      return res.status(400).json({ error: filesErr });
    }

    if (code.trim().length === 0 && !files) {
      return res.status(200).json({ stdout: '', stderr: '', exitCode: 0, executionTimeMs: 0 });
    }

    const safeTimeout = Math.min(Math.max(Number(timeoutMs) || 5000, 1000), 10000);
    const result = await executeCode({
      language: cleanLang,
      code,
      entryFile,
      files,
      stdin: typeof stdin === 'string' ? stdin : '',
      timeoutMs: safeTimeout,
    });

    res.status(200).json(result);
  } catch (err) {
    console.error('[Sandbox Error]:', err);
    const isProd = process.env.NODE_ENV === 'production';
    res.status(500).json({
      error: 'Internal execution sandbox error',
      ...(isProd ? {} : { details: err.message }),
    });
  }
});

app.post('/server/start', requireSandboxSecret, async (req, res) => {
  try {
    const { roomId, entryFile, code, files } = req.body || {};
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
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const isProd = process.env.NODE_ENV === 'production';
    res.status(status).json({
      error: status >= 500 && isProd ? 'Failed to start server in sandbox.' : (err.message || 'Failed to start server in sandbox.'),
    });
  }
});

app.post('/server/stop/:serverId', requireSandboxSecret, validateServerIdParam, async (req, res) => {
  try {
    const result = await stopNodeServer(req.params.serverId, 'stopped');
    res.status(200).json(result);
  } catch (err) {
    console.error('[Sandbox Server Stop Error]:', err);
    res.status(500).json({ error: 'Failed to stop server in sandbox.' });
  }
});

app.get('/server/status/:serverId', requireSandboxSecret, validateServerIdParam, async (req, res) => {
  const status = await getServerStatus(req.params.serverId);
  if (!status) {
    return res.status(404).json({ running: false, error: 'Server session not found or expired.' });
  }
  res.status(200).json(status);
});

app.get('/server/files/:serverId', requireSandboxSecret, validateServerIdParam, async (req, res) => {
  const files = await getChangedTxtFiles(req.params.serverId);
  if (files === null) {
    return res.status(404).json({ error: 'Server session not found or expired.' });
  }
  res.status(200).json({ files });
});

app.all('/server/proxy/:serverId', requireSandboxSecret, validateServerIdParam, (req, res) => {
  proxyToServer({ serverId: req.params.serverId, targetPath: '/', req, res });
});

app.all('/server/proxy/:serverId/*', requireSandboxSecret, validateServerIdParam, (req, res) => {
  const targetPath = '/' + (req.params[0] || '');
  proxyToServer({ serverId: req.params.serverId, targetPath, req, res });
});

const PORT = Number(process.env.PORT) || 2000;
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[CollabCode Sandbox] Running on port ${PORT} (0.0.0.0)`);
});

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
