#!/usr/bin/env bash
set -euo pipefail

CONFIG_DIR="/data/config"
SSL_DIR="/data/ssl"
LOGS_DIR="/data/logs"

ROUTER="${ROUTER-root@10.1.1.7}"
IFACE="${IFACE:-mon0}"
SDR_SOURCE="${SDR_SOURCE-rtl433-0:name=rtl433}"
KISMET_PORT="${KISMET_PORT:-2501}"
PANEL_HOST="${PANEL_HOST:-0.0.0.0}"
PANEL_PORT="${PANEL_PORT:-8443}"
SSL_CN="${SSL_CN:-kismet.local}"
ENABLE_SSL="${ENABLE_SSL:-true}"
SSL_CERT_FILE="${SSL_CERT_FILE:-}"
SSL_KEY_FILE="${SSL_KEY_FILE:-}"
HOST_UID="${HOST_UID:-1000}"
HOST_GID="${HOST_GID:-1000}"

fix_owner() {
    chown "${HOST_UID}:${HOST_GID}" "$@" 2>/dev/null || true
}

mkdir -p "${CONFIG_DIR}/ssh" "${SSL_DIR}" "${LOGS_DIR}" /root/.kismet

# 1. Certificado SSL editable (usa el indicado, detecta *.crt/*.pem o genera autofirmado)
CERT_PATH=""
KEY_PATH=""
if [[ "${ENABLE_SSL}" == "true" ]]; then
    if [[ -n "${SSL_CERT_FILE}" && -f "${SSL_DIR}/${SSL_CERT_FILE}" ]]; then
        CERT_PATH="${SSL_DIR}/${SSL_CERT_FILE}"
    elif [[ -f "${SSL_DIR}/cert.pem" ]]; then
        CERT_PATH="${SSL_DIR}/cert.pem"
    else
        CERT_PATH="$(find "${SSL_DIR}" -maxdepth 1 -type f \( -name '*.crt' -o -name '*.pem' \) ! -name '*key*' | head -n 1 || true)"
    fi

    if [[ -n "${SSL_KEY_FILE}" && -f "${SSL_DIR}/${SSL_KEY_FILE}" ]]; then
        KEY_PATH="${SSL_DIR}/${SSL_KEY_FILE}"
    elif [[ -f "${SSL_DIR}/key.pem" ]]; then
        KEY_PATH="${SSL_DIR}/key.pem"
    else
        KEY_PATH="$(find "${SSL_DIR}" -maxdepth 1 -type f \( -name '*.key' -o -name '*key*.pem' \) | head -n 1 || true)"
    fi

    if [[ -z "${CERT_PATH}" || -z "${KEY_PATH}" ]]; then
        CERT_PATH="${SSL_DIR}/cert.pem"
        KEY_PATH="${SSL_DIR}/key.pem"
        echo "[init] Generando certificado SSL autofirmado en ${SSL_DIR}..."
        openssl req -x509 -newkey rsa:2048 -nodes \
            -keyout "${KEY_PATH}" \
            -out "${CERT_PATH}" \
            -days 3650 \
            -subj "/CN=${SSL_CN}" \
            -addext "subjectAltName=DNS:localhost,DNS:${SSL_CN},IP:127.0.0.1" \
            >/dev/null 2>&1
        chmod 600 "${KEY_PATH}"
        chmod 644 "${CERT_PATH}"
        fix_owner "${KEY_PATH}" "${CERT_PATH}"
    else
        echo "[ssl] Usando certificado: ${CERT_PATH} y clave: ${KEY_PATH}"
    fi
fi

# 2. Credenciales HTTP de Kismet (editable en datos/config/kismet_httpd.conf)
if [[ ! -f "${CONFIG_DIR}/kismet_httpd.conf" ]]; then
    USER_VAL="${KISMET_USER:-kismet}"
    PASS_VAL="${KISMET_PASS:-$(openssl rand -hex 12)}"
    cat > "${CONFIG_DIR}/kismet_httpd.conf" <<EOF
# Credenciales de acceso a Kismet (editable por el usuario)
httpd_username=${USER_VAL}
httpd_password=${PASS_VAL}
EOF
    chmod 600 "${CONFIG_DIR}/kismet_httpd.conf"
    fix_owner "${CONFIG_DIR}/kismet_httpd.conf"
    echo "[init] Creado ${CONFIG_DIR}/kismet_httpd.conf (usuario: ${USER_VAL})"
fi

# 3. Configuración principal editable de Kismet (datos/config/kismet_site.conf)
if [[ ! -f "${CONFIG_DIR}/kismet_site.conf" ]]; then
    cat > "${CONFIG_DIR}/kismet_site.conf" <<EOF
# Configuración editable de Kismet (datos/config/kismet_site.conf)
gps=gpsd:host=localhost,port=2947
httpd_port=${KISMET_PORT}
httpd_ssl=${ENABLE_SSL}
httpd_ssl_cert=${SSL_DIR}/cert.pem
httpd_ssl_key=${SSL_DIR}/key.pem
log_prefix=${LOGS_DIR}
EOF
    fix_owner "${CONFIG_DIR}/kismet_site.conf"
    echo "[init] Creado ${CONFIG_DIR}/kismet_site.conf"
fi

ln -sf "${CONFIG_DIR}/kismet_site.conf" /etc/kismet/kismet_site.conf
ln -sf "${CONFIG_DIR}/kismet_httpd.conf" /root/.kismet/kismet_httpd.conf

