#!/usr/bin/env python3
"""Servidor web, proxy liviano y persistencia SQLite para el Panel Kismet."""

import base64
import gzip
import json
import mimetypes
import os
import shutil
import sqlite3
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

KISMET_URL = os.environ.get("KISMET_URL", "http://127.0.0.1:2501").rstrip("/")
KISMET_HTTPD_CONF = os.environ.get("KISMET_HTTPD_CONF", "")
KISMET_INSECURE_SSL = os.environ.get("KISMET_INSECURE_SSL", "1") == "1"
HOST = os.environ.get("PANEL_HOST", "127.0.0.1")
PORT = int(os.environ.get("PANEL_PORT", "8085"))
SSL_CERT = os.environ.get("SSL_CERT", "")
SSL_KEY = os.environ.get("SSL_KEY", "")
DB_PATH = Path(os.environ.get("DB_PATH", str(BASE_DIR / "dispositivos.db")))
LOGS_DIR = Path(os.environ.get("LOGS_DIR", str(DB_PATH.parent))).resolve()
ONLINE_TTL = int(os.environ.get("ONLINE_TTL", "120"))
SYNC_INTERVAL = int(os.environ.get("SYNC_INTERVAL", "10"))

DB_LOCK = threading.Lock()


# =============================================================================
# Base de datos SQLite (persistencia histórica + estado Online/Offline)
# =============================================================================

def db_connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    return conn


