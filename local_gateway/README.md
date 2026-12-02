# Running a Local Gateway - Your dWeb Swiss Army Knife

## Overview

We've heard your feedback loud and clear! Now you can run a **complete** lightweight ENS gateway stack locally on your machine or even provide it as a service to your home or work network(s). This solution allows you to natively resolve ENS domains and dWebsite content without the need for third-party gateways for ENS, IPFS, Swarm and Arweave (TON uses a third-party gateway by default, see [TON Features](#ton-features)).

This local stack has full feature parity with the public eth.limo service with the added benefits of trustless protocol interaction and complete customization. 

Say goodbye to DNS hijacking, censorship, and hacks by running your own private gateway that puts you in full control. Choose your own RPC provider or use a VPN/Tor for additional privacy. Each storage protocol uses its own light client for content verification, ensuring the integrity of the data you retrieve.

### Features

| Feature | Description |
| ------- | ------------|
| ✅ ENS resolution | Resolve ENS domains to dWeb content | 
| ✅ IPFS & IPNS | Full IPFS gateway |
| ✅ Swarm | Full Swarm gateway |
| ✅ Arweave & ArNS | Full Arweave gateway |
| ⚠️ TON Sites & TON Storage | Via a public TON gateway by default (see [TON Features](#ton-features)) |
| ✅ ENS enabled DNS-over-HTTPS (DoH) resolver | Extend ENS resolution to other applications |
| ✅ Origin isolation | Browser isolation enforced for all content |
| ✅ Secure HTTP headers by default | Safely enable all browser features |
| ✅ Per-site configuration | Configure settings on a per-site basis |
| ✅ Private | You control the network configuration. Leverage a VPN or Tor for additional privacy. |
| ✅ Full control | Customize every aspect of the gateway to suit your needs |
| ✅ Decentralized | Decentralized for ENS, IPFS, Swarm and Arweave. TON uses a third-party gateway by default (see [TON Features](#ton-features)). |
| ✅ OS-level integration | Break out of the browser. All of your applications can now natively resolve ENS & dWeb content over HTTP |

### Why isn't this a browser or browser extension?

Browsers have enormous attack surfaces and a long history of security vulnerabilities. They also have decades of R&D and engineering resources poured into them by some of the largest tech companies in the world. Javascript sandboxing is best left to battle-tested browsers that have been fuzzed and hardened over many years.

By running a local gateway, you can leverage the security guarantees of the browser of your choice while still retaining full ENS & dWeb resolution capabilities. Additionally any HTTP client on your system or network can resolve ENS dWebsites in the same manner, using the configuration and privacy settings of your local gateway stack. This is especially attractive for agentic workloads and scrapers that need to resolve ENS content without sacrificing trust or privacy by using third-party gateways.

## Requirements

### OS compatibility

| OS | Architecture
| --- | --- |
| Linux | `amd64`, `arm64` |
| macOS | `arm64` |

### Container runtime

1. `docker` or `podman`:
   - docker: https://docs.docker.com/get-docker/
   - podman: https://podman.io/getting-started/installation
2. `docker-compose` or `podman-compose`:
   - docker-compose: https://docs.docker.com/compose/install/
   - podman-compose: https://github.com/containers/podman-compose

## Installation

```bash
git clone https://github.com/ethlimo/dweb-proxy-api.git
cd dweb-proxy-api/local_gateway
./setup.sh
```

The setup script will deploy the gateway stack via one of the above container runtimes and prompt you to authorize the installation of a locally signed CA certificate. This certificate is necessary in order to provide HTTPS support which is required by all modern browsers for extended functionality and to avoid "unknown issuer" warnings when accessing content.

After running `setup.sh`, Caddy server (HTTP ingress) will automatically create a `./data` bind-mount directory for persistent certificate storage. If this directory is regenerated or removed, you will need to re-run the `setup.sh` script in order to reinstall the CA certificate. 

### Ports

The ingress listens on ports 80 and 443. If those are taken, or you run rootless (podman cannot bind 443 by default), set `HTTP_PORT` and `HTTPS_PORT` (for example `HTTPS_PORT=8443`) before starting the stack, and add the port to URLs: `https://ens.eth.localhost:8443`. `setup.sh` prints the URL with the port you set.

### Running a local build

`docker-compose.yml` runs the published image `ghcr.io/ethlimo/dweb-proxy-api`, pinned by digest. The service also has a `build:` section that builds this repository (context `..`, `Dockerfile`). To run your own build instead of the pinned image:

Create a `docker-compose.override.yml` next to `docker-compose.yml` (compose merges it automatically) so the service uses a local tag instead of the pinned digest, then build and start:

```yaml
services:
  dweb-proxy-api:
    image: dweb-proxy-api:local
```

```bash
docker compose build dweb-proxy-api    # or: podman compose build dweb-proxy-api
docker compose up -d                   # or: podman compose up -d
```

Delete the override file to go back to the published image.

### Stopping the gateway

```bash
./stop.sh
# or
docker-compose down
# or
podman-compose down
```

### Starting the gateway (after initial setup)

```bash
./start.sh
# or
docker-compose up -d
# or
podman-compose up -d
```

### Checking gateway status

```bash
docker ps
# or
podman ps
```

## Usage

Once the gateway has been started and the CA certificate added to your system's trust store, you can access any ENS domain via `*.eth.localhost`. For example, to resolve `ens.eth` or `app.ens.eth` simply navigate to `https://ens.eth.localhost` or `https://app.ens.eth.localhost` in your browser.

Gnosis (GNS) names work the same way via `*.gno.localhost`.

Note - the `.localhost` TLD is a local namespace supported by _most_ operating systems for wildcard DNS resolution. This query never leaves your local machine.

One of the added benefits of running a local gateway is the ability to extend ENS/dWeb resolution to other applications on your system. For instance, the `curl` command (or any other HTTP client) can also fetch content:

```bash
curl https://ens.eth.localhost
```

This is perfect for scrapers or agents that need to resolve ENS/dWeb content without sacrificing trust or privacy by using third-party gateways.

## IPFS Features

A full featured IPFS [gateway](https://github.com/ipfs/rainbow) is included with support for both IPFS and IPNS. 

You can fetch IPFS content using either the CID, IPNS record or an ENS domain that resolves to IPFS content:

| Example | Description |
| ------- | ------------|
| `https://{cid}.ipfs.localhost` | CID
| `https://{ipns_record}.ipns.localhost` | IPNS record |
| `https://ens-eth.ipns.localhost` | ENS domain resolving to IPFS (note that ENS domain labels must be flattened, i.e. `ens-eth` instead of `ens.eth`) |

## Arweave Features

An Arweave light client [gateway](https://github.com/ar-io/wayfinder-router) is included with support for both Arweave txs and ArNS records:

| Example | Description |
| ------- | ------------|
| `https://{tx}.arweave.localhost` | Arweave transaction |
| `https://{sandbox_subdomain}.arweave.localhost/{tx}` | Sandbox format |

## Swarm Features

A Swarm light client [gateway](https://github.com/ethersphere/bee) is included with support for Swarm identifiers and ENS domains that resolve to Swarm content:

| Example | Description |
| ------- | ------------|
| `https://{swarm_cid}.swarm.localhost` | Swarm hash |


## TON Features

TON Sites and TON Storage are **not** run locally. By default the gateway forwards them to the third-party public gateways `https://resistance.dog` (TON Sites) and `https://bag.resistance.dog` (TON Storage). **Privacy note:** the operators of those gateways see the TON content you request and your outbound IP address. Route the stack through a VPN or Tor, or use your own gateway, if that matters to you.

The resolver returns the ENS name flattened into one subdomain label (dots become `-d`, hyphens become `-h`), so `forum.tonnet.eth` is requested from `forum-dtonnet.eth.resistance.dog`. The gateway must be able to map such ENS-style names to a TON Site. Plain `tonutils-proxy` or `rldp-http-proxy` cannot, because they only resolve `.ton` names and ADNL hashes.

To use your own ENS-name-aware TON gateway, set these before starting the stack (or edit `docker-compose.yml`):

| Variable | Default | Purpose |
| -------- | ------- | ------- |
| `TON_TARGET` | `https://resistance.dog:443` | Gateway root URL used by the resolver. The explicit `:443` makes the local Caddy route it over HTTPS; a non-443 port is routed over HTTP, e.g. `http://adnl:8080`. |
| `TON_GATEWAY_HOST` | `resistance.dog:443` | `host:port` the `<name>.adnl` and `<name>.adnl.localhost` sites proxy to, where `<name>` is one label (`foo`) or a flattened ENS name (`forum-dtonnet.eth`). The upstream Host is `<name>.<host>`, e.g. `forum-dtonnet.eth.resistance.dog`, matching what the resolver returns. A `:443` port selects HTTPS, anything else HTTP. |
| `TON_STORAGE_TARGET` | `https://bag.resistance.dog:443` | TON Storage (bag) gateway. |
| `TON_ENABLED` | `true` | Set to `false` to disable TON resolution. |

For a self-hosted gateway on the internal network, also uncomment the `tonutils-proxy` placeholder service in `docker-compose.yml` (replace its image with your ENS-aware gateway) and the `address=/adnl/172.20.0.60` line in `dns/dnsmasq.conf`, and set `TON_TARGET=http://adnl:8080` and `TON_GATEWAY_HOST=tonutils-proxy:8080`.

Use the `.adnl.localhost` forms from a browser or curl. `<name>.adnl` (without `.localhost`) only resolves for clients whose resolver maps `.adnl` to the ingress; the `address=/adnl/...` line in `dns/dnsmasq.conf` is commented out by default.

## DNS-over-HTTPS

Similar to the official eth.limo DoH resolver, this local implementation allows you to extend native ENS resolution to any application that supports DNS-over-HTTPS. 

Additionally, this DoH endpoint makes for a great "lookup" tool for ENS domains, quickly returning the decoded content hash record.

Example DoH query using `curl`:

```bash
$ curl 'https://dns.eth.localhost/dns-query?name=ens.eth'

{"Status":"0","TC":false,"Question":[{"name":"ens.eth","type":16}],"Answer":[{"name":"ens.eth","data":"dnslink=/ipfs/bafybeifnx3u22ngv4ygpnj32qkwzrpgizw4i7e3swp4v6am5piiih3ude4","type":16,"ttl":300}]}
```

Expanded documentation can be found [here](https://github.com/ethlimo/documentation/blob/master/dns-over-https/doh.md).

## Data URL Server

Handles [EIP-8121 hook](https://github.com/ethlimo/ens-hooks) resolution.
Decodes a base64url-encoded on-chain hook payload, executes the smart contract
call via ethers.js, and returns the result. This is the one mode where dweb-api
resolves **and** serves content rather than deferring to the reverse proxy. Consult [ENSIP-TBD](https://github.com/nxt3d/ENSIP-ideas/blob/main/ENSIPS/ensip-TBD-2.md) for details on the ENSIP that defines this hook format and behavior.

### Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `DATAURL_ENABLED` | `"false"` | Set to `"true"` to enable |
| `DATAURL_PORT` | `12500` | TCP port to bind on |
| `DATAURL_ENDPOINT` | (unset) | Public base URL of the Data URL server (`DATAURL_PORT`), e.g. `http://dweb-proxy-api:12500`. The proxy returns it as `X-Content-Location` so the reverse proxy forwards to it. Without it, EIP-8121 data URI records are not served. |

### Request Format

`GET /api/v1/dataurl/:ensname/:payload`

- `:ensname` — the ENS name (e.g. `example.eth`)
- `:payload` — base64url-encoded hook payload from the ENS content hash

### Troubleshooting

- **500 errors** — Check `DATAURL_ENDPOINT` is set to the Data URL server's address and reachable from the reverse proxy, and that the configured ETH RPC works (the hook call runs in the Data URL server).
- **Unexpected responses** — Verify the on-chain hook contract is correctly
  registered for the ENS name.


## Privacy & Security

While local resolution offers substantial privacy improvements over public options, there are still several key considerations to take into account:

1. **Network configuration**: By default, the gateway stack will establish outbound connections to all protocols via your default network interface. This includes everything from RPC calls, IPFS & Swarm peer connections, CCIP-read resolvers, Arweave trustless gateways, 3rd party content embeddings, CDNs, and much more. This means that your outbound public IP address will be visible to any entity you establish a connection with. In order to mitigate these concerns, it is advisable to ensure that all network traffic is routed through a trusted VPN or Tor.

2. **RPC provider**: ENS/GNS resolution requires reading from the Ethereum and Gnosis blockchains. By default, the local gateway stack uses the following default values for RPC providers:

   - Ethereum (mainnet): `https://ethereum.publicnode.com`
   - Gnosis: `https://rpc.gnosischain.com`

   These values can be changed by specifying the following environment variables either directly in the `docker-compose.yml` manifest or setting them explicitly in your shell prior to starting the gateway stack:

   - `ETH_RPC_ENDPOINT`
   - `GNO_RPC_ENDPOINT`

   For example, to use an RPC service of your choice:

   ```bash
   export ETH_RPC_ENDPOINT="https://<your-rpc-here>"
   export GNO_RPC_ENDPOINT="https://<your-rpc-here>"
   ```

   For maximum privacy we strongly recommend running your own full Ethereum/Gnosis node or using a trusted RPC provider that respects user privacy. 

3. **TON content**: By default TON content is fetched from the third-party gateways `resistance.dog` and `bag.resistance.dog`, which see the names you request and your IP address. See [TON Features](#ton-features).

4. **Malicious content**: 

   As with any type of web content you should exercise extreme caution when visiting any site that you're unfamiliar with (even then please be smart). This is especially true for anything that asks you to connect a wallet. Never share your private keys or seed phrases with any site, ever, under any circumstances.

## Customization & Configuration

The HTTP ingress leverages Caddy Server, which offers a simple and powerful configuration format. All Caddy configurations live in `./caddy` and can be modified to suit your needs. Probably the most common modification would be to add custom headers or modify existing ones for a given site. 

For example, to modify or add custom headers for a specific site, edit `./caddy/snippets/headers.Caddyfile` and uncomment the `@WasmHeaders` block (it is commented out by default), adjusting the host match:

```
	# Site-specific headers can be added here if needed
	# Example: enable COOP and COEP for WASM applications

	# COOP and COEP headers
	@WasmHeaders {
		expression {host}.contains("domain.eth")
	}

	header @WasmHeaders {
		Cross-Origin-Embedder-Policy "credentialless"
		Cross-Origin-Opener-Policy "same-origin"
	}
```

Save the file and then restart the gateway stack.

## Known issues

- **Single-label wildcard certificates.** Hosts without `.localhost` (for example `vitalik.eth`) present a `*.<tld>` certificate (`*.eth`, `*.adnl`, `*.gno`, ...) that strict TLS clients (curl built with GnuTLS, Python) refuse. Use the `.localhost` forms (`vitalik.eth.localhost`).
- **Caddy log error `pki.ca.local ... tee`.** Caddy cannot install its root CA into the system trust store inside the read-only container. This error in the ingress log is benign; `setup.sh` imports the CA on the host instead.
- **`trust_ca.sh` needs p11-kit.** `certificates/trust_ca.sh` uses `trust anchor` (p11-kit), which is missing on some distributions. On Debian/Ubuntu, copy `data/caddy/pki/authorities/local/root.crt` to `/usr/local/share/ca-certificates/` (with a `.crt` extension) and run `sudo update-ca-certificates` instead.
