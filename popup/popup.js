const messageEl = document.getElementById("message");
const recordStatusEl = document.getElementById("record-status");
const recordCounterEl = document.getElementById("record-counter");
const btnRecordVisible = document.getElementById("btn-record-visible");
const btnRecordStop = document.getElementById("btn-record-stop");
const chkLightweight = document.getElementById("chk-lightweight");
const inputFps = document.getElementById("input-fps");
const inputDiffThreshold = document.getElementById("input-diff-threshold");
const selectSize = document.getElementById("select-size");
const selectFormat = document.getElementById("select-format");
const chkHideCursor = document.getElementById("chk-hide-cursor");

// fps入力欄は数値のみ・1〜60に丸める(録画開始時にも念のため同じ丸めをかける)。
function clampFps(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return 30;
  return Math.min(60, Math.max(1, n));
}
inputFps.addEventListener("input", () => {
  inputFps.value = inputFps.value.replace(/[^0-9]/g, "");
});
inputFps.addEventListener("change", () => {
  inputFps.value = String(clampFps(inputFps.value));
});

// 差分しきい値入力欄も同様に数値のみ・0〜255に丸める。
function clampDiffThreshold(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return 24;
  return Math.min(255, Math.max(0, n));
}
inputDiffThreshold.addEventListener("input", () => {
  inputDiffThreshold.value = inputDiffThreshold.value.replace(/[^0-9]/g, "");
});
inputDiffThreshold.addEventListener("change", () => {
  inputDiffThreshold.value = String(clampDiffThreshold(inputDiffThreshold.value));
});

// fps・差分しきい値・サイズ・形式・カーソルの扱いは「最後に録画開始した時の値」を chrome.storage.local に
// 保存し、次回 popup を開いたときのデフォルト値として復元する(content-script.js と
// 同じロジック。共有モジュール化はせずそれぞれのファイルに持たせている)。
const GIF_SETTINGS_STORAGE_KEY = "gifSettings";

async function loadSavedGifSettings() {
  try {
    const stored = await chrome.storage.local.get(GIF_SETTINGS_STORAGE_KEY);
    const saved = stored?.[GIF_SETTINGS_STORAGE_KEY] ?? {};
    return {
      fps: clampFps(saved.fps),
      diffThreshold: clampDiffThreshold(saved.diffThreshold),
      size: ["large", "medium", "small"].includes(saved.size) ? saved.size : "large",
      format: saved.format === "mp4" ? "mp4" : "gif",
      hideCursor: saved.hideCursor === true,
    };
  } catch (err) {
    console.error("failed to load saved GIF settings", err);
    return { fps: 30, diffThreshold: 24, size: "large", format: "gif", hideCursor: false };
  }
}

function saveGifSettings(settings) {
  chrome.storage.local.set({ [GIF_SETTINGS_STORAGE_KEY]: settings }).catch((err) => {
    console.error("failed to save GIF settings", err);
  });
}

function showMessage(text) {
  messageEl.textContent = text;
}

async function send(type, extra = {}) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...extra });
    if (response && response.ok === false) {
      showMessage(`エラー: ${response.error}`);
    }
    return response;
  } catch (err) {
    showMessage(`エラー: ${err.message}`);
  }
}

// 矩形選択・要素選択は「範囲を選ぶ」だけをここで開始する。選んだ範囲に対して
// 画像保存/録画するかどうかは、ページ側に表示されるツールバーで選ぶ
// (選択操作のためこのpopup自体は閉じる必要がある)。
document.getElementById("btn-rect").addEventListener("click", async () => {
  await send("START_RECT_SELECT");
  window.close();
});

document.getElementById("btn-element").addEventListener("click", async () => {
  await send("START_ELEMENT_SELECT");
  window.close();
});

document.getElementById("btn-visible").addEventListener("click", async () => {
  await send("CAPTURE_VISIBLE_PAGE");
  window.close();
});

