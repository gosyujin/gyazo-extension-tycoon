// Offscreen document: DOM/Canvas/MediaStream が必要な重い処理を一手に引き受ける。
// - PNG: キャプチャ済み data URL のトリミング・タイル結合
// - GIF: tabCapture の MediaStream からライブでフレームをサンプリングし、
//   実際のエンコード(quantize/applyPalette/writeFrame)は gif-worker.js に委譲する
// - mp4: サンプリングまでは GIF と共通。保存形式が mp4 のときは mp4-encoder.js に渡す
// - 最終ファイルの chrome.downloads.download 呼び出し
//
// gifenc(GIFエンコード)は gif-worker.js 内でのみ読み込む。理由は下記
// startRecording() 手前のコメント、および gif-worker.js 冒頭のコメント参照。

const LOG_PREFIX = "[offscreen]";
function log(...args) {
  console.log(LOG_PREFIX, ...args);
}

// GIFフレームのサンプリング間隔(ms、目標値)。captureVisibleTabの連続呼び出し
// (実質2fps程度が上限)より滑らかにするため、tabCaptureのライブストリームから
// 直接サンプリングする。あくまで setInterval に渡す目標値であり、実際の間隔は
// 下記 captureGifFrame() 内で計測して各フレームの delay に反映する(理由はそちら参照)。
// fpsはユーザーがpopup/ツールバーの入力欄で録画開始のたびに指定できる(1〜60、
// デフォルト30)。ファイルサイズの主な要因はフレーム数(≒fps)なので、フレーム差分
// エンコード(gif-worker.js参照)を入れた後も、体感の滑らかさとサイズのバランスを
// 手元で探れるようにする狙い。解像度上限や録画時間上限はfpsを変えても変化しない。
const DEFAULT_GIF_FPS = 30;
const MIN_GIF_FPS = 1;
const MAX_GIF_FPS = 60;
// 録画の暴走防止用の暫定上限(録画時間、ms)。以前はフレーム数で上限を設けていたが、
// fpsをユーザーが変更できるようになったため、fpsに関わらず上限時間が一定になるよう
// 経過時間ベースの判定に変更した。
const GIF_MAX_DURATION_MS = 90_000;

// fps入力値(文字列/数値、未指定や不正値もありうる)を 1〜60 の整数に丸める。
function resolveFps(fps) {
  const n = Number(fps);
  if (!Number.isFinite(n)) return DEFAULT_GIF_FPS;
  return Math.min(MAX_GIF_FPS, Math.max(MIN_GIF_FPS, Math.round(n)));
}

// フレーム差分エンコード(gif-worker.js参照)のしきい値。実機で「軽くなった代わりに
// 残像が残る」との報告を受け、gif-worker.js側の比較ロジック自体のバグ(直前フレーム
// とだけ比較していたため、ゆっくりした変化が際限なく積み重なって蓄積していた)を
// 修正した上で、ユーザーが手元で良い値を探れるようpopup/ツールバーの入力欄から
// 調整できるようにした。詳細・値の意味は gif-worker.js 冒頭のコメント参照。
const DEFAULT_FRAME_DIFF_THRESHOLD = 24;
const MIN_FRAME_DIFF_THRESHOLD = 0;
const MAX_FRAME_DIFF_THRESHOLD = 255;

function resolveDiffThreshold(diffThreshold) {
  const n = Number(diffThreshold);
  if (!Number.isFinite(n)) return DEFAULT_FRAME_DIFF_THRESHOLD;
  return Math.min(MAX_FRAME_DIFF_THRESHOLD, Math.max(MIN_FRAME_DIFF_THRESHOLD, Math.round(n)));
}
// quantize()(パレット再計算)は全ピクセルを見るため重く、毎フレーム行うと
// それ自体がWorker側の処理時間を延ばし、エンコードがサンプリングに追いつかなくなる
// 原因になる。数フレームに1回だけ再計算し、間のフレームは同じパレットを
// applyPalette() で使い回すことで、Workerの実効スループットを上げる
// (色の正確さより滑らかさを優先する方針)。
const GIF_PALETTE_REFRESH_INTERVAL = 10;
// getImageData/quantize/applyPalette は処理コストがピクセル数に比例するため、
// フルページ(高dpr環境では実質4Kクラスの映像)をそのまま処理すると1フレームの
// エンコード時間が長くなり、Worker側のバックログ(下記MAX_PENDING_FRAMES参照)が
// 溜まりやすくなる。そのため長辺がこの値を超える場合は、GIFに焼き込む前に
// このサイズまで縮小してからエンコードする(画質より滑らかさを優先)。
// 自由入力ではなくpopup/ツールバーのドロップダウン(大/中/小)から選ぶ方式にした。
// fps・差分しきい値と違い、解像度は無段階に調整したいパラメータというよりは
// 「見やすさ」と「サイズ」のどちらに寄せるかのおおまかな選択で十分という判断。
const GIF_SIZE_PRESETS = { large: 960, medium: 640, small: 400 };
const DEFAULT_GIF_SIZE = "large";

