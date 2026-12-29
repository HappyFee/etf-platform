import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

function index(rows) {
  if (!Array.isArray(rows) || !rows.length) throw Error("Empty audit: no migration evidence");
  const seen = new Map();
  for (const [i,row] of rows.entries()) {
    if (!row || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.user_id) ||
        !/^[a-f0-9]{64}$/.test(row.content_hash) || row.structural_check !== "ok" ||
        !Number.isSafeInteger(row.strategy_count) || row.strategy_count < 1 ||
        !Number.isSafeInteger(row.snapshot_count) || row.snapshot_count < 0 ||
        !Number.isFinite(Date.parse(row.updated_at)) || seen.has(row.user_id)) {
      throw Error("Invalid, duplicate or damaged audit row #"+(i+1));
    }
    seen.set(row.user_id,row);
  }
  return seen;
}

export function compareAudit(before,after) {
  const old=index(before), next=index(after);
  if (old.size!==next.size) throw Error("Workspace count changed");
  let strategies=0, snapshots=0;
  for (const [id,a] of old) {
    const b=next.get(id);
    if (!b || new Date(a.updated_at).getTime()!==new Date(b.updated_at).getTime() ||
        ["strategy_count","snapshot_count","content_hash"].some(k=>a[k]!==b[k]))
      throw Error("Workspace missing, modified or replaced");
    strategies+=a.strategy_count;
    snapshots+=a.snapshot_count;
  }
  return {users:old.size,strategies,snapshots};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [before,after]=process.argv.slice(2);
  if (!before || !after || pathToFileURL(before).href===pathToFileURL(after).href)
    throw Error("Expected separate before.json and after.json audit exports");
  const read=async file=>JSON.parse((await readFile(file,"utf8")).replace(/^\uFEFF/,""));
  console.log("Workspace audits match",compareAudit(await read(before),await read(after)));
}
