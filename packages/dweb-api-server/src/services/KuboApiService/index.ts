import type { ILoggerService } from "dweb-api-types/logger";
import superagent from "superagent";
import type { IRequestContext } from "dweb-api-types/request-context";
import { normalizeUrlFragmentForIpfsSubdomainGateway } from "dweb-api-resolver/resolver/utils";
import type { IConfigurationKubo } from "dweb-api-types/config";
import { describeError } from "../../utils/index.js";

// The kubo url can carry basic auth credentials (https://user:pass@host/),
// so it's only ever logged without them. The configuration is deep-copied
// through JSON (getDefaultServerConfiguration), so at runtime the "URL" is
// usually a string: parse it again before reading its parts.
function withoutCredentials(value: URL | string): string {
  const url = new URL(value);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

export class KuboApiService {
  private loggerService: ILoggerService;
  private configurationService: IConfigurationKubo;
  private agent: superagent.SuperAgentStatic;

  constructor(
    loggerService: ILoggerService,
    configurationService: IConfigurationKubo,
  ) {
    this.loggerService = loggerService;
    this.configurationService = configurationService;
    this.agent = superagent;
    const koboConfig = this.configurationService.getKuboConfiguration();
    const koboUrl = koboConfig.getKuboApiUrl();
    const logObject = {
      trace_id: "UNKNOWN_TRACE_ID",
      origin: "KuboApiService",
      context: {
        url: koboUrl ? withoutCredentials(koboUrl) : null,
      },
    };
    if (!koboUrl) {
      this.loggerService.info(
        "Kubo API URL is not set, all requests will be ignored.",
        logObject,
      );
    } else {
      this.loggerService.info(`Kubo API URL is set`, logObject);
    }
  }

  async resolveIpnsName(
    request: IRequestContext,
    name: string,
  ): Promise<string | null> {
    try {
      const koboConfig = this.configurationService.getKuboConfiguration();
      const url = koboConfig.getKuboApiUrl();
      const auth = koboConfig.getKuboAuth();
      const timeout = koboConfig.getKuboTimeoutMs();
      if (!url) {
        this.loggerService.debug("Superagent is not initialized", {
          ...request,
          origin: "KuboApiService",
          context: {
            name,
          },
        });
        return null;
      }
      let superagentRequest = this.agent(
        "POST",
        `${url}api/v0/name/resolve`,
      ).query({
        arg: normalizeUrlFragmentForIpfsSubdomainGateway(
          name.split("ipns://")[1],
        ),
        recursive: true,
        nocache: true,
        "dht-record-count": 16,
        "dht-timeout": "1m0s",
        stream: false,
      });

      if (auth) {
        superagentRequest = superagentRequest.set(
          "Authorization",
          `Basic ${auth}`,
        );
      }

      const response = await superagentRequest
        .timeout(timeout || 5000)
        .ok(() => true);

      if (response.error) {
        // Not the whole response: it holds the request, Authorization
        // header included.
        this.loggerService.debug("Failed to resolve IPNS name", {
          ...request,
          origin: "KuboApiService",
          context: {
            name,
            status: response.status,
            // capped: a proxy in front of kubo can answer with a whole
            // html error page
            message: String(
              response.body?.Message ?? response.text ?? "",
            ).slice(0, 512),
          },
        });
        return null;
      } else {
        return response.body?.Path || null;
      }
    } catch (error) {
      // Not the raw error: superagent attaches the response to some errors
      // (e.g. a 3xx without a Location header), and it holds the request,
      // Authorization header included.
      this.loggerService.error("failed to statically resolve IPNS name", {
        ...request,
        origin: "KuboApiService",
        context: {
          name,
          ...describeError(error),
        },
      });
      return null;
    }
  }
}
