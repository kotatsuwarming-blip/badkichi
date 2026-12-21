# Cloudflare R2 の準備手順 (video-upload VU-3 / VU-4、video-analysis-job VAJ-3 の手前で作者が行う)

設計 ([architecture.md](architecture.md) §バケットの選択) で決めたとおり、動画の原本は Cloudflare R2 に置く。
鍵は Vercel の Encrypted env と GitHub の Environment Secrets だけに置き、`.env.*` には書かない (feedback_strict_secret_policy)。
この手順は人の操作で、実行係 (AI) は行わない。所要 15 分程度。

## 1. Cloudflare アカウントと R2 の有効化

1. https://dash.cloudflare.com でアカウントを作る (既存があればそれ)。
2. 左のメニュー **R2 Object Storage** → **Get started** / 支払い方法の登録 (無料枠: 保管 10 GB・月、Class A 100 万回、Class B 1,000 万回、egress 無料。超えなければ請求は 0 円)。

## 2. バケットを 2 つ作る (環境で分ける)

| 環境 | バケット名 | 用途 |
|---|---|---|
| dev | `badkichi-videos-dev` | 統合テスト (CI) と localhost の動作確認 |
| prd | `badkichi-videos-prd` | 本番 |

- **Create bucket** → 名前を入れる → Location は **Automatic** (または APAC) → Create。
- 公開アクセス (Public access / r2.dev) は **有効にしない**。読み書きは本体サーバーの署名 URL だけで行う。
- **Settings → CORS policy** に次を入れる (ブラウザが署名 URL でパートを直接 PUT するため)。dev は `http://localhost:3000` も含める。

```json
[
  {
    "AllowedOrigins": ["https://badkichi.vercel.app", "http://localhost:3000"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

  prd のバケットには `http://localhost:3000` を入れない。Vercel の Preview URL で試すなら、そのドメインを足す。

## 3. API トークン (S3 互換の鍵) を環境ごとに作る

R2 の **Manage R2 API Tokens** → **Create API token**。

| 項目 | 値 |
|---|---|
| Token name | `badkichi-videos-dev` (prd も同様) |
| Permissions | **Object Read & Write** |
| Specify bucket(s) | **Apply to specific buckets only** → そのバケットだけ |
| TTL | Forever (失効させたらここで再発行) |

作成直後に 1 度だけ表示される **Access Key ID** と **Secret Access Key** を控える (閉じると見られない)。
同じ画面の **S3 エンドポイント** `https://<account id>.r2.cloudflarestorage.com` も控える (account id はダッシュボードの URL にも出る)。

## 4. 本体に入れる (env 名は ADR-014 追補と設計で固定)

| 名前 | 値 | 置き場所 |
|---|---|---|
| `NUXT_VIDEO_S3_ENDPOINT` | `https://<account id>.r2.cloudflarestorage.com` | Vercel (Production / Preview)、GitHub Environment `dev` の Secret |
| `NUXT_VIDEO_S3_BUCKET` | `badkichi-videos-prd` (Vercel Production) / `badkichi-videos-dev` (Preview と CI) | 同上 |
| `NUXT_VIDEO_S3_ACCESS_KEY_ID` | トークンの Access Key ID | 同上 (Encrypted / Secret) |
| `NUXT_VIDEO_S3_SECRET_ACCESS_KEY` | トークンの Secret Access Key | 同上 (Encrypted / Secret) |
| `NUXT_CRON_SECRET` | 任意の長いランダム文字列 (`openssl rand -hex 32`) | Vercel。purge の Cron が本体を叩くときの合言葉 (VU-5) |

- **Vercel**: Project → Settings → Environment Variables。Production には prd の値、Preview には dev の値。種別は **Sensitive** (Encrypted)。
- **GitHub**: Settings → Environments → `dev` → Environment secrets。名前は env prefix 無しの同名で統一する (feedback_environment_secrets)。統合テストはこの 4 つを読み、無ければ skip する。
- **localhost** で試すときはシェルの環境変数で渡す。`.env.development` には書かない。毎回貼るのは面倒なので、macOS のキーチェーンに 1 回入れて起動時に読む `scripts/harness/dev-env.sh` を使う (2026-12-21):
  ```
  scripts/harness/dev-env.sh set-all   # 既知の名前を順に聞かれる (値は表示されない)。NUXT_SUPABASE_SECRET_KEY (dev の sb_secret_*) も
  scripts/harness/dev-env.sh list      # 入っている名前
  scripts/harness/dev-env.sh run       # 値を env にして pnpm dev (../badkichi-dev で)
  ```

## 5. 動作確認 (作者)

鍵を入れたら実行係に伝える。実行係は次を順に行う:

1. 統合テスト `tests/integration/video-upload/storage.integration.test.ts` (VU-3 で追加) を CI で通す: `CreateMultipartUpload` → パート PUT → `Complete` → `HeadObject` → `DeleteObject` を数 MB のファイルで 1 本。
2. localhost:3000 のアップロード画面で短い動画 (10 秒程度) を上げ、R2 のダッシュボードに `videos/<group>/<match>/<md5>.mp4` 相当のキーが出ることを確認する。

## 6. 費用の目安

- 1 試合 2〜4 GB、10 試合で 20〜40 GB → 保管 $0.3〜0.6/月。egress は無料なので解析ワーカーが何度読んでも増えない。
- 無料枠 10 GB を超えるまでは 0 円。超過が見えたら B2 への移行も設計に書いてある (キーの形は同じ)。

## 7. 後片付け・失効

- トークンを失効させるときは **Manage R2 API Tokens** で Roll / Delete → Vercel と GitHub の値を差し替える。
- バケットを消す前に、DVC に登録済みの原本が無いか (`match_videos.dvc_registered_at`) を確認する (ADR-020 §3)。
