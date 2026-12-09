import React from 'react';
import { useAuth } from '@clerk/clerk-react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';

export default function ProtectedRoute() {
  const { isLoaded, isSignedIn } = useAuth();
  const location = useLocation();

  // Show a loading state while Clerk initializes session state
  if (!isLoaded) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-[#f3f3f5] text-[#525252]">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#262626] border-t-transparent" />
          <p className="text-sm font-medium text-[#525252] animate-pulse">Authenticating...</p>
        </div>
      </div>
    );
  }

  // If not signed in, redirect to landing while preserving intended route
  if (!isSignedIn) {
    const target = `${location.pathname}${location.search}${location.hash}`;
    const redirectTo = target && target !== '/' ? `/?redirect_url=${encodeURIComponent(target)}` : '/';
    return <Navigate to={redirectTo} replace />;
  }

  // Render nested child routes
  return <Outlet />;
}