const DEFAULT_CONFIG = {
  enabled: true,
  minSizeMb: 5,
  port: 48921,
};

async function getConfig() {
  const stored = await chrome.storage.local.get(DEFAULT_CONFIG);
  return { ...DEFAULT_CONFIG, ...stored };
}

async function getCookieHeader(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (!cookies || cookies.length === 0) return null;
    return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch (_) {
    return null;
  }
}

async function sendToNdm(payload, port) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1800);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return false;
    const data = await resp.json().catch(() => null);
    return Boolean(data && data.ok);
  } catch (_) {
    clearTimeout(timer);
    return false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "ndm-download-link",
      title: "Download with Nanami Download Manager",
      contexts: ["link", "video", "audio", "image"],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "ndm-download-link") return;
  const targetUrl = info.linkUrl || info.srcUrl;
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;

  const cfg = await getConfig();
  const cookie = await getCookieHeader(targetUrl);
  await sendToNdm(
    {
      url: targetUrl,
      filename: null,
      referer: info.pageUrl || (tab && tab.url) || null,
      cookie,
      userAgent: navigator.userAgent,
      fileSize: null,
    },
    cfg.port
  );
});

chrome.downloads.onCreated.addListener(async (item) => {
  const url = item.finalUrl || item.url;
  if (!url || !/^https?:\/\//i.test(url)) return;

  const cfg = await getConfig();
  if (!cfg.enabled) return;

  const minBytes = Math.max(0, Number(cfg.minSizeMb || 0)) * 1024 * 1024;
  // If browser knows totalBytes and it is smaller than minBytes, let browser handle tiny files
  if (item.totalBytes && item.totalBytes > 0 && item.totalBytes < minBytes) {
    return;
  }

  // Pause immediately while checking if NDM accepts the handoff
  try {
    await chrome.downloads.pause(item.id);
  } catch (_) {}

  const cookie = await getCookieHeader(url);
  const basename = item.filename ? item.filename.split(/[\\/]/).pop() : null;

  const accepted = await sendToNdm(
    {
      url,
      filename: basename || null,
      referer: item.referrer || null,
      cookie,
      userAgent: navigator.userAgent,
      fileSize: item.totalBytes && item.totalBytes > 0 ? item.totalBytes : null,
    },
    cfg.port
  );

  if (accepted) {
    try {
      await chrome.downloads.cancel(item.id);
      await chrome.downloads.erase({ id: item.id });
    } catch (_) {}
  } else {
    // NDM is not running: seamlessly resume native browser download
    try {
      await chrome.downloads.resume(item.id);
    } catch (_) {}
  }
});
