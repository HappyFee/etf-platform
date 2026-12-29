# 私享试点运维手册

执行状态以 V2-IMPLEMENTATION.md 为准。本次只交付可本地验证的影子试点。不是券商交易系统，不提供实盘收益或尾盘历史成交保证。

## 1. 复现和中断恢复

基线 c326961，分支 feat/v2-private。先检查 git status -sb，不要重置工作区。若只剩恢复压缩包，另建 c326961 的干净工作树，在根目录解压覆盖同名文件。恢复包是代码差量，不包含依赖、密钥、行情、数据库、浏览器账号和部署状态。确认 npm ci 后按下表重跑；失败即从相应模块续做。

|命令|通过条件|
|---|---|
|npm.cmd run verify:offline|本机首选，无需真实项目或渠道；自动运行 Python 全套、下行所列检查和隔离浏览器验收|
|npm.cmd run verify:v2|Vitest、PGlite 权限和核算、生产构建、影子构建、冻结时钟离线演练、主站、独立研究及试点 Playwright 全部退出 0|
|..\.data-venv\Scripts\python.exe -m unittest discover -s tests|行情抓取与独立研究测试退出 0|
|git diff --check|无格式错误|

离线验收需要预先安装项目依赖、浏览器和 Python 依赖。默认优先使用上级 .data-venv，可用 ETF_PYTHON 指定解释器。verify:offline 清除子进程中的业务配置，用测试域名替换云项目，不读取 Vite 的 .env 文件，浏览器测试拦截外网请求。模拟构建在 .shadow/offline-dist，禁止部署；不覆盖 dist。影子服务模拟用 PGlite 运行实际建表、激活、记账、写入信号、租约和导出 SQL，仅替换数据库时钟与外部传输，不需要真实 Supabase 或飞书。

需 Node >=22.12、Python 环境安装 scripts/requirements-data.txt 和 Playwright Chromium 或系统 Edge。单独运行 verify:v2 时使用根路径构建，试点 UI 测试需 VITE_SUPABASE_URL 与 VITE_SUPABASE_PUBLISHABLE_KEY；干净环境可临时填 https://mock.supabase.invalid 和 fixture，仅模拟测试构建，禁止把这个构建物上线。smoke-pilot 拦截浏览器远端请求，smoke-shadow 在临时目录内拦截 fetch，均不验证真实平台。不要在生产节点运行演练。生产注册安装入口，开发模式 npm.cmd run dev 不注册离线组件。

## 2. 数据库切换（人工操作，先预发布）

1. 以数据库管理员备份旧 schema、授权策略和 strategy_workspaces 全部内容，单独加密保管并在隔离项目恢复。暂停旧前端写入、清点活跃设备未同步的本地内容，执行 supabase/workspace-audit.sql 留基线。零行不等于备份成功。任何非 ok、策略或快照格式异常先人工处理。
2. 在测试项目 SQL Editor 按顺序执行 supabase/schema.sql（可重跑），再执行 supabase/pilot.sql（事务，一次性）。再运行 workspace-audit.sql，按用户对比 content_hash、strategy_count、snapshot_count，必须一致。旧版本直写会故意失败。更新客户端，登录前不显示上次云用户缓存，读异常时只读，冲突先导出再重载。未启用自动合并。用户原有本地/微信工作区继续独立，不充当 Supabase 授权。
3. 草稿用 workspace revision，保存只走 save_workspace。策略发布用 strategies 不可变行，以 (user_id,strategy_id,revision) 为标识，激活时从已保存草稿复制。不是双写：研究编辑不自动改发布配置。旧工作区不批量激活，用户手动确认。只把通过审核的 auth.users.id 加入 pilot_members。不要将管理员密钥交给浏览器。
4. 用两个预发布身份验证：没有邀请不可访问；A 建组合，B 查不到 A 的流水和信号，不能引用 A 的组合；A 退出后 B 不见 A 的数据。两端同版本修改只有一次成功；断网、过期链接、损坏 JSON、旧客户端和切号重复测试。后台复核数据库网络故障后的重试。通过后另行批准生产。
5. 回退：先禁用订阅、停止调度，再停用成员。保留账本和 runs，禁止清表重建；回退前端时仍保留 CAS 写保护，旧版只读。确需恢复旧库时先导出切换后的新流水与差量，隔离恢复、对比和人工合并；不能直接用旧备份覆盖新数据。

