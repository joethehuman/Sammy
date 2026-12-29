// Invoked without service credentials, in the project VM only.
const { chromium } = require("/workspace/playwright/package");
(async () => {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({acceptDownloads:false});
    await page.goto(process.argv[2], {waitUntil:"domcontentloaded", timeout:14000});
    await page.locator("body").waitFor({timeout:3000});
    console.log(JSON.stringify({url:page.url(), title:await page.title(),
      text:(await page.locator("body").innerText()).slice(0,10000),
      links:await page.locator("a[href]").evaluateAll(links => links.slice(0,30).map(a=>({text:a.textContent.slice(0,90),url:a.href})))
    }));
  } finally { await browser.close(); }
})().catch(() => { process.exitCode = 1; });
