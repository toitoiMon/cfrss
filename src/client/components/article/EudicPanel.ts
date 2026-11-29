import { translateReadingSegments } from '../../services/api';
import { readingTranslationProvider } from '../../services/paragraph-translation';
import { onReaderReset } from '../../services/reader-cache';
import { ApiError, getEudicCategories, getEudicWord, getEudicWords, addEudicWord } from '../../services/api.js';
import { t } from '../../services/i18n.js';
import type { EudicWord } from '../../../types/eudic.js';

export interface ReadingSelection { word: string; contextLine: string }
/** Selection stays local until the user explicitly submits a query or save. */
export function readingSelection(body: HTMLElement): ReadingSelection {
  const selection = window.getSelection?.();
  if (!selection || selection.rangeCount === 0 || !selection.anchorNode || !selection.focusNode
    || !body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) return { word: '', contextLine: '' };
  const text = selection.toString().trim();
  const anchor = selection.anchorNode.nodeType === 1 ? selection.anchorNode as Element : selection.anchorNode.parentElement;
  const paragraph = anchor?.closest('h1,h2,h3,h4,h5,h6,p,li,blockquote,figcaption');
  const context = paragraph && body.contains(paragraph) ? (paragraph.textContent ?? '').trim() : '';
  return {
    word: text.length <= 200 ? text : '',
    contextLine: context.length <= 4000 ? context : '', // Ask for a sentence rather than silently truncating a long paragraph.
  };
}

const meanings = new Map<string, { time: number; texts: string[] }>();
onReaderReset(() => meanings.clear());
const CATEGORY_STORAGE_KEY = 'cfrss.eudic_category.fr';

export class EudicPanel {
  private more = document.createElement('details');
  private previewWord = document.createElement('strong');
  private previewContext = document.createElement('blockquote');
  private contextDetails = document.createElement('details');
  private shortContext = document.createElement('p');
  private content = document.createElement('div');
  private chooseCategory = document.createElement('button');
  private categoriesLoadedAt = 0;
  private previewCategory = document.createElement('p');
  private meaning = document.createElement('p');
  private articleId = '';
  private fullEntry = document.createElement('a');
  private meaningGeneration = 0;
  private element = document.createElement('section');
  private word = document.createElement('input');
  private context = document.createElement('textarea');
  private category = document.createElement('select');
  private status = document.createElement('p');
  private results = document.createElement('div');
  private browseResults = document.createElement('div');
  private buttons: HTMLButtonElement[] = [];
  private addButton: HTMLButtonElement;
  private nextButton: HTMLButtonElement;
  private busy = false;
  private destroyed = false;
  private uncertain = false;
  private blockedUntil = 0;
  private page = 0;
  private canNext = false;

