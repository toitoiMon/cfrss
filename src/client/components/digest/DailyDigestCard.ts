import { aiErrorMessage } from '../../services/llm-response';
/**
 * DailyDigestCard — displays the daily LLM-generated digest on the home page.
 *
 * Behavior:
 * 1. On entry, read the server-selected day cache; generation requires a click.
 * 2. If cached digest exists for today → display immediately.
 * 3. If not cached → show an explicit generate button. Never generate on entry.
 * 4. Shows "Skip" button during loading, 120s generation timeout and at most 3 manual generation attempts.
 * 5. If no articles → show "No new content today" message.
 *
 * Requirements: 7.1, 7.2, 7.4, 7.5, 7.6
 */

import { t } from '../../services/i18n.js';
import { renderMarkdown } from '../../services/markdown.js';

export interface DailyDigest {
  date: string;
  content: string;
  articleCount: number;
  generatedAt: string;
}

type DigestState = 'idle' | 'loading' | 'success' | 'error' | 'timeout' | 'empty' | 'skipped';

const TIMEOUT_MS = 120000;
const MAX_RETRIES = 3;

export class DailyDigestCard {
  private container: HTMLElement;
  private destroyed = false;
  private state: DigestState = 'idle';
  private digest: DailyDigest | null = null;
  private retryCount = 0;
  private abortController: AbortController | null = null;
  private timeoutId: ReturnType<typeof setTimeout> | null = null;
  private errorMessage = '';

  constructor(container: HTMLElement) {
    this.container = container;
  }

  /**
   * Initialize the digest card — check if we should load digest today.
   */
  async init(): Promise<void> {
    await this.fetchCachedDigest();
  }

  /**
   * Clean up resources (abort pending requests, clear timers).
   */
  destroy(): void {
    this.destroyed = true;
    this.abort();
  }

  /**
   * Fetch the cached digest for a given date.
   * If not cached, waits for a user click.
   */
  private async fetchCachedDigest(): Promise<void> {
    this.setState('loading');
    this.abortController?.abort();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    try {
      const response = await fetch('/api/llm/digest', { signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = (await response.json()) as { digest: DailyDigest | null };
      if (this.destroyed || signal.aborted) return;

      if (data.digest) {
        // Cached digest exists
        if (data.digest.articleCount === 0) {
          this.setState('empty');
        } else {
          this.digest = data.digest;
          this.setState('success');
        }
      } else {
        // Cache miss never spends AI quota without a click.
        this.setState('idle');
      }
    } catch {
      if (signal.aborted) return;
      this.errorMessage = t('network_error');
      this.setState('error');
    }
  }

  /**
   * Generate digest via POST /api/llm/digest/generate with timeout.
   */
  private async generateDigest(): Promise<void> {
    if (this.retryCount >= MAX_RETRIES) {
      this.errorMessage = t('timeout');
      this.setState('error');
      return;
    }

    this.retryCount++;
    this.setState('loading');
    this.abortController = new AbortController();

    // Allow bounded generation time; no automatic retry on timeout.
    this.timeoutId = setTimeout(() => {
      this.abortController?.abort();
      this.errorMessage = t('timeout');
      this.setState('timeout');
    }, TIMEOUT_MS);

    try {
      const response = await fetch('/api/llm/digest/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: this.abortController.signal,
      });

      this.clearTimeout();

      if (!response.ok) {
        const error = await response.json() as { code?: string };
        throw new Error(error.code ?? `LLM_HTTP_${response.status}`);
      }

      const data = (await response.json()) as { digest: DailyDigest };

      if (data.digest.articleCount === 0) {
        this.setState('empty');
      } else {
        this.digest = data.digest;
        this.setState('success');
      }
    } catch (err) {
      this.clearTimeout();

      if (err instanceof Error && err.name === 'AbortError') {
        // Timeout already handled by the setTimeout callback
        if (this.state !== 'timeout') {
          this.errorMessage = t('timeout');
          this.setState('timeout');
        }
      } else {
        this.errorMessage = aiErrorMessage(err);
        this.setState('error');
      }
    }
  }

  /**
   * Retry digest generation (user clicks retry button).
   */
  private handleRetry = (): void => { void this.generateDigest(); };

  /**
   * User clicked "Skip" during loading — hide the loading state.
   */
  private handleSkip = (): void => {
    this.abort();
    this.setState('skipped');
  };

  /**
   * Abort pending request and clear timeout.
   */
  private abort(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.clearTimeout();
  }

  /**
   * Clear the timeout timer.
   */
  private clearTimeout(): void {
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
  }

  /**
   * Update component state and re-render.
   */
  private setState(newState: DigestState): void {
    if (this.destroyed) return;
    this.state = newState;
    this.render();
  }

  /**
   * Render the component based on current state.
   */
  private render(): void {
    this.container.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'daily-digest-card';
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', t('daily_digest'));

    switch (this.state) {
      case 'loading':
        card.appendChild(this.renderLoading());
        break;
      case 'success':
        card.appendChild(this.renderContent());
        break;
      case 'empty':
        card.appendChild(this.renderEmpty());
        break;
      case 'error':
        card.appendChild(this.renderError());
        break;
      case 'timeout':
        card.appendChild(this.renderTimeout());
        break;
      case 'skipped':
        // Show nothing (or minimal collapsed card)
        return;
      case 'idle': {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'digest-btn';
        button.textContent = t('generate_digest');
        button.addEventListener('click', () => void this.generateDigest());
        card.appendChild(button);
        break;
      }
      default: return;
    }

    this.container.appendChild(card);
  }

  /**
   * Render loading state: a centered signal-wave orb, the title, an animated
   * caption and a skip button.
   */
  private renderLoading(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'digest-loading';

    wrapper.appendChild(this.buildOrb());

    const header = document.createElement('h2');
    header.className = 'digest-title';
    header.textContent = t('daily_digest');

    const status = document.createElement('p');
    status.className = 'digest-loading__status';
    status.setAttribute('aria-live', 'polite');

    // The i18n string already ends with an ellipsis. Strip it so the dots can
    // animate on their own — keeps every translation working unchanged.
    const label = document.createElement('span');
    label.className = 'digest-loading__label';
    label.textContent = t('loading_digest').replace(/[.\u2026\s]+$/, '');

    const dots = document.createElement('span');
    dots.className = 'digest-loading__dots';
    dots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) {
      dots.appendChild(document.createElement('i'));
    }

    status.appendChild(label);
    status.appendChild(dots);

    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'digest-btn digest-btn-skip';
    skipBtn.textContent = t('skip');
    skipBtn.addEventListener('click', this.handleSkip);

    wrapper.appendChild(header);
    wrapper.appendChild(status);
    wrapper.appendChild(skipBtn);

    return wrapper;
  }

