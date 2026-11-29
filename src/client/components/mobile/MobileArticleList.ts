import { readerPersistenceState, onReaderReset, readerValues, recentArticleIds } from '../../services/reader-cache';
import { articlePageKey, readerDataState, readerLastError } from '../../services/api';
/**
 * MobileArticleList — Folo-style article list for the mobile single-pane layout.
 *
 * Layout (mirrors the Folo mobile "文章" screen):
 *   ┌ title row: avatar · "文章" · theme toggle · mark-all-read
 *   ├ pill segmented control (primary tab) · circular icon button group
 *   │   (refresh · unread-only filter · all)
 *   └ card feed: unread dot · source favicon + name + relative time
 *                 title (2 lines) + excerpt (2 lines) · right thumbnail
 *
 * All header controls are inline SVG icons (see `../../icons.js`) rather than
 * text glyphs — the previous `◐ ✓ ⟳ 🖼 📅` set rendered at wildly different
 * sizes/weights per platform and read as noise.
 *
 * Keeps the desktop `ArticlePane` untouched; this is the compact mobile
 * presentation of the same `/api/articles` data.
 */

import { navigate } from '../../router.js';
import { filterSelectionRoute } from '../../services/article-filter.js';
import { ApiError, getArticles, getSubscriptions, getCategories, refreshFeeds, refreshFeedback, setTheme } from '../../services/api.js';
import { t, onLanguageChange } from '../../services/i18n.js';
import { applyTheme, getCurrentTheme, THEMES } from '../../services/theme.js';
import {
  iconCheckCheck,
  iconFileText,
  iconList,
  iconMoon,
  iconRefresh,
  iconSun,
  iconUnread,
} from '../../icons.js';
import type { Article, Subscription, Category } from '../../../types/index.js';

const PAGE_SIZE = 20;
interface ListSnapshot { articles: MobileArticle[]; offset: number; hasMore: boolean; top: number; mode: 'unread' | 'all' | 'recent'; time: number }
const snapshots = new Map<string, ListSnapshot>();
let selectedMode: 'unread' | 'all' | 'recent' = 'unread';
onReaderReset(() => { snapshots.clear(); selectedMode = 'unread'; });


interface MobileArticle extends Article {
  excerpt: string;
  thumbnail: string;
  feedTitle: string;
  feedUrl: string;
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
  const minutes = Math.floor((Date.now() - ts) / 60000);
  if (minutes < 1) return t('time_now');
  if (minutes < 60) return `${minutes} ${t('time_minutes')}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${t('time_hours')}`;
  const days = Math.floor(hours / 24);
  return `${days} ${t('time_days')}`;
}

/** Derive a favicon URL for a feed (direct, then Google's cache, then site favicon). */
function faviconFor(feedUrl: string): string {
  if (!feedUrl) return '';
  try {
    const host = new URL(feedUrl).hostname;
    return `https://www.google.com/s2/favicons?domain=${host}&sz=64`;
  } catch {
    return '';
  }
}

export interface MobileArticleListOptions {
  container: HTMLElement;
  /** Feed/category filter, mirroring the desktop pane. */
  feedId?: string | null;
  categoryId?: string | null;
  onSelect?: (articleId: string) => void;
}

export class MobileArticleList {
  private container: HTMLElement;
  private element: HTMLElement;
  private refreshMessage = '';
  private refreshButton: HTMLButtonElement | null = null;
  private refreshStatusEl: HTMLElement | null = null;
  private articles: MobileArticle[] = [];
  private feeds: Subscription[] = [];
  private categories: Category[] = [];
  /**
   * Unread-only is the default: an RSS reader is a queue of things you haven't
   * read yet, so opening on "everything" buries the new items among old ones.
   * The "全部" button in the header switches to the full list.
   */
  private unreadOnly = selectedMode === 'unread';
  private recent = selectedMode === 'recent';
  private error = '';
  private refreshing = false;
  private loaded = false;
  private requestGeneration = 0;
  private columns = false;
  private loading = false;
  private hasMore = true;
  private offset = 0;
  private feedId: string | null;
  private categoryId: string | null;
  private onSelect?: (articleId: string) => void;
  private unsubLang: (() => void) | null = null;
  private scrollEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private themeBtn: HTMLButtonElement | null = null;
  private unreadBtn: HTMLButtonElement | null = null;
  private allBtn: HTMLButtonElement | null = null;
  private destroyed = false;
  private metadataError = false;

