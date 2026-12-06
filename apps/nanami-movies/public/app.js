import {
  fetchCatalog,
  fetchDetails,
  searchCatalog,
  findSources,
  findSubtitles,
  findIntroSegments,
  detectMultiEpisodeCoverage,
  detectSingleSlotRemap,
  detectBestMultiEpisodeCoverage,
  formatCoverageTitle,
  buildEpisodeCardGroups,
  getCachedSeasonCoverages,
  getCachedSeasonGroups,
  getCachedCoverageForFile,
  getCachedCoverageForAnchor,
  getSetNumberForAnchor,
  resolveSeasonEpisodeGroups,
  resolveNextEpisode,
  resolvePrevEpisode,
  streamQuality,
  streamMagnet,
  streamDedupKey,
  streamDetailSummary,
  simklStartPin,
  simklPollPin,
  simklProfile,
  simklMarkWatched,
  simklAddWatchlist,
} from "./api.js";

const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);
const listen = (ev, cb) => window.__TAURI__.event.listen(ev, cb);

const HOME_FILTERS = [
  "All", "Movies", "TV Shows", "Cartoons", "Action", "Comedy",
  "Sci-Fi", "Thriller", "Horror", "Drama", "Crime", "Romance", "Family",
];

const LIST_TABS = [
  { id: "watching", label: "Watching" },
  { id: "plantowatch", label: "Plan to Watch" },
  { id: "completed", label: "Completed" },
  { id: "hold", label: "On Hold" },
  { id: "dropped", label: "Dropped" },
];

const state = {
  tab: "home",
  detailStack: [],
  homeFilter: "All",
  homeCache: new Map(),
  listSubTab: "watching",
  searchQuery: "",
  searchResults: [],
  searching: false,

  // Persisted library & settings
  saved: {},       // refKey -> { title, status, rating, updatedAt }
  progress: {},    // key -> { refKey, kind, imdbId, season, episode, position, duration, completed, updatedAt, title, poster }
  settings: {
    preferredQuality: "1080p",
    completionPct: 90,
    autoplay: true,
    autoSkipIntro: false,
    subScale: 1.0,
    subBlackFill: true,
    videoFit: "fit",
    railExpanded: false,
  },
  simkl: { token: null, username: null },
  downloads: [],
  appVersion: "1.0.0",

  // Playback state
  player: {
    active: false,
    minimized: false,
    fullscreen: false,
    drawerOpen: true,
    title: null,
    episode: null,
    offlinePath: null,
    sources: [],
    selectedSource: null,
    sourceIdx: 0,
    torrentId: null,
    coverage: null,
    segments: [],
    extSubs: [],
    dismissedPartPrompt: false,
    nextCountdown: null,
    nextTimer: null,
    loadingText: "",
    loadingSub: "",
    errorText: null,
    mpv: {
      ready: false,
      position: 0,
      duration: 0,
      buffered: 0,
      paused: false,
      buffering: false,
      eof: false,
      volume: 100,
      muted: false,
      speed: 1.0,
      audioTracks: [],
      subTracks: [],
    },
    lastSavedPartIdx: -1,
    statsInterval: null,
  },
};

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtTime(sec) {
  const t = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function toast(msg) {
  const root = $("toast-root");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function progressKey(refKey, season, episode) {
  return `${refKey}/${season ?? "movie"}/${episode ?? "movie"}`;
}

function slotResumeKey(refKey, season, episode) {
  return `slot/${refKey}/${season ?? "movie"}/${episode ?? "movie"}`;
}

function getResumeSeconds(refKey, episode) {
  if (episode) {
    const slot = state.progress[slotResumeKey(refKey, episode.season, episode.episode)];
    if (slot && !slot.completed && slot.position >= 5) return slot.position;
  }
  const prev = state.progress[progressKey(refKey, episode?.season, episode?.episode)];
  return prev && !prev.completed && prev.position >= 5 ? prev.position : 0;
}

async function saveStore(key, value) {
  try {
    await invoke("store_set", { key, value });
  } catch (e) {
    console.warn("store_set failed", e);
  }
}

async function refreshDownloads() {
  try {
    state.downloads = await invoke("vault_list_downloads");
    const active = state.downloads.filter((d) => d.state === "DOWNLOADING" || d.state === "QUEUED").length;
    const badge = $("rail-dl-badge");
    if (active > 0) {
      badge.textContent = String(active);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
    if (state.tab === "downloads" && state.detailStack.length === 0) renderCurrentView();
  } catch {}
}

// ============================================================================
// Native libmpv HWND Synchronization
// ============================================================================
let lastRectKey = "";
async function syncMpvRect(force = false) {
  const p = state.player;
  const modalOpen = !$("modal-root").classList.contains("hidden");
  if (!p.active || modalOpen) {
    if (lastRectKey !== "hidden" || force) {
      lastRectKey = "hidden";
      await invoke("mpv_set_rect", { rect: { x: 0, y: 0, width: 0, height: 0, visible: false } }).catch(() => {});
    }
    return;
  }
  const slot = p.minimized ? $("mini-video-slot") : $("video-slot");
  const statusShowing = !p.minimized && !$("video-status-layer").classList.contains("hidden");
  if (!slot || statusShowing) {
    if (lastRectKey !== "hidden" || force) {
      lastRectKey = "hidden";
      await invoke("mpv_set_rect", { rect: { x: 0, y: 0, width: 0, height: 0, visible: false } }).catch(() => {});
    }
    return;
  }
  const r = slot.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const rect = {
    x: Math.round(r.left * dpr),
    y: Math.round(r.top * dpr),
    width: Math.round(r.width * dpr),
    height: Math.round(r.height * dpr),
    visible: r.width > 10 && r.height > 10,
  };
  const key = `${rect.x},${rect.y},${rect.width},${rect.height},${rect.visible}`;
  if (key !== lastRectKey || force) {
    lastRectKey = key;
    await invoke("mpv_set_rect", { rect }).catch(() => {});
  }
}

function updateRailUI() {
  const rail = $("right-rail");
  rail.classList.toggle("expanded", !!state.settings.railExpanded);
  rail.classList.toggle("collapsed", !state.settings.railExpanded);
  document.querySelectorAll(".rail-btn[data-tab]").forEach((btn) => {
    btn.classList.toggle("active", state.detailStack.length === 0 && btn.dataset.tab === state.tab);
  });
  const chip = $("btn-account-chip");
  chip.classList.toggle("connected", !!state.simkl.token);
  $("account-chip-label").textContent = state.simkl.username ? `@${state.simkl.username}` : (state.simkl.token ? "SIMKL" : "Guest");
}

function updateTopbar() {
  const hasDetail = state.detailStack.length > 0;
  $("btn-back").classList.toggle("hidden", !hasDetail);
  $("brand-lockup").classList.toggle("hidden", hasDetail || state.tab !== "home");
  const pageTitle = $("page-title");
  if (hasDetail) {
    pageTitle.textContent = state.detailStack[state.detailStack.length - 1].title || "Details";
    pageTitle.classList.remove("hidden");
  } else if (state.tab !== "home") {
    const names = { list: "My List", downloads: "Downloads", search: "Search", settings: "Settings" };
    pageTitle.textContent = names[state.tab] || "";
    pageTitle.classList.remove("hidden");
  } else {
    pageTitle.classList.add("hidden");
  }
}

// ============================================================================
// Poster Card & Shelf Builders
// ============================================================================
function createPosterCard(title, opts = {}) {
  const card = document.createElement("div");
  card.className = "poster-card";
  const sub = opts.subtitleOverride ?? [
    title.kind === "SERIES" ? "Series" : "Movie",
    title.rating ? `★ ${title.rating.toFixed(1)}` : null,
    title.year ? String(title.year).slice(0, 4) : null,
  ].filter(Boolean).join(" • ");

  const progBar = opts.progressRatio > 0
    ? `<div class="poster-progress"><div style="width:${Math.min(100, Math.round(opts.progressRatio * 100))}%"></div></div>`
    : "";
  const watchedBadge = opts.watched ? `<div class="poster-badge-check" title="Watched">✓</div>` : "";
  const trashBtn = opts.onBulkDelete
    ? `<button class="poster-hover-trash" title="Delete all downloads for this title">🗑</button>`
    : "";

  card.innerHTML = `
    <div class="poster-thumb">
      ${title.poster ? `<img src="${esc(title.poster)}" loading="lazy" alt="" />` : ""}
      ${watchedBadge}
      ${trashBtn}
      ${progBar}
    </div>
    <div class="poster-name">${esc(title.title)}</div>
    <div class="poster-sub">${esc(sub)}</div>
  `;

  if (opts.onBulkDelete) {
    const btn = card.querySelector(".poster-hover-trash");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      opts.onBulkDelete();
    });
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      opts.onBulkDelete();
    });
  }

  card.addEventListener("click", () => {
    if (opts.onClick) opts.onClick(title);
    else openTitleDetail(title);
  });
  return card;
}

function createShelf(heading, items, onExploreAll = null) {
  if (!items || !items.length) return null;
  const sec = document.createElement("section");
  sec.className = "shelf";
  sec.innerHTML = `
    <div class="shelf-header">
      <h2 class="shelf-title">${esc(heading)}</h2>
      ${onExploreAll ? `<button class="shelf-link">Explore All ›</button>` : ""}
    </div>
    <div class="shelf-wrap">
      <button class="shelf-arrow left" title="Scroll left">‹</button>
      <div class="shelf-row"></div>
      <button class="shelf-arrow right" title="Scroll right">›</button>
    </div>
  `;
  const row = sec.querySelector(".shelf-row");
  for (const item of items) {
    const watched = isTitleWatched(item.refKey);
    row.appendChild(createPosterCard(item, { watched }));
  }
  sec.querySelector(".shelf-arrow.left").addEventListener("click", () => row.scrollBy({ left: -640, behavior: "smooth" }));
  sec.querySelector(".shelf-arrow.right").addEventListener("click", () => row.scrollBy({ left: 640, behavior: "smooth" }));
  if (onExploreAll) {
    sec.querySelector(".shelf-link").addEventListener("click", onExploreAll);
  }
  return sec;
}

function isTitleWatched(refKey) {
  if (state.saved[refKey]?.status === "completed") return true;
  return Object.values(state.progress).some((p) => p.refKey === refKey && p.season == null && p.completed);
}

