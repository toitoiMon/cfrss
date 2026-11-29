import { readerValues, recentArticleIds } from '../services/reader-cache';
/**
 * ArticlePane — Folo-style article preview list (middle column).
 * Cards show feed favicon, feed title, relative time, article title,
 * a plain-text excerpt and a thumbnail extracted from the summary HTML.
 * Supports infinite scroll, unread-only toggle and per-feed filtering.
 */

import { readerDataState, readerLastError, articlePageKey, getSubscriptions, getArticles, refreshFeeds, refreshFeedback } from '../services/api.js';
import { t, onLanguageChange } from '../services/i18n.js';
import type { Article } from '../../types/index.js';

const PAGE_SIZE = 20;

export interface ArticlePaneOptions {
  onSelect: (articleId: string) => void;
  /** feed title lookup for card headers */
  feedTitleOf: (subscriptionId: string) => string;
  feedUrlOf: (subscriptionId: string) => string;
  /** category title lookup for the pane header */
  categoryTitleOf: (categoryId: string) => string;
}

interface PaneArticle extends Article {
  excerpt: string;
  thumbnail: string;
}

function stripHtml(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  return (div.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function firstImage(html: string): string {
  const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return m ? m[1] : '';
}

function relativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return t('time_now');
  if (minutes < 60) return `${minutes} ${t('time_minutes')}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${t('time_hours')}`;
  const days = Math.floor(hours / 24);
  return `${days} ${t('time_days')}`;
}

export class ArticlePane {
  private element: HTMLElement;
  private refreshMessage = '';
  private refreshStatusEl: HTMLElement | null = null;
  private articles: PaneArticle[] = [];
  private loading = false;
  private hasMore = true;
  private offset = 0;
  private feedId: string | null = null;
  private categoryId: string | null = null;
  /**
   * Unread-only is the default: an RSS reader is a queue of things you haven't
   * read yet, so opening on "everything" buries the new items among old ones.
   * The "全部" segment switches to the full list.
   */
  private unreadOnly = true;
  private recent = false;
  private loadError = '';
  private loaded = false;
  private destroyed = false;
  private generation = 0;
  private selectedId: string | null = null;
  private options: ArticlePaneOptions;
  private unsubscribeLang: (() => void) | null = null;
  private listEl: HTMLElement | null = null;
  private headerTitleEl: HTMLElement | null = null;
  private scrollEl: HTMLElement | null = null;
  private refreshing = false;

  constructor(container: HTMLElement, filter: { feedId: string | null; categoryId: string | null }, options: ArticlePaneOptions) {
    this.element = document.createElement('section');
    this.element.className = 'article-pane';
    this.feedId = filter.feedId;
    this.categoryId = filter.categoryId;
    this.options = options;
    this.unsubscribeLang = onLanguageChange(() => this.render());
    container.appendChild(this.element);
    void this.reload();
  }

  getElement(): HTMLElement {
    return this.element;
  }

  destroy(): void {
    this.destroyed = true; this.generation++;
    this.unsubscribeLang?.();
    this.unsubscribeLang = null;
    this.scrollEl?.removeEventListener('scroll', this.handleScroll);
  }

  getArticleIds(): string[] {
    return this.articles.map((a) => a.id);
  }

  /** Update a card's read state locally (no refetch). */
  markRead(articleId: string): void {
    const article = this.articles.find((a) => a.id === articleId);
    if (article && !article.isRead) {
      article.isRead = true;
      this.element
        .querySelector(`.article-pane__card[data-id="${articleId}"]`)
        ?.classList.add('read');
    }
  }

  /** Change the feed/category filter and reload. */
  setFilter(filter: { feedId: string | null; categoryId: string | null }): void {
    if (filter.feedId === this.feedId && filter.categoryId === this.categoryId) return;
    this.feedId = filter.feedId;
    this.categoryId = filter.categoryId;
    this.generation++; this.loading = false; this.articles = []; this.loaded = false;
    void this.reload();
  }

  /** Highlight the article open in the reader. */
  setSelected(articleId: string | null): void {
    this.selectedId = articleId;
    this.element.querySelectorAll('.article-pane__card').forEach((el) => {
      el.classList.toggle('active', el.getAttribute('data-id') === articleId);
    });

  }

  async reload(force = false): Promise<void> {
    this.offset = 0;
    this.hasMore = true;
    await this.loadMore(true, force);
  }

  private async loadMore(replace = false, force = false): Promise<void> {
    if (this.loading || !this.hasMore) return;
    this.loading = true; this.loadError = ''; const generation = ++this.generation; this.render();

    try {
      const ids = this.recent ? await recentArticleIds() : [];
      const records = this.recent ? await readerValues<Article>('metadata') : [];
      const subscriptions = this.recent && this.categoryId ? await getSubscriptions() : [];
      const data = this.recent ? { articles: ids.map(id => records.find(a => a.id === id)).filter((a): a is Article => !!a && (!this.feedId || a.subscriptionId === this.feedId) && (!this.categoryId || subscriptions.some(s => s.id === a.subscriptionId && s.categoryId === this.categoryId))), truncated: false } : await getArticles({
        subscriptionId: this.feedId ?? undefined,
        categoryId: this.categoryId ?? undefined,
        unread: this.unreadOnly || undefined,
        limit: PAGE_SIZE,
        offset: this.offset,
      }, force);
      if (this.destroyed || generation !== this.generation) return;
      if (replace) this.articles = [];
      this.loaded = true;
      for (const a of data.articles) {
        if (this.articles.some(existing => existing.id === a.id || !!a.sourceUrl && existing.sourceUrl === a.sourceUrl)) continue;
        this.articles.push({
          ...a,
          excerpt: stripHtml(a.summary || '').slice(0, 120),
          thumbnail: firstImage(a.summary || ''),
        });
      }
      this.offset += data.articles.length;
      this.hasMore = !data.truncated && data.articles.length === PAGE_SIZE;
    } catch {
      this.loadError = '连接失败，已有文章已保留。请联网后重试。';
    } finally {
      if (generation === this.generation) { this.loading = false; if (!this.destroyed) this.render(); }
    }
  }

  private handleScroll = (): void => {
    const el = this.scrollEl;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80) {
      void this.loadMore();
    }
  };

  private async handleRefresh(fetchRss = false): Promise<void> {
    if (this.refreshing || this.loading) return;
    this.refreshing = true;
    this.setHeaderRefreshing(true);
    try {
      const rss = fetchRss ? refreshFeedback(await refreshFeeds()) : '';
      await this.reload(true);
      const failure=readerLastError(articlePageKey({subscriptionId:this.feedId??undefined,categoryId:this.categoryId??undefined,unread:this.unreadOnly||undefined,limit:PAGE_SIZE,offset:0}));
      this.refreshMessage = this.loadError || (readerDataState(articlePageKey({subscriptionId:this.feedId??undefined,categoryId:this.categoryId??undefined,unread:this.unreadOnly||undefined,limit:PAGE_SIZE,offset:0}))==='offline' ? `${failure?.status ? 'HTTP '+failure.status : failure?.code==='REQUEST_TIMEOUT' ? '请求超时' : '网络异常'}，未能确认服务器同步，已有本地列表已保留。` : '文章列表已同步。');
      if(rss)this.refreshMessage=rss+' '+this.refreshMessage;
    } catch (error) {
      this.refreshMessage = error instanceof Error ? error.message : t('refresh_failed');
    }
    this.refreshing = false;
    this.setHeaderRefreshing(false);
    this.render();
  }

  private setHeaderRefreshing(on: boolean): void {
    const btn = this.element.querySelector('.article-pane__refresh') as HTMLElement | null;
    if (btn) {
      btn.classList.toggle('spinning', on);
      btn.setAttribute('aria-busy', String(on));
    }
  }

  private render(): void {
    // Preserve scroll position across re-render
    const scrollTop = this.scrollEl?.scrollTop ?? 0;

    this.element.innerHTML = '';

    // Header
    const header = document.createElement('div');
    header.className = 'article-pane__header';

    this.headerTitleEl = document.createElement('div');
    this.headerTitleEl.className = 'article-pane__title';
    this.headerTitleEl.textContent = this.feedId
      ? (this.options.feedTitleOf(this.feedId) || t('articles'))
      : this.categoryId
        ? this.options.categoryTitleOf(this.categoryId)
        : t('all_articles');

    const actions = document.createElement('div');
    actions.className = 'article-pane__actions';

    const unreadBtn = document.createElement('button');
    unreadBtn.type = 'button';
    unreadBtn.className = `article-pane__seg-btn${this.unreadOnly ? ' active' : ''}`;
    unreadBtn.textContent = t('unread');
    unreadBtn.title = t('unread_only');
    // Express the selection for assistive tech too — the `.active` class is
    // colour-only.
    unreadBtn.setAttribute('aria-pressed', String(this.unreadOnly));
    unreadBtn.addEventListener('click', () => {
      if (!this.unreadOnly || this.recent) {
        this.recent = false; this.articles = [];
        this.unreadOnly = true;
        void this.reload();
      }
    });

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `article-pane__seg-btn${this.unreadOnly ? '' : ' active'}`;
    allBtn.textContent = t('all');
    allBtn.title = t('all');
    allBtn.setAttribute('aria-pressed', String(!this.unreadOnly));
    allBtn.addEventListener('click', () => {
      if (this.unreadOnly || this.recent) {
        this.recent = false; this.articles = [];
        this.unreadOnly = false;
        void this.reload();
      }
    });

    // Segmented unread/all filter. A `group`, not a `tablist`: these are toggle
    // buttons (`aria-pressed`), and a tablist would require `role="tab"` children.
    const seg = document.createElement('div');
    seg.className = 'article-pane__seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', t('articles'));
    seg.appendChild(unreadBtn);
    seg.appendChild(allBtn);
    const recent = document.createElement('button'); recent.type = 'button'; recent.className = 'article-pane__seg-btn'; recent.textContent = '最近阅读'; recent.setAttribute('aria-pressed',String(this.recent));
    recent.addEventListener('click', () => { if (this.loading) return; this.recent = true; this.unreadOnly = false; this.articles = []; void this.reload(); }); seg.appendChild(recent);

    const refreshBtn = document.createElement('button');
    refreshBtn.className = 'article-pane__action article-pane__refresh';
    refreshBtn.textContent = '⟳';
    refreshBtn.title = '同步最新文章列表';
    refreshBtn.addEventListener('click', () => void this.handleRefresh());

    actions.appendChild(seg);
    refreshBtn.setAttribute('aria-label','同步最新文章列表');
    actions.appendChild(refreshBtn);
    const more=document.createElement('details'), summary=document.createElement('summary'), grab=document.createElement('button');
    summary.textContent='更多操作';grab.type='button';grab.textContent='抓取全部 RSS 订阅源';grab.disabled=this.refreshing||this.loading;
    grab.addEventListener('click',()=>void this.handleRefresh(true));more.appendChild(summary);more.appendChild(grab);actions.appendChild(more);
    header.appendChild(this.headerTitleEl);
    header.appendChild(actions);
    this.element.appendChild(header);

    this.refreshStatusEl = document.createElement('p');
    this.refreshStatusEl.setAttribute('role', 'status');
    this.refreshStatusEl.textContent = this.refreshMessage;
    this.refreshStatusEl.hidden = !this.refreshMessage;
    this.element.appendChild(this.refreshStatusEl);

    // Scrollable card list
    this.scrollEl = document.createElement('div');
    this.scrollEl.className = 'article-pane__scroll';
    this.scrollEl.addEventListener('scroll', this.handleScroll);

    if (this.loadError) { const error = document.createElement('p'); error.setAttribute('role','alert'); error.textContent = this.loadError; this.scrollEl.appendChild(error); }
    if (this.articles.length === 0 && !this.loading && this.loaded && !this.loadError) {
      const empty = document.createElement('div');
      empty.className = 'article-pane__empty';
      // Distinguish "you've read everything" from "this feed has nothing" —
      // otherwise the default unread filter makes a read-up list look broken.
      const offline=readerDataState(articlePageKey({subscriptionId:this.feedId??undefined,categoryId:this.categoryId??undefined,unread:this.unreadOnly||undefined,limit:PAGE_SIZE,offset:0}))==='offline';
      empty.textContent = offline ? '本地缓存中没有符合条件的文章，请联网后重新加载。' : this.unreadOnly ? t('no_unread') : t('no_articles');
      this.scrollEl.appendChild(empty);
    }

    for (const article of this.articles) {
      this.scrollEl.appendChild(this.renderCard(article));
    }

    if (this.loading) {
      const loading = document.createElement('div');
      loading.className = 'article-pane__loading';
      loading.textContent = t('generating');
      this.scrollEl.appendChild(loading);
    }

    this.element.appendChild(this.scrollEl);
    this.scrollEl.scrollTop = scrollTop;
  }

  private renderCard(article: PaneArticle): HTMLElement {
    const card = document.createElement('article');
    card.className = `article-pane__card${article.id === this.selectedId ? ' active' : ''}${article.isRead ? ' read' : ''}`;
    card.setAttribute('data-id', article.id);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');

    const textWrap = document.createElement('div');
    textWrap.className = 'article-pane__card-text';

    const meta = document.createElement('div');
    meta.className = 'article-pane__card-meta';
    meta.textContent = `${this.options.feedTitleOf(article.subscriptionId)} · ${relativeTime(article.publishedAt)}`;

    const title = document.createElement('div');
    title.className = 'article-pane__card-title';
    title.textContent = article.title;

    const excerpt = document.createElement('div');
    excerpt.className = 'article-pane__card-excerpt';
    excerpt.textContent = article.excerpt;

    textWrap.appendChild(meta);
    textWrap.appendChild(title);
    textWrap.appendChild(excerpt);
    card.appendChild(textWrap);

    if (article.thumbnail) {
      const img = document.createElement('img');
      img.className = 'article-pane__card-thumb';
      img.src = article.thumbnail;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => img.remove();
      card.appendChild(img);
    }

    card.addEventListener('click', () => this.options.onSelect(article.id));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.options.onSelect(article.id);
    });

    return card;
  }
}