  constructor(options: MobileArticleListOptions) {
    this.container = options.container;
    try { this.columns = localStorage.getItem('cfrss.mobile_columns') === '2'; } catch { /* optional */ }
    this.feedId = options.feedId ?? null;
    this.categoryId = options.categoryId ?? null;
    this.onSelect = options.onSelect;
    this.element = document.createElement('div');
    this.element.className = 'mobile-articles';
    this.container.appendChild(this.element);
    this.unsubLang = onLanguageChange(() => this.render());
  }

  getElement(): HTMLElement {
    return this.element;
  }

  private snapshotKey(): string { return JSON.stringify([this.feedId, this.categoryId]); }
  async init(): Promise<void> {
    const saved = snapshots.get(this.snapshotKey());
    if (saved) {
      this.articles = saved.articles; this.offset = saved.offset; this.hasMore = saved.hasMore;
      this.unreadOnly = saved.mode === 'unread'; this.recent = saved.mode === 'recent'; this.loaded = true;
    }
    this.loading = !saved; this.render(); this.loading = false;
    if (saved && this.scrollEl) this.scrollEl.scrollTop = saved.top;
    // Metadata and the first page are independent; neither blocks the other.
    const metadata = Promise.all([getSubscriptions(), getCategories()]).then(([subs,cats]) => {
      if (this.destroyed) return;
      this.feeds = subs; this.categories = cats;
      this.articles = this.articles.map(a => ({ ...a, feedTitle: this.feedTitleOf(a.subscriptionId), feedUrl: this.feedUrlOf(a.subscriptionId) }));
      const top = this.scrollEl?.scrollTop ?? saved?.top ?? 0; this.render(); if (this.scrollEl) this.scrollEl.scrollTop = top;
    }).catch(() => { this.metadataError = true; if (!this.destroyed) this.renderList(); });
    await Promise.all([metadata, saved ? Promise.resolve() : this.loadMore()]);
  }

  destroy(): void {
    if(this.loaded) snapshots.set(this.snapshotKey(), { articles: this.articles, offset: this.offset, hasMore: this.hasMore, top: this.scrollEl?.scrollTop ?? 0, mode: this.recent ? 'recent' : this.unreadOnly ? 'unread' : 'all', time: Date.now() });
    while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
    this.destroyed = true;
    this.requestGeneration++;
    this.unsubLang?.();
    this.unsubLang = null;
    this.scrollEl?.removeEventListener('scroll', this.handleScroll);
    this.element.remove();
  }

  /** Ids of loaded articles, for swipe navigation in the reader. */
  getArticleIds(): string[] {
    return this.articles.map((a) => a.id);
  }

  private feedTitleOf(id: string): string {
    return this.feeds.find((f) => f.id === id)?.title ?? t('articles');
  }

  private feedUrlOf(id: string): string {
    return this.feeds.find((f) => f.id === id)?.url ?? '';
  }

  private headerTitle(): string {
    if (this.feedId) return this.feedTitleOf(this.feedId);
    if (this.categoryId) {
      return this.categories.find((c) => c.id === this.categoryId)?.name ?? t('all_articles');
    }
    return t('articles');
  }

