# 関西エリア 電気料金シミュレーター（安心モード半自動更新）セットアップ手順

このフォルダを GitHub にプッシュして Cloudflare Pages と連携すると、**毎月自動で各電力会社の燃料費調整単価を巡回 → Gemini API で読み取り → Pull Request（確認画面）作成**まで自動で行われます。

---

## ファイル構成

- `index.html` — シミュレーター本体（起動時に `rates.json` を自動読込。オフライン時は内蔵単価で動作）
- `rates.json` — 月別・電力会社グループ別の調整単価データ（手動で直接書き換えることも可能）
- `sources.json` — 監視する各電力会社の公式URL・抽出ルール
- `scripts/update_rates.mjs` — 自動巡回＆Gemini API抽出＆3重ガード検証スクリプト
- `.github/workflows/update-rates.yml` — 毎月 1・5・15・28日 に自動実行する GitHub Actions 設定

---

## 初回セットアップ（5〜10分）

### 1. Gemini API キーを取得
1. [Google AI Studio](https://aistudio.google.com/apikey) を開く
2. **「Create API key」** を押してキーをコピー（無料枠で十分収まります）

### 2. GitHub リポジトリを作成してプッシュ
1. GitHub で新しいリポジトリ（例：`kansai-denki-sim`）を作成（Public / Private どちらでもOK）
2. このフォルダ（`cloudflare-pages`）の中身をすべてプッシュ

### 3. GitHub に API キーと権限を設定
1. リポジトリの **Settings → Secrets and variables → Actions** を開く
2. **New repository secret** をクリック：
   - Name: `GEMINI_API_KEY`
   - Secret: 手順1でコピーしたAPIキー
3. **Settings → Actions → General** を開き、一番下の **Workflow permissions** で：
   - ✅ **Read and write permissions**
   - ✅ **Allow GitHub Actions to create and approve pull requests**
   の2つにチェックを入れて **Save**

### 4. Cloudflare Pages と連携
1. Cloudflare ダッシュボード → **Workers & Pages → Create → Pages → Connect to Git**
2. 手順2のリポジトリを選択
3. ビルド設定は空欄のままでOK（静的サイト）：
   - Build command: （空欄）
   - Build output directory: `/`（または `.`）
4. **Save and Deploy** で公開完了！

---

## 毎月の運用方法（安心モード）

1. 毎月 1・5・15・28日 に自動巡回が走ります（GitHub の **Actions** タブから「Run workflow」でいつでも手動実行も可能）。
2. 新しい月の単価が見つかると、GitHub に **Pull Request** が自動作成されます。
3. PR画面の表で **「前月差」「公式リンク」「AI読み取り根拠」** をざっと確認：
   - 問題なければ **「Merge pull request」** を1クリック → 数十秒で Cloudflare Pages が自動更新されます。
   - もし `⚠️ 要確認` の数字がズレていたら、GitHub画面上で `rates.json` を直接編集してから Merge できます。

### 将来「完全自動モード」に切り替えたいとき
`.github/workflows/update-rates.yml` の 26行目：
```yaml
AUTO_MERGE: "false"
```
を `"true"` に変えるだけで、**警告が0件のときだけ自動公開**に切り替わります（警告がある月は安全のためPRで止まります）。

---

## 元の単一HTMLに戻したいとき

元の単体HTMLファイルは以下にそのままバックアップ保存してあります：
- `/home/antigravity/backups/index.standalone.html`

チャットで **「元のHTMLに戻して」** と言っていただければ、いつでも即座に単体HTML構成へ復元できます。