// ============================================================================
// Views: Home, Detail, My List, Downloads, Search, Settings
// ============================================================================
async function renderHome(container) {
  container.innerHTML = "";
  const bar = document.createElement("div");
  bar.className = "chip-bar";
  for (const f of HOME_FILTERS) {
    const btn = document.createElement("button");
    btn.className = `chip ${state.homeFilter === f ? "active" : ""}`;
    btn.textContent = f;
    btn.addEventListener("click", () => {
      state.homeFilter = f;
      renderHome(container);
    });
    bar.appendChild(btn);
  }
  const surprise = document.createElement("button");
  surprise.className = "chip";
  surprise.textContent = "🎲 Surprise Me";
  surprise.addEventListener("click", () => {
    const cached = state.homeCache.get(state.homeFilter);
    const pool = cached ? cached.shelves.flatMap((s) => s.items) : [];
    if (pool.length) openTitleDetail(pool[Math.floor(Math.random() * pool.length)]);
  });
  bar.appendChild(surprise);
  container.appendChild(bar);

  const body = document.createElement("div");
  body.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Loading catalog…</div></div>`;
  container.appendChild(body);

  let data = state.homeCache.get(state.homeFilter);
  if (!data) {
    try {
      const f = state.homeFilter;
      const shelfSpecs =
        f === "Movies" ? [
          ["Popular Movies", "MOVIE", "top", null],
          ["Top Rated Movies", "MOVIE", "imdbRating", null],
          ["New Movies", "MOVIE", "year", null],
          ["Action Hits", "MOVIE", "top", "Action"],
          ["Sci-Fi & Adventure", "MOVIE", "top", "Sci-Fi"],
          ["Comedy Favorites", "MOVIE", "top", "Comedy"],
        ] : f === "TV Shows" ? [
          ["Popular TV Series", "SERIES", "top", null],
          ["Top Rated Series", "SERIES", "imdbRating", null],
          ["New Series", "SERIES", "year", null],
          ["Drama Series", "SERIES", "top", "Drama"],
          ["Sci-Fi Series", "SERIES", "top", "Sci-Fi"],
          ["Comedy Series", "SERIES", "top", "Comedy"],
        ] : f === "Cartoons" ? [
          ["Popular Cartoons & Animation", "SERIES", "top", "Animation"],
          ["Animated Movies", "MOVIE", "top", "Animation"],
          ["Family Animated Series", "SERIES", "imdbRating", "Animation"],
          ["Family Movies", "MOVIE", "top", "Family"],
        ] : f === "All" ? [
          ["Trending Movies", "MOVIE", "top", null],
          ["Trending TV Series", "SERIES", "top", null],
          ["Top Rated Cinema", "MOVIE", "imdbRating", null],
          ["Acclaimed TV Series", "SERIES", "imdbRating", null],
          ["Cartoons & Animation", "SERIES", "top", "Animation"],
          ["Action & Sci-Fi", "MOVIE", "top", "Action"],
        ] : [
          [`Popular ${f} Movies`, "MOVIE", "top", f],
          [`Popular ${f} Series`, "SERIES", "top", f],
          [`Top Rated ${f} Movies`, "MOVIE", "imdbRating", f],
          [`Top Rated ${f} Series`, "SERIES", "imdbRating", f],
        ];

      const results = await Promise.all(
        shelfSpecs.map(async ([label, kind, feed, genre]) => ({
          label,
          kind,
          feed,
          genre,
          items: await fetchCatalog(kind, feed, genre).catch(() => []),
        }))
      );
      const validShelves = results.filter((s) => s.items.length > 0);
      const heroPool = validShelves[0]?.items || [];
      const hero = heroPool[Math.floor(Math.random() * Math.min(8, heroPool.length))] || null;
      data = { hero, shelves: validShelves };
      state.homeCache.set(f, data);
    } catch (e) {
      body.innerHTML = `<div class="empty-state"><h3>Couldn't load catalog</h3><div>${esc(e.message)}</div></div>`;
      return;
    }
  }

  if (state.tab !== "home" || state.detailStack.length > 0) return;
  body.innerHTML = "";

  // Cinematic Hero Banner
  if (data.hero) {
    const h = data.hero;
    const isSaved = !!state.saved[h.refKey];
    const heroEl = document.createElement("section");
    heroEl.className = "hero-banner";
    heroEl.innerHTML = `
      <img class="hero-bg" src="${esc(h.backdrop || h.poster || "")}" alt="" />
      <div class="hero-gradient"></div>
      <div class="hero-content">
        <div class="hero-kicker">Featured ${h.kind === "SERIES" ? "Series" : "Movie"}</div>
        <h1 class="hero-title">${esc(h.title)}</h1>
        <div class="hero-meta">
          ${h.rating ? `<span style="color:var(--gold)">★ ${h.rating.toFixed(1)}</span>` : ""}
          ${h.year ? `<span>${esc(h.year)}</span>` : ""}
          ${h.genres.slice(0, 3).map((g) => `<span>${esc(g)}</span>`).join(" · ")}
        </div>
        <p class="hero-overview">${esc(h.overview)}</p>
        <div class="hero-actions">
          <button class="btn-white" id="hero-play-btn">▶ Play</button>
          <button class="btn-ghost" id="hero-list-btn">${isSaved ? "✓ In My List" : "+ My List"}</button>
          <button class="btn-ghost" id="hero-info-btn">ℹ Details</button>
        </div>
      </div>
    `;
    heroEl.querySelector("#hero-play-btn").addEventListener("click", async () => {
      const full = await fetchDetails(h.kind, h.imdbId).catch(() => h);
      const ep = full.kind === "SERIES" ? (full.episodes.find((e) => e.season > 0 && e.available) || full.episodes[0] || null) : null;
      startPlayback(full, ep);
    });
    heroEl.querySelector("#hero-list-btn").addEventListener("click", () => {
      toggleSaveTitle(h);
      renderHome(container);
    });
    heroEl.querySelector("#hero-info-btn").addEventListener("click", () => openTitleDetail(h));
    body.appendChild(heroEl);
  }

  // Continue Watching Shelf
  const seenCw = new Set();
  const recent = Object.values(state.progress)
    .filter((p) => p.duration > 0 && p.position >= 5 && !p.completed)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((p) => {
      if (seenCw.has(p.refKey)) return false;
      seenCw.add(p.refKey);
      return true;
    })
    .slice(0, 12);
  if (recent.length) {
    const sec = document.createElement("section");
    sec.className = "shelf";
    sec.innerHTML = `<div class="shelf-header"><h2 class="shelf-title">Continue Watching</h2></div><div class="shelf-wrap"><div class="shelf-row"></div></div>`;
    const row = sec.querySelector(".shelf-row");
    for (const r of recent) {
      const cardTitle = { kind: r.kind, imdbId: r.imdbId, refKey: r.refKey, title: r.title, poster: r.poster };
      const cwSet = r.season != null && r.episode != null ? getSetNumberForAnchor(r.imdbId, r.season, r.episode) : null;
      const epTag = r.season != null
        ? (cwSet != null ? `S${r.season} · Set ${cwSet} • ${fmtTime(r.position)}` : `S${r.season}:E${r.episode} • ${fmtTime(r.position)}`)
        : fmtTime(r.position);
      row.appendChild(createPosterCard(cardTitle, {
        subtitleOverride: epTag,
        progressRatio: r.position / r.duration,
        onClick: async () => {
          const full = await fetchDetails(r.kind, r.imdbId).catch(() => cardTitle);
          const ep = r.season != null ? full.episodes?.find((e) => e.season === r.season && e.episode === r.episode) : null;
          startPlayback(full, ep || null);
        },
      }));
    }
    body.appendChild(sec);
  }

  // Catalog Shelves
  for (const shelf of data.shelves) {
    const el = createShelf(shelf.label, shelf.items.slice(0, 28), () => openExploreCollection(shelf));
    if (el) body.appendChild(el);
  }
}

function openExploreCollection(shelf) {
  state.detailStack.push({ type: "collection", title: shelf.label, shelf });
  renderCurrentView();
}

function openTitleDetail(title) {
  state.detailStack.push({ type: "title", title: title.title, preview: title, chosenSeason: null });
  renderCurrentView();
}

