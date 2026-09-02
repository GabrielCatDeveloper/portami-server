# portami-server — roadmap

## ⚠️ Regla arquitectónica (no repetir esta confusión)

**El servidor SOLO contiene GPS de los usuarios que tienen activado
el "modo colaborador" (opt-in explícito en Settings). El GPS
compartido entre amigos va SIEMPRE por WebRTC P2P, NUNCA por el
servidor.** Esto se documenta en detalle en
`portami/ROADMAP_FUTURE.md` → "Arquitectura de privacidad — regla
de oro". Si alguien quiere tocar el watcher o el bridge de trip
share, debe leer ambas secciones antes de cambiar nada.

## Estado actual (noviembre 2026)

Servidor Deno desplegado en `https://portami-server-6mv9bn5jhvvb.gabrielcatdev.deno.net/`.

- 12 tests pasan
- KV attached (portami-kv, Connected)
- Endpoints REST: `/health`, `/api/routes`, `/api/routes/nearby`, `/api/routes/:id`, `/api/routes/:id/proposals`, `/api/proposals/:id/votes`, `/api/trips/start|end|:id`, `/api/trips/:id/samples`, `/api/routes/:id/active-buses`, `/api/active-buses`, `/api/routes/:id/stop-request`, `/api/routes/:id/bus-reports`, `/api/incidents`, `/api/detours`, `/api/journey-plan`
- WebSocket en `/ws` para push de muestras GPS
- Health endpoint con estados `normal` / `saturated` / `stopped` + override manual
- 4 rutas seed (Madrid, BCN)
- 4 tests de journey planner

## Persistencia — roadmap

### Hito 3 — Servidor estable (en producción)

- Rate limiting por IP / por pubKey.
- TLS (Caddy delante del Deno).
- Logs estructurados (JSON a stdout, picked up por Deno Deploy).
- Métricas básicas: peticiones/min, latencia p50/p95/p99, errores por endpoint.
- Backups de KV automatizados.
- Smoke tests contra el server desplegado antes de cada deploy.

#### Hito 3b — Fix del bug "Server down" falso (noviembre 2026)

Reportado por el cliente: la app muestra "Servidor caído" o
"Modo offline" cuando el server está perfectamente vivo. Tres
causas concurrentes:

1. **CORS devuelve un origin equivocado cuando el `Origin` no
   está en la allow-list** (`main.ts:70-76`):
   ```ts
   app.use(
     '*',
     cors({
       origin: (
         origin,
       ) => (origin && corsOrigins.includes(origin) ? origin : corsOrigins[0]),
     }),
   );
   ```
   Si el cliente está en un origin que no está en la lista (preview
   local, una PR preview, un deploy con un subdominio nuevo, etc.),
   el server responde `Access-Control-Allow-Origin: <primer
   origin de la lista>`. El browser compara contra el `Origin` que
   envió y BLOQUEA la respuesta → la app ve un CORS error → el
   `catch` del poll() se ejecuta → la UI asume "server caído".
   **Fix**: cuando el origin no está en la allow-list, devolver
   `undefined` o el origin que el cliente envió (si está en la
   lista). Nunca devolver un origin distinto.
2. **Warmup de 10 s tras restart** (`status.ts:35`):
   `warmupMs = 10_000` → el server devuelve `status: 'stopped'`
   durante 10 segundos después de cada deploy. El cliente
   interpreta 'stopped' como "server caído". Reducir a 2-3 s o
   hacer configurable vía `PORTAMI_WARMUP_MS` (ya existe la var,
   solo ajustar el default).
3. **No hay forma de distinguir "el server está vivo pero el
   poll falló" de "el server está caído"**. La app no puede
   mostrar "error de red" vs "server reporta caído". Esto es
   parcialmente del cliente, pero el server puede ayudar
   devolviendo `lastError` o un campo `ts` fiable (ya está).

### Hito 4 — Persistencia de viajes (servidor)

Hoy `t.activeTrip` y `t.plannedRoute` son volátiles en la app. Roadmap:

1. **Endpoint de estado del viaje** en el server:
   - `POST /api/trips/:id/state` — guarda snapshot del viaje activo (waypoints, ruta planeada, startedAt).
   - `GET /api/trips/:id` — ya existe, ampliar para devolver `state` con los datos guardados.
