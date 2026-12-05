# 📡 Kismet + Panel Footstrap (Docker)

Contenedor todo-incluido con **Kismet**, **SDR (`rtl_433`)**, soporte **GPS (`gpsd`)**, captura remota SSH desde **OpenWrt** y el **Panel Web Footstrap** con **HTTPS nativo**.

## 1. 📂 Carpetas editables por el usuario

Al iniciar por primera vez, el contenedor crea los archivos base dentro de `datos/` (con tu propio usuario/permisos para que los edites sin `sudo`):

| Carpeta | Contenido editable |
| :--- | :--- |
| `datos/config/` | `kismet_site.conf`, `kismet_httpd.conf` (usuario/clave) y `ssh/` (llaves opcionales) |
| `datos/ssl/` | `cert.pem` y `key.pem` (si está vacía se genera un autofirmado; si ponés los tuyos usa esos) |
| `datos/logs/` | Bases `.kismet`, `dispositivos.db` (SQLite histórica Online/Offline) y logs persistentes |

## 2. 🚀 Compilar y levantar con Docker Compose

```bash
docker compose up -d --build
```

- **Panel Footstrap (HTTPS):** `https://127.0.0.1:8443`
- **Kismet original (HTTP):** `http://127.0.0.1:2501`

## 3. 🛠️ Comandos útiles

```bash
# Ver logs en vivo
docker compose logs -f

# Reiniciar tras editar datos/config/ o datos/ssl/
docker compose restart

# Detener todo limpiamente
docker compose down
```
