import {
  ANILIST_CLIENT_ID,
  fetchHomeShelves,
  searchAniList,
  fetchAnimeDetails,
  fetchAniListViewer,
  fetchUserAnimeLists,
  saveAniListEntry,
  fetchSocialActivities,
  postTextActivity,
  toggleActivityLike,
  fetchAnimeMappingAndEpisodes,
  findAnimeSources,
  findAniSkipSegments,
  streamQuality,
  streamSeeds,
  streamIsDub,
  streamMagnet,
} from "./api.js";

const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);
const listen = (ev, cb) => window.__TAURI__.event.listen(ev, cb);

const HOME_GENRES = [
  "All", "Slice of Life", "Music", "Comedy", "Romance", "Action",
  "Adventure", "Fantasy", "Sci-Fi", "Drama", "Mystery", "Sports", "Mahou Shoujo",
];

const LIST_TABS = [
  { id: "CURRENT", label: "Watching" },
  { id: "PLANNING", label: "Plan to Watch" },
  { id: "COMPLETED", label: "Completed" },
  { id: "PAUSED", label: "On Hold" },
  { id: "DROPPED", label: "Dropped" },
];

const state = {
  tab: "home",
  detailStack: [],
  homeGenre: "All",
  homeCache: new Map(),
  listSubTab: "CURRENT",
  socialFilter: "global",
  searchQuery: "",
  searchResults: [],
  searching: false,

  anilist: { token: null, user: null },
  userLists: null,
  localSaved: {},   // id -> { anime, status, progress, updatedAt }
  progress: {},     // `${animeId}/e${epNum}` -> { animeId, epNum, position, duration, completed, updatedAt, anime }
  settings: {
    preferredQuality: "1080p",
    preferDub: false,
    completionPct: 85,
    autoplay: true,
    autoSkipOp: false,
    subScale: 1.0,
    subBlackFill: true,
    videoFit: "fit",
    railExpanded: false,
  },
  downloads: [],
  appVersion: "1.0.0",

  player: {
    active: false,
    minimized: false,
    fullscreen: false,
    drawerOpen: true,
    anime: null,
    mapping: null,
    episode: null,
    offlinePath: null,
    sources: [],
    selectedSource: null,
    sourceIdx: 0,
    torrentId: null,
    segments: [],
    nextCountdown: null,
    nextTimer: null,
    loadingText: "",
    loadingSub: "",
    errorText: null,
    mpv: {
      ready: false, position: 0, duration: 0, buffered: 0, paused: false,
      buffering: false, eof: false, volume: 100, muted: false, speed: 1.0,
      audioTracks: [], subTracks: [],
    },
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

function fmtRelative(epochSec) {
  const diff = Math.max(1, Math.floor(Date.now() / 1000 - epochSec));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function toast(msg) {
  const root = $("toast-root");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function progressKey(animeId, epNum) {
  return `${animeId}/e${epNum}`;
}

async function saveStore(key, value) {
  try { await invoke("store_set", { key, value }); } catch {}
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
  chip.classList.toggle("connected", !!state.anilist.token);
  $("account-chip-label").textContent = state.anilist.user?.name || (state.anilist.token ? "AniList" : "Guest");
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
    const names = { list: "My Lists", downloads: "Downloads", social: "AniList Social", search: "Search", settings: "Settings" };
    pageTitle.textContent = names[state.tab] || "";
    pageTitle.classList.remove("hidden");
  } else {
    pageTitle.classList.add("hidden");
  }
}

// ============================================================================
// Poster Cards & Shelves
// ============================================================================
function createAnimeCard(anime, opts = {}) {
  const card = document.createElement("div");
  card.className = "poster-card";
  const sub = opts.subtitleOverride ?? [
    anime.format || "TV",
    anime.episodesCount ? `${anime.episodesCount} eps` : null,
    anime.seasonYear || null,
  ].filter(Boolean).join(" • ");

  const progBar = opts.progressRatio > 0
    ? `<div class="poster-progress"><div style="width:${Math.min(100, Math.round(opts.progressRatio * 100))}%"></div></div>`
    : "";
  const scorePill = anime.score ? `<div class="poster-score-pill">★ ${esc(anime.score)}</div>` : "";
  const watchedBadge = opts.watched ? `<div class="poster-badge-check" title="Completed">✓</div>` : "";
  const trashBtn = opts.onBulkDelete ? `<button class="poster-hover-trash" title="Delete all downloads for this anime">🗑</button>` : "";

  card.innerHTML = `
    <div class="poster-thumb">
      ${anime.poster ? `<img src="${esc(anime.poster)}" loading="lazy" alt="" />` : ""}
      ${opts.onBulkDelete ? trashBtn : scorePill}
      ${watchedBadge}
      ${progBar}
    </div>
    <div class="poster-name">${esc(anime.title)}</div>
    <div class="poster-sub">${esc(sub)}</div>
  `;

  if (opts.onBulkDelete) {
    card.querySelector(".poster-hover-trash").addEventListener("click", (e) => {
      e.stopPropagation();
      opts.onBulkDelete();
    });
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      opts.onBulkDelete();
    });
  }
  card.addEventListener("click", () => {
    if (opts.onClick) opts.onClick(anime);
    else openAnimeDetail(anime);
  });
  return card;
}

function createShelf(heading, items) {
  if (!items || !items.length) return null;
  const sec = document.createElement("section");
  sec.className = "shelf";
  sec.innerHTML = `
    <div class="shelf-header"><h2 class="shelf-title">${esc(heading)}</h2></div>
    <div class="shelf-wrap">
      <button class="shelf-arrow left">‹</button>
      <div class="shelf-row"></div>
      <button class="shelf-arrow right">›</button>
    </div>
  `;
  const row = sec.querySelector(".shelf-row");
  for (const a of items) row.appendChild(createAnimeCard(a));
  sec.querySelector(".shelf-arrow.left").addEventListener("click", () => row.scrollBy({ left: -640, behavior: "smooth" }));
  sec.querySelector(".shelf-arrow.right").addEventListener("click", () => row.scrollBy({ left: 640, behavior: "smooth" }));
  return sec;
}

// ============================================================================
// Views: Home, Detail, My Lists, Downloads, Social, Search, Settings
// ============================================================================
async function renderHome(container) {
  container.innerHTML = "";
  const bar = document.createElement("div");
  bar.className = "chip-bar";
  for (const g of HOME_GENRES) {
    const b = document.createElement("button");
    b.className = `chip ${state.homeGenre === g ? "active" : ""}`;
    b.textContent = g;
    b.addEventListener("click", () => { state.homeGenre = g; renderHome(container); });
    bar.appendChild(b);
  }
  container.appendChild(bar);

  const body = document.createElement("div");
  body.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Loading AniList catalog…</div></div>`;
  container.appendChild(body);

  let data = state.homeCache.get(state.homeGenre);
  if (!data) {
    try {
      data = await fetchHomeShelves(state.homeGenre, state.anilist.token);
      state.homeCache.set(state.homeGenre, data);
    } catch (e) {
      body.innerHTML = `<div class="empty-state"><h3>Couldn't reach AniList</h3><div>${esc(e.message)}</div></div>`;
      return;
    }
  }
  if (state.tab !== "home" || state.detailStack.length > 0) return;
  body.innerHTML = "";

  const hero = data.trending[0] || data.popular[0];
  if (hero) {
    const heroEl = document.createElement("section");
    heroEl.className = "hero-banner";
    heroEl.innerHTML = `
      <img class="hero-bg" src="${esc(hero.banner || hero.poster || "")}" alt="" />
      <div class="hero-gradient"></div>
      <div class="hero-content">
        <div class="hero-kicker">Trending on AniList · ${esc(hero.format)}</div>
        <h1 class="hero-title">${esc(hero.title)}</h1>
        <div class="hero-meta">
          ${hero.score ? `<span style="color:var(--gold)">★ ${esc(hero.score)}</span>` : ""}
          ${hero.seasonYear ? `<span>${esc(hero.seasonYear)}</span>` : ""}
          ${hero.episodesCount ? `<span>${hero.episodesCount} Episodes</span>` : ""}
          ${hero.genres.slice(0, 3).map((g) => `<span>${esc(g)}</span>`).join(" · ")}
        </div>
        <p class="hero-overview">${esc(hero.overview)}</p>
        <div class="hero-actions">
          <button class="btn-primary" id="hero-play-btn">▶ Watch Ep 1</button>
          <button class="btn-ghost" id="hero-info-btn">ℹ Details</button>
        </div>
      </div>
    `;
    heroEl.querySelector("#hero-play-btn").addEventListener("click", () => startAnimePlayback(hero, 1));
    heroEl.querySelector("#hero-info-btn").addEventListener("click", () => openAnimeDetail(hero));
    body.appendChild(heroEl);
  }

  // Continue Watching Shelf
  const recent = Object.values(state.progress)
    .filter((p) => p.duration > 0 && p.position >= 5 && !p.completed && p.anime)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 12);
  if (recent.length) {
    const sec = document.createElement("section");
    sec.className = "shelf";
    sec.innerHTML = `<div class="shelf-header"><h2 class="shelf-title">Continue Watching</h2></div><div class="shelf-wrap"><div class="shelf-row"></div></div>`;
    const row = sec.querySelector(".shelf-row");
    for (const r of recent) {
      row.appendChild(createAnimeCard(r.anime, {
        subtitleOverride: `Episode ${r.epNum} • ${fmtTime(r.position)}`,
        progressRatio: r.position / r.duration,
        onClick: () => startAnimePlayback(r.anime, r.epNum),
      }));
    }
    body.appendChild(sec);
  }

  const shelves = [
    ["Trending Now", data.trending],
    ["Currently Airing", data.season],
    ["Top Rated Anime", data.top],
    ["All-Time Popular", data.popular],
  ];
  for (const [label, list] of shelves) {
    const s = createShelf(label, list);
    if (s) body.appendChild(s);
  }
}

