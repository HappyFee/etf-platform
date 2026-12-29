import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";

const offline = process.env.ETF_OFFLINE_VERIFY === "1";
const liveUrl = offline ? undefined : process.env.RESEARCH_SMOKE_URL;
const server = liveUrl ? undefined : await preview({ preview: { host: "127.0.0.1", port: 4182, strictPort: true } });
const url = liveUrl || new URL(process.env.VITE_BASE_PATH || "/", "http://127.0.0.1:4182").href;
const browser = await chromium.launch(process.env.SMOKE_BROWSER_EXECUTABLE ?
  { executablePath: process.env.SMOKE_BROWSER_EXECUTABLE } : {}).catch(()=>chromium.launch({channel:"msedge"}));
try {
  const newPage = async (options={}) => {
    const page = await browser.newPage({...options, serviceWorkers: offline ? "block" : "allow"});
    if (offline) await page.route("**/*",route =>
      new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort());
    return page;
  };
  const page = await newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url, {waitUntil:"networkidle"});
  const active = page.getByTestId("active-strategy");
  const original = await active.inputValue();
  const data = await (await page.request.get(new URL("data/a-share-etf-bars.generated.json", url).toString())).json();
  const research = await (await page.request.get(new URL("data/research-etf-bars.generated.json", url).toString())).json();
  assert.equal(new Set(research.profiles.map(x => x.symbol)).size, 2);
  if (process.env.VERIFY_RESEARCH_ISOLATION === "1") assert.equal(research.profiles.some(x => data.requestedSymbols.includes(x.symbol)), false,
    "The two supplemental symbols are not inserted into the current dynamic pool");
  const coverage = data.requestedSymbols.filter(s => data.succeededSymbols.includes(s)).length;
  assert(coverage >= Math.ceil(data.requestedSymbols.length * 0.8));
  const busy = page.locator('.workspace[aria-busy="false"]');
  const metrics = page.getByRole("region",{name:"核心指标"});
  const expectMetrics = async (button) => {
    await page.getByRole("button",{name:button,exact:true}).click();
    await page.getByText(/仅用于历史研究：共同数据截至/).waitFor();
    await busy.waitFor();
    await metrics.waitFor();
    assert(!await page.getByRole("button",{name:"保存快照",exact:true}).isDisabled());
    return (await metrics.innerText()).replaceAll("\n"," ");
  };
  const fixed = await expectMetrics("全天候固定配置");
  assert.equal(await active.inputValue(), "research-fixed");
  const rotation = await expectMetrics("四资产动量轮动");
  assert.equal(await active.inputValue(), "research-rotation");
  assert.notEqual(fixed, rotation);
  await page.getByRole("button",{name:"信号跟踪",exact:true}).click();
  await page.getByText("只用于研究回测",{exact:true}).waitFor();
  await active.selectOption(original);
  await busy.waitFor();
  assert.equal(await page.getByText(/仅用于历史研究：共同数据截至/).count(), 0);
  await page.close();

  const absent = await newPage();
  await absent.route("**/research-etf-bars.generated.json", route => route.fulfill({status:404}));
  await absent.goto(url,{waitUntil:"networkidle"});
  await absent.getByRole("button",{name:"四资产动量轮动",exact:true}).click();
  await absent.getByText("独立研究行情或主行情未加载，本次不生成回测。",{exact:true}).waitFor();
  await absent.getByTestId("backtest-unavailable").waitFor();
  assert(await absent.getByRole("button",{name:"保存快照",exact:true}).isDisabled());
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({primaryDate:data.latestDate, coverage, pool:data.requestedSymbols.length,
    discovery:data.discoveryMode, researchDate:research.latestDate, bars:research.bars.length,fixed,rotation}));
} finally {
  await browser.close();
  await server?.close();
}
