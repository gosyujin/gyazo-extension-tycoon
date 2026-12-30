// Background service worker: 各コンテキスト(popup / content script / offscreen)からの
// メッセージを中継し、拡張API(tabs.captureVisibleTab / scripting / tabCapture / offscreen)を
// 一元的に呼び出すオーケストレーター。
// - Blob/canvas/ダウンロード処理は行わない(offscreen document の責務)。
// - DOM操作(オーバーレイ・スクロール)は行わない(content script の責務)。
//
// 注意: このファイル(サービスワーカー)は MV3 の仕様上、アイドル状態が続くと
// 破棄され、次のイベントで再起動される。トップレベルの `let` 変数は再起動で
// リセットされるため、「録画中かどうか」のような状態はここでは保持せず、
// 常に offscreen document (再起動されない) 側の実態を問い合わせて判定する。

const OFFSCREEN_URL = "offscreen/offscreen.html";
const LOG_PREFIX = "[service-worker]";

function log(...args) {
  console.log(LOG_PREFIX, ...args);
}

function notify(message, { isError = false } = {}) {
  chrome.notifications
    .create({
      type: "basic",
      // 相対パスはこのファイルのある background/ を基準に解決されて見つからず、通知自体が出なくなる。
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: isError ? "Gyazo Extension Tycoon - エラー" : "Gyazo Extension Tycoon",
      message,
    })
    .catch((err) => console.error(LOG_PREFIX, "notification failed", message, err));
}

// popup を閉じている間(矩形/要素選択からの録画開始など)も録画中であることが
// わかるよう、ツールバーアイコンにバッジを出す。
function setRecordingBadge(isRecording) {
  chrome.action.setBadgeBackgroundColor({ color: "#eb5757" });
  chrome.action.setBadgeText({ text: isRecording ? "REC" : "" });
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// ファイル名に使うサイト識別子。ドメイン名の "." を "_" に置換する
// (example.com → example_com、先頭の www. は落とす)。ファイル名に使えない文字は
// "_" に潰し、URLが取れない/http(s)以外のページは scheme 名(file など)か "unknown" にする。
function siteSlug(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return u.protocol.replace(":", "") || "unknown";
    }
    const host = u.host.replace(/^www\./, "");
    return host.replace(/[^A-Za-z0-9-]/g, "_") || "unknown";
  } catch {
    return "unknown";
  }
}

function timestampedFilename(ext, url) {
  const d = new Date();
  const ts =
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `GyazoExtensionTycoon/${siteSlug(url)}-${ts}.${ext}`;
}

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
    });
    return existing.length > 0;
  }
  // getContexts はやや新しい API なので、無い場合は hasDocument にフォールバックする。
  return chrome.offscreen.hasDocument();
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  log("creating offscreen document");
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA", "BLOBS", "CLIPBOARD"],
    justification:
      "タブ録画(MediaStream)、キャプチャ画像のトリミング/結合、GIF/mp4エンコード、ファイルダウンロード、imgur の URL のクリップボードへのコピーのため",
  });
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (!tab) throw new Error("アクティブなタブが見つかりません");
  return tab;
}

// chrome.tabs.captureVisibleTab には呼び出しレート制限があり(実質2回/秒程度)、
// それを超えると失敗して undefined が返る(例外にはならない)。フルページ撮影のように
// 連続で呼ぶ場合に備え、直近の呼び出しから最低間隔をあけるようにする。
const MIN_CAPTURE_INTERVAL_MS = 550;
let lastCaptureAt = 0;

async function captureActiveTabPng(windowId) {
  const wait = MIN_CAPTURE_INTERVAL_MS - (Date.now() - lastCaptureAt);
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastCaptureAt = Date.now();
  // captureVisibleTab はそのタブの実ピクセル解像度(devicePixelRatio込み)で
  // PNG の data URL を返す。
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  if (!dataUrl) {
    throw new Error(
      "captureVisibleTab が失敗しました(呼び出しレート制限の可能性があります)"
    );
  }
  return dataUrl;
}

// ダウンロード開始時にChromeが出す「ダウンロードバブル/シェルフ」は、キーボードフォーカスを
// 奪うため、ショートカットでの連続撮影が止まってしまう。そこで、拡張機能自身が起こした
// ダウンロードの間だけ chrome.downloads.setUiOptions で標準のダウンロードUIを隠す
// ("downloads.ui" 権限が必要)。ユーザー自身の他のダウンロードまで隠しっぱなしに
// ならないよう、完了(または失敗/タイムアウト)したら必ず戻す。
const DOWNLOAD_UI_RESTORE_TIMEOUT_MS = 15000;
let downloadUiSuppressCount = 0;

async function setDownloadUiEnabled(enabled) {
  if (!chrome.downloads.setUiOptions) return;
  try {
    await chrome.downloads.setUiOptions({ enabled });
  } catch (err) {
    console.warn(LOG_PREFIX, "setUiOptions failed", err);
  }
}

async function suppressDownloadUi() {
  downloadUiSuppressCount++;
  if (downloadUiSuppressCount === 1) await setDownloadUiEnabled(false);
}