  private async loadMore(replace = false, force = false): Promise<void> {
    if (this.loading || (!this.hasMore && !replace)) return;
    this.loading = true; this.error = ''; const generation = ++this.requestGeneration;
    this.renderList();
    const offset = replace ? 0 : this.offset;
    try {
      let rows: Article[], hasMore = false;
      if (this.recent) {
        const ids = await recentArticleIds(); const records = await readerValues<Article>('metadata');
        const byId = new Map(records.map(a => [a.id, a]));
        rows = ids.map(id => byId.get(id)).filter((a): a is Article => !!a)
          .filter(a => (!this.feedId || a.subscriptionId === this.feedId) && (!this.categoryId || this.feeds.some(f => f.id === a.subscriptionId && f.categoryId === this.categoryId)));
      } else {
        const data = await getArticles({ subscriptionId: this.feedId ?? undefined, categoryId: this.categoryId ?? undefined,
          unread: this.unreadOnly || undefined, limit: PAGE_SIZE, offset }, force);
        rows = data.articles; hasMore = !data.truncated && rows.length === PAGE_SIZE;
      }
      if (this.destroyed || generation !== this.requestGeneration) return;
      const next = replace ? [] : [...this.articles];
      // Exact original URL only: do not guess from titles or strip query parameters.
      const key = (a: Article): string => { try { const url = new URL(a.sourceUrl); url.hash = ''; return url.href; } catch { return `id:${a.id}`; } };
      const keys = new Set(next.map(key));
      for (const a of rows) if (!keys.has(key(a))) {
        keys.add(key(a)); next.push({ ...a, excerpt: stripHtml(a.summary || '').slice(0,140), thumbnail: firstImage(a.summary || ''), feedTitle: this.feedTitleOf(a.subscriptionId), feedUrl: this.feedUrlOf(a.subscriptionId) });
      }
      this.articles = next; this.offset = offset + rows.length; this.hasMore = hasMore; this.loaded = true;
    } catch (error) {
      if (generation === this.requestGeneration) this.error = error instanceof ApiError && error.status > 0
        ? `服务器返回 HTTP ${error.status}，已有内容已保留。请稍后重试。` : '网络连接失败，已有内容已保留。请联网后重试。';
    } finally {
      if (generation === this.requestGeneration) { this.loading = false; if (!this.destroyed) this.renderList(); }
    }
  }

  private handleScroll = (): void => {
    const el = this.scrollEl;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {
      void this.loadMore();
    }
  };

  private async handleRefresh(fetchRss = false): Promise<void> {
    if (this.refreshing || this.loading) return;
    this.refreshing = true; this.refreshMessage = fetchRss ? '正在逐个抓取 RSS，已有文章仍可阅读…' : '正在同步服务器文章列表…'; this.render();
    const before = new Set(this.articles.map(a=>a.id));
    try {
      const rss = fetchRss ? refreshFeedback(await refreshFeeds((done,total) => {
        if (this.refreshStatusEl) this.refreshStatusEl.textContent = `正在抓取订阅源 ${done}/${total}，已有文章仍可阅读`;
      })) : '';
      await this.loadMore(true, true);
      const state=readerDataState(articlePageKey({subscriptionId:this.feedId??undefined,categoryId:this.categoryId??undefined,unread:this.unreadOnly||undefined,limit:PAGE_SIZE,offset:0}));
      const failure=readerLastError(articlePageKey({subscriptionId:this.feedId??undefined,categoryId:this.categoryId??undefined,unread:this.unreadOnly||undefined,limit:PAGE_SIZE,offset:0}));
      const failureMessage=failure?.status ? `HTTP ${failure.status}` : failure?.code==='REQUEST_TIMEOUT' ? '请求超时' : '网络异常';
      this.refreshMessage = this.error || (!this.recent && state === 'offline' ? `${failureMessage}，未能确认服务器同步，已有本地列表已保留。` : this.articles.some(a=>!before.has(a.id)) ? '已同步最新文章列表。' : '列表已同步，当前列表没有新文章。');
      if(rss)this.refreshMessage=rss+' '+this.refreshMessage;
    } catch(error) { this.refreshMessage = error instanceof ApiError && error.status ? `订阅更新返回 HTTP ${error.status}，已有列表已保留。` : '订阅更新未完成，已有列表已保留。请联网后手动重试。'; }
    finally { this.refreshing = false; if (!this.destroyed) this.render(); }
  }

