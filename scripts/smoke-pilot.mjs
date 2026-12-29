import { chromium } from "playwright";
import { preview, loadEnv } from "vite";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
const host="127.0.0.1", port=4178;
const origin="http://"+host+":"+port;
const url=new URL(process.env.ETF_OFFLINE_VERIFY==="1" ? process.env.VITE_SUPABASE_URL :
  loadEnv("production",process.cwd()).VITE_SUPABASE_URL);
const user="00000000-0000-4000-8000-000000000001";
const id="00000000-0000-4000-8000-000000000002";
const runId="00000000-0000-4000-8000-000000000003";
const server=await preview({preview:{host,port,strictPort:true}});
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.SMOKE_BROWSER_EXECUTABLE})
    .catch(()=>chromium.launch({channel:"msedge"}));
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:"block"});
  page.setDefaultTimeout(8000);
  page.on("pageerror",e=>console.error(e.message));
  await page.addInitScript(({key,user})=>localStorage.setItem(key,JSON.stringify({
    access_token:"fixture",refresh_token:"fixture",token_type:"bearer",expires_at:Math.floor(Date.now()/1000)+3600,
    user:{id:user,email:"test@example.invalid",user_metadata:{full_name:"试点测试"}}
  })),{key:"sb-"+url.hostname.split(".")[0]+"-auth-token",user});
  let workspace=null, portfolio=null, entries=[], saves=0, events=0, readError=false;
  await page.route("**/*",async route=>{
    const req=route.request(), target=new URL(req.url());
    if (target.origin===origin) return route.continue();
    if (target.origin!==url.origin) return route.abort();
    const endpoint=target.pathname.split("/").at(-1);
    const respond=json=>route.fulfill({json});
    if (endpoint==="strategy_workspaces") return readError?
      route.fulfill({status:400,json:{message:"fixture read failure"}}):respond(workspace?[workspace]:[]);
    if (endpoint==="pilot_members") return respond([{user_id:user}]);
    if (endpoint==="portfolios") return respond(portfolio?[portfolio]:[]);
    if (endpoint==="ledger_events") return respond(entries);
    if (endpoint==="signal_runs") return respond(portfolio?[{
      id:runId,portfolio_id:id,revision:1,ledger_seq:0,trade_day:"2026-01-05",slot:"tail",
      expires_at:"2026-01-05T14:45:00+08:00",result:{status:"TARGET",targets:[{symbol:"510300",weight:0.8}],
        rankings:[{symbol:"510300",periodReturn:.02}],reason:"影子观察，非交易指令"}
    }]:[]);
    if (endpoint==="save_workspace") {
      const body=req.postDataJSON();
      saves++;
      assert.equal(body.expected_revision,saves-1);
      workspace={...body,revision:saves};
      return respond(saves);
    }
    if (endpoint==="activate_strategy") {
      const body=req.postDataJSON();
      assert.equal(body.expected_revision,1);
      portfolio={id,strategy_id:body.strategy,name:body.portfolio_name,mode:body.account_mode,
        revision:1,cash:0,positions:{},receivables:{},ledger_seq:0};
      return respond(id);
    }
    if (endpoint==="post_event") {
      events++;
      const body=req.postDataJSON();
      assert.equal(body.expected_seq,0);
      portfolio.cash=body.event.amount;
      portfolio.ledger_seq=1;
      entries=[{seq:1,payload:body.event,occurred_at:body.event.at,after_state:{cash:portfolio.cash}}];
      return respond(1);
    }
    return route.abort();
  });
  await page.goto(origin+"/?pilot=1");
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("新建 20 日轮动策略").waitFor();
  assert.equal(saves,0);
  await button("新建 20 日轮动策略").click();
  await button("确认激活").click();
  await page.locator('[name="amount"]').fill("10000");
  await button("确认入金").click();
  await page.getByText("余额 10,000.00").waitFor();
  assert.equal(events,1);
  await page.context().setOffline(true);
  await page.getByText("网络中断",{exact:false}).waitFor();
  assert.equal(await button("确认入金").isDisabled(),true);
  await page.context().setOffline(false);
  await page.goto(origin+"/?run="+runId);
  await page.getByText("已失效",{exact:false}).waitFor();
  assert.equal(await button("确认入金").count(),0);
  await mkdir(".shadow/qa",{recursive:true});
  for (const width of [320,390,1365]) {
    await page.setViewportSize({width,height:880});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await page.screenshot({path:".shadow/qa/pilot-"+width+".png"});
  }
  readError=true;
  await page.reload();
  await page.getByText("fixture read failure",{exact:false}).waitFor();
  await page.waitForTimeout(850);
  assert.equal(saves,1);
  console.log("Pilot mock passed: login, explicit activation, entry, offline lock, expired deep link, load failure, widths 320/390/1365");
} finally {
  await browser?.close();
  await server.close();
}
