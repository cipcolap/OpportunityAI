const exactPaths = new Set([
  "/",
  "/onboarding",
  "/dashboard",
  "/discover",
  "/saved",
  "/applications",
  "/agent",
  "/settings",
]);

function isApplicationPath(pathname: string): boolean {
  if (exactPaths.has(pathname)) return true;
  return /^\/(?:opportunities|applications)\/[^/]+\/?$/.test(pathname);
}

export function stripBasePath(path: string, basePath: string): string {
  if (!basePath) return path;
  if (path === basePath) return "/";
  return path.startsWith(`${basePath}/`) ? path.slice(basePath.length) : path;
}

export function isAuthPath(path: string, basePath: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];
  const scopedPath = stripBasePath(pathname, basePath);
  return scopedPath === "/sign-in" || scopedPath.startsWith("/sign-in/") || scopedPath === "/sign-up" || scopedPath.startsWith("/sign-up/");
}

export function safeReturnPath(
  value: string | null | undefined,
  origin: string,
  basePath: string,
): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin) return null;
    const pathname = stripBasePath(url.pathname, basePath);
    if (!isApplicationPath(pathname)) return null;
    return `${pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}