  /**
   * Build the loading orb: three concentric signal waves rippling out of a
   * pulsing core, echoing the app's RSS-wave logo.
   */
  private buildOrb(): HTMLElement {
    const orb = document.createElement('div');
    orb.className = 'digest-orb';
    orb.setAttribute('aria-hidden', 'true');

    const halo = document.createElement('span');
    halo.className = 'digest-orb__halo';
    orb.appendChild(halo);

    for (let i = 1; i <= 3; i++) {
      const ring = document.createElement('span');
      ring.className = `digest-orb__ring digest-orb__ring--${i}`;
      orb.appendChild(ring);
    }

    const core = document.createElement('span');
    core.className = 'digest-orb__core';
    orb.appendChild(core);

    return orb;
  }

  /**
   * Render digest content with markdown rendering.
   */
  private renderContent(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'digest-content';

    const header = document.createElement('h2');
    header.className = 'digest-title';
    header.textContent = t('daily_digest');

    const body = document.createElement('div');
    body.className = 'digest-body';
    body.innerHTML = renderMarkdown(this.digest?.content ?? '');

    wrapper.appendChild(header);
    wrapper.appendChild(body);

    return wrapper;
  }

  /**
   * Render empty state — no new content today.
   */
  private renderEmpty(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'digest-empty';

    const header = document.createElement('h2');
    header.className = 'digest-title';
    header.textContent = t('daily_digest');

    const msg = document.createElement('p');
    msg.className = 'digest-empty-message';
    msg.textContent = t('no_new_content');

    wrapper.appendChild(header);
    wrapper.appendChild(msg);

    return wrapper;
  }

  /**
   * Render error state with retry button.
   */
  private renderError(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'digest-error';

    const header = document.createElement('h2');
    header.className = 'digest-title';
    header.textContent = t('daily_digest');

    const msg = document.createElement('p');
    msg.className = 'digest-error-message';
    msg.setAttribute('role', 'alert');
    msg.textContent = this.errorMessage;

    wrapper.appendChild(header);
    wrapper.appendChild(msg);

    // Show retry button if retries remaining
    if (this.retryCount < MAX_RETRIES) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'digest-btn digest-btn-retry';
      retryBtn.textContent = `${t('retry')} (${MAX_RETRIES - this.retryCount})`;
      retryBtn.addEventListener('click', this.handleRetry);
      wrapper.appendChild(retryBtn);
    }

    return wrapper;
  }

  /**
   * Render timeout state with retry option.
   */
  private renderTimeout(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'digest-timeout';

    const header = document.createElement('h2');
    header.className = 'digest-title';
    header.textContent = t('daily_digest');

    const msg = document.createElement('p');
    msg.className = 'digest-timeout-message';
    msg.setAttribute('role', 'alert');
    msg.textContent = t('timeout');

    wrapper.appendChild(header);
    wrapper.appendChild(msg);

    // Show retry button if retries remaining
    if (this.retryCount < MAX_RETRIES) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'digest-btn digest-btn-retry';
      retryBtn.textContent = `${t('retry')} (${MAX_RETRIES - this.retryCount})`;
      retryBtn.addEventListener('click', this.handleRetry);
      wrapper.appendChild(retryBtn);
    }

    return wrapper;
  }

}
