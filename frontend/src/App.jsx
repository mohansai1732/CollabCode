import { useEffect, useLayoutEffect, useRef } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '@clerk/clerk-react';

import LandingPage from '@/pages/LandingPage';
import DashboardPage from '@/pages/DashboardPage';
import EditorWorkspace from '@/pages/EditorWorkspace';
import PreviewPage from '@/pages/PreviewPage';
import JoinRoomPage from '@/pages/JoinRoomPage';
import AuthPage from '@/pages/AuthPage';

import ProtectedRoute from '@/components/ProtectedRoute';
import ErrorBoundary from '@/components/ErrorBoundary';

import { setClerkTokenGetter } from '@/services/api';
import { clearAllCachedPreviews } from '@/utils/previewHelpers';

// Attaches the latest Clerk token getter before child effects fire API requests.
function AxiosAuthBridge() {
  const { getToken, isLoaded, isSignedIn } = useAuth();
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  useLayoutEffect(() => {
    setClerkTokenGetter((options) => getTokenRef.current?.(options));
    return () => setClerkTokenGetter(null);
  }, []);

  useEffect(() => {
    if (isLoaded && !isSignedIn) {
      clearAllCachedPreviews();
    }
  }, [isLoaded, isSignedIn]);

  return null;
}

export default function App() {
  return (
    <div className="min-h-screen bg-[#f7f7f8] text-[#262626] antialiased">
      <ErrorBoundary>
        <BrowserRouter>
          <AxiosAuthBridge />

          <Routes>
            {/* Public Routes */}
            <Route path="/" element={<LandingPage />} />
            {/* <Route path="/login/*" element={<AuthPage mode="sign-in" />} />
            <Route path="/sign-in/*" element={<Navigate to="/login" replace />} />
            <Route path="/register/*" element={<AuthPage mode="sign-up" />} />
            <Route path="/sign-up/*" element={<Navigate to="/register" replace />} /> */}

            {/* Authenticated Users */}
            <Route element={<ProtectedRoute />}>
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/editor/:roomId" element={<EditorWorkspace />} />
              <Route path="/preview/:roomId" element={<PreviewPage />} />
              <Route path="/join/:roomId" element={<JoinRoomPage />} />
            </Route>

            {/* Global Fallback Route */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </ErrorBoundary>
    </div>
  );
}