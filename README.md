# nestJSBackend

NestJS 12 API with HTTP + WebSocket, backed by Redis and DynamoDB, observed via Jaeger, Prometheus, and Grafana.

## Architecture

```mermaid
flowchart LR
    Client([Clients<br/>HTTP + WS /ws]) --> App[NestJS App<br/>:3000 app + :9464 /metrics]

    App -->|"cache + pub sub<br/>user:{userId}<br/>:6379"| Redis[(Redis<br/>:6379)]
    App -->|"DynamoDB client<br/>:8000"| Dynamo[(DynamoDB Local<br/>:8000)]
    App -->|"OTLP gRPC traces<br/>:4317"| Jaeger[Jaeger<br/>:4317 traces<br/>:16686 UI]
    Prometheus[Prometheus<br/>:9090] -->|"scrape<br/>app:9464 /metrics"| App
    Grafana[Grafana<br/>:3001 UI] -->|"PromQL queries<br/>:9090"| Prometheus
```

| Connection | From | To | Protocol | Notes |
| --- | --- | --- | --- | --- |
| HTTP + WS | Clients | NestJS App | HTTP :3000, WS /ws | JWT RS256 required, WS identity is userId + clientId + token sub |
| Cache + pub/sub | NestJS App | Redis | Redis :6379 | Shared client, `user:{userId}` fan out, `POST /redis` default TTL 3600s |
| Storage | NestJS App | DynamoDB | HTTP :8000 local, `DYNAMODB_ENDPOINT` | DynamoDB Local in compose |
| Traces | NestJS App | Jaeger | OTLP/gRPC to :4317 | `OTEL_EXPORTER_OTLP_ENDPOINT`, service `nestJS-server`, UI on :16686; HTTP and Redis spans |
| Metrics | Prometheus | NestJS App | Kubernetes EndpointSlice discovery, one target per ready app pod on :9464 (Compose uses a static `app:9464` target) | Standalone scrape server: HTTP `http_requests_total`, `http_request_duration_seconds`, `http_request_size_bytes`, `http_response_size_bytes`, and `http_in_flight_requests`, plus `@prometheus-io/client` default `nodejs_*` / `process_*` runtime metrics |
| Dashboards | Grafana | Prometheus | PromQL HTTP :9090 | UI on :3001 (container :3000), provisioned Prometheus datasource + Node.js dashboard |

Redis commands emit client spans parented by the HTTP request that triggered them. Their attributes carry the command name only; keys and values are not exported, matching the `key` redaction on HTTP spans. The CI trace probe (`scripts/test-traces.ts`) injects one W3C trace context into a Redis write and read, then fetches that exact trace from Jaeger to verify both Redis child spans.

## Running multiple replicas

WebSocket sessions stay local to each replica, while Redis owns short-lived client claims that each session renews, and DynamoDB remains the presence source. The load balancer must support WebSocket upgrades. Every replica needs Redis access for claims and user fan-out. Give pods a termination grace period longer than the shutdown drain so in-flight connections can close with 1001. Prometheus must scrape `/metrics` on port 9464 of every replica.

