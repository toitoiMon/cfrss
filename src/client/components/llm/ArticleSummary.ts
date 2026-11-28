import { readAIResponse, aiErrorMessage } from '../../services/llm-response';
/**
 * ArticleSummary — displays an LLM-generated article summary.
 * Calls POST /api/llm/summarize with the articleId.
 * Supports cached responses (instant render) and streaming SSE (typewriter effect).
 * Shows loading state ("Generating…") and error with retry on failure.
 * Renders the summary above the article content.
 *
 * Requirements: 8.1, 8.2, 8.3, 8.4, 8.5
 */

import { t } from '../../services/i18n.js';

export interface ArticleSummaryOptions {
  /** Container element to render into (inserted above article body) */
  container: HTMLElement;
  /** The article ID to summarize */
  articleId: string;
}

type SummaryState = 'idle' | 'loading' | 'streaming' | 'done' | 'error';

export class ArticleSummary {
  private container: HTMLElement;
  private articleId: string;
  private state: SummaryState = 'idle';
  private content = '';
  private errorMessage = '';
  private abortController: AbortController | null = null;
  private retryCount = 0;
  private readonly MAX_RETRIES = 3;

  constructor(options: ArticleSummaryOptions) {
    this.container = options.container;
    this.articleId = options.articleId;
  }

  /**
   * Start the summarization process — fetch from API and render progressively.
   */
  async start(): Promise<void> {
    this.state = 'loading';
    this.content = '';
    this.render();

    this.abortController?.abort();
    this.abortController = new AbortController();
    const { signal } = this.abortController;

    try {
      const response = await fetch('/api/llm/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articleId: this.articleId }),
        signal,
      });

      this.state = 'streaming';
      const content = await readAIResponse(response, signal);
      if (signal.aborted) return;
      this.content = content;
      this.state = 'done';
      this.render();
    } catch (err: unknown) {
      if (signal.aborted) return;
      this.errorMessage = aiErrorMessage(err);
      this.state = 'error';
      this.render();
    }
  }

  /**
   * Abort any in-progress request and clean up.
   */
  destroy(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.container.innerHTML = '';
  }

  /**
   * Full render based on current state.
   */
  private render(): void {
    this.container.innerHTML = '';
    // Keep the slot's own class (toggleSummary relies on it to remove the panel)
    this.container.classList.add('article-summary');
    this.container.setAttribute('role', 'region');
    this.container.setAttribute('aria-label', t('summary_label'));

    switch (this.state) {
      case 'idle':
        break;

      case 'loading':
        this.renderLoading();
        break;

      case 'streaming':
      case 'done':
        this.renderContent();
        break;

      case 'error':
        this.renderError();
        break;
    }
  }

  /**
   * Render the loading indicator.
   */
  private renderLoading(): void {
    this.container.innerHTML = `
      <div class="summary-loading" aria-live="polite">
        <span class="summary-spinner" aria-hidden="true"></span>
        <span>${this.escapeHtml(t('generating'))}</span>
      </div>
    `;
  }

  /**
   * Render the summary content (progressive or final).
   */
  private renderContent(): void {
    const existingContent = this.container.querySelector('.summary-content');
    if (existingContent) {
      // Update text without full re-render to preserve scroll position
      existingContent.innerHTML = this.content;
      return;
    }

    this.container.innerHTML = `
      <div class="summary-wrapper">
        <div class="summary-header">
          <strong>${this.escapeHtml(t('summary_label'))}</strong>
          ${this.state === 'streaming' ? '<span class="summary-streaming-indicator" aria-hidden="true">●</span>' : ''}
        </div>
        <div class="summary-content" aria-live="polite">${this.content}</div>
      </div>
    `;
  }

  /**
   * Render the error state with retry button.
   */
  private renderError(): void {
    const canRetry = this.retryCount < this.MAX_RETRIES;
    this.container.innerHTML = `
      <div class="summary-error" role="alert">
        <span>${this.escapeHtml(this.errorMessage || t('network_error'))}</span>
        ${canRetry ? `
          <button class="summary-retry-btn" type="button" 
                  style="min-width:44px;min-height:44px;"
                  aria-label="${this.escapeHtml(t('retry'))}">
            ${this.escapeHtml(t('retry'))}
          </button>
        ` : ''}
      </div>
    `;

    if (canRetry) {
      const retryBtn = this.container.querySelector('.summary-retry-btn');
      retryBtn?.addEventListener('click', () => this.retry());
    }
  }

  /**
   * Retry the summarization.
   */
  private retry(): void {
    this.retryCount++;
    this.abortController?.abort();
    this.start();
  }

  /**
   * Escape HTML to prevent XSS.
   */
  private escapeHtml(str: string): string {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
}
