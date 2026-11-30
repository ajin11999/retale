#!/usr/bin/env bash
# Run a host-side dev command against the retale-dev Compose database.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a
source .env.retale-dev
set +a
export RETALE_SKIP_ROOT_ENV=1 RETALE_DEV_FIXTURE=1 RETALE_AGENT_ALLOW_HTTP=1
export DATABASE_URL="mysql://retale_dev:${RETALE_DEV_DB_PASSWORD}@127.0.0.1:13306/retale_dev"
export RETALE_AGENT_FIXTURE_BASE_URL=http://127.0.0.1:13002/v1
export GRAPHQL_URL=http://127.0.0.1:13000/graphql
export PORT=13000 HOST=127.0.0.1 BODY_SIZE_LIMIT=16M
export RETALE_API_HOST=127.0.0.1
unset TEST_DATABASE_URL
exec "$@"
