#!/bin/bash
# dev-env.sh — ローカルの dev サーバーに秘密を渡す (macOS キーチェーンから。平文のファイルは作らない)
#
# 方針 (feedback_strict_secret_policy): 秘密は .env.* に書かない。シェルの環境変数で渡す。
# 毎回手で貼るのが面倒なので、キーチェーン (service = badkichi-dev-env、account = 変数名) に 1 回入れておき、起動時に読む。
#
#   scripts/harness/dev-env.sh set NUXT_VIDEO_S3_ENDPOINT     # 値を聞かれる (画面に出ない)。既にあれば上書き
#   scripts/harness/dev-env.sh set-all                        # 既知の名前を順に聞く (空 Enter で飛ばす)
#   scripts/harness/dev-env.sh list                           # どの名前が入っているか (値は出さない)
#   scripts/harness/dev-env.sh unset NAME
#   scripts/harness/dev-env.sh run                            # 入っている値を env にして `pnpm dev` (作業ツリー ../badkichi-dev で)
#   scripts/harness/dev-env.sh run pnpm test:integration      # 任意のコマンドでも
#
# 値を表示するコマンドは無い (会話ログや端末の履歴に残さないため)。
set -euo pipefail

SERVICE=badkichi-dev-env
# ローカルの dev サーバーと統合テストが読む名前 (ADR-010 追補、r2-setup.md §4、VAJ-3)。
# NUXT_PUBLIC_* は秘密ではないので .env.development のまま。SUPABASE_DB_PASSWORD はローカルで使わない (feedback_db_password_ci_only)
NAMES=(
  NUXT_SUPABASE_SECRET_KEY
  NUXT_VIDEO_S3_ENDPOINT
  NUXT_VIDEO_S3_BUCKET
  NUXT_VIDEO_S3_ACCESS_KEY_ID
  NUXT_VIDEO_S3_SECRET_ACCESS_KEY
  NUXT_ANALYSIS_CALLBACK_SECRET
  NUXT_ANALYSIS_CALLBACK_BASE_URL
  NUXT_ANALYSIS_PROVIDER_ENDPOINT
  NUXT_ANALYSIS_PROVIDER_API_KEY
  NUXT_ANALYSIS_OPERATOR_USER_IDS
  NUXT_CRON_SECRET
)

has() { security find-generic-password -a "$1" -s "$SERVICE" >/dev/null 2>&1; }
get() { security find-generic-password -a "$1" -s "$SERVICE" -w 2>/dev/null; }

cmd_set() {
  local name="$1" value
  [ -n "$name" ] || { echo "usage: dev-env.sh set NAME" >&2; exit 2; }
  printf '%s の値 (入力は表示されません): ' "$name" >&2
  IFS= read -r -s value; echo >&2
  if [ -z "$value" ]; then echo "空なので入れません: $name" >&2; return 0; fi
  security add-generic-password -a "$name" -s "$SERVICE" -U -w "$value"
  echo "キーチェーンに入れました: $name" >&2
}

cmd_set_all() { for n in "${NAMES[@]}"; do if has "$n"; then printf '%s は既にあります。上書きしますか? [y/N] ' "$n" >&2; read -r a; [ "$a" = "y" ] || continue; fi; cmd_set "$n"; done; }

cmd_list() { for n in "${NAMES[@]}"; do if has "$n"; then echo "  [x] $n"; else echo "  [ ] $n"; fi; done; }

cmd_unset() { security delete-generic-password -a "$1" -s "$SERVICE" >/dev/null && echo "消しました: $1" >&2; }

cmd_run() {
  local missing=()
  for n in "${NAMES[@]}"; do
    if has "$n"; then export "$n"="$(get "$n")"; else missing+=("$n"); fi
  done
  [ ${#missing[@]} -eq 0 ] || echo "キーチェーンに無い (渡さない): ${missing[*]}" >&2
  if [ $# -eq 0 ]; then
    local dev_dir
    dev_dir="$(cd "$(dirname "$0")/../.." && pwd)"
    echo "pnpm dev を起動 ($dev_dir)" >&2
    cd "$dev_dir" && exec pnpm dev
  fi
  exec "$@"
}

case "${1:-}" in
  set) cmd_set "${2:-}" ;;
  set-all) cmd_set_all ;;
  list) cmd_list ;;
  unset) cmd_unset "${2:-}" ;;
  run) shift; cmd_run "$@" ;;
  *) sed -n '2,16p' "$0" >&2; exit 2 ;;
esac
