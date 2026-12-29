import { readSavedItems } from "../lib/family-content";
import type { SavedFilter } from "../lib/saved-filters";
import { householdUrl } from "../lib/household-controls";
import type { MemberProps } from "./member-route";
import { FilePreviewScope } from "./file-preview-scope";
import { SavedGallery } from "./saved-gallery";

export async function SavedPanel({
  userId,
  profile,
  kind,
  heading,
}: Pick<MemberProps, "userId" | "profile"> & { kind: SavedFilter; heading: React.ReactNode }) {
  const initial = await readSavedItems(profile.id, userId, { kind });
  return (
    <FilePreviewScope key={[userId, profile.id].join("/")}>
      <SavedGallery
        timeZone={profile.time_zone}
        heading={heading}
        key={profile.id}
        initial={initial}
        initialKind={kind}
        profile={profile.id}
        baseUrl={householdUrl(profile, "saved")}
      />
    </FilePreviewScope>
  );
}