async function renderDetail(container, entry) {
  if (entry.type === "collection") {
    container.innerHTML = `<div class="poster-grid"></div>`;
    const grid = container.querySelector(".poster-grid");
    for (const item of entry.shelf.items) {
      grid.appendChild(createPosterCard(item, { watched: isTitleWatched(item.refKey) }));
    }
    return;
  }

  container.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Loading details…</div></div>`;
  let title = entry.full;
  if (!title) {
    title = await fetchDetails(entry.preview.kind, entry.preview.imdbId).catch(() => entry.preview);
    entry.full = title;
  }
  if (state.detailStack[state.detailStack.length - 1] !== entry) return;

  const savedEntry = state.saved[title.refKey];
  const seasons = [...new Set(title.episodes.map((e) => e.season))].sort((a, b) => a - b);
  const titleResume = Object.values(state.progress)
    .filter((p) => p.refKey === title.refKey && p.duration > 0 && p.position >= 5 && !p.completed)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
  const activeSeason = entry.chosenSeason ?? (titleResume?.season ?? seasons.find((s) => s > 0) ?? seasons[0] ?? 1);
  const seasonEps = title.episodes.filter((e) => e.season === activeSeason);
  let heroPlayTarget = title.kind === "SERIES"
    ? (titleResume ? title.episodes.find((e) => e.season === titleResume.season && e.episode === titleResume.episode) : null)
      || title.episodes.find((e) => e.season > 0 && e.available && !state.progress[progressKey(title.refKey, e.season, e.episode)]?.completed)
      || seasonEps[0]
      || null
    : null;

  container.innerHTML = `
    <div class="detail-hero">
      <img class="detail-hero-bg" src="${esc(title.backdrop || title.poster || "")}" alt="" />
      <div class="detail-hero-grad"></div>
      ${title.poster ? `<img class="detail-poster" src="${esc(title.poster)}" alt="" />` : ""}
      <div class="detail-meta-col">
        <h1 class="detail-title">${esc(title.title)}</h1>
        <div class="detail-subline">
          ${title.rating ? `<span style="color:var(--gold)">★ ${title.rating.toFixed(1)}</span>` : ""}
          ${title.year ? `<span>${esc(title.year)}</span>` : ""}
          ${title.runtime ? `<span>${esc(title.runtime)}</span>` : ""}
          ${title.certification ? `<span>${esc(title.certification)}</span>` : ""}
          ${title.genres.length ? `<span>${esc(title.genres.join(" • "))}</span>` : ""}
        </div>
        <p class="detail-overview">${esc(title.overview)}</p>
        <div class="detail-actions">
          <button id="det-play-btn" class="btn-white">▶ ${heroPlayTarget ? `${titleResume ? "Resume" : "Play"} S${heroPlayTarget.season}:E${heroPlayTarget.episode}` : (titleResume ? "Resume" : "Play")}</button>
          <button id="det-list-btn" class="btn-ghost">${savedEntry ? `✓ ${LIST_TABS.find((t) => t.id === savedEntry.status)?.label || "In My List"}` : "+ My List"}</button>
          ${title.kind === "MOVIE" ? `<button id="det-dl-movie-btn" class="btn-ghost">⬇ Download</button>` : ""}
        </div>
      </div>
    </div>
    <div class="detail-body" id="detail-body"></div>
  `;

  const detPlayBtn = container.querySelector("#det-play-btn");
  detPlayBtn.addEventListener("click", () => startPlayback(title, heroPlayTarget));
  container.querySelector("#det-list-btn").addEventListener("click", () => openStatusPickerModal(title, () => renderDetail(container, entry)));
  const dlMovieBtn = container.querySelector("#det-dl-movie-btn");
  if (dlMovieBtn) {
    dlMovieBtn.addEventListener("click", () => queueEpisodeDownload(title, null));
  }

  const body = container.querySelector("#detail-body");
  if (title.kind === "SERIES" && seasons.length > 0) {
    const toolbar = document.createElement("div");
    toolbar.className = "season-toolbar";
    const pills = document.createElement("div");
    pills.className = "season-pills";
    for (const s of seasons) {
      const b = document.createElement("button");
      b.className = `chip ${s === activeSeason ? "active" : ""}`;
      b.textContent = s === 0 ? "Specials" : `Season ${s}`;
      b.addEventListener("click", () => {
        entry.chosenSeason = s;
        renderDetail(container, entry);
      });
      pills.appendChild(b);
    }
    toolbar.appendChild(pills);

    const dlUnwatched = document.createElement("button");
    dlUnwatched.className = "btn-ghost btn-sm";
    dlUnwatched.textContent = "⬇ Download Unwatched (5)";
    let currentGroups = buildEpisodeCardGroups(seasonEps, getCachedSeasonCoverages(title.imdbId, activeSeason) || new Map());
    dlUnwatched.addEventListener("click", async () => {
      const unwatched = currentGroups
        .filter((g) => g.episodes.some((e) => e.available) && !g.episodes.every((e) => state.progress[progressKey(title.refKey, e.season, e.episode)]?.completed))
        .slice(0, 5)
        .map((g) => g.playEpisode);
      if (!unwatched.length) { toast("No unwatched episodes left in this season!"); return; }
      toast(`Queueing ${unwatched.length} episode(s)…`);
      for (const ep of unwatched) await queueEpisodeDownload(title, ep, true);
      refreshDownloads();
    });
    toolbar.appendChild(dlUnwatched);
    body.appendChild(toolbar);

    const grid = document.createElement("div");
    grid.className = "episode-grid";
    const renderEpisodeCards = (groups) => {
      currentGroups = groups;
      const inSetSeason = groups.some((g) => g.isCombined);
      const unwatchedCount = groups.filter((g) => {
        const anchorKey = `${title.imdbId}_s${g.playEpisode.season}_e${g.playEpisode.episode}`;
        const hasDl = state.downloads.some((d) => d.key === anchorKey && (d.state === "COMPLETE" || d.state === "DOWNLOADING" || d.state === "QUEUED"));
        const allW = g.episodes.every((e) => state.progress[progressKey(title.refKey, e.season, e.episode)]?.completed);
        return (g.episodes.some((e) => e.available) || g.playEpisode.available) && !hasDl && !allW;
      }).length;
      dlUnwatched.textContent = unwatchedCount > 0 ? `⬇ Download Unwatched (${Math.min(5, unwatchedCount)} of ${unwatchedCount})` : "✓ Season Downloaded";

      if (inSetSeason && groups.length) {
        let targetIdx = -1;
        if (titleResume && titleResume.season === activeSeason) {
          targetIdx = groups.findIndex((g) => g.playEpisode.episode === titleResume.episode);
          if (targetIdx < 0) targetIdx = groups.findIndex((g) => g.episodes.some((e) => e.episode === titleResume.episode));
        }
        if (targetIdx < 0) {
          targetIdx = groups.findIndex((g) => (g.episodes.some((e) => e.available) || g.playEpisode.available) && !g.episodes.every((e) => state.progress[progressKey(title.refKey, e.season, e.episode)]?.completed));
        }
        if (targetIdx < 0) targetIdx = 0;
        heroPlayTarget = groups[targetIdx].playEpisode;
        const isResuming = !!(titleResume && titleResume.season === activeSeason && heroPlayTarget.episode === titleResume.episode);
        detPlayBtn.textContent = `▶ ${isResuming ? "Resume" : "Play"} Set ${targetIdx + 1}`;
      }

      grid.innerHTML = "";
      groups.forEach((group, groupIdx) => {
        const setNum = groupIdx + 1;
        const anchor = group.playEpisode;
        const eps = group.episodes;
        const isCombined = eps.length >= 2;
        const singleEp = eps[0] || anchor;
        const allWatched = eps.every((e) => !!state.progress[progressKey(title.refKey, e.season, e.episode)]?.completed);
        const dlKey = `${title.imdbId}_s${anchor.season}_e${anchor.episode}`;
        const dl = state.downloads.find((d) => d.key === dlKey);
        const card = document.createElement("div");
        card.className = `episode-card ${isCombined ? "combined" : ""} ${allWatched ? "watched" : ""}`;
        card.title = allWatched ? "Right-click to mark unwatched" : "Right-click to mark watched";
        const dlLabel = dl?.state === "COMPLETE"
          ? "✓ Saved"
          : dl?.state === "DOWNLOADING"
            ? (dl.message || "Downloading…")
            : "⬇ Download";

        const thumbsHtml = eps.map((ep, idx) => `
          <div class="ep-thumb">
            <img src="${esc(ep.thumbnail || title.backdrop || title.poster || "")}" loading="lazy" alt="" />
            <span class="ep-num-tag">E${ep.episode}</span>
            ${idx === 0 && allWatched ? `<div class="poster-badge-check" style="width:20px;height:20px;font-size:11px;top:4px;right:4px">✓</div>` : ""}
          </div>
        `).join("");

        const textsHtml = isCombined
          ? `<div class="ep-combo-header">Set ${setNum} (${eps.map((e) => `E${e.episode}`).join(", ")})</div>` +
            eps.map((ep, idx) => `
              ${idx > 0 ? `<div class="ep-combo-divider"></div>` : ""}
              <div class="ep-title">${ep.episode}. ${esc(ep.title)}</div>
              <div class="ep-desc">${esc(ep.overview || "Click to stream.")}</div>
            `).join("")
          : `${inSetSeason ? `<div class="ep-combo-header">Set ${setNum} (E${singleEp.episode})</div>` : ""}
             <div class="ep-title">${singleEp.episode}. ${esc(singleEp.title)}</div>
             <div class="ep-desc">${esc(singleEp.overview || "Click to stream this episode.")}</div>`;

        card.innerHTML = `
          <div class="ep-thumb-col">
            ${thumbsHtml}
            <button class="btn-ghost btn-sm ep-dl-btn" style="width:100%">${esc(dlLabel)}</button>
          </div>
          <div class="ep-info-col">
            ${textsHtml}
          </div>
        `;
        card.addEventListener("click", () => startPlayback(title, anchor));
        card.addEventListener("contextmenu", async (e) => {
          e.preventDefault();
          for (const ep of eps) await toggleEpisodeWatched(title, ep, !allWatched);
          delete state.progress[slotResumeKey(title.refKey, anchor.season, anchor.episode)];
          await saveStore("progress", state.progress);
          toast(allWatched ? (inSetSeason ? `Marked Set ${setNum} unwatched` : `Marked E${singleEp.episode} unwatched`) : (inSetSeason ? `Marked Set ${setNum} watched` : `Marked E${singleEp.episode} watched`));
          renderEpisodeCards(currentGroups);
        });
        card.querySelector(".ep-dl-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          if (dl?.state === "COMPLETE") { startPlayback(title, anchor); return; }
          queueEpisodeDownload(title, anchor);
        });
        grid.appendChild(card);
      });
    };
    renderEpisodeCards(currentGroups);
    body.appendChild(grid);

    resolveSeasonEpisodeGroups(title, activeSeason, seasonEps, state.settings.preferredQuality, state.downloads, (updated) => {
      if (state.detailStack[state.detailStack.length - 1] !== entry) return;
      if ((entry.chosenSeason ?? activeSeason) !== activeSeason) return;
      renderEpisodeCards(updated);
    });
  }
}

function renderMyList(container) {
  container.innerHTML = "";
  const bar = document.createElement("div");
  bar.className = "chip-bar";
  for (const t of LIST_TABS) {
    const count = Object.values(state.saved).filter((x) => x.status === t.id).length;
    const b = document.createElement("button");
    b.className = `chip ${state.listSubTab === t.id ? "active" : ""}`;
    b.textContent = `${t.label} (${count})`;
    b.addEventListener("click", () => { state.listSubTab = t.id; renderMyList(container); });
    bar.appendChild(b);
  }
  const listItems = Object.values(state.saved)
    .filter((x) => x.status === state.listSubTab)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  if (listItems.length) {
    const rand = document.createElement("button");
    rand.className = "chip";
    rand.textContent = "🎲 Random";
    rand.addEventListener("click", () => openTitleDetail(listItems[Math.floor(Math.random() * listItems.length)].title));
    bar.appendChild(rand);
  }
  container.appendChild(bar);

  if (!listItems.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `<h3>Nothing here yet</h3><div>Add movies or TV shows to this list from any Details page.</div>`;
    container.appendChild(empty);
    return;
  }
  const grid = document.createElement("div");
  grid.className = "poster-grid";
  for (const row of listItems) {
    grid.appendChild(createPosterCard(row.title, { watched: row.status === "completed" }));
  }
  container.appendChild(grid);
}

function renderDownloads(container) {
  container.innerHTML = "";
  const dls = state.downloads;
  if (!dls.length) {
    container.innerHTML = `<div class="empty-state"><h3>No Offline Downloads Yet</h3><div>Click <b>⬇ Save</b> on any movie or episode to watch completely offline.<br/>Right-click any saved cover (or click its trash icon) to delete an entire series in bulk.</div></div>`;
    return;
  }

  const totalBytes = dls.filter((d) => d.state === "COMPLETE").reduce((sum, d) => sum + (d.progress?.total || 0), 0);
  const doneCount = dls.filter((d) => d.state === "COMPLETE").length;
  const header = document.createElement("div");
  header.style.cssText = "padding: 14px 24px 0; font-size: 13px; color: var(--muted);";
  header.textContent = `${doneCount} downloaded • ${fmtBytes(totalBytes) || "0 MB"} • Right-click any cover to delete a whole series`;
  container.appendChild(header);

  const bySeries = new Map();
  for (const d of dls) {
    if (!bySeries.has(d.seriesId)) bySeries.set(d.seriesId, []);
    bySeries.get(d.seriesId).push(d);
  }

  const grid = document.createElement("div");
  grid.className = "poster-grid";
  for (const [seriesId, group] of bySeries.entries()) {
    const first = group[0];
    const ready = group.filter((d) => d.state === "COMPLETE").length;
    const active = group.filter((d) => d.state === "DOWNLOADING" || d.state === "QUEUED").length;
    const bytes = group.filter((d) => d.state === "COMPLETE").reduce((s, d) => s + (d.progress?.total || 0), 0);
    const sub = active > 0
      ? `${ready}/${group.length} Ready • Downloading…`
      : first.kind === "MOVIE"
        ? (fmtBytes(bytes) || "Ready offline")
        : `${group.length} ${group.length === 1 ? "Episode" : "Episodes"} Saved${bytes ? ` • ${fmtBytes(bytes)}` : ""}`;
    const cardTitle = {
      kind: first.kind || "SERIES",
      imdbId: seriesId,
      refKey: `${first.kind || "SERIES"}:${seriesId}`,
      title: first.title,
      poster: first.poster,
    };
    grid.appendChild(createPosterCard(cardTitle, {
      subtitleOverride: sub,
      onClick: () => openTitleDetail(cardTitle),
      onBulkDelete: () => confirmBulkDeleteSeries(seriesId, first.title, group),
    }));
  }
  container.appendChild(grid);
}

function confirmBulkDeleteSeries(seriesId, titleName, group) {
  const bytes = group.filter((d) => d.state === "COMPLETE").reduce((s, d) => s + (d.progress?.total || 0), 0);
  const sizeNote = bytes ? ` (${fmtBytes(bytes)})` : "";
  openModal({
    title: group.length > 1 ? "Delete Series Downloads?" : "Delete Download?",
    html: `<p style="margin:0;color:var(--muted);font-size:13.5px;line-height:1.5">Remove all <b>${group.length}</b> saved ${group.length === 1 ? "download" : "downloads"} for <b>${esc(titleName)}</b>${sizeNote}? Any active downloads for this title will also be canceled.</p>`,
    actions: [
      { label: "Cancel", cls: "btn-ghost", onClick: closeModal },
      {
        label: group.length > 1 ? `Delete All (${group.length})` : "Delete",
        cls: "btn-danger",
        onClick: async () => {
          closeModal();
          const n = await invoke("vault_delete_series_downloads", { seriesId }).catch(() => 0);
          await refreshDownloads();
          toast(`Removed ${n} download(s) for ${titleName}`);
        },
      },
    ],
  });
}

function renderSearch(container) {
  container.innerHTML = "";
  if (state.searching) {
    container.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Searching “${esc(state.searchQuery)}”…</div></div>`;
    return;
  }
  if (!state.searchQuery.trim()) {
    container.innerHTML = `<div class="empty-state"><h3>Search Movies &amp; TV Shows</h3><div>Type in the search bar above (or press <b>Ctrl+K</b>) to search Cinemeta.</div></div>`;
    return;
  }
  if (!state.searchResults.length) {
    container.innerHTML = `<div class="empty-state"><h3>No Matches Found</h3><div>No movies or TV shows matched “${esc(state.searchQuery)}”.</div></div>`;
    return;
  }
  const grid = document.createElement("div");
  grid.className = "poster-grid";
  for (const item of state.searchResults) {
    grid.appendChild(createPosterCard(item, { watched: isTitleWatched(item.refKey) }));
  }
  container.appendChild(grid);
}

