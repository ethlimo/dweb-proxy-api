// Canary tests for the ethers internals restrictCcipRead depends on.
// See notes/ccip-read-ethers-coupling.md. If one of these fails after an
// ethers upgrade, the CCIP-read restriction may be bypassed: re-check ccip.ts
// against the new ethers before changing the test.
import { describe, it, after } from "mocha";
import { expect } from "chai";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { FetchRequest, Interface } from "ethers";
import { EnsService } from "dweb-api-resolver/nameservice/EnsService";
import {
  FOLLOWED_REDIRECTS,
  MAX_CCIP_ROUNDS,
  restrictFallbackProviderCcipRead,
} from "./ccip.js";

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as any;
const servers: http.Server[] = [];
const listen = (handler: http.RequestListener) =>
  new Promise<{ url: string; hits: () => number }>((resolve) => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits++;
      handler(req, res);
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        hits: () => hits,
      }),
    );
  });

const resolverAddress = "0x0000000000000000000000000000000000001234";
const offchainLookup = new Interface([
  "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
]);

// JSON-RPC server whose eth_call reverts with OffchainLookup pointing at
// gatewayUrl, the way a resolver contract chosen by a name owner can
const offchainLookupRpc = (gatewayUrl: string) =>
  listen((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const calls = ([] as any[]).concat(JSON.parse(body));
      const answer = calls.map(({ id, method }: any) => {
        if (method === "eth_call") {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: 3,
              message: "execution reverted",
              data: offchainLookup.encodeErrorResult("OffchainLookup", [
                resolverAddress,
                [`${gatewayUrl}/{sender}/{data}.json`],
                "0x",
                "0x12345678",
                "0x",
              ]),
            },
          };
        }
        const result =
          method === "eth_chainId" ? "0x1" : method === "net_version" ? "1" : "0x1";
        return { jsonrpc: "2.0", id, result };
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(JSON.parse(body)) ? answer : answer[0]));
    });
  });

const ensServiceFor = (rpcUrl: string) =>
  new EnsService(
    {
      getConfigEthereumBackend: () => ({
        getBackend: () => rpcUrl,
        getChainId: () => 1,
      }),
    } as any,
    {} as any,
    logger,
  );

const ccipCall = (ens: EnsService) =>
  ens.provider
    .call({ to: resolverAddress, data: "0x12345678", enableCcipRead: true })
    .catch(() => null);

describe("ethers internals restrictCcipRead relies on", function () {
  this.timeout(10_000);

  after(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("call() with enableCcipRead reaches the gateway through EnsService's providers (control)", async function () {
    const gateway = await listen((_req, res) => res.end("{}"));
    const rpc = await offchainLookupRpc(gateway.url);

    await ccipCall(ensServiceFor(rpc.url));

    // without the restriction ethers' own ccipReadFetch fetches the gateway;
    // if this stops happening the test below proves nothing
    expect(gateway.hits()).to.be.greaterThan(0);
  });

  it("call() with enableCcipRead goes through the patched ccipReadFetch", async function () {
    const gateway = await listen((_req, res) => res.end("{}"));
    const rpc = await offchainLookupRpc(gateway.url);
    const ens = ensServiceFor(rpc.url);
    // default options: plain http on 127.0.0.1 is refused
    restrictFallbackProviderCcipRead(ens.provider, logger);

    await ccipCall(ens);

    // FallbackProvider forwards the call (and enableCcipRead) to its
    // sub-providers, which run the CCIP fetch themselves: if ethers looked
    // ccipReadFetch up anywhere else, the gateway would be hit
    expect(rpc.hits()).to.be.greaterThan(0);
    expect(gateway.hits()).to.equal(0);
  });

  // offchainLookupRpc reverts the callback call too, so with a gateway that
  // answers every round is followed by another one
  const chainingGateway = () =>
    listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"0x"}');
    });

  it("ethers follows 10 chained OffchainLookup rounds on its own (control)", async function () {
    const gateway = await chainingGateway();
    const rpc = await offchainLookupRpc(gateway.url);

    await ccipCall(ensServiceFor(rpc.url));

    // MAX_CCIP_REDIRECTS in abstract-provider.js; if this changes, re-check
    // the round budget in restrictCcipRead
    expect(gateway.hits()).to.equal(10);
  });

  it("the round budget applies to EnsService's providers", async function () {
    const gateway = await chainingGateway();
    const rpc = await offchainLookupRpc(gateway.url);
    const ens = ensServiceFor(rpc.url);
    restrictFallbackProviderCcipRead(ens.provider, logger, {
      timeoutMs: 1000,
      maxResponseBytes: 1024,
      isAllowedAddress: () => true,
      allowHttp: true,
    });

    await ccipCall(ens);

    // the budget is opened by the call() of the provider that runs the CCIP
    // fetch; if ethers reached ccipReadFetch without going through a
    // patched call(), only ethers' limit of 10 would apply
    expect(gateway.hits()).to.equal(MAX_CCIP_ROUNDS);
  });

  it("FetchRequest.clone() keeps getUrlFunc, so send() uses ours", async function () {
    const ours = async () => ({
      statusCode: 200,
      statusMessage: "OK",
      headers: {},
      body: null,
    });
    const request = new FetchRequest("https://gateway.invalid/x");
    request.getUrlFunc = ours;
    expect(request.clone().getUrlFunc).to.equal(ours);
  });

  it("ethers follows no redirect codes beyond FOLLOWED_REDIRECTS", async function () {
    // FetchRequest.redirect() drops getUrlFunc, so a followed redirect goes
    // to the global default getUrl. Swap that for a counter while probing.
    let defaultCalls = 0;
    FetchRequest.registerGetUrl(async () => {
      defaultCalls++;
      return { statusCode: 200, statusMessage: "OK", headers: {}, body: null };
    });
    try {
      for (const method of ["GET", "POST"]) {
        for (let status = 300; status <= 399; status++) {
          defaultCalls = 0;
          const request = new FetchRequest("https://gateway.invalid/x");
          request.getUrlFunc = async () => ({
            statusCode: status,
            statusMessage: "",
            headers: { location: "https://next.invalid/y" },
            body: null,
          });
          if (method === "POST") {
            request.body = { data: "0x" };
          }
          await request.send().catch(() => null);
          if (defaultCalls > 0) {
            expect(
              FOLLOWED_REDIRECTS.has(status),
              `ethers now follows ${method} ${status}: add it to FOLLOWED_REDIRECTS in ccip.ts`,
            ).to.equal(true);
          }
        }
      }
    } finally {
      FetchRequest.registerGetUrl(FetchRequest.createGetUrlFunc());
    }
  });
});
