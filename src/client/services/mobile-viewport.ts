/** Keep the mobile flex shell inside the visible viewport, including iOS keyboards.
 * The bottom bar remains in normal flex flow; it cannot drift from its content.
 */
export function bindMobileViewport(element: HTMLElement): () => void {
  if (typeof window.addEventListener !== 'function') return () => {};
  const viewport = window.visualViewport;
  let frame = 0;
  const sync = () => {
    frame = 0;
    // Do not resize/reposition the app during pinch zoom (accessibility).
    if (viewport && Math.abs(viewport.scale - 1) < 0.01) {
      element.style.setProperty('--mobile-viewport-height', `${viewport.height}px`);
      element.style.setProperty('--mobile-viewport-top', `${viewport.offsetTop}px`);
    } else {
      element.style.removeProperty('--mobile-viewport-height');
      element.style.removeProperty('--mobile-viewport-top');
    }
  };
  const schedule = () => { if (!frame) frame = window.requestAnimationFrame(sync); };
  viewport?.addEventListener('resize', schedule);
  viewport?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('pageshow', schedule);
  document.addEventListener('visibilitychange', schedule);
  sync();
  return () => {
    if (frame) window.cancelAnimationFrame(frame);
    viewport?.removeEventListener('resize', schedule);
    viewport?.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('pageshow', schedule);
    document.removeEventListener('visibilitychange', schedule);
  };
}
