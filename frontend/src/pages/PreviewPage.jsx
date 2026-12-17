import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { useUser } from '@clerk/clerk-react';
import {
  ChevronLeft,
  ExternalLink,
  Globe,
  Lock,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { fetchRoomById } from '@/services/roomsApi';
import { fetchFiles } from '@/services/filesApi';
import { executeCode, fetchActiveServer, resolveLiveServerUrl } from '@/services/executionApi';
import { useChatSocket } from '@/hooks/useChatSocket';
import { useVisibilityPolling } from '@/hooks/useVisibilityPolling';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import {
  detectLangFromFilename,
  findReactEntryFile,
  formatCountdown,
  injectServerBridgeIntoPreview,
  readCachedPreview,
  writeCachedPreview,
} from '@/utils/previewHelpers';

export default function PreviewPage() {
  const { roomId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const { user, isLoaded } = useUser();

  const initialCache = useMemo(() => readCachedPreview(roomId), [roomId]);
  const navState = location.state || {};

  const [checkingAccess, setCheckingAccess] = useState(true);
  const [hasAccess, setHasAccess] = useState(false);
  const [room, setRoom] = useState(null);
  const [files, setFiles] = useState([]);
  const [entryFileName, setEntryFileName] = useState(
    navState.entryFile || initialCache?.entryFile || ''
  );
  const [previewHtml, setPreviewHtml] = useState(
    navState.previewHtml || initialCache?.previewHtml || ''
  );
  const [previewMode, setPreviewMode] = useState(() => {
    const modeParam = searchParams.get('mode');
    if (modeParam === 'server' || modeParam === 'react') return modeParam;
    return navState.previewMode || initialCache?.previewMode || 'react';
  });
  const [serverState, setServerState] = useState(navState.serverState || null);
  const [serverRemainingSec, setServerRemainingSec] = useState(() =>
    navState.serverState?.running && navState.serverState?.expiresAt
      ? Math.max(0, Math.floor((navState.serverState.expiresAt - Date.now()) / 1000))
      : 0
  );
  const [serverPreviewPath, setServerPreviewPath] = useState(
    navState.serverPreviewPath || initialCache?.serverPreviewPath || '/'
  );
  const [previewRunKey, setPreviewRunKey] = useState(0);
  const [serverPreviewKey, setServerPreviewKey] = useState(0);
  const [building, setBuilding] = useState(false);
  const [buildError, setBuildError] = useState('');
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleLogs, setConsoleLogs] = useState([]);

  const previewIframeRef = useRef(null);
  const autoBuildTriggeredRef = useRef(false);
  const previewHtmlRef = useRef(previewHtml);
  previewHtmlRef.current = previewHtml;
  const entryFileNameRef = useRef(entryFileName);
  entryFileNameRef.current = entryFileName;
  const buildFromRoomFilesRef = useRef(null);
  const requestedServerMode = searchParams.get('mode') === 'server';

  // Redirect unauthenticated visitors back to landing
  useEffect(() => {
    if (isLoaded && !user) {
      window.location.href = '/?redirect_url=' + encodeURIComponent(window.location.pathname + window.location.search);
    }
  }, [isLoaded, user]);

  // Verify room access
  useEffect(() => {
    if (!isLoaded || !user || !roomId) return;
    let active = true;

    (async () => {
      try {
        const roomData = await fetchRoomById(roomId, user.id);
        if (!active) return;
        setRoom(roomData);
        const allowed = Boolean(
          roomData &&
            (roomData.ownerId === user.id ||
              roomData.collaborators?.some(
                (c) => (typeof c === 'string' ? c : c.userId) === user.id
              ))
        );
        setHasAccess(allowed);
      } catch (err) {
        if (!active) return;
        if (err?.response?.status === 403 && err?.response?.data?.room) {
          setRoom(err.response.data.room);
        } else {
          setRoom(null);
        }
        setHasAccess(false);
      } finally {
        if (active) setCheckingAccess(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [isLoaded, user, roomId]);

  const syncActiveServer = useCallback(async () => {
    if (!roomId || !hasAccess) return;
    try {
      const data = await fetchActiveServer(roomId);
      if (data?.running) {
        setServerState(data);
        setServerRemainingSec(Math.max(0, Math.floor((data.expiresAt - Date.now()) / 1000)));
      } else {
        setServerState((prev) => (prev ? { ...prev, running: false } : null));
        setServerRemainingSec(0);
      }
    } catch {
      // ignore poll error
    }
  }, [roomId, hasAccess]);

  const buildFromRoomFiles = useCallback(
    async (explicitFiles, preferredEntry) => {
      if (!roomId) return;
      setBuilding(true);
      setBuildError('');
      try {
        const roomFileList = explicitFiles || (await fetchFiles(roomId));
        setFiles(roomFileList);

        const target = findReactEntryFile(roomFileList, preferredEntry || entryFileName);
        if (!target) {
          setBuildError('No React (.jsx or .tsx) file found in this room.');
          return;
        }

        const filesMap = {};
        for (const f of roomFileList) {
          filesMap[f.filename] = f.content || '';
        }

        const result = await executeCode({
          roomId,
          language: detectLangFromFilename(target.filename),
          entryFile: target.filename,
          code: target.content || '',
          files: filesMap,
          stdin: '',
          broadcast: false,
        });

        if (result?.compileError) {
          setBuildError(result.compileError);
          return;
        }

        if (result?.isReactPreview && result?.previewHtml) {
          setEntryFileName(target.filename);
          setPreviewHtml(result.previewHtml);
          if (!requestedServerMode) {
            setPreviewMode('react');
          }
          setConsoleLogs([]);
          setPreviewRunKey((k) => k + 1);
          writeCachedPreview(roomId, {
            previewHtml: result.previewHtml,
            entryFile: target.filename,
            ...(!requestedServerMode ? { previewMode: 'react' } : {}),
          });
        } else if (result?.stderr) {
          setBuildError(result.stderr);
        }
      } catch (err) {
        setBuildError(err.response?.data?.error || err.message || 'Failed to build React preview.');
      } finally {
        setBuilding(false);
      }
    },
    [roomId, entryFileName, requestedServerMode]
  );

  buildFromRoomFilesRef.current = buildFromRoomFiles;

  // Load room files & active server once access is granted
  useEffect(() => {
    if (!hasAccess || !roomId) return;
    let active = true;

    (async () => {
      try {
        const [fetchedFiles, srv] = await Promise.all([
          fetchFiles(roomId),
          fetchActiveServer(roomId).catch(() => null),
        ]);
        if (!active) return;

        setFiles(fetchedFiles);
        if (srv?.running) {
          setServerState(srv);
          setServerRemainingSec(Math.max(0, Math.floor((srv.expiresAt - Date.now()) / 1000)));
        }

        const currentEntry = entryFileNameRef.current;
        const reactEntry = findReactEntryFile(fetchedFiles, currentEntry);
        if (reactEntry && !currentEntry) {
          setEntryFileName(reactEntry.filename);
        }

        // If we don't have cached HTML yet (e.g. fresh tab / F5), build React preview in background
        if (!previewHtmlRef.current && reactEntry && !autoBuildTriggeredRef.current) {
          autoBuildTriggeredRef.current = true;
          await buildFromRoomFilesRef.current?.(fetchedFiles, reactEntry.filename);
        } else if (!previewHtmlRef.current && srv?.running) {
          setPreviewMode('server');
        }
      } catch (err) {
        console.error('Failed to load preview resources:', err);
      }
    })();

    return () => {
      active = false;
    };
  }, [hasAccess, roomId, requestedServerMode]);

  useVisibilityPolling(syncActiveServer, 3000, {
    enabled: Boolean(hasAccess && serverState?.running),
    immediate: false,
    focusCooldownMs: 2000,
  });

  useEffect(() => {
    if (!serverState?.running || !serverState?.expiresAt) {
      setServerRemainingSec(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.floor((serverState.expiresAt - Date.now()) / 1000));
      setServerRemainingSec(rem);
      if (rem <= 0) {
        setServerState((prev) => (prev ? { ...prev, running: false } : null));
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [serverState?.running, serverState?.expiresAt]);

  const displayName = useMemo(() => {
    if (!user) return 'Viewer';
    return user.fullName || user.firstName || user.username || 'User';
  }, [user]);

  const handleRemoteCodeOutput = useCallback(
    (data) => {
      if (!data) return;
      if (data.compileError) {
        setBuildError(data.compileError);
        return;
      }
      if (data.isReactPreview && data.previewHtml) {
        setBuildError('');
        setPreviewHtml(data.previewHtml);
        setPreviewMode('react');
        setConsoleLogs([]);
        setPreviewRunKey((k) => k + 1);
        writeCachedPreview(roomId, { previewHtml: data.previewHtml, previewMode: 'react' });
      }
    },
    [roomId]
  );

  const handleServerStatus = useCallback((data) => {
    if (!data) return;
    if (data.running) {
      setServerState(data);
      setServerRemainingSec(Math.max(0, Math.floor((data.expiresAt - Date.now()) / 1000)));
    } else {
      setServerState((prev) => (prev ? { ...prev, ...data, running: false } : null));
      setServerRemainingSec(0);
    }
  }, []);

  useChatSocket(hasAccess ? roomId : null, displayName, user?.id, {
    onCodeOutput: handleRemoteCodeOutput,
    onServerStatus: handleServerStatus,
  });

  // Capture console logs/errors from sandboxed preview iframe
  useEffect(() => {
    const onMessage = (event) => {
      if (!previewIframeRef.current || event.source !== previewIframeRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== 'collabcode-preview') return;
      setConsoleLogs((prev) => [...prev.slice(-99), { level: msg.level || 'log', text: msg.text || '', ts: Date.now() }]);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const liveServerUrl = useMemo(() => {
    if (!serverState?.running || !serverState?.livePath) return '';
    return resolveLiveServerUrl(serverState.livePath);
  }, [serverState?.running, serverState?.livePath]);

  const effectivePreviewHtml = useMemo(
    () => injectServerBridgeIntoPreview(previewHtml, liveServerUrl),
    [previewHtml, liveServerUrl]
  );

  const errorCount = useMemo(
    () => consoleLogs.filter((entry) => entry.level === 'error').length,
    [consoleLogs]
  );

  const switchMode = (nextMode) => {
    setPreviewMode(nextMode);
    setSearchParams(nextMode === 'server' ? { mode: 'server' } : {}, { replace: true });
    writeCachedPreview(roomId, { previewMode: nextMode });
  };

  if (!isLoaded || checkingAccess) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f3f3f5] text-[#262626]">
        <div className="flex flex-col items-center gap-3">
          <div className="h-10 w-10 animate-spin rounded-full border-4 border-[#262626] border-t-transparent" />
          <p className="text-sm text-[#525252]">Loading preview...</p>
        </div>
      </div>
    );
  }

  if (!room || !hasAccess) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f3f3f5] p-4">
        <Card className="max-w-md w-full p-8 text-center">
          <div className="w-14 h-14 rounded-full bg-[#fef2f2] border border-[#fecaca] flex items-center justify-center mx-auto mb-5 text-[#dc2626]">
            <Lock className="w-7 h-7" />
          </div>
          <h2 className="text-xl font-bold text-[#262626] mb-2">
            {room ? 'Access Required' : 'Room Not Found'}
          </h2>
          <p className="text-sm text-[#525252] mb-6">
            {room
              ? 'You must be an approved collaborator in this room to view its live preview.'
              : 'This room could not be found or may have been deleted.'}
          </p>
          <div className="flex flex-col gap-2">
            <Link to={`/editor/${roomId}`} className="w-full block">
              <Button variant="primary" className="w-full">Go to Editor</Button>
            </Link>
            <Link to="/dashboard" className="w-full block">
              <Button variant="outline" className="w-full">Back to Dashboard</Button>
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const hasReactApp = Boolean(previewHtml || findReactEntryFile(files, entryFileName));
  const normalizedServerPath = serverPreviewPath.startsWith('/') ? serverPreviewPath : `/${serverPreviewPath}`;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#ffffff] text-[#262626] overflow-hidden">
      {/* Slim Browser-Style Top Bar */}
      <header className="h-12 shrink-0 px-4 bg-[#f7f7f8] border-b border-[#dfdfe4] flex items-center gap-3">
        <Link
          to={`/editor/${roomId}`}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#ffffff] border border-[#d4d4d8] hover:bg-[#ececef] text-xs font-medium text-[#262626] transition-colors"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          Back to Editor
        </Link>

        <div className="hidden sm:flex items-center gap-2 text-xs text-[#525252]">
          <span className="font-semibold text-[#262626] truncate max-w-[140px]">
            {room.name || 'Preview'}
          </span>
          {previewMode === 'react' && entryFileName && (
            <span className="px-2 py-0.5 rounded bg-[#ececef] font-mono text-[11px] text-[#262626]">
              {entryFileName}
            </span>
          )}
        </div>

        {/* Mode Switcher */}
        {(hasReactApp || serverState?.running) && (
          <div className="flex items-center gap-1 bg-[#ececef] p-0.5 rounded-lg">
            {hasReactApp && (
              <button
                type="button"
                onClick={() => switchMode('react')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  previewMode === 'react'
                    ? 'bg-[#262626] text-white'
                    : 'text-[#525252] hover:text-[#262626]'
                }`}
              >
                React App
              </button>
            )}
            {serverState?.running && (
              <button
                type="button"
                onClick={() => switchMode('server')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  previewMode === 'server'
                    ? 'bg-[#262626] text-white'
                    : 'text-[#525252] hover:text-[#262626]'
                }`}
              >
                Express Route
              </button>
            )}
          </div>
        )}

        {/* Express URL Bar */}
        {previewMode === 'server' && liveServerUrl && (
          <div className="flex items-center gap-1.5 flex-1 max-w-md">
            <Globe className="w-3.5 h-3.5 text-[#737373] shrink-0" />
            <input
              type="text"
              value={serverPreviewPath}
              onChange={(e) => {
                setServerPreviewPath(e.target.value);
                writeCachedPreview(roomId, { serverPreviewPath: e.target.value });
              }}
              onKeyDown={(e) => e.key === 'Enter' && setServerPreviewKey((k) => k + 1)}
              placeholder="/"
              className="flex-1 bg-[#ffffff] border border-[#d4d4d8] rounded-lg px-2.5 py-1 font-mono text-xs text-[#262626] outline-none focus:border-[#262626]"
            />
            <button
              type="button"
              onClick={() => setServerPreviewKey((k) => k + 1)}
              className="px-2.5 py-1 rounded-lg bg-[#ffffff] border border-[#d4d4d8] hover:bg-[#ececef] text-xs font-medium text-[#262626] cursor-pointer"
            >
              Load
            </button>
          </div>
        )}

        <div className="ml-auto flex items-center gap-2">
          {serverState?.running && (
            <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#ecfdf5] border border-[#a7f3d0] text-[11px] font-mono text-[#166534]">
              <span className="w-1.5 h-1.5 rounded-full bg-[#16a34a] animate-pulse" />
              {serverState.entryFile} · {formatCountdown(serverRemainingSec)}
            </span>
          )}

          <button
            type="button"
            onClick={() => {
              if (previewMode === 'server') {
                setServerPreviewKey((k) => k + 1);
              } else {
                buildFromRoomFiles();
              }
            }}
            disabled={building}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#ffffff] border border-[#d4d4d8] hover:bg-[#ececef] text-xs font-medium text-[#262626] cursor-pointer disabled:opacity-50"
            title={previewMode === 'server' ? 'Reload Express route' : 'Rebuild React app from saved room files'}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${building ? 'animate-spin' : ''}`} />
            {building ? 'Building...' : previewMode === 'server' ? 'Reload' : 'Rebuild'}
          </button>

          {previewMode === 'react' && (
            <button
              type="button"
              onClick={() => setConsoleOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium cursor-pointer ${
                errorCount > 0
                  ? 'bg-[#fef2f2] border-[#fecaca] text-[#dc2626]'
                  : consoleOpen
                    ? 'bg-[#262626] border-[#262626] text-white'
                    : 'bg-[#ffffff] border-[#d4d4d8] hover:bg-[#ececef] text-[#262626]'
              }`}
              title="Toggle runtime console"
            >
              <Terminal className="w-3.5 h-3.5" />
              Console{consoleLogs.length > 0 ? ` (${consoleLogs.length})` : ''}
            </button>
          )}

          {previewMode === 'server' && liveServerUrl && (
            <a
              href={`${liveServerUrl}${normalizedServerPath}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#ffffff] border border-[#d4d4d8] hover:bg-[#ececef] text-xs font-medium text-[#262626]"
              title="Open Express route in new browser tab"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open Route
            </a>
          )}
        </div>
      </header>

      {/* Compile Error Banner */}
      {buildError && (
        <div className="shrink-0 px-4 py-3 bg-[#fef2f2] border-b border-[#fecaca] text-[#dc2626] font-mono text-xs flex items-start justify-between gap-4">
          <pre className="whitespace-pre-wrap flex-1">{buildError}</pre>
          <button
            type="button"
            onClick={() => setBuildError('')}
            className="text-[#dc2626] hover:opacity-75 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Full-Viewport Preview Area */}
      <main className="flex-1 relative bg-[#ffffff] overflow-hidden">
        {previewMode === 'server' && liveServerUrl ? (
          <iframe
            key={`srv-full-${serverPreviewKey}-${liveServerUrl}`}
            title="Express Server Full Preview"
            sandbox="allow-scripts allow-forms"
            src={`${liveServerUrl}${normalizedServerPath}`}
            className="w-full h-full border-0 bg-[#ffffff]"
          />
        ) : effectivePreviewHtml ? (
          <iframe
            ref={previewIframeRef}
            key={`react-full-${previewRunKey}-${liveServerUrl}`}
            title="React Full Page Preview"
            sandbox="allow-scripts allow-forms"
            srcDoc={effectivePreviewHtml}
            className="w-full h-full border-0 bg-[#ffffff]"
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-center bg-[#f7f7f8]">
            <p className="text-sm text-[#525252]">
              {building
                ? 'Bundling React app in sandbox...'
                : 'No React preview built or Express server running yet.'}
            </p>
            <div className="flex items-center gap-2">
              {hasReactApp && !building && (
                <Button size="sm" onClick={() => buildFromRoomFiles()}>
                  Build React Preview
                </Button>
              )}
              <Link to={`/editor/${roomId}`}>
                <Button variant="secondary" size="sm">Back to Editor</Button>
              </Link>
            </div>
          </div>
        )}
      </main>

      {/* Optional Collapsible Runtime Console */}
      {consoleOpen && (
        <section className="h-44 shrink-0 bg-[#f7f7f8] border-t border-[#dfdfe4] flex flex-col">
          <div className="px-4 py-1.5 bg-[#ececef] border-b border-[#dcdce0] flex items-center justify-between text-xs">
            <span className="font-semibold text-[#262626] uppercase tracking-wider">Preview Console</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConsoleLogs([])}
                className="text-[#525252] hover:text-[#262626] cursor-pointer"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => setConsoleOpen(false)}
                className="text-[#525252] hover:text-[#262626] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-3 font-mono text-xs space-y-1">
            {consoleLogs.length === 0 ? (
              <p className="text-[#9a9aa0] italic">No console logs or runtime errors yet.</p>
            ) : (
              consoleLogs.map((entry, idx) => (
                <div
                  key={`${entry.ts}-${idx}`}
                  className={`whitespace-pre-wrap ${
                    entry.level === 'error'
                      ? 'text-[#dc2626]'
                      : entry.level === 'warn'
                        ? 'text-[#b45309]'
                        : 'text-[#262626]'
                  }`}
                >
                  [{entry.level}] {entry.text}
                </div>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
}
