import { describe, it, before, beforeEach, afterEach } from "mocha";
import { expect } from "chai";
import sinon from "sinon";
import cluster from "node:cluster";
import { runClustered } from "./cluster.js";
import {
  CLUSTER_CLIENT_RATE_KEY_ENV,
  defaultClientRateKey,
} from "./clientRateLimit.js";
import {
  TestConfigurationService,
  parseNonNegativeInteger,
  parsePositiveInt,
  parsePositiveInteger,
  parseTcpPort,
} from "../configuration/index.js";
import { Server } from "./index.js";
import { DataUrlProxy } from "./DataUrlProxy.js";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";
import type { Server as NodeHttpServer } from "http";

describe("parsePositiveInt", function () {
  it("returns the parsed value for a valid positive integer string", function () {
    expect(parsePositiveInt("4", 1)).to.equal(4);
    expect(parsePositiveInt("300", 100)).to.equal(300);
  });

  it("returns the fallback for undefined (missing env var)", function () {
    expect(parsePositiveInt(undefined, 42)).to.equal(42);
  });

  it("returns the fallback for an empty string", function () {
    expect(parsePositiveInt("", 42)).to.equal(42);
  });

  it("returns the fallback for a non-numeric string", function () {
    expect(parsePositiveInt("abc", 10)).to.equal(10);
    expect(parsePositiveInt("not-a-number", 5)).to.equal(5);
  });

  it("returns the fallback for zero", function () {
    expect(parsePositiveInt("0", 8)).to.equal(8);
  });

  it("returns the fallback for negative values", function () {
    expect(parsePositiveInt("-1", 8)).to.equal(8);
    expect(parsePositiveInt("-100", 8)).to.equal(8);
  });

  it("returns the fallback for floating-point strings that truncate to 0", function () {
    expect(parsePositiveInt("0.9", 7)).to.equal(7);
  });

  it("accepts floating-point strings that truncate to a positive integer", function () {
    // parseInt("2.9") === 2, which is >= 1
    expect(parsePositiveInt("2.9", 7)).to.equal(2);
  });
});

describe("strict integer configuration", function () {
  it("parses complete positive integer strings", function () {
    expect(parsePositiveInteger("300", 100)).to.equal(300);
    expect(parsePositiveInteger(" 300 ", 100)).to.equal(300);
  });

  it("uses the fallback for fractional, trailing, or unsafe values", function () {
    expect(parsePositiveInteger("1.5", 5000)).to.equal(5000);
    expect(parsePositiveInteger("60junk", 60)).to.equal(60);
    expect(parsePositiveInteger("9007199254740992", 60)).to.equal(60);
  });

  it("accepts a non-negative limit and rejects invalid values", function () {
    expect(parseNonNegativeInteger("LIMIT", undefined, 0)).to.equal(0);
    expect(parseNonNegativeInteger("LIMIT", "0", 10)).to.equal(0);
    expect(parseNonNegativeInteger("LIMIT", "25", 0)).to.equal(25);
    expect(() => parseNonNegativeInteger("LIMIT", "-1", 0)).to.throw(
      "LIMIT must be a non-negative integer",
    );
    expect(() => parseNonNegativeInteger("LIMIT", "Infinity", 0)).to.throw(
      "LIMIT must be a non-negative integer",
    );
  });
});

describe("parseTcpPort", function () {
  it("accepts the valid TCP port range", function () {
    expect(parseTcpPort("1", 0)).to.equal(1);
    expect(parseTcpPort("65535", 0)).to.equal(65_535);
  });

  it("returns the fallback for malformed or out-of-range values", function () {
    expect(parseTcpPort("0", 0)).to.equal(0);
    expect(parseTcpPort("9090junk", 0)).to.equal(0);
    expect(parseTcpPort("65536", 0)).to.equal(0);
    expect(parseTcpPort("99999", 1234)).to.equal(1234);
  });
});