def init_db():
    """Crea la tabla si no existe y marca todos los equipos guardados como Offline."""
    with DB_LOCK:
        with db_connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS dispositivos (
                    mac TEXT PRIMARY KEY,
                    device_key TEXT NOT NULL DEFAULT '',
                    name TEXT NOT NULL DEFAULT '(Oculta)',
                    type TEXT NOT NULL DEFAULT 'Desconocido',
                    phy TEXT NOT NULL DEFAULT '',
                    is_sdr INTEGER NOT NULL DEFAULT 0,
                    manuf TEXT NOT NULL DEFAULT 'Desconocido',
                    crypt TEXT NOT NULL DEFAULT 'Sin cifrado',
                    channel TEXT NOT NULL DEFAULT '',
                    freq INTEGER NOT NULL DEFAULT 0,
                    signal INTEGER,
                    signal_max INTEGER,
                    signal_min INTEGER,
                    packets INTEGER NOT NULL DEFAULT 0,
                    datasize INTEGER NOT NULL DEFAULT 0,
                    clients_count INTEGER NOT NULL DEFAULT 0,
                    last_bssid TEXT NOT NULL DEFAULT '',
                    probed_json TEXT NOT NULL DEFAULT '[]',
                    first_time INTEGER NOT NULL DEFAULT 0,
                    last_time INTEGER NOT NULL DEFAULT 0,
                    times_seen INTEGER NOT NULL DEFAULT 1,
                    online INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            # Al iniciar el servidor, todos los equipos históricos arrancan Offline
            conn.execute("UPDATE dispositivos SET online = 0")
            conn.commit()


def _better_name(existing: str, incoming: str, mac: str) -> str:
    """Evita pisar un nombre/SSID real con '(Oculta)' o con la propia MAC."""
    def is_generic(n: str) -> bool:
        return not n or n == "(Oculta)" or n.upper() == mac.upper()

    if not is_generic(incoming):
        return incoming
    if not is_generic(existing):
        return existing
    return incoming or existing or "(Oculta)"


def sync_devices_to_db(kismet_devices: list, now: int):
    """Inserta o actualiza los dispositivos vistos por Kismet y actualiza Online/Offline."""
    seen_online_macs = set()

    with DB_LOCK:
        with db_connect() as conn:
            existing_rows = {
                r["mac"]: r
                for r in conn.execute(
                    "SELECT mac, name, manuf, crypt, channel, freq, signal_max, signal_min, "
                    "packets, datasize, probed_json, first_time, last_time, times_seen FROM dispositivos"
                ).fetchall()
            }

            for dev in kismet_devices:
                mac = (dev["mac"] or dev["key"] or "").upper().strip()
                if not mac:
                    continue

                is_online = 1 if (dev["last_time"] and (now - dev["last_time"]) <= ONLINE_TTL) else 0
                if is_online:
                    seen_online_macs.add(mac)

                prev = existing_rows.get(mac)
                if prev:
                    name = _better_name(prev["name"], dev["name"], mac)
                    manuf = dev["manuf"] if dev["manuf"] and dev["manuf"] != "Unknown" else prev["manuf"]
                    crypt = dev["crypt"] or prev["crypt"]
                    channel = dev["channel"] or prev["channel"]
                    freq = dev["freq"] or prev["freq"]

                    sig_vals_max = [v for v in (prev["signal_max"], dev["signal_max"], dev["signal"]) if v is not None]
                    sig_vals_min = [v for v in (prev["signal_min"], dev["signal_min"], dev["signal"]) if v is not None]
                    signal_max = max(sig_vals_max) if sig_vals_max else None
                    signal_min = min(sig_vals_min) if sig_vals_min else None

                    first_candidates = [t for t in (prev["first_time"], dev["first_time"]) if t and t > 0]
                    first_time = min(first_candidates) if first_candidates else now
                    last_time = max(prev["last_time"] or 0, dev["last_time"] or 0)
                    packets = max(prev["packets"] or 0, dev["packets"] or 0)
                    datasize = max(prev["datasize"] or 0, dev["datasize"] or 0)

                    try:
                        prev_probed = json.loads(prev["probed_json"] or "[]")
                    except Exception:
                        prev_probed = []
                    merged_probed = list(dict.fromkeys([*prev_probed, *(dev.get("probed") or [])]))[:25]

                    conn.execute(
                        """
                        UPDATE dispositivos SET
                            device_key = ?,
                            name = ?,
                            type = ?,
                            phy = ?,
                            is_sdr = ?,
                            manuf = ?,
                            crypt = ?,
                            channel = ?,
                            freq = ?,
                            signal = COALESCE(?, signal),
                            signal_max = ?,
                            signal_min = ?,
                            packets = ?,
                            datasize = ?,
                            clients_count = ?,
                            last_bssid = ?,
                            probed_json = ?,
                            first_time = ?,
                            last_time = ?,
                            times_seen = times_seen + CASE WHEN ? > ? THEN 1 ELSE 0 END,
                            online = ?,
                            updated_at = ?
                        WHERE mac = ?
                        """,
                        (
                            dev["key"],
                            name,
                            dev["type"],
                            dev["phy"],
                            1 if dev["is_sdr"] else 0,
                            manuf,
                            crypt,
                            channel,
                            freq,
                            dev["signal"],
                            signal_max,
                            signal_min,
                            packets,
                            datasize,
                            dev["clients_count"],
                            dev["last_bssid"],
                            json.dumps(merged_probed, ensure_ascii=False),
                            first_time,
                            last_time,
                            dev["last_time"] or 0,
                            prev["last_time"] or 0,
                            is_online,
                            now,
                            mac,
                        ),
                    )
                else:
                    conn.execute(
                        """
                        INSERT INTO dispositivos (
                            mac, device_key, name, type, phy, is_sdr, manuf, crypt,
                            channel, freq, signal, signal_max, signal_min, packets,
                            datasize, clients_count, last_bssid, probed_json,
                            first_time, last_time, times_seen, online, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                        """,
                        (
                            mac,
                            dev["key"],
                            dev["name"],
                            dev["type"],
                            dev["phy"],
                            1 if dev["is_sdr"] else 0,
                            dev["manuf"],
                            dev["crypt"],
                            dev["channel"],
                            dev["freq"],
                            dev["signal"],
                            dev["signal_max"],
                            dev["signal_min"],
                            dev["packets"],
                            dev["datasize"],
                            dev["clients_count"],
                            dev["last_bssid"],
                            json.dumps(dev.get("probed") or [], ensure_ascii=False),
                            dev["first_time"] or now,
                            dev["last_time"] or now,
                            is_online,
                            now,
                        ),
                    )

            # Marcar Offline cualquier equipo que no esté activo en esta lectura
            if seen_online_macs:
                conn.execute(
                    "UPDATE dispositivos SET online = 0 WHERE online = 1 AND (? - last_time) > ?",
                    (now, ONLINE_TTL),
                )
            else:
                conn.execute("UPDATE dispositivos SET online = 0 WHERE online = 1")

            conn.commit()


def load_all_devices_from_db() -> list:
    """Devuelve todos los dispositivos persistidos en SQLite (Online y Offline)."""
    with DB_LOCK:
        with db_connect() as conn:
            rows = conn.execute(
                "SELECT * FROM dispositivos ORDER BY online DESC, last_time DESC"
            ).fetchall()

    devices = []
    for r in rows:
        try:
            probed = json.loads(r["probed_json"] or "[]")
        except Exception:
            probed = []
        devices.append({
            "key": r["device_key"] or r["mac"],
            "mac": r["mac"],
            "name": r["name"],
            "type": r["type"],
            "phy": r["phy"],
            "is_sdr": bool(r["is_sdr"]),
            "manuf": r["manuf"],
            "crypt": r["crypt"],
            "channel": r["channel"],
            "freq": r["freq"],
            "signal": r["signal"],
            "signal_max": r["signal_max"],
            "signal_min": r["signal_min"],
            "packets": r["packets"],
            "datasize": r["datasize"],
            "first_time": r["first_time"],
            "last_time": r["last_time"],
            "clients_count": r["clients_count"],
            "last_bssid": r["last_bssid"],
            "probed": probed,
            "times_seen": r["times_seen"],
            "online": bool(r["online"]),
        })
    return devices


def load_device_from_db(key_or_mac: str):
    """Busca un dispositivo en SQLite por device_key o MAC (fallback si está Offline)."""
    target = key_or_mac.strip()
    with DB_LOCK:
        with db_connect() as conn:
            r = conn.execute(
                "SELECT * FROM dispositivos WHERE device_key = ? OR UPPER(mac) = UPPER(?) LIMIT 1",
                (target, target),
            ).fetchone()
    if not r:
        return None
    try:
        probed = json.loads(r["probed_json"] or "[]")
    except Exception:
        probed = []
    return {
        "key": r["device_key"] or r["mac"],
        "mac": r["mac"],
        "name": r["name"],
        "type": r["type"],
        "phy": r["phy"],
        "is_sdr": bool(r["is_sdr"]),
        "manuf": r["manuf"],
        "crypt": r["crypt"],
        "channel": r["channel"],
        "freq": r["freq"],
        "signal": r["signal"],
        "signal_max": r["signal_max"],
        "signal_min": r["signal_min"],
        "packets": r["packets"],
        "datasize": r["datasize"],
        "first_time": r["first_time"],
        "last_time": r["last_time"],
        "clients_count": r["clients_count"],
        "last_bssid": r["last_bssid"],
        "probed": probed,
        "probed_all": probed,
        "clients": [],
        "signal_history": [],
        "packets_rx": 0,
        "packets_tx": 0,
        "packets_llc": 0,
        "packets_data": 0,
        "times_seen": r["times_seen"],
        "online": bool(r["online"]),
        "from_db_only": True,
    }


# =============================================================================
# Cliente API Kismet
# =============================================================================

def load_kismet_credentials():
    """Lee credenciales desde variables de entorno o kismet_httpd.conf."""
    user = os.environ.get("KISMET_USER")
    password = os.environ.get("KISMET_PASS")
    if user and password:
        return user, password

    conf_path = Path(KISMET_HTTPD_CONF) if KISMET_HTTPD_CONF else (Path.home() / ".kismet" / "kismet_httpd.conf")
    cfg = {}
    if conf_path.is_file():
        try:
            for line in conf_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip()
        except OSError:
            pass

    return (
        user or cfg.get("httpd_username", "kismet"),
        password or cfg.get("httpd_password", ""),
    )


def kismet_get(endpoint: str, timeout: float = 6.0):
    """Realiza un GET autenticado contra la API REST local de Kismet."""
    user, password = load_kismet_credentials()
    token = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    url = f"{KISMET_URL}{endpoint}"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Basic {token}",
            "Accept": "application/json",
        },
    )
    ctx = None
    if url.startswith("https://") and KISMET_INSECURE_SSL:
        ctx = ssl._create_unverified_context()
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def summarize_device(d: dict) -> dict:
    """Extrae solo los campos necesarios para la tabla, SQLite y métricas."""
    sig = d.get("kismet.device.base.signal") or {}
    dot11 = d.get("dot11.device") or {}
    adv_ssid_map = dot11.get("dot11.device.advertised_ssid_map") or []
    probed_map = dot11.get("dot11.device.probed_ssid_map") or []
    assoc_map = dot11.get("dot11.device.associated_client_map") or {}

    ssid = ""
    if isinstance(adv_ssid_map, list) and adv_ssid_map:
        ssid = adv_ssid_map[0].get("dot11.advertisedssid.ssid") or ""
    elif isinstance(adv_ssid_map, dict) and adv_ssid_map:
        first_val = next(iter(adv_ssid_map.values()))
        if isinstance(first_val, dict):
            ssid = first_val.get("dot11.advertisedssid.ssid") or ""

    name = d.get("kismet.device.base.commonname") or d.get("kismet.device.base.name") or ssid or ""
    mac = d.get("kismet.device.base.macaddr") or ""
    if name == mac and ssid:
        name = ssid

    probed = []
    if isinstance(probed_map, list):
        for p in probed_map[:8]:
            s = p.get("dot11.probedssid.ssid")
            if s and s not in probed:
                probed.append(s)

    last_sig = sig.get("kismet.common.signal.last_signal")
    max_sig = sig.get("kismet.common.signal.max_signal")
    min_sig = sig.get("kismet.common.signal.min_signal")
    phy = d.get("kismet.device.base.phyname", "") or ""
    dev_type = d.get("kismet.device.base.type", "Desconocido") or "Desconocido"
    is_sdr = any(k in phy.upper() or k in dev_type.upper() for k in ("RTL", "SDR", "433", "ADSB", "AMR", "METER"))

    return {
        "key": d.get("kismet.device.base.key", ""),
        "mac": mac,
        "name": name or "(Oculta)",
        "type": dev_type,
        "phy": phy,
        "is_sdr": is_sdr,
        "manuf": d.get("kismet.device.base.manuf", "Desconocido"),
        "crypt": d.get("kismet.device.base.crypt", "Sin cifrado"),
        "channel": str(d.get("kismet.device.base.channel", "") or ""),
        "freq": d.get("kismet.device.base.frequency", 0) or 0,
        "signal": last_sig if isinstance(last_sig, (int, float)) and last_sig != 0 else None,
        "signal_max": max_sig if isinstance(max_sig, (int, float)) and max_sig != 0 else None,
        "signal_min": min_sig if isinstance(min_sig, (int, float)) and min_sig != 0 else None,
        "packets": d.get("kismet.device.base.packets.total", 0) or 0,
        "datasize": d.get("kismet.device.base.datasize", 0) or 0,
        "first_time": d.get("kismet.device.base.first_time", 0) or 0,
        "last_time": d.get("kismet.device.base.last_time", 0) or 0,
        "clients_count": len(assoc_map) if isinstance(assoc_map, dict) else 0,
        "last_bssid": dot11.get("dot11.device.last_bssid", "") or "",
        "probed": probed,
    }


