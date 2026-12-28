(() => {
  "use strict";

  const state = {
    view: "resumen",
    data: null,
    paused: false,
    channelFilter: "",
    activeFilter: "all",
    timer: null,
    lastMapCoord: null,
  };

  const VIEW_TITLES = {
    resumen: "Resumen",
    aps: "Redes Wi-Fi (APs)",
    clientes: "Clientes Wi-Fi",
    sdr: "Dispositivos SDR / RF",
    todos: "Todos los Dispositivos",
    canales: "Análisis de Canales",
    fuentes: "Fuentes de Captura",
    gps: "GPS y Satélites",
    alertas: "Alertas de Seguridad",
    logs: "Gestión de Logs",
  };

  const DT_LANG_ES = {
    processing: "Procesando...",
    lengthMenu: "Mostrar _MENU_",
    zeroRecords: "No se encontraron resultados",
    emptyTable: "Sin datos disponibles",
    info: "Mostrando _START_ a _END_ de _TOTAL_",
    infoEmpty: "Mostrando 0 de 0",
    infoFiltered: "(filtrado de _MAX_)",
    search: "Buscar:",
    paginate: {
      first: "«",
      previous: "‹",
      next: "›",
      last: "»",
    },
    buttons: {
      copyTitle: "Copiado al portapapeles",
      copySuccess: {
        _: "%d filas copiadas",
        1: "1 fila copiada",
      },
    },
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const tables = {};

  // =========================================================================
  // Utilidades de formato y seguridad (escape HTML)
  // =========================================================================

  function esc(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function formatAgo(ts) {
    if (!ts) return "—";
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (diff < 5) return "ahora";
    if (diff < 60) return `hace ${diff}s`;
    if (diff < 3600) return `hace ${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `hace ${Math.floor(diff / 3600)}h`;
    return `hace ${Math.floor(diff / 86400)}d`;
  }

  function formatDateTime(ts) {
    if (!ts) return "—";
    return new Date(ts * 1000).toLocaleString("es-AR", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString("es-AR");
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let val = n / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return `${val.toLocaleString("es-AR", { maximumFractionDigits: val >= 100 ? 0 : 1 })} ${units[idx]}`;
  }

  function signalPercent(dbm) {
    if (dbm === null || dbm === undefined) return 0;
    const clamped = Math.max(-95, Math.min(-35, dbm));
    return Math.round(((clamped + 95) / 60) * 100);
  }

  function signalClass(dbm) {
    if (dbm === null || dbm === undefined) return "";
    if (dbm >= -65) return "sig-good";
    if (dbm >= -78) return "sig-warn";
    return "sig-danger";
  }

  function renderSignal(dbm) {
    if (dbm === null || dbm === undefined) {
      return '<span class="cell-sub">Sin datos</span>';
    }
    const badgeCls = dbm >= -65 ? "badge-good" : dbm >= -78 ? "badge-warn" : "badge-danger";
    return `<span class="badge ${badgeCls} mono">${dbm} dBm</span>`;
  }

  function cryptLabel(crypt) {
    const c = crypt || "Sin cifrado";
    if (c === "None" || c === "Open" || c === "Sin cifrado") return "Abierta";
    if (c.includes("WPA3")) return "WPA3";
    if (c.includes("WPA2")) return "WPA2";
    if (c.includes("WEP")) return "WEP";
    return c.split(" ")[0];
  }

  function renderCryptBadge(crypt) {
    const label = cryptLabel(crypt);
    if (label === "Abierta" || label === "WEP") return `<span class="badge badge-danger">${esc(label)}</span>`;
    if (label === "WPA3") return '<span class="badge badge-good">WPA3</span>';
    if (label === "WPA2") return '<span class="badge badge-accent">WPA2</span>';
    return `<span class="badge">${esc(label)}</span>`;
  }

  function typeLabel(type) {
    if (type === "Wi-Fi AP") return "AP";
    if (type === "Wi-Fi Client") return "Cliente";
    if (type === "Wi-Fi Bridged") return "Puente";
    return type || "Desconocido";
  }

  function renderOnlineBadge(online) {
    return online
      ? '<span class="badge badge-good">Online</span>'
      : '<span class="badge">Offline</span>';
  }

  function renderTypeBadge(type) {
    if (type === "Wi-Fi AP") return '<span class="badge badge-good">AP</span>';
    if (type === "Wi-Fi Client") return '<span class="badge badge-accent">Cliente</span>';
    if (type === "Wi-Fi Bridged") return '<span class="badge badge-warn">Puente</span>';
    return `<span class="badge">${esc(type)}</span>`;
  }

  function exportButtons(prefix) {
    return [
      {
        extend: "copyHtml5",
        text: "📋 Copiar",
        exportOptions: { orthogonal: "export" },
      },
      {
        extend: "csvHtml5",
        text: "⬇️ CSV",
        bom: true,
        filename: () => `${prefix}-${new Date().toISOString().slice(0, 19).replaceAll(":", "-").replace("T", "_")}`,
        exportOptions: { orthogonal: "export" },
      },
      {
        extend: "print",
        text: "🖨️ Imprimir",
        exportOptions: { orthogonal: "export" },
      },
    ];
  }

  function cellRenderer(val, type) {
    if (val && typeof val === "object" && "display" in val) {
      if (type === "sort" || type === "type") return val.sort;
      if (type === "export") return val.export ?? val.filter ?? "";
      if (type === "filter") return val.filter ?? val.export ?? "";
      return val.display;
    }
    return val ?? "";
  }

  // =========================================================================
  // Inicialización de DataTables 2
  // =========================================================================

  function initDataTables() {
    tables.topAps = new DataTable("#top-aps-table", {
      language: DT_LANG_ES,
      paging: false,
      searching: false,
      info: false,
      order: [[3, "desc"]],
      layout: {
        topStart: null,
        topEnd: { buttons: exportButtons("kismet-top-aps") },
        bottomStart: null,
        bottomEnd: null,
      },
      columns: [
        { data: "name", render: cellRenderer },
        { data: "mac", className: "mono" },
        { data: "channel", className: "mono", render: cellRenderer },
        { data: "signal", render: cellRenderer },
        { data: "crypt", render: cellRenderer },
        { data: "clients", className: "mono" },
        { data: "manuf" },
      ],
      createdRow: (row, data) => {
        row.dataset.key = data.key;
        row.tabIndex = 0;
      },
    });

    tables.devices = new DataTable("#devices-table", {
      language: DT_LANG_ES,
      pageLength: 25,
      lengthMenu: [
        [15, 25, 50, 100, -1],
        ["15", "25", "50", "100", "Todos"],
      ],
      order: [
        [0, "desc"],
        [6, "desc"],
      ],
      layout: {
        topStart: ["pageLength", { buttons: exportButtons("kismet-dispositivos") }],
        topEnd: "search",
        bottomStart: "info",
        bottomEnd: "paging",
      },
      columns: [
        { data: "online", render: cellRenderer },
        { data: "name", render: cellRenderer },
        { data: "manuf" },
        { data: "mac", className: "mono" },
        { data: "type", render: cellRenderer },
        { data: "channel", className: "mono", render: cellRenderer },
        { data: "signal", render: cellRenderer },
        { data: "crypt", render: cellRenderer },
        { data: "packets", className: "mono", render: cellRenderer },
        { data: "last_time", className: "mono", render: cellRenderer },
      ],
      createdRow: (row, data) => {
        row.dataset.key = data.key;
        row.tabIndex = 0;
      },
    });

    tables.sats = new DataTable("#gps-sats-table", {
      language: DT_LANG_ES,
      pageLength: 25,
      order: [
        [2, "desc"],
        [3, "desc"],
      ],
      layout: {
        topStart: ["pageLength", { buttons: exportButtons("kismet-satelites") }],
        topEnd: "search",
        bottomStart: "info",
        bottomEnd: "paging",
      },
      columns: [
        { data: "prn", className: "mono", render: cellRenderer },
        { data: "constellation", render: cellRenderer },
        { data: "used", render: cellRenderer },
        { data: "cn0", render: cellRenderer },
        { data: "elevation", className: "mono", render: cellRenderer },
        { data: "azimuth", className: "mono", render: cellRenderer },
      ],
    });

    tables.alerts = new DataTable("#alerts-table", {
      language: DT_LANG_ES,
      pageLength: 25,
      order: [[3, "desc"]],
      layout: {
        topStart: ["pageLength", { buttons: exportButtons("kismet-alertas") }],
        topEnd: "search",
        bottomStart: "info",
        bottomEnd: "paging",
      },
      columns: [
        { data: "header", render: cellRenderer },
        { data: "text" },
        { data: "macs", className: "mono" },
        { data: "timestamp", className: "mono", render: cellRenderer },
      ],
    });

    tables.logs = new DataTable("#logs-table", {
      language: DT_LANG_ES,
      pageLength: 25,
      order: [[2, "desc"]],
      layout: {
        topStart: ["pageLength", { buttons: exportButtons("kismet-logs") }],
        topEnd: "search",
        bottomStart: "info",
        bottomEnd: "paging",
      },
      columns: [
        { data: "name", render: cellRenderer },
        { data: "kind", render: cellRenderer },
        { data: "size", className: "mono", render: cellRenderer },
        { data: "mtime", className: "mono", render: cellRenderer },
        { data: "actions", orderable: false, searchable: false },
      ],
    });
  }

  // =========================================================================
  // Tema Claro/Oscuro (modern-web-guidance: dark-mode-toggle)
  // =========================================================================

  function applyThemeMeta(val) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = val ?? "light dark";
  }

  function toggleTheme() {
    const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    let stored = null;
    try {
      stored = localStorage.getItem("color-scheme");
    } catch (_) {}

    const currentlyDark = stored ? stored === "dark" : systemDark;
    const target = currentlyDark ? "light" : "dark";
    const systemScheme = systemDark ? "dark" : "light";

    if (target === systemScheme) {
      try { localStorage.removeItem("color-scheme"); } catch (_) {}
      applyThemeMeta("light dark");
    } else {
      try { localStorage.setItem("color-scheme", target); } catch (_) {}
      applyThemeMeta(target);
    }
  }

  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") {
      applyThemeMeta(e.newValue ?? "light dark");
    }
  });

  function adjustScale(delta) {
    const current = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const next = Math.max(0.85, Math.min(1.4, Math.round((current + delta) * 20) / 20));
    document.documentElement.style.setProperty("--ui-scale", String(next));
    try { localStorage.setItem("ui-scale", String(next)); } catch (_) {}
  }

  // =========================================================================
  // Navegación
  // =========================================================================

  function setView(viewName) {
    state.view = viewName;
    $("#page-title").textContent = VIEW_TITLES[viewName] || viewName;

    $$(".nav-btn").forEach((btn) => {
      if (btn.dataset.view === viewName) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    });

    $("#view-resumen").hidden = viewName !== "resumen";
    $("#view-devices").hidden = !["aps", "clientes", "sdr", "todos"].includes(viewName);
    $("#view-canales").hidden = viewName !== "canales";
    $("#view-fuentes").hidden = viewName !== "fuentes";
    $("#view-gps").hidden = viewName !== "gps";
    $("#view-alertas").hidden = viewName !== "alertas";
    $("#view-logs").hidden = viewName !== "logs";

    $("#sidebar").classList.remove("is-open");
    $("#btn-menu").setAttribute("aria-expanded", "false");

    if (viewName === "logs") {
      fetchLogs();
    } else {
      renderCurrentView();
    }
  }

  // =========================================================================
  // Renderizado de vistas
  // =========================================================================

  function renderChannelBars(container, channels, limit = 0) {
    const list = limit > 0 ? channels.slice(0, limit) : channels;
    if (!list.length) {
      container.innerHTML = '<p class="cell-sub">Sin datos de canales todavía.</p>';
      return;
    }
    const maxVal = Math.max(1, ...list.map((c) => c.aps || c.devices));
    container.innerHTML = list
      .map((c) => {
        const count = c.aps || c.devices;
        const pct = Math.round((count / maxVal) * 100);
        const cls = pct >= 75 ? "is-busy" : pct >= 45 ? "is-med" : "is-good";
        return `
          <div class="bar-row">
            <strong class="mono">CH ${esc(c.channel)}</strong>
            <div class="bar-track" aria-hidden="true">
              <div class="bar-fill ${cls}" style="width:${pct}%"></div>
            </div>
            <span class="mono" style="text-align:end">${c.aps} AP · ${c.devices}</span>
          </div>
        `;
      })
      .join("");
  }

  function renderCryptBars(container, crypts) {
    const entries = Object.entries(crypts || {}).sort((a, b) => b[1] - a[1]);
    if (!entries.length) {
      container.innerHTML = '<p class="cell-sub">Sin redes detectadas.</p>';
      return;
    }
    const total = entries.reduce((acc, [, v]) => acc + v, 0) || 1;
    container.innerHTML = entries
      .map(([name, count]) => {
        const pct = Math.round((count / total) * 100);
        const cls = name === "Abierta" || name === "WEP" ? "is-busy" : name === "WPA3" ? "is-good" : "";
        return `
          <div class="bar-row">
            <strong>${esc(name)}</strong>
            <div class="bar-track" aria-hidden="true">
              <div class="bar-fill ${cls}" style="width:${pct}%"></div>
            </div>
            <span class="mono" style="text-align:end">${count} (${pct}%)</span>
          </div>
        `;
      })
      .join("");
  }

  function renderSummary() {
    const d = state.data;
    if (!d) return;

    $("#kpi-total").textContent = formatNumber(d.counts.total);
    $("#kpi-active-sub").textContent = `${formatNumber(d.counts.online || 0)} online · ${formatNumber(d.counts.offline || 0)} offline`;
    $("#kpi-aps").textContent = formatNumber(d.counts.aps);
    $("#kpi-open-sub").textContent = `${formatNumber(d.counts.open_aps)} sin cifrado`;
    $("#kpi-clients").textContent = formatNumber(d.counts.clients);
    $("#kpi-bridged-sub").textContent = `${formatNumber(d.counts.bridged)} en modo puente`;
    $("#kpi-sdr").textContent = formatNumber(d.counts.sdr || 0);

    const gps = d.gps || { fix: 0 };
    const gpsCard = $("#kpi-gps-card");
    gpsCard.classList.remove("good", "warn", "danger");
    if (gps.fix >= 3) {
      gpsCard.classList.add("good");
      $("#kpi-gps").textContent = "Fix 3D";
      $("#kpi-gps-sub").textContent = `${Number(gps.lat).toFixed(5)}, ${Number(gps.lon).toFixed(5)} · ${Math.round(gps.alt)} m`;
    } else if (gps.fix === 2) {
      gpsCard.classList.add("warn");
      $("#kpi-gps").textContent = "Fix 2D";
      $("#kpi-gps-sub").textContent = `${Number(gps.lat).toFixed(5)}, ${Number(gps.lon).toFixed(5)}`;
    } else {
      gpsCard.classList.add("danger");
      $("#kpi-gps").textContent = "Sin fix";
      $("#kpi-gps-sub").textContent = "Esperando satélites";
    }

    $("#kpi-alerts").textContent = formatNumber(d.alerts.length);
    const runningSources = d.sources.filter((s) => s.running).length;
    $("#kpi-sources-sub").textContent = `${runningSources} de ${d.sources.length} fuentes activas`;

    renderChannelBars($("#chart-channels-mini"), d.channels, 8);
    renderCryptBars($("#chart-crypts"), d.crypts);

    const topAps = d.devices
      .filter((dev) => dev.type === "Wi-Fi AP" && dev.signal !== null)
      .sort((a, b) => (b.signal ?? -999) - (a.signal ?? -999))
      .slice(0, 10)
      .map((dev) => ({
        key: dev.key,
        name: { display: `<span class="cell-primary">${esc(dev.name)}</span>`, sort: dev.name, export: dev.name },
        mac: dev.mac,
        channel: { display: esc(dev.channel || "—"), sort: parseInt(dev.channel, 10) || 0, export: dev.channel || "" },
        signal: { display: renderSignal(dev.signal), sort: dev.signal ?? -999, export: dev.signal !== null ? `${dev.signal} dBm` : "" },
        crypt: { display: renderCryptBadge(dev.crypt), sort: cryptLabel(dev.crypt), export: cryptLabel(dev.crypt) },
        clients: dev.clients_count || 0,
        manuf: dev.manuf || "",
      }));

    tables.topAps.clear().rows.add(topAps).draw(false);
  }

  function renderDevicesTable() {
    const d = state.data;
    if (!d) return;
    const now = Math.floor(Date.now() / 1000);

    const rows = d.devices
      .filter((dev) => {
        if (state.view === "aps" && dev.type !== "Wi-Fi AP") return false;
        if (state.view === "clientes" && dev.type !== "Wi-Fi Client") return false;
        if (state.view === "sdr" && !dev.is_sdr) return false;
        if (state.channelFilter && dev.channel !== state.channelFilter) return false;
        if (state.activeFilter === "online" && !dev.online) return false;
        if (state.activeFilter === "offline" && dev.online) return false;
        if (state.activeFilter === "60" || state.activeFilter === "300") {
          const secs = Number(state.activeFilter);
          if (!dev.last_time || now - dev.last_time > secs) return false;
        }
        return true;
      })
      .map((dev) => ({
        key: dev.key || dev.mac,
        online: { display: renderOnlineBadge(dev.online), sort: dev.online ? 1 : 0, filter: dev.online ? "Online" : "Offline", export: dev.online ? "Online" : "Offline" },
        name: { display: `<span class="cell-primary">${esc(dev.name)}</span>`, sort: dev.name, filter: dev.name, export: dev.name },
        manuf: dev.manuf || "",
        mac: dev.mac || "",
        type: { display: renderTypeBadge(dev.type), sort: typeLabel(dev.type), filter: typeLabel(dev.type), export: typeLabel(dev.type) },
        channel: { display: esc(dev.channel || "—"), sort: parseInt(dev.channel, 10) || 0, filter: dev.channel || "", export: dev.channel || "" },
        signal: { display: renderSignal(dev.signal), sort: dev.signal ?? -999, filter: dev.signal ?? "", export: dev.signal !== null ? `${dev.signal} dBm` : "" },
        crypt: { display: renderCryptBadge(dev.crypt), sort: cryptLabel(dev.crypt), filter: cryptLabel(dev.crypt), export: cryptLabel(dev.crypt) },
        packets: { display: formatNumber(dev.packets), sort: dev.packets || 0, export: dev.packets || 0 },
        last_time: { display: formatAgo(dev.last_time), sort: dev.last_time || 0, export: formatDateTime(dev.last_time) },
      }));

    $("#table-count").textContent = `${formatNumber(rows.length)} dispositivos`;
    tables.devices.clear().rows.add(rows).draw(false);
  }

  function renderSources() {
    const d = state.data;
    if (!d) return;
    const grid = $("#sources-grid");
    if (!d.sources.length) {
      grid.innerHTML = '<article class="panel-card"><div class="panel-body">No hay fuentes configuradas.</div></article>';
      return;
    }
    grid.innerHTML = d.sources
      .map(
        (s) => `
        <article class="panel-card">
          <div class="panel-head">
            <h2>🔌 ${esc(s.name)}</h2>
            <span class="badge ${s.running ? "badge-good" : "badge-danger"}">
              ${s.running ? (s.paused ? "Pausada" : "Activa") : "Detenida"}
            </span>
          </div>
          <div class="panel-body">
            <div class="detail-grid">
              <div class="detail-item">
                <div class="detail-item-label">Interfaz / Origen</div>
                <div class="detail-item-val mono">${esc(s.interface || "—")}</div>
              </div>
              <div class="detail-item">
                <div class="detail-item-label">Driver</div>
                <div class="detail-item-val mono">${esc(s.type || "—")}</div>
              </div>
              <div class="detail-item">
                <div class="detail-item-label">Paquetes</div>
                <div class="detail-item-val mono">${formatNumber(s.packets)}</div>
              </div>
              <div class="detail-item">
                <div class="detail-item-label">Canal</div>
                <div class="detail-item-val mono">${esc(s.channel || (s.hopping ? "Hopping" : "—"))}</div>
              </div>
            </div>
            ${s.error ? `<div class="alert-banner" style="margin-top:12px">${esc(s.error)}</div>` : ""}
          </div>
        </article>
      `
      )
      .join("");
  }

  function renderAlerts() {
    const d = state.data;
    if (!d) return;
    const rows = d.alerts.map((a) => ({
      header: { display: `<span class="badge badge-warn">${esc(a.header)}</span>`, sort: a.header, filter: a.header, export: a.header },
      text: a.text || "",
      macs: `${a.source_mac || "—"} → ${a.dest_mac || "—"}`,
      timestamp: { display: formatDateTime(a.timestamp), sort: a.timestamp || 0, export: formatDateTime(a.timestamp) },
    }));
    tables.alerts.clear().rows.add(rows).draw(false);
  }

  function updateChannelSelect(channels) {
    const sel = $("#filter-channel");
    const prev = sel.value;
    sel.innerHTML =
      '<option value="">Todos los canales</option>' +
      channels.map((c) => `<option value="${esc(c.channel)}">Canal ${esc(c.channel)} (${c.devices})</option>`).join("");
    sel.value = prev;
  }

  function updateOsmMap(lat, lon, force = false) {
    const frame = $("#gps-osm-frame");
    const empty = $("#gps-map-empty");
    const link = $("#gps-osm-link");

    if (!lat && !lon) {
      frame.hidden = true;
      empty.hidden = false;
      link.href = "https://www.openstreetmap.org/";
      return;
    }

    frame.hidden = false;
    empty.hidden = true;
    const latNum = Number(lat);
    const lonNum = Number(lon);
    link.href = `https://www.openstreetmap.org/?mlat=${latNum.toFixed(6)}&mlon=${lonNum.toFixed(6)}#map=16/${latNum.toFixed(6)}/${lonNum.toFixed(6)}`;

    if (!force && state.lastMapCoord) {
      const dLat = Math.abs(state.lastMapCoord.lat - latNum);
      const dLon = Math.abs(state.lastMapCoord.lon - lonNum);
      if (dLat < 0.0004 && dLon < 0.0004) return;
    }

    const delta = 0.004;
    const bbox = `${(lonNum - delta).toFixed(6)},${(latNum - delta).toFixed(6)},${(lonNum + delta).toFixed(6)},${(latNum + delta).toFixed(6)}`;
    frame.src = `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${latNum.toFixed(6)},${lonNum.toFixed(6)}`;
    state.lastMapCoord = { lat: latNum, lon: lonNum };
  }

  function renderGpsView(forceMap = false) {
    const gps = state.data?.gps;
    if (!gps) return;

    const fixCard = $("#gps-page-fix-card");
    fixCard.classList.remove("good", "warn", "danger");
    if (gps.fix >= 3) {
      fixCard.classList.add("good");
      $("#gps-fix-val").textContent = "Fix 3D";
    } else if (gps.fix === 2) {
      fixCard.classList.add("warn");
      $("#gps-fix-val").textContent = "Fix 2D";
    } else {
      fixCard.classList.add("danger");
      $("#gps-fix-val").textContent = "Sin fix";
    }
    $("#gps-conn-sub").textContent = gps.connected ? `Conectado (${gps.name || "gpsd"})` : "Desconectado";

    $("#gps-sats-val").textContent = `${gps.satellites_used || 0} / ${gps.satellites_visible || 0}`;
    $("#gps-cn0-sub").textContent = `C/N0: ${Number(gps.signal_cn0 || 0).toFixed(1)} dB-Hz · Calidad: ${gps.signal_quality || 0}%`;

    const speedKmh = (Number(gps.speed || 0) * 3.6).toFixed(1);
    $("#gps-alt-val").textContent = `${Number(gps.alt || 0).toFixed(1)} m`;
    $("#gps-speed-sub").textContent = `Vel: ${speedKmh} km/h · Rumbo: ${Number(gps.heading || 0).toFixed(0)}°`;

    $("#gps-prec-val").textContent = `±${Number(gps.precision_h || 0).toFixed(1)} m`;
    $("#gps-dop-sub").textContent = `HDOP: ${Number(gps.hdop || 0).toFixed(2)} · VDOP: ${Number(gps.vdop || 0).toFixed(2)}`;

    updateOsmMap(gps.lat, gps.lon, forceMap);

    $("#gps-tech-grid").innerHTML = `
      <div class="detail-item">
        <div class="detail-item-label">Latitud</div>
        <div class="detail-item-val mono">${Number(gps.lat || 0).toFixed(6)}°</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Longitud</div>
        <div class="detail-item-val mono">${Number(gps.lon || 0).toFixed(6)}°</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Precisión Horizontal / Vertical</div>
        <div class="detail-item-val mono">±${Number(gps.precision_h || 0).toFixed(1)} m / ±${Number(gps.precision_v || 0).toFixed(1)} m</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Velocidad</div>
        <div class="detail-item-val mono">${speedKmh} km/h (${Number(gps.speed || 0).toFixed(2)} m/s)</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Origen</div>
        <div class="detail-item-val mono">${esc(gps.definition || gps.name || "—")}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Última señal GPS</div>
        <div class="detail-item-val mono">${formatDateTime(gps.time_sec)}</div>
      </div>
    `;

    const sats = gps.satellites || [];
    $("#gps-sats-badge").textContent = `${sats.length} satélites`;
    const rows = sats.map((s) => {
      const badgeCls = s.cn0 >= 30 ? "badge-good" : s.cn0 >= 18 ? "badge-warn" : "badge-danger";
      return {
        prn: { display: `PRN ${esc(s.id)}`, sort: Number(s.id) || 0, export: `PRN ${s.id}` },
        constellation: { display: `<span class="badge badge-accent">${esc(s.constellation)}</span>`, sort: s.constellation, filter: s.constellation, export: s.constellation },
        used: { display: `<span class="badge ${s.used ? "badge-good" : ""}">${s.used ? "En uso" : "Visible"}</span>`, sort: s.used ? 1 : 0, filter: s.used ? "En uso" : "Visible", export: s.used ? "En uso" : "Visible" },
        cn0: {
          display: `<span class="badge ${badgeCls} mono">${s.cn0 || 0} dB-Hz</span>`,
          sort: Number(s.cn0) || 0,
          export: `${s.cn0 || 0} dB-Hz`,
        },
        elevation: { display: s.elevation >= 0 ? `${s.elevation}°` : "—", sort: Number(s.elevation) || -1, export: s.elevation >= 0 ? `${s.elevation}°` : "" },
        azimuth: { display: `${s.azimuth}°`, sort: Number(s.azimuth) || 0, export: `${s.azimuth}°` },
      };
    });
    tables.sats.clear().rows.add(rows).draw(false);
  }

  function renderCurrentView() {
    if (!state.data) return;
    if (state.view === "resumen") renderSummary();
    else if (["aps", "clientes", "sdr", "todos"].includes(state.view)) renderDevicesTable();
    else if (state.view === "canales") renderChannelBars($("#chart-channels-full"), state.data.channels, 0);
    else if (state.view === "fuentes") renderSources();
    else if (state.view === "gps") renderGpsView(false);
    else if (state.view === "alertas") renderAlerts();
  }

  // =========================================================================
  // Gestión de Logs (listar, ver, compactar y eliminar)
  // =========================================================================

  function showLogsFeedback(message, isError = false) {
    const el = $("#logs-feedback");
    if (!el) return;
    el.textContent = message;
    el.classList.toggle("is-error", isError);
    el.hidden = false;
  }

  function renderLogKindBadge(file) {
    if (file.is_db) return '<span class="badge badge-accent">Base histórica</span>';
    if (file.is_compressed) return '<span class="badge badge-good">Compactado</span>';
    if (file.kind === "Kismet DB") return '<span class="badge badge-warn">Kismet DB</span>';
    return `<span class="badge">${esc(file.kind)}</span>`;
  }

  async function fetchLogs() {
    try {
      const res = await fetch("/api/logs", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `Error HTTP ${res.status}`);

      $("#nav-count-logs").textContent = data.file_count;
      $("#logs-total-size").textContent = formatBytes(data.total_size);
      $("#logs-file-count").textContent = `${data.file_count} archivo${data.file_count === 1 ? "" : "s"}`;
      $("#logs-uncompressed-size").textContent = formatBytes(data.uncompressed_size);
      $("#logs-compressed-count").textContent = formatNumber(data.compressed_count);
      $("#logs-disk-free").textContent = data.disk_total
        ? `${formatBytes(data.disk_free)} / ${formatBytes(data.disk_total)}`
        : formatBytes(data.disk_free);
      $("#logs-dir-path").textContent = data.logs_dir || "—";

      const rows = (data.files || []).map((f) => {
        const activeTag = f.is_active ? ' <span class="badge badge-good">Activo</span>' : "";
        const compactLabel = f.is_db ? "VACUUM" : "Compactar";
        const encodedName = encodeURIComponent(f.name);
        const actions = `
          <div class="log-actions">
            ${f.can_view ? `<button type="button" class="btn btn-sm" data-log-action="view" data-log-name="${esc(f.name)}" aria-label="Ver ${esc(f.name)}">👁️ Ver</button>` : ""}
            <a class="btn btn-sm" href="/api/logs/download?name=${encodedName}" download aria-label="Descargar ${esc(f.name)}">⬇️</a>
            <button type="button" class="btn btn-sm" data-log-action="compact" data-log-name="${esc(f.name)}" ${f.can_compact ? "" : "disabled"} aria-label="${compactLabel} ${esc(f.name)}">🗜️ ${compactLabel}</button>
            <button type="button" class="btn btn-sm btn-danger" data-log-action="delete" data-log-name="${esc(f.name)}" ${f.can_delete ? "" : "disabled"} aria-label="Eliminar ${esc(f.name)}">🗑️ Eliminar</button>
          </div>
        `;
        return {
          name: {
            display: `<span class="mono">${esc(f.name)}</span>${activeTag}`,
            sort: f.name.toLowerCase(),
            filter: f.name,
            export: f.name,
          },
          kind: {
            display: renderLogKindBadge(f),
            sort: f.kind,
            filter: f.kind,
            export: f.kind,
          },
          size: {
            display: formatBytes(f.size),
            sort: Number(f.size) || 0,
            export: formatBytes(f.size),
          },
          mtime: {
            display: formatDateTime(f.mtime),
            sort: Number(f.mtime) || 0,
            export: formatDateTime(f.mtime),
          },
          actions,
        };
      });

      tables.logs.clear().rows.add(rows).draw(false);
    } catch (err) {
      if (state.view === "logs") {
        showLogsFeedback(`No se pudieron cargar los logs: ${err.message}`, true);
      }
    }
  }

  async function openLogViewer(name) {
    const dialog = $("#log-dialog");
    $("#log-dialog-title").textContent = name;
    $("#log-dialog-subtitle").textContent = "Cargando archivo...";
    $("#log-dialog-download").href = `/api/logs/download?name=${encodeURIComponent(name)}`;
    $("#log-dialog-body").innerHTML = '<p class="cell-sub">Leyendo contenido...</p>';
    if (!dialog.open) dialog.showModal();

    try {
      const res = await fetch(`/api/logs/view?name=${encodeURIComponent(name)}&tail=250`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `Error HTTP ${res.status}`);

      $("#log-dialog-subtitle").textContent = `${data.kind} · ${formatBytes(data.size)} · Modificado: ${formatDateTime(data.mtime)}`;

      if (data.mode === "text") {
        const note = data.truncated
          ? `<p class="cell-sub" style="margin:0">Mostrando las últimas ${data.lines} líneas (archivo truncado para vista previa).</p>`
          : "";
        const content = data.content ? esc(data.content) : "(Archivo vacío)";
        $("#log-dialog-body").innerHTML = `${note}<pre class="log-preview">${content}</pre>`;
      } else if (data.mode === "sqlite") {
        const tablesHtml = (data.tables || []).length
          ? `<div class="detail-grid">${data.tables
              .map(
                (t) => `
                  <div class="detail-item">
                    <div class="detail-item-label">${esc(t.name)}</div>
                    <div class="detail-item-val mono">${t.rows === null ? "—" : formatNumber(t.rows) + " filas"}</div>
                  </div>
                `
              )
              .join("")}</div>`
          : '<p class="cell-sub">Sin tablas registradas.</p>';

        const msgsHtml = (data.messages || []).length
          ? `
            <div>
              <div class="detail-item-label" style="margin-bottom:8px">Últimos mensajes en el log (${data.messages.length})</div>
              <pre class="log-preview">${data.messages
                .map((m) => `[${formatDateTime(m.time)}] ${m.type}: ${m.text}`)
                .map(esc)
                .join("\n")}</pre>
            </div>
          `
          : "";

        $("#log-dialog-body").innerHTML = `
          <div>
            <div class="detail-item-label" style="margin-bottom:8px">Tablas en la base SQLite</div>
            ${tablesHtml}
          </div>
          ${msgsHtml}
        `;
      } else {
        $("#log-dialog-body").innerHTML = `<p class="cell-sub">${esc(data.note || "Archivo binario sin vista previa.")}</p>`;
      }
    } catch (err) {
      $("#log-dialog-body").innerHTML = `<div class="alert-banner">${esc(err.message)}</div>`;
    }
  }

  async function compactLog(name, btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/logs/compact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `Error HTTP ${res.status}`);

      const msg =
        data.action === "vacuum"
          ? `Base ${data.name} compactada (VACUUM): ${formatBytes(data.before_size)} → ${formatBytes(data.after_size)} (ahorro: ${formatBytes(data.saved_bytes)}).`
          : `Compactado ${data.name} → ${data.new_name}: ${formatBytes(data.before_size)} → ${formatBytes(data.after_size)} (ahorro: ${formatBytes(data.saved_bytes)}).`;
      showLogsFeedback(msg, false);
      await fetchLogs();
    } catch (err) {
      showLogsFeedback(`Error al compactar ${name}: ${err.message}`, true);
      if (btn) btn.disabled = false;
    }
  }

  async function compactAllLogs() {
    const btn = $("#btn-logs-compact-all");
    btn.disabled = true;
    try {
      const res = await fetch("/api/logs/compact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `Error HTTP ${res.status}`);

      const count = (data.compacted || []).length;
      const skipped = (data.skipped || []).length;
      if (count === 0) {
        showLogsFeedback("No hay archivos pendientes para compactar.", false);
      } else {
        const extra = skipped ? ` (${skipped} omitidos)` : "";
        showLogsFeedback(`Se compactaron ${count} archivo(s)${extra}. Espacio ahorrado: ${formatBytes(data.saved_bytes)}.`, false);
      }
      await fetchLogs();
    } catch (err) {
      showLogsFeedback(`Error al compactar logs: ${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteLog(name, btn) {
    if (!window.confirm(`¿Eliminar definitivamente el archivo "${name}"? Esta acción no se puede deshacer.`)) {
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/logs/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `Error HTTP ${res.status}`);

      showLogsFeedback(`Eliminado ${data.name}. Espacio liberado: ${formatBytes(data.freed_bytes)}.`, false);
      await fetchLogs();
    } catch (err) {
      showLogsFeedback(`Error al eliminar ${name}: ${err.message}`, true);
      if (btn) btn.disabled = false;
    }
  }

  // =========================================================================
  // Modal de detalle de dispositivo (nativo <dialog>)
  // =========================================================================

  function buildSparkline(values) {
    const valid = (values || []).filter((v) => v < 0 && v > -120);
    if (valid.length < 2) {
      return '<p class="cell-sub" style="margin:0">Todavía no hay suficientes muestras de señal en el último minuto.</p>';
    }
    const min = Math.min(...valid) - 2;
    const max = Math.max(...valid) + 2;
    const span = Math.max(1, max - min);
    const w = 600;
    const h = 90;
    const step = w / (valid.length - 1);

    const pts = valid
      .map((v, i) => {
        const x = (i * step).toFixed(1);
        const y = (h - ((v - min) / span) * (h - 14) - 7).toFixed(1);
        return `${x},${y}`;
      })
      .join(" ");

    return `
      <svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Evolución de señal dBm en el último minuto">
        <polyline fill="none" stroke="var(--fs-accent)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />
      </svg>
    `;
  }

  async function openDeviceDetail(key) {
    const dialog = $("#device-dialog");
    $("#dialog-title").textContent = "Cargando dispositivo...";
    $("#dialog-subtitle").textContent = key;
    $("#dialog-body").innerHTML = '<p class="cell-sub">Consultando Kismet...</p>';
    if (!dialog.open) dialog.showModal();

    try {
      const res = await fetch(`/api/device/${encodeURIComponent(key)}`);
      const dev = await res.json();
      if (!res.ok || dev.error) throw new Error(dev.error || "Error al consultar dispositivo");

      $("#dialog-title").textContent = dev.name;
      $("#dialog-subtitle").textContent = `${dev.online ? "Online" : "Offline"} · ${dev.mac} · ${dev.type} · ${dev.manuf}`;

      const clientsHtml = dev.clients?.length
        ? `<div class="chip-list">${dev.clients.map((m) => `<span class="badge mono">${esc(m)}</span>`).join("")}</div>`
        : '<span class="cell-sub">Ninguno asociado</span>';

      const probedHtml = dev.probed_all?.length
        ? `<div class="chip-list">${dev.probed_all.map((s) => `<span class="badge badge-accent">${esc(s)}</span>`).join("")}</div>`
        : '<span class="cell-sub">Ninguna red consultada</span>';

      $("#dialog-body").innerHTML = `
        <div class="detail-grid">
          <div class="detail-item">
            <div class="detail-item-label">Señal actual / máx / mín</div>
            <div class="detail-item-val mono">${dev.signal ?? "—"} / ${dev.signal_max ?? "—"} / ${dev.signal_min ?? "—"} dBm</div>
          </div>
          <div class="detail-item">
            <div class="detail-item-label">Canal / Frecuencia</div>
            <div class="detail-item-val mono">CH ${esc(dev.channel || "—")} (${dev.freq ? Math.round(dev.freq / 1000) + " MHz" : "—"})</div>
          </div>
          <div class="detail-item">
            <div class="detail-item-label">Cifrado</div>
            <div class="detail-item-val">${esc(dev.crypt || "Sin cifrado")}</div>
          </div>
          <div class="detail-item">
            <div class="detail-item-label">Paquetes totales</div>
            <div class="detail-item-val mono">${formatNumber(dev.packets)} (Datos: ${formatNumber(dev.packets_data)})</div>
          </div>
          <div class="detail-item">
            <div class="detail-item-label">Primera vez visto</div>
            <div class="detail-item-val mono">${formatDateTime(dev.first_time)}</div>
          </div>
          <div class="detail-item">
            <div class="detail-item-label">Última vez visto</div>
            <div class="detail-item-val mono">${formatDateTime(dev.last_time)}</div>
          </div>
        </div>

        <div class="sparkline-box">
          <div class="detail-item-label" style="margin-bottom:8px">Historial de señal (último minuto)</div>
          ${buildSparkline(dev.signal_history)}
        </div>

        ${dev.type === "Wi-Fi AP" ? `
          <div>
            <div class="detail-item-label" style="margin-bottom:8px">Clientes asociados (${dev.clients?.length || 0})</div>
            ${clientsHtml}
          </div>
        ` : `
          <div>
            <div class="detail-item-label" style="margin-bottom:8px">Redes consultadas (Probe Requests)</div>
            ${probedHtml}
          </div>
        `}
      `;
    } catch (err) {
      $("#dialog-body").innerHTML = `<div class="alert-banner">${esc(err.message)}</div>`;
    }
  }

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of $$('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }

  // =========================================================================
  // Polling de datos desde /api/snapshot
  // =========================================================================

  function setStatus(mode, text) {
    const pill = $("#live-pill");
    pill.classList.remove("is-paused", "is-error");
    if (mode === "paused") pill.classList.add("is-paused");
    if (mode === "error") pill.classList.add("is-error");
    $("#live-text").textContent = text;
  }

  async function fetchSnapshot() {
    const banner = $("#error-banner");
    try {
      const res = await fetch("/api/snapshot", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok || json.error) {
        throw new Error(json.error || `Error HTTP ${res.status}`);
      }

      state.data = json;
      banner.hidden = true;

      $("#kismet-version").textContent = `Kismet ${json.system.version || ""}`.trim();
      $("#nav-count-aps").textContent = json.counts.aps;
      $("#nav-count-clients").textContent = json.counts.clients;
      $("#nav-count-sdr").textContent = json.counts.sdr || 0;
      $("#nav-count-all").textContent = json.counts.total;
      $("#nav-count-sources").textContent = json.sources.length;
      $("#nav-count-alerts").textContent = json.alerts.length;

      const gps = json.gps || { fix: 0 };
      $("#sys-gps").textContent = gps.fix >= 3 ? `3D · ${Math.round(gps.alt)}m` : gps.fix === 2 ? "2D" : "Sin fix";

      const memMb = json.system.memory_kb ? `${Math.round(json.system.memory_kb / 1024)} MB` : "—";
      $("#sys-mem").textContent = memMb;
      $("#sys-active").textContent = json.counts.active_60s;
      $("#sys-updated").textContent = new Date().toLocaleTimeString("es-AR");

      updateChannelSelect(json.channels);
      if (!state.paused) setStatus("live", "En vivo");
      renderCurrentView();
    } catch (err) {
      banner.textContent = err.message;
      banner.hidden = false;
      setStatus("error", "Sin conexión");
    }
  }

  function startPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (!state.paused && !document.hidden) fetchSnapshot();
    }, 5000);
  }

  // =========================================================================
  // Eventos de UI
  // =========================================================================

  $$(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });

  $$("[data-jump]").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.jump));
  });

  $("#btn-theme").addEventListener("click", toggleTheme);
  $("#btn-font-dec").addEventListener("click", () => adjustScale(-0.08));
  $("#btn-font-inc").addEventListener("click", () => adjustScale(0.08));
  $("#btn-refresh").addEventListener("click", () => {
    fetchSnapshot();
    if (state.view === "logs") fetchLogs();
  });
  $("#btn-gps-recenter").addEventListener("click", () => renderGpsView(true));
  $("#btn-logs-refresh").addEventListener("click", fetchLogs);
  $("#btn-logs-compact-all").addEventListener("click", compactAllLogs);

  $("#logs-body").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-log-action]");
    if (!btn) return;
    const action = btn.dataset.logAction;
    const name = btn.dataset.logName;
    if (!name) return;
    if (action === "view") openLogViewer(name);
    else if (action === "compact") compactLog(name, btn);
    else if (action === "delete") deleteLog(name, btn);
  });

  $("#btn-pause").addEventListener("click", (e) => {
    state.paused = !state.paused;
    e.currentTarget.setAttribute("aria-pressed", String(state.paused));
    e.currentTarget.textContent = state.paused ? "▶️ Reanudar" : "⏸️ Pausar";
    setStatus(state.paused ? "paused" : "live", state.paused ? "Pausado" : "En vivo");
    if (!state.paused) fetchSnapshot();
  });

  $("#btn-menu").addEventListener("click", () => {
    const sb = $("#sidebar");
    const open = sb.classList.toggle("is-open");
    $("#btn-menu").setAttribute("aria-expanded", String(open));
  });

  $("#filter-channel").addEventListener("change", (e) => {
    state.channelFilter = e.target.value;
    renderDevicesTable();
  });

  $("#filter-active").addEventListener("change", (e) => {
    state.activeFilter = e.target.value;
    renderDevicesTable();
  });

  function handleRowActivate(e) {
    const tr = e.target.closest("tr[data-key]");
    if (!tr) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    if (e.type === "keydown") e.preventDefault();
    openDeviceDetail(tr.dataset.key);
  }

  $("#devices-body").addEventListener("click", handleRowActivate);
  $("#devices-body").addEventListener("keydown", handleRowActivate);
  $("#top-aps-body").addEventListener("click", handleRowActivate);
  $("#top-aps-body").addEventListener("keydown", handleRowActivate);

  // Inicio
  initDataTables();
  fetchSnapshot();
  fetchLogs();
  startPolling();
})();
