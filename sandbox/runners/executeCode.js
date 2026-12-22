import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
import { spawn, execSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import * as esbuild from 'esbuild';
import { compile as compileTailwind } from 'tailwindcss';

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_CHILD_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per written file
const NODE_MAX_OLD_SPACE_MB = 192;

export const IS_WINDOWS = process.platform === 'win32';
export const SANDBOX_NODE_MODULES = path.resolve(import.meta.dirname, '..', 'node_modules');
const TAILWIND_PKG_DIR = path.join(SANDBOX_NODE_MODULES, 'tailwindcss');
const sandboxRequire = createRequire(path.join(SANDBOX_NODE_MODULES, '_anchor.js'));
const HAS_PRLIMIT = !IS_WINDOWS && fsSync.existsSync('/usr/bin/prlimit');

// Load isolated unprivileged UID/GID pool from /etc/passwd when running as root on Linux
function loadSandboxUidPool() {
  if (IS_WINDOWS || !process.getuid || process.getuid() !== 0) return [];
  try {
    const passwd = fsSync.readFileSync('/etc/passwd', 'utf8');
    const pool = [];
    for (const line of passwd.split('\n')) {
      const parts = line.split(':');
      if (parts.length < 4) continue;
      const username = parts[0];
      if (username === 'sandbox_user' || /^sandbox_u\d+$/.test(username)) {
        const uid = Number(parts[2]);
        const gid = Number(parts[3]);
        if (Number.isInteger(uid) && uid >= 1000 && Number.isInteger(gid) && gid >= 1000) {
          pool.push({ uid, gid, username });
        }
      }
    }
    return pool.sort((a, b) => a.uid - b.uid);
  } catch {
    return [];
  }
}

const SANDBOX_UID_POOL = loadSandboxUidPool();
const busySlotUids = new Set();
export let hasSandboxUser = SANDBOX_UID_POOL.length > 0;

export function acquireSandboxSlot() {
  if (!hasSandboxUser) {
    return { uid: null, gid: null, release: () => {} };
  }
  const free = SANDBOX_UID_POOL.find((slot) => !busySlotUids.has(slot.uid));
  if (!free) return null;

  busySlotUids.add(free.uid);
  let released = false;
  return {
    uid: free.uid,
    gid: free.gid,
    release: () => {
      if (!released) {
        released = true;
        busySlotUids.delete(free.uid);
      }
    },
  };
}

export async function chownRecursive(targetPath, uid, gid) {
  if (IS_WINDOWS || uid === null || gid === null) return;
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) return;
    await fs.chown(targetPath, uid, gid);
    if (stat.isDirectory()) {
      const entries = await fs.readdir(targetPath);
      await Promise.all(entries.map((name) => chownRecursive(path.join(targetPath, name), uid, gid)));
    }
  } catch {
    // ignore transient cleanup race
  }
}

export async function prepareIsolatedRunDir(parentName, id, slot) {
  const runsParentDir = path.join(os.tmpdir(), parentName);
  const runDir = path.join(runsParentDir, id);
  await fs.mkdir(runDir, { recursive: true });

  if (!IS_WINDOWS) {
    // Parent directory is traverse-only (0711) so tenants cannot enumerate other run UUIDs.
    await fs.chmod(runsParentDir, 0o711).catch(() => {});
    if (slot && slot.uid !== null && slot.gid !== null) {
      await fs.chown(runDir, slot.uid, slot.gid).catch(() => {});
    }
    await fs.chmod(runDir, 0o700).catch(() => {});
  }

  return runDir;
}

function isInsideDir(candidate, baseDir) {
  return candidate === baseDir || candidate.startsWith(baseDir + path.sep);
}

let baseTailwindCompilerPromise = null;

