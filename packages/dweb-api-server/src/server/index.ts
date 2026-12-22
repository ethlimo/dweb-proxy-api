import type { Request, Response } from "express";
import express from "express";
import type {
  IEnsResolverService,
  IEnsResolverServiceResolveEnsRet,
  IRecord,
} from "dweb-api-types/ens-resolver";
import bodyParser from "body-parser";
import {
  notSupported,
  blockedForLegalReasons,
  noContentHashSet,
  errorHandler,
} from "../expressErrors/index.js";
import cors from "cors";
import type { IDomainQueryService } from "../services/DomainsQueryService/index.js";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IDnsQuery } from "../dnsquery/index.js";
import type { IArweaveResolver } from "dweb-api-types/arweave";
import {
  getDomainOfRequestFromGet,
  getTraceIdFromRequest,
  describeError,
  parentName,
  isDomainNameTooLong,
} from "../utils/index.js";
import type { ICertificateStore } from "dweb-api-types/certificate-store";
import { DisabledCertificateStore } from "../services/CertificateStore/index.js";
import type { IDomainRateLimitService } from "../services/DomainRateLimit/index.js";
import type { IRequestContext } from "dweb-api-types/request-context";
import {
  ensureTrailingSlash,
  recordToProxyRecord,
} from "dweb-api-resolver/resolver/utils";
import type { ServerConfiguration } from "../configuration/index.js";
import type { IHostnameSubstitutionService } from "dweb-api-resolver/HostnameSubstitutionService";
import type { IDataUrlResolverService } from "dweb-api-types/name-service";
import type { ProxyRecord } from "dweb-api-types/dweb-api-resolver";
import { type Server as NodeHttpServer } from "http";
import { applyTrustProxy, clientRateLimit } from "./clientRateLimit.js";

interface ProxyServerErrorNotSupported {
  _type: "ProxyServerNotSupported";
}
interface ProxyServerErrorBlacklisted {
  _type: "ProxyServerErrorBlacklisted";
}
interface ProxyServerInternalServerError {
  _type: "ProxyServerInternalServerError";
}

interface ProxyServerErrorTag {
  _tag: "ProxyServerError";
}

type ProxyServerError = ProxyServerErrorTag &
  (
    | ProxyServerErrorBlacklisted
    | ProxyServerErrorNotSupported
    | ProxyServerInternalServerError
  );

type ProxyServerLogicRet =
  | ProxyServerError
  | {
      _tag: "ProxyServerSuccess";
      ret: IEnsResolverServiceResolveEnsRet;
    };

