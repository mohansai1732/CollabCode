import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useUser } from '@clerk/clerk-react';
import {
  fetchInviteRoom,
  fetchRoomById,
  createJoinRequest,
  fetchMyRequests,
} from '../services/roomsApi';

function extractErrorMessage(err, fallback) {
  return err?.response?.data?.error || err?.response?.data?.message || fallback;
}

export default function JoinRoomPage() {
  const { roomId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { user, isLoaded, isSignedIn } = useUser();
  const userId = user?.id;

  const [room, setRoom] = useState(null);
  const [loading, setLoading] = useState(true);
  // 'checking' | 'not_found' | 'error' | 'confirming' | 'sending' | 'pending'
  const [status, setStatus] = useState('checking');
  const [errorMessage, setErrorMessage] = useState('');
  const [countdown, setCountdown] = useState(5);

  const isActiveRef = useRef(true);
  const sendingRef = useRef(false);
  const redirectedRef = useRef(false);
  const canonicalRoomIdRef = useRef(roomId);
  const routeTargetRef = useRef('');
  routeTargetRef.current = `${location.pathname}${location.search}${location.hash}`;

  const runVerification = useCallback(async () => {
    if (!isLoaded) return;

    if (!isSignedIn || !userId) {
      navigate(`/?redirect_url=${encodeURIComponent(routeTargetRef.current)}`, { replace: true });
      return;
    }

    setLoading(true);
    setErrorMessage('');
    sendingRef.current = false;
    redirectedRef.current = false;

    try {
      const roomData = await fetchInviteRoom(roomId);
      if (!isActiveRef.current) return;

      if (!roomData) {
        setStatus('not_found');
        setLoading(false);
        return;
      }

      const targetRoomId = roomData.id || roomId;
      canonicalRoomIdRef.current = targetRoomId;
      setRoom(roomData);

      if (roomData.isOwner || (roomData.ownerId && roomData.ownerId === userId)) {
        navigate(`/editor/${targetRoomId}`, { replace: true });
        return;
      }

      try {
        await fetchRoomById(targetRoomId, userId);
        if (!isActiveRef.current) return;
        navigate(`/editor/${targetRoomId}`, { replace: true });
        return;
      } catch (memberErr) {
        if (memberErr?.response?.status && memberErr.response.status !== 403) {
          throw memberErr;
        }
      }

      const myRequests = await fetchMyRequests(userId);
      if (!isActiveRef.current) return;

      const existingReq = myRequests.find(
        (r) => r.roomId?.toLowerCase() === targetRoomId.toLowerCase()
      );

      if (existingReq) {
        setStatus('pending');
        setCountdown(3);
        setLoading(false);
        return;
      }

      // New request: show confirming state with 5s countdown
      setStatus('confirming');
      setCountdown(5);
      setLoading(false);
    } catch (err) {
      console.error('Join verification error:', err);
      if (!isActiveRef.current) return;
      if (err?.response?.status === 404) {
        setStatus('not_found');
      } else {
        setErrorMessage(extractErrorMessage(err, 'Unable to verify invite link right now. Please try again.'));
        setStatus('error');
      }
      setLoading(false);
    }
  }, [roomId, userId, isLoaded, isSignedIn, navigate]);

  useEffect(() => {
    isActiveRef.current = true;
    runVerification();

    return () => {
      isActiveRef.current = false;
    };
  }, [runVerification]);

  const executeJoinRequest = useCallback(async () => {
    if (!isActiveRef.current || !userId || sendingRef.current) return;
    sendingRef.current = true;
    setStatus('sending');
    setErrorMessage('');

    const targetRoomId = canonicalRoomIdRef.current || room?.id || roomId;

    try {
      await createJoinRequest(targetRoomId, userId);
      if (isActiveRef.current) {
        setStatus('pending');
        setCountdown(3);
      }
    } catch (createErr) {
      console.error('Failed to create join request:', createErr);
      sendingRef.current = false;
      if (!isActiveRef.current) return;
      if (createErr?.response?.status === 404) {
        setStatus('not_found');
      } else {
        setErrorMessage(extractErrorMessage(createErr, 'Failed to send join request. Please try again.'));
        setStatus('error');
      }
    }
  }, [room?.id, roomId, userId]);

  // Handle confirming countdown cleanly outside state updaters (StrictMode-safe)
  useEffect(() => {
    if (status !== 'confirming') return;
    if (countdown <= 0) {
      executeJoinRequest();
      return;
    }

    const timeoutId = setTimeout(() => {
      setCountdown((prev) => Math.max(0, prev - 1));
    }, 1000);

    return () => clearTimeout(timeoutId);
  }, [status, countdown, executeJoinRequest]);

  // Handle post-send countdown to redirect to dashboard
  useEffect(() => {
    if (status !== 'pending') return;
    if (countdown <= 0) {
      if (!redirectedRef.current) {
        redirectedRef.current = true;
        navigate('/dashboard', { replace: true });
      }
      return;
    }

    const timeoutId = setTimeout(() => {
      setCountdown((prev) => Math.max(0, prev - 1));
    }, 1000);

    return () => clearTimeout(timeoutId);
  }, [status, countdown, navigate]);

  const handleCancelConfirm = () => {
    navigate('/dashboard');
  };

  // --- RENDER VIEWS ---

  if (!isLoaded || loading) {
    return (
      <div className="min-h-screen bg-[#f3f3f5] text-[#262626] flex flex-col items-center justify-center p-6 font-sans relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <div className="w-full max-w-md p-8 bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl flex flex-col items-center text-center space-y-4 relative z-10">
          <div className="w-10 h-10 border-3 border-[#262626] border-t-transparent rounded-full animate-spin" />
          <div>
            <h2 className="text-lg font-bold text-[#262626]">Verifying Room Link</h2>
            <p className="text-xs text-[#525252] mt-1 font-mono">Room Code: {roomId}</p>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'not_found') {
    return (
      <div className="min-h-screen bg-[#f3f3f5] text-[#262626] flex flex-col items-center justify-center p-6 font-sans relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <div className="w-full max-w-md p-8 bg-[#ffffff] border border-[#fecaca] rounded-2xl shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl flex flex-col items-center text-center space-y-5 relative z-10">
          <div className="w-12 h-12 rounded-full bg-[#fef2f2] border border-[#fecaca] flex items-center justify-center text-[#dc2626]">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <div>
            <h2 className="text-xl font-bold text-[#262626]">Room Doesn't Exist</h2>
            <p className="text-sm text-[#525252] mt-2">The invite link or room code <span className="font-mono text-[#262626] font-semibold">{roomId}</span> is invalid or has expired.</p>
          </div>
          <button
            onClick={() => navigate('/dashboard')}
            className="w-full py-2.5 px-4 bg-[#f4f4f6] hover:bg-[#e7e7ec] text-[#262626] border border-[#d4d4d8] hover:border-[#71717a] rounded-xl text-sm font-medium transition shadow-xs cursor-pointer"
          >
            Back to Dashboard
          </button>
        </div>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="min-h-screen bg-[#f3f3f5] text-[#262626] flex flex-col items-center justify-center p-6 font-sans relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <div className="w-full max-w-md p-8 bg-[#ffffff] border border-[#fecaca] rounded-2xl shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl flex flex-col items-center text-center space-y-5 relative z-10">
          <div className="w-12 h-12 rounded-full bg-[#fef2f2] border border-[#fecaca] flex items-center justify-center text-[#dc2626]">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <div>
            <h2 className="text-xl font-bold text-[#262626]">Could Not Complete Request</h2>
            <p className="text-sm text-[#525252] mt-2">{errorMessage || 'Something went wrong while contacting the server.'}</p>
          </div>
          <div className="flex gap-3 w-full">
            <button
              onClick={runVerification}
              className="flex-1 py-2.5 px-4 bg-[#262626] hover:bg-[#3f3f46] text-white rounded-xl text-sm font-medium transition shadow-xs cursor-pointer"
            >
              Try Again
            </button>
            <button
              onClick={() => navigate('/dashboard')}
              className="flex-1 py-2.5 px-4 bg-[#f4f4f6] hover:bg-[#e7e7ec] text-[#262626] border border-[#d4d4d8] hover:border-[#71717a] rounded-xl text-sm font-medium transition shadow-xs cursor-pointer"
            >
              Back to Dashboard
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'confirming') {
    return (
      <div className="min-h-screen bg-[#f3f3f5] text-[#262626] flex flex-col items-center justify-center p-6 font-sans relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <div className="w-full max-w-md p-8 bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl flex flex-col items-center text-center space-y-6 relative z-10">
          <div className="space-y-2">
            <h2 className="text-xl font-bold text-[#262626]">Sending Join Request</h2>
            <p className="text-sm text-[#525252]">
              You are about to request access to <strong className="text-[#262626]">{room?.name || roomId}</strong> hosted by{' '}
              <strong className="text-[#262626]">{room?.ownerName || 'Host'}</strong>.
            </p>
          </div>

          <div className="w-full bg-[#f7f7f8] border border-[#e2e2e6] rounded-xl p-4 flex flex-col items-center justify-center">
            <div className="text-3xl font-mono font-bold text-[#262626] mb-2">{countdown}</div>
            <span className="text-xs text-[#525252]">Sending in...</span>
          </div>

          <div className="flex gap-3 w-full">
            <button
              onClick={executeJoinRequest}
              className="flex-1 py-2.5 px-4 bg-[#16a34a] hover:bg-[#15803d] text-white rounded-xl text-sm font-medium transition shadow-xs cursor-pointer"
            >
              Send Now
            </button>
            <button
              onClick={handleCancelConfirm}
              className="flex-1 py-2.5 px-4 bg-[#f4f4f6] hover:bg-[#e7e7ec] text-[#262626] border border-[#d4d4d8] hover:border-[#71717a] rounded-xl text-sm font-medium transition shadow-xs cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'sending') {
    return (
      <div className="min-h-screen bg-[#f3f3f5] text-[#262626] flex flex-col items-center justify-center p-6 font-sans relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
        <div className="w-full max-w-md p-8 bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl flex flex-col items-center text-center space-y-4 relative z-10">
          <div className="w-10 h-10 border-3 border-[#262626] border-t-transparent rounded-full animate-spin" />
          <h2 className="text-lg font-bold text-[#262626]">Sending Request...</h2>
        </div>
      </div>
    );
  }

  // View: Pending Approval Notice
  return (
    <div className="min-h-screen bg-[#f3f3f5] text-[#262626] flex flex-col items-center justify-center p-6 font-sans relative overflow-hidden">
      <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
      <div className="w-full max-w-md p-8 bg-[#ffffff] border border-[#e2e2e6] rounded-2xl shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl flex flex-col items-center text-center space-y-6 relative z-10">
        <div className="relative">
          <div className="w-14 h-14 rounded-full bg-[#ecfdf5] border border-[#a7f3d0] flex items-center justify-center text-[#16a34a]">
            <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
            </svg>
          </div>
        </div>

        <div className="space-y-2">
          <h2 className="text-xl font-bold text-[#262626]">Request Sent</h2>
          <p className="text-sm text-[#525252]">
            Waiting for <strong className="text-[#262626]">{room?.ownerName || 'Host'}</strong> to approve your request to join <strong className="text-[#262626]">{room?.name || room?.id || roomId}</strong>. You can manage it in Pending Approvals on your dashboard.
          </p>
        </div>

        <div className="w-full bg-[#f7f7f8] border border-[#e2e2e6] rounded-xl p-3 text-xs text-[#525252] flex items-center justify-between">
          <span>Redirecting to dashboard in:</span>
          <span className="font-mono font-bold text-[#b45309] bg-[#fffbeb] border border-[#fde68a] px-2 py-0.5 rounded">{countdown}s</span>
        </div>

        <button
          onClick={() => navigate('/dashboard', { replace: true })}
          className="w-full py-2.5 px-4 bg-[#262626] hover:bg-[#3f3f46] text-white rounded-xl text-sm font-medium transition shadow-xs cursor-pointer"
        >
          Go to Dashboard
        </button>
      </div>
    </div>
  );
}
