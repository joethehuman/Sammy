import { familySafeText } from "./family-policy";

export function gmailSendTool(slug: unknown) {
  return typeof slug === "string" && slug.split("@")[0] === "gmail_send_message";
}

export const gmailSendInstructions =
  "Propose a new plain-text email. Use {from, to, cc?, bcc?, subject, body}. " +
  "from is the member’s confirmed Gmail sending address. to, cc and bcc are arrays of email addresses. " +
  "Use the member’s indicated recipients. Ask for a missing or ambiguous address. Supply the subject and body as plain text.";

const address = /^(?=.{3,254}$)[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/u;
const maxRecipients = 20;

export function gmailSendArguments(input: Record<string, unknown>) {
  const { from, to, cc = [], bcc = [], subject, body } = input;
  if (
    Object.keys(input).some((key) => !["from", "to", "cc", "bcc", "subject", "body"].includes(key)) ||
    typeof from !== "string" ||
    !address.test(from) ||
    !familySafeText(subject, 200) ||
    /[\r\n\t]/u.test(subject) ||
    !familySafeText(body, 24_000)
  )
    return;
  const recipients = [to, cc, bcc];
  if (
    !recipients.every(
      (list) =>
        Array.isArray(list) &&
        list.length <= maxRecipients &&
        list.every((item) => typeof item === "string" && address.test(item)),
    )
  )
    return;
  if (!Array.isArray(to) || !to.length || recipients.flat().length > maxRecipients) return;
  return { from, to: to as string[], cc: cc as string[], bcc: bcc as string[], subject, body };
}

function subjectHeader(subject: string) {
  const words: string[] = [];
  let chunk = "";
  for (const character of subject) {
    if (Buffer.byteLength(chunk + character) > 42) {
      words.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => "=?UTF-8?B?" + Buffer.from(word).toString("base64") + "?=").join("\r\n ");
}

export function encodeGmailSend(args: NonNullable<ReturnType<typeof gmailSendArguments>>) {
  const recipients = (name: string, values: string[]) => name + ": " + values.join(",\r\n ");
  const body = Buffer.from(args.body.replace(/\r\n?|\n/g, "\r\n")).toString("base64");
  const mime = [
    "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
    "From: " + args.from,
    recipients("To", args.to),
    ...(args.cc.length ? [recipients("Cc", args.cc)] : []),
    ...(args.bcc.length ? [recipients("Bcc", args.bcc)] : []),
    "Subject: " + subjectHeader(args.subject),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...(body.match(/.{1,76}/g) ?? []),
    "",
  ].join("\r\n");
  return { gmail_data: { raw_mime: Buffer.from(mime).toString("base64url") } };
}
