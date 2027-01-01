# Asterisk 22 LTS from its source, with only the modules a school needs:
# what is not there can't be attacked.
FROM ubuntu:24.04 AS build
ARG VERSION=22.12.0
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      build-essential ca-certificates git wget bzip2 patch pkg-config xz-utils \
      libedit-dev libjansson-dev libsqlite3-dev libsrtp2-dev libssl-dev libxml2-dev uuid-dev > /dev/null
RUN git -c advice.detachedHead=false clone -q --depth 1 -b "$VERSION" https://github.com/asterisk/asterisk.git /src
WORKDIR /src
RUN ./configure --quiet --with-pjproject-bundled --without-x11 --without-gtk2
# Modules are chosen here; sounds are the school's own, so nothing is downloaded
RUN make menuselect.makeopts > /dev/null \
 && for c in ADDONS APPS AGIS BRIDGES CDR CEL CHANNELS CODECS FORMATS FUNCS PBX RES TESTS UTILS CORE_SOUNDS MOH EXTRA_SOUNDS; do \
      menuselect/menuselect --disable-category MENUSELECT_$c menuselect.makeopts; done \
 && menuselect/menuselect --disable BUILD_NATIVE \
      --enable app_chanspy --enable app_dial --enable app_exec --enable app_mixmonitor --enable app_playback --enable app_queue --enable app_read \
      --enable app_record --enable app_stack --enable app_verbose --enable app_waitforsilence \
      --enable bridge_builtin_features --enable bridge_builtin_interval_features --enable bridge_holding --enable bridge_native_rtp \
      --enable bridge_simple --enable bridge_softmix --enable chan_bridge_media --enable chan_pjsip \
      --enable codec_alaw --enable codec_ulaw --enable codec_resample --enable codec_a_mu \
      --enable format_pcm --enable format_sln --enable format_wav \
      --enable func_callerid --enable func_channel --enable func_cut --enable func_db --enable func_dialplan --enable func_global \
      --enable func_groupcount --enable func_logic --enable func_math --enable func_strings --enable func_timeout \
      --enable func_volume --enable func_pjsip_endpoint --enable func_pjsip_contact --enable func_pjsip_aor \
      --enable func_periodic_hook --enable func_uuid \
      --enable pbx_config --enable res_agi --enable res_crypto --enable res_http_websocket --enable res_musiconhold --enable res_clioriginate \
      --enable res_rtp_asterisk --enable res_srtp --enable res_sorcery_astdb --enable res_sorcery_config --enable res_sorcery_memory \
      --enable res_sorcery_memory_cache --enable res_timing_timerfd --enable res_security_log --enable res_manager_devicestate --enable res_pjproject --enable res_mutestream \
      --enable res_pjsip --enable res_pjsip_acl --enable res_pjsip_authenticator_digest --enable res_pjsip_caller_id --enable res_pjsip_dtmf_info \
      --enable res_pjsip_endpoint_identifier_ip --enable res_pjsip_endpoint_identifier_user --enable res_pjsip_header_funcs --enable res_pjsip_logger \
      --enable res_pjsip_nat --enable res_pjsip_outbound_authenticator_digest --enable res_pjsip_outbound_registration --enable res_pjsip_path \
      --enable res_pjsip_pubsub --enable res_pjsip_refer --enable res_pjsip_registrar --enable res_pjsip_rfc3326 --enable res_pjsip_sdp_rtp \
      --enable res_pjsip_session --enable res_pjsip_transport_websocket \
      menuselect.makeopts
RUN make -s -j"$(nproc)" > /tmp/make.log 2>&1 || { tail -40 /tmp/make.log; exit 1; }
RUN make -s install DESTDIR=/out > /dev/null 2>&1 && rm -rf /out/usr/include /out/usr/share/man /out/var/run /out/etc/asterisk

FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      ca-certificates libedit2 libjansson4 libsqlite3-0 libsrtp2-1 libssl3t64 libxml2 libuuid1 tzdata > /dev/null \
 && rm -rf /var/lib/apt/lists/* && useradd -r -u 2001 -d /var/lib/asterisk asterisk
COPY --from=build /out/ /
COPY conf/ /etc/asterisk.tmpl/
COPY start.sh /start.sh
RUN ldconfig && chmod +x /start.sh && mkdir -p /etc/asterisk /var/lib/asterisk /var/spool/asterisk /run/asterisk /var/log/asterisk /shared \
 && chown -R asterisk /etc/asterisk /var/lib/asterisk /var/spool/asterisk /run/asterisk /var/log/asterisk /shared
ENV TZ=Asia/Tashkent
USER asterisk
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD asterisk -rx 'core show uptime' | grep -q uptime
CMD ["/start.sh"]
