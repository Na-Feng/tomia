export async function verifyHttpsConnection(baseUrl: string, token: string, allowInsecureHttp = false): Promise<{ url: string; origin: string; latencyMs: number }> {
  if (!token) throw new Error("Access token must be non-empty");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("Connection baseUrl must be a valid URL");
  }
  if (parsed.protocol !== "https:" && !(allowInsecureHttp && parsed.protocol === "http:")) {
    throw new Error("Remote connections require https:// unless allowInsecureHttp is enabled");
  }
  const normalized = parsed.toString().replace(/\/+$/, "");
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch(`${normalized}/api/auth`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-client": "web" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    throw new Error(`Unable to reach remote Tomia server: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.status === 401) throw new Error("访问令牌无效");
  if (!response.ok) throw new Error(`Remote Tomia authentication failed with HTTP ${response.status}`);
  await response.arrayBuffer();
  return {
    url: `${normalized}/?token=${encodeURIComponent(token)}`,
    origin: parsed.origin,
    latencyMs: Math.round(performance.now() - started),
  };
}
