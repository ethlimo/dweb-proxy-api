import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import type { Readable, Transform } from "node:stream";
import { BlockList, isIP, type LookupFunction } from "node:net";
import {
  FetchRequest,
  assert,
  makeError,
  type AbstractProvider,
  type FallbackProvider,
  type FetchCancelSignal,
  type FetchGetUrlFunc,
  type GetUrlResponse,
} from "ethers";
import type { ILoggerService } from "dweb-api-types/logger";
import { DEFAULT_CCIP_READ_TIMEOUT_MS } from "../configuration/index.js";

// CCIP-read (EIP-3668) gateway urls come from the resolver contract, so
// anyone who controls a resolver decides where this server sends requests.
// Only allow https urls that point at public addresses, otherwise a
// resolver could make us call services on our own network.
//
// This lives in the server package on purpose: dweb-api-resolver is also
// bundled into the service worker, which runs in the browser and can't use
// node:dns / node:https. The server applies it to the providers after
// creating the name services (see dependencies/services.ts).
//
// FRAGILE: this depends on ethers 6.17.0 internals (ccipReadFetch lookup in
// #call, FallbackProvider forwarding, FetchRequest clone()/redirect(), the
// redirect codes ethers follows). Any ethers upgrade can silently reopen a
// bypass. Before upgrading ethers, follow
// notes/ccip-read-ethers-coupling.md and keep
// ccip.ethers-assumptions.spec.ts passing.

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  // unspecified, loopback and deprecated ipv4-compatible (::a.b.c.d)
  ["::", 96],
  // nat64 well-known and local-use prefixes (RFC 6052, RFC 8215), blocked
  // as a whole instead of unpacking the embedded ipv4 address
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  // teredo and 6to4 embed an ipv4 address too, which may be a private one;
  // both are deprecated, so no gateway should be on them
  ["2001::", 32],
  ["2002::", 16],
  ["2001:db8::", 32],
  ["fc00::", 7],
  // deprecated site-local (RFC 3879), still routed internally on some
  // networks
  ["fec0::", 10],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return !blocked.check(address, "ipv4");
  }
  if (family === 6) {
    // ipv4-mapped (::ffff:a.b.c.d). Not added to the BlockList because node
    // matches plain ipv4 addresses against that range too.
    if (address.toLowerCase().startsWith("::ffff:")) {
      return false;
    }
    return !blocked.check(address, "ipv6");
  }
  return false;
}

// Early check so we don't even try urls that can't work: the scheme and
// ip literals. Hostnames are only checked in publicOnlyLookup when the
// socket connects. Resolving them here as well would mean a second DNS
// lookup for every url, and one that isn't covered by the request
// deadline.
export function isAllowedCcipUrl(
  url: string,
  options: Pick<CcipFetchOptions, "isAllowedAddress" | "allowHttp"> = {},
): boolean {
  const isAllowedAddress = options.isAllowedAddress ?? isPublicAddress;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && options.allowHttp)
  ) {
    return false;
  }
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  return !isIP(host) || isAllowedAddress(host);
}

type DnsLookupAll = (
  hostname: string,
  callback: (err: Error | null, addresses: dns.LookupAddress[]) => void,
) => void;

const defaultLookupAll: DnsLookupAll = (hostname, callback) =>
  dns.lookup(hostname, { all: true, verbatim: true }, callback);

// Checking a hostname before the request isn't enough, it could resolve
// to a public address then and to a private one when we connect (DNS
// rebinding). This lookup is what the socket actually uses, so the
// address we connect to is the one that gets checked.
export function publicOnlyLookup(
  lookupAll: DnsLookupAll = defaultLookupAll,
  isAllowedAddress: (address: string) => boolean = isPublicAddress,
): LookupFunction {
  return (hostname, options, callback) => {
    lookupAll(hostname, (err, addresses) => {
      if (err) {
        callback(err, "", 0);
        return;
      }
      const family = options.family === 6 ? 6 : options.family === 4 ? 4 : 0;
      const usable = addresses.filter(
        (a) => family === 0 || a.family === family,
      );
      if (
        usable.length === 0 ||
        usable.some((a) => !isAllowedAddress(a.address))
      ) {
        callback(
          Object.assign(
            new Error(`refusing to connect to ${hostname}: not public`),
            { code: "ECONNREFUSED" },
          ),
          "",
          0,
        );
        return;
      }
      if (options.all) {
        (callback as any)(null, usable);
      } else {
        callback(null, usable[0].address, usable[0].family);
      }
    });
  };
}

