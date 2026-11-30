#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
set -o noclobber
{
  for key in RETALE_DEV_DB_PASSWORD RETALE_DEV_DB_ROOT_PASSWORD JWT_SIGNING_KEY TWO_FACTOR_ENC_KEY RETALE_AGENT_FIXTURE_KEY RETALE_DEV_LOGIN_PASSWORD; do
    printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
  done
} > .env.retale-dev
