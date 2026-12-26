// Blockbook includes decoded inputs and outputs alongside the raw parent hex.
export const MAX_PREVOUT_RESPONSE_BYTES = 4 * 1024 * 1024;
export const PREVOUT_TIMEOUT_MS = 5_000;

export const fetchPrevoutResponse: typeof fetch = async (url, init) => {
  const signal = init?.signal ?? AbortSignal.timeout(PREVOUT_TIMEOUT_MS);
  const response = await fetch(url, { ...init, signal });
  const tooLarge = Number(response.headers.get("content-length")) > MAX_PREVOUT_RESPONSE_BYTES;
  if (!response.ok || tooLarge) {
    void response.body?.cancel().catch(() => {});
    if (!response.ok) return response;
    throw new Error("PSBT prevout response is too large");
  }
  if (!response.body) throw new Error("Missing PSBT prevout response body");

  // Content-Length can be absent or describe compressed bytes. Bound the
  // decoded stream before JSON buffering, under the same deadline as headers.
  let bytes = 0;
  const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_PREVOUT_RESPONSE_BYTES) {
        throw new Error("PSBT prevout response is too large");
      }
      controller.enqueue(chunk);
    },
  }), { signal });
  return new Response(bounded, { status: response.status });
};
