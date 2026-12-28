# 📡 Kismet + Panel Footstrap (Docker)

Contenedor todo-incluido con **Kismet**, **SDR (`rtl_433`)**, soporte **GPS (`gpsd`)**, captura remota SSH desde **OpenWrt** y el **Panel Web Footstrap** con **HTTPS nativo** y gestión integrada de logs.

## 1. ✨ Funcionalidades del Panel

- **📊 Monitoreo en vivo e histórico:** Redes Wi-Fi (APs), Clientes, SDR/RF, Canales, Fuentes, GPS (con mapa OpenStreetMap y satélites) y Alertas, con persistencia SQLite **Online/Offline**.
- **🗂️ Gestión de Logs:** Visualización de archivos en `datos/logs/` con tamaño individual y espacio libre en disco, vista previa (texto, `.gz` y resumen de tablas/mensajes SQLite `.kismet`), descarga, compactación (`gzip` para logs inactivos y `VACUUM` para `dispositivos.db`) y eliminación segura.
- **♿ Accesibilidad:** Interfaz en español (`es-AR`), modo claro/oscuro, escala de texto (`A-`/`A+`) y exportación a portapapeles, CSV e impresión.

## 2. 📂 Carpetas editables por el usuario

Al iniciar por primera vez, el contenedor crea los archivos base dentro de `datos/` (con tu propio usuario/permisos para que los edites sin `sudo`):

| Carpeta | Contenido editable |
| :--- | :--- |
| `datos/config/` | `kismet_site.conf`, `kismet_httpd.conf` (usuario/clave) y `ssh/` (llaves opcionales) |
| `datos/ssl/` | `cert.pem` y `key.pem` (si está vacía se genera un autofirmado; si ponés los tuyos usa esos) |
| `datos/logs/` | Bases `.kismet`, `dispositivos.db` (SQLite histórica Online/Offline) y logs persistentes |

## 3. 🚀 Compilar o descargar desde GHCR

```bash
# Levantar usando la imagen publicada en GHCR
docker compose pull && docker compose up -d

# O compilar localmente desde el Dockerfile
docker compose up -d --build
```

- **Imagen GHCR:** `ghcr.io/juanmaioli/kismetpanel:latest`
- **Panel Footstrap (HTTPS):** `https://127.0.0.1:8443`
- **Kismet original (HTTP):** `http://127.0.0.1:2501`

## 4. 🛠️ Comandos útiles

```bash
# Ver logs en vivo
docker compose logs -f

# Reiniciar tras editar datos/config/ o datos/ssl/
docker compose restart

# Detener todo limpiamente
docker compose down
```