# 4. Preparar llaves SSH con permisos seguros (soporta datos/config/ssh o /ssh-host)
SSH_WORK="/tmp/ssh-keys"
mkdir -p "${SSH_WORK}"
chmod 700 "${SSH_WORK}"
if [[ -d /ssh-host ]]; then
    cp -r /ssh-host/* "${SSH_WORK}/" 2>/dev/null || true
fi
if [[ -d "${CONFIG_DIR}/ssh" ]]; then
    cp -r "${CONFIG_DIR}/ssh/"* "${SSH_WORK}/" 2>/dev/null || true
fi
find "${SSH_WORK}" -type f -exec chmod 600 {} + 2>/dev/null || true
find "${SSH_WORK}" -type f -name '*.pub' -exec chmod 644 {} + 2>/dev/null || true

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="${SSH_WORK}/known_hosts" -o ServerAliveInterval=15)
for keyfile in "${SSH_WORK}"/id_*; do
    if [[ -f "${keyfile}" && "${keyfile}" != *.pub ]]; then
        SSH_OPTS+=(-i "${keyfile}")
    fi
done

FIFO="/tmp/kismet-${IFACE}.pcap"
HOP_PID=""
CAP_PID=""
SDR_PID=""
PANEL_PID=""
KISMET_PID=""

cleanup() {
    echo ""
    echo "[stop] Deteniendo Kismet, Panel Footstrap y captura remota..."
    [[ -n "${SDR_PID}" ]] && kill "${SDR_PID}" 2>/dev/null || true
    [[ -n "${KISMET_PID}" ]] && kill -INT "${KISMET_PID}" 2>/dev/null || true
    [[ -n "${PANEL_PID}" ]] && kill "${PANEL_PID}" 2>/dev/null || true
    [[ -n "${HOP_PID}" ]] && kill "${HOP_PID}" 2>/dev/null || true
    [[ -n "${CAP_PID}" ]] && kill "${CAP_PID}" 2>/dev/null || true
    if [[ -n "${ROUTER}" ]]; then
        ssh "${SSH_OPTS[@]}" -o ConnectTimeout=3 "${ROUTER}" "pkill -f 'tcpdump -i ${IFACE}' 2>/dev/null || true" 2>/dev/null || true
    fi
    rm -f "${FIFO}"
    wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 5. Fuentes de captura para Kismet
KISMET_SOURCES=()

if [[ -n "${ROUTER}" ]]; then
    rm -f "${FIFO}"
    mkfifo "${FIFO}"
    echo "[ssh] Conectando a ${ROUTER} (interfaz ${IFACE})..."
    if ssh "${SSH_OPTS[@]}" -o ConnectTimeout=5 "${ROUTER}" "ip link set ${IFACE} up"; then
        ssh "${SSH_OPTS[@]}" "${ROUTER}" \
            "while true; do for ch in 1 6 11 2 7 12 3 8 13 4 9 5 10; do iw dev ${IFACE} set channel \$ch 2>/dev/null; sleep 1; done; done" \
            >/dev/null 2>&1 &
        HOP_PID=$!

        (
            while [[ -p "${FIFO}" ]]; do
                ssh "${SSH_OPTS[@]}" "${ROUTER}" "tcpdump -i ${IFACE} -U -s 0 -w -" > "${FIFO}" 2>/dev/null || sleep 2
            done
        ) &
        CAP_PID=$!

        KISMET_SOURCES+=(-c "${FIFO}:type=pcapfile,name=openwrt-${IFACE}")
    else
        echo "[aviso] No se pudo conectar por SSH a ${ROUTER}; continuando sin captura remota."
        rm -f "${FIFO}"
    fi
fi

# 6. Iniciar Panel Footstrap (HTTPS si ENABLE_SSL=true, conectado a Kismet local por HTTP)
PANEL_SCHEME="http"
PANEL_SSL_ENV=()
if [[ "${ENABLE_SSL}" == "true" ]]; then
    PANEL_SCHEME="https"
    PANEL_SSL_ENV=(SSL_CERT="${CERT_PATH}" SSL_KEY="${KEY_PATH}")
fi

env \
    KISMET_URL="http://127.0.0.1:${KISMET_PORT}" \
    KISMET_HTTPD_CONF="${CONFIG_DIR}/kismet_httpd.conf" \
    DB_PATH="${LOGS_DIR}/dispositivos.db" \
    PANEL_HOST="${PANEL_HOST}" \
    PANEL_PORT="${PANEL_PORT}" \
    "${PANEL_SSL_ENV[@]}" \
    python3 /app/kismet-panel/server.py &
PANEL_PID=$!

# 7. Iniciar Kismet
echo "[kismet] Iniciando Kismet..."
echo "[urls]   Panel Footstrap: ${PANEL_SCHEME}://127.0.0.1:${PANEL_PORT}"
echo "[urls]   Kismet original: http://127.0.0.1:${KISMET_PORT}"

kismet \
    --no-ncurses \
    -t openwrt \
    -p "${LOGS_DIR}" \
    "${KISMET_SOURCES[@]}" &
KISMET_PID=$!

# 8. Conectar fuente SDR rtl433 vía remote capture local (evita fallo de IPC en Docker)
if [[ -n "${SDR_SOURCE}" && -x /usr/bin/kismet_cap_sdr_rtl433 ]]; then
    (
        sleep 3
        exec /usr/bin/kismet_cap_sdr_rtl433 --tcp --connect=127.0.0.1:3501 --source="${SDR_SOURCE}"
    ) &
    SDR_PID=$!
fi

wait "${KISMET_PID}"
