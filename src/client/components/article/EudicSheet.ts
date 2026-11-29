import { EudicPanel, readingSelection, type ReadingSelection } from './EudicPanel';
import { bindMobileViewport } from '../../services/mobile-viewport';
import { t } from '../../services/i18n';

/** Article-local sheet: explicit selected-word queries, no article DOM replacement.
 * Keeping one panel alive preserves in-flight/uncertain-write/cooldown state.
 */
export class EudicSheet {
  private root = document.createElement('div');
  private entry = document.createElement('button');
  private overlay = document.createElement('div');
  private dialog = document.createElement('section');
  private closeButton = document.createElement('button');
  private panel: EudicPanel | null = null;
  private selected: ReadingSelection = { word: '', contextLine: '' };
  private applied: ReadingSelection = { word: '', contextLine: '' };
  private scroll: Array<{ element: HTMLElement; top: number; left: number }> = [];
  private inert: Array<{ element: HTMLElement; value: boolean }> = [];
  private unbindViewport: () => void;
  private restoreFrame = 0;
  private opened = false;
  private destroyed = false;
  private capture = () => {
    if (this.opened) return;
    const value = readingSelection(this.article);
    if (value.word) this.selected = value;
  };
  private keydown = (event: KeyboardEvent) => {
    if (!this.opened) return;
    if (event.key === 'Escape') { event.preventDefault(); this.close(); return; }
    if (event.key !== 'Tab') return;
    const fields = Array.from(this.dialog.querySelectorAll<HTMLElement>('button,input,textarea,select,summary,[tabindex="0"]'))
      .filter(el => !(el as HTMLInputElement).disabled && el.getClientRects().length);
    const first = fields[0] ?? this.closeButton, last = fields[fields.length - 1] ?? first;
    if (!this.dialog.contains(document.activeElement) || event.shiftKey && document.activeElement === first) {
      event.preventDefault(); (event.shiftKey ? last : first).focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus({ preventScroll: true });
    }
  };

  constructor(private article: HTMLElement, private articleId = '') {
    this.root.className = 'eudic-reading-tools';
    this.entry.type = this.closeButton.type = 'button';
    this.entry.className = 'action-btn eudic-sheet-entry';
    this.entry.textContent = t('eudic_title');
    this.entry.setAttribute('aria-haspopup', 'dialog');
    this.entry.setAttribute('aria-expanded', 'false');
    this.overlay.className = 'eudic-sheet';
    this.overlay.hidden = true;
    this.dialog.className = 'eudic-sheet__dialog';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-label', t('eudic_title'));
    const header = document.createElement('header');
    header.className = 'eudic-sheet__header';
    const title = document.createElement('h2'); title.textContent = t('eudic_title');
    this.closeButton.className = 'action-btn eudic-sheet__close';
    this.closeButton.textContent = '×';
    this.closeButton.setAttribute('aria-label', t('eudic_close'));
    this.closeButton.title = t('eudic_close');
    this.closeButton.addEventListener('click', () => this.close());
    header.appendChild(title); header.appendChild(this.closeButton);
    this.dialog.appendChild(header); this.overlay.appendChild(this.dialog);
    this.root.appendChild(this.entry); this.root.appendChild(this.overlay);
    document.body.appendChild(this.root);
    this.unbindViewport = bindMobileViewport(this.root);
    // selectionchange preserves iOS selection before focus/button default actions.
    document.addEventListener('selectionchange', this.capture);
    this.entry.addEventListener('pointerdown', this.capture);
    this.entry.addEventListener('mousedown', this.capture);
    this.entry.addEventListener('touchstart', this.capture, { passive: true });
    this.entry.addEventListener('click', () => this.open());
    this.overlay.addEventListener('click', event => { if (event.target === this.overlay) this.close(); });
    document.addEventListener('keydown', this.keydown);
  }

  open(): void {
    if (this.destroyed || this.opened) return;
    if (this.restoreFrame) { window.cancelAnimationFrame(this.restoreFrame); this.restoreFrame = 0; }
    this.capture();
    this.scroll = [];
    for (let element: HTMLElement | null = this.article; element; element = element.parentElement) {
      this.scroll.push({ element, top: element.scrollTop, left: element.scrollLeft });
    }
    if (!this.panel) {
      this.panel = new EudicPanel(this.dialog, this.selected, { showHeading: false, articleId: this.articleId });
      this.applied = { ...this.selected };
    } else if (this.selected.word && (this.selected.word !== this.applied.word || this.selected.contextLine !== this.applied.contextLine)
      && this.panel.applyReadingSelection(this.selected)) this.applied = { ...this.selected };
    this.inert = Array.from(document.body.children).filter(el => el !== this.root).map(el => {
      const element = el as HTMLElement, value = element.inert;
      element.inert = true; return { element, value };
    });
    this.opened = true; this.overlay.hidden = false; this.entry.hidden = true;
    this.entry.setAttribute('aria-expanded', 'true');
    // Do not summon a software keyboard just by opening the sheet.
    this.closeButton.focus({ preventScroll: true });
    void this.panel.onOpen();
  }

  close(): void {
    if (!this.opened) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && this.dialog.contains(active)) active.blur();
    this.opened = false; this.overlay.hidden = true; this.entry.hidden = false;
    this.entry.setAttribute('aria-expanded', 'false');
    for (const { element, value } of this.inert) element.inert = value;
    this.inert = [];
    this.entry.focus({ preventScroll: true });
    this.restoreScroll();
    // Restore after the existing VisualViewport shell gets its next layout pass.
    this.restoreFrame = window.requestAnimationFrame(() => { this.restoreFrame = 0; if (!this.opened) this.restoreScroll(); });
  }

  destroy(): void {
    this.close(); this.destroyed = true;
    if (this.restoreFrame) window.cancelAnimationFrame(this.restoreFrame);
    this.unbindViewport(); this.panel?.destroy();
    document.removeEventListener('selectionchange', this.capture);
    document.removeEventListener('keydown', this.keydown);
    this.root.remove(); this.scroll = [];
  }
  private restoreScroll(): void {
    for (const { element, top, left } of this.scroll) { element.scrollTop = top; element.scrollLeft = left; }
  }
}
