/** Presentation only. Never rewrite the archived HTML or the API article object. */
export function hideDuplicateLeadingTitle(body: HTMLElement, title: string): boolean {
  const normalize = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim();
  const expected = normalize(title);
  if (expected.length < 12) return false;
  let parent: Node = body;
  // Descend only through neutral wrappers at the very beginning of the body.
  for (let depth = 0; depth < 6; depth++) {
    const nodes = Array.from(parent.childNodes ?? []);
    const first = nodes.find((node) => node.nodeType !== 8 && !(node.nodeType === 3 && !node.textContent?.trim()));
    if (!first || first.nodeType !== 1) return false;
    const element = first as HTMLElement;
    const tag = element.tagName.toLowerCase();
    if (tag === 'h1' || tag === 'h2') {
      if (normalize(element.textContent ?? '') !== expected
        || element.querySelector('img,svg,video,audio,iframe')
        || normalize(body.textContent ?? '') === expected) return false;
      element.hidden = true;
      element.setAttribute('data-duplicate-title', 'true');
      return true;
    }
    if (!['article', 'section', 'div', 'header'].includes(tag)) return false;
    parent = element;
  }
  return false;
}