  /** Full render: title row, control row, scroll list. */
  private render(): void {
    const previousTop = this.scrollEl?.scrollTop ?? 0;
    this.element.innerHTML = '';

    // ---- Title row ----
    const titleRow = document.createElement('div');
    titleRow.className = 'mobile-articles__titlebar';

    const avatar = document.createElement('div');
    avatar.className = 'mobile-articles__avatar';
    avatar.setAttribute('aria-hidden', 'true');

    this.titleEl = document.createElement('div');
    this.titleEl.className = 'mobile-articles__heading';
    this.titleEl.textContent = this.headerTitle();

    const titleActions = document.createElement('div');
    titleActions.className = 'mobile-articles__title-actions';

    const refresh = this.iconButton(iconRefresh(), '同步最新文章列表', () => void this.handleRefresh());
    this.refreshButton = refresh;
    refresh.disabled = this.refreshing || this.loading; titleActions.appendChild(refresh);
    const layoutButton = this.iconButton(iconList(), t('layout_toggle'), () => {
      this.columns = !this.columns;
      try { localStorage.setItem('cfrss.mobile_columns', this.columns ? '2' : '1'); } catch { /* optional */ }
      layoutButton.setAttribute('aria-pressed',String(this.columns));
      if (this.listEl) this.listEl.className=`mobile-articles__list${this.columns?' article-grid':''}`;
    });
    layoutButton.setAttribute('aria-pressed', String(this.columns)); titleActions.appendChild(layoutButton);
    titleRow.appendChild(this.titleEl); titleRow.appendChild(titleActions); this.element.appendChild(titleRow);
    const controls = document.createElement('div'); controls.className = 'mobile-articles__controls';
    for (const [mode, label] of [['unread','未读'],['all','全部'],['recent','最近阅读']] as const) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
      button.setAttribute('aria-pressed', String(mode === (this.recent ? 'recent' : this.unreadOnly ? 'unread' : 'all')));
      button.addEventListener('click', () => {
        if (this.loading) return;
        selectedMode = mode; this.recent = mode === 'recent'; this.unreadOnly = mode === 'unread';
        this.articles = []; this.offset = 0; this.hasMore = true; this.loaded = false; this.render(); void this.loadMore();
      }); controls.appendChild(button);
    }
    this.element.appendChild(controls);
    // Native select is keyboard/touch accessible and works on older E-Ink browsers.
    const filterLabel = document.createElement('label');
    filterLabel.className = 'mobile-articles__filter';
    const caption = document.createElement('span');
    caption.textContent = t('feed_category_filter');
    const select = document.createElement('select');
    select.setAttribute('aria-label', t('feed_category_filter'));
    const option = (value: string, label: string): HTMLOptionElement => {
      const el = document.createElement('option');
      el.value = value;
      el.textContent = label;
      return el;
    };
    select.appendChild(option('', t('all_articles')));
    const categoryGroup = document.createElement('optgroup');
    categoryGroup.label = t('categories');
    for (const category of this.categories) categoryGroup.appendChild(option(`cat:${category.id}`, category.name));
    select.appendChild(categoryGroup);
    const feedGroup = document.createElement('optgroup');
    feedGroup.label = t('feeds');
    for (const feed of this.feeds) feedGroup.appendChild(option(`feed:${feed.id}`, feed.title));
    select.appendChild(feedGroup);
    const selected = this.feedId ? `feed:${this.feedId}` : this.categoryId ? `cat:${this.categoryId}` : '';
    if (selected && ![...this.feeds.map((f) => `feed:${f.id}`), ...this.categories.map((c) => `cat:${c.id}`)].includes(selected)) {
      select.appendChild(option(selected, this.headerTitle()));
    }
    select.value = selected;
    select.addEventListener('change', () => navigate(filterSelectionRoute(select.value)));
    filterLabel.appendChild(caption);
    filterLabel.appendChild(select);
    this.element.appendChild(filterLabel);
    const more=document.createElement('details');const summary=document.createElement('summary');summary.textContent='更多操作';more.appendChild(summary);
    const grab=document.createElement('button');grab.type='button';grab.textContent='抓取全部 RSS 订阅源';grab.disabled=this.refreshing||this.loading;grab.addEventListener('click',()=>void this.handleRefresh(true));more.appendChild(grab);
    const read=document.createElement('button');read.type='button';read.textContent='将当前已加载文章标记已读';read.addEventListener('click',()=>void this.markAllRead());more.appendChild(read);this.element.appendChild(more);
    if (this.metadataError) {
      const message = document.createElement('p');
      message.setAttribute('role', 'status');
      message.textContent = t('filter_metadata_failed');
      this.element.appendChild(message);
    }

    this.refreshStatusEl = document.createElement('p');
    this.refreshStatusEl.setAttribute('role', 'status');
    this.refreshStatusEl.textContent = this.refreshMessage;
    this.refreshStatusEl.hidden = !this.refreshMessage;
    this.element.appendChild(this.refreshStatusEl);

