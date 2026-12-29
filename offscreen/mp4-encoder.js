// mp4(H.264)エンコーダ。offscreen.js の録画処理から、保存形式が mp4 のときだけ動的 import する。
// 圧縮は Chrome 標準の WebCodecs(VideoEncoder)、mp4 ファイルへの格納は vendor/mp4-muxer が行う。
//
// MediaRecorder を使わない理由: 各コマの時刻を自分で指定でき(録画の実時間と再生時間が
// ずれない)、再生時間・シーク情報が正しく入った mp4 になるため。VideoEncoder は別スレッドで
// 非同期に動くので、GIF のような専用 Worker は要らない。

import { Muxer, ArrayBufferTarget } from "../vendor/mp4-muxer/mp4-muxer.mjs";

// H.264 のプロファイル(画質のよい順)。末尾の 28 はレベル 4.0 で、長辺960px・60fpsまで収まる。
const CODEC_CANDIDATES = ["avc1.640028", "avc1.4d0028", "avc1.42e028"];
// 画面録画は文字が読めることが大事なので、1画素1コマあたりのビット数を多めに取る。
const BITS_PER_PIXEL = 0.15;
const MIN_BITRATE = 1_000_000;
const MAX_BITRATE = 10_000_000;
// 途中からのコマ抽出・シークが速くなるよう、この間隔でキーフレームを入れる。
const KEYFRAME_INTERVAL_MS = 2000;

// H.264(4:2:0)は幅・高さが偶数でないとエンコードできない。
export function toEvenSize(n) {
  return Math.max(2, Math.floor(n / 2) * 2);
}

async function pickConfig(width, height, fps) {
  const bitrate = Math.round(
    Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, width * height * fps * BITS_PER_PIXEL))
  );
  for (const codec of CODEC_CANDIDATES) {
    const config = { codec, width, height, bitrate, framerate: fps };
    const { supported } = await VideoEncoder.isConfigSupported(config);
    if (supported) return config;
  }
  throw new Error(`この環境では mp4(H.264)で録画できません(${width}x${height})。形式を GIF にしてください`);
}

export async function createMp4Encoder({ width, height, fps }) {
  if (typeof VideoEncoder === "undefined") {
    throw new Error("この Chrome は mp4 録画(WebCodecs)に対応していません。形式を GIF にしてください");
  }
  const config = await pickConfig(width, height, fps);
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: "avc", width, height },
    fastStart: "in-memory",
    firstTimestampBehavior: "offset",
  });

  let error = null;
  let lastKeyframeAt = -Infinity;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        muxer.addVideoChunk(chunk, meta);
      } catch (err) {
        error ??= err;
      }
    },
    error: (err) => {
      error ??= err;
    },
  });
  encoder.configure(config);

  return {
    codec: config.codec,
    // 録画中に起きたエラー(無ければ null)。呼び出し側が毎コマ確認し、録画を止めて通知する。
    get error() {
      return error;
    },
    get pendingFrames() {
      return encoder.encodeQueueSize;
    },
    // timestampMs は録画開始からの実経過時間。
    addFrame(canvas, timestampMs, durationMs) {
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(timestampMs * 1000),
        duration: Math.round(durationMs * 1000),
      });
      try {
        const keyFrame = timestampMs - lastKeyframeAt >= KEYFRAME_INTERVAL_MS;
        encoder.encode(frame, { keyFrame });
        if (keyFrame) lastKeyframeAt = timestampMs;
      } finally {
        frame.close();
      }
    },
    async finish() {
      if (error) throw error;
      await encoder.flush();
      if (error) throw error;
      encoder.close();
      muxer.finalize();
      return target.buffer;
    },
    close() {
      if (encoder.state !== "closed") encoder.close();
    },
  };
}
