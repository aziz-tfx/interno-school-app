#!/usr/bin/env bash
# Всё ли в порядке с АТС:   bash /opt/interno/pbx/check.sh
# Только звонки, без CRM:   bash /opt/interno/pbx/check.sh --calls
# Журналы:                  bash /opt/interno/pbx/check.sh --logs
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
if [ "${1:-}" = --logs ]; then compose logs --tail=60; exit; fi

step "Состояние АТС"
BAD=0
for s in asterisk bridge turn caddy; do
  [ "$(compose ps --status running --services 2>/dev/null | grep -cx "$s" || true)" = 1 ] || { warn "Не запущено: $s"; BAD=1; }
done
# after a start it takes up to a minute for everything to connect
TRIES=1; ONLY=
for a in "$@"; do case "$a" in --wait) TRIES=20 ;; --calls|--no-trunk) ONLY="$ONLY $a" ;; esac; done
for i in $(seq "$TRIES"); do
  if OUT=$(compose exec -T bridge node src/check.js $ONLY 2>&1); then OK=yes; break; else OK=no; fi
  [ "$i" = "$TRIES" ] || sleep 3
done
echo "$OUT"
[ "$OK" = yes ] && [ "$BAD" = 0 ] && { printf '\n✅ Всё работает\n'; exit 0; }
printf '\nЧто делать, если что-то не так, написано в README.md, раздел «Если не работает».\n'
exit 1
