import type {
  IAskEndpointConfig,
  IConfigHostnameSubstitution,
  IConfigurationArweave,
  IConfigurationEnsSocials,
  IConfigurationEnsWebsiteRedirect,
  IConfigurationEthereum,
  IConfigurationEthereumFailover,
  IConfigurationGnosis,
  IConfigurationBase,
  ICacheConfig,
  IConfigurationIpfs,
  IConfigurationServerAsk,
  IConfigurationServerDnsquery,
  IConfigurationServerRouter,
  IDomainQueryConfig,
  IConfigurationCcipRead,
  IRedisConfig,
  IConfigurationSwarm,
  IConfigurationTon,
  IConfigurationLogger,
  IConfigurationKubo,
  ICondfigurationDataUrlEndpoint,
  IConfigurationDataUrlServer,
  IClusterConfig,
  IClientRateLimitConfig,
  ICertificateStoreConfig,
  CertificateStoreBackend,
  OidcTokenSource,
} from "dweb-api-types/config";
import { parseRawConfig } from "dweb-api-resolver/HostnameSubstitutionService/parseRawConfig";
import { punycodeDomainPartsToUnicode } from "dweb-api-resolver/punycodeConverter";
export const VALID_ENS_TLDS = ["eth", "gno", "art"];

// The blacklist check does one domains api lookup per label. /ask allows
// ASK_MAX_LABEL_LIMIT (10) labels before hostname substitution, i.e. 9 for a
// *.eth.limo name once "eth.limo" becomes "eth", so no servable name is
// deeper than this.
export const DEFAULT_BLACKLIST_MAX_LABELS = 9;
// Cloud Run cuts every request at 5s (gcp_cloudrun.tf timeout = "5s"), so
// CCIP-read gets 1500ms per gateway request and 2 x that per contract call,
// leaving room for the RPC and domains API calls. Gateway rounds measured on
// mainnet took 92-348ms.
export const DEFAULT_CCIP_READ_TIMEOUT_MS = 1500;

/**
 * Parses a string as a positive integer. Returns `fallback` when the value is
 * absent, non-numeric, NaN, or less than 1, preventing cluster workers from
 * being forked with an unusable count.
 */