function openAnimeDetail(anime) {
  state.detailStack.push({ title: anime.title, preview: anime });
  renderCurrentView();
}

async function renderDetail(container, entry) {
  container.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Loading anime &amp; episodes…</div></div>`;
  let anime = entry.full;
  if (!anime) {
    anime = await fetchAnimeDetails(entry.preview.id, state.anilist.token).catch(() => entry.preview);
    entry.full = anime;
  }
  const mapping = entry.mapping || await fetchAnimeMappingAndEpisodes(anime);
  entry.mapping = mapping;
  if (state.detailStack[state.detailStack.length - 1] !== entry) return;

  const listEntry = anime.mediaListEntry || state.localSaved[anime.id];
  const watchedUpTo = listEntry?.progress || 0;
  const nextEpNum = Math.min(mapping.episodes.length || 1, Math.max(1, watchedUpTo + 1));

  container.innerHTML = `
    <div class="detail-hero">
      <img class="detail-hero-bg" src="${esc(anime.banner || anime.poster || "")}" alt="" />
      <div class="detail-hero-grad"></div>
      ${anime.poster ? `<img class="detail-poster" src="${esc(anime.poster)}" alt="" />` : ""}
      <div class="detail-meta-col">
        <h1 class="detail-title">${esc(anime.title)}</h1>
        <div class="detail-subline">
          ${anime.score ? `<span style="color:var(--gold)">★ ${esc(anime.score)}</span>` : ""}
          <span>${esc(anime.format)}</span>
          ${anime.seasonYear ? `<span>${esc(anime.seasonYear)}</span>` : ""}
          ${anime.studios?.length ? `<span>${esc(anime.studios.join(", "))}</span>` : ""}
          ${anime.genres?.length ? `<span>${esc(anime.genres.slice(0, 4).join(" • "))}</span>` : ""}
        </div>
        <p class="detail-overview">${esc(anime.overview)}</p>
        <div class="detail-actions">
          <button id="det-play-btn" class="btn-primary">▶ Watch Episode ${nextEpNum}</button>
          <button id="det-list-btn" class="btn-ghost">${listEntry?.status ? `✓ ${LIST_TABS.find((t) => t.id === listEntry.status)?.label || listEntry.status}` : "+ Add to List"}</button>
          <button id="det-subdub-btn" class="btn-teal">${state.settings.preferDub ? "Audio: DUB" : "Audio: SUB"}</button>
          <button id="det-dl-unwatched" class="btn-ghost">⬇ Download Next 5</button>
        </div>
      </div>
    </div>
    <div class="detail-body" id="detail-body"></div>
  `;

  container.querySelector("#det-play-btn").addEventListener("click", () => startAnimePlayback(anime, nextEpNum, mapping));
  container.querySelector("#det-list-btn").addEventListener("click", () => openListStatusModal(anime, () => renderDetail(container, entry)));
  container.querySelector("#det-subdub-btn").addEventListener("click", () => {
    state.settings.preferDub = !state.settings.preferDub;
    saveStore("settings", state.settings);
    renderDetail(container, entry);
  });
  container.querySelector("#det-dl-unwatched").addEventListener("click", async () => {
    const unwatched = mapping.episodes
      .filter((e) => e.number > watchedUpTo && !state.progress[progressKey(anime.id, e.number)]?.completed)
      .slice(0, 5);
    if (!unwatched.length) { toast("No unwatched episodes left!"); return; }
    toast(`Queueing ${unwatched.length} episode(s)…`);
    for (const ep of unwatched) await queueAnimeDownload(anime, mapping, ep, true);
    refreshDownloads();
  });

  const body = container.querySelector("#detail-body");
  const grid = document.createElement("div");
  grid.className = "episode-grid";
  for (const ep of mapping.episodes) {
    const pk = progressKey(anime.id, ep.number);
    const prog = state.progress[pk];
    const watched = !!prog?.completed || ep.number <= watchedUpTo;
    const dlKey = `al${anime.id}_e${ep.number}`;
    const dl = state.downloads.find((d) => d.key === dlKey);
    const card = document.createElement("div");
    card.className = `episode-card ${watched ? "watched" : ""}`;
    card.innerHTML = `
      <div class="ep-thumb-col">
        <div class="ep-thumb">
          <img src="${esc(ep.thumbnail || anime.banner || anime.poster || "")}" loading="lazy" alt="" />
          <span class="ep-num-tag">EP ${ep.number}</span>
          ${watched ? `<div class="poster-badge-check" style="width:20px;height:20px;font-size:11px;top:4px;right:4px">✓</div>` : ""}
        </div>
        <button class="btn-ghost btn-sm ep-dl-btn" style="width:100%">${dl?.state === "COMPLETE" ? "✓ Saved" : dl?.state === "DOWNLOADING" ? (dl.message || "Downloading…") : "⬇ Download"}</button>
      </div>
      <div class="ep-info-col">
        <div class="ep-title">${ep.number}. ${esc(ep.title)}</div>
        <div class="ep-desc">${esc(ep.overview || "Click to stream in native libmpv with full ASS subtitles.")}</div>
        <div class="ep-actions-row">
          <button class="btn-ghost btn-sm ep-watch-btn">${watched ? "Unwatch" : "Mark Watched"}</button>
        </div>
      </div>
    `;
    card.addEventListener("click", () => startAnimePlayback(anime, ep.number, mapping));
    card.querySelector(".ep-dl-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (dl?.state === "COMPLETE") { startAnimePlayback(anime, ep.number, mapping); return; }
      queueAnimeDownload(anime, mapping, ep);
    });
    card.querySelector(".ep-watch-btn").addEventListener("click", async (e) => {
      e.stopPropagation();
      await toggleEpisodeWatched(anime, ep.number, !watched);
      renderDetail(container, entry);
    });
    grid.appendChild(card);
  }
  body.appendChild(grid);
}

async function renderMyLists(container) {
  container.innerHTML = "";
  if (state.anilist.token && state.anilist.user && !state.userLists) {
    container.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Syncing your AniList library…</div></div>`;
    state.userLists = await fetchUserAnimeLists(state.anilist.user.id, state.anilist.token).catch(() => null);
  }

  const getItemsForTab = (tabId) => {
    if (state.userLists && state.userLists[tabId]) return state.userLists[tabId];
    return Object.values(state.localSaved).filter((x) => x.status === tabId).map((x) => x.anime);
  };

  container.innerHTML = "";
  const bar = document.createElement("div");
  bar.className = "chip-bar";
  for (const t of LIST_TABS) {
    const items = getItemsForTab(t.id);
    const b = document.createElement("button");
    b.className = `chip ${state.listSubTab === t.id ? "active" : ""}`;
    b.textContent = `${t.label} (${items.length})`;
    b.addEventListener("click", () => { state.listSubTab = t.id; renderMyLists(container); });
    bar.appendChild(b);
  }
  if (state.anilist.token) {
    const ref = document.createElement("button");
    ref.className = "chip";
    ref.textContent = "↻ Refresh AniList";
    ref.addEventListener("click", () => { state.userLists = null; renderMyLists(container); });
    bar.appendChild(ref);
  }
  container.appendChild(bar);

  const items = getItemsForTab(state.listSubTab);
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `<h3>Nothing in ${LIST_TABS.find((t) => t.id === state.listSubTab)?.label}</h3><div>${state.anilist.token ? "Add anime from any detail page to sync with AniList." : "Connect your AniList account in Settings, or add titles locally."}</div>`;
    container.appendChild(empty);
    return;
  }
  const grid = document.createElement("div");
  grid.className = "poster-grid";
  for (const a of items) {
    const prog = a.mediaListEntry?.progress;
    const sub = prog != null && a.episodesCount ? `Ep ${prog} / ${a.episodesCount}` : undefined;
    grid.appendChild(createAnimeCard(a, { subtitleOverride: sub, watched: state.listSubTab === "COMPLETED" }));
  }
  container.appendChild(grid);
}

