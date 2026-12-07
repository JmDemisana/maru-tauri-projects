// Nanami Anime Desktop: AniList GraphQL, Split Lists, Social, Profiles, ANI.ZIP + Kitsu, Torrentio/Nyaa, OpenSubtitles, AniSkip

const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);

export const ANILIST_API = "https://graphql.anilist.co";
export const ANILIST_CLIENT_ID = "52524";
export const ANILIST_REDIRECT_URI = "https://maruchan.pages.dev/anilist-integration";

export async function exchangeAniListCode(code) {
  const endpoints = [
    "https://maruchan.pages.dev/api/anilist-token",
    "https://maru-api-wine.vercel.app/api/anilist-token",
  ];
  let lastErr = null;
  for (const url of endpoints) {
    try {
      const res = await proxyFetchRaw(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          code,
          redirectUri: ANILIST_REDIRECT_URI,
          clientId: ANILIST_CLIENT_ID,
        }),
        timeoutMs: 18000,
      });
      const data = JSON.parse(res.body || "{}");
      if (res.ok && data.access_token) return data.access_token;
      lastErr = new Error(data.error_description || data.message || data.error || `HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("AniList token exchange failed.");
}
export const TORRENTIO = "https://torrentio.strem.fun";
export const ANIZIP = "https://api.ani.zip/mappings";
export const ANISKIP = "https://api.aniskip.com/v2/skip-times";
export const OPENSUBS = ["https://opensubtitles-v3.strem.io", "https://opensubtitles.strem.io"];

const ANIME_TRACKERS = [
  "http://nyaa.tracker.wf:7777/announce",
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://exodus.desync.com:6969/announce",
];

const mappingCache = new Map();
const detailCache = new Map();

export class AniListError extends Error {
  constructor(message, kind = "network", retryAfterSec = 0) {
    super(message);
    this.kind = kind;
    this.retryAfterSec = retryAfterSec;
  }
}

export async function proxyFetchRaw(url, options = {}) {
  return invoke("http_fetch", {
    req: {
      url,
      method: options.method || "GET",
      headers: options.headers || {},
      body: options.body || null,
      timeoutMs: options.timeoutMs || 18000,
    },
  });
}

export async function proxyFetch(url, options = {}) {
  const res = await proxyFetchRaw(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.body;
}

export async function proxyJson(url, options = {}) {
  return JSON.parse(await proxyFetch(url, options));
}

export async function aniListQuery(query, variables = {}, token = null) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await proxyFetchRaw(ANILIST_API, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      timeoutMs: 20000,
    });
  } catch (e) {
    throw new AniListError("Could not reach AniList right now. Check your internet connection.", "network", 0);
  }
  if (res.status === 429) {
    const retryHdr = res.headers?.["retry-after"] || res.headers?.["Retry-After"];
    const sec = Math.max(10, Math.min(120, parseInt(retryHdr || "60", 10) || 60));
    throw new AniListError(`AniList is busy right now. Trying again in ${sec}s…`, "rate_limit", sec);
  }
  if (res.status >= 500) {
    throw new AniListError("AniList is temporarily unavailable. Try again shortly.", "server", 0);
  }
  if (!res.ok) {
    throw new AniListError("Couldn't reach AniList right now. Please try again.", "network", 0);
  }
  const parsed = JSON.parse(res.body);
  if (parsed.errors?.length) {
    const msg = parsed.errors[0].message || "Couldn't load data from AniList.";
    if (/too many requests/i.test(msg)) throw new AniListError("AniList is busy right now. Please try again shortly.", "rate_limit", 60);
    throw new AniListError(msg, "graphql", 0);
  }
  return parsed.data;
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

export function formatSeasonLabel(season, year) {
  if (!season && !year) return "";
  const s = season ? season[0].toUpperCase() + season.slice(1).toLowerCase() : "";
  return [s, year].filter(Boolean).join(" ");
}

export function deriveAnimeAdvisory(anime) {
  const genres = (anime?.genres || []).map((g) => g.toLowerCase());
  const tags = (anime?.tags || []).filter((t) => !t.isMediaSpoiler && (t.rank || 0) >= 45);
  const tagNames = tags.map((t) => String(t.name || "").toLowerCase());
  const warnings = [];
  if (anime?.isAdult || genres.includes("hentai")) {
    return { badge: "18+", level: "mature", summary: "Explicit Adult Content" };
  }
  if (genres.includes("ecchi") || tagNames.some((t) => t.includes("nudity") || t.includes("ecchi"))) warnings.push("Suggestive Themes");
  if (tagNames.some((t) => t.includes("gore") || t.includes("torture"))) warnings.push("Graphic Violence");
  else if (genres.includes("action") || genres.includes("horror") || tagNames.some((t) => t.includes("violence"))) warnings.push("Violence");
  if (genres.includes("psychological") || genres.includes("thriller") || genres.includes("horror")) warnings.push("Intense Themes");
  if (tagNames.some((t) => t.includes("drugs") || t.includes("alcohol") || t.includes("smoking"))) warnings.push("Substance Use");
  if (tagNames.some((t) => t.includes("gore")) || genres.includes("ecchi") || genres.includes("horror")) {
    return { badge: "16+", level: "teen16", summary: warnings.slice(0, 3).join(", ") || "Mature Themes" };
  }
  if (genres.includes("action") || genres.includes("drama") || genres.includes("thriller") || genres.includes("supernatural")) {
    return { badge: "14+", level: "teen", summary: warnings.slice(0, 3).join(", ") || "Action & Dramatic Themes" };
  }
  return { badge: "PG", level: "pg", summary: warnings.slice(0, 2).join(", ") || "General Anime Audience" };
}

export function normalizeAnime(m) {
  if (!m || !m.id) return null;
  const engVas = (m.characters?.edges || []).some((e) => Array.isArray(e.voiceActors) && e.voiceActors.length > 0);
  const dubLink = (m.externalLinks || []).some((l) => /crunchyroll|funimation|hidive|netflix|hulu|disney/i.test(l.site || ""));
  const hasEnglishDub = engVas || (dubLink && (m.popularity || 0) > 65000);
  return {
    id: m.id,
    idMal: m.idMal || null,
    title: m.title?.english || m.title?.romaji || m.title?.native || `Anime #${m.id}`,
    romaji: m.title?.romaji || "",
    native: m.title?.native || "",
    poster: m.coverImage?.extraLarge || m.coverImage?.large || null,
    banner: m.bannerImage || m.coverImage?.extraLarge || null,
    overview: stripHtml(m.description),
    episodesCount: m.episodes || (m.nextAiringEpisode?.episode ? m.nextAiringEpisode.episode - 1 : 0),
    nextAiring: m.nextAiringEpisode || null,
    format: m.format || "TV",
    status: m.status || "",
    duration: m.duration || null,
    season: m.season || "",
    seasonYear: m.seasonYear || m.startDate?.year || "",
    startDateNum: (m.startDate?.year || 0) * 10000 + (m.startDate?.month || 0) * 100 + (m.startDate?.day || 0),
    score: m.averageScore ? (m.averageScore / 10).toFixed(1) : null,
    averageScore: m.averageScore || 0,
    popularity: m.popularity || 0,
    genres: m.genres || [],
    tags: m.tags || [],
    isAdult: !!m.isAdult,
    hasEnglishDub,
    studios: (m.studios?.nodes || []).map((s) => s.name),
    mediaListEntry: m.mediaListEntry || null,
  };
}