def background_sync_loop():
    """Sincroniza dispositivos de Kismet en SQLite aunque nadie abra el navegador."""
    while True:
        try:
            raw_devices = kismet_get("/devices/views/all/devices.json", timeout=5.0)
            summarized = [summarize_device(d) for d in raw_devices]
            sync_devices_to_db(summarized, int(time.time()))
        except Exception:
            pass
        time.sleep(SYNC_INTERVAL)


def build_snapshot() -> dict:
    """Agrupa estado del sistema, fuentes, GPS, dispositivos persistidos y agregados."""
    status = kismet_get("/system/status.json")
    sources = kismet_get("/datasource/all_sources.json")
    raw_devices = kismet_get("/devices/views/all/devices.json")

    now = int(time.time())
    live_devices = [summarize_device(d) for d in raw_devices]
    sync_devices_to_db(live_devices, now)
    devices = load_all_devices_from_db()

    try:
        gps_raw = kismet_get("/gps/location.json")
        geopoint = gps_raw.get("kismet.common.location.geopoint") or [0, 0]
        fix = int(gps_raw.get("kismet.common.location.fix", 0) or 0)
        gps_info = {
            "fix": fix,
            "lon": geopoint[0] if len(geopoint) > 0 else 0,
            "lat": geopoint[1] if len(geopoint) > 1 else 0,
            "alt": gps_raw.get("kismet.common.location.alt", 0) or 0,
            "speed": gps_raw.get("kismet.common.location.speed", 0) or 0,
            "heading": gps_raw.get("kismet.common.location.heading", 0) or 0,
            "hdop": gps_raw.get("kismet.gps.hdop", 0) or 0,
            "vdop": gps_raw.get("kismet.gps.vdop", 0) or 0,
            "precision_h": gps_raw.get("kismet.gps.precision_h", 0) or 0,
            "precision_v": gps_raw.get("kismet.gps.precision_v", 0) or 0,
            "signal_cn0": gps_raw.get("kismet.gps.signal_cn0", 0) or 0,
            "signal_quality": gps_raw.get("kismet.gps.signal_quality", 0) or 0,
            "satellites_used": gps_raw.get("kismet.gps.satellites_used", 0) or 0,
            "satellites_visible": gps_raw.get("kismet.gps.satellites_visible", 0) or 0,
            "time_sec": gps_raw.get("kismet.common.location.time_sec", 0) or 0,
            "name": "",
            "definition": "",
            "uuid": gps_raw.get("kismet.common.location.gps_uuid", "") or "",
            "connected": False,
            "satellites": [],
        }
        try:
            all_gps = kismet_get("/gps/all_gps.json")
            if isinstance(all_gps, list) and all_gps:
                g0 = all_gps[0]
                gps_info["name"] = g0.get("kismet.gps.name", "") or ""
                gps_info["definition"] = g0.get("kismet.gps.definition", "") or ""
                gps_info["uuid"] = g0.get("kismet.gps.uuid", "") or gps_info["uuid"]
                gps_info["connected"] = bool(g0.get("kismet.gps.connected", False))
                sats = []
                for sat in g0.get("kismet.gps.satellites") or []:
                    sats.append({
                        "constellation": sat.get("kismet.gps.satellite.constellation", "GPS"),
                        "id": sat.get("kismet.gps.satellite.id", 0),
                        "elevation": sat.get("kismet.gps.satellite.elevation", 0),
                        "azimuth": sat.get("kismet.gps.satellite.azimuth", 0),
                        "cn0": sat.get("kismet.gps.satellite.cn0", 0),
                        "used": bool(sat.get("kismet.gps.satellite.used", 0)),
                    })
                gps_info["satellites"] = sats
        except Exception:
            pass
    except Exception:
        gps_info = {
            "fix": 0, "lon": 0, "lat": 0, "alt": 0, "speed": 0, "heading": 0,
            "hdop": 0, "vdop": 0, "precision_h": 0, "precision_v": 0,
            "signal_cn0": 0, "signal_quality": 0, "satellites_used": 0,
            "satellites_visible": 0, "time_sec": 0, "name": "",
            "definition": "", "uuid": "", "connected": False, "satellites": [],
        }

    try:
        alerts_raw = kismet_get("/alerts/wrapped/last-time/0/alerts.json")
        if isinstance(alerts_raw, dict):
            alerts = alerts_raw.get("kismet.alert.list", [])
        elif isinstance(alerts_raw, list):
            alerts = alerts_raw
        else:
            alerts = []
    except Exception:
        alerts = []

    counts = {
        "total": len(devices),
        "online": 0,
        "offline": 0,
        "aps": 0,
        "clients": 0,
        "bridged": 0,
        "sdr": 0,
        "other": 0,
        "active_60s": 0,
        "open_aps": 0,
    }
    channels = {}
    crypts = {}

    for dev in devices:
        if dev["online"]:
            counts["online"] += 1
        else:
            counts["offline"] += 1

        t = dev["type"]
        if t == "Wi-Fi AP":
            counts["aps"] += 1
            c = dev["crypt"] or "Sin cifrado"
            if c in ("None", "Sin cifrado", "Open", ""):
                counts["open_aps"] += 1
                crypt_key = "Abierta"
            elif "WPA3" in c:
                crypt_key = "WPA3"
            elif "WPA2" in c:
                crypt_key = "WPA2"
            elif "WPA" in c:
                crypt_key = "WPA"
            elif "WEP" in c:
                crypt_key = "WEP"
            else:
                crypt_key = c.split()[0]
            crypts[crypt_key] = crypts.get(crypt_key, 0) + 1
        elif t == "Wi-Fi Client":
            counts["clients"] += 1
        elif t == "Wi-Fi Bridged":
            counts["bridged"] += 1
        elif dev["is_sdr"]:
            counts["sdr"] += 1
        else:
            counts["other"] += 1

        if dev["last_time"] and (now - dev["last_time"]) <= 60:
            counts["active_60s"] += 1

        ch = dev["channel"]
        if ch and ch != "0":
            entry = channels.setdefault(ch, {"channel": ch, "aps": 0, "devices": 0})
            entry["devices"] += 1
            if t == "Wi-Fi AP":
                entry["aps"] += 1

    def ch_sort_key(item):
        try:
            return (0, int(item["channel"]))
        except ValueError:
            return (1, item["channel"])

    channel_list = sorted(channels.values(), key=ch_sort_key)

    sources_clean = []
    for s in sources:
        sources_clean.append({
            "name": s.get("kismet.datasource.name", "Fuente"),
            "interface": s.get("kismet.datasource.interface", ""),
            "type": s.get("kismet.datasource.type_driver", {}).get("kismet.datasource.driver.type", ""),
            "running": bool(s.get("kismet.datasource.running", False)),
            "paused": bool(s.get("kismet.datasource.paused", False)),
            "packets": s.get("kismet.datasource.num_packets", 0) or 0,
            "channel": s.get("kismet.datasource.channel", "") or "",
            "hopping": bool(s.get("kismet.datasource.hopping", False)),
            "error": s.get("kismet.datasource.error_reason", "") or "",
        })

    alerts_clean = []
    for a in alerts[-50:]:
        alerts_clean.append({
            "header": a.get("kismet.alert.header", "Alerta"),
            "text": a.get("kismet.alert.text", ""),
            "severity": a.get("kismet.alert.severity", 0),
            "timestamp": a.get("kismet.alert.timestamp", 0),
            "source_mac": a.get("kismet.alert.source_mac", ""),
            "dest_mac": a.get("kismet.alert.dest_mac", ""),
        })

    return {
        "timestamp": now,
        "system": {
            "version": status.get("kismet.system.version", ""),
            "memory_kb": status.get("kismet.system.memory.rss", 0),
            "start_sec": status.get("kismet.system.timestamp.start_sec", 0),
            "devices_count": status.get("kismet.system.devices.count", len(live_devices)),
            "db_path": str(DB_PATH),
        },
        "counts": counts,
        "gps": gps_info,
        "channels": channel_list,
        "crypts": crypts,
        "sources": sources_clean,
        "alerts": list(reversed(alerts_clean)),
        "devices": devices,
    }