function renderDownloads(container) {
  container.innerHTML = "";
  const dls = state.downloads;
  if (!dls.length) {
    container.innerHTML = `<div class="empty-state"><h3>No Offline Anime Yet</h3><div>Click <b>⬇ Download</b> on any episode to watch completely offline.<br/>Right-click any saved cover (or click its trash icon) to delete an entire series in bulk.</div></div>`;
    return;
  }

  const totalBytes = dls.filter((d) => d.state === "COMPLETE").reduce((s, d) => s + (d.progress?.total || 0), 0);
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
      : `${group.length} ${group.length === 1 ? "Episode" : "Episodes"} Saved${bytes ? ` • ${fmtBytes(bytes)}` : ""}`;
    const cardAnime = { id: parseInt(seriesId.replace(/^al/, ""), 10) || 0, title: first.title, poster: first.poster, format: "TV" };
    grid.appendChild(createAnimeCard(cardAnime, {
      subtitleOverride: sub,
      onClick: () => openAnimeDetail(cardAnime),
      onBulkDelete: () => confirmBulkDeleteSeries(seriesId, first.title, group),
    }));
  }
  container.appendChild(grid);
}

function confirmBulkDeleteSeries(seriesId, titleName, group) {
  const bytes = group.filter((d) => d.state === "COMPLETE").reduce((s, d) => s + (d.progress?.total || 0), 0);
  openModal({
    title: group.length > 1 ? "Delete Series Downloads?" : "Delete Download?",
    html: `<p style="margin:0;color:var(--muted);font-size:13.5px;line-height:1.5">Remove all <b>${group.length}</b> saved ${group.length === 1 ? "episode" : "episodes"} for <b>${esc(titleName)}</b>${bytes ? ` (${fmtBytes(bytes)})` : ""}?</p>`,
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

function renderAniListMarkdown(text) {
  let html = esc(text || "");
  html = html.replace(/img\d*\((https?:\/\/[^)]+)\)/gi, '<img src="$1" loading="lazy" alt="" />');
  html = html.replace(/!\[[^\]]*\]\((https?:\/\/[^)]+)\)/gi, '<img src="$1" loading="lazy" alt="" />');
  html = html.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  html = html.replace(/__([^_]+)__/g, "<b>$1</b>");
  html = html.replace(/~!(.*?)!~/gs, '<span style="background:#262938;color:#262938;border-radius:4px;padding:0 4px" title="Spoiler" onclick="this.style.color=\'#fff\'">$1</span>');
  html = html.replace(/\n/g, "<br/>");
  return html;
}

