# 021 reloaded Caddy, but it still served the old Caddyfile: the file is
# bind-mounted on its own, and `git checkout` writes a new file (new inode),
# which a running container never sees. Recreating the container picks up
# the current file (a 1–2 s gap on HTTPS, as with deploy/domain.sh).
set -euo pipefail
docker compose run --rm --no-deps -T --entrypoint caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose up -d --force-recreate caddy
sleep 5
docker compose logs --tail=15 caddy