async function restoreDownloadUi() {
  downloadUiSuppressCount = Math.max(0, downloadUiSuppressCount - 1);
  if (downloadUiSuppressCount === 0) await setDownloadUiEnabled(true);
}

// サービスワーカーがダウンロード中に破棄されると「隠したまま」になりうるため、
// 起動のたびに必ず有効に戻しておく(隠すのはこの拡張機能だけなので安全)。
setDownloadUiEnabled(true);

// ダウンロードの終了(完了/失敗/タイムアウト)を待つ。戻り値は
// { ok: boolean, error?: string, filename?: string }(filename は実際に保存されたフルパス)。
// onChanged の登録前に終わっていた場合に備え、登録直後に一度 search で現状も確認する。
function waitForDownloadEnd(downloadId) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      resolve(result);
    };
    const inspect = async (fallback) => {
      try {
        const [item] = await chrome.downloads.search({ id: downloadId });
        if (item?.state === "complete") return finish({ ok: true, filename: item.filename });
        if (item?.state === "interrupted") {
          return finish({ ok: false, error: item.error || "UNKNOWN", filename: item.filename });
        }
      } catch (err) {
        console.warn(LOG_PREFIX, "downloads.search failed", err);
      }
      if (fallback) finish(fallback);
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      const state = delta.state && delta.state.current;
      if (state === "complete" || state === "interrupted") inspect();
    };
    const timer = setTimeout(
      () => inspect({ ok: false, error: "時間内に完了しませんでした" }),
      DOWNLOAD_UI_RESTORE_TIMEOUT_MS
    );
    chrome.downloads.onChanged.addListener(onChanged);
    inspect();
  });
}

// ダウンロードを開始する。finished はダウンロード終了時に解決される Promise
// (呼び出し元をブロックしないよう、await せず必要なら then で受ける)。
async function startDownload(url, filename) {
  log("downloading", filename);
  await suppressDownloadUi();
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({ url, filename, saveAs: false });
  } catch (err) {
    await restoreDownloadUi();
    throw err;
  }
  log("download started", filename, "downloadId=", downloadId);
  const finished = waitForDownloadEnd(downloadId).then(async (end) => {
    await restoreDownloadUi();
    log("download ended", downloadId, end);
    return end;
  });
  return { downloadId, finished };
}

// --- ダウンロード結果のトースト表示 ---
// 撮影・保存が終わったら、操作中のページの右上などに目立たないトーストを出して
// 「フォルダを表示」「画像をコピー」を選べるようにする(content script 側の
// showToast 参照)。トーストを出せないページ(chrome:// など)では通知にフォールバックする。

