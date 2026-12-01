import punycode from "punycode/punycode.js";
/**
 *
 * @param {string} domainString
 * @returns {string}
 */
export function punycodeDomainPartsToUnicode(domainString: string) {
  return domainString
    .split(".")
    .map((x) => {
      if (!x.match(/^xn--/)) {
        return x;
      }
      try {
        return punycode.toUnicode(x);
      } catch {
        return x;
      }
    })
    .join(".");
}
