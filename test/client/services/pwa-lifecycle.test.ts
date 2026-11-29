import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { TestElement, installTestDom } from '../helpers/dom';
import { initPWA } from '../../../src/client/services/pwa';
import { setLanguage } from '../../../src/client/services/i18n';
let waiting: {
    postMessage: ReturnType<typeof vi.fn>;
}, change: (() => void) | undefined, reload: ReturnType<typeof vi.fn>;
beforeEach(() => {
    installTestDom();
    vi.useFakeTimers();
    setLanguage('en');
    waiting = { postMessage: vi.fn() };
    reload = vi.fn();
    change = undefined;
    Object.assign(document, { getElementById: (id: string) => (document.body as unknown as TestElement).find(el => (el as unknown as {
            id?: string;
        }).id === id) || null });
    Object.assign(window, { addEventListener: vi.fn(), location: { reload } });
    vi.stubGlobal('navigator', { serviceWorker: { controller: {}, register: vi.fn().mockResolvedValue({ waiting, addEventListener: vi.fn() }), getRegistration: vi.fn().mockResolvedValue({ waiting, update: vi.fn() }), addEventListener: vi.fn((name: string, fn: () => void) => { if (name === 'controllerchange')
                change = fn; }) } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
it('waits for an explicit update click, activates the waiting Worker, then reloads on controller change', async () => {
    initPWA();
    await vi.advanceTimersByTimeAsync(2100);
    expect(waiting.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    const body = document.body as unknown as TestElement;
    const refresh = body.find(el => el.className === 'pwa-update-banner__refresh')!;
    expect(refresh).toBeTruthy();
    refresh.fire('click');
    await Promise.resolve();
    await Promise.resolve();
    expect(waiting.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' });
    expect(reload).not.toHaveBeenCalled();
    change!();
    expect(reload).toHaveBeenCalledOnce();
});
it('still renders the app when registration fails and does not loop reloads', async () => {
    vi.mocked(navigator.serviceWorker.register).mockRejectedValue(new Error('Offline fixture'));
    initPWA();
    await vi.advanceTimersByTimeAsync(2100);
    expect(reload).not.toHaveBeenCalled();
    expect(waiting.postMessage).not.toHaveBeenCalled();
});
