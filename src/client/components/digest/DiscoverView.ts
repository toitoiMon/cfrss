import { t } from '../../services/i18n';
import { navigate } from '../../router';
import { DailyDigestCard } from './DailyDigestCard';

// Memory only; survives route changes, resets on page reload, never a user profile.
const seen = new Set<string>();
interface DiscoveryArticle { id: string; title: string; feedTitle: string; isRead: boolean }
export class DiscoverView {
  private card: DailyDigestCard | null = null;
  private abort: AbortController | null = null;
  private destroyed = false;
  private mode: 'random' | 'digest' = 'random';
  private content: HTMLElement;
  constructor(private container: HTMLElement, private onSelect?: (id: string, ids: string[]) => void) {
    this.content = document.createElement('div');
  }
  async init(): Promise<void> { await this.show('random'); }
  destroy(): void { this.destroyed = true; this.abort?.abort(); this.card?.destroy(); }
  private async show(mode: 'random' | 'digest'): Promise<void> {
    this.mode = mode;
    this.abort?.abort(); this.card?.destroy(); this.card = null;
    this.container.innerHTML = '';
    const tabs = document.createElement('div'); tabs.className = 'discover-tabs';
    for (const [value, key] of [['random', 'random_reading'], ['digest', 'daily_digest']] as const) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = t(key);
      button.setAttribute('aria-pressed', String(mode === value));
      button.addEventListener('click', () => void this.show(value)); tabs.appendChild(button);
    }
    this.container.appendChild(tabs);
    this.content = document.createElement('div'); this.container.appendChild(this.content);
    if (mode === 'digest') { this.card = new DailyDigestCard(this.content); await this.card.init(); }
    else await this.loadBatch();
  }
  private async loadBatch(reset = false): Promise<void> {
    this.abort?.abort(); this.abort = new AbortController();
    const signal = this.abort.signal;
    this.content.innerHTML = '';
    const status = document.createElement('p'); status.setAttribute('role', 'status'); status.textContent = t('generating');
    this.content.appendChild(status);
    try {
      const exclude = reset ? [] : [...seen].slice(-500);
      const response = await fetch('/api/discover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exclude }), signal });
      if (!response.ok) throw new Error('Failed to load discovery');
      const { articles } = await response.json() as { articles: DiscoveryArticle[] };
      if (this.destroyed || signal.aborted || this.mode !== 'random') return;
      if (!articles.length && exclude.length && !reset) { await this.loadBatch(true); return; }
      if (reset) seen.clear();
      status.textContent = articles.length ? '' : t('no_articles');
      const list = document.createElement('div'); list.className = 'discover-grid';
      for (const article of articles) {
        seen.add(article.id);
        const button = document.createElement('button'); button.type = 'button';
        button.className = `discover-card${article.isRead ? ' read' : ''}`;
        const source = document.createElement('span'); source.className = 'discover-card__source'; source.textContent = article.feedTitle;
        const title = document.createElement('h3'); title.textContent = article.title;
        button.appendChild(source); button.appendChild(title);
        button.addEventListener('click', () => {
          if (this.onSelect) this.onSelect(article.id, articles.map(a => a.id));
          else navigate(`/articles/${encodeURIComponent(article.id)}`);
        });
        list.appendChild(button);
      }
      // Bound memory even in unusually long sessions.
      while (seen.size > 1000) seen.delete(seen.values().next().value!);
      this.content.appendChild(list);
    } catch {
      if (signal.aborted || this.destroyed) return;
      status.textContent = t('network_error');
    }
    if (signal.aborted || this.destroyed) return;
    const next = document.createElement('button'); next.type = 'button'; next.textContent = t('next_batch');
    next.addEventListener('click', () => void this.loadBatch()); this.content.appendChild(next);
  }
}
