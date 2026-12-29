import Link from "next/link";

export function AdminProfileBanner({ profileName }: { profileName: string }) {
  return (
    <aside className="admin-profile-banner" aria-label="Admin profile access">
      <strong>Viewing {profileName}’s profile as Admin</strong>
      <Link className="text-link" href="/account/household">
        Back to household
      </Link>
    </aside>
  );
}