def get_device_detail(key_or_mac: str) -> dict:
    """Devuelve detalle en vivo desde Kismet o histórico desde SQLite si está Offline."""
    db_dev = load_device_from_db(key_or_mac)
    safe_key = urllib.parse.quote(key_or_mac, safe="")
    try:
        d = kismet_get(f"/devices/by-key/{safe_key}/device.json")
        summary = summarize_device(d)
        sig = d.get("kismet.device.base.signal") or {}
        rrd = sig.get("kismet.common.signal.signal_rrd") or {}
        minute_vec = rrd.get("kismet.common.rrd.minute_vec") or []

        dot11 = d.get("dot11.device") or {}
        assoc = dot11.get("dot11.device.associated_client_map") or {}
        clients = list(assoc.keys()) if isinstance(assoc, dict) else []

        probed_raw = dot11.get("dot11.device.probed_ssid_map") or []
        probed = []
        if isinstance(probed_raw, list):
            for p in probed_raw:
                s = p.get("dot11.probedssid.ssid")
                if s and s not in probed:
                    probed.append(s)

        if db_dev:
            for s in db_dev.get("probed_all") or []:
                if s and s not in probed:
                    probed.append(s)
            if db_dev["first_time"] and (not summary["first_time"] or db_dev["first_time"] < summary["first_time"]):
                summary["first_time"] = db_dev["first_time"]

        summary.update({
            "signal_history": [v for v in minute_vec if isinstance(v, (int, float))],
            "clients": clients,
            "probed_all": probed,
            "packets_rx": d.get("kismet.device.base.packets.rx", 0) or 0,
            "packets_tx": d.get("kismet.device.base.packets.tx", 0) or 0,
            "packets_llc": d.get("kismet.device.base.packets.llc", 0) or 0,
            "packets_data": d.get("kismet.device.base.packets.data", 0) or 0,
            "phy": d.get("kismet.device.base.phyname", ""),
            "server_uuid": d.get("kismet.device.base.server_uuid", ""),
            "online": db_dev["online"] if db_dev else True,
            "times_seen": db_dev["times_seen"] if db_dev else 1,
            "from_db_only": False,
        })
        return summary
    except Exception:
        if db_dev:
            return db_dev
        raise


