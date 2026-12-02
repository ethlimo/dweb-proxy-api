# ENS dWeb Gateway API

Backend service API for use with reverse proxies to deploy an HTTP [ENS](https://ens.domains)/[GNS](https://genomedomains.com/) gateway capable of resolving [IPFS](https://docs.ipfs.tech/), [IPNS](https://docs.ipfs.tech/how-to/publish-ipns/), [Arweave](https://www.arweave.org/), [Arweave Name System (ArNS)](https://docs.ar.io/arns/#overview), [Swarm](https://www.ethswarm.org/), and [TON Sites](https://docs.ton.org/participate/web3/dns) content.

Upstream proxies can forward ENS and GNS hostnames for resolution and properly route them to the appropriate storage gateway path and destination via the following response headers (IPFS example below):

```
X-Content-Location: ${cid}.ipfs.dweb.link
X-Content-Path: /
X-Content-Storage-Type: ipfs-ns
```

✅ ENSv2 ready

__Gateway request flow__

![alt text](./images/flow.jpg "Example resolution and request data flow")

## Configuration

| Environment Variable        | Default           | Description  |
| ------------- |:-------------:| -----:|
| `LISTEN_PORT`     | `8888` | Proxy API listener port. |
| `IPFS_SUBDOMAIN_SUPPORT`     | `"false"` | Return IPFS gateway destination in subdomain format, i.e. `${cid\|peerId}.${ipfs\|ipns}.dweb.link`. Otherwise results are returned as `dweb.link/ipfs/${cid}`. Note that dweb.link is just an example and not a default value in this context. Please see `IPFS_TARGET` for more information.|
| `IPFS_AUTH_KEY`     | `null` | Basic authentication for `IPFS_KUBO_API_URL`. |
| `IPFS_KUBO_TIMEOUT_MS` | `2500` | Timeout in milliseconds for the `IPFS_KUBO_API_URL` lookup. When it is exceeded, the IPNS record is returned without resolving it to a CID. |
| `IPFS_KUBO_API_URL` | `undefined` | URL to Kubo `/api/v0/name/resolve` service. This setting performs IPNS name resolution and PeerId conversion to CIDv1 identifiers during the contentHash lookup process. Note, this does not enable or disable IPNS support (as this is performed by the IPFS backend) but rather attempts to use resolved CID values as cache keys as opposed to peerIds. Please read the official IPFS [documentation](https://docs.ipfs.tech/reference/kubo/rpc/#api-v0-name-resolve) for more information. |
| `ARWEAVE_TARGET`     | `"https://arweave.net"` | Arweave gateway FQDN. `arweave://` ids from the contenthash are used as they are; ArNS/ANT records are no longer evaluated with `warp-contracts`, so there is no contract lookup on this path. |
| `SWARM_TARGET`     | `"https://api.gateway.ethswarm.org"` | Swarm gateway FQDN. |
| `TON_TARGET`     | `"https://resistance.dog"` | TON Site (ADNL) gateway root FQDN. Returned in subdomain format using the ENS name, not the ADNL address: dots in the name become `-d` and hyphens become `-h`, so `forum.tonnet.eth` with `TON_TARGET=http://adnl:8080` gives `forum-dtonnet.eth.adnl:8080`. The gateway must be ENS-name-aware; plain RLDP-HTTP proxies that only resolve ADNL hashes cannot map these names. The local gateway defaults to `https://resistance.dog:443` (third-party). A port is only included when `TON_TARGET` has one. |
| `TON_STORAGE_TARGET`     | `"https://bag.resistance.dog"` | TON Storage gateway FQDN for `ton-storage` (bag) contenthashes. Bags are content-addressed and served by BagID at `/${bagId}/`, as with Swarm. |
| `TON_ENABLED`     | `"false"` | Enables TON Site (ADNL) and TON Storage contenthash resolution. |
| `IPFS_TARGET` | `http://localhost:8080` | FQDN of IPFS gateway backend to use for requests. |
| `REDIS_URL`     | `"redis://127.0.0.1:6379"` | Redis server endpoint. |
| `CACHE_TTL`     | `"300"`      |   TTL to persist resolved records |
| `ROUTER_ENABLED` | `"true"` | Set to `"false"` to not start the proxy (`LISTEN_PORT`), DoH (`DNSQUERY_*`) and `/ask` (`ASK_*`) listeners. Only the Data URL server (`DATAURL_ENABLED`) can still run. |
| `ENS_SOCIALS_ENDPOINT_ENABLED` | `"false"` | When `"true"`, names that have a resolver but no contenthash are redirected to a socials profile page, and `/ask` allows certificates for them. |
| `LOG_TIMESTAMP` | `"false"` | Set to `"true"` to add a `timestamp` field to every JSON log line. |
| `ETH_RPC_ENDPOINT` | `"http://192.168.1.7:8845"` | Primary RPC provider FQDN for ENS resolution. A name without a resolver is a normal "not found" result (and `/ask` answers `404` for it), not an error. RPC errors are still errors and are not cached as missing names. |
| `ETH_RPC_ENDPOINT_FAILOVER_PRIMARY` | `null` | First failover RPC provider FQDN. |
| `ETH_RPC_ENDPOINT_FAILOVER_SECONDARY` | `null` | Second failover RPC provider FQDN. |
| `ETH_PROVIDER_QUORUM` | `1` | How many of the configured Ethereum RPC providers have to return the same result. With `1` the answer of a single provider is trusted, so a compromised or misbehaving RPC can return any contenthash. Setting it to `2` with two providers makes lookups fail when they disagree, and `2` with three providers uses the majority. It can't be higher than the number of providers, the service won't start in that case. Use providers run by different operators for this to mean anything. |
| `ETH_CHAIN_ID` | `1` | Chain id the Ethereum RPC providers are expected to serve. |
| `ETH_PROVIDER_TIMEOUT_MS` | `7000` | Timeout in milliseconds for a single request to an Ethereum RPC provider. |
| `ETH_PROVIDER_STALL_TIMEOUT_MS` | `200` | Time in milliseconds to wait for a provider before the next one is asked as well. Only matters with more than one provider. |
| `CCIP_READ_TIMEOUT_MS` | `1500` | Timeout in milliseconds for each CCIP-read ([EIP-3668](https://eips.ethereum.org/EIPS/eip-3668)) gateway request. Gateways must use https and resolve to public addresses, and responses are size limited. |
| `CCIP_READ_CALL_TIMEOUT_MS` | `2 x CCIP_READ_TIMEOUT_MS` | Total time in milliseconds all CCIP-read gateway requests of one contract call may take. |
| `GNO_RPC_ENDPOINT` |  `https://rpc.gnosischain.com` | Primary RPC endpoint for Gnosis. |
| `BASE_RPC_ENDPOINT` | `https://mainnet.base.org` | Primary RPC endpoint for Base L2 (Basenames `*.base.eth` resolution). |
| `BASE_L2_BYPASS_ENABLED` | `"true"` | Resolve `*.base.eth` contenthash records directly against the Basenames registry on Base L2, bypassing the Coinbase CCIP gateway (which does not serve contenthash records). Set to `false` to fall back to standard L1 ENS resolution. |
| `DOMAINSAPI_ENDPOINT` | `null` | API endpoint for custom domain routing logic. Can be set to any endpoint that returns a `200` if you do not need this feature. |
| `DOMAINSAPI_TIMEOUT_MS` | `5000` | Timeout in milliseconds for requests to `DOMAINSAPI_ENDPOINT`. If the endpoint times out, errors, or answers with anything other than a `200` entry or a `404`, the name is treated as not listed and served (fail open). Such a result is not cached, so a blacklisted name that was not cached already can be served while the endpoint is failing. |
| `DOMAINSAPI_BLACKLIST_MAX_LABELS` | `9` | Names with more labels than this are refused before the domains API is queried. The domains API is asked once per label checked. |
| `DOMAINSAPI_BLACKLIST_RECURSION` | `"true"` | Check parent names too (`a.b.eth`, `b.eth`, `eth`), so a blacklist entry on a parent also blocks its subdomains. Set to `"false"` to check only the requested name. |
| `LOG_LEVEL` | `"info"` | Set the logging level. |
| `LIMO_HOSTNAME_SUBSTITUTION_CONFIG` | `{ "eth.limo": "eth", "eth.local": "eth", "gno.limo": "gno", "gno.local": "gno" }` | The domains and services corresponding to each domain name for gateway operations. When set via an environment variable, this must be plain JSON or a base64-encoded JSON object. |
| `DNSQUERY_ENABLED` | `"true"` | Enable DNS over HTTPS (DoH) listener. |
| `DNSQUERY_LISTEN_PORT` | `"11000"` | Listener port for DoH. |
| `SW_BUNDLE_PUBLIC_URL` | `""` | Optional value if using service workers instead of the API. Set this to the parent wildcard domain you will be serving traffic from, i.e. setting this value to `eth.example.com` would support `ens.eth.example.com`, etc.  |
| `SERVICE_WORKER_TRUSTLESS` | `"false"` | Optional value if using service workers instead of the API. Set this to `"true"` to enable [trustless IPFS gateway mode](https://specs.ipfs.tech/http-gateways/trustless-gateway/). You must also set `IPFS_TARGET` to the hostname of a gateway running in trustless mode.   |
| `CLUSTER_WORKERS` | `1` | Number of worker processes to fork. Set to the number of vCPUs on your host (or container CPU limit). |
| `CLUSTER_MAX_INFLIGHT` | `300` | Maximum concurrent in-flight requests per worker before the overload circuit opens. |
| `CLUSTER_MAX_LAG_MS` | `750` | Event-loop P99 lag threshold (measured every heartbeat). Overload detection fires only when **both** `maxInflight` AND `maxLagMs` are exceeded simultaneously. |
| `CLUSTER_OVERLOAD_GRACE_MS` | `8000` | Milliseconds a worker may remain in the overloaded state before it exits. Gives the load balancer time to route new connections elsewhere. |
| `CLUSTER_NO_HEARTBEAT_MS` | `5000` | If no heartbeat is received from a worker within this window, the primary sends `SIGKILL` to the stuck worker. |
| `CLUSTER_CATASTROPHIC_RESTARTS` | `10` | If this many workers exit (for any reason) within `CLUSTER_CATASTROPHIC_WINDOW_MS`, the primary calls `process.exit(1)`. |
| `CLUSTER_CATASTROPHIC_WINDOW_MS` | `30000` | Rolling time window used by the catastrophic-restart detector. |
| `DATAURL_ENABLED` | `"false"` | Enable [EIP-8121](https://eips.ethereum.org/EIPS/eip-8121) with [ENSIP-TBD](https://github.com/nxt3d/ENSIP-ideas/blob/main/ENSIPS/ensip-TBD-2.md) [hook](https://github.com/ethlimo/ens-hooks) support |
| `DATAURL_PORT` | `12500` | TCP port to bind on |
| `DATAURL_ENDPOINT` | (unset) | Public base URL of the Data URL server (`DATAURL_PORT`), e.g. `http://dweb-proxy-api:12500`. The proxy returns it as `X-Content-Location` so the reverse proxy forwards to it. Without it, [EIP-8121](https://eips.ethereum.org/EIPS/eip-8121) data URI records are not served. |
| `METRICS_LISTEN_PORT` | (unset) | Port for a Prometheus `/metrics` endpoint. Disabled when unset. See [Metrics](#metrics). |
| `CLIENT_RATE_LIMIT` | `0` | Maximum requests per client IP per `CLIENT_RATE_PERIOD` on the proxy and DoH listeners. Over the limit, clients get a `429` with a `Retry-After` header. `0` disables the limit. Counters are kept in Redis under a keyed hash of the client address (IPv6 clients are counted per /64). If Redis is unavailable, requests are let through. |
| `CLIENT_RATE_PERIOD` | `60` | Rate limit window in **seconds**. |
| `CLIENT_RATE_LIMIT_SECRET` | (unset) | Secret used to hash client addresses for the counters. Without it a random key is used, which is shared by the cluster workers of one instance. Set it when several instances share one Redis. |
| `TRUST_PROXY` | (unset) | Express `trust proxy` setting, needed for `CLIENT_RATE_LIMIT` to see the real client address behind a reverse proxy. Accepts `true`, a number of hops, or a comma separated list of addresses, subnets or presets such as `loopback`. Without it every client behind the proxy shares one counter. |

### Certificate issuance (`/ask`) settings

These apply to the optional `ASK_ENABLED` listener. Everything below except `ASK_ENABLED`, `ASK_LISTEN_PORT` and the rate and label limits is optional: the certificate store is off by default (`ASK_CERT_STORE=none`) and then nothing extra is counted or checked.

| Environment Variable        | Default           | Description  |
| ------------- |:-------------:| -----:|
| `ASK_ENABLED` | `"false"` | Whether to spawn a special listener for responding to certificate issuance requests from Caddy server: `:9090/ask?domain=${name}.eth`. A `200` answer allows issuance. |
| `ASK_LISTEN_PORT` | `9090` | Ask listener port. |
| `ASK_RATE_LIMIT` | `10` | Maximum allowed queries per domain per `ASK_RATE_PERIOD`. `0` disables the limit. |
| `ASK_RATE_PERIOD` | `15` | Rate limit window in **minutes**. |
| `ASK_MAX_LABEL_LIMIT` | `10` | Maximum number of dot-separated labels in the requested hostname, counted before hostname substitution. |
| `ASK_PARENT_RATE_LIMIT` | `0` | Maximum new certificates per parent name (e.g. `provider.eth`) per `ASK_PARENT_RATE_PERIOD`, to stop a name with a wildcard resolver from triggering unlimited issuance. `0` disables it. Names that already have a certificate in the store are not counted. Needs a certificate store: with `ASK_CERT_STORE=none` it is ignored and a warning is logged. |
| `ASK_PARENT_RATE_PERIOD` | `1440` | Parent budget window in **minutes**. |
| `ASK_PARENT_RATE_OVERRIDES` | `{}` | JSON object mapping a parent name to its own limit, e.g. `{"base.eth": 0}`. `0` exempts the name. Plain JSON or base64-encoded JSON. |
| `ASK_CERT_STORE` | `"none"` | Where to check whether Caddy already holds a certificate for a name: `none` or `dynamodb`. |
| `ASK_CERT_STORE_DYNAMODB_TABLE` | (unset) | DynamoDB table used by Caddy's `storage dynamodb` block. Also the fallback for names not matched by `ASK_CERT_STORE_DYNAMODB_TABLES`. |
| `ASK_CERT_STORE_DYNAMODB_TABLES` | (unset) | JSON map of gateway suffix to table, e.g. `{"eth.limo": "certificates-eth-limo"}`, for one ask service that serves several gateways. The longest matching suffix wins. Plain JSON or base64-encoded JSON. One of the two table variables is required with `ASK_CERT_STORE=dynamodb`. |
| `ASK_CERT_STORE_ISSUER_KEYS` | `acme-v02.api.letsencrypt.org-directory,zerossl,acme.zerossl.com-v2-dv90` | Comma-separated certmagic issuer keys to look for, in order. Must cover every issuer configured in Caddy, otherwise certificates from a missing issuer count as not issued. |
| `ASK_CERT_STORE_AWS_ROLE_ARN` | (unset) | IAM role to assume with an OIDC web identity token. When unset, the AWS SDK default credentials are used. |
| `ASK_CERT_STORE_OIDC_TOKEN_SOURCE` | (unset) | Where the OIDC token comes from: `gcp-metadata` or `file` (the file in `AWS_WEB_IDENTITY_TOKEN_FILE`). Required when `ASK_CERT_STORE_AWS_ROLE_ARN` is set. |
| `ASK_CERT_STORE_OIDC_AUDIENCE` | the role ARN | Audience requested from the GCP metadata server (`gcp-metadata` only). |
| `ASK_CERT_STORE_GCP_IDENTITY_URL` | `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity` | GCP metadata endpoint that issues the ID token (`gcp-metadata` only). Must be an http(s) URL. |
| `AWS_REGION` | (unset) | AWS region of the DynamoDB table. Required with `ASK_CERT_STORE=dynamodb`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | (unset) | Static AWS credentials for the certificate store. Take precedence over OIDC and the SDK default chain. |
| `AWS_WEB_IDENTITY_TOKEN_FILE` | (unset) | Path to the OIDC token file. Required with `ASK_CERT_STORE_OIDC_TOKEN_SOURCE=file`. |
| `AWS_ENDPOINT_URL_DYNAMODB`, `AWS_ENDPOINT_URL_STS` | (unset) | Override the DynamoDB or STS endpoint (standard AWS SDK variables, e.g. for local testing). |
| `AWS_MAX_ATTEMPTS` | AWS SDK default | Maximum attempts for AWS SDK requests (standard AWS SDK variable). |

## Metrics

With `METRICS_LISTEN_PORT` set, the service exposes Prometheus metrics on `http://<host>:<port>/metrics`. In cluster mode the endpoint runs in the primary process and merges the metrics of all workers. Don't expose this port publicly.

Metrics are served with `@prometheus-io/client`.

Besides the default Node.js process metrics (CPU, memory, event loop lag, ...) it exports:

- `dweb_http_requests_total{port, status}`: requests per listener port and status code
- `dweb_http_request_duration_seconds{port}`: request duration histogram
- `dweb_http_requests_inflight`: requests currently in progress

A few alert rules that are a reasonable starting point (adjust the ports and thresholds to your setup):

```yaml
groups:
  - name: dweb-proxy-api
    rules:
      - alert: DwebHighRequestRate
        expr: sum by (port) (rate(dweb_http_requests_total[5m])) > 500
        for: 10m
      - alert: DwebHighErrorRate
        expr: sum(rate(dweb_http_requests_total{status=~"5.."}[5m])) / sum(rate(dweb_http_requests_total[5m])) > 0.05
        for: 10m
      - alert: DwebRateLimited
        expr: sum(rate(dweb_http_requests_total{status="429"}[5m])) > 1
        for: 5m
      - alert: DwebSlowRequests
        expr: histogram_quantile(0.99, sum by (le) (rate(dweb_http_request_duration_seconds_bucket[5m]))) > 5
        for: 10m
      - alert: DwebEventLoopLag
        expr: max(nodejs_eventloop_lag_p99_seconds) > 0.5
        for: 5m
```

## Quickstart

1. Start Redis (using any method)

```
podman pull docker.io/library/redis
podman run --net=host docker.io/library/redis
```

(Note you can also use `docker` instead of `podman`)

2. Configure the necessary environment variables listed above

3. Start the ENS dWeb Proxy API

Note: `bin/build.sh` and `bin/runDev.sh` install `@aikidosec/safe-chain` globally and run `safe-chain setup`, which edits your shell rc file. To avoid that, build with `npm ci --ignore-scripts && npm run build -w <package>` (see `bin/build.sh`). `runDev.sh` also enables IPFS subdomain support, `/ask` and DoH, which differ from the defaults above.

```
./bin/build.sh

# (optional) run test suites
npm run test

./bin/runDev.sh
```

4. Make a request (example output; the content of `ens.eth` changes over time)

```shell
$ curl http://localhost:8888 -H 'Host: ens.eth' -sD - -o /dev/null

HTTP/1.1 200 OK
X-Content-Location: k51qzi5uqu5dipklqpo2uq7advlajxx5wxob0mwyqbxb5zu4htblc4bjipy834.ipns.dweb.link
X-Content-Path: /
X-Content-Storage-Type: ipns-ns
...
```

### Container example

```
podman pull docker.io/library/redis
podman run --net=host docker.io/library/redis

buildah bud -t dweb-api-proxy .

# Make sure to pass the necessary environment variables with "-e" flags
podman run --rm -it --net=host -e "ETH_RPC_ENDPOINT=${ETH_RPC_ENDPOINT}" -e "REDIS_URL=redis://127.0.0.1:6379" dweb-api-proxy
```

(Note you can also use `docker` instead of `buildah`)

### Running a local gateway

Please see the [local gateway README](./local_gateway/README.md) for instructions on how to run your own fully local ENS/dWeb gateway instance.

## Releasing

This repo is a release mirror of the upstream `dweb-api` repo. Do not edit synced files under `packages/` by hand; `./update-release.sh` overwrites them. Source comments reference `notes/` files (and `gcp_cloudrun.tf`) that live only in the upstream `dweb-api` repo.

```
./update-release.sh                         # dry run (default): lists what would change
./update-release.sh --apply                 # write the changes into this repo
./update-release.sh --apply --commit        # also commit the synced paths
./update-release.sh --apply --commit --tag vX.Y.Z   # also create a local tag (never pushed)
```

Other flags: `--src PATH` (upstream checkout, default `$DWEB_API_DIR` or `../dweb-api`), `--verify` (with `--apply`: `npm ci --ignore-scripts`, build and test before committing; a failure commits nothing), `--fetch` (run `git fetch origin` upstream first) and `--force` (skip the safety checks: clean tree, branch, not behind `origin/main`). Run `./update-release.sh --help` for details.

`--commit` creates the sync-point commit `chore: sync dweb-api to <sha> (<tag>)`. The `Dockerfile` is not synced and is managed manually in this repo.

The `build_image.yml` workflow publishes `ghcr.io/<repository>` (multi-arch, amd64 and arm64) on pushes to `main` that touch the `Dockerfile` or `packages/` (except the service worker package), and on `v*` tags (semver image tags).

## Service Workers

All static assets for supporting service worker resolution are located in `packages/dweb-api-serviceworker/dist`. We recommend using an HTTP server such as Caddy or Nginx to serve this content (any CDN will work as well). The `SW_BUNDLE_PUBLIC_URL` environment variable should be set to the domain you will be serving traffic from. For example, if you are serving traffic from `*.eth.example.com`, set `SW_BUNDLE_PUBLIC_URL` to `eth.example.com` in order to resolve `ens.eth.example.com`.