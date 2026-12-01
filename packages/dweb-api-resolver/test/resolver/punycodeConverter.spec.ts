import { describe, it } from "mocha";
import { expect } from "chai";
import { punycodeDomainPartsToUnicode } from "../../src/punycodeConverter/index.js";

describe("punycodeDomainPartsToUnicode", () => {
  it("decodes valid punycode labels", () => {
    expect(punycodeDomainPartsToUnicode("xn--bcher-kva.eth")).to.equal(
      "bücher.eth",
    );
  });

  it("leaves non-punycode labels untouched", () => {
    expect(punycodeDomainPartsToUnicode("vitalik.eth")).to.equal("vitalik.eth");
  });

  it("passes malformed xn-- labels through instead of throwing", () => {
    // punycode.toUnicode throws RangeError on these
    expect(punycodeDomainPartsToUnicode("xn--1234.eth")).to.equal(
      "xn--1234.eth",
    );
    expect(
      punycodeDomainPartsToUnicode("xn--zzzzzzzzzzzzzzzzzzzz.eth"),
    ).to.equal("xn--zzzzzzzzzzzzzzzzzzzz.eth");
  });
});
