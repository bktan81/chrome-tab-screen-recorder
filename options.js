const DEFAULT_SETTINGS = {
  showCursorWhenIdle: false,
  cursorSize: 64,
};

function clampCursorSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.cursorSize;
  return Math.min(128, Math.max(16, Math.round(n)));
}

async function loadSettings() {
  const stored = await chrome.storage.local.get([
    "showCursorWhenIdle",
    "cursorSize",
  ]);

  return {
    showCursorWhenIdle:
      typeof stored.showCursorWhenIdle === "boolean"
        ? stored.showCursorWhenIdle
        : DEFAULT_SETTINGS.showCursorWhenIdle,
    cursorSize: clampCursorSize(stored.cursorSize),
  };
}

async function saveSettings(partial) {
  await chrome.storage.local.set(partial);
}

function renderSizeLabel(value) {
  const label = document.getElementById("cursorSizeValue");
  label.textContent = `${value} px`;
}

async function init() {
  const showIdleCursorEl = document.getElementById("showIdleCursor");
  const cursorSizeEl = document.getElementById("cursorSize");

  const settings = await loadSettings();

  showIdleCursorEl.checked = settings.showCursorWhenIdle;
  cursorSizeEl.value = String(settings.cursorSize);
  renderSizeLabel(settings.cursorSize);

  showIdleCursorEl.addEventListener("change", async () => {
    await saveSettings({ showCursorWhenIdle: showIdleCursorEl.checked });
  });

  cursorSizeEl.addEventListener("input", async () => {
    const size = clampCursorSize(cursorSizeEl.value);
    cursorSizeEl.value = String(size);
    renderSizeLabel(size);
    await saveSettings({ cursorSize: size });
  });
}

init().catch((error) => {
  console.error("Failed to initialize options:", error);
});