function resolveMaxDimension(size) {
  return GIF_SIZE_PRESETS[size] ?? GIF_SIZE_PRESETS[DEFAULT_GIF_SIZE];
}
// エンコード(Worker側)がフレームサンプリングに追いつかない場合、投げたフレームの
// うちまだWorkerが処理していないものの数(バックログ)。これを無制限に溜めると、
// 1フレームあたり数MB(例: 960x540のRGBAで約2MB)のピクセルデータが際限なく
// メモリに積み上がり、長時間の録画でタブがクラッシュしかねない。そのため
// バックログがこの値を超えている間はメインスレッド側の drawImage/getImageData 自体を
// 一時的にスキップする(=実効フレームレートがWorkerの処理速度に合わせて自動的に
// 下がる)。スキップした分の経過時間は次に実際に送ったフレームのdelayに正しく
// 反映されるため(lastFrameAtの更新をスキップ時は行わない)、再生速度自体はズレない。
const MAX_PENDING_FRAMES = 120;
// mp4 のエンコード待ち上限。待っているコマは GPU 側のメモリを使うことがあるので GIF より少なくする。
const MP4_MAX_PENDING_FRAMES = 30;

let recording = null; // { stream, video, canvas, ctx, worker, intervalId, frameCount, pendingFrames, width, height }

// 重要: offscreen document には chrome.downloads が生えていない(呼ぶと
// "Cannot read properties of undefined (reading 'download')" になる)。
// そのため download 自体は background 側で行い、ここでは Blob を
// Blob URL 化して返すだけにする。Blob URL は同一オリジン(この拡張機能)
// であれば background からも参照できるが、この offscreen document が
// 閉じられると無効になるため、background が chrome.downloads.download を
// 呼び終えるまでは revoke しない(念のための保険として一定時間後に revoke する)。
// 保存後のトーストの「画像をコピー」「imgur にアップ」も、この Blob URL を background
// 経由で読み直す。トーストを長めに出す(マウスを乗せている間は消えない)ので、
// それより十分長く保持する。
const BLOB_URL_LIFETIME_MS = 10 * 60_000;
function blobToObjectUrl(blob, label) {
  log("blobToObjectUrl", label, `${blob.size} bytes`, blob.type);
  if (blob.size === 0) {
    throw new Error(`生成されたファイルが空です(${label})`);
  }
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), BLOB_URL_LIFETIME_MS);
  return url;
}

async function loadBitmap(dataUrl) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return createImageBitmap(blob);
}

// --- マスク(黒塗り・モザイク) ---
// masks: [{ type: "black" | "mosaic", left, top, width, height }](CSS px)。
// 描画先canvas上の座標は `m.left * scaleX - originX` で求める(originX/Y は canvas の
// 左上が元画像上で何px目にあたるか、scaleX/Y は CSS px → canvas px の倍率)。
// マスクはページ上のDOMではなく、撮影した画素データそのものに焼き込む(DOMの
// オーバーレイだとモザイクが表現できず、また撮影タイミング次第で写り損ねると
// 機微情報がそのまま保存されてしまうため)。
const MOSAIC_MIN_BLOCK_CSS_PX = 6;
const MOSAIC_MAX_BLOCK_CSS_PX = 16;

