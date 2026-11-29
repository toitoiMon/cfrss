import { ApiError, translateReadingSegments } from '../../services/api';
import { cachedReaderValue, saveReaderValue, currentReaderEpoch } from '../../services/reader-cache';
import { readingSegments, segmentBatches, readingTranslationProvider, type ReadingSegment } from '../../services/paragraph-translation';
import { aiErrorMessage } from '../../services/llm-response';
export interface ArticleTranslationOptions {
    container: HTMLElement;
    articleId: string;
    originalContent: string;
    onShowOriginal: () => void;
    sourceBody?: HTMLElement;
    scope?: 'full' | 'summary';
}
export class ArticleTranslation {
    private destroyed = false;
    private running = false;
    private generation = 0;
    private inserted: HTMLElement[] = [];
    constructor(private options: ArticleTranslationOptions) { }
    async start(force = false): Promise<void> {
        if (this.running || this.destroyed)
            return;
        this.running = true;
        const generation = ++this.generation, session = currentReaderEpoch();
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        this.options.container.innerHTML = '';
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '关闭中文对照';
        close.addEventListener('click', () => this.options.onShowOriginal());
        this.options.container.appendChild(close);
        this.options.container.appendChild(status);
        this.clearTranslations();
        try {
            const body = this.options.sourceBody;
            if (!body)
                throw new Error('MT_SOURCE_UNAVAILABLE');
            const provider = readingTranslationProvider();
            const segments = readingSegments(body), batches = segmentBatches(segments, provider);
            const scope = this.options.scope || 'full';
            const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(segments.map(s => s.text)))))).map(n => n.toString(16).padStart(2, '0')).join('');
            const key = `${this.options.articleId}|${provider}|${scope}|${hash}`;
            const cached = force ? null : await cachedReaderValue<string[]>('translations', key);
            if (this.destroyed || session !== currentReaderEpoch())
                return;
            if (cached && cached.value.length === segments.length && cached.value.every(text => typeof text === 'string' && !!text.trim())) {
                this.insert(segments, cached.value);
                status.textContent = scope === 'summary' ? '中文对照 · RSS 摘要 · 本地缓存' : '中文对照 · 本地缓存';
            }
            else {
                const output: string[] = [];
                for (let i = 0; i < batches.length; i++) {
                    status.textContent = `中文对照${scope === 'summary' ? '（仅 RSS 摘要）' : ''}：${i}/${batches.length} 批完成`;
                    const batch = batches[i];
                    const response = await translateReadingSegments({ articleId: this.options.articleId, provider, scope, texts: batch.map(s => s.text), force });
                    if (this.destroyed || generation !== this.generation || session !== currentReaderEpoch())
                        return;
                    if (response.complete !== true || response.scope !== scope || response.texts.length !== batch.length || response.texts.some(text => typeof text !== 'string' || !text.trim()))
                        throw new Error('MT_INCOMPLETE_RESPONSE');
                    if (output.join('').length + response.texts.join('').length > 16000)
                        throw new Error('MT_OUTPUT_LIMIT');
                    this.insert(batch, response.texts);
                    output.push(...response.texts);
                }
                await saveReaderValue('translations', key, output, session);
                status.textContent = scope === 'summary' ? 'RSS 摘要中文对照已完成。' : '全文中文对照已完成。';
            }
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.textContent = '重新翻译';
            retry.addEventListener('click', () => void this.start(true));
            this.options.container.appendChild(retry);
        }
        catch (error) {
            if (this.destroyed)
                return;
            const code = error instanceof ApiError ? error.code : error instanceof Error ? error.message : '';
            status.textContent = code === 'MT_ARTICLE_TOO_LONG' ? '文章过长或结构过于复杂，建议使用中文摘要或浏览器翻译。'
                : `${aiErrorMessage(new Error(code))} 已显示的译段仅为部分结果，未标记为全文完成。原文仍可阅读。`;
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.textContent = '重试中文对照';
            retry.addEventListener('click', () => void this.start());
            this.options.container.appendChild(retry);
        }
        finally {
            this.running = false;
        }
    }
    private insert(segments: ReadingSegment[], texts: string[]): void {
        for (let i = 0; i < segments.length; i++) {
            const p = document.createElement('p');
            p.className = 'reading-translation';
            p.lang = 'zh-CN';
            p.textContent = texts[i];
            const target = segments[i].target;
            const prior = this.inserted.filter(el => el.dataset.sourceGroup === String(this.group(target))).at(-1);
            p.dataset.sourceGroup = String(this.group(target));
            if (prior)
                prior.insertAdjacentElement('afterend', p);
            else if (target === this.options.sourceBody || ['LI', 'TD', 'TH'].includes(target.tagName))
                target.appendChild(p);
            else
                target.insertAdjacentElement('afterend', p);
            this.inserted.push(p);
        }
    }
    private targets: HTMLElement[] = [];
    private group(target: HTMLElement): number { let id = this.targets.indexOf(target); if (id < 0) {
        id = this.targets.length;
        this.targets.push(target);
    } return id; }
    private clearTranslations(): void { for (const el of this.inserted)
        el.remove(); this.inserted = []; this.targets = []; }
    destroy(): void { this.destroyed = true; this.generation++; this.clearTranslations(); this.options.container.innerHTML = ''; }
}
