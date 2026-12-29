// All dependencies must be installed in advance. Keep the mock browser build out of dist/.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const win=process.platform==="win32";
const venv=join("..",".data-venv",win?"Scripts/python.exe":"bin/python");
const python=process.env.ETF_PYTHON || (existsSync(venv)?venv:win?"python":"python3");
const env={...process.env};
for (const key of Object.keys(env)) {
  if (/^(?:VITE_|TUSHARE_TOKEN$|SUPABASE_|FEISHU_|ETF_|RESEARCH_SMOKE_URL$|SMOKE_PATH$)/i.test(key)) delete env[key];
}
Object.assign(env,{
  ETF_OFFLINE_VERIFY:"1",VITE_BASE_PATH:"/",VITE_SUPABASE_URL:"https://fixture.supabase.invalid",
  VITE_SUPABASE_PUBLISHABLE_KEY:"fixture-only",npm_config_offline:"true"
});
for (const [program,...args] of [
  [python,"-m","unittest","discover","-s","tests"],
  [process.execPath,process.env.npm_execpath,"run","verify:v2"]
]) {
  const result=spawnSync(program,args,{env,stdio:"inherit"});
  if (result.error) throw result.error;
  if (result.status!==0) process.exit(result.status??1);
}
console.log("Offline acceptance passed. Mock build: .shadow/offline-dist (never deploy).");
