import type { AbstractProvider } from "ethers";
import {
  FallbackProvider,
  FetchRequest,
  JsonRpcProvider,
  Interface,
  isError,
} from "ethers";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IRequestContext } from "dweb-api-types/request-context";
import type {
  DecodedCodecString,
  DecodedDataUri,
  DecodedDataUrl,
  IDataUrlResolverService,
  IEnsServiceDataUrlRet,
  INameService,
  NoResolver,
} from "dweb-api-types/name-service";
import type {
  IConfigurationEthereum,
  IConfigurationEthereumFailover,
} from "dweb-api-types/config";
import { getContentHashFallback } from "./utils.js";
import { FailoverJsonRpcProvider } from "./FailoverJsonRpcProvider.js";
import type { ICacheService } from "dweb-api-types/cache";
import { executeHook } from "@ethlimo/ens-hooks";
import type { RecordEntryDecodedEIP8121Hook } from "dweb-api-types/ens-resolver";

// On mainnet and sepolia ethers 6.17 finds the resolver with the Universal
// Resolver's requireResolver() and doesn't catch anything (ens-resolver.js
// fromName), so a name without a resolver throws instead of returning null.
// Only those reverts mean "no resolver"; RPC errors are still thrown, so an
// outage is never cached as a missing name.
const findResolver = async (provider: AbstractProvider, name: string) => {
  try {
    return await provider.getResolver(name);
  } catch (e) {
    if (
      isError(e, "CALL_EXCEPTION") &&
      (e.revert?.name === "ResolverNotFound" ||
        e.revert?.name === "ResolverNotContract")
    ) {
      return null;
    }
    throw e;
  }
};

const getEnsContentHash = async (
  request: IRequestContext,
  provider: AbstractProvider,
  logger: ILoggerService,
  name: string,
): Promise<
  DecodedCodecString | DecodedDataUri | DecodedDataUrl | NoResolver | null
> => {
  const res = await findResolver(provider, name);
  if (!res) {
    logger.debug("no resolver", {
      ...request,
      origin: "getEnsContentHash",
      context: {
        name: name,
      },
    });
    return { _tag: "NoResolver" };
  }
  try {
    const contentHash = await res.getContentHash();
    return (
      (contentHash && {
        _tag: "DecodedCodecString",
        codec: contentHash,
      }) ||
      null
    );
  } catch (e) {
    const err = e as { code?: string; info?: { data?: string } } | null;
    if (err?.code === "UNSUPPORTED_OPERATION" && err.info?.data) {
      logger.debug("entering fallback", {
        ...request,
        origin: "getEnsContentHash",
        context: {
          name: name,
          error: e,
        },
      });
      return getContentHashFallback(
        request,
        logger,
        err.info.data,
        name,
        "EnsService",
      );
    } else {
      throw e;
    }
  }
};

export class EnsService implements INameService, IDataUrlResolverService {
  _configurationService: IConfigurationEthereum &
    Partial<IConfigurationEthereumFailover>;
  provider: FallbackProvider;
  _logger: ILoggerService;
  _cacheService: ICacheService;

  chainid: number | undefined;

