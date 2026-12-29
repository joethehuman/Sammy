import { resolve4 } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { get } from "node:https";
import { Parser } from "htmlparser2";

const reserved = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  reserved.addSubnet(network, bits, "ipv4");

export function publicDatasetAddress(ip: string) {
  return isIP(ip) === 4 && !reserved.check(ip, "ipv4");
}

export function publicHttpsUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2048) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(?:internal|localhost|local|test|invalid)$/i.test(url.hostname)
  )
    return;
  return url;
}

// Anonymous read-only access to public structured data on a source cited by the
// member or discovered during this task. Pin the DNS result through TLS connect.
export function datasetUrl(value: unknown, evidence: string[]) {
  const url = publicHttpsUrl(value);
  if (!url) return;
  const known = evidence.some((text) =>
    (text.match(/https:\/\/[^\s<>"'`]+/gi) ?? []).some((link) => {
      try {
        return new URL(link).origin === url.origin;
      } catch {
        return false;
      }
    }),
  );
  return known ? url : undefined;
}

const dataTypes: Record<string, string> = {
  "application/json": "json",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
};
const pageTypes: Record<string, string> = {
  "text/html": "html",
  "text/plain": "txt",
  "application/xhtml+xml": "html",
};

async function readPublicResource(url: URL, types: Record<string, string>) {
  const addresses = await resolve4(url.hostname);
  if (!addresses.length || !addresses.every(publicDatasetAddress))
    throw new Error("Unavailable public address");
  const address = addresses[0];
  const max = 2 * 1024 * 1024;
  return new Promise<{ extension: string; bytes: Buffer }>((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        family: 4,
        signal: AbortSignal.timeout(10000),
        lookup: (_hostname, _options, done) => done(null, address, 4),
        headers: {
          Accept: Object.keys(types).join(", "),
          "Accept-Encoding": "identity",
          "User-Agent": "Sammy/1.0",
        },
      },
      (response) => {
        const type = response.headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? "";
        const extension = Object.hasOwn(types, type)
          ? types[type]
          : type.endsWith("+json")
            ? types["application/json"]
            : undefined;
        if (response.statusCode !== 200 || !extension || Number(response.headers["content-length"]) > max) {
          response.destroy();
          reject(new Error("Public resource unavailable"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > max) response.destroy(new Error("Public resource is too large"));
          else chunks.push(chunk);
        });
        response.on("end", () => resolve({ extension, bytes: Buffer.concat(chunks) }));
      },
    );
    request.on("error", reject);
  });
}

export function readPublicDataset(url: URL) {
  return readPublicResource(url, dataTypes);
}

export type PublicPageLink = { url: string; label: string };

function referenceUrl(href: string | undefined, page: URL) {
  if (!href?.trim() || href.length > 2048 || href.trimStart().startsWith("#")) return;
  const resolved = URL.parse(href, page);
  if (!resolved) return;
  resolved.hash = "";
  const target = publicHttpsUrl(resolved.href);
  if (!target || target.href.length > 1024) return;
  if (target.origin === page.origin && target.pathname === page.pathname && target.search === page.search)
    return;
  if (
    /(?:^|\/)(?:login|log-in|sign-?in|log-?out|sign-?out|oauth2?|sso|authorize|register|subscribe|donate|share|search)(?:\/|\.|$)/i.test(
      target.pathname,
    ) ||
    [...target.searchParams.keys()].some((name) =>
      /(?:token|password|secret|signature|credential|session|api[_-]?key|^auth$|^jwt$|^sig$)/i.test(name),
    )
  )
    return;
  return target;
}

export function publicPageEvidence(html: string, limit: number, page?: URL) {
  const hidden = new Set(["script", "style", "head", "template", "nav", "footer"]);
  const navigation = new Set(["navigation", "banner", "contentinfo"]);
  const bibliography = new Set(["doc-bibliography", "doc-endnotes"]);
  const documentContext = { hidden: false, main: false, navigation: false, citation: false };
  const parents: (typeof documentContext)[] = [];
  const context = () => parents.at(-1) ?? documentContext;
  const references = new Map<string, { link: PublicPageLink; priority: number }>();
  let anchor: { url: URL; label: string; priority: number } | undefined;
  let excerpt = "";
  let primary = "";
  const append = (previous: string, words: string, maximum: number) =>
    previous.length >= maximum ? previous : (previous + (previous ? " " : "") + words).slice(0, maximum);
  const parser = new Parser({
    onopentag(name, attrs) {
      const parent = context();
      const current = {
        hidden:
          parent.hidden ||
          hidden.has(name) ||
          Object.hasOwn(attrs, "hidden") ||
          attrs["aria-hidden"] === "true",
        main: parent.main || name === "main" || name === "article" || attrs.role === "main",
        navigation: parent.navigation || name === "header" || navigation.has(attrs.role),
        citation: parent.citation || name === "cite" || bibliography.has(attrs.role),
      };
      parents.push(current);
      if (name !== "a" || !page || current.hidden || current.navigation) return;
      const url = referenceUrl(attrs.href, page);
      if (url)
        anchor = {
          url,
          label: "",
          priority:
            (url.origin !== page.origin ? 8 : 0) +
            (current.citation ? 4 : 0) +
            (current.main ? 2 : 0) +
            (url.pathname !== "/" ? 1 : 0),
        };
    },
    onclosetag(name) {
      parents.pop();
      if (name !== "a" || !anchor) return;
      const { url, label, priority } = anchor;
      anchor = undefined;
      if (!label || /^(?:\[?\d+\]?|here|more|home|learn more)$/i.test(label.trim())) return;
      const previous = references.get(url.href);
      if (!previous || previous.priority < priority)
        references.set(url.href, { link: { url: url.href, label: label.trim() }, priority });
      if (references.size > 8) {
        const last = [...references].sort((a, b) => b[1].priority - a[1].priority).at(-1);
        if (last) references.delete(last[0]);
      }
    },
    ontext(text) {
      const current = context();
      if (current.hidden || (!anchor && excerpt.length >= limit && (!current.main || primary.length >= limit)))
        return;
      const words = text.replace(/\s+/g, " ").trim();
      if (!words) return;
      excerpt = append(excerpt, words, limit);
      if (current.main) primary = append(primary, words, limit);
      if (anchor) anchor.label = append(anchor.label, words, 120);
    },
  });
  parser.end(html);
  const links = [...references.values()].sort((a, b) => b.priority - a.priority).map(({ link }) => link);
  return { excerpt: (primary || excerpt).trim(), links };
}

export function publicPageText(html: string, limit: number) {
  return publicPageEvidence(html, limit).excerpt;
}

export async function readPublicPage(url: URL, limit: number, links = false) {
  const { extension, bytes } = await readPublicResource(url, pageTypes);
  const text = bytes.toString("utf8");
  return extension === "html"
    ? publicPageEvidence(text, limit, links ? url : undefined)
    : { excerpt: text.replace(/\s+/g, " ").trim().slice(0, limit), links: [] };
}