export type CcipFetchOptions = {
  // total time for one gateway request, including redirects and retries
  timeoutMs: number;
  // total time for all gateway requests of one contract call: every
  // OffchainLookup round the call chains shares it, starting with the first
  // gateway request. Unset: 2 x timeoutMs, so one gateway may time out and
  // the next still gets its full timeoutMs.
  callTimeoutMs?: number;
  // largest response body we accept from a gateway
  maxResponseBytes: number;
  lookupAll?: DnsLookupAll;
  // only meant for tests, which can't easily run a public https server
  isAllowedAddress?: (address: string) => boolean;
  allowHttp?: boolean;
};

// a gateway that needs more hops than this is broken anyway
const MAX_CCIP_REDIRECTS = 5;
// gateway urls tried per OffchainLookup, each one can take the full timeout
export const MAX_CCIP_URLS = 5;
// OffchainLookup rounds per call(): a revert, a gateway fetch and the
// callback call, which may revert with another OffchainLookup. ethers allows
// 10 (MAX_CCIP_REDIRECTS in abstract-provider.js); the offchain names checked
// on mainnet (offchainexample.eth, *.cb.id, *.uni.eth) all need 1.
export const MAX_CCIP_ROUNDS = 2;
const ccipRounds = new AsyncLocalStorage<{ rounds: number; deadline?: number }>();
// the status codes ethers' FetchRequest follows on its own (ethers 6.17);
// ccip.ethers-assumptions.spec.ts fails if ethers starts following others
export const FOLLOWED_REDIRECTS = new Set([301, 302, 307, 308]);

// null: nothing to decode; undefined: encoding we don't accept. Stacked
// encodings ("gzip, br") are not accepted either.
function decoderFor(encoding: string): Transform | null | undefined {
  switch (encoding) {
    case "identity":
      return null;
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return undefined;
  }
}

// timeoutMs is per gateway request (EIP-3668 lets a resolver list several
// gateways and we try them in order), callTimeoutMs caps all of them
// together. Production passes CCIP_READ_TIMEOUT_MS and
// CCIP_READ_CALL_TIMEOUT_MS.
export const defaultCcipFetchOptions: CcipFetchOptions = {
  timeoutMs: DEFAULT_CCIP_READ_TIMEOUT_MS,
  maxResponseBytes: 1024 * 1024,
};

