import { describe, it, before, after } from "mocha";
import { expect } from "chai";
import http from "node:http";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { FetchRequest, Interface, JsonRpcProvider } from "ethers";
import {
  createCcipGetUrl,
  defaultCcipFetchOptions,
  isAllowedCcipUrl,
  isPublicAddress,
  MAX_CCIP_ROUNDS,
  MAX_CCIP_URLS,
  publicOnlyLookup,
  restrictCcipRead,
  restrictFallbackProviderCcipRead,
} from "./ccip.js";
import { EnsService } from "dweb-api-resolver/nameservice/EnsService";

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as any;

// local test servers are on 127.0.0.1 over http, so allow that explicitly
const testOptions = (timeoutMs = 500, maxResponseBytes = 1024) => ({
  timeoutMs,
  maxResponseBytes,
  isAllowedAddress: () => true,
  allowHttp: true,
});

const gateway = (handler: http.RequestListener) =>
  new Promise<{ url: string; close: () => void }>((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      }),
    );
  });

// sends a byte every 100ms and never finishes
const dripGateway = () =>
  gateway((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const timer = setInterval(() => res.write(" "), 100);
    res.on("close", () => clearInterval(timer));
  });

const fetchWith = async (url: string, options: any) => {
  const request = new FetchRequest(url);
  request.getUrlFunc = createCcipGetUrl(options);
  request.timeout = options.timeoutMs;
  request.allowGzip = false;
  try {
    return { response: await request.send(), error: null as any };
  } catch (error) {
    return { response: null, error: error as any };
  }
};