async function renderSocial(container) {
  container.innerHTML = `<div class="social-wrap"><div class="empty-state"><div class="spinner"></div><div>Loading AniList Social Feed…</div></div></div>`;
  const activities = await fetchSocialActivities(state.socialFilter === "following", state.anilist.token).catch(() => []);
  if (state.tab !== "social" || state.detailStack.length > 0) return;

  container.innerHTML = `<div class="social-wrap" id="social-wrap"></div>`;
  const wrap = container.querySelector("#social-wrap");

  const tabs = document.createElement("div");
  tabs.style.cssText = "display:flex;gap:8px;align-items:center";
  tabs.innerHTML = `
    <button class="chip ${state.socialFilter === "global" ? "active" : ""}" data-sf="global">Global Feed</button>
    ${state.anilist.token ? `<button class="chip ${state.socialFilter === "following" ? "active" : ""}" data-sf="following">Following</button>` : ""}
  `;
  tabs.querySelectorAll("[data-sf]").forEach((b) => b.addEventListener("click", () => {
    state.socialFilter = b.dataset.sf;
    renderSocial(container);
  }));
  wrap.appendChild(tabs);

  if (state.anilist.token) {
    const comp = document.createElement("div");
    comp.className = "composer-card";
    comp.innerHTML = `
      <textarea id="social-input" placeholder="Share an AniList status update… (supports **bold**, ~!spoilers!~, and img(url))"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button id="btn-post-status" class="btn-primary btn-sm">Post to AniList</button>
      </div>
    `;
    comp.querySelector("#btn-post-status").addEventListener("click", async () => {
      const txt = comp.querySelector("#social-input").value.trim();
      if (!txt) return;
      try {
        await postTextActivity(txt, state.anilist.token);
        toast("Posted to AniList!");
        renderSocial(container);
      } catch (e) { toast(`Post failed: ${e.message}`); }
    });
    wrap.appendChild(comp);
  }

  for (const act of activities) {
    const card = document.createElement("div");
    card.className = "activity-card";
    const isList = act.type === "ANIME_LIST";
    const bodyHtml = isList
      ? `<div>${esc(act.status || "")} ${act.progress ? `<b>${esc(act.progress)}</b> of ` : ""}<b>${esc(act.media?.title?.english || act.media?.title?.romaji || "")}</b></div>`
      : renderAniListMarkdown(act.text);
    card.innerHTML = `
      <img class="activity-avatar" src="${esc(act.user?.avatar?.medium || "")}" alt="" />
      <div class="activity-body">
        <div class="activity-head">
          <span class="activity-user">${esc(act.user?.name || "User")}</span>
          <span class="activity-time">${fmtRelative(act.createdAt)}</span>
        </div>
        <div class="activity-text">${bodyHtml}</div>
        <div class="activity-footer">
          <button class="activity-like-btn ${act.isLiked ? "liked" : ""}">♥ ${act.likeCount || 0}</button>
        </div>
      </div>
    `;
    card.querySelector(".activity-like-btn").addEventListener("click", async (e) => {
      if (!state.anilist.token) { toast("Connect AniList in Settings to like posts."); return; }
      try {
        const res = await toggleActivityLike(act.id, state.anilist.token);
        const upd = res.ToggleLikeV2;
        e.currentTarget.classList.toggle("liked", !!upd.isLiked);
        e.currentTarget.textContent = `♥ ${upd.likeCount || 0}`;
      } catch {}
    });
    wrap.appendChild(card);
  }
}

function renderSearch(container) {
  container.innerHTML = "";
  if (state.searching) {
    container.innerHTML = `<div class="empty-state"><div class="spinner"></div><div>Searching AniList for “${esc(state.searchQuery)}”…</div></div>`;
    return;
  }
  if (!state.searchQuery.trim()) {
    container.innerHTML = `<div class="empty-state"><h3>Search Anime on AniList</h3><div>Type in the search bar above (or press <b>Ctrl+K</b>).</div></div>`;
    return;
  }
  if (!state.searchResults.length) {
    container.innerHTML = `<div class="empty-state"><h3>No Anime Found</h3><div>Nothing matched “${esc(state.searchQuery)}”.</div></div>`;
    return;
  }
  const grid = document.createElement("div");
  grid.className = "poster-grid";
  for (const a of state.searchResults) grid.appendChild(createAnimeCard(a));
  container.appendChild(grid);
}

function renderSettings(container) {
  const s = state.settings;
  container.innerHTML = `
    <div class="settings-wrap">
      <div class="card-panel">
        <h3 class="panel-title">AniList Account &amp; Cloud Sync</h3>
        <div class="setting-row">
          <div>
            <div class="setting-label">${state.anilist.token ? `Connected as ${esc(state.anilist.user?.name || "AniList User")}` : "Guest Mode (Local Storage)"}</div>
            <div class="setting-sub">Sync your Watching/Completed lists, episode progress, and Social feed with AniList.</div>
          </div>
          <div style="display:flex;gap:8px">
            ${state.anilist.token
              ? `<button id="btn-al-disconnect" class="btn-danger btn-sm">Disconnect</button>`
              : `<button id="btn-al-connect" class="btn-primary btn-sm">Connect AniList</button>`}
          </div>
        </div>
      </div>

      <div class="card-panel">
        <h3 class="panel-title">Anime Playback &amp; Audio</h3>
        <div class="setting-row">
          <div>
            <div class="setting-label">Preferred Quality</div>
            <div class="setting-sub">Prioritizes healthy Torrentio / Nyaa streams matching this resolution.</div>
          </div>
          <select id="set-quality" class="deck-pill">
            ${["4K", "1080p", "720p", "480p"].map((q) => `<option value="${q}" ${s.preferredQuality === q ? "selected" : ""}>${q}</option>`).join("")}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Prefer English Dub / Dual-Audio</div>
            <div class="setting-sub">Ranks Dub &amp; Dual-Audio releases above Sub-only torrents.</div>
          </div>
          <input id="set-dub" type="checkbox" ${s.preferDub ? "checked" : ""} />
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Autoplay Next Episode</div>
            <div class="setting-sub">Counts down 8 seconds at the end of an episode.</div>
          </div>
          <input id="set-autoplay" type="checkbox" ${s.autoplay ? "checked" : ""} />
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Auto-Skip Opening (AniSkip)</div>
            <div class="setting-sub">Automatically skips verified OP timestamps.</div>
          </div>
          <input id="set-autoskip" type="checkbox" ${s.autoSkipOp ? "checked" : ""} />
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Black Fill Behind Subtitles</div>
            <div class="setting-sub">Full native libmpv ASS/SSA typesetting with optional backdrop.</div>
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
            <div class="setting-label">Nanami Anime Desktop v${esc(state.appVersion)}</div>
            <div id="update-status-text" class="setting-sub">Native libmpv (full .ass subtitles) + librqbit. SHA-256 verified updates.</div>
          </div>
          <button id="btn-check-update" class="btn-ghost btn-sm">Check for Updates</button>
        </div>
      </div>
    </div>
  `;

  container.querySelector("#set-quality").addEventListener("change", (e) => { state.settings.preferredQuality = e.target.value; saveStore("settings", state.settings); });
  container.querySelector("#set-dub").addEventListener("change", (e) => { state.settings.preferDub = e.target.checked; saveStore("settings", state.settings); });
  container.querySelector("#set-autoplay").addEventListener("change", (e) => { state.settings.autoplay = e.target.checked; saveStore("settings", state.settings); });
  container.querySelector("#set-autoskip").addEventListener("change", (e) => { state.settings.autoSkipOp = e.target.checked; saveStore("settings", state.settings); });
  container.querySelector("#set-subbg").addEventListener("change", (e) => {
    state.settings.subBlackFill = e.target.checked;
    saveStore("settings", state.settings);
    invoke("mpv_set_sub_style", { scale: state.settings.subScale, blackFill: state.settings.subBlackFill }).catch(() => {});
  });

  const conn = container.querySelector("#btn-al-connect");
  if (conn) conn.addEventListener("click", openAniListAuthModal);
  const disc = container.querySelector("#btn-al-disconnect");
  if (disc) {
    disc.addEventListener("click", async () => {
      state.anilist = { token: null, user: null };
      state.userLists = null;
      await saveStore("anilist", state.anilist);
      updateRailUI();
      renderSettings(container);
      toast("Disconnected AniList.");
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
          html: `<p style="margin:0;color:var(--muted);font-size:13.5px">Verified SHA-256 installer (${fmtBytes(res.exeSize)}).</p>`,
          actions: [
            { label: "Later", cls: "btn-ghost", onClick: closeModal },
            { label: "Install Now", cls: "btn-primary", onClick: async () => { closeModal(); toast("Downloading & verifying…"); await invoke("install_app_update", { expectedSha256: res.sha256 }).catch((e) => toast(`Update failed: ${e}`)); } },
          ],
        });
      } else {
        lbl.textContent = `You're up to date (v${res.currentVersion}).`;
      }
    } catch (e) { lbl.textContent = `Could not check updates: ${e}`; }
  });
}

