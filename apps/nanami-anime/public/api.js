// Nanami Anime Desktop: AniList GraphQL, ANI.ZIP + Kitsu Episode Metadata, Torrentio/Nyaa Streams, AniSkip

const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);

export const ANILIST_API = "https://graphql.anilist.co";
export const ANILIST_CLIENT_ID = "52524";
export const TORRENTIO = "https://torrentio.strem.fun";
export const ANIZIP = "https://api.ani.zip/mappings";
export const ANISKIP = "https://api.aniskip.com/v2/skip-times";

const ANIME_TRACKERS = [
  "http://nyaa.tracker.wf:7777/announce",
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://exodus.desync.com:6969/announce",
];

const mappingCache = new Map();
const detailCache = new Map();

export async function proxyFetch(url, options = {}) {
  const res = await invoke("http_fetch", {
    req: {
      url,
      method: options.method || "GET",
      headers: options.headers || {},
      body: options.body || null,
      timeoutMs: options.timeoutMs || 18000,
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.body;
}

export async function proxyJson(url, options = {}) {
  return JSON.parse(await proxyFetch(url, options));
}

export async function aniListQuery(query, variables = {}, token = null) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await proxyJson(ANILIST_API, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });
  if (res.errors?.length) throw new Error(res.errors[0].message || "AniList GraphQL error");
  return res.data;
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function normalizeAnime(m) {
  if (!m || !m.id) return null;
  return {
    id: m.id,
    idMal: m.idMal || null,
    title: m.title?.english || m.title?.romaji || m.title?.native || `Anime #${m.id}`,
    romaji: m.title?.romaji || "",
    native: m.title?.native || "",
    poster: m.coverImage?.extraLarge || m.coverImage?.large || null,
    banner: m.bannerImage || m.coverImage?.extraLarge || null,
    overview: stripHtml(m.description),
    episodesCount: m.episodes || m.nextAiringEpisode?.episode - 1 || 0,
    nextAiring: m.nextAiringEpisode || null,
    format: m.format || "TV",
    status: m.status || "",
    season: m.season || "",
    seasonYear: m.seasonYear || "",
    score: m.averageScore ? (m.averageScore / 10).toFixed(1) : null,
    genres: m.genres || [],
    isAdult: !!m.isAdult,
    studios: (m.studios?.nodes || []).map((s) => s.name),
    mediaListEntry: m.mediaListEntry || null,
  };
}

const MEDIA_FIELDS = `
  id idMal format status episodes season seasonYear averageScore genres isAdult
  bannerImage
  title { romaji english native }
  coverImage { extraLarge large }
  description(asHtml: false)
  nextAiringEpisode { episode airingAt }
  studios(isMain: true) { nodes { name } }
`;

export async function fetchHomeShelves(genre = null, token = null) {
  const gf = genre && genre !== "All" ? `, genre: $genre` : "";
  const vars = genre && genre !== "All" ? { genre } : {};
  const q = `query(${genre && genre !== "All" ? "$genre: String" : ""}) {
    trending: Page(page: 1, perPage: 22) { media(type: ANIME, sort: TRENDING_DESC, isAdult: false${gf}) { ${MEDIA_FIELDS} } }
    season: Page(page: 1, perPage: 22) { media(type: ANIME, sort: POPULARITY_DESC, status: RELEASING, isAdult: false${gf}) { ${MEDIA_FIELDS} } }
    top: Page(page: 1, perPage: 22) { media(type: ANIME, sort: SCORE_DESC, isAdult: false${gf}) { ${MEDIA_FIELDS} } }
    popular: Page(page: 1, perPage: 22) { media(type: ANIME, sort: POPULARITY_DESC, isAdult: false${gf}) { ${MEDIA_FIELDS} } }
  }`;
  const data = await aniListQuery(q, vars, token);
  return {
    trending: (data.trending?.media || []).map(normalizeAnime).filter(Boolean),
    season: (data.season?.media || []).map(normalizeAnime).filter(Boolean),
    top: (data.top?.media || []).map(normalizeAnime).filter(Boolean),
    popular: (data.popular?.media || []).map(normalizeAnime).filter(Boolean),
  };
}

export async function searchAniList(search, token = null) {
  const q = `query($search: String) {
    Page(page: 1, perPage: 36) {
      media(type: ANIME, search: $search, sort: [SEARCH_MATCH, POPULARITY_DESC], isAdult: false) { ${MEDIA_FIELDS} }
    }
  }`;
  const data = await aniListQuery(q, { search }, token);
  return (data.Page?.media || []).map(normalizeAnime).filter(Boolean);
}

export async function fetchAnimeDetails(id, token = null) {
  const key = `${id}:${token ? "auth" : "anon"}`;
  if (detailCache.has(key)) return detailCache.get(key);
  const q = `query($id: Int) {
    Media(id: $id, type: ANIME) {
      ${MEDIA_FIELDS}
      ${token ? "mediaListEntry { id status progress score }" : ""}
      recommendations(page: 1, perPage: 12, sort: RATING_DESC) {
        nodes { mediaRecommendation { ${MEDIA_FIELDS} } }
      }
    }
  }`;
  const data = await aniListQuery(q, { id }, token);
  const anime = normalizeAnime(data.Media);
  if (anime) {
    anime.recommendations = (data.Media?.recommendations?.nodes || [])
      .map((n) => normalizeAnime(n.mediaRecommendation))
      .filter(Boolean);
    detailCache.set(key, anime);
  }
  return anime;
}

export async function fetchAniListViewer(token) {
  const q = `query { Viewer { id name avatar { large medium } } }`;
  const data = await aniListQuery(q, {}, token);
  return data.Viewer;
}

export async function fetchUserAnimeLists(userId, token) {
  const q = `query($userId: Int) {
    MediaListCollection(userId: $userId, type: ANIME, sort: UPDATED_TIME_DESC) {
      lists {
        name status
        entries {
          id status progress score updatedAt
          media { ${MEDIA_FIELDS} }
        }
      }
    }
  }`;
  const data = await aniListQuery(q, { userId }, token);
  const out = { CURRENT: [], PLANNING: [], COMPLETED: [], PAUSED: [], DROPPED: [] };
  for (const list of data.MediaListCollection?.lists || []) {
    for (const entry of list.entries || []) {
      const anime = normalizeAnime(entry.media);
      if (!anime) continue;
      anime.mediaListEntry = { id: entry.id, status: entry.status, progress: entry.progress, score: entry.score };
      if (out[entry.status]) out[entry.status].push(anime);
    }
  }
  return out;
}

export async function saveAniListEntry(mediaId, { status, progress, score }, token) {
  const q = `mutation($mediaId: Int, $status: MediaListStatus, $progress: Int, $score: Float) {
    SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, score: $score) {
      id status progress score
    }
  }`;
  const data = await aniListQuery(q, { mediaId, status, progress, score }, token);
  detailCache.clear();
  return data.SaveMediaListEntry;
}

export async function fetchSocialActivities(followingOnly, token) {
  const q = `query($isFollowing: Boolean) {
    Page(page: 1, perPage: 25) {
      activities(type_in: [TEXT, ANIME_LIST], isFollowing: $isFollowing, sort: ID_DESC) {
        ... on TextActivity {
          id type text createdAt likeCount isLiked
          user { id name avatar { medium } }
        }
        ... on ListActivity {
          id type status progress createdAt likeCount isLiked
          user { id name avatar { medium } }
          media { id title { english romaji } coverImage { medium } }
        }
      }
    }
  }`;
  const data = await aniListQuery(q, { isFollowing: followingOnly && !!token ? true : undefined }, token);
  return (data.Page?.activities || []).filter(Boolean);
}

export async function postTextActivity(text, token) {
  const q = `mutation($text: String) { SaveTextActivity(text: $text) { id text createdAt } }`;
  return aniListQuery(q, { text }, token);
}

export async function toggleActivityLike(id, token) {
  const q = `mutation($id: Int) { ToggleLikeV2(id: $id, type: ACTIVITY) { ... on TextActivity { id isLiked likeCount } ... on ListActivity { id isLiked likeCount } } }`;
  return aniListQuery(q, { id }, token);
}

// ============================================================================
// Episode Metadata via ANI.ZIP + Kitsu fallback
// ============================================================================
export async function fetchAnimeMappingAndEpisodes(anime) {
  if (mappingCache.has(anime.id)) return mappingCache.get(anime.id);
  let mapping = { kitsuId: null, imdbId: null, malId: anime.idMal || null, seasonNumber: 1, episodes: [] };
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
      if (ep.seasonNumber && num === 1) mapping.seasonNumber = ep.seasonNumber;
      list.push({
        number: num,
        title: ep.title?.en || ep.title?.["x-jat"] || `Episode ${num}`,
        overview: ep.overview || ep.summary || "",
        thumbnail: ep.image || anime.banner || anime.poster || null,
        airdate: ep.airdate || null,
      });
    }
    list.sort((a, b) => a.number - b.number);
    mapping.episodes = list;
  } catch {}

  if (!mapping.episodes.length) {
    const count = Math.max(1, anime.episodesCount || (anime.format === "MOVIE" ? 1 : 12));
    mapping.episodes = Array.from({ length: count }, (_, i) => ({
      number: i + 1,
      title: anime.format === "MOVIE" ? anime.title : `Episode ${i + 1}`,
      overview: "",
      thumbnail: anime.banner || anime.poster || null,
    }));
  }

  mappingCache.set(anime.id, mapping);
  return mapping;
}

// ============================================================================
// Stream Sources: Torrentio (Kitsu + IMDb) + Nyaa RSS Fallback + Sub/Dub Ranker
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
  const baseTitle = (anime.romaji || anime.title).replace(/[:!?]/g, " ").trim();
  const epPad = String(epNum).padStart(2, "0");
  const query = anime.format === "MOVIE" ? baseTitle : `${baseTitle} ${epPad}`;
  for (const host of ["https://nyaa.si", "https://nyaa.land"]) {
    try {
      const xml = await proxyFetch(`${host}/?page=rss&q=${encodeURIComponent(query)}&c=1_2&f=0`, { timeoutMs: 9000 });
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