export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
): number {
  const n = parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/** Parses a complete positive integer string without accepting a prefix. */
export function parsePositiveInteger(
  raw: string | undefined,
  fallback: number,
): number {
  const text = raw?.trim();
  if (!text || !/^[1-9]\d*$/.test(text)) {
    return fallback;
  }
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : fallback;
}

/** Parses an optional security limit; invalid non-empty values stop startup. */
export function parseNonNegativeInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  const text = raw?.trim();
  if (!text) {
    return fallback;
  }
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

/** Parses an optional TCP port, returning fallback outside the 1-65535 range. */
export function parseTcpPort(
  raw: string | undefined,
  fallback: number,
): number {
  const port = parsePositiveInteger(raw, fallback);
  return port <= 65_535 ? port : fallback;
}

// Issuer keys as certmagic derives them: an ACME issuer is <dir host>-<dir path>
// (Let's Encrypt below), Caddy's `issuer zerossl` (ZeroSSL API) is "zerossl",
// and an ACME issuer pointed at ZeroSSL (Caddy's default) is the last one.
const DEFAULT_ISSUER_KEYS =
  "acme-v02.api.letsencrypt.org-directory,zerossl,acme.zerossl.com-v2-dv90";

// GCP metadata server endpoint that mints Google ID tokens (gcp-metadata OIDC).
const DEFAULT_GCP_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

/**
 * Parses a JSON-valued env var given as plain JSON or as base64-encoded JSON
 * (Terraform: base64encode(jsonencode(...))), like LIMO_HOSTNAME_SUBSTITUTION_CONFIG,
 * for schedulers that mangle raw JSON (e.g. comma-splitting env lists). A
 * value starting with { or [ is JSON; neither character exists in base64.
 */
function parseJsonEnv(name: string, raw: string): unknown {
  const trimmed = raw.trim();
  const text = /^[{[]/.test(trimmed)
    ? trimmed
    : Buffer.from(trimmed, "base64").toString("utf8");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(
      `${name} is not valid JSON or base64-encoded JSON: ${(e as Error).message}`,
    );
  }
}

/**
 * A JSON-object env var (plain or base64), validated and normalised entry by
 * entry. `value` returns the normalised value or undefined when invalid.
 */
function parseJsonMapEnv<V>(
  name: string,
  raw: string | undefined,
  shape: string,
  rule: string,
  value: (v: unknown) => V | undefined,
  key: (k: string) => string,
): Record<string, V> {
  if (raw === undefined || raw.trim() === "") return {};
  const parsed = parseJsonEnv(name, raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object of ${shape}`);
  }
  const out: Record<string, V> = {};
  for (const [k, v] of Object.entries(parsed)) {
    const normalised = value(v);
    if (normalised === undefined) {
      throw new Error(`${name}["${k}"] must be ${rule}`);
    }
    out[key(k)] = normalised;
  }
  return out;
}

export const parseParentRateOverrides = (raw: string | undefined) =>
  parseJsonMapEnv<number>(
    "ASK_PARENT_RATE_OVERRIDES",
    raw,
    '{"name": limit}',
    "a non-negative integer",
    (v) =>
      Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined,
    // match the parent the ask handler derives: lower-case, Unicode labels
    (k) => punycodeDomainPartsToUnicode(k.trim().toLowerCase()),
  );

/**
 * ASK_CERT_STORE_DYNAMODB_TABLES: {"<gateway suffix>": "<table>"}. One ask
 * service can serve several gateways whose Caddy deployments each write their
 * own certificate table.
 */
export const parseDynamoDbTables = (raw: string | undefined) =>
  parseJsonMapEnv<string>(
    "ASK_CERT_STORE_DYNAMODB_TABLES",
    raw,
    '{"gateway suffix": "table"}',
    "a non-empty table name",
    (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined),
    // match against the lower-cased requested name, label by label
    (k) => k.trim().toLowerCase().replace(/^\.+/, ""),
  );

// Empty strings (common from templated manifests) count as unset.
export function parentRateFromEnv(env: NodeJS.ProcessEnv) {
  return {
    limit: Number(env.ASK_PARENT_RATE_LIMIT || 0),
    //input in minutes, actual value in seconds
    period: Number(env.ASK_PARENT_RATE_PERIOD || 1440) * 60,
    // parsed by prepareAskConfiguration so a bad value is a clean startup error
    overrides_raw: env.ASK_PARENT_RATE_OVERRIDES,
    overrides: {} as Record<string, number>,
  };
}

export function certStoreFromEnv(env: NodeJS.ProcessEnv) {
  return {
    backend: env.ASK_CERT_STORE || "none",
    dynamodb_table: env.ASK_CERT_STORE_DYNAMODB_TABLE || undefined,
    // parsed by prepareAskConfiguration so a bad value is a clean startup error
    dynamodb_tables_raw: env.ASK_CERT_STORE_DYNAMODB_TABLES || undefined,
    dynamodb_tables: {} as Record<string, string>,
    issuer_keys: (env.ASK_CERT_STORE_ISSUER_KEYS || DEFAULT_ISSUER_KEYS)
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    aws_role_arn: env.ASK_CERT_STORE_AWS_ROLE_ARN || undefined,
    oidc_token_source: env.ASK_CERT_STORE_OIDC_TOKEN_SOURCE || undefined,
    oidc_audience: env.ASK_CERT_STORE_OIDC_AUDIENCE || undefined,
    gcp_identity_url:
      env.ASK_CERT_STORE_GCP_IDENTITY_URL || DEFAULT_GCP_IDENTITY_URL,
  };
}

const configuration = {
  // Ethereum JSON RPC endpoint
  ethereum: {
    rpc: process.env.ETH_RPC_ENDPOINT || "http://192.168.1.7:8845",
    chainId: parseInt(process.env.ETH_CHAIN_ID || "1"), //we need a chainId for the fallback provider to not fail
    failover_primary: process.env.ETH_RPC_ENDPOINT_FAILOVER_PRIMARY || null,
    failover_secondary: process.env.ETH_RPC_ENDPOINT_FAILOVER_SECONDARY || null,
    provider_stall_timeout_ms: parseInt(
      process.env.ETH_PROVIDER_STALL_TIMEOUT_MS || "200",
    ), //see fallbackProviderConfig.stallTimeout
    provider_timeout_ms: parseInt(
      process.env.ETH_PROVIDER_TIMEOUT_MS || "7000",
    ), //see provider._getConnection().timeout
    quorum: parseInt(process.env.ETH_PROVIDER_QUORUM || "1"),
  },
  gnosis: {
    rpc: process.env.GNO_RPC_ENDPOINT || "https://rpc.gnosischain.com",
  },
  base: {
    rpc: process.env.BASE_RPC_ENDPOINT || "https://mainnet.base.org",
    //queries the Basenames registry on Base directly instead of L1 CCIP-read,
    //working around the Coinbase gateway not serving contenthash records
    l2BypassEnabled:
      process.env.BASE_L2_BYPASS_ENABLED === "false" ? false : true,
  },
  // Storage backends
  ipfs: {
    backend: process.env.IPFS_TARGET || "http://localhost:8080",
    auth: process.env.IPFS_AUTH_KEY || null,
    //if true, proxies {cid}.{ipfs/ipns}.IPFS_TARGET
    subdomainSupport:
      process.env.IPFS_SUBDOMAIN_SUPPORT === "true" ? true : false,
    //ms before we give up and just return an ipns record
    kubo_timeout_ms: parseInt(process.env.IPFS_KUBO_TIMEOUT_MS || "2500"),
    //this has no default because we assume this isn't available
    kubo_api_url:
      (process.env.IPFS_KUBO_API_URL &&
        new URL(process.env.IPFS_KUBO_API_URL)) ||
      undefined,
  },
  arweave: {
    backend: process.env.ARWEAVE_TARGET || "https://arweave.net",
  },
  swarm: {
    backend: process.env.SWARM_TARGET || "https://api.gateway.ethswarm.org",
  },
  ton: {
    backend: process.env.TON_TARGET || "https://resistance.dog",
    enabled: process.env.TON_ENABLED === "true" ? true : false,
  },
  tonStorage: {
    backend: process.env.TON_STORAGE_TARGET || "https://bag.resistance.dog",
  },
  redis: {
    url: process.env.REDIS_URL || "redis://127.0.0.1:6379",
  },
  cache: {
    ttl: parseInt(process.env.CACHE_TTL || "300"),
    // Concurrent requests for the same key join a lookup that is already
    // running for at most this long. A normal lookup finishes well within
    // it. A slower one (an rpc timeout is ETH_PROVIDER_TIMEOUT_MS, 7000 by
    // default) gets a second lookup that later requests join instead, so
    // the cost is about one extra backend call per key per window.
    sharedLookupMaxJoinMs: 5000,
  },
  // Proxy
  router: {
    listen: process.env.LISTEN_PORT || 8888,
    enabled: process.env.ROUTER_ENABLED || "true",
    origin: "LIMO Proxy",
    hostnameSubstitutionConfig:
      process.env.LIMO_HOSTNAME_SUBSTITUTION_CONFIG ||
      JSON.stringify({
        "eth.limo": "eth",
        "eth.local": "eth",
        "gno.limo": "gno",
        "gno.local": "gno",
      }),
  },
  // Server ask endpoint
  ask: {
    listen: process.env.ASK_LISTEN_PORT || 9090,
    enabled: process.env.ASK_ENABLED || "false",
    rate: {
      limit: Number(process.env.ASK_RATE_LIMIT ?? 10),
      //configuration.ask.rate.period: input in minutes, actual value in seconds
      period: Number(process.env.ASK_RATE_PERIOD ?? 15) * 60,
      enabled: false, //set via limit = 0
    },
    //this is applied before the suffix transformation
    max_label_limit: Number(process.env.ASK_MAX_LABEL_LIMIT ?? 10),
    parent_rate: parentRateFromEnv(process.env),
    cert_store: certStoreFromEnv(process.env),
  },
  // Per client ip limit for the proxy and dns-query endpoints.
  // NOTE: this is specifically for dweb-proxy-api (the self-hosted
  // distribution of the gateway). The eth.limo production instance does not
  // use it and leaves CLIENT_RATE_LIMIT at 0 (disabled), because client rate
  // limiting is handled in front of dweb-api. Backported from
  // ethlimo/dweb-proxy-api#99.
  client_rate_limit: {
    limit: parseNonNegativeInteger(
      "CLIENT_RATE_LIMIT",
      process.env.CLIENT_RATE_LIMIT,
      0,
    ),
    period: parsePositiveInteger(process.env.CLIENT_RATE_PERIOD, 60), // seconds
    trust_proxy: process.env.TRUST_PROXY ?? "",
    secret: process.env.CLIENT_RATE_LIMIT_SECRET ?? "",
  },
  //dns-query isolated endpoint (DOH)
  dnsquery: {
    listen: process.env.DNSQUERY_LISTEN_PORT || 11000,
    enabled: process.env.DNSQUERY_ENABLED === "false" ? false : true,
  },
  tests: {
    hostname: "vitalik.eth",
  },
  ens: {
    socialsEndpoint: (ens: string) => {
      return `https://landing.nimi.page${ens ? "/?ens=" + encodeURI(ens) : ""}`;
    },
    socialsEndpointEnabled:
      process.env.ENS_SOCIALS_ENDPOINT_ENABLED === "true" ? true : false,
    websiteRedirectEnabled:
      process.env.ENS_WEBSITE_REDIRECT_ENABLED === "true" ? true : false,
  },
  domainsapi: {
    ttl: 60,
    endpoint: process.env.DOMAINSAPI_ENDPOINT,
    max_hops: 5, //e.g. asdf.limo -> whatever -> whatever.eth
    // superagent treats 0 or NaN as "no timeout", so fall back to the default
    timeout_ms: parsePositiveInteger(process.env.DOMAINSAPI_TIMEOUT_MS, 5000),
    blacklist_max_labels: parsePositiveInt(
      process.env.DOMAINSAPI_BLACKLIST_MAX_LABELS,
      DEFAULT_BLACKLIST_MAX_LABELS,
    ),
    //when true (default), checkBlacklist walks up the domain hierarchy so a blacklist
    //entry on a parent domain also blacklists all of its subdomains. Set the env var to
    //"false" to only check the exact domain that was requested.
    blacklist_recursion:
      process.env.DOMAINSAPI_BLACKLIST_RECURSION === "false" ? false : true,
  },
  ccip: {
    read_timeout_ms: parsePositiveInt(
      process.env.CCIP_READ_TIMEOUT_MS,
      DEFAULT_CCIP_READ_TIMEOUT_MS,
    ),
    // unset or invalid: restrictCcipRead uses 2 x read_timeout_ms
    call_timeout_ms:
      parsePositiveInt(process.env.CCIP_READ_CALL_TIMEOUT_MS, 0) || undefined,
  },
  logging: {
    level: process.env.LOG_LEVEL || "info",
  },
  dataurl: {
    endpoint:
      (process.env.DATAURL_ENDPOINT && new URL(process.env.DATAURL_ENDPOINT)) ||
      undefined,
    server: {
      port:
        (process.env.DATAURL_PORT && Number(process.env.DATAURL_PORT)) || 12500,
      enabled: process.env.DATAURL_ENABLED || "false",
    },
    maxLengthOfDataUrlInBytes: 1000000,
  },
  cluster: {
    workers: parsePositiveInt(process.env.CLUSTER_WORKERS, 1),
    maxInflight: parsePositiveInt(process.env.CLUSTER_MAX_INFLIGHT, 300),
    maxLagMs: parsePositiveInt(process.env.CLUSTER_MAX_LAG_MS, 750),
    overloadGraceMs: parsePositiveInt(
      process.env.CLUSTER_OVERLOAD_GRACE_MS,
      8000,
    ),
    noHeartbeatMs: parsePositiveInt(process.env.CLUSTER_NO_HEARTBEAT_MS, 5000),
    catastrophicRestarts: parsePositiveInt(
      process.env.CLUSTER_CATASTROPHIC_RESTARTS,
      10,
    ),
    catastrophicWindowMs: parsePositiveInt(
      process.env.CLUSTER_CATASTROPHIC_WINDOW_MS,
      30000,
    ),
    metricsPort: parseTcpPort(process.env.METRICS_LISTEN_PORT, 0),
  },
};
configuration.ask.rate.enabled = configuration.ask.rate.limit > 0;

//throw early if the hostname substitution configuration is invalid
{
  parseRawConfig(configuration.router.hostnameSubstitutionConfig);
}

export class TestConfigurationService implements ServerConfiguration {
  private configuration: typeof configuration;

  constructor() {
    this.configuration = JSON.parse(JSON.stringify(configuration));
    this.configuration.ethereum.rpc = "http://localhost:69420"; //ethers is shimmed
    this.configuration.ethereum.failover_primary = null;
    this.configuration.ethereum.failover_secondary = null;
    this.configuration.ethereum.quorum = 1;
    this.configuration.ethereum.provider_stall_timeout_ms = 200;
    this.configuration.ipfs.backend = "https://ipfs"; //ipfs is never actually queried
    this.configuration.ipfs.auth = null;
    this.configuration.ipfs.subdomainSupport = true;
    this.configuration.redis.url = "redis://redis"; //redis is shimmed
    this.configuration.ask.enabled = "false";
    this.configuration.dnsquery.enabled = false;
    this.configuration.cache.ttl = 69;
    this.configuration.logging.level = "debug";
    this.configuration.swarm.backend = "https://swarm"; //swarm is never actually queried
    this.configuration.arweave.backend = "https://arweave"; //arweave is never actually queried
    this.configuration.ton.backend = "http://adnl:8080"; //ton is never actually queried
    this.configuration.ton.enabled = true;
    this.configuration.tonStorage.backend = "https://bag"; //bag gateway is never actually queried
    this.configuration.base.rpc = "http://base:69420"; //base is shimmed via TestResolverService
    this.configuration.base.l2BypassEnabled = true;
    this.configuration.ens.socialsEndpoint = (ens: string) => {
      return `https://socials.com?name=${ens}`;
    };
    this.configuration.domainsapi.endpoint = "https://domainsapi"; //this needs to be set otherwise it will short circuit to not blacklisted
    this.configuration.ask.rate.enabled = false;
    //the rate limiter being set to 2 ensures that any shared state between test cases causes a test failure explosion
    //this is a good thing, as it means that debugging a bug in the test harness is easier
    //the rate limiter is a good smell test for accidental shared state in the test harness because it's a state machine and there are definitely at least 2 cases that can hit it
    //a bug in the test harness was discovered because there were tests that were erroring out due to rate limiting being triggered erroneously
    //the problem was that beforeEach and afterEach weren't being called because mocha's 'it' wasn't getting a correct binding to the Mocha.Suite
    //mocha relies on stateful access of Mocha.Suite (the thisvar in a 'describe' function) to do something similar to what our test harness does on top of Mocha
    //for more information, look up why mocha doesn't support arrow functions and requires using regular `function (params) {}` blocks
    this.configuration.ask.rate.limit = 2;
    this.configuration.ask.rate.period = 30;
    this.configuration.ask.parent_rate.limit = 0;
    this.configuration.ask.cert_store.backend = "none";
    //we choose not to test with this because the default behavior for the kubo service is to die quickly and revert to the regular behavior where kubo is absent
    this.configuration.ipfs.kubo_api_url = undefined;
    this.configuration.dataurl.endpoint = new URL("https://google.com");
  }

  set(callback: (configuration: typeof this.configuration) => void) {
    callback(this.configuration);
  }

  getServerConfiguration() {
    return configurationToServerConfiguration(this.configuration);
  }

  getConfigAskEndpoint = () => {
    return this.getServerConfiguration().getConfigAskEndpoint();
  };

  getClientRateLimitConfig = () => {
    return this.getServerConfiguration().getClientRateLimitConfig();
  };

  getHostnameSubstitutionConfig = () => {
    return this.getServerConfiguration().getHostnameSubstitutionConfig();
  };

  getConfigArweaveBackend = () => {
    return this.getServerConfiguration().getConfigArweaveBackend();
  };

  getConfigEnsSocialsEndpoint = () => {
    return this.getServerConfiguration().getConfigEnsSocialsEndpoint();
  };

  getConfigEnsWebsiteRedirect = () => {
    return this.getServerConfiguration().getConfigEnsWebsiteRedirect();
  };

  getConfigEthereumBackend = () => {
    return this.getServerConfiguration().getConfigEthereumBackend();
  };

  getConfigEthereumFailover = () => {
    return this.getServerConfiguration().getConfigEthereumFailover();
  };

  getConfigCcipRead = () => {
    return this.getServerConfiguration().getConfigCcipRead();
  };

  getBlacklistMaxLabels = () => {
    return this.getServerConfiguration().getBlacklistMaxLabels();
  };

  getConfigGnosisBackend = () => {
    return this.getServerConfiguration().getConfigGnosisBackend();
  };

  getConfigBaseBackend = () => {
    return this.getServerConfiguration().getConfigBaseBackend();
  };

  getCacheConfig = () => {
    return this.getServerConfiguration().getCacheConfig();
  };

  getDomainQueryConfig = () => {
    return this.getServerConfiguration().getDomainQueryConfig();
  };

  getRedisConfig = () => {
    return this.getServerConfiguration().getRedisConfig();
  };

  getRouterConfig = () => {
    return this.getServerConfiguration().getRouterConfig();
  };

  getConfigSwarmBackend = () => {
    return this.getServerConfiguration().getConfigSwarmBackend();
  };

  getConfigTonBackend = () => {
    return this.getServerConfiguration().getConfigTonBackend();
  };

  getConfigTonStorageBackend = () => {
    return this.getServerConfiguration().getConfigTonStorageBackend();
  };

  getLoggerConfig = () => {
    return this.getServerConfiguration().getLoggerConfig();
  };

  getConfigIpfsBackend = () => {
    return this.getServerConfiguration().getConfigIpfsBackend();
  };

  getAskRouterConfig = () => {
    return this.getServerConfiguration().getAskRouterConfig();
  };

  getDnsqueryRouterConfig = () => {
    return this.getServerConfiguration().getDnsqueryRouterConfig();
  };

  getKuboConfiguration = () => {
    return this.getServerConfiguration().getKuboConfiguration();
  };

  getDataUrlConfig = () => {
    return this.getServerConfiguration().getDataUrlConfig();
  };

  getDataUrlServerConfig = () => {
    return this.getServerConfiguration().getDataUrlServerConfig();
  };

  getClusterConfig = () => {
    return this.getServerConfiguration().getClusterConfig();
  };

  getCertificateStoreConfig = () => {
    return this.getServerConfiguration().getCertificateStoreConfig();
  };
}

/**
 *
 * NOTE: The following functions are used to convert the configuration object to the respective configuration interfaces
 * the parameter config is explicitly destructured to ensure that refactoring at either end of the configuration pipeline will cause specific errors
 * changes made to these interfaces must be purposeful
 *
 * the configuration object is destructured into getters for the respective domain and then recombined
 * config -> IXconfig & IYconfig & IZConfig -> ServerConfig
 *
 */

export const configurationToIClientRateLimitConfig = (config: {
  client_rate_limit: {
    limit: number;
    period: number;
    trust_proxy: string;
    secret: string;
  };
}): IClientRateLimitConfig => {
  return {
    getClientRateLimitConfig: () => ({
      getLimit: () => config.client_rate_limit.limit,
      getPeriod: () => config.client_rate_limit.period,
      getTrustProxy: () => config.client_rate_limit.trust_proxy,
      getSecret: () => config.client_rate_limit.secret,
    }),
  };
};

export const configurationToIAskEndpointConfig = (config: {
  ask: {
    rate: {
      limit: number;
      period: number;
      enabled: boolean;
    };
    max_label_limit: number;
    parent_rate: {
      limit: number;
      period: number;
      overrides: Record<string, number>;
    };
  };
}): IAskEndpointConfig => {
  return {
    getConfigAskEndpoint: () => {
      return {
        getRateLimit: () => config.ask.rate.limit,
        getRatePeriod: () => config.ask.rate.period,
        getRateEnabled: () => config.ask.rate.enabled,
        getMaxLabelLimit: () => config.ask.max_label_limit,
        getParentRateLimit: () => config.ask.parent_rate.limit,
        getParentRatePeriod: () => config.ask.parent_rate.period,
        getParentRateOverride: (parent: string) =>
          Object.prototype.hasOwnProperty.call(
            config.ask.parent_rate.overrides,
            parent,
          )
            ? config.ask.parent_rate.overrides[parent]
            : undefined,
      };
    },
  };
};

export const configurationToIConfigHostnameSubstitution = (config: {
  router: {
    hostnameSubstitutionConfig: string;
  };
}): IConfigHostnameSubstitution => {
  return {
    getHostnameSubstitutionConfig: () => {
      return parseRawConfig(config.router.hostnameSubstitutionConfig);
    },
  };
};

export const configurationToIConfigurationArweave = (config: {
  arweave: {
    backend: string;
  };
}): IConfigurationArweave => {
  return {
    getConfigArweaveBackend: () => {
      return {
        getBackend: () => config.arweave.backend,
      };
    },
  };
};

export const configurationToIConfigurationEnsSocials = (config: {
  ens: {
    socialsEndpoint: (ens: string) => string;
    socialsEndpointEnabled: boolean;
  };
}): IConfigurationEnsSocials => {
  return {
    getConfigEnsSocialsEndpoint: () => {
      return {
        getEnsSocialsEndpoint:
          (config.ens.socialsEndpointEnabled && config.ens.socialsEndpoint) ||
          null,
      };
    },
  };
};

export const configurationToIConfigurationEnsWebsiteRedirect = (config: {
  ens: {
    websiteRedirectEnabled: boolean;
  };
}): IConfigurationEnsWebsiteRedirect => {
  return {
    getConfigEnsWebsiteRedirect: () => {
      return {
        getEnabled: () => config.ens.websiteRedirectEnabled,
      };
    },
  };
};

export const configurationToIConfigurationEthereum = (config: {
  ethereum: {
    rpc: string;
    chainId: number;
  };
}): IConfigurationEthereum => {
  return {
    getConfigEthereumBackend: () => {
      return {
        getBackend: () => config.ethereum.rpc,
        getChainId: () => config.ethereum.chainId,
      };
    },
  };
};

export const configurationToIConfigurationEthereumFailover = (config: {
  ethereum: {
    provider_stall_timeout_ms: number;
    provider_timeout_ms: number;
    quorum: number;
    failover_primary: string | null;
    failover_secondary: string | null;
  };
}): IConfigurationEthereumFailover => {
  return {
    getConfigEthereumFailover: () => {
      return {
        getStallTimeout: () => config.ethereum.provider_stall_timeout_ms,
        getProviderStallTimeout: () => config.ethereum.provider_timeout_ms,
        getQuorum: () => config.ethereum.quorum,
        getPrimaryFailoverBackend: () => config.ethereum.failover_primary,
        getSecondaryFailoverBackend: () => config.ethereum.failover_secondary,
      };
    },
  };
};

export const configurationToIConfigurationGnosis = (config: {
  gnosis: {
    rpc: string;
  };
}): IConfigurationGnosis => {
  return {
    getConfigGnosisBackend: () => {
      return {
        getBackend: () => config.gnosis.rpc,
      };
    },
  };
};

export const configurationToIConfigurationBase = (config: {
  base: {
    rpc: string;
    l2BypassEnabled: boolean;
  };
}): IConfigurationBase => {
  return {
    getConfigBaseBackend: () => {
      return {
        getBackend: () => config.base.rpc,
        getEnabled: () => config.base.l2BypassEnabled,
      };
    },
  };
};

export const configurationToICacheConfig = (config: {
  cache: {
    ttl: number;
    sharedLookupMaxJoinMs: number;
  };
}): ICacheConfig => {
  return {
    getCacheConfig: () => {
      return {
        getTtl: () => config.cache.ttl,
        getSharedLookupMaxJoinMs: () => config.cache.sharedLookupMaxJoinMs,
      };
    },
  };
};

export const configurationToIDomainQueryConfig = (config: {
  domainsapi: {
    endpoint: string | undefined;
    max_hops: number;
    timeout_ms: number;
    blacklist_max_labels: number;
    blacklist_recursion: boolean;
  };
}): IDomainQueryConfig => {
  const endpoint = config.domainsapi.endpoint;
  return {
    getDomainQueryConfig: () =>
      (endpoint && {
        getDomainsApiEndpoint: () => endpoint,
        getMaxHops: () => config.domainsapi.max_hops,
        getTimeoutMs: () => config.domainsapi.timeout_ms,
        getBlacklistRecursion: () => config.domainsapi.blacklist_recursion,
      }) ||
      null,
    getBlacklistMaxLabels: () => config.domainsapi.blacklist_max_labels,
  };
};

export const configurationToIConfigurationCcipRead = (config: {
  ccip: {
    read_timeout_ms: number;
    call_timeout_ms?: number;
  };
}): IConfigurationCcipRead => {
  return {
    getConfigCcipRead: () => ({
      getTimeoutMs: () => config.ccip.read_timeout_ms,
      getCallTimeoutMs: () => config.ccip.call_timeout_ms,
    }),
  };
};

export const configurationToICertificateStoreConfig = (config: {
  ask: {
    cert_store: {
      backend: string;
      dynamodb_table: string | undefined;
      dynamodb_tables: Record<string, string>;
      issuer_keys: string[];
      aws_role_arn: string | undefined;
      oidc_token_source: string | undefined;
      oidc_audience: string | undefined;
      gcp_identity_url: string;
    };
  };
}): ICertificateStoreConfig => ({
  getCertificateStoreConfig: () => ({
    getBackend: () => config.ask.cert_store.backend as CertificateStoreBackend,
    getDynamoDbTable: () => config.ask.cert_store.dynamodb_table,
    getDynamoDbTables: () => config.ask.cert_store.dynamodb_tables,
    getIssuerKeys: () => config.ask.cert_store.issuer_keys,
    getAwsRoleArn: () => config.ask.cert_store.aws_role_arn,
    getOidcTokenSource: () =>
      config.ask.cert_store.oidc_token_source as OidcTokenSource | undefined,
    getOidcAudience: () => config.ask.cert_store.oidc_audience,
    getGcpIdentityUrl: () => config.ask.cert_store.gcp_identity_url,
  }),
});

export function validateAskConfiguration(
  config: typeof configuration,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { backend, dynamodb_table, aws_role_arn, oidc_token_source } =
    config.ask.cert_store;
  const { limit, period } = config.ask.parent_rate;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error("ASK_PARENT_RATE_LIMIT must be a non-negative integer");
  }
  // period is stored in seconds; a zero expiry would delete the counter at once
  if (!Number.isInteger(period) || period < 1) {
    throw new Error("ASK_PARENT_RATE_PERIOD must be a positive integer");
  }
  if (backend !== "none" && backend !== "dynamodb") {
    throw new Error(
      `ASK_CERT_STORE must be "none" or "dynamodb", got "${backend}"`,
    );
  }
  if (
    backend === "dynamodb" &&
    !dynamodb_table &&
    Object.keys(config.ask.cert_store.dynamodb_tables).length === 0
  ) {
    throw new Error(
      "ASK_CERT_STORE_DYNAMODB_TABLES (per gateway) or ASK_CERT_STORE_DYNAMODB_TABLE is required when ASK_CERT_STORE=dynamodb",
    );
  }
  // with no issuer keys every lookup reads "no certificate" and existing
  // names would be counted and denied
  if (backend !== "none" && config.ask.cert_store.issuer_keys.length === 0) {
    throw new Error(
      "ASK_CERT_STORE_ISSUER_KEYS must list at least one issuer key",
    );
  }
  // without a region every lookup fails (open) and the budget is inert
  if (backend === "dynamodb" && !env.AWS_REGION) {
    throw new Error("AWS_REGION is required when ASK_CERT_STORE=dynamodb");
  }
  if (aws_role_arn) {
    if (oidc_token_source !== "gcp-metadata" && oidc_token_source !== "file") {
      throw new Error(
        `ASK_CERT_STORE_OIDC_TOKEN_SOURCE must be "gcp-metadata" or "file" when ASK_CERT_STORE_AWS_ROLE_ARN is set, got "${oidc_token_source}"`,
      );
    }
    if (oidc_token_source === "gcp-metadata") {
      const raw = config.ask.cert_store.gcp_identity_url;
      let protocol: string | undefined;
      try {
        protocol = new URL(raw).protocol;
      } catch {
        protocol = undefined;
      }
      if (protocol !== "http:" && protocol !== "https:") {
        throw new Error(
          `ASK_CERT_STORE_GCP_IDENTITY_URL must be an http(s) URL, got "${raw}"`,
        );
      }
    }
    if (oidc_token_source === "file" && !env.AWS_WEB_IDENTITY_TOKEN_FILE) {
      throw new Error(
        "AWS_WEB_IDENTITY_TOKEN_FILE is required when ASK_CERT_STORE_OIDC_TOKEN_SOURCE=file",
      );
    }
  }
  // ASK_PARENT_RATE_LIMIT > 0 with ASK_CERT_STORE=none is deliberately not
  // fatal: refusing to start would take the whole ask endpoint down over a
  // budget setting. The disabled store makes every lookup a store error, so
  // the budget fails open (nothing counted) and logs
  // "certificate store lookup failed" on each new name until a store is set.
}

