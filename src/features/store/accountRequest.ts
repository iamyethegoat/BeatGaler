// The routes of /store/v1 that need a session, for who sells (seller/sellerApi) and who buys with an account (buyerApi). Writes carry the
// session's CSRF and, the ones that touch the library, its era and epoch, like /catalog/v1.
import { catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "../library/catalog/catalogHttp";

export interface LibraryEra { era: string; epoch: string }
export type StoreAccountOptions = CatalogHttpOptions & { /** The open library's. */ headers?: () => LibraryEra };

export function createStoreRequest(options: StoreAccountOptions) {
  const http = createCatalogHttp(options, 30_000);
  return async function request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
      headers["Content-Type"] = "application/json";
      const library = options.headers?.();
      if (library) { headers["X-Catalog-Era"] = library.era; headers["X-Catalog-Epoch"] = library.epoch; }
    }
    const response = await http.send(method, `/store/v1${path}`, { headers, body: method === "GET" ? undefined : body ?? {}, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  };
}