document.getElementById("btn-fullpage").addEventListener("click", async () => {
  await send("START_FULLPAGE_CAPTURE");
  window.close();
});

document.getElementById("btn-video-frame").addEventListener("click", async () => {
  await send("CAPTURE_VIDEO_FRAME");
  window.close();
});

// 「nフレーム / x秒」を常に表示する(録画していない間も 0フレーム / 0.0秒 を
// 表示し続ける)。録画開始/終了のたびに表示の有無が切り替わって表示領域が
// 広がったり狭まったりするのを避けるため。実際のフレーム数・経過時間は
// offscreen document(録画の実体を持つ)が真実の情報源なので、録画中は
// GET_RECORDING_STATE を定期的にポーリングして表示を更新する。
function formatCounter(state) {
  const seconds = (state?.elapsedMs ?? 0) / 1000;
  return `${state?.frameCount ?? 0}フレーム / ${seconds.toFixed(1)}秒`;
}

let pollTimer = null;
let recordingActive = false;

// 録画の設定は開始時に確定させ、録画終了までは変更させない。
// 軽量化と差分しきい値は GIF 専用なので、mp4 のときも無効にする。
function syncSettingControls() {
  const isMp4 = selectFormat.value === "mp4";
  selectFormat.disabled = recordingActive;
  inputFps.disabled = recordingActive;
  selectSize.disabled = recordingActive;
  chkHideCursor.disabled = recordingActive;
  chkLightweight.disabled = recordingActive || isMp4;
  inputDiffThreshold.disabled = recordingActive || isMp4;
}
selectFormat.addEventListener("change", syncSettingControls);

function renderRecordingState(state) {
  const isRecording = !!state?.isRecording;
  btnRecordVisible.disabled = isRecording;
  btnRecordStop.disabled = !isRecording;
  recordingActive = isRecording;
  syncSettingControls();
  recordStatusEl.textContent = isRecording ? "録画中...(停止すると保存されます)" : "";
  recordCounterEl.textContent = formatCounter(state);

  if (isRecording) {
    if (!pollTimer) {
      pollTimer = setInterval(async () => {
        renderRecordingState(await send("GET_RECORDING_STATE"));
      }, 500);
    }
  } else if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

btnRecordVisible.addEventListener("click", async () => {
  btnRecordVisible.disabled = true;
  const gifSettings = {
    fps: clampFps(inputFps.value),
    diffThreshold: clampDiffThreshold(inputDiffThreshold.value),
    size: selectSize.value,
    format: selectFormat.value,
    hideCursor: chkHideCursor.checked,
  };
  saveGifSettings(gifSettings);
  const response = await send("START_RECORDING_VISIBLE", {
    lightweight: chkLightweight.checked,
    ...gifSettings,
  });
  if (response?.recordingState) renderRecordingState(response.recordingState);
});

btnRecordStop.addEventListener("click", async () => {
  btnRecordStop.disabled = true;
  const response = await send("STOP_RECORDING");
  if (response?.recordingState) renderRecordingState(response.recordingState);
  window.close();
});

// キーボードショートカットの割り当てはChrome標準の画面(chrome://extensions/shortcuts)
// に任せる方針のため、独自の設定UIは作らずそこへのショートカットだけ用意する。
document.getElementById("btn-shortcuts").addEventListener("click", () => {
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
  window.close();
});

(async () => {
  const [state, savedSettings] = await Promise.all([
    send("GET_RECORDING_STATE"),
    loadSavedGifSettings(),
  ]);
  inputFps.value = String(savedSettings.fps);
  inputDiffThreshold.value = String(savedSettings.diffThreshold);
  selectSize.value = savedSettings.size;
  selectFormat.value = savedSettings.format;
  chkHideCursor.checked = savedSettings.hideCursor;
  renderRecordingState(state);
})();

// 設定画面(imgur の Client ID など)。manifest の options_ui。
document.getElementById("btn-options").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});
