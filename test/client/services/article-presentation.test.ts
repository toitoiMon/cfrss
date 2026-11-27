import { describe, expect, it } from 'vitest';
import { filterFromRoute, filterQuery, filterSelectionRoute } from '../../../src/client/services/article-filter';
import { hideDuplicateLeadingTitle } from '../../../src/client/services/article-title';
import { TestElement } from '../helpers/dom';

const title = 'Une lecture très intéressante';
function bodyWith(heading: string, text: string, wrapper?: string): { body: TestElement; headingEl: TestElement } {
  const body = new TestElement('div');
  const headingEl = new TestElement(heading, text);
  const parent = wrapper ? body.appendChild(new TestElement(wrapper)) : body;
  parent.appendChild(headingEl);
  body.appendChild(new TestElement('p', 'A complete article paragraph.'));
  return { body, headingEl };
}
describe('shared desktop/mobile article filters', () => {
  it('uses the existing subscription precedence and treats empty IDs as unfiltered', () => {
    expect(filterFromRoute({ query: { subscription: 'feed', category: 'cat' } })).toEqual({ feedId: 'feed', categoryId: null });
    expect(filterFromRoute({ query: { subscription: '', category: 'cat' } })).toEqual({ feedId: null, categoryId: 'cat' });
  });
  it('round trips special characters without changing the selected filter', () => {
    const filter = { feedId: 'fr &/1', categoryId: null };
    expect(filterQuery(filter)).toBe('?subscription=fr+%26%2F1');
    expect(filterSelectionRoute('feed:fr &/1')).toBe('/articles?subscription=fr+%26%2F1');
    expect(filterSelectionRoute('cat:français')).toBe('/articles?category=fran%C3%A7ais');
    expect(filterSelectionRoute('')).toBe('/articles');
  });
});
describe('conservative duplicate-title presentation', () => {
  it.each(['h1', 'h2'])('hides an exact leading %s, retaining the element and all body text', (tag) => {
    const { body, headingEl } = bodyWith(tag, title, 'article');
    const before = body.textContent;
    expect(hideDuplicateLeadingTitle(body as unknown as HTMLElement, title)).toBe(true);
    expect(headingEl.hidden).toBe(true);
    expect(body.textContent).toBe(before);
    expect(body.contains(headingEl)).toBe(true);
  });
  it('normalizes Unicode composition and whitespace only', () => {
    const { body } = bodyWith('h1', 'Une  lecture très\nintéressante');
    expect(hideDuplicateLeadingTitle(body as unknown as HTMLElement, title)).toBe(true);
  });
  it.each(['A different heading', title + ' !', title.toUpperCase()])('keeps a nonidentical heading: %s', (text) => {
    const { body, headingEl } = bodyWith('h1', text);
    expect(hideDuplicateLeadingTitle(body as unknown as HTMLElement, title)).toBe(false);
    expect(headingEl.hidden).toBe(false);
  });
  it('keeps headings that occur after introductory content', () => {
    const { body, headingEl } = bodyWith('h1', title);
    body.children.unshift(new TestElement('p', 'Introduction'));
    expect(hideDuplicateLeadingTitle(body as unknown as HTMLElement, title)).toBe(false);
    expect(headingEl.hidden).toBe(false);
  });
  it('keeps short/ambiguous titles, paragraphs and headings containing images', () => {
    const short = bodyWith('h1', 'Intro');
    expect(hideDuplicateLeadingTitle(short.body as unknown as HTMLElement, 'Intro')).toBe(false);
    const paragraph = bodyWith('p', title);
    expect(hideDuplicateLeadingTitle(paragraph.body as unknown as HTMLElement, title)).toBe(false);
    const image = bodyWith('h1', title);
    image.headingEl.appendChild(new TestElement('img'));
    expect(hideDuplicateLeadingTitle(image.body as unknown as HTMLElement, title)).toBe(false);
  });
  it('never hides the only content in a body', () => {
    const { body } = bodyWith('h1', title);
    body.children.pop();
    expect(hideDuplicateLeadingTitle(body as unknown as HTMLElement, title)).toBe(false);
  });
});
