(() => {
  if (window !== window.top) return;
  if (window.__betterFacebookBooted) return;
  window.__betterFacebookBooted = true;

  const invoke = (...args) => window.__TAURI__?.core?.invoke?.(...args);

  let ttPolicy = null;
  function setSafeHtml(el, html) {
    if (!ttPolicy && window.trustedTypes?.createPolicy) {
      try {
        ttPolicy = window.trustedTypes.createPolicy('betterfacebook-ui', {
          createHTML: (s) => s,
        });
      } catch {}
    }
    el.innerHTML = ttPolicy ? ttPolicy.createHTML(html) : html;
  }

  const DEFAULT_SETTINGS = {
    ipadShell: true,
    sidebarExpanded: false,
    blockAds: true,
    hideSuggested: true,
    hideReels: true,
    hideStories: false,
    hideRightSidebar: true,
    stripTracking: true,
    autoExpandText: false,
    chronologicalFeed: false,
    blockAutoplay: true,
    potatoMode: true,
    closeToTray: true,
    suspendOnMinimize: true,
    translateIncoming: true,
    translateOutgoing: false,
    translateProvider: 'mymemory',
    myMemoryEmail: '',
    libreUrl: '',
    keyDeepl: '',
    keyGoogle: '',
    keyLibre: '',
    keyOpenai: '',
    keyGemini: '',
    keyClaude: '',
    modelOpenai: 'gpt-4o-mini',
    modelGemini: 'gemini-2.5-flash',
    modelClaude: 'claude-haiku-4-5',
  };

  let cfg = Object.assign({}, DEFAULT_SETTINGS, window.__BF_INITIAL_SETTINGS__ || {});
  const stats = { adsHidden: 0, clutterHidden: 0, autoplayBlocked: 0, videosPaused: 0 };
  let settingsViewOpen = false;

  invoke('get_settings')
    ?.then((loaded) => {
      if (loaded && typeof loaded === 'object') {
        cfg = Object.assign({}, DEFAULT_SETTINGS, loaded);
        syncRootClasses();
        syncShellState();
        rescanAllFeedUnits();
      }
    })
    .catch(() => {});

  window.__bfApplySettings = (next) => {
    if (!next || typeof next !== 'object') return;
    cfg = Object.assign({}, DEFAULT_SETTINGS, next);
    syncRootClasses();
    syncShellState();
    rescanAllFeedUnits();
    if (!cfg.translateOutgoing) hidePreview();
  };

  window.__bfOpenSettings = () => {
    ensureShellUi();
    setSettingsViewOpen(true);
  };

  window.__bfOnSuspend = () => {
    document.querySelectorAll('video, audio').forEach((media) => {
      try { media.pause(); } catch {}
    });
  };

  // ── 1. External Link & Redirect-Shim Interceptor ───────────────────────────
  const TRACKING_PARAMS = [
    'fbclid', 'mibextid', 'utm_source', 'utm_medium',
    'utm_campaign', 'utm_term', 'utm_content', 'hrc', '__tn__',
  ];

  function unwrapFacebookUrl(rawHref) {
    let parsed;
    try {
      parsed = new URL(rawHref, location.href);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    const isShimHost = host === 'l.facebook.com' || host === 'lm.facebook.com';
    const isShimPath =
      (host === 'facebook.com' || host.endsWith('.facebook.com') || host.endsWith('.messenger.com')) &&
      (path === '/l.php' || path.startsWith('/flx/warn'));

    if (isShimHost || isShimPath) {
      const target = parsed.searchParams.get('u') || parsed.searchParams.get('href');
      if (target) {
        try {
          parsed = new URL(target);
        } catch {
          return null;
        }
      }
    }

    if (cfg.stripTracking) {
      for (const param of TRACKING_PARAMS) {
        parsed.searchParams.delete(param);
      }
    }

    return parsed;
  }

  function isInternalFacebookHost(hostname) {
    const h = hostname.toLowerCase();
    if (h === 'l.facebook.com' || h === 'lm.facebook.com') return false;
    return (
      h === 'facebook.com' ||
      h.endsWith('.facebook.com') ||
      h === 'messenger.com' ||
      h.endsWith('.messenger.com') ||
      h === 'meta.com' ||
      h.endsWith('.meta.com') ||
      h.endsWith('.fbsbx.com')
    );
  }

  function routeExternalUrl(urlObj) {
    if (!urlObj || isInternalFacebookHost(urlObj.hostname)) return false;
    invoke('open_external_url', { url: urlObj.href })?.catch(() => {});
    return true;
  }

  function handleAnchorEvent(event) {
    if (event.defaultPrevented) return;
    if (event.type === 'auxclick' && event.button !== 1) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const anchor = target.closest('a[href]');
    if (!anchor) return;
    const rawHref = anchor.getAttribute('href');
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;

    const resolved = unwrapFacebookUrl(anchor.href || rawHref);
    if (resolved && !isInternalFacebookHost(resolved.hostname)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      routeExternalUrl(resolved);
    }
  }

  document.addEventListener('click', handleAnchorEvent, true);
  document.addEventListener('auxclick', handleAnchorEvent, true);

  const nativeWindowOpen = window.open;
  window.open = function (url, ...rest) {
    if (typeof url === 'string' && url.trim() && url !== 'about:blank') {
      const resolved = unwrapFacebookUrl(url);
      if (resolved && routeExternalUrl(resolved)) {
        return null;
      }
    }
    return nativeWindowOpen.call(this, url, ...rest);
  };

  if (
    cfg.chronologicalFeed &&
    location.hostname.endsWith('facebook.com') &&
    location.pathname === '/' &&
    !location.search.includes('sk=')
  ) {
    location.replace('https://www.facebook.com/?sk=h_chr');
  }

  // ── 2. Hard Video Autoplay & Decoder Blocker ───────────────────────────────
  let lastUserGestureAt = 0;
  let lastClickedContainer = null;

  function recordGesture(e) {
    if (!e.isTrusted) return;
    lastUserGestureAt = Date.now();
    const t = e.target;
    if (t && typeof t.closest === 'function') {
      lastClickedContainer =
        t.closest('[role="article"], [role="dialog"], [data-pagelet*="Tahoe"], [data-pagelet*="Video"]') || t;
      const vid = t.tagName === 'VIDEO' ? t : lastClickedContainer?.querySelector?.('video');
      if (vid) vid.dataset.bfAllowed = '1';
    }
  }

  document.addEventListener('pointerdown', recordGesture, true);
  document.addEventListener('mousedown', recordGesture, true);
  document.addEventListener('keydown', (e) => {
    if (e.isTrusted && (e.key === ' ' || e.key === 'Enter')) {
      lastUserGestureAt = Date.now();
    }
  }, true);

  const nativeMediaPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (this.tagName === 'VIDEO' && cfg.blockAutoplay) {
      const recentGesture = Date.now() - lastUserGestureAt < 1600;
      const sameContainer =
        recentGesture &&
        (!lastClickedContainer ||
          lastClickedContainer.contains?.(this) ||
          this.closest?.('[role="dialog"]') !== null);

      if (this.dataset.bfAllowed !== '1' && !sameContainer) {
        try {
          this.preload = 'none';
          this.autoplay = false;
          this.pause();
        } catch {}
        if (!this.dataset.bfCountedAutoplay) {
          this.dataset.bfCountedAutoplay = '1';
          stats.autoplayBlocked++;
          refreshStatsUi();
        }
        return Promise.resolve();
      }
      this.dataset.bfAllowed = '1';
    }
    return nativeMediaPlay.apply(this, args);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && cfg.potatoMode) {
      document.querySelectorAll('video').forEach((v) => {
        try { v.pause(); } catch {}
      });
    }
  });

  // ── 3. Native iPad App Shell Styles & Root State ───────────────────────────
  function isLoginScreen() {
    return (
      location.pathname.startsWith('/login') ||
      location.pathname.startsWith('/checkpoint') ||
      !!document.getElementById('login_form')
    );
  }

  function isHomeFeedPage() {
    const p = location.pathname;
    return (p === '/' || p === '') && !location.hostname.includes('messenger.com') && !isLoginScreen();
  }

  function isMessengerPage() {
    return (
      location.hostname.includes('messenger.com') ||
      location.pathname.startsWith('/messages')
    );
  }

  function syncRootClasses() {
    const root = document.documentElement;
    if (!root) return;
    const login = isLoginScreen();
    const useShell = !!cfg.ipadShell && !login;

    root.classList.toggle('bf-ipad-shell', useShell);
    root.classList.toggle('bf-rail-expanded', useShell && !!cfg.sidebarExpanded);
    root.classList.toggle('bf-is-home', isHomeFeedPage());
    root.classList.toggle('bf-is-messenger', isMessengerPage());
    root.classList.toggle('bf-block-ads', !!cfg.blockAds);
    root.classList.toggle('bf-hide-suggested', !!cfg.hideSuggested);
    root.classList.toggle('bf-hide-reels', !!cfg.hideReels);
    root.classList.toggle('bf-hide-stories', !!cfg.hideStories);
    root.classList.toggle('bf-hide-right-rail', !!cfg.hideRightSidebar);
    root.classList.toggle('bf-potato-mode', !!cfg.potatoMode);
    root.classList.toggle('bf-translate-in', !!cfg.translateIncoming);
  }

  function injectStyles() {
    if (document.getElementById('bf-master-style')) return;
    const style = document.createElement('style');
    style.id = 'bf-master-style';
    style.textContent = `
      :root {
        --bf-top-h: 36px;
        --bf-rail-w: 0px;
      }
      html.bf-ipad-shell {
        --bf-rail-w: 68px;
        --header-height: 36px !important;
      }
      html.bf-ipad-shell.bf-rail-expanded {
        --bf-rail-w: 204px;
      }

      /* Native slim scrollbars (replaces chunky white browser scrollbars) */
      ::-webkit-scrollbar { width: 6px; height: 6px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(140, 147, 157, 0.35); border-radius: 999px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(140, 147, 157, 0.6); }

      /* Frameless top bar offset */
      body {
        padding-top: var(--bf-top-h) !important;
        box-sizing: border-box !important;
      }
      html:not(.bf-ipad-shell) div[role="banner"] {
        top: var(--bf-top-h) !important;
      }

      /* iPad Shell Layout: hide bulky web navbar & shift viewport beside native left dock */
      html.bf-ipad-shell div[role="banner"] {
        display: none !important;
      }
      html.bf-ipad-shell body {
        margin-left: var(--bf-rail-w) !important;
        width: calc(100vw - var(--bf-rail-w)) !important;
        max-width: calc(100vw - var(--bf-rail-w)) !important;
        overflow-x: hidden !important;
      }
      /* Keep Messenger split-view flush inside iPad shell without bottom clipping */
      html.bf-ipad-shell.bf-is-messenger [role="main"] {
        max-height: calc(100vh - var(--bf-top-h)) !important;
      }
      /* Clean tablet-centered Home Feed without left web bookmarks or floating chat bubble clutter */
      html.bf-ipad-shell.bf-is-home [role="navigation"],
      html.bf-ipad-shell.bf-is-home [aria-label="New message"] {
        display: none !important;
      }

      /* Reversible feed ad & clutter hiding */
      html.bf-block-ads [data-bf-hidden="ad"] { display: none !important; }
      html.bf-hide-suggested [data-bf-hidden="suggested"] { display: none !important; }
      html.bf-hide-reels [data-bf-hidden="reels"] { display: none !important; }

      html.bf-block-ads [aria-label="Sponsored"],
      html.bf-block-ads [aria-label="May Sponsor"],
      html.bf-block-ads a[href*="/ads/about"],
      html.bf-block-ads [data-pagelet="RightRail"] a[href*="ads"] {
        display: none !important;
      }

      html.bf-hide-reels a[href="/reel/"],
      html.bf-hide-reels a[href*="/reels/"],
      html.bf-hide-reels [aria-label="Reels"][role="region"],
      html.bf-hide-reels [aria-label="Reels and short videos"] {
        display: none !important;
      }
      html.bf-hide-stories [aria-label="Stories"][role="region"],
      html.bf-hide-stories [data-pagelet="Stories"] {
        display: none !important;
      }
      html.bf-hide-right-rail.bf-is-home [role="complementary"],
      html.bf-hide-right-rail [data-pagelet="RightRail"] {
        display: none !important;
      }

      /* Potato Mode: disable heavy GPU blurs on panels */
      html.bf-potato-mode [role="dialog"],
      html.bf-potato-mode [data-pagelet] {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }

      /* Incoming Messenger translation badge */
      html:not(.bf-translate-in) .bf-mt-wrap { display: none !important; }
      .bf-mt-wrap {
        margin-top: 6px;
        padding-top: 5px;
        border-top: 1px solid rgba(128, 128, 128, 0.28);
        font-size: 12.5px;
        line-height: 1.45;
        opacity: 0.86;
        word-break: break-word;
      }

      /* ── Native Frameless Top Titlebar ── */
      #bf-titlebar {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        height: var(--bf-top-h);
        z-index: 2147483646;
        background: #141518;
        border-bottom: 1px solid #282a2e;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 0 0 12px;
        color: #e4e6eb;
        font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
        user-select: none;
      }
      .bf-tb-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 180px;
      }
      .bf-app-mark {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-size: 12.5px;
        font-weight: 700;
        color: #f0f2f5;
        letter-spacing: -0.01em;
      }
      .bf-app-icon {
        width: 18px;
        height: 18px;
        border-radius: 5px;
        background: linear-gradient(180deg, #2d88ff, #1460d2);
        color: #fff;
        font-weight: 800;
        font-size: 12px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .bf-nav-mini {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        margin-left: 6px;
      }
      .bf-icon-btn {
        width: 26px;
        height: 24px;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: #9ea3ae;
        font-size: 13px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .bf-icon-btn:hover { background: #26282d; color: #fff; }

      .bf-tb-center {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0 12px;
        height: 100%;
      }
      #bf-search-form {
        width: 100%;
        max-width: 360px;
      }
      #bf-search-input {
        width: 100%;
        height: 24px;
        box-sizing: border-box;
        background: #222429;
        border: 1px solid #30333a;
        border-radius: 6px;
        color: #e4e6eb;
        padding: 0 10px;
        font-size: 12px;
        outline: none;
      }
      #bf-search-input:focus {
        border-color: #2d88ff;
        background: #1b1d21;
      }

      .bf-tb-right {
        display: flex;
        align-items: center;
        height: 100%;
      }
      .bf-shield-pill {
        font-size: 11px;
        font-weight: 600;
        color: #7dd3fc;
        background: rgba(45, 136, 255, 0.14);
        border: 1px solid rgba(45, 136, 255, 0.28);
        padding: 2px 8px;
        border-radius: 999px;
        margin-right: 8px;
        cursor: pointer;
      }
      .bf-shield-pill:hover { background: rgba(45, 136, 255, 0.25); }
      .bf-win-btn {
        width: 44px;
        height: 100%;
        border: none;
        background: transparent;
        color: #b8bcc4;
        font-size: 12px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .bf-win-btn:hover { background: #2a2d32; color: #fff; }
      .bf-win-btn.close:hover { background: #e81123; color: #fff; }

      /* ── Native iPad Left Sidebar Rail ── */
      #bf-sidebar {
        position: fixed;
        top: var(--bf-top-h);
        left: 0;
        bottom: 0;
        width: var(--bf-rail-w);
        z-index: 2147483645;
        background: #16181c;
        border-right: 1px solid #282a2e;
        display: none;
        flex-direction: column;
        justify-content: space-between;
        padding: 10px 8px;
        box-sizing: border-box;
        font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
        user-select: none;
      }
      html.bf-ipad-shell #bf-sidebar { display: flex; }

      .bf-rail-group {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bf-rail-divider {
        height: 1px;
        background: #282a2e;
        margin: 6px 4px;
      }
      .bf-nav-item {
        height: 42px;
        border: none;
        border-radius: 10px;
        background: transparent;
        color: #a6abb4;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 12px;
        padding: 0 12px;
        font-size: 13px;
        font-weight: 600;
        transition: background 0.12s, color 0.12s;
        white-space: nowrap;
        overflow: hidden;
      }
      html.bf-rail-expanded .bf-nav-item {
        justify-content: flex-start;
      }
      .bf-nav-item svg {
        width: 20px;
        height: 20px;
        flex-shrink: 0;
        stroke: currentColor;
        fill: none;
        stroke-width: 1.9;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .bf-nav-label {
        display: none;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      html.bf-rail-expanded .bf-nav-label { display: inline; }

      .bf-nav-item:hover {
        background: #23262c;
        color: #f0f2f5;
      }
      .bf-nav-item.active {
        background: rgba(45, 136, 255, 0.16);
        color: #4ea1ff;
      }
      .bf-nav-item.jp-on {
        background: rgba(16, 185, 129, 0.16);
        color: #34d399;
      }

      /* ── Integrated In-App Settings View (Full Pane, Not a Floating Userscript Popup) ── */
      #bf-settings-view {
        position: fixed;
        top: var(--bf-top-h);
        left: var(--bf-rail-w);
        right: 0;
        bottom: 0;
        z-index: 2147483644;
        background: #121316;
        color: #e4e6eb;
        display: none;
        overflow-y: auto;
        font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      }
      #bf-settings-view.open { display: block; }

      .bf-settings-inner {
        max-width: 780px;
        margin: 0 auto;
        padding: 28px 28px 48px;
        display: flex;
        flex-direction: column;
        gap: 20px;
      }
      .bf-sv-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        border-bottom: 1px solid #282a2e;
        padding-bottom: 16px;
      }
      .bf-sv-heading h1 {
        margin: 0;
        font-size: 21px;
        font-weight: 700;
        color: #f5f6f8;
      }
      .bf-sv-heading p {
        margin: 4px 0 0;
        font-size: 13px;
        color: #969ba5;
      }

      .bf-stats {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 12px;
      }
      .bf-stat-card {
        background: #1b1d22;
        border: 1px solid #2a2d35;
        border-radius: 12px;
        padding: 14px;
      }
      .bf-stat-val { font-size: 22px; font-weight: 700; color: #4ea1ff; }
      .bf-stat-lbl { font-size: 12px; color: #9ea3ae; margin-top: 3px; }

      .bf-section {
        background: #181a1f;
        border: 1px solid #282b33;
        border-radius: 12px;
        padding: 16px 18px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .bf-section-title {
        font-size: 12px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: #7c8494;
        margin-bottom: 2px;
      }

      .bf-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 8px 4px;
        border-bottom: 1px solid #23262d;
        cursor: pointer;
      }
      .bf-row:last-child { border-bottom: none; }
      .bf-row-text { display: flex; flex-direction: column; gap: 2px; }
      .bf-row-title { font-size: 13.5px; font-weight: 600; color: #eceef2; }
      .bf-row-desc { font-size: 12px; color: #9499a4; line-height: 1.4; }

      .bf-switch { position: relative; width: 40px; height: 22px; flex-shrink: 0; cursor: pointer; }
      .bf-switch input { opacity: 0; width: 0; height: 0; }
      .bf-slider {
        position: absolute;
        inset: 0;
        background: #353942;
        border-radius: 999px;
        transition: background 0.15s;
      }
      .bf-slider::before {
        content: '';
        position: absolute;
        width: 16px;
        height: 16px;
        left: 3px;
        top: 3px;
        background: #fff;
        border-radius: 50%;
        transition: transform 0.15s;
      }
      .bf-switch input:checked + .bf-slider { background: #2d88ff; }
      .bf-switch input:checked + .bf-slider::before { transform: translateX(18px); }

      .bf-actions-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
      .bf-btn {
        padding: 9px 14px;
        border-radius: 8px;
        border: 1px solid #323640;
        background: #21242b;
        color: #e4e6eb;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        text-align: center;
      }
      .bf-btn:hover { border-color: #4ea1ff; color: #4ea1ff; }
      .bf-btn.primary { background: #2d88ff; border-color: #2d88ff; color: #fff; }
      .bf-btn.primary:hover { background: #1c74e8; color: #fff; }
      .bf-btn.danger:hover { border-color: #ef4444; color: #f87171; }

      .bf-field {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-top: 4px;
      }
      .bf-field label {
        font-size: 11.5px;
        font-weight: 600;
        color: #9ea3ae;
      }
      .bf-field select,
      .bf-field input {
        width: 100%;
        box-sizing: border-box;
        background: #121316;
        border: 1px solid #323640;
        border-radius: 8px;
        color: #e4e6eb;
        padding: 8px 11px;
        font-size: 13px;
        outline: none;
      }
      .bf-field select:focus,
      .bf-field input:focus { border-color: #2d88ff; }
      .bf-status { display: none; padding: 9px 12px; border-radius: 8px; font-size: 12.5px; }
      .bf-status.ok { display: block; background: rgba(16,185,129,0.14); color: #34d399; }
      .bf-status.err { display: block; background: rgba(239,68,68,0.14); color: #f87171; }
      .bf-status.inf { display: block; background: rgba(45,136,255,0.14); color: #60a5fa; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── 4. Multi-Layer React-Fiber Ad & Clutter Blocker (Zero Layout Reflow!) ──
  function getReactFiber(node) {
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
        return node[k];
      }
    }
    return null;
  }

  function checkStoryObject(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (
      obj.sponsored_data != null ||
      obj.is_sponsored === true ||
      obj.ad_id != null ||
      obj.adid != null ||
      obj.category === 'SPONSORED'
    ) {
      return 'ad';
    }
    const tn = typeof obj.__typename === 'string' ? obj.__typename : '';
    if (tn) {
      if (/Sponsored|AdStory|AdsFeedUnit/i.test(tn)) return 'ad';
      if (/ShortFormVideo|Reels/i.test(tn)) return 'reels';
      if (/PeopleYouMayKnow|PYMK|GroupsYouShouldJoin|QuickPromotion|Netego/i.test(tn)) {
        return 'suggested';
      }
    }
    if (
      obj.category === 'ENGAGEMENT' ||
      obj.category === 'NETEGO' ||
      obj.category === 'QP' ||
      obj.category === 'ORGANIC_UNCONNECTED'
    ) {
      return 'suggested';
    }
    return null;
  }

  function classifyViaReactFiber(unit) {
    let startFiber = getReactFiber(unit);
    if (!startFiber && unit.firstElementChild) {
      startFiber = getReactFiber(unit.firstElementChild);
    }
    if (!startFiber) return null;

    // Check immediate ancestors first
    let up = startFiber;
    for (let i = 0; i < 4 && up; i++, up = up.return) {
      const p = up.memoizedProps;
      if (p && typeof p === 'object') {
        const hit =
          checkStoryObject(p) ||
          checkStoryObject(p.story) ||
          checkStoryObject(p.node) ||
          checkStoryObject(p.feedEdge) ||
          checkStoryObject(p.unit);
        if (hit) return hit;
      }
    }

    // Bounded iterative traversal of child fibers (pure JS pointers, < 0.08ms)
    const stack = [startFiber.child];
    let visited = 0;
    while (stack.length > 0 && visited < 160) {
      const f = stack.pop();
      if (!f) continue;
      visited++;
      const p = f.memoizedProps;
      if (p && typeof p === 'object') {
        const hit =
          checkStoryObject(p) ||
          checkStoryObject(p.story) ||
          checkStoryObject(p.node) ||
          checkStoryObject(p.feedEdge) ||
          checkStoryObject(p.unit) ||
          checkStoryObject(p.story?.sponsored_data ? { sponsored_data: true } : null);
        if (hit) return hit;
        if (typeof p.href === 'string' && (p.href.includes('/ads/about') || p.href.includes('ad_id='))) {
          return 'ad';
        }
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return null;
  }

  function classifyViaDomFallback(unit, onHome) {
    if (
      unit.querySelector(
        '[aria-label="Sponsored"], [aria-label="May Sponsor"], a[href*="/ads/about"], a[href*="ad_id="], a[href*="/ads/preferences"]'
      )
    ) {
      return 'ad';
    }
    // Check aria-labelledby targets inside unit header
    const labelled = unit.querySelectorAll('[aria-labelledby]');
    for (let i = 0; i < labelled.length && i < 12; i++) {
      const ids = (labelled[i].getAttribute('aria-labelledby') || '').split(/\s+/);
      for (const id of ids) {
        if (!id) continue;
        const refText = (document.getElementById(id)?.textContent || '').trim();
        if (refText === 'Sponsored' || refText === 'May Sponsor') return 'ad';
      }
    }

    const raw = (unit.textContent || '').slice(0, 380);
    if (!raw || raw.length < 20) return null;
    if (/\bPaid partnership\b/i.test(raw)) return 'ad';

    if (onHome) {
      if (
        raw.includes('Suggested for you') ||
        raw.includes('Mungkahi para sa iyo') ||
        raw.includes('People You May Know') ||
        raw.includes('Mga Taong Baka Kilala Mo') ||
        raw.includes('Groups You Might Like')
      ) {
        return 'suggested';
      }
      if (raw.includes('Reels and short videos')) {
        return 'reels';
      }
    }
    return null;
  }

  function processFeedUnit(unit) {
    if (!unit || unit.nodeType !== 1 || unit.dataset.bfClassified === '1') return;

    if (cfg.blockAutoplay) {
      unit.querySelectorAll('video:not([data-bf-vid-init])').forEach((v) => {
        v.dataset.bfVidInit = '1';
        if (v.dataset.bfAllowed !== '1') {
          v.preload = 'none';
          v.autoplay = false;
        }
      });
    }

    const onHome = isHomeFeedPage();
    let verdict = classifyViaReactFiber(unit);
    if (!verdict) {
      verdict = classifyViaDomFallback(unit, onHome);
    }

    if (verdict === 'ad') {
      unit.setAttribute('data-bf-hidden', 'ad');
      unit.dataset.bfClassified = '1';
      stats.adsHidden++;
      refreshStatsUi();
      return;
    }
    if (verdict === 'suggested' && onHome) {
      unit.setAttribute('data-bf-hidden', 'suggested');
      unit.dataset.bfClassified = '1';
      stats.clutterHidden++;
      refreshStatsUi();
      return;
    }
    if (verdict === 'reels' && onHome) {
      unit.setAttribute('data-bf-hidden', 'reels');
      unit.dataset.bfClassified = '1';
      stats.clutterHidden++;
      refreshStatsUi();
      return;
    }

    const textLen = (unit.textContent || '').length;
    if (textLen > 45) {
      unit.dataset.bfClassified = '1';
      if (cfg.autoExpandText) {
        const buttons = unit.querySelectorAll('div[role="button"]');
        for (const btn of buttons) {
          if (btn.closest('ul, [aria-label*="Comment"]')) continue;
          const t = (btn.textContent || '').trim();
          if (t === 'See more' || t === 'See More') {
            btn.click();
            break;
          }
        }
      }
    } else if (!unit.dataset.bfHydrateWatch) {
      // Suspense placeholder: watch this single card until content arrives, then auto-disconnect
      unit.dataset.bfHydrateWatch = '1';
      let tries = 0;
      const cardObs = new MutationObserver(() => {
        tries++;
        processFeedUnit(unit);
        if (unit.dataset.bfClassified === '1' || tries >= 4) {
          cardObs.disconnect();
        }
      });
      cardObs.observe(unit, { childList: true, subtree: true });
      setTimeout(() => cardObs.disconnect(), 6000);
    }
  }

  let observedFeedEl = null;
  let feedObserver = null;

  function attachShallowFeedObserver() {
    const feed = document.querySelector('[role="feed"]');
    if (!feed || feed === observedFeedEl) return;

    if (feedObserver) feedObserver.disconnect();
    observedFeedEl = feed;

    Array.from(feed.children).forEach(processFeedUnit);

    // Shallow childList-only observer: fires ONCE per newly added post, ZERO scroll lag!
    feedObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const added of m.addedNodes) {
          if (added.nodeType === 1) processFeedUnit(added);
        }
      }
    });
    feedObserver.observe(feed, { childList: true, subtree: false });
  }

  function rescanAllFeedUnits() {
    const feed = document.querySelector('[role="feed"]');
    if (!feed) return;
    Array.from(feed.children).forEach((child) => {
      if (!child.hasAttribute('data-bf-hidden')) {
        delete child.dataset.bfClassified;
        processFeedUnit(child);
      }
    });
  }

  // ── 5. Integrated Messenger Translate ───────────────────────────────────────
  const MT_ATTR = 'data-bf-mt';
  const translationCache = new Map();
  let isSendingTranslation = false;
  let skipNextTranslation = false;
  let previewEl = null;
  let previewDebounce = null;
  let lastPreviewInput = '';
  let lastPreviewJa = '';

  function cacheSet(key, val) {
    if (translationCache.size > 250) {
      const oldest = translationCache.keys().next().value;
      translationCache.delete(oldest);
    }
    translationCache.set(key, val);
  }

  async function callTranslator(direction, text) {
    const cacheKey = `${cfg.translateProvider}:${direction}:${text}`;
    if (translationCache.has(cacheKey)) return translationCache.get(cacheKey);
    try {
      const result = await invoke('translate_text', { direction, text });
      if (typeof result === 'string' && result.trim()) {
        cacheSet(cacheKey, result.trim());
        return result.trim();
      }
      cacheSet(cacheKey, null);
      return null;
    } catch {
      return null;
    }
  }

  function isChatComposerTextbox(el) {
    if (!el || el.getAttribute('role') !== 'textbox' || !el.isContentEditable) return false;
    const label = (el.getAttribute('aria-label') || '').toLowerCase();
    if (
      label.includes('search') ||
      label.includes('comment') ||
      label.includes('on your mind') ||
      label.includes('write a post')
    ) {
      return false;
    }
    if (isMessengerPage()) return true;
    if (label === 'message' || label.startsWith('message ')) return true;
    return !!el.closest('[data-pagelet*="ChatTab"], [data-testid="mwchat-tab"]');
  }

  function isLikelyOwnSentBubble(el) {
    const row = el.closest('[role="row"]') || el.parentElement;
    const rowText = (row?.textContent || '').slice(0, 40);
    if (rowText.startsWith('You sent')) return true;
    const container =
      el.closest('[role="grid"], [data-scope="messages_table"], [data-pagelet*="ChatTab"]') ||
      document.documentElement;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (cRect.width > 120 && eRect.width > 0) {
      const centerRatio = (eRect.left + eRect.width / 2 - cRect.left) / cRect.width;
      if (centerRatio > 0.62) return true;
    }
    return false;
  }

  function containsOnlyEmoji(text) {
    return /^[\p{Emoji}\p{Emoji_Presentation}\s.,!?~]+$/u.test(text) && text.length < 14;
  }

  async function processChatBubble(el) {
    if (!cfg.translateIncoming || el.hasAttribute(MT_ATTR)) return;
    if (el.closest('[role="textbox"], [role="navigation"], [role="banner"]')) {
      el.setAttribute(MT_ATTR, 'ignore');
      return;
    }
    const text = (el.textContent || '').trim();
    if (!text || text.length < 2 || containsOnlyEmoji(text)) {
      el.setAttribute(MT_ATTR, 'skip');
      return;
    }
    if (isLikelyOwnSentBubble(el)) {
      el.setAttribute(MT_ATTR, 'self');
      return;
    }

    el.setAttribute(MT_ATTR, 'pending');
    const translated = await callTranslator('incoming', text);
    if (!translated || translated === text) {
      el.setAttribute(MT_ATTR, 'skip');
      return;
    }

    el.setAttribute(MT_ATTR, 'done');
    const badge = document.createElement('div');
    badge.className = 'bf-mt-wrap';
    badge.textContent = translated;
    el.appendChild(badge);
  }

  function scanOpenChatSurfaces() {
    if (!cfg.translateIncoming) return;
    if (isMessengerPage()) {
      const main = document.querySelector('[role="main"]');
      if (main) {
        main.querySelectorAll('[role="row"] div[dir="auto"]:not([' + MT_ATTR + '])').forEach(processChatBubble);
      }
      return;
    }
    const chatTabs = document.querySelectorAll('[data-pagelet*="ChatTab"], [data-scope="messages_table"]');
    chatTabs.forEach((tab) => {
      tab.querySelectorAll('div[dir="auto"]:not([' + MT_ATTR + '])').forEach(processChatBubble);
    });
  }

  function ensurePreview(anchorInput) {
    if (!previewEl) {
      previewEl = document.createElement('div');
      previewEl.id = 'bf-mt-preview';
      previewEl.style.cssText = [
        'position:fixed',
        'z-index:2147483646',
        'max-width:520px',
        'min-width:240px',
        'background:#141722f5',
        'border:1px solid #34d39988',
        'border-radius:12px',
        'padding:10px 13px',
        'display:flex',
        'align-items:flex-start',
        'gap:10px',
        'font-family:system-ui,sans-serif',
        'box-shadow:0 8px 26px rgba(0,0,0,0.55)',
      ].join(';');
      setSafeHtml(
        previewEl,
        `
        <span style="font-size:15px;line-height:1.1;color:#34d399;font-weight:700">JP</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:10px;color:#6ee7b7;margin-bottom:3px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase">Sending as Japanese</div>
          <div id="bf-mt-preview-text" style="font-size:13.5px;color:#e8eaf0;line-height:1.45;word-break:break-word"></div>
        </div>
        <button id="bf-mt-skip" style="background:none;border:1px solid #ffffff30;color:#cbd5e1;font-size:11px;padding:3px 9px;border-radius:6px;cursor:pointer">Skip once</button>
      `
      );
      document.documentElement.appendChild(previewEl);
      previewEl.querySelector('#bf-mt-skip').addEventListener('click', () => {
        skipNextTranslation = true;
        hidePreview();
      });
    }
    previewEl.style.display = 'flex';
    if (anchorInput) {
      const r = anchorInput.getBoundingClientRect();
      const width = Math.min(520, Math.max(260, r.width + 40));
      const left = Math.max(80, Math.min(window.innerWidth - width - 12, r.left));
      const top = Math.max(44, r.top - 86);
      previewEl.style.width = `${width}px`;
      previewEl.style.left = `${left}px`;
      previewEl.style.top = `${top}px`;
    }
  }

  function hidePreview() {
    if (previewEl && previewEl.style.display !== 'none') {
      previewEl.style.display = 'none';
    }
    lastPreviewInput = '';
    lastPreviewJa = '';
  }

  document.addEventListener(
    'input',
    (e) => {
      if (!cfg.translateOutgoing) return;
      const input = e.target;
      if (!isChatComposerTextbox(input)) return;

      const text = (input.textContent || '').trim();
      if (!text || text.length < 2 || /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(text)) {
        hidePreview();
        return;
      }

      clearTimeout(previewDebounce);
      previewDebounce = setTimeout(async () => {
        if (!cfg.translateOutgoing) return;
        const latest = (input.textContent || '').trim();
        if (!latest || latest !== text) return;
        lastPreviewInput = latest;
        ensurePreview(input);
        const textNode = document.getElementById('bf-mt-preview-text');
        if (textNode && textNode.textContent !== 'Translating...') {
          textNode.textContent = 'Translating...';
        }

        const ja = await callTranslator('outgoing', latest);
        if (!ja || ja === latest) {
          hidePreview();
          return;
        }
        lastPreviewJa = ja;
        if (textNode && textNode.textContent !== ja) textNode.textContent = ja;
        ensurePreview(input);
      }, 550);
    },
    true
  );

  function setReactEditableText(el, text) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('insertText', false, text);
  }

  function clickChatSendButton(input) {
    const scope =
      input.closest('[data-pagelet*="ChatTab"], [role="dialog"], [role="main"]') || document;
    const selectors = [
      '[aria-label="Press enter to send"][role="button"]',
      '[aria-label="Press Enter to send"][role="button"]',
      '[aria-label="Send"][role="button"]',
      '[data-testid="mw-composer-send-button"]',
    ];
    for (const s of selectors) {
      const btn = scope.querySelector(s);
      if (btn && btn !== input) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  document.addEventListener(
    'keydown',
    async (e) => {
      if (e.key === 'Escape') {
        hidePreview();
        if (settingsViewOpen) setSettingsViewOpen(false);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        ensureShellUi();
        setSettingsViewOpen(!settingsViewOpen);
        return;
      }
      if (e.key === 'F11' && !e.repeat) {
        e.preventDefault();
        invoke('toggle_main_fullscreen')?.catch(() => {});
        return;
      }

      if (!cfg.translateOutgoing) return;
      if (e.key !== 'Enter' || e.shiftKey || isSendingTranslation) return;

      const input = e.target;
      if (!isChatComposerTextbox(input)) return;

      const text = (input.textContent || '').trim();
      if (!text || /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(text)) {
        hidePreview();
        return;
      }

      if (skipNextTranslation) {
        skipNextTranslation = false;
        hidePreview();
        return;
      }

      e.preventDefault();
      e.stopImmediatePropagation();
      const cachedJa = text === lastPreviewInput && lastPreviewJa ? lastPreviewJa : null;
      hidePreview();

      const ja = cachedJa || (await callTranslator('outgoing', text));
      if (ja && ja !== text) {
        setReactEditableText(input, ja);
        await new Promise((r) => setTimeout(r, 240));
      }

      isSendingTranslation = true;
      try {
        if (!clickChatSendButton(input)) {
          input.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              bubbles: true,
              cancelable: true,
            })
          );
        }
      } finally {
        await new Promise((r) => setTimeout(r, 240));
        isSendingTranslation = false;
      }
    },
    true
  );

  // ── 6. Native iPad Sidebar + Frameless Titlebar + Integrated Settings View ─
  const ICONS = {
    home: '<svg viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1z"/></svg>',
    recent: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
    messenger: '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.5 8.5 0 0 1-12.8 7.3L3 20.5l1.7-5A8.5 8.5 0 1 1 21 11.5z"/><path d="m8.5 13 2.5-2.5 2 2 2.5-2.5"/></svg>',
    alerts: '<svg viewBox="0 0 24 24"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
    watch: '<svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="3"/><polygon points="10 9 15 12 10 15 10 9" fill="currentColor" stroke="none"/></svg>',
    market: '<svg viewBox="0 0 24 24"><path d="M3 9h18l-1.5 11a1 1 0 0 1-1 .9H5.5a1 1 0 0 1-1-.9L3 9z"/><path d="M8 9V6a4 4 0 0 1 8 0v3"/></svg>',
    groups: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><circle cx="16.5" cy="9.5" r="2.5"/><path d="M3 19.5c0-3 2.7-5 6-5s6 2 6 5"/><path d="M15 14.8c2.4.3 4.5 1.8 4.5 4.2"/></svg>',
    profile: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg>',
    jp: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3.5 12h17"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>',
    settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    expand: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>',
  };

  function getActiveTabKey() {
    if (settingsViewOpen) return 'settings';
    if (isMessengerPage()) return 'messenger';
    const p = location.pathname;
    if (p.startsWith('/notifications')) return 'alerts';
    if (p.startsWith('/watch') || p.startsWith('/videos')) return 'watch';
    if (p.startsWith('/marketplace')) return 'market';
    if (p.startsWith('/groups')) return 'groups';
    if (p === '/me' || p === '/me/' || p.startsWith('/profile')) return 'profile';
    if (p === '/' && location.search.includes('sk=h_chr')) return 'recent';
    if (p === '/' || p === '') return 'home';
    return '';
  }

  function persistSettings() {
    syncRootClasses();
    syncShellState();
    if (!cfg.translateOutgoing) hidePreview();
    invoke('save_settings', { settings: cfg })?.catch(() => {});
  }

  function setSettingsViewOpen(open) {
    settingsViewOpen = open;
    const view = document.getElementById('bf-settings-view');
    if (view) {
      if (open) {
        populateSettingsInputs();
        refreshStatsUi();
      }
      view.classList.toggle('open', open);
    }
    syncShellState();
  }

  function syncShellState() {
    const active = getActiveTabKey();
    document.querySelectorAll('#bf-sidebar .bf-nav-item[data-nav]').forEach((btn) => {
      const k = btn.getAttribute('data-nav');
      btn.classList.toggle('active', k === active);
    });
    const jpBtn = document.getElementById('bf-rail-jp');
    if (jpBtn) {
      jpBtn.classList.toggle('jp-on', !!cfg.translateOutgoing);
      const lbl = jpBtn.querySelector('.bf-nav-label');
      if (lbl) {
        const next = cfg.translateOutgoing ? 'JP Send: ON' : 'JP Send: OFF';
        if (lbl.textContent !== next) lbl.textContent = next;
      }
    }
    refreshStatsUi();
  }

  function refreshStatsUi() {
    const totalBlocked = stats.adsHidden + stats.clutterHidden;
    const shield = document.getElementById('bf-shield-count');
    if (shield) {
      const txt = `🛡️ ${totalBlocked} Blocked`;
      if (shield.textContent !== txt) shield.textContent = txt;
    }
    const elAds = document.getElementById('bf-stat-ads');
    const elVid = document.getElementById('bf-stat-vid');
    const elDom = document.getElementById('bf-stat-dom');
    if (elAds) elAds.textContent = String(totalBlocked);
    if (elVid) elVid.textContent = String(stats.autoplayBlocked);
    if (elDom) elDom.textContent = String(stats.videosPaused);
  }

  function populateSettingsInputs() {
    const view = document.getElementById('bf-settings-view');
    if (!view) return;
    view.querySelectorAll('input[type="checkbox"][data-cfg]').forEach((box) => {
      const key = box.getAttribute('data-cfg');
      box.checked = !!cfg[key];
    });
    view
      .querySelectorAll('input[type="text"][data-cfg], input[type="password"][data-cfg], select[data-cfg]')
      .forEach((inp) => {
        const key = inp.getAttribute('data-cfg');
        if (cfg[key] !== undefined) inp.value = cfg[key];
      });
    updateProviderVisibility();
  }

  function updateProviderVisibility() {
    const provider = document.getElementById('bf-provider-select')?.value || cfg.translateProvider;
    document.querySelectorAll('#bf-settings-view [data-provider-show]').forEach((el) => {
      el.style.display = el.getAttribute('data-provider-show') === provider ? 'flex' : 'none';
    });
  }

  function navigateApp(targetUrl) {
    setSettingsViewOpen(false);
    if (location.href === targetUrl) return;
    // Try clicking an existing Facebook SPA link first for instant zero-reload navigation
    try {
      const targetPath = new URL(targetUrl).pathname + new URL(targetUrl).search;
      if (targetPath === '/' || targetPath === '/messages/t/' || targetPath === '/notifications/' || targetPath === '/marketplace/') {
        const spaLink = document.querySelector(`a[href="${targetPath}"], a[href="${targetUrl}"]`);
        if (spaLink) {
          spaLink.click();
          setTimeout(syncShellState, 180);
          return;
        }
      }
    } catch {}
    location.href = targetUrl;
  }

  function ensureShellUi() {
    if (!document.documentElement || document.getElementById('bf-titlebar')) return;

    // 1. Native Frameless Top Titlebar
    const titlebar = document.createElement('div');
    titlebar.id = 'bf-titlebar';
    setSafeHtml(
      titlebar,
      `
      <div class="bf-tb-left" data-bf-drag="1">
        <span class="bf-app-mark" data-bf-drag="1">
          <span class="bf-app-icon">f</span>
          <span>BetterFacebook</span>
        </span>
        <div class="bf-nav-mini">
          <button class="bf-icon-btn" id="bf-btn-back" title="Back">‹</button>
          <button class="bf-icon-btn" id="bf-btn-fwd" title="Forward">›</button>
          <button class="bf-icon-btn" id="bf-btn-reload" title="Reload">↻</button>
        </div>
      </div>

      <div class="bf-tb-center" data-bf-drag="1">
        <form id="bf-search-form">
          <input id="bf-search-input" type="text" placeholder="Search Facebook..." autocomplete="off" />
        </form>
      </div>

      <div class="bf-tb-right">
        <button class="bf-shield-pill" id="bf-shield-count" title="Open BetterFacebook Settings (Ctrl + ,)">🛡️ 0 Blocked</button>
        <button class="bf-win-btn" id="bf-win-min" title="Minimize">&#x2014;</button>
        <button class="bf-win-btn" id="bf-win-max" title="Maximize / Restore">&#x25A1;</button>
        <button class="bf-win-btn close" id="bf-win-close" title="Close">&#x2715;</button>
      </div>
    `
    );

    // 2. Native iPad Left Sidebar Rail
    const sidebar = document.createElement('aside');
    sidebar.id = 'bf-sidebar';
    setSafeHtml(
      sidebar,
      `
      <div class="bf-rail-group">
        ${railBtn('home', ICONS.home, 'Home Feed', 'Home Feed')}
        ${railBtn('recent', ICONS.recent, 'Most Recent', 'Chronological Feed')}
        ${railBtn('messenger', ICONS.messenger, 'Messenger', 'Messenger Chats')}
        ${railBtn('alerts', ICONS.alerts, 'Notifications', 'Notifications')}
        ${railBtn('watch', ICONS.watch, 'Watch', 'Videos')}
        ${railBtn('market', ICONS.market, 'Marketplace', 'Marketplace')}
        ${railBtn('groups', ICONS.groups, 'Groups', 'Groups')}
        ${railBtn('profile', ICONS.profile, 'Profile', 'My Profile')}
      </div>

      <div class="bf-rail-group">
        <div class="bf-rail-divider"></div>
        <button class="bf-nav-item" id="bf-rail-jp" title="Toggle Live Japanese Outgoing Translation">
          ${ICONS.jp}
          <span class="bf-nav-label">JP Send: OFF</span>
        </button>
        ${railBtn('settings', ICONS.settings, 'Settings', 'BetterFacebook Settings (Ctrl + ,)')}
        <button class="bf-nav-item" id="bf-rail-expand" title="Expand / Collapse Sidebar">
          ${ICONS.expand}
          <span class="bf-nav-label">Collapse Sidebar</span>
        </button>
      </div>
    `
    );

    // 3. Integrated In-App Settings View
    const settingsView = document.createElement('section');
    settingsView.id = 'bf-settings-view';
    setSafeHtml(
      settingsView,
      `
      <div class="bf-settings-inner">
        <div class="bf-sv-top">
          <div class="bf-sv-heading">
            <h1>BetterFacebook Settings</h1>
            <p>Native iPad shell, React-Fiber ad shield, potato performance armor, and Messenger Translate</p>
          </div>
          <button class="bf-btn primary" id="bf-sv-done">Done</button>
        </div>

        <div class="bf-stats">
          <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-ads">0</div><div class="bf-stat-lbl">Ads &amp; Clutter Blocked</div></div>
          <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-vid">0</div><div class="bf-stat-lbl">Autoplay Videos Stopped</div></div>
          <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-dom">0</div><div class="bf-stat-lbl">Offscreen Videos Paused</div></div>
        </div>

        <div class="bf-section">
          <div class="bf-section-title">iPad App Interface</div>
          ${toggleRow('ipadShell', 'Native iPad Sidebar Layout', 'Replaces Facebook web chrome with the native left sidebar dock (with Messenger & Settings built in).')}
          ${toggleRow('sidebarExpanded', 'Expanded Sidebar Labels', 'Shows text labels beside icons in the left navigation rail.')}
          ${toggleRow('hideRightSidebar', 'Hide Contacts & Promo Right Column', 'Keeps the Home Feed centered like an iPad app with zero right-rail distractions.')}
        </div>

        <div class="bf-section">
          <div class="bf-section-title">Ad Shield &amp; Feed Quality of Life</div>
          ${toggleRow('blockAds', 'Block All Sponsored Posts & Ads', 'Reads Facebook React-Fiber sponsored_data directly so obfuscated ads never appear.')}
          ${toggleRow('hideSuggested', 'Hide "Suggested for You" & PYMK', 'Shows posts from friends, groups, and pages you actually follow.')}
          ${toggleRow('hideReels', 'Hide Reels & Short Video Trays', 'Removes Reels carousels from your News Feed.')}
          ${toggleRow('hideStories', 'Hide Stories Bar', 'Hides the Stories tray at the top of the Home Feed.')}
          ${toggleRow('stripTracking', 'Clean Outgoing Browser Links', 'Unwraps l.facebook.com shims, strips fbclid/utm trackers, and opens in your default browser.')}
          ${toggleRow('autoExpandText', 'Auto-Expand "See more" on Posts', 'Expands truncated post captions automatically.')}
          ${toggleRow('chronologicalFeed', 'Launch into Most Recent Feed', 'Starts BetterFacebook directly on your chronological feed (?sk=h_chr).')}
        </div>

        <div class="bf-section">
          <div class="bf-section-title">Potato PC Performance &amp; System Tray</div>
          ${toggleRow('blockAutoplay', 'Block Video Autoplay & Preloading', 'Prevents background video decoders from eating CPU and RAM until clicked.')}
          ${toggleRow('potatoMode', 'Potato GPU & Offscreen Video Saver', 'Disables expensive backdrop blurs and pauses videos once scrolled off-screen.')}
          ${toggleRow('closeToTray', 'Close Window to System Tray', 'Clicking X hides BetterFacebook into the Windows system tray.')}
          ${toggleRow('suspendOnMinimize', 'Suspend WebView2 RAM in Tray / Minimized', 'Calls native WebView2 TrySuspend + child working-set trim to drop idle RAM.')}

          <div class="bf-actions-grid">
            <button class="bf-btn primary" id="bf-trim-ram">Trim RAM Now</button>
            <button class="bf-btn" id="bf-fullscreen">Toggle Fullscreen (F11)</button>
            <button class="bf-btn danger" id="bf-quit-app">Quit BetterFacebook</button>
          </div>
        </div>

        <div class="bf-section">
          <div class="bf-section-title">Messenger Translate</div>
          ${toggleRow('translateIncoming', 'Translate Incoming Foreign Messages', 'Appends an English translation badge beneath non-English chat bubbles.')}
          ${toggleRow('translateOutgoing', 'Live Japanese Outgoing Mode', 'Previews casual Japanese as you type in Messenger and translates on Enter.')}

          <div class="bf-field">
            <label>Translation Provider</label>
            <select id="bf-provider-select" data-cfg="translateProvider">
              <option value="mymemory">MyMemory (Free, No Key Required)</option>
              <option value="deepl">DeepL API</option>
              <option value="google">Google Cloud Translate</option>
              <option value="libretranslate">LibreTranslate</option>
              <option value="openai">OpenAI GPT</option>
              <option value="gemini">Google Gemini</option>
              <option value="claude">Anthropic Claude</option>
            </select>
          </div>

          <div class="bf-field" data-provider-show="mymemory">
            <label>Email (Optional, increases free daily limit 10x)</label>
            <input type="text" data-cfg="myMemoryEmail" placeholder="you@example.com" autocomplete="off" />
          </div>

          <div class="bf-field" data-provider-show="deepl">
            <label>DeepL API Key</label>
            <input type="password" data-cfg="keyDeepl" placeholder="xxxxxxxx:fx" autocomplete="off" />
          </div>

          <div class="bf-field" data-provider-show="google">
            <label>Google Cloud Translation API Key</label>
            <input type="password" data-cfg="keyGoogle" placeholder="AIzaSy..." autocomplete="off" />
          </div>

          <div class="bf-field" data-provider-show="libretranslate">
            <label>LibreTranslate URL &amp; Optional Key</label>
            <input type="text" data-cfg="libreUrl" placeholder="https://libretranslate.com" autocomplete="off" />
            <input type="password" data-cfg="keyLibre" placeholder="Optional API key" autocomplete="off" />
          </div>

          <div class="bf-field" data-provider-show="openai">
            <label>OpenAI API Key &amp; Model</label>
            <input type="password" data-cfg="keyOpenai" placeholder="sk-..." autocomplete="off" />
            <input type="text" data-cfg="modelOpenai" placeholder="gpt-4o-mini" autocomplete="off" />
          </div>

          <div class="bf-field" data-provider-show="gemini">
            <label>Gemini API Key &amp; Model</label>
            <input type="password" data-cfg="keyGemini" placeholder="AIzaSy..." autocomplete="off" />
            <input type="text" data-cfg="modelGemini" placeholder="gemini-2.5-flash" autocomplete="off" />
          </div>

          <div class="bf-field" data-provider-show="claude">
            <label>Anthropic API Key &amp; Model</label>
            <input type="password" data-cfg="keyClaude" placeholder="sk-ant-..." autocomplete="off" />
            <input type="text" data-cfg="modelClaude" placeholder="claude-haiku-4-5" autocomplete="off" />
          </div>

          <div class="bf-status" id="bf-tr-status"></div>

          <div class="bf-actions-grid" style="grid-template-columns: 1fr 1fr">
            <button class="bf-btn" id="bf-test-tr">Test Translation</button>
            <button class="bf-btn primary" id="bf-save-tr">Save Provider Keys</button>
          </div>
        </div>
      </div>
    `
    );

    document.documentElement.append(titlebar, sidebar, settingsView);

    // Frameless window drag + double-click maximize
    titlebar.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const t = e.target;
      if (t.closest('button, input, form')) return;
      if (e.detail === 2) {
        invoke('window_toggle_maximize')?.catch(() => {});
      } else {
        invoke('window_start_dragging')?.catch(() => {});
      }
    });

    titlebar.querySelector('#bf-btn-back').addEventListener('click', () => history.back());
    titlebar.querySelector('#bf-btn-fwd').addEventListener('click', () => history.forward());
    titlebar.querySelector('#bf-btn-reload').addEventListener('click', () => location.reload());
    titlebar.querySelector('#bf-shield-count').addEventListener('click', () => {
      setSettingsViewOpen(!settingsViewOpen);
    });
    titlebar.querySelector('#bf-win-min').addEventListener('click', () => {
      invoke('window_minimize')?.catch(() => {});
    });
    titlebar.querySelector('#bf-win-max').addEventListener('click', () => {
      invoke('window_toggle_maximize')?.catch(() => {});
    });
    titlebar.querySelector('#bf-win-close').addEventListener('click', () => {
      invoke('window_close')?.catch(() => {});
    });

    titlebar.querySelector('#bf-search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const q = titlebar.querySelector('#bf-search-input').value.trim();
      if (!q) return;
      navigateApp(`https://www.facebook.com/search/top/?q=${encodeURIComponent(q)}`);
    });

    // Sidebar tab routing
    const ROUTES = {
      home: 'https://www.facebook.com/',
      recent: 'https://www.facebook.com/?sk=h_chr',
      messenger: 'https://www.facebook.com/messages/t/',
      alerts: 'https://www.facebook.com/notifications/',
      watch: 'https://www.facebook.com/watch/',
      market: 'https://www.facebook.com/marketplace/',
      groups: 'https://www.facebook.com/groups/feed/',
      profile: 'https://www.facebook.com/me/',
    };

    sidebar.querySelectorAll('.bf-nav-item[data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-nav');
        if (key === 'settings') {
          setSettingsViewOpen(!settingsViewOpen);
          return;
        }
        if (ROUTES[key]) navigateApp(ROUTES[key]);
      });
    });

    sidebar.querySelector('#bf-rail-jp').addEventListener('click', () => {
      cfg.translateOutgoing = !cfg.translateOutgoing;
      persistSettings();
    });

    sidebar.querySelector('#bf-rail-expand').addEventListener('click', () => {
      cfg.sidebarExpanded = !cfg.sidebarExpanded;
      persistSettings();
    });

    // Settings view events
    settingsView.querySelector('#bf-sv-done').addEventListener('click', () => {
      setSettingsViewOpen(false);
    });

    settingsView.querySelectorAll('input[type="checkbox"][data-cfg]').forEach((box) => {
      box.addEventListener('change', () => {
        const key = box.getAttribute('data-cfg');
        cfg[key] = box.checked;
        persistSettings();
      });
    });

    settingsView.querySelector('#bf-provider-select').addEventListener('change', (e) => {
      cfg.translateProvider = e.target.value;
      updateProviderVisibility();
      persistSettings();
    });

    const collectTextInputs = () => {
      settingsView
        .querySelectorAll('input[type="text"][data-cfg], input[type="password"][data-cfg], select[data-cfg]')
        .forEach((inp) => {
          const key = inp.getAttribute('data-cfg');
          cfg[key] = inp.value.trim();
        });
    };

    const showTrStatus = (kind, msg) => {
      const st = document.getElementById('bf-tr-status');
      if (!st) return;
      st.className = `bf-status ${kind}`;
      st.textContent = msg;
    };

    settingsView.querySelector('#bf-save-tr').addEventListener('click', () => {
      collectTextInputs();
      translationCache.clear();
      persistSettings();
      showTrStatus('ok', '✓ Translation settings saved!');
    });

    settingsView.querySelector('#bf-test-tr').addEventListener('click', async () => {
      collectTextInputs();
      persistSettings();
      showTrStatus('inf', 'Testing translation ("おはようございます" -> English)...');
      try {
        const out = await invoke('test_translation', { settings: cfg });
        if (out) {
          showTrStatus('ok', `✓ Working! Result: "${out}"`);
        } else {
          showTrStatus('err', '✗ Empty response. Check your API key or provider.');
        }
      } catch (err) {
        showTrStatus('err', `✗ ${err}`);
      }
    });

    settingsView.querySelector('#bf-trim-ram').addEventListener('click', () => {
      window.__bfOnSuspend?.();
      invoke('trim_memory')?.catch(() => {});
    });
    settingsView.querySelector('#bf-fullscreen').addEventListener('click', () => {
      invoke('toggle_main_fullscreen')?.catch(() => {});
    });
    settingsView.querySelector('#bf-quit-app').addEventListener('click', () => {
      invoke('quit_app')?.catch(() => {});
    });

    populateSettingsInputs();
    syncShellState();
  }

  function railBtn(key, svg, label, tooltip) {
    return `
      <button class="bf-nav-item" data-nav="${key}" title="${tooltip}">
        ${svg}
        <span class="bf-nav-label">${label}</span>
      </button>
    `;
  }

  function toggleRow(key, title, desc) {
    return `
      <label class="bf-row">
        <div class="bf-row-text">
          <span class="bf-row-title">${title}</span>
          <span class="bf-row-desc">${desc}</span>
        </div>
        <span class="bf-switch">
          <input type="checkbox" data-cfg="${key}" />
          <span class="bf-slider"></span>
        </span>
      </label>
    `;
  }

  // ── 7. Ultra-Light Heartbeat (Zero subtree:true Body MutationObserver!) ────
  let lastKnownHref = location.href;
  let lastScrollTime = 0;

  window.addEventListener(
    'scroll',
    () => {
      lastScrollTime = Date.now();
    },
    { passive: true }
  );

  function periodicMaintenance() {
    if (document.hidden) return;

    // Detect SPA route changes cleanly without heavy DOM observers
    if (location.href !== lastKnownHref) {
      lastKnownHref = location.href;
      syncRootClasses();
      syncShellState();
    }

    // Attach shallow feed observer whenever [role="feed"] mounts after route switches
    attachShallowFeedObserver();

    // Skip video pause & chat scan while actively scrolling
    if (Date.now() - lastScrollTime < 400) return;

    if (cfg.potatoMode) {
      document.querySelectorAll('video').forEach((v) => {
        if (v.paused) return;
        const r = v.getBoundingClientRect();
        if (r.bottom < -600 || r.top > window.innerHeight + 600) {
          try {
            v.pause();
            stats.videosPaused++;
            refreshStatsUi();
          } catch {}
        }
      });
    }

    scanOpenChatSurfaces();
  }

  function bootDom() {
    syncRootClasses();
    injectStyles();
    ensureShellUi();
    attachShallowFeedObserver();
    setInterval(periodicMaintenance, 950);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootDom, { once: true });
  } else {
    bootDom();
  }
})();
