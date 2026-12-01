import { describe, it, after } from "mocha";
import { expect } from "chai";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Interface } from "ethers";
import { EnsService } from "../../src/nameservice/EnsService.js";
import { EnsResolverService } from "../../src/resolver/index.js";

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as any;
const servers: http.Server[] = [];

// errors from the Universal Resolver ABI ethers uses (ens-resolver.js)
const universalResolver = new Interface([
  "error ResolverNotFound(bytes name)",
  "error ResolverNotContract(bytes name, address resolver)",
  "error HttpError(uint16 statusCode, string statusMessage)",
]);

type Answer =
  | { revert: string }
  | { http: number };

// Fake JSON-RPC node: every eth_call (requireResolver on chain 1) gets `answer`
const fakeRpc = (answer: Answer) =>
  new Promise<string>((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const list = ([] as any[]).concat(parsed);
        if ("http" in answer && list.some((r) => r.method === "eth_call")) {
          res.writeHead(answer.http);
          res.end();
          return;
        }
        const replies = list.map(({ id, method }) =>
          method === "eth_call"
            ? {
                jsonrpc: "2.0",
                id,
                error: {
                  code: 3,
                  message: "execution reverted",
                  data: (answer as { revert: string }).revert,
                },
              }
            : { jsonrpc: "2.0", id, result: method === "eth_chainId" ? "0x1" : "0x10" },
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    );
  });

const contentHashFor = async (answer: Answer) => {
  const rpcUrl = await fakeRpc(answer);
  const ens = new EnsService(
    {
      getConfigEthereumBackend: () => ({
        getBackend: () => rpcUrl,
        getChainId: () => 1,
      }),
    } as any,
    {} as any,
    logger,
  );
  try {
    return { value: await ens.getContentHash({ trace_id: "test" }, "missing.eth") };
  } catch (error) {
    return { error: error as any };
  }
};

describe("EnsService resolver lookup", function () {
  this.timeout(10_000);

  after(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("treats ResolverNotFound as NoResolver", async () => {
    const r = await contentHashFor({
      revert: universalResolver.encodeErrorResult("ResolverNotFound", ["0x00"]),
    });
    expect(r.error).to.equal(undefined);
    expect(r.value).to.deep.equal({ _tag: "NoResolver" });
  });

  it("treats ResolverNotContract as NoResolver", async () => {
    const r = await contentHashFor({
      revert: universalResolver.encodeErrorResult("ResolverNotContract", [
        "0x00",
        "0x0000000000000000000000000000000000001234",
      ]),
    });
    expect(r.error).to.equal(undefined);
    expect(r.value).to.deep.equal({ _tag: "NoResolver" });
  });

  it("throws other Universal Resolver errors", async () => {
    const r = await contentHashFor({
      revert: universalResolver.encodeErrorResult("HttpError", [500, "down"]),
    });
    expect(r.error?.code).to.equal("CALL_EXCEPTION");
    expect(r.error?.revert?.name).to.equal("HttpError");
  });

  it("throws a revert without data", async () => {
    const r = await contentHashFor({ revert: "0x" });
    expect(r.error?.code).to.equal("CALL_EXCEPTION");
  });

  it("throws an HTTP error from the RPC", async () => {
    const r = await contentHashFor({ http: 500 });
    expect(r.error).to.not.equal(undefined);
    expect(r.value).to.equal(undefined);
  });
});

describe("EnsResolverService resolverExists", () => {
  const resolveWith = (contentHash: unknown) => {
    const service = new EnsResolverService(
      logger,
      {} as any,
      {} as any,
      null,
      {
        getNameServiceForDomain: () => ({
          getContentHash: async () => contentHash,
          getChainId: () => 1,
        }),
      } as any,
    );
    // _resolveEns is the uncached lookup behind resolveEns
    return (service as any)._resolveEns({ trace_id: "test" }, "name.eth");
  };

  it("is false for NoResolver", async () => {
    const r = await resolveWith({ _tag: "NoResolver" });
    expect(r.resolverExists).to.equal(false);
    expect(r.record._tag).to.equal("ens-socials-redirect");
  });

  it("is true for a resolver without contenthash", async () => {
    const r = await resolveWith(null);
    expect(r.resolverExists).to.equal(true);
    expect(r.record._tag).to.equal("ens-socials-redirect");
  });
});