function applyMasks(ctx, masks, { originX, originY, scaleX, scaleY }) {
  if (!Array.isArray(masks) || masks.length === 0) return;
  const canvas = ctx.canvas;
  for (const m of masks) {
    const x = Math.max(0, Math.floor(m.left * scaleX - originX));
    const y = Math.max(0, Math.floor(m.top * scaleY - originY));
    const right = Math.min(canvas.width, Math.ceil((m.left + m.width) * scaleX - originX));
    const bottom = Math.min(canvas.height, Math.ceil((m.top + m.height) * scaleY - originY));
    const w = right - x;
    const h = bottom - y;
    if (w <= 0 || h <= 0) continue; // 撮影範囲の外

    if (m.type === "mosaic") {
      // ブロックの大きさはマスクの短辺に応じて決める(小さい文字を隠すのに大きすぎず、
      // 大きい領域でも判読できなくなる程度)。
      const blockCss = Math.min(
        MOSAIC_MAX_BLOCK_CSS_PX,
        Math.max(MOSAIC_MIN_BLOCK_CSS_PX, Math.min(m.width, m.height) / 3)
      );
      const block = Math.max(2, Math.round(blockCss * Math.min(scaleX, scaleY)));
      const tw = Math.max(1, Math.ceil(w / block));
      const th = Math.max(1, Math.ceil(h / block));
      const tmp = document.createElement("canvas");
      tmp.width = tw;
      tmp.height = th;
      const tctx = tmp.getContext("2d");
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = "high";
      tctx.drawImage(canvas, x, y, w, h, 0, 0, tw, th);
      // 拡大先は端数で最大 block-1 px マスク範囲を超えるため、範囲内にクリップする。
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, tw, th, x, y, tw * block, th * block);
      ctx.restore();
    } else {
      ctx.fillStyle = "#000";
      ctx.fillRect(x, y, w, h);
    }
  }
}

// --- PNG: 矩形/ビューポート内要素のトリミング ---
async function processCrop({ dataUrl, rect, dpr, filename, masks }) {
  log("processCrop", { rect, dpr, filename, maskCount: masks?.length ?? 0 });
  const bitmap = await loadBitmap(dataUrl);
  const sx = Math.max(0, Math.round(rect.left * dpr));
  const sy = Math.max(0, Math.round(rect.top * dpr));
  const sw = Math.min(Math.round(rect.width * dpr), bitmap.width - sx);
  const sh = Math.min(Math.round(rect.height * dpr), bitmap.height - sy);
  log("crop bounds", { bitmapW: bitmap.width, bitmapH: bitmap.height, sx, sy, sw, sh });

  if (sw <= 0 || sh <= 0) {
    throw new Error(
      `クロップ範囲が不正です(sw=${sw}, sh=${sh}, bitmap=${bitmap.width}x${bitmap.height})`
    );
  }

  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  applyMasks(ctx, masks, { originX: sx, originY: sy, scaleX: dpr, scaleY: dpr });

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  const url = blobToObjectUrl(blob, filename);
  return { ok: true, url };
}

// --- PNG: フルページ/大きい要素のタイル結合 ---
// masks はページ絶対座標(CSS px)。
async function processTiles({ tiles, region, dpr, filename, masks }) {
  log("processTiles", { tileCount: tiles.length, region, dpr, filename, maskCount: masks?.length ?? 0 });
  const { pageLeft, pageTop, width, height } = region;
  const canvasWidth = Math.round(width * dpr);
  const canvasHeight = Math.round(height * dpr);

  const canvas = document.createElement("canvas");
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext("2d");

  let drawnTiles = 0;
  for (const tile of tiles) {
    if (!tile.dataUrl) {
      log("skipping tile with missing dataUrl (capture likely failed/rate-limited)", {
        pageY: tile.pageY,
      });
      continue;
    }
    const bitmap = await loadBitmap(tile.dataUrl);
    const sx = Math.max(0, Math.round((pageLeft - tile.pageX) * dpr));
    const sw = Math.min(Math.round(width * dpr), bitmap.width - sx);
    const dy = Math.round((tile.pageY - pageTop) * dpr);
    if (sw <= 0) {
      log("skipping tile with non-positive width", { sx, sw, pageY: tile.pageY });
      continue;
    }
    ctx.drawImage(bitmap, sx, 0, sw, bitmap.height, 0, dy, sw, bitmap.height);
    drawnTiles++;
  }
  log("drew", drawnTiles, "of", tiles.length, "tiles");

  if (drawnTiles === 0) {
    throw new Error("結合できるタイルがありませんでした");
  }

  applyMasks(ctx, masks, { originX: pageLeft * dpr, originY: pageTop * dpr, scaleX: dpr, scaleY: dpr });

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  const url = blobToObjectUrl(blob, filename);
  return { ok: true, url };
}