function renderSettings(container) {
  const s = state.settings;
  container.innerHTML = `
    <div class="settings-wrap">
      <div class="card-panel">
        <h3 class="panel-title">SIMKL Account &amp; Cloud Sync</h3>
        <div class="setting-row">
          <div>
            <div class="setting-label">${state.simkl.token ? `Connected as ${esc(state.simkl.username || "SIMKL User")}` : "Guest Mode (Local Storage)"}</div>
            <div class="setting-sub">Sync your watch history and My List automatically with SIMKL.</div>
          </div>
          <div style="display:flex;gap:8px">
            ${state.simkl.token
              ? `<button id="btn-simkl-disconnect" class="btn-danger btn-sm">Disconnect</button>`
              : `<button id="btn-simkl-connect" class="btn-primary btn-sm">Connect SIMKL (PIN)</button>`}
          </div>
        </div>
      </div>

      <div class="card-panel">
        <h3 class="panel-title">Playback &amp; Desktop Controls</h3>
        <div class="setting-row">
          <div>
            <div class="setting-label">Preferred Quality</div>
            <div class="setting-sub">Prioritizes healthy streams matching this resolution.</div>
          </div>
          <select id="set-quality" class="deck-pill">
            ${["4K", "1080p", "720p", "480p"].map((q) => `<option value="${q}" ${s.preferredQuality === q ? "selected" : ""}>${q}</option>`).join("")}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Autoplay Next Episode</div>
            <div class="setting-sub">Automatically skips covered 2-in-1 pairs so files never replay.</div>
          </div>
          <input id="set-autoplay" type="checkbox" ${s.autoplay ? "checked" : ""} />
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Auto-Skip Verified Intros</div>
            <div class="setting-sub">Uses IntroDB timestamps when available.</div>
          </div>
          <input id="set-autoskip" type="checkbox" ${s.autoSkipIntro ? "checked" : ""} />
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Black Fill Behind Subtitles</div>
            <div class="setting-sub">Adds a clean dark backdrop behind libmpv subtitle text.</div>
          </div>
          <input id="set-subbg" type="checkbox" ${s.subBlackFill ? "checked" : ""} />
        </div>
      </div>

      <div class="card-panel">
        <h3 class="panel-title">Keyboard Shortcuts</h3>
        <div class="setting-sub" style="line-height:1.7">
          <b>Space / K</b> Play/Pause · <b>Left / Right (J / L)</b> Seek ±10s · <b>Up / Down</b> Volume · <b>M</b> Mute · <b>F</b> Fullscreen · <b>Esc</b> Minimize / Exit Fullscreen · <b>Ctrl+K</b> Search · <b>Ctrl+B</b> Expand Right Sidebar
        </div>
      </div>

      <div class="card-panel">
        <h3 class="panel-title">App Updates</h3>
        <div class="setting-row">
          <div>
            <div class="setting-label">Nanami Movies Desktop v${esc(state.appVersion)}</div>
            <div id="update-status-text" class="setting-sub">Powered by native libmpv + librqbit. SHA-256 verified updates.</div>
          </div>
          <button id="btn-check-update" class="btn-ghost btn-sm">Check for Updates</button>
        </div>
      </div>
    </div>
  `;

  container.querySelector("#set-quality").addEventListener("change", (e) => {
    state.settings.preferredQuality = e.target.value;
    saveStore("settings", state.settings);
  });
  container.querySelector("#set-autoplay").addEventListener("change", (e) => {
    state.settings.autoplay = e.target.checked;
    saveStore("settings", state.settings);
  });
  container.querySelector("#set-autoskip").addEventListener("change", (e) => {
    state.settings.autoSkipIntro = e.target.checked;
    saveStore("settings", state.settings);
  });
  container.querySelector("#set-subbg").addEventListener("change", (e) => {
    state.settings.subBlackFill = e.target.checked;
    saveStore("settings", state.settings);
    invoke("mpv_set_sub_style", { scale: state.settings.subScale, blackFill: state.settings.subBlackFill }).catch(() => {});
  });

  const connBtn = container.querySelector("#btn-simkl-connect");
  if (connBtn) connBtn.addEventListener("click", startSimklPinAuth);
  const discBtn = container.querySelector("#btn-simkl-disconnect");
  if (discBtn) {
    discBtn.addEventListener("click", async () => {
      state.simkl = { token: null, username: null };
      await saveStore("simkl", state.simkl);
      updateRailUI();
      renderSettings(container);
      toast("Disconnected SIMKL account.");
    });
  }

  container.querySelector("#btn-check-update").addEventListener("click", async () => {
    const lbl = container.querySelector("#update-status-text");
    lbl.textContent = "Checking GitHub Releases…";
    try {
      const res = await invoke("check_app_update");
      if (res.hasUpdate) {
        lbl.innerHTML = `Update available: <b>v${esc(res.latestVersion)}</b>!`;
        openModal({
          title: `Update to v${res.latestVersion}?`,
          html: `<p style="margin:0;color:var(--muted);font-size:13.5px">Verified SHA-256 installer (${fmtBytes(res.exeSize)}). The app will update and relaunch cleanly.</p>`,
          actions: [
            { label: "Later", cls: "btn-ghost", onClick: closeModal },
            {
              label: "Install Now",
              cls: "btn-primary",
              onClick: async () => {
                closeModal();
                toast("Downloading & verifying installer…");
                try {
                  await invoke("install_app_update", { expectedSha256: res.sha256 });
                } catch (err) {
                  toast(`Update failed: ${err}`);
                }
              },
            },
          ],
        });
      } else {
        lbl.textContent = `You're up to date (v${res.currentVersion}).`;
      }
    } catch (e) {
      lbl.textContent = `Could not check updates: ${e}`;
    }
  });
}

async function startSimklPinAuth() {
  try {
    const pin = await simklStartPin();
    let cancelled = false;
    openModal({
      title: "Connect SIMKL Account",
      html: `
        <p style="margin:0;color:var(--muted);font-size:13.5px">Open <b>${esc(pin.verification_url)}</b> and enter this code:</p>
        <div style="font-size:28px;font-weight:900;letter-spacing:4px;text-align:center;padding:14px;background:#181a24;border-radius:10px;border:1px solid var(--accent)">${esc(pin.user_code)}</div>
        <div id="simkl-pin-status" style="font-size:12px;color:var(--muted);text-align:center">Waiting for authorization…</div>
      `,
      actions: [
        { label: "Open Browser", cls: "btn-primary", onClick: () => invoke("open_external_url", { url: pin.verification_url }) },
        { label: "Cancel", cls: "btn-ghost", onClick: () => { cancelled = true; closeModal(); } },
      ],
    });
    invoke("open_external_url", { url: pin.verification_url }).catch(() => {});
    const interval = Math.max(4, pin.interval || 5) * 1000;
    const expires = Date.now() + (pin.expires_in || 300) * 1000;
    while (!cancelled && Date.now() < expires) {
      await new Promise((r) => setTimeout(r, interval));
      if (cancelled) break;
      const poll = await simklPollPin(pin.user_code).catch(() => null);
      if (poll && poll.result === "OK" && poll.access_token) {
        const prof = await simklProfile(poll.access_token).catch(() => null);
        state.simkl = { token: poll.access_token, username: prof?.user?.name || "SIMKL" };
        await saveStore("simkl", state.simkl);
        closeModal();
        updateRailUI();
        renderCurrentView();
        toast(`Connected to SIMKL as ${state.simkl.username}!`);
        return;
      }
    }
  } catch (e) {
    toast(`SIMKL sign-in error: ${e.message}`);
  }
}