const CARD_FIELDS = `
  id idMal format status episodes duration season seasonYear averageScore popularity genres isAdult
  bannerImage startDate { year month day }
  title { romaji english native }
  coverImage { extraLarge large }
  description(asHtml: false)
  nextAiringEpisode { episode airingAt }
  studios(isMain: true) { nodes { name } }
  characters(page: 1, perPage: 3, sort: ROLE) { edges { voiceActors(language: ENGLISH) { id } } }
`;

export function buildHomeShelfSpecs(filter) {
  switch (filter) {
    case "TV Series":
      return [
        { key: "tv_trend", label: "Trending TV Series", format: "TV", sort: "TRENDING_DESC" },
        { key: "tv_air", label: "Airing TV Simulcasts", format: "TV", status: "RELEASING", sort: "POPULARITY_DESC" },
        { key: "tv_top", label: "Top Rated TV Series", format: "TV", sort: "SCORE_DESC" },
        { key: "tv_pop", label: "All-Time Popular TV", format: "TV", sort: "POPULARITY_DESC" },
      ];
    case "Movies":
      return [
        { key: "mv_top", label: "Acclaimed Anime Movies", format: "MOVIE", sort: "SCORE_DESC" },
        { key: "mv_pop", label: "Most Popular Movies", format: "MOVIE", sort: "POPULARITY_DESC" },
        { key: "mv_trend", label: "Trending Anime Films", format: "MOVIE", sort: "TRENDING_DESC" },
        { key: "mv_rom", label: "Romance & Drama Films", format: "MOVIE", genre: "Romance", sort: "SCORE_DESC" },
      ];
    case "Simulcasts":
      return [
        { key: "sim_pop", label: "Popular Simulcasts", status: "RELEASING", sort: "POPULARITY_DESC" },
        { key: "sim_trend", label: "Trending This Season", status: "RELEASING", sort: "TRENDING_DESC" },
        { key: "sim_top", label: "Highest Rated Airing", status: "RELEASING", sort: "SCORE_DESC" },
        { key: "sim_up", label: "Upcoming & Anticipated", status: "NOT_YET_RELEASED", sort: "POPULARITY_DESC" },
      ];
    case "Top Rated":
      return [
        { key: "tr_all", label: "Top Rated All-Time", sort: "SCORE_DESC" },
        { key: "tr_tv", label: "Top Rated TV Series", format: "TV", sort: "SCORE_DESC" },
        { key: "tr_mv", label: "Top Rated Movies", format: "MOVIE", sort: "SCORE_DESC" },
        { key: "tr_fav", label: "Most Favorited", sort: "FAVOURITES_DESC" },
      ];
    case "Music & Idols":
      return [
        { key: "mu_pop", label: "Music Anime Hits", genre: "Music", sort: "POPULARITY_DESC" },
        { key: "mu_idol", label: "Idol & Stage Spotlight", tag: "Idol", sort: "POPULARITY_DESC" },
        { key: "mu_top", label: "Top Rated Music Anime", genre: "Music", sort: "SCORE_DESC" },
        { key: "mu_band", label: "Bands & Live Performance", tag: "Band", sort: "SCORE_DESC" },
      ];
    case "Slice of Life":
      return [
        { key: "sol_pop", label: "Slice of Life Favorites", genre: "Slice of Life", sort: "POPULARITY_DESC" },
        { key: "sol_cgdct", label: "Cute Girls Doing Cute Things", tag: "Cute Girls Doing Cute Things", sort: "SCORE_DESC" },
        { key: "sol_iya", label: "Iyashikei & Cozy", tag: "Iyashikei", sort: "SCORE_DESC" },
        { key: "sol_top", label: "Top Rated Slice of Life", genre: "Slice of Life", sort: "SCORE_DESC" },
      ];
    case "Action":
    case "Romance":
    case "Fantasy":
    case "Comedy":
    case "Sci-Fi":
      return [
        { key: "g_trend", label: `Trending ${filter}`, genre: filter, sort: "TRENDING_DESC" },
        { key: "g_pop", label: `Popular ${filter}`, genre: filter, sort: "POPULARITY_DESC" },
        { key: "g_top", label: `Top Rated ${filter}`, genre: filter, sort: "SCORE_DESC" },
        { key: "g_air", label: `Airing ${filter}`, genre: filter, status: "RELEASING", sort: "POPULARITY_DESC" },
      ];
    default: // All
      return [
        { key: "trending", label: "Trending Now", sort: "TRENDING_DESC" },
        { key: "simulcasts", label: "Airing Simulcasts", status: "RELEASING", sort: "POPULARITY_DESC" },
        { key: "top", label: "Top Rated All-Time", sort: "SCORE_DESC" },
        { key: "popular", label: "All-Time Fan Favorites", sort: "POPULARITY_DESC" },
        { key: "movies", label: "Acclaimed Anime Movies", format: "MOVIE", sort: "SCORE_DESC" },
        { key: "action", label: "Action & Shounen", genre: "Action", sort: "POPULARITY_DESC" },
        { key: "romance", label: "Romance & CGDCT", genre: "Romance", sort: "SCORE_DESC" },
        { key: "sol", label: "Slice of Life & Cozy", genre: "Slice of Life", sort: "SCORE_DESC" },
        { key: "fantasy", label: "Fantasy & Adventure", genre: "Fantasy", sort: "POPULARITY_DESC" },
        { key: "comedy", label: "Comedy Hits", genre: "Comedy", sort: "SCORE_DESC" },
        { key: "scifi", label: "Sci-Fi & Psychological", genre: "Sci-Fi", sort: "SCORE_DESC" },
        { key: "music", label: "Music & Idols", genre: "Music", sort: "POPULARITY_DESC" },
        { key: "upcoming", label: "Upcoming & Anticipated", status: "NOT_YET_RELEASED", sort: "POPULARITY_DESC" },
      ];
  }
}