// --- GIF: tabCapture のライブストリームからフレームをサンプリングしてエンコード ---
// rect/viewportWidth/viewportHeight が渡された場合(矩形選択・要素選択からの録画
// 開始)は、映像内の該当領域だけを毎フレーム切り出す。渡されなければタブ全体を録画する。
// lightweight が true の場合、gif-worker.js に「軽量化」を指示する(録画自体の
// 解像度・フレームレートは変えず、保存直前にサイズが目安を超えていたら再エンコードで
// 縮める。詳細は gif-worker.js の retainFrames/lightenGif 参照)。
//
// クロップ座標は rect(CSS px, ビューポート相対)を dpr 倍するのではなく、
// 「映像の実解像度 / 選択時のビューポートCSS pxサイズ」を実測した比率で変換する。
// captureVisibleTab(PNG側で使用)は仕様上 devicePixelRatio 込みの実ピクセル解像度を
// 返すことが保証されているが、tabCapture の getUserMedia 映像の解像度は必ずしも
// devicePixelRatio と同じ倍率になるとは限らない(実機検証で dpr 倍だとズレることが
// 確認された)。実測比率を使えば、映像の実解像度がどうであっても正しくクロップできる。
//
// それでもなお、矩形/要素選択からの録画で実機検証のたびに横方向のクロップずれが
// 報告され続けた。考えられる原因は、getUserMedia に解像度の制約(width/height)を
// 一切指定していないため、Chrome側が実際のタブサイズと無関係な解像度で映像を
// 用意し(内部的なレターボックス/パディングが入るなど)、映像のどの矩形が
// 実際のページのどの範囲に対応するのかが単純な比例計算では表せなくなっている
// 可能性があること。そのため、rect付きの録画(選択範囲の録画)では
// minWidth=maxWidth / minHeight=maxHeight を選択時のビューポートサイズ×dpr で
// 明示的に指定し、PNG側(captureVisibleTab)と同じ「devicePixelRatio込みの実ピクセル
// 解像度」で映像が用意されるよう強制する。その上で、実際に得られた
// videoWidth/videoHeight を使った実測比率でのクロップ計算(上記)は保険として
// 残す(要求した解像度が何らかの理由でそのまま通らなかった場合でも、実際の
// 映像サイズを基準にする限り破綻しないため)。
async function startRecording({
  streamId,
  rect,
  viewportWidth,
  viewportHeight,
  dpr,
  lightweight,
  fps,
  diffThreshold,
  size,
  masks,
  format,
}) {
  const isMp4 = format === "mp4";
  if (recording) {
    log("startRecording called while already recording");
    return { ok: false, error: "既に録画中です" };
  }

  const resolvedFps = resolveFps(fps);
  const frameIntervalMs = Math.round(1000 / resolvedFps);
  const resolvedDiffThreshold = resolveDiffThreshold(diffThreshold);
  const maxDimension = resolveMaxDimension(size);
  log("startRecording", {
    streamId,
    rect,
    viewportWidth,
    viewportHeight,
    dpr,
    fps,
    resolvedFps,
    diffThreshold,
    resolvedDiffThreshold,
    size,
    maxDimension,
    format,
  });

  const videoConstraints = {
    mandatory: {
      chromeMediaSource: "tab",
      chromeMediaSourceId: streamId,
    },
  };
  if (rect && viewportWidth && viewportHeight) {
    const targetWidth = Math.round(viewportWidth * (dpr || 1));
    const targetHeight = Math.round(viewportHeight * (dpr || 1));
    Object.assign(videoConstraints.mandatory, {
      minWidth: targetWidth,
      maxWidth: targetWidth,
      minHeight: targetHeight,
      maxHeight: targetHeight,
    });
    log("requesting exact capture resolution", { targetWidth, targetHeight });
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: videoConstraints,
  });
  log("got MediaStream", stream.id, "tracks=", stream.getTracks().length);

  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  await new Promise((resolve) => {
    if (video.readyState >= 1) resolve();
    else video.addEventListener("loadedmetadata", resolve, { once: true });
  });

  const videoWidth = video.videoWidth;
  const videoHeight = video.videoHeight;
  log("video ready", { videoWidth, videoHeight });
  if (!videoWidth || !videoHeight) {
    stream.getTracks().forEach((t) => t.stop());
    return {
      ok: false,
      error: `録画対象の映像サイズが取得できません(${videoWidth}x${videoHeight})`,
    };
  }

  let crop = null;
  let cropScale = null;
  if (rect) {
    const scaleX = videoWidth / viewportWidth;
    const scaleY = videoHeight / viewportHeight;
    const sx = Math.max(0, Math.round(rect.left * scaleX));
    const sy = Math.max(0, Math.round(rect.top * scaleY));
    const sw = Math.min(Math.round(rect.width * scaleX), videoWidth - sx);
    const sh = Math.min(Math.round(rect.height * scaleY), videoHeight - sy);
    log("crop bounds", { videoWidth, videoHeight, viewportWidth, viewportHeight, scaleX, scaleY, sx, sy, sw, sh });
    if (sw <= 0 || sh <= 0) {
      stream.getTracks().forEach((t) => t.stop());
      return { ok: false, error: `録画範囲が不正です(sw=${sw}, sh=${sh})` };
    }
    crop = { sx, sy, sw, sh };
    cropScale = { scaleX, scaleY };
  }

  const sourceWidth = crop ? crop.sw : videoWidth;
  const sourceHeight = crop ? crop.sh : videoHeight;
  // 長辺が maxDimension(サイズ選択に応じた上限)を超える場合は、以後のエンコード
  // 解像度そのものを縮小する(理由は定数定義部を参照)。canvasの出力サイズをここで
  // 縮めておけば、captureGifFrame() の drawImage が縮小込みで描いてくれるため
  // 以降のコードは変更不要。
  const downscale = Math.min(1, maxDimension / Math.max(sourceWidth, sourceHeight));
  let width = Math.max(1, Math.round(sourceWidth * downscale));
  let height = Math.max(1, Math.round(sourceHeight * downscale));
  let mp4Module = null;
  if (isMp4) {
    try {
      mp4Module = await import("./mp4-encoder.js");
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }
    width = mp4Module.toEvenSize(width);
    height = mp4Module.toEvenSize(height);
  }
  // 端数の丸め(mp4 は偶数への切り捨ても)で縦横の倍率がわずかに変わるため、
  // マスクの座標変換には downscale ではなく実際の倍率を使う。
  const encodeScaleX = width / sourceWidth;
  const encodeScaleY = height / sourceHeight;
  log("recording resolution", { sourceWidth, sourceHeight, width, height, downscale });

  // マスク(黒塗り・モザイク)は毎フレーム、エンコード用canvas(クロップ・縮小後)に
  // 描画した直後に焼き込む。座標は CSS px → 映像px(cropScale) → 縮小後(downscale)の順で
  // 変換する。選択範囲(rect)付きの録画でのみ有効。
  const maskParams =
    crop && cropScale && Array.isArray(masks) && masks.length > 0
      ? {
          masks,
          originX: crop.sx * encodeScaleX,
          originY: crop.sy * encodeScaleY,
          scaleX: cropScale.scaleX * encodeScaleX,
          scaleY: cropScale.scaleY * encodeScaleY,
        }
      : null;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  // GIF は毎フレーム getImageData で読み戻すが、mp4 は canvas のまま渡すので読み戻さない。
  const ctx = canvas.getContext("2d", { willReadFrequently: !isMp4 });

  if (isMp4) {
    let mp4;
    try {
      mp4 = await mp4Module.createMp4Encoder({ width, height, fps: resolvedFps });
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }
    log("mp4 encoder ready", mp4.codec);
    beginSampling({ stream, video, canvas, ctx, worker: null, mp4, crop, maskParams, width, height, frameIntervalMs });
    return { ok: true };
  }

  // GIFエンコード(quantize/applyPalette/writeFrame)は専用Workerに完全に委譲する。
  // 理由: これらはピクセル数に比例して重く、メインスレッド(フレームサンプリングと
  // 同じスレッド)で同期的に行うと、重い処理が走っている間サンプリングの setInterval
  // 自体が止まり、周期的なカクつきの原因になっていた(詳細は gif-worker.js 冒頭参照)。
  const worker = new Worker(new URL("./gif-worker.js", import.meta.url), { type: "module" });
  worker.onerror = (event) => {
    console.error(LOG_PREFIX, "gif-worker error", event.message, event);
  };
  try {
    await new Promise((resolve, reject) => {
      const onMessage = (event) => {
        if (event.data?.type === "initDone") {
          worker.removeEventListener("message", onMessage);
          resolve();
        }
      };
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", reject, { once: true });
      worker.postMessage({
        type: "init",
        paletteRefreshInterval: GIF_PALETTE_REFRESH_INTERVAL,
        retainFrames: !!lightweight,
        diffThreshold: resolvedDiffThreshold,
      });
    });
  } catch (err) {
    worker.terminate();
    stream.getTracks().forEach((t) => t.stop());
    throw err;
  }

  worker.addEventListener("message", (event) => {
    if (event.data?.type === "frameDone" && recording) {
      recording.pendingFrames = Math.max(0, recording.pendingFrames - 1);
    }
  });
  beginSampling({ stream, video, canvas, ctx, worker, mp4: null, crop, maskParams, width, height, frameIntervalMs });
  return { ok: true };
}

