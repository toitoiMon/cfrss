/**
 * SPA entry point.
 * Initializes the app shell, sets up hash-based routing, and detects viewport layout.
 * An auth gate runs first: the Worker requires a Bearer token on every API call.
 */

import { filterFromRoute } from './services/article-filter';
import { getCurrentRoute } from './router';
import { initRouter } from './router.js';
import { AppShell } from './components/AppShell.js';
import { LoginGate, getStoredToken, clearStoredToken } from './components/LoginGate.js';
import { installListenPlayer } from './components/player/ListenPlayer.js';
import { openReaderSession } from './services/reader-cache';
import { getArticles, getSubscriptions, getCategories, setAuthToken, installFetchAuth } from './services/api.js';
import { initPWA } from './services/pwa.js';
import { initTheme } from './services/theme.js';
import { initI18n, loadLanguageFromServer } from './services/i18n.js';

/**
 * Start the application (after successful authentication).
 */
async function startApp(appEl: HTMLElement): Promise<void> {
  // Attach the Bearer token to every /api/* request (many components use raw fetch)
  installFetchAuth();

  // Initialize i18n from the browser language, then apply the preference
  // stored in Config_Store BEFORE the first render so no mixed-language
  // first paint occurs.
  initI18n();
  void loadLanguageFromServer();

  initRouter();

  const shell = new AppShell(appEl);
  shell.init();

  // The floating read-aloud player lives on <body>, outside #app, so that
  // article navigation (which rebuilds the app shell's content) cannot
  // destroy it. Idempotent, and only mounted once the user is signed in.
  installListenPlayer();

  // Ensure default hash route is set
  if (!window.location.hash || window.location.hash === '') {
    window.location.hash = '#/';
  }

  // Initialize PWA support (Service Worker registration, update detection)
  initPWA();

  // Sync theme with server (the inline script in index.html already
  // applied the theme before paint, this just reconciles with Config_Store)
  initTheme();
}

/**
 * Show the login screen. On successful verification the app boots.
 */
function showLogin(appEl: HTMLElement): void {
  appEl.innerHTML = '';
  const gate = new LoginGate(appEl, () => {
    gate.destroy();
    void openReaderSession().then(() => startApp(appEl));
  });
  gate.init();
}

/**
 * Bootstrap the application: authenticate first, then start the app shell.
 */
function bootstrap(): void {
  // Detect the interface language before anything renders (incl. the login gate)
  initI18n();

  const appEl = document.getElementById('app');
  if (!appEl) {
    console.error('[CFRSS] #app mount point not found');
    return;
  }

  const saved = getStoredToken();
  if (saved) {
    // Existing credentials are used by the server as before; local reading
    // does not wait for a remote authentication probe. Explicit 401 revokes it.
    setAuthToken(saved);
    void openReaderSession().then(() => startApp(appEl));
  } else {
    showLogin(appEl);
  }
}

window.addEventListener('online', () => {
  if(!getStoredToken())return;
  const filter=filterFromRoute(getCurrentRoute());
  void Promise.allSettled([getSubscriptions(true),getCategories(true),getArticles({subscriptionId:filter.feedId??undefined,categoryId:filter.categoryId??undefined,limit:20,offset:0},true)]);
});
window.addEventListener('reader-auth-revoked', async () => { await clearStoredToken(); window.location.reload(); });
window.addEventListener('storage', event => {
  if (event.key === 'cfrss_auth_token') window.location.reload();
});

// Boot when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}