describe("cluster startup", function () {
  const openServers: NodeHttpServer[] = [];

  afterEach(function (done) {
    let pending = openServers.length;
    if (pending === 0) return done();
    for (const server of openServers.splice(0)) {
      server.close(() => {
        pending--;
        if (pending === 0) done();
      });
    }
  });

  describe("cluster config plumbing", function () {
    it("getClusterConfig() returns a well-formed config with numeric values", function () {
      const config = new TestConfigurationService();
      const clusterConfig = config.getClusterConfig();

      expect(clusterConfig.getWorkers()).to.be.a("number");
      expect(clusterConfig.getMaxInflight()).to.be.a("number");
      expect(clusterConfig.getMaxLagMs()).to.be.a("number");
      expect(clusterConfig.getOverloadGraceMs()).to.be.a("number");
      expect(clusterConfig.getNoHeartbeatMs()).to.be.a("number");
      expect(clusterConfig.getCatastrophicRestarts()).to.be.a("number");
      expect(clusterConfig.getCatastrophicWindowMs()).to.be.a("number");
      // Sanity-check that the values are positive
      expect(clusterConfig.getMaxInflight()).to.be.greaterThan(0);
      expect(clusterConfig.getNoHeartbeatMs()).to.be.greaterThan(0);
    });

    it("getClusterConfig() reflects custom values set via TestConfigurationService.set()", function () {
      const config = new TestConfigurationService();
      config.set((c) => {
        c.cluster.workers = 8;
        c.cluster.maxInflight = 42;
        c.cluster.maxLagMs = 500;
        c.cluster.overloadGraceMs = 12000;
        c.cluster.noHeartbeatMs = 9999;
        c.cluster.catastrophicRestarts = 5;
        c.cluster.catastrophicWindowMs = 60000;
      });
      const clusterConfig = config.getClusterConfig();

      expect(clusterConfig.getWorkers()).to.equal(8);
      expect(clusterConfig.getMaxInflight()).to.equal(42);
      expect(clusterConfig.getMaxLagMs()).to.equal(500);
      expect(clusterConfig.getOverloadGraceMs()).to.equal(12000);
      expect(clusterConfig.getNoHeartbeatMs()).to.equal(9999);
      expect(clusterConfig.getCatastrophicRestarts()).to.equal(5);
      expect(clusterConfig.getCatastrophicWindowMs()).to.equal(60000);
    });
  });

  describe("runClustered in the primary process", function () {
    let originalSigintListeners: Function[] | undefined;
    let originalSigtermListeners: Function[] | undefined;
    let originalClusterExitListeners: Function[] | undefined;
    let sandbox: sinon.SinonSandbox;
    let clusterCleanup: (() => void) | undefined;

    before(function () {
      // Cluster workers inherit the mocha process; skip these tests when
      // running inside a worker to prevent recursive cluster-fork loops.
      if (!cluster.isPrimary) {
        this.skip();
        return;
      }

      // Snapshot existing listeners so we can restore them after each test.
      originalSigintListeners = process.listeners("SIGINT");
      originalSigtermListeners = process.listeners("SIGTERM");
      originalClusterExitListeners = cluster.listeners("exit");
    });

    beforeEach(function () {
      if (!cluster.isPrimary) return;

      sandbox = sinon.createSandbox();
      clusterCleanup = undefined;

      // Stub cluster.fork so tests that use workers > 1 never spawn real
      // child processes.  A real fork would re-run the mocha entrypoint
      // (and potentially the full test suite) in every worker, making the
      // suite slow/flaky.  The fake worker satisfies every property that
      // runClustered's primary-process code accesses.
      let nextId = 1;
      sandbox.stub(cluster, "fork").callsFake(() => {
        const id = nextId++;
        return {
          id,
          on: sinon.stub().returnsThis(),
          kill: sinon.stub(),
          disconnect: sinon.stub(),
          removeAllListeners: sinon.stub(),
          process: { kill: sinon.stub() },
        } as unknown as ReturnType<typeof cluster.fork>;
      });
    });

    afterEach(async function () {
      if (!cluster.isPrimary) return;

      // Flush pending microtasks so that runWorker's async setup (beat
      // interval, lag monitor, process listeners) has a chance to register
      // its cleanup callbacks before we invoke them.  runWorker's only async
      // boundary is `await Promise.resolve(start(registerServer))`, which
      // resolves in a single microtask tick; setImmediate fires after all
      // pending microtasks are drained, so cleanups are guaranteed to be
      // populated by the time the callback runs.
      await new Promise<void>((resolve) => setImmediate(resolve));

      clusterCleanup?.();
      clusterCleanup = undefined;

      // Restore all sinon stubs (including the cluster.fork stub).
      sandbox?.restore();

      // Restore original signal and cluster listeners to avoid leaks.
      if (originalSigintListeners) {
        process.removeAllListeners("SIGINT");
        for (const listener of originalSigintListeners) {
          process.on("SIGINT", listener as any);
        }
      }

      if (originalSigtermListeners) {
        process.removeAllListeners("SIGTERM");
        for (const listener of originalSigtermListeners) {
          process.on("SIGTERM", listener as any);
        }
      }

      if (originalClusterExitListeners) {
        cluster.removeAllListeners("exit");
        for (const listener of originalClusterExitListeners) {
          cluster.on("exit", listener as any);
        }
      }
    });

    it("falls back to non-clustered mode and calls start() when workers is 0", function () {
      // start() is called synchronously inside runWorker (before the first
      // await), so we can assert this without a done() callback.
      let startCalled = false;
      clusterCleanup = runClustered((_registerServer) => {
        startCalled = true;
      }, { workers: 0 });
      expect(startCalled).to.be.true;
    });

    it("falls back to non-clustered mode and calls start() when workers is NaN", function () {
      let startCalled = false;
      clusterCleanup = runClustered((_registerServer) => {
        startCalled = true;
      }, { workers: NaN });
      expect(startCalled).to.be.true;
    });

    it("falls back to non-clustered mode and calls start() when workers is negative", function () {
      let startCalled = false;
      clusterCleanup = runClustered((_registerServer) => {
        startCalled = true;
      }, { workers: -5 });
      expect(startCalled).to.be.true;
    });

    function stubLogger() {
      return {
        error: sinon.stub(),
        warn: sinon.stub(),
        info: sinon.stub(),
        debug: sinon.stub(),
      };
    }

    it("logs and exits when start() fails instead of leaving an idle process", async function () {
      const exit = sandbox.stub(process, "exit");
      const logger = stubLogger();
      clusterCleanup = runClustered(
        () => {
          throw new Error("start boom");
        },
        { workers: 1, logger: logger as any },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(exit.calledOnceWithExactly(1)).to.equal(true);
      const call = logger.error
        .getCalls()
        .find((c) => c.args[0] === "worker failed to start");
      expect(call?.args[1].context).to.include({ errorMessage: "start boom" });
    });

    it("logs a failed heartbeat send instead of throwing", async function () {
      const logger = stubLogger();
      const original = process.send;
      const sendError = new Error("channel closed");
      // Like Node: without a callback a failed send surfaces as an uncaught error.
      process.send = ((_msg: unknown, _h: unknown, _o: unknown, cb?: unknown) => {
        if (typeof cb !== "function") throw sendError;
        (cb as (e: Error) => void)(sendError);
        return false;
      }) as typeof process.send;
      try {
        clusterCleanup = runClustered(() => {}, {
          workers: 1,
          heartbeatMs: 10,
          logger: logger as any,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
      } finally {
        process.send = original;
      }
      const call = logger.warn
        .getCalls()
        .find((c) => c.args[0] === "heartbeat send failed");
      expect(call?.args[1].context).to.include({ errorMessage: "channel closed" });
    });

    it("runs in non-clustered mode (calls start()) when workers is 1", function () {
      let startCalled = false;
      clusterCleanup = runClustered((_registerServer) => {
        startCalled = true;
      }, { workers: 1 });
      expect(startCalled).to.be.true;
    });

    it("does not invoke start() (primary forks workers instead)", function () {
      let startCalled = false;
      clusterCleanup = runClustered(() => {
        startCalled = true;
      }, { workers: 2 });
      // In the primary process start() is never called — workers are forked instead.
      expect(startCalled).to.be.false;
      expect((cluster.fork as sinon.SinonStub).callCount).to.equal(2);
    });

    it("hands every worker, re-forked ones included, the same client rate limit key", function () {
      clusterCleanup = runClustered(() => {}, { workers: 2 });
      const fork = cluster.fork as sinon.SinonStub;
      // a worker that dies unexpectedly is replaced through forkWorker too
      const exitListeners = cluster.listeners("exit");
      exitListeners[exitListeners.length - 1](
        { id: 1, exitedAfterDisconnect: false } as any,
        1,
        null,
      );

      expect(fork.callCount).to.equal(3);
      const keys = fork
        .getCalls()
        .map((c) => c.args[0]?.[CLUSTER_CLIENT_RATE_KEY_ENV]);
      expect(keys[0]).to.match(/^[0-9a-f]{64}$/);
      expect(new Set(keys).size).to.equal(1);
      expect(
        defaultClientRateKey({ [CLUSTER_CLIENT_RATE_KEY_ENV]: keys[0] }),
      ).to.deep.equal(Buffer.from(keys[0], "hex"));
    });

    it("accepts custom options without throwing", function () {
      expect(() => {
        clusterCleanup = runClustered(() => {}, {
          workers: 2,
          maxInflight: 100,
          maxLagMs: 500,
        });
      }).to.not.throw();
      expect((cluster.fork as sinon.SinonStub).callCount).to.equal(2);
    });
  });

  describe("registerServer is invoked for each listener", function () {
    async function buildDevServices() {
      const svcBindings =
        await createApplicationConfigurationBindingsManager();
      const env = EnvironmentConfiguration.Development;
      const [
        config,
        logger,
        domainQuery,
        ensResolver,
        arweaveResolver,
        dnsQuery,
        domainRateLimit,
        hostnameSubstitution,
      ] = await Promise.all([
        svcBindings.configuration.getBinding(env),
        svcBindings.logger.getBinding(env),
        svcBindings.domainQuery.getBinding(env),
        svcBindings.ensResolver.getBinding(env),
        svcBindings.arweaveResolver.getBinding(env),
        svcBindings.dnsQuery.getBinding(env),
        svcBindings.domainRateLimit.getBinding(env),
        svcBindings.hostnameSubstitution.getBinding(env),
      ]);
      return {
        config: config as TestConfigurationService,
        logger,
        domainQuery,
        ensResolver,
        arweaveResolver,
        dnsQuery,
        domainRateLimit,
        hostnameSubstitution,
      };
    }

    it("DataUrlProxy.start() calls registerServer exactly once", async function () {
      const svc = await buildDevServices();
      // Port 0 lets the OS assign a free port, avoiding conflicts
      svc.config.set((c) => {
        c.dataurl.server.port = 0;
      });

      const dataUrlProxy = new DataUrlProxy(
        svc.config,
        svc.logger,
        svc.domainQuery,
        svc.ensResolver,
        svc.arweaveResolver,
        svc.dnsQuery,
        svc.domainRateLimit,
        svc.hostnameSubstitution,
        null,
      );

      const registered: NodeHttpServer[] = [];
      dataUrlProxy.start((server) => {
        registered.push(server);
        openServers.push(server);
      });

      expect(registered).to.have.length(1);
    });

    it("Server.start() calls registerServer once when dnsquery and ask are disabled", async function () {
      const svc = await buildDevServices();
      svc.config.set((c) => {
        c.router.listen = 0;
        c.dnsquery.enabled = false;
        c.ask.enabled = "false";
      });

      const server = new Server(
        svc.config,
        svc.logger,
        svc.domainQuery,
        svc.ensResolver,
        svc.arweaveResolver,
        svc.dnsQuery,
        svc.domainRateLimit,
        svc.hostnameSubstitution,
        null,
      );

      const registered: NodeHttpServer[] = [];
      server.start((s) => {
        registered.push(s);
        openServers.push(s);
      });

      expect(registered).to.have.length(1);
    });

    it("Server.start() calls registerServer for each enabled listener", async function () {
      const svc = await buildDevServices();
      svc.config.set((c) => {
        c.router.listen = 0;
        c.dnsquery.enabled = true;
        c.dnsquery.listen = 0;
        c.ask.enabled = "true";
        c.ask.listen = 0;
      });

      const server = new Server(
        svc.config,
        svc.logger,
        svc.domainQuery,
        svc.ensResolver,
        svc.arweaveResolver,
        svc.dnsQuery,
        svc.domainRateLimit,
        svc.hostnameSubstitution,
        null,
      );

      const registered: NodeHttpServer[] = [];
      server.start((s) => {
        registered.push(s);
        openServers.push(s);
      });

      // proxy + dnsquery + ask = 3 listeners
      expect(registered).to.have.length(3);
    });
  });
});