export const configurationToIRedisConfig = (config: {
  redis: {
    url: string;
  };
}): IRedisConfig => {
  return {
    getRedisConfig: () => {
      return {
        getUrl: () => config.redis.url,
      };
    },
  };
};

export const configurationToIConfigurationServerAsk = (config: {
  ask: {
    listen: string | number;
    enabled: string;
  };
}): IConfigurationServerAsk => {
  return {
    getAskRouterConfig: () => {
      return {
        getAskRouterListenPort: () => config.ask.listen.toString(),
        getAskRouterEnabled: () => config.ask.enabled === "true",
      };
    },
  };
};

export const configurationToIConfigurationServerDnsquery = (config: {
  dnsquery: {
    listen: string | number;
    enabled: boolean;
  };
}): IConfigurationServerDnsquery => {
  return {
    getDnsqueryRouterConfig: () => {
      return {
        getDnsqueryRouterListenPort: () => config.dnsquery.listen.toString(),
        getDnsqueryRouterEnabled: () => config.dnsquery.enabled,
      };
    },
  };
};

export const configurationToIConfigurationServerRouter = (config: {
  router: {
    listen: string | number;
    origin: string;
    enabled: string;
  };
}): IConfigurationServerRouter => {
  return {
    getRouterConfig: () => {
      return {
        getRouterListenPort: () => config.router.listen.toString(),
        getRouterOrigin: () => config.router.origin,
        getRouterEnabled: () => config.router.enabled === "true",
      };
    },
  };
};

