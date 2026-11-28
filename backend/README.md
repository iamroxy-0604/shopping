# 多源商品搜索后端

这是购物智能体的统一商品检索服务。前端只调用自己的 `POST /api/products/search`，淘宝与悦买的 AppSecret 只存在服务端环境变量中。`product-source.mjs` 会并行查询已配置的数据源、按来源交错合并商品，并在单一来源故障时保留其他来源的结果。

`product-source.mjs` 仍只负责正向关键词检索和来源统一，不接收排除词，也不执行 LLM 审核。Wit 模式会在 Python 侧通过独立的 `CategoryAuditAgent` 生成本轮查询、读取共享品类排除词，并对淘宝候选及悦买 anchor 做商品本体审核；只有审核通过的商品才会进入排序和商品卡。审核不足三件时最多换三组本轮查询继续检索，禁止用拒绝、存疑或未审核商品补齐。

Wit 正式链路现已在问卷和搜索之前加入 `ShoppingRequirement v1`：将自然语言拆分为品类、品牌、颜色、尺寸、价格、材质和开放属性，执行原文证据校验及受控同义词归一，再把 canonical category 与 aliases 传给品类审核。公开 `/api/chat` 和 `/api/desktop/chat` 请求格式不变；响应额外包含可选的 `requirementDebug` 开发摘要。

现在也包含一个可直接打开的 MVP 页面：启动服务后访问 <http://localhost:3000/>，即可输入需求、接收追问并查看商品卡片。

## 运营后台

1. 在桌面端注册一个专用运营账号。用与服务相同的账户库，在 `backend` 目录执行 `npm run operator -- grant <用户名>`。
2. 用该账号重新登录，然后打开 `/ops/`。如需撤销权限，运行 `npm run operator -- revoke <用户名>`。授权变更会撤销该账号已有的登录会话。
3. 可按用户名、昵称或 ID 查用户，撤销活跃会话、停用或恢复账号。每次操作都要求填写原因，操作和审计在一个数据库事务内完成。
4. 桌面导购发生错误、问卷降级或没有候选时，页面会显示运行编号。后台可按编号查询阶段和原因。后台问题记录保存运行编号、账户 ID、阶段、结构化原因码、时间和耗时。商品来源失败还会显示来源、规范化错误类型和可用的数字上游错误码。推荐分析失败后，页面仍展示已检索且通过筛选的候选商品，用户可以查看商品详情或重试分析。

账户库默认位于 `backend/data/accounts.sqlite3`，可用 `ACCOUNTS_DB` 覆盖。生产须通过 HTTPS 同源访问，反向代理应保留外部 Host。浏览器历史和收藏按账号隔离，旧版未标记归属的数据留在旧键中，页面不会读取或自动认领。新数据仍保存在当前浏览器。

端到端验收使用临时账户库、真实 Node HTTP 入口和浏览器，Wit 由本机测试夹具提供可控成功和失败响应。首次运行可用 `npx playwright install chromium` 安装测试浏览器，或设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指向本机 Chromium。运行 `npm run test:e2e:ops`。

## 启动

需要 Node.js 22.13+，账户存储使用内置 SQLite。

```powershell
cd backend
Copy-Item .env.example .env
# 在 .env 中填写真实密钥，不要把 .env 提交到 Git
$env:TAOBAO_APP_KEY = "你的 App Key"
$env:TAOBAO_APP_SECRET = "你的 App Secret"
$env:TAOBAO_ADZONE_ID = "116324050165"
npm test
npm start
```

若要运行 Wit 3.0 版导购，请先按 [wit_agent/README.md](../wit_agent/README.md) 配好 Python 3.12 和本地 Wit 3.0 源码，然后在 `backend` 目录执行 `npm run start:wit`。该命令会启动本机 Python Wit Agent 与现有 Node 商品接口，页面仍在 <http://localhost:3000/>。普通 `npm start` 保留旧版 Agent 作为对照实验 A/B 的入口。

请求示例：

```json
POST http://localhost:3000/api/products/search
{
  "query": "我想找日系出租屋桌面灯，预算100元以内",
  "filters": { "has_coupon": 1, "sort": "_total_sales" }
}
```

对话入口：

```http
POST http://localhost:3000/api/chat
```

```json
{
  "sessionId": "demo-user-1",
  "message": "我想找日系出租屋桌面灯，预算100元以内"
}
```

手机端结构化对话也支持 `POST /api/chat/stream`。请求仍使用 `sessionId`、`message`，回答追问时增加 `answer: { "questionId": "skinType|budget", "value": "..." }`。接口以 SSE 返回真实执行的 `phase` 事件，随后返回 `result`：

```text
event: phase
data: {"id":"understand","label":"需求分析","status":"completed"}

event: result
data: {"ok":true,"type":"results","message":"卡片前说明","items":[],"summary":"卡片后归纳","followups":[]}
```

以防晒霜为核心的任务会动态确认肤质和单件预算；已经在原话中给出的条件会跳过。商品搜索完成后才会返回商品卡，价格或购买链接缺失时保持缺失，不生成占位信息。

`/api/chat` 是当前 MVP 的 Agent 入口。普通 `npm start` 使用旧版进程内 Agent，适合对照；`npm run start:wit` 使用 Wit 3.0 工作流、SQLite 记忆与同一个商品接口。Wit 模式下前端还会发送本地稳定的 `userId`：新对话保留用户偏好，但不会沿用上一轮可比较商品。用户可在记忆栏发送删除指令。

