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
  attrs: Record<string, string> = {};
  listeners: Record<string, (() => void)[]> = {};
  private text = '';
  private markup = '';
  constructor(tag: string, text = '') { this.tagName = tag.toUpperCase(); this.text = text; }
  get childNodes() { return this.children; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(value: string) { this.text = value; this.children = []; }
  get innerHTML(): string { return this.markup; }
  set innerHTML(value: string) { this.markup = value; this.children = []; this.text = ''; }
  get classList() { return { add: (value: string) => { this.className += ` ${value}`; } }; }
  appendChild(child: TestElement): TestElement { this.children.push(child); child.parentElement = this; return child; }
  remove(): void { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); }
  setAttribute(key: string, value: string): void { this.attrs[key] = value; }
  getAttribute(key: string): string | null { return this.attrs[key] ?? null; }
  addEventListener(event: string, fn: () => void): void { (this.listeners[event] ??= []).push(fn); }
  fire(event: string): void { if (!this.disabled) for (const fn of this.listeners[event] ?? []) fn(); }
  contains(child: TestElement): boolean { return this === child || this.children.some((c) => c.contains(child)); }
  find(predicate: (el: TestElement) => boolean): TestElement | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) { const found = child.find(predicate); if (found) return found; }
  }
  querySelector(selector: string): TestElement | null {
    const tags = selector.split(',').map((tag) => tag.toUpperCase());
    return this.children.flatMap((c) => c.all()).find((el) => tags.includes(el.tagName)) ?? null;
  }
  all(): TestElement[] { return [this, ...this.children.flatMap((c) => c.all())]; }
}
export function installTestDom(): void {
  Object.assign(globalThis, {
    document: { createElement: (tag: string) => new TestElement(tag) },
    window: { getSelection: () => null, location: { hash: '' } },
  });
}
export async function settleDom(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }
