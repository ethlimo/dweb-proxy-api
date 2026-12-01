import { describe, it } from "mocha";
import { expect } from "chai";
import * as z from "zod";
import RedisMock from "ioredis-mock";
import { createRequest, createResponse } from "node-mocks-http";
import { InflightLookups } from "dweb-api-cache/inflight";
import {
  AbstractRedisClient,
  LocallyCachedRedisCacheService,
  MemoryCacheFactory,
  SharedLookupCacheService,
  TestLaggyRedisClientProxy,
  TestRedisClient,
} from "dweb-api-cache";
import type { ILoggerService } from "dweb-api-types/logger";
import type { INamedMemoryCache } from "dweb-api-types/cache";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";
import { Server } from "../server/index.js";
import { TestConfigurationService } from "../configuration/index.js";

const request = { trace_id: "TEST_TRACE_ID" };
const env = EnvironmentConfiguration.Development;

// A promise the test resolves or rejects by hand, so it decides when the
// lookup finishes instead of guessing with timers.
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error }),
  );

// Each call gets the next of the given attempts, so a test can make the
// first lookup fail and the retry succeed.
function scriptedLookup<T>(...attempts: Array<() => Promise<T>>) {
  const lookup = () => {
    const attempt = attempts[lookup.calls] ?? attempts[attempts.length - 1]!;
    lookup.calls++;
    return attempt();
  };
  lookup.calls = 0;
  return lookup;
}

const failsAtOnce = (message: string) =>
  scriptedLookup<string>(async () => {
    throw new Error(message);
  });

const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as ILoggerService;

// lets everything that is already queued (promise callbacks, the awaits
// inside memoize) run before the test goes on
const flush = () => new Promise((r) => setImmediate(r));

describe("InflightLookups", function () {
  it("runs one lookup for concurrent callers of the same key", async function () {
    const inflight = new InflightLookups(5000);
    const pending = deferred<{ codec: string }>();
    const lookup = scriptedLookup(() => pending.promise);

    const first = inflight.run("vitalik.eth", lookup, structuredClone);
    const others = Array.from({ length: 3 }, () =>
      inflight.run("vitalik.eth", lookup, structuredClone),
    );
    const original = { codec: "ipfs://bafy" };
    pending.resolve(original);

    expect(await first).to.equal(original);
    for (const value of await Promise.all(others)) {
      expect(value).to.deep.equal(original);
      // everyone gets their own copy, like a memory cache hit
      expect(value).to.not.equal(original);
    }
    expect(lookup.calls).to.equal(1);
    expect(inflight.size).to.equal(0);
  });

  it("keeps different keys apart", async function () {
    const inflight = new InflightLookups(5000);
    const seen: string[] = [];
    const lookup = (name: string) => async () => {
      seen.push(name);
      return name;
    };

    const [a, b] = await Promise.all([
      inflight.run("a.eth", lookup("a.eth")),
      inflight.run("b.eth", lookup("b.eth")),
    ]);

    expect([a, b]).to.deep.equal(["a.eth", "b.eth"]);
    expect(seen).to.deep.equal(["a.eth", "b.eth"]);
  });

  it("lets the ones that joined a failed lookup try once more, together", async function () {
    const inflight = new InflightLookups(5000);
    const first = deferred<string>();
    const lookup = scriptedLookup(
      () => first.promise,
      async () => "bafy",
    );

    const started = settle(inflight.run("flaky.eth", lookup));
    const joined = Array.from({ length: 3 }, () =>
      settle(inflight.run("flaky.eth", lookup)),
    );
    first.reject(new Error("connection reset"));

    // the one that made the failed attempt sees its error, like before
    const own = await started;
    expect(own.ok).to.equal(false);
    expect((own as { error: Error }).error.message).to.equal(
      "connection reset",
    );
    for (const result of await Promise.all(joined)) {
      expect(result).to.deep.equal({ ok: true, value: "bafy" });
    }
    // one retry for all three, not one each
    expect(lookup.calls).to.equal(2);
    expect(inflight.size).to.equal(0);
  });

  it("retries with the lookup of the first caller that joined", async function () {
    // matters for the logs: the retry runs with that request's context,
    // not with the one of the request whose attempt failed
    const inflight = new InflightLookups(5000);
    const failed = failsAtOnce("connection reset");
    const second = scriptedLookup(async () => "from req-2");
    const third = scriptedLookup(async () => "from req-3");

    const results = await Promise.all([
      settle(inflight.run("flaky.eth", failed)),
      settle(inflight.run("flaky.eth", second)),
      settle(inflight.run("flaky.eth", third)),
    ]);

    expect(results.map((r) => r.ok)).to.deep.equal([false, true, true]);
    expect(
      results.slice(1).map((r) => (r as { value: string }).value),
    ).to.deep.equal(["from req-2", "from req-2"]);
    expect([failed.calls, second.calls, third.calls]).to.deep.equal([1, 1, 0]);
  });

  it("gives everyone the error when the retry fails too", async function () {
    const inflight = new InflightLookups(5000);
    const lookup = failsAtOnce("rpc is down");

    const results = await Promise.all(
      Array.from({ length: 4 }, () => settle(inflight.run("down.eth", lookup))),
    );

    for (const result of results) {
      expect(result.ok).to.equal(false);
      expect((result as { error: Error }).error.message).to.equal(
        "rpc is down",
      );
    }
    expect(lookup.calls).to.equal(2);
    expect(inflight.size).to.equal(0);

    // nothing is kept, the next caller starts over
    expect(await inflight.run("down.eth", async () => "back")).to.equal("back");
  });

  it("keeps a backend that is down at two lookups per burst of requests", async function () {
    const inflight = new InflightLookups(5000);
    const lookup = failsAtOnce("connection refused");
    const burst = () =>
      Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          settle(inflight.run("down.eth", lookup)),
        ),
      );

    expect((await burst()).every((r) => !r.ok)).to.equal(true);
    expect(lookup.calls).to.equal(2);
    expect((await burst()).every((r) => !r.ok)).to.equal(true);
    expect(lookup.calls).to.equal(4);
  });

  it("doesn't retry a lookup that failed after maxJoinMs", async function () {
    let now = 0;
    const inflight = new InflightLookups(5000, () => now);
    const timingOut = deferred<string>();
    const lookup = scriptedLookup(
      () => timingOut.promise,
      async () => "bafy",
    );

    const results = Array.from({ length: 3 }, () =>
      settle(inflight.run("timeout.eth", lookup)),
    );
    now = 5000;
    timingOut.reject(new Error("timeout"));

    for (const result of await Promise.all(results)) {
      expect(result.ok).to.equal(false);
    }
    expect(lookup.calls).to.equal(1);
    expect(inflight.size).to.equal(0);
  });

  it("only shares a lookup while it runs", async function () {
    const inflight = new InflightLookups(5000);
    let lookups = 0;
    const lookup = async () => ++lookups;

    expect(await inflight.run("x.eth", lookup)).to.equal(1);
    expect(await inflight.run("x.eth", lookup)).to.equal(2);
  });

  it("doesn't join a lookup older than maxJoinMs", async function () {
    let now = 0;
    const inflight = new InflightLookups(5000, () => now);
    const stuck = deferred<string>();
    const notCalled = async () => "not called";

    const first = inflight.run("slow.eth", () => stuck.promise);
    now = 4999;
    const joined = inflight.run("slow.eth", notCalled);
    now = 5000;
    const fresh = deferred<string>();
    const second = inflight.run("slow.eth", () => fresh.promise);
    now = 5001;
    const joinedSecond = inflight.run("slow.eth", notCalled);

    // the old lookup finishing must not drop the newer one from the map
    stuck.resolve("old");
    expect(await first).to.equal("old");
    expect(await joined).to.equal("old");
    expect(inflight.size).to.equal(1);

    fresh.resolve("new");
    expect(await second).to.equal("new");
    expect(await joinedSecond).to.equal("new");
    expect(inflight.size).to.equal(0);
  });

  it("forgets lookups that never settle", async function () {
    let now = 0;
    const inflight = new InflightLookups(5000, () => now);
    const hung = () => new Promise<string>(() => {});

    // a hanging backend, every name asked for once
    for (let i = 0; i < 100; i++) {
      void inflight.run(`hung${i}.eth`, hung);
      now += 10;
    }
    expect(inflight.size).to.equal(100);

    // still joinable, still kept
    now = 4999;
    void inflight.run("other.eth", hung);
    expect(inflight.size).to.equal(101);

    // once nobody can join them, the next lookup drops them
    now = 10_000;
    const pending = deferred<string>();
    const fresh = inflight.run("fresh.eth", () => pending.promise);
    expect(inflight.size).to.equal(1);
    expect(inflight.joinable("fresh.eth")).to.equal(true);

    pending.resolve("bafy");
    expect(await fresh).to.equal("bafy");
    expect(inflight.size).to.equal(0);
  });

  it("handles a lookup that throws before returning a promise", async function () {
    const inflight = new InflightLookups(5000);
    const result = await settle(
      inflight.run("sync.eth", () => {
        throw new Error("bad input");
      }),
    );

    expect(result.ok).to.equal(false);
    expect(inflight.size).to.equal(0);
  });

  it("tells whether a caller would join a running lookup", async function () {
    let now = 0;
    const inflight = new InflightLookups(5000, () => now);
    const pending = deferred<string>();

    expect(inflight.joinable("k.eth")).to.equal(false);
    const running = inflight.run("k.eth", () => pending.promise);
    expect(inflight.joinable("k.eth")).to.equal(true);
    now = 5000;
    expect(inflight.joinable("k.eth")).to.equal(false);

    pending.resolve("bafy");
    await running;
    now = 0;
    expect(inflight.joinable("k.eth")).to.equal(false);
  });

  it("leaves no unhandled rejections behind", async function () {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const inflight = new InflightLookups(5000);
      // alone, with joiners and a failing retry, and a synchronous throw;
      // every caller handles its own promise, nothing else may be left
      await settle(inflight.run("a.eth", failsAtOnce("down")));
      const lookup = failsAtOnce("down");
      await Promise.all(
        Array.from({ length: 3 }, () => settle(inflight.run("b.eth", lookup))),
      );
      await settle(
        inflight.run("c.eth", () => {
          throw new Error("sync");
        }),
      );
      await flush();
      await flush();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).to.deep.equal([]);
  });
});

