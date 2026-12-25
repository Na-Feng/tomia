import { highlightCodeCore, type ShikiToken } from "./shikiCore.js";

export interface ShikiWorkerRequest {
  id: number;
  code: string;
  lang: string;
}

export interface ShikiWorkerResponse {
  id: number;
  lines: ShikiToken[][] | null;
}

const workerScope = globalThis as unknown as {
  postMessage: (message: ShikiWorkerResponse) => void;
};

globalThis.addEventListener("message", (event: Event) => {
  const data = (event as MessageEvent<ShikiWorkerRequest>).data;
  if (!data || typeof data.id !== "number") return;
  void highlightCodeCore(data.code, data.lang)
    .then((lines) => workerScope.postMessage({ id: data.id, lines }))
    .catch(() => workerScope.postMessage({ id: data.id, lines: null }));
});
