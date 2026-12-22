export const EXT_TO_LANG = {
  js: 'javascript',
  jsx: 'react',
  ts: 'typescript',
  tsx: 'tsx',
  css: 'css',
  json: 'json',
  py: 'python',
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  java: 'java',
  txt: 'text',
};

export const NON_EXECUTABLE_LANGS = new Set(['text', 'css', 'json']);
export const REACT_ENTRY_CANDIDATES = ['app.jsx', 'app.tsx', 'main.jsx', 'main.tsx', 'index.jsx', 'index.tsx'];
export const SERVER_ENTRY_CANDIDATES = ['server.js', 'server.ts', 'app.js', 'app.ts', 'index.js', 'index.ts'];

const PREVIEW_STORAGE_PREFIX = 'collabcode:preview:';

export function detectLangFromFilename(name) {
  if (!name) return null;
  const base = name.replace(/\\/g, '/').split('/').pop();
  const parts = base.split('.');
  if (parts.length > 1) {
    const ext = parts.pop().toLowerCase();
    if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
  }
  return null;
}

export function findReactEntryFile(fileList, preferredFilename = '') {
  if (!Array.isArray(fileList) || fileList.length === 0) return null;
  if (preferredFilename) {
    const preferred = fileList.find((f) => f.filename === preferredFilename);
    if (preferred) {
      const lang = detectLangFromFilename(preferred.filename);
      if (lang === 'react' || lang === 'tsx') return preferred;
    }
  }
  return (
    fileList.find((f) => REACT_ENTRY_CANDIDATES.includes((f.filename || '').split('/').pop().toLowerCase())) ||
    fileList.find((f) => {
      const lang = detectLangFromFilename(f.filename);
      return lang === 'react' || lang === 'tsx';
    }) ||
    null
  );
}

export function formatCountdown(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec || 0));
  const mins = String(Math.floor(sec / 60)).padStart(2, '0');
  const rem = String(sec % 60).padStart(2, '0');
  return `${mins}:${rem}`;
}

// Keep user-entered preview route paths strictly scoped under the live server proxy path.
export function sanitizeServerPath(rawPath) {
  const raw = String(rawPath || '/').trim().replace(/\\/g, '/');
  const queryIdx = raw.indexOf('?');
  const pathnameRaw = queryIdx !== -1 ? raw.slice(0, queryIdx) : raw;
  const query = queryIdx !== -1 ? raw.slice(queryIdx) : '';

  const segments = pathnameRaw
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..');

  return `/${segments.join('/')}${query}`;
}

export function injectServerBridgeIntoPreview(html, liveServerUrl) {
  if (!html) return html;
  const base = (liveServerUrl || '').replace(/\/+$/, '');
  const bridgeScript = `<script>
(function () {
  var base = ${JSON.stringify(base)};
  window.__COLLABCODE_SERVER_URL__ = base;
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      try {
        var url = typeof input === 'string' ? input : (input && input.url);
        if (url && (!base || !url.startsWith(base))) {
          var apiPath = null;
          if (url.startsWith('/')) {
            apiPath = url;
          } else {
            var m = url.match(/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?(\\/.*)?$/i);
            if (m) apiPath = m[1] || '/';
          }
          if (apiPath) {
            if (!base) {
              var msg = 'No Express server is running in this room. Open server.js and click Run Server first.';
              console.error(msg);
              return Promise.resolve(
                new Response(JSON.stringify({ error: msg }), {
                  status: 503,
                  headers: { 'Content-Type': 'application/json' },
                })
              );
            }
            var rewritten = base + apiPath;
            input = typeof input === 'string' ? rewritten : new Request(rewritten, input);
          }
        }
      } catch (e) {}
      return origFetch.call(this, input, init);
    };
  }
})();
</script>`;
  if (html.includes('<div id="root"></div>')) {
    return html.replace('<div id="root"></div>', () => `<div id="root"></div>\n  ${bridgeScript}`);
  }
  return html.replace('</body>', () => `${bridgeScript}\n</body>`);
}

function previewStorageKey(roomId) {
  return `${PREVIEW_STORAGE_PREFIX}${roomId}`;
}

export function writeCachedPreview(roomId, payload) {
  if (!roomId || typeof window === 'undefined') return;
  try {
    const existing = readCachedPreview(roomId) || {};
    window.localStorage.setItem(
      previewStorageKey(roomId),
      JSON.stringify({ ...existing, ...payload, updatedAt: Date.now() })
    );
  } catch {
    // ignore storage quota errors
  }
}

export function readCachedPreview(roomId) {
  if (!roomId || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(previewStorageKey(roomId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearCachedPreview(roomId) {
  if (!roomId || typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(previewStorageKey(roomId));
  } catch {
    // ignore storage errors
  }
}

export function clearAllCachedPreviews() {
  if (typeof window === 'undefined') return;
  try {
    const keysToRemove = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(PREVIEW_STORAGE_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => window.localStorage.removeItem(k));
  } catch {
    // ignore storage errors
  }
}