function buildMediaFilterArgs(spec, allowAdult = false) {
  const args = ["type: ANIME"];
  if (!allowAdult) args.push("isAdult: false");
  if (spec.sort) args.push(`sort: ${spec.sort}`);
  if (spec.format) args.push(`format: ${spec.format}`);
  if (spec.status) args.push(`status: ${spec.status}`);
  if (spec.genre) args.push(`genre: ${JSON.stringify(spec.genre)}`);
  if (spec.tag) args.push(`tag: ${JSON.stringify(spec.tag)}`);
  return args.join(", ");
}

export async function fetchCuratedHomeShelves(filter = "All", allowAdult = false, token = null) {
  const specs = buildHomeShelfSpecs(filter);
  const out = [];
  // Batch 4-5 aliases per GraphQL query (fast + gentle on AniList quota!)
  for (let i = 0; i < specs.length; i += 5) {
    const chunk = specs.slice(i, i + 5);
    const body = chunk.map((s) => `${s.key}: Page(page: 1, perPage: 24) { media(${buildMediaFilterArgs(s, allowAdult)}) { ${CARD_FIELDS} } }`).join("\n");
    const data = await aniListQuery(`query { ${body} }`, {}, token);
    for (const s of chunk) {
      const items = (data[s.key]?.media || []).map(normalizeAnime).filter(Boolean);
      out.push({ ...s, items });
    }
  }
  return out;
}

export async function fetchBrowsePage(spec, page = 1, allowAdult = false, token = null) {
  const q = `query($page: Int) { Page(page: $page, perPage: 30) { pageInfo { hasNextPage } media(${buildMediaFilterArgs(spec, allowAdult)}) { ${CARD_FIELDS} } } }`;
  const data = await aniListQuery(q, { page }, token);
  return {
    hasNextPage: !!data.Page?.pageInfo?.hasNextPage,
    items: (data.Page?.media || []).map(normalizeAnime).filter(Boolean),
  };
}