管理员在测试项目替换占位符。先开邀请：

```sql
insert into public.pilot_members(user_id) values ('<用户 UUID>');
```

邮箱登录后，组合账本 → 新建 20 日轮动策略，或选择已有兼容策略，等待同步后确认激活。起算日决定 interval 相位。组合独立于页面当前草稿，更新版本要显式再激活。使用模拟账本先录入初始资金、持仓和核对。切换正式手录是新建独立组合，不复用模拟流水。

## 3. 行情与定时任务

研究和尾盘是两条管线。原 Actions 是研究日线唯一发布者；旧行情文件保留兼容，构建自动产出 data/manifest.json 和 data/<sha256>.json，静态部署整体切换。没有 hash 匹配则不生成有效计划。追加跟踪公开标的可给 fetch-akshare-etf.py 传 --track 代码列表，不改变母池。不能向公共仓库上传账户、持仓或订阅清单，私有依赖并集仅在受信节点维护。历史 qfq 无法证明原价，超过 30% 跳变仅为隔离条件，不是断言公司行为、复权修复或完备检测。原档未覆盖的历史日历、单位和估算额仍存在不确定性。不要用量乘现价推断可成交额。

独立服务节点：安装依赖、执行 npm run shadow:build，保留 .shadow/engine 与持久化 .shadow/frames，所有任务工作目录为仓库根目录。节点校时、加密磁盘、独立系统用户，禁止公开此目录。真实密钥由服务管理器注入，不放 VITE_*、仓库或日志。

|环境变量|约束|
|---|---|
|SUPABASE_URL、SUPABASE_SERVICE_ROLE_KEY|仅受信服务。service_role 权限很高，试点建议独立项目。前端只用公开键。|
|ETF_SITE|已启用 Supabase 登录的 HTTPS 根域；配置认证回跳允许列表并实测带 run 参数的链接。|
|ETF_CALENDAR|绝对路径，JSON 升序交易日数组，独立于行情，涵盖预热、起算日前至少一日、T 和 T+1，每日与交易所核实。日历耗尽即失败。|
|ETF_FEED_PROVIDER|省略或 raw 为原通用源；tushare 为可选授权接口，两者不自动回退。|
|ETF_RAW_FEED、ETF_FEED_TOKEN|raw 模式的原价/权益 HTTPS 端点，可选 Bearer。不得传复权快照、伪造时间或将未知事件填成已核实。|
|TUSHARE_TOKEN、ETF_TUSHARE_PLAN|tushare 模式服务端令牌和受限目录内的私有 JSON 绝对路径，见文末。|
|FEISHU_A 等|每个已核验的私有飞书机器人一个环境变量，值为 HTTPS webhook。仅支持 open.feishu.cn 固定路径、不跟重定向；当前不支持需签名的机器人。|

端点 GET，参数 day=YYYY-MM-DD 和 slot=tail 或 review。返回下列结构；示例只展示一个点，不能直接用于信号。

```json
{"day":"2026-01-06","slot":"tail","source":"licensed-adapter","eventVersion":"verified-revision","basis":"raw",
 "series":{"510300":[{"date":"2026-01-06","price":1.02,"units":2,"dividend":0,
 "verified":true,"tradable":true,"observedAt":"2026-01-06T14:39:55+08:00","knownAt":"2026-01-06T14:39:56+08:00"}]}}
```