// ============================================================================
// Library & Downloads Helpers
// ============================================================================
function toggleSaveTitle(title, status = "plantowatch") {
  if (state.saved[title.refKey]) {
    delete state.saved[title.refKey];
    toast(`Removed ${title.title} from My List`);
  } else {
    state.saved[title.refKey] = { title, status, updatedAt: Date.now() };
    toast(`Added ${title.title} to My List`);
    if (state.simkl.token) simklAddWatchlist(state.simkl.token, title.imdbId, title.kind === "SERIES", status).catch(() => {});
  }
  saveStore("saved", state.saved);
}

function openStatusPickerModal(title, onDone) {
  const cur = state.saved[title.refKey]?.status || null;
  openModal({
    title: `My List · ${title.title}`,
    html: `<div class="modal-list">${LIST_TABS.map((t) => `
      <button class="modal-option ${cur === t.id ? "selected" : ""}" data-status="${t.id}">
        <span>${t.label}</span><span>${cur === t.id ? "✓" : ""}</span>
      </button>`).join("")}
      ${cur ? `<button class="modal-option" data-status="__remove__" style="color:#ff6b72"><span>Remove from My List</span><span>✕</span></button>` : ""}
    </div>`,
    onMount(root) {
      root.querySelectorAll(".modal-option").forEach((btn) => {
        btn.addEventListener("click", () => {
          const st = btn.dataset.status;
          if (st === "__remove__") delete state.saved[title.refKey];
          else {
            state.saved[title.refKey] = { title, status: st, updatedAt: Date.now() };
            if (state.simkl.token) simklAddWatchlist(state.simkl.token, title.imdbId, title.kind === "SERIES", st).catch(() => {});
          }
          saveStore("saved", state.saved);
          closeModal();
          onDone();
        });
      });
    },
  });
}

async function toggleEpisodeWatched(title, ep, watched) {
  const pk = progressKey(title.refKey, ep.season, ep.episode);
  if (watched) {
    state.progress[pk] = {
      refKey: title.refKey,
      kind: title.kind,
      imdbId: title.imdbId,
      season: ep.season,
      episode: ep.episode,
      position: 1,
      duration: 1,
      completed: true,
      updatedAt: Date.now(),
      title: title.title,
      poster: title.poster,
    };
    if (state.simkl.token) simklMarkWatched(state.simkl.token, title.imdbId, true, ep.season, ep.episode).catch(() => {});
  } else {
    delete state.progress[pk];
  }
  await saveStore("progress", state.progress);
}

async function queueEpisodeDownload(title, ep, silent = false) {
  try {
    const sources = await findSources(title, ep, state.settings.preferredQuality);
    if (!sources.length) { if (!silent) toast("No downloadable sources found."); return; }
    const best = sources[0];
    const seasonEps = ep ? (title.episodes || []).filter((e) => e.season === ep.season) : [];
    const cov = ep
      ? (detectBestMultiEpisodeCoverage(sources, ep, seasonEps)
        || detectSingleSlotRemap(sources, ep, seasonEps)
        || getCachedCoverageForAnchor(title.imdbId, ep.season, ep.episode))
      : null;
    const key = ep ? `${title.imdbId}_s${ep.season}_e${ep.episode}` : `${title.imdbId}_movie`;
    const item = {
      key,
      seriesId: title.imdbId,
      title: title.title,
      kind: title.kind,
      poster: title.poster,
      season: ep ? ep.season : null,
      episode: ep ? ep.episode : null,
      episodeTitle: ep ? ep.title : null,
      state: "QUEUED",
      message: "Starting…",
      filePath: null,
      progress: null,
      coveredEpisodes: cov?.isRemapped ? cov.episodes : [],
      segmentLabel: cov?.segmentLabel || null,
      sourceKey: streamDedupKey(best),
      requestedAt: Date.now(),
      metadata: {},
    };
    await invoke("vault_start_download", {
      item,
      magnetUri: streamMagnet(best),
      directUrl: best.url && best.url.startsWith("https://") ? best.url : null,
      fileIdx: best.fileIdx ?? null,
      filenameHint: best.behaviorHints?.filename || null,
    });
    if (!silent) toast(`Downloading ${ep ? `S${ep.season}:E${ep.episode}` : title.title}`);
    refreshDownloads();
  } catch (e) {
    if (!silent) toast(`Download failed: ${e}`);
  }
}

// ============================================================================
// Playback Engine (Native libmpv + librqbit + 2-in-1 Live Switching)
// ============================================================================
async function startPlayback(title, episode = null) {
  const p = state.player;
  clearNextCountdown();
  if (p.statsInterval) { clearInterval(p.statsInterval); p.statsInterval = null; }
  await invoke("mpv_stop").catch(() => {});
  await invoke("torrent_stop_stream").catch(() => {});

  // Hydrate full series details if missing episodes
  if (title.kind === "SERIES" && (!title.episodes || !title.episodes.length)) {
    title = await fetchDetails(title.kind, title.imdbId).catch(() => title);
  }

  p.active = true;
  p.minimized = false;
  p.title = title;
  p.episode = episode;
  p.sources = [];
  p.selectedSource = null;
  p.sourceIdx = 0;
  p.torrentId = null;
  p.coverage = null;
  p.segments = [];
  p.extSubs = [];
  p.dismissedPartPrompt = false;
  p.errorText = null;
  p.loadingText = "Finding fastest video source…";
  p.loadingSub = "";
  p.lastSavedPartIdx = -1;
  p.mpv = { ...p.mpv, ready: false, position: 0, duration: 0, buffered: 0, eof: false, paused: false };

  updateWatchOverlayUI();
  renderWatchDrawer();

  // Check offline vault first!
  const dlKey = episode ? `${title.imdbId}_s${episode.season}_e${episode.episode}` : `${title.imdbId}_movie`;
  const offline = await invoke("vault_get_completed", {
    key: dlKey,
    seriesId: title.imdbId,
    season: episode ? episode.season : null,
    episode: episode ? episode.episode : null,
  }).catch(() => null);

  if (offline && offline.filePath) {
    p.offlinePath = offline.filePath;
    if (episode) {
      const seasonEps = (title.episodes || []).filter((e) => e.season === episode.season);
      if (offline.coveredEpisodes && offline.coveredEpisodes.length >= 2) {
        const fakeStream = { title: `S${String(episode.season).padStart(2, "0")}E${String(episode.episode).padStart(2, "0")}-E${String(episode.episode + offline.coveredEpisodes.length - 1).padStart(2, "0")}${offline.segmentLabel ? ` - ${offline.segmentLabel}` : ""}.mkv` };
        p.coverage = detectMultiEpisodeCoverage(fakeStream, episode, seasonEps);
      } else {
        p.coverage = getCachedCoverageForAnchor(title.imdbId, episode.season, episode.episode);
      }
    }
    p.loadingText = "Opening saved offline file…";
    updateWatchOverlayUI();
    await loadIntoMpv(offline.filePath);
    return;
  }

  p.offlinePath = null;
  findIntroSegments(title, episode).then((segs) => {
    if (state.player.title?.imdbId === title.imdbId && state.player.episode?.id === episode?.id) {
      p.segments = segs;
      renderSeekbarSegments();
    }
  });
  findSubtitles(title, episode).then((subs) => {
    if (state.player.title?.imdbId === title.imdbId && state.player.episode?.id === episode?.id) {
      p.extSubs = subs;
    }
  });

  try {
    const sources = await findSources(title, episode, state.settings.preferredQuality);
    if (p.title?.imdbId !== title.imdbId || p.episode?.id !== episode?.id) return;
    p.sources = sources;
    if (!sources.length) {
      p.errorText = "No playable video sources found for this title.";
      updateWatchOverlayUI();
      return;
    }
    await openSourceAtIndex(0);
  } catch (e) {
    p.errorText = e.message || "Could not reach video sources.";
    updateWatchOverlayUI();
  }
}

async function openSourceAtIndex(idx) {
  const p = state.player;
  const src = p.sources[idx];
  if (!src) return;
  p.sourceIdx = idx;
  p.selectedSource = src;
  p.errorText = null;
  p.dismissedPartPrompt = false;
  if (p.statsInterval) { clearInterval(p.statsInterval); p.statsInterval = null; }

  const seasonEps = p.episode ? (p.title.episodes || []).filter((e) => e.season === p.episode.season) : [];
  let cov = p.episode ? detectMultiEpisodeCoverage(src, p.episode, seasonEps) : null;
  if (!cov && p.episode) {
    cov = detectSingleSlotRemap(p.sources, p.episode, seasonEps)
      || getCachedCoverageForAnchor(p.title.imdbId, p.episode.season, p.episode.episode);
    if (cov && !cov.isRemapped) cov = null;
  } else if (cov && !cov.segmentLabel && p.episode) {
    cov = getCachedCoverageForFile(p.title.imdbId, p.episode.season, cov.fileEpisodes)
      || detectBestMultiEpisodeCoverage(p.sources, p.episode, seasonEps)
      || cov;
  }
  p.coverage = cov;
  renderWatchDrawer();

  const qual = streamQuality(src) || "";
  $("btn-player-sources").textContent = qual ? `Source ${idx + 1} · ${qual}` : `Source ${idx + 1}`;

  try {
    if (src.url && src.url.startsWith("https://")) {
      p.loadingText = "Connecting to direct stream…";
      p.loadingSub = "";
      updateWatchOverlayUI();
      await loadIntoMpv(src.url);
    } else {
      const magnet = streamMagnet(src);
      if (!magnet) throw new Error("Invalid torrent source.");
      p.loadingText = "Resolving peers & metadata…";
      p.loadingSub = `Source ${idx + 1} of ${p.sources.length}`;
      updateWatchOverlayUI();
      const info = await invoke("torrent_start_stream", {
        magnetUri: magnet,
        fileIdx: src.fileIdx ?? null,
        filenameHint: src.behaviorHints?.filename || null,
        season: p.episode ? p.episode.season : null,
        episode: p.episode ? p.episode.episode : null,
      });
      if (p.selectedSource !== src || !p.active) return;
      p.torrentId = info.torrentId;
      p.loadingText = "Buffering stream in libmpv…";
      p.loadingSub = info.fileName;
      updateWatchOverlayUI();
      p.statsInterval = setInterval(async () => {
        if (!p.active || p.torrentId == null) return;
        const st = await invoke("torrent_stream_stats", { torrentId: p.torrentId }).catch(() => null);
        if (st && !p.mpv.ready) {
          p.loadingSub = `${st.percent.toFixed(1)}% • ${st.downloadSpeedMbps.toFixed(1)} Mbps • ${st.peers} peers`;
          $("video-status-sub").textContent = p.loadingSub;
        }
      }, 1000);
      await loadIntoMpv(info.streamUrl);
    }
  } catch (e) {
    p.errorText = String(e);
    updateWatchOverlayUI();
  }
}