export const configurationToIConfigurationSwarm = (config: {
  swarm: {
    backend: string;
  };
}): IConfigurationSwarm => {
  return {
    getConfigSwarmBackend: () => {
      return {
        getBackend: () => config.swarm.backend,
      };
    },
  };
};

export const configurationToIConfigurationTon = (config: {
  ton: {
    backend: string;
    enabled: boolean;
  };
  tonStorage: {
    backend: string;
  };
}): IConfigurationTon => {
  return {
    getConfigTonBackend: () => {
      return {
        getBackend: () => config.ton.backend,
        getEnabled: () => config.ton.enabled,
      };
    },
    getConfigTonStorageBackend: () => {
      return {
        getBackend: () => config.tonStorage.backend,
      };
    },
  };
};

export const configurationToIConfigurationLogger = (config: {
  logging: {
    level: string;
  };
}): IConfigurationLogger => {
  let level = config.logging.level;

  if (
    level != "debug" &&
    level != "info" &&
    level != "warn" &&
    level != "error"
  ) {
    console.warn(
      JSON.stringify({
        message: "Invalid log level, defaulting to info",
        level: level,
      }),
    );
    level = "info";
  }

  return {
    getLoggerConfig: () => {
      return {
        getLevel: () =>
          config.logging.level as "debug" | "info" | "warn" | "error",
      };
    },
  };
};

