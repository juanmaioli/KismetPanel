#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROUTER="${ROUTER:-root@10.1.1.7}"
IFACE="${IFACE:-mon0}"
SDR_SOURCE="${SDR_SOURCE:-rtl433-0:type=rtl433,name=rtl433}"
FIFO="/tmp/kismet-${IFACE}.pcap"
LOG_DIR="${HOME}/.kismet/logs"
PANEL_PORT="${PANEL_PORT:-8085}"

mkdir -p "${LOG_DIR}"

cleanup() {
    echo ""
    echo "Deteniendo Kismet, panel web y captura remota..."
    [[ -n "${PANEL_PID:-}" ]] && kill "${PANEL_PID}" 2>/dev/null || true
    [[ -n "${HOP_PID:-}" ]] && kill "${HOP_PID}" 2>/dev/null || true
    [[ -n "${CAP_PID:-}" ]] && kill "${CAP_PID}" 2>/dev/null || true
    ssh -o BatchMode=yes -o ConnectTimeout=3 "${ROUTER}" "pkill -f 'tcpdump -i ${IFACE}' 2>/dev/null || true" 2>/dev/null || true
    rm -f "${FIFO}"
}
trap cleanup EXIT INT TERM

rm -f "${FIFO}"
mkfifo "${FIFO}"

# Asegurar que la interfaz monitor esté levantada
ssh -o BatchMode=yes -o ConnectTimeout=5 "${ROUTER}" "ip link set ${IFACE} up"

# Salto de canales 2.4 GHz (1..13) en una única sesión SSH
ssh -o BatchMode=yes -o ServerAliveInterval=15 "${ROUTER}" \
    "while true; do for ch in 1 6 11 2 7 12 3 8 13 4 9 5 10; do iw dev ${IFACE} set channel \$ch 2>/dev/null; sleep 1; done; done" \
    >/dev/null 2>&1 &
HOP_PID=$!

# Streaming pcap desde el router hacia el FIFO (se reconecta si se corta)
(
    while [[ -p "${FIFO}" ]]; do
        ssh -o BatchMode=yes -o ServerAliveInterval=15 "${ROUTER}" "tcpdump -i ${IFACE} -U -s 0 -w -" > "${FIFO}" 2>/dev/null || sleep 1
    done
) &
CAP_PID=$!

# Iniciar Panel Web Footstrap en segundo plano
if [[ -f "${SCRIPT_DIR}/panel/server.py" ]]; then
    PANEL_PORT="${PANEL_PORT}" python3 "${SCRIPT_DIR}/panel/server.py" >/dev/null 2>&1 &
    PANEL_PID=$!
fi

KISMET_SOURCES=(-c "${FIFO}:type=pcapfile,name=openwrt-${IFACE}")
if [[ -n "${SDR_SOURCE}" ]]; then
    KISMET_SOURCES+=(-c "${SDR_SOURCE}")
fi

echo "Iniciando Kismet con fuente remota ${ROUTER} (${IFACE}) y SDR (${SDR_SOURCE:-desactivado})..."
echo "Panel Footstrap: http://127.0.0.1:${PANEL_PORT}"
echo "Kismet original: http://localhost:2501"
kismet \
    --no-ncurses \
    -t openwrt \
    -p "${LOG_DIR}" \
    "${KISMET_SOURCES[@]}"