async function loadIntoMpv(urlOrPath) {
  const p = state.player;
  const resumeSec = getResumeSeconds(p.title.refKey, p.episode);

  await invoke("mpv_load", { url: urlOrPath, startSeconds: resumeSec });
  await invoke("mpv_set_sub_style", { scale: state.settings.subScale, blackFill: state.settings.subBlackFill }).catch(() => {});
  await invoke("mpv_set_video_fit", { mode: state.settings.videoFit }).catch(() => {});
  await syncMpvRect(true);
}

async function closePlayer() {
  const p = state.player;
  clearNextCountdown();
  if (p.statsInterval) { clearInterval(p.statsInterval); p.statsInterval = null; }
  p.active = false;
  p.minimized = false;
  if (p.fullscreen) {
    p.fullscreen = false;
    await invoke("window_set_fullscreen", { fullscreen: false }).catch(() => {});
  }
  await invoke("mpv_stop").catch(() => {});
  await invoke("torrent_stop_stream").catch(() => {});
  updateWatchOverlayUI();
  syncMpvRect(true);
}

function minimizePlayer(mini) {
  const p = state.player;
  if (!p.active) return;
  if (mini && p.fullscreen) toggleFullscreen(false);
  p.minimized = mini;
  updateWatchOverlayUI();
  requestAnimationFrame(() => syncMpvRect(true));
}

async function toggleFullscreen(force) {
  const p = state.player;
  const next = typeof force === "boolean" ? force : !p.fullscreen;
  p.fullscreen = next;
  await invoke("window_set_fullscreen", { fullscreen: next }).catch(() => {});
  updateWatchOverlayUI();
  setTimeout(() => syncMpvRect(true), 80);
}

function clearNextCountdown() {
  const p = state.player;
  if (p.nextTimer) { clearInterval(p.nextTimer); p.nextTimer = null; }
  p.nextCountdown = null;
}

function handleMpvStateUpdate(snap) {
  const p = state.player;
  if (!p.active) return;
  const wasReady = p.mpv.ready;
  p.mpv = snap;

  if (snap.ready && !wasReady) {
    p.loadingText = "";
    p.errorText = null;
    updateWatchOverlayUI();
    syncMpvRect(true);
  }

  // Update seekbar & timestamps
  $("time-current").textContent = fmtTime(snap.position);
  $("time-duration").textContent = fmtTime(snap.duration);
  const pct = snap.duration > 0 ? Math.min(100, (snap.position / snap.duration) * 100) : 0;
  const bufPct = snap.duration > 0 ? Math.min(100, (snap.buffered / snap.duration) * 100) : 0;
  $("seekbar-progress").style.width = `${pct}%`;
  $("seekbar-buffered").style.width = `${bufPct}%`;
  $("seekbar-thumb").style.left = `${pct}%`;
  $("mini-progress-bar").style.width = `${pct}%`;

  const playSvg = snap.paused
    ? `<path d="M8 5v14l11-7z"/>`
    : `<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>`;
  $("ic-play-pause").innerHTML = playSvg;
  $("mini-play-icon").innerHTML = playSvg;

  // Contextual banners: Up Next / Skip Intro (zero mid-video part timing!)
  updateContextBanner();

  // Auto-skip intro if enabled
  if (state.settings.autoSkipIntro && !snap.paused && p.segments.length) {
    const intro = p.segments.find((s) => s.type === "intro" && snap.position >= s.start && snap.position < s.end - 1);
    if (intro && !intro._skipped) {
      intro._skipped = true;
      invoke("mpv_seek", { seconds: intro.end }).catch(() => {});
    }
  }

  // Save watch progress & per-part SIMKL completion
  if (snap.ready && snap.duration > 5 && snap.position > 1) {
    recordPlaybackProgress(snap.position, snap.duration);
  }

  // Autoplay next episode at EOF (skipping covered 2-in-1 pairs & jumping cleanly across standalone specials!)
  if (snap.eof && state.settings.autoplay && p.nextCountdown == null) {
    const seasonEps = p.episode ? (p.title?.episodes || []).filter((e) => e.season === p.episode.season) : [];
    const cachedGroups = p.episode ? getCachedSeasonGroups(p.title.imdbId, p.episode.season, seasonEps) : [];
    const nextEp = resolveNextEpisode(p.title?.episodes || [], p.episode, p.coverage, cachedGroups);
    if (nextEp) {
      p.nextCountdown = 8;
      updateContextBanner();
      p.nextTimer = setInterval(() => {
        if (!p.active || p.nextCountdown == null) { clearNextCountdown(); return; }
        p.nextCountdown--;
        if (p.nextCountdown <= 0) {
          clearNextCountdown();
          startPlayback(p.title, nextEp);
        } else {
          updateContextBanner();
        }
      }, 1000);
    }
  }
}

let lastProgressPersistAt = 0;
function recordPlaybackProgress(posSec, durSec) {
  const now = Date.now();
  const p = state.player;
  const completed = posSec >= durSec * (state.settings.completionPct / 100);
  if (!completed && now - lastProgressPersistAt < 4000) return;
  lastProgressPersistAt = now;

  const pk = progressKey(p.title.refKey, p.episode?.season, p.episode?.episode);
  const coveredList = p.coverage && p.coverage.isRemapped && p.episode ? p.coverage.episodes : [];

  if (!coveredList.length) {
    const prev = state.progress[pk];
    const wasCompleted = !!prev?.completed;
    state.progress[pk] = {
      refKey: p.title.refKey,
      kind: p.title.kind,
      imdbId: p.title.imdbId,
      season: p.episode?.season ?? null,
      episode: p.episode?.episode ?? null,
      position: posSec,
      duration: durSec,
      completed: wasCompleted || completed,
      updatedAt: now,
      title: p.title.title,
      poster: p.title.poster,
    };
    if (completed && !wasCompleted && state.simkl.token) {
      simklMarkWatched(state.simkl.token, p.title.imdbId, p.title.kind === "SERIES", p.episode?.season, p.episode?.episode).catch(() => {});
    }
  } else if (!completed) {
    // Store remapped set resume in dedicated slot key so it NEVER collides with Cinemeta episode watched status!
    const sk = slotResumeKey(p.title.refKey, p.episode.season, p.episode.episode);
    state.progress[sk] = {
      refKey: p.title.refKey,
      kind: p.title.kind,
      imdbId: p.title.imdbId,
      season: p.episode.season,
      episode: p.episode.episode,
      position: posSec,
      duration: durSec,
      completed: false,
      updatedAt: now,
      title: p.title.title,
      poster: p.title.poster,
    };
    if (state.progress[pk] && !state.progress[pk].completed) delete state.progress[pk];
  } else {
    // Mark ALL real Cinemeta episodes inside this set watched ONLY on full completion (~90%)!
    for (const epNum of coveredList) {
      const k2 = progressKey(p.title.refKey, p.episode.season, epNum);
      if (!state.progress[k2]?.completed) {
        state.progress[k2] = {
          refKey: p.title.refKey,
          kind: p.title.kind,
          imdbId: p.title.imdbId,
          season: p.episode.season,
          episode: epNum,
          position: 1,
          duration: 1,
          completed: true,
          updatedAt: now,
          title: p.title.title,
          poster: p.title.poster,
        };
        if (state.simkl.token) simklMarkWatched(state.simkl.token, p.title.imdbId, true, p.episode.season, epNum).catch(() => {});
      }
    }
    delete state.progress[slotResumeKey(p.title.refKey, p.episode.season, p.episode.episode)];
    if (state.progress[pk] && !state.progress[pk].completed) delete state.progress[pk];
  }
  saveStore("progress", state.progress);
}

function updateWatchOverlayUI() {
  const p = state.player;
  const overlay = $("watch-overlay");
  const mini = $("miniplayer");
  const shell = $("app");
  const rail = $("right-rail");

  overlay.classList.toggle("hidden", !p.active || p.minimized);
  overlay.classList.toggle("fullscreen-mode", p.fullscreen);
  rail.classList.toggle("hidden", p.active && p.fullscreen && !p.minimized);
  $("topbar").classList.toggle("hidden", p.active && !p.minimized);
  mini.classList.toggle("hidden", !p.active || !p.minimized);
  shell.classList.toggle("has-miniplayer", p.active && p.minimized);
  $("watch-drawer").classList.toggle("collapsed", !p.drawerOpen || p.fullscreen);

  const statusLayer = $("video-status-layer");
  const showStatus = p.active && !p.minimized && (!p.mpv.ready || !!p.errorText);
  statusLayer.classList.toggle("hidden", !showStatus);
  if (showStatus) {
    $("video-status-text").textContent = p.errorText || p.loadingText || "Buffering…";
    $("video-status-sub").textContent = p.errorText ? "Try another source or retry." : (p.loadingSub || "");
    statusLayer.querySelector(".spinner").classList.toggle("hidden", !!p.errorText);
    $("video-error-actions").classList.toggle("hidden", !p.errorText);
  }

  const seasonEps = p.episode ? (p.title?.episodes || []).filter((e) => e.season === p.episode.season) : [];
  const cachedGroups = p.episode ? getCachedSeasonGroups(p.title.imdbId, p.episode.season, seasonEps) : [];
  const nextEp = resolveNextEpisode(p.title?.episodes || [], p.episode, p.coverage, cachedGroups);
  const prevEp = resolvePrevEpisode(p.title?.episodes || [], p.episode, p.coverage, cachedGroups);
  $("btn-player-next").classList.toggle("hidden", !nextEp);
  $("btn-player-prev").classList.toggle("hidden", !prevEp);

  updateWatchTitlesAndParts();
  requestAnimationFrame(() => syncMpvRect());
}

function updateWatchTitlesAndParts() {
  const p = state.player;
  if (!p.title) return;
  $("watch-title").textContent = p.title.title;
  $("mini-title").textContent = p.title.title;

  const seasonEps = p.episode ? (p.title.episodes || []).filter((e) => e.season === p.episode.season) : [];
  const setNum = p.episode ? getSetNumberForAnchor(p.title.imdbId, p.episode.season, p.episode.episode, seasonEps) : null;
  let sub = p.title.year || "Movie";
  if (p.coverage && p.coverage.isRemapped) {
    sub = formatCoverageTitle(p.coverage, setNum);
  } else if (p.episode && setNum != null) {
    sub = `Set ${setNum} · ${p.episode.title}`;
  } else if (p.episode) {
    sub = `S${p.episode.season}:E${p.episode.episode} · ${p.episode.title}`;
  }
  $("watch-subtitle").textContent = sub;
  $("mini-subtitle").textContent = sub;
  $("watch-parts-row").classList.add("hidden");
}

