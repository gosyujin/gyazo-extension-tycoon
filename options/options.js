// 設定画面(manifest の options_ui)。imgur の Client ID の保存と、アップロード履歴の表示・削除。
// 値は chrome.storage.local に置く(キー名は background/service-worker.js の IMGUR_* と揃える)。
// imgur API の呼び出し(削除)は background に任せる(アップロードと同じ場所で扱うため)。

const KEY_CLIENT_ID = "imgurClientId";
const KEY_HISTORY = "imgurHistory";

const inputEl = document.getElementById("input-imgur-client-id");
const saveBtn = document.getElementById("btn-save");
const saveStatusEl = document.getElementById("save-status");
const historyTable = document.getElementById("history-table");
const historyBody = document.getElementById("history-body");
const historyEmpty = document.getElementById("history-empty");

function formatDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function loadClientId() {
  const { [KEY_CLIENT_ID]: id } = await chrome.storage.local.get(KEY_CLIENT_ID);
  inputEl.value = id ?? "";
}

saveBtn.addEventListener("click", async () => {
  const id = inputEl.value.trim();
  try {
    if (id) {
      await chrome.storage.local.set({ [KEY_CLIENT_ID]: id });
      saveStatusEl.textContent = "保存しました。";
    } else {
      await chrome.storage.local.remove(KEY_CLIENT_ID);
      saveStatusEl.textContent = "Client ID を消しました(imgur へのアップロードは無効)。";
    }
    saveStatusEl.classList.remove("error");
  } catch (err) {
    console.error("[options] save failed", err);
    saveStatusEl.textContent = `保存に失敗しました: ${err?.message || err}`;
    saveStatusEl.classList.add("error");
  }
});

inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveBtn.click();
});

async function renderHistory() {
  const { [KEY_HISTORY]: history = [] } = await chrome.storage.local.get(KEY_HISTORY);
  historyBody.replaceChildren();
  historyTable.hidden = history.length === 0;
  historyEmpty.hidden = history.length > 0;
  for (const item of history) {
    const tr = document.createElement("tr");

    const dateTd = document.createElement("td");
    dateTd.textContent = formatDate(item.uploadedAt);
    tr.appendChild(dateTd);

    const linkTd = document.createElement("td");
    const a = document.createElement("a");
    a.href = item.link;
    a.textContent = item.link;
    a.target = "_blank";
    a.rel = "noopener";
    linkTd.appendChild(a);
    tr.appendChild(linkTd);

    const actionTd = document.createElement("td");
    const delBtn = document.createElement("button");
    delBtn.textContent = "削除";
    delBtn.title = "imgur 上の画像を削除する(元に戻せない)";
    delBtn.addEventListener("click", async () => {
      if (!confirm(`imgur から削除します(元に戻せません)。\n${item.link}`)) return;
      delBtn.disabled = true;
      delBtn.textContent = "削除中…";
      const res = await chrome.runtime
        .sendMessage({ type: "IMGUR_DELETE", deletehash: item.deletehash })
        .catch((err) => ({ ok: false, error: String(err?.message || err) }));
      if (res?.ok) {
        await renderHistory();
      } else {
        console.error("[options] delete failed", res);
        delBtn.disabled = false;
        delBtn.textContent = "削除";
        alert(`削除に失敗しました: ${res?.error ?? "不明なエラー"}`);
      }
    });
    actionTd.appendChild(delBtn);
    tr.appendChild(actionTd);

    historyBody.appendChild(tr);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[KEY_HISTORY]) renderHistory();
});

loadClientId();
renderHistory();
