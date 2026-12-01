import type { Express, NextFunction, Request, Response } from "express";
import type { IClientRateLimitConfig } from "dweb-api-types/config";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IDomainRateLimitService } from "../services/DomainRateLimit/index.js";
import { isIP } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { describeError, getTraceIdFromRequest } from "../utils/index.js";

// NOTE: per client ip rate limiting is specifically for dweb-proxy-api (the
// self-hosted distribution). The eth.limo production instance of dweb-api
// does not use it; CLIENT_RATE_LIMIT defaults to 0, which disables it.
// Backported from ethlimo/dweb-proxy-api#99.

// TRUST_PROXY is passed to express as "trust proxy". Without it req.ip is
// the address of whatever connects to us, which behind Caddy is Caddy
// itself, so every client would share one counter.
// Accepts "true", a hop count, or a comma separated list of addresses /
// subnets / express presets like "loopback".
export function applyTrustProxy(app: Express, value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "false") {
    return;
  }
  if (trimmed === "true") {
    app.set("trust proxy", true);
  } else if (/^\d+$/.test(trimmed)) {
    app.set("trust proxy", Number(trimmed));
  } else {
    app.set(
      "trust proxy",
      trimmed.split(",").map((s) => s.trim()),
    );
  }
}

// Expands an IPv6 address into its 8 groups, without leading zeros.
function ipv6Groups(ip: string): string[] {
  let address = ip.split("%")[0].toLowerCase();
  // an embedded ipv4 tail (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) is two groups
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    address =
      address.slice(0, v4.index) +
      ((a << 8) | b).toString(16) +
      ":" +
      ((c << 8) | d).toString(16);
  }
  const [head, tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const zeros =
    tail === undefined ? [] : Array(8 - front.length - back.length).fill("0");
  return [...front, ...zeros, ...back].map((g) => parseInt(g, 16).toString(16));
}

// Key the counter is stored under. IPv6 clients usually get a whole /64,
// so they are counted per /64, otherwise anyone could just rotate through
// their addresses to get around the limit.
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) {
    return mapped[1];
  }
  if (isIP(ip.split("%")[0]) !== 6) {
    return ip;
  }
  return `${ipv6Groups(ip).slice(0, 4).join(":")}::/64`;
}

// The gateway doesn't keep client addresses anywhere, so the counter is
// stored under a keyed hash of the address instead of the address itself.
// That way redis, and the rate limit service's debug log of the key, only
// ever see the hash.
//
// Without CLIENT_RATE_LIMIT_SECRET the key is random. With several cluster
// workers each one would pick its own and count a client separately, so the
// effective limit would be CLIENT_RATE_LIMIT times the worker count. The
// cluster primary therefore picks one key and hands it to every worker it
// forks (or re-forks) through CLUSTER_CLIENT_RATE_KEY_ENV. Separate
// instances sharing a redis still need CLIENT_RATE_LIMIT_SECRET.

// Internal: set by the cluster primary for its workers, not by operators.
export const CLUSTER_CLIENT_RATE_KEY_ENV = "DWEB_API_CLUSTER_CLIENT_RATE_KEY";

// The key used when CLIENT_RATE_LIMIT_SECRET is empty: the one the cluster
// primary handed down if there is a valid one, otherwise a new random key.
export function defaultClientRateKey(
  env: NodeJS.ProcessEnv = process.env,
): Buffer {
  const handedDown = env[CLUSTER_CLIENT_RATE_KEY_ENV];
  if (handedDown && /^[0-9a-f]{64}$/.test(handedDown)) {
    return Buffer.from(handedDown, "hex");
  }
  return randomBytes(32);
}

const processSecret = defaultClientRateKey();

export function hashedClientKey(ip: string, secret?: string): string {
  return createHmac("sha256", secret || processSecret)
    .update(clientKey(ip))
    .digest("hex")
    .slice(0, 32);
}

export function clientRateLimit(
  config: IClientRateLimitConfig,
  rateLimitService: IDomainRateLimitService,
  logger: ILoggerService,
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const settings = config.getClientRateLimitConfig();
    const limit = settings.getLimit();
    const ip = req.ip;
    if (!(limit > 0) || !ip) {
      next();
      return;
    }

    const request = { trace_id: getTraceIdFromRequest(req) };
    try {
      const result = await rateLimitService.incrementRateLimit(
        request,
        `client/${hashedClientKey(ip, settings.getSecret())}`,
        limit,
        settings.getPeriod(),
      );
      if (result.countOverMax) {
        logger.info("client rate limited", {
          ...request,
          origin: "clientRateLimit",
          context: { count: result.count },
        });
        res.writeHead(429, { "Retry-After": String(Math.max(result.ttl, 1)) });
        res.end();
        return;
      }
    } catch (e) {
      // if redis is down we'd rather serve requests than reject all of them
      logger.error("client rate limit check failed, letting request through", {
        ...request,
        origin: "clientRateLimit",
        context: { ...describeError(e) },
      });
    }
    next();
  };
}