# =============================================================================
# Gestión de Logs (listar, inspeccionar, compactar y eliminar)
# =============================================================================

COMPRESSED_EXTS = (".gz", ".zip", ".xz", ".zst", ".tgz", ".bz2")
TEXT_EXTS = (".log", ".txt", ".json", ".csv", ".xml", ".kml", ".netxml", ".gpsxml", ".conf", ".wiglecsv")
SQLITE_EXTS = (".kismet", ".db", ".sqlite", ".sqlite3")
SQLITE_AUX_SUFFIXES = ("-wal", "-shm", "-journal")


def _safe_log_path(filename: str) -> Path:
    """Resuelve un nombre de archivo dentro de LOGS_DIR bloqueando path traversal."""
    if not filename or "/" in filename or "\\" in filename or filename in (".", ".."):
        raise ValueError("Nombre de archivo inválido")
    target = (LOGS_DIR / filename).resolve()
    if target.parent != LOGS_DIR or not target.is_file():
        raise FileNotFoundError(f"Archivo no encontrado: {filename}")
    return target


def _is_panel_db(path: Path) -> bool:
    return path.resolve() == DB_PATH.resolve()


def _is_panel_db_aux(path: Path) -> bool:
    db_name = DB_PATH.resolve().name
    return any(path.name == f"{db_name}{sfx}" for sfx in SQLITE_AUX_SUFFIXES)


