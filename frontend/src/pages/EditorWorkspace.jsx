import Editor from '@monaco-editor/react';
import * as Y from 'yjs';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUser, useClerk } from '@clerk/clerk-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { MonacoBinding } from '../y-monaco-local.js';
import {
  Play,
  MessageSquare,
  Send,
  Users,
  LogOut,
  ChevronLeft,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Lock,
  Clock,
  FileCode,
  Plus,
  Trash2,
  Edit2,
  FileText,
  Folder,
  Server,
  Square,
  Globe,
  Eye
} from 'lucide-react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { useYjsRoom } from '@/hooks/useYjsRoom';
import { useChatSocket } from '@/hooks/useChatSocket';
import { useVisibilityPolling } from '@/hooks/useVisibilityPolling';
import { getLanguageOption, LANGUAGE_OPTIONS, getLanguageBoilerplate } from '@/utils/languages';
import {
  detectLangFromFilename,
  findReactEntryFile,
  formatCountdown,
  NON_EXECUTABLE_LANGS,
  REACT_ENTRY_CANDIDATES,
  readCachedPreview,
  SERVER_ENTRY_CANDIDATES,
  writeCachedPreview,
} from '@/utils/previewHelpers';
import {
  executeCode,
  fetchActiveServer,
  requestRunningServer,
  startServer,
  stopServer,
} from '@/services/executionApi';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';

import {
  fetchRoomRequests,
  approveJoinRequest,
  rejectJoinRequest,
  fetchRoomById,
  fetchMyRequests,
  createJoinRequest,
  cancelJoinRequest,
  removeCollaborator,
  setCollaboratorMuted
} from '@/services/roomsApi';

import {
  fetchFiles,
  createFile,
  updateFile,
  deleteFile,
} from '@/services/filesApi';

function getExpandedFolderPatch(filenames) {
  const patch = {};
  for (const name of filenames) {
    if (!name || !name.includes('/')) continue;
    const segs = name.split('/');
    segs.pop();
    let acc = '';
    for (const seg of segs) {
      acc = acc ? `${acc}/${seg}` : seg;
      patch[acc] = false;
    }
  }
  return patch;
}

const COLORS = ['#262626', '#525252', '#16a34a', '#d97706', '#dc2626'];

