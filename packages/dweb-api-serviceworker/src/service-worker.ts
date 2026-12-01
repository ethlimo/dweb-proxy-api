import {
  contentTypeParser,
  createBrowserConfig,
  createServiceWorker,
  resolveUrl,
  // eslint-disable-next-line import/no-unresolved -- webpack resolves lib.js via alias
} from "lib.js";
import type { VerifiedFetch} from "@helia/verified-fetch";
import { createVerifiedFetch } from "@helia/verified-fetch";

// minimal shims: this package's tsconfig lib is DOM-only, without WebWorker types
type ExtendableEventLike = { waitUntil: (promise: Promise<unknown>) => void };
type ServiceWorkerGlobalLike = {
  skipWaiting: () => Promise<void>;
  clients: { claim: () => Promise<void> };
};
type SWRequest = Request & { duplex?: "half" };
type SWFetchEvent = {
  request: SWRequest;
  respondWith: (response: Promise<Response>) => void;
};

self.addEventListener("install", (event) => {
  (event as ExtendableEventLike).waitUntil(
    (self as unknown as ServiceWorkerGlobalLike).skipWaiting(),
  );
});

self.addEventListener("activate", (event) => {
  (event as ExtendableEventLike).waitUntil(
    (self as unknown as ServiceWorkerGlobalLike).clients.claim(),
  );
});

let verifiedFetch: null | VerifiedFetch = null;

const innerEventHandler = async (event: SWFetchEvent): Promise<Response> => {
  const config = createBrowserConfig();
  const services = await createServiceWorker(config);
  const { logger } = services;
  if (config.verifiedFetch && verifiedFetch === null) {
    logger.info("Creating verified fetch", {
      origin: "service-worker-fetch",
      trace: "service-worker",
    });

    //TODO: this needs to have configuration options
    //passing no init makes verified-fetch construct its own HeliaHTTP with
    //the default trustless gateways and delegated routers
    verifiedFetch = await createVerifiedFetch(undefined, {
      contentTypeParser,
    });
  }
  let url = new URL(event.request.url);
  if (!process.env.SW_BUNDLE_PUBLIC_URL) {
    throw "SW_BUNDLE_PUBLIC_URL not set";
  }
  const SW_BUNDLE_PUBLIC_URL = new URL(process.env.SW_BUNDLE_PUBLIC_URL);

  if (
    (url.hostname === SW_BUNDLE_PUBLIC_URL.hostname ||
      url.hostname.endsWith("." + SW_BUNDLE_PUBLIC_URL.hostname)) &&
    (url.pathname === "/_limo_loader_main.js" ||
      url.pathname === "/_limo_loader_worker.js")
  ) {
    logger.info("Serving bundle", {
      origin: "service-worker-fetch",
      trace: "service-worker",
      context: {
        url: url.toString(),
      },
    });
    const request = new Request(event.request);
    return fetch(request);
  }

  const resolvedUrl = await resolveUrl(url.toString(), config, services);
  if (!resolvedUrl) {
    const response = new Response(undefined, {
      status: 404,
      statusText: "ENS name doesn't exist",
    });

    return response;
  } else if (resolvedUrl._tag === "UrlIsNotEnsName") {
    return fetch(event.request.url, prepareFetchInit(event, false));
  } else if (resolvedUrl._tag === "FetchableByUrl") {
    logger.info("Fetching", {
      origin: "service-worker-fetch",
      trace: "service-worker",
      context: {
        url: resolvedUrl.url.toString(),
      },
    });
    const new_location = new URL(resolvedUrl.url);
    new_location.pathname = url.pathname;
    new_location.search = url.search;
    new_location.searchParams.delete("limoCacheBuster");
    url = new_location;
    const newRequest = prepareFetchUrl(event, url, false);
    return fetch(newRequest.url, newRequest.requestInit);
  } else if (resolvedUrl._tag === "FetchableByVerifiedFetch") {
    if (verifiedFetch === null) {
      throw new Error("verifiedFetch is not set");
    }
    logger.info("Verified fetch", {
      origin: "service-worker-fetch",
      trace: "service-worker",
      context: {
        url: resolvedUrl.hostname,
      },
    });
    console.log("Verified fetch", resolvedUrl.hostname);
    let ret = await verifiedFetch(
      resolvedUrl.hostname,
      prepareFetchInit(event, false),
    );
    let old_ret = ret;
    let redirects = 0;
    do {
      old_ret = ret;
      if (ret.redirected) {
        ret = await verifiedFetch(ret.url, prepareFetchInit(event, false));
      }
      if (
        ret.status === 301 ||
        ret.status === 302 ||
        ret.status === 303 ||
        ret.status === 307 ||
        ret.status === 308
      ) {
        ret = await verifiedFetch(
          ret.headers.get("Location") as string,
          prepareFetchInit(event, false),
        );
      }
    } while (old_ret !== ret && ++redirects < 10);

    console.log(ret);

    return ret;
  }

  // This is a totality check to ensure that we are handling all cases
  // it should always be of type never
  const totalityCheck = resolvedUrl;
  return totalityCheck;
};

self.addEventListener("fetch", (event: SWFetchEvent) => {
  event.respondWith(
    innerEventHandler(event).catch((e: unknown) => {
      console.error("service worker fetch handler failed", e);
      return new Response(undefined, { status: 500 });
    }),
  );
});
function prepareFetchUrl(
  event: SWFetchEvent,
  url: URL,
  allowCredentials: boolean = true,
) {
  const requestInit = prepareFetchInit(event, allowCredentials);
  // Create a new request with the updated URL
  const newRequest = { url, requestInit };

  console.log("Responding with", newRequest);
  return newRequest;
}

function prepareFetchInit(event: { request: SWRequest }, allowCredentials: boolean) {
  return {
    method: event.request.method,
    headers: event.request.headers,
    mode: "cors" as RequestMode,
    credentials: allowCredentials ? event.request.credentials : "omit",
    redirect: event.request.redirect,
    referrer: event.request.referrer,
    body: event.request.body,
    cache: event.request.cache,
    integrity: event.request.integrity,
    keepalive: event.request.keepalive,
    duplex: event.request.duplex ?? "half",
  };
}
