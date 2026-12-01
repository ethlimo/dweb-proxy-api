import type { Response } from "superagent";
import superagent from "superagent";
import type { ILoggerService } from "dweb-api-types/logger";
import {
  describeError,
  hostnameIsENSTLD,
  MAX_DOMAIN_NAME_LENGTH,
} from "../../utils/index.js";
import { DEFAULT_BLACKLIST_MAX_LABELS } from "../../configuration/index.js";
import type { ICacheService } from "dweb-api-types/cache";
import * as z from "zod";
import type { IRequestContext } from "dweb-api-types/request-context";
import type { IDomainQueryConfig } from "dweb-api-types/config";
import { ensNormalize } from "ethers";

// Nearly every request is a plain lowercase name. ENS leaves those
// untouched, so there is nothing to normalize.
const ALREADY_NORMALIZED = /^[a-z0-9.-]*$/;

// The resolver hashes the ENS-normalized form of a name, so two spellings can
// point at the same record. Check both spellings so normalization cannot bypass
// a blacklist entry. Invalid ENS names are checked as they arrived; the
// resolver will reject them later.
const namesToCheck = (domain: string): string[] => {
  if (ALREADY_NORMALIZED.test(domain)) {
    return [domain];
  }
  try {
    const normalized = ensNormalize(domain);
    return normalized === domain ? [domain] : [domain, normalized];
  } catch {
    return [domain];
  }
};

//passthrough because we want to preserve the full query response
const DomainQueryValueCodec = z
  .object({
    blacklisted: z.boolean().optional(),
    domain: z.string(),
    canonical_name: z.string().optional(),
  })
  .passthrough();

const createDefaultDomainQueryValue = (domain: string): DomainQueryValue => ({
  domain,
  blacklisted: false,
  canonical_name: undefined,
});

export type DomainQueryValue = z.infer<typeof DomainQueryValueCodec>;

// Thrown from inside the cached lookup when the domains api gave no usable
// answer. The api only ever answers 200 (an entry) or 404 (no entry), so
// anything else counts: another status, a 200 body we can't parse, a timeout
// or a network error. domainQuery serves `fallback` (not listed) for that
// request, so a malfunctioning domains api doesn't block resolution for
// everyone (fail open). Because the lookup threw, memoize doesn't store the
// fallback: otherwise a blacklisted domain would be served for a whole cache
// ttl after a single failed request.
// ponytail: every request asks the api again while it is failing, and a
// hanging api costs each request one timeout per label checked. A circuit
// breaker would fix both, see notes/operator-manual-domains-api.md.
export class DomainsApiUnavailableError extends Error {
  readonly domain: string;
  readonly fallback: DomainQueryValue;

  constructor(domain: string, reason: string) {
    super(`domains api gave no usable answer for ${domain}: ${reason}`);
    this.name = "DomainsApiUnavailableError";
    this.domain = domain;
    this.fallback = createDefaultDomainQueryValue(domain);
  }
}

export interface IDomainQueryService {
  domainQuery: (
    request: IRequestContext,
    domain: string,
  ) => Promise<DomainQueryValue | null>;
  checkBlacklist: (
    request: IRequestContext,
    domain: string,
  ) => Promise<boolean>;
  checkLinkedDomains: (
    request: IRequestContext,
    domain: string,
  ) => Promise<string | null>;
}

//shallow mock for testing
export interface IDomainQuerySuperagentService {
  query: (domain: string) => Promise<Response | null>;
}

export class DomainQuerySuperagentService implements IDomainQuerySuperagentService {
  _configurationService: IDomainQueryConfig;
  constructor(configurationService: IDomainQueryConfig) {
    this._configurationService = configurationService;
  }

  public async query(domain: string) {
    const configuration = this._configurationService.getDomainQueryConfig();
    if (!configuration) {
      return null;
    }
    return await superagent
      .get(`${configuration.getDomainsApiEndpoint()}/query`)
      .query({ domain })
      .timeout(configuration.getTimeoutMs?.() ?? 5000)
      // the api answers 200 or 404, a redirect is not an answer
      .redirects(0)
      // every status is returned, domainQueryInternal decides what it means;
      // only timeouts and network errors reject
      .ok(() => true);
  }
}

