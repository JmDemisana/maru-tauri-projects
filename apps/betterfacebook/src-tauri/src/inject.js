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

  // ── 1. Passive GraphQL Ad Sniffer (Zero response mutation) ─────────────────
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
                for (const m of line.matchAll(/"post_id":"(\d{8,})"/g)) knownSponsoredIds.add(m[1]);
                for (const m of line.matchAll(/"ad_id":"(\d{6,})"/g)) knownSponsoredIds.add(m[1]);
              }
            }
            scheduleScan();
          } catch {}
        });
      }
      return origSend.apply(this, args);
    };
  } catch {}

  // ── 2. External Link & Redirect-Shim Router ────────────────────────────────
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
    const isShimHost = host === 'l.facebook.com' || hHost(host);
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

  function hHost(host) {
    return host === 'lm.facebook.com';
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

  // ── 3. Video Autoplay & Preload Blocker ────────────────────────────────────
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

  // ── 4. Clean Native CSS & True 1/2/3-Column Post Grid ──────────────────────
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
      ::-webkit-scrollbar { width: 7px; height: 7px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(140, 146, 158, 0.36); border-radius: 99px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(140, 146, 158, 0.62); }

      /* Hide redundant Facebook top web navbar cleanly (keep offscreen for SPA links) */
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
      html[data-bf-ads="1"] [data-ad-rendering-role="sponsored_content"],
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
      html[data-bf-stories="1"] [data-pagelet="Stories"],
      html[data-bf-stories="1"] [data-bf-stories-box="1"] {
        display: none !important;
      }

      [role="dialog"], [data-pagelet] {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }

      /* ── Multi-Column Post Grid (2 Columns & 3 Columns) on Home Feed ── */
      /* Unlock ancestor column widths ONLY up to main, while keeping Composer & Stories capped at 680px! */
      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-anc="1"],
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-anc="1"] {
        width: 100% !important;
        max-width: 100% !important;
        box-sizing: border-box !important;
      }

      /* Composer & Stories above the feed stay centered at Facebook's exact 680px native width */
      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-top-bar="1"],
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-top-bar="1"] {
        width: 100% !important;
        max-width: 680px !important;
        margin-left: auto !important;
        margin-right: auto !important;
      }

      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"] {
        display: grid !important;
        grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
        gap: 16px !important;
        align-items: start !important;
        width: 100% !important;
        max-width: 1380px !important;
        margin: 0 auto !important;
        padding: 0 18px !important;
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
        padding: 0 18px !important;
        box-sizing: border-box !important;
      }

      @media (max-width: 1120px) {
        html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] {
          grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
        }
      }
      @media (max-width: 740px) {
        html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"],
        html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] {
          grid-template-columns: minmax(0, 1fr) !important;
        }
      }

      /* Each post cell inside the grid */
      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"] > *,
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] > * {
        min-width: 0 !important;
        width: 100% !important;
        max-width: 100% !important;
        margin-left: 0 !important;
        margin-right: 0 !important;
        overflow: hidden !important;
      }

      /* Full-span items (Composer, Stories, or 0px infinite-scroll sentinels inside feedList) */
      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"] > [data-bf-full-span="1"],
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] > [data-bf-full-span="1"] {
        grid-column: 1 / -1 !important;
        max-width: 680px !important;
        justify-self: center !important;
        overflow: visible !important;
      }
      html[data-bf-home="1"][data-bf-cols="2"] [data-bf-feed-list="1"] > [data-bf-sentinel="1"],
      html[data-bf-home="1"][data-bf-cols="3"] [data-bf-feed-list="1"] > [data-bf-sentinel="1"] {
        grid-column: 1 / -1 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── 5. Precise Post-Only Feed Container Discovery & Ad/Reels Blocker ───────
  function isStoriesOrComposerNode(el) {
    if (!el || el.nodeType !== 1) return false;
    if (
      el.querySelector(
        '[aria-label="Stories"], [data-pagelet="Stories"], a[href*="/stories/create"], [aria-label*="Create story"]'
      )
    ) {
      return true;
    }
    const txt = (el.textContent || '').slice(0, 220);
    if (txt.includes('Create story') || txt.includes("What's on your mind")) {
      // Make sure it's not a huge ancestor holding the entire feed
      if (el.querySelectorAll('[data-ad-rendering-role="profile_name"]').length === 0) {
        return true;
      }
    }
    return false;
  }

  function isReelsTrayNode(el) {
    if (!el || el.nodeType !== 1) return false;
    // Never mistake an ancestor holding regular posts for a standalone Reels box
    if (el.querySelectorAll('[data-ad-rendering-role="story_message"]').length >= 2) {
      return false;
    }
    const reelLinks = el.querySelectorAll('a[href*="/reel/"]');
    if (reelLinks.length >= 2) return true;

    const headings = el.querySelectorAll('h2, h3, span[dir="auto"]');
    for (let i = 0; i < headings.length && i < 12; i++) {
      const t = (headings[i].textContent || '').trim();
      if (t === 'Reels' || t === 'Reels and short videos') {
        if (reelLinks.length >= 1) return true;
      }
    }
    return false;
  }

  function lowestCommonAncestor(nodes, stopBoundary) {
    if (nodes.length < 2) return null;
    const chain = [];
    let cur = nodes[0];
    while (cur && cur !== stopBoundary && cur !== document.body) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    if (stopBoundary) chain.push(stopBoundary);

    for (const candidate of chain) {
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

    // 2. ONLY match an <h3> if its text specifically announces Feed Posts (NEVER "Stories" or "Reels"!)
    const headings = main.querySelectorAll('h3');
    for (const h3 of headings) {
      const label = (h3.textContent || '').trim();
      if (/feed posts|news feed|mga post/i.test(label) && !/stories|reels/i.test(label)) {
        const next = h3.nextElementSibling;
        if (next && next.tagName === 'DIV' && next.children.length >= 2) return next;
        const pNext = h3.parentElement?.nextElementSibling;
        if (pNext && pNext.tagName === 'DIV' && pNext.children.length >= 2) return pNext;
      }
    }

    // 3. Mathematical LCA of real post markers (strictly excluding Stories, Reels, Comments, and Dialogs!)
    const postMarkers = Array.from(
      main.querySelectorAll(
        '[data-ad-rendering-role="profile_name"], [data-ad-comet-preview="message"], [data-ad-rendering-role="story_message"], div[aria-posinset], [data-pagelet^="FeedUnit"], h4'
      )
    ).filter((el) => {
      if (el.closest('[role="dialog"], [role="navigation"], [role="complementary"], [aria-label="Stories"], ul')) {
        return false;
      }
      if (el.closest('a[href*="/stories/"], a[href*="/reel/"]')) return false;
      if (isStoriesOrComposerNode(el)) return false;
      if (el.parentElement?.closest('[role="article"]')) {
        const outer = el.closest('[role="article"]');
        if (outer?.parentElement?.closest('[role="article"]')) return false;
      }
      return true;
    });

    if (postMarkers.length >= 2) {
      // Pick markers from distinct posts (at least 180px vertical or different post trees)
      const distinct = [postMarkers[0]];
      for (let i = 1; i < postMarkers.length && distinct.length < 5; i++) {
        const cand = postMarkers[i];
        if (!distinct.some((prev) => prev.contains(cand) || cand.contains(prev))) {
          distinct.push(cand);
        }
      }

      if (distinct.length >= 2) {
        const lca = lowestCommonAncestor(distinct, main);
        if (lca && lca !== document.body && lca.children.length >= 2) {
          // Verify lca is not a tiny inner box inside a single post
          if (!lca.hasAttribute('data-ad-rendering-role')) {
            return lca;
          }
        }
      }
    }

    return null;
  }

  function tagFeedAndTopBars(feedEl) {
    if (!feedEl) return;
    const main = document.querySelector('[role="main"]');
    if (!main) return;

    if (feedEl.getAttribute('data-bf-feed-list') !== '1') {
      document
        .querySelectorAll('[data-bf-feed-list], [data-bf-feed-anc], [data-bf-top-bar]')
        .forEach((el) => {
          el.removeAttribute('data-bf-feed-list');
          el.removeAttribute('data-bf-feed-anc');
          el.removeAttribute('data-bf-top-bar');
        });
      feedEl.setAttribute('data-bf-feed-list', '1');
    }

    let child = feedEl;
    let parent = feedEl.parentElement;
    let guard = 0;
    while (parent && parent !== document.body && guard++ < 18) {
      parent.setAttribute('data-bf-feed-anc', '1');
      // Any sibling of the feed branch (like Composer & Stories above the feed!) keeps native 680px width!
      for (const sib of parent.children) {
        if (sib !== child && !sib.contains(feedEl)) {
          sib.setAttribute('data-bf-top-bar', '1');
          if (sib.querySelector('a[href*="/stories/create"], [aria-label*="Create story"]')) {
            sib.setAttribute('data-bf-stories-box', '1');
          }
        }
      }
      if (parent === main) break;
      child = parent;
      parent = parent.parentElement;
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
    for (let i = 0; i < descendants.length && i < 65; i++) {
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
          for (let up = 0; up < 9 && fib; up++, fib = fib.return) {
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
    // 1. Direct Meta ad-rendering-role & ad link attributes
    if (
      unit.querySelector(
        '[data-ad-rendering-role="sponsored_content"], [data-ad-rendering-role^="cta"], [aria-label="Sponsored"], [aria-label="May Sponsor"], a[href*="/ads/about"], a[href*="ad_id="], a[href*="/ads/preferences"]'
      )
    ) {
      return 'ad';
    }

    // 2. Reels carousel unit check
    if (isReelsTrayNode(unit)) {
      return 'reels';
    }

    // 3. GraphQL-sniffed Sponsored post IDs
    if (knownSponsoredIds.size > 0) {
      const anchors = unit.querySelectorAll('a[href]');
      for (let i = 0; i < anchors.length && i < 24; i++) {
        const href = anchors[i].getAttribute('href') || '';
        for (const id of knownSponsoredIds) {
          if (href.includes(id)) return 'ad';
        }
      }
    }

    // 4. aria-labelledby & SVG <use> references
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

    // 5. Subtitle text check
    const headerLinks = unit.querySelectorAll('a[role="link"], span[dir="auto"]');
    for (let i = 0; i < headerLinks.length && i < 28; i++) {
      const el = headerLinks[i];
      if (el.getAttribute('aria-hidden') === 'true') continue;
      const clean = (el.textContent || '').replace(/[\u200B-\u200F\uFEFF]/g, '').trim();
      if (clean === 'Sponsored' || clean === 'May Sponsor' || clean === 'Paid partnership') {
        return 'ad';
      }
    }

    const headText = (unit.textContent || '').slice(0, 420);
    if (!headText || headText.length < 15) return null;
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
    }
    return null;
  }

  function processPostUnit(rawUnit) {
    if (!rawUnit || rawUnit.nodeType !== 1) return;
    const unit = rawUnit.closest('[data-bf-feed-list="1"] > *') || rawUnit;
    if (unit.dataset.bfChecked === 'done') return;

    // Keep Composer & Stories full-span 680px centered if they ever live inside feedList
    if (isStoriesOrComposerNode(unit)) {
      unit.setAttribute('data-bf-full-span', '1');
      if (unit.querySelector('a[href*="/stories/create"], [aria-label*="Create story"]')) {
        unit.setAttribute('data-bf-stories-box', '1');
      }
      unit.dataset.bfChecked = 'done';
      return;
    }

    // Tag 0px / empty infinite-scroll sentinel divs so they don't occupy a grid column cell
    const textLen = (unit.textContent || '').trim().length;
    if (textLen === 0 && !unit.querySelector('img, video, svg')) {
      unit.setAttribute('data-bf-sentinel', '1');
    } else {
      unit.removeAttribute('data-bf-sentinel');
    }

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
    const verdict = inspectDomAdSignals(unit, onHome) || inspectReactPropsDeep(unit);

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

    if (textLen > 45) {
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

  function sweepStandaloneReelsAndAds() {
    const main = document.querySelector('[role="main"]');
    if (!main) return;

    // Catch standalone Reels trays even if Facebook renders them above feedList!
    if (isHomeFeedPage()) {
      const reelLinks = main.querySelectorAll('a[href*="/reel/"]:not([data-bf-reel-seen])');
      reelLinks.forEach((a) => {
        a.dataset.bfReelSeen = '1';
        let box = a.parentElement;
        let depth = 0;
        while (box && box !== main && depth++ < 14) {
          if (
            box.parentElement?.getAttribute('data-bf-feed-list') === '1' ||
            box.getAttribute('data-bf-top-bar') === '1'
          ) {
            if (isReelsTrayNode(box) && !box.hasAttribute('data-bf-hidden')) {
              box.setAttribute('data-bf-hidden', 'reels');
              blockedCount++;
              pushRouteAndStats();
            }
            break;
          }
          box = box.parentElement;
        }
      });
    }

    // Catch any [data-ad-rendering-role^="cta"] or sponsored_content outside feedList
    main
      .querySelectorAll(
        '[data-ad-rendering-role^="cta"]:not([data-bf-cta-seen]), [data-ad-rendering-role="sponsored_content"]:not([data-bf-cta-seen])'
      )
      .forEach((node) => {
        node.dataset.bfCtaSeen = '1';
        const outer =
          node.closest('[data-bf-feed-list="1"] > *, div[data-virtualized], div[aria-posinset]') ||
          node.closest('[role="article"]');
        if (outer && !outer.hasAttribute('data-bf-hidden')) {
          outer.setAttribute('data-bf-hidden', 'ad');
          outer.dataset.bfChecked = 'done';
          blockedCount++;
          pushRouteAndStats();
        }
      });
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
    }, 200);
  }

  function locateAndScanFeed() {
    injectStyles();
    syncDataAttributes();

    const feedEl = locateFeedListContainer();
    if (feedEl) {
      tagFeedAndTopBars(feedEl);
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

    sweepStandaloneReelsAndAds();
  }

  function pushRouteAndStats() {
    const htmlCls = document.documentElement?.className || '';
    const isLight = htmlCls.includes('__fb-light-mode');
    invoke('report_stats', {
      adsBlocked: blockedCount,
      routeKey: currentRouteKey(),
      isLight,
    })?.catch(() => {});
  }

  // ── 6. Calm Periodic Lifecycle ─────────────────────────────────────────────
  let lastUrl = location.href;

  function heartbeat() {
    if (document.hidden) return;
    if (!document.getElementById('bf-content-style')) injectStyles();

    if (location.href !== lastUrl) {
      lastUrl = location.href;
      watchedFeedEl = null;
      syncDataAttributes();
      pushRouteAndStats();
    } else if (!document.documentElement.hasAttribute('data-bf-shell')) {
      syncDataAttributes();
    }

    locateAndScanFeed();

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