// getUrl for ethers' FetchRequest used for CCIP gateway requests. Compared
// to the default one it only does https, checks the address at connect
// time, enforces a total deadline (the default only has a socket idle
// timeout, so a gateway sending a byte every few seconds never times out)
// and caps the response size.
//
// Redirects are followed here as well. If we returned a redirect to ethers
// it would follow it itself (301/302/307/308, any method), but the request
// it creates for the new location uses the default getUrl, so a gateway
// could redirect us to an internal host and skip every check above.
export function createCcipGetUrl(options: CcipFetchOptions): FetchGetUrlFunc {
  const isAllowedAddress = options.isAllowedAddress ?? isPublicAddress;
  const lookupFn = publicOnlyLookup(options.lookupAll, isAllowedAddress);

  const fetchOnce = (
    req: FetchRequest,
    href: string,
    expires: number,
    signal?: FetchCancelSignal,
  ) =>
    new Promise<GetUrlResponse>((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(href);
      } catch (e) {
        reject(e);
        return;
      }
      const insecure = url.protocol === "http:" && options.allowHttp;
      if (url.protocol !== "https:" && !insecure) {
        reject(
          makeError("CCIP gateway url must be https", "UNSUPPORTED_OPERATION"),
        );
        return;
      }
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
      // node skips the lookup function for ip literals
      if (isIP(host) && !isAllowedAddress(host)) {
        reject(
          makeError(
            `refusing to connect to ${host}: not public`,
            "UNSUPPORTED_OPERATION",
          ),
        );
        return;
      }

      const request = (insecure ? http : https).request(url, {
        method: req.method,
        // Ask for an uncompressed body ourselves: restrictCcipRead sets
        // allowGzip = false, but FetchRequest.clone() (used by send())
        // doesn't carry false over, so req.headers still says gzip and
        // gateways like ccip-v3.ens.xyz then compress, which we refuse.
        headers: { ...req.headers, "accept-encoding": "identity" },
        lookup: lookupFn,
        // never take a pooled socket: the global agent keys its pool by
        // host and port, not by lookup, so a keep-alive connection another
        // client opened (e.g. to an internal https endpoint) would be reused
        // without lookupFn ever running
        agent: false,
      });
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        request.destroy();
        reject(error);
      };
      const deadline = setTimeout(
        () => fail(makeError("CCIP gateway request timeout", "TIMEOUT")),
        Math.max(expires - Date.now(), 0),
      );
      signal?.addListener(() =>
        fail(makeError("request cancelled", "CANCELLED")),
      );
      request.on("error", fail);
      request.on("response", (resp) => {
        // We ask for identity, but a gateway may compress anyway. Decode the
        // common encodings and refuse the rest. maxResponseBytes counts the
        // decoded bytes, so a small compressed body can't expand past it.
        const encoding = (resp.headers["content-encoding"] ?? "identity")
          .trim()
          .toLowerCase();
        const decoder = decoderFor(encoding);
        if (decoder === undefined) {
          fail(
            makeError(
              `unsupported content-encoding ${encoding}`,
              "UNSUPPORTED_OPERATION",
            ),
          );
          return;
        }
        const body: Readable = decoder ? resp.pipe(decoder) : resp;
        const chunks: Buffer[] = [];
        let size = 0;
        body.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > options.maxResponseBytes) {
            fail(
              makeError("CCIP gateway response too large", "BUFFER_OVERRUN"),
            );
            decoder?.destroy();
            return;
          }
          chunks.push(chunk);
        });
        resp.on("error", fail);
        decoder?.on("error", fail);
        body.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(resp.headers)) {
            headers[name] = Array.isArray(value)
              ? value.join(", ")
              : (value ?? "");
          }
          if (decoder) {
            // the body handed back is decoded, so these no longer describe it
            delete headers["content-encoding"];
            delete headers["content-length"];
          }
          resolve({
            statusCode: resp.statusCode ?? 0,
            statusMessage: resp.statusMessage ?? "",
            headers,
            body: chunks.length ? new Uint8Array(Buffer.concat(chunks)) : null,
          });
        });
      });
      if (req.body) {
        request.write(Buffer.from(req.body));
      }
      request.end();
    });

  return async (req, signal) => {
    // one deadline for the request and all its redirects
    const expires = Date.now() + Math.min(req.timeout, options.timeoutMs);
    let href = req.url;
    for (let redirects = 0; ; redirects++) {
      const resp = await fetchOnce(req, href, expires, signal);
      const location = resp.headers["location"];
      // Follow every redirect ethers would follow (301/302/307/308, any
      // method, method and body kept as ethers does). Handing one back would
      // be a bypass: FetchRequest.redirect() doesn't copy getUrlFunc, so
      // ethers would fetch the new location with its default getUrl and none
      // of these checks. Without a location ethers doesn't follow either.
      if (!FOLLOWED_REDIRECTS.has(resp.statusCode) || !location) {
        return resp;
      }
      if (redirects >= MAX_CCIP_REDIRECTS) {
        throw makeError(
          "too many CCIP gateway redirects",
          "UNSUPPORTED_OPERATION",
        );
      }
      href = new URL(location, href).href;
    }
  };
}

