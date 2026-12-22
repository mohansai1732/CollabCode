import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { getClerkToken } from '@/services/api';

const SOCKET_URL = (import.meta.env.VITE_SOCKET_URL || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '');

// Normal application Socket.IO connection; authenticates with a fresh Clerk token on connect/reconnect.
export function useChatSocket(roomId, displayName, userId, { onMemberUpdated, onMemberRemoved, onRoomRemoved, onCodeOutput, onRequestUpdated, onServerStatus, onFilesSynced, onFileCreated, onFileUpdated, onFileDeleted } = {}) {
  const [connected, setConnected] = useState(false);
  const [peerCount, setPeerCount] = useState(1);
  const [messages, setMessages] = useState([]);
  const socketRef = useRef(null);
  const callbacksRef = useRef({ onMemberUpdated, onMemberRemoved, onRoomRemoved, onCodeOutput, onRequestUpdated, onServerStatus, onFilesSynced, onFileCreated, onFileUpdated, onFileDeleted });

  useEffect(() => {
    callbacksRef.current = { onMemberUpdated, onMemberRemoved, onRoomRemoved, onCodeOutput, onRequestUpdated, onServerStatus, onFilesSynced, onFileCreated, onFileUpdated, onFileDeleted };
  }, [onMemberUpdated, onMemberRemoved, onRoomRemoved, onCodeOutput, onRequestUpdated, onServerStatus, onFilesSynced, onFileCreated, onFileUpdated, onFileDeleted]);

  useEffect(() => {
    if (!roomId || !userId) return;
    const socket = io(SOCKET_URL, {
      transports: ['websocket', 'polling'],
      auth: (cb) => {
        getClerkToken()
          .then((token) => cb({ token: token || '' }))
          .catch(() => cb({ token: '' }));
      },
    });
    socketRef.current = socket;

    const onConnect = () => {
      setConnected(true);
      socket.emit('room:join', { roomId });
    };
    const onDisconnect = () => setConnected(false);
    const onCount = ({ count }) => setPeerCount(count);
    const onMessage = (message) => {
      if (message && message.text) {
        setMessages((previous) => [...previous, { message: message.text, user: message.user, ts: message.ts }]);
      }
    };
    const onMemberUpd = (data) => callbacksRef.current.onMemberUpdated?.(data);
    const onMemberRem = (data) => callbacksRef.current.onMemberRemoved?.(data);
    const onRoomRem = (data) => callbacksRef.current.onRoomRemoved?.(data);
    const onCodeOut = (data) => callbacksRef.current.onCodeOutput?.(data);
    const onReqUpd = (data) => callbacksRef.current.onRequestUpdated?.(data);
    const onSrvStatus = (data) => callbacksRef.current.onServerStatus?.(data);
    const onFilesSync = (data) => callbacksRef.current.onFilesSynced?.(data);
    const onFileCreate = (data) => callbacksRef.current.onFileCreated?.(data);
    const onFileUpdate = (data) => callbacksRef.current.onFileUpdated?.(data);
    const onFileDelete = (data) => callbacksRef.current.onFileDeleted?.(data);

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('reconnect', onConnect);
    socket.on('room:count', onCount);
    socket.on('chat:message', onMessage);
    socket.on('room:member-updated', onMemberUpd);
    socket.on('room:member-removed', onMemberRem);
    socket.on('room:removed', onRoomRem);
    socket.on('room:deleted', onRoomRem);
    socket.on('code:output', onCodeOut);
    socket.on('room:request-created', onReqUpd);
    socket.on('room:request-cancelled', onReqUpd);
    socket.on('room:member-joined', onReqUpd);
    socket.on('server:status', onSrvStatus);
    socket.on('room:files-synced', onFilesSync);
    socket.on('room:file-created', onFileCreate);
    socket.on('room:file-updated', onFileUpdate);
    socket.on('room:file-deleted', onFileDelete);

    if (socket.connected) {
      onConnect();
    }

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('reconnect', onConnect);
      socket.off('room:count', onCount);
      socket.off('chat:message', onMessage);
      socket.off('room:member-updated', onMemberUpd);
      socket.off('room:member-removed', onMemberRem);
      socket.off('room:removed', onRoomRem);
      socket.off('room:deleted', onRoomRem);
      socket.off('code:output', onCodeOut);
      socket.off('room:request-created', onReqUpd);
      socket.off('room:request-cancelled', onReqUpd);
      socket.off('room:member-joined', onReqUpd);
      socket.off('server:status', onSrvStatus);
      socket.off('room:files-synced', onFilesSync);
      socket.off('room:file-created', onFileCreate);
      socket.off('room:file-updated', onFileUpdate);
      socket.off('room:file-deleted', onFileDelete);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [roomId, userId]);

  const sendMessage = (text) => {
    if (text?.trim() && socketRef.current) {
      socketRef.current.emit('chat:message', { roomId, user: displayName, text: text.trim() });
    }
  };
  return { connected, peerCount, messages, sendMessage };
}
