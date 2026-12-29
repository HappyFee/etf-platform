import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const dir = process.env.ETF_OFFLINE_VERIFY==="1" ? ".shadow/offline-dist/data/" : "dist/data/";
const bytes = await readFile(dir + "a-share-etf-bars.generated.json");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const {latestDate, generatedAt, priceAdjustment} = JSON.parse(bytes);
if (!latestDate || !generatedAt || priceAdjustment !== "qfq") throw Error("Expected dated qfq research archive");
await writeFile(dir + sha256 + ".json", bytes);
await writeFile(dir + "manifest.json", JSON.stringify({schema:1, sha256, latestDate, generatedAt, priceAdjustment}));