export async function fetchRecommendationsForSeeds(seedIds = [], allowAdult = false, token = null) {
  const cleanIds = [...new Set(seedIds.map((x) => Number(x)).filter((x) => x > 0))].slice(0, 10);
  if (!cleanIds.length) return [];
  const q = `query($ids: [Int]) { Page(page: 1, perPage: 36) { recommendations(mediaId_in: $ids, sort: RATING_DESC) { mediaRecommendation { ${CARD_FIELDS} } } } }`;
  const data = await aniListQuery(q, { ids: cleanIds }, token);
  const seedSet = new Set(cleanIds);
  const seen = new Set();
  const out = [];
  for (const row of data.Page?.recommendations || []) {
    const a = normalizeAnime(row?.mediaRecommendation);
    if (!a || seedSet.has(a.id) || seen.has(a.id)) continue;
    if (!allowAdult && a.isAdult) continue;
    seen.add(a.id);
    out.push(a);
  }
  return out;
}

export async function fetchSimulcastCalendar(token = null) {
  const now = Math.floor(Date.now() / 1000);
  const q = `query($now: Int) {
    Page(page: 1, perPage: 30) {
      airingSchedules(airingAt_greater: $now, sort: TIME) {
        episode airingAt
        media { ${CARD_FIELDS} }
      }
    }
  }`;
  const data = await aniListQuery(q, { now }, token);
  const seen = new Set();
  const list = [];
  for (const row of data.Page?.airingSchedules || []) {
    if (!row.media || row.media.isAdult || seen.has(row.media.id)) continue;
    seen.add(row.media.id);
    const a = normalizeAnime(row.media);
    if (a) { a.nextAiring = { episode: row.episode, airingAt: row.airingAt }; list.push(a); }
  }
  return list;
}

export async function searchAniList(search, { allowAdult = false, token = null } = {}) {
  const adultArg = allowAdult ? "" : ", isAdult: false";
  const q = `query($search: String) {
    Page(page: 1, perPage: 36) {
      media(type: ANIME, search: $search, sort: [SEARCH_MATCH, POPULARITY_DESC]${adultArg}) { ${CARD_FIELDS} }
    }
  }`;
  const data = await aniListQuery(q, { search }, token);
  return (data.Page?.media || []).map(normalizeAnime).filter(Boolean);
}

export async function browseHentaiSuggestions(token = null) {
  const q = `query {
    Page(page: 1, perPage: 30) {
      media(type: ANIME, isAdult: true, sort: POPULARITY_DESC) { ${CARD_FIELDS} }
    }
  }`;
  const data = await aniListQuery(q, {}, token);
  return (data.Page?.media || []).map(normalizeAnime).filter(Boolean);
}

export async function searchAniListUsers(search, token = null) {
  const q = `query($search: String) {
    Page(page: 1, perPage: 25) {
      users(search: $search) {
        id name avatar { large medium } bannerImage
        isFollowing isFollower
        statistics { anime { count episodesWatched minutesWatched meanScore } }
      }
    }
  }`;
  const data = await aniListQuery(q, { search }, token);
  return data.Page?.users || [];
}

export async function fetchAnimeDetails(id, token = null) {
  const key = `${id}:${token ? "auth" : "anon"}`;
  if (detailCache.has(key)) return detailCache.get(key);
  const q = `query($id: Int!) {
    Media(id: $id, type: ANIME) {
      ${CARD_FIELDS}
      tags { name rank isMediaSpoiler isAdult }
      externalLinks { site url }
      ${token ? "mediaListEntry { id status progress score }" : ""}
      relations {
        edges {
          relationType
          node { id idMal type format status episodes season seasonYear averageScore genres isAdult title { romaji english native } coverImage { extraLarge large } bannerImage }
        }
      }
      recommendations(page: 1, perPage: 16, sort: RATING_DESC) {
        nodes { mediaRecommendation { ${CARD_FIELDS} } }
      }
      characters(page: 1, perPage: 20, sort: [ROLE, RELEVANCE]) {
        edges {
          role
          node { id name { full } image { large medium } }
          voiceActors(sort: LANGUAGE) { id name { full } languageV2 image { medium } }
        }
      }
    }
  }`;
  const data = await aniListQuery(q, { id: Number(id) }, token);
  const m = data.Media;
  const anime = normalizeAnime(m);
  if (anime) {
    anime.tags = m.tags || [];
    anime.externalLinks = m.externalLinks || [];
    anime.relations = (m.relations?.edges || [])
      .filter((e) => e.node?.type === "ANIME")
      .map((e) => ({ relationType: e.relationType, anime: normalizeAnime(e.node) }))
      .filter((x) => x.anime);
    anime.recommendations = (m.recommendations?.nodes || [])
      .map((n) => normalizeAnime(n.mediaRecommendation))
      .filter(Boolean);
    anime.characters = (m.characters?.edges || []).map((e) => ({
      id: e.node?.id,
      role: e.role,
      name: e.node?.name?.full || "Character",
      image: e.node?.image?.large || e.node?.image?.medium || null,
      vaJa: (e.voiceActors || []).find((v) => /japanese/i.test(v.languageV2 || "")) || null,
      vaEn: (e.voiceActors || []).find((v) => /english/i.test(v.languageV2 || "")) || null,
    }));
    anime.hasEnglishDub = anime.hasEnglishDub || anime.characters.some((c) => !!c.vaEn);
    anime.friendsWatching = [];
    if (token) {
      try {
        const fq = `query($mediaId: Int!) {
          Page(page: 1, perPage: 15) {
            activities(mediaId: $mediaId, isFollowing: true, type_in: [ANIME_LIST], sort: ID_DESC) {
              ... on ListActivity {
                status progress
                user { id name avatar { medium } }
              }
            }
          }
        }`;
        const fData = await aniListQuery(fq, { mediaId: Number(id) }, token);
        const seen = new Set();
        for (const act of fData.Page?.activities || []) {
          if (!act?.user?.id || seen.has(act.user.id)) continue;
          seen.add(act.user.id);
          anime.friendsWatching.push({
            status: act.status || "watched",
            progress: act.progress || "",
            user: act.user,
          });
        }
      } catch {}
    }
    detailCache.set(key, anime);
  }
  return anime;
}

