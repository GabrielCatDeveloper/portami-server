# portami — roadmap del proyecto

## Estado actual (noviembre 2026)

- **App PWA**: completa, desplegada en GitHub Pages (`https://gabrielcatdeveloper.github.io/portami/`).
  - Idioma: es / ca / en.
  - Identidad anónima (Ed25519), backup cifrado con passphrase.
  - Import/Export GeoJSON firmado.
  - WebRTC P2P entre dispositivos emparejados (clave + propuestas + rutas).
  - Notificaciones locales (llegada a parada, propuestas aprobadas).
  - Modo demo para grabación sin GPS.
- **Mock API** (MSW): solo en desarrollo, simula el backend en el navegador.
- **Servidor real**: no existe todavía.

## Hoja de ruta por hitos

### Hito 0 — Servidor mínimo viable (lo que construyo ahora)

- Crear `portami-server/` como proyecto Deno aparte, con su propio repo de GitHub.
- Endpoints REST idénticos a los que la app ya usa (los mocks actuales son la especificación).
- Health endpoint con tres estados: `normal`, `saturated`, `stopped`.
- Persistencia en SQLite (vía `jsr:@db/sqlite`).
- WebSocket para push de muestras GPS de un viaje activo a quien lo consulte.
- Despliegue: instrucciones para ejecutar con `deno task start`.

### Hito 1 — Detección del estado del servidor en la app

- La app pregunta `/health` cada N segundos.
- Estados:
  - `normal` → todo va al servidor real.
  - `saturated` → la app sigue, pero con backoff (espera antes de reintentar).
  - `stopped` → la app reintenta durante unos minutos; si sigue caído, modo offline total (MSW).
- Mientras está en modo offline, la app sigue funcionando con los mocks locales (rutas en IndexedDB, identidad local, sin compartir viajes con otros).

### Hito 2 — Live tracking entre amigos vía WebRTC

- Cuando un usuario inicia un viaje, además de enviar al servidor, **transmite su posición por el canal WebRTC ya existente** a cada dispositivo emparejado (si están conectados).
- Esos amigos ven el bus en su mapa en tiempo real sin pasar por el servidor.
- El servidor es la red de respaldo para usuarios no emparejados.

### Hito 3 — Servidor estable

- Rate limiting por IP / por pubKey.
- TLS (Let's Encrypt / Caddy).
- Logs estructurados.
- Métricas básicas (peticiones/min, latencias).
- Backups de SQLite automatizados.

### Hito 4 — Otras mejoras

- Búsqueda de rutas por nombre.
- Soporte para propuestas que modifican polilínea (diff más rico).
- API de scheduling (filtrar rutas por hora del día, según pidió el usuario).
- App nativa (Tauri/Capacitor) opcional.

## Arquitectura de red

```
┌─────────────────────┐                ┌─────────────────────┐
│  Cliente (PWA)      │   HTTPS / WS   │  Servidor Deno       │
│                     │ ─────────────► │                      │
│ - IndexedDB local   │                │ - SQLite             │
│ - MSW fallback      │ ◄───────────── │ - WebSocket fan-out  │
│ - WebRTC P2P        │                │ - /health            │
└──────────┬──────────┘                └─────────────────────┘
           │
           │ WebRTC DataChannel (entre pares emparejados)
           ▼
┌─────────────────────┐
│  Otro dispositivo   │  ← ve el bus del primero sin servidor
│  del mismo usuario   │
└─────────────────────┘
```

## Decisión: servidor como proyecto aparte

Sí, `portami-server` vive en su propio repo (privado o público, decisión del usuario). La app **no debe** saber nada de Deno — solo habla HTTP/WebSocket.

Razones:
- Despliegues independientes (el server puede reiniciarse sin redeploy de la app).
- Distintos responsables (equipo backend vs frontend).
- Distintos secretos (firma del servidor, claves admin).
- Permite tener instancias alternativas (self-host, federado) sin tocar la app.

## Cómo pruebo el conjunto

```bash
# Terminal 1
cd ../portami-server
deno task start                     # http://localhost:8000

# Terminal 2
cd portami
VITE_API_BASE=http://localhost:8000 npm run dev   # ya no usa MSW
```