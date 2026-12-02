(() => {
  const invoke = window.__TAURI__.core.invoke;
  const listen = window.__TAURI__.event.listen;

  let snapshot = {
    settings: null,
    tasks: [],
    totalSpeedBps: 0,
    activeCount: 0,
    ipcPort: 48921,
  };

  let activeFilter = "all";
  let searchQuery = "";
  let selectedId = null;
  let lastClipboardUrl = "";
  let dismissedClipboardUrl = "";
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  function formatBytes(bytes) {
    if (bytes === null || bytes === undefined) return "Unknown";
    if (bytes === 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i === 0 ? 0 : val >= 100 ? 1 : 2)} ${units[i]}`;
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return "0 B/s";
    return `${formatBytes(bps)}/s`;
  }

  function formatEta(secs) {
    if (secs === null || secs === undefined) return "-";
    if (secs <= 0) return "0s";
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function getSelectedTask() {
    return snapshot.tasks.find((t) => t.id === selectedId) || null;
  }

  function filteredTasks() {
    const q = searchQuery.trim().toLowerCase();
    return snapshot.tasks.filter((t) => {
      if (activeFilter === "downloading") {
        if (!["downloading", "connecting", "assembling"].includes(t.status)) return false;
      } else if (activeFilter === "paused") {
        if (!["paused", "queued"].includes(t.status)) return false;
      } else if (activeFilter === "completed") {
        if (t.status !== "completed") return false;
      } else if (activeFilter === "error") {
        if (t.status !== "error") return false;
      } else if (activeFilter.startsWith("cat:")) {
        const cat = activeFilter.slice(4);
        if (t.category !== cat) return false;
      }

      if (q) {
        const hay = `${t.filename} ${t.url} ${t.saveDir} ${t.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function updateSidebarCounts() {
    const tasks = snapshot.tasks;
    $("cnt-all").textContent = tasks.length;
    $("cnt-downloading").textContent = tasks.filter((t) =>
      ["downloading", "connecting", "assembling"].includes(t.status)
    ).length;
    $("cnt-paused").textContent = tasks.filter((t) =>
      ["paused", "queued"].includes(t.status)
    ).length;
    $("cnt-completed").textContent = tasks.filter((t) => t.status === "completed").length;
    $("cnt-error").textContent = tasks.filter((t) => t.status === "error").length;

    const cats = ["Archives", "Video", "Music", "Programs", "Documents", "General"];
    for (const c of cats) {
      const el = $(`cnt-cat-${c}`);
      if (el) el.textContent = tasks.filter((t) => t.category === c).length;
    }
  }

  function renderToolbarState() {
    const sel = getSelectedTask();
    const canResume = sel && ["paused", "error", "queued"].includes(sel.status);
    const canPause = sel && ["downloading", "connecting", "queued"].includes(sel.status);

    $("btn-resume").disabled = !canResume;
    $("btn-pause").disabled = !canPause;
    $("btn-refresh-link").disabled = !sel || sel.status === "completed";
    $("btn-remove").disabled = !sel;

    $("global-speed").textContent = formatSpeed(snapshot.totalSpeedBps);
    const dot = $("speed-dot");
    dot.classList.toggle("active", snapshot.activeCount > 0);
    $("bridge-port-label").textContent = `127.0.0.1:${snapshot.ipcPort}`;

    if (snapshot.settings) {
      const lim = snapshot.settings.speedLimitKbps;
      $("speed-limit-label").textContent =
        lim > 0 ? `Speed Limit: ${lim} KB/s` : "Speed Limit: Unlimited";
    }
  }

  function renderProgressCell(t) {
    const pct =
      t.totalBytes && t.totalBytes > 0
        ? Math.min(100, (t.downloadedBytes / t.totalBytes) * 100)
        : t.status === "completed"
        ? 100
        : 0;

    let barHtml = "";
    if (t.segments && t.segments.length > 1 && t.status !== "completed") {
      const segsHtml = t.segments
        .map((s) => {
          const len = Math.max(1, s.end - s.start + 1);
          const sp = Math.min(100, (s.downloaded / len) * 100);
          return `<div class="seg-mini-bar"><div class="seg-mini-fill ${s.done ? "done" : ""}" style="width:${sp.toFixed(1)}%"></div></div>`;
        })
        .join("");
      barHtml = `<div class="progress-track">${segsHtml}</div>`;
    } else {
      const cls =
        t.status === "completed"
          ? "done"
          : t.status === "paused" || t.status === "queued"
          ? "paused"
          : t.status === "error"
          ? "error"
          : "";
      barHtml = `<div class="progress-track"><div class="progress-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>`;
    }

    const label =
      t.totalBytes && t.totalBytes > 0
        ? `${pct.toFixed(1)}% (${formatBytes(t.downloadedBytes)})`
        : formatBytes(t.downloadedBytes);

    return `<div class="progress-box">${barHtml}<div class="progress-text">${label}</div></div>`;
  }

  function renderTable() {
    const rows = filteredTasks();
    const tbody = $("dl-tbody");
    $("empty-state").classList.toggle("hidden", rows.length > 0);

    tbody.innerHTML = rows
      .map((t) => {
        const isSel = t.id === selectedId;
        const isRunning = ["downloading", "connecting", "assembling"].includes(t.status);
        const toggleIcon = isRunning ? "&#10074;&#10074;" : "&#9654;";
        const toggleTitle = isRunning ? "Pause" : "Resume";
        const conns = isRunning
          ? `${t.activeConnections}/${t.maxConnections}`
          : t.maxConnections;

        return `
          <tr data-id="${escapeHtml(t.id)}" class="${isSel ? "selected" : ""}">
            <td>
              <div class="file-cell">
                <div class="file-title" title="${escapeHtml(t.filename)}">${escapeHtml(t.filename)}</div>
                <div class="file-sub" title="${escapeHtml(t.saveDir)}">${escapeHtml(t.saveDir)}</div>
              </div>
            </td>
            <td class="mono">${formatBytes(t.totalBytes)}</td>
            <td>${renderProgressCell(t)}</td>
            <td class="mono">${isRunning ? formatSpeed(t.speedBps) : "-"}</td>
            <td class="mono">${isRunning ? formatEta(t.etaSeconds) : "-"}</td>
            <td class="mono">${conns}</td>
            <td><span class="status-tag status-${t.status}">${t.status}</span></td>
            <td>
              <div class="row-actions">
                ${
                  t.status !== "completed"
                    ? `<button class="icon-btn" data-act="toggle" data-id="${escapeHtml(t.id)}" title="${toggleTitle}">${toggleIcon}</button>`
                    : `<button class="icon-btn" data-act="open" data-id="${escapeHtml(t.id)}" title="Open File">&#8599;</button>`
                }
                <button class="icon-btn" data-act="folder" data-id="${escapeHtml(t.id)}" title="Show in Folder">&#128193;</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  function renderInspector() {
    const sel = getSelectedTask();
    const box = $("inspector");
    if (!sel) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");

    $("insp-name").textContent = sel.filename;
    $("insp-range-badge").textContent = sel.supportsRanges
      ? "Multi-Thread Resume Supported"
      : "Single Stream Only";
    $("insp-category-badge").textContent = sel.category;
    $("insp-path").textContent = sel.finalPath;
    $("insp-url").textContent = sel.url;

    $("insp-open-file").disabled = sel.status !== "completed";
    $("insp-refresh").disabled = sel.status === "completed";

    const errEl = $("insp-error");
    if (sel.error) {
      errEl.textContent = sel.error;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }

    const segs = sel.segments || [];
    const doneCount = segs.filter((s) => s.done).length;
    $("insp-seg-summary").textContent =
      segs.length > 0
        ? `${segs.length} segments (${doneCount} finished, ${sel.activeConnections} active)`
        : "Single continuous stream";

    $("insp-segments").innerHTML = segs
      .map((s) => {
        const len = Math.max(1, s.end - s.start + 1);
        const pct = Math.min(100, (s.downloaded / len) * 100);
        const stateLabel = s.done
          ? "Done"
          : s.active
          ? formatSpeed(s.speedBps)
          : "Idle";
        return `
          <div class="seg-card">
            <div class="seg-card-top">
              <span>Seg #${s.index + 1}</span>
              <span>${stateLabel}</span>
            </div>
            <div class="seg-bar-bg">
              <div class="seg-bar-fg ${s.done ? "done" : ""}" style="width:${pct.toFixed(1)}%"></div>
            </div>
            <div class="seg-card-sub">${formatBytes(s.downloaded)} / ${formatBytes(len)}</div>
          </div>
        `;
      })
      .join("");
  }

  function renderAll() {
    updateSidebarCounts();
    renderToolbarState();
    renderTable();
    renderInspector();
  }

  function openModal(id) {
    $(id).classList.remove("hidden");
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
  }

  // Probe URL inside Add Modal
  async function runProbe() {
    const url = $("add-url").value.trim();
    if (!url) return;
    const statusEl = $("probe-status");
    statusEl.className = "hint";
    statusEl.textContent = "Probing server headers and range support...";

    try {
      const res = await invoke("probe_url", {
        req: {
          url,
          referer: $("add-referer").value.trim() || null,
          cookie: $("add-cookie").value.trim() || null,
          userAgent: $("add-ua").value.trim() || null,
          suggestedFilename: $("add-filename").value.trim() || null,
        },
      });
      $("add-filename").value = res.filename;
      $("add-category").value = res.suggestedCategory;
      $("add-savedir").value = res.suggestedSaveDir;
      statusEl.className = "hint ok";
      statusEl.textContent = `Ready (HTTP ${res.statusCode}) | Size: ${formatBytes(res.totalBytes)} | ${
        res.supportsRanges ? "Multi-connection resume supported" : "Single connection only"
      }`;
    } catch (e) {
      statusEl.className = "hint err";
      statusEl.textContent = `Probe warning: ${e} (You can still try starting directly.)`;
    }
  }

  async function openAddModal(prefill = null) {
    $("add-url").value = prefill?.url || "";
    $("add-filename").value = prefill?.filename || "";
    $("add-referer").value = prefill?.referer || "";
    $("add-cookie").value = prefill?.cookie || "";
    $("add-ua").value = prefill?.userAgent || "";
    $("add-savedir").value = snapshot.settings?.defaultSaveDir || "";
    const defConns = snapshot.settings?.defaultConnections || 8;
    $("add-connections").value = defConns;
    $("add-conns-val").textContent = defConns;
    $("probe-status").className = "hint";
    $("probe-status").textContent =
      "Paste any HTTP/HTTPS link. Probing detects real filename, size, and multi-thread support.";

    if (!prefill?.url) {
      try {
        const clip = (await navigator.clipboard.readText()).trim();
        if (/^https?:\/\/\S+$/i.test(clip)) {
          $("add-url").value = clip;
        }
      } catch (_) {}
    }

    openModal("modal-add");
    $("add-url").focus();
    if ($("add-url").value.trim()) {
      runProbe();
    }
  }

  async function submitAdd(startNow) {
    const url = $("add-url").value.trim();
    if (!url) {
      showToast("Paste a download URL first!");
      return;
    }
    try {
      const task = await invoke("add_download", {
        req: {
          url,
          filename: $("add-filename").value.trim() || null,
          saveDir: $("add-savedir").value.trim() || null,
          category: $("add-category").value || null,
          connections: parseInt($("add-connections").value, 10) || 8,
          referer: $("add-referer").value.trim() || null,
          cookie: $("add-cookie").value.trim() || null,
          userAgent: $("add-ua").value.trim() || null,
          startNow,
        },
      });
      selectedId = task.id;
      closeModal("modal-add");
      showToast(startNow ? `Started ${task.filename}` : `Added ${task.filename} to queue`);
    } catch (e) {
      showToast(`Failed: ${e}`);
    }
  }

  function openRefreshModal(task) {
    if (!task) return;
    $("refresh-info").textContent = `Refreshing link for "${task.filename}" (${formatBytes(
      task.downloadedBytes
    )} already saved on disk).`;
    $("refresh-url").value = "";
    $("refresh-referer").value = "";
    $("refresh-cookie").value = "";
    openModal("modal-refresh");
    $("refresh-url").focus();
  }

  function openSettingsModal() {
    const s = snapshot.settings;
    if (!s) return;
    $("set-default-dir").value = s.defaultSaveDir;
    $("set-conns").value = s.defaultConnections;
    $("set-concurrent").value = s.maxConcurrentDownloads;
    $("set-speed-limit").value = s.speedLimitKbps;
    $("set-close-tray").checked = !!s.closeToTray;
    $("set-auto-capture").checked = !!s.autoStartCaptured;

    const list = $("set-categories-list");
    list.innerHTML = s.categories
      .map(
        (c, idx) => `
        <div class="cat-row">
          <strong>${escapeHtml(c.name)}</strong>
          <input type="text" data-cat-idx="${idx}" value="${escapeHtml(c.folder)}" />
          <button class="btn btn-sm" data-cat-browse="${idx}">Browse</button>
        </div>
      `
      )
      .join("");

    list.querySelectorAll("[data-cat-browse]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = btn.getAttribute("data-cat-browse");
        const input = list.querySelector(`input[data-cat-idx="${idx}"]`);
        const picked = await invoke("pick_folder", { initialDir: input.value || null });
        if (picked) input.value = picked;
      });
    });

    openModal("modal-settings");
  }

  async function saveSettings() {
    const s = structuredClone(snapshot.settings);
    s.defaultSaveDir = $("set-default-dir").value.trim() || s.defaultSaveDir;
    s.defaultConnections = parseInt($("set-conns").value, 10) || 8;
    s.maxConcurrentDownloads = parseInt($("set-concurrent").value, 10) || 3;
    s.speedLimitKbps = Math.max(0, parseInt($("set-speed-limit").value, 10) || 0);
    s.closeToTray = $("set-close-tray").checked;
    s.autoStartCaptured = $("set-auto-capture").checked;

    $("set-categories-list")
      .querySelectorAll("input[data-cat-idx]")
      .forEach((inp) => {
        const idx = parseInt(inp.getAttribute("data-cat-idx"), 10);
        if (s.categories[idx] && inp.value.trim()) {
          s.categories[idx].folder = inp.value.trim();
        }
      });

    await invoke("update_settings", { settings: s });
    closeModal("modal-settings");
    showToast("Settings saved");
  }

  async function openExtensionModal() {
    try {
      const dir = await invoke("get_extension_dir");
      $("ext-folder-path").value = dir;
    } catch (e) {
      $("ext-folder-path").value = String(e);
    }
    openModal("modal-extension");
  }

  async function checkClipboardOnFocus() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (
        /^https?:\/\/\S+$/i.test(text) &&
        text !== dismissedClipboardUrl &&
        text !== lastClipboardUrl
      ) {
        lastClipboardUrl = text;
        $("clipboard-banner-text").textContent = `Clipboard URL: ${text}`;
        $("clipboard-banner").classList.remove("hidden");
      }
    } catch (_) {}
  }

  function wireEvents() {
    // Modal close buttons
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.getAttribute("data-close")));
    });

    // Sidebar filter
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        activeFilter = btn.getAttribute("data-filter");
        renderTable();
      });
    });

    $("search-input").addEventListener("input", (e) => {
      searchQuery = e.target.value;
      renderTable();
    });

    // Toolbar buttons
    $("btn-add").addEventListener("click", () => openAddModal());
    $("btn-resume").addEventListener("click", async () => {
      const sel = getSelectedTask();
      if (sel) await invoke("resume_download", { id: sel.id });
    });
    $("btn-pause").addEventListener("click", async () => {
      const sel = getSelectedTask();
      if (sel) await invoke("pause_download", { id: sel.id });
    });
    $("btn-pause-all").addEventListener("click", () => invoke("pause_all"));
    $("btn-resume-all").addEventListener("click", () => invoke("resume_all"));
    $("btn-clear-done").addEventListener("click", async () => {
      await invoke("clear_completed");
      showToast("Cleared completed downloads");
    });
    $("btn-refresh-link").addEventListener("click", () => openRefreshModal(getSelectedTask()));
    $("btn-remove").addEventListener("click", () => {
      const sel = getSelectedTask();
      if (!sel) return;
      $("remove-desc").textContent = `Remove "${sel.filename}" from the list?`;
      $("remove-delete-files").checked = false;
      openModal("modal-remove");
    });
    $("btn-settings").addEventListener("click", openSettingsModal);
    $("btn-extension").addEventListener("click", openExtensionModal);

    // Table clicks
    $("dl-tbody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act]");
      if (btn) {
        e.stopPropagation();
        const id = btn.getAttribute("data-id");
        const act = btn.getAttribute("data-act");
        const task = snapshot.tasks.find((t) => t.id === id);
        if (!task) return;
        if (act === "toggle") {
          const isRunning = ["downloading", "connecting", "assembling"].includes(task.status);
          await invoke(isRunning ? "pause_download" : "resume_download", { id });
        } else if (act === "open") {
          await invoke("open_file", { path: task.finalPath });
        } else if (act === "folder") {
          const target = task.status === "completed" ? task.finalPath : task.partPath;
          await invoke("reveal_in_folder", { path: target }).catch(() =>
            invoke("open_file", { path: task.saveDir })
          );
        }
        return;
      }
      const tr = e.target.closest("tr[data-id]");
      if (tr) {
        selectedId = tr.getAttribute("data-id");
        renderAll();
      }
    });

    $("dl-tbody").addEventListener("dblclick", async (e) => {
      const tr = e.target.closest("tr[data-id]");
      if (!tr) return;
      const task = snapshot.tasks.find((t) => t.id === tr.getAttribute("data-id"));
      if (task && task.status === "completed") {
        await invoke("open_file", { path: task.finalPath });
      }
    });

    // Inspector buttons
    $("insp-open-file").addEventListener("click", () => {
      const sel = getSelectedTask();
      if (sel) invoke("open_file", { path: sel.finalPath });
    });
    $("insp-open-folder").addEventListener("click", () => {
      const sel = getSelectedTask();
      if (!sel) return;
      const target = sel.status === "completed" ? sel.finalPath : sel.partPath;
      invoke("reveal_in_folder", { path: target }).catch(() =>
        invoke("open_file", { path: sel.saveDir })
      );
    });
    $("insp-copy-url").addEventListener("click", async () => {
      const sel = getSelectedTask();
      if (sel) {
        await navigator.clipboard.writeText(sel.url);
        showToast("Source URL copied");
      }
    });
    $("insp-refresh").addEventListener("click", () => openRefreshModal(getSelectedTask()));

    // Add modal interactions
    $("btn-probe").addEventListener("click", runProbe);
    $("add-url").addEventListener("paste", () => setTimeout(runProbe, 40));
    $("add-connections").addEventListener("input", (e) => {
      $("add-conns-val").textContent = e.target.value;
    });
    $("add-category").addEventListener("change", (e) => {
      const cat = e.target.value;
      const rule = snapshot.settings?.categories?.find((c) => c.name === cat);
      if (rule) {
        $("add-savedir").value = rule.folder;
      } else if (snapshot.settings?.defaultSaveDir) {
        $("add-savedir").value = snapshot.settings.defaultSaveDir;
      }
    });
    $("btn-browse-save").addEventListener("click", async () => {
      const picked = await invoke("pick_folder", {
        initialDir: $("add-savedir").value || null,
      });
      if (picked) $("add-savedir").value = picked;
    });
    $("btn-add-start").addEventListener("click", () => submitAdd(true));
    $("btn-add-paused").addEventListener("click", () => submitAdd(false));

    // Refresh link confirm
    $("btn-refresh-confirm").addEventListener("click", async () => {
      const sel = getSelectedTask();
      const newUrl = $("refresh-url").value.trim();
      if (!sel || !newUrl) {
        showToast("Paste the new URL first!");
        return;
      }
      try {
        await invoke("refresh_link", {
          req: {
            id: sel.id,
            newUrl,
            referer: $("refresh-referer").value.trim() || null,
            cookie: $("refresh-cookie").value.trim() || null,
            userAgent: null,
            autoResume: true,
          },
        });
        closeModal("modal-refresh");
        showToast("Link refreshed and download resumed!");
      } catch (e) {
        showToast(`Refresh failed: ${e}`);
      }
    });

    // Remove confirm
    $("btn-remove-confirm").addEventListener("click", async () => {
      const sel = getSelectedTask();
      if (!sel) return;
      const del = $("remove-delete-files").checked;
      await invoke("remove_download", { id: sel.id, deleteFiles: del });
      selectedId = null;
      closeModal("modal-remove");
      showToast("Download removed");
    });

    // Settings
    $("btn-browse-default").addEventListener("click", async () => {
      const picked = await invoke("pick_folder", {
        initialDir: $("set-default-dir").value || null,
      });
      if (picked) $("set-default-dir").value = picked;
    });
    $("btn-save-settings").addEventListener("click", saveSettings);

    // Extension modal
    $("btn-copy-ext-path").addEventListener("click", async () => {
      await navigator.clipboard.writeText($("ext-folder-path").value);
      showToast("Extension path copied");
    });
    $("btn-open-ext-folder").addEventListener("click", async () => {
      try {
        await invoke("open_extension_folder");
      } catch (e) {
        showToast(`Could not open folder: ${e}`);
      }
    });

    // Clipboard banner
    $("btn-clipboard-add").addEventListener("click", () => {
      $("clipboard-banner").classList.add("hidden");
      dismissedClipboardUrl = lastClipboardUrl;
      openAddModal({ url: lastClipboardUrl });
    });
    $("btn-clipboard-dismiss").addEventListener("click", () => {
      $("clipboard-banner").classList.add("hidden");
      dismissedClipboardUrl = lastClipboardUrl;
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        openAddModal();
      } else if (e.key === "Escape") {
        document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
      }
    });
    window.addEventListener("focus", checkClipboardOnFocus);
  }

  async function init() {
    wireEvents();

    await listen("ndm://state", (event) => {
      snapshot = event.payload;
      renderAll();
    });

    await listen("ndm://capture", (event) => {
      openAddModal(event.payload);
    });

    snapshot = await invoke("get_state");
    renderAll();
    checkClipboardOnFocus();
  }

  init();
})();