describe("CCIP-read gateway requests", () => {
  it("checks the address the socket connects to (DNS rebinding)", async () => {
    const lookupResult = (address: string, family = 4) =>
      new Promise<{ err: any; address: any }>((resolve) => {
        const lookup = publicOnlyLookup((_host, cb) =>
          cb(null, [{ address, family }]),
        );
        lookup("gateway.example", {}, (err, addr) =>
          resolve({ err, address: addr }),
        );
      });

    expect((await lookupResult("127.0.0.1")).err).to.be.instanceOf(Error);
    expect((await lookupResult("169.254.169.254")).err).to.be.instanceOf(Error);
    expect((await lookupResult("fd00::1", 6)).err).to.be.instanceOf(Error);
    const ok = await lookupResult("1.1.1.1");
    expect(ok.err).to.equal(null);
    expect(ok.address).to.equal("1.1.1.1");
  });

  it("refuses private ip literals and plain http with the default options", async () => {
    const getUrl = createCcipGetUrl({ timeoutMs: 500, maxResponseBytes: 1024 });
    for (const url of [
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "http://1.1.1.1/x",
    ]) {
      let caught: any = null;
      try {
        await getUrl(new FetchRequest(url));
      } catch (e) {
        caught = e;
      }
      expect(caught, url).to.not.equal(null);
    }
  });

  it("uses the checked lookup for the actual connection", async () => {
    // the name resolves to loopback when the socket connects
    const getUrl = createCcipGetUrl({
      timeoutMs: 1000,
      maxResponseBytes: 1024,
      lookupAll: (_host, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]),
    });
    let caught: any = null;
    try {
      await getUrl(new FetchRequest("https://gateway.test/x"));
    } catch (e) {
      caught = e;
    }
    expect(String(caught?.message)).to.contain("not public");
  });

  it("doesn't reuse a pooled socket that skipped the address check", async () => {
    let hits = 0;
    const server = await gateway((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"0x"}');
    });
    const port = new URL(server.url).port;
    // net asks with { all: true } when autoSelectFamily (happy eyeballs) is
    // on, which is the default, and then expects an array
    const toLoopback = (_host: string, opts: any, cb: any) =>
      opts?.all
        ? cb(null, [{ address: "127.0.0.1", family: 4 }])
        : cb(null, "127.0.0.1", 4);

    // another client in the process (an RPC, the domains api, ...) leaves
    // a keep-alive connection to an internal host in the global agent
    await new Promise<void>((resolve, reject) => {
      http
        .get(`http://reuse.test:${port}/warm`, { lookup: toLoopback }, (res) => {
          res.resume();
          res.on("end", () => resolve());
        })
        .on("error", reject);
    });
    await new Promise((r) => setImmediate(r));
    expect(hits).to.equal(1);
    expect(
      Object.keys(http.globalAgent.freeSockets).some((k) =>
        k.startsWith(`reuse.test:${port}:`),
      ),
      "test setup: pooled socket exists",
    ).to.equal(true);

    // a gateway on the same host, which resolves to a refused address
    const { error } = await fetchWith(`http://reuse.test:${port}/gateway`, {
      timeoutMs: 1000,
      maxResponseBytes: 1024,
      allowHttp: true,
      lookupAll: (_host: string, cb: any) =>
        cb(null, [{ address: "127.0.0.1", family: 4 }]),
      isAllowedAddress: (address: string) => address !== "127.0.0.1",
    });

    expect(String(error?.message)).to.contain("not public");
    expect(hits).to.equal(1);
    server.close();
  });

  // ethers follows 301/302/307/308 for any method with its default getUrl,
  // so none of these may reach ethers unhandled
  for (const method of ["GET", "POST"]) {
    for (const status of [301, 302, 307, 308]) {
      it(`checks the target of a ${method} ${status} redirect`, async () => {
        let internalHits = 0;
        const internal = await gateway((_req, res) => {
          internalHits++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"data":"0x1234"}');
        });
        const redirecting = await gateway((_req, res) => {
          res.writeHead(status, { location: `${internal.url}/secret` });
          res.end();
        });
        let checks = 0;
        const request = new FetchRequest(`${redirecting.url}/x`);
        request.getUrlFunc = createCcipGetUrl({
          ...testOptions(),
          // allow the gateway, refuse the redirect target
          isAllowedAddress: () => checks++ === 0,
        });
        request.allowGzip = false;
        if (method === "POST") {
          request.body = { data: "0x1234", sender: "0x01" };
        }
        let error: any = null;
        try {
          await request.send();
        } catch (e) {
          error = e;
        } finally {
          internal.close();
          redirecting.close();
        }
        expect(String(error?.message)).to.contain("not public");
        expect(internalHits).to.equal(0);
      });
    }
  }

  it("keeps method and body when following a POST 307 to an allowed gateway", async () => {
    const seen: { method?: string; body: string } = { body: "" };
    const target = await gateway((req, res) => {
      seen.method = req.method;
      req.on("data", (c) => (seen.body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"data":"0x5678"}');
      });
    });
    const redirecting = await gateway((_req, res) => {
      res.writeHead(307, { location: `${target.url}/gw` });
      res.end();
    });
    const request = new FetchRequest(`${redirecting.url}/gw`);
    request.getUrlFunc = createCcipGetUrl(testOptions());
    request.body = { data: "0x1234", sender: "0x01" };
    const response = await request.send();
    target.close();
    redirecting.close();

    expect(response.bodyJson).to.deep.equal({ data: "0x5678" });
    expect(seen.method).to.equal("POST");
    expect(JSON.parse(seen.body)).to.deep.equal({
      data: "0x1234",
      sender: "0x01",
    });
  });

  it("checks the address of redirect targets too", async () => {
    let internalHits = 0;
    const internal = await gateway((_req, res) => {
      internalHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"0x1234"}');
    });
    const redirecting = await gateway((_req, res) => {
      res.writeHead(302, { location: `${internal.url}/secret` });
      res.end();
    });
    // both servers are on 127.0.0.1, so allow the first address that gets
    // checked (the gateway) and refuse everything after it
    let checks = 0;
    try {
      const { response, error } = await fetchWith(`${redirecting.url}/x`, {
        ...testOptions(),
        isAllowedAddress: () => checks++ === 0,
      });
      expect(response).to.equal(null);
      expect(String(error?.message)).to.contain("not public");
      expect(internalHits).to.equal(0);
    } finally {
      internal.close();
      redirecting.close();
    }
  });

  it("still follows redirects between allowed gateways", async () => {
    const target = await gateway((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"0x1234"}');
    });
    const redirecting = await gateway((_req, res) => {
      res.writeHead(301, { location: `${target.url}/moved` });
      res.end();
    });
    try {
      const { response, error } = await fetchWith(
        `${redirecting.url}/x`,
        testOptions(),
      );
      expect(error).to.equal(null);
      expect(response?.statusCode).to.equal(200);
      expect(response?.bodyJson.data).to.equal("0x1234");
    } finally {
      target.close();
      redirecting.close();
    }
  });

  it("stops a gateway that keeps the response open", async () => {
    const drip = await dripGateway();
    try {
      const started = Date.now();
      const { error } = await fetchWith(drip.url, testOptions(500));
      expect(error?.code).to.equal("TIMEOUT");
      expect(Date.now() - started).to.be.lessThan(1500);
    } finally {
      drip.close();
    }
  });

  it("asks for an uncompressed response even though ethers' clone resets allowGzip", async () => {
    // like ccip-v3.ens.xyz behind cloudflare: gzip whenever the client
    // accepts it
    let acceptEncoding: string | undefined;
    const server = await gateway((req, res) => {
      acceptEncoding = req.headers["accept-encoding"];
      const body = '{"data":"0x1234"}';
      if (/gzip/.test(acceptEncoding ?? "")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(zlib.gzipSync(body));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
      }
    });

    // fetchWith goes through FetchRequest.send(), which clones the request
    const { response, error } = await fetchWith(
      `${server.url}/gateway`,
      testOptions(),
    );
    server.close();

    expect(error).to.equal(null);
    expect(acceptEncoding).to.equal("identity");
    expect(response?.bodyJson).to.deep.equal({ data: "0x1234" });
  });

  const compressingGateway = (encoding: string, body: Buffer) =>
    gateway((_req, res) => {
      // ignores accept-encoding: identity on purpose
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": encoding,
      });
      res.end(body);
    });

  for (const [encoding, compress] of [
    ["gzip", zlib.gzipSync],
    ["x-gzip", zlib.gzipSync],
    ["br", zlib.brotliCompressSync],
    ["deflate", zlib.deflateSync],
  ] as const) {
    it(`decodes a ${encoding} response from a gateway that compresses anyway`, async () => {
      const server = await compressingGateway(
        encoding,
        compress(Buffer.from('{"data":"0xabcd"}')),
      );
      const { response, error } = await fetchWith(
        `${server.url}/gateway`,
        testOptions(),
      );
      server.close();

      expect(error).to.equal(null);
      expect(response?.bodyJson).to.deep.equal({ data: "0xabcd" });
      expect(response?.headers["content-encoding"]).to.equal(undefined);
    });
  }

  it("applies the size limit to the decoded body (decompression bomb)", async () => {
    const limit = 64 * 1024;
    const bomb = zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024, " "));
    // small on the wire, far over the limit once decoded
    expect(bomb.length).to.be.lessThan(limit);
    const server = await compressingGateway("gzip", bomb);
    const { response, error } = await fetchWith(
      `${server.url}/gateway`,
      testOptions(1000, limit),
    );
    server.close();

    expect(response).to.equal(null);
    expect(String(error?.message)).to.contain("too large");
  });

  it("refuses content encodings it doesn't decode", async () => {
    for (const encoding of ["compress", "gzip, br", "zstd"]) {
      const server = await compressingGateway(encoding, Buffer.from("{}"));
      const { response, error } = await fetchWith(
        `${server.url}/gateway`,
        testOptions(),
      );
      server.close();

      expect(response, encoding).to.equal(null);
      expect(String(error?.message), encoding).to.contain(
        "unsupported content-encoding",
      );
    }
  });

  it("stops reading a response that is too large", async () => {
    const big = await gateway((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: "0x" + "00".repeat(4096) }));
    });
    try {
      const { error } = await fetchWith(big.url, testOptions(2000, 1024));
      expect(error?.code).to.equal("BUFFER_OVERRUN");
    } finally {
      big.close();
    }
  });

  it("moves on to the next gateway when one times out", async () => {
    const drip = await dripGateway();
    const good = await gateway((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"0x1234"}');
    });
    try {
      const provider = new JsonRpcProvider("http://127.0.0.1:1", 1, {
        staticNetwork: true,
      });
      restrictCcipRead(provider, logger, testOptions(300));
      const started = Date.now();
      const result = await (provider.ccipReadFetch as any)(
        { to: "0x0000000000000000000000000000000000000001" },
        "0xabcd",
        [`${drip.url}/{sender}/{data}`, `${good.url}/{sender}/{data}`],
      );
      expect(result).to.equal("0x1234");
      expect(Date.now() - started).to.be.lessThan(1500);
    } finally {
      drip.close();
      good.close();
    }
  });

  // every request drips a byte every 100ms and never finishes
  const countingDrip = async () => {
    let hits = 0;
    const server = await gateway((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => res.write(" "), 100);
      res.on("close", () => clearInterval(timer));
    });
    return { ...server, hits: () => hits };
  };

  const fetchAll = async (options: any, urls: string[]) => {
    const provider = new JsonRpcProvider("http://127.0.0.1:1", 1, {
      staticNetwork: true,
    });
    restrictCcipRead(provider, logger, options);
    const started = Date.now();
    const error = await (provider.ccipReadFetch as any)(
      { to: "0x0000000000000000000000000000000000000001" },
      "0xabcd",
      urls,
    ).catch((e: any) => e);
    return { error, elapsed: Date.now() - started };
  };

  it("stops trying gateways when the call deadline is used up", async () => {
    const drip = await countingDrip();
    try {
      const urls = [0, 1, 2, 3].map((i) => `${drip.url}/${i}/{sender}/{data}`);
      // first gateway: its full 300ms, second: the 150ms left, then none
      const { error, elapsed } = await fetchAll(
        { ...testOptions(300), callTimeoutMs: 450 },
        urls,
      );
      expect(error?.code).to.equal("OFFCHAIN_FAULT");
      // the last request ends at the deadline; a timer firing a ms early
      // may let one more start with ~1ms left
      expect(drip.hits()).to.be.within(2, 3);
      expect(elapsed).to.be.lessThan(450 + 250);
    } finally {
      drip.close();
    }
  });

  it("defaults the call deadline to 2 x the request timeout", async () => {
    const drip = await countingDrip();
    try {
      const urls = [0, 1, 2, 3, 4].map((i) => `${drip.url}/${i}/{sender}/{data}`);
      const { error, elapsed } = await fetchAll(testOptions(300), urls);
      expect(error?.code).to.equal("OFFCHAIN_FAULT");
      // the last request ends at the deadline; a timer firing a ms early
      // may let one more start with ~1ms left
      expect(drip.hits()).to.be.within(2, 3);
      expect(elapsed).to.be.at.least(550);
      expect(elapsed).to.be.lessThan(600 + 250);
    } finally {
      drip.close();
    }
  });

  it("doesn't wait for Retry-After on a 429", async () => {
    let hits = 0;
    const busy = await gateway((_req, res) => {
      hits++;
      res.writeHead(429, { "retry-after": "60000" });
      res.end();
    });
    try {
      const provider = new JsonRpcProvider("http://127.0.0.1:1", 1, {
        staticNetwork: true,
      });
      restrictCcipRead(provider, logger, testOptions(300));
      const started = Date.now();
      const error = await (provider.ccipReadFetch as any)(
        { to: "0x0000000000000000000000000000000000000001" },
        "0xabcd",
        [`${busy.url}/{sender}/{data}`],
      ).catch((e: any) => e);
      expect(error?.code).to.equal("OFFCHAIN_FAULT");
      expect(hits).to.equal(1);
      expect(Date.now() - started).to.be.lessThan(1500);
    } finally {
      busy.close();
    }
  });

  it(`tries at most ${MAX_CCIP_URLS} gateway urls`, async () => {
    let hits = 0;
    const failing = await gateway((_req, res) => {
      hits++;
      res.writeHead(500);
      res.end();
    });
    try {
      const provider = new JsonRpcProvider("http://127.0.0.1:1", 1, {
        staticNetwork: true,
      });
      restrictCcipRead(provider, logger, testOptions(300));
      const urls = Array.from(
        { length: MAX_CCIP_URLS + 3 },
        (_, i) => `${failing.url}/${i}/{sender}/{data}`,
      );
      const error = await (provider.ccipReadFetch as any)(
        { to: "0x0000000000000000000000000000000000000001" },
        "0xabcd",
        urls,
      ).catch((e: any) => e);
      expect(error?.code).to.equal("OFFCHAIN_FAULT");
      expect(hits).to.equal(MAX_CCIP_URLS);
    } finally {
      failing.close();
    }
  });
});

