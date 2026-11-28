// Jarvis windows helper. On the Jarvis page itself: mark that any site can open inside a window.
// Inside a page shown in a Jarvis window: scroll or go back when Jarvis asks, and keep links in the same window.
(() => {
  const JARVIS = 'http://localhost:8787';
  if (window.top === window) { if (location.origin === JARVIS) document.documentElement.dataset.jwFrames = '2'; return; }
  let inJarvis = false; try { inJarvis = window.parent === window.top && location.ancestorOrigins && location.ancestorOrigins[0] === JARVIS; } catch (_) { /* no */ }
  if (!inJarvis) return;
  addEventListener('message', e => {
    if (e.origin !== JARVIS || e.source !== window.parent || !e.data || e.data.jw !== 1) return;
    const d = e.data;
    if (d.act === 'scroll') window.scrollBy({ top: (d.dy || 0) * innerHeight * 0.8, behavior: 'smooth' });
    else if (d.act === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
    else if (d.act === 'back') history.back();
    else if (d.act === 'forward') history.forward();
  });
  document.addEventListener('click', e => { const a = e.target && e.target.closest && e.target.closest('a[target]'); if (a && a.target !== '_self') a.target = '_self'; }, true);
})();
