/* ClaimDrop theme: runs in <head> before CSS paints (no flash).
   Stored choice wins; first visit follows prefers-color-scheme. */
(function () {
  var KEY = 'claimdrop-theme';
  function stored() {
    try { var v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : null; }
    catch (e) { return null; }
  }
  function system() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function apply(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#eef4fa' : '#060a12');
    var btn = document.querySelector('[data-theme-toggle]');
    if (btn) {
      var next = theme === 'light' ? 'dark' : 'light';
      btn.setAttribute('aria-label', 'Switch to ' + next + ' background');
      btn.setAttribute('aria-pressed', theme === 'light' ? 'true' : 'false');
      btn.title = 'Switch to ' + next + ' background';
    }
  }
  apply(stored() || system());
  /* Cross-tab sync: another tab's explicit choice (or clearing it) applies here. */
  window.addEventListener('storage', function (e) {
    if (e.key !== null && e.key !== KEY) return;
    apply(stored() || system());
  });
  document.addEventListener('DOMContentLoaded', function () {
    apply(document.documentElement.getAttribute('data-theme') || 'dark');
    var btn = document.querySelector('[data-theme-toggle]');
    if (btn) btn.addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode: session-only */ }
      apply(next);
    });
    /* Follow OS changes only while the user has made no explicit choice. */
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: light)');
      var onChange = function () { if (!stored()) apply(system()); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
    }
  });
})();