describe("CCIP-read rounds", () => {
  const resolver = "0x0000000000000000000000000000000000001234";
  const callback = "0xdeadbeef";
  const answer = "0x" + "00".repeat(31) + "2a";
  const offchainLookup = new Interface([
    "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
  ]);

  // JSON-RPC server whose eth_call reverts with OffchainLookup, like a
  // resolver contract a name owner controls. The callback call reverts with
  // another OffchainLookup while chain(callbacks so far) is true.
  const rpcServer = (gatewayUrl: string, chain: (callbacks: number) => boolean) => {
    let callbacks = 0;
    return gateway((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const replies = ([] as any[]).concat(parsed).map(({ id, method, params }) => {
          if (method !== "eth_call") {
            return { jsonrpc: "2.0", id, result: "0x1" };
          }
          const isCallback = params[0].data.startsWith(callback);
          if (isCallback && !chain(++callbacks)) {
            return { jsonrpc: "2.0", id, result: answer };
          }
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: 3,
              message: "execution reverted",
              data: offchainLookup.encodeErrorResult("OffchainLookup", [
                resolver,
                [`${gatewayUrl}/{sender}/{data}.json`],
                "0x",
                callback,
                "0x",
              ]),
            },
          };
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      });
    });
  };

  const run = async (
    chain: (callbacks: number) => boolean,
    { delayMs = 0, options = testOptions(300) as any } = {},
  ) => {
    let hits = 0;
    const gw = await gateway((_req, res) => {
      hits++;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"data":"0x"}');
      }, delayMs);
    });
    const rpc = await rpcServer(gw.url, chain);
    try {
      const provider = new JsonRpcProvider(rpc.url, 1, { staticNetwork: true });
      restrictCcipRead(provider, logger, options);
      const result = await provider
        .call({ to: resolver, data: "0x12345678", enableCcipRead: true })
        .catch((e: any) => e);
      return { result, hits };
    } finally {
      gw.close();
      rpc.close();
    }
  };

  it(`allows a resolver ${MAX_CCIP_ROUNDS} rounds`, async () => {
    const { result, hits } = await run((n) => n < MAX_CCIP_ROUNDS);
    expect(result).to.equal(answer);
    expect(hits).to.equal(MAX_CCIP_ROUNDS);
  });

  it(`stops a resolver that chains more than ${MAX_CCIP_ROUNDS} rounds`, async () => {
    const { result, hits } = await run(() => true);
    expect(result?.code).to.equal("OFFCHAIN_FAULT");
    expect(result?.reason).to.equal("TOO_MANY_REDIRECTS");
    expect(hits).to.equal(MAX_CCIP_ROUNDS);
  });

  // two rounds, each gateway answer takes 200ms: fits a per-round deadline
  // of 300ms, not a 300ms deadline shared by the whole call
  const twoSlowRounds = (callTimeoutMs: number) =>
    run((n) => n < 2, {
      delayMs: 200,
      options: { ...testOptions(300), callTimeoutMs },
    });

  it("shares one deadline between the rounds of a call", async () => {
    const { result, hits } = await twoSlowRounds(300);
    expect(result?.code).to.equal("OFFCHAIN_FAULT");
    expect(hits).to.equal(2);
  });

  it("finishes the same two rounds with enough call budget (control)", async () => {
    const { result, hits } = await twoSlowRounds(1000);
    expect(result).to.equal(answer);
    expect(hits).to.equal(2);
  });
});

