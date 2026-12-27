// https://nuxt.com/docs/api/configuration/nuxt-config

// @types/node を導入していないため、設定ファイルで使う process.env を型のみ宣言する。
// 実体は Node ランタイムの process。CI の `nuxt typecheck` で TS2591 を出さないための型宣言。
declare const process: { env: Record<string, string | undefined> }

export default defineNuxtConfig({
  modules: [
    '@nuxt/eslint',
    '@nuxt/test-utils/module',
    '@nuxt/ui',
    '@nuxtjs/supabase',
    '@nuxtjs/i18n',
    '@sentry/nuxt/module'
  ],

  devtools: {
    enabled: false
  },

  css: ['~/assets/css/main.css'],

  runtimeConfig: {
    // video-upload (VU-3、ADR-010 追補 2026-12-08): 本体で初めてのサーバー処理。
    // 秘密は Vercel の Encrypted env / CI Secrets でだけ渡す (NUXT_VIDEO_S3_ENDPOINT / _BUCKET / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY)。
    // .env.* には書かない (feedback_strict_secret_policy)。値の根拠は docs/design/video-upload/architecture.md §値
    video: {
      s3Endpoint: '',
      s3Bucket: '',
      s3AccessKeyId: '',
      s3SecretAccessKey: '',
      maxBytes: 4 * 1024 ** 3, // 4 GiB (REQ-404)
      maxDurationMs: 3 * 3600_000, // 3 時間 (REQ-404)
      partSizeBytes: 32 * 1024 ** 2, // 32 MiB (R2 の最小 5 MiB、4 GiB で 128 パート)
      uploadTtlHours: 24, // REQ-102
      partUrlTtlSec: 3600, // パートの署名 URL は 1 時間
      signedUrlTtlSec: 43_200, // 読み取りの署名 URL は 12 時間 (NFR-102、VU-4)
      graceDays: 7, // REQ-103
      staleDays: 90, // REQ-104
      learningDefaultOn: true // REQ-002 (4) / REQ-009。公開前に見直す
    },
    // video-analysis-job (VAJ-3): 解析ワーカーの基盤 (Modal) とコールバック。秘密は env だけ
    // (NUXT_ANALYSIS_PROVIDER_API_KEY / NUXT_ANALYSIS_CALLBACK_SECRET / NUXT_ANALYSIS_CALLBACK_BASE_URL / NUXT_ANALYSIS_PROVIDER_ENDPOINT)
    analysis: {
      provider: 'modal', // modal | fake (CI の統合テストは fake)
      providerEndpoint: '', // Modal の web endpoint (badkichi-ai がデプロイする run_job の URL)
      providerApiKey: '', // Modal の `<token id>:<token secret>`
      callbackSecret: '', // ジョブトークンの HMAC (NFR-102)
      callbackBaseUrl: '', // ワーカーから見た本体の URL (Production: https://badkichi.vercel.app)
      signedUrlTtlSec: 43_200, // 動画の GET と成果物の PUT の署名 URL (12 時間)
      progressIntervalSec: 30, // NFR-002
      gpuPricePerSec: 0.025, // 円/秒。T4 $0.6/h ≒ 90 円/h の桁 (REQ-303。cost_estimate は numeric(10,2) の円。運用で更新)
      etaFactor: 1.5, // NFR-202 (VAJ-5): 推定時間 = 区間の長さ × 係数
      operatorUserIds: '' // 運営者の auth.users.id (カンマ区切り、NUXT_ANALYSIS_OPERATOR_USER_IDS)。NFR-302。管理者ロールが入れば置き換え
    },
    // Vercel Cron / 内部ルートの合言葉 (NUXT_CRON_SECRET。video-upload の purge と共通)
    cronSecret: '',
    public: {
      // ブラウザ側の検査 (REQ-404 / EDGE-001) と同意の既定値 (REQ-002 (4))。上と同じ値
      video: {
        maxBytes: 4 * 1024 ** 3,
        maxDurationMs: 3 * 3600_000,
        partSizeBytes: 32 * 1024 ** 2,
        learningDefaultOn: true
      },
      sentry: {
        dsn: ''
      },
      env: 'development',
      // PostHog (ADR-016)。値は env で注入:
      //   NUXT_PUBLIC_POSTHOG_KEY / NUXT_PUBLIC_POSTHOG_HOST / NUXT_PUBLIC_POSTHOG_EXCLUDE_EMAILS
      // key は publishable な公開鍵 (ブラウザ露出前提) のため secret 扱いしない (Sentry DSN と同思想)。
      // key 空 = 計測 no-op (dev や鍵配布前でも安全)。
      posthog: {
        key: '',
        host: 'https://us.i.posthog.com',
        // 作者・ドッグフーディング用アカウントのメール (カンマ区切り)。
        // 一致ユーザーは送信自体を停止しメトリクスを濁さない (ADR-016 §3)。
        excludeEmails: ''
      }
    }
  },

  // ルートのチャンクが 404 (再ビルド後の古いタブ) になったら自動で再読み込みする。Nuxt 4 の既定値 'automatic' を明示 (VU-6 #271)。
  // 画面の中で手で動的 import する部品 (mediainfo.js) はこの対象外なので、probeVideo が chunk_failed を返して「再読み込みしてください」と案内する
  experimental: {
    emitRouteChunkError: 'automatic'
  },

  // routeRules の '/' prerender は削除 (ADR-010 D6)

  compatibilityDate: '2025-01-15',

  eslint: {
    config: {
      stylistic: {
        commaDangle: 'never',
        braceStyle: '1tbs'
      }
    }
  },

  i18n: {
    locales: [
      { code: 'ja', file: 'ja.json', name: '日本語' },
      { code: 'en', file: 'en.json', name: 'English' }
    ],
    defaultLocale: 'ja',
    strategy: 'no_prefix',
    detectBrowserLanguage: false,
    // @nuxtjs/i18n v10 は langDir を <rootDir>/i18n/ 基準で解決するため
    // 実ファイルは i18n/locales/*.json に配置する (restructureDir 既定 'i18n')
    langDir: 'locales/'
  },

  // @sentry/nuxt v10 では dsn/environment/sampleRate は runtime init オプションのため
  // nuxt.config の sentry キー (build-time 専用) ではなく sentry.client.config.ts 側で設定する。
  // dsn / env は runtimeConfig.public 経由で NUXT_PUBLIC_SENTRY_DSN / NUXT_PUBLIC_ENV から注入 (error-handling.md §8.2/§8.3)
  sentry: {
    // ビルドテレメトリの Sentry への外部送信を無効化 (社内ツール、不要な送信を避ける)
    telemetry: false
  },

  supabase: {
    redirect: false,
    redirectOptions: {
      login: '/login',
      callback: '/confirm',
      exclude: []
    },
    // cookie の secure フラグ: 本番(https)のみ true。
    // ローカル dev は http://localhost のため secure:true だと Safari が Secure クッキーを保存せず、
    // PKCE の code_verifier クッキーが消えて OAuth コード交換が無言で失敗する (Chrome は localhost を例外的に許容)。
    // dev では secure:false にして全ブラウザで OAuth コールバックを成立させる。
    cookieOptions: {
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production'
    },
    types: '~/types/supabase.ts'
  }
})