// Replaces provider.ccipReadFetch with the same logic as ethers (EIP-3668:
// try the urls in order, 4xx stops, 5xx tries the next one) but only for
// allowed urls and with the getUrl above.
export function restrictCcipRead(
  provider: AbstractProvider,
  logger: ILoggerService,
  options: CcipFetchOptions = defaultCcipFetchOptions,
) {
  const getUrl = createCcipGetUrl(options);
  // ccipReadFetch doesn't know which call() it belongs to, so call() opens a
  // budget its rounds count against; a sub-provider's call() gets its own.
  // ethers reaches ccipReadFetch only from #call, which only call() starts
  // (abstract-provider.js). Without a budget only ethers' own limit applies,
  // ccip.ethers-assumptions.spec.ts checks the limit through EnsService.
  const call = provider.call.bind(provider);
  provider.call = (tx) => ccipRounds.run({ rounds: 0 }, () => call(tx));
  provider.ccipReadFetch = async (tx, calldata, urls) => {
    if (provider.disableCcipRead || urls.length === 0 || tx.to == null) {
      return null;
    }
    const budget = ccipRounds.getStore();
    assert(
      budget === undefined || ++budget.rounds <= MAX_CCIP_ROUNDS,
      `CCIP read exceeded ${MAX_CCIP_ROUNDS} rounds`,
      "OFFCHAIN_FAULT",
      { reason: "TOO_MANY_REDIRECTS", transaction: tx },
    );
    const sender = tx.to.toLowerCase();
    const data = calldata.toLowerCase();
    const errorMessages: string[] = [];
    // One deadline for every gateway request of the contract call, set by
    // its first round and shared by the rounds it chains (the budget lives
    // as long as the call() that opened it). Each request gets what is left
    // of it as its timeout, which getUrl enforces from before the DNS lookup
    // until the body is read. With 429 retries off nothing in
    // FetchRequest.#send waits between getUrl calls (fetch.js), so this
    // bounds all gateway time of the call. Without a budget (ccipReadFetch
    // called directly) the deadline covers just this invocation.
    const callTimeoutMs = options.callTimeoutMs ?? 2 * options.timeoutMs;
    const deadline = budget
      ? (budget.deadline ??= Date.now() + callTimeoutMs)
      : Date.now() + callTimeoutMs;

    for (const url of urls.slice(0, MAX_CCIP_URLS)) {
      // ENSIP-21: tells clients they may run the batch gateway locally. The
      // universal resolver lists a real https gateway next to it, which is
      // what we use, so skip the marker without logging every lookup.
      if (url === "x-batch-gateway:true") {
        continue;
      }
      if (!isAllowedCcipUrl(url, options)) {
        logger.info("ignoring CCIP-read url that is not public https", {
          trace_id: "UNDEFINED_TRACE_ID",
          origin: "restrictCcipRead",
          context: { url, to: tx.to },
        });
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining < 1) {
        errorMessages.push(`CCIP read exceeded ${callTimeoutMs}ms`);
        break;
      }

      const href = url.replace("{sender}", sender).replace("{data}", data);
      const request = new FetchRequest(href);
      request.getUrlFunc = getUrl;
      request.timeout = Math.min(options.timeoutMs, remaining);
      request.allowGzip = false;
      // ethers retries a 429 after waiting as long as the gateway's
      // Retry-After asks, checking its deadline only before the wait
      // (fetch.js #send). Handle it like any other 4xx instead.
      request.retryFunc = async () => false;
      if (url.indexOf("{data}") === -1) {
        request.body = { data, sender };
      }

      let resp;
      try {
        resp = await request.send();
      } catch (error: any) {
        // connection problems, timeouts, refused addresses: try the next url
        errorMessages.push(error?.message ?? String(error));
        continue;
      }

      let errorMessage = "unknown error";
      try {
        const result = resp.bodyJson;
        if (result.data) {
          return result.data;
        }
        if (result.message) {
          errorMessage = result.message;
        }
      } catch {
        // not json, handled by the status checks below
      }
      // 4xx means the gateway doesn't have it, don't try the others
      assert(
        resp.statusCode < 400 || resp.statusCode >= 500,
        `response not found during CCIP fetch: ${errorMessage}`,
        "OFFCHAIN_FAULT",
        {
          reason: "404_MISSING_RESOURCE",
          transaction: tx,
          info: { url, errorMessage },
        },
      );
      errorMessages.push(errorMessage);
    }

    if (errorMessages.length === 0) {
      // every url was filtered out
      return null;
    }
    assert(
      false,
      `error encountered during CCIP fetch: ${errorMessages
        .map((m) => JSON.stringify(m))
        .join(", ")}`,
      "OFFCHAIN_FAULT",
      {
        reason: "500_SERVER_ERROR",
        transaction: tx,
        info: { urls, errorMessages },
      },
    );
  };
  return provider;
}

// The fallback provider and the providers behind it can each end up doing
// the CCIP-read request, so restrict all of them.
export function restrictFallbackProviderCcipRead(
  provider: FallbackProvider,
  logger: ILoggerService,
  options: CcipFetchOptions = defaultCcipFetchOptions,
) {
  restrictCcipRead(provider, logger, options);
  for (const config of provider.providerConfigs) {
    restrictCcipRead(config.provider, logger, options);
  }
  return provider;
}
