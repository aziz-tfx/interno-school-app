# Face terminals (учёт времени): the Caddyfile now also serves
# http://<API_DOMAIN>/api/timeclock/hik/* — for Hikvision firmware that can't
# post over HTTPS. `docker compose up -d` doesn't restart Caddy for a changed
# bind-mounted file, so reload it here (no downtime; a bad config is refused
# and the old one keeps running).
set -euo pipefail
docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
echo "caddy reloaded"
