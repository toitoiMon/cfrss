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
  const paragraph = anchor?.closest('p,li,blockquote,figcaption');
  const context = paragraph && body.contains(paragraph) ? (paragraph.textContent ?? '').trim() : '';
  return {
    word: text.length <= 200 ? text : '',
    contextLine: context.length <= 4000 ? context : '', // Ask for a sentence rather than silently truncating a long paragraph.
  };
}

const CATEGORY_STORAGE_KEY = 'cfrss.eudic_category.fr';

export class EudicPanel {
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

  constructor(container: HTMLElement, selected: ReadingSelection, options: { showHeading?: boolean } = {}) {
    this.element.className = 'eudic-panel';
    const heading = document.createElement('h2');
    heading.textContent = t('eudic_title');
    if (options.showHeading !== false) this.element.appendChild(heading);
    const help = document.createElement('p');
    help.textContent = t('eudic_help');
    this.element.appendChild(help);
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
    const button = (key: string, action: () => Promise<void>, target = actions): HTMLButtonElement => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'action-btn';
      el.textContent = t(key);
      el.addEventListener('click', () => void this.run(action));
      target.appendChild(el);
      this.buttons.push(el);
      return el;
    };
    button('eudic_load_categories', async () => {
      const categories = await getEudicCategories();
      if (this.destroyed) return;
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
    });
    button('eudic_find_word', async () => {
      const word = this.requireWord();
      const found = await getEudicWord(word);
      if (this.destroyed) return;
      this.uncertain = false;
      this.showWords(found ? [found] : []);
      this.status.textContent = found ? t('eudic_existing') : t('eudic_not_found');
    });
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
    this.element.appendChild(actions);
    this.status.setAttribute('role', 'status');
    this.element.appendChild(this.status);
    this.results.className = 'eudic-panel__results';
    this.element.appendChild(this.results);
    this.element.appendChild(advanced);
    container.appendChild(this.element);
    // No fetch, polling or writes to storage on construction.
  }

  applyReadingSelection(selected: ReadingSelection): boolean {
    if (this.destroyed || this.busy || this.uncertain || !selected.word) return false;
    this.word.value = selected.word; this.context.value = selected.contextLine;
    this.results.innerHTML = ''; this.status.textContent = '';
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
    this.element.appendChild(el);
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
        this.uncertain ||= error.code === 'EUDIC_WRITE_UNCERTAIN' || error.code === 'NETWORK_ERROR';
        const key = `eudic_error_${error.code}`;
        const message = t(key);
        this.status.textContent = (message === key ? t('eudic_error_default') : message) + (seconds ? ` ${seconds} s` : '');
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