describe("CCIP-read url restrictions", () => {
  it("treats private, loopback and link-local addresses as non public", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:7f00:1",
      // ipv4-compatible ::127.0.0.1, as new URL() normalizes it
      "::7f00:1",
      "::",
      // nat64 well-known and local-use (64:ff9b:1::/48) prefixes, here
      // embedding 10.0.0.1
      "64:ff9b::a00:1",
      "64:ff9b:1::a00:1",
      "64:ff9b:1:ffff::1",
      // deprecated site-local
      "fec0::1",
      "feff::1",
      // teredo and 6to4 (2002:0a00:0001:: embeds 10.0.0.1)
      "2001::1",
      "2002:a00:1::1",
    ]) {
      expect(isPublicAddress(ip), ip).to.equal(false);
    }
    for (const ip of [
      "1.1.1.1",
      "2606:4700:4700::1111",
      // just outside the blocked 2001::/32 and 64:ff9b:1::/48
      "2001:4860:4860::8888",
      "64:ff9b:2::1",
    ]) {
      expect(isPublicAddress(ip), ip).to.equal(true);
    }
  });

  it("only allows https urls pointing at public addresses", () => {
    expect(isAllowedCcipUrl("https://1.1.1.1/{sender}/{data}")).to.equal(true);
    for (const url of [
      "http://1.1.1.1/{sender}/{data}",
      "https://127.0.0.1/{sender}/{data}",
      "https://[::1]/x",
      "https://[::127.0.0.1]/x",
      "https://169.254.169.254/x",
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(isAllowedCcipUrl(url), url).to.equal(false);
    }
  });

  it("leaves hostnames to the check at connect time", async () => {
    // no DNS lookup up front, the name is only resolved when connecting
    expect(isAllowedCcipUrl("https://localhost/x")).to.equal(true);
    let caught: any = null;
    try {
      await createCcipGetUrl(defaultCcipFetchOptions)(
        new FetchRequest("https://localhost/x"),
      );
    } catch (e) {
      caught = e;
    }
    expect(String(caught?.message)).to.contain("not public");
  });
});

describe("EnsService CCIP-read", () => {
  let server: http.Server;
  let port: number;
  let hits = 0;

  before((done) => {
    server = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"0x"}');
    });
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      done();
    });
  });

  after(() => {
    server.close();
  });

  it("does not send gateway requests to a local address", async () => {
    const config: any = {
      getConfigEthereumBackend: () => ({
        getBackend: () => "http://127.0.0.1:1",
        getChainId: () => 1,
      }),
    };
    const ens = new EnsService(config, {} as any, logger);
    // same as dependencies/services.ts does for the production binding
    restrictFallbackProviderCcipRead(ens.provider, logger);
    const tx = { to: "0x0000000000000000000000000000000000000001" };

    hits = 0;
    const get = await ens.provider.ccipReadFetch(tx as any, "0x1234", [
      `http://127.0.0.1:${port}/{sender}/{data}.json`,
    ]);
    const post = await ens.provider.ccipReadFetch(tx as any, "0x1234", [
      `http://127.0.0.1:${port}/gateway`,
    ]);

    expect(hits).to.equal(0);
    expect(get).to.equal(null);
    expect(post).to.equal(null);
  });
});
