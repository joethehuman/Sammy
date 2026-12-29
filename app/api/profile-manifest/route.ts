import type { MetadataRoute } from "next";
import { uuid } from "../../../lib/household";
import { householdUrl } from "../../../lib/household-controls";
import { avatarPresets } from "../../../lib/voice-presets";

// Installers may fetch this without cookies. Only describe public artwork and a
// launch URL; the workspace authenticates the member when the shortcut opens.
export function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const profile = query.get("profile") ?? "";
  const avatar = avatarPresets.find(({ id }) => id === query.get("avatar"));
  if (!uuid.test(profile) || !avatar) return new Response(null, { status: 404 });
  const startUrl = householdUrl(profile);
  const manifest: MetadataRoute.Manifest = {
    name: "Sammy",
    short_name: "Sammy",
    id: startUrl,
    start_url: startUrl,
    scope: "/",
    display: "standalone",
    icons: [192, 512].map((size) => ({
      src: `/sammy-icons/${avatar.id}/${size}.png`,
      sizes: `${size}x${size}`,
      type: "image/png",
    })),
  };
  return Response.json(manifest, { headers: { "Content-Type": "application/manifest+json" } });
}
