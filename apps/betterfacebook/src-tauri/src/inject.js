(() => {
  if (window !== window.top) return;
  if (window.__betterFacebookBooted) return;
  window.__betterFacebookBooted = true;

  const invoke = (...args) => window.__TAURI__?.core?.invoke?.(...args);

  const DEFAULT_SETTINGS = {
    feedColumns: 1,
    blockAds: true,
    hideSuggested: true,
    hideReels: true,
    hideStories: false,
    blockAutoplay: true,
    closeToTray: true,
  };

  let cfg = Object.assign({}, DEFAULT_SETTINGS, window.__BF_INITIAL_SETTINGS__ || {});
  let blockedCount = 0;

  invoke('get_settings')
    ?.then((loaded) => {
      if (loaded && typeof loaded === 'object') {
        cfg = Object.assign({}, DEFAULT_SETTINGS, loaded);
        syncDataAttributes();
        locateAndScanFeed();
      }
    })
    .catch(() => {});

  window.__bfApplySettings = (next) => {
    if (!next || typeof next !== 'object') return;
    cfg = Object.assign({}, DEFAULT_SETTINGS, next);
    syncDataAttributes();
    locateAndScanFeed();
  };

  window.__bfOnSuspend = () => {
    document.querySelectorAll('video, audio').forEach((m) => {
      try { m.pause(); } catch {}
    });
  };

  window.__bfSpaNavigate = (targetUrl) => {
    try {
      const parsed = new URL(targetUrl, location.origin);
      const wantPath = parsed.pathname;
      const wantSearch = parsed.search;
      if (location.pathname === wantPath && location.search === wantSearch) return;

      // Use Facebook's internal SPA links when available in the hidden banner for instant routing
      if (!wantSearch) {
        const banner = document.querySelector('div[role="banner"]');
        if (banner) {
          const candidates = banner.querySelectorAll('a[href]');
          for (const a of candidates) {
            try {
              const u = new URL(a.href, location.origin);
              if (u.pathname === wantPath && !u.search) {
                a.click();
                setTimeout(pushRouteAndStats, 200);
                return;
              }
            } catch {}
          }
        }
      }
    } catch {}
    window.location.href = targetUrl;
  };

  // ── 1. Passive GraphQL Ad Sniffer (Zero response mutation, catches Sponsored IDs) ──
  const knownSponsoredIds = new Set();

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__bfIsGraphql = typeof url === 'string' && url.includes('/api/graphql');
      return origOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      if (this.__bfIsGraphql) {
        this.addEventListener('load', function () {
          try {
            const txt = this.responseText;
            if (!txt || (!txt.includes('"SPONSORED"') && !txt.includes('"sponsored_data":{'))) {
              return;
            }
            const lines = txt.split('\n');
            for (const line of lines) {
              if (
                line.includes('"category":"SPONSORED"') ||
                (line.includes('"sponsored_data":{') && !line.includes('"sponsored_data":null'))
              ) {
                const postMatches = line.matchAll(/"post_id":"(\d{8,})"/g);
                for (const m of postMatches) knownSponsoredIds.add(m[1]);
                const adMatches = line.matchAll(/"ad_id":"(\d{6,})"/g);
                for (const m of adMatches) knownSponsoredIds.add(m[1]);
              }
            }
            scheduleScan();
          } catch {}
        });
      }
      return origSend.apply(this, args);
    };
  } catch {}

  // ── 2. External Link & Redirect-Shim Router (Always Default Browser) ───────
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

    for (const param of TRACKING_PARAMS) {
      parsed.searchParams.delete(param);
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
      invoke('open_external_url', { url: resolved.href })?.catch(() => {});
    }
  }

  document.addEventListener('click', handleAnchorEvent, true);
  document.addEventListener('auxclick', handleAnchorEvent, true);

  const nativeWindowOpen = window.open;
  window.open = function (url, ...rest) {
    if (typeof url === 'string' && url.trim() && url !== 'about:blank') {
      const resolved = unwrapFacebookUrl(url);
      if (resolved && !isInternalFacebookHost(resolved.hostname)) {
        invoke('open_external_url', { url: resolved.href })?.catch(() => {});
        return null;
      }
    }
    return nativeWindowOpen.call(this, url, ...rest);
  };

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'F11' && !e.repeat) {
        e.preventDefault();
        invoke('toggle_main_fullscreen')?.catch(() => {});
      }
    },
    true
  );

  // ── 3. Video Autoplay & Background Preload Blocker ─────────────────────────
  let lastUserGestureAt = 0;
  let lastClickedArea = null;

  function recordGesture(e) {
    if (!e.isTrusted) return;
    lastUserGestureAt = Date.now();
    const t = e.target;
    if (t && typeof t.closest === 'function') {
      lastClickedArea =
        t.closest('[data-bf-feed-item], [aria-posinset], [role="article"], [role="dialog"]') || t;
      const vid = t.tagName === 'VIDEO' ? t : lastClickedArea?.querySelector?.('video');
      if (vid) vid.dataset.bfAllowed = '1';
    }
  }

  document.addEventListener('pointerdown', recordGesture, true);
  document.addEventListener('mousedown', recordGesture, true);
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.isTrusted && (e.key === ' ' || e.key === 'Enter')) {
        lastUserGestureAt = Date.now();
      }
    },
    true
  );

  const nativeMediaPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (this.tagName === 'VIDEO' && cfg.blockAutoplay) {
      const recentGesture = Date.now() - lastUserGestureAt < 1600;
      const allowedByClick =
        recentGesture &&
        (!lastClickedArea ||
          lastClickedArea.contains?.(this) ||
          this.closest?.('[role="dialog"]') !== null);

      if (this.dataset.bfAllowed !== '1' && !allowedByClick) {
        try {
          this.preload = 'none';
          this.autoplay = false;
          this.pause();
        } catch {}
        return Promise.resolve();
      }
      this.dataset.bfAllowed = '1';
    }
    return nativeMediaPlay.apply(this, args);
  };

  // ── 4. Clean Native CSS & 1/2/3-Column Grid (Zero Body Overflow Hacks!) ────
  function isLoginOrCheckpoint() {
    return (
      location.pathname.startsWith('/login') ||
      location.pathname.startsWith('/checkpoint') ||
      location.pathname.startsWith('/recover') ||
      !!document.getElementById('login_form')
    );
  }

  function isHomeFeedPage() {
    const p = location.pathname;
    return (p === '/' || p === '') && !location.hostname.includes('messenger.com') && !isLoginOrCheckpoint();
  }

  function currentRouteKey() {
    const p = location.pathname;
    if (location.hostname.includes('messenger.com') || p.startsWith('/messages')) return 'messenger';
    if (p.startsWith('/notifications')) return 'notifications';
    if (p.startsWith('/friends')) return 'friends';
    if (p.startsWith('/groups')) return 'groups';
    if (p.startsWith('/marketplace')) return 'marketplace';
    if (p.startsWith('/saved')) return 'saved';
    if (p === '/me' || p === '/me/' || p.startsWith('/profile')) return 'profile';
    if ((p === '/' || p === '') && location.search.includes('sk=h_chr')) return 'recent';
    if (p === '/' || p === '') return 'home';
    return '';
  }

  function syncDataAttributes() {
    const root = document.documentElement;
    if (!root) return;
    const loggedInApp = !isLoginOrCheckpoint();
    const cols = Math.min(3, Math.max(1, Number(cfg.feedColumns) || 1));

    root.setAttribute('data-bf-shell', loggedInApp ? '1' : '0');
    root.setAttribute('data-bf-home', isHomeFeedPage() ? '1' : '0');
    root.setAttribute('data-bf-cols', String(cols));
    root.setAttribute('data-bf-ads', cfg.blockAds ? '1' : '0');
    root.setAttribute('data-bf-suggested', cfg.hideSuggested ? '1' : '0');
    root.setAttribute('data-bf-reels', cfg.hideReels ? '1' : '0');
    root.setAttribute('data-bf-stories', cfg.hideStories ? '1' : '0');
  }

  function injectStyles() {
    if (document.getElementById('bf-content-style')) return;
    const style = document.createElement('style');
    style.id = 'bf-content-style';
    style.textContent = `
      /* Slim native scrollbars without touching body overflow! */
      ::-webkit-scrollbar { width: 7px; height: 7px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(140, 146, 158, 0.36); border-radius: 99px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(140, 146, 158, 0.62); }

      /* Hide redundant Facebook top web navbar cleanly (keep in DOM offscreen for SPA links) */
      html[data-bf-shell="1"] {
        --header-height: 0px !important;
      }
      html[data-bf-shell="1"] div[role="banner"] {
        position: fixed !important;
        top: -200px !important;
        height: 0px !important;
        overflow: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }

      /* Clean Home layout: hide duplicate left web bookmarks, right rail promos, and floating chat fab */
      html[data-bf-home="1"] [role="navigation"],
      html[data-bf-home="1"] [role="complementary"],
      html[data-bf-home="1"] [data-pagelet="RightRail"],
      html[data-bf-home="1"] [aria-label="New message"] {
        display: none !important;
      }

      /* Ad & Clutter Hiding */
      html[data-bf-ads="1"] [data-bf-hidden="ad"] { display: none !important; }
      html[data-bf-suggested="1"] [data-bf-hidden="suggested"] { display: none !important; }
      html[data-bf-reels="1"] [data-bf-hidden="reels"] { display: none !important; }

      html[data-bf-ads="1"] [aria-label="Sponsored"],
      html[data-bf-ads="1"] [aria-label="May Sponsor"],
      html[data-bf-ads="1"] a[href*="/ads/about"],
      html[data-bf-ads="1"] [data-pagelet="RightRail"] {
        display: none !important;
      }

      html[data-bf-reels="1"] a[href="/reel/"],
      html[data-bf-reels="1"] a[href*="/reels/"],
      html[data-bf-reels="1"] [aria-label="Reels"][role="region"],
      html[data-bf-reels="1"] [aria-label="Reels and short videos"] {
        display: none !important;
      }

      html[data-bf-stories="1"] [aria-label="Stories"][role="region"],
      html[data-bf-stories="1"] [data-pagelet="Stories"] {
        display: none !important;
      }

      /* Reduce expensive GPU backdrop blurs */
      [role="dialog"], [data-pagelet] {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }

      /* ── Multi-Column Post Grid (2 Columns & 3 Columns) on Home Feed ── */
      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-anc="1"],
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-anc="1"] {
        width: 100% !important;
        max-width: 100% !important;
        box-sizing: border-box !important;
      }

      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"] {
        display: grid !important;
        grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
        gap: 16px !important;
        align-items: start !important;
        width: 100% !important;
        max-width: 1280px !important;
        margin: 0 auto !important;
        padding: 0 16px !important;
        box-sizing: border-box !important;
      }

      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] {
        display: grid !important;
        grid-template-columns: repeat(3, minmax(0, 1fr)) !important;
        gap: 16px !important;
        align-items: start !important;
        width: 100% !important;
        max-width: 1760px !important;
        margin: 0 auto !important;
        padding: 0 16px !important;
        box-sizing: border-box !important;
      }

      @media (max-width: 1100px) {
        html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] {
          grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
        }
      }
      @media (max-width: 720px) {
        html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"],
        html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] {
          grid-template-columns: minmax(0, 1fr) !important;
        }
      }

      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"] > *,
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] > * {
        min-width: 0 !important;
        width: 100% !important;
        max-width: 100% !important;
        margin-left: 0 !important;
        margin-right: 0 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── 5. Universal Feed List Discovery & 4-Layer Ad Shield ───────────────────
  function lowestCommonAncestor(nodes, stopBoundary) {
    if (nodes.length < 2) return null;
    const firstChain = [];
    let cur = nodes[0];
    while (cur && cur !== stopBoundary && cur !== document.body) {
      firstChain.push(cur);
      cur = cur.parentElement;
    }
    if (stopBoundary) firstChain.push(stopBoundary);

    for (const candidate of firstChain) {
      if (nodes.every((n) => candidate !== n && candidate.contains(n))) {
        return candidate;
      }
    }
    return null;
  }

  function locateFeedListContainer() {
    const main = document.querySelector('[role="main"]');
    if (!main) return null;

    // 1. Explicit role="feed" if present
    const explicit = main.querySelector('[role="feed"]');
    if (explicit && explicit.children.length >= 2) return explicit;

    // 2. Sibling container after the accessible "News Feed posts" h3 heading
    const headings = main.querySelectorAll('h3');
    for (const h3 of headings) {
      const next = h3.nextElementSibling;
      if (next && next.tagName === 'DIV' && next.children.length >= 2) {
        return next;
      }
      const pNext = h3.parentElement?.nextElementSibling;
      if (pNext && pNext.tagName === 'DIV' && pNext.children.length >= 2) {
        return pNext;
      }
    }

    // 3. Lowest Common Ancestor of post cards ([aria-posinset], FeedUnit, or top-level post articles/headers)
    let cards = Array.from(main.querySelectorAll('div[aria-posinset], [data-pagelet^="FeedUnit"]'));
    if (cards.length < 2) {
      cards = Array.from(main.querySelectorAll('[role="article"]')).filter(
        (el) => !el.parentElement?.closest('[role="article"], [role="dialog"]')
      );
    }
    if (cards.length < 2) {
      cards = Array.from(main.querySelectorAll('h4')).filter(
        (el) => !el.closest('[role="dialog"], [role="navigation"], [role="complementary"]')
      );
    }

    if (cards.length >= 2) {
      const sample = cards.slice(0, 4);
      const lca = lowestCommonAncestor(sample, main);
      if (lca && lca !== main && lca.children.length >= 2) {
        return lca;
      }
    }
    return null;
  }

  function tagFeedAncestors(feedEl) {
    if (!feedEl) return;
    if (feedEl.getAttribute('data-bf-feed-list') !== '1') {
      document.querySelectorAll('[data-bf-feed-list="1"]').forEach((el) => el.removeAttribute('data-bf-feed-list'));
      document.querySelectorAll('[data-bf-feed-anc="1"]').forEach((el) => el.removeAttribute('data-bf-feed-anc'));
      feedEl.setAttribute('data-bf-feed-list', '1');
    }
    const main = document.querySelector('[role="main"]');
    let p = feedEl.parentElement;
    let guard = 0;
    while (p && p !== document.body && guard++ < 18) {
      p.setAttribute('data-bf-feed-anc', '1');
      if (p === main) break;
      p = p.parentElement;
    }
  }

  function checkRelayPropObject(obj) {
    if (!obj || typeof obj !== 'object') return null;

    if (
      (obj.sponsored_data && typeof obj.sponsored_data === 'object') ||
      obj.is_sponsored === true ||
      obj.category === 'SPONSORED' ||
      (typeof obj.ad_id === 'string' && obj.ad_id.length > 0) ||
      (typeof obj.adid === 'string' && obj.adid.length > 0)
    ) {
      return 'ad';
    }

    if (typeof obj.post_id === 'string' && knownSponsoredIds.has(obj.post_id)) {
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

  function inspectReactPropsDeep(unit) {
    const sampleNodes = [unit];
    const descendants = unit.querySelectorAll('div, span, a, h4');
    for (let i = 0; i < descendants.length && i < 42; i++) {
      sampleNodes.push(descendants[i]);
    }

    const seenFibers = new Set();
    for (const domNode of sampleNodes) {
      const keys = Object.keys(domNode);
      for (let kIdx = 0; kIdx < keys.length; kIdx++) {
        const key = keys[kIdx];
        if (key.startsWith('__reactProps$')) {
          const props = domNode[key];
          if (props && typeof props === 'object') {
            const hit =
              checkRelayPropObject(props) ||
              checkRelayPropObject(props.story) ||
              checkRelayPropObject(props.node) ||
              checkRelayPropObject(props.feedEdge) ||
              checkRelayPropObject(props.unit);
            if (hit) return hit;
          }
        } else if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
          let fib = domNode[key];
          for (let up = 0; up < 7 && fib; up++, fib = fib.return) {
            if (seenFibers.has(fib)) break;
            seenFibers.add(fib);
            const p = fib.memoizedProps;
            if (p && typeof p === 'object') {
              const hit =
                checkRelayPropObject(p) ||
                checkRelayPropObject(p.story) ||
                checkRelayPropObject(p.node) ||
                checkRelayPropObject(p.feedEdge) ||
                checkRelayPropObject(p.unit);
              if (hit) return hit;
            }
          }
        }
      }
    }
    return null;
  }

  function inspectDomAdSignals(unit, onHome) {
    if (
      unit.querySelector(
        '[aria-label="Sponsored"], [aria-label="May Sponsor"], a[href*="/ads/about"], a[href*="ad_id="], a[href*="/ads/preferences"]'
      )
    ) {
      return 'ad';
    }

    // Check GraphQL-sniffed Sponsored post IDs in links
    if (knownSponsoredIds.size > 0) {
      const anchors = unit.querySelectorAll('a[href]');
      for (let i = 0; i < anchors.length && i < 20; i++) {
        const href = anchors[i].getAttribute('href') || '';
        for (const id of knownSponsoredIds) {
          if (href.includes(id)) return 'ad';
        }
      }
    }

    // Check aria-labelledby & SVG <use> references
    const labelled = unit.querySelectorAll('[aria-labelledby], use');
    for (let i = 0; i < labelled.length && i < 16; i++) {
      const el = labelled[i];
      if (el.tagName === 'use' || el.tagName === 'USE') {
        const ref = el.getAttribute('href') || el.getAttribute('xlink:href') || '';
        if (ref.startsWith('#')) {
          const targetTxt = (document.getElementById(ref.slice(1))?.textContent || '').trim();
          if (/^(Sponsored|May Sponsor)$/i.test(targetTxt)) return 'ad';
        }
      } else {
        const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/);
        for (const id of ids) {
          if (!id) continue;
          const targetTxt = (document.getElementById(id)?.textContent || '').trim();
          if (/^(Sponsored|May Sponsor)$/i.test(targetTxt)) return 'ad';
        }
      }
    }

    // Check short subtitle links near header (stripping zero-width obfuscation chars)
    const headerLinks = unit.querySelectorAll('a[role="link"], span[dir="auto"]');
    for (let i = 0; i < headerLinks.length && i < 24; i++) {
      const el = headerLinks[i];
      if (el.getAttribute('aria-hidden') === 'true') continue;
      const clean = (el.textContent || '').replace(/[\u200B-\u200F\uFEFF]/g, '').trim();
      if (clean === 'Sponsored' || clean === 'May Sponsor' || clean === 'Paid partnership') {
        return 'ad';
      }
    }

    const headText = (unit.textContent || '').slice(0, 400);
    if (!headText || headText.length < 20) return null;
    if (/\bPaid partnership\b/i.test(headText)) return 'ad';

    if (onHome) {
      if (
        headText.includes('Suggested for you') ||
        headText.includes('Mungkahi para sa iyo') ||
        headText.includes('People You May Know') ||
        headText.includes('Mga Taong Baka Kilala Mo') ||
        headText.includes('Groups You Might Like')
      ) {
        return 'suggested';
      }
      if (headText.includes('Reels and short videos')) {
        return 'reels';
      }
    }
    return null;
  }

  function processPostUnit(rawUnit) {
    if (!rawUnit || rawUnit.nodeType !== 1) return;
    // Promote to direct child of feed-list if inside one so multi-column grid cells collapse cleanly
    const unit = rawUnit.closest('[data-bf-feed-list="1"] > *') || rawUnit;
    if (unit.dataset.bfChecked === 'done') return;

    unit.setAttribute('data-bf-feed-item', '1');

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
    const verdict = inspectReactPropsDeep(unit) || inspectDomAdSignals(unit, onHome);

    if (verdict === 'ad') {
      unit.setAttribute('data-bf-hidden', 'ad');
      unit.dataset.bfChecked = 'done';
      blockedCount++;
      pushRouteAndStats();
      return;
    }
    if (verdict === 'suggested' && onHome) {
      unit.setAttribute('data-bf-hidden', 'suggested');
      unit.dataset.bfChecked = 'done';
      blockedCount++;
      pushRouteAndStats();
      return;
    }
    if (verdict === 'reels' && onHome) {
      unit.setAttribute('data-bf-hidden', 'reels');
      unit.dataset.bfChecked = 'done';
      blockedCount++;
      pushRouteAndStats();
      return;
    }

    if ((unit.textContent || '').length > 45) {
      unit.dataset.bfChecked = 'done';
    } else if (!unit.dataset.bfHydrateObs) {
      unit.dataset.bfHydrateObs = '1';
      let tries = 0;
      const obs = new MutationObserver(() => {
        tries++;
        processPostUnit(unit);
        if (unit.dataset.bfChecked === 'done' || tries >= 5) obs.disconnect();
      });
      obs.observe(unit, { childList: true, subtree: true });
      setTimeout(() => obs.disconnect(), 6000);
    }
  }

  let watchedFeedEl = null;
  let feedListObserver = null;
  let scanQueued = false;

  function scheduleScan() {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      locateAndScanFeed();
    }, 220);
  }

  function locateAndScanFeed() {
    injectStyles();
    syncDataAttributes();

    const feedEl = locateFeedListContainer();
    if (feedEl) {
      tagFeedAncestors(feedEl);
      if (feedEl !== watchedFeedEl) {
        if (feedListObserver) feedListObserver.disconnect();
        watchedFeedEl = feedEl;
        feedListObserver = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const added of m.addedNodes) {
              if (added.nodeType === 1) processPostUnit(added);
            }
          }
        });
        feedListObserver.observe(feedEl, { childList: true, subtree: false });
      }
      Array.from(feedEl.children).forEach(processPostUnit);
    }

    // Also scan any standalone post units even if feedEl wasn't resolved yet
    const main = document.querySelector('[role="main"]');
    if (main) {
      main
        .querySelectorAll(
          'div[aria-posinset]:not([data-bf-checked="done"]), [data-pagelet^="FeedUnit"]:not([data-bf-checked="done"])'
        )
        .forEach(processPostUnit);
    }
  }

  function pushRouteAndStats() {
    invoke('report_stats', {
      adsBlocked: blockedCount,
      routeKey: currentRouteKey(),
    })?.catch(() => {});
  }

  // ── 6. Calm Periodic Lifecycle (Zero Body Subtree Observer, Native Scroll!) ─
  let lastUrl = location.href;

  function heartbeat() {
    if (document.hidden) return;
    if (!document.getElementById('bf-content-style')) injectStyles();

    if (location.href !== lastUrl) {
      lastUrl = location.href;
      syncDataAttributes();
      pushRouteAndStats();
    } else if (!document.documentElement.hasAttribute('data-bf-shell')) {
      syncDataAttributes();
    }

    locateAndScanFeed();

    // Pause offscreen videos cleanly to save potato CPU/GPU
    document.querySelectorAll('video').forEach((v) => {
      if (v.paused) return;
      const r = v.getBoundingClientRect();
      if (r.bottom < -700 || r.top > window.innerHeight + 700) {
        try { v.pause(); } catch {}
      }
    });
  }

  function boot() {
    injectStyles();
    syncDataAttributes();
    locateAndScanFeed();
    pushRouteAndStats();
    setInterval(heartbeat, 800);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