export const configurationToIConfigurationIpfs = (config: {
  ipfs: {
    backend: string;
    subdomainSupport: boolean;
  };
}): IConfigurationIpfs => {
  return {
    getConfigIpfsBackend: () => {
      return {
        getBackend: () => config.ipfs.backend,
        getSubdomainSupport: () => config.ipfs.subdomainSupport,
      };
    },
  };
};

export const configurationToIConfigurationKubo = (config: {
  ipfs: {
    kubo_timeout_ms: number;
    kubo_api_url: URL | undefined;
    auth: string | null;
  };
}): IConfigurationKubo => {
  return {
    getKuboConfiguration: () => {
      return {
        getKuboTimeoutMs: () => config.ipfs.kubo_timeout_ms as number | null,
        getKuboApiUrl: () => config.ipfs.kubo_api_url || null,
        getKuboAuth: () => config.ipfs.auth || null,
      };
    },
  };
};

export const configurationToIConfigurationDataUrlEndpoint = (config: {
  dataurl: {
    endpoint: URL | undefined;
  };
}): ICondfigurationDataUrlEndpoint => {
  return {
    getDataUrlConfig: () => {
      return {
        getConfigDataUrlEndpoint: () => config.dataurl.endpoint,
      };
    },
  };
};

export const configurationToIConfigurationDataUrlServer = (config: {
  dataurl: {
    server: {
      port: number;
      enabled: string;
    };
    maxLengthOfDataUrlInBytes: number;
  };
}): IConfigurationDataUrlServer => {
  return {
    getDataUrlServerConfig: () => ({
      getDataUrlServerListenPort: () => config.dataurl.server.port,
      getDataUrlMaxLength: () => config.dataurl.maxLengthOfDataUrlInBytes,
      getDataUrlEnabled: () => config.dataurl.server.enabled === "true",
    }),
  };
};

