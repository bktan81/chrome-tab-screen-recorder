const OFFSCREEN_PATH = "offscreen.html";
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);
const DEFAULT_CURSOR_SETTINGS = {
  showCursorWhenIdle: false,
  cursorSize: 64,
};

let badgeBlinkInterval = null;
let badgeVisible = true;

async function getRecordingState() {
  const { isRecording = false } =
    await chrome.storage.session.get("isRecording");
  return isRecording;
}

async function startBadgeBlink() {
  stopBadgeBlink();

  badgeVisible = true;

  await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
  await chrome.action.setBadgeTextColor({ color: "#ffffff" });
  await chrome.action.setBadgeText({ text: "REC" });

  badgeBlinkInterval = setInterval(async () => {
    try {
      badgeVisible = !badgeVisible;

      await chrome.action.setBadgeText({
        text: badgeVisible ? "REC" : "",
      });
    } catch (error) {
      console.error("Badge blink failed:", error);
    }
  }, 700);
}

function stopBadgeBlink() {
  if (badgeBlinkInterval) {
    clearInterval(badgeBlinkInterval);
    badgeBlinkInterval = null;
  }

  badgeVisible = true;
}

async function setRecordingState(isRecording, tabId = null) {
  await chrome.storage.session.set({ isRecording, recordingTabId: tabId });

  await chrome.action.setTitle({
    title: isRecording ? "Stop Recording" : "Start Recording",
  });

  if (isRecording) {
    await startBadgeBlink();
  } else {
    stopBadgeBlink();
    await chrome.action.setBadgeText({ text: "" });
  }
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [OFFSCREEN_URL],
  });

  if (contexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["USER_MEDIA", "BLOBS"],
    justification:
      "Record the current tab with MediaRecorder and save the result",
  });
}

async function closeOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [OFFSCREEN_URL],
  });

  if (contexts.length > 0) {
    await chrome.offscreen.closeDocument();
  }
}

async function sendRecordingCursorState(tabId, active) {
  if (typeof tabId !== "number") return;
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "TAB_RECORDER_SET_RECORDING_CURSOR",
      active,
    });
  } catch (error) {
    console.debug("Could not message tab for cursor state:", error?.message || error);
  }
}

async function getRecordingTabId() {
  const { recordingTabId = null } =
    await chrome.storage.session.get("recordingTabId");
  return recordingTabId;
}

function normalizeCursorSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_CURSOR_SETTINGS.cursorSize;
  return Math.min(128, Math.max(16, Math.round(n)));
}

async function ensureCursorSettingsDefaults() {
  const data = await chrome.storage.local.get([
    "showCursorWhenIdle",
    "cursorSize",
  ]);

  const updates = {};

  if (typeof data.showCursorWhenIdle !== "boolean") {
    updates.showCursorWhenIdle = DEFAULT_CURSOR_SETTINGS.showCursorWhenIdle;
  }

  const normalizedCursorSize = normalizeCursorSize(data.cursorSize);
  if (data.cursorSize !== normalizedCursorSize) {
    updates.cursorSize = normalizedCursorSize;
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }
}

function sanitizeFilenamePart(input) {
  return (
    String(input || "tab")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || "tab"
  );
}

