import { transaction } from "./db";
import { liveTurn, type Scope } from "./family-context";
import { mergeToolSources } from "./family-tools";
import { datasetUrl, readPublicDataset } from "./project-data";

export async function readProjectDataset(scope: Scope, value: string) {
  const url = await transaction(async (client) => {
    const current = await liveTurn(client, scope);
    if (!current?.allow_web || !current.allow_workspace) return;
    const url = datasetUrl(value, [
      current.question,
      ...current.tool_sources.flatMap((s) => [s.url, s.excerpt]),
    ]);
    if (!url) return;
    const budget = await client.query(
      "UPDATE turns SET research_calls=research_calls+1,checkpoint_web=true WHERE id=$1 AND research_calls<48",
      [scope.id],
    );
    return budget.rowCount ? url : undefined;
  });
  if (!url) throw new Error("Discover the public data origin first.");
  const data = await readPublicDataset(url);
  await transaction(async (client) => {
    const current = await liveTurn(client, scope);
    if (!current?.allow_web || !current.allow_workspace) throw new Error("Workspace turn expired");
    const source = {
      title: url.hostname,
      url: url.href,
      excerpt: `Public ${data.extension.toUpperCase()} dataset`,
      accessed: true as const,
    };
    const sources = mergeToolSources([source], current.tool_sources, 40);
    await client.query("UPDATE turns SET tool_sources=$2::jsonb WHERE id=$1", [
      scope.id,
      JSON.stringify(sources),
    ]);
  });
  return data;
}