export class DomainQueryService implements IDomainQueryService {
  _logger: ILoggerService;
  _superAgentSvc: IDomainQuerySuperagentService;
  _cacheService: ICacheService;
  _configurationService: IDomainQueryConfig | null;
  constructor(
    logger: ILoggerService,
    superAgentSvc: IDomainQuerySuperagentService,
    cacheService: ICacheService,
    configurationService: IDomainQueryConfig | null,
  ) {
    this._logger = logger;
    this._superAgentSvc = superAgentSvc;
    this._cacheService = cacheService;
    this._configurationService = configurationService;
  }
  domainQuery = async (
    request: IRequestContext,
    domain: string,
  ): Promise<DomainQueryValue> => {
    try {
      return await this._cacheService.memoize(
        request,
        () => this.domainQueryInternal(request, domain),
        DomainQueryValueCodec,
        "domainQuery",
        domain,
      );
    } catch (e) {
      if (e instanceof DomainsApiUnavailableError) {
        return e.fallback;
      }
      throw e;
    }
  };
  domainQueryInternal = async (
    request: IRequestContext,
    domain: string,
  ): Promise<DomainQueryValue> => {
    const configuration = this._configurationService?.getDomainQueryConfig();
    if (!configuration) {
      this._logger.error(
        "domainQuery: configuration.domainsapi.endpoint is not set, short circuiting checks",
        {
          ...request,
          origin: "DomainQueryService",
          context: {
            domain,
          },
        },
      );
      return createDefaultDomainQueryValue(domain);
    }
    if (!domain) {
      this._logger.error("received empty string domain", {
        ...request,
        origin: "DomainQueryService",
      });
      return createDefaultDomainQueryValue(domain);
    }

    const endpoint = configuration.getDomainsApiEndpoint();
    let ret: Response | null;
    try {
      ret = await this._superAgentSvc.query(domain);
    } catch (e) {
      const { errorMessage } = describeError(e);
      this._logger.error("domains api request failed", {
        ...request,
        origin: "DomainQueryService",
        context: { domain, endpoint, errorMessage },
      });
      throw new DomainsApiUnavailableError(domain, errorMessage);
    }
    if (!ret) {
      this._logger.debug("query returned null", {
        ...request,
        origin: "DomainQueryService",
        context: {
          domain,
          endpoint,
        },
      });
      return createDefaultDomainQueryValue(domain);
    }
    if (ret.status === 404) {
      this._logger.debug("serving default value", {
        ...request,
        origin: "DomainQueryService",
        context: {
          domain,
        },
      });
      return createDefaultDomainQueryValue(domain);
    } else if (ret.status !== 200) {
      this._logger.error("endpoint returned error", {
        ...request,
        origin: "DomainQueryService",
        context: {
          domain,
          status: ret.status,
          endpoint: endpoint,
        },
      });
      throw new DomainsApiUnavailableError(domain, `status ${ret.status}`);
    } else {
      try {
        const json = JSON.parse(ret.text);
        const payload = DomainQueryValueCodec.parse(json);
        return payload;
      } catch (e: unknown) {
        this._logger.error("failed to deserialize response", {
          ...request,
          origin: "DomainQueryService",
          context: {
            domain,
            text: ret.text,
            error: e,
          },
        });
        throw new DomainsApiUnavailableError(domain, "unreadable response");
      }
    }
  };