function buildFilename(tabTitle, extension) {
  const safeTitle = sanitizeFilenamePart(tabTitle);
  const now = new Date();

  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-") +
    "_" +
    [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join(
      "-"
    );

  return `Tab Recording - ${safeTitle} - ${stamp}.${extension}`;
}

chrome.runtime.onStartup.addListener(async () => {
  await ensureCursorSettingsDefaults();
  await setRecordingState(false, null);
});

chrome.runtime.onInstalled.addListener(async () => {
  await ensureCursorSettingsDefaults();
  await setRecordingState(false, null);
});

async function showCountdown(tabId) {
  return new Promise((resolve) => {
    let resolved = false;

    const cleanup = () => {
      if (!resolved) {
        resolved = true;
        chrome.runtime.onMessage.removeListener(listener);
        resolve();
      }
    };

    const listener = (message) => {
      if (message?.type === "COUNTDOWN_DONE") cleanup();
    };

    chrome.runtime.onMessage.addListener(listener);
    setTimeout(cleanup, 5000);

    chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const overlay = document.createElement("div");
        overlay.style.cssText = `
          position: fixed;
          top: 0; left: 0; width: 100%; height: 100%;
          z-index: 2147483647;
          display: flex;
          align-items: center;
          justify-content: center;
          background: rgba(0, 0, 0, 0.55);
        `;

        const num = document.createElement("div");
        num.style.cssText = `
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          font-size: 140px;
          font-weight: 800;
          color: #fff;
          text-shadow: 0 4px 24px rgba(0, 0, 0, 0.4);
          transition: transform 0.3s ease-out, opacity 0.3s ease-out;
        `;

        overlay.appendChild(num);
        document.documentElement.appendChild(overlay);

        let count = 3;

        function show() {
          num.style.transform = "scale(1.6)";
          num.style.opacity = "0";
          num.textContent = count;
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              num.style.transform = "scale(1)";
              num.style.opacity = "1";
            });
          });
        }

        show();

        const iv = setInterval(() => {
          count--;
          if (count > 0) {
            show();
          } else {
            clearInterval(iv);
            overlay.style.transition = "opacity 0.25s";
            overlay.style.opacity = "0";
            setTimeout(() => {
              overlay.remove();
              chrome.runtime.sendMessage({ type: "COUNTDOWN_DONE" });
            }, 250);
          }
        }, 1000);
      },
    });
  });
}

chrome.action.onClicked.addListener(async (tab) => {
  try {
    const isRecording = await getRecordingState();

    if (isRecording) {
      await chrome.runtime.sendMessage({ type: "STOP_RECORDING" });
      return;
    }

    if (!tab?.id) {
      throw new Error("No active tab ID found.");
    }

    await ensureOffscreenDocument();

    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tab.id,
    });

    await showCountdown(tab.id);

    await sendRecordingCursorState(tab.id, true);

    await chrome.runtime.sendMessage({
      type: "START_RECORDING",
      target: "offscreen",
      data: {
        streamId,
        tabId: tab.id,
        tabTitle: tab.title || "Current Tab",
      },
    });
  } catch (error) {
    console.error("Action click failed:", error);
    if (tab?.id) await sendRecordingCursorState(tab.id, false);
    await setRecordingState(false, null);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "RECORDING_STARTED": {
        await setRecordingState(true, message.tabId ?? null);
        sendResponse({ ok: true });
        break;
      }

      case "RECORDING_STOPPED": {
        const tabId = await getRecordingTabId();
        if (tabId) await sendRecordingCursorState(tabId, false);
        await setRecordingState(false, null);
        sendResponse({ ok: true });
        break;
      }

      case "SAVE_RECORDING": {
        const { objectUrl, mimeType, tabTitle } = message;

        const extension = mimeType?.includes("mp4") ? "mp4" : "webm";
        const filename = buildFilename(tabTitle, extension);

        const downloadId = await chrome.downloads.download({
          url: objectUrl,
          filename,
          saveAs: false,
        });

        sendResponse({ ok: true, downloadId, filename });
        break;
      }

      case "CLEANUP_AFTER_SAVE": {
        await closeOffscreenDocument();
        sendResponse({ ok: true });
        break;
      }

      case "COUNTDOWN_DONE": {
        sendResponse({ ok: true });
        break;
      }

      case "TAB_RECORDER_GET_RECORDING_CURSOR_STATE": {
        const isRecording = await getRecordingState();
        const recordingTabId = await getRecordingTabId();
        const senderTabId = sender?.tab?.id ?? null;
        sendResponse({
          ok: true,
          active:
            Boolean(isRecording) &&
            typeof recordingTabId === "number" &&
            recordingTabId === senderTabId,
        });
        break;
      }

      case "RECORDING_ERROR": {
        console.error("Recording error:", message.error);
        const tabId = await getRecordingTabId();
        if (tabId) await sendRecordingCursorState(tabId, false);
        await setRecordingState(false, null);
        await closeOffscreenDocument();
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: "Unknown message type" });
        break;
    }
  })();

  return true;
});