// すでに content script がいるタブにはそのままメッセージを送る。再注入すると
// content script の二重注入ガードが選択状態を解除してしまうため、受信側がいない
// (=メッセージが失敗した)ときだけ注入する。
async function sendToContentScript(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/content-script.js"],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

// payload: { ok, title, detail?, downloadId?, image? }。tabId が無い/トーストを出せない
// ときは通知にフォールバックする。
async function reportToast(tabId, payload) {
  let shown = false;
  if (tabId != null) {
    try {
      const res = await sendToContentScript(tabId, { type: "SHOW_TOAST", ...payload });
      shown = !!res?.ok;
    } catch (err) {
      log("toast failed, falling back to notification", err?.message || err);
    }
  }
  if (!shown) {
    const text = payload.detail ? `${payload.title}(${payload.detail})` : payload.title;
    notify(text, { isError: !payload.ok });
  }
}

function reportFailure(tabId, error) {
  return reportToast(tabId, { ok: false, title: "保存に失敗しました", detail: String(error) });
}

function basename(path) {
  return String(path ?? "").split(/[\\/]/).pop();
}

// ダウンロードを開始し、終了したらトーストで成功/失敗を知らせる。
// label: 保存したものの名前(フォールバック通知の文言用)。
// image: 「画像をコピー」の元画像({ dataUrl } か { blobUrl })。GIF など非対応のときは省略。
// uploadable: false にすると「imgur にアップ」を出さない(mp4)。
// extra: トーストの補足(フレーム数など)。
async function saveFile(url, filename, { tabId, label, image, extra, uploadable = true } = {}) {
  const { downloadId, finished } = await startDownload(url, filename);
  finished
    .then(async (end) => {
      if (end.ok) {
        const name = basename(end.filename) || basename(filename);
        return reportToast(tabId, {
          ok: true,
          title: "ダウンロードしました",
          detail: extra ? `${name} ${extra}` : name,
          downloadId,
          image,
          // 「imgur にアップ」の元データ。保存したファイルそのもの(GIF も含む)。
          // image と同じ data URL なら二重に送らない(content script 側で image を使う)。
          upload: !uploadable || image?.dataUrl === url ? null : url.startsWith("data:") ? { dataUrl: url } : { blobUrl: url },
          thumbnail: await makeThumbnailOrNull(url),
          label,
        });
      }
      return reportToast(tabId, {
        ok: false,
        title: "ダウンロードに失敗しました",
        detail: end.error,
      });
    })
    .catch((err) => console.error(LOG_PREFIX, "failed to report download result", err));
  return downloadId;
}

// トーストの「画像をコピー」用。content script からは offscreen が作った Blob URL を
// 直接読めないので、ここで取得して base64 の data URL にして返す。
function bytesToBase64(bytes) {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function isOwnBlobUrl(url) {
  return typeof url === "string" && url.startsWith(`blob:chrome-extension://${chrome.runtime.id}/`);
}

async function fetchImageAsDataUrl(url) {
  if (!isOwnBlobUrl(url)) {
    throw new Error("不正な画像URLです");
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`画像の取得に失敗しました(${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return `data:image/png;base64,${bytesToBase64(bytes)}`;
}

// 保存完了トーストに出すサムネイル(小さい JPEG の data URL)。Canvas が要るので offscreen に作らせる。
// サムネイルが作れなくてもトースト自体は出したいので、失敗は null にしてログだけ残す。
async function makeThumbnailOrNull(url) {
  try {
    const res = await sendToOffscreen({ type: "MAKE_THUMBNAIL", url });
    if (res?.ok) return res.dataUrl;
    log("thumbnail failed", res?.error);
  } catch (err) {
    log("thumbnail failed", err?.message || err);
  }
  return null;
}

// --- imgur アップロード ---
// 保存完了トーストの「imgur にアップ」から呼ばれる。Client ID は設定画面(options/)で
// chrome.storage.local に保存したもの。匿名アップロード(Authorization: Client-ID)なので、
// 後から消せるよう deletehash を履歴として保存しておく(設定画面から削除できる)。
const IMGUR_CLIENT_ID_KEY = "imgurClientId";
const IMGUR_HISTORY_KEY = "imgurHistory";
const IMGUR_HISTORY_MAX = 50;
const IMGUR_API = "https://api.imgur.com/3";

async function getImgurClientId() {
  const { [IMGUR_CLIENT_ID_KEY]: id } = await chrome.storage.local.get(IMGUR_CLIENT_ID_KEY);
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

// imgur のエラーレスポンスは { data: { error: "..." | { message } }, status } の形。
async function imgurErrorMessage(res) {
  let msg = `HTTP ${res.status}`;
  try {
    const body = await res.json();
    const e = body?.data?.error;
    const text = typeof e === "string" ? e : e?.message;
    if (text) msg += `: ${text}`;
  } catch {
    // JSON でない(レート制限時の HTML など)ときはステータスだけ
  }
  if (res.status === 403) msg += "(Client ID が正しいか確認してください)";
  if (res.status === 429) msg += "(アップロード回数の上限に達しました。しばらく待ってください)";
  return msg;
}

// source: { blobUrl } (offscreen が作ったもの) か { dataUrl } (data:image/...)
async function uploadToImgur(source) {
  const clientId = await getImgurClientId();
  if (!clientId) {
    chrome.runtime.openOptionsPage();
    return { ok: false, needsSetup: true, error: "設定画面で imgur の Client ID を設定してください" };
  }

  const url = source?.blobUrl ?? source?.dataUrl;
  const valid = isOwnBlobUrl(url) || (typeof url === "string" && url.startsWith("data:image/"));
  if (!valid) throw new Error("不正な画像URLです");
  const fileRes = await fetch(url);
  if (!fileRes.ok) throw new Error(`画像の取得に失敗しました(${fileRes.status})。時間が経って破棄された可能性があります`);
  const blob = await fileRes.blob();

  const form = new FormData();
  form.append("image", blob, blob.type === "image/gif" ? "capture.gif" : "capture.png");
  form.append("type", "file");
  log("uploading to imgur", `${blob.size} bytes`, blob.type);
  const res = await fetch(`${IMGUR_API}/image`, {
    method: "POST",
    headers: { Authorization: `Client-ID ${clientId}` },
    body: form,
  });
  if (!res.ok) throw new Error(`imgur へのアップロードに失敗しました(${await imgurErrorMessage(res)})`);
  const body = await res.json();
  const data = body?.data;
  if (!body?.success || !data?.link) throw new Error("imgur の応答にURLがありません");
  log("uploaded to imgur", data.link);

  const { [IMGUR_HISTORY_KEY]: history = [] } = await chrome.storage.local.get(IMGUR_HISTORY_KEY);
  history.unshift({ id: data.id, link: data.link, deletehash: data.deletehash, uploadedAt: Date.now() });
  await chrome.storage.local.set({ [IMGUR_HISTORY_KEY]: history.slice(0, IMGUR_HISTORY_MAX) });
  return { ok: true, link: data.link };
}

// アップロード結果に合わせてクリップボードを書き換える。成功なら URL、失敗なら空にする
// (古い URL や画像を「アップロードできた」と思って貼ってしまう誤爆を防ぐため)。
// URL のコピーに失敗したときも空にする。結果はトーストに出す: "copied" / "cleared" / "failed"
// (failed = 空にすることすらできず、クリップボードには前の内容が残っている)。
async function writeClipboardText(text) {
  try {
    const res = await sendToOffscreen({ type: "WRITE_CLIPBOARD_TEXT", text });
    if (res?.ok) return true;
    console.error(LOG_PREFIX, "clipboard write failed", res?.error);
  } catch (err) {
    console.error(LOG_PREFIX, "clipboard write failed", err);
  }
  return false;
}

async function updateClipboardAfterUpload(link) {
  if (link && (await writeClipboardText(link))) return "copied";
  return (await writeClipboardText("")) ? "cleared" : "failed";
}

async function deleteFromImgur(deletehash) {
  if (typeof deletehash !== "string" || !deletehash) throw new Error("deletehash がありません");
  const clientId = await getImgurClientId();
  if (!clientId) throw new Error("imgur の Client ID が設定されていません");
  const res = await fetch(`${IMGUR_API}/image/${encodeURIComponent(deletehash)}`, {
    method: "DELETE",
    headers: { Authorization: `Client-ID ${clientId}` },
  });
  // すでに消えている(404)なら履歴から消すだけでよい
  if (!res.ok && res.status !== 404) throw new Error(await imgurErrorMessage(res));
  const { [IMGUR_HISTORY_KEY]: history = [] } = await chrome.storage.local.get(IMGUR_HISTORY_KEY);
  await chrome.storage.local.set({
    [IMGUR_HISTORY_KEY]: history.filter((item) => item.deletehash !== deletehash),
  });
  return { ok: true };
}

// 撮影のたびに残っているトーストが画像に写り込まないよう、撮影前に消してもらう。
// content script がいないタブでは何もしない。
async function dismissToastBeforeCapture(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PREPARE_CAPTURE" });
  } catch {
    // content script 未注入(トーストも無い)なら問題なし
  }
}

async function injectContentScript(tab, { withOverlayCss = false } = {}) {
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["content/content-script.js"],
  });
  if (withOverlayCss) {
    await chrome.scripting.insertCSS({
      target: { tabId: tab.id },
      files: ["content/overlay.css"],
    });
  }
}

// 以下は popup のボタンクリックと chrome.commands のキーボードショートカットの
// どちらからも同じ動作になるよう、実際の処理をここに共通化しておく
// ([popup/popup.js]・chrome.commands.onCommand の両方から呼ばれる)。

async function captureVisiblePage() {
  const tab = await getActiveTab();
  await dismissToastBeforeCapture(tab.id);
  const dataUrl = await captureActiveTabPng(tab.windowId);
  await saveFile(dataUrl, timestampedFilename("png", tab.url), {
    tabId: tab.id,
    label: "表示中のページ",
    image: { dataUrl },
  });
}

async function startRectSelectOnActiveTab() {
  const tab = await getActiveTab();
  await injectContentScript(tab, { withOverlayCss: true });
  await chrome.tabs.sendMessage(tab.id, { type: "START_RECT_SELECT" });
}

async function startElementSelectOnActiveTab() {
  const tab = await getActiveTab();
  await injectContentScript(tab, { withOverlayCss: true });
  await chrome.tabs.sendMessage(tab.id, { type: "START_ELEMENT_SELECT" });
}

async function startFullpageCaptureOnActiveTab() {
  const tab = await getActiveTab();
  await injectContentScript(tab);
  await chrome.tabs.sendMessage(tab.id, { type: "START_FULLPAGE_CAPTURE" });
}

// 動画フレームの撮影自体(canvasへのdrawImage・PNG化)は content script 側で行う
// (video要素の実ピクセルを直接扱えるDOM操作のため、offscreen document 経由の
// スクリーン撮影は不要)。ここでは content script を注入してメッセージを送り、
// 返ってきた data URL をそのままダウンロードするだけ。
async function captureVideoFrameOnActiveTab() {
  const tab = await getActiveTab();
  await injectContentScript(tab);
  const result = await chrome.tabs.sendMessage(tab.id, { type: "CAPTURE_VIDEO_FRAME" });
  if (result?.ok && result.dataUrl) {
    await saveFile(result.dataUrl, timestampedFilename("png", tab.url), {
      tabId: tab.id,
      label: "動画フレーム",
      image: { dataUrl: result.dataUrl },
    });
  } else {
    await reportFailure(tab.id, `動画フレーム: ${result?.error ?? "不明なエラー"}`);
  }
  return result;
}

// --- 録画中だけマウスカーソルを隠す ---
// tabCapture の映像には Chrome がカーソルを合成し、これを切る API は無い(getDisplayMedia の
// cursor 制約も Chrome は未対応)。合成されるのは「その時点のカーソル画像」なので、ページ側で
// cursor: none にしておけば映像にも入らない。
// - origin: "USER" の !important は、ページ側の !important より優先される。
// - html の属性をスイッチにしているのは、ページを離れるときにページ側だけで解除できるように
//   するため。CSS を差し込んだだけだと、録画中に別のページへ移って停止した後「戻る」で
//   復元された(bfcache)ページに、カーソルが消えた状態が残る。
// - 対象の絞り込みは子孫セレクタではなくスタイルクエリで行う(ページの Shadow DOM の中にも
//   効かせるため)。拡張機能自身の UI(ツールバー等)は 0 に戻し、停止ボタンを押せるようにする。
// - 選択範囲だけの録画では、範囲の外では隠さない(録画に入らないうえ、押したいリンクを探せなく
//   なるため)。ポインタが範囲に入っている間だけ属性を付ける。
const HIDE_CURSOR_ATTR = "data-gyazo-ext-tycoon-hide-cursor";
const EXT_UI = '[class*="gyazo-ext-tycoon"]';
const HIDE_CURSOR_CSS = `
  :root[${HIDE_CURSOR_ATTR}] { --gyazo-ext-tycoon-hide-cursor: 1; cursor: none !important; }
  :root[${HIDE_CURSOR_ATTR}] ${EXT_UI} { --gyazo-ext-tycoon-hide-cursor: 0; cursor: default; }
  @container style(--gyazo-ext-tycoon-hide-cursor: 1) {
    :not(${EXT_UI}), :not(${EXT_UI})::before, :not(${EXT_UI})::after { cursor: none !important; }
  }
`;

// 別サイトの iframe には差し込めない(権限が無いフレームは無視される)ため、その上では隠れない。
function hideCursorCssInjection(tabId) {
  return { target: { tabId, allFrames: true }, css: HIDE_CURSOR_CSS, origin: "USER" };
}

// ページの全フレームに注入して実行する(この関数の外の変数は使えない)。
// rect: 録画する範囲(タブ全体のビューポート基準、CSS px)。null ならページ全体で隠す。
function startCursorHidingInPage(attr, rect) {
  // カーソル画像はポインタの位置からはみ出して描かれるので、範囲より少し外側から隠す。
  const MARGIN = 24;
  // 隠す指定が画面に反映されるまで1〜2コマ遅れるので、動いている先を見越して早めに隠す。
  const LOOKAHEAD_MOVES = 2;
  const MOVE_GAP_MS = 100; // これ以上空いた移動は続きとみなさない(見越しの計算に使わない)

  window.__gyazoExtTycoonStopCursorHiding?.();
  const root = document.documentElement;
  let last = null;

  // このフレームの左上の、タブ全体のビューポートでの位置。別サイトのフレームの中なら null。
  function frameOffset() {
    let x = 0;
    let y = 0;
    for (let w = window; w !== window.top; w = w.parent) {
      const frame = w.frameElement;
      if (!frame) return null;
      const r = frame.getBoundingClientRect();
      x += r.left + frame.clientLeft;
      y += r.top + frame.clientTop;
    }
    return { x, y };
  }

  function isNearRect(x, y) {
    return (
      x >= rect.left - MARGIN &&
      x <= rect.left + rect.width + MARGIN &&
      y >= rect.top - MARGIN &&
      y <= rect.top + rect.height + MARGIN
    );
  }

  function onPointerMove(e) {
    const offset = frameOffset();
    if (!offset) return;
    const x = e.clientX + offset.x;
    const y = e.clientY + offset.y;
    const continued = last && e.timeStamp - last.time < MOVE_GAP_MS;
    const dx = continued ? x - last.x : 0;
    const dy = continued ? y - last.y : 0;
    last = { x, y, time: e.timeStamp };
    let hidden = false;
    for (let i = 0; i <= LOOKAHEAD_MOVES; i++) hidden ||= isNearRect(x + dx * i, y + dy * i);
    root.toggleAttribute(attr, hidden);
  }

  function stop() {
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pagehide", stop);
    root.removeAttribute(attr);
    delete window.__gyazoExtTycoonStopCursorHiding;
  }
  window.__gyazoExtTycoonStopCursorHiding = stop;
  window.addEventListener("pagehide", stop);
  if (rect) window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  else root.setAttribute(attr, "");

  // CSS を差し込んだ直後に録画を始めると、動きの無いページでは最初の1コマが届かず、画面が
  // 描き直されるまで録画が始まらない(README 2026-12-30)。描画が落ち着くまで待ってから戻る。
  // 描画が止まっているタブでは requestAnimationFrame が呼ばれないので、時間でも打ち切る。
  if (window !== window.top) return;
  return new Promise((resolve) => {
    setTimeout(resolve, 200);
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
}

async function hideCursor(tabId, rect) {
  // 途中で失敗しても restoreCursor() で戻せるよう、先に対象のタブを覚えておく
  // (停止までにサービスワーカーが再起動されうるので chrome.storage.session に持つ)。
  await chrome.storage.session.set({ cursorHiddenTabId: tabId });
  await chrome.scripting.insertCSS(hideCursorCssInjection(tabId));
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    args: [HIDE_CURSOR_ATTR, rect ?? null],
    func: startCursorHidingInPage,
  });
}

// 隠していなければ何もしない。録画が終わるすべての経路(停止・自動停止・開始失敗)で呼ぶ。
async function restoreCursor() {
  const { cursorHiddenTabId: tabId } = await chrome.storage.session.get("cursorHiddenTabId");
  if (typeof tabId !== "number") return;
  await chrome.storage.session.remove("cursorHiddenTabId");
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => window.__gyazoExtTycoonStopCursorHiding?.(),
    });
    await chrome.scripting.removeCSS(hideCursorCssInjection(tabId));
  } catch (err) {
    // タブが閉じられた / 別サイトへ移動した場合。元のページは pagehide で解除済みなので問題ない。
    log("restoreCursor skipped", err?.message || err);
  }
}

// start(録画開始処理。{ ok } を返す)の前にカーソルを隠し、開始できなければ元に戻す。
// rect は選択範囲の録画のときだけ渡す(hideCursor 参照)。
async function startWithCursorOption(tabId, { hide, rect }, start) {
  // 録画中にもう一度開始しようとした場合(開始は失敗する)に、進行中の録画の状態を変えない。
  if (!hide || (await queryRecordingState()).isRecording) return start();
  try {
    await hideCursor(tabId, rect);
  } catch (err) {
    // 録画自体はできるので続けるが、カーソルが写ることは知らせる。
    console.error(LOG_PREFIX, "hideCursor failed", err);
    await restoreCursor();
    notify(`このページではカーソルを隠せないため、録画にカーソルが写ります: ${err?.message || err}`, {
      isError: true,
    });
  }
  let result;
  try {
    result = await start();
    return result;
  } finally {
    if (!result?.ok) await restoreCursor();
  }
}

async function startRecordingVisiblePage({ lightweight, fps, diffThreshold, size, format, hideCursor } = {}) {
  const tab = await getActiveTab();
  const result = await startWithCursorOption(tab.id, { hide: hideCursor }, async () => {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    log("got tabCapture streamId, starting offscreen recording (visible page)");
    return sendToOffscreen({ type: "START_RECORDING", streamId, lightweight, fps, diffThreshold, size, format });
  });
  if (result?.ok) {
    await rememberRecordingUrl(tab.url);
    setRecordingBadge(true);
  } else {
    notify(`録画の開始に失敗しました: ${result?.error ?? "不明なエラー"}`, { isError: true });
  }
  return { recordingState: { isRecording: !!result?.ok, frameCount: 0, elapsedMs: 0 }, result };
}

// トーストを出す先(いま見ているタブ)。取れなければ null(通知にフォールバックする)。
async function activeTabIdOrNull() {
  try {
    return (await getActiveTab()).id;
  } catch {
    return null;
  }
}

function formatSizeMb(bytes) {
  return typeof bytes === "number" ? ` ${(bytes / (1024 * 1024)).toFixed(1)}MB` : "";
}

// 録画対象のURLは録画開始時に保存しておき、停止/自動停止時に参照する
// (停止時のアクティブタブは録画中のタブと別のことがあり、サービスワーカーの
// 変数も再起動で消えるため、chrome.storage.session に持つ)。
async function rememberRecordingUrl(url) {
  await chrome.storage.session.set({ recordingUrl: url ?? "" });
}

async function recordedUrl() {
  const { recordingUrl } = await chrome.storage.session.get("recordingUrl");
  return recordingUrl;
}

// 録画を保存する。保存形式(result.format)は offscreen が開始時の指定を覚えていて返してくる。
// filenames は停止した時刻で作っておいた形式ごとのファイル名。
async function saveRecording(result, filenames, { tabId, label, extra }) {
  const isMp4 = result.format === "mp4";
  const name = isMp4 ? "mp4" : "GIF";
  const lightenedNote = result.lightened ? " ※軽量化" : "";
  await saveFile(result.url, isMp4 ? filenames.mp4 : filenames.gif, {
    tabId,
    label: `${name}${label}`,
    // GIF(アニメーション)と mp4 はクリップボードに画像としてコピーできないので image は渡さない
    extra: `(${extra}${formatSizeMb(result.size)})${lightenedNote}`,
    // imgur へのアップロードは画像用の処理なので、mp4 では出さない
    uploadable: !isMp4,
  });
}

async function recordingFilenames() {
  const url = await recordedUrl();
  return { gif: timestampedFilename("gif", url), mp4: timestampedFilename("mp4", url) };
}

async function stopRecordingAndSave() {
  const filenames = await recordingFilenames();
  // GIF の保存処理は数秒かかることがあるので、カーソルはその完了を待たずに戻す。
  const [result] = await Promise.all([sendToOffscreen({ type: "STOP_RECORDING" }), restoreCursor()]);
  setRecordingBadge(false);
  const tabId = await activeTabIdOrNull();
  if (result?.ok && result.url) {
    await saveRecording(result, filenames, { tabId, label: "", extra: `${result.frameCount}フレーム` });
  } else {
    await reportFailure(tabId, `録画: ${result?.error ?? "不明なエラー"}`);
  }
  return { recordingState: { isRecording: false }, result };
}

// ショートカットには設定を選ぶ UI が無いので、形式とカーソルの扱いは popup / ツールバーで
// 最後に使った設定に合わせる。
async function savedRecordingOptions() {
  const { gifSettings } = await chrome.storage.local.get("gifSettings");
  return {
    format: gifSettings?.format === "mp4" ? "mp4" : "gif",
    hideCursor: gifSettings?.hideCursor === true,
  };
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  log("-> offscreen", message.type);
  const result = await chrome.runtime.sendMessage({
    target: "offscreen",
    ...message,
  });
  log("<- offscreen", message.type, result);
  return result;
}

// 録画中かどうか・フレーム数・経過時間は offscreen document に実態を聞きに行く
// (background 側では持たない)。popup/ツールバーの「nフレーム / x秒」表示はこれを
// ポーリングして更新する。
async function queryRecordingState() {
  if (!(await hasOffscreenDocument())) return { isRecording: false, frameCount: 0, elapsedMs: 0 };
  const result = await sendToOffscreen({ type: "GET_RECORDING_STATE" });
  return {
    isRecording: !!result?.isRecording,
    frameCount: result?.frameCount ?? 0,
    elapsedMs: result?.elapsedMs ?? 0,
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === "offscreen") return; // offscreen宛は無視
  log("received", message.type, "from", sender.tab ? `tab#${sender.tab.id}` : "extension page");

  (async () => {
    switch (message.type) {
      // --- popup / キーボードショートカットからの操作開始要求 ---
      case "CAPTURE_VISIBLE_PAGE": {
        await captureVisiblePage();
        sendResponse({ ok: true });
        break;
      }

      case "START_RECT_SELECT": {
        await startRectSelectOnActiveTab();
        sendResponse({ ok: true });
        break;
      }

      case "START_ELEMENT_SELECT": {
        await startElementSelectOnActiveTab();
        sendResponse({ ok: true });
        break;
      }

      case "START_FULLPAGE_CAPTURE": {
        await startFullpageCaptureOnActiveTab();
        sendResponse({ ok: true });
        break;
      }

      case "CAPTURE_VIDEO_FRAME": {
        sendResponse(await captureVideoFrameOnActiveTab());
        break;
      }

      // --- content script からの結果通知 ---
      case "CAPTURE_NOW": {
        // フルページ/要素タイル撮影のループ中、content script が1タイルぶん
        // 撮影してほしいときに呼ぶ。呼び出し元のタブを対象にする。
        // レート制限等で失敗しても例外にせず、content script 側でリトライ
        // 判断できるよう { dataUrl: null, error } を返す。
        const tab = sender.tab;
        try {
          const dataUrl = await captureActiveTabPng(tab.windowId);
          sendResponse({ dataUrl });
        } catch (err) {
          log("CAPTURE_NOW failed", err.message);
          sendResponse({ dataUrl: null, error: err.message });
        }
        break;
      }

      case "CROP_SELECTION_READY": {
        // 矩形選択 or ビューポート内に収まる要素選択: 単発キャプチャ+クロップ
        const tab = sender.tab;
        const dataUrl = await captureActiveTabPng(tab.windowId);
        const filename = timestampedFilename("png", tab.url ?? sender.url);
        const result = await sendToOffscreen({
          type: "PROCESS_CROP",
          dataUrl,
          rect: message.rect,
          dpr: message.dpr,
          filename,
          masks: message.masks,
        });
        if (result?.ok && result.url) {
          await saveFile(result.url, filename, {
            tabId: tab.id,
            label: "選択範囲",
            image: { blobUrl: result.url },
          });
        } else {
          await reportFailure(tab.id, result?.error ?? "不明なエラー");
        }
        sendResponse(result);
        break;
      }

      case "TILES_READY": {
        // フルページ or ビューポートより大きい要素選択: タイル結合
        const filename = timestampedFilename("png", sender.tab?.url ?? sender.url);
        const result = await sendToOffscreen({
          type: "PROCESS_TILES",
          tiles: message.tiles,
          region: message.region,
          dpr: message.dpr,
          filename,
          masks: message.masks,
        });
        const tabId = sender.tab?.id ?? null;
        if (result?.ok && result.url) {
          await saveFile(result.url, filename, {
            tabId,
            label: "ページ全体",
            image: { blobUrl: result.url },
          });
        } else {
          await reportFailure(tabId, result?.error ?? "不明なエラー");
        }
        sendResponse(result);
        break;
      }

      // --- トーストのボタン操作(content script から) ---
      case "SHOW_DOWNLOAD": {
        // 「フォルダを表示」: ダウンロードしたファイルをOSのファイラーで開く
        if (typeof message.downloadId === "number") chrome.downloads.show(message.downloadId);
        sendResponse({ ok: true });
        break;
      }

      case "FETCH_IMAGE_DATA_URL": {
        // 「画像をコピー」: offscreen が作った Blob URL の画像を content script に渡す
        try {
          sendResponse({ ok: true, dataUrl: await fetchImageAsDataUrl(message.url) });
        } catch (err) {
          log("FETCH_IMAGE_DATA_URL failed", err?.message || err);
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
        break;
      }

      case "UPLOAD_IMGUR": {
        // トーストの「imgur にアップ」。成功したら URL をクリップボードへ、失敗したら空にする。
        let result;
        try {
          result = await uploadToImgur(message.source);
        } catch (err) {
          console.error(LOG_PREFIX, "UPLOAD_IMGUR failed", err);
          result = { ok: false, error: String(err?.message || err) };
        }
        result.clipboard = await updateClipboardAfterUpload(result.ok ? result.link : null);
        log("clipboard after upload:", result.clipboard);
        sendResponse(result);
        break;
      }

      case "IMGUR_DELETE": {
        // 設定画面の履歴の「削除」
        try {
          sendResponse(await deleteFromImgur(message.deletehash));
        } catch (err) {
          console.error(LOG_PREFIX, "IMGUR_DELETE failed", err);
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
        break;
      }

      case "SELECTION_CANCELLED": {
        log("selection cancelled by user/content-script");
        notify(
          message.message ?? "選択がキャンセルされました(範囲が小さすぎるか Esc が押されました)"
        );
        sendResponse({ ok: true });
        break;
      }

      // --- 録画(GIF / mp4)関連 ---
      case "RECORDING_AUTO_STOPPED": {
        // offscreen 側の自動停止の通知(録画時間の上限 GIF_MAX_DURATION_MS、または mp4 のエンコード失敗)
        log("recording auto-stopped", message.result);
        setRecordingBadge(false);
        await restoreCursor();
        const tabId = await activeTabIdOrNull();
        if (message.result?.ok && message.result.url) {
          await saveRecording(message.result, await recordingFilenames(), {
            tabId,
            label: "(上限に達したため自動停止)",
            extra: "上限到達で自動停止",
          });
        } else {
          await reportFailure(tabId, `録画を自動停止しました: ${message.result?.error ?? "不明なエラー"}`);
        }
        sendResponse({ ok: true });
        break;
      }

      case "GET_RECORDING_STATE": {
        const state = await queryRecordingState();
        setRecordingBadge(state.isRecording);
        sendResponse(state);
        break;
      }

      // 表示中のページ(タブ全体)をそのまま録画開始する。
      case "START_RECORDING_VISIBLE": {
        sendResponse(
          await startRecordingVisiblePage({
            lightweight: message.lightweight,
            fps: message.fps,
            diffThreshold: message.diffThreshold,
            size: message.size,
            format: message.format,
            hideCursor: message.hideCursor,
          })
        );
        break;
      }

      // 矩形選択・要素選択(ビューポートに収まるもの)からの録画開始。
      // content script 側で選択が完了すると送られてくる。
      case "RECT_READY_FOR_RECORDING": {
        const tab = sender.tab;
        const cursorOption = { hide: message.hideCursor, rect: message.rect };
        const result = await startWithCursorOption(tab.id, cursorOption, async () => {
          const streamId = await chrome.tabCapture.getMediaStreamId({
            targetTabId: tab.id,
          });
          log("got tabCapture streamId, starting offscreen recording (rect)", message.rect);
          return sendToOffscreen({
            type: "START_RECORDING",
            streamId,
            rect: message.rect,
            viewportWidth: message.viewportWidth,
            viewportHeight: message.viewportHeight,
            dpr: message.dpr,
            lightweight: message.lightweight,
            fps: message.fps,
            diffThreshold: message.diffThreshold,
            size: message.size,
            masks: message.masks,
            format: message.format,
          });
        });
        if (result?.ok) {
          await rememberRecordingUrl(tab.url ?? sender.url);
          setRecordingBadge(true);
          notify("録画を開始しました(ページ上のツールバーまたは拡張機能アイコンから停止できます)");
        } else {
          notify(`録画の開始に失敗しました: ${result?.error ?? "不明なエラー"}`, { isError: true });
        }
        sendResponse(result);
        break;
      }

      case "STOP_RECORDING": {
        sendResponse(await stopRecordingAndSave());
        break;
      }

      default:
        log("unhandled message type", message.type);
        break;
    }
  })().catch((err) => {
    console.error(LOG_PREFIX, "error handling", message?.type, err);
    notify(`エラーが発生しました(${message?.type}): ${err?.message || err}`, {
      isError: true,
    });
    sendResponse({ ok: false, error: String(err?.message || err) });
  });

  return true; // sendResponse を非同期に呼ぶことを伝える
});

// キーボードショートカット(chrome://extensions/shortcuts でユーザーが割り当てる)。
// manifest.json の "commands" で名前だけ宣言し、実際のキー割り当てはChrome標準の
// 画面に任せる方針(独自のオプション画面は作らない)。popupのボタンと全く同じ
// 処理を呼ぶことで、ショートカットからも「ワンアクションで起動」できるようにする。
chrome.commands.onCommand.addListener((command) => {
  log("command", command);
  (async () => {
    switch (command) {
      case "capture-rect":
        await startRectSelectOnActiveTab();
        break;
      case "capture-element":
        await startElementSelectOnActiveTab();
        break;
      case "capture-visible":
        await captureVisiblePage();
        break;
      case "capture-fullpage":
        await startFullpageCaptureOnActiveTab();
        break;
      case "capture-video-frame":
        await captureVideoFrameOnActiveTab();
        break;
      case "record-visible":
        await startRecordingVisiblePage(await savedRecordingOptions());
        break;
      case "record-stop":
        await stopRecordingAndSave();
        break;
      default:
        log("unhandled command", command);
    }
  })().catch((err) => {
    console.error(LOG_PREFIX, "command failed", command, err);
    notify(`ショートカットの実行に失敗しました(${command}): ${err?.message || err}`, {
      isError: true,
    });
  });
});
