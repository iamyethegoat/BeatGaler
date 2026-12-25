// The routes of /store/v1 that need a session, for who sells (seller/sellerApi) and who buys with an account (buyerApi). Writes carry the
// session's CSRF and, the ones that touch the library, its era and epoch, like /catalog/v1.
import { createCatalogHttp, type CatalogHttpOptions, type LibraryEra } from "../library/catalog/catalogHttp";

export type StoreAccountOptions = CatalogHttpOptions & { /** The open library's. */ headers?: () => LibraryEra };

export function createStoreRequest(options: StoreAccountOptions) {
  const http = createCatalogHttp(options, 30_000);
  return <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, signal?: AbortSignal): Promise<T> =>
    http.json<T>(method, `/store/v1${path}`, { body: method === "GET" ? undefined : body ?? {}, signal, library: options.headers })
      .then((reply) => reply.body);
}