describe("cache memoize with concurrent misses", function () {
  it("calls the wrapped function once and caches the result", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const pending = deferred<string>();
    const lookup = scriptedLookup(() => pending.promise);

    const results = Array.from({ length: 50 }, () =>
      cache.memoize(request, lookup, z.string(), "test", "concurrent.eth"),
    );
    pending.resolve("bafy");

    expect(new Set(await Promise.all(results))).to.deep.equal(
      new Set(["bafy"]),
    );
    expect(lookup.calls).to.equal(1);
    expect(
      await cache.memoize(
        request,
        lookup,
        z.string(),
        "test",
        "concurrent.eth",
      ),
    ).to.equal("bafy");
    expect(lookup.calls).to.equal(1);
  });

  it("recovers from one failed attempt without failing the requests that joined it", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const first = deferred<string>();
    const lookup = scriptedLookup(
      () => first.promise,
      async () => "bafy",
    );

    const results = Array.from({ length: 10 }, () =>
      settle(cache.memoize(request, lookup, z.string(), "test", "flaky.eth")),
    );
    first.reject(new Error("connection reset"));

    const settled = await Promise.all(results);
    expect(settled.filter((r) => !r.ok)).to.have.length(1);
    expect(settled.filter((r) => r.ok)).to.have.length(9);
    expect(lookup.calls).to.equal(2);
  });

  it("calls a failing function twice in total and tries again on the next request", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const lookup = failsAtOnce("rpc is down");

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        settle(cache.memoize(request, lookup, z.string(), "test", "down.eth")),
      ),
    );

    expect(results.every((r) => !r.ok)).to.equal(true);
    expect(lookup.calls).to.equal(2);

    const ok = async () => "bafy";
    expect(
      await cache.memoize(request, ok, z.string(), "test", "down.eth"),
    ).to.equal("bafy");
  });

  it("shares a lookup that returns null", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const pending = deferred<null>();
    const lookup = scriptedLookup(() => pending.promise);

    const results = Array.from({ length: 10 }, () =>
      cache.memoize(request, lookup, z.null(), "test", "no-record.eth"),
    );
    pending.resolve(null);

    expect(await Promise.all(results)).to.deep.equal(Array(10).fill(null));
    expect(lookup.calls).to.equal(1);
  });

  it("shares the lookup when redis is down too", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const redis = (await services.redisClient.getBinding(
      env,
    )) as TestRedisClient;
    redis.setProxy(
      new TestLaggyRedisClientProxy(
        await services.configuration.getBinding(env),
      ),
    );
    const cache = await services.cacheService.getBinding(env);
    const lookup = scriptedLookup(async () => "bafy");

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        cache.memoize(request, lookup, z.string(), "test", "redis-down.eth"),
      ),
    );

    expect(new Set(results)).to.deep.equal(new Set(["bafy"]));
    expect(lookup.calls).to.equal(1);
  });

  it("falls back to the function when the memory cache fails, as before", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const configuration = await services.configuration.getBinding(env);
    const brokenMemory = {
      get: async () => {
        throw new Error("memory cache broken");
      },
      put: async () => {},
      getTtl: async () => undefined,
      getServiceName: () => "broken",
    } as unknown as INamedMemoryCache;
    const cache = new LocallyCachedRedisCacheService(
      quietLogger,
      await services.redisClient.getBinding(env),
      () => brokenMemory,
      configuration,
    );
    const lookup = scriptedLookup(async () => "bafy");

    expect(
      await cache.memoize(request, lookup, z.string(), "test", "broken.eth"),
    ).to.equal("bafy");
    expect(lookup.calls).to.equal(1);
  });

  it("does one lookup per process when processes share redis", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const configuration = await services.configuration.getBinding(env);
    class SharedRedis extends AbstractRedisClient {}
    const redisMock = new RedisMock();
    await redisMock.flushall();
    // each process gets its own memory cache and coalescing, redis is shared
    const newProcess = () => {
      const memory = new MemoryCacheFactory();
      return new SharedLookupCacheService(
        configuration,
        quietLogger,
        new LocallyCachedRedisCacheService(
          quietLogger,
          new SharedRedis(redisMock, configuration),
          (name) =>
            memory.createNamedMemoryCacheFactory(
              name,
              quietLogger,
              configuration,
            ),
          configuration,
        ),
      );
    };
    const pending = deferred<string>();
    const lookup = scriptedLookup(() => pending.promise);

    const [first, second] = [newProcess(), newProcess()];
    const results = [first, second].flatMap((cache) =>
      Array.from({ length: 10 }, () =>
        cache.memoize(request, lookup, z.string(), "test", "shared.eth"),
      ),
    );
    await flush();
    pending.resolve("bafy");

    expect(new Set(await Promise.all(results))).to.deep.equal(
      new Set(["bafy"]),
    );
    expect(lookup.calls).to.equal(2);
    // a third process finds it in redis
    expect(
      await newProcess().memoize(
        request,
        lookup,
        z.string(),
        "test",
        "shared.eth",
      ),
    ).to.equal("bafy");
    expect(lookup.calls).to.equal(2);
  });

  it("gives the requests that joined their own copy of the value", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const schema = z.object({ codec: z.string(), tags: z.array(z.string()) });
    const pending = deferred<z.infer<typeof schema>>();
    const lookup = scriptedLookup(() => pending.promise);

    const [first, second, third] = Array.from({ length: 3 }, () =>
      cache.memoize(request, lookup, schema, "test", "copies.eth"),
    );
    const original = { codec: "ipfs", tags: ["a"] };
    pending.resolve(original);

    const [a, b, c] = await Promise.all([first, second, third]);
    expect(a).to.equal(original);
    for (const joined of [b, c]) {
      expect(joined).to.deep.equal(original);
      expect(joined).to.not.equal(original);
      expect(joined.tags).to.not.equal(original.tags);
    }
    expect(b).to.not.equal(c);
    expect(lookup.calls).to.equal(1);
  });

  it("passes a value the schema rejects on as is instead of failing", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const pending = deferred<string>();
    const lookup = scriptedLookup(() => pending.promise);

    const results = Array.from({ length: 3 }, () =>
      cache.memoize(request, lookup, z.string(), "test", "odd.eth"),
    );
    pending.resolve(42 as unknown as string);

    expect(await Promise.all(results)).to.deep.equal([42, 42, 42]);
    expect(lookup.calls).to.equal(1);
  });

  it("doesn't share lookups between prefix and key pairs that join the same", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const cache = await services.cacheService.getBinding(env);
    const one = deferred<string>();
    const other = deferred<string>();
    const first = scriptedLookup(() => one.promise);
    const second = scriptedLookup(() => other.promise);

    const a = cache.memoize(request, first, z.string(), "x/y", "z.eth");
    const b = cache.memoize(request, second, z.string(), "x", "y/z.eth");
    one.resolve("from x/y");
    other.resolve("from x");

    expect([await a, await b]).to.deep.equal(["from x/y", "from x"]);
    expect([first.calls, second.calls]).to.deep.equal([1, 1]);
  });

  it("logs when a request waits for a running lookup", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const configuration = await services.configuration.getBinding(env);
    const debugLines: Array<{ message: string; context: unknown }> = [];
    const logger = {
      ...quietLogger,
      debug: (message: string, meta: { context?: unknown }) =>
        debugLines.push({ message, context: meta.context }),
    } as unknown as ILoggerService;
    const memory = new MemoryCacheFactory();
    const cache = new SharedLookupCacheService(
      configuration,
      logger,
      new LocallyCachedRedisCacheService(
        logger,
        await services.redisClient.getBinding(env),
        (name) =>
          memory.createNamedMemoryCacheFactory(name, logger, configuration),
        configuration,
      ),
    );
    const pending = deferred<string>();
    const lookup = () => pending.promise;

    const first = cache.memoize(
      { trace_id: "first" },
      lookup,
      z.string(),
      "test",
      "traced.eth",
    );
    const second = cache.memoize(
      { trace_id: "second" },
      lookup,
      z.string(),
      "test",
      "traced.eth",
    );
    pending.resolve("bafy");
    await Promise.all([first, second]);

    const waiting = debugLines.filter(
      (l) => l.message === "waiting for a lookup that is already running",
    );
    expect(waiting).to.deep.equal([
      {
        message: "waiting for a lookup that is already running",
        context: { dbPrefix: "test", key: "traced.eth" },
      },
    ]);
  });
});

