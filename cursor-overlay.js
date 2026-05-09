(() => {
  if (window.__tabRecorderCursorOverlayInstalled) return;
  window.__tabRecorderCursorOverlayInstalled = true;

  const DEFAULT_CURSOR_HEIGHT = 64;
  const NATIVE_CURSOR_MAX = 128;

  // Each cursor declares its source image dimensions and the source-pixel
  // location of the visual tip. The display hotspot is computed from the tip
  // and the resized image dimensions, so changing CURSOR_HEIGHT keeps the
  // tip aligned with the real pointer.
  const CURSORS = {
    default: {
      url: chrome.runtime.getURL("cursors/cursor.png"),
      sourceWidth: 286,
      sourceHeight: 429,
      sourceTipX: 15,
      sourceTipY: 10,
      fallback: "auto",
    },
    pointer: {
      url: chrome.runtime.getURL("cursors/cursor-link.png"),
      sourceWidth: 512,
      sourceHeight: 512,
      sourceTipX: 200,
      sourceTipY: 40,
      fallback: "pointer",
    },
  };

  // Selectors that should get the "pointer" cursor. The browser's native
  // cursor logic handles the hover state for free once the rule is installed.
  const POINTER_SELECTORS = [
    "a[href]",
    "button",
    'input[type="button"]',
    'input[type="submit"]',
    'input[type="reset"]',
    'input[type="checkbox"]',
    'input[type="radio"]',
    'input[type="image"]',
    'input[type="file"]',
    "select",
    "summary",
    "label[for]",
    "[role='button']",
    "[role='link']",
    "[role='checkbox']",
    "[role='radio']",
    "[role='menuitem']",
    "[role='tab']",
    "[role='option']",
    "[role='switch']",
    "[onclick]",
    "[contenteditable='true']",
  ];

  const TRANSPARENT_PIXEL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";

  const styleEl = document.createElement("style");
  styleEl.setAttribute("data-tab-recorder-cursor", "");

  const state = {
    cursorSize: DEFAULT_CURSOR_HEIGHT,
    showCursorWhenIdle: false,
    recordingActive: false,
    enabled: false,
  };
  let styleRenderToken = 0;

  // Resize a PNG fetched from the extension into an in-memory canvas so we
  // get a data URL of the correct size for use in `cursor: url(...)`.
  function clampCursorSize(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_CURSOR_HEIGHT;
    return Math.min(NATIVE_CURSOR_MAX, Math.max(16, Math.round(n)));
  }

  async function buildCursorVariant(spec, cursorSize) {
    const response = await fetch(spec.url);
    const blob = await response.blob();
    const blobURL = URL.createObjectURL(blob);

    let img;
    try {
      img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error("failed to load " + spec.url));
        i.src = blobURL;
      });
    } finally {
      URL.revokeObjectURL(blobURL);
    }

    const targetHeight = clampCursorSize(cursorSize);
    const ratio = spec.sourceWidth / spec.sourceHeight;
    const height = targetHeight;
    const width = Math.min(Math.round(height * ratio), NATIVE_CURSOR_MAX);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, width, height);

    const scaleX = width / spec.sourceWidth;
    const scaleY = height / spec.sourceHeight;
    const tipX = Math.max(0, Math.min(width - 1, Math.round(spec.sourceTipX * scaleX)));
    const tipY = Math.max(0, Math.min(height - 1, Math.round(spec.sourceTipY * scaleY)));

    return {
      dataURL: canvas.toDataURL("image/png"),
      tipX,
      tipY,
      fallback: spec.fallback,
    };
  }

  function escapeForCSSUrl(str) {
    return String(str).replace(/"/g, '\\"');
  }

  async function installNativeCursorCSS() {
    const token = ++styleRenderToken;
    const cursorSize = state.cursorSize;
    let defaultCur, pointerCur;
    try {
      [defaultCur, pointerCur] = await Promise.all([
        buildCursorVariant(CURSORS.default, cursorSize),
        buildCursorVariant(CURSORS.pointer, cursorSize),
      ]);
    } catch (e) {
      console.error("[tab-recorder] cursor build failed", e);
      return;
    }

    if (token !== styleRenderToken || !state.enabled) return;

    const pointerSelector = POINTER_SELECTORS
      .map((sel) => "html body " + sel)
      .join(",\n");

    const css = `
      html, body {
        cursor: url("${escapeForCSSUrl(defaultCur.dataURL)}") ${defaultCur.tipX} ${defaultCur.tipY}, ${defaultCur.fallback} !important;
      }

      ${pointerSelector} {
        cursor: url("${escapeForCSSUrl(pointerCur.dataURL)}") ${pointerCur.tipX} ${pointerCur.tipY}, ${pointerCur.fallback} !important;
      }
    `;

    styleEl.textContent = css;
    const root = document.head || document.documentElement;
    if (root && !styleEl.parentNode) root.appendChild(styleEl);
  }

  // Drag marker: a simple rectangle that follows the pointer during a drag.
  // The browser-native drag image is rendered at the OS compositor level and
  // is NOT captured by tabCapture, so we render our own lightweight marker.
  let dragGhost = null;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let pendingDragX = 0;
  let pendingDragY = 0;
  let dragRafScheduled = false;
  const DRAG_RECT_WIDTH = 100;
  const DRAG_RECT_HEIGHT = 30;

  const RIPPLE_RING_SIZE = 5;
  const RIPPLE_CORE_SIZE = 20;
  const RIPPLE_DURATION_MS = 100;
  const KEY_OVERLAY_DURATION_MS = 900;

  let keyOverlayEl = null;
  let keyOverlayHideTimer = null;

  function applyDragGhostFrame() {
    dragRafScheduled = false;
    if (!dragGhost) return;
    dragGhost.style.transform = `translate(${pendingDragX - dragOffsetX}px, ${
      pendingDragY - dragOffsetY
    }px)`;
  }

  function scheduleDragGhostFrame(x, y) {
    if (!dragGhost) return;
    if (x === 0 && y === 0) return;
    pendingDragX = x;
    pendingDragY = y;
    if (dragRafScheduled) return;
    dragRafScheduled = true;
    requestAnimationFrame(applyDragGhostFrame);
  }

  function makeDragGhost(clientX, clientY) {
    const marker = document.createElement("div");
    marker.style.cssText = `
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: ${DRAG_RECT_WIDTH}px !important;
      height: ${DRAG_RECT_HEIGHT}px !important;
      box-sizing: border-box !important;
      border: 1px dotted rgba(34, 34, 34, 0.5) !important;
      border-radius: 5px !important;
      background: rgba(221, 234, 255, 0.18) !important;
      z-index: 2147483646 !important;
      pointer-events: none !important;
      transition: none !important;
      box-shadow: 0 6px 20px rgba(0,0,0,0.25) !important;
      transform: translate(${clientX}px, ${clientY}px) !important;
    `;

    dragOffsetX = 0;
    dragOffsetY = 0;

    return marker;
  }

  function clearDragGhost() {
    if (dragGhost) {
      dragGhost.remove();
      dragGhost = null;
    }
  }

  function onDragStart(event) {
    try {
      const transparent = new Image();
      transparent.src = TRANSPARENT_PIXEL;
      event.dataTransfer?.setDragImage(transparent, 0, 0);
    } catch {}

    clearDragGhost();
    const ghost = makeDragGhost(event.clientX, event.clientY);
    if (ghost) {
      dragGhost = ghost;
      document.documentElement.appendChild(dragGhost);
    }
  }

  function onDrag(event) {
    scheduleDragGhostFrame(event.clientX, event.clientY);
  }

  function onDragOver(event) {
    scheduleDragGhostFrame(event.clientX, event.clientY);
  }

  function onDragEnd() {
    clearDragGhost();
  }

  function onPointerDown(event) {
    if (event.button !== 0) return;

    const rippleRoot = document.createElement("div");
    const ring = document.createElement("div");
    const core = document.createElement("div");

    const ringX = event.clientX - RIPPLE_RING_SIZE / 2;
    const ringY = event.clientY - RIPPLE_RING_SIZE / 2;
    const coreX = event.clientX - RIPPLE_CORE_SIZE / 2;
    const coreY = event.clientY - RIPPLE_CORE_SIZE / 2;

    rippleRoot.style.cssText = `
      position: fixed !important;
      inset: 0 !important;
      pointer-events: none !important;
      z-index: 2147483646 !important;
    `;

    ring.style.cssText = `
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: ${RIPPLE_RING_SIZE}px !important;
      height: ${RIPPLE_RING_SIZE}px !important;
      border-radius: 9999px !important;
      border: 1.5px solid rgba(220, 38, 38, 0.5) !important;
      background: transparent !important;
      box-shadow: 0 0 0 1px rgba(220, 38, 38, 0.1) inset !important;
      transform: translate(${ringX}px, ${ringY}px) scale(0.5) !important;
      opacity: 0.9 !important;
    `;

    core.style.cssText = `
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: ${RIPPLE_CORE_SIZE}px !important;
      height: ${RIPPLE_CORE_SIZE}px !important;
      border-radius: 9999px !important;
      background: rgba(220, 38, 38, 0.28) !important;
      transform: translate(${coreX}px, ${coreY}px) scale(1) !important;
      opacity: 0.8 !important;
    `;

    rippleRoot.appendChild(ring);
    rippleRoot.appendChild(core);
    document.documentElement.appendChild(rippleRoot);

    ring.animate(
      [
        { transform: `translate(${ringX}px, ${ringY}px) scale(0.5)`, opacity: 0.9 },
        { transform: `translate(${ringX}px, ${ringY}px) scale(1.8)`, opacity: 0 },
      ],
      {
        duration: RIPPLE_DURATION_MS,
        easing: "cubic-bezier(0.18, 0.7, 0.2, 1)",
        fill: "forwards",
      }
    );

    core.animate(
      [{ opacity: 0.8, transform: `translate(${coreX}px, ${coreY}px) scale(1)` }, { opacity: 0, transform: `translate(${coreX}px, ${coreY}px) scale(1.5)` }],
      {
        duration: 170,
        easing: "ease-out",
        fill: "forwards",
      }
    );

    setTimeout(() => rippleRoot.remove(), RIPPLE_DURATION_MS + 40);
  }

  function isEditableTarget(target) {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLInputElement) return true;
    if (target instanceof HTMLTextAreaElement) return true;
    if (target instanceof HTMLSelectElement) return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest("[contenteditable='true']"));
  }

  function normalizeKey(key) {
    if (!key) return "";
    const map = {
      " ": "Space",
      Escape: "Esc",
      ArrowUp: "Up",
      ArrowDown: "Down",
      ArrowLeft: "Left",
      ArrowRight: "Right",
      Backspace: "Backspace",
      Delete: "Delete",
      Enter: "Enter",
      Tab: "Tab",
      Home: "Home",
      End: "End",
      PageUp: "PgUp",
      PageDown: "PgDn",
      Insert: "Insert",
    };
    if (map[key]) return map[key];
    if (key.length === 1) return key.toUpperCase();
    return key;
  }

  function shouldDisplayKeyEvent(event) {
    if (event.repeat || event.isComposing) return false;
    if (!event.key) return false;

    if (
      event.key === "Control" ||
      event.key === "Shift" ||
      event.key === "Alt" ||
      event.key === "Meta"
    ) {
      return false;
    }

    const hasModifier =
      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
    if (hasModifier) return true;

    if (isEditableTarget(event.target) && event.key.length === 1) return false;

    const standaloneKeys = new Set([
      "Backspace",
      "Delete",
      "Enter",
      "Escape",
      "Tab",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown",
    ]);

    return standaloneKeys.has(event.key);
  }

  function formatKeyCombo(event) {
    const parts = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.metaKey) parts.push("Meta");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    parts.push(normalizeKey(event.key));
    return parts.join("+");
  }

  function ensureKeyOverlayElement() {
    if (keyOverlayEl && keyOverlayEl.parentNode) return keyOverlayEl;

    keyOverlayEl = document.createElement("div");
    keyOverlayEl.style.cssText = `
      position: fixed !important;
      left: 50% !important;
      bottom: 42px !important;
      transform: translate(-50%, 8px) !important;
      opacity: 0 !important;
      pointer-events: none !important;
      z-index: 2147483646 !important;
      padding: 10px 14px !important;
      border-radius: 12px !important;
      border: 1px solid rgba(255, 255, 255, 0.3) !important;
      background: rgba(17, 24, 39, 0.8) !important;
      color: #fff !important;
      font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif !important;
      font-size: 14px !important;
      font-weight: 600 !important;
      letter-spacing: 0.2px !important;
      box-shadow: 0 8px 24px rgba(0,0,0,0.25) !important;
      white-space: nowrap !important;
      transition: opacity 120ms ease-out, transform 120ms ease-out !important;
    `;

    document.documentElement.appendChild(keyOverlayEl);
    return keyOverlayEl;
  }

  function showKeyOverlay(text) {
    const el = ensureKeyOverlayElement();
    el.textContent = text;
    el.style.opacity = "1";
    el.style.transform = "translate(-50%, 0)";

    if (keyOverlayHideTimer) clearTimeout(keyOverlayHideTimer);
    keyOverlayHideTimer = setTimeout(() => {
      if (!keyOverlayEl) return;
      keyOverlayEl.style.opacity = "0";
      keyOverlayEl.style.transform = "translate(-50%, 8px)";
    }, KEY_OVERLAY_DURATION_MS);
  }

  function clearKeyOverlay() {
    if (keyOverlayHideTimer) {
      clearTimeout(keyOverlayHideTimer);
      keyOverlayHideTimer = null;
    }
    if (keyOverlayEl) {
      keyOverlayEl.remove();
      keyOverlayEl = null;
    }
  }

  function onKeyDown(event) {
    if (!shouldDisplayKeyEvent(event)) return;
    showKeyOverlay(formatKeyCombo(event));
  }

  function enableOverlay() {
    if (state.enabled) return;
    state.enabled = true;
    document.addEventListener("dragstart", onDragStart, true);
    document.addEventListener("drag", onDrag, true);
    document.addEventListener("dragover", onDragOver, true);
    document.addEventListener("dragend", onDragEnd, true);
    document.addEventListener("drop", onDragEnd, true);
    document.addEventListener("pointerdown", onPointerDown, {
      capture: true,
      passive: true,
    });
    document.addEventListener("keydown", onKeyDown, true);
    installNativeCursorCSS();
  }

  function disableOverlay() {
    if (!state.enabled) return;
    state.enabled = false;
    styleRenderToken++;
    document.removeEventListener("dragstart", onDragStart, true);
    document.removeEventListener("drag", onDrag, true);
    document.removeEventListener("dragover", onDragOver, true);
    document.removeEventListener("dragend", onDragEnd, true);
    document.removeEventListener("drop", onDragEnd, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    styleEl.remove();
    clearDragGhost();
    clearKeyOverlay();
  }

  function syncOverlayState() {
    const shouldEnable = state.showCursorWhenIdle || state.recordingActive;
    if (shouldEnable) {
      enableOverlay();
    } else {
      disableOverlay();
    }
  }

  async function loadSettings() {
    try {
      const data = await chrome.storage.local.get([
        "showCursorWhenIdle",
        "cursorSize",
      ]);
      if (typeof data.showCursorWhenIdle === "boolean") {
        state.showCursorWhenIdle = data.showCursorWhenIdle;
      }
      state.cursorSize = clampCursorSize(data.cursorSize);
      syncOverlayState();
      if (state.enabled) installNativeCursorCSS();
    } catch (error) {
      console.error("[tab-recorder] failed to load settings:", error);
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    let changed = false;
    let sizeChanged = false;

    if (changes.showCursorWhenIdle) {
      const next = changes.showCursorWhenIdle.newValue;
      if (typeof next === "boolean" && next !== state.showCursorWhenIdle) {
        state.showCursorWhenIdle = next;
        changed = true;
      }
    }

    if (changes.cursorSize) {
      const nextSize = clampCursorSize(changes.cursorSize.newValue);
      if (nextSize !== state.cursorSize) {
        state.cursorSize = nextSize;
        changed = true;
        sizeChanged = true;
      }
    }

    if (!changed) return;
    syncOverlayState();
    if (sizeChanged && state.enabled) {
      installNativeCursorCSS();
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "TAB_RECORDER_SET_RECORDING_CURSOR") {
      state.recordingActive = Boolean(message.active);
      syncOverlayState();
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  async function syncInitialRecordingStateFromBackground() {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "TAB_RECORDER_GET_RECORDING_CURSOR_STATE",
      });
      if (response?.ok) {
        state.recordingActive = Boolean(response.active);
        syncOverlayState();
      }
    } catch (error) {
      console.debug("[tab-recorder] recording state request failed:", error);
    }
  }

  loadSettings();
  syncInitialRecordingStateFromBackground();

  window.__tabRecorderRemoveCursorOverlay = function removeOverlay() {
    disableOverlay();

    delete window.__tabRecorderRemoveCursorOverlay;
    window.__tabRecorderCursorOverlayInstalled = false;
  };
})();
