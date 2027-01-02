/**
 * Safely materializes an HTTP binary Response into a Blob without triggering
 * Chromium's on-disk BlobRegistry spill failure (`net::ERR_FAILED`) on large
 * (25–50 MiB) responses under low free disk space.
 *
 * Reads bytes via `arrayBuffer()` in JS memory and wraps with the response's
 * Content-Type header. Falls back to `response.blob()` only if a test double
 * omits `arrayBuffer()`.
 */
export async function readResponseAsBlob(response, fallbackType = 'application/pdf') {
  if (typeof response?.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer();
    const contentType = response.headers?.get?.('content-type') || fallbackType;
    return new Blob([buffer], { type: contentType });
  }
  return await response.blob();
}