function openAniListAuthModal() {
  const authUrl = `https://anilist.co/api/v2/oauth/authorize?client_id=${ANILIST_CLIENT_ID}&response_type=token`;
  openModal({
    title: "Connect AniList Account",
    html: `
      <p style="margin:0;color:var(--muted);font-size:13px;line-height:1.5">Click <b>Authorize in Browser</b> to approve Nanami Anime on AniList, then paste the access token (or full callback URL) below:</p>
      <input id="al-token-input" class="modal-input" type="password" placeholder="Paste AniList access token or callback URL…" />
    `,
    actions: [
      { label: "Authorize in Browser", cls: "btn-teal", onClick: () => invoke("open_external_url", { url: authUrl }) },
      { label: "Cancel", cls: "btn-ghost", onClick: closeModal },
      {
        label: "Connect",
        cls: "btn-primary",
        onClick: async () => {
          let raw = ($("al-token-input")?.value || "").trim();
          const m = /access_token=([^&]+)/.exec(raw);
          if (m) raw = decodeURIComponent(m[1]);
          if (!raw) { toast("Please paste your AniList token."); return; }
          try {
            const viewer = await fetchAniListViewer(raw);
            state.anilist = { token: raw, user: viewer };
            state.userLists = null;
            await saveStore("anilist", state.anilist);
            closeModal();
            updateRailUI();
            renderCurrentView();
            toast(`Connected to AniList as ${viewer.name}!`);
          } catch (e) { toast(`Invalid token: ${e.message}`); }
        },
      },
    ],
  });
}

function openListStatusModal(anime, onDone) {
  const cur = (anime.mediaListEntry || state.localSaved[anime.id])?.status || null;
  openModal({
    title: `My List · ${anime.title}`,
    html: `<div class="modal-list">${LIST_TABS.map((t) => `
      <button class="modal-option ${cur === t.id ? "selected" : ""}" data-status="${t.id}">
        <span>${t.label}</span><span>${cur === t.id ? "✓" : ""}</span>
      </button>`).join("")}</div>`,
    onMount(root) {
      root.querySelectorAll("[data-status]").forEach((b) => b.addEventListener("click", async () => {
        const st = b.dataset.status;
        state.localSaved[anime.id] = { anime, status: st, progress: anime.mediaListEntry?.progress || 0, updatedAt: Date.now() };
        saveStore("localSaved", state.localSaved);
        if (state.anilist.token) {
          await saveAniListEntry(anime.id, { status: st }, state.anilist.token).catch(() => {});
          state.userLists = null;
        }
        closeModal();
        toast(`Saved to ${LIST_TABS.find((t) => t.id === st)?.label}`);
        onDone();
      }));
    },
  });
}

async function toggleEpisodeWatched(anime, epNum, watched) {
  const pk = progressKey(anime.id, epNum);
  if (watched) {
    state.progress[pk] = { animeId: anime.id, epNum, position: 1, duration: 1, completed: true, updatedAt: Date.now(), anime };
    if (state.anilist.token) {
      const status = anime.episodesCount && epNum >= anime.episodesCount ? "COMPLETED" : "CURRENT";
      saveAniListEntry(anime.id, { status, progress: epNum }, state.anilist.token).catch(() => {});
      state.userLists = null;
    }
  } else {
    delete state.progress[pk];
  }
  await saveStore("progress", state.progress);
}

