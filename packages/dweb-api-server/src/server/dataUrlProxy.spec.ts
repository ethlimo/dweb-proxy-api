import { describe, it, after } from "mocha";
import { expect } from "chai";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Server as NodeHttpServer } from "http";
import { DataUrlProxy } from "./DataUrlProxy.js";
import { TestConfigurationService } from "../configuration/index.js";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";

const env = EnvironmentConfiguration.Development;

// stands in for the hook execution, returns whatever the test put in `data`
const fakeResolver = (data: string) => ({
  resolveDataUrl: async () => ({
    _tag: "ens-dataurl" as const,
    data: "0x" + Buffer.from(data, "utf8").toString("hex"),
  }),
});

const hookPayload = Buffer.from(
  JSON.stringify({
    functionSignature: "data()",
    functionCall: "data()",
    returnType: "(bytes)",
    target: {
      chainId: 1,
      address: "0x0000000000000000000000000000000000000001",
    },
  }),
).toString("base64url");

const openServers: NodeHttpServer[] = [];

const serve = async (data: string) => {
  const res = await serveRaw(data);
  return { ...res, body: res.body.toString("utf8") };
};

const serveRaw = async (data: string) => {
  const services = await createApplicationConfigurationBindingsManager();
  const configuration = (await services.configuration.getBinding(
    env,
  )) as TestConfigurationService;
  configuration.set((c) => {
    c.dataurl.server.port = 0;
  });
  const proxy = new DataUrlProxy(
    configuration,
    await services.logger.getBinding(env),
    await services.domainQuery.getBinding(env),
    await services.ensResolver.getBinding(env),
    await services.arweaveResolver.getBinding(env),
    await services.dnsQuery.getBinding(env),
    await services.domainRateLimit.getBinding(env),
    await services.hostnameSubstitution.getBinding(env),
    fakeResolver(data) as any,
  );
  let server: NodeHttpServer | undefined;
  proxy.start((s) => {
    server = s;
    openServers.push(s);
  });
  await new Promise<void>((resolve) =>
    server!.listening ? resolve() : server!.once("listening", resolve),
  );
  const port = (server!.address() as AddressInfo).port;

  return new Promise<{ status: number; type?: string; body: Buffer }>(
    (resolve, reject) => {
      http
        .get(
          {
            host: "127.0.0.1",
            port,
            path: `/api/v1/dataurl/x.eth/${hookPayload}`,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode!,
                type: res.headers["content-type"],
                body: Buffer.concat(chunks),
              }),
            );
          },
        )
        .on("error", reject);
    },
  );
};

describe("DataUrlProxy data url parsing", function () {
  after(function () {
    for (const server of openServers.splice(0)) {
      server.close();
    }
  });

  it("serves a plain data url", async function () {
    const res = await serve("data:text/plain,hello");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/plain");
    expect(res.body).to.equal("hello");
  });

  it("keeps commas in the content", async function () {
    const res = await serve("data:text/html,<p>a,b</p>");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/html");
    expect(res.body).to.equal("<p>a,b</p>");
  });

  it("accepts parameters like charset", async function () {
    const res = await serve("data:text/plain;charset=utf-8,hi");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/plain;charset=utf-8");
    expect(res.body).to.equal("hi");
  });

  it("decodes base64 after other parameters", async function () {
    const res = await serve(
      "data:text/html;charset=utf-8;base64," +
        Buffer.from("<p>hi</p>").toString("base64"),
    );
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/html;charset=utf-8");
    expect(res.body).to.equal("<p>hi</p>");
  });

  it("keeps line breaks in the content", async function () {
    const res = await serve("data:text/html,<p>one</p>\n<p>two</p>");
    expect(res.status).to.equal(200);
    expect(res.body).to.equal("<p>one</p>\n<p>two</p>");
  });

  it("uses text/plain when the media type is left out", async function () {
    const res = await serve("data:,hello");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/plain;charset=US-ASCII");
    expect(res.body).to.equal("hello");
  });

  it("rejects a data url without a comma", async function () {
    const res = await serve("data:text/plain;base64");
    expect(res.status).to.equal(400);
  });

  it("serves a literal % that doesn't start an escape", async function () {
    const res = await serve('data:text/html,<div style="width:100%">x</div>');
    expect(res.status).to.equal(200);
    expect(res.body).to.equal('<div style="width:100%">x</div>');
  });

  it("decodes percent escapes, including multi-byte utf-8", async function () {
    const res = await serve("data:text/plain,a%2Cb%20%E2%82%AC");
    expect(res.status).to.equal(200);
    expect(res.body).to.equal("a,b €");
  });

  it("decodes percent escapes to raw bytes when they aren't utf-8", async function () {
    const res = await serveRaw("data:application/octet-stream,%FF%00%41");
    expect(res.status).to.equal(200);
    expect([...res.body]).to.deep.equal([0xff, 0x00, 0x41]);
  });

  // The cases below are where the branch's hand-written parser differed
  // from browsers (WHATWG data: URL processor).

  it("percent-decodes base64 content before decoding it", async function () {
    // "hi>??" is aGk+Pz8= in base64, with + and = escaped
    const res = await serve("data:text/plain;base64,aGk%2BPz8%3D");
    expect(res.status).to.equal(200);
    expect(res.body).to.equal("hi>??");
  });

  it("accepts a space before base64", async function () {
    const res = await serve(
      "data:text/html; base64," + Buffer.from("<h1>hi</h1>").toString("base64"),
    );
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/html");
    expect(res.body).to.equal("<h1>hi</h1>");
  });

  it("trims whitespace around the media type", async function () {
    const res = await serve(
      "data: text/html ;base64," + Buffer.from("<p>x</p>").toString("base64"),
    );
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/html");
    expect(res.body).to.equal("<p>x</p>");
  });

  it("treats base64 case-insensitively", async function () {
    const res = await serve("data:text/plain;BASE64,aGk=");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/plain");
    expect(res.body).to.equal("hi");
  });

  it("uses text/plain for an invalid media type", async function () {
    const res = await serve("data:nonsense,hi");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/plain;charset=US-ASCII");
    expect(res.body).to.equal("hi");
  });

  it("keeps a charset given without a media type", async function () {
    const res = await serve("data:;charset=utf-8,hi");
    expect(res.status).to.equal(200);
    expect(res.type).to.equal("text/plain;charset=utf-8");
    expect(res.body).to.equal("hi");
  });

  it("ignores whitespace inside base64 content", async function () {
    const res = await serve("data:text/plain;base64,aG\nk =");
    expect(res.status).to.equal(200);
    expect(res.body).to.equal("hi");
  });

  it("keeps tabs, carriage returns and trailing whitespace in the content", async function () {
    const res = await serve("data:text/plain,a\tb\r\nc \n");
    expect(res.status).to.equal(200);
    expect(res.body).to.equal("a\tb\r\nc \n");
  });

  it("keeps trailing control characters in the content", async function () {
    const res = await serveRaw("data:application/octet-stream,A\u0001\u0000");
    expect(res.status).to.equal(200);
    expect([...res.body]).to.deep.equal([0x41, 0x01, 0x00]);
  });

  it("serves non-ascii content as utf-8", async function () {
    const res = await serve("data:text/plain;charset=utf-8,€ ü");
    expect(res.status).to.equal(200);
    expect(res.body).to.equal("€ ü");
  });

  it("rejects base64 content that isn't valid base64", async function () {
    const res = await serve("data:text/plain;base64,a");
    expect(res.status).to.equal(400);
  });
});
