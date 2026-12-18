import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { SocketIOProvider } from 'y-socket.io';

const SOCKET_URL = (import.meta.env.VITE_SOCKET_URL || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '');

/**
 * One Y.Doc + SocketIOProvider per roomId. Waits for the server sync-step-1
 * state update before marking synced: true so clients never hydrate stale/empty docs.
 */
export function useYjsRoom(roomId) {
  const [state, setState] = useState({
    doc: null,
    provider: null,
    sources: null,
    langs: null,
    synced: false,
  });

  const providerRef = useRef(null);

  useEffect(() => {
    if (!roomId) return;
    let cancelled = false;
    let initialStateApplied = false;
    const doc = new Y.Doc();
    const sources = doc.getMap('sources');
    const langs = doc.getMap('langs');

    const provider = new SocketIOProvider(
      SOCKET_URL,
      roomId,
      doc,
      {
        disableBc: false,
        autoConnect: false,
      },
      {
        transports: ['websocket'],
        reconnectionAttempts: 10,
      }
    );

    providerRef.current = provider;

    const markSyncedAfterServerState = () => {
      if (cancelled) return;
      provider.socket.emit('sync-step-1', Y.encodeStateVector(doc), (serverUpdate) => {
        if (cancelled) return;
        if (serverUpdate && serverUpdate.byteLength !== undefined ? serverUpdate.byteLength > 0 : serverUpdate?.length > 0) {
          Y.applyUpdate(doc, new Uint8Array(serverUpdate), provider);
        }
        if (!initialStateApplied) {
          initialStateApplied = true;
          setState({ doc, provider, sources, langs, synced: true });
        }
      });
    };

    const onSocketConnect = () => {
      markSyncedAfterServerState();
    };

    const onSyncedFallback = (isSynced) => {
      if (cancelled || !isSynced) return;
      if (provider.socket.connected && !initialStateApplied) {
        markSyncedAfterServerState();
      }
    };

    provider.socket.on('connect', onSocketConnect);
    provider.on('synced', onSyncedFallback);
    provider.socket.on('room:removed', () => {
      console.log('You were removed from the room.');
    });

    setState({ doc, provider, sources, langs, synced: false });
    provider.connect();

    if (provider.socket.connected) {
      markSyncedAfterServerState();
    }

    return () => {
      cancelled = true;
      provider.socket.off('connect', onSocketConnect);
      provider.off('synced', onSyncedFallback);
      provider.destroy();
      providerRef.current = null;
      setState({
        doc: null,
        provider: null,
        sources: null,
        langs: null,
        synced: false,
      });
    };
  }, [roomId]);

  return state;
}
