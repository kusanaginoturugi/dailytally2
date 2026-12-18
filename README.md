# dailytally2

旧 [Dailytally](https://github.com/kusanaginoturugi/Dailytally) の作り直し版。基本機能はそのままで、テーブル設計を正規化した「普通の DB ウェブアプリケーション」構造にしている。

- ランタイム: Cloudflare Workers + D1 + Browser Rendering
- ストレージ: D1 を正規化テーブルで使用 (`fellowships`, `ceremonies`, `tally_items`, `tallies`, `fellowship_targets`, `summary_target_overrides`, `report_settings`, `report_history`, `app_settings`, `ceremony_tally_dates`)
- 認証: authentik OIDC。必須設定が欠けている場合は HTTP 503
- フロント: 素の JS / HTML / CSS (旧版を新 API に合わせて書き直し)

## ディレクトリ

```
dailytally2/
├── docs/               運用メモ (依存更新・脆弱性点検の記録)
├── migrations/         D1 スキーマと初期データ
├── public/             ブラウザに配信される静的アセット (index.html / app.js / style.css)
├── scripts/            移行スクリプト等
├── src/
│   ├── lib/            日付・cookie・認証・レスポンスのヘルパ
│   ├── routes/         /api/* と /auth/* のハンドラ
│   ├── services/       護摩供・集計・目標・報告・PDF・送信
│   └── worker.js       エントリポイント (fetch / scheduled)
├── test/               node --test のテスト
├── package.json
└── wrangler.toml
```

## できること

- 9 つの伝道会ごとに、指定期間の累計値を入力
- 10 種類の護摩供を切り替えて管理
- 護摩供ごとに項目・単位を分けて持つ (`tally_items` テーブル)
- 合計ページで日次合計と最終値を確認
- 護摩供別の週開始日 / 最終日 / 得道者数開始日を設定
- 個別目標 (伝道会ごと) と合計目標の上書き
- A4 横 PDF を Browser Rendering で生成
- tendo.net への自動 / 手動送信、Resend でのメール通知
- authentik (OIDC) ログインと、authentik のグループによる権限制御
- 5 分 cron で送信時刻に到達したか判定

## セットアップ

1. 依存関係をインストール

   ```sh
   npm install
   ```

2. D1 データベースを作成

   ```sh
   npx wrangler d1 create dailytally2
   ```

3. 表示された `database_id` を `wrangler.toml` の `database_id` に貼り付ける

4. ローカルにマイグレーションを適用

   ```sh
   npm run db:migrate:local
   ```

5. ローカル起動

   ```sh
   npm run dev
   ```

6. 本番にマイグレーションを適用

   ```sh
   npm run db:migrate:remote
   ```

7. デプロイ

   ```sh
   npm run deploy
   ```

## 環境変数とシークレット

公開されても問題ない環境ごとの設定は `wrangler.toml` の `[vars]` に置く。

```toml
[vars]
AUTHENTIK_ISSUER = "https://auth.showway.biz/application/o/dailytally2/"
AUTHENTIK_CLIENT_ID = "..."
REPORT_REMOTE_SUBMIT = "true"
TENDO_ACCOUNT = "shigurenoki"
REPORT_NOTIFY_FROM = "Dailytally2 <notify@showway.biz>"
MASTERS_URL = "https://osystem-masters.kusanaginoturugi.workers.dev"
# REPORT_ONLINE_FORM_URL = ""
# REPORT_ONLINE_FILE_FIELD = "up_file[]"
```

秘匿が必要な値だけ `wrangler secret put` で個別に設定する。

```sh
npx wrangler secret put --name dailytally2 AUTHENTIK_CLIENT_SECRET
npx wrangler secret put --name dailytally2 SESSION_SECRET
npx wrangler secret put --name dailytally2 TENDO_PASSWORD
npx wrangler secret put --name dailytally2 RESEND_API_KEY
```

ローカル開発時は `.dev.vars.example` を `.dev.vars` にコピーして値を埋める。

## 旧 Dailytally からのデータ移行

旧 D1 (`dailytally`) の `app_state.data` を新スキーマに流し込む。

```sh
# 1) 旧 D1 から JSON を取り出す
npx wrangler d1 execute dailytally --remote \
  --command "SELECT data FROM app_state WHERE id='main'" --json > legacy.json

# 2) 変換 SQL を生成
node scripts/migrate-from-v1.mjs --in legacy.json --out migration.sql

# 3) 新 D1 に適用
npx wrangler d1 execute dailytally2 --remote --file migration.sql
```

`--remote` を `--local` に変えればローカル D1 でも同じ手順で動く。

## API

| メソッド | パス | 用途 |
| --- | --- | --- |
| GET  | `/api/me` | 現在のログインユーザー |
| GET  | `/api/bootstrap` | 初期表示に必要な全データ |
| POST | `/api/active-ceremony` | 現在の護摩供を切替 (admin) |
| POST | `/api/ceremony-settings` | 護摩供の期間設定 (admin) |
| POST | `/api/tallies` | 集計値を更新 |
| POST | `/api/fellowship-targets` | 伝道会別目標を更新 |
| POST | `/api/summary-targets` | 合計ページの目標上書き (admin) |
| POST | `/api/report-settings` | オンライン報告設定 (admin) |
| GET  | `/api/report-pdf` | 集計 PDF を生成 (admin) |
| POST | `/api/report-send` | 手動送信を実行 (admin) |
| POST | `/api/report-send-through-date` | `reportDate` (YYYY-MM-DD) までの集計を手動送信 (admin、画面からは使わない) |
| POST | `/api/sync/masters` | osystem-masters から伝道会を同期 (admin) |
| GET  | `/api/fellowships/all` | 無効を含む全伝道会 (admin) |
| POST | `/api/fellowships/enabled` | 伝道会の有効/無効を切替 (admin) |

詳細な権限制御は [SSO_SPEC.md](SSO_SPEC.md) を参照。

## オンライン報告

管理ページで送信者名・伝道会名・伝道会コード・通知先メールを設定する。送信時刻は 23:55 固定で、管理ページでは変更できない。5 分間隔の cron で `report_settings.send_time` を判定し、開始日から最終日まで毎日 23:55 に自動送信する。集計日を個別に持つ護摩供 (`ceremony_tally_dates`) は、その集計日だけ自動送信する。

tendo.net への実送信は `REPORT_REMOTE_SUBMIT=true` のときのみ走る。送信ボタンは常に `mirokuji` (弥勒寺へ送信)。

送信前に集計表 PDF を生成する。PDF の生成は 3 回まで試す。送信後は Resend で通知先メールへ集計表 PDF を送る (`RESEND_API_KEY` と通知先メールが両方あるときのみ)。PDF の生成か tendo.net への送信に失敗したときは送信履歴に「失敗」を残し、どちらで失敗したかを書いた失敗通知を送る。PDF を生成できていれば失敗通知にも添付する。メールを送れたときは送信履歴に「メール送信済み」と宛先・Resend のメール ID を残す。tendo.net への送信後にメールだけ失敗したときは送信履歴に「メール失敗」を残す。この場合 tendo.net への送信は済んでいるので再送しない。

## コードメモ

旧 README から引き継ぎ:

- `99300` 聖明王院
- `31101` 埼玉準公壇
- `31201` 千葉準公壇
- `31303` 大江戸準総壇
- `31304` 羽田準総壇
- `31305` お台場準総壇
- `31407` かながわ準総壇
- `32204` 富士山準総壇
- `32205` 駿天準総壇
- `31901` 山梨伝道会
