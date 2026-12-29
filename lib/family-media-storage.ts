import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { boundedBytes } from "./family-inference";
import { workspaceLimit } from "./workspace-files";

export function spaces() {
  const region = process.env.SPACES_REGION;
  const bucket = process.env.SPACES_BUCKET;
  const accessKeyId = process.env.SPACES_ACCESS_KEY_ID;
  const secretAccessKey = process.env.SPACES_SECRET_ACCESS_KEY;
  if (!region || !/^[a-z]{3}\d+$/.test(region) || !bucket || !accessKeyId || !secretAccessKey)
    throw new Error("Image storage needs setup.");
  return {
    bucket,
    client: new S3Client({
      region: "us-east-1",
      endpoint: `https://${region}.digitaloceanspaces.com`,
      maxAttempts: 2,
      credentials: { accessKeyId, secretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
    }),
  };
}

export const prefix = (profileId: string) => `sammy/${profileId}/`;
export const key = (profileId: string, id: string, kind: "image" | "pdf") =>
  `${prefix(profileId)}${id}.${kind === "pdf" ? "pdf" : "webp"}`;

export async function readMediaObject(
  profile: string,
  id: string,
  kind: "image" | "pdf",
  objectKey: string | null,
  signal?: AbortSignal,
) {
  const { client, bucket } = spaces();
  const timeout = AbortSignal.timeout(8000);
  const result = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: objectKey ?? key(profile, id, kind) }),
    { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout },
  );
  if (!result.Body) throw new Error("Missing saved artwork");
  return boundedBytes(new Response(result.Body.transformToWebStream()), workspaceLimit);
}
