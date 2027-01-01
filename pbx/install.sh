#!/usr/bin/env bash
# Своя АТС: установка на чистый сервер с Ubuntu или Debian. Запуск от root:
#
#   bash /opt/interno/pbx/install.sh
#
# Можно запускать повторно: сделанное не портится, пароли в .env не меняются.
# Спрашивает одно — код подключения из CRM (Настройки → Своя АТС).
# Подробно, по шагам: README.md рядом.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

[ "$(id -u)" = 0 ] || die "Запустите от root: sudo bash $0"
. /etc/os-release
case "$ID" in ubuntu|debian) ;; *) die "Нужна Ubuntu или Debian, а здесь: $PRETTY_NAME" ;; esac
[ ! -f "$PBX_DIR/../server/.env" ] || die "Это сервер CRM. Телефонии нужен свой, отдельный сервер"

step "Проверка сервера"
FREE_MB=$(df -Pm "$PBX_DIR" | awk 'NR==2 {print $4}')
RAM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
echo "память: ${RAM_MB} МБ, процессоров: $(nproc), свободно на диске: ${FREE_MB} МБ"
[ "$FREE_MB" -ge 8192 ] || die "Свободно меньше 8 ГБ. Если диск куплен больше, система заняла не весь: напишите в поддержку хостинга «расширьте раздел / на весь диск»"
[ "$FREE_MB" -ge 30720 ] || warn "Места мало для записей: на полгода разговоров нужно 90 ГБ и больше"
if ss -ltnH '( sport = :80 or sport = :443 )' | grep -qv caddy && [ -z "$(docker ps -q --filter name=caddy 2>/dev/null)" ]; then die "Порты 80 и 443 заняты другой программой. Нужен чистый сервер"; fi

step "Обновление системы (несколько минут)"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
# a new server updates itself in its first minutes and holds the lock
apt() { command apt-get -o DPkg::Lock::Timeout=600 "$@"; }
for i in $(seq 40); do apt update -q && break; [ "$i" -lt 40 ] || die "Не получилось обновить список программ. Запустите установщик ещё раз через 10 минут"; echo "Сервер сам ставит обновления, ждём…"; sleep 15; done
apt -yq -o Dpkg::Options::=--force-confold upgrade
apt -yq install ca-certificates curl git ufw fail2ban unattended-upgrades openssl jq
timedatectl set-timezone Asia/Tashkent || true
# the CRM refuses a server whose clock is wrong
timedatectl set-ntp true 2>/dev/null || apt -yq install chrony
echo 'APT::Periodic::Update-Package-Lists "1"; APT::Periodic::Unattended-Upgrade "1";' > /etc/apt/apt.conf.d/20auto-upgrades

if [ "$RAM_MB" -lt 3500 ] && ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  step "Файл подкачки 2 ГБ"
  [ -f /swapfile ] || fallocate -l 2G /swapfile
  chmod 600 /swapfile; mkswap /swapfile >/dev/null; swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-pbx-swap.conf; sysctl -q -p /etc/sysctl.d/99-pbx-swap.conf
fi

step "Docker"
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
systemctl enable --now docker >/dev/null
docker compose version