    // ---- Scroll list ----
    const scroll = document.createElement('div');
    scroll.className = 'mobile-articles__scroll';
    scroll.addEventListener('scroll', this.handleScroll);
    this.scrollEl = scroll;

    this.listEl = document.createElement('div');
    this.listEl.className = `mobile-articles__list${this.columns ? ' article-grid' : ''}`;
    scroll.appendChild(this.listEl);

    this.element.appendChild(scroll);
    this.renderList();
    if (this.scrollEl) this.scrollEl.scrollTop = previousTop;
  }

  /** Build a circular icon button from inline SVG markup. */
  private iconButton(markup: string, label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mobile-articles__icon-btn';
    btn.innerHTML = markup;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', onClick);
    return btn;
  }

  /** Show the filter the user is currently on — colour alone is not enough. */
  private syncFilterButtons(): void {
    this.unreadBtn?.setAttribute('aria-pressed', String(this.unreadOnly));
    this.allBtn?.setAttribute('aria-pressed', String(!this.unreadOnly));
  }

  /** Select the unread-only or all-articles filter and reload from offset 0. */
  private setUnreadOnly(value: boolean): void {
    if (this.unreadOnly === value) return;
    this.unreadOnly = value;
    this.syncFilterButtons();
    this.articles = [];
    this.offset = 0;
    this.hasMore = true;
    void this.loadMore();
  }

  /**
   * Icon for the theme button: it previews the *next* state, so a light theme
   * shows a moon and a dark theme shows a sun.
   */
  private themeIcon(): string {
    const current = getCurrentTheme();
    return current === 'light' || current === 'eink' ? iconMoon() : iconSun();
  }

  private cycleTheme(): void {
    const current = getCurrentTheme();
    const next = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length]!;
    // applyTheme writes both localStorage keys (incl. the `theme_device`
    // first-paint cache) — writing only `theme` caused a theme flash on the
    // next load.
    applyTheme(next);
    if (this.themeBtn) this.themeBtn.innerHTML = this.themeIcon();
    void setTheme(next).catch(() => undefined);
  }

  private async markAllRead(): Promise<void> {
    if(this.loading || this.refreshing)return;
    if(navigator.onLine===false){this.refreshMessage='标记已读需要联网，未同步到服务器。';this.render();return;}
    this.refreshing=true;let saved=0;
    try {
      for(const article of this.articles.filter(a=>!a.isRead)) {
        const response=await fetch(`/api/articles/${encodeURIComponent(article.id)}/read`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({isRead:true})});
        if(!response.ok)throw new Error();article.isRead=true;saved++;
      }
      this.refreshMessage=`已同步 ${saved} 篇文章的已读状态。`;
    }catch{this.refreshMessage=`已同步 ${saved} 篇，其余未完成，请联网后手动重试。`;}
    finally{this.refreshing=false;if(!this.destroyed)this.render();}
  }

  /** Re-render only the card list (keeps scroll position). */
  private renderList(): void {
    if (!this.listEl) return;
    if(this.refreshButton)this.refreshButton.disabled=this.loading||this.refreshing;
    const scrollTop = this.scrollEl?.scrollTop ?? 0;
    this.listEl.innerHTML = '';

    if(readerPersistenceState()==='unavailable'){const warning=document.createElement('p');warning.setAttribute('role','status');warning.textContent='当前浏览器未能持久保存阅读缓存；关闭页面后这些内容可能不可用。';this.listEl.appendChild(warning);}
    if (this.error) {
      const error = document.createElement('p'); error.setAttribute('role','alert'); error.textContent = this.error; this.listEl.appendChild(error);
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重新加载列表'; retry.addEventListener('click', () => void this.loadMore(true, true)); this.listEl.appendChild(retry);
    }
    const state = readerDataState(articlePageKey({ subscriptionId: this.feedId ?? undefined, categoryId: this.categoryId ?? undefined, unread: this.unreadOnly || undefined, limit: PAGE_SIZE, offset: 0 }));
    if (this.recent) { const status=document.createElement('p');status.setAttribute('role','status');status.textContent='本机最近阅读，最多保留100篇。';this.listEl.appendChild(status); }
    if ((state === 'cached' || state === 'offline' || navigator.onLine === false)) {
      const status = document.createElement('p'); status.setAttribute('role','status'); status.textContent = '正在显示本地缓存；联网后可刷新更新。'; this.listEl.appendChild(status);
    }
    if (this.articles.length === 0 && !this.loading && this.loaded && !this.error) {
      const empty = document.createElement('div');
      empty.className = 'mobile-articles__empty';
      // Distinguish "you've read everything" from "this feed has nothing" —
      // otherwise the default unread filter makes a read-up list look broken.
      empty.textContent = this.recent ? '尚无最近阅读记录。' : state === 'offline' ? '本地缓存中没有符合条件的文章，请联网后重新加载。' : this.unreadOnly ? t('no_unread') : t('no_articles');
      this.listEl.appendChild(empty);
    }

    for (const article of this.articles) {
      this.listEl.appendChild(this.renderCard(article));
    }

    if (this.loading) {
      const loading = document.createElement('div');
      loading.className = 'mobile-articles__loading';
      loading.textContent = t('generating');
      this.listEl.appendChild(loading);
    }

    // A compact grid may fit without a scrollbar. Keep pagination reachable.
    if (this.hasMore && !this.loading) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'mobile-articles__more';
      more.textContent = t('load_more');
      more.addEventListener('click', () => void this.loadMore());
      this.listEl.appendChild(more);
    }
    if (this.scrollEl) this.scrollEl.scrollTop = scrollTop;
  }

  private renderCard(article: MobileArticle): HTMLElement {
    const card = document.createElement('article');
    card.className = `mobile-article-card${article.isRead ? ' read' : ''}`;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');

    const textWrap = document.createElement('div');
    textWrap.className = 'mobile-article-card__text';

    // Source line: unread dot · favicon · name · time
    const source = document.createElement('div');
    source.className = 'mobile-article-card__source';

    if (!article.isRead) {
      const dot = document.createElement('span');
      dot.className = 'mobile-article-card__dot';
      dot.setAttribute('aria-label', t('unread'));
      source.appendChild(dot);
    }

    const favicon = '';
    if (favicon) {
      const img = document.createElement('img');
      img.className = 'mobile-article-card__favicon';
      img.src = favicon;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => img.remove();
      source.appendChild(img);
    }

    const feedName = document.createElement('span');
    feedName.className = 'mobile-article-card__feed';
    feedName.textContent = article.feedTitle;
    source.appendChild(feedName);

    const sep = document.createElement('span');
    sep.className = 'mobile-article-card__sep';
    sep.textContent = '·';
    source.appendChild(sep);

    const time = document.createElement('time');
    time.className = 'mobile-article-card__time';
    time.dateTime = article.publishedAt;
    time.textContent = relativeTime(article.publishedAt);
    source.appendChild(time);

    const title = document.createElement('h3');
    title.className = 'mobile-article-card__title';
    title.textContent = article.title;

    const excerpt = document.createElement('p');
    excerpt.className = 'mobile-article-card__excerpt';
    excerpt.textContent = article.excerpt;

    textWrap.appendChild(source);
    textWrap.appendChild(title);
    textWrap.appendChild(excerpt);
    card.appendChild(textWrap);

    if (article.thumbnail) {
      const thumb = document.createElement('img');
      thumb.className = 'mobile-article-card__thumb';
      thumb.src = article.thumbnail;
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.onerror = () => {
        thumb.remove();
        card.classList.add('mobile-article-card--no-thumb');
      };
      card.appendChild(thumb);
    } else {
      card.classList.add('mobile-article-card--no-thumb');
    }

    const open = () => this.openArticle(article);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });

    return card;
  }

  /**
   * Open an article.
   *
   * The read state is deliberately NOT set here. Selecting navigates away,
   * which destroys this list, so a local `isRead` write is discarded before it
   * can affect any render — and `ArticleView` already marks the article read
   * once it has actually loaded it. Doing it here as well meant:
   *   - every tap fired PUT /api/articles/:id/read twice, and
   *   - a tap whose article then failed to load still consumed it from the
   *     unread queue, so it vanished without ever being read.
   */
  private openArticle(article: MobileArticle): void {
    if (this.onSelect) {
      this.onSelect(article.id);
    } else {
      navigate(`/articles/${article.id}`);
    }
  }
}