- 每只候选、替代和实际持仓都提供连续 N+1 个交易日。N 是涨幅窗口。历史必须为 T-1 及之前已确认的不复权收盘，今日为带源时间快照或已确认的收盘。每个交易日只允许一个点。knownAt 为价格、交易状态、权益等全部可知的最晚时间，receivedAt 由本机在完整收包时写。上游需核实权益公告、交易所停牌、报价可用性和交叉源分歧。原价单位元，units 为每旧份变更后的份额，dividend 为每旧份当日除息额；无事件须核实后显式传 1 与 0。未知或复杂事件置 verified=false。
- 复权只在收益链内处理，每日乘 (units × 当日原价 + dividend) / 昨日原收，现金按再投资口径。账本按实际到账；不从该式推导限价。14:40 前已收，年龄≤30秒、跨度≤15秒。持仓须上一个收盘后且截止前对账。仅等权固定池，无额外过滤，影子计划不含实盘委托。
- 由外部计划任务按北京时间执行下表。必须用独立监控接收非零退出码，防止调度器本身停机。不是靠浏览器、Vercel 请求或 GitHub Actions 准点唤醒。服务启动前用内部演练环境核查全部时间、端点、权限和推送确认。

|北京时间|节点命令|
|---|---|
|14:39:50|node scripts/shadow.mjs capture tail|
|14:40:00|node scripts/shadow.mjs run tail|
|14:40:10，之后每分钟至 14:44|node scripts/shadow.mjs send|
|14:42、14:46|node scripts/shadow.mjs watch tail|
|18:44:30|node scripts/shadow.mjs capture review|
|18:45:00|node scripts/shadow.mjs run review|
|18:47|node scripts/shadow.mjs watch review|

capture 每日每时隙只写一次，缺快照仍执行 run，记录 BLOCKED；同日同组合每时隙只允许一条记录。无调仓也可留痕。不要人工改冻结文件。review 复用原状态，不发第二条消息。缺收盘时保留阻断，不伪造盘后复核。升级引擎需保留旧版本与冻结原始数据。按私密 JSON 导出 signal_runs 完整行，执行 node scripts/shadow.mjs replay <文件> 校验输入摘要和决策本体，comparison 需与父记录另核对。

管理员在测试渠道认证归属和实际收件人后才启用，机器人消息只含日期及登录深链。数据库不存 webhook：

```sql
with c as (
 insert into public.notification_channels(user_id,label,secret_ref,verified_at)
 values ('<用户 UUID>','试点私信','FEISHU_A',now()) returning user_id,id
)
insert into public.subscriptions(user_id,portfolio_id,channel_id,enabled)
 select user_id,'<组合 UUID>',id,true from c;
```

仅当网关 code=0 且 HTTP 成功才标 accepted，不表示已读。超时和崩溃租约为 unknown，无幂等保证时不自动重发。过期或已换版本/已变持仓不发送。发送、监控任务独立于 run 的退出码；监控缺失、阻断、待处理和网关失败。禁用订阅或通知渠道可阻止后续认领，已在途消息不保证撤回。未验证设备不得开通。

## 4. 记账与放行

- 顺序记账，委托多笔成交分别录。实盘模式必须是券商真实成交价、数量、费用与日内唯一成交编号，参考价不产生实盘流水。发生时间北京时间，禁止倒序。双击用 client_key 与 ledger_seq 保护。网络异常先刷新核对，不盲目再录。
- 出入金和持仓转入前对旧持仓填不复权估值，按当时权益申购赎回份额；期末对账时填券商现金、份额、应收和原价，每行“代码 数值”，空表留空。净值只在有原始估值时显示，不以昨日价格延续。分红先应收再到账；折算填净增减份额及尾差。冲正仅限上一笔，历史错账、重复成交编号、对账不平需暂停并人工复核。
- 禁止以本地测试替代：真实行情许可、公司行为/停复牌核对、Supabase 生产迁移与回滚演练、真实设备签收、iOS 安装和内置浏览器登录、连续至少 20 个真实交易日影子期、1–2 人券商对账。只有全部满足零重复、零过期执行、零版本错配、现金到分和份额到份后才决定扩大范围。
- 本期明确不含券商交易、券商接口自动对账、日线伪尾盘、历史分钟撮合、动态池实盘、自动补发或历史插单、全量实盘偏差归因及多渠道。缺授权输入就阻断，不能把缺损数据清洗成漂亮绩效。
## 5. 放行检查与证据留存（续做）

以下工具均只读导出或使用本地模拟数据，不替代审批。数据库导出、券商对账单和完整冻结记录只放受控加密目录，不能放 public、Git 或恢复包。测试和真实证明分目录保存。

