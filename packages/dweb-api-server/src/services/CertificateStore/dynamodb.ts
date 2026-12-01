import { GetItemCommand } from "@aws-sdk/client-dynamodb";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { ICertificateStore } from "dweb-api-types/certificate-store";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IRequestContext } from "dweb-api-types/request-context";
import { siteCertKey } from "./keys.js";

const LOOKUP_TIMEOUT_MS = 1000; // matches the Redis client's race timeout

/**
 * Reads the table written by github.com/sil-org/certmagic-storage-dynamodb.
 * Schema: hash key `PrimaryKey` (the certmagic path), `Contents` (base64 PEM
 * string). The Go module treats an empty `Contents` as not-found; so do we.
 */
export class DynamoDbCertificateStore implements ICertificateStore {
  constructor(
    private readonly _client: { send: DynamoDBClient["send"] },
    // Each Caddy deployment (gateway) stores its certificates in its own table.
    private readonly _tableFor: (sni: string) => string,
    private readonly _issuerKeys: string[],
    private readonly _logger: ILoggerService,
  ) {}

  async hasCertificate(
    request: IRequestContext,
    sni: string,
  ): Promise<boolean> {
    const table = this._tableFor(sni);
    // every issuer at once: one lookup is bounded at LOOKUP_TIMEOUT_MS, so
    // sequential lookups could not fit the ask handler's overall deadline on a
    // slow table and the budget would silently fail open
    const found = await Promise.all(
      this._issuerKeys.map((issuerKey) =>
        this.lookup(request, table, siteCertKey(issuerKey, sni)),
      ),
    );
    return found.some(Boolean);
  }

  private async lookup(
    request: IRequestContext,
    table: string,
    key: string,
  ): Promise<boolean> {
    const out = await this._client.send(
      new GetItemCommand({
        TableName: table,
        Key: { PrimaryKey: { S: key } },
        ProjectionExpression: "Contents",
        ConsistentRead: true, // as the Go storage module reads
      }),
      { abortSignal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) },
    );
    const attr = out.Item?.Contents;
    if (attr !== undefined && attr.S === undefined) {
      throw new Error(`malformed certificate item at ${key}`);
    }
    const found = (attr?.S ?? "").length > 0;
    this._logger.debug("certificate store lookup", {
      ...request,
      origin: "DynamoDbCertificateStore",
      context: { table, key, found },
    });
    return found;
  }
}

/**
 * Table holding the certificate for `sni`: the longest gateway suffix in
 * `bySuffix` that matches whole labels, else `fallback`. Throws when neither
 * applies, which the ask handler treats as a store error (fail open).
 */
export function tableForSni(
  sni: string,
  bySuffix: Record<string, string>,
  fallback: string | undefined,
): string {
  let best: string | undefined;
  for (const suffix of Object.keys(bySuffix)) {
    if (
      (sni === suffix || sni.endsWith(`.${suffix}`)) &&
      (best === undefined || suffix.length > best.length)
    ) {
      best = suffix;
    }
  }
  const table = best === undefined ? fallback : bySuffix[best];
  if (!table) {
    throw new Error(`no certificate table configured for ${sni}`);
  }
  return table;
}
