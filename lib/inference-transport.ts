import { Resolver } from "node:dns/promises";
import { isIPv4, type LookupFunction } from "node:net";
import { Agent } from "undici";
import type { inferenceRoute } from "./household-models";
import { inferenceRequirement } from "./managed-config";

type Route = ReturnType<typeof inferenceRoute>;

// Use the original HTTPS hostname for SNI and certificate checks. Only
// the inference connection uses this resolver, with no system DNS fallback.
export function inferenceLookup(resolve: (host: string) => Promise<string[]>): LookupFunction {
  return (host, options, done) => {
    const failed = () => done(new Error("DigitalOcean inference DNS lookup failed."), "");
    if (host !== "inference.do-ai.run") return failed();
    resolve(host).then((addresses) => {
      if (!addresses.length || !addresses.every(isIPv4)) return failed();
      if (options.all)
        done(
          null,
          addresses.map((address) => ({ address, family: 4 })),
        );
      else done(null, addresses[0], 4);
    }, failed);
  };
}

let current: { server: string; agent: Agent } | undefined;
function privateDispatcher(server: string) {
  if (current?.server === server) return current.agent;
  const resolver = new Resolver({ timeout: 1800, tries: 2 });
  resolver.setServers([server]);
  const lookup = inferenceLookup((host) => resolver.resolve4(host));
  const agent = new Agent({ connect: { lookup } });
  void current?.agent.close();
  current = { server, agent };
  return agent;
}

export async function fetchInference(route: Route, path: string, init: RequestInit) {
  const missing = inferenceRequirement(route);
  if (missing) throw new Error("Inference needs " + missing + ".");
  const server = route.provider === "digitalocean" && process.env.DO_INFERENCE_VPC_DNS?.trim();
  const options = server ? { ...init, dispatcher: privateDispatcher(server) } : init;
  return fetch(`${route.base}/${path}`, options);
}