// フレームの取り込みを始める(GIF / mp4 共通)。worker は GIF、mp4 は mp4 のときだけ入る。
function beginSampling(params) {
  recording = {
    ...params,
    frameCount: 0, // メインスレッドが取り込んでWorkerに送ったフレーム数
    pendingFrames: 0, // まだWorkerがエンコードし終えていないフレーム数(バックログ)
    // 各フレームのdelayを実測するための直前フレーム時刻(理由はcaptureGifFrame参照)。
    lastFrameAt: performance.now(),
    // 録画開始からの経過時間表示(popup/ツールバーの「nフレーム / x秒」)用。
    // lastFrameAtはフレームスキップ時に更新されないため、実時間の経過には使えない。
    startedAt: performance.now(),
    // 停止操作を受けてフレーム取り込みを止めた時刻(finishRecording参照)。
    // nullの間は録画中で、GET_RECORDING_STATEのelapsedMsは現在時刻を使う。
    stoppedAt: null,
  };

  recording.intervalId = setInterval(() => {
    if (recording.mp4) {
      try {
        if (recording.mp4.error) throw recording.mp4.error;
        captureMp4Frame();
      } catch (err) {
        // 放置すると「録画中」のまま何も記録されないので、録画を止めて失敗を知らせる。
        console.error(LOG_PREFIX, "mp4 encode failed, stopping", err);
        autoStop(err);
        return;
      }
    } else {
      captureGifFrame();
    }
    if (performance.now() - recording.startedAt >= GIF_MAX_DURATION_MS) {
      log("max duration reached, auto-stopping");
      autoStop();
    }
  }, recording.frameIntervalMs);
}