2. **Recuperación cross-device**: si el usuario cambia de dispositivo, al iniciar un viaje nuevo el server le devuelve los viajes activos recientes para evitar duplicados.
3. **TTL**: tras 7 días sin updates, el server marca el viaje como `ended` automáticamente.
4. **Privacidad**: solo el `reportedBy` (anonId) puede recuperar/actualizar su propio viaje. Cross-device sólo si la `pubKey` firmada coincide.

#### Hito 4b — "Sin batería" (noviembre 2026)

Reportado por el usuario: si a un usuario se le queda el teléfono
sin batería durante un viaje, los amigos deben poder saber **dónde
se le vio por última vez**, para poder ir a buscarlo. Hoy esto
no es posible: cuando el cliente muere, no emite más samples, y
los amigos no tienen un punto de referencia ("estaba en X hace
5 minutos, dejó de moverse").

Diseño:

1. El cliente ya hace `POST /api/trips/:id/samples` cada 10 s con la
   posición actual. Esos samples se persisten en el server (Hito 4
   sienta las bases, pero el sample más reciente es volatile en
   el flujo actual: solo se guarda como parte del snapshot del
   viaje al hacer `end-trip`).
2. Necesitamos un endpoint explícito para "última posición conocida":
   - `GET /api/trips/:id/last-location` — devuelve `{ lat, lng, ts,
     accuracy, routeId, routeName }` o 404 si el viaje no existe
     o lleva más de N horas sin updates.
   - La frecuencia de muestreo actual (10 s en el watcher +
     `sendEveryMs` configurable) ya es suficiente para que la
     "última posición" tenga resolución práctica de un par de
     manzanas.
3. **TTL de la "última posición"**: tras 24 h sin samples
   frescos, el server la marca como `stale: true` y la UI muestra
   "Última posición hace >24 h" en lugar de ofrecer un punto
   en el mapa.
4. **Privacy**:
   - Solo accesible a los `pairedDevices` del anonId emisor (los
     que estén emparejados en el momento de la consulta).
   - El endpoint exige `pubKey` firmada en el header, igual que el
     resto de POSTs firmados.
   - Logs en el server de cada consulta (`who`, `when`, `from IP`)
     para detectar scraping.
5. **Edge case: el bus/tren no para donde debería**. Si el
   dispositivo dejó de moverse dentro de la polilínea de la ruta
   (vs. fuera), el server puede inferir que el usuario **esperó
   en una parada** vs. **cayó enfermo en un punto aleatorio**. La
   UI puede mostrar:
   - "Última posición: parada X, hace 8 min" (probable espera
     legítima)
   - "Última posición: a 200 m de la parada más cercana, hace 3 min"
     (alerta, no se mueve)
6. **Hito 4b.1 — UI cliente**:
   - En la página `/following`, debajo del mapa del viaje activo,
     mostrar la "última posición conocida" con un timestamp
     relativo ("hace 5 min", "hace 2 h"). Si `stale`, mostrar el
     chip "STALE" en lugar de la posición.
   - Botón discreto "Ver ruta que estaba siguiendo" que traza la
     polilínea + la posición actual.
   - CTA secundario "Llamar a emergencias" (link tel: al 112 o
     configurable).

Orden recomendado: hacer 1, 2 y 6b.1 antes que el resto; 3 y 4
pueden esperar.

### Hito 5 — Otras mejoras

- Búsqueda de rutas por nombre.
- Filtro de planificación por hora del día (`departAfter` ya se respeta; falta un modo "salidas a las HH:MM").
- Endpoint para notificar fin de viaje compartido a través de push del server (los amigos reciben push incluso si su app está en background).
- Cache de rutas populares (Edge cache con TTL corto).

## Arquitectura de red

```
┌─────────────────────┐                ┌─────────────────────┐
│  Cliente (PWA)      │   HTTPS / WS   │  Servidor Deno       │
│                     │ ─────────────► │                      │
│ - IndexedDB local   │                │ - KV (persistent)    │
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

## Cómo pruebo el conjunto

```bash
deno task start                          # http://localhost:8000
PORTAMI_STORE=memory deno task test      # tests con store en memoria
```
