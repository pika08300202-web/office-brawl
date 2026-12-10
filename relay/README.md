# Office Brawl WebSocket 中繼（Cloudflare Workers + Durable Objects）

這個目錄包含遊戲專用的 WebSocket 中繼伺服器。它使用 Cloudflare 的 **WebSocket Hibernation API** 與 **SQLite 版 Durable Objects**，讓對戰中的位置與撞飛衝擊波改走低延遲 WebSocket，而大廳、房間名單與回合狀態仍保留在 Firebase Realtime Database。

---

## 1. 註冊免費 Cloudflare 帳號

1. 前往 [https://dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) 註冊一個免費帳號（不需要綁定信用卡即可使用 Workers 免費方案）。
2. 登入後若尚未啟用 `workers.dev` 子網域，可在左側選單點 **Workers & Pages** → **Overview**，右側會提示你設定一個 `*.workers.dev` 子網域（例如 `your-name.workers.dev`）。

---

## 2. 部署中繼伺服器

### 方式一：使用指令列（最簡單，推薦）

請確認電腦已安裝 [Node.js](https://nodejs.org/)（18 以上版本），接著在專案根目錄執行：

```bash
cd relay
npm install
npx wrangler login
npx wrangler deploy
```

- 執行 `npx wrangler login` 時會自動開啟瀏覽器，點選 **Allow** 授權登入即可。
- 執行 `npx wrangler deploy` 後，終端機會顯示部署完成的網址，例如：
  ```
  https://office-brawl-relay.your-name.workers.dev
  ```

### 方式二：直接在 Cloudflare 網頁後台部署（不需裝 Node.js）

1. 在 Cloudflare Dashboard 左側進入 **Workers & Pages** → **Create** → **Create Worker**。
2. 建議先在本地透過 Wrangler 部署一次以自動建立 Durable Objects 綁定與 SQLite migration（`wrangler.toml` 已寫好設定）。若真的完全不想用 CLI，也可選擇 **Import a repository** 直接連結這個 GitHub Repo，並將 **Root directory** 設為 `relay`、部署指令設為 `npx wrangler deploy`。

---

## 3. 將網址填入遊戲設定

取得部署網址後，請將開頭的 `https://` 改為 `wss://`，打開根目錄的 `index.html`，找到第 695 行附近的 `CF_WS_ENDPOINT`：

```js
const CF_WS_ENDPOINT = 'wss://office-brawl-relay.your-name.workers.dev';
```

（建議同時在 `relay/wrangler.toml` 的 `ALLOWED_ORIGINS` 填入你的遊戲網域，例如 `"https://your-name.github.io"`，防止其他人盜連你的中繼，改完再執行一次 `npx wrangler deploy`。）

---

## 4. 免費額度與自動回退機制

- **Workers 免費方案額度（每日 UTC 00:00 重置）**：
  - **請求數**：每日 100,000 次（收到的 WebSocket 訊息以 **20:1** 計算，也就是每 20 則才算 1 次；伺服器送出的訊息不計費）。
  - **運行時間**：每日約 13,000 GB‧秒（已啟用 Hibernation，房間無人傳訊時不計時）。
  - 換算為 6 人連線對戰（每人每秒約 10 則），免費額度約可遊玩 **每日 9 小時**。
- **超過額度也不會扣費或斷線卡死**：
  - 免費方案達到上限後只會拒絕新的 WebSocket 連線，**不會產生費用**。
  - `index.html` 內建 `peers` 名單偵測與回退邏輯：若中繼未設定、斷線或任何玩家尚未連上中繼，會自動透過 Firebase Realtime Database 同步，確保所有人都能正常遊玩。