async function queueAnimeDownload(anime, mapping, ep, silent = false) {
  try {
    const sources = await findAnimeSources(anime, mapping, ep.number, state.settings.preferDub, state.settings.preferredQuality);
    if (!sources.length) { if (!silent) toast("No downloadable sources found."); return; }
    const best = sources[0];
    const item = {
      key: `al${anime.id}_e${ep.number}`,
      seriesId: `al${anime.id}`,
      title: anime.title,
      kind: "ANIME",
      poster: anime.poster,
      season: mapping.seasonNumber || 1,
      episode: ep.number,
      episodeTitle: ep.title,
      state: "QUEUED",
      message: "Starting…",
      filePath: null,
      progress: null,
      coveredEpisodes: [],
      segmentLabel: null,
      sourceKey: best.infoHash ? `bt:${best.infoHash.toLowerCase()}:${best.fileIdx ?? -1}` : null,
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
    if (!silent) toast(`Downloading Ep ${ep.number} of ${anime.title}`);
    refreshDownloads();
  } catch (e) { if (!silent) toast(`Download failed: ${e}`); }
}

// ============================================================================
// Playback Engine (Native libmpv with full ASS/SSA + librqbit + AniSkip)
// ============================================================================
async function startAnimePlayback(anime, epNum = 1, existingMapping = null) {
  const p = state.player;
  clearNextCountdown();
  if (p.statsInterval) { clearInterval(p.statsInterval); p.statsInterval = null; }
  await invoke("mpv_stop").catch(() => {});
  await invoke("torrent_stop_stream").catch(() => {});

  const mapping = existingMapping || await fetchAnimeMappingAndEpisodes(anime);
  const ep = mapping.episodes.find((e) => e.number === epNum) || { number: epNum, title: `Episode ${epNum}` };

  p.active = true;
  p.minimized = false;
  p.anime = anime;
  p.mapping = mapping;
  p.episode = ep;
  p.sources = [];
  p.selectedSource = null;
  p.sourceIdx = 0;
  p.torrentId = null;
  p.segments = [];
  p.errorText = null;
  p.loadingText = `Finding fastest ${state.settings.preferDub ? "Dub" : "Sub"} source…`;
  p.loadingSub = "";
  p.mpv = { ...p.mpv, ready: false, position: 0, duration: 0, buffered: 0, eof: false, paused: false };

  updateWatchOverlayUI();
  renderWatchDrawer();

  const dlKey = `al${anime.id}_e${ep.number}`;
  const offline = await invoke("vault_get_completed", {
    key: dlKey, seriesId: `al${anime.id}`, season: mapping.seasonNumber || 1, episode: ep.number,
  }).catch(() => null);

  if (offline && offline.filePath) {
    p.offlinePath = offline.filePath;
    p.loadingText = "Opening saved offline episode…";
    updateWatchOverlayUI();
    await loadIntoMpv(offline.filePath);
    return;
  }

  p.offlinePath = null;
  findAniSkipSegments(mapping.malId || anime.idMal, ep.number).then((segs) => {
    if (state.player.anime?.id === anime.id && state.player.episode?.number === ep.number) {
      p.segments = segs;
      renderSeekbarSegments();
    }
  });

  try {
    const sources = await findAnimeSources(anime, mapping, ep.number, state.settings.preferDub, state.settings.preferredQuality);
    if (p.anime?.id !== anime.id || p.episode?.number !== ep.number) return;
    p.sources = sources;
    if (!sources.length) {
      p.errorText = "No playable sources found on Torrentio or Nyaa for this episode.";
      updateWatchOverlayUI();
      return;
    }
    await openSourceAtIndex(0);
  } catch (e) {
    p.errorText = e.message || "Could not reach anime sources.";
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
  if (p.statsInterval) { clearInterval(p.statsInterval); p.statsInterval = null; }

  const q = streamQuality(src) || "";
  $("btn-player-sources").textContent = q ? `Source ${idx + 1} · ${q}` : `Source ${idx + 1}`;
  $("btn-player-subdub").textContent = state.settings.preferDub ? "DUB" : "SUB";

  try {
    if (src.url && src.url.startsWith("https://")) {
      p.loadingText = "Connecting to stream…";
      updateWatchOverlayUI();
      await loadIntoMpv(src.url);
    } else {
      const magnet = streamMagnet(src);
      if (!magnet) throw new Error("Invalid torrent source.");
      p.loadingText = "Resolving Nyaa / DHT peers…";
      p.loadingSub = `Source ${idx + 1} of ${p.sources.length}`;
      updateWatchOverlayUI();
      const info = await invoke("torrent_start_stream", {
        magnetUri: magnet,
        fileIdx: src.fileIdx ?? null,
        filenameHint: src.behaviorHints?.filename || null,
        season: p.mapping?.seasonNumber || 1,
        episode: p.episode?.number || 1,
      });
      if (p.selectedSource !== src || !p.active) return;
      p.torrentId = info.torrentId;
      p.loadingText = "Buffering in native libmpv…";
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
  const pk = progressKey(p.anime.id, p.episode.number);
  const prev = state.progress[pk];
  const resumeSec = prev && !prev.completed && prev.position >= 5 ? prev.position : 0;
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
  if (p.fullscreen) { p.fullscreen = false; await invoke("window_set_fullscreen", { fullscreen: false }).catch(() => {}); }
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

function getAdjacentEpisode(delta) {
  const p = state.player;
  if (!p.mapping || !p.episode) return null;
  const idx = p.mapping.episodes.findIndex((e) => e.number === p.episode.number);
  return idx >= 0 ? (p.mapping.episodes[idx + delta] || null) : null;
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

  $("time-current").textContent = fmtTime(snap.position);
  $("time-duration").textContent = fmtTime(snap.duration);
  const pct = snap.duration > 0 ? Math.min(100, (snap.position / snap.duration) * 100) : 0;
  const bufPct = snap.duration > 0 ? Math.min(100, (snap.buffered / snap.duration) * 100) : 0;
  $("seekbar-progress").style.width = `${pct}%`;
  $("seekbar-buffered").style.width = `${bufPct}%`;
  $("seekbar-thumb").style.left = `${pct}%`;
  $("mini-progress-bar").style.width = `${pct}%`;

  const playSvg = snap.paused ? `<path d="M8 5v14l11-7z"/>` : `<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>`;
  $("ic-play-pause").innerHTML = playSvg;
  $("mini-play-icon").innerHTML = playSvg;

  updateContextBanner();

  if (state.settings.autoSkipOp && !snap.paused && p.segments.length) {
    const op = p.segments.find((s) => s.type === "op" && snap.position >= s.start && snap.position < s.end - 1);
    if (op && !op._skipped) { op._skipped = true; invoke("mpv_seek", { seconds: op.end }).catch(() => {}); }
  }

  if (snap.ready && snap.duration > 5 && snap.position > 1) recordPlaybackProgress(snap.position, snap.duration);

  if (snap.eof && state.settings.autoplay && p.nextCountdown == null) {
    const nextEp = getAdjacentEpisode(1);
    if (nextEp) {
      p.nextCountdown = 8;
      updateContextBanner();
      p.nextTimer = setInterval(() => {
        if (!p.active || p.nextCountdown == null) { clearNextCountdown(); return; }
        p.nextCountdown--;
        if (p.nextCountdown <= 0) {
          clearNextCountdown();
          startAnimePlayback(p.anime, nextEp.number, p.mapping);
        } else {
          updateContextBanner();
        }
      }, 1000);
    }
  }
}

let lastPersistAt = 0;
function recordPlaybackProgress(posSec, durSec) {
  const now = Date.now();
  const p = state.player;
  const completed = posSec >= durSec * (state.settings.completionPct / 100);
  if (!completed && now - lastPersistAt < 4000) return;
  lastPersistAt = now;

  const pk = progressKey(p.anime.id, p.episode.number);
  const prev = state.progress[pk];
  const wasCompleted = !!prev?.completed;
  state.progress[pk] = {
    animeId: p.anime.id, epNum: p.episode.number, position: posSec, duration: durSec,
    completed: wasCompleted || completed, updatedAt: now, anime: p.anime,
  };
  if (completed && !wasCompleted && state.anilist.token) {
    const status = p.anime.episodesCount && p.episode.number >= p.anime.episodesCount ? "COMPLETED" : "CURRENT";
    saveAniListEntry(p.anime.id, { status, progress: p.episode.number }, state.anilist.token).catch(() => {});
    state.userLists = null;
  }
  saveStore("progress", state.progress);
}

function updateWatchOverlayUI() {
  const p = state.player;
  $("watch-overlay").classList.toggle("hidden", !p.active || p.minimized);
  $("watch-overlay").classList.toggle("fullscreen-mode", p.fullscreen);
  $("right-rail").classList.toggle("hidden", p.active && p.fullscreen && !p.minimized);
  $("topbar").classList.toggle("hidden", p.active && !p.minimized);
  $("miniplayer").classList.toggle("hidden", !p.active || !p.minimized);
  $("app").classList.toggle("has-miniplayer", p.active && p.minimized);
  $("watch-drawer").classList.toggle("collapsed", !p.drawerOpen || p.fullscreen);

  const showStatus = p.active && !p.minimized && (!p.mpv.ready || !!p.errorText);
  $("video-status-layer").classList.toggle("hidden", !showStatus);
  if (showStatus) {
    $("video-status-text").textContent = p.errorText || p.loadingText || "Buffering…";
    $("video-status-sub").textContent = p.errorText ? "Try another source or switch Sub/Dub." : (p.loadingSub || "");
    $("video-status-layer").querySelector(".spinner").classList.toggle("hidden", !!p.errorText);
    $("video-error-actions").classList.toggle("hidden", !p.errorText);
  }

  $("btn-player-next").classList.toggle("hidden", !getAdjacentEpisode(1));
  $("btn-player-prev").classList.toggle("hidden", !getAdjacentEpisode(-1));

  if (p.anime) {
    $("watch-title").textContent = p.anime.title;
    $("mini-title").textContent = p.anime.title;
    const sub = p.episode ? `Episode ${p.episode.number} · ${p.episode.title}` : p.anime.format;
    $("watch-subtitle").textContent = sub;
    $("mini-subtitle").textContent = sub;
  }
  requestAnimationFrame(() => syncMpvRect());
}

function updateContextBanner() {
  const p = state.player;
  const banner = $("player-context-banner");
  if (!p.active || p.minimized) { banner.classList.add("hidden"); return; }

  const nextEp = getAdjacentEpisode(1);
  if (p.nextCountdown != null && nextEp) {
    banner.classList.remove("hidden");
    banner.innerHTML = `
      <div><b>Next: Episode ${nextEp.number} · ${esc(nextEp.title)}</b> starting in ${p.nextCountdown}s</div>
      <div style="display:flex;gap:8px">
        <button class="btn-primary btn-sm" id="ctx-play-next">Play Now</button>
        <button class="btn-ghost btn-sm" id="ctx-cancel-next">Cancel</button>
      </div>
    `;
    banner.querySelector("#ctx-play-next").addEventListener("click", () => { clearNextCountdown(); startAnimePlayback(p.anime, nextEp.number, p.mapping); });
    banner.querySelector("#ctx-cancel-next").addEventListener("click", () => { clearNextCountdown(); updateContextBanner(); });
    return;
  }

  const seg = p.segments.find((s) => p.mpv.position >= s.start && p.mpv.position < s.end);
  if (seg) {
    banner.classList.remove("hidden");
    banner.innerHTML = `<div><b>${esc(seg.action)}</b></div><button class="btn-primary btn-sm" id="ctx-skip-seg">${esc(seg.action)} ›</button>`;
    banner.querySelector("#ctx-skip-seg").addEventListener("click", () => invoke("mpv_seek", { seconds: seg.end }).catch(() => {}));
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
    const d = document.createElement("div");
    d.className = "seekbar-seg-mark";
    d.style.left = `${(s.start / p.mpv.duration) * 100}%`;
    d.style.width = `${Math.max(0.5, ((s.end - s.start) / p.mpv.duration) * 100)}%`;
    host.appendChild(d);
  }
}

function renderWatchDrawer() {
  const p = state.player;
  const host = $("watch-drawer-content");
  if (!p.anime) { host.innerHTML = ""; return; }
  host.innerHTML = `
    <div style="font-size:15px;font-weight:800">${esc(p.anime.title)}</div>
    <div style="font-size:12px;color:var(--muted);line-height:1.45">${esc(p.anime.overview || "")}</div>
    <div style="font-size:13px;font-weight:800;color:var(--accent);margin-top:4px">Episodes (${p.mapping?.episodes?.length || 0})</div>
  `;
  for (const ep of (p.mapping?.episodes || [])) {
    const isNow = p.episode?.number === ep.number;
    const row = document.createElement("div");
    row.className = `drawer-ep ${isNow ? "now" : ""}`;
    row.innerHTML = `
      <div class="drawer-ep-thumb">
        <img src="${esc(ep.thumbnail || p.anime.banner || p.anime.poster || "")}" loading="lazy" alt="" />
        ${isNow ? `<span class="drawer-ep-badge">NOW</span>` : ""}
      </div>
      <div style="flex:1;min-width:0">
        <div style="font-size:12.5px;font-weight:700;color:${isNow ? "var(--accent)" : "#fff"}">${ep.number}. ${esc(ep.title)}</div>
        <div style="font-size:11px;color:var(--muted);margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(ep.overview || "")}</div>
      </div>
    `;
    row.addEventListener("click", () => { if (!isNow) startAnimePlayback(p.anime, ep.number, p.mapping); });
    host.appendChild(row);
  }
}

// ============================================================================
// Modals (Sources, Audio, Subtitles)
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
  actions.forEach((a, i) => root.querySelector(`[data-act="${i}"]`)?.addEventListener("click", a.onClick));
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
  openModal({
    title: "Anime Video Sources",
    html: `<div class="modal-list">${p.sources.length ? p.sources.slice(0, 14).map((s, i) => {
      const q = streamQuality(s) || "HD";
      const seeds = streamSeeds(s);
      const dub = streamIsDub(s) ? "Dual/Dub" : "Sub";
      const firstLine = String(s.title || s.name || "").split("\n")[0].slice(0, 70);
      return `<button class="modal-option ${i === p.sourceIdx ? "selected" : ""}" data-idx="${i}">
        <div><div style="font-weight:700">Source ${i + 1} · ${esc(q)} · ${dub} · ${seeds} peers</div><div style="font-size:11.5px;color:var(--muted)">${esc(firstLine)}</div></div>
        <span>${i === p.sourceIdx ? "✓" : ""}</span>
      </button>`;
    }).join("") : `<div style="color:var(--muted);font-size:13px">No sources loaded yet.</div>`}</div>`,
    actions: [{ label: "Close", cls: "btn-ghost", onClick: closeModal }],
    onMount(root) {
      root.querySelectorAll("[data-idx]").forEach((b) => b.addEventListener("click", () => {
        const i = parseInt(b.dataset.idx, 10);
        closeModal();
        openSourceAtIndex(i);
      }));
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
  const embedded = state.player.mpv.subTracks || [];
  openModal({
    title: "Subtitles (Native libmpv ASS / SRT)",
    html: `<div class="modal-list">
      <button class="modal-option ${embedded.every((t) => !t.selected) ? "selected" : ""}" data-sid="0"><span>Off</span><span>${embedded.every((t) => !t.selected) ? "✓" : ""}</span></button>
      ${embedded.map((t) => `<button class="modal-option ${t.selected ? "selected" : ""}" data-sid="${t.id}">
        <span>${esc([t.title, t.lang?.toUpperCase(), t.external ? "External" : "Embedded"].filter(Boolean).join(" · ") || `Subtitle ${t.id}`)}</span>
        <span>${t.selected ? "✓" : ""}</span>
      </button>`).join("")}
    </div>`,
    actions: [{ label: "Close", cls: "btn-ghost", onClick: closeModal }],
    onMount(root) {
      root.querySelectorAll("[data-sid]").forEach((b) => b.addEventListener("click", () => {
        invoke("mpv_set_sub_track", { id: parseInt(b.dataset.sid, 10) }).catch(() => {});
        closeModal();
      }));
    },
  });
}

// ============================================================================
// Routing & Initialization
// ============================================================================
function renderCurrentView() {
  updateRailUI();
  updateTopbar();
  const container = $("view-container");
  if (state.detailStack.length > 0) { renderDetail(container, state.detailStack[state.detailStack.length - 1]); return; }
  if (state.tab === "home") renderHome(container);
  else if (state.tab === "list") renderMyLists(container);
  else if (state.tab === "downloads") renderDownloads(container);
  else if (state.tab === "social") renderSocial(container);
  else if (state.tab === "search") renderSearch(container);
  else if (state.tab === "settings") renderSettings(container);
}

async function init() {
  const [savedStore, version] = await Promise.all([
    invoke("store_get_all").catch(() => ({})),
    invoke("get_app_version").catch(() => "1.0.0"),
  ]);
  state.appVersion = version;
  if (savedStore.anilist) state.anilist = savedStore.anilist;
  if (savedStore.localSaved) state.localSaved = savedStore.localSaved;
  if (savedStore.progress) state.progress = savedStore.progress;
  if (savedStore.settings) state.settings = { ...state.settings, ...savedStore.settings };

  await refreshDownloads();
  setInterval(refreshDownloads, 4000);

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

  $("btn-back").addEventListener("click", () => { if (state.detailStack.length) { state.detailStack.pop(); renderCurrentView(); } });
  $("brand-lockup").addEventListener("click", () => { state.tab = "home"; state.detailStack = []; renderCurrentView(); });
  $("btn-account-chip").addEventListener("click", () => { state.tab = "settings"; state.detailStack = []; renderCurrentView(); });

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
      state.searchResults = await searchAniList(state.searchQuery, state.anilist.token).catch(() => []);
      state.searching = false;
      renderCurrentView();
    }, 380);
  });
  clearBtn.addEventListener("click", () => { searchInput.value = ""; state.searchQuery = ""; state.searchResults = []; clearBtn.classList.add("hidden"); renderCurrentView(); });

  // Player Controls
  $("btn-player-minimize").addEventListener("click", () => minimizePlayer(true));
  $("btn-player-close").addEventListener("click", closePlayer);
  $("btn-player-play").addEventListener("click", () => invoke("mpv_toggle_pause").catch(() => {}));
  $("btn-player-rw").addEventListener("click", () => invoke("mpv_seek_relative", { deltaSeconds: -10 }).catch(() => {}));
  $("btn-player-ff").addEventListener("click", () => invoke("mpv_seek_relative", { deltaSeconds: 10 }).catch(() => {}));
  $("btn-player-next").addEventListener("click", () => { const n = getAdjacentEpisode(1); if (n) startAnimePlayback(state.player.anime, n.number, state.player.mapping); });
  $("btn-player-prev").addEventListener("click", () => { const pr = getAdjacentEpisode(-1); if (pr) startAnimePlayback(state.player.anime, pr.number, state.player.mapping); });
  $("btn-player-mute").addEventListener("click", () => invoke("mpv_set_mute", { muted: !state.player.mpv.muted }).catch(() => {}));
  $("volume-slider").addEventListener("input", (e) => invoke("mpv_set_volume", { volume: Number(e.target.value) }).catch(() => {}));
  $("btn-player-subdub").addEventListener("click", () => {
    state.settings.preferDub = !state.settings.preferDub;
    saveStore("settings", state.settings);
    $("btn-player-subdub").textContent = state.settings.preferDub ? "DUB" : "SUB";
    if (state.player.anime && state.player.episode) startAnimePlayback(state.player.anime, state.player.episode.number, state.player.mapping);
  });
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
  $("btn-player-drawer").addEventListener("click", () => { state.player.drawerOpen = !state.player.drawerOpen; updateWatchOverlayUI(); setTimeout(() => syncMpvRect(true), 30); });
  $("btn-player-fullscreen").addEventListener("click", () => toggleFullscreen());
  $("btn-video-retry").addEventListener("click", () => openSourceAtIndex(state.player.sourceIdx));
  $("btn-video-pick-source").addEventListener("click", openSourcesModal);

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

  $("mini-expand-area").addEventListener("click", () => minimizePlayer(false));
  $("mini-play-btn").addEventListener("click", () => invoke("mpv_toggle_pause").catch(() => {}));
  $("mini-close-btn").addEventListener("click", closePlayer);

  await listen("mpv:state", (ev) => handleMpvStateUpdate(ev.payload));
  await listen("mpv:video-click", () => { if (state.player.minimized) minimizePlayer(false); else invoke("mpv_toggle_pause").catch(() => {}); });
  await listen("mpv:video-dblclick", () => { if (!state.player.minimized) toggleFullscreen(); });
  await listen("mpv:video-wheel", (ev) => {
    const next = Math.max(0, Math.min(150, (state.player.mpv.volume || 100) + Number(ev.payload || 0)));
    $("volume-slider").value = String(Math.round(next));
    invoke("mpv_set_volume", { volume: next }).catch(() => {});
  });

  const ro = new ResizeObserver(() => syncMpvRect());
  ro.observe($("video-slot"));
  ro.observe($("mini-video-slot"));
  window.addEventListener("resize", () => syncMpvRect(true));

  window.addEventListener("keydown", (e) => {
    const inInput = document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); searchInput.focus(); searchInput.select(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); $("btn-rail-toggle").click(); return; }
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
    else if (e.key === "ArrowUp") { e.preventDefault(); const v = Math.min(150, (state.player.mpv.volume || 100) + 5); $("volume-slider").value = String(Math.round(v)); invoke("mpv_set_volume", { volume: v }).catch(() => {}); }
    else if (e.key === "ArrowDown") { e.preventDefault(); const v = Math.max(0, (state.player.mpv.volume || 100) - 5); $("volume-slider").value = String(Math.round(v)); invoke("mpv_set_volume", { volume: v }).catch(() => {}); }
    else if (e.key.toLowerCase() === "m") { invoke("mpv_set_mute", { muted: !state.player.mpv.muted }).catch(() => {}); }
    else if (e.key.toLowerCase() === "f") { toggleFullscreen(); }
  });

  renderCurrentView();
}

init();
