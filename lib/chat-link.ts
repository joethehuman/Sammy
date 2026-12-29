export function chatLink(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    !/\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(?:internal|localhost|local|test|invalid)$/i.test(url.hostname)
  )
    return;
  return url;
}

export function* suppliedChatLinks(text: string) {
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    let candidate = match[0].replace(/[.,;!?]+$/, "");
    // Markdown and prose may close a link with a parenthesis. Keep balanced
    // parentheses that belong to the address itself.
    while (candidate.endsWith(")") && candidate.split(")").length > candidate.split("(").length) {
      candidate = candidate.slice(0, -1);
    }
    yield candidate;
  }
}
