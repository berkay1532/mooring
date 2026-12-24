import { createSellerApp } from "../src/app.js";
import { configFromEnv } from "../src/config.js";

const app = createSellerApp(configFromEnv(process.env));

/**
 * Vercel's Node.js runtime passes a web-standard `Request` only to a default export with a
 * `fetch` method (or to named `GET`/`POST` exports). A plain default function is called with
 * `(req, res)` and its returned `Response` is never written, so every request hangs until the
 * function times out.
 */
export default { fetch: (request: Request) => app.fetch(request) };
