console.log('[AvesO3] background started', new Date().toISOString());

// ── State (must be declared before any listener can fire) ──
let epubUnavailable = false;
let epubUnavailableAt = 0;
const EPUB_RETRY_MS = 10 * 60 * 1000;   // re-probe every 10 minutes

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'SEND_TO_DEVICE') {
    return handleDeviceUpload(msg, sender).catch(err => {
      console.error('[AvesO3] handler crashed:', err);
      return { ok: false, error: 'Unexpected error: ' + err.message };
    });
  }
  if (msg.type === 'LIST_FOLDERS') {
    return listFolders(msg.path);
  }
  if (msg.type === 'REFRESH_BADGE') {
    browser.tabs.query({ active: true, lastFocusedWindow: true })
      .then(tabs => {
        if (tabs[0] && isAo3Url(tabs[0].url)) setBadge(msg.state, tabs[0].id);
      });
  }
});

// ── Badge helper (Text & Symbol based) ──
function setBadge(state, tabId) {
  const badgeConfig = {
    checking:  { text: '...', color: '#fb8c00' }, // Yellow
    connected: { text: '✓',  color: '#4caf50' }, // Green
    offline:   { text: '✕', color: '#e53935' }  // Red
  };

  const config = badgeConfig[state];

  if (state === 'none' || !config) {
    browser.browserAction.setBadgeText({ text: '', tabId });
    return;
  }

  // Set text first, then background color
  browser.browserAction.setBadgeText({ text: config.text, tabId });
  browser.browserAction.setBadgeBackgroundColor({ color: config.color, tabId });
}

// ── Check connection and update badge for a specific tab ──
async function checkAndBadge(tabId) {
  setBadge('checking', tabId);

  try {
    const cleanHost = 'crosspoint.local';
    const res = await fetch(`http://${cleanHost}/api/status`, {
      signal: AbortSignal.timeout(3000)
    });

    if (res.ok) {
      setBadge('connected', tabId);
    } else {
      setBadge('offline', tabId);
    }
  } catch (err) {
    console.error('[AvesO3] Connection check failed:', err);
    setBadge('offline', tabId);
  }
}

// ── Watch for AO3 tabs ──
function isAo3Url(url) {
  return url && (
    url.includes('archiveofourown.org') ||
    url.includes('archiveofourown.gay')
  );
}

// Tab becomes active
browser.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await browser.tabs.get(tabId);
    if (isAo3Url(tab.url)) {
      checkAndBadge(tabId);
    } else {
      setBadge('none', tabId);
    }
  } catch (err) {}
});

// Tab URL changes (navigation within same tab)
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (tab.active) {
    if (isAo3Url(tab.url)) {
      checkAndBadge(tabId);
    } else {
      setBadge('none', tabId);
    }
  }
});

// Window focus changes
browser.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === browser.windows.WINDOW_ID_NONE) return;
  try {
    const tabs = await browser.tabs.query({ active: true, windowId });
    if (tabs.length > 0) {
      const activeTab = tabs[0];
      if (isAo3Url(activeTab.url)) {
        checkAndBadge(activeTab.id);
      } else {
        setBadge('none', activeTab.id);
      }
    }
  } catch (err) {}
});

