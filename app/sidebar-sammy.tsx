import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AvatarPreset } from "../lib/voice-presets";
import { Sammy } from "./sammy";

const sidebarSprites = new Map<AvatarPreset, string>();

export async function SidebarSammy({ avatar }: { avatar: AvatarPreset }) {
  let inlineSrc = sidebarSprites.get(avatar);
  if (!inlineSrc) {
    const png = await readFile(join(process.cwd(), "public", "avatars", `${avatar}.png`), "base64").catch(
      () => undefined,
    );
    if (png) {
      inlineSrc = `data:image/png;base64,${png}`;
      sidebarSprites.set(avatar, inlineSrc);
    }
  }
  return <Sammy avatar={avatar} size={26} inlineSrc={inlineSrc} />;
}
