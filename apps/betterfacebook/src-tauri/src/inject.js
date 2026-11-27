(() => {
  if (window !== window.top) return;
  if (window.__betterFacebookBooted) return;
  window.__betterFacebookBooted = true;

  const invoke = (...args) => window.__TAURI__?.core?.invoke?.(...args);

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
  const stats = { adsHidden: 0, clutterHidden: 0, autoplayBlocked: 0, prunedNodes: 0 };

  // Hydrate fresh settings from Rust backend if available
  invoke('get_settings')
    ?.then((loaded) => {
      if (loaded && typeof loaded === 'object') {
        cfg = Object.assign({}, DEFAULT_SETTINGS, loaded);
        syncRootClasses();
        updatePillState();
      }
    })
    .catch(() => {});

  // Allow Rust or Settings UI to push updated settings live
  window.__bfApplySettings = (next) => {
    if (!next || typeof next !== 'object') return;
    cfg = Object.assign({}, DEFAULT_SETTINGS, next);
    syncRootClasses();
    updatePillState();
    scheduleFeedScan();
    if (cfg.translateIncoming) scheduleTranslateScan();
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
    pruneScrolledDom(true);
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

    // Unwrap Facebook outgoing link shims (l.facebook.com/l.php?u=...)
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
      h.endsWith('.messenger.com')
    );
  }

  function routeExternalUrl(urlObj) {
    if (!urlObj) return false;
    if (isInternalFacebookHost(urlObj.hostname)) return false;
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

  // Optional Chronological Feed redirect on initial root visit
  if (
    cfg.chronologicalFeed &&
    (location.hostname.endsWith('facebook.com')) &&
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

  // ── 3. Root CSS Classes & Potato / De-Bloat Stylesheet ─────────────────────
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
      /* Reversible feed hiding */
      html.bf-block-ads [data-bf-hidden="ad"] { display: none !important; }
      html.bf-hide-suggested [data-bf-hidden="suggested"] { display: none !important; }
      html.bf-hide-reels [data-bf-hidden="reels"] { display: none !important; }

      /* Direct CSS ad & rail selectors */
      html.bf-block-ads [aria-label="Sponsored"],
      html.bf-block-ads [data-pagelet="RightRail"] a[href*="/ads/about"] {
        display: none !important;
      }

      /* Reels & Stories */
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

      /* Optional clean right sidebar */
      html.bf-hide-right-rail [role="complementary"],
      html.bf-hide-right-rail [data-pagelet="RightRail"] {
        display: none !important;
      }

      /* Potato PC Performance Armor */
      html.bf-potato-mode *,
      html.bf-potato-mode *::before,
      html.bf-potato-mode *::after {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }
      html.bf-potato-mode [role="feed"] > div,
      html.bf-potato-mode [data-pagelet^="FeedUnit_"] {
        content-visibility: auto;
        contain-intrinsic-size: auto 520px;
      }

      /* Incoming Messenger translation badge visibility */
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

      /* BetterFacebook Floating Dock & Modal */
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
        background: #242526eb;
        color: #e4e6eb;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(0,0,0,0.42);
        transition: background 0.15s, border-color 0.15s, color 0.15s;
      }
      .bf-pill-btn:hover {
        background: #303234;
        border-color: #2d88ff;
      }
      .bf-pill-btn.active-jp {
        background: #163329;
        border-color: #3ecf8e;
        color: #6ee7b7;
      }
      .bf-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #2d88ff;
      }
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
      .bf-title {
        display: flex;
        align-items: center;
        gap: 9px;
        font-size: 15px;
        font-weight: 700;
        letter-spacing: -0.01em;
      }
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
        border: 1px solid transparent;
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

      .bf-stats {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
        margin-bottom: 2px;
      }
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

      .bf-switch {
        position: relative;
        width: 38px;
        height: 21px;
        flex-shrink: 0;
        cursor: pointer;
      }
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

      .bf-actions-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-top: 4px;
      }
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
      .bf-hint { font-size: 11px; color: #9ea2a8; }
      .bf-status {
        display: none;
        padding: 8px 10px;
        border-radius: 8px;
        font-size: 12px;
        text-align: center;
      }
      .bf-status.ok { display: block; background: rgba(62,207,142,0.14); color: #3ecf8e; }
      .bf-status.err { display: block; background: rgba(255,92,92,0.14); color: #ff6b6b; }
      .bf-status.inf { display: block; background: rgba(45,136,255,0.14); color: #5ca4ff; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── 4. Feed Scanner (Sponsored, Suggested, Auto-See-More, Potato Pruner) ───
  let feedScanTimer = null;

  function scheduleFeedScan() {
    if (feedScanTimer) return;
    feedScanTimer = setTimeout(() => {
      feedScanTimer = null;
      scanFeedUnits();
    }, 320);
  }

  function extractVisibleHeaderText(card) {
    // Reconstruct visible characters near the top of the card to defeat anti-adblock dummy spans
    const headerScope = card.querySelector('h2, h3, h4')?.parentElement?.parentElement || card;
    const linksAndSpans = headerScope.querySelectorAll('a, span, use');
    let combined = '';
    let checked = 0;
    for (const node of linksAndSpans) {
      if (++checked > 55) break;
      const aria = node.getAttribute?.('aria-label');
      if (aria === 'Sponsored') return 'Sponsored';
      if (node.children && node.children.length === 0) {
        const txt = node.textContent || '';
        if (!txt) continue;
        const rect = node.getBoundingClientRect?.();
        if (rect && (rect.width === 0 || rect.height === 0)) continue;
        const st = window.getComputedStyle(node);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
        if (st.position === 'absolute' && (parseFloat(st.left) < -999 || parseFloat(st.top) < -999)) continue;
        combined += txt;
      }
    }
    return combined;
  }

  function isSponsoredUnit(card) {
    if (
      card.querySelector(
        '[aria-label="Sponsored"], a[href*="/ads/about"], a[href*="ad_id="], a[href*="/ads/preferences"]'
      )
    ) {
      return true;
    }
    const headerTxt = extractVisibleHeaderText(card);
    if (/\bSponsored\b/i.test(headerTxt) || /\bPaid partnership\b/i.test(headerTxt)) {
      return true;
    }
    return false;
  }

  function isHomeFeedPage() {
    const p = location.pathname;
    return (p === '/' || p === '') && !location.hostname.includes('messenger.com');
  }

  function scanFeedUnits() {
    if (!document.body) return;

    const units = document.querySelectorAll(
      '[role="feed"] > div, [data-pagelet^="FeedUnit_"], [role="main"] [role="article"]'
    );

    const onHome = isHomeFeedPage();

    for (const unit of units) {
      // Skip nested comment articles or chat/composer dialogs
      if (unit.parentElement?.closest('[role="article"], [role="dialog"]')) continue;
      if (unit.querySelector('[role="textbox"][contenteditable="true"]')) {
        // Still guard videos inside cards with comment boxes, just never hide an active composer
        if (unit.getAttribute('aria-label')?.toLowerCase().includes('create')) continue;
      }

      // Lock preload="none" on newly rendered feed videos when blockAutoplay is active
      if (cfg.blockAutoplay) {
        unit.querySelectorAll('video:not([data-bf-vid-init])').forEach((v) => {
          v.dataset.bfVidInit = '1';
          if (v.dataset.bfAllowed !== '1') {
            v.preload = 'none';
            v.autoplay = false;
            if (!v.paused) {
              try { v.pause(); } catch {}
            }
          }
        });
      }

      if (!unit.hasAttribute('data-bf-scanned')) {
        const topSlice = (unit.innerText || '').slice(0, 260);
        if (isSponsoredUnit(unit)) {
          unit.setAttribute('data-bf-hidden', 'ad');
          unit.setAttribute('data-bf-scanned', '1');
          stats.adsHidden++;
          continue;
        }
        if (
          onHome &&
          (/Suggested for you/i.test(topSlice) ||
            /People You May Know/i.test(topSlice) ||
            /Groups You Might Like/i.test(topSlice))
        ) {
          unit.setAttribute('data-bf-hidden', 'suggested');
          unit.setAttribute('data-bf-scanned', '1');
          stats.clutterHidden++;
          continue;
        }
        if (onHome && /Reels and short videos/i.test(topSlice)) {
          unit.setAttribute('data-bf-hidden', 'reels');
          unit.setAttribute('data-bf-scanned', '1');
          stats.clutterHidden++;
          continue;
        }
        // Only mark clean once the card actually rendered meaningful content
        if (topSlice.length > 25) {
          unit.setAttribute('data-bf-scanned', '1');
        }
      }

      // Optional QoL: Auto-expand "See more" on post body (not comments)
      if (cfg.autoExpandText && !unit.hasAttribute('data-bf-expanded')) {
        const buttons = unit.querySelectorAll('div[role="button"]');
        for (const btn of buttons) {
          if (btn.closest('ul, [aria-label*="Comment"]')) continue;
          const t = btn.textContent?.trim();
          if (t === 'See more' || t === 'See More') {
            unit.setAttribute('data-bf-expanded', '1');
            btn.click();
            break;
          }
        }
      }
    }

    if (cfg.potatoMode) {
      pruneScrolledDom(false);
    }
    refreshStatsUi();
  }

  function pruneScrolledDom(force) {
    const feed = document.querySelector('[role="feed"]');
    if (!feed) return;
    const children = Array.from(feed.children);
    const minChildren = force ? 12 : 35;
    if (children.length <= minChildren) return;

    const cutoffPx = force ? -1400 : -5200;
    for (let i = 0; i < children.length - 8; i++) {
      const item = children[i];
      if (item.dataset.bfPruned === '1') continue;
      if (item.hasAttribute('data-bf-hidden')) continue;
      const rect = item.getBoundingClientRect();
      if (rect.height > 40 && rect.bottom < cutoffPx) {
        item.style.minHeight = `${Math.round(rect.height)}px`;
        item.querySelectorAll('video, audio').forEach((m) => {
          try { m.pause(); m.removeAttribute('src'); m.load?.(); } catch {}
        });
        item.replaceChildren();
        item.dataset.bfPruned = '1';
        stats.prunedNodes++;
      }
    }
    refreshStatsUi();
  }

  // ── 5. Integrated Messenger Translate (Incoming + Live Japanese Outgoing) ──
  const MT_ATTR = 'data-bf-mt';
  const translationCache = new Map();
  let isSendingTranslation = false;
  let skipNextTranslation = false;
  let previewEl = null;
  let previewDebounce = null;
  let lastPreviewInput = '';
  let lastPreviewJa = '';
  let translateScanTimer = null;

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
      if (role === 'article' && !inChatSurface) return false; // Exclude News Feed post text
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
    const container =
      el.closest('[role="grid"], [aria-label*="Messages"], [data-pagelet*="ChatTab"]') ||
      document.documentElement;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (cRect.width > 120 && eRect.width > 0) {
      const centerRatio = (eRect.left + eRect.width / 2 - cRect.left) / cRect.width;
      if (centerRatio > 0.62) return true;
    }
    const rowText = (row?.innerText || '').slice(0, 40);
    return rowText.startsWith('You sent');
  }

  function containsOnlyEmoji(text) {
    return /^[\p{Emoji}\p{Emoji_Presentation}\s.,!?~]+$/u.test(text) && text.length < 14;
  }

  function scheduleTranslateScan() {
    if (!cfg.translateIncoming || translateScanTimer) return;
    translateScanTimer = setTimeout(() => {
      translateScanTimer = null;
      if (!document.body || !cfg.translateIncoming) return;
      document.querySelectorAll('div[dir="auto"]:not([' + MT_ATTR + '])').forEach(processChatBubble);
    }, 400);
  }

  async function processChatBubble(el) {
    if (!cfg.translateIncoming || el.hasAttribute(MT_ATTR)) return;
    if (!isInsideChatMessageRow(el)) return;
    if (el.closest('[role="textbox"]')) return;

    const text = el.innerText?.trim();
    if (!text || text.length < 2 || containsOnlyEmoji(text)) return;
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
      previewEl.innerHTML = `
        <span style="font-size:16px;line-height:1.1">🌐</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:10px;color:#6ee7b7;margin-bottom:3px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase">Sending as Japanese</div>
          <div id="bf-mt-preview-text" style="font-size:13.5px;color:#e8eaf0;line-height:1.45;word-break:break-word"></div>
        </div>
        <button id="bf-mt-skip" style="background:none;border:1px solid #ffffff30;color:#cbd5e1;font-size:11px;padding:3px 9px;border-radius:6px;cursor:pointer">Skip once</button>
      `;
      document.body.appendChild(previewEl);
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
    if (previewEl) previewEl.style.display = 'none';
    lastPreviewInput = '';
    lastPreviewJa = '';
  }

  document.addEventListener(
    'input',
    (e) => {
      if (!cfg.translateOutgoing) return;
      const input = e.target;
      if (!isChatComposerTextbox(input)) return;

      const text = input.innerText?.trim();
      if (!text || text.length < 2 || /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(text)) {
        hidePreview();
        return;
      }

      clearTimeout(previewDebounce);
      previewDebounce = setTimeout(async () => {
        if (!cfg.translateOutgoing) return;
        const latest = input.innerText?.trim();
        if (!latest || latest !== text) return;
        lastPreviewInput = latest;
        ensurePreview(input);
        const textNode = document.getElementById('bf-mt-preview-text');
        if (textNode) textNode.textContent = 'Translating...';

        const ja = await callTranslator('outgoing', latest);
        if (!ja || ja === latest) {
          hidePreview();
          return;
        }
        lastPreviewJa = ja;
        if (textNode) textNode.textContent = ja;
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

      const text = input.innerText?.trim();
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
        await new Promise((r) => setTimeout(r, 260));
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
        await new Promise((r) => setTimeout(r, 260));
        isSendingTranslation = false;
      }
    },
    true
  );

  // ── 6. BetterFacebook Floating Pill & Settings Control Center ──────────────
  function persistSettings() {
    syncRootClasses();
    updatePillState();
    scheduleFeedScan();
    if (cfg.translateIncoming) scheduleTranslateScan();
    if (!cfg.translateOutgoing) hidePreview();
    invoke('save_settings', { settings: cfg })?.catch(() => {});
  }

  function updatePillState() {
    const jpBtn = document.getElementById('bf-jp-pill');
    if (jpBtn) {
      const showJpPill = cfg.translateOutgoing || isMessengerPage();
      jpBtn.style.display = showJpPill ? 'inline-flex' : 'none';
      jpBtn.classList.toggle('active-jp', !!cfg.translateOutgoing);
      const label = jpBtn.querySelector('.bf-jp-text');
      if (label) label.textContent = cfg.translateOutgoing ? 'JP Send: ON' : 'JP Send: OFF';
    }
  }

  function refreshStatsUi() {
    const elAds = document.getElementById('bf-stat-ads');
    const elVid = document.getElementById('bf-stat-vid');
    const elDom = document.getElementById('bf-stat-dom');
    if (elAds) elAds.textContent = String(stats.adsHidden + stats.clutterHidden);
    if (elVid) elVid.textContent = String(stats.autoplayBlocked);
    if (elDom) elDom.textContent = String(stats.prunedNodes);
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
    modal.querySelectorAll('input[type="text"][data-cfg], input[type="password"][data-cfg], select[data-cfg]').forEach((inp) => {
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
    if (!document.body || document.getElementById('bf-dock')) return;

    const dock = document.createElement('div');
    dock.id = 'bf-dock';
    dock.innerHTML = `
      <button class="bf-pill-btn" id="bf-open-settings" title="BetterFacebook Settings (Ctrl + ,)">
        <span class="bf-dot"></span>
        <span>BetterFB</span>
      </button>
      <button class="bf-pill-btn" id="bf-jp-pill" title="Toggle outgoing English-to-Japanese translation on Enter" style="display:none">
        <span class="bf-dot"></span>
        <span class="bf-jp-text">JP Send: OFF</span>
      </button>
    `;

    const backdrop = document.createElement('div');
    backdrop.id = 'bf-modal-backdrop';
    backdrop.innerHTML = `
      <div id="bf-modal" role="dialog" aria-label="BetterFacebook Settings">
        <div class="bf-header">
          <div class="bf-title">
            <span>⚡ BetterFacebook</span>
            <span class="bf-badge">v0.1.0</span>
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
              <div class="bf-stat-card"><div class="bf-stat-val" id="bf-stat-dom">0</div><div class="bf-stat-lbl">Old Posts Pruned</div></div>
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
            ${toggleRow('potatoMode', 'Potato PC Armor', 'Enables GPU off-screen culling, disables heavy blurs, and prunes scrolled-past posts.')}
            ${toggleRow('closeToTray', 'Close to System Tray', 'Clicking X minimizes BetterFacebook to the Windows tray instead of quitting.')}
            ${toggleRow('suspendOnMinimize', 'Suspend RAM When Minimized', 'Suspends WebView2 & trims Windows working-set RAM while minimized or in tray.')}

            <div class="bf-actions-grid">
              <button class="bf-btn primary" id="bf-trim-ram">🧹 Free RAM Now</button>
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
    `;

    document.body.append(dock, backdrop);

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

    // Tabs
    backdrop.querySelectorAll('.bf-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-tab');
        backdrop.querySelectorAll('.bf-tab').forEach((t) => t.classList.toggle('active', t === tab));
        backdrop.querySelectorAll('.bf-pane').forEach((p) => {
          p.classList.toggle('active', p.getAttribute('data-pane') === target);
        });
      });
    });

    // Instant checkbox toggles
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
      backdrop.querySelectorAll('input[type="text"][data-cfg], input[type="password"][data-cfg], select[data-cfg]').forEach((inp) => {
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

    // Quick actions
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
      pruneScrolledDom(true);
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

  // ── 7. Boot & Throttled Observer ───────────────────────────────────────────
  function bootDom() {
    syncRootClasses();
    injectStyles();
    ensureUi();
    scheduleFeedScan();
    if (cfg.translateIncoming) scheduleTranslateScan();

    const observer = new MutationObserver(() => {
      if (!document.getElementById('bf-dock')) ensureUi();
      scheduleFeedScan();
      if (cfg.translateIncoming) scheduleTranslateScan();
      updatePillState();
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  if (document.body) {
    bootDom();
  } else {
    document.addEventListener('DOMContentLoaded', bootDom, { once: true });
  }
})();