export const configurationToIClusterConfig = (config: {
  cluster: {
    workers: number;
    maxInflight: number;
    maxLagMs: number;
    overloadGraceMs: number;
    noHeartbeatMs: number;
    catastrophicRestarts: number;
    catastrophicWindowMs: number;
    metricsPort: number;
  };
}): IClusterConfig => {
  return {
    getClusterConfig: () => ({
      getWorkers: () => config.cluster.workers,
      getMaxInflight: () => config.cluster.maxInflight,
      getMaxLagMs: () => config.cluster.maxLagMs,
      getOverloadGraceMs: () => config.cluster.overloadGraceMs,
      getNoHeartbeatMs: () => config.cluster.noHeartbeatMs,
      getCatastrophicRestarts: () => config.cluster.catastrophicRestarts,
      getCatastrophicWindowMs: () => config.cluster.catastrophicWindowMs,
      getMetricsPort: () => config.cluster.metricsPort,
    }),
  };
};

export type ServerConfiguration = IConfigurationServerRouter &
  IConfigurationServerDnsquery &
  IConfigurationServerAsk &
  IConfigurationEnsSocials &
  IConfigurationEnsWebsiteRedirect &
  IConfigurationIpfs &
  IConfigurationArweave &
  IConfigurationSwarm &
  IConfigurationTon &
  IAskEndpointConfig &
  IConfigHostnameSubstitution &
  IConfigurationEthereum &
  IConfigurationEthereumFailover &
  IConfigurationGnosis &
  IConfigurationBase &
  ICacheConfig &
  IConfigurationServerDnsquery &
  IDomainQueryConfig &
  IConfigurationCcipRead &
  IRedisConfig &
  IConfigurationLogger &
  IConfigurationKubo &
  ICondfigurationDataUrlEndpoint &
  IConfigurationDataUrlServer &
  IClusterConfig &
  IClientRateLimitConfig &
  ICertificateStoreConfig;

