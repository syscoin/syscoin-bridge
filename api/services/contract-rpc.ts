async function rpc(url: URL, headers: Headers, method: string, params: unknown[], signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal, cache: "no-store", redirect: "error",
  });
  if (!response.ok) throw new Error("NEVM verification RPC unavailable");
  const reply = await response.json();
  if (reply?.id !== 1 || reply.jsonrpc !== "2.0" || reply.error || !Object.hasOwn(reply, "result")) {
    throw new Error("Invalid NEVM verification RPC response");
  }
  return reply.result;
}

export function contractRPC(endpoint: string, beforeRpc: () => AbortSignal) {
  const url = new URL(endpoint);
  const headers = new Headers({ "Content-Type": "application/json" });
  if (url.username || url.password) {
    const credentials = decodeURIComponent(url.username) + ":" + decodeURIComponent(url.password);
    headers.set("Authorization", "Basic " + Buffer.from(credentials).toString("base64"));
    url.username = url.password = "";
  }
  return (method: string, params: unknown[]) => rpc(url, headers, method, params, beforeRpc());
}
