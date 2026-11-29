import { readSSE } from '../../utils/sse';
import { t } from './i18n';

/** The backend emits HTML only after validation/sanitization and completion. */
export async function readAIResponse(response: Response, signal: AbortSignal, onProgress?: (part: number, total: number) => void): Promise<string> {
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { code?: string };
    throw new Error(error.code ?? `LLM_HTTP_${response.status}`);
  }
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const body = await response.json() as { content?: string };
    if (!body.content) throw new Error('LLM_EMPTY_RESPONSE');
    return body.content;
  }
  if (!response.body) throw new Error('LLM_EMPTY_RESPONSE');
  let content = '', stopped = false;
  for await (const data of readSSE(response.body, signal)) {
    if (signal.aborted) throw new Error('LLM_CANCELLED');
    if (data === '[DONE]') {
      if (!stopped || !content) throw new Error('LLM_CONNECTION_INTERRUPTED');
      return content;
    }
    const event = JSON.parse(data);
    if (event.error) throw new Error(event.error);
    if (event.content) content += event.content;
    if (Number.isInteger(event.progress?.part) && Number.isInteger(event.progress?.total)) {
      onProgress?.(event.progress.part, event.progress.total);
    }
    if (event.finish_reason === 'stop') stopped = true;
  }
  throw new Error('LLM_CONNECTION_INTERRUPTED');
}
export function aiErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  if (code === 'MT_ASYNC_UNSUPPORTED') return 'Cloudflare 返回异步任务；本阶段不自动轮询，请改用 Azure 对比测试。';
  if (code === 'MT_NOT_CONFIGURED') return '尚未配置所选翻译服务，请在设置中选择可用服务。';
  if (code === 'OFFLINE') return '此操作需要联网，尚未调用翻译服务。';
  if (code === 'MT_UPSTREAM_ERROR') return '翻译服务暂时不可用，请稍后手动重试。';
  if (code === 'MT_NETWORK_ERROR' || code === 'NETWORK_ERROR') return '网络连接失败。';
  if (code === 'MT_CONNECTION_INTERRUPTED') return '翻译连接中断。';
  if (code === 'MT_AUTH_FAILED') return '翻译服务授权失败，请检查后端 Secret。';
  if (code === 'MT_RATE_LIMITED') return '翻译服务已限流，请稍后手动重试。';
  if (code === 'MT_BUSY') return '另一个翻译请求仍在处理中，请稍后再试。';
  if (['MT_INCOMPLETE_RESPONSE','MT_INVALID_RESPONSE'].includes(code)) return '翻译服务返回的段落格式或数量不完整。';
  if (code === 'MT_TIMEOUT') return '翻译服务响应超时。';
  if (code === 'LLM_OUTPUT_TRUNCATED' || code === 'LLM_OUTPUT_LIMIT') return t('ai_output_truncated');
  if (code === 'LLM_ARTICLE_TOO_LONG') return t('ai_article_too_long');
  if (code === 'LLM_RATE_LIMITED' || code === 'LLM_HTTP_429') return t('ai_rate_limited');
  if (code === 'LLM_INVALID_FORMAT' || code === 'LLM_PROTOCOL_ERROR') return t('ai_invalid_format');
  if (code === 'LLM_ARTICLE_UNAVAILABLE') return t('ai_article_unavailable');
  if (code === 'LLM_IN_PROGRESS' || code === 'LLM_HTTP_409') return t('ai_in_progress');
  if (code === 'LLM_TIMEOUT') return t('timeout');
  return t('ai_connection_interrupted');
}