async function loadTailwindStylesheet(id, base, userRootDir = null) {
  const realTwDir = await fs.realpath(TAILWIND_PKG_DIR);
  if (id === 'tailwindcss' || id === 'tailwindcss/index.css') {
    const target = path.join(realTwDir, 'index.css');
    return { path: target, base: realTwDir, content: await fs.readFile(target, 'utf8') };
  }
  if (id.startsWith('tailwindcss/')) {
    const relTw = id.slice('tailwindcss/'.length);
    const resolvedTw = path.resolve(realTwDir, relTw.endsWith('.css') ? relTw : `${relTw}.css`);
    const realTarget = await fs.realpath(resolvedTw);
    if (!isInsideDir(realTarget, realTwDir)) {
      throw new Error(`Invalid Tailwind stylesheet path: "${id}"`);
    }
    return { path: realTarget, base: path.dirname(realTarget), content: await fs.readFile(realTarget, 'utf8') };
  }
  const baseDir = base || realTwDir;
  const resolved = path.resolve(baseDir, id);
  const realTarget = await fs.realpath(resolved);
  const inTailwind = isInsideDir(realTarget, realTwDir);
  const inUserDir = userRootDir && isInsideDir(realTarget, userRootDir);
  if (!inTailwind && !inUserDir) {
    throw new Error(`Stylesheet import outside sandbox is blocked: "${id}"`);
  }
  return { path: realTarget, base: path.dirname(realTarget), content: await fs.readFile(realTarget, 'utf8') };
}

function getBaseTailwindCompiler() {
  if (!baseTailwindCompilerPromise) {
    baseTailwindCompilerPromise = compileTailwind('@import "tailwindcss";', {
      base: TAILWIND_PKG_DIR,
      loadStylesheet: (id, base) => loadTailwindStylesheet(id, base),
    }).catch((err) => {
      baseTailwindCompilerPromise = null;
      throw err;
    });
  }
  return baseTailwindCompilerPromise;
}

function extractTailwindCandidates(sources) {
  const candidates = new Set();
  const addTokens = (chunk) => {
    if (!chunk) return;
    for (const raw of chunk.split(/\s+/)) {
      const token = raw.trim();
      if (token && token.length <= 120 && !/[<>"{}`]/.test(token)) {
        candidates.add(token);
        if (candidates.size >= 5000) return;
      }
    }
  };

  for (const src of sources) {
    if (typeof src !== 'string' || !src) continue;
    const quotedRegex = /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/g;
    let m;
    while ((m = quotedRegex.exec(src)) !== null && candidates.size < 5000) {
      addTokens(m[0].slice(1, -1));
    }
    const tplChunkRegex = /(?:`|})([^`$\\]|\\.|\$(?!\{))+/g;
    while ((m = tplChunkRegex.exec(src)) !== null && candidates.size < 5000) {
      addTokens(m[0].slice(1));
    }
  }
  return Array.from(candidates);
}

const ALLOWED_REACT_BARE_PACKAGES = new Set([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  'react-dom/server',
  'scheduler',
]);

export function normalizeWorkspacePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0') || normalized.includes(':')) {
    return null;
  }
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg === 'node_modules')) {
    return null;
  }
  return parts.join('/');
}

