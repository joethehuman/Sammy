const googleFilePath =
  /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/[\w-]{8,200}\/edit$/;
const googleDrivePath =
  /^https:\/\/drive\.google\.com\/(?:file\/d\/[\w-]{8,200}\/view|drive\/folders\/[\w-]{8,200})$/;

export function isGoogleFileLink(url: string) {
  return googleFilePath.test(url) || googleDrivePath.test(url);
}

export function appendGoogleFileLinks(answer: string, links: readonly string[]) {
  const missing = [...new Set(links)].filter(
    (link) => isGoogleFileLink(link) && !answer.includes("](" + link + ")"),
  );
  if (!missing.length) return answer;
  return (
    answer +
    "\n\n" +
    missing
      .map((link) => {
        const product = googleFilePath.exec(link)?.[1];
        const label =
          product === "document"
            ? "Open Google Doc"
            : product === "spreadsheets"
              ? "Open Google Sheet"
              : product === "presentation"
                ? "Open in Google Slides"
                : "Open in Google Drive";
        return "[" + label + "](" + link + ")";
      })
      .join("\n\n")
  );
}
