import { CID } from "multiformats";
import { bases } from "multiformats/basics";
import type { INameServiceFactory } from "dweb-api-types/name-service";
import type { ICacheService } from "dweb-api-types/cache";
import { peerIdFromString } from "@libp2p/peer-id";
import * as z from "zod";
import type { IArweaveResolver } from "dweb-api-types/arweave";
import type { IKuboApiService } from "dweb-api-types/kubo-api";
import type { IRequestContext } from "dweb-api-types/request-context";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IConfigurationEnsWebsiteRedirect } from "dweb-api-types/config";
import type { IRecord} from "dweb-api-types/ens-resolver";
import { Record } from "dweb-api-types/ens-resolver";

export const calculateIpfsIpnsSubdomainRecord = (
  method: "ipfs-ns" | "ipns-ns",
  peerIdOrCid: string,
  ensName: string,
): IRecord => {
  return {
    _tag: "Record",
    codec: method,
    DoHContentIdentifier: peerIdOrCid,
    ensName,
  };
};

export async function parseRecord(
  request: IRequestContext,
  logger: ILoggerService,
  content: string,
  hostname: string,
): Promise<IRecord> {
  if (content.startsWith("ipfs://")) {
    const ipfsval = content.split("ipfs://")[1];
    const base32Cid = formatCid(request, logger, ipfsval, hostname);
    if (!base32Cid) {
      return null;
    }
    return calculateIpfsIpnsSubdomainRecord("ipfs-ns", base32Cid, hostname);
  } else if (content.startsWith("ipns://")) {
    const ipnsval = content.split("ipns://")[1];
    const base36PeerId = getPeerId(request, logger, ipnsval, hostname);
    if (!base36PeerId) {
      logger.error("not supported", {
        ...request,
        origin: "parseRecord",
        context: {
          ipnsval: ipnsval,
        },
      });
      return null;
    }
    return calculateIpfsIpnsSubdomainRecord("ipns-ns", base36PeerId, hostname);
  } else if (content.startsWith("arweave://")) {
    const cleanPath = content.split("arweave://")[1];
    return {
      _tag: "Record",
      codec: "arweave-ns",
      DoHContentIdentifier: cleanPath,
      ensName: hostname,
    };
  } else if (content.startsWith("bzz://")) {
    const cleanPath = content.split("bzz://")[1];
    return {
      _tag: "Record",
      codec: "swarm",
      DoHContentIdentifier: cleanPath,
      ensName: hostname,
    };
  } else if (content.startsWith("adnl://")) {
    const address = content.slice("adnl://".length).split(/[/?#]/, 1)[0];
    if (!/^[0-9a-fA-F]{64}$/.test(address)) {
      return null;
    }
    return {
      _tag: "Record",
      codec: "adnl",
      DoHContentIdentifier: address.toLowerCase(),
      ensName: hostname,
    };
  } else if (content.startsWith("ton-storage://")) {
    // TON Storage BagID: same 32-byte hex payload as ADNL, distinct codec
    const bagId = content.slice("ton-storage://".length).split(/[/?#]/, 1)[0];
    if (!/^[0-9a-fA-F]{64}$/.test(bagId)) {
      return null;
    }
    return {
      _tag: "Record",
      codec: "ton-storage",
      DoHContentIdentifier: bagId.toLowerCase(),
      ensName: hostname,
    };
  } else {
    return null;
  }
}
//this is sort of redundant
//when ipns -> ipfs resolution is performed, we get the internal path representation instead of protocol representation
//this performs the conversion /ipns/... -> ipns://... so that ipns://... can be properly parsed by parseRecord
function ipfsInternalPathRepresentationToCanonicalProtocolRepresentation(
  content: string,
) {
  let contentIpfsInternalsSanitized = content;
  if (content.startsWith("/ipns/")) {
    contentIpfsInternalsSanitized = content.replace("/ipns/", "ipns://");
  } else if (content.startsWith("/ipfs/")) {
    contentIpfsInternalsSanitized = content.replace("/ipfs/", "ipfs://");
  }
  return contentIpfsInternalsSanitized;
}

// A DNSLink value has to be a plain domain name. It ends up in the
// X-Content-Location host (subdomain mode) or in X-Content-Path, so anything
// else, like a port, a slash or userinfo, would let the record owner point
// the proxy at a different host or path. LDH labels of 1-63 chars, at least
// two labels, at most 253 chars, and the TLD must contain a letter (RFC 3696
// section 2), which also rules out IPv4 literals.
export const DNSLINK_DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// A "url" text record is free text written by the name's owner and ends up in a
// Location header. Only a plain https address on a public domain is accepted:
// no other scheme, userinfo, port or IP address. An address of this same name
// (e.g. name.eth -> https://name.eth.limo) would redirect to itself.
export function websiteUrlOrNull(value: string, ensName: string) {
  try {
    const url = new URL(value.trim());
    const self = new URL(`https://${ensName}`).hostname;
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      DNSLINK_DOMAIN.test(url.hostname) &&
      url.hostname !== self &&
      !url.hostname.startsWith(`${self}.`)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function dnslinkDomainOrNull(
  request: IRequestContext,
  logger: ILoggerService,
  value: string,
  hostname: string,
) {
  if (DNSLINK_DOMAIN.test(value)) {
    return value;
  }
  logger.info("IPNS value is neither a peer id nor a valid DNSLink domain", {
    ...request,
    origin: "getPeerId",
    context: {
      value: value,
      hostname: hostname,
    },
  });
  return null;
}

export function getPeerId(
  request: IRequestContext,
  logger: ILoggerService,
  value: string,
  hostname: string,
) {
  let peerId;
  try {
    peerId = peerIdFromString(value).toCID().toString();
  } catch {
    // Not a peer id, for whatever reason: the only other thing we accept is
    // a DNSLink domain. Deliberately not keyed on the error message, so a
    // library change can't route a value around this check.
    logger.info("IPNS value is not a peer id, trying DNSLink", {
      ...request,
      origin: "getPeerId",
      context: {
        value: value,
        hostname: hostname,
      },
    });
    return dnslinkDomainOrNull(request, logger, value, hostname);
  }
  try {
    const peerIdCid = formatCid(
      request,
      logger,
      peerId.toString(),
      hostname,
      "peerId",
    );
    return peerIdCid;
  } catch (err) {
    logger.error("Error formatting IPNS PeerID", {
      ...request,
      origin: "getPeerId",
      context: {
        value: value,
        hostname: hostname,
        error: err,
      },
    });
    return null;
  }
}

type baseKeys = keyof typeof bases;

function formatCid(
  request: IRequestContext,
  logger: ILoggerService,
  value: string,
  hostname: string,
  format?: "peerId",
) {
  try {
    const prefix = value.substring(0, 1);
    const base = Object.keys(bases)
      .map((key) => bases[key as baseKeys])
      .filter((x) => {
        return x.prefix.toString() === prefix;
      })[0];
    if (!base) {
      if (prefix === "Q") {
        return CID.parse(value).toV1().toString();
      }
      throw `Base prefix lookup failed ${prefix}`;
    } else {
      let cid;
      if (format === "peerId") {
        cid = CID.parse(value, base).toV1().toString(bases.base36);
      } else {
        cid = CID.parse(value, base).toV1().toString(bases.base32);
      }
      return cid;
    }
  } catch (err) {
    logger.error("Error converting IPFS multihash", {
      ...request,
      origin: "formatCid",
      context: {
        value: value,
        hostname: hostname,
        error: err,
      },
    });
    return null;
  }
}

const IEnsResolverServiceResolveEnsRet = z.object({
  record: Record,
  resolverExists: z.boolean(),
});

export type IEnsResolverServiceResolveEnsRet = z.infer<
  typeof IEnsResolverServiceResolveEnsRet
>;

export interface IEnsResolverService {
  resolveEns(
    request: IRequestContext,
    hostname: string,
  ): Promise<IEnsResolverServiceResolveEnsRet>;
}

export class EnsResolverService implements IEnsResolverService {
  private _logger: ILoggerService;
  private _cacheService: ICacheService;
  private _arweaveResolver: IArweaveResolver;
  private _kuboApiService: IKuboApiService | null;
  private _nameServiceFactory: INameServiceFactory;
  private _websiteRedirectConfig: IConfigurationEnsWebsiteRedirect | null;

  constructor(
    logger: ILoggerService,
    cacheService: ICacheService,
    arweaveResolver: IArweaveResolver,
    kuboApiService: IKuboApiService | null,
    nameServiceFactory: INameServiceFactory,
    websiteRedirectConfig?: IConfigurationEnsWebsiteRedirect | null,
  ) {
    this._logger = logger;
    this._cacheService = cacheService;
    this._arweaveResolver = arweaveResolver;
    this._kuboApiService = kuboApiService;
    this._nameServiceFactory = nameServiceFactory;
    this._websiteRedirectConfig = websiteRedirectConfig || null;
  }
  //uncached internal implementation
  private async _resolveEns(
    request: IRequestContext,
    hostname: string,
  ): Promise<IEnsResolverServiceResolveEnsRet> {
    try {
      const nameService = this._nameServiceFactory.getNameServiceForDomain(
        request,
        hostname,
      );
      const contentHash = await nameService.getContentHash(request, hostname);
      this._logger.debug("contenthash", {
        ...request,
        origin: "resolveEns",
        context: {
          contentHash: contentHash,
        },
      });

      if (
        contentHash === null &&
        nameService.getWebsite &&
        this._websiteRedirectConfig?.getConfigEnsWebsiteRedirect().getEnabled()
      ) {
        const website = await nameService.getWebsite(request, hostname);
        const url = website && websiteUrlOrNull(website, hostname);
        if (url) {
          return {
            record: {
              _tag: "WebsiteRecord",
              url,
            },
            resolverExists: true,
          };
        }
      }

      if (!contentHash || contentHash._tag === "NoResolver") {
        return {
          record: {
            _tag: "ens-socials-redirect",
            ensName: hostname,
          },
          // null is "no contenthash": the name may still have a socials
          // profile. Only NoResolver means there is nothing behind the name.
          resolverExists: contentHash === null,
        };
      } else if (contentHash._tag === "DecodedDataUri") {
        return {
          record: {
            _tag: "DataUriRecord",
            uri: contentHash.data,
          },
          resolverExists: true,
        };
      } else if (contentHash._tag === "DecodedDataUrl") {
        return {
          record: {
            _tag: "DataUrlRecord",
            ensname: hostname,
            data: contentHash.data,
          },
          resolverExists: true,
        };
      }

      let res = contentHash.codec;

      if (res.startsWith("arweave://")) {
        const ar_id = res.split("arweave://")[1];
        this._logger.debug("ar_id", {
          ...request,
          origin: "resolveEns",
          context: {
            ar_id: ar_id,
          },
        });
        res =
          "arweave://" +
          (await this._arweaveResolver.resolveArweave(
            request,
            ar_id,
            hostname,
          ));
      } else if (res.startsWith("ipns://")) {
        this._logger.debug("resolving ipns", {
          ...request,
          origin: "resolveEns",
          context: {
            res: res,
          },
        });
        // Validate before Kubo sees it: an invalid value never leaves the
        // process, and parseRecord below rejects it the same way.
        const ret = getPeerId(
          request,
          this._logger,
          res.split("ipns://")[1],
          hostname,
        )
          ? await this._kuboApiService?.resolveIpnsName(request, res)
          : null;

        if (ret) {
          res =
            ipfsInternalPathRepresentationToCanonicalProtocolRepresentation(
              ret,
            );
        }
      }

      const r: IRecord = await parseRecord(
        request,
        this._logger,
        res,
        hostname,
      );
      this._logger.debug("record", {
        ...request,
        origin: "resolveEns",
        context: {
          record: r,
        },
      });
      const retval: IEnsResolverServiceResolveEnsRet = {
        record: r,
        resolverExists: true,
      };

      return retval;
    } catch (err) {
      this._logger.error("resolution failure", {
        ...request,
        origin: "resolveEns",
        context: {
          hostname: hostname,
          error: err,
        },
      });
      throw err;
    }
  }
  public async resolveEns(
    request: IRequestContext,
    hostname: string,
  ): Promise<IEnsResolverServiceResolveEnsRet> {
    return await this._cacheService.memoize(
      request,
      () => this._resolveEns(request, hostname),
      IEnsResolverServiceResolveEnsRet,
      "resolveEns",
      hostname,
    );
  }
}