def _is_sqlite_aux(path: Path) -> bool:
    return any(path.name.endswith(sfx) for sfx in SQLITE_AUX_SUFFIXES)


def _is_compressed(path: Path) -> bool:
    lower = path.name.lower()
    return any(lower.endswith(ext) for ext in COMPRESSED_EXTS)


def _is_active_kismet(path: Path, mtime: float) -> bool:
    if path.suffix.lower() != ".kismet":
        return False
    for sfx in ("-journal", "-wal"):
        if (path.parent / f"{path.name}{sfx}").exists():
            return True
    return (time.time() - mtime) < 30


def _classify_log_file(path: Path) -> tuple[str, bool, bool]:
    """Devuelve (etiqueta_tipo, es_sqlite, es_texto)."""
    lower = path.name.lower()
    if _is_panel_db(path):
        return ("Base histórica", True, False)
    if _is_sqlite_aux(path):
        return ("SQLite auxiliar", False, False)
    if _is_compressed(path):
        return ("Compactado", False, False)
    if any(lower.endswith(ext) for ext in SQLITE_EXTS):
        return ("Kismet DB" if lower.endswith(".kismet") else "SQLite", True, False)
    if any(lower.endswith(ext) for ext in TEXT_EXTS):
        return ("Texto / Log", False, True)
    return ("Archivo", False, False)


def _looks_like_text(path: Path) -> bool:
    try:
        with path.open("rb") as fh:
            chunk = fh.read(4096)
        return b"\x00" not in chunk
    except OSError:
        return False


def list_logs() -> dict:
    """Lista los archivos del directorio de logs con tamaños y estado."""
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    files = []
    total_size = 0
    uncompressed_size = 0
    compressed_count = 0

    for entry in LOGS_DIR.iterdir():
        if not entry.is_file():
            continue
        try:
            st = entry.stat()
        except OSError:
            continue

        size = st.st_size
        mtime = int(st.st_mtime)
        total_size += size

        is_db = _is_panel_db(entry)
        is_db_aux = _is_panel_db_aux(entry)
        is_aux = _is_sqlite_aux(entry)
        compressed = _is_compressed(entry)
        active_kismet = _is_active_kismet(entry, st.st_mtime)
        kind, is_sqlite, is_text = _classify_log_file(entry)

        if compressed:
            compressed_count += 1
        elif not is_aux:
            uncompressed_size += size

        can_compact = (is_db or (not compressed and not is_aux and not active_kismet))
        can_delete = not is_db and not is_db_aux
        can_view = not is_aux

        files.append({
            "name": entry.name,
            "size": size,
            "mtime": mtime,
            "kind": kind,
            "is_compressed": compressed,
            "is_db": is_db,
            "is_sqlite": is_sqlite,
            "is_text": is_text,
            "is_active": is_db or is_db_aux or active_kismet,
            "can_view": can_view,
            "can_compact": can_compact,
            "can_delete": can_delete,
        })

    files.sort(key=lambda f: f["mtime"], reverse=True)

    try:
        usage = shutil.disk_usage(LOGS_DIR)
        disk_free = usage.free
        disk_total = usage.total
    except OSError:
        disk_free = 0
        disk_total = 0

    return {
        "logs_dir": str(LOGS_DIR),
        "file_count": len(files),
        "total_size": total_size,
        "uncompressed_size": uncompressed_size,
        "compressed_count": compressed_count,
        "disk_free": disk_free,
        "disk_total": disk_total,
        "files": files,
    }


