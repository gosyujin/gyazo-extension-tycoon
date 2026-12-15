---
paths:
  - "content/**"
---
# content script(content/)

- **再注入は選択状態を壊す。** `content/content-script.js` の二重注入ガードは `__gyazoExtTycoonReinit` → `cleanupOverlay()` を呼び、矩形・要素選択の選択枠・ツールバー・マスクを全部消す。メッセージは、まず `chrome.tabs.sendMessage` を試し、受信側がいない場合だけ注入して再送する(`sendToContentScript()`)。
- **ページに置いた拡張機能の UI は撮影に写り込む。** 選択枠・ツールバー・トーストは `captureVisibleTab` にそのまま写る。新しく UI 要素を足したら、画像保存・タイル撮影・録画のそれぞれで隠す / 消す処理が要るかを必ず確認する(`hideFloatingElements()` は拡張機能自身の UI を除外するので、タイル撮影では自分で隠す)。
- **撮影のためのスクロールは `scrollToInstant()` を使う。** `window.scrollTo(x, y)` や `behavior: "auto"` は、ページの CSS に `scroll-behavior: smooth` があるとアニメーションになり、記録した `scrollY` と撮影される位置がずれて結合画像が欠ける / 重複する(README 2026-12-16)。
- **`http://` のページでは `navigator.clipboard` / `ClipboardItem` が無い**(`http://localhost` は可)。content script もページと同じ制限を受ける。ページ側でコピーするボタンは `canUsePageClipboard()` で判定し、使えないときは `markCopyUnavailable()` で無効化して理由を出す。
- background(サービスワーカー)や offscreen の Blob URL は、ページと別オリジンなので content script から直接 `fetch` できない。画像データが要るときは background に取得(必要なら base64 化)してもらう。
