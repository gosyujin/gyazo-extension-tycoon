---
paths:
  - "background/**"
---
# サービスワーカー(background/service-worker.js)

- **MV3 のサービスワーカーの状態は信用しない。** アイドルで破棄され、次のイベントでトップレベル変数がリセットされた状態で再起動される。録画中フラグのように複数メッセージにまたがって保持したい状態を `let` 変数に置くと、長い操作の途中で再起動されて失われる(実際に発生。README 2026-09-27)。真実の情報源は状態を実際に持つコンテキスト(録画なら offscreen document)に置き、サービスワーカーは毎回そこに問い合わせる。
- ファイルのダウンロード(`chrome.downloads.download`)は background 側で行う。offscreen が作った Blob を `URL.createObjectURL()` した Blob URL 経由で受け取る(offscreen が生きている間は他コンテキストからも参照できる)。
- `chrome.runtime.sendMessage` は `Blob` などの非 JSON 値を安全に送れない。Blob URL などの文字列にしてから送る。
- **`chrome.tabs.captureVisibleTab` は実質2回/秒程度のレート制限がある。** 超えると例外にならず `undefined` が返るだけなので、呼び出し側で必ずチェックする(フルページ撮影で一部タイルが `undefined` になり、`fetch()` で `Failed to fetch` に化けた)。連続呼び出しには呼び出し間隔のレートリミッター(実測で550ms以上)を入れ、失敗時はリトライする。
- content script にメッセージを送るときは、まず `chrome.tabs.sendMessage` を試し、受信側がいない場合だけ注入して再送する(`sendToContentScript()`)。すでに選択を保持しているタブに「念のため注入」しない(content script の再注入は選択状態を全部消す)。
- **`chrome.notifications` の `iconUrl` は `chrome.runtime.getURL()` で渡す。** 相対パスは `background/` 基準で解決され、通知が一切出なくなる(README 2026-12-30)。
- **録画が終わる経路を足したら、必ず `restoreCursor()` を呼ぶ**(今は停止・自動停止・開始失敗)。呼び忘れると、「カーソルを隠す」で録画したページのカーソルが消えたままになる(README 2026-12-30)。
- **ページに CSS を差し込んだ直後に `tabCapture` を始めない。** 動きの無いページでは最初の1コマが届かず、録画が始まらない。`requestAnimationFrame` 2回分待つ(README 2026-12-30)。
- **保存名が UUID や `ダウンロード.png` になったら、まず別の拡張機能を疑う。** `chrome.downloads.onDeterminingFilename` のリスナーを持つ拡張機能があるだけで、`download({ filename })` の名前は捨てられる。こちらで同じリスナーを登録しても、相手より後にインストールしたときしか効かない(README 2027-01-02)。
