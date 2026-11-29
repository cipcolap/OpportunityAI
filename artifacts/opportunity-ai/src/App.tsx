import { useEffect, useRef, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ClerkProvider, SignIn, SignUp, useAuth, useClerk } from '@clerk/react';
import { publishableKeyFromHost } from '@clerk/react/internal';
import { shadcn } from '@clerk/themes';
import { useGetProfile, getGetProfileQueryKey, setUnauthorizedHandler } from '@workspace/api-client-react';
import { ErrorBoundary, type ErrorFallbackProps } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { AgentPage, ApplicationsPage, CalendarPage, DashboardPage, DiscoverPage, LandingPage, NotificationsPage, OnboardingPage, OpportunityDetailPage, PlanDetailPage, SavedPage, SettingsPage } from '@/pages/pages';
import { Route, Switch, Redirect, useLocation, useSearch, Router as WouterRouter } from 'wouter';
import { ErrorState, LoadingState, isMissingProfileError } from '@/components/shared';
import { useI18n } from '@/lib/i18n';
import { clerkLocalizations } from '@/lib/clerk-localizations';
import { isAuthPath, safeReturnPath, stripBasePath } from '@/lib/auth-routing';

const queryClient = new QueryClient();
const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const clerkPubKey = publishableKeyFromHost(window.location.hostname, import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;

const clerkAppearance = {
  theme: shadcn,
  cssLayerName: 'clerk',
  options: {
    logoPlacement: 'inside' as const,
    logoLinkUrl: basePath || '/',
    logoImageUrl: `${window.location.origin}${basePath}/logo.svg`,
  },
  variables: {
    colorPrimary: '#287f73',
    colorForeground: '#18343b',
    colorMutedForeground: '#6c7d80',
    colorDanger: '#b75c4e',
    colorBackground: '#fffdf8',
    colorInput: '#fffdf8',
    colorInputForeground: '#18343b',
    colorNeutral: '#d9e0da',
    fontFamily: 'DM Sans, sans-serif',
    borderRadius: '0.75rem',
  },
  elements: {
    rootBox: 'w-full flex justify-center',
    cardBox: 'bg-[#fffdf8] rounded-2xl w-[440px] max-w-full overflow-hidden',
    card: '!shadow-none !border-0 !bg-transparent !rounded-none',
    footer: '!shadow-none !border-0 !bg-transparent !rounded-none',
    headerTitle: 'font-display text-[#18343b]',
    headerSubtitle: 'text-[#6c7d80]',
    socialButtonsBlockButtonText: 'text-[#18343b]',
    formFieldLabel: 'text-[#18343b]',
    footerActionLink: 'text-[#287f73]',
    footerActionText: 'text-[#6c7d80]',
    dividerText: 'text-[#6c7d80]',
    identityPreviewEditButton: 'text-[#287f73]',
    formFieldSuccessText: 'text-[#287f73]',
    alertText: 'text-[#b75c4e]',
    logoBox: 'mb-4',
    logoImage: 'max-h-10',
    socialButtonsBlockButton: 'border-[#d9e0da] bg-[#fffdf8]',
    formButtonPrimary: 'bg-[#287f73] hover:bg-[#236d63]',
    formFieldInput: 'border-[#d9e0da] bg-[#fffdf8]',
    footerAction: 'border-t border-[#d9e0da]',
    dividerLine: 'bg-[#d9e0da]',
    alert: 'border-[#b75c4e]/30 bg-[#b75c4e]/5',
    otpCodeFieldInput: 'border-[#d9e0da]',
    formFieldRow: 'mb-4',
    main: 'bg-transparent',
  },
};

function authPath(mode: 'sign-in' | 'sign-up', returnTo: string | null): string {
  const path = `${basePath}/${mode}`;
  return returnTo ? `${path}?redirect=${encodeURIComponent(returnTo)}` : path;
}

function AuthPage({ mode, returnTo }: { mode: 'sign-in' | 'sign-up'; returnTo: string | null }) {
  const forceRedirectUrl = returnTo ? `${basePath}${returnTo}` : basePath || '/';
  return <div className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-10">{mode === 'sign-in' ? <SignIn routing="path" path={`${basePath}/sign-in`} signUpUrl={authPath('sign-up', returnTo)} forceRedirectUrl={forceRedirectUrl} /> : <SignUp routing="path" path={`${basePath}/sign-up`} signInUrl={authPath('sign-in', returnTo)} forceRedirectUrl={forceRedirectUrl} />}</div>;
}

function AuthRoute({ mode }: { mode: 'sign-in' | 'sign-up' }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { t } = useI18n();
  const [search] = useSearch();
  if (!isLoaded) return <div className="min-h-[100dvh] bg-background px-6 py-20"><LoadingState label={t('auth.checkingWorkspace')} /></div>;
  const redirect = new URLSearchParams(search).get('redirect');
  const returnTo = safeReturnPath(redirect, window.location.origin, basePath);
  if (isSignedIn) return <Redirect to={returnTo || '/'} replace />;
  if (redirect !== null && !returnTo) return <Redirect to={authPath(mode, null)} replace />;
  return <AuthPage mode={mode} returnTo={returnTo} />;
}

function ProtectedRoute({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { t } = useI18n();
  const [location] = useLocation();
  const [search] = useSearch();
  if (!isLoaded) return <div className="min-h-[100dvh] bg-background px-6 py-20"><LoadingState label={t('auth.checkingWorkspace')} /></div>;
  if (!isSignedIn) {
    const returnTo = safeReturnPath([location, search, window.location.hash].filter(Boolean).join(''), window.location.origin, basePath) || '/dashboard';
    return <Redirect to={`/sign-in?redirect=${encodeURIComponent(returnTo)}`} replace />;
  }
  return <>{children}</>;
}

function HomeRoute() {
  const { isLoaded, isSignedIn } = useAuth();
  const { t } = useI18n();
  const profile = useGetProfile({ query: { queryKey: getGetProfileQueryKey(), enabled: isLoaded && isSignedIn } });
  if (!isLoaded) return <LoadingState label={t('auth.loadingApp')} />;
  if (!isSignedIn) return <LandingPage />;
  if (profile.isLoading) return <div className="min-h-[100dvh] bg-background px-6 py-20"><LoadingState label={t('auth.checkingProfile')} /></div>;
  if (profile.isError && !isMissingProfileError(profile.error)) return <div className="min-h-[100dvh] bg-background px-6 py-20"><ErrorState title={t('errors.profileLoad')} onRetry={() => { void profile.refetch(); }} /></div>;
  // The profile API creates this local record only when onboarding is submitted;
  // its current schema has no separate onboarding-completion boolean.
  return <Redirect to={profile.data ? '/dashboard' : '/onboarding'} replace />;
}

function Router() {
  return <RoutedErrorBoundary><Switch>
    <Route path="/" component={HomeRoute} />
    <Route path="/sign-in/*?" component={() => <AuthRoute mode="sign-in" />} />
    <Route path="/sign-up/*?" component={() => <AuthRoute mode="sign-up" />} />
    <Route path="/onboarding" component={() => <ProtectedRoute><OnboardingPage /></ProtectedRoute>} />
    <Route path="/dashboard" component={() => <ProtectedRoute><DashboardPage /></ProtectedRoute>} />
    <Route path="/discover" component={() => <ProtectedRoute><DiscoverPage /></ProtectedRoute>} />
    <Route path="/opportunities/:id" component={() => <ProtectedRoute><OpportunityDetailPage /></ProtectedRoute>} />
    <Route path="/saved" component={() => <ProtectedRoute><SavedPage /></ProtectedRoute>} />
    <Route path="/applications" component={() => <ProtectedRoute><ApplicationsPage /></ProtectedRoute>} />
    <Route path="/applications/:id" component={() => <ProtectedRoute><PlanDetailPage /></ProtectedRoute>} />
    <Route path="/calendar" component={() => <ProtectedRoute><CalendarPage /></ProtectedRoute>} />
    <Route path="/notifications" component={() => <ProtectedRoute><NotificationsPage /></ProtectedRoute>} />
    <Route path="/agent" component={() => <ProtectedRoute><AgentPage /></ProtectedRoute>} />
    <Route path="/settings" component={() => <ProtectedRoute><SettingsPage /></ProtectedRoute>} />
    <Route component={NotFound} />
  </Switch></RoutedErrorBoundary>;
}

function RoutedErrorFallback({ error, resetError }: ErrorFallbackProps) {
  const { t } = useI18n();
  return <div className="flex min-h-[100dvh] items-center justify-center bg-background px-6 py-20"><div className="max-w-lg text-center"><h1 className="font-display text-3xl text-foreground">{t('errors.boundaryTitle')}</h1><p className="mt-3 text-sm leading-6 text-muted-foreground">{t('errors.boundaryCopy')}</p>{import.meta.env.DEV && <pre className="mt-4 overflow-x-auto rounded-xl bg-muted p-3 text-left text-xs text-foreground">{error.message || String(error)}</pre>}<button type="button" onClick={resetError} className="interactive-control press-feedback mt-5 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground">{t('common.tryAgain')}</button></div></div>;
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location} FallbackComponent={RoutedErrorFallback}>{children}</ErrorBoundary>;
}

function AuthQueryCacheReset({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const { t } = useI18n();
  const previousUserId = useRef<string | null | undefined>(undefined);
  const [readyUserId, setReadyUserId] = useState<string | null | undefined>(undefined);
  const currentUserId = isLoaded ? (isSignedIn ? userId ?? null : null) : undefined;

  useEffect(() => {
    if (!isLoaded) return;
    if (previousUserId.current !== undefined && previousUserId.current !== currentUserId) {
      queryClient.clear();
    }
    previousUserId.current = currentUserId;
    setReadyUserId(currentUserId);
  }, [isLoaded, currentUserId]);

  // Do not mount protected queries until the previous account's cache is gone.
  if (!isLoaded || readyUserId !== currentUserId) {
    return <div className="min-h-[100dvh] bg-background px-6 py-20"><LoadingState label={t('auth.checkingWorkspace')} /></div>;
  }
  return <>{children}</>;
}

function SessionExpiryHandler() {
  const { isLoaded, isSignedIn } = useAuth();
  const { signOut } = useClerk();
  const [location] = useLocation();
  const [search] = useSearch();
  const handlingExpiry = useRef(false);

  useEffect(() => {
    if (!isSignedIn) handlingExpiry.current = false;
  }, [isSignedIn]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (!isLoaded || !isSignedIn || handlingExpiry.current || isAuthPath(location, basePath)) return;
      handlingExpiry.current = true;
      queryClient.clear();
      const returnTo = safeReturnPath([location, search, window.location.hash].filter(Boolean).join(''), window.location.origin, basePath) || '/dashboard';
      const redirectUrl = new URL(authPath('sign-in', returnTo), window.location.origin).toString();
      void signOut({ redirectUrl }).catch(() => {
        handlingExpiry.current = false;
      });
    });
    return () => setUnauthorizedHandler(null);
  }, [isLoaded, isSignedIn, location, search, signOut]);

  return null;
}

function ClerkApp() {
  const [, setLocation] = useLocation();
  const { locale } = useI18n();

  return (
    <ClerkProvider
      publishableKey={clerkPubKey!}
      proxyUrl={clerkProxyUrl}
      localization={clerkLocalizations[locale]}
      appearance={clerkAppearance}
      signInUrl={`${basePath}/sign-in`}
      signUpUrl={`${basePath}/sign-up`}
      routerPush={(to) => setLocation(stripBasePath(to, basePath))}
      routerReplace={(to) => setLocation(stripBasePath(to, basePath), { replace: true })}
    >
      <QueryClientProvider client={queryClient}>
        <SessionExpiryHandler />
        <AuthQueryCacheReset><TooltipProvider><Router /><Toaster /></TooltipProvider></AuthQueryCacheReset>
      </QueryClientProvider>
    </ClerkProvider>
  );
}

function App() {
  if (!clerkPubKey) throw new Error('Missing VITE_CLERK_PUBLISHABLE_KEY.');
  return <WouterRouter base={basePath}><ClerkApp /></WouterRouter>;
}

export default App;