### Client claim lifecycle across two replicas

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant LB as Load balancer
    participant A as Pod A
    participant R as Redis
    participant B as Pod B

    Client->>LB: WS upgrade userId, clientId, token
    LB->>A: upgrade
    A->>R: SET ws:claim:client-1 tokenA NX EX 30
    R-->>A: OK tokenA
    A->>A: register S1, start expiry and renew timers
    A->>R: EVAL RENEW tokenA at +10s
    R-->>A: OK, expiry +40s
    A->>R: EVAL RENEW tokenA at +20s
    R-->>A: OK, expiry +50s

    alt clean close
        Client-->>A: close S1 at +25s
        A->>R: EVAL RELEASE tokenA
        R-->>A: claim deleted
        Client->>LB: reconnect with same clientId at +26s
        LB->>B: upgrade
        B->>R: SET ws:claim:client-1 tokenB NX EX 30
        R-->>B: OK tokenB
        B->>B: register S2
    else pod A crash, no close
        Note over A,R: No release runs, so tokenA survives until +50s
        Client->>LB: reconnect with same clientId at +30s
        LB->>B: upgrade
        B->>R: SET ws:claim:client-1 tokenB NX EX 30
        R-->>B: null
        B-->>Client: close 1008 duplicate clientId
        R-->>R: key expires at +50s
        Client->>LB: retry at +51s
        LB->>B: upgrade
        B->>R: SET ws:claim:client-1 tokenB NX EX 30
        R-->>B: OK tokenB
        B->>B: register S2, start timers
    else stale close after reclaim
        Note over A,R: A is partitioned at +25s, key expires at +50s
        B->>R: SET ws:claim:client-1 tokenB NX EX 30 at +51s
        R-->>B: OK tokenB
        A->>R: late EVAL RELEASE tokenA at +55s
        R-->>A: not owner, no delete
        A->>R: EVAL RENEW tokenA at +60s
        R-->>A: false
        A->>A: terminate stale S1, idempotent release
    end
```

Caption: `tokenA` fences the old owner. A clean close deletes it immediately, a crash leaves it until the 30 second TTL from the last successful renewal expires, and a late release or renewal with `tokenA` cannot affect `tokenB`.

## Kind (kubernetes in Docker)

Prerequisites: Docker, kind, kubectl, and helm.

From the repo root:

Bash
```bash
bash kind/bootstrap-kind.sh
```

Powershell
```powershell
.\bootstrap-kind.ps1
```

The script creates the `backend-lab` cluster if needed, selects the `kind-backend-lab` context, installs Envoy Gateway and Argo CD, builds and loads `productionbackend:local`, and applies the Argo CD `Application`. Argo CD then syncs `k8s/` from the `main` branch of `https://github.com/Galen019/nestJSBackend.git` into the `backend-lab` namespace. Local manifest edits are not deployed until they are pushed. Rerunning the script also restarts an existing app deployment, because the image tag does not change and loaded pods keep the old build until they are recreated.

If the cluster already exists but was created without `kind/kind-config.yaml`, the host port mapping will be missing. Recreate it before running the script:

```bash
kind delete cluster --name backend-lab
bash kind/bootstrap-kind.sh
```

Envoy Gateway maps the kind node port `30080` to `127.0.0.1:8080`. Add the route hostnames to `/etc/hosts` (or `C:\Windows\System32\drivers\etc\hosts` on Windows):

```text
127.0.0.1 app.localhost argocd.localhost grafana.localhost prometheus.localhost jaeger.localhost
```

Or append the entry from an elevated shell:

Bash
```bash
echo "127.0.0.1 app.localhost argocd.localhost grafana.localhost prometheus.localhost jaeger.localhost" | sudo tee -a /etc/hosts
```

PowerShell (Run as Administrator)
```powershell
Add-Content -Path C:\Windows\System32\drivers\etc\hosts -Value "127.0.0.1 app.localhost argocd.localhost grafana.localhost prometheus.localhost jaeger.localhost"
```

The gateway exposes these URLs:

| Service | URL |
| --- | --- |
| Backend API | `http://app.localhost:8080` |
| Argo CD | `http://argocd.localhost:8080` |
| Grafana | `http://grafana.localhost:8080` |
| Prometheus | `http://prometheus.localhost:8080` |
| Jaeger | `http://jaeger.localhost:8080` |

The bootstrap installs Argo CD with `server.insecure=true`, so its HTTP route works without TLS. Log in as `admin` with the password from:

Bash
```bash
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d
```

Powershell
```powershell
[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}')))
```

Grafana uses `admin` / `admin`. To check the sync and workload state:

To update the application image in kind run:

```bash
kind load docker-image productionbackend:local --name backend-lab
```

Restart the pods
```bash
kubectl -n backend-lab rollout restart deployment/app
```

See `docker-compose.yml` for the local wiring and `AGENTS.md` for repo conventions.

99% generated from opencode
