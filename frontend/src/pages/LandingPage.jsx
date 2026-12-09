import { useEffect } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../components/Button';

import { Code2, Users, Zap, Shield, Globe, Terminal } from 'lucide-react';
import { SignInButton, SignUpButton, SignedIn, SignedOut, UserButton, useAuth } from "@clerk/clerk-react";

export default function LandingPage() {
  const { isLoaded, isSignedIn } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const rawRedirect = searchParams.get('redirect_url');
  const safeRedirect = rawRedirect && rawRedirect.startsWith('/') && !rawRedirect.startsWith('//')
    ? rawRedirect
    : null;

  useEffect(() => {
    if (isLoaded && isSignedIn && safeRedirect) {
      navigate(safeRedirect, { replace: true });
    }
  }, [isLoaded, isSignedIn, safeRedirect, navigate]);

  const authRedirectUrl = safeRedirect || '/dashboard';

  const features = [
    {
      icon: Users,
      title: "Real-time Collaboration",
      description:
        "See your teammates' cursors and edits as they type. Work together seamlessly.",
    },
    {
      icon: Terminal,
      title: "Integrated Terminal",
      description:
        "Run code and commands directly in the browser. No setup required.",
    },
    {
      icon: Zap,
      title: "Lightning Fast",
      description:
        "Sub-millisecond latency with WebSocket connections. Experience true real-time.",
    },
    {
      icon: Shield,
      title: "Secure & Private",
      description:
        "End-to-end encryption for all code sessions. Your code stays yours.",
    },
    {
      icon: Globe,
      title: "Works Anywhere",
      description:
        "Code from any device, any browser. No downloads needed.",
    },
    {
      icon: Code2,
      title: "Syntax Highlighting",
      description:
        "Support for 100+ languages with intelligent autocomplete.",
    },
  ];

  return (
    <div className="min-h-screen bg-[#f7f7f8] text-[#262626] relative overflow-x-hidden">
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-full max-w-7xl h-[650px] pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(0,0,0,0.03),transparent_65%)] -z-0" />
      <nav className="border-b border-[#e2e2e6] backdrop-blur-xl bg-[#ffffff]/95 sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-6 py-4 flex items-center justify-between">
          <Link to="/" className="flex items-center gap-2 hover:opacity-80 transition-opacity">
            <div className="w-10 h-10 rounded-lg bg-[#262626] flex items-center justify-center shadow-xs">
              <Code2 className="w-6 h-6 text-white" />
            </div>
            <span className="text-xl text-[#262626] font-semibold">CollabCode</span>
          </Link>

          <div className="flex items-center gap-4">
            <SignedOut>
              <SignInButton
                mode="modal"
                forceRedirectUrl={safeRedirect || undefined}
                fallbackRedirectUrl={authRedirectUrl}
                signUpForceRedirectUrl={safeRedirect || undefined}
                signUpFallbackRedirectUrl={authRedirectUrl}
              >
                <span><Button variant="ghost">Sign In</Button></span>
              </SignInButton>
            </SignedOut>
            <SignedOut>
              <SignUpButton
                mode="modal"
                forceRedirectUrl={safeRedirect || undefined}
                fallbackRedirectUrl={authRedirectUrl}
                signInForceRedirectUrl={safeRedirect || undefined}
                signInFallbackRedirectUrl={authRedirectUrl}
              >
                <span><Button variant="primary">Sign Up</Button></span>
              </SignUpButton>
            </SignedOut>
            <SignedIn><UserButton /></SignedIn>
          </div>
        </div>
      </nav>

      {/* Hero Section */}
      <section className="max-w-7xl mx-auto px-6 py-20 text-center relative z-10">

        <h1 className="text-6xl leading-[1.2] pb-2 mb-6 text-[#262626] font-bold">
          Code Together in Real Time
        </h1>
        <p className="text-xl text-[#525252] mb-10 max-w-3xl mx-auto leading-relaxed">
          The most powerful collaborative code editor for teams.
          Write, review, and ship code together with real-time synchronization.
        </p>

        <div className="flex items-center justify-center gap-4 mb-16">
          <SignedOut>
            <SignInButton
              mode="modal"
              forceRedirectUrl={safeRedirect || undefined}
              fallbackRedirectUrl={authRedirectUrl}
              signUpForceRedirectUrl={safeRedirect || undefined}
              signUpFallbackRedirectUrl={authRedirectUrl}
            >
              <span><Button variant="primary" size="lg">Dashboard </Button></span>
            </SignInButton>
          </SignedOut>
          <SignedIn> <Link to="/dashboard"><Button variant="primary" size="lg"> Dashboard </Button></Link></SignedIn>
        </div>

        <div className="relative max-w-5xl mx-auto">
          <div className="absolute inset-0 bg-[#000000]/5 blur-3xl opacity-70 rounded-3xl"></div>
          <div className="relative rounded-2xl border border-[#dfdfe4] bg-[#efeff2] p-2 shadow-[0_20px_50px_-15px_rgba(0,0,0,0.08)]">
            <span className="sr-only">Code example showing a React Hero component</span>
            <div className="bg-[#ffffff] border border-[#e2e2e6] rounded-xl overflow-hidden" aria-hidden="true">
              <div className="flex items-center gap-2 px-4 py-3 border-b border-[#e2e2e6] bg-[#f4f4f6]">
                <div className="flex gap-1.5">
                  <div className="w-3 h-3 rounded-full bg-[#ef4444]"></div>
                  <div className="w-3 h-3 rounded-full bg-[#f59e0b]"></div>
                  <div className="w-3 h-3 rounded-full bg-[#16a34a]"></div>
                </div>

                <span className="text-sm text-[#737373] ml-4">App.tsx</span>
              </div>
              <div className="p-6 text-left font-mono text-sm">

                <div className="text-[#525252]">export</div>{' '}
                <div className="inline text-[#525252]">function</div>{' '}
                <div className="inline text-[#262626] font-semibold">Hero</div>
                <div className="inline text-[#737373]">() {'{'}</div>
                <div className="ml-4 mt-2">
                  <span className="text-[#525252]">return</span>{' '}
                  {'<'}
                  <span className="text-[#262626] font-medium">div</span>{' '}
                  <span className="text-[#b45309]">className</span>
                  <span className="text-[#737373]">=</span>
                  <span className="text-[#16a34a]">"</span>
                </div>

                <div className="ml-8 text-[#9a9aa0]">{'//'} Tailwind utility classes</div>

                <div className="ml-8"><span className="text-[#16a34a]">flex items-center justify-center</span></div>
                <div className="ml-8"><span className="text-[#16a34a]">bg-gradient-to-r from-[#f66f14]</span></div>
                <div className="ml-8"><span className="text-[#16a34a]">to-[#ffad75] text-white p-8</span></div>

                <div className="ml-4">
                  <span className="text-[#16a34a]">"</span>
                  <span className="text-[#737373]">{'>'}</span>
                </div>

                <div className="ml-8">
                  {'<'}<span className="text-[#262626] font-medium">h1</span>{'>'}
                  <span className="text-[#262626] font-bold">Code Together!</span>
                  {'</'}<span className="text-[#262626] font-medium">h1</span>{'>'}
                </div>

                <div className="ml-4">
                  {'</'}<span className="text-[#262626] font-medium">div</span>{'>'}
                </div>
                <div className="text-[#737373]">{'}'}</div>
              </div>
            </div>
          </div>
        </div>
      </section>


      <section className="max-w-7xl mx-auto px-6 py-20 relative z-10">
        <div className="text-center mb-14">
          <h2 className="text-4xl mb-4 text-[#262626] font-bold">Built for Modern Teams</h2>
          <p className="text-[#525252] text-lg">Everything you need to code together seamlessly</p>
        </div>

        <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
          {features.map((feature) => {
            const Icon = feature.icon;

            return (
              <div key={feature.title} className="group relative overflow-hidden p-6 rounded-2xl bg-[#ffffff]
            border border-[#e2e2e6] shadow-xs transition-all duration-300 hover:-translate-y-1 hover:border-[#b4b4bc] hover:bg-[#ffffff] hover:shadow-[0_12px_28px_rgba(0,0,0,0.06)]">


                <div className="relative z-10 w-12 h-12 rounded-xl bg-[#efeff2] border border-[#e2e2e6] flex items-center justify-center mb-4 transition-all duration-300 group-hover:scale-110 group-hover:bg-[#262626] group-hover:border-[#262626]">
                  <Icon className="w-6 h-6 text-[#262626] transition-colors duration-300 group-hover:text-white" />
                </div>
                <h3 className="relative z-10 text-xl mb-3 text-[#262626] font-semibold transition-all duration-300 group-hover:text-[#262626]">
                  {feature.title}
                </h3>
                <p className="relative z-10 text-[#525252] text-sm leading-6 transition-colors duration-300 group-hover:text-[#262626]">{feature.description}</p>
              </div>
            );
          })}
        </div>
      </section>

      <footer className="border-t border-[#dcdce0] bg-[#efeff2] relative z-10">
        <div className="max-w-7xl mx-auto px-6 py-12">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-8">
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <div className="bg-[#262626] p-2 rounded-lg shadow-xs">
                  <Code2 className="h-5 w-5 text-white" />
                </div>
                <span className="font-semibold text-lg text-[#262626]">CollabCode</span>
              </div>
              <p className="text-sm text-[#525252]">Real-time collaborative code editor for modern teams.</p>
            </div>

            <div>
              <h4 className="font-semibold mb-4 text-[#262626]">Product</h4>
              <ul className="space-y-2 text-sm text-[#525252]">
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Features</li>
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Docs</li>
              </ul>
            </div>

            <div>
              <h4 className="font-semibold mb-4 text-[#262626]">Company</h4>
              <ul className="space-y-2 text-sm text-[#525252]">
                <li className="hover:text-[#262626] cursor-pointer transition-colors">About</li>
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Blog</li>
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Careers</li>
              </ul>
            </div>

            <div>
              <h4 className="font-semibold mb-4 text-[#262626]">Legal</h4>
              <ul className="space-y-2 text-sm text-[#525252]">
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Privacy</li>
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Terms</li>
                <li className="hover:text-[#262626] cursor-pointer transition-colors">Security</li>
              </ul>
            </div>

          </div>
          <div className="mt-12 pt-8 border-t border-[#dcdce0] text-center text-sm text-[#737373]">
            © 2026 CollabCode. All rights reserved.
          </div>
        </div>
      </footer>
    </div>
  );
}