#!/bin/bash
# Writes the settings that depend on the server (.env) and starts Asterisk.
set -euo pipefail
cp /etc/asterisk.tmpl/* /etc/asterisk/
esc() { printf '%s' "$1" | tr -d '\r\n' | sed 's/\\/\\\\/g; s/;/\\;/g'; } # ";" starts a comment there

{ cat <<END
[general]
icesupport = yes
strictrtp = yes
rtpstart = ${RTP_START:-10000}
rtpend = ${RTP_END:-10999}
END
# only the address of the server itself, not of docker's inner networks
[ -z "${LOCAL_IP:-}" ] || printf 'ice_deny = 0.0.0.0/0\nice_deny = ::/0\nice_permit = %s/32\n' "$LOCAL_IP"
# behind NAT: the browser is told the outside address
if [ -n "${EXTERNAL_IP:-}" ] && [ -n "${LOCAL_IP:-}" ] && [ "$EXTERNAL_IP" != "$LOCAL_IP" ]; then
  # the inner one too: coturn lives on the same server and may not see the outside address
  printf '[ice_host_candidates]\n%s => %s,include_local_address\n' "$LOCAL_IP" "$EXTERNAL_IP"
fi; } > /etc/asterisk/rtp.conf

cat > /etc/asterisk/manager.conf <<END
[general]
enabled = yes
bindaddr = 127.0.0.1
port = 5038
[bridge]
secret = $(esc "${AMI_SECRET:?AMI_SECRET}")
deny = 0.0.0.0/0.0.0.0
permit = 127.0.0.1/255.255.255.255
read = system,call,agent
write = system,call,agent,reporting
writetimeout = 5000
END

# The operator. While TRUNK_HOST is empty there is no SIP port at all
: > /etc/asterisk/pjsip_trunk.conf
if [ -n "${TRUNK_HOST:-}" ]; then
  ips=${TRUNK_IPS:-$TRUNK_HOST}
  {
    printf '[udp]\ntype = transport\nprotocol = udp\nbind = 0.0.0.0:%s\n' "${SIP_PORT:-5060}"
    if [ -n "${EXTERNAL_IP:-}" ] && [ "$EXTERNAL_IP" != "${LOCAL_IP:-$EXTERNAL_IP}" ]; then
      printf 'external_signaling_address = %s\nexternal_media_address = %s\nlocal_net = %s/32\n' "$EXTERNAL_IP" "$EXTERNAL_IP" "$LOCAL_IP"
    fi
    # the second lock after the firewall: only the operator and the browsers' door
    printf '\n[only-operator]\ntype = acl\ndeny = 0.0.0.0/0\npermit = 127.0.0.1\n'
    for ip in ${ips//,/ }; do printf 'permit = %s\n' "$ip"; done
    cat <<END

[trunk]
type = endpoint
transport = udp
context = from-trunk
disallow = all
allow = alaw,ulaw
aors = trunk
direct_media = no
rtp_timeout = 60
allow_transfer = no
allow_subscribe = no
trust_id_inbound = yes
send_pai = yes
END
    [ -z "${TRUNK_USER:-}" ] || printf 'outbound_auth = trunk\nfrom_user = %s\nfrom_domain = %s\n' "$(esc "$TRUNK_USER")" "$TRUNK_HOST"
    printf '\n[trunk]\ntype = aor\ncontact = sip:%s:%s\nqualify_frequency = 60\n' "$TRUNK_HOST" "${TRUNK_PORT:-5060}"
    printf '\n[trunk]\ntype = identify\nendpoint = trunk\n'
    for ip in ${ips//,/ }; do printf 'match = %s\n' "$ip"; done
    if [ -n "${TRUNK_USER:-}" ]; then
      printf '\n[trunk]\ntype = auth\nauth_type = userpass\nusername = %s\npassword = %s\n' "$(esc "$TRUNK_USER")" "$(esc "${TRUNK_PASSWORD:-}")"
      if [ "${TRUNK_REGISTER:-yes}" = yes ]; then
        # no "line": its random mark makes a new address at each start, and operators
        # that allow one connection refuse it until the old one expires
        printf '\n[trunk]\ntype = registration\ntransport = udp\noutbound_auth = trunk\nserver_uri = sip:%s:%s\nclient_uri = sip:%s@%s\ncontact_user = %s\nretry_interval = 30\nforbidden_retry_interval = 300\nexpiration = 600\n' \
          "$TRUNK_HOST" "${TRUNK_PORT:-5060}" "$(esc "$TRUNK_USER")" "$TRUNK_HOST" "$(esc "$TRUNK_USER")"
      fi
    fi
  } > /etc/asterisk/pjsip_trunk.conf
fi
chmod 600 /etc/asterisk/manager.conf /etc/asterisk/pjsip_trunk.conf
mkdir -p /shared/conf /shared/rec /shared/sounds /shared/hold
exec asterisk -f
