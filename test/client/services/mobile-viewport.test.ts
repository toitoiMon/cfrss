import { it, expect, vi, afterEach } from 'vitest';
import { bindMobileViewport } from '../../../src/client/services/mobile-viewport';
afterEach(() => vi.unstubAllGlobals());
it('updates height/offset for keyboard, resize and background restoration; preserves pinch zoom and cleans listeners', () => {
  const listeners = new Map<string, () => void>();
  const target = (prefix: string) => ({ addEventListener: (event: string, cb: () => void) => listeners.set(prefix + event, cb),
    removeEventListener: (event: string) => listeners.delete(prefix + event) });
  const viewport = { ...target('viewport:'), height: 800, offsetTop: 0, scale: 1 };
  let queued: (() => void) | null = null;
  vi.stubGlobal('window', { ...target('window:'), visualViewport: viewport, requestAnimationFrame: (cb: () => void) => { queued = cb; return 1; }, cancelAnimationFrame: vi.fn() });
  vi.stubGlobal('document', target('document:'));
  const vars = new Map<string, string>();
  const element = { style: { setProperty: (k: string, v: string) => vars.set(k, v), removeProperty: (k: string) => vars.delete(k) } } as unknown as HTMLElement;
  const unbind = bindMobileViewport(element);
  expect(vars.get('--mobile-viewport-height')).toBe('800px');
  const emit = (key: string) => { listeners.get(key)!(); const cb = queued as (() => void) | null; queued = null; cb?.(); };
  viewport.height = 410; viewport.offsetTop = 32; emit('viewport:resize');
  expect(vars.get('--mobile-viewport-height')).toBe('410px'); expect(vars.get('--mobile-viewport-top')).toBe('32px');
  viewport.height = 800; viewport.offsetTop = 0; emit('window:pageshow'); expect(vars.get('--mobile-viewport-height')).toBe('800px');
  viewport.scale = 2; emit('viewport:scroll'); expect(vars.has('--mobile-viewport-height')).toBe(false);
  viewport.scale = 1; emit('document:visibilitychange'); expect(vars.get('--mobile-viewport-height')).toBe('800px');
  unbind(); expect(listeners.size).toBe(0);
});
it('falls back to CSS when VisualViewport is unavailable', () => {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visualViewport: null });
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const remove = vi.fn(); const unbind = bindMobileViewport({ style: { removeProperty: remove } } as unknown as HTMLElement);
  expect(remove).toHaveBeenCalledWith('--mobile-viewport-height'); unbind();
});
