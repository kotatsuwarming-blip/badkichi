#!/usr/bin/env bash
# GitHub App (badkichi-loop) の installation token を発行して標準出力に 1 行で出す。
#
# 実行係 (/next-task, /refill-queue) が gh を使うときの身元。人のアカウントの権限 (管理者、
# ルールセットの bypass) を使わないための仕組み (ADR-003 追補 2026-12-16 作者の操作 1)。
#
# 秘密鍵は macOS のキーチェーンにだけ置く (リポジトリにも .env にも書かない):
#   security add-generic-password -a badkichi-loop -s badkichi-gh-app-key -U -w "$(cat <pem>)"
# 発行したトークン (1 時間有効) もキーチェーンに置いて使い回す (badkichi-gh-app-token)。
# 残り 5 分を切ったら作り直す。
#
# 環境変数で上書きできる: BADKICHI_GH_APP_ID, BADKICHI_GH_REPO
set -euo pipefail

APP_ID="${BADKICHI_GH_APP_ID:-6263941}"
REPO="${BADKICHI_GH_REPO:-kotatsuwarming-blip/badkichi}"
KC_ACCOUNT="badkichi-loop"
KC_KEY_SERVICE="badkichi-gh-app-key"
KC_TOKEN_SERVICE="badkichi-gh-app-token"
API="https://api.github.com"

now=$(date +%s)

# 1. キャッシュ ("<exp>:<token>")。残り 300 秒以上ならそのまま使う
cached=$(security find-generic-password -a "$KC_ACCOUNT" -s "$KC_TOKEN_SERVICE" -w 2>/dev/null || true)
if [ -n "$cached" ]; then
  exp="${cached%%:*}"
  tok="${cached#*:}"
  case "$exp" in
    ''|*[!0-9]*) ;;
    *) if [ "$((exp - now))" -gt 300 ]; then printf '%s\n' "$tok"; exit 0; fi ;;
  esac
fi

# 2. 秘密鍵 (複数行なので security が 16 進で返す。そのときは戻す)
pem=$(security find-generic-password -a "$KC_ACCOUNT" -s "$KC_KEY_SERVICE" -w)
case "$pem" in
  -----BEGIN*) ;;
  *) pem=$(printf '%s' "$pem" | xxd -r -p) ;;
esac
[ -n "$pem" ] || { echo "gh-app-token: 秘密鍵がキーチェーンにありません ($KC_KEY_SERVICE)" >&2; exit 1; }

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# 3. App の JWT (RS256、有効 9 分、時計のずれ 60 秒を見込む)
header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
payload=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' "$((now - 60))" "$((now + 540))" "$APP_ID" | b64url)
sig=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -sign <(printf '%s\n' "$pem") | b64url)
jwt="$header.$payload.$sig"
unset pem

api() {
  curl -sS -f -H "Authorization: Bearer $jwt" -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" "$@"
}

# 4. このリポジトリへの installation を引いて token を発行
inst=$(api "$API/repos/$REPO/installation" | jq -r '.id')
[ -n "$inst" ] && [ "$inst" != "null" ] || { echo "gh-app-token: App が $REPO にインストールされていません" >&2; exit 1; }
resp=$(api -X POST "$API/app/installations/$inst/access_tokens")
tok=$(printf '%s' "$resp" | jq -r '.token')
exp_iso=$(printf '%s' "$resp" | jq -r '.expires_at')
[ -n "$tok" ] && [ "$tok" != "null" ] || { echo "gh-app-token: token の発行に失敗" >&2; exit 1; }

# expires_at は "2026-12-18T01:23:45Z"。date -j -f で epoch に (macOS)
exp=$(TZ=UTC date -j -f '%Y-%m-%dT%H:%M:%SZ' "$exp_iso" +%s 2>/dev/null || echo "$((now + 3600))")

security add-generic-password -a "$KC_ACCOUNT" -s "$KC_TOKEN_SERVICE" -U -w "$exp:$tok" >/dev/null
printf '%s\n' "$tok"
