import { MT_LIMITS } from '../../services/machine-translation-limits';
export type ReadingProvider = 'legacy' | 'azure';
export function readingTranslationProvider(): ReadingProvider {
    try {
        return localStorage.getItem('cfrss.translation_provider') === 'azure' ? 'azure' : 'legacy';
    }
    catch {
        return 'legacy';
    }
}
export function splitReadingText(text: string): string[] {
    const output: string[] = [];
    for (let start = 0; start < text.length;) {
        let end = Math.min(text.length, start + MT_LIMITS.batchText);
        if (end < text.length) {
            const part = text.slice(start, end);
            const sentence = Math.max(...['. ', '。', '！', '？', '\n'].map(mark => { const at = part.lastIndexOf(mark); return at < 0 ? 0 : at + mark.length; }));
            if (sentence > MT_LIMITS.batchText * .75)
                end = start + sentence;
            if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff)
                end--;
        }
        output.push(text.slice(start, end));
        start = end;
    }
    return output;
}
export interface ReadingSegment {
    text: string;
    target: HTMLElement;
}
/** Collect visible text once, grouping inline links/emphasis in their paragraph.
 * No source DOM replacement: images, links, lists and selection remain intact.
 */
export function readingSegments(body: HTMLElement): ReadingSegment[] {
    if (body.innerHTML.length > MT_LIMITS.html || body.querySelectorAll('*').length > MT_LIMITS.elements)
        throw new Error('MT_ARTICLE_TOO_LONG');
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const groups = new Map<HTMLElement, string[]>();
    let node: Node | null, count = 0, length = 0;
    while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent || parent.closest('.reading-translation,script,style,noscript'))
            continue;
        const text = node.textContent || '';
        if (!text.trim())
            continue;
        if (++count > MT_LIMITS.nodes || (length += text.length) > MT_LIMITS.text)
            throw new Error('MT_ARTICLE_TOO_LONG');
        const target = (parent.closest('p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,td,th,pre,div') as HTMLElement | null) || parent;
        const safeTarget = body.contains(target) ? target : body;
        const previous = groups.get(safeTarget) || [];
        previous.push(text);
        groups.set(safeTarget, previous);
    }
    return [...groups].flatMap(([target, texts]) => {
        const text = texts.join('').trim();
        const result: ReadingSegment[] = [];
        // Split long paragraphs without dropping a character. Same target collects
        // all translated pieces immediately after that paragraph.
        for (const piece of splitReadingText(text))
            result.push({ target, text: piece });
        return result;
    });
}
export function segmentBatches<T extends {
    text: string;
}>(segments: T[], provider: ReadingProvider = 'legacy'): T[][] {
    if (segments.length > MT_LIMITS.nodes)
        throw new Error('MT_ARTICLE_TOO_LONG');
    const batchText = provider === 'azure' ? MT_LIMITS.text : MT_LIMITS.batchText, batchNodes = provider === 'azure' ? MT_LIMITS.nodes : MT_LIMITS.batchNodes;
    const batches: T[][] = [];
    let current: T[] = [], size = 0;
    for (const segment of segments) {
        if (!segment.text.trim() || segment.text.length > MT_LIMITS.batchText)
            throw new Error('MT_ARTICLE_TOO_LONG');
        if (current.length && (size + segment.text.length > batchText || current.length >= batchNodes)) {
            batches.push(current);
            current = [];
            size = 0;
        }
        current.push(segment);
        size += segment.text.length;
    }
    if (current.length)
        batches.push(current);
    if (batches.length > MT_LIMITS.batches || !batches.length || segments.reduce((n, s) => n + s.text.length, 0) > MT_LIMITS.text)
        throw new Error('MT_ARTICLE_TOO_LONG');
    return batches;
}
export function isClearlyChinese(body: HTMLElement): boolean {
    const language = body.getAttribute('lang') || body.querySelector('[lang]')?.getAttribute('lang') || '';
    // Do not confuse Japanese kanji with Chinese. Only explicit source metadata
    // hides the entry; a text-frequency guess would incorrectly hide some Japanese.
    if (/^zh(?:-|$)/i.test(language))
        return true;
    const text = body.textContent || '';
    if (/[\u3040-\u30ff\uac00-\ud7af]/.test(text) || text.length < 80)
        return false;
    const han = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const phrases = (text.match(/我们|他们|这个|为了|一个|可以|已经|正在|文章|没有|但是|因此|什么|时候/g) || []).length;
    return han > text.length * .55 && phrases >= 5;
}
