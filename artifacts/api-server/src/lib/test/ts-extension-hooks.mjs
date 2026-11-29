import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The server's own modules import each other without extensions (`./auth`,
 * `./routes`), which bundlers resolve but Node's ESM loader does not. Registering
 * this hook lets a test import the shipped router and `app.ts` unchanged instead
 * of depending on a build artefact.
 */
export async function resolve(specifier, context, nextResolve) {
  const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
  if (!isRelative || /\.[a-z]+$/i.test(specifier)) {
    return nextResolve(specifier, context);
  }
  const base = new URL(specifier, context.parentURL);
  const candidates = [`${base.pathname}.ts`, `${base.pathname}.tsx`, `${base.pathname}/index.ts`];
  const match = candidates.find((path) => existsSync(fileURLToPath(new URL(path, base))));
  if (match) {
    return nextResolve(new URL(match, base).href, context);
  }
  return nextResolve(specifier, context);
}
