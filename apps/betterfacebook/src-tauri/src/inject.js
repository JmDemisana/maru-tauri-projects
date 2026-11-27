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
    blockAds: true,
    hideSuggested: true,
    hideReels: true,
    hideStories: false,
    hideRightSidebar: false,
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

  invoke('get_settings')
    ?.then((loaded) => {
      if (loaded && typeof loaded === 'object') {
        cfg = Object.assign({}, DEFAULT_SETTINGS, loaded);
        syncRootClasses();
        updatePillState();
      }
    })
    .catch(() => {});

  window.__bfApplySettings = (next) => {
    if (!next || typeof next !== 'object') return;
    cfg = Object.assign({}, DEFAULT_SETTINGS, next);
    syncRootClasses();
    updatePillState();
    scheduleIdlePass();
    if (!cfg.translateOutgoing) hidePreview();
  };

  window.__bfOpenSettings = () => {
    ensureUi();
    setModalOpen(true);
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

  // ── 3. Lightweight CSS Diet (Zero Universal '*' Reflows, Zero Scroll Fights)
  function syncRootClasses() {
    const root = document.documentElement;
    if (!root) return;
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
      html.bf-block-ads [data-bf-hidden="ad"] { display: none !important; }
      html.bf-hide-suggested [data-bf-hidden="suggested"] { display: none !important; }
      html.bf-hide-reels [data-bf-hidden="reels"] { display: none !important; }

      html.bf-block-ads [aria-label="Sponsored"],
      html.bf-block-ads [data-pagelet="RightRail"] a[href*="/ads/about"] {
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

      html.bf-hide-right-rail [role="complementary"],
      html.bf-hide-right-rail [data-pagelet="RightRail"] {
        display: none !important;
      }

      /* Targeted GPU blur removal without expensive universal * selector */
      html.bf-potato-mode [role="banner"],
      html.bf-potato-mode [role="dialog"],
      html.bf-potato-mode [data-pagelet] {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }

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

      #bf-dock {
        position: fixed;
        left: 14px;
        bottom: 14px;
        z-index: 2147483645;
        display: flex;
        align-items: center;
        gap: 6px;
        font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
        user-select: none;
      }
      .bf-pill-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 34px;
        padding: 0 12px;
        border-radius: 999px;
        border: 1px solid #3a3b3c;
        background: #242526f2;
        color: #e4e6eb;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(0,0,0,0.38);
      }
      .bf-pill-btn:hover { background: #303234; border-color: #2d88ff; }
      .bf-pill-btn.active-jp { background: #163329; border-color: #3ecf8e; color: #6ee7b7; }
      .bf-dot { width: 7px; height: 7px; border-radius: 50%; background: #2d88ff; }
      .bf-pill-btn.active-jp .bf-dot { background: #3ecf8e; }

      #bf-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483646;
        background: rgba(8, 10, 14, 0.68);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
        font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      }
      #bf-modal-backdrop.open { display: flex; }

      #bf-modal {
        width: 480px;
        max-width: 100%;
        max-height: min(680px, 90vh);
        background: #18191a;
        border: 1px solid #3a3b3c;
        border-radius: 12px;
        color: #e4e6eb;
        display: flex;
        flex-direction: column;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
        overflow: hidden;
      }
      .bf-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 14px 18px;
        background: #242526;
        border-bottom: 1px solid #3a3b3c;
      }
      .bf-title { display: flex; align-items: center; gap: 9px; font-size: 15px; font-weight: 700; }
      .bf-badge {
        font-size: 10.5px;
        font-weight: 600;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(45, 136, 255, 0.16);
        color: #5ca4ff;
      }
      .bf-close {
        background: transparent;
        border: none;
        color: #b0b3b8;
        width: 30px;
        height: 30px;
        border-radius: 8px;
        font-size: 16px;
        cursor: pointer;
      }
      .bf-close:hover { background: #3a3b3c; color: #fff; }

      .bf-tabs {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        background: #202122;
        border-bottom: 1px solid #3a3b3c;
      }
      .bf-tab {
        background: none;
        border: none;
        border-bottom: 2px solid transparent;
        color: #b0b3b8;
        padding: 10px 8px;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .bf-tab:hover { color: #e4e6eb; background: rgba(255,255,255,0.03); }
      .bf-tab.active { color: #2d88ff; border-bottom-color: #2d88ff; }

      .bf-body {
        padding: 14px 18px 18px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .bf-pane { display: none; flex-direction: column; gap: 10px; }
      .bf-pane.active { display: flex; }

      .bf-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 2px; }
      .bf-stat-card {
        background: #242526;
        border: 1px solid #323436;
        border-radius: 8px;
        padding: 8px 10px;
        text-align: center;
      }
      .bf-stat-val { font-size: 16px; font-weight: 700; color: #5ca4ff; }
      .bf-stat-lbl { font-size: 10.5px; color: #b0b3b8; margin-top: 2px; }

      .bf-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 9px 12px;
        background: #242526;
        border: 1px solid #303234;
        border-radius: 9px;
      }
      .bf-row-text { display: flex; flex-direction: column; gap: 2px; }
      .bf-row-title { font-size: 13px; font-weight: 600; color: #e4e6eb; }
      .bf-row-desc { font-size: 11.5px; color: #9ea2a8; line-height: 1.35; }

      .bf-switch { position: relative; width: 38px; height: 21px; flex-shrink: 0; cursor: pointer; }
      .bf-switch input { opacity: 0; width: 0; height: 0; }
      .bf-slider {
        position: absolute;
        inset: 0;
        background: #3e4042;
        border-radius: 999px;
        transition: background 0.16s;
      }
      .bf-slider::before {
        content: '';
        position: absolute;
        width: 15px;
        height: 15px;
        left: 3px;
        top: 3px;
        background: #fff;
        border-radius: 50%;
        transition: transform 0.16s;
      }
      .bf-switch input:checked + .bf-slider { background: #2d88ff; }
      .bf-switch input:checked + .bf-slider::before { transform: translateX(17px); }

      .bf-actions-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 4px; }
      .bf-btn {
        padding: 9px 12px;
        border-radius: 8px;
        border: 1px solid #3a3b3c;
        background: #242526;
        color: #e4e6eb;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        text-align: center;
      }
      .bf-btn:hover { border-color: #2d88ff; color: #5ca4ff; }
      .bf-btn.primary { background: #2d88ff; border-color: #2d88ff; color: #fff; }
      .bf-btn.primary:hover { background: #1b74e4; }
      .bf-btn.danger:hover { border-color: #ff5c5c; color: #ff6b6b; }

      .bf-field {
        display: flex;
        flex-direction: column;
        gap: 5px;
        background: #242526;
        border: 1px solid #303234;
        border-radius: 9px;
        padding: 10px 12px;
      }
      .bf-field label {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: #b0b3b8;
      }
      .bf-field select,
      .bf-field input {
        width: 100%;
        box-sizing: border-box;
        background: #18191a;
        border: 1px solid #3a3b3c;
        border-radius: 7px;
        color: #e4e6eb;
        padding: 7px 10px;
        font-size: 12.5px;
        outline: none;
      }
      .bf-field select:focus,
      .bf-field input:focus { border-color: #2d88ff; }
      .bf-status { display: none; padding: 8px 10px; border-radius: 8px; font-size: 12px; text-align: center; }
      .bf-status.ok { display: block; background: rgba(62,207,142,0.14); color: #3ecf8e; }
      .bf-status.err { display: block; background: rgba(255,92,92,0.14); color: #ff6b6b; }
      .bf-status.inf { display: block; background: rgba(45,136,255,0.14); color: #5ca4ff; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── 4. Idle-Only Zero-Reflow Feed Scanner (Never runs during active scroll) ──
  let lastScrollAt = 0;
  let idleTimer = null;

  window.addEventListener(
    'scroll',
    () => {
      lastScrollAt = Date.now();
    },
    { passive: true }
  );

  function scheduleIdlePass() {
    if (idleTimer) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (Date.now() - lastScrollAt < 280) {
        scheduleIdlePass();
        return;
      }
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(runIdleMaintenance, { timeout: 1000 });
      } else {
        runIdleMaintenance();
      }
    }, 550);
  }

  function isSponsoredUnit(unit, headText) {
    if (
      unit.querySelector(
        '[aria-label="Sponsored"], a[href*="/ads/about"], a[href*="ad_id="], a[href*="/ads/preferences"]'
      )
    ) {
      return true;
    }
    if (/\bPaid partnership\b/i.test(headText)) return true;
    const links = unit.querySelectorAll('a[role="link"], span[dir="auto"]');
    let limit = 0;
    for (const el of links) {
      if (++limit > 18) break;
      const t = (el.textContent || '').trim();
      if (t === 'Sponsored') return true;
    }
    return false;
  }

  function isHomeFeedPage() {
    const p = location.pathname;
    return (p === '/' || p === '') && !location.hostname.includes('messenger.com');
  }

  function runIdleMaintenance() {
    if (!document.body) return;
    updatePillState();

    // 1. Scan only unscanned top-level feed units using zero-reflow textContent
    const feed = document.querySelector('[role="feed"]');
    if (feed) {
      const onHome = isHomeFeedPage();
      const children = feed.children;
      for (let i = 0; i < children.length; i++) {
        const unit = children[i];
        if (unit.dataset.bfScanned === 'done') continue;

        if (cfg.blockAutoplay) {
          unit.querySelectorAll('video:not([data-bf-vid-init])').forEach((v) => {
            v.dataset.bfVidInit = '1';
            if (v.dataset.bfAllowed !== '1') {
              v.preload = 'none';
              v.autoplay = false;
            }
          });
        }

        const rawText = unit.textContent || '';
        if (rawText.length < 30) {
          const tries = Number(unit.dataset.bfTries || '0') + 1;
          unit.dataset.bfTries = String(tries);
          if (tries >= 5) unit.dataset.bfScanned = 'done';
          continue;
        }

        const headSlice = rawText.slice(0, 320);
        unit.dataset.bfScanned = 'done';

        if (isSponsoredUnit(unit, headSlice)) {
          unit.setAttribute('data-bf-hidden', 'ad');
          stats.adsHidden++;
          continue;
        }
        if (
          onHome &&
          (headSlice.includes('Suggested for you') ||
            headSlice.includes('People You May Know') ||
            headSlice.includes('Groups You Might Like'))
        ) {
          unit.setAttribute('data-bf-hidden', 'suggested');
          stats.clutterHidden++;
          continue;
        }
        if (onHome && headSlice.includes('Reels and short videos')) {
          unit.setAttribute('data-bf-hidden', 'reels');
          stats.clutterHidden++;
          continue;
        }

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
      }
    }

    // 2. Potato Mode: pause playing videos that scrolled far off-screen (React-safe!)
    if (cfg.potatoMode) {
      document.querySelectorAll('video').forEach((v) => {
        if (v.paused) return;
        const r = v.getBoundingClientRect();
        if (r.bottom < -600 || r.top > window.innerHeight + 600) {
          try {
            v.pause();
            stats.videosPaused++;
          } catch {}
        }
      });
    }

    // 3. Scan Messenger bubbles only if incoming translation is active & chat UI exists
    if (cfg.translateIncoming) {
      const hasChatOpen =
        isMessengerPage() ||
        !!document.querySelector('[data-pagelet*="ChatTab"], [data-scope="messages_table"], [aria-label*="conversation"]');
      if (hasChatOpen) {
        document.querySelectorAll('div[dir="auto"]:not([' + MT_ATTR + '])').forEach(processChatBubble);
      }
    }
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

  function isMessengerPage() {
    return (
      location.hostname.includes('messenger.com') ||
      location.pathname.startsWith('/messages')
    );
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
    return !!el.closest(
      '[data-pagelet*="ChatTab"], [aria-label*="Messenger"], [data-testid="mwchat-tab"]'
    );
  }

  function isInsideChatMessageRow(el) {
    let p = el.parentElement;
    let depth = 0;
    let inRow = false;
    let inChatSurface = isMessengerPage();

    while (p && depth < 26) {
      const role = p.getAttribute('role');
      const pagelet = p.getAttribute('data-pagelet') || '';
      const scope = p.getAttribute('data-scope') || '';
      const aria = (p.getAttribute('aria-label') || '').toLowerCase();

      if (role === 'navigation' || role === 'banner' || role === 'complementary') return false;
      if (role === 'article' && !inChatSurface) return false;
      if (role === 'row' || role === 'gridcell' || scope === 'messages_table') inRow = true;
      if (
        pagelet.includes('ChatTab') ||
        scope === 'messages_table' ||
        aria.includes('messages in conversation') ||
        aria.includes('conversation with')
      ) {
        inChatSurface = true;
      }
      p = p.parentElement;
      depth++;
    }
    return inChatSurface && (inRow || depth >= 12);
  }

  function isLikelyOwnSentBubble(el) {
    const row = el.closest('[role="row"]') || el.parentElement;
    const rowText = (row?.textContent || '').slice(0, 40);
    if (rowText.startsWith('You sent')) return true;
    const container =
      el.closest('[role="grid"], [aria-label*="Messages"], [data-pagelet*="ChatTab"]') ||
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
    if (!isInsideChatMessageRow(el)) {
      el.setAttribute(MT_ATTR, 'ignore');
      return;
    }
    if (el.closest('[role="textbox"]')) return;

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
        'border:1px solid #3ecf8e88',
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
        <span style="font-size:16px;line-height:1.1">🌐</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:10px;color:#6ee7b7;margin-bottom:3px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase">Sending as Japanese</div>
          <div id="bf-mt-preview-text" style="font-size:13.5px;color:#e8eaf0;line-height:1.45;word-break:break-word"></div>
        </div>
        <button id="bf-mt-skip" style="background:none;border:1px solid #ffffff30;color:#cbd5e1;font-size:11px;padding:3px 9px;border-radius:6px;cursor:pointer">Skip once</button>
      `
      );
      // Append to documentElement so it never triggers body MutationObserver!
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
      const left = Math.max(12, Math.min(window.innerWidth - width - 12, r.left));
      const top = Math.max(12, r.top - 86);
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
        if (document.getElementById('bf-modal-backdrop')?.classList.contains('open')) {
          setModalOpen(false);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        ensureUi();
        const isOpen = document.getElementById('bf-modal-backdrop')?.classList.contains('open');
        setModalOpen(!isOpen);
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

  // ── 6. BetterFacebook Floating Pill & Settings Control Center ──────────────
  function persistSettings() {
    syncRootClasses();
    updatePillState();
    scheduleIdlePass();
    if (!cfg.translateOutgoing) hidePreview();
    invoke('save_settings', { settings: cfg })?.catch(() => {});
  }

  function updatePillState() {
    const jpBtn = document.getElementById('bf-jp-pill');
    if (!jpBtn) return;
    const nextDisplay = cfg.translateOutgoing || isMessengerPage() ? 'inline-flex' : 'none';
    if (jpBtn.style.display !== nextDisplay) jpBtn.style.display = nextDisplay;
    if (jpBtn.classList.contains('active-jp') !== !!cfg.translateOutgoing) {
      jpBtn.classList.toggle('active-jp', !!cfg.translateOutgoing);
    }
    const label = jpBtn.querySelector('.bf-jp-text');
    const nextLabel = cfg.translateOutgoing ? 'JP Send: ON' : 'JP Send: OFF';
    if (label && label.textContent !== nextLabel) {
      label.textContent = nextLabel;
    }
  }

  function refreshStatsUi() {
    const elAds = document.getElementById('bf-stat-ads');
    const elVid = document.getElementById('bf-stat-vid');
    const elDom = document.getElementById('bf-stat-dom');
    const adsStr = String(stats.adsHidden + stats.clutterHidden);
    const vidStr = String(stats.autoplayBlocked);
    const domStr = String(stats.videosPaused);
    if (elAds && elAds.textContent !== adsStr) elAds.textContent = adsStr;
    if (elVid && elVid.textContent !== vidStr) elVid.textContent = vidStr;
    if (elDom && elDom.textContent !== domStr) elDom.textContent = domStr;
  }

  function setModalOpen(open) {
    const backdrop = document.getElementById('bf-modal-backdrop');
    if (!backdrop) return;
    if (open) {
      populateModalInputs();
      refreshStatsUi();
    }
    backdrop.classList.toggle('open', open);
  }

  function populateModalInputs() {
    const modal = document.getElementById('bf-modal');
    if (!modal) return;
    modal.querySelectorAll('input[type="checkbox"][data-cfg]').forEach((box) => {
      const key = box.getAttribute('data-cfg');
      box.checked = !!cfg[key];
    });
    modal
      .querySelectorAll('input[type="text"][data-cfg], input[type="password"][data-cfg], select[data-cfg]')
      .forEach((inp) => {
        const key = inp.getAttribute('data-cfg');
        if (cfg[key] !== undefined) inp.value = cfg[key];
      });
    updateProviderVisibility();
  }

  function updateProviderVisibility() {
    const provider = document.getElementById('bf-provider-select')?.value || cfg.translateProvider;
    document.querySelectorAll('#bf-modal [data-provider-show]').forEach((el) => {
      el.style.display = el.getAttribute('data-provider-show') === provider ? 'flex' : 'none';
    });
  }

  function ensureUi() {
    if (!document.documentElement || document.getElementById('bf-dock')) return;

    const dock = document.createElement('div');
    dock.id = 'bf-dock';
    setSafeHtml(
      dock,
      `
      <button class="bf-pill-btn" id="bf-open-settings" title="BetterFacebook Settings (Ctrl + ,)">
        <span class="bf-dot"></span>
        <span>BetterFB</span>
      </button>
      <button class="bf-pill-btn" id="bf-jp-pill" title="Toggle outgoing English-to-Japanese translation on Enter" style="display:none">
        <span class="bf-dot"></span>
        <span class="bf-jp-text">JP Send: OFF</span>
      </button>
    `
    );

    const backdrop = document.createElement('div');
    backdrop.id = 'bf-modal-backdrop';
    setSafeHtml(
      backdrop,
      `
      <div id="bf-modal" role="dialog" aria-label="BetterFacebook Settings">
        <div class="bf-header">
          <div class="bf-title">
            <span>⚡ BetterFacebook</span>
            <span class="bf-badge">v0.1.1</span>
          </div>
          <button class="bf-close" id="bf-close-btn" title="Close (Esc)">✕</button>
        </div>

        <div class="bf-tabs">
          <button class="bf-tab active" data-tab="feed">🛡️ Feed &amp; Ads</button>
          <button class="bf-tab" data-tab="perf">🚀 Performance</button>
          <button class="bf-tab" data-tab="translate">🌐 Translate</button>
        </div>

        <div class="bf-body">
          <div class="bf-pane active" data-pane="feed">
            <div class="bf-stats">
              <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-ads">0</div><div class="bf-stat-lbl">Ads &amp; Clutter Hidden</div></div>
              <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-vid">0</div><div class="bf-stat-lbl">Autoplay Blocked</div></div>
              <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-dom">0</div><div class="bf-stat-lbl">Offscreen Videos Paused</div></div>
            </div>

            ${toggleRow('blockAds', 'Block Ads & Sponsored Posts', 'Strips Sponsored cards, Paid partnerships, and ad rails.')}
            ${toggleRow('hideSuggested', 'Hide Suggested Clutter', 'Removes "Suggested for you" and People You May Know cards on Home.')}
            ${toggleRow('hideReels', 'Hide Reels & Short Videos', 'Hides Reels trays and sidebar Reels links.')}
            ${toggleRow('hideStories', 'Hide Stories Tray', 'Hides the Stories bar at the top of the News Feed.')}
            ${toggleRow('hideRightSidebar', 'Hide Right Sidebar', 'Removes the Contacts & Promos right column for a cleaner layout.')}
            ${toggleRow('stripTracking', 'Clean External Links', 'Unwraps l.facebook.com shims and strips fbclid/utm tracking before opening your browser.')}
            ${toggleRow('autoExpandText', 'Auto-Expand "See more"', 'Automatically expands long post descriptions on your feed.')}
            ${toggleRow('chronologicalFeed', 'Default to Chronological Feed', 'Opens Most Recent (?sk=h_chr) when launching Facebook Home.')}

            <div class="bf-actions-grid">
              <button class="bf-btn" id="bf-go-chrono">🕒 Most Recent Feed</button>
              <button class="bf-btn" id="bf-go-messenger">💬 Open Messenger</button>
            </div>
          </div>

          <div class="bf-pane" data-pane="perf">
            ${toggleRow('blockAutoplay', 'Block Video Autoplay & Preload', 'Videos stay paused with zero background decoding until you click them.')}
            ${toggleRow('potatoMode', 'Potato PC Armor', 'Strips GPU blurs on overlays and auto-pauses off-screen videos without touching scroll FPS.')}
            ${toggleRow('closeToTray', 'Close to System Tray', 'Clicking X minimizes BetterFacebook to the Windows tray instead of quitting.')}
            ${toggleRow('suspendOnMinimize', 'Suspend RAM When Minimized', 'Suspends WebView2 & trims Windows working-set RAM while minimized or in tray.')}

            <div class="bf-actions-grid">
              <button class="bf-btn primary" id="bf-trim-ram">🧹 Trim RAM Now</button>
              <button class="bf-btn" id="bf-fullscreen">⛶ Fullscreen (F11)</button>
              <button class="bf-btn" id="bf-go-home">🏠 Back to Home Feed</button>
              <button class="bf-btn danger" id="bf-quit-app">🚪 Quit BetterFacebook</button>
            </div>
          </div>

          <div class="bf-pane" data-pane="translate">
            ${toggleRow('translateIncoming', 'Translate Incoming Messages', 'Appends an English translation under foreign-language chat bubbles.')}
            ${toggleRow('translateOutgoing', 'Live Japanese Send Mode', 'Shows a Japanese preview as you type in chat and translates on Enter.')}

            <div class="bf-field">
              <label>Translation Engine</label>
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
              <label>Email (Optional, boosts daily free quota 10x)</label>
              <input type="text" data-cfg="myMemoryEmail" placeholder="you@example.com" autocomplete="off" />
            </div>

            <div class="bf-field" data-provider-show="deepl">
              <label>DeepL API Key</label>
              <input type="password" data-cfg="keyDeepl" placeholder="xxxxxxxx:fx" autocomplete="off" />
            </div>

            <div class="bf-field" data-provider-show="google">
              <label>Google Cloud Translation Key</label>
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

            <div class="bf-actions-grid">
              <button class="bf-btn" id="bf-test-tr">Test Translation</button>
              <button class="bf-btn primary" id="bf-save-tr">Save Provider Keys</button>
            </div>
          </div>
        </div>
      </div>
    `
    );

    // Mount on documentElement (outside document.body!) so UI updates NEVER re-trigger MutationObserver
    document.documentElement.append(dock, backdrop);

    dock.querySelector('#bf-open-settings').addEventListener('click', (e) => {
      e.stopPropagation();
      setModalOpen(true);
    });
    dock.querySelector('#bf-jp-pill').addEventListener('click', (e) => {
      e.stopPropagation();
      cfg.translateOutgoing = !cfg.translateOutgoing;
      persistSettings();
    });

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) setModalOpen(false);
    });
    backdrop.querySelector('#bf-close-btn').addEventListener('click', () => setModalOpen(false));

    backdrop.querySelectorAll('.bf-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-tab');
        backdrop.querySelectorAll('.bf-tab').forEach((t) => t.classList.toggle('active', t === tab));
        backdrop.querySelectorAll('.bf-pane').forEach((p) => {
          p.classList.toggle('active', p.getAttribute('data-pane') === target);
        });
      });
    });

    backdrop.querySelectorAll('input[type="checkbox"][data-cfg]').forEach((box) => {
      box.addEventListener('change', () => {
        const key = box.getAttribute('data-cfg');
        cfg[key] = box.checked;
        persistSettings();
      });
    });

    backdrop.querySelector('#bf-provider-select').addEventListener('change', (e) => {
      cfg.translateProvider = e.target.value;
      updateProviderVisibility();
      persistSettings();
    });

    const collectTextInputs = () => {
      backdrop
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

    backdrop.querySelector('#bf-save-tr').addEventListener('click', () => {
      collectTextInputs();
      translationCache.clear();
      persistSettings();
      showTrStatus('ok', '✓ Translation settings saved!');
    });

    backdrop.querySelector('#bf-test-tr').addEventListener('click', async () => {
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

    backdrop.querySelector('#bf-go-chrono').addEventListener('click', () => {
      setModalOpen(false);
      location.href = 'https://www.facebook.com/?sk=h_chr';
    });
    backdrop.querySelector('#bf-go-messenger').addEventListener('click', () => {
      setModalOpen(false);
      location.href = 'https://www.facebook.com/messages/t/';
    });
    backdrop.querySelector('#bf-go-home').addEventListener('click', () => {
      setModalOpen(false);
      location.href = 'https://www.facebook.com/';
    });
    backdrop.querySelector('#bf-trim-ram').addEventListener('click', () => {
      window.__bfOnSuspend?.();
      invoke('trim_memory')?.catch(() => {});
    });
    backdrop.querySelector('#bf-fullscreen').addEventListener('click', () => {
      invoke('toggle_main_fullscreen')?.catch(() => {});
    });
    backdrop.querySelector('#bf-quit-app').addEventListener('click', () => {
      invoke('quit_app')?.catch(() => {});
    });

    populateModalInputs();
    updatePillState();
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

  // ── 7. Safe Boot (Zero Synchronous DOM Mutations inside MutationObserver!) ─
  function bootDom() {
    syncRootClasses();
    injectStyles();
    ensureUi();
    scheduleIdlePass();

    if (document.body) {
      const observer = new MutationObserver(() => {
        // Strictly schedule a debounced idle pass; NEVER mutate DOM inside this callback!
        scheduleIdlePass();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootDom, { once: true });
  } else {
    bootDom();
  }
})();
