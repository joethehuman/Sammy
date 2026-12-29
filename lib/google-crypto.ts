import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { googleDataConfigured } from "./google-config";

function key(purpose: string) {
  if (!googleDataConfigured()) throw new Error("Google credential encryption is unavailable");
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(process.env.SAMMY_GOOGLE_DATA_KEY!, "base64url"),
      "sammy/google",
      purpose,
      32,
    ),
  );
}

export function sealGoogleValue(value: string, context: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key("encryption"), nonce);
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([nonce, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString(
    "base64url",
  );
}

export function openGoogleValue(value: string, context: string) {
  const packed = Buffer.from(value, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key("encryption"), packed.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(packed.subarray(-16));
  return Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()]).toString("utf8");
}

export function equalGoogleStrings(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function signGoogleDispatch(payload: string) {
  return createHmac("sha256", key("gateway dispatch")).update(payload).digest("base64url");
}