  checkBlacklist = async (request: IRequestContext, domain: string) => {
    if (!domain) {
      return false;
    }

    const configuration = this._configurationService?.getDomainQueryConfig();
    // Recursion walks up the domain hierarchy (a.b.eth -> b.eth -> eth) so that a
    // blacklist entry on a parent domain also blacklists its subdomains. It is
    // enabled by default and can be turned off via DOMAINSAPI_BLACKLIST_RECURSION,
    // in which case only the exact requested and normalized names are checked.
    const recurse = configuration
      ? configuration.getBlacklistRecursion()
      : true;

    // DoH TXT queries ask for `_dnslink.<name>`; the blacklist is about
    // <name>. Strip the prefix before normalization and checking.
    const all = domain.split(".");
    const requestedLabels = all[0] === "_dnslink" ? all.slice(1) : all;
    const requestedName = requestedLabels.join(".");
    if (!requestedName) {
      return false;
    }

    // Refuse the raw input before normalization, then apply the same bounds to
    // the ENS-normalized spelling. ENSIP-15 can expand compatibility
    // characters, so a normalized name can exceed the raw name's length.
    const maxLabels =
      this._configurationService?.getBlacklistMaxLabels() ??
      DEFAULT_BLACKLIST_MAX_LABELS;
    if (
      domain.length > MAX_DOMAIN_NAME_LENGTH ||
      requestedLabels.length > maxLabels
    ) {
      this._logger.info("name too long for blacklist check, refusing it", {
        ...request,
        origin: "checkBlacklist",
        context: {
          domain: domain.slice(0, 64),
          checkedName: requestedName.slice(0, 64),
          length: domain.length,
          labels: requestedLabels.length,
          maxLabels,
        },
      });
      return true;
    }

    const candidates = namesToCheck(requestedName);
    const refused = candidates.find(
      (name) =>
        name.length > MAX_DOMAIN_NAME_LENGTH ||
        name.split(".").length > maxLabels,
    );
    if (refused) {
      this._logger.info(
        "normalized name too long for blacklist check, refusing it",
        {
          ...request,
          origin: "checkBlacklist",
          context: {
            domain: domain.slice(0, 64),
            checkedName: refused.slice(0, 64),
            length: refused.length,
            labels: refused.split(".").length,
            maxLabels,
          },
        },
      );
      return true;
    }

    for (const name of candidates) {
      const labels = name.split(".");
      for (let i = 0; i < labels.length; i++) {
        const subdomain = labels.slice(i).join(".");
        const query = await this.domainQuery(request, subdomain);
        if (query?.blacklisted) {
          return true;
        }
        if (!recurse) {
          break;
        }
      }
    }

    return false;
  };
  /**
   * precondition: domain must eventually terminate with a canonical_name entry ending in .eth
   */
  checkLinkedDomains = async (
    request: IRequestContext,
    domain: string,
  ): Promise<string | null> => {
    const configuration = this._configurationService?.getDomainQueryConfig();
    //cycle detection is inbuilt via max_hops, if max_hops is expected to be large then needs hashmap of visited domains
    //if configuration is null, max hops doesn't matter
    let tries = configuration?.getMaxHops() || 15;
    let found = false;
    if (!domain) {
      return null;
    }
    let search: string | null = domain;
    do {
      if (!search) {
        break;
      } else if (hostnameIsENSTLD(search)) {
        found = true;
        break;
      } else {
        const tmp = await this.domainQuery(request, search);
        search = tmp?.canonical_name ?? null;
      }
      tries = tries - 1;
    } while (tries > 0 && !found);
    if (!found) {
      this._logger.error("domain queried but no canonical_name link exists", {
        ...request,
        origin: "DomainQueryService",
        context: {
          domain,
          search,
        },
      });
    }
    return search;
  };
}

export class TestDomainQuerySuperagentService implements IDomainQuerySuperagentService {
  blacklistMap: Map<string, boolean>;
  canonicalNameMap: Map<string, string>;
  public error = false;
  setBlacklist = (domain: string, blacklisted: boolean) => {
    this.blacklistMap.set(domain, blacklisted);
  };
  setCanonicalName = (domain: string, canonicalName: string) => {
    this.canonicalNameMap.set(domain, canonicalName);
  };
  constructor() {
    this.blacklistMap = new Map();
    this.canonicalNameMap = new Map();
  }

  query = async (domain: string) => {
    if (this.error) {
      return {
        status: 500,
        error: {
          status: 500,
          message: "test error",
          path: "/query",
        },
        text: "",
      } as unknown as Response;
    }
    return {
      status: 200,
      error: null,
      text: JSON.stringify({
        blacklisted: this.blacklistMap.get(domain) ?? undefined,
        domain,
        canonical_name: this.canonicalNameMap.get(domain) ?? domain,
      }),
    } as unknown as Response;
  };
}
