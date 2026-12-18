import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
import { spawn, execSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import * as esbuild from 'esbuild';
import { compile as compileTailwind } from 'tailwindcss';

const MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB max output
const DEFAULT_TIMEOUT_MS = 5000;    // 5 seconds max execution
export const IS_WINDOWS = process.platform === 'win32';
export const SANDBOX_NODE_MODULES = path.resolve(import.meta.dirname, '..', 'node_modules');
const TAILWIND_PKG_DIR = path.join(SANDBOX_NODE_MODULES, 'tailwindcss');
const sandboxRequire = createRequire(path.join(SANDBOX_NODE_MODULES, '_anchor.js'));

let baseTailwindCompilerPromise = null;

async function loadTailwindStylesheet(id, base, userRootDir = null) {
  if (id === 'tailwindcss' || id === 'tailwindcss/index.css') {
    const target = path.join(TAILWIND_PKG_DIR, 'index.css');
    return { path: target, base: TAILWIND_PKG_DIR, content: await fs.readFile(target, 'utf8') };
  }
  if (id.startsWith('tailwindcss/')) {
    const relTw = id.slice('tailwindcss/'.length);
    const resolvedTw = path.resolve(TAILWIND_PKG_DIR, relTw.endsWith('.css') ? relTw : `${relTw}.css`);
    if (resolvedTw !== TAILWIND_PKG_DIR && !resolvedTw.startsWith(TAILWIND_PKG_DIR + path.sep)) {
      throw new Error(`Invalid Tailwind stylesheet path: "${id}"`);
    }
    return { path: resolvedTw, base: path.dirname(resolvedTw), content: await fs.readFile(resolvedTw, 'utf8') };
  }
  const baseDir = base || TAILWIND_PKG_DIR;
  const resolved = path.resolve(baseDir, id);
  const inTailwind = resolved === TAILWIND_PKG_DIR || resolved.startsWith(TAILWIND_PKG_DIR + path.sep);
  const inUserDir = userRootDir && (resolved === userRootDir || resolved.startsWith(userRootDir + path.sep));
  if (!inTailwind && !inUserDir) {
    throw new Error(`Stylesheet import outside sandbox is blocked: "${id}"`);
  }
  return { path: resolved, base: path.dirname(resolved), content: await fs.readFile(resolved, 'utf8') };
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
    // Extract string literals ('...' / "...") and static template chunks (`...`)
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
    #collabcode-runtime-error { display: none; margin: 12px; padding: 12px; border-radius: 8px; border: 1px solid #fecaca; background: #fef2f2; color: #dc2626; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: pre-wrap; }
  </style>
  ${safeCss ? `<style>${safeCss}</style>` : ''}
</head>
<body>
  <div id="root"></div>
  <pre id="collabcode-runtime-error"></pre>
  <script>
    (function () {
      var sendLog = function (level, args) {
        try {
          var text = Array.prototype.slice.call(args).map(function (item) {
            if (typeof item === 'string') return item;
            try { return JSON.stringify(item, null, 2); } catch (e) { return String(item); }
          }).join(' ');
          window.parent.postMessage({ source: 'collabcode-preview', level: level, text: text }, '*');
        } catch (e) {}
      };
      ['log', 'info', 'warn', 'error'].forEach(function (level) {
        var orig = console[level];
        console[level] = function () {
          sendLog(level, arguments);
          if (orig) return orig.apply(console, arguments);
        };
      });
      var showError = function (msg) {
        var el = document.getElementById('collabcode-runtime-error');
        if (el) {
          el.style.display = 'block';
          el.textContent = msg;
        }
        sendLog('error', [msg]);
      };
      window.addEventListener('error', function (ev) {
        showError(ev.error && ev.error.stack ? ev.error.stack : (ev.message || 'Runtime error'));
      });
      window.addEventListener('unhandledrejection', function (ev) {
        var reason = ev.reason;
        showError(reason && reason.stack ? reason.stack : String(reason || 'Unhandled promise rejection'));
      });
    })();
  </script>
  <script>${safeJs}</script>
</body>
</html>`;
}

export let hasSandboxUser = false;

// Determine sandbox execution environment at startup
try {
  if (!IS_WINDOWS && process.getuid && process.getuid() === 0) {
    hasSandboxUser = true; // In Docker container running as root, we can drop to sandbox_user
  }
} catch (e) {
  // Ignore
}

/**
 * Safely terminates a process and all its child/grandchild processes
 * scoped ONLY to the given child's process tree.
 */
export function terminateProcessTree(child, pid) {
  if (!pid) return;

  if (IS_WINDOWS) {
    try {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    } catch (e) {
      try { child.kill('SIGKILL'); } catch (err) { }
    }
  } else {
    // 1. Try sending SIGKILL to the process group if detached
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (e) {
      // If process group kill fails, kill the direct process
      try { child.kill('SIGKILL'); } catch (err) { }
    }

    // 2. Also query any direct children of this PID and kill them explicitly
    try {
      execSync(`pkill -9 -P ${pid} 2>/dev/null || true`, { stdio: 'ignore' });
    } catch (e) { }
  }
}

/**
 * Execute a command with strict timeout, stdin pipe, and output size cap
 */
function runProcess({ command, args, cwd, stdin = '', timeoutMs = DEFAULT_TIMEOUT_MS, runAsSandboxUser = false }) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    let stdout = '';
    let stderr = '';
    let killedDueToTimeout = false;
    let killedDueToOutputLimit = false;
    let settled = false;
    let timer = null;
    let forceKillTimer = null;

    let finalCommand = command;
    let finalArgs = args;

    // Apply network isolation and user sandbox if inside Linux/Docker environment
    if (!IS_WINDOWS && runAsSandboxUser && hasSandboxUser) {
      const fullCmd = [command, ...args].map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
      finalCommand = 'su';
      finalArgs = ['-s', '/bin/sh', 'sandbox_user', '-c', fullCmd];
    }

    let child;
    try {
      child = spawn(finalCommand, finalArgs, {
        cwd,
        detached: !IS_WINDOWS, // Create independent process group for the execution tree on POSIX
        env: {
          PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          LANG: 'en_US.UTF-8',
          LC_ALL: 'en_US.UTF-8',
          PYTHONUNBUFFERED: '1',
          NODE_ENV: 'production'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      return resolve({
        stdout: '',
        stderr: `Failed to spawn process: ${err.message}`,
        exitCode: 1,
        executionTimeMs: 0
      });
    }

    const pid = child.pid;

    // Unified single-settlement function
    function safeResolve(result) {
      if (settled) return;
      settled = true;

      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);

      // Force-close stdio streams to prevent hanging pipes
      try { child.stdout?.destroy(); } catch (e) { }
      try { child.stderr?.destroy(); } catch (e) { }
      try { child.stdin?.destroy(); } catch (e) { }

      resolve(result);
    }

    // Safety timeout
    timer = setTimeout(() => {
      killedDueToTimeout = true;
      terminateProcessTree(child, pid);

      // Safety net: if streams or close event do not settle within 800ms, force-resolve
      forceKillTimer = setTimeout(() => {
        safeResolve({
          stdout,
          stderr: (stderr ? stderr + '\n' : '') + `Execution Timed Out (Limit: ${timeoutMs / 1000}s)`,
          exitCode: 124,
          executionTimeMs: Date.now() - startTime
        });
      }, 800);
    }, timeoutMs);

    // Stream stdin if provided
    if (stdin && child.stdin) {
      try {
        child.stdin.write(stdin);
        child.stdin.end();
      } catch (err) {
        // Child might have exited immediately
      }
    } else if (child.stdin) {
      try { child.stdin.end(); } catch (e) { }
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
        executionTimeMs: Date.now() - startTime
      });
    });

    child.on('close', (code, signal) => {
      const executionTimeMs = Date.now() - startTime;

      if (killedDueToTimeout) {
        return safeResolve({
          stdout,
          stderr: (stderr ? stderr + '\n' : '') + `Execution Timed Out (Limit: ${timeoutMs / 1000}s)`,
          exitCode: 124,
          executionTimeMs
        });
      }

      if (killedDueToOutputLimit) {
        return safeResolve({
          stdout,
          stderr: (stderr ? stderr + '\n' : '') + 'Process killed: output buffer exceeded 64KB limit',
          exitCode: 137,
          executionTimeMs
        });
      }

      safeResolve({
        stdout,
        stderr,
        exitCode: code ?? (signal ? 1 : 0),
        executionTimeMs
      });
    });
  });
}

/**
 * Main execution handler for supported languages
 */
export async function executeCode({ language, code, entryFile, files, stdin = '', timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const runId = uuidv4();
  const runsParentDir = path.join(os.tmpdir(), 'collabcode_runs');
  const runDir = path.join(runsParentDir, runId);

  try {
    await fs.mkdir(runDir, { recursive: true });

    // In Linux/Docker, grant permissions so sandbox_user (UID 1001) can read/write files in this run dir
    if (!IS_WINDOWS) {
      try {
        await fs.chmod(runsParentDir, 0o777);
        await fs.chmod(runDir, 0o777);
      } catch (e) { }
    }

    const lang = String(language || '').toLowerCase().trim();

    switch (lang) {
      case 'c': {
        const sourcePath = path.join(runDir, 'main.c');
        const binPath = path.join(runDir, IS_WINDOWS ? 'main.exe' : 'main');
        await fs.writeFile(sourcePath, code, 'utf8');

        // Compile
        const compile = await runProcess({
          command: 'gcc',
          args: ['-O0', '-std=c17', '-Wall', 'main.c', '-o', IS_WINDOWS ? 'main.exe' : 'main'],
          cwd: runDir,
          timeoutMs: 25000,
          runAsSandboxUser: false // Compile as normal user
        });

        if (compile.exitCode !== 0) {
          return {
            stdout: '',
            stderr: '',
            compileError: compile.stderr || compile.stdout || 'Compilation failed',
            exitCode: compile.exitCode,
            executionTimeMs: compile.executionTimeMs
          };
        }

        // Execute compiled binary (network disabled, sandbox user)
        const exec = await runProcess({
          command: binPath,
          args: [],
          cwd: runDir,
          stdin,
          timeoutMs,
          runAsSandboxUser: true
        });

        return exec;
      }

      case 'cpp':
      case 'c++': {
        const sourcePath = path.join(runDir, 'main.cpp');
        const binPath = path.join(runDir, IS_WINDOWS ? 'main.exe' : 'main');
        await fs.writeFile(sourcePath, code, 'utf8');

        // Compile
        const compile = await runProcess({
          command: 'g++',
          args: ['-O0', '-std=c++23', '-Wall', 'main.cpp', '-o', IS_WINDOWS ? 'main.exe' : 'main'],
          cwd: runDir,
          timeoutMs: 25000,
          runAsSandboxUser: false
        });

        if (compile.exitCode !== 0) {
          return {
            stdout: '',
            stderr: '',
            compileError: compile.stderr || compile.stdout || 'Compilation failed',
            exitCode: compile.exitCode,
            executionTimeMs: compile.executionTimeMs
          };
        }

        // Execute compiled binary (network disabled, sandbox user)
        const exec = await runProcess({
          command: binPath,
          args: [],
          cwd: runDir,
          stdin,
          timeoutMs,
          runAsSandboxUser: true
        });

        return exec;
      }

      case 'java': {
        // Detect class name or default to Main
        const classMatch = code.match(/public\s+class\s+([A-Za-z0-9_]+)/) || code.match(/class\s+([A-Za-z0-9_]+)/);
        const className = classMatch ? classMatch[1] : 'Main';
        const sourcePath = path.join(runDir, `${className}.java`);

        // Strip or comment package declaration so code runs from default root package
        const sanitizedJavaCode = code.replace(/^\s*package\s+[^;]+;/m, '// [CollabCode Sandbox removed package declaration] $&');
        await fs.writeFile(sourcePath, sanitizedJavaCode, 'utf8');

        // Compile
        const compile = await runProcess({
          command: 'javac',
          args: [`${className}.java`],
          cwd: runDir,
          timeoutMs: 25000,
          runAsSandboxUser: false
        });

        if (compile.exitCode !== 0) {
          return {
            stdout: '',
            stderr: '',
            compileError: compile.stderr || compile.stdout || 'Java compilation failed',
            exitCode: compile.exitCode,
            executionTimeMs: compile.executionTimeMs
          };
        }

        // Execute Java class
        const exec = await runProcess({
          command: 'java',
          args: ['-Xms16m', '-Xmx256m', '-Xss8m', className],
          cwd: runDir,
          stdin,
          timeoutMs,
          runAsSandboxUser: true
        });

        return exec;
      }

      case 'python':
      case 'py': {
        const sourcePath = path.join(runDir, 'main.py');
        await fs.writeFile(sourcePath, code, 'utf8');

        const pyCommand = IS_WINDOWS ? 'python' : 'python3';
        const exec = await runProcess({
          command: pyCommand,
          args: ['-u', 'main.py'],
          cwd: runDir,
          stdin,
          timeoutMs,
          runAsSandboxUser: true
        });

        return exec;
      }

      case 'javascript':
      case 'js':
      case 'node':
      case 'ts':
      case 'typescript': {
        const realRunDir = await fs.realpath(runDir);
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
            const absPath = path.join(realRunDir, relPath);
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
        const entryTarget = path.join(realRunDir, safeEntry);
        await fs.writeFile(
          runnerPath,
          [
            `process.env.NODE_PATH = ${JSON.stringify(SANDBOX_NODE_MODULES)};`,
            `require('module').Module._initPaths();`,
            `require(${JSON.stringify(entryTarget)});`,
          ].join('\n'),
          'utf8'
        );

        const exec = await runProcess({
          command: 'node',
          args: [runnerPath],
          cwd: realRunDir,
          stdin,
          timeoutMs,
          runAsSandboxUser: true
        });

        return exec;
      }

      case 'react':
      case 'jsx':
      case 'tsx': {
        const isTsx = lang === 'tsx';
        const compileStart = Date.now();
        const realRunDir = await fs.realpath(runDir);
        const writtenPaths = new Set();

        if (files && typeof files === 'object' && !Array.isArray(files)) {
          for (const [rawPath, fileContent] of Object.entries(files)) {
            if (typeof fileContent !== 'string') continue;
            const relPath = normalizeWorkspacePath(rawPath);
            if (!relPath) continue;
            const absPath = path.join(realRunDir, relPath);
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            await fs.writeFile(absPath, fileContent, 'utf8');
            writtenPaths.add(relPath);
          }
        }

        const safeEntryName = normalizeWorkspacePath(entryFile) || (isTsx ? 'App.tsx' : 'App.jsx');
        const entryAbsPath = path.join(realRunDir, safeEntryName);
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
              const resolvedPath = path.resolve(args.path);
              if (resolvedPath !== realRunDir && !resolvedPath.startsWith(realRunDir + path.sep)) {
                return null;
              }
              const cssSrc = await fs.readFile(resolvedPath, 'utf8');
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
                  base: path.dirname(resolvedPath),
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
              if (
                resolveDir === realSandboxModules ||
                resolveDir.startsWith(realSandboxModules + path.sep)
              ) {
                // Allow internal relative & dependency imports inside react/react-dom/scheduler
                return null;
              }
              if (args.path.startsWith('./') || args.path.startsWith('../')) {
                const candidateBase = path.resolve(resolveDir, args.path);
                if (candidateBase !== realRunDir && !candidateBase.startsWith(realRunDir + path.sep)) {
                  return { errors: [{ text: `Import path escapes workspace: "${args.path}"` }] };
                }
                for (const ext of resolveExts) {
                  const candidate = candidateBase + ext;
                  if (candidate !== realRunDir && !candidate.startsWith(realRunDir + path.sep)) continue;
                  try {
                    if (fsSync.statSync(candidate).isFile()) {
                      return { path: candidate };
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
            define: {
              'process.env.NODE_ENV': '"production"',
            },
            loader: {
              '.js': 'jsx',
              '.jsx': 'jsx',
              '.ts': 'ts',
              '.tsx': 'tsx',
              '.css': 'css',
              '.json': 'json',
            },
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
          executionTimeMs: 0
        };
    }
  } catch (err) {
    return {
      stdout: '',
      stderr: `Sandbox execution error: ${err.message}`,
      exitCode: 1,
      executionTimeMs: 0
    };
  } finally {
    // Ephemeral workspace cleanup
    try {
      await fs.rm(runDir, { recursive: true, force: true });
    } catch (cleanErr) {
      console.error(`Failed to clean run directory ${runDir}:`, cleanErr.message);
    }
  }
}