function isServerEntryCode(code) {
  return /\.\s*listen\s*\(|createServer\s*\(/.test(code || '');
}

function buildFileTree(fileList) {
  const root = { name: '', path: '', folders: new Map(), files: [] };
  for (const file of fileList || []) {
    const cleaned = String(file.filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length <= 1) {
      root.files.push({ ...file, displayName: cleaned || file.filename });
      continue;
    }
    let node = root;
    let accum = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      accum = accum ? `${accum}/${seg}` : seg;
      if (!node.folders.has(seg)) {
        node.folders.set(seg, { name: seg, path: accum, folders: new Map(), files: [] });
      }
      node = node.folders.get(seg);
    }
    node.files.push({ ...file, displayName: parts[parts.length - 1] });
  }
  return root;
}

function getMonacoLanguage(lang, filename) {
  const lowerName = (filename || '').toLowerCase();
  if (lang === 'tsx' || lowerName.endsWith('.tsx')) return 'typescript';
  if (lang === 'typescript' || lowerName.endsWith('.ts')) return 'typescript';
  const map = {
    js: 'javascript',
    javascript: 'javascript',
    jsx: 'javascript',
    react: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    typescript: 'typescript',
    css: 'css',
    json: 'json',
    py: 'python',
    python: 'python',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    java: 'java',
    text: 'plaintext',
    txt: 'plaintext',
    plaintext: 'plaintext',
  };
  return map[lang] || 'javascript';
}

export default function EditorWorkspace() {
  const { user, isLoaded } = useUser();
  const { signOut } = useClerk();
  const { roomId } = useParams();
  const navigate = useNavigate();

  // 1. Auth Guard: Redirect to landing if not logged in
  useEffect(() => {
    if (isLoaded && !user) {
      window.location.href = '/?redirect_url=' + encodeURIComponent(window.location.pathname);
    }
  }, [isLoaded, user]);

  // Access check & room states
  const [room, setRoom] = useState(null);
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [hasAccess, setHasAccess] = useState(false);
  const [myRequest, setMyRequest] = useState(null);
  const [isSendingRequest, setIsSendingRequest] = useState(false);
  const [requestError, setRequestError] = useState('');
  const [isMuted, setIsMuted] = useState(false);
  const [removedInfo, setRemovedInfo] = useState({ isRemoved: false, hostName: '' });
  const [actionLoading, setActionLoading] = useState(false);

  // Multi-File State
  const [files, setFiles] = useState([]);
  const [activeFileId, setActiveFileId] = useState(null);
  const [showNewFileModal, setShowNewFileModal] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [creatingFile, setCreatingFile] = useState(false);
  const [fileCreateError, setFileCreateError] = useState('');
  const [fileToDelete, setFileToDelete] = useState(null);
  const [showRenameFileModal, setShowRenameFileModal] = useState(false);
  const [fileToRename, setFileToRename] = useState(null);
  const [renameFileName, setRenameFileName] = useState('');
  const [renamingFile, setRenamingFile] = useState(false);
  const [fileRenameError, setFileRenameError] = useState('');

  // Workspace, editor & chat states
  const [output, setOutput] = useState('');
  const [outputErr, setOutputErr] = useState('');
  const [previewHtml, setPreviewHtml] = useState(() => readCachedPreview(roomId)?.previewHtml || '');
  const [bottomHeight, setBottomHeight] = useState(140);
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const [isDraggingBottom, setIsDraggingBottom] = useState(false);
  const [serverState, setServerState] = useState(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverRemainingSec, setServerRemainingSec] = useState(0);
  const [serverReqMethod, setServerReqMethod] = useState('GET');
  const [serverReqPath, setServerReqPath] = useState('/');
  const [serverReqBody, setServerReqBody] = useState('');
  const [serverResp, setServerResp] = useState(null);
  const [serverTesting, setServerTesting] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState({});
  const [stdin, setStdin] = useState('');
  const [activeTab, setActiveTab] = useState('output');
  const [running, setRunning] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState(null);
  const [chatInput, setChatInput] = useState('');
  const [awareUsers, setAwareUsers] = useState([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [isSyncing, setIsSyncing] = useState(true);
  const [showPending, setShowPending] = useState(false);
  const [pendingRequests, setPendingRequests] = useState([]);
  const [showRemoveModal, setShowRemoveModal] = useState(false);
  const [selectedCollaborator, setSelectedCollaborator] = useState(null);

  // Active File Reference
  const activeFile = useMemo(() => {
    if (!files || files.length === 0) return null;
    return files.find(f => f.id === activeFileId) || files[0];
  }, [files, activeFileId]);

  const activeLanguage = useMemo(() => {
    return detectLangFromFilename(activeFile?.filename);
  }, [activeFile?.filename]);

  const hasReactProjectFile = useMemo(() => Boolean(findReactEntryFile(files)), [files]);

  // Component Refs
  const editorRef = useRef(null);
  const monacoNsRef = useRef(null);
  const bindingRef = useRef(null);
  const modelRef = useRef(null);
  const hydratedDocRef = useRef(null);
  const chatEndRef = useRef(null);
  const chatContainerRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const saveTimerRef = useRef(null);
  const saveClearTimerRef = useRef(null);
  const yTextObserverRef = useRef(null);
  const accessPollInFlightRef = useRef(false);
  const requestsInFlightRef = useRef(false);
  const workspaceRef = useRef(null);
  const lastExpandedBottomHeightRef = useRef(140);
  const bottomDragCleanupRef = useRef(null);
  const requestRefreshTimerRef = useRef(null);
  const previewDirtyRef = useRef(false);
  const lastPreviewEntryRef = useRef(readCachedPreview(roomId)?.entryFile || '');

  const openBottomTab = useCallback((tab) => {
    setActiveTab(tab);
    setBottomCollapsed(false);
  }, []);

  const toggleBottomCollapsed = useCallback(() => {
    if (bottomCollapsed) {
      setBottomCollapsed(false);
      setBottomHeight((h) => (h < 72 ? lastExpandedBottomHeightRef.current : h));
      return;
    }
    lastExpandedBottomHeightRef.current = bottomHeight >= 72 ? bottomHeight : 140;
    setBottomCollapsed(true);
  }, [bottomCollapsed, bottomHeight]);

  // Drag the separator above the bottom panel to resize vertically or collapse it down.
  const handleBottomDragStart = useCallback((e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();

    bottomDragCleanupRef.current?.();

    const startY = e.clientY;
    const startHeight = bottomCollapsed ? 0 : bottomHeight;
    setIsDraggingBottom(true);
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const handlePointerMove = (moveEvent) => {
      const deltaY = startY - moveEvent.clientY;
      const rawHeight = startHeight + deltaY;
      const workspaceHeight = workspaceRef.current?.clientHeight || window.innerHeight;
      const maxBottomHeight = Math.max(180, workspaceHeight - 180);

      if (rawHeight < 48) {
        setBottomCollapsed(true);
        return;
      }

      const clamped = Math.min(maxBottomHeight, Math.max(72, Math.round(rawHeight)));
      setBottomCollapsed(false);
      setBottomHeight(clamped);
      lastExpandedBottomHeightRef.current = clamped;
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setIsDraggingBottom(false);
      bottomDragCleanupRef.current = null;
    };

    bottomDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }, [bottomCollapsed, bottomHeight]);

  // Track chat scroll position
  const handleChatScroll = useCallback((e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    isNearBottomRef.current = scrollHeight - scrollTop - clientHeight <= 100;
  }, []);

  // Helper to check if a collaborator is muted
  const isUserMuted = useCallback((targetUserId) => {
    if (!targetUserId) return false;
    if (targetUserId === user?.id && isMuted) return true;
    const aware = awareUsers.find(u => u.userId === targetUserId);
    if (aware && aware.muted === true) return true;
    if (room?.collaborators && Array.isArray(room.collaborators)) {
      const match = room.collaborators.find(c => {
        const cId = typeof c === 'string' ? c : c.userId;
        return cId === targetUserId;
      });
      if (match && typeof match === 'object' && match.muted === true) {
        return true;
      }
    }
    return false;
  }, [room?.collaborators, user?.id, isMuted, awareUsers]);

  // 2. Access Check: Verify permissions
  useEffect(() => {
    if (!isLoaded || !user || !roomId) return;

    let active = true;

    const checkAccess = async () => {
      // Retry up to 3 times with backoff if room is not immediately found right after creation
      let roomData = null;

      for (let attempt = 1; attempt <= 3; attempt++) {
        if (!active) return;
        try {
          roomData = await fetchRoomById(roomId, user.id);
          if (roomData) break;
        } catch (err) {
          // If 403 returned, room exists and user requires join approval
          if (err?.response?.status === 403 && err?.response?.data?.room) {
            roomData = err.response.data.room;
            break;
          }
          if (attempt < 3) {
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
          }
        }
      }

      if (!active) return;

      if (!roomData) {
        setRoom(null);
        setCheckingAccess(false);
        return;
      }

      setRoom(roomData);

      const isCollaborator = roomData.ownerId === user.id ||
        roomData.collaborators?.some(collaborator =>
          (typeof collaborator === 'string' ? collaborator : collaborator.userId) === user.id
        );

      if (isCollaborator) {
        setHasAccess(true);
        setCheckingAccess(false);
        const myCollab = roomData.collaborators?.find(c =>
          (typeof c === 'string' ? c : c.userId) === user.id
        );
        if (myCollab && typeof myCollab === 'object' && myCollab.muted === true) {
          setIsMuted(true);
        } else {
          setIsMuted(false);
        }
      } else {
        // Fetch user's requests safely
        try {
          const myRequests = await fetchMyRequests(user.id);
          if (!active) return;

          const pendingReq = myRequests.find(r => r.roomId === roomId && r.status === 'pending');
          setMyRequest(pendingReq || null);
        } catch (reqErr) {
          console.warn('Failed to fetch pending requests:', reqErr);
        }
        setHasAccess(false);
        setCheckingAccess(false);
      }
    };

    checkAccess();

    return () => {
      active = false;
    };
  }, [isLoaded, user?.id, roomId]);

  // 3. Polling: Auto-transition when approved by host (10s while tab visible)
  const checkPendingAccess = useCallback(async () => {
    if (!user?.id || !roomId || accessPollInFlightRef.current) return;
    accessPollInFlightRef.current = true;
    try {
      const roomData = await fetchRoomById(roomId, user.id);
      if (roomData) {
        const isCollaborator = roomData.ownerId === user.id ||
          roomData.collaborators?.some(collaborator =>
            (typeof collaborator === 'string' ? collaborator : collaborator.userId) === user.id
          );
        if (isCollaborator) {
          setRoom(roomData);
          setHasAccess(true);
        }
      }
    } catch (err) {
      if (err?.response?.status !== 403) {
        console.error('Polling room status failed:', err);
      }
    } finally {
      accessPollInFlightRef.current = false;
    }
  }, [user?.id, roomId]);

  useVisibilityPolling(checkPendingAccess, 10000, {
    enabled: Boolean(!hasAccess && user && roomId && myRequest && !removedInfo.isRemoved),
    immediate: false,
    focusCooldownMs: 4000,
  });

  const handleSendRequest = async () => {
    if (!user || !room) return;
    try {
      setIsSendingRequest(true);
      setRequestError('');
      const reqId = await createJoinRequest(user, room);
      setMyRequest({
        id: reqId,
        roomId: room.id,
        roomName: room.name,
        roomLanguage: room.language || 'javascript',
        roomOwner: room.ownerId,
        roomOwnerName: room.ownerName || null,
        userId: user.id,
        userName: user.fullName,
        status: 'pending',
        createdAt: Date.now()
      });
    } catch (err) {
      console.error('Failed to create join request:', err);
      setRequestError('Failed to send join request. Please try again.');
    } finally {
      setIsSendingRequest(false);
    }
  };

  const handleCancelRequest = async () => {
    if (!myRequest) return;
    try {
      setIsSendingRequest(true);
      await cancelJoinRequest(myRequest.id, user.id);
      setMyRequest(null);
    } catch (err) {
      console.error('Failed to cancel request:', err);
      setRequestError('Failed to cancel request. Please try again.');
    } finally {
      setIsSendingRequest(false);
    }
  };

  const loadPendingRequests = useCallback(async () => {
    if (!user?.id || !roomId || requestsInFlightRef.current) return;
    requestsInFlightRef.current = true;
    try {
      const requests = await fetchRoomRequests(roomId, user.id);
      setPendingRequests(requests);
    } catch (err) {
      console.error('Failed to load requests:', err);
    } finally {
      requestsInFlightRef.current = false;
    }
  }, [roomId, user?.id]);

  const handleRequestUpdated = useCallback(() => {
    if (!user?.id || !room || room.ownerId !== user.id || !hasAccess || removedInfo.isRemoved) return;
    if (requestRefreshTimerRef.current) clearTimeout(requestRefreshTimerRef.current);
    requestRefreshTimerRef.current = setTimeout(() => {
      loadPendingRequests();
    }, 400);
  }, [user?.id, room, hasAccess, removedInfo.isRemoved, loadPendingRequests]);

  // Real-time socket callbacks
  const handleMemberUpdated = useCallback(({ roomId: eventRoomId, collaborator }) => {
    if ((eventRoomId && eventRoomId !== roomId) || !collaborator) return;
    setRoom(prev => {
      if (!prev) return prev;
      const currentCollaborators = Array.isArray(prev.collaborators) ? prev.collaborators : [];
      let found = false;
      const updated = currentCollaborators.map(c => {
        const cId = typeof c === 'string' ? c : c.userId;
        if (cId === collaborator.userId) {
          found = true;
          return { ...(typeof c === 'object' ? c : { userId: cId }), ...collaborator };
        }
        return typeof c === 'object' ? c : { userId: c };
      });
      if (!found) {
        updated.push({ ...collaborator });
      }
      return {
        ...prev,
        collaborators: updated
      };
    });

    setAwareUsers(prev => prev.map(u => u.userId === collaborator.userId ? { ...u, muted: collaborator.muted === true } : u));

    if (collaborator.userId === user?.id) {
      const muted = collaborator.muted === true;
      setIsMuted(muted);
      if (editorRef.current) {
        editorRef.current.updateOptions({
          readOnly: muted,
          domReadOnly: muted,
        });
      }
    }
  }, [roomId, user?.id]);

  const handleMemberRemoved = useCallback(({ roomId: eventRoomId, userId: removedUserId }) => {
    if (eventRoomId && eventRoomId !== roomId) return;
    setRoom(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        collaborators: (prev.collaborators || []).filter(c =>
          (typeof c === 'string' ? c : c.userId) !== removedUserId
        )
      };
    });
    setAwareUsers(prev => prev.filter(u => u.userId !== removedUserId));
  }, [roomId]);

  const handleRoomRemoved = useCallback((data) => {
    if (data?.roomId && data.roomId !== roomId) return;
    const hostName = data?.hostName || room?.ownerName || 'Host';
    setRemovedInfo({
      isRemoved: true,
      hostName,
    });
    setHasAccess(false);
    setIsMuted(false);
  }, [roomId, room?.ownerName]);

  // Host action: Toggle Mute / Unmute
  const handleToggleMute = async (targetUserId, muteStatus) => {
    if (!user || !roomId || actionLoading) return;
    try {
      setActionLoading(true);
      await setCollaboratorMuted(roomId, targetUserId, muteStatus, user.id);
      setRoom(prev => {
        if (!prev) return prev;
        const currentCollaborators = Array.isArray(prev.collaborators) ? prev.collaborators : [];
        let found = false;
        const updated = currentCollaborators.map(c => {
          const cId = typeof c === 'string' ? c : c.userId;
          if (cId === targetUserId) {
            found = true;
            return { ...(typeof c === 'object' ? c : { userId: cId }), muted: muteStatus, mutedReason: muteStatus ? 'host' : null };
          }
          return typeof c === 'object' ? c : { userId: c };
        });
        if (!found) {
          updated.push({ userId: targetUserId, muted: muteStatus, mutedReason: muteStatus ? 'host' : null });
        }
        return {
          ...prev,
          collaborators: updated
        };
      });
      setAwareUsers(prev => prev.map(u => u.userId === targetUserId ? { ...u, muted: muteStatus } : u));
    } catch (err) {
      console.error('Failed to toggle mute status:', err);
    } finally {
      setActionLoading(false);
    }
  };

  // Host action: Remove collaborator from room
  const handleRemoveCollaborator = async () => {
    if (!selectedCollaborator || !user || !roomId || actionLoading) return;
    try {
      setActionLoading(true);
      await removeCollaborator(
        roomId,
        selectedCollaborator.userId,
        user.id,
      );
      setRoom(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          collaborators: (prev.collaborators || []).filter(c =>
            (typeof c === 'string' ? c : c.userId) !== selectedCollaborator.userId
          )
        };
      });
      setAwareUsers(prev => prev.filter(u => u.userId !== selectedCollaborator.userId));
      setShowRemoveModal(false);
      setSelectedCollaborator(null);
    } catch (err) {
      console.error('Failed to remove collaborator:', err);
    } finally {
      setActionLoading(false);
    }
  };

  const { doc, provider, sources, langs, synced } = useYjsRoom(
    hasAccess && !removedInfo.isRemoved ? roomId : null
  );

  // Stable Naming from Clerk
  const displayName = useMemo(() => {
    if (!isLoaded) return 'Connecting...';
    if (user) {
      return user.fullName || user.firstName || user.username || 'User';
    }
    return 'Authenticating...';
  }, [user, isLoaded]);

  // Stable Color based on name hash
  const userColor = useMemo(() => {
    if (displayName === 'Connecting...' || displayName === 'Authenticating...') return COLORS[0];
    let hash = 0;
    for (let i = 0; i < displayName.length; i++) {
      hash = displayName.charCodeAt(i) + ((hash << 5) - hash);
    }
    return COLORS[Math.abs(hash) % COLORS.length];
  }, [displayName]);

  const applyExecutionResult = useCallback((data, entryFilename = '') => {
    if (!data) return;
    if (data.compileError) {
      openBottomTab('output');
      setOutput('');
      setOutputErr(`[Compilation Error]\n${data.compileError}`);
      return;
    }

    if (data.isReactPreview && data.previewHtml) {
      const resolvedEntry = entryFilename || lastPreviewEntryRef.current || '';
      if (resolvedEntry) lastPreviewEntryRef.current = resolvedEntry;
      previewDirtyRef.current = false;
      setPreviewHtml(data.previewHtml);
      writeCachedPreview(roomId, {
        previewHtml: data.previewHtml,
        ...(resolvedEntry ? { entryFile: resolvedEntry } : {}),
        previewMode: 'react',
      });
      openBottomTab('output');
      setOutput(data.stdout || 'React app bundled cleanly.');
      setOutputErr('');
      return;
    }

    openBottomTab('output');
    const timeInfo = data.executionTimeMs !== undefined
      ? `\n\n[Process completed in ${data.executionTimeMs}ms with exit code ${data.exitCode}]`
      : '';
    setOutput((data.stdout || '') + (data.stdout ? '' : 'Program finished with no output.') + timeInfo);
    setOutputErr(data.stderr || '');
  }, [roomId, openBottomTab]);

  const handleServerStatusEvent = useCallback((data) => {
    if (!data) return;
    if (data.running) {
      setServerState(data);
      setServerRemainingSec(Math.max(0, Math.floor((data.expiresAt - Date.now()) / 1000)));
    } else {
      setServerState((prev) => {
        if (!prev && !data.stopReason) return null;
        return {
          ...(prev || {}),
          ...data,
          running: false,
        };
      });
      setServerRemainingSec(0);
    }
  }, []);

  // Handle execution output broadcasted from any collaborator in the room
  const handleRemoteCodeOutput = useCallback((data) => {
    applyExecutionResult(data);
  }, [applyExecutionResult]);

  // Sync .txt files created or updated by the running Node/Express server into room sidebar & Yjs
  const handleFilesSynced = useCallback((payload) => {
    if (!payload || (payload.roomId && payload.roomId !== roomId) || !Array.isArray(payload.files) || payload.files.length === 0) {
      return;
    }

    setFiles((prev) => {
      const next = [...prev];
      for (const incoming of payload.files) {
        if (!incoming?.id) continue;
        const idx = next.findIndex((f) => f.id === incoming.id || f.filename === incoming.filename);
        if (idx >= 0) {
          next[idx] = { ...next[idx], ...incoming };
        } else {
          next.push(incoming);
        }
      }
      return next;
    });

    const folderExpansions = getExpandedFolderPatch(payload.files.map((f) => f?.filename));
    if (Object.keys(folderExpansions).length > 0) {
      setCollapsedFolders((prev) => ({ ...prev, ...folderExpansions }));
    }

    if (doc && langs) {
      doc.transact(() => {
        for (const incoming of payload.files) {
          if (!incoming?.id) continue;
          langs.set(incoming.id, incoming.language || 'text');
          if (incoming.serverSyncedAt) {
            langs.set(`__srv_sync_${incoming.id}`, incoming.serverSyncedAt);
          }
          const t = doc.getText(incoming.id);
          const nextContent = typeof incoming.content === 'string' ? incoming.content : '';
          if (t.toString() !== nextContent) {
            if (t.length > 0) t.delete(0, t.length);
            if (nextContent) t.insert(0, nextContent);
          }
        }
      }, 'server-sync');
    }
  }, [roomId, doc, langs]);

  const handleFileCreated = useCallback((payload) => {
    const incoming = payload?.file;
    if (!incoming?.id || (payload.roomId && payload.roomId !== roomId)) return;

    setFiles((prev) => {
      if (prev.some((f) => f.id === incoming.id || f.filename === incoming.filename)) {
        return prev.map((f) => (f.id === incoming.id ? { ...f, ...incoming } : f));
      }
      return [...prev, incoming];
    });

    const folderPatch = getExpandedFolderPatch([incoming.filename]);
    if (Object.keys(folderPatch).length > 0) {
      setCollapsedFolders((prev) => ({ ...prev, ...folderPatch }));
    }

    if (doc && langs) {
      doc.transact(() => {
        if (!langs.has(incoming.id)) {
          langs.set(incoming.id, incoming.language || detectLangFromFilename(incoming.filename) || 'javascript');
        }
      }, 'server-sync');
    }
  }, [roomId, doc, langs]);

  const handleFileUpdated = useCallback((payload) => {
    const updated = payload?.file;
    if (!updated?.id || (payload.roomId && payload.roomId !== roomId)) return;

    setFiles((prev) => prev.map((f) => (f.id === updated.id ? { ...f, ...updated } : f)));

    const folderPatch = getExpandedFolderPatch([updated.filename]);
    if (Object.keys(folderPatch).length > 0) {
      setCollapsedFolders((prev) => ({ ...prev, ...folderPatch }));
    }

    if (doc && langs && updated.language) {
      doc.transact(() => {
        langs.set(updated.id, updated.language);
      }, 'server-sync');
    }

    if (activeFileId === updated.id && modelRef.current && monacoNsRef.current) {
      const nextLang = getMonacoLanguage(updated.language || detectLangFromFilename(updated.filename), updated.filename);
      monacoNsRef.current.editor.setModelLanguage(modelRef.current, nextLang);
    }
  }, [roomId, doc, langs, activeFileId]);

  const handleFileDeleted = useCallback((payload) => {
    const deletedId = payload?.fileId;
    if (!deletedId || (payload.roomId && payload.roomId !== roomId)) return;

    setFiles((prev) => {
      const remaining = prev.filter((f) => f.id !== deletedId);
      setActiveFileId((currId) => (currId === deletedId ? (remaining[0]?.id || null) : currId));
      return remaining;
    });

    if (activeFileId === deletedId && saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      setIsSaving(false);
    }
  }, [roomId, activeFileId]);

  const { peerCount, messages, sendMessage } = useChatSocket(
    hasAccess && !removedInfo.isRemoved ? roomId : null,
    displayName,
    user?.id,
    {
      onMemberUpdated: handleMemberUpdated,
      onMemberRemoved: handleMemberRemoved,
      onRoomRemoved: handleRoomRemoved,
      onCodeOutput: handleRemoteCodeOutput,
      onRequestUpdated: handleRequestUpdated,
      onServerStatus: handleServerStatusEvent,
      onFilesSynced: handleFilesSynced,
      onFileCreated: handleFileCreated,
      onFileUpdated: handleFileUpdated,
      onFileDeleted: handleFileDeleted,
    }
  );

  // Sync active server state on join/reload and while running (for live logs & 10-min TTL)
  const syncActiveServer = useCallback(async () => {
    if (!roomId || !hasAccess || removedInfo.isRemoved) return;
    try {
      const data = await fetchActiveServer(roomId);
      if (data?.running) {
        setServerState(data);
        setServerRemainingSec(Math.max(0, Math.floor((data.expiresAt - Date.now()) / 1000)));
      } else {
        setServerState((prev) => (prev ? { ...prev, ...data, running: false } : null));
        setServerRemainingSec(0);
      }
    } catch {
      // ignore transient server poll failures
    }
  }, [roomId, hasAccess, removedInfo.isRemoved]);

  useEffect(() => {
    if (hasAccess && !removedInfo.isRemoved) {
      syncActiveServer();
    }
  }, [hasAccess, removedInfo.isRemoved, syncActiveServer]);

  useVisibilityPolling(
    syncActiveServer,
    3000,
    { enabled: Boolean(hasAccess && !removedInfo.isRemoved && serverState?.running), immediate: false, focusCooldownMs: 2000 }
  );

  useEffect(() => {
    if (!serverState?.running || !serverState?.expiresAt) {
      setServerRemainingSec(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.floor((serverState.expiresAt - Date.now()) / 1000));
      setServerRemainingSec(rem);
      if (rem <= 0) {
        setServerState((prev) => (prev ? { ...prev, running: false, stopReason: 'expired' } : null));
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [serverState?.running, serverState?.expiresAt]);

  // Auto-scroll chat to bottom when messages update
  useEffect(() => {
    if (!chatOpen || !chatContainerRef.current) return;
    const container = chatContainerRef.current;
    const lastMsg = messages[messages.length - 1];
    const isOwnMessage = lastMsg && lastMsg.user === displayName;

    if (isNearBottomRef.current || isOwnMessage) {
      requestAnimationFrame(() => {
        if (container) {
          container.scrollTop = container.scrollHeight;
        }
      });
    }
  }, [messages, chatOpen, displayName]);

  const handleSendMessage = () => {
    if (!chatInput.trim()) return;
    isNearBottomRef.current = true;
    sendMessage(chatInput);
    setChatInput('');
  };

  // Hydration of Multi-Files from Firestore & Yjs
  useEffect(() => {
    if (!synced || !doc || !sources || !langs || !roomId) return;

    if (hydratedDocRef.current === doc) {
      setIsSyncing(false);
      return;
    }

    (async () => {
      try {
        const fetchedFiles = await fetchFiles(roomId);
        setFiles(fetchedFiles);

        if (fetchedFiles.length > 0) {
          setActiveFileId(prevId => {
            if (prevId && fetchedFiles.some(f => f.id === prevId)) return prevId;
            return fetchedFiles[0].id;
          });
        }

        doc.transact(() => {
          const serverSeeded = Boolean(langs.get('__seeded'));
          fetchedFiles.forEach(file => {
            const t = doc.getText(file.id);
            const lastSyncedAt = langs.get(`__srv_sync_${file.id}`) || 0;
            if (file.serverSyncedAt && file.serverSyncedAt > lastSyncedAt) {
              if (t.toString() !== (file.content || '')) {
                if (t.length > 0) t.delete(0, t.length);
                if (file.content) t.insert(0, file.content);
              }
              langs.set(`__srv_sync_${file.id}`, file.serverSyncedAt);
            } else if (!serverSeeded && t.length === 0 && file.content) {
              t.insert(0, file.content);
            }
            if (!langs.has(file.id)) {
              langs.set(file.id, file.language || detectLangFromFilename(file.filename) || 'javascript');
            }
          });
        }, 'server-sync');

        hydratedDocRef.current = doc;
        setIsSyncing(false);
      } catch (e) {
        console.warn('Hydration failed:', e.message);
        setIsSyncing(false);
      }
    })();
  }, [doc, sources, langs, roomId, synced]);

  // Bind Editor to the currently Active File
  const bindActiveFile = useCallback((editor, monacoNs, file) => {
    if (!editor || !monacoNs || !doc || !provider || !file) return;

    bindingRef.current?.destroy();
    if (yTextObserverRef.current) {
      const { ytext, observer } = yTextObserverRef.current;
      ytext.unobserve(observer);
      yTextObserverRef.current = null;
    }

    const ytext = doc.getText(file.id);
    const lang = file.language || langs?.get(file.id) || detectLangFromFilename(file.filename) || 'javascript';
    const uri = monacoNs.Uri.parse(`file:///${roomId}/${file.id}/${file.filename}`);

    const monacoLang = getMonacoLanguage(lang, file.filename);

    let model = monacoNs.editor.getModel(uri);
    if (!model) {
      model = monacoNs.editor.createModel(
        ytext.toString(),
        monacoLang,
        uri
      );
      model.setEOL(monacoNs.editor.EndOfLineSequence.LF);
    } else {
      monacoNs.editor.setModelLanguage(model, monacoLang);
    }

    modelRef.current = model;
    editor.setModel(model);

    editor.updateOptions({
      readOnly: isMuted,
      domReadOnly: isMuted,
    });

    const binding = new MonacoBinding(
      monacoNs,
      ytext,
      model,
      new Set([editor]),
      provider.awareness
    );

    const onYTextChange = (event, transaction) => {
      previewDirtyRef.current = true;
      if (transaction.local && transaction.origin !== 'server-sync') {
        setIsSaving(true);
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          updateFile(file.id, roomId, { content: ytext.toString() }).then(() => {
            setIsSaving(false);
            setLastSaved(new Date());
            if (saveClearTimerRef.current) clearTimeout(saveClearTimerRef.current);
            saveClearTimerRef.current = setTimeout(() => setLastSaved(null), 2500);
          }).catch(err => {
            console.error('Autosave failed:', err);
            setIsSaving(false);
          });
        }, 4000);
      }
    };
    ytext.observe(onYTextChange);
    yTextObserverRef.current = { ytext, observer: onYTextChange };

    bindingRef.current = binding;
  }, [doc, provider, langs, roomId, isMuted]);

  // Re-bind when active file, editor or doc changes
  useEffect(() => {
    if (editorRef.current && monacoNsRef.current && activeFile) {
      bindActiveFile(editorRef.current, monacoNsRef.current, activeFile);
    }
  }, [activeFile?.id, bindActiveFile]);

  const handleEditorBeforeMount = (monacoNs) => {
    monacoNs.editor.defineTheme('collabcode-black', {
      base: 'vs-dark',
      inherit: true,
      rules: [],
      colors: {
        'editor.background': '#000000',
        'editorGutter.background': '#000000',
        'editorLineNumber.foreground': '#6e7681',
        'editorLineNumber.activeForeground': '#e4e4e7',
        'editor.lineHighlightBackground': '#111113',
        'editorCursor.foreground': '#ffffff',
        'editorWidget.background': '#111113',
        'editorWidget.border': '#27272a',
      },
    });
  };

  // Mount editor handler
  const handleEditorMount = (editor, monacoNs) => {
    editorRef.current = editor;
    monacoNsRef.current = monacoNs;

    const tsDefaults = monacoNs.languages?.typescript;
    if (tsDefaults) {
      const jsxOptions = {
        allowJs: true,
        allowNonTsExtensions: true,
        jsx: tsDefaults.JsxEmit?.ReactJSX ?? 4,
      };
      tsDefaults.javascriptDefaults?.setCompilerOptions({
        ...tsDefaults.javascriptDefaults.getCompilerOptions(),
        ...jsxOptions,
      });
      tsDefaults.typescriptDefaults?.setCompilerOptions({
        ...tsDefaults.typescriptDefaults.getCompilerOptions(),
        ...jsxOptions,
      });
    }

    if (activeFile) {
      bindActiveFile(editor, monacoNs, activeFile);
    }
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (bindingRef.current) {
        bindingRef.current.destroy();
        bindingRef.current = null;
      }
      if (yTextObserverRef.current) {
        const { ytext, observer } = yTextObserverRef.current;
        ytext.unobserve(observer);
        yTextObserverRef.current = null;
      }
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
      }
      if (saveClearTimerRef.current) {
        clearTimeout(saveClearTimerRef.current);
      }
      if (requestRefreshTimerRef.current) {
        clearTimeout(requestRefreshTimerRef.current);
      }
      bottomDragCleanupRef.current?.();
      if (modelRef.current) {
        modelRef.current.dispose();
        modelRef.current = null;
      }
    };
  }, [roomId]);



  // Create New File
  const handleCreateFile = async (e) => {
    e?.preventDefault();
    if (!roomId) return;

    const cleanName = newFileName.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanName) {
      setFileCreateError('Please enter a filename.');
      return;
    }

    const baseName = cleanName.split('/').pop() || '';
    const parts = baseName.split('.');
    if (parts.length < 2 || !parts[parts.length - 1].trim()) {
      setFileCreateError('Please include a valid file extension (e.g. App.jsx, routes/users.js, notes.txt).');
      return;
    }

    const chosenLang = detectLangFromFilename(cleanName);
    if (!chosenLang) {
      setFileCreateError(`Extension .${parts[parts.length - 1]} is not supported.`);
      return;
    }

    setCreatingFile(true);
    setFileCreateError('');

    try {
      const initialTemplate = getLanguageBoilerplate(chosenLang);
      const newFile = await createFile({
        roomId,
        filename: cleanName,
        language: chosenLang,
        content: initialTemplate,
      });

      // Update local state (deduplicated in case room:file-created arrived first)
      setFiles(prev => (prev.some(f => f.id === newFile.id) ? prev : [...prev, newFile]));
      setActiveFileId(newFile.id);
      const folderPatch = getExpandedFolderPatch([cleanName]);
      if (Object.keys(folderPatch).length > 0) {
        setCollapsedFolders((prev) => ({ ...prev, ...folderPatch }));
      }

      // Initialize in Yjs doc only if server did not already seed it
      if (doc && langs) {
        doc.transact(() => {
          langs.set(newFile.id, chosenLang);
          const t = doc.getText(newFile.id);
          if (!langs.get('__seeded') && t.length === 0 && initialTemplate) {
            t.insert(0, initialTemplate);
          }
        }, 'server-sync');
      }

      setShowNewFileModal(false);
      setNewFileName('');
    } catch (err) {
      console.error('Failed to create file:', err);
      setFileCreateError(err.response?.data?.message || err.message || 'Failed to create file');
    } finally {
      setCreatingFile(false);
    }
  };

  // Rename File
  const handleRenameFile = async (e) => {
    e?.preventDefault();
    if (!roomId || !fileToRename) return;

    const cleanName = renameFileName.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanName) {
      setFileRenameError('Please enter a filename.');
      return;
    }

    if (cleanName === fileToRename.filename) {
      setShowRenameFileModal(false);
      return;
    }

    const baseName = cleanName.split('/').pop() || '';
    const parts = baseName.split('.');
    if (parts.length < 2 || !parts[parts.length - 1].trim()) {
      setFileRenameError('Please include a valid file extension (e.g. App.jsx, routes/users.js, notes.txt).');
      return;
    }

    setRenamingFile(true);
    setFileRenameError('');

    try {
      const chosenLang = detectLangFromFilename(cleanName);

      const updatedFile = await updateFile(fileToRename.id, roomId, {
        filename: cleanName,
        language: chosenLang,
      });

      // Update local state
      setFiles(prev => prev.map(f => f.id === updatedFile.id ? updatedFile : f));

      // Update Yjs language map
      if (doc && langs) {
        doc.transact(() => {
          langs.set(updatedFile.id, chosenLang);
        });
      }

      setShowRenameFileModal(false);
      setFileToRename(null);
    } catch (err) {
      console.error('Failed to rename file:', err);
      setFileRenameError(err.response?.data?.message || err.message || 'Failed to rename file');
    } finally {
      setRenamingFile(false);
    }
  };

  // Delete File
  const handleDeleteFile = async () => {
    if (!fileToDelete || !roomId) return;

    try {
      await deleteFile(fileToDelete.id, roomId);

      const remaining = files.filter(f => f.id !== fileToDelete.id);
      setFiles(remaining);

      if (activeFileId === fileToDelete.id) {
        if (remaining.length > 0) {
          setActiveFileId(remaining[0].id);
        }
      }

      setFileToDelete(null);
    } catch (err) {
      console.error('Failed to delete file:', err);
    }
  };

  // Refresh pending requests: Socket-pushed updates + fallback visibility polling (10s when open, 25s when closed)
  const hostRequestsPollDelay = showPending ? 10000 : 25000;
  useVisibilityPolling(loadPendingRequests, hostRequestsPollDelay, {
    enabled: Boolean(user?.id && room && room.ownerId === user.id && hasAccess && !removedInfo.isRemoved),
    immediate: true,
    focusCooldownMs: 5000,
  });

  // Sync Monaco editor options when mute status changes
  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.updateOptions({
        readOnly: isMuted,
        domReadOnly: isMuted,
      });
    }
  }, [isMuted]);

  // Awareness (Collaborators)
  useEffect(() => {
    if (!provider || !user) return;
    provider.awareness.setLocalStateField('user', {
      id: user.id,
      name: displayName,
      color: userColor,
      muted: isMuted,
      activeFileId: activeFileId,
    });
  }, [provider, displayName, userColor, user, isMuted, activeFileId]);

  useEffect(() => {
    if (!provider) return;
    const upd = () => {
      const uniqueUsers = new Map();
      provider.awareness.getStates().forEach((st, id) => {
        if (st?.user) {
          const uId = st.user.id || id;
          if (!uniqueUsers.has(uId)) {
            uniqueUsers.set(uId, {
              id,
              userId: uId,
              name: st.user.name,
              color: st.user.color,
              muted: st.user.muted === true,
              activeFileId: st.user.activeFileId,
            });
          }
        }
      });
      setAwareUsers(Array.from(uniqueUsers.values()));
    };
    upd();
    provider.awareness.on('change', upd);
    return () => provider.awareness.off('change', upd);
  }, [provider]);



  const inviteUrl = `${window.location.origin}/join/${roomId}`;

  const handleCopyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
    } catch (err) {
      console.error('Failed to copy invite link:', err);
    }
  };

  const gatherRoomFiles = useCallback((activeContent) => {
    const roomFiles = {};
    for (const f of files) {
      const yText = doc?.getText(f.id);
      const syncedText = yText && (hydratedDocRef.current === doc || yText.length > 0) ? yText.toString() : (f.content || '');
      roomFiles[f.filename] = f.id === activeFile?.id ? activeContent : syncedText;
    }
    return roomFiles;
  }, [files, doc, activeFile?.id]);

  const handleStartServer = async (explicitFile, explicitContent) => {
    if (!doc || !activeFile) return;
    try {
      setServerLoading(true);
      setOutputErr('');
      const content = explicitContent !== undefined ? explicitContent : (editorRef.current?.getValue() || '');
      let targetFile = explicitFile || activeFile;
      const targetLang = detectLangFromFilename(targetFile.filename);

      if (targetLang !== 'javascript' && targetLang !== 'typescript') {
        const candidate =
          files.find((f) => SERVER_ENTRY_CANDIDATES.includes((f.filename || '').split('/').pop().toLowerCase())) ||
          files.find((f) => {
            const l = detectLangFromFilename(f.filename);
            return l === 'javascript' || l === 'typescript';
          });
        if (!candidate) {
          openBottomTab('output');
          setOutputErr('Create or open a .js / .ts server file (e.g. server.js) to start a server.');
          return;
        }
        targetFile = candidate;
      }

      const roomFiles = gatherRoomFiles(content);
      const entryCode = roomFiles[targetFile.filename] || '';
      if (!entryCode.trim()) {
        openBottomTab('output');
        setOutputErr('Server file is empty.');
        return;
      }

      const data = await startServer({
        roomId,
        entryFile: targetFile.filename,
        code: entryCode,
        files: roomFiles,
      });

      if (data.compileError) {
        openBottomTab('output');
        setOutput('');
        setOutputErr(`[Compilation Error]\n${data.compileError}`);
        return;
      }
      if (!data.running) {
        openBottomTab('output');
        setOutput('');
        setOutputErr(data.stderr || 'Server failed to start.');
        return;
      }

      setServerState(data);
      setServerResp(null);
      setServerRemainingSec(Math.max(0, Math.floor((data.expiresAt - Date.now()) / 1000)));
      openBottomTab('server');
      setOutput(data.logs || `Server started from ${data.entryFile} (10m max runtime).`);
      setOutputErr('');
    } catch (e) {
      console.error('Start server error:', e);
      openBottomTab('output');
      setOutputErr(e.response?.data?.error || e.response?.data?.message || e.message || 'Failed to start server');
    } finally {
      setServerLoading(false);
    }
  };

  const handleStopServer = async () => {
    if (!roomId || !serverState?.serverId) return;
    try {
      setServerLoading(true);
      const data = await stopServer({ roomId, serverId: serverState.serverId });
      setServerState((prev) => ({ ...(prev || {}), ...data, running: false }));
      setServerRemainingSec(0);
    } catch (e) {
      console.error('Stop server error:', e);
    } finally {
      setServerLoading(false);
    }
  };

  const handleSendServerRequest = async (e) => {
    e?.preventDefault();
    if (!roomId || !serverState?.serverId || !serverState?.running) return;
    try {
      setServerTesting(true);
      const res = await requestRunningServer({
        roomId,
        serverId: serverState.serverId,
        method: serverReqMethod,
        path: serverReqPath || '/',
        body: serverReqBody,
      });
      setServerResp(res);
      syncActiveServer();
    } catch (err) {
      setServerResp({
        status: err?.response?.status || 500,
        contentType: 'text/plain',
        body: err?.message || 'Request failed',
      });
    } finally {
      setServerTesting(false);
    }
  };

  const handleOpenServerPreview = (routePath) => {
    const clean = (routePath || serverReqPath || '/').trim() || '/';
    const normalized = clean.startsWith('/') ? clean : `/${clean}`;
    writeCachedPreview(roomId, {
      serverPreviewPath: normalized,
      previewMode: 'server',
    });
    navigate(`/preview/${roomId}?mode=server`, {
      state: {
        previewHtml,
        entryFile: lastPreviewEntryRef.current,
        previewMode: 'server',
        serverPreviewPath: normalized,
        serverState,
      },
    });
  };

  const handleOpenPreviewPage = async () => {
    if (!roomId) return;

    if (activeFile && editorRef.current) {
      const latest = editorRef.current.getValue();
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      updateFile(activeFile.id, roomId, { content: latest }).catch(() => {});
    }

    const activeIsReactContext =
      activeLanguage === 'react' ||
      activeLanguage === 'tsx' ||
      activeLanguage === 'css' ||
      activeLanguage === 'json';

    if (hasReactProjectFile && (previewDirtyRef.current || !previewHtml) && (activeIsReactContext || !serverState?.running)) {
      await handleRun({ openPreview: true });
      return;
    }

    if (previewHtml) {
      writeCachedPreview(roomId, {
        previewHtml,
        entryFile: lastPreviewEntryRef.current,
        previewMode: 'react',
      });
      navigate(`/preview/${roomId}`, {
        state: {
          previewHtml,
          entryFile: lastPreviewEntryRef.current,
          previewMode: 'react',
          serverState,
        },
      });
      return;
    }

    if (serverState?.running) {
      handleOpenServerPreview('/');
      return;
    }

    if (hasReactProjectFile) {
      await handleRun({ openPreview: true });
    }
  };

  const handleRun = async ({ openPreview = false } = {}) => {
    try {
      setRunning(true);
      openBottomTab('output');
      setOutput('Dispatching to isolated execution sandbox...\n');
      setOutputErr('');

      if (!doc || !activeFile) {
        setOutputErr('Document not initialized');
        setRunning(false);
        return;
      }

      if (activeLanguage === 'text') {
        setOutput('');
        setOutputErr('Plain text (.txt) files cannot be executed.');
        setRunning(false);
        return;
      }

      const content = editorRef.current?.getValue() || '';
      let targetFile = activeFile;
      let targetLang = activeLanguage;

      if (activeLanguage === 'css' || activeLanguage === 'json' || (openPreview && activeLanguage !== 'react' && activeLanguage !== 'tsx')) {
        const candidate = findReactEntryFile(files);
        if (!candidate) {
          setOutput('');
          setOutputErr('Open a code or React (.jsx/.tsx) file to run.');
          setRunning(false);
          return;
        }
        targetFile = candidate;
        targetLang = detectLangFromFilename(candidate.filename);
      }

      const roomFiles = gatherRoomFiles(content);
      const entryCode = roomFiles[targetFile.filename] || '';

      if (!entryCode.trim()) {
        setOutputErr('Code editor is empty');
        setRunning(false);
        return;
      }

      if ((targetLang === 'javascript' || targetLang === 'typescript') && isServerEntryCode(entryCode)) {
        setRunning(false);
        await handleStartServer(targetFile, content);
        return;
      }

      const isMultiFileLang = targetLang === 'react' || targetLang === 'tsx' || targetLang === 'javascript' || targetLang === 'typescript';

      const response = await executeCode({
        roomId,
        language: targetLang,
        entryFile: targetFile.filename,
        code: entryCode,
        files: isMultiFileLang ? roomFiles : undefined,
        stdin: stdin || '',
        broadcast: true,
      });

      applyExecutionResult(response, targetFile.filename);

      if (openPreview && response?.isReactPreview && response?.previewHtml) {
        navigate(`/preview/${roomId}`, {
          state: {
            previewHtml: response.previewHtml,
            entryFile: targetFile.filename,
            previewMode: 'react',
            serverState,
          },
        });
      }
    } catch (e) {
      console.error('Run error:', e);
      const errMsg = e.response?.data?.message || e.response?.data?.error || e.message || 'Execution failed';
      setOutputErr(errMsg);
    } finally {
      setRunning(false);
    }
  };

  if (removedInfo.isRemoved) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f3f3f5] text-[#262626] p-4 relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <Card className="max-w-md w-full p-8 text-center relative z-10" glass>
          <div className="w-16 h-16 rounded-full bg-[#fef2f2] border border-[#fecaca] flex items-center justify-center mx-auto mb-6 text-[#dc2626]">
            <LogOut className="w-8 h-8" />
          </div>
          <h2 className="text-2xl font-bold text-[#262626] mb-2">Removed from Room</h2>
          <p className="text-[#525252] mb-6">
            You were removed from the room by <strong className="text-[#262626]">{removedInfo.hostName}</strong>.
          </p>
          <Link to="/dashboard" className="w-full block">
            <Button variant="primary" className="w-full">
              Return to Dashboard
            </Button>
          </Link>
        </Card>
      </div>
    );
  }

  if (checkingAccess || (hasAccess && isSyncing)) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f3f3f5] text-[#262626] relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <div className="flex flex-col items-center gap-4 relative z-10">
          <div className="h-12 w-12 animate-spin rounded-full border-4 border-[#262626] border-t-transparent shadow-xs" />
          <p className="text-[#525252] animate-pulse">
            {checkingAccess ? 'Verifying access permissions...' : 'Initializing workspace...'}
          </p>
        </div>
      </div>
    );
  }

  if (!room) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f3f3f5] text-[#262626] p-4 relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <Card className="max-w-md w-full p-8 text-center relative z-10" glass>
          <div className="w-16 h-16 rounded-full bg-[#fef2f2] border border-[#fecaca] flex items-center justify-center mx-auto mb-6 text-[#dc2626]">
            <Lock className="w-8 h-8" />
          </div>
          <h2 className="text-2xl font-bold text-[#262626] mb-2">Room Not Found</h2>
          <p className="text-[#525252] mb-6">
            The room code may be incorrect, or the room may have been deleted.
          </p>
          <div className="flex flex-col gap-3">
            <Button variant="outline" className="w-full" onClick={() => window.location.reload()}>
              Retry Connection
            </Button>
            <Link to="/dashboard" className="w-full block">
              <Button variant="primary" className="w-full">
                Back to Dashboard
              </Button>
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  if (!hasAccess) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f3f3f5] text-[#262626] p-4 relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <Card className="max-w-md w-full p-8 text-center relative z-10" glass>
          {myRequest ? (
            <>
              <div className="w-16 h-16 rounded-full bg-[#fffbeb] border border-[#fde68a] flex items-center justify-center mx-auto mb-6 text-[#d97706]">
                <Clock className="w-8 h-8 animate-pulse" />
              </div>
              <h2 className="text-2xl font-bold text-[#262626] mb-2">Access Pending</h2>
              <p className="text-[#525252] mb-6">
                Waiting for the host to approve your request to join <strong>{room.name}</strong>.
              </p>

              <div className="bg-[#f7f7f8] border border-[#e2e2e6] rounded-xl p-4 mb-6 text-left space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-[#737373]">Room Name:</span>
                  <span className="text-[#262626] font-medium">{room.name}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-[#737373]">Language:</span>
                  <span className="text-[#262626] uppercase font-mono font-semibold">{room.language || 'javascript'}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-[#737373]">Host:</span>
                  <span className="text-[#262626] font-medium font-mono text-xs">
                    {room.ownerName && room.ownerName !== 'Unknown' ? room.ownerName : room.ownerId}
                  </span>
                </div>
              </div>

              {requestError && (
                <p className="text-[#dc2626] text-sm mb-4">{requestError}</p>
              )}

              <div className="flex flex-col gap-2">
                <Button
                  variant="ghost"
                  className="bg-[#fef2f2] text-[#dc2626] border border-[#fecaca] hover:bg-[#dc2626] hover:text-white"
                  onClick={handleCancelRequest}
                  disabled={isSendingRequest}
                >
                  {isSendingRequest ? 'Canceling...' : 'Cancel Request'}
                </Button>
                <Link to="/dashboard" className="w-full">
                  <Button variant="secondary" className="w-full">
                    Go to Dashboard
                  </Button>
                </Link>
              </div>
            </>
          ) : (
            <>
              <div className="w-16 h-16 rounded-full bg-[#efeff2] border border-[#e2e2e6] flex items-center justify-center mx-auto mb-6 text-[#262626]">
                <Lock className="w-8 h-8" />
              </div>
              <h2 className="text-2xl font-bold text-[#262626] mb-2">Room Code Required</h2>
              <p className="text-[#525252] mb-6">
                Direct URL joining is disabled. To join this room, please ask the host for the 6-character <strong>Room Code</strong> and enter it in the <strong>Join Room</strong> modal on your Dashboard.
              </p>

              <Link to="/dashboard" className="w-full">
                <Button variant="primary" className="w-full">
                  Go to Dashboard to Enter Code
                </Button>
              </Link>
            </>
          )}
        </Card>
      </div>
    );
  }

  return (
    <div ref={workspaceRef} className="flex h-screen flex-col overflow-hidden bg-[#f3f3f5] text-[#262626]">
      <header className="flex items-center gap-4 border-b border-[#e2e2e6] bg-[#ffffff] px-6 py-3 shadow-2xs">
        <Link to="/dashboard" className="flex items-center gap-2 text-[#525252] hover:text-[#262626] transition-colors">
          <ChevronLeft className="w-5 h-5" />
          <span className="font-semibold">Back</span>
        </Link>

        <div className="h-6 w-px bg-[#e2e2e6]" />

        <div className="flex items-center gap-2">
          <span className="text-[#737373] font-mono text-sm">ROOM CODE:</span>
          <code className="bg-[#f4f4f6] border border-[#d4d4d8] px-2.5 py-1 rounded-lg text-[#262626] text-sm font-mono tracking-wider font-bold">{roomId}</code>
        </div>

        {room?.ownerId === user?.id && (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleCopyInvite}
              className="bg-[#f0fdfa] text-[#0f766e] border-[#99f6e4] hover:bg-[#ccfbf1]"
            >
              Invite
            </Button>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowPending(!showPending)}
              className="gap-2 relative bg-[#f4f4f6] text-[#262626] border-[#d4d4d8] hover:bg-[#e7e7ec]"
            >
              <Users className="w-4 h-4" />
              Requests
              {pendingRequests.length > 0 && (
                <span className="absolute -top-2 -right-2 bg-[#d97706] text-white text-[10px] min-w-[18px] h-[18px] px-1 rounded-full flex items-center justify-center font-semibold shadow-xs">
                  {pendingRequests.length}
                </span>
              )}
            </Button>
          </>
        )}

        {showPending && (
          <div className="absolute top-14 left-0 w-70 bg-[#ffffff] border border-[#e2e2e6] rounded-xl shadow-[0_16px_40px_rgba(0,0,0,0.08)] overflow-hidden z-50">
            <div className="px-4 py-3 border-b border-[#e2e2e6] bg-[#f7f7f8]">
              <h3 className="text-sm font-semibold text-[#262626]">
                Pending Requests
              </h3>
            </div>

            {pendingRequests.length === 0 ? (
              <div className="p-4 text-sm text-[#737373]">
                No pending requests
              </div>
            ) : (
              pendingRequests.map((req) => (
                <div
                  key={req._id || req.id}
                  className="p-4 border-b border-[#e2e2e6]"
                >
                  <p className="text-[#262626] text-sm font-medium">
                    {req.userName}
                  </p>
                  <p className="text-[#737373] text-xs mt-1">
                    wants to join this room
                  </p>

                  <div className="flex gap-2 mt-3">
                    <button
                      onClick={async () => {
                        try {
                          await approveJoinRequest(req, user.id);
                          setPendingRequests(prev => prev.filter(r => r.id !== req.id));
                        } catch (err) {
                          console.error(err);
                        }
                      }}
                      className="px-3 py-1 text-xs rounded-lg bg-[#16a34a] hover:bg-[#15803d] text-white font-medium cursor-pointer shadow-xs"
                    >
                      Accept
                    </button>

                    <button
                      onClick={async () => {
                        try {
                          await rejectJoinRequest(req, user.id);
                          setPendingRequests(prev => prev.filter(r => r.id !== req.id));
                        } catch (err) {
                          console.error(err);
                        }
                      }}
                      className="px-3 py-1 text-xs rounded-lg bg-[#fef2f2] hover:bg-[#dc2626] text-[#dc2626] hover:text-white border border-[#fecaca] font-medium cursor-pointer shadow-xs transition-colors"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        <div className="ml-auto flex items-center gap-3">
          {isMuted && (
            <span className="px-2.5 py-1 text-xs rounded-md bg-[#fffbeb] text-[#b45309] border border-[#fde68a] flex items-center gap-1 font-medium">
              🔇 Read-only (Muted by Host)
            </span>
          )}
          {!chatOpen && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setChatOpen(true)}
              className="gap-2 bg-[#f4f4f6] text-[#262626] border-[#d4d4d8] hover:bg-[#e7e7ec]"
            >
              <MessageSquare className="w-4 h-4" />
              Chat
            </Button>
          )}

          {serverState?.running && (
            <div className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-[#ecfdf5] border border-[#a7f3d0] text-xs">
              <span className="w-2 h-2 rounded-full bg-[#16a34a] animate-pulse" />
              <button
                type="button"
                onClick={() => openBottomTab('server')}
                className="font-mono font-semibold text-[#166534] hover:underline cursor-pointer"
                title="View running Express/Node server"
              >
                {serverState.entryFile} · {formatCountdown(serverRemainingSec)}
              </button>
              <button
                type="button"
                onClick={handleStopServer}
                disabled={serverLoading}
                className="text-[#dc2626] hover:bg-[#fecaca]/60 p-0.5 rounded cursor-pointer"
                title="Stop Server"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            </div>
          )}

          {(activeLanguage === 'javascript' || activeLanguage === 'typescript') && !serverState?.running && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => handleStartServer()}
              disabled={serverLoading || running}
              className="gap-1.5 bg-[#f4f4f6] text-[#262626] border-[#d4d4d8] hover:bg-[#e7e7ec]"
              title="Run as persistent Node/Express server (10 min max)"
            >
              <Server className="w-3.5 h-3.5" />
              {serverLoading ? 'Starting...' : 'Run Server'}
            </Button>
          )}

          {(hasReactProjectFile || previewHtml || serverState?.running) && (
            <Button
              variant="secondary"
              size="sm"
              onClick={handleOpenPreviewPage}
              disabled={running || serverLoading}
              title="Open full-page preview in CollabCode"
              className="gap-1.5 bg-[#ffffff] text-[#262626] border-[#d4d4d8] hover:bg-[#e7e7ec]"
            >
              <Eye className="w-3.5 h-3.5" />
              Preview
            </Button>
          )}

          <Button
            size="sm"
            onClick={() => handleRun()}
            disabled={running || serverLoading || activeLanguage === 'text'}
            title={activeLanguage === 'text' ? 'Plain text (.txt) files cannot be executed' : 'Run code'}
            className="gap-2 bg-[#16a34a] hover:bg-[#15803d] text-white border-none shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Play className="w-4 h-4" />
            {running ? 'Running...' : 'Run'}
          </Button>
        </div>
      </header>

      <PanelGroup direction="horizontal" className="flex-1 min-h-0">
        {/* Left Side: Multi-File Explorer & Collaborators */}
        <Panel id="files-panel" order={1} defaultSize={20} minSize={15} className="border-r border-[#dfdfe4] bg-[#efeff2]">
          <div className="flex flex-col h-full">

            {/* Multi-File Explorer Section */}
            <div className="p-4 border-b border-[#dfdfe4]">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Folder className="w-4 h-4 text-[#262626]" />
                  <h3 className="text-xs font-semibold text-[#525252] uppercase tracking-wider">Files ({files.length})</h3>
                </div>
                <button
                  onClick={() => {
                    setFileCreateError('');
                    setNewFileName('');
                    setShowNewFileModal(true);
                  }}
                  className="p-1 rounded-md bg-[#262626] hover:bg-[#3f3f46] text-white transition text-xs flex items-center gap-1 font-medium cursor-pointer"
                  title="New File"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span className="text-[11px] pr-1">New</span>
                </button>
              </div>

              <div className="space-y-0.5 max-h-56 overflow-y-auto pr-1">
                {(() => {
                  const tree = buildFileTree(files);
                  const renderNode = (node, depth = 0) => {
                    const folderList = Array.from(node.folders.values()).sort((a, b) => a.name.localeCompare(b.name));
                    const fileItems = [...node.files].sort((a, b) => a.displayName.localeCompare(b.displayName));
                    return (
                      <>
                        {folderList.map((folder) => {
                          const isCollapsed = !!collapsedFolders[folder.path];
                          return (
                            <div key={folder.path}>
                              <div
                                onClick={() =>
                                  setCollapsedFolders((prev) => ({ ...prev, [folder.path]: !prev[folder.path] }))
                                }
                                style={{ paddingLeft: `${8 + depth * 12}px` }}
                                className="group flex items-center justify-between pr-2 py-1 rounded-lg cursor-pointer text-xs text-[#3f3f46] hover:bg-[#e5e5ea]"
                              >
                                <div className="flex items-center gap-1.5 min-w-0 font-medium">
                                  {isCollapsed ? (
                                    <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[#737373]" />
                                  ) : (
                                    <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#737373]" />
                                  )}
                                  <Folder className="w-3.5 h-3.5 shrink-0 text-[#525252]" />
                                  <span className="truncate">{folder.name}</span>
                                </div>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setFileCreateError('');
                                    setNewFileName(`${folder.path}/`);
                                    setShowNewFileModal(true);
                                  }}
                                  className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[#d4d4d8] text-[#262626] cursor-pointer"
                                  title={`New file in ${folder.path}/`}
                                >
                                  <Plus className="w-3 h-3" />
                                </button>
                              </div>
                              {!isCollapsed && renderNode(folder, depth + 1)}
                            </div>
                          );
                        })}
                        {fileItems.map((file) => {
                          const isActive = file.id === activeFile?.id;
                          return (
                            <div
                              key={file.id}
                              onClick={() => setActiveFileId(file.id)}
                              style={{ paddingLeft: `${10 + depth * 12}px` }}
                              className={`group flex items-center justify-between pr-2 py-1.5 rounded-lg cursor-pointer text-xs transition border ${isActive
                                ? 'bg-[#ffffff] text-[#262626] border-[#d4d4d8] shadow-xs font-semibold'
                                : 'text-[#525252] hover:text-[#262626] hover:bg-[#e5e5ea] border-transparent'
                                }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                {(file.language === 'text' || file.filename?.toLowerCase().endsWith('.txt')) ? (
                                  <FileText className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-[#262626]' : 'text-[#737373]'}`} />
                                ) : (
                                  <FileCode className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-[#262626]' : 'text-[#737373]'}`} />
                                )}
                                <span className="truncate">{file.displayName}</span>
                              </div>

                              <div className="flex items-center gap-1.5">
                                <span className={`text-[10px] uppercase font-mono px-1 py-0.5 rounded border ${isActive ? 'text-[#262626] bg-[#f4f4f6] border-[#d4d4d8]' : 'text-[#525252] bg-[#ffffff]/70 border-[#dfdfe4]'}`}>
                                  {file.language || 'code'}
                                </span>
                                <div className="opacity-0 group-hover:opacity-100 transition flex items-center">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setFileToRename(file);
                                      setRenameFileName(file.filename);
                                      setShowRenameFileModal(true);
                                    }}
                                    className="text-[#525252] hover:text-[#262626] hover:bg-[#e5e5ea] p-0.5 rounded mr-0.5"
                                    title="Rename file"
                                  >
                                    <Edit2 className="w-3 h-3" />
                                  </button>
                                  {files.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setFileToDelete(file);
                                      }}
                                      className="text-[#dc2626] hover:bg-[#dc2626] hover:text-white p-0.5 rounded transition-colors"
                                      title="Delete file"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </>
                    );
                  };
                  return renderNode(tree, 0);
                })()}
              </div>
            </div>

            {/* Collaborators Section */}
            <div className="flex-1 p-4 overflow-y-auto">
              <h3 className="text-xs font-semibold text-[#525252] uppercase tracking-widest mb-4">Collaborators ({awareUsers.length})</h3>
              <div className="space-y-3">
                {awareUsers.map((u) => {
                  const isTargetMuted = isUserMuted(u.userId);
                  const isHost = room?.ownerId === user?.id;
                  const isSelf = u.userId === user?.id || u.name === displayName;

                  return (
                    <div key={u.id || u.userId} className="flex items-center justify-between gap-3 group">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="relative shrink-0">
                          <div
                            className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-white shadow-sm"
                            style={{ background: `linear-gradient(135deg, ${u.color}, ${u.color}dd)` }}
                          >
                            {u.name.charAt(0).toUpperCase()}
                          </div>
                          <div className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 bg-[#16a34a] border-2 border-[#efeff2] rounded-full" />
                        </div>
                        <div className="flex flex-col min-w-0">
                          <span className="text-sm text-[#262626] truncate flex items-center gap-1.5">
                            {u.name}
                            {isSelf && <span className="text-[10px] text-[#737373]">(You)</span>}
                            {u.userId === room?.ownerId && (
                              <span className="text-[10px] bg-[#ffffff] text-[#262626] px-1.5 py-0.5 rounded border border-[#d4d4d8] font-medium">Host</span>
                            )}
                          </span>
                          {isTargetMuted && (
                            <span className="text-[10px] text-[#b45309] flex items-center gap-0.5">
                              🔇 Muted
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Host action menu */}
                      {isHost && !isSelf && (
                        <div className="relative group/menu">
                          <button
                            type="button"
                            className="text-[#525252] hover:text-[#262626] px-2 py-1 rounded hover:bg-[#e5e5ea] transition cursor-pointer text-xs font-bold"
                            title="Collaborator Options"
                          >
                            ⋮
                          </button>

                          <div className="absolute right-0 top-full mt-1 w-36 bg-[#ffffff] border border-[#e2e2e6] rounded-xl shadow-[0_12px_32px_rgba(0,0,0,0.08)] opacity-0 invisible group-hover/menu:opacity-100 group-hover/menu:visible transition-all duration-200 z-50 overflow-hidden">
                            <button
                              type="button"
                              onClick={() => handleToggleMute(u.userId, !isTargetMuted)}
                              disabled={actionLoading}
                              className={`w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition cursor-pointer ${isTargetMuted
                                ? 'bg-[#fffbeb] text-[#b45309] font-medium hover:bg-[#fef3c7]'
                                : 'text-[#525252] hover:bg-[#f4f4f6] hover:text-[#262626]'
                                }`}
                            >
                              {isTargetMuted ? '🔊 Unmute' : '🔇 Mute'}
                            </button>
                            <button
                              type="button"
                              onClick={() => { setSelectedCollaborator(u); setShowRemoveModal(true); }}
                              disabled={actionLoading}
                              className="w-full text-left px-3 py-2 text-xs text-[#dc2626] bg-[#fef2f2] hover:bg-[#dc2626] hover:text-white flex items-center gap-2 transition border-t border-[#e2e2e6] cursor-pointer"
                            >
                              🗑 Remove
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </Panel>

        <PanelResizeHandle className="w-px bg-[#dcdce0] hover:bg-[#262626] transition-colors" />

        {/* Middle: Editor */}
        <Panel id="editor-panel" order={2} defaultSize={chatOpen ? 55 : 80} minSize={30}>
          <div className="h-full relative bg-[#000000]">
            {/* Autosave Indicator Overlay */}
            {(isSaving || lastSaved) && (
              <div className="absolute top-2 right-6 z-50 px-2 py-1 bg-[#18181b]/95 backdrop-blur border border-[#27272a] rounded-lg text-[10px] uppercase font-bold tracking-wider text-[#d4d4d8] flex items-center gap-1.5 shadow-xs animate-in fade-in zoom-in duration-200">
                {isSaving ? (
                  <>
                    <div className="w-2 h-2 rounded-full border-2 border-[#e4e4e7] border-t-transparent animate-spin" />
                    Saving...
                  </>
                ) : (
                  <>
                    <div className="w-1.5 h-1.5 rounded-full bg-[#16a34a]" />
                    Saved
                  </>
                )}
              </div>
            )}
            <Editor
              height="100%"
              theme="collabcode-black"
              language={getMonacoLanguage(activeLanguage, activeFile?.filename)}
              beforeMount={handleEditorBeforeMount}
              onMount={handleEditorMount}
              options={{
                automaticLayout: true,
                minimap: { enabled: false },
                fontSize: 14,
                padding: { top: 28, bottom: 20 },
                smoothScrolling: true,
                cursorSmoothCaretAnimation: "on",
                fontFamily: "'JetBrains Mono', monospace",
                readOnly: isMuted,
                domReadOnly: isMuted,
              }}
            />
          </div>
        </Panel>

        {chatOpen && (
          <>
            <PanelResizeHandle className="w-px bg-[#dcdce0] hover:bg-[#262626] transition-colors" />
            <Panel id="chat-panel" order={3} defaultSize={25} minSize={20} className="bg-[#f3f3f5] border-l border-[#e2e2e6]">
              <div className="flex flex-col h-full">
                <div className="p-4 border-b border-[#e2e2e6] bg-[#ffffff] flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <MessageSquare className="w-4 h-4 text-[#262626]" />
                    <span className="text-sm font-semibold text-[#262626]">Live Chat</span>
                  </div>
                  <button onClick={() => setChatOpen(false)} className="text-[#737373] hover:text-[#262626] cursor-pointer">×</button>
                </div>

                <div
                  ref={chatContainerRef}
                  onScroll={handleChatScroll}
                  className="flex-1 overflow-y-auto p-4 space-y-4 chat-scrollbar"
                >
                  {messages.map((m, i) => (
                    <div key={i} className={`flex flex-col ${m.user === displayName ? 'items-end' : 'items-start'}`}>
                      <span className="text-[10px] text-[#737373] mb-1">{m.user}</span>
                      <div className={`max-w-[85%] p-3 rounded-2xl text-sm ${m.user === displayName ? 'bg-[#262626] text-white font-medium rounded-tr-none shadow-xs' : 'bg-[#ffffff] border border-[#e2e2e6] text-[#262626] rounded-tl-none shadow-2xs'
                        }`}>
                        {m.message}
                      </div>
                    </div>
                  ))}
                  <div ref={chatEndRef} />
                </div>

                <div className="p-4 border-t border-[#e2e2e6] bg-[#efeff2]">
                  <div className="flex gap-2 p-2 bg-[#ffffff] rounded-xl border border-[#d4d4d8] focus-within:border-[#262626] transition-colors">
                    <input
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleSendMessage()}
                      placeholder="Type a message..."
                      className="flex-1 bg-transparent text-sm text-[#262626] placeholder-[#9a9aa0] outline-none px-2"
                    />
                    <button
                      onClick={handleSendMessage}
                      className="p-2 bg-[#262626] hover:bg-[#3f3f46] text-white rounded-lg transition-colors cursor-pointer shadow-xs">
                      <Send className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            </Panel>
          </>
        )}
      </PanelGroup>

      {/* Footer: Terminal / Input / Express Server Tabs */}
      <div className="shrink-0 bg-[#f7f7f8] flex flex-col">
        {/* Vertical Drag Handle */}
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize bottom panel"
          onPointerDown={handleBottomDragStart}
          onDoubleClick={toggleBottomCollapsed}
          title="Drag up or down to resize (double-click to toggle)"
          className="h-2 bg-[#ececef] hover:bg-[#dfdfe4] border-t border-[#dcdce0] cursor-row-resize flex items-center justify-center group select-none touch-none transition-colors"
        >
          <div className="w-10 h-1 rounded-full bg-[#c4c4cc] group-hover:bg-[#525252] transition-colors" />
        </div>

        {/* Tab Bar */}
        <div className="shrink-0 flex items-center px-4 bg-[#ececef] border-b border-[#dcdce0]">
          {[
            { id: 'input', label: 'Input' },
            { id: 'output', label: 'Terminal Output' },
            ...((serverState || activeLanguage === 'javascript' || activeLanguage === 'typescript')
              ? [{ id: 'server', label: 'Server', showPulse: Boolean(serverState?.running) }]
              : []),
          ].map((tab) => {
            const isSelected = activeTab === tab.id && !bottomCollapsed;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openBottomTab(tab.id)}
                className={`px-4 py-2 text-xs font-semibold uppercase tracking-wider border-b-2 transition-colors cursor-pointer flex items-center gap-1.5 ${isSelected
                  ? 'border-[#262626] text-[#262626] bg-[#ffffff]'
                  : 'border-transparent text-[#6e6e73] hover:text-[#262626] hover:bg-[#f4f4f6]'
                  }`}
              >
                {tab.showPulse && <span className="w-1.5 h-1.5 rounded-full bg-[#16a34a] animate-pulse" />}
                {tab.label}
              </button>
            );
          })}

          <div className="ml-auto flex items-center gap-3">
            <span className="text-[#6e6e73] text-[10px] uppercase font-mono">{activeFile?.filename || 'No File'}</span>
            {output && <span className="text-[#16a34a] text-xs lowercase font-bold">Success</span>}
            {outputErr && <span className="text-[#dc2626] text-xs lowercase font-bold">Error</span>}
            <button
              type="button"
              onClick={toggleBottomCollapsed}
              title={bottomCollapsed ? 'Move panel up' : 'Move panel down'}
              aria-label={bottomCollapsed ? 'Move panel up' : 'Move panel down'}
              aria-expanded={!bottomCollapsed}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[#525252] hover:text-[#262626] px-2 py-0.5 rounded border border-[#d4d4d8] bg-[#ffffff] hover:bg-[#f4f4f6] cursor-pointer transition-colors"
            >
              {bottomCollapsed ? (
                <>
                  <ChevronUp className="w-3.5 h-3.5" />
                  Up
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5" />
                  Down
                </>
              )}
            </button>
          </div>
        </div>

        {/* Tab Content */}
        <div
          className={`relative overflow-hidden ${isDraggingBottom ? '' : 'transition-[height] duration-150 ease-out'}`}
          style={{ height: bottomCollapsed ? 0 : `${bottomHeight}px` }}
        >
          {activeTab === 'input' && (
            <textarea
              className="absolute inset-0 w-full h-full bg-[#f7f7f8] text-[#262626] placeholder-[#9a9aa0] text-sm p-4 outline-none resize-none font-mono custom-scrollbar"
              placeholder="Enter standard input here..."
              value={stdin}
              onChange={(e) => setStdin(e.target.value)}
            />
          )}
          {activeTab === 'output' && (
            <div className="absolute inset-0 w-full h-full overflow-y-auto p-4 bg-[#f7f7f8] font-mono text-sm custom-scrollbar flex flex-col gap-3">
              {outputErr && <pre className="text-[#dc2626] whitespace-pre-wrap">{outputErr}</pre>}
              {output && <pre className="text-[#262626] whitespace-pre-wrap">{output}</pre>}
              {previewHtml && !outputErr && (activeLanguage === 'react' || activeLanguage === 'tsx' || hasReactProjectFile) && (
                <div>
                  <button
                    type="button"
                    onClick={handleOpenPreviewPage}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#262626] hover:bg-[#3f3f46] text-white text-xs font-sans font-medium cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    Open Preview Page
                  </button>
                </div>
              )}
              {!output && !outputErr && <p className="text-[#9a9aa0] italic">Ready to run code...</p>}
            </div>
          )}
          {activeTab === 'server' && (
            <div className="absolute inset-0 w-full h-full overflow-y-auto p-4 bg-[#f7f7f8] flex flex-col gap-3 custom-scrollbar">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#e2e2e6]">
                <div className="flex items-center gap-2 text-xs">
                  <span className={`w-2 h-2 rounded-full ${serverState?.running ? 'bg-[#16a34a] animate-pulse' : 'bg-[#9a9aa0]'}`} />
                  {serverState?.running ? (
                    <span className="text-[#262626] font-medium">
                      Running <strong className="font-mono">{serverState.entryFile}</strong> · Expires in{' '}
                      <strong className="font-mono text-[#166534]">{formatCountdown(serverRemainingSec)}</strong> (10m max)
                    </span>
                  ) : (
                    <span className="text-[#525252]">
                      {serverState?.stopReason === 'expired'
                        ? 'Server stopped after 10-minute maximum runtime.'
                        : serverState
                          ? `Server ${serverState.stopReason || 'stopped'}.`
                          : 'No Node/Express server running yet.'}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {serverState?.running && (
                    <button
                      type="button"
                      onClick={() => handleOpenServerPreview(serverReqPath)}
                      className="px-2.5 py-1 text-xs rounded-lg bg-[#ffffff] border border-[#d4d4d8] hover:bg-[#e7e7ec] text-[#262626] font-medium cursor-pointer flex items-center gap-1"
                    >
                      <Globe className="w-3.5 h-3.5" />
                      Open in Preview
                    </button>
                  )}
                  {serverState?.running ? (
                    <button
                      type="button"
                      onClick={handleStopServer}
                      disabled={serverLoading}
                      className="px-2.5 py-1 text-xs rounded-lg bg-[#fef2f2] border border-[#fecaca] hover:bg-[#dc2626] hover:text-white text-[#dc2626] font-medium cursor-pointer"
                    >
                      Stop Server
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleStartServer()}
                      disabled={serverLoading}
                      className="px-2.5 py-1 text-xs rounded-lg bg-[#262626] hover:bg-[#3f3f46] text-white font-medium cursor-pointer"
                    >
                      {serverLoading ? 'Starting...' : 'Start Server'}
                    </button>
                  )}
                </div>
              </div>

              {serverState?.running && (
                <form onSubmit={handleSendServerRequest} className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={serverReqMethod}
                      onChange={(e) => setServerReqMethod(e.target.value)}
                      className="bg-[#ffffff] border border-[#d4d4d8] rounded-lg px-2 py-1.5 text-xs font-mono font-semibold text-[#262626]"
                    >
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                      <option value="PUT">PUT</option>
                      <option value="PATCH">PATCH</option>
                      <option value="DELETE">DELETE</option>
                    </select>
                    <input
                      type="text"
                      value={serverReqPath}
                      onChange={(e) => setServerReqPath(e.target.value)}
                      placeholder="/api/hello"
                      className="flex-1 min-w-[160px] bg-[#ffffff] border border-[#d4d4d8] rounded-lg px-3 py-1.5 text-xs font-mono text-[#262626] outline-none focus:border-[#262626]"
                    />
                    <button
                      type="submit"
                      disabled={serverTesting}
                      className="px-3 py-1.5 rounded-lg bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                    >
                      {serverTesting ? 'Sending...' : 'Send Request'}
                    </button>
                  </div>
                  {['POST', 'PUT', 'PATCH'].includes(serverReqMethod) && (
                    <textarea
                      rows={2}
                      value={serverReqBody}
                      onChange={(e) => setServerReqBody(e.target.value)}
                      placeholder='JSON body, e.g. {"name":"CollabCode"}'
                      className="w-full bg-[#ffffff] border border-[#d4d4d8] rounded-lg p-2 text-xs font-mono text-[#262626] outline-none focus:border-[#262626]"
                    />
                  )}
                </form>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 flex-1 min-h-0">
                <div className="bg-[#ffffff] border border-[#e2e2e6] rounded-lg p-2.5 overflow-y-auto font-mono text-xs">
                  <div className="text-[10px] uppercase tracking-wider text-[#737373] mb-1">
                    Response {serverResp ? `(${serverResp.status})` : ''}
                  </div>
                  <pre className="whitespace-pre-wrap text-[#262626]">
                    {serverResp ? serverResp.body : 'Send a request above or call routes from your React App Preview.'}
                  </pre>
                </div>
                <div className="bg-[#ffffff] border border-[#e2e2e6] rounded-lg p-2.5 overflow-y-auto font-mono text-xs">
                  <div className="text-[10px] uppercase tracking-wider text-[#737373] mb-1">Server Logs</div>
                  <pre className="whitespace-pre-wrap text-[#262626]">
                    {serverState?.logs || 'Waiting for server stdout/stderr...'}
                  </pre>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modal: New File */}
      {showNewFileModal && (
        <div className="fixed inset-0 bg-[#262626]/35 backdrop-blur-sm flex items-center justify-center z-[9999] p-4">
          <div className="w-full max-w-md bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_24px_60px_rgba(0,0,0,0.16)] overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="p-6 border-b border-[#e2e2e6] bg-[#f7f7f8]">
              <h2 className="text-lg font-bold text-[#262626] flex items-center gap-2">
                <FileCode className="w-5 h-5 text-[#262626]" />
                Create New File
              </h2>
              <p className="text-[#525252] mt-1 text-xs">
                Add a new file to collaborate on in room <span className="font-mono text-[#262626] font-semibold">{roomId}</span>.
              </p>
            </div>

            <form onSubmit={handleCreateFile} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#525252] uppercase tracking-wider mb-2">
                  Filename <span className="text-[#737373] font-normal normal-case">(with extension)</span>
                </label>
                <input
                  type="text"
                  value={newFileName}
                  onChange={(e) => {
                    setNewFileName(e.target.value);
                    setFileCreateError('');
                  }}
                  placeholder="e.g. App.jsx, components/Button.jsx, styles.css, notes.txt"
                  autoFocus
                  required
                  className="w-full bg-[#fafafa] border border-[#d4d4d8] rounded-xl px-3.5 py-2.5 text-sm text-[#262626] focus:border-[#262626] focus:bg-[#ffffff] focus:ring-1 focus:ring-[#262626] focus:outline-none transition font-mono placeholder-[#9a9aa0]"
                />

                {/* Auto-detected language indicator */}
                <div className="mt-2 text-xs flex items-center gap-1.5">
                  {newFileName.trim().includes('.') && newFileName.trim().split('.').pop() ? (
                    detectLangFromFilename(newFileName.trim()) ? (
                      <span className="text-[#16a34a] font-medium flex items-center gap-1.5 bg-[#ecfdf5] border border-[#a7f3d0] px-2 py-1 rounded-md">
                        <span className="w-1.5 h-1.5 rounded-full bg-[#16a34a] animate-pulse" />
                        Auto-detected: <strong className="uppercase font-mono">{detectLangFromFilename(newFileName.trim())}</strong>
                      </span>
                    ) : (
                      <span className="text-[#dc2626] font-medium flex items-center gap-1.5 bg-[#fef2f2] border border-[#fecaca] px-2 py-1 rounded-md">
                        <span className="w-1.5 h-1.5 rounded-full bg-[#ef4444]" />
                        Unsupported Extension
                      </span>
                    )
                  ) : (
                    <span className="text-[#737373]">
                      Must include extension (e.g. <span className="font-mono text-[#525252]">.js, .jsx, .ts, .tsx, .css, .json, .py, .c, .cpp, .java, .txt</span>)
                    </span>
                  )}
                </div>
              </div>

              {fileCreateError && (
                <div className="p-3 rounded-lg bg-[#fef2f2] border border-[#fecaca] text-[#dc2626] text-xs font-medium">
                  {fileCreateError}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowNewFileModal(false)}
                  disabled={creatingFile}
                  className="px-4 py-2 rounded-xl bg-[#f4f4f6] hover:bg-[#e7e7ec] text-sm text-[#262626] border border-[#d4d4d8] font-medium transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingFile || !newFileName.trim()}
                  className="px-5 py-2 rounded-xl bg-[#262626] hover:bg-[#3f3f46] text-sm text-white font-medium transition shadow-xs disabled:opacity-50 cursor-pointer"
                >
                  {creatingFile ? 'Creating...' : 'Create File'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Rename File */}
      {showRenameFileModal && fileToRename && (
        <div className="fixed inset-0 bg-[#262626]/35 backdrop-blur-sm flex items-center justify-center z-[9999] p-4">
          <div className="w-full max-w-md bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_24px_60px_rgba(0,0,0,0.16)] overflow-hidden">
            <div className="p-5 border-b border-[#e2e2e6] bg-[#f7f7f8] flex items-center justify-between">
              <h2 className="text-lg font-bold text-[#262626] flex items-center gap-2">
                <Edit2 className="w-5 h-5 text-[#262626]" />
                Rename File
              </h2>
            </div>

            <form onSubmit={handleRenameFile} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#525252] uppercase tracking-widest mb-2">
                  New Filename
                </label>
                <input
                  type="text"
                  value={renameFileName}
                  onChange={(e) => {
                    setRenameFileName(e.target.value);
                    setFileRenameError('');
                  }}
                  placeholder="e.g. App.jsx, components/Button.jsx, styles.css, notes.txt"
                  autoFocus
                  required
                  className="w-full bg-[#fafafa] border border-[#d4d4d8] rounded-xl px-3.5 py-2.5 text-sm text-[#262626] focus:border-[#262626] focus:bg-[#ffffff] focus:ring-1 focus:ring-[#262626] focus:outline-none transition font-mono placeholder-[#9a9aa0]"
                />

                <div className="mt-2 text-xs flex items-center gap-1.5">
                  {renameFileName.trim().includes('.') && renameFileName.trim().split('.').pop() ? (
                    <span className="text-[#16a34a] font-medium flex items-center gap-1.5 bg-[#ecfdf5] border border-[#a7f3d0] px-2 py-1 rounded-md">
                      Auto-detected: <strong className="uppercase font-mono">{detectLangFromFilename(renameFileName.trim())}</strong>
                    </span>
                  ) : (
                    <span className="text-[#737373]">
                      Must include extension (e.g. <span className="font-mono text-[#525252]">.js, .jsx, .ts, .tsx, .css, .json, .py, .c, .cpp, .java, .txt</span>)
                    </span>
                  )}
                </div>
              </div>

              {fileRenameError && (
                <div className="p-3 rounded-lg bg-[#fef2f2] border border-[#fecaca] text-[#dc2626] text-xs font-medium">
                  {fileRenameError}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowRenameFileModal(false)}
                  disabled={renamingFile}
                  className="px-4 py-2 rounded-xl bg-[#f4f4f6] hover:bg-[#e7e7ec] text-sm text-[#262626] border border-[#d4d4d8] font-medium transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={renamingFile || !renameFileName.trim()}
                  className="px-5 py-2 rounded-xl bg-[#262626] hover:bg-[#3f3f46] text-sm text-white font-medium transition shadow-xs disabled:opacity-50 cursor-pointer"
                >
                  {renamingFile ? 'Renaming...' : 'Rename File'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Confirm Delete File */}
      {fileToDelete && (
        <div className="fixed inset-0 bg-[#262626]/35 backdrop-blur-sm flex items-center justify-center z-[9999] p-4">
          <div className="w-full max-w-md bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_24px_60px_rgba(0,0,0,0.16)] overflow-hidden">
            <div className="p-6 border-b border-[#e2e2e6]">
              <h2 className="text-lg font-bold text-[#262626] flex items-center gap-2">
                <Trash2 className="w-5 h-5 text-[#dc2626]" />
                Delete File
              </h2>
              <p className="text-[#525252] mt-2 text-sm">
                Are you sure you want to delete <strong className="text-[#262626] font-mono">{fileToDelete.filename}</strong>? This action cannot be undone.
              </p>
            </div>

            <div className="flex justify-end gap-3 p-4 bg-[#f7f7f8]">
              <button
                type="button"
                onClick={() => setFileToDelete(null)}
                className="px-4 py-2 rounded-xl bg-[#ffffff] hover:bg-[#f4f4f6] text-sm text-[#262626] border border-[#d4d4d8] font-medium transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeleteFile}
                className="px-4 py-2 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-sm text-white font-medium transition shadow-xs cursor-pointer"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal for Removing Collaborator */}
      {showRemoveModal && selectedCollaborator && (
        <div className="fixed inset-0 bg-[#262626]/35 backdrop-blur-sm flex items-center justify-center z-[9999] p-4">
          <div className="w-full max-w-md bg-[#ffffff] border border-[#e2e2e6] rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.16)] overflow-hidden">
            <div className="p-6 border-b border-[#e2e2e6]">
              <h2 className="text-xl font-semibold text-[#262626]">
                Remove Collaborator
              </h2>
              <p className="text-[#525252] mt-2 text-sm">
                Are you sure you want to remove <strong className="text-[#262626]">{selectedCollaborator?.name}</strong> from this room? They will lose access immediately.
              </p>
            </div>

            <div className="flex justify-end gap-3 p-4 bg-[#f7f7f8]">
              <button
                type="button"
                onClick={() => {
                  setShowRemoveModal(false);
                  setSelectedCollaborator(null);
                }}
                disabled={actionLoading}
                className="px-4 py-2 rounded-lg bg-[#ffffff] hover:bg-[#f4f4f6] text-sm text-[#262626] border border-[#d4d4d8] font-medium transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleRemoveCollaborator}
                disabled={actionLoading}
                className="px-4 py-2 rounded-lg bg-[#dc2626] hover:bg-[#b91c1c] text-sm text-white font-medium transition disabled:opacity-50 cursor-pointer shadow-xs"
              >
                {actionLoading ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}