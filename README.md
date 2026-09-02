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
POST   /api/routes                            # requiere sobre firmado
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

WS     /ws                                     # requiere `auth` firmado antes de suscribirse

POST   /admin/status/:s                        # normal | saturated | stopped
POST   /admin/restart-marker                   # marca el servidor como recién arrancado
```

## Estados del servidor

| Estado      | Significado                                        | Comportamiento de la app                |
| ----------- | -------------------------------------------------- | --------------------------------------- |
| `normal`    | Saludable, responde rápido                         | Todas las llamadas van al servidor      |
| `saturated` | Sobrecargado (in-flight > umbral o p95 > 1500 ms)  | Backoff: reintenta con espera           |
| `stopped`   | Recién arrancado o degradado: solo lectura / caído | Reintenta durante ~5 min, luego offline |

Cuando el server lleva más de unos minutos `stopped`, la app entra en **modo offline** (usa los mocks locales con IndexedDB).

## Ejecutar en local

Requisitos: [Deno 2.x](https://deno.com).

```bash
deno task start               # http://localhost:8000 (usa KV o memoria explícita)
deno task dev                 # con --watch
deno task test                # tests
```

Variables de entorno:

| Var                           | Default             | Significado                                                                            |
| ----------------------------- | ------------------- | -------------------------------------------------------------------------------------- |
| `PORT`                        | `8000`              | Puerto HTTP                                                                            |
| `PORTAMI_STORE`               | auto                | `kv` / `memory`. En producción, KV debe estar disponible; `memory` debe ser explícito. |
| `PORTAMI_KV_PATH`             | `./data/portami.db` | Path de la DB Deno KV (solo si KV está disponible)                                     |
| `PORTAMI_SATURATION_INFLIGHT` | `200`               | Umbral para marcar saturated                                                           |
| `PORTAMI_SATURATION_P95`      | `1500`              | Umbral de latencia p95 (ms)                                                            |
| `PORTAMI_WARMUP_MS`           | `10000`             | Periodo de gracia al arrancar durante el que `/health` reporta `stopped`               |
| `ADMIN_TOKEN`                 | —                   | Token obligatorio para `/admin/status/:s` y `/admin/restart-marker`                    |

## Contrato de mutaciones

Todos los `POST`, `PUT` y `DELETE` requieren un sobre `{pub, nonce, ts, body, sig}` firmado con Ed25519. El body se firma como `pub|nonce|ts|canonicalJSON(body)`. El servidor exige además los headers `X-Portami-Pub`, `X-Portami-Nonce`, `X-Portami-Ts` y `X-Portami-Sig`, valida timestamp de 30 segundos y evita replay por nonce durante la ventana. Las consultas `GET` siguen siendo públicas.

## Estructura

```
.
├── ROADMAP.md             # hoja de ruta del proyecto
├── README.md              # este archivo
├── deno.json              # tasks + imports
├── main.ts                # entrypoint: Hono app + seed
├── auth.ts                # verificación de sobres Ed25519
├── types.ts               # tipos compartidos con la app
├── status.ts              # máquina de estados del servidor
├── db.ts                  # Store interface + KvStore + MemoryStore
├── seed.ts                # datos iniciales
├── ws.ts                  # suscripciones WebSocket para live tracking
├── tests/
│   ├── api.test.ts        # tests de endpoints REST
│   ├── memory-store.test.ts
│   └── ws.test.ts
└── data/                  # SQLite-equivalente (KV), gitignored
```

## Persistencia: KV o memoria

`db.ts` define un interface `Store` con dos implementaciones:

- **`KvStore`** — usa Deno KV. Persiste entre reinicios. En Deno Deploy requiere **adjuntar manualmente una base de datos KV** en el dashboard del proyecto (Settings → KV → Create new database → enlazarla al proyecto).
- **`MemoryStore`** — todo en RAM. Funciona **siempre**, sin configuración. Pierde los datos al reiniciar el proceso.

El factory `getStore()` intenta KV primero. En un entorno de producción, si `Deno.openKv()` lanza (porque no hay KV attached en Deno Deploy, por ejemplo), el arranque falla en lugar de cambiar silenciosamente a memoria.

```bash
# Default: intenta KV, fallback a memoria
deno task start

# Forzar memoria explícitamente
PORTAMI_STORE=memory deno task start

# Forzar KV (requiere KV operativo)
PORTAMI_STORE=kv deno task start
```

**Recomendación para Deno Deploy**:

1. Configura una KV adjunta antes de desplegar en producción.
2. Cuando necesites persistencia entre reinicios, adjunta una KV en el dashboard.

## Despliegue en Deno Deploy

1. **Crear proyecto**: en https://dash.deno.com → New Project → elige este repo (`portami-server`) y la rama `main`.
2. **Entry point**: `main.ts` (lo detecta solo).
3. **Modo KV**: por defecto, el servidor intenta abrir KV. En Deno Deploy, si no hay KV adjunta, el arranque falla en lugar de cambiar silenciosamente a memoria.
4. **Adjuntar KV** (opcional, para persistencia):
   - Dashboard del proyecto → **Settings → KV Databases**.
   - "Create new database", nómbrala `portami-kv`.
   - Una vez creada, queda automáticamente attached.
   - Redeploy. Ahora `[store] Deno KV ready` en los logs.
5. **Variables de entorno** (opcional, en Settings → Environment Variables):
   - `PORTAMI_SATURATION_INFLIGHT` — umbral para `saturated` (default 200).
   - `PORTAMI_SATURATION_P95` — umbral de latencia p95 en ms (default 1500).
   - `PORTAMI_WARMUP_MS` — periodo de gracia al arrancar (default 10000).
6. **Dominio**: Deno Deploy te asigna un subdominio `https://portami-server-<hash>.deno.dev`. Opcionalmente puedes añadir un dominio custom.

Una vez desplegado, la app portami se conecta a la URL que le indiques.

## Licencia

MIT — mismo que la app.
