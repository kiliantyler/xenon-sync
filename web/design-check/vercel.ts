// Answers a request the way web/vercel.json tells Vercel to, so the routing,
// caching and header rules are checked without a deployment: the unit test
// asks it directly and the design checks serve the hosted build through it.
// It follows Vercel's order: an existing file wins, then the first matching
// rewrite; every header rule whose source matches applies, later ones last.
// The config's sources are plain regular expressions, which is all it uses of
// Vercel's path-to-regexp syntax.
import config from "../vercel.json" with { type: "json" };

const matches = (source: string, path: string) => new RegExp(`^${source}$`).test(path);

export interface VercelResponse {
  /** The output file that answers, or null for a 404. */
  file: string | null;
  /** Response headers, keys lower-cased. */
  headers: Record<string, string>;
}

export function vercelResponse(path: string, exists: (file: string) => boolean): VercelResponse {
  const headers: Record<string, string> = {};
  for (const rule of config.headers)
    if (matches(rule.source, path)) for (const { key, value } of rule.headers) headers[key.toLowerCase()] = value;
  if (exists(path)) return { file: path, headers };
  const rewrite = config.rewrites.find((rule) => matches(rule.source, path));
  return { file: rewrite ? rewrite.destination : null, headers };
}
