#!/usr/bin/env bash
# Обновление АТС:   bash /opt/interno/pbx/update.sh
# Само запускается по воскресеньям в 04:10. Ждёт конца разговоров, но не дольше
# часа: если они всё идут, откладывает обновление. Если новая версия не
# заработала, возвращает прежнюю.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

IMAGES="interno/asterisk interno/pbx-bridge caddy:2-alpine coturn/coturn:4.6-alpine"
before() { echo "interno/previous:$(echo "$1" | tr '/:' '__')"; }
check() { bash "$PBX_DIR/check.sh" --calls "$@"; }
go_back() {
  git checkout -q -B "$BRANCH" "$WAS"
  for i in $IMAGES; do docker image tag "$(before "$i")" "$i" 2>/dev/null || true; done
}

# A function, so that bash has read the whole script before git replaces it
main() {
  [ "$(id -u)" = 0 ] || die "Запустите от root: sudo bash $0"
  cd "$PBX_DIR"
  exec 9>"$PBX_DIR/data/update.lock"; flock -n 9 || die "Обновление уже идёт"

  BRANCH=$(git rev-parse --abbrev-ref HEAD); [ "$BRANCH" != HEAD ] || BRANCH=main
  WAS=$(git rev-parse HEAD)
  # only what worked before can be broken by the new version
  WORKED=yes; check --no-trunk >/dev/null 2>&1 || WORKED=no
  TRUNK=; check >/dev/null 2>&1 || TRUNK=--no-trunk

  step "Новая версия и обновления безопасности"
  for i in $IMAGES; do docker image tag "$i" "$(before "$i")" 2>/dev/null || true; done
  git fetch -q origin "$BRANCH"
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
  git log --oneline -1
  if ! { compose build --pull -q && compose pull -q turn caddy; }; then go_back; die "Не получилось собрать новую версию. Прежняя работает дальше"; fi

  step "Ждём конца разговоров"
  for n in $(seq 120); do
    [ "$(calls_now)" = 0 ] && break
    if [ "$n" = 120 ]; then go_back; warn "Разговоры не заканчиваются, обновление отложено"; exit 0; fi
    sleep 30
  done
  compose up -d
  if check $TRUNK --wait; then docker image prune -f >/dev/null; exit 0; fi
  [ "$WORKED" = yes ] || die "Звонки не работали и до обновления: bash $PBX_DIR/check.sh"

  warn "Новая версия не заработала, возвращаем прежнюю"
  go_back
  compose up -d --force-recreate
  check $TRUNK --wait || true
  exit 1
}
main "$@"
