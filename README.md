# portami-server

Servidor backend para [portami](https://github.com/GabrielCatDeveloper/portami) — PWA anónima y colaborativa para rastrear buses y trens.

Implementado en [Deno](https://deno.com). Un solo binario, sin dependencias externas más allá de `jsr:` y `https:`.

## Endpoints

REST (mismos que usa la app, contrato mantenido por los mocks de la app):

```
GET    /health                                # estado del servidor
GET    /api/routes                            # todas
GET    /api/routes/nearby?lat=&lng=           # filtradas por zona
GET    /api/routes/:id
POST   /api/routes
GET    /api/routes/:id/proposals
POST   /api/routes/:id/proposals
POST   /api/proposals/:id/votes
POST   /api/trips/start
GET    /api/trips/:id
POST   /api/trips/:id/samples
POST   /api/trips/:id/end
GET    /api/routes/:id/active-buses            # buses activos en esta ruta
GET    /api/active-buses                       # todos los buses activos
POST   /api/detours

WS     /ws                                     # push de samples GPS por tripId

POST   /admin/status/:s                        # normal | saturated | stopped
POST   /admin/restart-marker                   # marca el servidor como recién arrancado
```

## Estados del servidor

| Estado      | Significado                                              | Comportamiento de la app               |
| ----------- | -------------------------------------------------------- | --------------------------------------- |
| `normal`    | Saludable, responde rápido                                | Todas las llamadas van al servidor      |
| `saturated` | Sobrecargado (in-flight > umbral o p95 > 1500 ms)         | Backoff: reintenta con espera           |
| `stopped`   | Recién arrancado o degradado: solo lectura / caído          | Reintenta durante ~5 min, luego offline |

Cuando el server lleva más de unos minutos `stopped`, la app entra en **modo offline** (usa los mocks locales con IndexedDB).

## Ejecutar en local

Requisitos: [Deno 2.x](https://deno.com).

```bash
deno task start               # http://localhost:8000
deno task dev                 # con --watch
deno task test                # tests
```

Variables de entorno:

| Var                          | Default            | Significado                          |
| ---------------------------- | ------------------ | ------------------------------------ |
| `PORT`                       | `8000`             | Puerto HTTP                          |
| `PORTAMI_KV_PATH`            | `./data/portami.db` | Path de la DB Deno KV               |
| `PORTAMI_SATURATION_INFLIGHT`| `200`              | Umbral para marcar saturated         |
| `PORTAMI_SATURATION_P95`     | `1500`             | Umbral de latencia p95 (ms)          |

## Estructura

```
.
├── ROADMAP.md          # hoja de ruta del proyecto
├── README.md           # este archivo
├── deno.json           # tasks + imports
├── main.ts             # entrypoint: Hono app + seed
├── server.ts           # (opcional) factory createApp() para tests
├── types.ts            # tipos compartidos con la app
├── status.ts           # máquina de estados del servidor
├── db.ts               # wrapper Deno KV
├── seed.ts             # datos iniciales
├── ws.ts               # suscripciones WebSocket para live tracking
├── tests/
│   └── api.test.ts
└── data/               # SQLite-equivalente (KV), gitignored
```

## Despliegue

Pendiente de definir en el roadmap. Opciones:
- [Deno Deploy](https://deno.com/deploy) (gratis hasta cierto uso)
- Docker en cualquier VPS
- Bare metal con `systemd`

## Licencia

MIT — mismo que la app.