const DEFAULT_CONFIG = { enabled: true, minSizeMb: 5, port: 48921 };

async function init() {
  const cfg = { ...DEFAULT_CONFIG, ...(await chrome.storage.local.get(DEFAULT_CONFIG)) };
  const chk = document.getElementById("chk-enabled");
  const sel = document.getElementById("sel-min-size");
  const dot = document.getElementById("dot");
  const txt = document.getElementById("status-txt");

  chk.checked = Boolean(cfg.enabled);
  sel.value = String(cfg.minSizeMb);

  chk.addEventListener("change", () => {
    chrome.storage.local.set({ enabled: chk.checked });
  });
  sel.addEventListener("change", () => {
    chrome.storage.local.set({ minSizeMb: Number(sel.value) });
  });

  try {
    const resp = await fetch(`http://127.0.0.1:${cfg.port}/api/ping`);
    if (resp.ok) {
      const data = await resp.json();
      dot.classList.add("ok");
      txt.textContent = `Connected v${data.version || "1.0"}`;
      return;
    }
  } catch (_) {}

  txt.textContent = "App Offline";
}

init();