返回 `items` 中的统一字段：`id`、`title`、`imageUrl`、`price`、`originalPrice`、`coupon`、`promotionUrl`、`shopName`、`sales`、`source`。

商品源通过环境变量配置：

```dotenv
SHOPPING_PRODUCT_SOURCES=taobao,yuemai
YUEMAI_BASE_URL=https://syh-open.senynet.com
YUEMAI_APP_KEY=replace_with_app_key
YUEMAI_APP_SECRET=replace_with_app_secret
```

未配置 `SHOPPING_PRODUCT_SOURCES` 时仍默认只使用淘宝，以兼容旧部署。悦买当前只接入只读 `goodsList` 商品查询；订单、付款、退款和回调不属于商品检索模块。

## 目前范围

- 已实现淘宝联盟 `taobao.tbk.dg.material.optional` 的 POST 请求、北京时间戳、HMAC-MD5/MD5 签名函数。
- 已实现悦买 `goodsList` 的 MD5 签名、表单请求、SKU 可售过滤与统一商品字段转换。
- 支持淘宝与悦买并行检索、来源 ID 隔离、交错合并和单源失败降级。
- 兼容 `taobao.tbk.dg.material.optional.upgrade` 推广者物料搜索升级版，支持关键词、价格和类目筛选。
- 同时兼容 `taobao.tbk.dg.material.recommend` 物料精选接口；该接口需要 `TAOBAO_MATERIAL_ID`，不支持直接传自然语言关键词。
- 已实现中文查询中的基础预算提取；复杂意图识别仍应放在后续 Agent 层。
- 已实现淘宝错误、超时、网络失败、HTTP 429 的统一错误码。
- 未实现网页抓取、模拟登录、自动下单。

## 日志

服务启动后会把每次对话的关键链路写入 `backend/logs/app.log`，包括用户输入、LLM 解析结果、最终搜索词、商品召回数量、过滤后的商品和排序结果。日志文件只保存在本地，不会提交到 GitHub。

## 重要提醒

`TAOBAO_APP_SECRET` 和 `YUEMAI_APP_SECRET` 不要写入前端、Markdown、截图或 Git。本项目不会把它们写入任何受版本控制的文件。

签名实现依据淘宝开放平台的官方协议：参数按 ASCII 排序并拼接，`sign_method=hmac` 使用 HMAC-MD5，`sign_method=md5` 使用 `MD5(secret + 拼接串 + secret)`。参考：[淘宝开放平台 API 调用协议](https://developer.alibaba.com/docs/doc.htm?articleId=101617&docType=1&treeId=153)。

## 权限排查记录

本项目调用的是 `taobao.tbk.dg.material.optional`（淘宝客-推广者-物料搜索），官方接口文档 ID 为 35896。`taobao.tbk.item.info.get`（官方文档 ID 24518）是另一支接口，只能根据商品 ID 查询详情，不能替代关键词搜索。若搜索接口返回 `isv.permission-api-package-limit`，需要在当前 AppKey 的权限包中单独确认物料搜索接口，而不是只确认“淘宝客公用物料信息查询”分类存在。

当前账号的“推广者商品物料获取”权限已实测支持 `taobao.tbk.dg.material.optional.upgrade`：输入“日系桌面灯”可以返回真实的日系灯具商品。不要把它误配成 `taobao.tbk.dg.material.recommend`，后者是固定物料精选接口，不支持 q 关键词。
## 相关内容搜索

此模块需要 Node.js 20.18.1+。`npm install` 安装 OpenCLI。`npm run start:wit` 同时启动 Node 和 Wit；小红书搜索还需要在本机 Chrome 登录小红书并启用 OpenCLI Browser Bridge。问卷完成后，Wit 会并行请求商品与帖子。帖子媒体下载到 `backend/data/content-media/`，通过受控的 `/api/content/media/` 路径展示；该目录不进入 Git。未登录、链接失效或媒体下载失败会返回可识别状态，不会伪造正文或媒体。

独立检查内容接口：向 `http://127.0.0.1:3000/internal/content/discover` POST `{"category":"台灯","scene":"书桌","limit":2}`。接口仅接受本机调用。运行 `npm test` 和仓库根目录下的 Wit pytest 测试可验证字段映射、追问与降级行为。

## 链接转接与 A2UI

先在 `link-bridge/` 执行 `npm install`，然后在 `backend/` 执行 `npm run start:wit`。启动脚本会将官方 `@a2ui/lit` Renderer 构建到购物页面。用户一次可粘贴最多 5 条公开 HTTP(S) 链接；后端复用 `link-bridge` 的解析器，按来源分别生成 `ContentRecord` 与 A2UI v0.9.1 消息，Wit 将记录留在当前会话。非商品内容显示为横向链接卡片，打开后在可滚动弹窗内切换；商品站点链接仅提供原商品页入口，不被当作已核验 SKU。

模型网关可用时，用户主动粘贴的链接仍由受控布局规划器选择文字、图片或视频优先；自动发现的小红书、B 站和知乎内容则调用 `link-bridge/src/llm-planner.mjs` 规划详情阅读顺序，再映射到当前 A2UI basic 组件。小卡预览保持规则布局，字体和边距仍由页面 CSS 决定。模型未配置、规划失败或内容没有可用正文与媒体时，详情自动回退到规则编排。旧会话在此改动前保存的内容记录没有 A2UI 消息，会显示普通预览。
