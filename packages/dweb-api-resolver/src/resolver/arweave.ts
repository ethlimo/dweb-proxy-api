import { base32 } from "rfc4648";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IRequestContext } from "dweb-api-types/request-context";
import type { IArweaveResolver } from "dweb-api-types/arweave";

// arweave:// ids are used as they are. This used to read ANT (Arweave Name
// Token) records by evaluating the SmartWeave contract behind the id with
// warp, which runs contract source via `new Function` in this process with
// `process` and `process.getBuiltinModule` reachable. The id comes from the ENS
// contenthash, so any name owner could have had their own code executed
// here. The warp gateway is also gone, so the lookup only added latency.
// ponytail: interface kept as the seam for ANT/ArNS resolution via an
// ar.io gateway, if that is ever wanted. Requirements and open questions:
// notes/arweave-ant-resolution.md. Do not reintroduce warp.
export class ArweaveResolver implements IArweaveResolver {
  constructor(_logger: ILoggerService) {}

  resolveArweave = async (
    _request: IRequestContext,
    tx_id: string,
    _ens_name: string,
  ) => tx_id;
}

export const arweaveTxIdToArweaveSandboxSubdomainId = async (
  request: IRequestContext,
  logger: ILoggerService,
  tx_id: string,
) => {
  try {
    return base32
      .stringify(Buffer.from(tx_id, "base64"), { pad: false })
      .toLowerCase();
  } catch (e) {
    logger.error("invalid arweave tx id", {
      ...request,
      origin: "arweaveTxIdToArweaveSandboxSubdomainId",
      context: {
        tx_id: tx_id,
        error: e,
      },
    });
    return undefined;
  }
};

export const arweaveUrlToSandboxSubdomain = async (
  request: IRequestContext,
  logger: ILoggerService,
  tx_id: string,
  arweave_gateway: URL,
): Promise<URL> => {
  const subdomain = await arweaveTxIdToArweaveSandboxSubdomainId(
    request,
    logger,
    tx_id,
  );
  if (!subdomain) {
    return arweave_gateway;
  }

  // Modify hostname to add subdomain
  const url = new URL(arweave_gateway.toString());
  url.hostname = subdomain + "." + url.hostname;

  return url;
};