function updateContextBanner() {
  const p = state.player;
  const banner = $("player-context-banner");
  if (!p.active || p.minimized) { banner.classList.add("hidden"); return; }

  const seasonEps = p.episode ? (p.title?.episodes || []).filter((e) => e.season === p.episode.season) : [];
  const cachedGroups = p.episode ? getCachedSeasonGroups(p.title.imdbId, p.episode.season, seasonEps) : [];
  const nextEp = resolveNextEpisode(p.title?.episodes || [], p.episode, p.coverage, cachedGroups);
  if (p.nextCountdown != null && nextEp) {
    const nextCov = getCachedCoverageForAnchor(p.title.imdbId, nextEp.season, nextEp.episode);
    const nextSet = getSetNumberForAnchor(p.title.imdbId, nextEp.season, nextEp.episode, seasonEps);
    const nextText = nextCov && nextCov.isRemapped
      ? formatCoverageTitle(nextCov, nextSet)
      : nextSet != null
        ? `Set ${nextSet} · ${nextEp.title}`
        : `S${nextEp.season}:E${nextEp.episode} · ${nextEp.title}`;
    banner.classList.remove("hidden");
    banner.innerHTML = `
      <div><b>Next: ${esc(nextText)}</b> starting in ${p.nextCountdown}s</div>
      <div style="display:flex;gap:8px">
        <button class="btn-white btn-sm" id="ctx-play-next">Play Now</button>
        <button class="btn-ghost btn-sm" id="ctx-cancel-next">Cancel</button>
      </div>
    `;
    banner.querySelector("#ctx-play-next").addEventListener("click", () => { clearNextCountdown(); startPlayback(p.title, nextEp); });
    banner.querySelector("#ctx-cancel-next").addEventListener("click", () => { clearNextCountdown(); updateContextBanner(); });
    return;
  }

  const activeSeg = p.segments.find((s) => p.mpv.position >= s.start && p.mpv.position < s.end);
  if (activeSeg) {
    banner.classList.remove("hidden");
    banner.innerHTML = `
      <div><b>${esc(activeSeg.action)}</b></div>
      <button class="btn-white btn-sm" id="ctx-skip-seg">${esc(activeSeg.action)} ›</button>
    `;
    banner.querySelector("#ctx-skip-seg").addEventListener("click", () => invoke("mpv_seek", { seconds: activeSeg.end }).catch(() => {}));
    return;
  }

  banner.classList.add("hidden");
}

function renderSeekbarSegments() {
  const p = state.player;
  const host = $("seekbar-segments");
  host.innerHTML = "";
  if (!p.mpv.duration || !p.segments.length) return;
  for (const s of p.segments) {
    const left = (s.start / p.mpv.duration) * 100;
    const width = Math.max(0.5, ((s.end - s.start) / p.mpv.duration) * 100);
    const d = document.createElement("div");
    d.className = "seekbar-seg-mark";
    d.style.left = `${left}%`;
    d.style.width = `${width}%`;
    host.appendChild(d);
  }
}

