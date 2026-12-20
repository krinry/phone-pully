import React, { Suspense, lazy, useState } from 'react';
import { createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { ArrowRight, LockKeyhole, ShieldCheck, Smartphone } from 'lucide-react';
import { api, type UserSession } from './lib/api';
import { authClient } from './lib/auth';
import { AppShell } from './components/Shell';
import { ErrorState, Loading } from './components/States';
import './styles/index.css';

const Overview = lazy(() => import('./routes/Overview').then(m => ({ default: m.Overview })));
const Pair = lazy(() => import('./routes/Pair').then(m => ({ default: m.Pair })));
const Calls = lazy(() => import('./routes/Activity').then(m => ({ default: m.Calls })));
const Contacts = lazy(() => import('./routes/Activity').then(m => ({ default: m.Contacts })));
const Messages = lazy(() => import('./routes/Activity').then(m => ({ default: m.Messages })));
const Notifications = lazy(() => import('./routes/Notifications').then(m => ({ default: m.Notifications })));
const Media = lazy(() => import('./routes/Media').then(m => ({ default: m.Media })));
const Location = lazy(() => import('./routes/Location').then(m => ({ default: m.Location })));
const Screen = lazy(() => import('./routes/Screen').then(m => ({ default: m.Screen })));
const Apps = lazy(() => import('./routes/Apps').then(m => ({ default: m.Apps })));

const withSuspense = (Comp: React.ComponentType) => () => <Suspense fallback={<Loading text="Loading view…" />}><Comp /></Suspense>;

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 15000 } } });
function Login() {
  const [error, setError] = useState(''); const [pending, setPending] = useState(false);
  const signIn = async () => {
    setError(''); setPending(true);
    try { const result = await authClient.signIn.social({ provider: 'google', callbackURL: `${window.location.origin}/` }); if (result.error) throw new Error(result.error.message || 'Could not sign in'); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not sign in'); setPending(false); }
  };
  return <div className="login-page"><div className="login-brand"><span className="brand-mark"><Smartphone size={19} /></span><strong>phone pully<span className="brand-dot">.</span></strong></div><main className="login-layout"><section className="login-intro"><span className="eyebrow"><span /> A LITTLE MORE PEACE OF MIND</span><h1>Be there, even<br />when you’re not<span className="brand-dot">.</span></h1><p>A calmer way to keep up with your family’s devices and the moments that matter.</p><div className="login-illustration" aria-hidden="true"><div className="login-orbit" /><div className="login-phone"><Smartphone size={82} strokeWidth={0.8} /><span><ShieldCheck size={24} /></span></div><div className="login-note"><ShieldCheck size={18} /><span>Thoughtful oversight<strong>For your family</strong></span></div></div></section><section className="login-card"><span className="section-kicker">PARENT DASHBOARD</span><h2>Welcome back</h2><p>Sign in to manage your family’s devices.</p><button className="google-button" onClick={signIn} disabled={pending}><span className="google-letter" aria-hidden="true">G</span>{pending ? 'Connecting…' : 'Continue with Google'}<ArrowRight size={17} /></button>{error && <p className="error-text" role="alert">{error}</p>}<div className="login-divider" /><div className="login-security"><LockKeyhole size={17} /><span>Your account is used to keep device data private and separate from other families.</span></div><p className="login-note-text">Email and password sign-in is not available yet.</p></section></main><footer className="login-footer">Phone Pully <span>·</span> A quieter way to stay connected.</footer></div>;
}
function Root() {
  const session = useQuery({ queryKey: ['session'], queryFn: () => api<UserSession>('/api/auth/get-session'), retry: false });
  if (session.isLoading) return <div className="full-state"><Loading text="Checking your account…" /></div>;
  if (session.error) return <div className="full-state"><ErrorState error={session.error} retry={() => { void session.refetch(); }} /></div>;
  if (!session.data?.user) return <Login />;
  return <AppShell user={session.data.user} />;
}
const rootRoute = createRootRoute({ component: Root });
const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: withSuspense(Overview) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/screen', component: withSuspense(Screen) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/location', component: withSuspense(Location) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/messages', component: withSuspense(Messages) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/notifications', component: withSuspense(Notifications) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/calls', component: withSuspense(Calls) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/contacts', component: withSuspense(Contacts) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/media', component: withSuspense(Media) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/apps', component: withSuspense(Apps) }),
  createRoute({ getParentRoute: () => rootRoute, path: '/pair', component: withSuspense(Pair) }),
];
const router = createRouter({ routeTree: rootRoute.addChildren(routes), defaultPreload: 'intent' });
declare module '@tanstack/react-router' { interface Register { router: typeof router } }
createRoot(document.getElementById('root')!).render(<React.StrictMode><QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider></React.StrictMode>);
