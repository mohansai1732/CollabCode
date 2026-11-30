import React from 'react';
import { SignIn, SignUp, useAuth } from '@clerk/clerk-react';
import { Link, Navigate } from 'react-router-dom';
import { Code2 } from 'lucide-react';

export default function AuthPage({ mode = 'sign-in' }) {
  const { isLoaded, isSignedIn } = useAuth();

  // If user is already authenticated, redirect straight to dashboard
  if (isLoaded && isSignedIn) {
    return <Navigate to="/dashboard" replace />;
  }

  const isSignUp = mode === 'sign-up';

  return (
    <div className="min-h-screen bg-[#f4f4f6] bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(0,0,0,0.03),rgba(244,244,246,0))] flex flex-col items-center justify-center p-4 sm:p-6">
      <div className="mb-6 flex items-center gap-2">
        <Link to="/" className="flex items-center gap-2 hover:opacity-80 transition-opacity">
          <div className="w-10 h-10 rounded-xl bg-[#262626] flex items-center justify-center shadow-xs">
            <Code2 className="w-6 h-6 text-white" />
          </div>
          <span className="text-2xl text-[#262626] font-bold tracking-tight">CollabCode</span>
        </Link>
      </div>

      <div className="w-full flex justify-center">
        {isSignUp ? (
          <SignUp
            routing="path"
            path="/register"
            signInUrl="/login"
            fallbackRedirectUrl="/dashboard"
          />
        ) : (
          <SignIn
            routing="path"
            path="/login"
            signUpUrl="/register"
            fallbackRedirectUrl="/dashboard"
          />
        )}
      </div>
    </div>
  );
}