function renderWatchDrawer() {
  const p = state.player;
  const host = $("watch-drawer-content");
  if (!p.title) { host.innerHTML = ""; return; }
  host.innerHTML = "";

  const header = document.createElement("div");
  header.innerHTML = `
    <div style="font-size:15px;font-weight:800;margin-bottom:4px">${esc(p.title.title)}</div>
    <div style="font-size:12px;color:var(--muted);line-height:1.45">${esc(p.title.overview || "")}</div>
  `;
  host.appendChild(header);

  if (p.title.kind === "SERIES" && p.title.episodes.length) {
    const season = p.episode?.season ?? 1;
    const eps = p.title.episodes.filter((e) => e.season === season && e.available);
    const cached = getCachedSeasonCoverages(p.title.imdbId, season) || new Map();
    const groups = buildEpisodeCardGroups(eps, cached);

    const inSetSeason = groups.some((g) => g.isCombined);
    const heading = document.createElement("div");
    heading.style.cssText = "font-size:13px;font-weight:800;color:var(--accent);margin-top:6px";
    heading.textContent = `Season ${season} (${groups.length} ${inSetSeason ? "Sets" : "Episodes"})`;
    host.appendChild(heading);

    groups.forEach((group, groupIdx) => {
      const setNum = groupIdx + 1;
      const cardEps = group.episodes;
      const isCombined = cardEps.length >= 2;
      const isNow = p.episode && (
        group.playEpisode.id === p.episode.id ||
        (p.coverage?.isRemapped && group.coverage?.fileEpisodes?.join(",") === p.coverage.fileEpisodes.join(","))
      );
      const row = document.createElement("div");
      row.className = `drawer-ep ${isNow ? "now" : ""}`;
      if (isCombined) {
        row.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:4px;flex-shrink:0">
            ${cardEps.map((ep, idx) => `
              <div class="drawer-ep-thumb">
                <img src="${esc(ep.thumbnail || p.title.backdrop || p.title.poster || "")}" loading="lazy" alt="" />
                <span class="ep-num-tag">E${ep.episode}</span>
                ${idx === 0 && isNow ? `<span class="drawer-ep-badge">NOW</span>` : ""}
              </div>
            `).join("")}
          </div>
          <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px">
            <div class="ep-combo-header">Set ${setNum} (${cardEps.map((e) => `E${e.episode}`).join(", ")})</div>
            ${cardEps.map((ep, idx) => `
              ${idx > 0 ? `<div class="ep-combo-divider"></div>` : ""}
              <div style="font-size:12.5px;font-weight:700;color:${isNow ? "var(--accent)" : "#fff"}">${ep.episode}. ${esc(ep.title)}</div>
              <div style="font-size:11px;color:var(--muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(ep.overview || "")}</div>
            `).join("")}
          </div>
        `;
      } else {
        const ep = cardEps[0];
        row.innerHTML = `
          <div class="drawer-ep-thumb">
            <img src="${esc(ep.thumbnail || p.title.backdrop || p.title.poster || "")}" loading="lazy" alt="" />
            <span class="ep-num-tag">E${ep.episode}</span>
            ${isNow ? `<span class="drawer-ep-badge">NOW</span>` : ""}
          </div>
          <div style="flex:1;min-width:0">
            ${inSetSeason ? `<div class="ep-combo-header">Set ${setNum} (E${ep.episode})</div>` : ""}
            <div style="font-size:12.5px;font-weight:700;color:${isNow ? "var(--accent)" : "#fff"}">${ep.episode}. ${esc(ep.title)}</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(ep.overview || "")}</div>
          </div>
        `;
      }
      row.addEventListener("click", () => {
        if (!isNow) startPlayback(p.title, group.playEpisode);
      });
      host.appendChild(row);
    });
  }
}

// ============================================================================
// Modal System (Sources, Audio, Subtitles, Speed, Fit)
// ============================================================================
function openModal({ title, html, actions = [], onMount = null }) {
  const root = $("modal-root");
  root.classList.remove("hidden");
  root.innerHTML = `
    <div class="modal-card">
      <h3 class="modal-title">${esc(title)}</h3>
      <div class="modal-body">${html}</div>
      ${actions.length ? `<div class="modal-actions">${actions.map((a, i) => `<button class="${a.cls || "btn-ghost"}" data-act="${i}">${esc(a.label)}</button>`).join("")}</div>` : ""}
    </div>
  `;
  actions.forEach((a, i) => {
    root.querySelector(`[data-act="${i}"]`)?.addEventListener("click", a.onClick);
  });
  root.onclick = (e) => { if (e.target === root) closeModal(); };
  if (onMount) onMount(root);
  syncMpvRect(true);
}

function closeModal() {
  $("modal-root").classList.add("hidden");
  $("modal-root").innerHTML = "";
  syncMpvRect(true);
}

function openSourcesModal() {
  const p = state.player;
  const seasonEps = p.episode ? (p.title.episodes || []).filter((e) => e.season === p.episode.season) : [];
  openModal({
    title: "Video Sources",
    html: `<div class="modal-list">${p.sources.length ? p.sources.slice(0, 14).map((s, i) => {
      const q = streamQuality(s);
      const label = q ? `Source ${i + 1} • ${q}` : `Source ${i + 1}`;
      const detail = streamDetailSummary(s, i, p.episode, seasonEps);
      return `<button class="modal-option ${i === p.sourceIdx ? "selected" : ""}" data-idx="${i}">
        <div><div style="font-weight:700">${esc(label)}</div><div style="font-size:11.5px;color:var(--muted)">${esc(detail)}</div></div>
        <span>${i === p.sourceIdx ? "✓" : ""}</span>
      </button>`;
    }).join("") : `<div style="color:var(--muted);font-size:13px">No sources loaded yet.</div>`}</div>`,
    actions: [{ label: "Close", cls: "btn-ghost", onClick: closeModal }],
    onMount(root) {
      root.querySelectorAll("[data-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const i = parseInt(btn.dataset.idx, 10);
          closeModal();
          openSourceAtIndex(i);
        });
      });
    },
  });
}

function openAudioModal() {
  const tracks = state.player.mpv.audioTracks || [];
  openModal({
    title: "Audio Tracks",
    html: `<div class="modal-list">${tracks.length ? tracks.map((t) => `
      <button class="modal-option ${t.selected ? "selected" : ""}" data-aid="${t.id}">
        <span>${esc([t.title, t.lang?.toUpperCase(), t.codec].filter(Boolean).join(" · ") || `Track ${t.id}`)}</span>
        <span>${t.selected ? "✓" : ""}</span>
      </button>`).join("") : `<div style="color:var(--muted);font-size:13px">Audio tracks appear once playback starts.</div>`}</div>`,
    actions: [{ label: "Close", cls: "btn-ghost", onClick: closeModal }],
    onMount(root) {
      root.querySelectorAll("[data-aid]").forEach((b) => b.addEventListener("click", () => {
        invoke("mpv_set_audio_track", { id: parseInt(b.dataset.aid, 10) }).catch(() => {});
        closeModal();
      }));
    },
  });
}

function openSubsModal() {
  const p = state.player;
  const embedded = p.mpv.subTracks || [];
  const ext = p.extSubs || [];
  openModal({
    title: "Subtitles",
    html: `<div class="modal-list">
      <button class="modal-option ${embedded.every((t) => !t.selected) ? "selected" : ""}" data-sid="0"><span>Off</span><span>${embedded.every((t) => !t.selected) ? "✓" : ""}</span></button>
      ${embedded.map((t) => `<button class="modal-option ${t.selected ? "selected" : ""}" data-sid="${t.id}">
        <span>${esc([t.title, t.lang?.toUpperCase(), t.external ? "External" : "Embedded"].filter(Boolean).join(" · ") || `Subtitle ${t.id}`)}</span>
        <span>${t.selected ? "✓" : ""}</span>
      </button>`).join("")}
      ${ext.length ? `<div style="font-size:11.5px;color:var(--accent);font-weight:700;margin-top:8px">OpenSubtitles Online</div>` : ""}
      ${ext.slice(0, 12).map((s, i) => `<button class="modal-option" data-ext="${i}"><span>${esc((s.lang || "und").toUpperCase())} Subtitle #${i + 1}</span><span>+</span></button>`).join("")}
    </div>`,
    actions: [{ label: "Close", cls: "btn-ghost", onClick: closeModal }],
    onMount(root) {
      root.querySelectorAll("[data-sid]").forEach((b) => b.addEventListener("click", () => {
        invoke("mpv_set_sub_track", { id: parseInt(b.dataset.sid, 10) }).catch(() => {});
        closeModal();
      }));
      root.querySelectorAll("[data-ext]").forEach((b) => b.addEventListener("click", () => {
        const sub = ext[parseInt(b.dataset.ext, 10)];
        if (sub?.url) invoke("mpv_add_external_sub", { url: sub.url }).catch(() => {});
        closeModal();
      }));
    },
  });
}

// ============================================================================
// Routing, Events & Keyboard Shortcuts
// ============================================================================
function renderCurrentView() {
  updateRailUI();
  updateTopbar();
  const container = $("view-container");
  if (state.detailStack.length > 0) {
    renderDetail(container, state.detailStack[state.detailStack.length - 1]);
    return;
  }
  if (state.tab === "home") renderHome(container);
  else if (state.tab === "list") renderMyList(container);
  else if (state.tab === "downloads") renderDownloads(container);
  else if (state.tab === "search") renderSearch(container);
  else if (state.tab === "settings") renderSettings(container);
}

async function init() {
  const [savedStore, version] = await Promise.all([
    invoke("store_get_all").catch(() => ({})),
    invoke("get_app_version").catch(() => "1.0.0"),
  ]);
  state.appVersion = version;
  if (savedStore.saved) state.saved = savedStore.saved;
  if (savedStore.progress) state.progress = savedStore.progress;
  if (savedStore.settings) state.settings = { ...state.settings, ...savedStore.settings };
  if (savedStore.simkl) state.simkl = savedStore.simkl;

  await refreshDownloads();
  setInterval(refreshDownloads, 4000);

  // Right-side navigation rail
  $("btn-rail-toggle").addEventListener("click", () => {
    state.settings.railExpanded = !state.settings.railExpanded;
    saveStore("settings", state.settings);
    updateRailUI();
    setTimeout(() => syncMpvRect(true), 200);
  });
  document.querySelectorAll(".rail-btn[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = btn.dataset.tab;
      state.detailStack = [];
      if (state.player.active && !state.player.minimized) minimizePlayer(true);
      renderCurrentView();
    });
  });

  $("btn-back").addEventListener("click", () => {
    if (state.detailStack.length > 0) {
      state.detailStack.pop();
      renderCurrentView();
    }
  });
  $("brand-lockup").addEventListener("click", () => {
    state.tab = "home";
    state.detailStack = [];
    renderCurrentView();
  });
  $("btn-account-chip").addEventListener("click", () => {
    state.tab = "settings";
    state.detailStack = [];
    renderCurrentView();
  });

  // Global search bar
  let searchTimer = null;
  const searchInput = $("global-search-input");
  const clearBtn = $("global-search-clear");
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    clearBtn.classList.toggle("hidden", !searchInput.value);
    clearTimeout(searchTimer);
    if (state.tab !== "search" || state.detailStack.length > 0) {
      state.tab = "search";
      state.detailStack = [];
      if (state.player.active && !state.player.minimized) minimizePlayer(true);
    }
    searchTimer = setTimeout(async () => {
      if (!state.searchQuery.trim()) { state.searchResults = []; renderCurrentView(); return; }
      state.searching = true;
      renderCurrentView();
      state.searchResults = await searchCatalog(state.searchQuery).catch(() => []);
      state.searching = false;
      renderCurrentView();
    }, 380);
  });
  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    state.searchQuery = "";
    state.searchResults = [];
    clearBtn.classList.add("hidden");
    renderCurrentView();
  });

  // Player controls
  $("btn-player-minimize").addEventListener("click", () => minimizePlayer(true));
  $("btn-player-close").addEventListener("click", closePlayer);
  $("btn-player-play").addEventListener("click", () => invoke("mpv_toggle_pause").catch(() => {}));
  $("btn-player-rw").addEventListener("click", () => invoke("mpv_seek_relative", { deltaSeconds: -10 }).catch(() => {}));
  $("btn-player-ff").addEventListener("click", () => invoke("mpv_seek_relative", { deltaSeconds: 10 }).catch(() => {}));
  $("btn-player-next").addEventListener("click", () => {
    const p = state.player;
    const seasonEps = p.episode ? (p.title?.episodes || []).filter((e) => e.season === p.episode.season) : [];
    const cachedGroups = p.episode ? getCachedSeasonGroups(p.title.imdbId, p.episode.season, seasonEps) : [];
    const n = resolveNextEpisode(p.title?.episodes || [], p.episode, p.coverage, cachedGroups);
    if (n) startPlayback(p.title, n);
  });
  $("btn-player-prev").addEventListener("click", () => {
    const p = state.player;
    const seasonEps = p.episode ? (p.title?.episodes || []).filter((e) => e.season === p.episode.season) : [];
    const cachedGroups = p.episode ? getCachedSeasonGroups(p.title.imdbId, p.episode.season, seasonEps) : [];
    const pr = resolvePrevEpisode(p.title?.episodes || [], p.episode, p.coverage, cachedGroups);
    if (pr) startPlayback(p.title, pr);
  });
  $("btn-player-mute").addEventListener("click", () => invoke("mpv_set_mute", { muted: !state.player.mpv.muted }).catch(() => {}));
  $("volume-slider").addEventListener("input", (e) => invoke("mpv_set_volume", { volume: Number(e.target.value) }).catch(() => {}));
  $("btn-player-sources").addEventListener("click", openSourcesModal);
  $("btn-player-audio").addEventListener("click", openAudioModal);
  $("btn-player-subs").addEventListener("click", openSubsModal);
  const speeds = [0.75, 1.0, 1.25, 1.5, 2.0];
  $("btn-player-speed").addEventListener("click", () => {
    const cur = state.player.mpv.speed || 1.0;
    const next = speeds[(speeds.findIndex((s) => Math.abs(s - cur) < 0.05) + 1) % speeds.length];
    $("btn-player-speed").textContent = `${next}×`;
    invoke("mpv_set_speed", { speed: next }).catch(() => {});
  });
  const fits = ["fit", "crop", "stretch"];
  $("btn-player-fit").addEventListener("click", () => {
    const next = fits[(fits.indexOf(state.settings.videoFit) + 1) % fits.length];
    state.settings.videoFit = next;
    saveStore("settings", state.settings);
    $("btn-player-fit").textContent = next[0].toUpperCase() + next.slice(1);
    invoke("mpv_set_video_fit", { mode: next }).catch(() => {});
  });
  $("btn-player-drawer").addEventListener("click", () => {
    state.player.drawerOpen = !state.player.drawerOpen;
    updateWatchOverlayUI();
    setTimeout(() => syncMpvRect(true), 30);
  });
  $("btn-player-fullscreen").addEventListener("click", () => toggleFullscreen());
  $("btn-video-retry").addEventListener("click", () => openSourceAtIndex(state.player.sourceIdx));
  $("btn-video-pick-source").addEventListener("click", openSourcesModal);

  // Seekbar interaction
  const track = $("seekbar-track");
  const seekFromEvent = (e) => {
    if (!state.player.mpv.duration) return;
    const r = track.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    invoke("mpv_seek", { seconds: frac * state.player.mpv.duration }).catch(() => {});
  };
  track.addEventListener("mousedown", (e) => {
    seekFromEvent(e);
    const onMove = (ev) => seekFromEvent(ev);
    const onUp = () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  // Miniplayer
  $("mini-expand-area").addEventListener("click", () => minimizePlayer(false));
  $("mini-play-btn").addEventListener("click", () => invoke("mpv_toggle_pause").catch(() => {}));
  $("mini-close-btn").addEventListener("click", closePlayer);

  // Tauri native mpv events
  await listen("mpv:state", (ev) => handleMpvStateUpdate(ev.payload));
  await listen("mpv:video-click", () => {
    if (state.player.minimized) minimizePlayer(false);
    else invoke("mpv_toggle_pause").catch(() => {});
  });
  await listen("mpv:video-dblclick", () => {
    if (!state.player.minimized) toggleFullscreen();
  });
  await listen("mpv:video-wheel", (ev) => {
    const next = Math.max(0, Math.min(150, (state.player.mpv.volume || 100) + Number(ev.payload || 0)));
    $("volume-slider").value = String(Math.round(next));
    invoke("mpv_set_volume", { volume: next }).catch(() => {});
  });

  // Resize observers for pixel-perfect libmpv HWND alignment
  const ro = new ResizeObserver(() => syncMpvRect());
  ro.observe($("video-slot"));
  ro.observe($("mini-video-slot"));
  window.addEventListener("resize", () => syncMpvRect(true));

  // Desktop keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    const inInput = document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
      e.preventDefault();
      $("btn-rail-toggle").click();
      return;
    }
    if (inInput) return;

    if (e.key === "Escape") {
      if (!$("modal-root").classList.contains("hidden")) closeModal();
      else if (state.player.active && state.player.fullscreen) toggleFullscreen(false);
      else if (state.player.active && !state.player.minimized) minimizePlayer(true);
      else if (state.detailStack.length) { state.detailStack.pop(); renderCurrentView(); }
      return;
    }
    if (!state.player.active || state.player.minimized) return;
    if (e.key === " " || e.key.toLowerCase() === "k") { e.preventDefault(); invoke("mpv_toggle_pause").catch(() => {}); }
    else if (e.key === "ArrowLeft" || e.key.toLowerCase() === "j") { e.preventDefault(); invoke("mpv_seek_relative", { deltaSeconds: -10 }).catch(() => {}); }
    else if (e.key === "ArrowRight" || e.key.toLowerCase() === "l") { e.preventDefault(); invoke("mpv_seek_relative", { deltaSeconds: 10 }).catch(() => {}); }
    else if (e.key === "ArrowUp") {
      e.preventDefault();
      const v = Math.min(150, (state.player.mpv.volume || 100) + 5);
      $("volume-slider").value = String(Math.round(v));
      invoke("mpv_set_volume", { volume: v }).catch(() => {});
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      const v = Math.max(0, (state.player.mpv.volume || 100) - 5);
      $("volume-slider").value = String(Math.round(v));
      invoke("mpv_set_volume", { volume: v }).catch(() => {});
    } else if (e.key.toLowerCase() === "m") { invoke("mpv_set_mute", { muted: !state.player.mpv.muted }).catch(() => {}); }
    else if (e.key.toLowerCase() === "f") { toggleFullscreen(); }
  });

  renderCurrentView();
}

init();