  constructor(
    configurationService: IConfigurationEthereum &
      Partial<IConfigurationEthereumFailover>,
    cacheService: ICacheService,
    logger: ILoggerService,
  ) {
    this._cacheService = cacheService;
    this._configurationService = configurationService;
    const ethereumConfig =
      this._configurationService.getConfigEthereumBackend();
    const failoverConfigOriginal =
      this._configurationService.getConfigEthereumFailover &&
      this._configurationService.getConfigEthereumFailover();
    const rpc = ethereumConfig.getBackend();
    const failoverConfig = {
      ...failoverConfigOriginal,
      getProviderStallTimeout:
        failoverConfigOriginal?.getProviderStallTimeout || (() => 10000),
      getStallTimeout: failoverConfigOriginal?.getStallTimeout || (() => 10000),
      getQuorum: failoverConfigOriginal?.getQuorum || (() => 1),
      getPrimaryFailoverBackend:
        failoverConfigOriginal?.getPrimaryFailoverBackend || (() => null),
      getSecondaryFailoverBackend:
        failoverConfigOriginal?.getSecondaryFailoverBackend || (() => null),
    };
    const primary_failover = failoverConfig.getPrimaryFailoverBackend();
    const secondary_failover = failoverConfig.getSecondaryFailoverBackend();
    const quorum = failoverConfig.getQuorum();
    // getProviderStallTimeout is the per request timeout (ETH_PROVIDER_TIMEOUT_MS)
    // and getStallTimeout how long the fallback provider waits before also
    // asking the next provider (ETH_PROVIDER_STALL_TIMEOUT_MS).
    // The timeout has to be set on the FetchRequest passed to the provider,
    // _getConnection() only returns a copy of it.
    const endpoint = (url: string) => {
      const request = new FetchRequest(url);
      request.timeout = failoverConfig.getProviderStallTimeout();
      return request;
    };
    const urls = [rpc];
    if (primary_failover) {
      logger.info("EnsService: adding failover_primary", {
        trace_id: "UNKNOWN_TRACE_ID",
        origin: "EnsService",
      });
      urls.push(primary_failover);
    }
    if (secondary_failover) {
      logger.info("EnsService: adding failover_secondary", {
        trace_id: "UNKNOWN_TRACE_ID",
        origin: "EnsService",
      });
      urls.push(secondary_failover);
    }
    // With quorum 1 the extra endpoints are only there for failover, so
    // they're tried one after another (see FailoverJsonRpcProvider).
    // FallbackProvider would return the primary's error instead.
    // With a higher quorum every endpoint is its own provider and
    // FallbackProvider compares their answers.
    const providers: JsonRpcProvider[] =
      quorum <= 1
        ? [
            new FailoverJsonRpcProvider(
              urls.map(endpoint),
              ethereumConfig.getChainId(),
              {
                staticNetwork: true,
              },
            ),
          ]
        : urls.map(
            (url) =>
              new JsonRpcProvider(endpoint(url), undefined, {
                staticNetwork: true,
              }),
          );
    const providers_as_config: {
      provider: JsonRpcProvider;
      priority: number;
      weight: number;
      stallTimeout: number;
    }[] = providers.map((provider, index) => {
      return {
        provider,
        priority: index,
        weight: 1,
        stallTimeout: failoverConfig.getStallTimeout(),
      };
    });

    this.provider = new FallbackProvider(
      providers_as_config,
      ethereumConfig.getChainId(),
      {
        quorum: quorum,
      },
    );
    this._logger = logger;
  }

  async getContentHash(
    request: IRequestContext,
    name: string,
  ): Promise<
    DecodedCodecString | DecodedDataUri | DecodedDataUrl | NoResolver | null
  > {
    const res = await getEnsContentHash(
      request,
      this.provider,
      this._logger,
      name,
    );
    return res;
  }
  async getWebsite(
    _request: IRequestContext,
    name: string,
  ): Promise<string | null> {
    // ethers returns null for a resolver without text records; RPC errors are
    // still thrown, so an outage is never cached as "no website".
    const resolver = await findResolver(this.provider, name);
    return (await resolver?.getText("url")) || null;
  }

  async init(): Promise<void> {
    const chainid = await this.provider.getNetwork().then((network) => {
      return network.chainId;
    });
    this.chainid = Number(chainid);
  }
  getChainId(): number {
    if (this.chainid === undefined) {
      throw new Error("Chain ID not set. Please call init() first.");
    }
    return this.chainid;
  }

  resolveInterface: Interface = new Interface([]);

  async resolveDataUrl(
    request: IRequestContext,
    decodedDataUrl: RecordEntryDecodedEIP8121Hook,
  ): Promise<IEnsServiceDataUrlRet> {
    this._logger.debug("resolveDataUrl", {
      ...request,
      origin: "resolveDataUrl",
      context: {
        decodedDataUrl,
      },
    });

    if (decodedDataUrl.data.target.chainId !== this.getChainId()) {
      throw new Error(`ENS Data URL hook execution failed: chainId mismatch`);
    }

    const ret = await executeHook(decodedDataUrl.data, {
      providerMap: new Map([[this.getChainId(), this.provider]]),
    });

    if (ret._tag === "HookExecutionError") {
      this._logger.debug("resolveDataUrl - hook execution error", {
        ...request,
        origin: "resolveDataUrl",
        context: {
          decodedDataUrl,
          error: ret,
        },
      });
      throw new Error(`ENS Data URL hook execution failed: ${ret.message}`);
    }

    this._logger.debug("resolveDataUrl", {
      ...request,
      origin: "resolveDataUrl",
      context: {
        decodedDataUrl,
      },
    });
    return {
      _tag: "ens-dataurl",
      data: ret.data,
    };
  }
}