async function listFolders(path) {
  try {
    const res = await fetch(
      `http://crosspoint.local/api/files?path=${encodeURIComponent(path)}`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const entries = await res.json();
    const folders = entries.filter(e => e.isDirectory).map(e => e.name);
    return { ok: true, folders };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function fetchAndConvertHtml(epubHref, sender) {
  let htmlText;
  try {
    const url = new URL(epubHref);
    url.pathname = url.pathname.replace(/\.epub$/i, '.html');
    url.searchParams.set('updated_at', Date.now());   // cache-buster

    const htmlRes = await fetch(url.toString(), {
      cache: 'no-store',
      signal: AbortSignal.timeout(30000)
    });
    if (!htmlRes.ok) throw new Error(`HTTP ${htmlRes.status}`);
    htmlText = await htmlRes.text();
  } catch (err) {
    return { ok: false, error: 'AO3 Download Failed: ' + err.message };
  }

  if (sender?.tab?.id != null) {
    browser.tabs.sendMessage(sender.tab.id, {
      type: 'SEND_STATUS',
      epubHref,
      status: 'converting'
    }).catch(() => {});
  }
  // Yield once so the tab can paint "Converting…" before synchronous parsing.
  await new Promise(r => setTimeout(r, 0));

  try {
    const converted = await Ao3Epub.convert(htmlText);
    return { ok: true, blob: converted.blob, filename: converted.filename };
  } catch (err) {
    return { ok: false, error: 'AO3 Conversion Failed: ' + err.message };
  }
}

async function handleDeviceUpload(msg, sender) {
  let blob, filename = msg.filename;

  // Let the "skip the probe" shortcut expire so native EPUBs are noticed again
  if (epubUnavailable && Date.now() - epubUnavailableAt > EPUB_RETRY_MS) {
    epubUnavailable = false;
  }

  // --- PHASE 1: DOWNLOAD FROM AO3 ---
  if (epubUnavailable) {
    const converted = await fetchAndConvertHtml(msg.epubHref, sender);
    if (!converted.ok) return converted;
    blob = converted.blob;
    filename = converted.filename;
  } else {
    let useHtml = false;
    try {
      const url = new URL(msg.epubHref);
      url.searchParams.set('updated_at', Date.now());   // cache-buster

      const ao3Res = await fetch(url.toString(), {
        cache: 'no-store',
        signal: AbortSignal.timeout(10000)
      });

      if (!ao3Res.ok) {
        useHtml = true;                       // 404, 403, 503, ... anything
      } else {
        const disposition = ao3Res.headers.get('content-disposition');
        const candidate = await ao3Res.blob();
        const head = new Uint8Array(await candidate.slice(0, 2).arrayBuffer());
        if (head[0] !== 0x50 || head[1] !== 0x4B) {
          useHtml = true;                     // 200 but not a zip (notice page)
        } else {
          blob = candidate;
          if (disposition) {
            const match = disposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
            if (match) filename = match[1].replace(/['"]/g, '');
          }
        }
      }
    } catch (err) {
      console.warn('[AvesO3] EPUB probe failed, falling back to HTML:', err);
      useHtml = true;                         // network error / timeout
    }

    if (useHtml) {
      await new Promise(r => setTimeout(r, 500));
      const converted = await fetchAndConvertHtml(msg.epubHref, sender);
      if (!converted.ok) return converted;
      blob = converted.blob;
      filename = converted.filename;
      epubUnavailable = true;
      epubUnavailableAt = Date.now();
    }
  }

  // --- PHASE 2: UPLOAD TO DEVICE ---
  try {
    const formData = new FormData();
    formData.append('file', blob, filename);

    const uploadRes = await fetch(`${msg.deviceUrl}upload?path=${encodeURIComponent(msg.path)}&overwrite=true`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(30000)
    });

    if (!uploadRes.ok) {
      const serverError = (await uploadRes.text().catch(() => '')).trim();
      const targetPath = (msg.path || '/').replace(/\/+$/, '') || '/';
      if (uploadRes.status === 400 && serverError === 'Failed to create file on SD card' && targetPath !== '/') {
        const lastSlash = targetPath.lastIndexOf('/');
        const parent = targetPath.slice(0, lastSlash) || '/';
        const folderName = targetPath.slice(lastSlash + 1).toLowerCase();
        const listing = await listFolders(parent);
        if (listing.ok && !listing.folders.some(f => f.toLowerCase() === folderName)) {
          return { ok: false, folderMissing: true, error: `Folder not found: ${targetPath}` };
        }
      }
      throw new Error(serverError || `HTTP ${uploadRes.status}`);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: 'Device Upload Failed: ' + err.message };
  }
}