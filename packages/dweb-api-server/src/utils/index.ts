import type { Request } from "express";
import { punycodeDomainPartsToUnicode } from "dweb-api-resolver/punycodeConverter";
import { VALID_ENS_TLDS } from "../configuration/index.js";
import type { IHostnameSubstitutionService } from "dweb-api-resolver/HostnameSubstitutionService";

export type GetDomainOfRequestFromGetReturnType = {
  domain: string;
  domain_without_suffix_substitutions: string;
  raw_sni: string;
} | null;

export function getDomainOfRequestFromGet(
  hostnameSubstitutionService: IHostnameSubstitutionService,
  req: Request,
  param = "domain",
): GetDomainOfRequestFromGetReturnType {
  const queryValue = req.query[param];
  if (typeof queryValue !== "string") {
    return null;
  }
  // DNS names are case-insensitive; normalise once so every downstream key
  // (rate limits, parent budget, certificate store) sees one form.
  const raw_sni = queryValue.toLowerCase();
  let domain = punycodeDomainPartsToUnicode(raw_sni);
  const domain_without_suffix_substitutions = domain;
  domain = hostnameSubstitutionService.substituteHostname(domain);

  if (hostnameIsENSTLD(domain)) {
    return {
      domain,
      domain_without_suffix_substitutions,
      raw_sni,
    };
  } else {
    return null;
  }
}

// Longest name DNS allows (RFC 1035), not counting the trailing dot.
// Anything longer can't be a real ENS/DNS name, and the blacklist check does
// one domains api lookup per label, so these are rejected up front.
export const MAX_DOMAIN_NAME_LENGTH = 253;

export function isDomainNameTooLong(name: string) {
  return name.length > MAX_DOMAIN_NAME_LENGTH;
}

export function hostnameIsENSTLD(hostname: string) {
  return (
    VALID_ENS_TLDS.find((tld) => hostname.endsWith("." + tld)) !== undefined
  );
}

export function getTraceIdFromRequest(req: Request) {
  const trace_id_header = "x-limo-id";
  const trace_id =
    typeof req.headers[trace_id_header] === "string"
      ? req.headers[trace_id_header]
      : "UNDEFINED_TRACE_ID";
  return trace_id;
}

/**
 * Registrable parent of a subdomain (`a.b.provider.eth` -> `provider.eth`), or
 * null when the hostname is itself a registrable name or shorter. Trailing
 * dots are ignored. Only single-label TLDs reach the ask path (VALID_ENS_TLDS),
 * so the parent is always the last two labels.
 */
export function parentName(hostname: string): string | null {
  const labels = hostname.replace(/\.+$/, "").split(".");
  if (labels.length < 3 || labels.some((l) => l.length === 0)) return null;
  return labels.slice(-2).join(".");
}

/**
 * Log-safe view of a caught value. Winston's JSON output drops an Error's
 * non-enumerable message and stack (it logs `{}`), so log these fields
 * instead of the raw error.
 */
export function describeError(e: unknown): {
  errorMessage: string;
  errorStack: string | undefined;
} {
  return e instanceof Error
    ? { errorMessage: e.message, errorStack: e.stack }
    : { errorMessage: String(e), errorStack: undefined };
}
