import React from 'react';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[ErrorBoundary caught error]:', error, errorInfo);
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null });
    window.location.href = '/';
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#f3f3f5] text-[#262626] p-6 relative overflow-hidden">
          <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)]" />
          <div className="max-w-md w-full bg-[#ffffff] border border-[#e2e2e6] rounded-2xl p-8 text-center shadow-[0_16px_40px_rgba(0,0,0,0.06)] backdrop-blur-xl relative z-10">
            <div className="w-16 h-16 rounded-full bg-[#fef2f2] border border-[#fecaca] flex items-center justify-center mx-auto mb-6 text-[#dc2626]">
              <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>
            <h2 className="text-2xl font-bold text-[#262626] mb-2">Something went wrong</h2>
            <p className="text-[#525252] text-sm mb-6">
              An unexpected error occurred while rendering this component.
            </p>
            {this.state.error?.message && (
              <div className="bg-[#fef2f2] border border-[#fecaca] rounded-xl p-3 text-xs font-mono text-[#dc2626] text-left overflow-x-auto mb-6">
                {this.state.error.message}
              </div>
            )}
            <div className="flex gap-3">
              <button
                onClick={() => window.location.reload()}
                className="flex-1 py-2.5 px-4 bg-[#f4f4f6] hover:bg-[#e7e7ec] text-[#262626] border border-[#d4d4d8] hover:border-[#71717a] rounded-xl text-sm font-medium transition cursor-pointer"
              >
                Reload Page
              </button>
              <button
                onClick={this.handleReset}
                className="flex-1 py-2.5 px-4 bg-[#262626] hover:bg-[#3f3f46] text-white rounded-xl text-sm font-medium transition cursor-pointer shadow-xs"
              >
                Go Home
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
