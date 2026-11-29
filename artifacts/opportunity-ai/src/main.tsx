import { createRoot } from 'react-dom/client';

import App from './App';
import { ErrorBoundary } from '@/components/error-boundary';
import { I18nProvider } from '@/lib/i18n';
import { isAuthPath, safeReturnPath } from '@/lib/auth-routing';

import './index.css';

const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const currentUrl = new URL(window.location.href);
if (isAuthPath(currentUrl.pathname, basePath)) {
  const redirect = currentUrl.searchParams.get('redirect');
  if (redirect !== null && !safeReturnPath(redirect, currentUrl.origin, basePath)) {
    currentUrl.searchParams.delete('redirect');
    window.history.replaceState(window.history.state, '', `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
  }
}

createRoot(document.getElementById('root')!, {
  // Keeps caught errors off reportError(), which would raise the dev overlay.
  onCaughtError: (error, errorInfo) => {
    console.error(error, errorInfo.componentStack);
  },
}).render(
  <I18nProvider>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </I18nProvider>,
);