// ユーザーの停止操作によらず録画を終え、結果を background に知らせる。
// cause: エンコードエラーで止めるときの原因(省略時は録画時間の上限)。
async function autoStop(cause) {
  let result;
  try {
    result = await finishRecording(cause);
    // Blob は chrome.runtime.sendMessage で JSON シリアライズできないため
    // 必ず URL 文字列に変換してから送る。
    if (result.ok) result = toSaveResult(result, "auto-stopped-recording");
  } catch (err) {
    console.error(LOG_PREFIX, "auto stop failed", err);
    result = { ok: false, error: String(err?.message || err) };
  }
  chrome.runtime.sendMessage({ type: "RECORDING_AUTO_STOPPED", result }).catch((err) => {
    console.error(LOG_PREFIX, "failed to report auto stop", err);
  });
}

// 映像の現在のコマを、クロップ・縮小・マスク込みでエンコード用 canvas に描く(GIF / mp4 共通)。
function drawCurrentFrame() {
  const { ctx, video, width, height, crop, maskParams } = recording;
  if (crop) {
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);
  } else {
    ctx.drawImage(video, 0, 0, width, height);
  }
  if (maskParams) {
    applyMasks(ctx, maskParams.masks, maskParams);
  }
}

function captureMp4Frame() {
  const { mp4, canvas, frameIntervalMs, startedAt } = recording;
  // 時刻は録画開始からの実経過時間で記録するので、コマを飛ばしても再生速度はずれない。
  if (mp4.pendingFrames >= MP4_MAX_PENDING_FRAMES) {
    log("mp4 encode backlog too large, skipping this frame", mp4.pendingFrames);
    return;
  }
  drawCurrentFrame();
  mp4.addFrame(canvas, performance.now() - startedAt, frameIntervalMs);
  recording.frameCount++;
}

