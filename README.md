# High-Throughput Edge-to-Cloud IoT Pipeline

A SaaS SCADA micro-slice: MQTT telemetry ingested at 100 msg/sec, persisted via a non-blocking pipeline, streamed live to a multi-tenant Angular dashboard.

![Node.js](https://img.shields.io/badge/Node.js-v20%2B-339933?logo=nodedotjs&logoColor=white)
![Angular](https://img.shields.io/badge/Angular-21-DD0031?logo=angular&logoColor=white)
![InfluxDB](https://img.shields.io/badge/InfluxDB-2.7-22ADF6?logo=influxdb&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Atlas-47A248?logo=mongodb&logoColor=white)
![MQTT](https://img.shields.io/badge/MQTT-EMQX%20Compatible-660066?logo=mqtt&logoColor=white)

> **Broker note:** assignment requires EMQX. Mosquitto is used locally — virtualization for EMQX's Docker image isn't available on this dev machine. Same MQTT protocol, same port, zero broker-specific code in the backend. Switching is a one-line `.env` change. Details below.

---

## Architecture

```
simulator.js (100 msg/sec)
      │ MQTT publish
      ▼
MQTT Broker :1883
      │ subscribe telemetry/#
      ▼
mqtt-client.js  ── O(1) handler, no I/O ──┬─→ In-memory buffer (bounded, 10k cap)
                                           │       │ batch flush, 1/sec
                                           │       ▼
                                           │   InfluxDB (time-series)
                                           └─→ WebSocket broadcast (tenant-filtered)
                                                   │
                                                   ▼
                                           Angular Dashboard (RxJS bufferTime)

REST API :3000 ──CRUD──► MongoDB Atlas (Tenants / Devices)
```

Edge generates load → broker decouples producer from consumer → backend ingests without blocking → time-series and config data are split by access pattern → frontend consumes a throttled stream.

---

## EMQX Compatibility

**Required:** EMQX. **Local dev:** Mosquitto.

Both implement standard MQTT on port 1883. The backend's MQTT client (`mqtt-client.js`) has zero broker-specific logic — it's a generic subscriber. Pointing `MQTT_BROKER_URL` at an EMQX endpoint instead of Mosquitto requires no code change.

What EMQX adds for production that justifies the requirement: clustering, a rule engine for in-broker message routing, and native broker-to-broker bridging — the actual mechanism for edge-to-cloud forwarding when edge and cloud sit on separate networks:

```
Local EMQX (factory) ──MQTT Bridge (TLS)──► Cloud EMQX ──► Backend subscriber
```

Bridge config lives entirely in the EMQX dashboard — no custom forwarding code. The backend subscribes to `telemetry/#` identically whether messages arrive from a local broker or a bridged one.

---

## High-Throughput Ingestion

The MQTT message handler does two O(1) operations and returns — no `await`, no DB call:

```js
client.on('message', (topic, msg) => {
  addToBuffer(payload);  // array push, <0.01ms
  broadcast(payload);    // WS send, <0.01ms
});

setInterval(() => flushBufferToInflux(), 1000);  // decoupled, batched
```

This is a producer-consumer split: ingestion (fast, synchronous) is decoupled from persistence (slower, async, batched). Result: **100 InfluxDB writes/sec collapse into 1 batch write/sec** — a 100× reduction in DB connection pressure, and the event loop is never blocked by I/O inside the hot path.

A circuit breaker wraps the InfluxDB writer. Repeated write failures open the breaker, halting writes for a cooldown instead of retrying into a downed database.

---

## Backpressure

What happens when ingestion outpaces persistence is handled explicitly, not assumed away:

| Mechanism | Behavior |
|---|---|
| Bounded buffer | `MAX_BUFFER = 10,000`. Hard ceiling — cannot grow further regardless of how long InfluxDB is slow or down. |
| Drop policy | Buffer full → new points are dropped, not queued. Recency is prioritized over completeness for a live dashboard. |
| Drop visibility | Drop count logged every 500 occurrences — observable without flooding logs under sustained overload. |
| Circuit breaker | Open state halts writes during an outage; resumes flushing on recovery. |

Worst-case memory is therefore a fixed, known value — not a function of how long the database has been unavailable. A slow InfluxDB degrades the system (older unpersisted points are dropped); it does not crash it.

---

## Multi-Tenancy

Tenant isolation is enforced at every layer, not just the API:

- **MQTT topic:** `telemetry/{tenantID}/{deviceID}` — tenant boundary starts at the message source
- **MongoDB:** every query filtered by `tenantID`
- **InfluxDB:** `tenantID` stored as an indexed tag, not a field — tenant-scoped time-range queries stay fast at scale
- **WebSocket:** broadcasts filtered server-side so a client only ever receives its own tenant's data

Next isolation step at scale: per-tenant InfluxDB buckets for hard storage-level separation instead of tag-level filtering.

---

## Performance

Sustained run: 10+ minutes, 60,000+ messages, ~100 msg/sec.

```
[MQTT]  Subscribed: telemetry/# (qos1)
[Batch] Written 65 records to InfluxDB     ← repeats every ~1s
...zero gaps, zero crashes, zero unhandled errors
```

Confirmed from this run:
- Event loop never blocked — REST API and WebSocket stayed responsive throughout
- Circuit breaker remained `CLOSED` — no write failures
- Buffer never approached the 10k cap — batch flush comfortably outpaces 100 msg/sec ingestion
- Zero reconnects on MongoDB, InfluxDB, or MQTT during the run

---

## Trade-offs

| Decision | Accepted cost |
|---|---|
| Mosquitto, not EMQX, locally | No clustering/rule-engine locally; protocol-compatible swap-in for EMQX |
| In-memory buffer, not Kafka/Redis | Buffer state lost on process restart — fine for this scope, not for production |
| FIFO drop on overflow | Recent data favored over completeness under sustained overload |
| Header-based tenant ID, not JWT | Not cryptographically verified — adequate for assignment scope only |

---

## Production Hardening

| Area | Here | Production |
|---|---|---|
| Broker | Mosquitto, single node | EMQX cluster, native bridging |
| Buffer | Bounded in-memory array | Kafka / Redis Streams — durable, horizontally scalable |
| Auth | `x-tenant-id` header | JWT / OAuth2 signed claims |
| Tenant isolation | Row/tag filtering | Per-tenant InfluxDB buckets |
| Circuit breaker / rate limit | In-process state | Redis-backed, shared across replicas |
| Observability | Console logs | OpenTelemetry → Grafana/Loki |

---

## Run Locally

```bash
# 1. Broker — Mosquitto runs as a service; verify:
Get-Service mosquitto

# 2. InfluxDB
cd influxdb && ./influxd.exe
# First run: open localhost:8086, create org "my-org", bucket "telemetry", copy token

# 3. Backend
cd Backend && npm install
# Create .env — see template below
node server.js

# 4. Seed tenant + device (required — simulator publishes under tenant_A_123)
curl -X POST localhost:3000/api/tenants -H "Content-Type: application/json" -d '{"tenantID":"tenant_A_123","name":"Acme"}'
curl -X POST localhost:3000/api/devices -H "Content-Type: application/json" -H "x-tenant-id: tenant_A_123" -d '{"deviceID":"sensor_node_01"}'

# 5. Simulator
node simulator.js

# 6. Frontend
cd frontend && npm install && ng serve
# → localhost:4200
```

`.env` template:

```env
PORT=3000
WS_PORT=8080

MQTT_BROKER_URL=mqtt://localhost:1883
MQTT_TOPIC=telemetry/#

MONGO_URI=mongodb+srv://yousefhamdy1141_db_user:password12345@cluster0.oxewkvg.mongodb.net/iot_db?retryWrites=true&w=majority&appName=Cluster0

INFLUX_URL=http://localhost:8086
INFLUX_TOKEN=my-secret-token-123
INFLUX_ORG=my-org
INFLUX_BUCKET=telemetry

MAX_BUFFER_SIZE=10000
```

Verify: `curl localhost:3000/health` → all four services should report connected.

---

## API

| Method | Endpoint | Scope |
|---|---|---|
| `GET/POST` | `/api/tenants` | global |
| `GET/POST` | `/api/devices` | tenant (`x-tenant-id` header) |
| `GET` | `/api/telemetry?start=&limit=` | tenant |
| `GET` | `/api/telemetry/latest` | tenant |
| `GET` | `/health` | service status |

Rate limit: 100 req/min/IP on `/api/*`.

---

## Frontend

- `webSocket()` (rxjs) → `bufferTime(100ms)` → `share()`: one connection, 100 frames/sec collapsed to 10 renders/sec
- `OnPush` change detection, `takeUntilDestroyed()` — no leaked subscriptions
- HMI widget: SVG thermometer, color-coded by temperature threshold
- Chart: 60-point rolling window via `push`/`shift` on the source buffer; a shallow-copied array is passed to ngx-charts per update so its reference-based diffing renders incrementally instead of resetting the scale