  constructor(container: HTMLElement, selected: ReadingSelection, options: { showHeading?: boolean; articleId?: string } = {}) {
    this.element.className = 'eudic-panel eudic-panel--compact';
    this.content.className = 'eudic-panel__content';
    const footer=document.createElement('footer'); footer.className='eudic-panel__footer';
    this.element.appendChild(this.content); this.element.appendChild(footer);
    this.contextDetails.className='eudic-panel__context';
    const contextTitle=document.createElement('summary'); contextTitle.textContent='展开完整原句';
    this.contextDetails.appendChild(contextTitle); this.contextDetails.appendChild(this.previewContext);
    this.shortContext.className='eudic-panel__sentence';
    this.chooseCategory.type='button'; this.chooseCategory.className='action-btn'; this.chooseCategory.textContent='选择生词本';
    this.chooseCategory.addEventListener('click',()=>void this.run(async()=>{await this.loadCategories();this.status.textContent='请选择目标生词本。';this.more.open=true;this.category.focus();}));
    this.buttons.push(this.chooseCategory);
    this.articleId = options.articleId || '';
    this.more.className = 'eudic-panel__more';
    const moreTitle = document.createElement('summary'); moreTitle.textContent = '更多选项：编辑单词、原句与生词本'; this.more.appendChild(moreTitle);
    this.previewWord.textContent = selected.word || '请选择单词，或在更多选项中输入。';
    this.updateContextPreview(selected.contextLine);
    this.previewCategory.textContent = '生词本：尚未选择';
    this.meaning.className = 'eudic-panel__meaning';
    this.meaning.textContent = '中文机器译义（非完整词典释义）：等待主动查询';
    this.content.appendChild(this.previewWord); this.content.appendChild(this.meaning); this.content.appendChild(this.shortContext); this.content.appendChild(this.contextDetails);
    const heading = document.createElement('h2');
    heading.textContent = t('eudic_title');
    if (options.showHeading !== false) this.content.appendChild(heading);
    const help = document.createElement('p');
    help.textContent = t('eudic_help');
    this.more.appendChild(help);
    this.word.maxLength = 200;
    this.word.value = selected.word;
    this.context.maxLength = 4000;
    this.context.rows = 3;
    this.context.value = selected.contextLine;
    this.category.appendChild(this.option('', t('eudic_choose_category')));
    this.field(t('eudic_word'), this.word);
    this.field(t('eudic_context'), this.context);
    this.field(t('eudic_category'), this.category);
    const actions = document.createElement('div');
    actions.className = 'eudic-panel__actions';
    const button = (key: string, action: () => Promise<void>, target: HTMLElement = actions): HTMLButtonElement => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'action-btn';
      el.textContent = t(key);
      el.addEventListener('click', () => void this.run(action));
      target.appendChild(el);
      this.buttons.push(el);
      return el;
    };
    button('eudic_load_categories', () => this.loadCategories(true), this.more);
    button('eudic_find_word', async () => {
      const word = this.requireWord();
      const found = await getEudicWord(word);
      if (this.destroyed) return;
      this.uncertain = false;
      this.showWords(found ? [found] : []);
      this.status.textContent = found ? t('eudic_existing') : t('eudic_not_found');
    }, this.more);
    this.addButton = button('eudic_add_word', async () => {
      const word = this.requireWord();
      if (!this.category.value || !this.context.value.trim()) throw new Error(t('eudic_fill_fields'));
      const categoryId = this.category.value;
      const result = await addEudicWord({ word, categoryId, contextLine: this.context.value.trim() });
      if (this.destroyed) return;
      if (result.status === 'added') this.rememberCategory(categoryId);
      this.status.textContent = t(result.status === 'duplicate' ? 'eudic_existing' : 'eudic_added');
      this.showWords(result.word ? [result.word] : []);
    });
    const advanced = document.createElement('details');
    advanced.className = 'eudic-panel__advanced';
    const advancedTitle = document.createElement('summary'); advancedTitle.textContent = t('eudic_browse_options');
    const advancedActions = document.createElement('div'); advancedActions.className = 'eudic-panel__actions';
    advanced.appendChild(advancedTitle); advanced.appendChild(advancedActions); advanced.appendChild(this.browseResults);
    button('eudic_list_words', async () => { this.page = 0; await this.loadWords(); }, advancedActions);
    this.nextButton = button('eudic_next_page', async () => {
      this.page++;
      try { await this.loadWords(); } catch (error) { this.page--; throw error; }
    }, advancedActions);
    this.nextButton.disabled = true;
    this.category.addEventListener('change', () => { this.page = 0; this.canNext = false; this.nextButton.disabled = true; this.results.innerHTML = ''; this.browseResults.innerHTML = ''; });
    this.status.textContent='收藏状态未知，请选择单词后查询。';
    this.status.setAttribute('role', 'status');
    const categoryRow=document.createElement('div'); categoryRow.className='eudic-panel__category-row';
    categoryRow.appendChild(this.previewCategory); categoryRow.appendChild(this.chooseCategory);
    footer.appendChild(categoryRow); footer.appendChild(this.status); footer.appendChild(actions);
    this.results.className = 'eudic-panel__results';
    this.results.hidden = true; // Saved notes are preserved, not a dictionary definition.
    this.more.appendChild(this.results);
    advanced.hidden = true; this.more.appendChild(advanced); // Retained, hidden for rollback.
    const queryBoth=document.createElement('button'); queryBoth.type='button'; queryBoth.textContent='查询中文译义与收藏状态'; queryBoth.addEventListener('click',()=>void this.onOpen()); this.more.appendChild(queryBoth);
    this.content.appendChild(this.more);
    container.appendChild(this.element);
    this.word.addEventListener('input', () => { this.meaningGeneration++; this.meaning.textContent='机器译义待重新查询。'; this.previewWord.textContent=this.word.value; this.updateEntryLink(); this.status.textContent='收藏状态未知，请手动查询。'; });
    this.context.addEventListener('input', () => { this.meaningGeneration++; this.updateContextPreview(this.context.value); this.updateEntryLink(); });
    this.category.addEventListener('change', () => this.updateCategoryPreview());
    const fullEntry=this.fullEntry; fullEntry.textContent='在法语助手查看完整词条 ↗'; fullEntry.href=`eudic-fr://dict/${encodeURIComponent(this.word.value)}?context=${encodeURIComponent(this.context.value)}`;
    fullEntry.addEventListener('click', () => { fullEntry.href=`eudic-fr://dict/${encodeURIComponent(this.word.value)}?context=${encodeURIComponent(this.context.value)}`; }); this.more.appendChild(fullEntry);
    // No fetch, polling or writes to storage on construction.
  }

  private updateContextPreview(text:string):void {
    this.previewContext.textContent=text;
    this.shortContext.textContent=text.length>160 ? text.slice(0,150)+'…' : text;
    this.shortContext.hidden=!text; this.contextDetails.hidden=text.length<=160;
  }
  private updateEntryLink():void { this.fullEntry.href=`eudic-fr://dict/${encodeURIComponent(this.word.value)}?context=${encodeURIComponent(this.context.value)}`; }
  private updateCategoryPreview(): void {
    const chosen=Array.from(this.category.querySelectorAll('option')).find(option=>option.value===this.category.value);
    this.previewCategory.textContent=`目标生词本：${this.category.value ? chosen?.textContent || this.category.value : '尚未选择'}`;
    this.chooseCategory.hidden=!!this.category.value;
  }
  private async loadCategories(force=false): Promise<void> {
      if(!force && this.categoriesLoadedAt && Date.now()-this.categoriesLoadedAt<30*60000)return;
      const categories = await getEudicCategories(force);
      if (this.destroyed) return;
      this.categoriesLoadedAt=Date.now();
      const remembered = this.rememberedCategory();
      const previous = this.category.value || remembered;
      this.category.innerHTML = '';
      this.category.appendChild(this.option('', t('eudic_choose_category')));
      for (const category of categories) this.category.appendChild(this.option(category.id, category.name));
      this.category.value = categories.some((c) => c.id === previous) ? previous : '';
      if (remembered && !categories.some(c => c.id === remembered)) {
        try { localStorage.removeItem(CATEGORY_STORAGE_KEY); } catch { /* Optional local preference. */ }
      }
      this.page = 0; this.canNext = false; this.results.innerHTML = ''; this.browseResults.innerHTML = '';
      this.status.textContent = categories.length ? t('eudic_categories_loaded') : t('eudic_no_categories');
    this.updateCategoryPreview();
  }
  /** A user opening a selected word authorizes one fresh saved-state lookup.
   * Meaning is independent; study-list categories follow the lookup because
   * the existing Eudic backend deliberately serializes account operations.
   */
  async onOpen(): Promise<void> {
    this.more.open=false; this.contextDetails.open=false;
    if(this.busy || this.uncertain || !this.word.value.trim())return;
    const word=this.word.value.trim(), context=this.context.value.trim();
    const generation=++this.meaningGeneration;
    const meaning=(async()=>{
      if(readingTranslationProvider()!=='azure' || !this.articleId) {
        this.meaning.textContent='中文机器译义（非词典）：请先在设置中验证并启用 Azure；收藏查询独立可用。';return;
      }
      const texts=context && context.length<=800 ? [word,context] : [word];
      const key=JSON.stringify(texts), cached=meanings.get(key);
      this.meaning.textContent='正在查询中文机器译义（非完整词典释义）…';
      try {
        const output=cached && Date.now()-cached.time<86400000 ? cached.texts
          : (await translateReadingSegments({articleId:this.articleId,provider:'azure',scope:'meaning',texts,sourceLanguage:'fr'})).texts;
        if(this.destroyed || generation!==this.meaningGeneration)return;
        meanings.set(key,{time:Date.now(),texts:output});while(meanings.size>100)meanings.delete(meanings.keys().next().value!);
        this.meaning.textContent=`中文机器译义（非完整词典释义）：${output[0]}${output[1] ? '\n原句译文：'+output[1] : ''}`;
      }catch{if(!this.destroyed && generation===this.meaningGeneration)this.meaning.textContent='机器译义查询失败；收藏状态请查看下方独立结果。';}
    })();
    const saved=this.run(async()=>{
      this.status.textContent='收藏状态查询中…';
      const found=await getEudicWord(word);if(this.destroyed)return;
      this.showWords(found?[found]:[]); this.status.textContent=found?'收藏状态：已收藏。':'收藏状态：未收藏。';
      if(Date.now()>=this.blockedUntil) {
        // This call is served from the 30-minute local category cache when valid.
        try { await this.loadCategories(); } catch { this.previewCategory.textContent='生词本加载失败，可在更多选项中手动重试。'; }
        this.status.textContent=found?'收藏状态：已收藏。':'收藏状态：未收藏。';
      }
    });
    await Promise.allSettled([meaning,saved]);
  }

  applyReadingSelection(selected: ReadingSelection): boolean {
    if (this.destroyed || this.busy || this.uncertain || !selected.word) return false;
    this.word.value = selected.word; this.context.value = selected.contextLine;
    this.results.innerHTML = ''; this.status.textContent = '收藏状态未知。';
    this.updateEntryLink(); this.previewWord.textContent=selected.word; this.updateContextPreview(selected.contextLine); this.meaning.textContent='中文机器译义：等待查询';
    return true;
  }
  private rememberedCategory(): string {
    try { const id = localStorage.getItem(CATEGORY_STORAGE_KEY) ?? ''; return id.length <= 128 ? id : ''; }
    catch { return ''; }
  }
  private rememberCategory(id: string): void {
    try { localStorage.setItem(CATEGORY_STORAGE_KEY, id); } catch { /* Storage may be unavailable in private browsing. */ }
  }
  destroy(): void { this.destroyed = true; this.element.remove(); }
  private option(value: string, text: string): HTMLOptionElement {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    return option;
  }
  private field(label: string, control: Node): void {
    const el = document.createElement('label');
    const text = document.createElement('span');
    text.textContent = label;
    el.appendChild(text);
    el.appendChild(control);
    this.more.appendChild(el);
  }
  private requireWord(): string {
    if (!this.word.value.trim()) throw new Error(t('eudic_fill_fields'));
    return this.word.value.trim();
  }
  private async loadWords(): Promise<void> {
    if (!this.category.value) throw new Error(t('eudic_fill_fields'));
    const words = await getEudicWords(this.category.value, this.page);
    if (this.destroyed) return;
    this.rememberCategory(this.category.value);
    this.showWords(words, this.browseResults);
    this.canNext = words.length === 20 && this.page < 50;
    this.status.textContent = words.length ? `${t('eudic_page')} ${this.page + 1}` : t('eudic_no_words');
  }
  private showWords(words: EudicWord[], target = this.results): void {
    target.innerHTML = '';
    for (const word of words) {
      const row = document.createElement('p');
      // Upstream definitions/context can contain HTML. Always display as text.
      row.textContent = [word.word, word.exp, word.context_line].filter(Boolean).join('\n');
      target.appendChild(row);
    }
  }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.destroyed || this.busy) return;
    if (Date.now() < this.blockedUntil) {
      this.status.textContent = `${t('eudic_wait')} ${Math.ceil((this.blockedUntil - Date.now()) / 1000)} s`;
      return;
    }
    this.busy = true;
    this.word.disabled = this.context.disabled = this.category.disabled = true;
    const disabled = this.buttons.map((button) => button.disabled);
    for (const button of this.buttons) button.disabled = true;
    this.status.textContent = t('eudic_loading');
    try { await action(); }
    catch (error) {
      if (this.destroyed) return;
      if (error instanceof ApiError) {
        const details = error.details as { retryAfter?: number } | undefined;
        const seconds = details?.retryAfter;
        if (typeof seconds === 'number' && seconds > 0) this.blockedUntil = Date.now() + seconds * 1000;
        this.uncertain ||= error.code === 'EUDIC_WRITE_UNCERTAIN' || error.code === 'NETWORK_ERROR' || error.code === 'REQUEST_TIMEOUT';
        const key = `eudic_error_${error.code}`;
        const message = t(key);
        this.status.textContent = '收藏状态未知。' + (message === key ? t('eudic_error_default') : message) + (seconds ? ` ${seconds} s` : '');
      } else this.status.textContent = error instanceof Error ? error.message : t('eudic_error_default');
    } finally {
      this.busy = false;
      this.word.disabled = this.context.disabled = this.category.disabled = false;
      for (let i = 0; i < this.buttons.length; i++) {
        if (this.buttons[i] !== this.nextButton) this.buttons[i].disabled = disabled[i];
      }
      this.addButton.disabled = this.uncertain;
      this.nextButton.disabled = !this.canNext;
    }
  }
}
