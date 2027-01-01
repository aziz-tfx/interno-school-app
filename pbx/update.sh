#!/usr/bin/env bash
# Обновление АТС:   bash /opt/interno/pbx/update.sh
# Само запускается по воскресеньям в 04:10. Ждёт, пока закончатся разговоры;
# если новая версия не заработала, возвращает прежнюю.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# A function, so that bash has read the whole script before git replaces it
main() {
  [ "$(id -u)" = 0 ] || die "Запустите от root: sudo bash $0"
  cd "$PBX_DIR"
  exec 9>"$PBX_DIR/data/update.lock"; flock -n 9 || die "Обновление уже идёт"

  BRANCH=$(git rev-parse --abbrev-ref HEAD); [ "$BRANCH" != HEAD ] || BRANCH=main
  WAS=$(git rev-parse HEAD)
  # only what worked before can be broken by the new version
  if bash "$PBX_DIR/check.sh" --calls >/dev/null 2>&1; then WORKED=yes; else WORKED=no; fi
  step "Новая версия и обновления безопасности"
  git fetch -q origin "$BRANCH"
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
  git log --oneline -1
  IMAGES="interno/asterisk interno/pbx-bridge"
  for i in $IMAGES; do docker image tag "$i" "$i:previous" 2>/dev/null || true; done
  compose build --pull -q
  compose pull -q turn caddy

  step "Ждём конца разговоров"
  for _ in $(seq 120); do [ "$(calls_now)" = 0 ] && break; sleep 30; done
  compose up -d
  if bash "$PBX_DIR/check.sh" --calls --wait; then docker image prune -f >/dev/null; exit 0; fi
  [ "$WORKED" = yes ] || die "Звонки не работали и до обновления: bash $PBX_DIR/check.sh"

  warn "Новая версия не заработала, возвращаем прежнюю"
  git checkout -q -B "$BRANCH" "$WAS"
  for i in $IMAGES; do docker image tag "$i:previous" "$i" 2>/dev/null || true; done
  compose up -d --force-recreate
  bash "$PBX_DIR/check.sh" --calls --wait || true
  exit 1
}
main "$@"
