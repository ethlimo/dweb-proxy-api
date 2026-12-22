import type { RecordEntryDecodedEIP8121Hook } from "./ens-resolver.js";
import type { IRequestContext } from "./request-context.js";
import type { DecodedEIP8121Hook } from "@ethlimo/ens-hooks";
export type DecodedDataUri = {
  _tag: "DecodedDataUri";
  data: string;
};

export type DecodedDataUrl = {
  _tag: "DecodedDataUrl";

  data: DecodedEIP8121Hook;
  callData: Uint8Array;
};

export interface DecodedCodecString {
  _tag: "DecodedCodecString";
  codec: string;
}
// The name has no resolver (e.g. it isn't registered). null still means
// "no contenthash", which name services that can't tell the two apart return
// for both.
export interface NoResolver {
  _tag: "NoResolver";
}

export interface INameService {
  getContentHash(
    request: IRequestContext,
    name: string,
  ): Promise<
    DecodedCodecString | DecodedDataUri | DecodedDataUrl | NoResolver | null
  >;

  // The name's "url" text record, or null when it has none. Optional: a name
  // service without text records leaves it out.
  getWebsite?(request: IRequestContext, name: string): Promise<string | null>;

  getChainId(): number;
}

export interface INameServiceFactory {
  getNameServiceForDomain(
    request: IRequestContext,
    domain: string,
  ): INameService;

  getNameServiceForCointype(
    request: IRequestContext,
    cointype: number,
  ): INameService | undefined;
}

export interface IEnsServiceDataUrlRet {
  _tag: "ens-dataurl";
  data: string;
}

export interface IDataUrlResolverService {
  resolveDataUrl(
    request: IRequestContext,
    decodedDataUrl: RecordEntryDecodedEIP8121Hook,
  ): Promise<IEnsServiceDataUrlRet>;
}
