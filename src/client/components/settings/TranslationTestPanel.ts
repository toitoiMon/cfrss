import { getArticles, translateReadingSegments } from '../../services/api';
/** Optional comparison tool. Merely mounting/selecting a provider makes no AI call. */
export class TranslationTestPanel {
    private element = document.createElement('section');
    private destroyed = false;
    getElement(): HTMLElement { return this.element; }
    destroy(): void { this.destroyed = true; }
    constructor() {
        const heading = document.createElement('h3');
        heading.textContent = '中文对照与机器翻译验证';
        this.element.appendChild(heading);
        const help = document.createElement('p');
        help.textContent = '原 LLM 实现保留。Azure 支持多段一一对应；请完成真实文章对比后再选择。Cloudflare M2M 仅供短文本对比，不能据此确认整篇完整性。所有请求经过阅读器后端；不要在这里填写密钥。';
        this.element.appendChild(help);
        const select = document.createElement('select');
        select.setAttribute('aria-label', '文章翻译服务');
        for (const [value, label] of [['legacy', '原 LLM（保留）'], ['azure', 'Azure 专用翻译（待个人验证）']]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            select.appendChild(option);
        }
        try {
            select.value = localStorage.getItem('cfrss.translation_provider') === 'azure' ? 'azure' : 'legacy';
        }
        catch { }
        select.addEventListener('change', () => { try {
            localStorage.setItem('cfrss.translation_provider', select.value);
        }
        catch { } });
        this.element.appendChild(select);
        const details = document.createElement('details'), summary = document.createElement('summary');
        summary.textContent = '短文本对比测试（主动点击才调用）';
        details.appendChild(summary);
        const language = document.createElement('select');
        language.setAttribute('aria-label', '测试原文语言');
        const samples: Record<string, string> = { fr: 'Après la pluie, nous avons repris notre promenade au bord du fleuve.', ja: '雨がやんだので、私たちは川沿いの散歩を再開しました。', es: 'Después de la lluvia, retomamos nuestro paseo junto al río.', pt: 'Depois da chuva, retomámos o nosso passeio junto ao rio.' };
        for (const [code, label] of [['fr', '法语'], ['ja', '日语'], ['es', '西班牙语'], ['pt', '葡萄牙语']]) {
            const option = document.createElement('option');
            option.value = code;
            option.textContent = label;
            language.appendChild(option);
        }
        const text = document.createElement('textarea');
        text.maxLength = 300;
        text.value = samples.fr;
        text.setAttribute('aria-label', '测试文字（最多300字符）');
        language.addEventListener('change', () => { text.value = samples[language.value]; });
        details.appendChild(language);
        details.appendChild(text);
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        const buttons: HTMLButtonElement[] = [];
        for (const provider of ['cloudflare', 'azure'] as const) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = provider === 'cloudflare' ? '测试 Cloudflare M2M' : '测试 Azure';
            buttons.push(button);
            button.addEventListener('click', async () => {
                if (buttons.some(b => b.disabled))
                    return;
                for (const b of buttons)
                    b.disabled = true;
                status.textContent = '正在测试…';
                try {
                    const article = (await getArticles({ limit: 1 })).articles[0];
                    if (!article)
                        throw new Error('请先添加并打开一篇文章。');
                    const started = performance.now();
                    const result = await translateReadingSegments({ articleId: article.id, provider, scope: 'summary', texts: [text.value], sourceLanguage: language.value, probe: true });
                    if (!this.destroyed)
                        status.textContent = `${provider} ${(performance.now() - started).toFixed(0)}ms：${result.texts[0]}（仅短文本样本，质量与完整性待人工比较）`;
                }
                catch (error) {
                    if (!this.destroyed)
                        status.textContent = error instanceof Error ? error.message : '测试失败。';
                }
                finally {
                    for (const b of buttons)
                        b.disabled = false;
                }
            });
            details.appendChild(button);
        }
        details.appendChild(status);
        this.element.appendChild(details);
    }
}
