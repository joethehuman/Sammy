export function ProfilePicture({
  id,
  name,
  color,
  version,
  size = 32,
}: {
  id: string;
  name: string;
  color: string;
  version: string | null;
  size?: number;
}) {
  return (
    <span
      className="member-picture"
      aria-hidden="true"
      data-initial={version ? undefined : [...name.trim()][0]?.toLocaleUpperCase("en-US")}
      style={{ width: size, height: size, background: `color-mix(in srgb, ${color} 24%, white)` }}
    >
      {version && <img alt="" src={`/api/profile-picture/${id}?v=${version}`} width={size} height={size} />}
    </span>
  );
}