// Overall bound on a certificate store lookup, credential refresh included.
// Past it the parent budget fails open so Caddy's ask never times out.
const CERTIFICATE_STORE_DEADLINE_MS = 1500;

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`certificate store lookup exceeded ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

const askExpress = express();
const dnsqueryExpress = express();
const proxyExpress = express();

dnsqueryExpress.use(cors());

export class SharedServer {
  _configurationService: ServerConfiguration;
  _logger: ILoggerService;
  _domainQueryService: IDomainQueryService;
  _DnsQuery: IDnsQuery;
  _ensResolverService: IEnsResolverService;
  _arweaveResolver: IArweaveResolver;
  _domainRateLimitService: IDomainRateLimitService;
  _hostnameSubstitutionService: IHostnameSubstitutionService;
  _dataUrlResolverService: IDataUrlResolverService | null;
  _certificateStore: ICertificateStore;

  constructor(
    configurationService: ServerConfiguration,
    logger: ILoggerService,
    domainQueryService: IDomainQueryService,
    ensResolverService: IEnsResolverService,
    arweaveResolver: IArweaveResolver,
    dnsQuery: IDnsQuery,
    domainRateLimitService: IDomainRateLimitService,
    hostnameSubstitutionService: IHostnameSubstitutionService,
    dataUrlResolverService: IDataUrlResolverService | null,
    certificateStore: ICertificateStore = new DisabledCertificateStore(),
  ) {
    this._configurationService = configurationService;
    this._logger = logger;
    this._domainQueryService = domainQueryService;
    this._ensResolverService = ensResolverService;
    this._arweaveResolver = arweaveResolver;
    this._DnsQuery = dnsQuery;
    this._domainRateLimitService = domainRateLimitService;
    this._hostnameSubstitutionService = hostnameSubstitutionService;
    this._dataUrlResolverService = dataUrlResolverService;
    this._certificateStore = certificateStore;
    if (
      certificateStore instanceof DisabledCertificateStore &&
      configurationService.getConfigAskEndpoint().getParentRateLimit() > 0
    ) {
      logger.warn("ASK_PARENT_RATE_LIMIT is set but ASK_CERT_STORE is none", {
        trace_id: "UNDEFINED_TRACE_ID",
        origin: "caddy",
        context: { effect: "parent certificate budget disabled" },
      });
    }
  }

  requestHandler = async (
    request: IRequestContext,
    content: IRecord,
    req: Request,
    res: Response,
  ) => {
    if (!content) {
      this._logger.debug("no content", {
        ...request,
        origin: "requestHandler",
        context: {
          host: req.get("host"),
        },
      });
      notSupported(res);
      return;
    }
    if (content._tag === "ens-socials-redirect" || content._tag === "Record") {
      const proxyContent = await recordToProxyRecord(
        request,
        this._configurationService,
        this._logger,
        content,
      );
      this._logger.debug("content supported", {
        ...request,
        origin: "requestHandler",
        context: {
          host: req.get("host"),
          content: proxyContent,
        },
      });
      if (
        (proxyContent._tag === "ens-socials-redirect" &&
          !this._configurationService.getConfigEnsSocialsEndpoint()
            .getEnsSocialsEndpoint) ||
        proxyContent._tag === "ProxyRecordUnableToRedirect"
      ) {
        this._logger.debug("no content hash set", {
          ...request,
          origin: "requestHandler",
          context: {
            host: req.get("host"),
          },
        });
        noContentHashSet(res);
        return;
      }

      const sanitizedXContentLocation =
        extractSanitizedXContentLocationFromRecord(proxyContent); // remove protocol

      this._logger.debug("proxying content", {
        ...request,
        origin: "requestHandler",
        context: {
          host: req.get("host"),
          location: sanitizedXContentLocation,
          path: proxyContent.XContentPath,
        },
      });

      res.writeHead(200, {
        "X-Content-Location": sanitizedXContentLocation,
        "X-Content-Path": proxyContent.XContentPath,
        "X-Content-Storage-Type":
          content._tag === "ens-socials-redirect"
            ? undefined
            : (proxyContent.overrideCodecHeader ?? content.codec),
      });
      res.end();
      return;
    } else if (content._tag === "DataUriRecord") {
      //feature flag borrows/shared from DataUrl backend server
      const dataUrlConfig = this._configurationService
        .getDataUrlConfig()
        .getConfigDataUrlEndpoint();
      if (!dataUrlConfig) {
        this._logger.debug(
          "no data url config (DataUri feature gated behind DataUrl server config)",
          {
            ...request,
            origin: "requestHandler",
            context: {
              host: req.get("host"),
            },
          },
        );
        notSupported(res);
        return;
      }
      this._logger.debug("data uri record", {
        ...request,
        origin: "requestHandler",
        context: {
          host: req.get("host"),
          uri: content.uri,
        },
      });
      res.writeHead(308, {
        Location: content.uri,
      });
      res.end();
      return;
    } else if (content._tag === "WebsiteRecord") {
      this._logger.debug("website record", {
        ...request,
        origin: "requestHandler",
        context: {
          host: req.get("host"),
          url: content.url,
        },
      });
      // Temporary: browsers keep a 308, and the owner can change the record or
      // set a contenthash at any time.
      res.writeHead(302, {
        Location: content.url,
      });
      res.end();
      return;
    } else if (content._tag === "DataUrlRecord") {
      const dataUrlConfig = this._configurationService
        .getDataUrlConfig()
        .getConfigDataUrlEndpoint();
      if (!dataUrlConfig) {
        this._logger.debug(
          "no data url config (DataUrl feature gated behind DataUrl server config)",
          {
            ...request,
            origin: "requestHandler",
            context: {
              host: req.get("host"),
            },
          },
        );
        notSupported(res);
        return;
      }
      this._logger.debug("data url record", {
        ...request,
        origin: "requestHandler",
        context: {
          host: req.get("host"),
          ensname: content.ensname,
          data: content.data,
        },
      });
      if (!this._dataUrlResolverService) {
        throw "DataUrlResolverService is null and should not be, maybe bad instantiation of base class?";
      }

      const data = content.data;
      const contentFrag = `/api/v1/dataurl/${encodeURIComponent(content.ensname)}/${Buffer.from(JSON.stringify(data)).toString("base64url")}`;
      const newEndpoint = new URL(dataUrlConfig);
      res.writeHead(200, {
        "X-Content-Location": sanitizeXContentLocation(newEndpoint.host),
        "X-Content-Path": ensureTrailingSlash(contentFrag),
      });
      res.end();
      return;
    }

    const _exhaustiveCheck: never = content;
    // runtime safety net for schema drift: respond instead of hanging
    this._logger.error("unhandled proxy record type", {
      ...request,
      origin: "requestHandler",
      context: {
        host: req.get("host"),
        content,
      },
    });
    res.writeHead(500);
    res.end();
    return _exhaustiveCheck;
  };

  parseHostnameFromRequest = (req: Request) => {
    const host = req.headers["host"];
    if (!host) {
      throw "Unexpected host header not set";
    }
    const hostFromHeader = host.split(":")[0];
    return this._hostnameSubstitutionService.substituteHostname(hostFromHeader);
  };
  proxyServerLogic = async (
    request: IRequestContext,
    unprocessedHostname: string,
  ): Promise<ProxyServerLogicRet> => {
    let hostname;
    try {
      hostname = await this._domainQueryService.checkLinkedDomains(
        request,
        unprocessedHostname,
      );
    } catch (e) {
      this._logger.error("caught error when checking linked domains", {
        ...request,
        origin: "proxyServerLogic",
        context: {
          ...describeError(e),
        },
      });
      return {
        _tag: "ProxyServerError",
        _type: "ProxyServerInternalServerError",
      };
    }
    if (!hostname) {
      return {
        _tag: "ProxyServerError",
        _type: "ProxyServerNotSupported",
      };
    }
    let blacklisted = false;
    try {
      blacklisted = await this._domainQueryService.checkBlacklist(
        request,
        hostname,
      );
    } catch (e) {
      this._logger.error("caught error when checking blacklist", {
        ...request,
        origin: "proxyServerLogic",
        context: {
          ...describeError(e),
        },
      });
      return {
        _tag: "ProxyServerError",
        _type: "ProxyServerInternalServerError",
      };
    }
    if (blacklisted) {
      return {
        _tag: "ProxyServerError",
        _type: "ProxyServerErrorBlacklisted",
      };
    }
    const location = await this._ensResolverService.resolveEns(
      request,
      hostname,
    );
    this._logger.debug("resolved ens", {
      ...request,
      origin: "proxyServerLogic",
      context: {
        hostname: hostname,
        location: location,
      },
    });
    if (!location) {
      return {
        _tag: "ProxyServerError",
        _type: "ProxyServerNotSupported",
      };
    } else {
      return {
        _tag: "ProxyServerSuccess",
        ret: location,
      };
    }
  };
}

export class Server extends SharedServer {
  proxyServer = async (req: Request, res: Response): Promise<null> => {
    const hostname: string | null = this.parseHostnameFromRequest(req);
    let isError: ProxyServerLogicRet;
    const trace_id = getTraceIdFromRequest(req);
    const request: IRequestContext = {
      trace_id,
    };
    if (hostname && isDomainNameTooLong(hostname)) {
      notSupported(res);
      return null;
    }
    try {
      isError = await this.proxyServerLogic(request, hostname);
    } catch (e) {
      this._logger.error("unrecoverable error", {
        ...request,
        origin: "proxyServer",
        context: {
          ...describeError(e),
          hostname: hostname,
        },
      });
      res.writeHead(500);
      res.end();
      return null;
    }
    if (isError._tag === "ProxyServerError") {
      if (isError._type === "ProxyServerErrorBlacklisted") {
        this._logger.debug("hostname is blacklisted", {
          ...request,
          origin: "proxyServer",
          context: {
            hostname: hostname,
          },
        });
        blockedForLegalReasons(res);
        return null;
      } else if (isError._type === "ProxyServerNotSupported") {
        this._logger.debug(`content not supported`, {
          ...request,
          origin: "proxyServer",
          context: {
            hostname: hostname,
          },
        });
        notSupported(res);
        return null;
      } else if (isError._type === "ProxyServerInternalServerError") {
        this._logger.error(`internal server error`, {
          ...request,
          origin: "proxyServer",
          context: {
            hostname: hostname,
          },
        });
        res.writeHead(500);
        res.end();
        return null;
      }
    } else {
      this._logger.debug("content supported", {
        ...request,
        origin: "proxyServer",
        context: {
          hostname: hostname,
          content: isError.ret,
        },
      });
      try {
        await this.requestHandler(request, isError.ret.record, req, res);
      } catch (e) {
        this._logger.error("unrecoverable error", {
          ...request,
          origin: "proxyServer",
          context: {
            ...describeError(e),
            hostname: hostname,
          },
        });
        if (!res.headersSent) {
          res.writeHead(500);
          res.end();
        }
      }
      return null;
    }

    const _exhaustiveCheck: never = isError;
    return _exhaustiveCheck;
  };
  /*
    Ask endpoint for Caddy server
    endpoint for caddy to determine if certificates should be distributed to subdomain
    should have a timeout before automatically denying
    200 -> success, otherwise no cert
  */
  public caddy = async (req: Request, res: Response): Promise<null> => {
    // Any failure (e.g. Redis down under a rate limiter) answers 500 here
    // rather than escaping the handler.
    try {
      return await this.caddyUnguarded(req, res);
    } catch (e) {
      this._logger.error("unrecoverable error", {
        trace_id: getTraceIdFromRequest(req),
        origin: "caddy",
        context: { ...describeError(e), domain: req.query["domain"] },
      });
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
      return null;
    }
  };

  private caddyUnguarded = async (
    req: Request,
    res: Response,
  ): Promise<null> => {
    const askEndpointConfig = this._configurationService.getConfigAskEndpoint();
    const socialsEndpointConfig =
      this._configurationService.getConfigEnsSocialsEndpoint();

    const hostname_obj = getDomainOfRequestFromGet(
      this._hostnameSubstitutionService,
      req,
      "domain",
    );
    const trace_id = getTraceIdFromRequest(req);
    const request: IRequestContext = {
      trace_id,
    };
    if (
      !hostname_obj ||
      hostname_obj.domain_without_suffix_substitutions.length > 256
    ) {
      notSupported(res);
      return null;
    }

    const hostname = hostname_obj.domain;

    const domain_label_count =
      hostname_obj.domain_without_suffix_substitutions.split(".").length;
    if (domain_label_count > askEndpointConfig.getMaxLabelLimit()) {
      this._logger.info("domain label count exceeded", {
        ...request,
        origin: "caddy",
        context: {
          hostname,
          originally_requested_hostname:
            hostname_obj.domain_without_suffix_substitutions,
          domain_label_count,
        },
      });
      notSupported(res);
      return null;
    }

    if (askEndpointConfig.getRateEnabled() && !req.headers["x-health-check"]) {
      const rateLimited = await this._domainRateLimitService.incrementRateLimit(
        request,
        hostname,
        askEndpointConfig.getRateLimit(),
        askEndpointConfig.getRatePeriod(),
      );
      if (rateLimited.countOverMax) {
        this._logger.error("rate limited", {
          ...request,
          origin: "caddy",
          context: {
            hostname: hostname,
          },
        });
        res.writeHead(429);
        res.end();
        return null;
      }
    }

    let isError: ProxyServerLogicRet;
    try {
      isError = await this.proxyServerLogic(request, hostname);
    } catch (e) {
      this._logger.error("unrecoverable error", {
        ...request,
        origin: "caddy",
        context: {
          hostname: hostname,
          ...describeError(e),
        },
      });
      res.writeHead(500);
      res.end();
      return null;
    }

    if (isError._tag === "ProxyServerError") {
      if (isError._type === "ProxyServerErrorBlacklisted") {
        blockedForLegalReasons(res);
        return null;
      } else if (isError._type === "ProxyServerNotSupported") {
        notSupported(res);
        return null;
      } else if (isError._type === "ProxyServerInternalServerError") {
        res.writeHead(500);
        res.end();
        return null;
      }
    } else {
      // A name without a resolver gets no certificate, socials or not. One
      // with a resolver but no contenthash only gets one when the socials
      // redirect is enabled.
      if (
        !isError.ret.resolverExists ||
        (isError.ret.record?._tag === "ens-socials-redirect" &&
          !socialsEndpointConfig.getEnsSocialsEndpoint)
      ) {
        res.writeHead(404);
        res.end();
        return null;
      }

      const parentDenied = await this.parentCertificateBudgetExceeded(
        request,
        askEndpointConfig,
        hostname,
        hostname_obj.raw_sni,
        !!req.headers["x-health-check"],
      );
      res.writeHead(parentDenied ? 429 : 200);
      res.end();
      return null;
    }
    return isError; //this should be of type never, otherwise there's an unexhausted codepath
  };

  /**
   * Parent certificate budget. Runs only on the path that is about to
   * return 200. Returns true when the request must be denied (429).
   * Fails open on store errors: honest cache-miss handshakes and renewals
   * must keep working during a store outage.
   */
  private parentCertificateBudgetExceeded = async (
    request: IRequestContext,
    askEndpointConfig: ReturnType<ServerConfiguration["getConfigAskEndpoint"]>,
    hostname: string,
    rawSni: string,
    healthCheck: boolean,
  ): Promise<boolean> => {
    if (healthCheck) return false;
    const globalLimit = askEndpointConfig.getParentRateLimit();
    if (globalLimit <= 0) return false;

    // no store, no budget: warned once at construction instead of per request
    if (this._certificateStore instanceof DisabledCertificateStore)
      return false;

    const parent = parentName(hostname);
    if (parent === null) return false; // not subdomain issuance

    const limit =
      askEndpointConfig.getParentRateOverride(parent) ?? globalLimit;
    if (limit <= 0) return false; // exempt

    let hasCert: boolean;
    try {
      hasCert = await withDeadline(
        this._certificateStore.hasCertificate(request, rawSni),
        CERTIFICATE_STORE_DEADLINE_MS,
      );
    } catch (e) {
      this._logger.error("certificate store lookup failed", {
        ...request,
        origin: "caddy",
        context: { parent, hostname, ...describeError(e) },
      });
      return false;
    }
    if (hasCert) return false;

    // counted once per name: Caddy re-asks on every handshake until the
    // certificate lands, and a name whose issuance fails must not drain the
    // parent's budget on its own
    const r = await this._domainRateLimitService.incrementRateLimitOnce(
      request,
      parent,
      rawSni,
      limit,
      askEndpointConfig.getParentRatePeriod(),
      "parent_rate_limit/",
    );
    if (r.countOverMax) {
      this._logger.error("parent rate limited", {
        ...request,
        origin: "caddy",
        context: { parent, hostname, count: r.count, limit },
      });
      return true;
    }
    return false;
  };
  start = (registerServer: (server: NodeHttpServer) => void = () => {}) => {
    const routerConfig = this._configurationService.getRouterConfig();
    const dnsqueryRouterConfig =
      this._configurationService.getDnsqueryRouterConfig();
    const askRouterConfig = this._configurationService.getAskRouterConfig();

    // opt-in per client ip limit, see CLIENT_RATE_LIMIT (dweb-proxy-api only,
    // disabled by default). Has to be registered before the routes.
    const trustProxy = this._configurationService
      .getClientRateLimitConfig()
      .getTrustProxy();
    const rateLimit = clientRateLimit(
      this._configurationService,
      this._domainRateLimitService,
      this._logger,
    );
    for (const app of [proxyExpress, dnsqueryExpress]) {
      applyTrustProxy(app, trustProxy);
      app.use(rateLimit);
    }

    proxyExpress.all("/{*splat}", this.proxyServer.bind(this));
    proxyExpress.use(errorHandler(this._logger, "proxyServer"));
    const proxyServer = proxyExpress.listen(routerConfig.getRouterListenPort());
    registerServer(proxyServer);

    dnsqueryExpress.post(
      "/dns-query",
      [bodyParser.raw({ type: "application/dns-message", limit: "2kb" })],
      async (req: Request, res: Response) => {
        await this._DnsQuery.dnsqueryPost(req, res);
      },
    );

    dnsqueryExpress.get(
      "/dns-query",
      [bodyParser.json({ limit: "2kb" })],
      async (req: Request, res: Response) => {
        await this._DnsQuery.dnsqueryGet(req, res);
      },
    );

    dnsqueryExpress.use(errorHandler(this._logger, "dnsquery"));

    if (dnsqueryRouterConfig.getDnsqueryRouterEnabled()) {
      const dnsServer = dnsqueryExpress.listen(
        dnsqueryRouterConfig.getDnsqueryRouterListenPort(),
        () => {
          this._logger.info("DNS query server started", {
            trace_id: "UNDEFINED_TRACE_ID",
            origin: "start",
            context: {
              listen: dnsqueryRouterConfig.getDnsqueryRouterListenPort(),
            },
          });
        },
      );
      registerServer(dnsServer);
    }

    if (askRouterConfig.getAskRouterEnabled()) {
      askExpress.get("/ask", this.caddy.bind(this));
      askExpress.use(errorHandler(this._logger, "caddy"));
      const askServer = askExpress.listen(
        askRouterConfig.getAskRouterListenPort(),
        () => {
          this._logger.info("Ask server started", {
            trace_id: "UNDEFINED_TRACE_ID",
            origin: "start",
            context: {
              listen: askRouterConfig.getAskRouterListenPort(),
            },
          });
        },
      );
      registerServer(askServer);
    }
  };
}

function sanitizeXContentLocation(xContentLocation: string) {
  const tmp = xContentLocation.replace(/\/+$/, ""); // remove trailing slashes
  return tmp.replace(/^[^:]+:\/\//, ""); // remove protocol
}
function extractSanitizedXContentLocationFromRecord(
  proxyContent: IRecord & ProxyRecord,
) {
  return sanitizeXContentLocation(proxyContent.XContentLocation);
}