function captureGifFrame() {
  // Workerのエンコードがサンプリングに追いつかず、投げたフレームが溜まりすぎている
  // 場合は、メモリを無制限に消費しないようこのティックの取り込み自体をスキップする。
  // lastFrameAt を更新しないため、次に実際に送るフレームのdelayにはスキップした分の
  // 経過時間が正しく含まれ、GIFの再生速度は実時間からズレない(録画実効fpsが
  // Workerの処理速度に自動的に合わせて下がるだけ)。
  if (recording.pendingFrames >= MAX_PENDING_FRAMES) {
    log("encode backlog too large, skipping this frame", recording.pendingFrames);
    return;
  }

  const { ctx, width, height, worker } = recording;
  drawCurrentFrame();
  const imageData = ctx.getImageData(0, 0, width, height);

  // delay は目標間隔(frameIntervalMs)固定ではなく実測の経過時間を使う。
  // 処理が目標間隔を超えて実際の間隔が伸びた場合でも固定値のまま記録すると、
  // GIF再生時間が実際の録画時間より短くなり「早送り」に見えるバグがあったため
  // (このバグの詳細はREADMEの実装ログ参照)。
  const now = performance.now();
  const elapsedMs = now - recording.lastFrameAt;
  recording.lastFrameAt = now;

  recording.pendingFrames++;
  // imageData.data.buffer は transfer するとこのスレッドでは使えなくなるが、
  // 次のティックで getImageData が新しいバッファを返すので問題ない(コピー不要)。
  worker.postMessage(
    { type: "frame", buffer: imageData.data.buffer, width, height, delay: Math.max(20, Math.round(elapsedMs)) },
    [imageData.data.buffer]
  );
  recording.frameCount++;
  if (recording.frameCount % 20 === 0) {
    log("captured", recording.frameCount, "frames so far (encode backlog:", recording.pendingFrames, ")");
  }
}

// cause: mp4 のエンコードエラーで止めるときの原因。後片付けだけして失敗を返す。
async function finishRecording(cause) {
  if (!recording) {
    log("finishRecording called but nothing is recording");
    return { ok: false, error: "録画されていません" };
  }
  if (recording.stoppedAt !== null) {
    // 自動停止の保存処理中に停止ボタンが押された場合など。二重に終了処理をしない。
    return { ok: false, error: "すでに録画を停止して保存処理中です" };
  }
  clearInterval(recording.intervalId);
  recording.stream.getTracks().forEach((t) => t.stop());
  // フレーム取り込みはここで止まるが、Workerのエンコード(軽量化時は再エンコードも)
  // 完了までは recording は null にならない。この間も GET_RECORDING_STATE が
  // elapsedMs を「今の時刻」から計算し続けると、フレーム数は止まっているのに
  // 秒数だけ増え続けて見え、どちらが正しいのか分からなくなる。停止時刻を固定して
  // 経過時間の計算をそこで止める。
  recording.stoppedAt = performance.now();

  const { worker, mp4, frameCount } = recording;
  log("finishRecording, frameCount=", frameCount, "encode backlog=", mp4?.pendingFrames ?? recording.pendingFrames);

  if (mp4) {
    const { width, height } = recording;
    try {
      if (cause) throw cause;
      if (frameCount === 0) return { ok: false, format: "mp4", error: "フレームが取得できませんでした" };
      const buffer = await mp4.finish();
      log("mp4 encoded", buffer.byteLength, "bytes", { width, height });
      const blob = new Blob([buffer], { type: "video/mp4" });
      return { ok: true, format: "mp4", blob, frameCount, lightened: false, width, height };
    } catch (err) {
      console.error(LOG_PREFIX, "mp4 encoding failed", err);
      return { ok: false, format: "mp4", error: `mp4 の作成に失敗しました: ${err?.message || err}` };
    } finally {
      mp4.close();
      recording = null; // 失敗しても「録画中」のまま残さない
    }
  }

  // finish を送る時点までにキューイングした "frame" メッセージは、Worker内で
  // メッセージ到着順に同期処理されるため、Workerがそれらをすべて処理し終えてから
  // "done" が返ってくる(=バックログがあっても取りこぼされない)。「軽量化」が
  // オンでサイズが目安を超えていた場合、Worker内で再エンコードしてから
  // "done" が返るため多少時間がかかることがある。
  const { bytes, lightened, width, height } = await new Promise((resolve, reject) => {
    const onMessage = (event) => {
      if (event.data?.type === "done") {
        worker.removeEventListener("message", onMessage);
        resolve(event.data);
      }
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", reject, { once: true });
    worker.postMessage({ type: "finish" });
  });
  worker.terminate();
  recording = null;

  if (frameCount === 0) {
    return { ok: false, error: "フレームが取得できませんでした" };
  }
  log("gif encoded", bytes.length, "bytes", { lightened, width, height });
  const blob = new Blob([bytes], { type: "image/gif" });
  return { ok: true, format: "gif", blob, frameCount, lightened, width, height };
}

async function stopRecording() {
  const result = await finishRecording();
  return result.ok ? toSaveResult(result, "recording") : result;
}

// finishRecording() の成功結果を、background に送れる形(Blob → Blob URL)にする。
function toSaveResult(result, label) {
  return {
    ok: true,
    format: result.format,
    url: blobToObjectUrl(result.blob, `${label}.${result.format}`),
    frameCount: result.frameCount,
    lightened: result.lightened,
    size: result.blob.size,
  };
}

// 保存完了トーストに出すサムネイル。url は自分が作った Blob URL か data URL(PNG / GIF / mp4)。
// GIF と mp4 は先頭フレームになる。トーストでは最大 120x80 で表示するので、高DPI向けに2倍で作る。
const THUMB_MAX_W = 240;
const THUMB_MAX_H = 160;
// 完了トーストはサムネイルを待ってから出るので、動画が読めないときも必ず打ち切る。
const VIDEO_THUMB_TIMEOUT_MS = 3000;
async function loadVideoFirstFrame(url) {
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("動画の読み込みがタイムアウトしました")), VIDEO_THUMB_TIMEOUT_MS);
      video.addEventListener("loadeddata", resolve, { once: true });
      video.addEventListener("error", () => reject(new Error("動画を読み込めませんでした")), { once: true });
      video.src = url;
    });
    return await createImageBitmap(video);
  } finally {
    clearTimeout(timer);
    video.removeAttribute("src");
    video.load();
  }
}

