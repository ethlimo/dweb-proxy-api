import { DataUrlProxy } from "./server/DataUrlProxy.js";
import { EnvironmentConfiguration } from "./dependencies/BindingsManager.js";
import { createApplicationConfigurationBindingsManager } from "./dependencies/services.js";
import { Server } from "./server/index.js";
import { runClustered } from "./server/cluster.js";
import { installProcessErrorGuards } from "./server/processGuards.js";

(async () => {
  const services = await createApplicationConfigurationBindingsManager();
  const env = EnvironmentConfiguration.Production;
  const configuration = services.configuration.getBinding(env);
  const logger = services.logger.getBinding(env);
  const domainQuery = services.domainQuery.getBinding(env);
  const ensResolver = services.ensResolver.getBinding(env);
  const arweaveResolver = services.arweaveResolver.getBinding(env);
  const dnsQuery = services.dnsQuery.getBinding(env);
  const domainRateLimit = services.domainRateLimit.getBinding(env);
  const hostnameSubstitution = services.hostnameSubstitution.getBinding(env);
  const dataUriResolver = services.dataUrlResolverService.getBinding(env);
  const certificateStore = services.certificateStore.getBinding(env);

  const [
    resolvedConfiguration,
    resolvedLogger,
    resolvedDomainQuery,
    resolvedEnsResolver,
    resolvedArweaveResolver,
    resolvedDnsQuery,
    resolvedDomainRateLimit,
    resolvedHostnameSubstitution,
    resolvedDataUriResolver,
    resolvedCertificateStore,
  ] = await Promise.all([
    configuration,
    logger,
    domainQuery,
    ensResolver,
    arweaveResolver,
    dnsQuery,
    domainRateLimit,
    hostnameSubstitution,
    dataUriResolver,
    certificateStore,
  ]);

  // From here on, an unhandled rejection or uncaught exception is logged and
  // then terminates the worker so the supervisor can replace it.
  // Before this point a failure (bad configuration) refuses to start.
  installProcessErrorGuards(resolvedLogger);

  const isDataUrlEnabled =
    resolvedConfiguration.getDataUrlServerConfig().getDataUrlEnabled();
  const isRouterEnabled =
    resolvedConfiguration.getRouterConfig().getRouterEnabled();

  if (isDataUrlEnabled) {
    resolvedLogger.info("Starting Data URL Proxy Server", {
      origin: "index.ts",
      trace_id: "UNDEFINED_TRACE_ID",
      context: {},
    });
  }

  if (isRouterEnabled) {
    resolvedLogger.info("Starting Proxy Server", {
      origin: "index.ts",
      trace_id: "UNDEFINED_TRACE_ID",
      context: {},
    });
  }

  if (isDataUrlEnabled || isRouterEnabled) {
    const clusterConfig = resolvedConfiguration.getClusterConfig();
    runClustered((registerServer) => {
      if (isDataUrlEnabled) {
        const dataUrlServer = new DataUrlProxy(
          resolvedConfiguration,
          resolvedLogger,
          resolvedDomainQuery,
          resolvedEnsResolver,
          resolvedArweaveResolver,
          resolvedDnsQuery,
          resolvedDomainRateLimit,
          resolvedHostnameSubstitution,
          resolvedDataUriResolver,
        );
        dataUrlServer.start(registerServer);
      }
      if (isRouterEnabled) {
        const server = new Server(
          resolvedConfiguration,
          resolvedLogger,
          resolvedDomainQuery,
          resolvedEnsResolver,
          resolvedArweaveResolver,
          resolvedDnsQuery,
          resolvedDomainRateLimit,
          resolvedHostnameSubstitution,
          resolvedDataUriResolver,
          resolvedCertificateStore,
        );
        server.start(registerServer);
      }
    }, {
      workers: clusterConfig.getWorkers(),
      maxInflight: clusterConfig.getMaxInflight(),
      maxLagMs: clusterConfig.getMaxLagMs(),
      overloadGraceMs: clusterConfig.getOverloadGraceMs(),
      noHeartbeatMs: clusterConfig.getNoHeartbeatMs(),
      catastrophicRestarts: clusterConfig.getCatastrophicRestarts(),
      catastrophicWindowMs: clusterConfig.getCatastrophicWindowMs(),
      metricsPort: clusterConfig.getMetricsPort?.() ?? 0,
      logger: resolvedLogger,
    });
  }
})().catch((error) => {
  console.error("dweb-api failed to start:", error);
  process.exit(1);
});
