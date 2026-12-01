import { expect } from "chai";
import { describe, it } from "mocha";
import { safeKey, siteCertKey } from "./keys.js";

describe("certmagic key builder", function () {
  it("lower-cases and trims", function () {
    expect(safeKey("  Foo.Provider.ETH ")).to.equal("foo.provider.eth");
  });
  it("applies certmagic replacements before stripping", function () {
    expect(safeKey("*.example.com")).to.equal("wildcard_.example.com");
    expect(safeKey("a+b:c d")).to.equal("a_plus_b-c_d");
    expect(safeKey("a..b")).to.equal("ab");
  });
  it("strips characters outside [\\w@.-]", function () {
    expect(safeKey("bücher.eth")).to.equal("bcher.eth");
    expect(safeKey("a/b\\c.eth")).to.equal("abc.eth");
  });
  it("builds the Let's Encrypt site cert path", function () {
    expect(
      siteCertKey("acme-v02.api.letsencrypt.org-directory", "foo.provider.eth"),
    ).to.equal(
      "certificates/acme-v02.api.letsencrypt.org-directory/foo.provider.eth/foo.provider.eth.crt",
    );
  });
  it("builds the ZeroSSL site cert path with a lower-cased issuer", function () {
    expect(siteCertKey("acme.zerossl.com-v2-DV90", "foo.provider.eth")).to.equal(
      "certificates/acme.zerossl.com-v2-dv90/foo.provider.eth/foo.provider.eth.crt",
    );
  });
  it("joins like Go path.Join, dropping empty segments", function () {
    // safeKey("....") is "" — certmagic's path.Join yields no empty segment
    expect(siteCertKey("zerossl", "....")).to.equal("certificates/zerossl/.crt");
  });
  it("builds the ZeroSSL API issuer path used by Caddy's `issuer zerossl`", function () {
    expect(siteCertKey("zerossl", "foo.provider.eth")).to.equal(
      "certificates/zerossl/foo.provider.eth/foo.provider.eth.crt",
    );
  });
});