async function makeThumbnail({ url }) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`サムネイル元画像の取得に失敗しました(${res.status})`);
  const blob = await res.blob();
  const bitmap = blob.type.startsWith("video/") ? await loadVideoFirstFrame(url) : await createImageBitmap(blob);
  try {
    const scale = Math.min(1, THUMB_MAX_W / bitmap.width, THUMB_MAX_H / bitmap.height);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // 透過部分が JPEG で黒くならないように
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, w, h);
    return { ok: true, dataUrl: canvas.toDataURL("image/jpeg", 0.85) };
  } finally {
    bitmap.close();
  }
}

// クリップボードに text だけを書き込む("" なら空にする)。imgur アップロード後の URL コピー用。
// - content script(ページ側)の navigator.clipboard はページにフォーカスが無いと失敗し、アップロードを
//   待つ間にユーザーが別のタブ/ウィンドウへ移ると書けない。offscreen document での
//   execCommand("copy") はフォーカスに関係なく書けるので、ここで行う(manifest の clipboardWrite 権限)。
// - copy イベントで中身を差し替えて preventDefault すると、クリップボードはこの内容だけに置き換わる
//   (直前に「画像をコピー」した画像なども消える)。空文字なら「空」になり、誤って古い内容を貼るのを防げる。
function writeClipboardText({ text }) {
  const value = typeof text === "string" ? text : "";
  const textarea = document.createElement("textarea");
  textarea.value = value || " "; // 選択範囲が空だと copy が起きないことがあるので、ダミーを入れておく
  document.body.appendChild(textarea);
  let wrote = false;
  const onCopy = (event) => {
    event.clipboardData.setData("text/plain", value);
    event.preventDefault();
    wrote = true;
  };
  document.addEventListener("copy", onCopy);
  try {
    textarea.select();
    const ok = document.execCommand("copy");
    if (!ok || !wrote) throw new Error("クリップボードに書き込めませんでした(execCommand が失敗)");
    return { ok: true };
  } finally {
    document.removeEventListener("copy", onCopy);
    textarea.remove();
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return;
  log("received", message.type);

  (async () => {
    switch (message.type) {
      case "PROCESS_CROP":
        sendResponse(await processCrop(message));
        break;
      case "PROCESS_TILES":
        sendResponse(await processTiles(message));
        break;
      case "START_RECORDING":
        sendResponse(await startRecording(message));
        break;
      case "STOP_RECORDING":
        sendResponse(await stopRecording(message));
        break;
      case "WRITE_CLIPBOARD_TEXT":
        sendResponse(writeClipboardText(message));
        break;
      case "MAKE_THUMBNAIL":
        sendResponse(await makeThumbnail(message));
        break;
      case "GET_RECORDING_STATE":
        sendResponse({
          isRecording: !!recording,
          frameCount: recording?.frameCount ?? 0,
          // 停止処理中(stoppedAtが入っている間)はフレーム数と同じく経過時間も
          // そこで止めて、両者が一致した状態で見えるようにする。
          elapsedMs: recording ? (recording.stoppedAt ?? performance.now()) - recording.startedAt : 0,
        });
        break;
      default:
        log("unhandled message type", message.type);
        break;
    }
  })().catch((err) => {
    console.error(LOG_PREFIX, "error handling", message?.type, err);
    sendResponse({ ok: false, error: String(err?.message || err) });
  });

  return true;
});

log("offscreen document loaded and listener registered");
