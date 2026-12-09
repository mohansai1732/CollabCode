import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../components/Button';
import { Card } from '../components/Card';

import { Code2, Plus, Users, Clock, LogOut, Home, FolderCode, TrendingUp, Activity, Trash2 } from 'lucide-react';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useUser, useClerk, UserButton } from '@clerk/clerk-react';
import { fetchUserRooms, createRoom, deleteRoom, fetchRoomRequests, fetchRoomById, fetchMyRequests, cancelJoinRequest, createJoinRequest, exitOrDeleteRoom, leaveRoom } from '../services/roomsApi';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';


export default function DashboardPage() {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState('rooms');
  const { user, isLoaded: isUserLoaded } = useUser();
  const { signOut } = useClerk();
  const [myRooms, setMyRooms] = useState([]);
  const [pendingRequests, setPendingRequests] = useState([]);
  const [showPending, setShowPending] = useState(false);
  const [incomingRequests, setIncomingRequests] = useState([]);
  const [loading, setLoading] = useState(true);

  // Modal State
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isJoinModalOpen, setIsJoinModalOpen] = useState(false);
  const [roomInputValue, setRoomInputValue] = useState('');
  const [actionError, setActionError] = useState('');
  const [isJoining, setIsJoining] = useState(false);

  const roomsInFlightRef = useRef(false);
  const requestsInFlightRef = useRef(false);

  const loadRooms = useCallback(async ({ silent = false } = {}) => {
    if (!user?.id || roomsInFlightRef.current) return;
    roomsInFlightRef.current = true;
    try {
      if (!silent) setLoading(true);
      const res = await fetchUserRooms(user.id, user.fullName);
      const roomList = Array.isArray(res) ? res : res?.rooms || [];
      setMyRooms(roomList);
    } catch (err) {
      console.error('Failed to load rooms:', err.message);
    } finally {
      roomsInFlightRef.current = false;
      if (!silent) setLoading(false);
    }
  }, [user?.id, user?.fullName]);

  const loadPendingRequests = useCallback(async () => {
    if (!user?.id || requestsInFlightRef.current) return;
    requestsInFlightRef.current = true;
    try {
      const requests = await fetchMyRequests(user.id);
      setPendingRequests(requests);
    } catch (err) {
      console.error('Failed to load pending requests:', err.message);
    } finally {
      requestsInFlightRef.current = false;
    }
  }, [user?.id]);

  // Initial dashboard fetch on mount
  useEffect(() => {
    if (!user?.id) return;
    Promise.allSettled([loadRooms(), loadPendingRequests()]);
  }, [user?.id, loadRooms, loadPendingRequests]);

  // Adaptive background sync: 12s when awaiting approvals, 30s when idle on room list
  const dashboardPollDelay = pendingRequests.length > 0 || activeTab === 'pending' ? 12000 : 30000;
  useVisibilityPolling(
    () => {
      Promise.allSettled([loadRooms({ silent: true }), loadPendingRequests()]);
    },
    dashboardPollDelay,
    { enabled: Boolean(user?.id), immediate: false, focusCooldownMs: 6000 }
  );

  const openCreateModal = () => {
    setRoomInputValue('');
    setActionError('');
    setIsCreateModalOpen(true);
  };

  const openJoinModal = () => {
    setRoomInputValue('');
    setActionError('');
    setIsJoinModalOpen(true);
  };

  const handleCreateRoomSubmit = async (e) => {
    e.preventDefault();
    const name = roomInputValue?.trim();
    if (!name) return;
    try {
      setActionError('');
      const res = await createRoom(user.id, name, user.fullName);
      const targetId = res?.roomId || res?.id || res?.room?.id;
      if (!targetId) {
        throw new Error('Room created, but failed to retrieve room ID.');
      }
      setIsCreateModalOpen(false);
      navigate(`/editor/${targetId}`);
    } catch (err) {
      console.error('Create room error:', err);
      setActionError(err?.response?.data?.message || err?.message || 'Failed to create room. Please try again.');
    }
  };

  const handleDeleteRoom = async (room) => {
    try {
      await exitOrDeleteRoom(room, user.id);
      setMyRooms(prev => prev.filter(r => r.id !== room.id));
    } catch (err) {
      console.error(err);
      console.error('Failed to delete room', err.message);
    }
  };

  const handleJoinRoomSubmit = async (e) => {
    e.preventDefault();
    if (!isUserLoaded || !user?.id) {
      setActionError('Your account is still loading. Please try again in a moment.');
      return;
    }

    if (!roomInputValue?.trim() || isJoining) return;
    try {
      setActionError('');
      setIsJoining(true);

      const roomId = roomInputValue.trim();
      const alreadyRequested = pendingRequests.some(req => req.roomId === roomId);

      if (alreadyRequested) {
        setActionError('Request already pending');
        return;
      }

      await createJoinRequest(user, { id: roomId });

      setIsJoinModalOpen(false);
      setRoomInputValue('');

      await loadPendingRequests();
    } catch (err) {
      console.error(err);
      setActionError(err?.response?.data?.message || 'Failed to send join request. Please try again.');
    } finally {
      setIsJoining(false);
    }
  };

  const handleCancelRequest = async (requestId) => {
    try {
      await cancelJoinRequest(requestId, user.id);
      setPendingRequests(prev => prev.filter(r => r.id !== requestId));
    } catch (err) {
      console.error(err);
      console.error('Failed to cancel request', err.message);
    }
  };

  const stats = [
    {
      label: 'Total Sessions',
      value: 'stay tuned',
      icon: Activity,
      bgColor: 'bg-[#f4f4f6] border-[#e2e2e6]',
      textColor: 'text-[#3f3f46]'
    },

    {
      label: 'Active Rooms',
      value: myRooms.length,
      icon: FolderCode,
      bgColor: 'bg-[#ecfdf5] border-[#bbf7d0]',
      textColor: 'text-[#16a34a]'
    },

    {
      label: 'Collaborators',
      value: 'stay tuned',
      icon: Users,
      bgColor: 'bg-[#fffbeb] border-[#fde68a]',
      textColor: 'text-[#d97706]'
    },

    {
      label: 'Hours Coded',
      value: 'stay tuned',
      icon: TrendingUp,
      bgColor: 'bg-[#f4f4f6] border-[#e2e2e6]',
      textColor: 'text-[#525252]'
    },
  ];


  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden bg-[#f7f7f8] text-[#262626]">
      <div className="flex min-h-screen lg:min-h-0 lg:h-full flex-col lg:flex-row">
        <aside className="w-full shrink-0 border-b border-[#dfdfe4] bg-[#efeff2] p-4 lg:h-full lg:min-h-0 lg:w-64 lg:border-b-0 lg:border-r lg:p-6 flex flex-col">
          <Link to="/" className="flex items-center gap-2 mb-8 hover:opacity-80 transition-opacity">
            <div className="w-10 h-10 rounded-lg bg-[#262626] flex items-center justify-center shadow-xs">
              <Code2 className="w-6 h-6 text-white" />
            </div>
            <span className="text-xl text-[#262626] font-bold tracking-tight"> CollabCode </span>
          </Link>

          <nav className="space-y-2">
            <button
              onClick={() => setActiveTab('rooms')}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-lg transition-all ${activeTab === 'rooms' ? 'bg-[#262626] text-white shadow-xs font-medium' : 'text-[#525252] hover:bg-[#e4e4e9] hover:text-[#262626]'}`} >
              <Home className="w-5 h-5" />
              <span>My Rooms</span>
            </button>

            <button
              onClick={() => setActiveTab('pending')}
              className={`
                w-full flex items-center gap-3 px-4 py-2.5 rounded-lg transition-all
                ${activeTab === 'pending' ? 'bg-[#262626] text-white shadow-xs font-medium' : 'text-[#525252] hover:bg-[#e4e4e9] hover:text-[#262626]'}`}>
              <Users className="w-5 h-5" />
              <span>Pending Approvals</span>

              {pendingRequests.length > 0 && (
                <span className={`ml-auto ${activeTab === 'pending' ? 'bg-[#ffffff] text-[#262626]' : 'bg-[#d97706] text-white'} text-xs min-w-[20px] h-5 px-1 rounded-full flex items-center justify-center font-bold`}>
                  {pendingRequests.length}
                </span>
              )}
            </button>
          </nav>

          <div className="mt-auto flex flex-col gap-3 pt-4 border-t border-[#dfdfe4]">
            <div className={`flex items-center gap-3 px-3 py-2 rounded-xl border border-[#e2e2e6] bg-[#ffffff]/80 transition-all ${activeTab === 'profile' ? 'bg-[#ffffff] text-[#262626]' : 'text-[#525252] hover:bg-[#ffffff] hover:text-[#262626]'}`}>
              <UserButton afterSignOutUrl="/" />
              <div className="flex-1 text-left min-w-0">
                <div className="flex items-center gap-1.5">
                  <p className="text-[#262626] text-sm truncate font-medium"> {user?.fullName} </p>

                </div>
                <p className="text-[#737373] text-xs truncate"> {user?.primaryEmailAddress?.emailAddress} </p>
              </div>
            </div>
          </div>
        </aside>

        <main className="min-w-0 flex-1 bg-[#f7f7f8] p-4 sm:p-8 lg:h-full lg:overflow-hidden flex flex-col">
          <div className="max-w-6xl mx-auto w-full flex-1 flex flex-col min-h-0">
            <div className="mb-6 flex shrink-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">

              <div>
                <h1 className="text-3xl text-[#262626] mb-2 font-bold"> Welcome back, {user?.firstName || 'Developer'} </h1>
                <p className="text-[#525252]"> Ready to code together? </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 sm:justify-end">
                <Button variant="outline" onClick={openJoinModal} className="shrink-0" >
                  <Plus className="w-5 h-5" />
                  Join Room
                </Button>

                <Button variant="primary" onClick={openCreateModal} className="shrink-0" >
                  <Plus className="w-5 h-5" />
                  Create Room
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-4 gap-6 mb-6 shrink-0">
              {stats.map((stat) => (
                <Card key={stat.label} glass hover
                  className=" p-6 group cursor-pointer transition-all duration-300 border border-[#e2e2e6] bg-[#ffffff]
                  hover:border-[#b4b4bc] hover:bg-[#ffffff] hover:shadow-[0_10px_28px_rgba(0,0,0,0.06)] " >
                  <div className="flex items-start justify-between">

                    <div>
                      <p className=" text-[#525252] text-sm mb-1 transition-all duration-300 group-hover:text-[#262626] "> {stat.label} </p>
                      <p className="text-3xl text-[#262626] transition-all duration-300 group-hover:text-[#262626]">{stat.value}</p>
                    </div>

                    <div
                      className={`w-12 h-12 rounded-xl ${stat.bgColor} border flex items-center justify-center transition-all duration-300 group-hover:shadow-xs`}>
                      <stat.icon className={`w-6 h-6 ${stat.textColor} transition-all duration-300 group-hover:scale-110`} />
                    </div>
                  </div>
                </Card>
              ))}
            </div>

            <h2 className="text-2xl font-bold text-[#262626] mb-4 shrink-0">
              {activeTab === 'pending' ? 'Pending Approvals' : 'My Rooms'}
            </h2>

            <div className="flex-1 min-h-0 overflow-y-auto pr-1 pb-6">
              <div className="grid gap-4">
                {activeTab === 'pending' ? (
                  pendingRequests.length === 0 ? (
                    <h3 className="text-[#737373] text-center"> No Pending Approvals </h3>) : (

                    pendingRequests.map((req) => (
                      <Card key={req.id} glass hover className="group border-[#e2e2e6]" >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-4 flex-1">
                            <div className="w-12 h-12 rounded-xl bg-[#262626] flex items-center justify-center shadow-xs">
                              <Code2 className="w-6 h-6 text-white" />
                            </div>

                            <div className="flex-1">
                              <h3 className="text-[#262626] text-lg mb-1"> {req.roomName} </h3>
                              <div className="flex items-center gap-4 text-sm text-[#525252]">
                                <span className="flex items-center gap-1"><Users className="w-4 h-4 text-[#737373]" />
                                  Host: {req.ownerName || req.roomOwnerName || req.roomOwner || 'Host'}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            <Button variant="ghost" className="bg-[#fffbeb] text-[#b45309] border border-[#fde68a] cursor-default" >
                              Waiting for approval
                            </Button>

                            <Button variant="ghost" className="bg-[#fef2f2] text-[#dc2626] border border-[#fecaca] hover:bg-[#dc2626] hover:text-white"
                              onClick={() => handleCancelRequest(req.id)} >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      </Card>
                    ))
                  )
                ) : (
                  myRooms.length === 0 ? (
                    <h3 className="text-[#737373] text-center"> No Rooms Available </h3>) : (
                    myRooms.map((room) => (
                      <Link key={room.id} to={`/editor/${room.id}`} >
                        <Card glass hover className="group border-[#e2e2e6]">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-4 flex-1">
                              <div className="w-12 h-12 rounded-xl bg-[#262626] flex items-center justify-center group-hover:scale-110 group-hover:bg-[#3f3f46] transition-all shadow-xs">
                                <Code2 className="w-6 h-6 text-white" />
                              </div>

                              <div className="flex-1">
                                <h3 className="text-[#262626] text-lg mb-1"> {room.name} </h3>
                                <div className="flex items-center gap-4 text-sm text-[#525252]">
                                  <span className="flex items-center gap-1">
                                    <span className="text-[#737373] font-mono text-xs">CODE:</span>
                                    <code className="bg-[#f4f4f6] px-2 py-0.5 rounded text-[#262626] border border-[#d4d4d8] font-mono font-bold text-xs tracking-wider">{room.id}</code>
                                  </span>
                                  <span className="flex items-center gap-1"><Users className="w-4 h-4 text-[#737373]" />{room.members} members</span>
                                  <span className="flex items-center gap-1"><Clock className="w-4 h-4 text-[#737373]" />{room.lastActive}</span>
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-2">
                              <Button variant="ghost" className="bg-[#fef2f2] text-[#dc2626] border border-[#fecaca] hover:bg-[#dc2626] hover:text-white hover:border-[#dc2626]"
                                onClick={(e) => { e.preventDefault(); handleDeleteRoom(room); }} >
                                <Trash2 className="w-4 h-4" />
                              </Button>

                              <Button variant="ghost" className="bg-[#f4f4f6] text-[#262626] border border-[#d4d4d8] group-hover:bg-[#262626] group-hover:text-white group-hover:border-[#262626]" > Open </Button>
                            </div>
                          </div>
                        </Card>
                      </Link>
                    ))
                  ))}
              </div>
            </div>
          </div>
        </main >
      </div >

      {/* Create Room Modal */}
      {
        isCreateModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#262626]/35 backdrop-blur-sm px-4">
            <div className="bg-[#ffffff] border border-[#e2e2e6] rounded-2xl w-full max-w-md overflow-hidden shadow-[0_24px_60px_rgba(0,0,0,0.16)]">
              <div className="p-6">
                <h2 className="text-xl font-bold text-[#262626] mb-2">Create New Room</h2>
                <p className="text-[#525252] text-sm mb-6">Give your project a name to get started.</p>

                <form onSubmit={handleCreateRoomSubmit}>
                  <input type="text" autoFocus value={roomInputValue}
                    onChange={(e) => setRoomInputValue(e.target.value)}
                    placeholder="e.g. My Awesome Project"
                    className="w-full bg-[#fafafa] border border-[#d4d4d8] rounded-lg px-4 py-3 text-[#262626] placeholder:text-[#9a9aa0] outline-none focus:border-[#262626] focus:bg-[#ffffff] focus:ring-1 focus:ring-[#262626] transition-colors mb-2" />
                  {actionError && <p className="text-[#dc2626] text-sm mb-4">{actionError}</p>}

                  <div className="flex gap-3 mt-6">
                    <Button type="button" variant="secondary" className="flex-1" onClick={() => setIsCreateModalOpen(false)}>Cancel</Button>
                    <Button type="submit" variant="primary" className="flex-1">Create Room</Button>
                  </div>
                </form>
              </div>
            </div>
          </div>
        )
      }

      {/* Join Room Modal */}
      {
        isJoinModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#262626]/35 backdrop-blur-sm px-4">
            <div className="bg-[#ffffff] border border-[#e2e2e6] rounded-2xl w-full max-w-md overflow-hidden shadow-[0_24px_60px_rgba(0,0,0,0.16)]">
              <div className="p-6">
                <h2 className="text-xl font-bold text-[#262626] mb-2">Join a Room</h2>
                <p className="text-[#525252] text-sm mb-6">Paste the 6-character room ID to join your team.</p>

                <form onSubmit={handleJoinRoomSubmit}>
                  <input type="text" autoFocus value={roomInputValue}
                    onChange={(e) => setRoomInputValue(e.target.value)}
                    placeholder="Room ID"
                    className="w-full bg-[#fafafa] border border-[#d4d4d8] rounded-lg px-4 py-3 text-[#262626] placeholder:text-[#9a9aa0] font-mono outline-none focus:border-[#262626] focus:bg-[#ffffff] focus:ring-1 focus:ring-[#262626] transition-colors mb-2" />
                  {actionError && <p className="text-[#dc2626] text-sm mb-4">{actionError}</p>}

                  <div className="flex gap-3 mt-6">
                    <Button type="button" variant="secondary" className="flex-1" onClick={() => setIsJoinModalOpen(false)}>Cancel</Button>
                    <Button type="submit" variant="primary" className="flex-1" disabled={!isUserLoaded || !user?.id || isJoining}>{!isUserLoaded ? 'Loading account...' : isJoining ? 'Joining...' : 'Join Room'}</Button>
                  </div>
                </form>
              </div>
            </div>
          </div>
        )
      }

    </div >
  );
}