def view_log_file(filename: str, tail_lines: int = 200) -> dict:
    """Devuelve una vista previa segura de un archivo de log (texto, .gz de texto o SQLite)."""
    target = _safe_log_path(filename)
    st = target.stat()
    tail_lines = max(20, min(1000, int(tail_lines or 200)))
    kind, is_sqlite, is_text = _classify_log_file(target)

    if is_sqlite:
        tables = []
        recent_messages = []
        try:
            conn = sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=5)
            try:
                cur = conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
                )
                table_names = [r[0] for r in cur.fetchall()][:30]
                for tbl in table_names:
                    try:
                        cnt = conn.execute(f'SELECT COUNT(*) FROM "{tbl}"').fetchone()[0]
                    except Exception:
                        cnt = None
                    tables.append({"name": tbl, "rows": cnt})

                if "messages" in table_names:
                    try:
                        rows = conn.execute(
                            "SELECT msgtime, msgtype, message FROM messages ORDER BY msgtime DESC LIMIT 40"
                        ).fetchall()
                        for r in rows:
                            recent_messages.append({
                                "time": r[0],
                                "type": str(r[1] or ""),
                                "text": str(r[2] or ""),
                            })
                    except Exception:
                        pass
            finally:
                conn.close()
        except Exception as e:
            return {
                "name": target.name,
                "size": st.st_size,
                "mtime": int(st.st_mtime),
                "kind": kind,
                "mode": "binary",
                "note": f"No se pudo leer la base SQLite: {e}",
            }

        return {
            "name": target.name,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "kind": kind,
            "mode": "sqlite",
            "tables": tables,
            "messages": recent_messages,
        }

    max_bytes = 128 * 1024
    lower = target.name.lower()
    if lower.endswith(".gz"):
        inner_name = lower[:-3]
        if any(inner_name.endswith(ext) for ext in TEXT_EXTS):
            try:
                with gzip.open(target, "rb") as fh:
                    raw = fh.read(max_bytes + 1)
                truncated = len(raw) > max_bytes
                text = raw[:max_bytes].decode("utf-8", errors="replace")
                lines = text.splitlines()
                if len(lines) > tail_lines:
                    lines = lines[-tail_lines:]
                    truncated = True
                return {
                    "name": target.name,
                    "size": st.st_size,
                    "mtime": int(st.st_mtime),
                    "kind": kind,
                    "mode": "text",
                    "content": "\n".join(lines),
                    "truncated": truncated,
                    "lines": len(lines),
                }
            except Exception as e:
                return {
                    "name": target.name,
                    "size": st.st_size,
                    "mtime": int(st.st_mtime),
                    "kind": kind,
                    "mode": "binary",
                    "note": f"No se pudo previsualizar el archivo comprimido: {e}",
                }
        return {
            "name": target.name,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "kind": kind,
            "mode": "binary",
            "note": "Archivo compactado en formato binario. Podés descargarlo para inspeccionarlo.",
        }

    if is_text or _looks_like_text(target):
        truncated = st.st_size > max_bytes
        with target.open("rb") as fh:
            if truncated:
                fh.seek(st.st_size - max_bytes)
            raw = fh.read(max_bytes)
        text = raw.decode("utf-8", errors="replace")
        lines = text.splitlines()
        if truncated and lines:
            lines = lines[1:]
        if len(lines) > tail_lines:
            lines = lines[-tail_lines:]
            truncated = True
        return {
            "name": target.name,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "kind": kind,
            "mode": "text",
            "content": "\n".join(lines),
            "truncated": truncated,
            "lines": len(lines),
        }

    return {
        "name": target.name,
        "size": st.st_size,
        "mtime": int(st.st_mtime),
        "kind": kind,
        "mode": "binary",
        "note": "Archivo binario. Usá el botón de descarga para abrirlo externamente.",
    }


def _panel_db_total_size() -> int:
    db_path = DB_PATH.resolve()
    total = 0
    for candidate in (
        db_path,
        db_path.parent / f"{db_path.name}-wal",
        db_path.parent / f"{db_path.name}-shm",
        db_path.parent / f"{db_path.name}-journal",
    ):
        if candidate.is_file():
            total += candidate.stat().st_size
    return total


def compact_log_file(filename: str) -> dict:
    """Compacta un log: VACUUM si es dispositivos.db o compresión gzip para el resto."""
    target = _safe_log_path(filename)

    if _is_panel_db(target):
        before = _panel_db_total_size()
        with DB_LOCK:
            with db_connect() as conn:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
                conn.execute("VACUUM;")
                conn.commit()
        after = _panel_db_total_size()
        return {
            "name": target.name,
            "new_name": target.name,
            "action": "vacuum",
            "before_size": before,
            "after_size": after,
            "saved_bytes": max(0, before - after),
        }

    if _is_sqlite_aux(target):
        raise ValueError("No se puede compactar un archivo auxiliar de SQLite.")

    if _is_compressed(target):
        raise ValueError("El archivo ya está compactado.")

    st = target.stat()
    if _is_active_kismet(target, st.st_mtime):
        raise ValueError("Este log de Kismet está activo en este momento; esperá a que se cierre para compactarlo.")

    gz_path = target.with_name(f"{target.name}.gz")
    if gz_path.exists():
        raise ValueError(f"Ya existe {gz_path.name}.")

    before = st.st_size
    tmp_path = target.with_name(f".{target.name}.gz.tmp")
    try:
        with target.open("rb") as src, gzip.open(tmp_path, "wb", compresslevel=6) as dst:
            shutil.copyfileobj(src, dst, length=64 * 1024)
        os.utime(tmp_path, (st.st_atime, st.st_mtime))
        tmp_path.replace(gz_path)
        after = gz_path.stat().st_size
        target.unlink()
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise

    return {
        "name": target.name,
        "new_name": gz_path.name,
        "action": "gzip",
        "before_size": before,
        "after_size": after,
        "saved_bytes": max(0, before - after),
    }


