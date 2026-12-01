import { posix } from "node:path";

// Port of certmagic v0.25.3 storage.go KeyBuilder.Safe / SiteCert.
// Every certmagic storage backend keys by this exact string.
const NON_SAFE = /[^\w@.-]/g;

export function safeKey(s: string): string {
  let out = s.toLowerCase().trim();
  // strings.NewReplacer applies all pairs in a single left-to-right pass.
  out = out.replace(/ |\+|\*|:|\.\./g, (m) =>
    m === " "
      ? "_"
      : m === "+"
        ? "_plus_"
        : m === "*"
          ? "wildcard_"
          : m === ":"
            ? "-"
            : "",
  );
  return out.replace(NON_SAFE, "");
}

export function siteCertKey(issuerKey: string, sni: string): string {
  const safeSni = safeKey(sni);
  // path.posix.join matches Go path.Join (certmagic), which drops empty segments
  return posix.join("certificates", safeKey(issuerKey), safeSni, `${safeSni}.crt`);
}