describe("concurrent requests through the services", function () {
  const contenthash = {
    _tag: "DecodedCodecString" as const,
    codec: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
  };

  // dev bindings with a contenthash lookup the test counts and finishes
  async function servicesWithSlowEns() {
    const services = await createApplicationConfigurationBindingsManager();
    const configuration = (await services.configuration.getBinding(
      env,
    )) as TestConfigurationService;
    configuration.set((c) => {
      c.ens.socialsEndpointEnabled = false;
    });
    const pending = deferred<typeof contenthash>();
    const ens = await services.ensService.getBinding(env);
    const ensLookups = { count: 0 };
    ens.getContentHash = async () => {
      ensLookups.count++;
      return pending.promise;
    };
    return { services, configuration, pending, ensLookups };
  }

  it("resolves a name once for concurrent resolveEns calls", async function () {
    const { services, pending, ensLookups } = await servicesWithSlowEns();
    const resolver = await services.ensResolver.getBinding(env);

    const results = Array.from({ length: 30 }, () =>
      resolver.resolveEns(request, "popular.eth"),
    );
    await flush();
    pending.resolve(contenthash);
    const resolved = await Promise.all(results);

    expect(ensLookups.count).to.equal(1);
    for (const r of resolved) {
      expect(r).to.deep.equal(resolved[0]);
    }
    // no two requests hold the same object
    expect(new Set(resolved).size).to.equal(30);
  });

  it("asks the domains api once per domain for concurrent blacklist checks", async function () {
    const services = await createApplicationConfigurationBindingsManager();
    const superagent = await services.domainQuerySuperagent.getBinding(env);
    const original = superagent.query.bind(superagent);
    const asked: string[] = [];
    superagent.query = async (domain: string) => {
      asked.push(domain);
      await flush();
      return original(domain);
    };
    const domainQuery = await services.domainQuery.getBinding(env);

    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        domainQuery.checkBlacklist(request, "popular.eth"),
      ),
    );

    expect(new Set(results)).to.deep.equal(new Set([false]));
    expect([...asked].sort()).to.deep.equal(["eth", "popular.eth"]);
  });

  it("serves concurrent proxy requests for one name with one ens lookup", async function () {
    const { services, configuration, pending, ensLookups } =
      await servicesWithSlowEns();
    const server = new Server(
      configuration,
      await services.logger.getBinding(env),
      await services.domainQuery.getBinding(env),
      await services.ensResolver.getBinding(env),
      await services.arweaveResolver.getBinding(env),
      await services.dnsQuery.getBinding(env),
      await services.domainRateLimit.getBinding(env),
      await services.hostnameSubstitution.getBinding(env),
      null,
    );
    const hit = async () => {
      const res = createResponse();
      await server.proxyServer(
        createRequest({ method: "GET", headers: { host: "popular.eth" } }),
        res,
      );
      return { status: res.statusCode, headers: res.getHeaders() };
    };

    const responses = Array.from({ length: 30 }, hit);
    // the blacklist check runs before the ens lookup, let all of them get
    // to the point where they wait for it
    for (let i = 0; i < 20; i++) await flush();
    pending.resolve(contenthash);
    const done = await Promise.all(responses);

    expect(ensLookups.count).to.equal(1);
    expect(new Set(done.map((r) => r.status))).to.deep.equal(new Set([200]));
    for (const r of done) {
      expect(r.headers).to.deep.equal(done[0]!.headers);
    }
  });
});
