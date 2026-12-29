export type GoogleChange = { title: string; detail?: string; content?: string; rows?: string[][] };

export type GoogleApprovalCard = {
  status: "preparing" | "pending" | "queued" | "running" | "complete" | "failed" | "unknown" | "declined";
  heading: string;
  actionLabel: string;
  available: boolean;
  account?: string;
  slideCount?: number;
  preview?: GoogleChange[];
  href?: string;
  linkLabel?: string;
  resumed?: boolean;
  gmail?: "send" | "read";
  email?: { from: string; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string };
};

export function googleApprovalReceipt(id: string) {
  return "[Review Google request](/account/google?approval=" + id + ")";
}

export const googleContinuationPrefix = "Continue my previous request using the approved Google result ";

export function googleApprovalReceiptId(answer: string | null) {
  return /^(?:Project update\. )?\[Review Google request\]\(\/account\/google\?approval=([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\)$/u.exec(
    answer?.trim() ?? "",
  )?.[1];
}
