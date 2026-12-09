import * as HostProcess from "@t3tools/shared/HostProcess";
import { gcsMediaUrl } from "@t3tools/shared/mediaPreview";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// gcloud access tokens live for an hour.
const TOKEN_TTL_MS = 45 * 60_000;
// SVG is a document that can run script, so only raster images and video pass.
const MEDIA_CONTENT_TYPE_PATTERN = /^(?:image\/(?!svg\+xml$)|video\/)[\w!#$&^.+-]+$/i;
const FORWARDED_REQUEST_HEADERS = ["range", "if-range"] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
] as const;

let cachedToken: { readonly value: string; readonly at: number } | null = null;

const accessToken = Effect.fnUntraced(function* () {
  const now = yield* Clock.currentTimeMillis;
  if (cachedToken !== null && now - cachedToken.at < TOKEN_TTL_MS) return cachedToken.value;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner
    .string(
      ChildProcess.make("gcloud", ["auth", "print-access-token"], {
        env: yield* HostProcess.Environment,
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(Effect.timeout("10 seconds"));
  const value = output.trim();
  cachedToken = value === "" ? null : { value, at: now };
  return value;
});

/** Streams a `storage.cloud.google.com` image or video with the host's `gcloud` sign-in. */
export const gcsMediaResponse = Effect.fn("GcsMediaResponse.gcsMediaResponse")(function* (
  url: string,
  requestHeaders: Record<string, string | undefined>,
) {
  const headers: Record<string, string> = {
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  const media = gcsMediaUrl(url);
  if (media === null) return HttpServerResponse.empty({ status: 404, headers });
  const token = yield* accessToken();
  const forwarded: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = requestHeaders[name];
    if (value !== undefined) forwarded[name] = value;
  }
  const response = yield* HttpClient.execute(
    HttpClientRequest.get(media.fetchUrl).pipe(
      HttpClientRequest.setHeaders({
        ...forwarded,
        "accept-encoding": "identity",
        authorization: `Bearer ${token}`,
      }),
    ),
  ).pipe(Effect.provide(FetchHttpClient.layer));
  if (response.status === 401) cachedToken = null;
  if (response.status >= 400) {
    return HttpServerResponse.empty({
      status: response.status >= 500 ? 502 : response.status,
      headers,
    });
  }
  const contentType =
    response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!MEDIA_CONTENT_TYPE_PATTERN.test(contentType)) {
    return HttpServerResponse.empty({ status: 415, headers });
  }
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  return HttpServerResponse.stream(response.stream, {
    status: response.status,
    headers,
    contentType,
  });
});
