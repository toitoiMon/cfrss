/** Small deterministic DOM tree for Workers tests (no browser available there). */
export class TestElement {
  tagName: string;
  nodeType = 1;
  children: TestElement[] = [];
  parentElement: TestElement | null = null;
  className = '';
  value = '';
  disabled = false;
  hidden = false;
  open = false;
  inert = false;
  scrollTop = 0;
  scrollLeft = 0;
  private properties = new Map<string, string>();
  style = { setProperty: (k: string, v: string) => this.properties.set(k, v), removeProperty: (k: string) => this.properties.delete(k), getPropertyValue: (k: string) => this.properties.get(k) ?? '' };

  dataset: Record<string,string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, ((event: any) => void)[]> = {};
  private text = '';
  private markup = '';
  constructor(tag: string, text = '') { this.tagName = tag.toUpperCase(); this.text = text; }
  get childNodes() { return this.children; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(value: string) { this.text = value; this.children = []; }
  get innerHTML(): string { return this.markup; }
  set innerHTML(value: string) { this.markup = value; this.children = []; this.text = ''; }
  get classList() { return { add: (value: string) => { this.className += ` ${value}`; } }; }
  appendChild(child: TestElement): TestElement { child.remove(); this.children.push(child); child.parentElement = this; return child; }
  insertAdjacentElement(position: string, element: TestElement): void { if (position !== 'afterend' || !this.parentElement) return; const parent=this.parentElement; element.remove(); parent.children.splice(parent.children.indexOf(this)+1,0,element); element.parentElement=parent; }
  remove(): void { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); }
  setAttribute(key: string, value: string): void { this.attrs[key] = value; }
  getAttribute(key: string): string | null { return this.attrs[key] ?? null; }
  addEventListener(event: string, fn: (event: any) => void): void { (this.listeners[event] ??= []).push(fn); }
  removeEventListener(event: string, fn: (event: any) => void): void { this.listeners[event] = (this.listeners[event] ?? []).filter(f => f !== fn); }
  fire(event: string, detail: any = {}): void { if (!this.disabled) for (const fn of this.listeners[event] ?? []) fn({ target: this, preventDefault() {}, ...detail }); }
  focus(): void { (document as unknown as { activeElement: TestElement }).activeElement = this; }
  blur(): void { if (document.activeElement === this as unknown as Element) (document as unknown as { activeElement: unknown }).activeElement = document.body; }
  getClientRects(): unknown[] { let p: TestElement | null = this; while (p) { if (p.hidden || p.tagName === 'DETAILS' && !p.open) return []; p = p.parentElement; } return [{}]; }
  closest(selector: string): TestElement | null { let p: TestElement | null = this; const tags = selector.toUpperCase().split(','); while (p) { if (tags.includes(p.tagName)) return p; p = p.parentElement; } return null; }
  contains(child: TestElement): boolean { return this === child || this.children.some((c) => c.contains(child)); }
  find(predicate: (el: TestElement) => boolean): TestElement | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) { const found = child.find(predicate); if (found) return found; }
  }
  querySelector(selector: string): TestElement | null {
    const tags = selector.split(',').map((tag) => tag.toUpperCase());
    return this.children.flatMap((c) => c.all()).find((el) => tags.includes(el.tagName)) ?? null;
  }
  querySelectorAll(selector: string): TestElement[] { const tags = selector.toUpperCase().split(','); return this.children.flatMap(c => c.all()).filter(el => tags.includes(el.tagName)); }
  all(): TestElement[] { return [this, ...this.children.flatMap((c) => c.all())]; }
}
export function installTestDom(): void {
  Object.assign(globalThis, {
    document: Object.assign(new TestElement('document'), { body: new TestElement('body'), activeElement: null, createElement: (tag: string) => new TestElement(tag) }),
    window: { getSelection: () => null, location: { hash: '' }, requestAnimationFrame: (cb: () => void) => { queueMicrotask(cb); return 1; }, cancelAnimationFrame: () => {} },
  });
}
export async function settleDom(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }
