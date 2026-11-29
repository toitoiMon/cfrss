import { describe, it, expect } from 'vitest';
import { segmentBatches, splitReadingText } from '../../../src/client/services/paragraph-translation';
describe('bounded paragraph translation plan', () => {
    it('keeps paragraph ordering and permits progressive complete batches', () => {
        const rows = Array.from({ length: 32 }, (_, i) => ({ text: String(i) + '.'.repeat(248) }));
        const batches = segmentBatches(rows);
        expect(batches.flat()).toEqual(rows);
        expect(batches.length).toBeLessThanOrEqual(4);
        expect(batches.every(b => b.reduce((n, p) => n + p.text.length, 0) <= 2400)).toBe(true);
    });
    it('rejects oversized text, nodes requiring a fifth batch, and an empty source before requests', () => {
        expect(() => segmentBatches([{ text: 'a'.repeat(2401) }])).toThrow('MT_ARTICLE_TOO_LONG');
        expect(() => segmentBatches(Array.from({ length: 5 }, () => ({ text: 'a'.repeat(1500) })))).toThrow('MT_ARTICLE_TOO_LONG');
        expect(() => segmentBatches([])).toThrow('MT_ARTICLE_TOO_LONG');
    });
    it('accepts exactly128 short nodes within four batches and rejects more', () => {
        expect(segmentBatches(Array.from({ length: 128 }, () => ({ text: 'bonjour' }))).flat().length).toBe(128);
        expect(() => segmentBatches(Array.from({ length: 193 }, () => ({ text: 'a' })))).toThrow();
    });
});
it('splits a long paragraph without losing characters or cutting a surrogate pair', () => {
    const text = 'a'.repeat(2399) + '😀' + 'b'.repeat(3000);
    const pieces = splitReadingText(text);
    expect(pieces.join('')).toBe(text);
    expect(pieces.every(p => p.length <= 2400)).toBe(true);
    expect(pieces[0]).toHaveLength(2399);
    const sentences = 'a'.repeat(1900) + '. ' + 'b'.repeat(1000);
    expect(splitReadingText(sentences)[0]).toHaveLength(1902);
    expect(splitReadingText(sentences).join('')).toBe(sentences);
});
it('packs8000 characters and128 paragraphs into one Azure exchange while retaining the legacy four-request guard', () => {
    const segments = Array.from({ length: 128 }, (_, i) => ({ text: 'a'.repeat(i < 64 ? 63 : 62) }));
    expect(segmentBatches(segments, 'azure')).toHaveLength(1);
    expect(segmentBatches(segments, 'azure')[0]).toEqual(segments);
    expect(segmentBatches(segments, 'legacy').length).toBeLessThanOrEqual(4);
});