step "Связь с CRM"
EXTERNAL_IP=$(curl -fsS -4 --max-time 10 https://api.ipify.org 2>/dev/null || true)
LOCAL_IP=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
is_ip "$EXTERNAL_IP" || EXTERNAL_IP=$LOCAL_IP
is_ip "$LOCAL_IP" || die "Не нашёл адрес этого сервера"
touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
NEW_CODE=""
if [ -n "$(env_get CRM_SECRET)" ]; then
  echo "Подключение уже есть: $(env_get CRM_URL)"
  NEW_CODE=$(ask "Вставьте новый код, если получили его в CRM, или просто нажмите Enter: ")
fi
while [ -z "$(env_get CRM_SECRET)" ] || [ -n "$NEW_CODE" ]; do
  CODE=${NEW_CODE:-$(ask "Вставьте код подключения (CRM → Настройки → Своя АТС): ")}
  NEW_CODE=""
  # base64url → JSON
  JSON=$(printf '%s' "$CODE" | tr -d '[:space:]' | tr '_-' '/+' | awk '{ while (length($0) % 4) $0 = $0 "="; print }' | base64 -d 2>/dev/null || true)
  read -r C_URL C_SCHOOL C_SECRET C_PBX < <(printf '%s' "$JSON" | jq -r '[.url, .school, .secret, .pbx] | join(" ")' 2>/dev/null || true) || true
  if [[ "${C_URL:-}" =~ ^https?://[A-Za-z0-9.:-]+$ && "${C_SCHOOL:-}" =~ ^[A-Za-z0-9._-]+$ && "${C_SECRET:-}" =~ ^[A-Za-z0-9_-]{32,}$ ]] && is_host "${C_PBX:-}"; then
    env_set CRM_URL "$C_URL"; env_set CRM_SCHOOL "$C_SCHOOL"; env_set CRM_SECRET "$C_SECRET"; env_set PBX_DOMAIN "$C_PBX"
  else warn "Код не читается. Скопируйте его целиком кнопкой «Скопировать»"; fi
done
env_set EXTERNAL_IP "$EXTERNAL_IP"
env_set LOCAL_IP "$LOCAL_IP"
for key in AMI_SECRET TURN_SECRET; do [ -n "$(env_get $key)" ] || env_set $key "$(openssl rand -hex 32)"; done
DOMAIN=$(env_get PBX_DOMAIN)
echo "CRM: $(env_get CRM_URL)"
echo "Адрес АТС: $DOMAIN"

step "Имя $DOMAIN"
DNS_IP=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1 {print $1}' || true)
if [ "$DNS_IP" = "$EXTERNAL_IP" ]; then echo "$DOMAIN → $EXTERNAL_IP ✓"
else
  warn "$DOMAIN указывает на «${DNS_IP:-ничего}», а этот сервер — $EXTERNAL_IP."
  warn "Добавьте у владельца домена A-запись: $DOMAIN → $EXTERNAL_IP. Установка продолжится,"
  warn "защищённый адрес заработает сам через несколько минут после исправления."
fi

step "Файрвол"
# whatever port the way in is on, it must stay open
for port in $( { echo 22; echo "${SSH_CONNECTION:-}" | awk '{print $4}'; sshd -T 2>/dev/null | sed -n 's/^port //p; s/^listenaddress .*:\([0-9]*\)$/\1/p'; } | grep -x '[0-9]\+' | sort -u); do ufw allow "$port/tcp" >/dev/null; done
for rule in 80/tcp 443/tcp 3478/tcp 3478/udp 10000:10999/udp 11000:11999/udp; do ufw allow "$rule" >/dev/null; done
firewall_operator
ufw --force enable >/dev/null
systemctl enable --now fail2ban >/dev/null
echo "Открыто: вход на сервер, сайт АТС, звук. Порт телефонии 5060 — только адресам оператора"

N=$(calls_now)
if [ "$N" -gt 0 ]; then [ "$(ask "Сейчас идёт разговоров: $N, они могут оборваться. Продолжить? (да/нет) ")" = да ] || exit 0; fi

step "Сборка и запуск (первый раз 10–20 минут, это нормально)"
mkdir -p "$PBX_DIR"/data/{shared,bridge,caddy}
chown -R 2001:2001 "$PBX_DIR"/data/{shared,bridge} # the same user in both images
chmod 700 "$PBX_DIR/data"
compose up -d --build
docker image prune -f >/dev/null

step "Обновления по воскресеньям в 04:10"
cat > /etc/systemd/system/interno-pbx-update.service <<END
[Unit]
Description=Own PBX: weekly update
[Service]
Type=oneshot
Environment=HOME=/root
ExecStart=/bin/bash $PBX_DIR/update.sh
END
cat > /etc/systemd/system/interno-pbx-update.timer <<END
[Unit]
Description=Own PBX: weekly update
[Timer]
OnCalendar=Sun *-*-* 04:10:00 Asia/Tashkent
[Install]
WantedBy=timers.target
END
systemctl daemon-reload
systemctl enable --now interno-pbx-update.timer >/dev/null

bash "$PBX_DIR/check.sh" --wait || true
cat <<END

────────────────────────────────────────────────────────────────────
Установка закончена.

Дальше:
  1. В CRM: Настройки → Своя АТС → «Сервер установлен, проверить».
  2. Когда оператор даст данные:   bash $PBX_DIR/operator.sh
  3. Проверить в любой момент:     bash $PBX_DIR/check.sh
────────────────────────────────────────────────────────────────────
END
[ ! -f /var/run/reboot-required ] || warn "Перезагрузите сервер, когда удобно: reboot. АТС запустится сама"
