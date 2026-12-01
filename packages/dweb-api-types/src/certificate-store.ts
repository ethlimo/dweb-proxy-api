import type { IRequestContext } from "./request-context.js";

/**
 * Answers "does Caddy's certificate storage already hold a certificate for
 * this server name". `sni` is the raw ASCII name exactly as Caddy would have
 * requested it; implementations build the certmagic key from it.
 */
export interface ICertificateStore {
  hasCertificate(request: IRequestContext, sni: string): Promise<boolean>;
}