export async function fetchStaffWorks(staffId, token = null) {
  const q = `query($id: Int) {
    Staff(id: $id) {
      id name { full } image { large medium } languageV2
      characterMedia(page: 1, perPage: 30, sort: POPULARITY_DESC) {
        edges {
          characterRole
          characters { name { full } image { medium } }
          node { ${CARD_FIELDS} }
        }
      }
    }
  }`;
  const data = await aniListQuery(q, { id: staffId }, token);
  const st = data.Staff;
  if (!st) return null;
  return {
    id: st.id,
    name: st.name?.full || "Voice Actor",
    image: st.image?.large || st.image?.medium || null,
    language: st.languageV2 || "",
    works: (st.characterMedia?.edges || []).map((e) => ({
      role: e.characterRole,
      character: e.characters?.[0]?.name?.full || "",
      anime: normalizeAnime(e.node),
    })).filter((w) => w.anime),
  };
}

export async function fetchAniListViewer(token) {
  const q = `query {
    Viewer {
      id name avatar { large medium } bannerImage
      mediaListOptions { scoreFormat }
      options { displayAdultContent }
    }
  }`;
  const data = await aniListQuery(q, {}, token);
  return data.Viewer;
}

export async function fetchUserAnimeLists(userId, token) {
  const q = `query($userId: Int) {
    MediaListCollection(userId: $userId, type: ANIME, sort: UPDATED_TIME_DESC) {
      lists {
        name status isCustomList isSplitCompletedList
        entries {
          id status progress score updatedAt createdAt
          media { ${CARD_FIELDS} }
        }
      }
    }
  }`;
  const data = await aniListQuery(q, { userId }, token);
  // Preserve ALL AniList lists including Rewatching, Split Completed Lists (Completed TV, Movie, OVA...), and Custom Lists!
  const buckets = [];
  for (const list of data.MediaListCollection?.lists || []) {
    const items = [];
    for (const entry of list.entries || []) {
      const anime = normalizeAnime(entry.media);
      if (!anime) continue;
      anime.mediaListEntry = {
        id: entry.id,
        status: entry.status,
        progress: entry.progress || 0,
        score: entry.score || 0,
        updatedAt: entry.updatedAt || 0,
        createdAt: entry.createdAt || 0,
      };
      items.push(anime);
    }
    buckets.push({
      id: list.name || list.status || "List",
      name: list.name || list.status || "List",
      status: list.status || null,
      isCustomList: !!list.isCustomList,
      isSplitCompletedList: !!list.isSplitCompletedList,
      items,
    });
  }
  return buckets;
}

export async function saveAniListEntry(mediaId, { status, progress, score }, token) {
  const q = `mutation($mediaId: Int, $status: MediaListStatus, $progress: Int, $score: Float) {
    SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, score: $score) {
      id status progress score
    }
  }`;
  const vars = { mediaId };
  if (status != null) vars.status = status;
  if (progress != null) vars.progress = progress;
  if (score != null) vars.score = score;
  const data = await aniListQuery(q, vars, token);
  detailCache.clear();
  return data.SaveMediaListEntry;
}

export async function deleteAniListEntry(entryId, token) {
  const q = `mutation($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }`;
  const data = await aniListQuery(q, { id: entryId }, token);
  detailCache.clear();
  return data.DeleteMediaListEntry;
}

// ============================================================================
// AniList Social Feed, Replies, User Profiles & Catbox Photo/GIF Upload
// ============================================================================
export async function fetchSocialActivities({ followingOnly = false, typeFilter = "ALL", page = 1, allowAdult = false, token = null } = {}) {
  const typeIn = typeFilter === "POSTS" ? "[TEXT]" : typeFilter === "WATCH" ? "[ANIME_LIST]" : "[TEXT, ANIME_LIST]";
  const q = `query($page: Int, $isFollowing: Boolean) {
    Page(page: $page, perPage: 25) {
      pageInfo { hasNextPage }
      activities(type_in: ${typeIn}, isFollowing: $isFollowing, sort: ID_DESC) {
        ... on TextActivity {
          id type text createdAt likeCount replyCount isLiked
          user { id name avatar { medium } }
        }
        ... on ListActivity {
          id type status progress createdAt likeCount replyCount isLiked
          user { id name avatar { medium } }
          media { ${CARD_FIELDS} }
        }
      }
    }
  }`;
  const data = await aniListQuery(q, { page, isFollowing: followingOnly && !!token ? true : undefined }, token);
  const items = (data.Page?.activities || [])
    .filter(Boolean)
    .filter((a) => allowAdult || !a.media?.isAdult);
  return { hasNextPage: !!data.Page?.pageInfo?.hasNextPage, items };
}