def compact_all_logs() -> dict:
    """Compacta todos los archivos elegibles en LOGS_DIR."""
    listing = list_logs()
    compacted = []
    skipped = []
    saved_total = 0

    for item in listing["files"]:
        if not item["can_compact"]:
            continue
        try:
            res = compact_log_file(item["name"])
            compacted.append(res)
            saved_total += res["saved_bytes"]
        except Exception as e:
            skipped.append({"name": item["name"], "reason": str(e)})

    return {
        "ok": True,
        "compacted": compacted,
        "skipped": skipped,
        "saved_bytes": saved_total,
    }


def delete_log_file(filename: str) -> dict:
    """Elimina un archivo de log (protege la base histórica activa del panel)."""
    target = _safe_log_path(filename)
    if _is_panel_db(target) or _is_panel_db_aux(target):
        raise ValueError("No se puede eliminar la base histórica activa del panel.")

    freed = target.stat().st_size
    target.unlink()

    if target.suffix.lower() == ".kismet":
        for sfx in SQLITE_AUX_SUFFIXES:
            aux = target.parent / f"{target.name}{sfx}"
            if aux.is_file():
                try:
                    freed += aux.stat().st_size
                    aux.unlink()
                except OSError:
                    pass

    return {"name": target.name, "freed_bytes": freed}


class PanelHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(f"[kismet-panel] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_static(self, rel_path: str):
        if rel_path in ("", "/"):
            rel_path = "index.html"
        rel_path = rel_path.lstrip("/")
        target = (STATIC_DIR / rel_path).resolve()
        if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
            self.send_error(404, "Archivo no encontrado")
            return

        ctype, _ = mimetypes.guess_type(str(target))
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"

        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0 or length > 1024 * 1024:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8", errors="replace"))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/snapshot":
            try:
                self._send_json(build_snapshot())
            except urllib.error.HTTPError as e:
                self._send_json({"error": f"Kismet HTTP {e.code}: verificá credenciales en kismet_httpd.conf"}, status=502)
            except Exception as e:
                self._send_json({"error": f"No se pudo conectar con Kismet ({KISMET_URL}): {e}"}, status=502)
            return

        if path.startswith("/api/device/"):
            key = urllib.parse.unquote(path[len("/api/device/"):])
            try:
                self._send_json(get_device_detail(key))
            except Exception as e:
                self._send_json({"error": str(e)}, status=502)
            return

        if path == "/api/logs":
            try:
                self._send_json(list_logs())
            except Exception as e:
                self._send_json({"error": str(e)}, status=500)
            return

        if path == "/api/logs/view":
            name = (qs.get("name") or [""])[0]
            tail = (qs.get("tail") or ["200"])[0]
            try:
                self._send_json(view_log_file(name, tail_lines=int(tail)))
            except FileNotFoundError as e:
                self._send_json({"error": str(e)}, status=404)
            except ValueError as e:
                self._send_json({"error": str(e)}, status=400)
            except Exception as e:
                self._send_json({"error": str(e)}, status=500)
            return

        if path == "/api/logs/download":
            name = (qs.get("name") or [""])[0]
            try:
                target = _safe_log_path(name)
                size = target.stat().st_size
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{target.name}"')
                self.send_header("Content-Length", str(size))
                self.end_headers()
                with target.open("rb") as fh:
                    shutil.copyfileobj(fh, self.wfile, length=64 * 1024)
            except FileNotFoundError as e:
                self._send_json({"error": str(e)}, status=404)
            except ValueError as e:
                self._send_json({"error": str(e)}, status=400)
            except Exception as e:
                self._send_json({"error": str(e)}, status=500)
            return

        self._send_static(path)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/logs/compact":
            try:
                body = self._read_json_body()
                if body.get("all"):
                    self._send_json(compact_all_logs())
                else:
                    name = str(body.get("name") or "")
                    res = compact_log_file(name)
                    self._send_json({"ok": True, **res})
            except FileNotFoundError as e:
                self._send_json({"error": str(e)}, status=404)
            except ValueError as e:
                self._send_json({"error": str(e)}, status=400)
            except Exception as e:
                self._send_json({"error": str(e)}, status=500)
            return

        if path == "/api/logs/delete":
            try:
                body = self._read_json_body()
                name = str(body.get("name") or "")
                res = delete_log_file(name)
                self._send_json({"ok": True, **res})
            except FileNotFoundError as e:
                self._send_json({"error": str(e)}, status=404)
            except ValueError as e:
                self._send_json({"error": str(e)}, status=400)
            except Exception as e:
                self._send_json({"error": str(e)}, status=500)
            return

        self._send_json({"error": "Endpoint no encontrado"}, status=404)


def main():
    init_db()
    sync_thread = threading.Thread(target=background_sync_loop, daemon=True)
    sync_thread.start()

    server = ThreadingHTTPServer((HOST, PORT), PanelHandler)
    scheme = "http"
    if SSL_CERT and SSL_KEY and Path(SSL_CERT).is_file() and Path(SSL_KEY).is_file():
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=SSL_CERT, keyfile=SSL_KEY)
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        scheme = "https"
    print(f"Panel Kismet (estilo Footstrap) escuchando en {scheme}://{HOST}:{PORT}", flush=True)
    print(f"Conectado a Kismet en {KISMET_URL} | SQLite: {DB_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nDeteniendo Panel Kismet...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
