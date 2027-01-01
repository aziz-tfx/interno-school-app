#!/usr/bin/env bash
# Подключение оператора связи (SIP-транк). Спрашивает то, что дал оператор,
# открывает ему порт и перезапускает телефонию:
#
#   bash /opt/interno/pbx/operator.sh          # подключить или изменить
#   bash /opt/interno/pbx/operator.sh --off    # отключить
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
[ "$(id -u)" = 0 ] || die "Запустите от root: sudo bash $0"
[ -n "$(env_get CRM_SECRET)" ] || die "Сначала установите АТС: bash $PBX_DIR/install.sh"

N=$(calls_now)
if [ "$N" -gt 0 ]; then [ "$(ask "Сейчас идёт разговоров: $N, они оборвутся. Продолжить? (да/нет) ")" = да ] || exit 0; fi

if [ "${1:-}" = --off ]; then
  for key in TRUNK_HOST TRUNK_IPS TRUNK_USER TRUNK_PASSWORD; do env_set $key ""; done
else
  echo "Нажмите Enter, чтобы оставить значение в скобках."
  while :; do
    HOST=$(ask "Адрес сервера оператора (SIP-сервер) [$(env_get TRUNK_HOST)]: "); HOST=${HOST:-$(env_get TRUNK_HOST)}
    is_host "$HOST" && break; warn "Нужен адрес, например sip.operator.uz или 203.0.113.5"
  done
  while :; do
    PORT=$(ask "Порт [$(env_get TRUNK_PORT | grep . || echo 5060)]: "); PORT=${PORT:-$(env_get TRUNK_PORT | grep . || echo 5060)}
    [[ "$PORT" =~ ^[0-9]{2,5}$ ]] && break; warn "Порт — число"
  done
  USER_=$(ask "Логин. Если оператор узнаёт вас по адресу сервера и логина не дал — введите «нет» [$(env_get TRUNK_USER)]: "); USER_=${USER_:-$(env_get TRUNK_USER)}
  if [ "$USER_" = нет ] || [ -z "$USER_" ]; then USER_=""; PASS=""; REG=no
  else
    read -rsp "Пароль (не показывается; Enter — прежний): " PASS </dev/tty; echo
    PASS=${PASS:-$(env_get TRUNK_PASSWORD)}; REG=yes
  fi
  # the addresses voice and calls come from; the operator may name several
  GUESS=$(is_ip "$HOST" && echo "$HOST" || getent ahostsv4 "$HOST" | awk '{print $1}' | sort -u | paste -sd, - || true)
  [ -n "$GUESS" ] || warn "Имя $HOST не находится в интернете. Проверьте, нет ли в нём ошибки"
  [ "$HOST" = "$(env_get TRUNK_HOST)" ] && [ -n "$(env_get TRUNK_IPS)" ] && GUESS=$(env_get TRUNK_IPS)
  while :; do
    IPS=$(ask "IP-адреса, с которых оператор присылает звонки, через запятую [$GUESS]: " | tr -d ' '); IPS=${IPS:-$GUESS}
    OK=yes; [ -n "$IPS" ] || OK=no; for ip in ${IPS//,/ }; do is_ip "${ip%/[0-9]*}" || OK=no; done
    [ "$OK" = yes ] && break; warn "Нужны адреса вида 203.0.113.5"
  done
  while :; do
    FORMAT=$(ask "Как набирать номер: 998 (998901234567), +998 или 9 (901234567) [$(env_get TRUNK_FORMAT | grep . || echo 998)]: "); FORMAT=${FORMAT:-$(env_get TRUNK_FORMAT | grep . || echo 998)}
    case "$FORMAT" in 998|+998|9) break ;; *) warn "Введите 998, +998 или 9" ;; esac
  done
  env_ok TRUNK_USER "$USER_"; env_ok TRUNK_PASSWORD "$PASS" # before anything is written
  env_set TRUNK_HOST "$HOST"; env_set TRUNK_PORT "$PORT"; env_set TRUNK_IPS "$IPS"; env_set TRUNK_USER "$USER_"
  env_set TRUNK_PASSWORD "$PASS"; env_set TRUNK_REGISTER "$REG"; env_set TRUNK_FORMAT "$FORMAT"
fi
firewall_operator
compose up -d
bash "$PBX_DIR/check.sh" --wait