export async function fetchActivityReplies(activityId, token = null) {
  const q = `query($id: Int) {
    Page(page: 1, perPage: 30) {
      activityReplies(activityId: $id) {
        id text createdAt likeCount isLiked
        user { id name avatar { medium } }
      }
    }
  }`;
  const data = await aniListQuery(q, { id: activityId }, token);
  return data.Page?.activityReplies || [];
}

export async function postTextActivity(text, token) {
  const q = `mutation($text: String) { SaveTextActivity(text: $text) { id text createdAt } }`;
  return aniListQuery(q, { text }, token);
}

export async function postActivityReply(activityId, text, token) {
  const q = `mutation($activityId: Int, $text: String) { SaveActivityReply(activityId: $activityId, text: $text) { id text createdAt likeCount isLiked user { id name avatar { medium } } } }`;
  return aniListQuery(q, { activityId, text }, token);
}

export async function deleteActivity(id, token) {
  const q = `mutation($id: Int) { DeleteActivity(id: $id) { deleted } }`;
  return aniListQuery(q, { id }, token);
}

export async function toggleActivityLike(id, token) {
  const q = `mutation($id: Int) { ToggleLikeV2(id: $id, type: ACTIVITY) { ... on TextActivity { id isLiked likeCount } ... on ListActivity { id isLiked likeCount } } }`;
  return aniListQuery(q, { id }, token);
}

export async function toggleReplyLike(id, token) {
  const q = `mutation($id: Int) { ToggleLikeV2(id: $id, type: ACTIVITY_REPLY) { ... on ActivityReply { id isLiked likeCount } } }`;
  return aniListQuery(q, { id }, token);
}

export async function fetchUserProfile(userIdOrName, token = null) {
  const isNum = typeof userIdOrName === "number" || /^\d+$/.test(String(userIdOrName));
  const q = isNum
    ? `query($id: Int) { User(id: $id) { id name about(asHtml: false) avatar { large medium } bannerImage isFollowing isFollower statistics { anime { count episodesWatched minutesWatched meanScore } } } }`
    : `query($name: String) { User(name: $name) { id name about(asHtml: false) avatar { large medium } bannerImage isFollowing isFollower statistics { anime { count episodesWatched minutesWatched meanScore } } } }`;
  const data = await aniListQuery(q, isNum ? { id: Number(userIdOrName) } : { name: String(userIdOrName) }, token);
  return data.User || null;
}

export async function fetchUserFollowList(userId, isFollowers = false, page = 1, token = null) {
  const field = isFollowers ? "followers" : "following";
  // Strictly non-null Int! per AniList GraphQL schema!
  const q = `query($userId: Int!, $page: Int) {
    Page(page: $page, perPage: 50) {
      pageInfo { hasNextPage }
      ${field}(userId: $userId) { id name avatar { medium } isFollowing isFollower }
    }
  }`;
  const data = await aniListQuery(q, { userId: Number(userId), page }, token);
  return { hasNextPage: !!data.Page?.pageInfo?.hasNextPage, users: data.Page?.[field] || [] };
}

export async function toggleFollowUser(userId, token) {
  const q = `mutation($userId: Int) { ToggleFollow(userId: $userId) { id isFollowing isFollower } }`;
  const data = await aniListQuery(q, { userId: Number(userId) }, token);
  return data.ToggleFollow;
}

export async function uploadImageToCatbox(file) {
  const fd = new FormData();
  fd.append("reqtype", "fileupload");
  fd.append("fileToUpload", file);
  const res = await fetch("https://catbox.moe/user/api.php", { method: "POST", body: fd });
  if (!res.ok) throw new Error(`Upload failed (${res.status})`);
  const url = (await res.text()).trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(url || "Catbox rejected upload");
  return url;
}

// ============================================================================
// Episode Metadata (Strictly Released-Only Episodes Matching Android!)
// ============================================================================
export function latestReleasedEpisode(anime) {
  if (!anime) return null;
  if (String(anime.status || "").toUpperCase() === "NOT_YET_RELEASED") return 0;
  if (String(anime.status || "").toUpperCase() === "FINISHED") {
    return anime.episodesCount > 0 ? anime.episodesCount : null;
  }
  if (anime.nextAiring?.episode > 0) return anime.nextAiring.episode - 1;
  return null;
}