### 数据库

- npm.cmd test -- tests/migration.test.ts：从基线 c326961 的旧表和权限开始，放入旧数组和带快照的 JSONB 工作区；导出数据库，关闭后在另一实例恢复，执行两份迁移、核对、隔离测试。仅 PGlite 演练，不是 Supabase 生产备份。
- 真实环境按第 2 节操作。分别将 workspace-audit.sql 的完整结果导出 JSON 数组。执行 `node scripts/check-migration.mjs before.json after.json`。要求总人数与独立管理员清点一致、无空结果、结构异常、重复用户、策略数、快照数、修改时间或内容差异。两个导出不能取自同一次查询。核对不能代替备份和恢复测试。
- 当前 pilot.sql 是未发布的一次性建表脚本，新增 state_recorded_at。只在全新测试库使用。已有旧试点表的环境先停机备份、对比结构并单独迁移，禁止直接重复建表或回填早于实际确认的对账时间。新影子引擎 ID 为 fixed-return-tri-v2，旧记录须使用旧代码复核。

### 日历、时钟与 20 日证据

1. 用 `..\.data-venv\Scripts\python.exe scripts/export-calendar.py .shadow/calendar-2027.json` 导出本地候选日历，只创建新文件。更新日历时另取新文件名并逐日比对，保持历史首日及历史序列稳定。对照[上交所](https://www.sse.com.cn/disclosure/dealinstruc/closed/)和[深交所](https://www.szse.cn/English/services/trading/calendar/)的公告核实全区间，不能用周一到周五猜测跨年休市。确认后再配置 ETF_CALENDAR。
2. 完成 npm run shadow:build，在目标服务进程的环境中跑 `node scripts/shadow.mjs preflight`。可在命令末尾指定候选日历路径作预检。只检查本地格式和基础覆盖，不发请求、不显示密钥。available 仅统计从下一个采集点起有 T+1 的交易日；不足 20 日或缺环境变量会退出非零。另核实实际策略预热长度、时间同步、上游和网关授权。
3. 每天登记预期与实际采集、运行、渠道、设备签收和对账状态。非调仓日也要验证完整快照。数据库状态写入时间和业务时间均不得超过 14:40，盘后补录不会倒推可用状态。相同输入重试幂等，不同输入不得覆盖原时隙。
4. 指定一个组合和预定首日，把 supabase/shadow-audit.sql 的完整结果导出 JSON 数组。用当期独立核验的 ETF_CALENDAR，执行 `node scripts/shadow.mjs audit runs.json YYYY-MM-DD`。检查 20 个连续交易日、至少一次调仓、版本与账本序号、采集和入库时间、输入哈希、决策重放、父子状态与收盘差异、每个尾盘时隙恰有一个过期前被接受的网关回执、复核不重发。签收与故障演练另核实。改版本应当重新开始观察，不要筛掉失败日期。
5. `node scripts/smoke-shadow.mjs` 使用虚构时钟和拦截请求，包含 20 日的正反例。使用实际任务和数据库 RPC 生成 40 条尾盘/收盘记录，经 shadow-audit.sql 导出重放；另有 3 个异常日验证网关超时、租约中断和过期未发。不得把输出算作实际运行天数。实际阻断、晚到、重复、漏跑均需调查。

### 券商日结（每个账户单独操作）

先在手录组合中按顺序录入真实流水并在收盘后完成对账。用 supabase/broker-audit.sql 按单个组合和日期导出 JSON 数组 ledger.json。独立从券商日结单整理脱敏 statement.json，不要用站内数字回填券商文件。示例仅演示格式：

```json
{
  "business_day":"2026-01-05",
  "cash":"7994.00","equity":"10045.00",
  "positions":{"510300":1000},"receivables":{"510300":"50.00"},
  "fills":[{"fill_id":"01","kind":"buy","symbol":"510300","quantity":1000,"price":"2.001","fee":"5.00"}]
}
```

- `..\.data-venv\Scripts\python.exe scripts/check-broker.py ledger.json statement.json`。成交编号用字符串保留前导零，buy/sell 分开，拆成多笔的成交逐笔列出。成交单价最多六位小数，费用、现金、应收及总权益精确到分，份额为整数。无持仓和应收时填空对象，无成交填空数组。
- 最后一条必须为北京时间 15:00 后的 reconcile。支持同日冲正，拒绝跨日冲正、断序或重复成交。日结权益含应收；券商口径不同先人工列差异，不能为了通过验收修改原始回单。此工具不连接券商、不修改账本，不判断券商单据真伪。核验仅针对给定组合和日期，需另核对账户映射、出入金凭据和历日完整性。

## 可选：Tushare 原价适配器

仅完成本机 mock 契约测试，未验证真实账号、时延、HTTPS 可用性、时间字段样式或数据再分发权。前端公开键不参与；所有敏感材料留在受信节点，不放进 VITE_*、公开站点或 Git。先核对 [HTTP 数据协议](https://tushare.pro/document/1?doc_id=40)、[fund_daily](https://tushare.pro/document/2?doc_id=127) 和 [rt_etf_k](https://tushare.pro/document/2?doc_id=400) 授权，实时接口需单独开通 ETF 日线 RT。仅接受 HTTPS，无重定向。日线成交量/额和实时接口单位不同，此适配器只验正值，不将其用于容量或成交额排名。

1. 设置 ETF_FEED_PROVIDER=tushare、TUSHARE_TOKEN、ETF_TUSHARE_PLAN 和 ETF_CALENDAR。私有计划文件初始只需要 day、from、symbols。按最长 N 日窗口至少覆盖 T−N 至 T，包含所有候选、已持仓和替代资产的并集，不得删除未确认资产以绕过阻断。
2. 交易日提前运行 `node scripts/shadow.mjs prepare`。按代码取至 T−1 的历史原价，严格早于北京时间 14:39:30 完成。文件 .shadow/frames/YYYY-MM-DD-history.json 只创建一次，空缺日不插值。全量准备时间取决于配额，禁止尾盘临时串行抓历史。
3. 独立的权益与交易状态来源需在采集前原子更新同一文件，保留前三个字段和代码顺序。下面是假设仅一个标的、两日窗口的**不可用于生产**样例，用于说明字段；confirmed 必须有整段事件和状态已核实的证据，不能自动补 true。若存在未知状态，不确认该代码。

```json
{
  "day":"2026-01-06", "from":"2025-12-31", "symbols":["510300.SH"],
  "slot":"tail", "verifiedAt":"2026-01-06T14:39:45+08:00",
  "source":"synthetic-only", "eventVersion":"mock-1",
  "confirmations":{
    "510300.SH":{"confirmed":true,"tradable":true,"halted":[],
      "events":{"2026-01-06":{"units":2,"dividend":0.01}}}
  }
}
```

4. events 每日按旧份额记新份额倍率和现金分红；已核实无事件才可写空对象。halted 为窗口内不可交易日期数组，tradable 是当日该时隙的状态。verifiedAt 必须在当日 14:39:00 后且不晚于采集；review 改为 review 时隙并重新确认，时间不早于 15:00。保留来源凭证及版本。ETF 的开盘临停公告不能代替 14:40 的交易状态。
5. 继续按第 3 节时刻表采集和执行。tail 按沪深市场分别请求截面，显式请求 trade_time，要求含交易日期及秒的北京时间，不接受只有时分秒的未知日期。review 按 trade_date 取当日终值，15:00 是收盘观察时间，实际取得时间另存。供应商拒绝、无时间字段、重复报价、缺历史、停牌或权益未核实时，不允许受影响组合产生目标。即使 capture 非零也要继续 run 留 BLOCKED 记录。preflight 只检查本地基础字段，不等于授权及数据完整性通过。
6. 离线验证：`npm.cmd run verify:offline` 剥离真实令牌，交替模拟通用源与 Tushare，每种 10 日。先用授权测试账户确认时间和事件样式，再进行真实影子观察。排名、执行假设及对照见 [V2-ROTATION-REVIEW](V2-ROTATION-REVIEW.md)。