export const configurationToServerConfiguration = (
  config: typeof configuration,
): ServerConfiguration & {
  _innerConfigurationObject: typeof configuration;
} => {
  return {
    ...configurationToIAskEndpointConfig(config),
    ...configurationToIConfigHostnameSubstitution(config),
    ...configurationToIConfigurationArweave(config),
    ...configurationToIConfigurationEnsSocials(config),
    ...configurationToIConfigurationEnsWebsiteRedirect(config),
    ...configurationToIConfigurationEthereum(config),
    ...configurationToIConfigurationEthereumFailover(config),
    ...configurationToIConfigurationGnosis(config),
    ...configurationToIConfigurationBase(config),
    ...configurationToICacheConfig(config),
    ...configurationToIDomainQueryConfig(config),
    ...configurationToIConfigurationCcipRead(config),
    ...configurationToIRedisConfig(config),
    ...configurationToIConfigurationServerAsk(config),
    ...configurationToIConfigurationServerDnsquery(config),
    ...configurationToIConfigurationServerRouter(config),
    ...configurationToIConfigurationSwarm(config),
    ...configurationToIConfigurationTon(config),
    ...configurationToIConfigurationLogger(config),
    ...configurationToIConfigurationIpfs(config),
    ...configurationToIConfigurationKubo(config),
    ...configurationToIConfigurationDataUrlEndpoint(config),
    ...configurationToIConfigurationDataUrlServer(config),
    ...configurationToIClusterConfig(config),
    ...configurationToIClientRateLimitConfig(config),
    ...configurationToICertificateStoreConfig(config),
    _innerConfigurationObject: config,
  };
};

/** Parses deferred ask settings and validates them; throws on misconfiguration. */
export function prepareAskConfiguration(
  config: typeof configuration,
  env: NodeJS.ProcessEnv = process.env,
): void {
  config.ask.cert_store.dynamodb_tables = parseDynamoDbTables(
    config.ask.cert_store.dynamodb_tables_raw,
  );
  config.ask.parent_rate.overrides = parseParentRateOverrides(
    config.ask.parent_rate.overrides_raw,
  );
  validateAskConfiguration(config, env);
}

export const getDefaultServerConfiguration = (): ServerConfiguration => {
  const copy = JSON.parse(JSON.stringify(configuration));
  prepareAskConfiguration(copy);
  return configurationToServerConfiguration(copy);
};