export async function fetchAnimeMappingAndEpisodes(anime) {
  const maxReleased = latestReleasedEpisode(anime);
  const cacheKey = `${anime.id}:${maxReleased ?? "all"}`;
  if (mappingCache.has(cacheKey)) return mappingCache.get(cacheKey);
  let mapping = { kitsuId: null, imdbId: null, malId: anime.idMal || null, seasonNumber: 1, episodes: [] };
  if (maxReleased === 0) {
    mappingCache.set(cacheKey, mapping);
    return mapping;
  }
  const nowMs = Date.now();
  try {
    const doc = await proxyJson(`${ANIZIP}?anilist_id=${anime.id}`, { timeoutMs: 10000 });
    const ids = doc.mappings || {};
    mapping.kitsuId = ids.kitsu_id || null;
    mapping.imdbId = ids.imdb_id || null;
    mapping.malId = ids.mal_id || anime.idMal || null;
    const rawEps = doc.episodes || {};
    const list = [];
    for (const [key, ep] of Object.entries(rawEps)) {
      const num = parseInt(ep.episodeNumber || key, 10);
      if (!Number.isFinite(num) || num <= 0) continue;
      if (maxReleased != null && num > maxReleased) continue;
      const airRaw = ep.airDateUtc || ep.airdate || null;
      if (airRaw) {
        const airMs = Date.parse(airRaw);
        if (Number.isFinite(airMs) && airMs > nowMs) continue;
      }
      if (ep.seasonNumber && num === 1) mapping.seasonNumber = ep.seasonNumber;
      list.push({
        number: num,
        title: ep.title?.en || ep.title?.["x-jat"] || `Episode ${num}`,
        overview: ep.overview || ep.summary || "",
        thumbnail: ep.image || anime.banner || anime.poster || null,
        airdate: airRaw,
        runtime: ep.length || ep.runtime || anime.duration || null,
      });
    }
    list.sort((a, b) => a.number - b.number);
    mapping.episodes = list;
  } catch {}

  if (!mapping.episodes.length) {
    const fallbackCount = maxReleased != null
      ? maxReleased
      : Math.max(1, anime.episodesCount || (anime.format === "MOVIE" || anime.format === "MUSIC" ? 1 : 12));
    mapping.episodes = Array.from({ length: Math.max(0, fallbackCount) }, (_, i) => ({
      number: i + 1,
      title: anime.format === "MOVIE" || anime.format === "MUSIC" ? anime.title : `Episode ${i + 1}`,
      overview: "",
      thumbnail: anime.banner || anime.poster || null,
      runtime: anime.duration || null,
    }));
  }

  mappingCache.set(cacheKey, mapping);
  return mapping;
}

// ============================================================================
// Stream Sources, OpenSubtitles, AniSkip & Diagnostics
// ============================================================================
export function streamQuality(s) {
  const m = /\b(2160p|1080p|720p|480p|4K)\b/i.exec(`${s.name || ""} ${s.title || ""}`);
  if (!m) return null;
  const q = m[1].toLowerCase();
  return q === "2160p" || q === "4k" ? "4K" : q;
}

export function streamSeeds(s) {
  if (typeof s._seeds === "number") return s._seeds;
  const m = /(?:👤\s*|\bseeders?\s*[:=]?\s*)(\d[\d,]*)/i.exec(s.title || "");
  return m ? parseInt(m[1].replace(/,/g, ""), 10) : 0;
}

export function streamIsDub(s) {
  const raw = `${s.name || ""} ${s.title || ""}`;
  return /\b(?:dual[- .]?audio|multi[- .]?audio|eng(?:lish)?[- .]?dub|dubbed|\bdub\b)\b/i.test(raw);
}