function buildReactPreviewHtml(bundleJs, bundleCss, tailwindCss = '') {
  const safeJs = (bundleJs || '').replace(/<\/script/gi, '<\\/script');
  const safeCss = (bundleCss || '').replace(/<\/style/gi, '<\\/style');
  const safeTailwind = (tailwindCss || '').replace(/<\/style/gi, '<\\/style');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${safeTailwind ? `<style>${safeTailwind}</style>` : ''}
  <style>
    @layer base {
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; height: 100%; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #18181b; background: #ffffff; }
      #root { min-height: 100%; }
    }
    #collabcode-runtime-error { display: none; margin: 12px; padding: 12px; border-radius: 8px; border: 1px solid #fecaca; background: #fef2f2; color: #dc2626; font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap; }
  </style>
  ${safeCss ? `<style>${safeCss}</style>` : ''}
</head>
<body>
  <div id="root"></div>
  <pre id="collabcode-runtime-error"></pre>
  <script>
    (function () {
      var showError = function (msg) {
        var el = document.getElementById('collabcode-runtime-error');
        if (el) { el.style.display = 'block'; el.textContent = msg; }
      };
      window.addEventListener('error', function (ev) {
        showError(ev.error && ev.error.stack ? ev.error.stack : (ev.message || 'Runtime error'));
      });
      window.addEventListener('unhandledrejection', function (ev) {
        var r = ev.reason;
        showError(r && r.stack ? r.stack : String(r || 'Unhandled promise rejection'));
      });
    })();
  </script>
  <script>${safeJs}</script>
</body>
</html>`;
}

export function buildLimitedCommand(command, args) {
  if (HAS_PRLIMIT) {
    return {
      command: '/usr/bin/prlimit',
      args: ['--core=0', `--fsize=${MAX_CHILD_FILE_BYTES}`, '--', command, ...args],
    };
  }
  return { command, args };
}

export function terminateProcessTree(child, pid) {
  if (!pid) return;

  if (IS_WINDOWS) {
    try {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    } catch {
      try { child.kill('SIGKILL'); } catch { }
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { }
    }
    try {
      execSync(`pkill -9 -P ${pid} 2>/dev/null || true`, { stdio: 'ignore' });
    } catch { }
  }
}

function runProcess({ command, args, cwd, stdin = '', timeoutMs = DEFAULT_TIMEOUT_MS, slot = null }) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    let stdout = '';
    let stderr = '';
    let killedDueToTimeout = false;
    let killedDueToOutputLimit = false;
    let settled = false;
    let timer = null;
    let forceKillTimer = null;

    const limited = buildLimitedCommand(command, args);
    const spawnOpts = {
      cwd,
      detached: !IS_WINDOWS,
      env: {
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        PYTHONUNBUFFERED: '1',
        NODE_ENV: 'production',
        NODE_OPTIONS: `--max-old-space-size=${NODE_MAX_OLD_SPACE_MB}`,
        TMPDIR: cwd,
        HOME: cwd,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(slot && slot.uid !== null && slot.gid !== null ? { uid: slot.uid, gid: slot.gid } : {}),
    };

    let child;
    try {
      child = spawn(limited.command, limited.args, spawnOpts);
    } catch (err) {
      return resolve({
        stdout: '',
        stderr: `Failed to spawn process: ${err.message}`,
        exitCode: 1,
        executionTimeMs: 0,
      });
    }

    const pid = child.pid;

    function safeResolve(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      try { child.stdout?.destroy(); } catch { }
      try { child.stderr?.destroy(); } catch { }
      try { child.stdin?.destroy(); } catch { }
      resolve(result);
    }

    timer = setTimeout(() => {
      killedDueToTimeout = true;
      terminateProcessTree(child, pid);
      forceKillTimer = setTimeout(() => {
        safeResolve({
          stdout,
          stderr: (stderr ? stderr + '\n' : '') + `Execution Timed Out (Limit: ${timeoutMs / 1000}s)`,
          exitCode: 124,
          executionTimeMs: Date.now() - startTime,
        });
      }, 800);
    }, timeoutMs);

    if (stdin && child.stdin) {
      try {
        child.stdin.write(stdin);
        child.stdin.end();
      } catch {
        // Child may have exited immediately
      }
    } else if (child.stdin) {
      try { child.stdin.end(); } catch { }
    }

    child.stdout.on('data', (data) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += data.toString();
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          stdout += '\n[Output truncated: Limit 64KB reached]';
          killedDueToOutputLimit = true;
          terminateProcessTree(child, pid);
        }
      }
    });

    child.stderr.on('data', (data) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += data.toString();
        if (stderr.length >= MAX_OUTPUT_BYTES) {
          stderr += '\n[Error output truncated: Limit 64KB reached]';
          killedDueToOutputLimit = true;
          terminateProcessTree(child, pid);
        }
      }
    });

    child.on('error', (err) => {
      terminateProcessTree(child, pid);
      safeResolve({
        stdout,
        stderr: stderr || err.message,
        exitCode: 1,
        executionTimeMs: Date.now() - startTime,
      });
    });

    child.on('close', (code, signal) => {
      const executionTimeMs = Date.now() - startTime;
      if (killedDueToTimeout) {
        return safeResolve({
          stdout,
          stderr: (stderr ? stderr + '\n' : '') + `Execution Timed Out (Limit: ${timeoutMs / 1000}s)`,
          exitCode: 124,
          executionTimeMs,
        });
      }
      if (killedDueToOutputLimit) {
        return safeResolve({
          stdout,
          stderr: (stderr ? stderr + '\n' : '') + 'Process killed: output buffer exceeded 64KB limit',
          exitCode: 137,
          executionTimeMs,
        });
      }
      safeResolve({
        stdout,
        stderr,
        exitCode: code ?? (signal ? 1 : 0),
        executionTimeMs,
      });
    });
  });
}

export async function executeCode({ language, code, entryFile, files, stdin = '', timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const slot = acquireSandboxSlot();
  if (!slot) {
    return {
      stdout: '',
      stderr: 'Sandbox is currently at capacity. Please retry shortly.',
      exitCode: 1,
      executionTimeMs: 0,
    };
  }

  const runId = uuidv4();
  let runDir = null;

  try {
    runDir = await prepareIsolatedRunDir('collabcode_runs', runId, slot);
    const realRunDir = await fs.realpath(runDir);
    const lang = String(language || '').toLowerCase().trim();

    switch (lang) {
      case 'c': {
        const sourcePath = path.join(realRunDir, 'main.c');
        const binName = IS_WINDOWS ? 'main.exe' : 'main';
        const binPath = path.join(realRunDir, binName);
        await fs.writeFile(sourcePath, code, 'utf8');
        await chownRecursive(realRunDir, slot.uid, slot.gid);

        // Compile as unprivileged sandbox slot UID (never as root)
        const compile = await runProcess({
          command: 'gcc',
          args: ['-O0', '-std=c17', '-Wall', 'main.c', '-o', binName],
          cwd: realRunDir,
          timeoutMs: 25000,
          slot,
        });

        if (compile.exitCode !== 0) {
          return {
            stdout: '',
            stderr: '',
            compileError: compile.stderr || compile.stdout || 'Compilation failed',
            exitCode: compile.exitCode,
            executionTimeMs: compile.executionTimeMs,
          };
        }

        return await runProcess({
          command: binPath,
          args: [],
          cwd: realRunDir,
          stdin,
          timeoutMs,
          slot,
        });
      }

      case 'cpp':
      case 'c++': {
        const sourcePath = path.join(realRunDir, 'main.cpp');
        const binName = IS_WINDOWS ? 'main.exe' : 'main';
        const binPath = path.join(realRunDir, binName);
        await fs.writeFile(sourcePath, code, 'utf8');
        await chownRecursive(realRunDir, slot.uid, slot.gid);

        // Compile as unprivileged sandbox slot UID (never as root)
        const compile = await runProcess({
          command: 'g++',
          args: ['-O0', '-std=c++23', '-Wall', 'main.cpp', '-o', binName],
          cwd: realRunDir,
          timeoutMs: 25000,
          slot,
        });

        if (compile.exitCode !== 0) {
          return {
            stdout: '',
            stderr: '',
            compileError: compile.stderr || compile.stdout || 'Compilation failed',
            exitCode: compile.exitCode,
            executionTimeMs: compile.executionTimeMs,
          };
        }

        return await runProcess({
          command: binPath,
          args: [],
          cwd: realRunDir,
          stdin,
          timeoutMs,
          slot,
        });
      }

      case 'java': {
        const classMatch = code.match(/public\s+class\s+([A-Za-z0-9_]+)/) || code.match(/class\s+([A-Za-z0-9_]+)/);
        const className = classMatch ? classMatch[1] : 'Main';
        const sourcePath = path.join(realRunDir, `${className}.java`);
        const sanitizedJavaCode = code.replace(/^\s*package\s+[^;]+;/m, '// [CollabCode Sandbox removed package declaration] $&');
        await fs.writeFile(sourcePath, sanitizedJavaCode, 'utf8');
        await chownRecursive(realRunDir, slot.uid, slot.gid);

        // Compile as unprivileged sandbox slot UID (never as root)
        const compile = await runProcess({
          command: 'javac',
          args: [`${className}.java`],
          cwd: realRunDir,
          timeoutMs: 25000,
          slot,
        });

        if (compile.exitCode !== 0) {
          return {
            stdout: '',
            stderr: '',
            compileError: compile.stderr || compile.stdout || 'Java compilation failed',
            exitCode: compile.exitCode,
            executionTimeMs: compile.executionTimeMs,
          };
        }

        return await runProcess({
          command: 'java',
          args: ['-Xms16m', '-Xmx256m', '-Xss8m', className],
          cwd: realRunDir,
          stdin,
          timeoutMs,
          slot,
        });
      }

      case 'python':
      case 'py': {
        const sourcePath = path.join(realRunDir, 'main.py');
        await fs.writeFile(sourcePath, code, 'utf8');
        await chownRecursive(realRunDir, slot.uid, slot.gid);

        const pyCommand = IS_WINDOWS ? 'python' : 'python3';
        return await runProcess({
          command: pyCommand,
          args: ['-u', 'main.py'],
          cwd: realRunDir,
          stdin,
          timeoutMs,
          slot,
        });
      }

      case 'javascript':
      case 'js':
      case 'node':
      case 'ts':
      case 'typescript': {
        const defaultName = (lang === 'ts' || lang === 'typescript') ? 'main.ts' : 'main.js';
        const safeEntry = normalizeWorkspacePath(entryFile) || defaultName;
        const rawEntries = new Map();

        if (files && typeof files === 'object' && !Array.isArray(files)) {
          for (const [rawPath, fileContent] of Object.entries(files)) {
            if (typeof fileContent !== 'string') continue;
            const rel = normalizeWorkspacePath(rawPath);
            if (rel) rawEntries.set(rel, fileContent);
          }
        }
        rawEntries.set(safeEntry, code);

        const compileStart = Date.now();
        try {
          for (const [relPath, fileContent] of rawEntries.entries()) {
            const absPath = path.resolve(realRunDir, relPath);
            if (!isInsideDir(absPath, realRunDir)) continue;
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            const ext = path.extname(relPath).toLowerCase();
            if (ext === '.js' || ext === '.mjs' || ext === '.ts') {
              const transformed = await esbuild.transform(fileContent, {
                loader: ext === '.ts' ? 'ts' : 'js',
                format: 'cjs',
                target: 'node22',
                sourcefile: relPath,
              });
              await fs.writeFile(absPath, transformed.code, 'utf8');
            } else {
              await fs.writeFile(absPath, fileContent, 'utf8');
            }
          }
        } catch (compileErr) {
          const msg = Array.isArray(compileErr?.errors) && compileErr.errors.length > 0
            ? compileErr.errors.map((e) => {
              const loc = e.location ? `${e.location.file}:${e.location.line}:${e.location.column}: ` : '';
              return `${loc}${e.text}`;
            }).join('\n')
            : (compileErr?.message || 'Compilation failed');
          return {
            stdout: '',
            stderr: '',
            compileError: msg,
            exitCode: 1,
            executionTimeMs: Date.now() - compileStart,
          };
        }

        const runnerPath = path.join(realRunDir, '_collabcode_node_runner.cjs');
        const entryTarget = path.resolve(realRunDir, safeEntry);
        await fs.writeFile(
          runnerPath,
          [
            `process.env.NODE_PATH = ${JSON.stringify(SANDBOX_NODE_MODULES)};`,
            `require('module').Module._initPaths();`,
            `require(${JSON.stringify(entryTarget)});`,
          ].join('\n'),
          'utf8'
        );
        await chownRecursive(realRunDir, slot.uid, slot.gid);

        return await runProcess({
          command: 'node',
          args: [runnerPath],
          cwd: realRunDir,
          stdin,
          timeoutMs,
          slot,
        });
      }

      case 'react':
      case 'jsx':
      case 'tsx': {
        const isTsx = lang === 'tsx';
        const compileStart = Date.now();
        const writtenPaths = new Set();

        if (files && typeof files === 'object' && !Array.isArray(files)) {
          for (const [rawPath, fileContent] of Object.entries(files)) {
            if (typeof fileContent !== 'string') continue;
            const relPath = normalizeWorkspacePath(rawPath);
            if (!relPath) continue;
            const absPath = path.resolve(realRunDir, relPath);
            if (!isInsideDir(absPath, realRunDir)) continue;
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            await fs.writeFile(absPath, fileContent, 'utf8');
            writtenPaths.add(relPath);
          }
        }

        const safeEntryName = normalizeWorkspacePath(entryFile) || (isTsx ? 'App.tsx' : 'App.jsx');
        const entryAbsPath = path.resolve(realRunDir, safeEntryName);
        if (!isInsideDir(entryAbsPath, realRunDir)) {
          return { stdout: '', stderr: 'Invalid entry file path.', exitCode: 1, executionTimeMs: 0 };
        }
        await fs.mkdir(path.dirname(entryAbsPath), { recursive: true });
        await fs.writeFile(entryAbsPath, code, 'utf8');
        writtenPaths.add(safeEntryName);

        const userCallsCreateRoot = /\bcreateRoot\s*\(|\bReactDOM\s*\.\s*render\s*\(/.test(code);
        const previewEntryPath = path.join(realRunDir, '_collabcode_preview_entry.jsx');
        const importSpecifier = './' + safeEntryName;

        const previewEntryCode = userCallsCreateRoot
          ? `import ${JSON.stringify(importSpecifier)};\n`
          : [
            `import * as Entry from ${JSON.stringify(importSpecifier)};`,
            `import React from 'react';`,
            `import { createRoot } from 'react-dom/client';`,
            `class PreviewErrorBoundary extends React.Component {`,
            `  constructor(props) { super(props); this.state = { error: null }; }`,
            `  static getDerivedStateFromError(error) { return { error }; }`,
            `  render() {`,
            `    if (this.state.error) {`,
            `      return React.createElement('pre', { style: { color: '#dc2626', background: '#fef2f2', padding: '12px', borderRadius: '8px', border: '1px solid #fecaca', whiteSpace: 'pre-wrap' } }, this.state.error.stack || this.state.error.message || String(this.state.error));`,
            `    }`,
            `    return this.props.children;`,
            `  }`,
            `}`,
            `const RootComp = Entry['default'] !== undefined ? Entry['default'] : Entry['App'];`,
            `const mountEl = typeof document !== 'undefined' ? document.getElementById('root') : null;`,
            `if (mountEl) {`,
            `  if (React.isValidElement(RootComp)) {`,
            `    createRoot(mountEl).render(React.createElement(PreviewErrorBoundary, null, RootComp));`,
            `  } else if (typeof RootComp === 'function') {`,
            `    createRoot(mountEl).render(React.createElement(PreviewErrorBoundary, null, React.createElement(RootComp)));`,
            `  }`,
            `}`,
          ].join('\n');

        await fs.writeFile(previewEntryPath, previewEntryCode, 'utf8');

        const realSandboxModules = fsSync.existsSync(SANDBOX_NODE_MODULES)
          ? fsSync.realpathSync(SANDBOX_NODE_MODULES)
          : SANDBOX_NODE_MODULES;

        const sourceTexts = [code];
        if (files && typeof files === 'object' && !Array.isArray(files)) {
          for (const content of Object.values(files)) {
            if (typeof content === 'string') sourceTexts.push(content);
          }
        }
        const tailwindCandidates = extractTailwindCandidates(sourceTexts);
        let customTailwindLoaded = false;

        const resolveExts = ['', '.jsx', '.tsx', '.js', '.ts', '.css', '.json', '/index.jsx', '/index.tsx', '/index.js', '/index.ts'];
        const sandboxResolverPlugin = {
          name: 'collabcode-sandbox-resolver',
          setup(build) {
            build.onLoad({ filter: /\.css$/ }, async (args) => {
              let realCssPath;
              try {
                realCssPath = await fs.realpath(args.path);
              } catch {
                return null;
              }
              if (!isInsideDir(realCssPath, realRunDir)) {
                return null;
              }
              const cssSrc = await fs.readFile(realCssPath, 'utf8');
              if (!/@import\s+["']tailwindcss|@tailwind\b|@apply\b|@theme\b/.test(cssSrc)) {
                return null;
              }
              let normalizedCss = cssSrc;
              if (/@tailwind\b/.test(normalizedCss)) {
                let insertedImport = false;
                normalizedCss = normalizedCss.replace(
                  /@tailwind\s+(?:base|components|utilities)\s*;?/g,
                  () => {
                    if (insertedImport) return '';
                    insertedImport = true;
                    return '@import "tailwindcss";';
                  }
                );
              }
              try {
                const compiled = await compileTailwind(normalizedCss, {
                  base: path.dirname(realCssPath),
                  loadStylesheet: (id, base) => loadTailwindStylesheet(id, base, realRunDir),
                });
                customTailwindLoaded = true;
                return { contents: compiled.build(tailwindCandidates), loader: 'css' };
              } catch (twErr) {
                return { errors: [{ text: twErr?.message || 'Tailwind CSS compilation failed' }] };
              }
            });

            build.onResolve({ filter: /.*/ }, (args) => {
              if (args.kind === 'entry-point') {
                return { path: previewEntryPath };
              }
              const resolveDir = args.resolveDir || realRunDir;
              if (isInsideDir(resolveDir, realSandboxModules)) {
                return null;
              }
              if (args.path.startsWith('./') || args.path.startsWith('../')) {
                const candidateBase = path.resolve(resolveDir, args.path);
                if (!isInsideDir(candidateBase, realRunDir)) {
                  return { errors: [{ text: `Import path escapes workspace: "${args.path}"` }] };
                }
                for (const ext of resolveExts) {
                  const candidate = candidateBase + ext;
                  if (!isInsideDir(candidate, realRunDir)) continue;
                  try {
                    const realCandidate = fsSync.realpathSync(candidate);
                    if (isInsideDir(realCandidate, realRunDir) && fsSync.statSync(realCandidate).isFile()) {
                      return { path: realCandidate };
                    }
                  } catch {
                    // try next extension
                  }
                }
                return { errors: [{ text: `Cannot find module "${args.path}" in room files.` }] };
              }
              if (path.isAbsolute(args.path)) {
                return { errors: [{ text: `Absolute imports are not supported: "${args.path}"` }] };
              }
              if (ALLOWED_REACT_BARE_PACKAGES.has(args.path)) {
                try {
                  return { path: sandboxRequire.resolve(args.path) };
                } catch (resErr) {
                  return { errors: [{ text: `Failed to resolve "${args.path}": ${resErr.message}` }] };
                }
              }
              return { errors: [{ text: `Package "${args.path}" is not installed in the React sandbox.` }] };
            });
          },
        };

        let bundleResult;
        try {
          bundleResult = await esbuild.build({
            logLevel: 'silent',
            entryPoints: [previewEntryPath],
            bundle: true,
            write: false,
            minify: true,
            format: 'iife',
            platform: 'browser',
            jsx: 'automatic',
            jsxImportSource: 'react',
            outdir: realRunDir,
            define: { 'process.env.NODE_ENV': '"production"' },
            loader: { '.js': 'jsx', '.jsx': 'jsx', '.ts': 'ts', '.tsx': 'tsx', '.css': 'css', '.json': 'json' },
            plugins: [sandboxResolverPlugin],
          });
        } catch (compileErr) {
          const msg = Array.isArray(compileErr?.errors) && compileErr.errors.length > 0
            ? compileErr.errors.map((e) => {
              const fileLabel = e.location?.file ? path.relative(realRunDir, e.location.file).replace(/\\/g, '/') : '';
              const loc = e.location ? `${fileLabel}:${e.location.line}:${e.location.column}: ` : '';
              return `${loc}${e.text}`;
            }).join('\n')
            : (compileErr?.message || 'React compilation failed');
          return {
            stdout: '',
            stderr: '',
            compileError: msg,
            exitCode: 1,
            executionTimeMs: Date.now() - compileStart,
          };
        }

        let bundleJs = '';
        let bundleCss = '';
        for (const out of bundleResult.outputFiles || []) {
          if (out.path.endsWith('.css')) bundleCss += out.text;
          else if (out.path.endsWith('.js')) bundleJs += out.text;
        }

        let tailwindCss = '';
        if (!customTailwindLoaded && tailwindCandidates.length > 0) {
          const twCompiler = await getBaseTailwindCompiler();
          tailwindCss = twCompiler.build(tailwindCandidates);
        }

        const elapsed = Date.now() - compileStart;
        const previewHtml = buildReactPreviewHtml(bundleJs, bundleCss, tailwindCss);
        return {
          isReactPreview: true,
          previewHtml,
          stdout: `React app bundled (${writtenPaths.size} ${writtenPaths.size === 1 ? 'file' : 'files'}) in ${elapsed}ms.`,
          stderr: '',
          exitCode: 0,
          executionTimeMs: elapsed,
        };
      }

      default:
        return {
          stdout: '',
          stderr: `Unsupported language: '${language}'. Supported languages: c, cpp, java, python, javascript, react.`,
          exitCode: 1,
          executionTimeMs: 0,
        };
    }
  } catch (err) {
    return {
      stdout: '',
      stderr: `Sandbox execution error: ${err.message}`,
      exitCode: 1,
      executionTimeMs: 0,
    };
  } finally {
    if (runDir) {
      await fs.rm(runDir, { recursive: true, force: true }).catch((cleanErr) => {
        console.error(`Failed to clean run directory ${runDir}:`, cleanErr.message);
      });
    }
    slot.release();
  }
}