export function streamMagnet(s) {
  if (s.magnet) return s.magnet;
  if (!s.infoHash || !/^[a-f0-9]{40}$/i.test(s.infoHash)) return null;
  const extraTr = (s.sources || []).filter((t) => /^(?:udp|https?):\/\//i.test(t));
  const trackers = [...new Set([...extraTr, ...ANIME_TRACKERS])];
  return `magnet:?xt=urn:btih:${s.infoHash.toLowerCase()}${trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join("")}`;
}

async function searchNyaaFallback(anime, epNum) {
  const baseTitle = (anime.romaji || anime.title).replace(/[:!?()]/g, " ").trim();
  const epPad = String(epNum).padStart(2, "0");
  const query = anime.format === "MOVIE" ? baseTitle : `${baseTitle} ${epPad}`;
  const hosts = anime.isAdult
    ? ["https://sukebei.nyaa.si", "https://nyaa.si"]
    : ["https://nyaa.si", "https://nyaa.land"];
  const cat = anime.isAdult ? "1_1" : "1_2";
  for (const host of hosts) {
    try {
      const xml = await proxyFetch(`${host}/?page=rss&q=${encodeURIComponent(query)}&c=${cat}&f=0`, { timeoutMs: 9000 });
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      const parsed = [];
      for (const m of items.slice(0, 15)) {
        const block = m[1];
        const title = (/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(block)?.[1] || "").trim();
        const hash = (/<nyaa:infoHash>([a-f0-9]{40})<\/nyaa:infoHash>/i.exec(block)?.[1] || "").toLowerCase();
        const seeds = parseInt(/<nyaa:seeders>(\d+)<\/nyaa:seeders>/i.exec(block)?.[1] || "0", 10);
        const size = (/<nyaa:size>([^<]+)<\/nyaa:size>/i.exec(block)?.[1] || "").trim();
        if (!hash) continue;
        parsed.push({
          name: "Nyaa",
          title: `${title}\n👤 ${seeds} 💾 ${size} ⚙️ Nyaa`,
          infoHash: hash,
          fileIdx: null,
          _seeds: seeds,
        });
      }
      if (parsed.length) return parsed;
    } catch {}
  }
  return [];
}

export async function findAnimeSources(anime, mapping, epNum, preferDub = false, preferredQuality = "1080p") {
  const queries = [];
  const isMovie = anime.format === "MOVIE";
  if (mapping.kitsuId) {
    const id = isMovie ? `kitsu:${mapping.kitsuId}` : `kitsu:${mapping.kitsuId}:${epNum}`;
    queries.push(proxyJson(`${TORRENTIO}/stream/${isMovie ? "movie" : "series"}/${id}.json`, { timeoutMs: 12000 }).catch(() => ({ streams: [] })));
  }
  if (mapping.imdbId) {
    const id = isMovie ? mapping.imdbId : `${mapping.imdbId}:${mapping.seasonNumber || 1}:${epNum}`;
    queries.push(proxyJson(`${TORRENTIO}/stream/${isMovie ? "movie" : "series"}/${id}.json`, { timeoutMs: 12000 }).catch(() => ({ streams: [] })));
  }

  const results = await Promise.all(queries);
  let all = results.flatMap((r) => r.streams || []).filter((s) => streamMagnet(s) || (s.url && s.url.startsWith("https://")));
  if (all.length < 3) {
    const nyaa = await searchNyaaFallback(anime, epNum);
    all = [...all, ...nyaa];
  }

  const seen = new Set();
  const dedup = [];
  for (const s of all) {
    const k = `${s.url || ""}|${(s.infoHash || "").toLowerCase()}|${s.fileIdx ?? -1}`;
    if (!seen.has(k)) { seen.add(k); dedup.push(s); }
  }

  const prefQ = /2160p|4k/i.test(preferredQuality) ? "4K" : preferredQuality.toLowerCase();
  return dedup
    .map((s) => {
      const seeds = streamSeeds(s);
      const q = (streamQuality(s) || "").toLowerCase();
      const dub = streamIsDub(s);
      const matchLang = preferDub ? dub : !dub;
      const matchQ = q === prefQ;
      const score = (matchLang ? 1000 : 0) + (matchQ ? 400 : q === "1080p" || q === "720p" ? 200 : 0) + Math.min(350, seeds);
      return { s, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.s);
}

export async function findAnimeSubtitles(anime, mapping, epNum) {
  if (!mapping?.imdbId) return [];
  const isMovie = anime.format === "MOVIE";
  const id = isMovie ? mapping.imdbId : `${mapping.imdbId}:${mapping.seasonNumber || 1}:${epNum}`;
  for (const base of OPENSUBS) {
    try {
      const doc = await proxyJson(`${base}/subtitles/${isMovie ? "movie" : "series"}/${id}.json`, { timeoutMs: 7000 });
      const subs = (doc.subtitles || []).filter((s) => s.url && s.url.startsWith("https://"));
      if (subs.length) return subs.slice(0, 16);
    } catch {}
  }
  return [];
}

export async function findAniSkipSegments(malId, epNum) {
  if (!malId) return [];
  try {
    const doc = await proxyJson(`${ANISKIP}/${malId}/${epNum}?types[]=op&types[]=ed&episodeLength=0`, { timeoutMs: 5000 });
    if (!doc.found || !Array.isArray(doc.results)) return [];
    return doc.results.map((r) => ({
      type: r.skipType,
      action: r.skipType === "op" ? "Skip OP" : "Skip ED",
      start: r.interval.startTime,
      end: r.interval.endTime,
    }));
  } catch {
    return [];
  }
}

export async function runAnimeDiagnostics(onStep) {
  const checks = [
    ["AniList Account & Catalog", () => aniListQuery("query { Page(page:1,perPage:1){ media(type:ANIME,sort:TRENDING_DESC){ id } } }")],
    ["Episode Info", () => proxyJson(`${ANIZIP}?anilist_id=154587`, { timeoutMs: 8000 })],
    ["Primary Streaming", () => proxyJson(`${TORRENTIO}/stream/series/kitsu:46474:1.json`, { timeoutMs: 10000 })],
    ["Backup Streaming", () => proxyFetch("https://nyaa.si/?page=rss&q=frieren&c=1_2&f=0", { timeoutMs: 8000 })],
    ["Opening Skip Timers", () => proxyJson(`${ANISKIP}/52991/1?types[]=op&episodeLength=0`, { timeoutMs: 6000 })],
  ];
  const results = [];
  for (let i = 0; i < checks.length; i++) {
    const [name, fn] = checks[i];
    const t0 = performance.now();
    onStep?.(i, checks.length, `Checking ${name}…`);
    try {
      await fn();
      results.push({ name, ok: true, ms: Math.round(performance.now() - t0), detail: "Connected" });
    } catch {
      results.push({ name, ok: false, ms: Math.round(performance.now() - t0), detail: "Unavailable" });
    }
  }
  onStep?.(checks.length, checks.length, "All checks finished");
  return results;
}
