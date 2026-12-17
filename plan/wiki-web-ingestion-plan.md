# Ace Wiki 网页摄入优化计划

2026-11-27 · 仓库基线 `c8d352bf` · P0 和 P1 已实现

让用户能把单个网页或选定的公开文档目录存成可搜索、可追溯、可刷新的 Source。先解决单页缺正文、丢结构和静默截断，再用同一条摄入链路做批量导入。

## 基线证据

- **Agent URL 抓取**使用受控的公开 HTTP 请求，HTML 直接交给 `markdownify`，其他响应按文本解码。通用质量门主要检查空内容、乱码和控制字符。本地用两份合成 HTML 替换网络响应复现：正常文档的导航和页脚进入 Markdown，只有导航和页脚的应用空壳也通过校验。见 [URL 解析](../packages/crew-wiki/src/crew/wiki/parser.py#L610)、[质量校验](../packages/crew-wiki/src/crew/wiki/parser.py#L103)、[抓取授权](../packages/crew-wiki/src/crew/wiki/tools.py#L2128)。
- **桌面浏览器收藏**从当前标签页取 `article`、`main` 或 `body` 的纯文本，最多 8,000 字符，再带 URL 走 `/api/wiki/capture`，落为 `paste` 类型。现有 `wiki_refresh_source` 只接受 `url` 类型。见 [标签页提取](../crew/browser/tab_reading.py#L18)、[桌面保存](../desktop/src/ui/features/browser-panel.ts#L662)、[文本入口](../packages/crew-wiki/src/crew/wiki/service.py#L594)、[刷新入口](../packages/crew-wiki/src/crew/wiki/tools.py#L2374)。
- **来源发布和刷新**已有原文 Markdown、内容哈希、全文 Source 页和版本链。刷新遇到抓取错误会记录原因并保留旧版本。抓取成功但正文有变化时，当前代码先标记旧版本已替代，再发布新页。发布失败或命中历史重复时，两步需要一起检查。Agent URL 路径持久化的是转换后的 Markdown 与来源元数据，抓取响应的 HTML 未持久化。见 [统一发布](../packages/crew-wiki/src/crew/wiki/capture.py#L284)、[刷新和版本切换](../packages/crew-wiki/src/crew/wiki/tools.py#L2182)、[内容去重](../packages/crew-wiki/src/crew/wiki/store/_filesystem.py#L1766)。

## P0 让单页收藏得到完整、可核验的正文

1. 冻结一套中文和英文样本，覆盖静态文档、长文、代码块、表格、相对链接、JS 渲染页、空壳或登录提示页，以及只改导航和真改正文的两个版本。为每份样本标注必保留的原文与结构、应剔除的内容和预期结果。保存可重放的 HTML 或已渲染 DOM，额外选一批公开 URL 看真实端到端表现。
2. 把 Agent URL、在线文档和浏览器收藏接入可复用的提取与发布流程。HTML 先识别正文，再转结构化 Markdown，保留标题、代码块、列表、表格和可解析的链接。公开 URL 先用现有 HTTP 路径；动态内容用受控的渲染路径评估补齐，已打开的登录态页面由用户主动从当前标签页收藏。在线 PDF 等按响应类型和文件头复用已有文档解析器。为收藏使用独立的内容传输和上限策略，超限明确显示部分内容或失败状态。识别空壳、登录提示等结果，记录失败原因或给出可操作的恢复路径。参考 [Firecrawl Scrape](https://docs.firecrawl.dev/features/scrape)、[Firecrawl Local](https://docs.firecrawl.dev/quickstarts/firecrawl-local)。
3. 给来源保留请求 URL、最终 URL、页面标题、采集方式和时间、解析器版本，以及可用于原文引用的网页锚点或章节位置。公共 URL 以规范化 URL 识别来源，以正文哈希决定内容版本。保留影响正文的查询参数。登录态收藏以原会话授权和实际内容为准。复用 `RawSource`、全文 Source 发布与现有账号和知识库边界。评估将公开网页的原始响应或必要的正文快照单独保存，以支持重解析。记录正文哈希前只清理确定无关的导航与格式噪声，保留代码及有意义的空白。参考 [Firecrawl Change Tracking](https://docs.firecrawl.dev/features/change-tracking)。
4. 新版可读且可检索后再切换当前版本。显式覆盖重试、并发刷新、写入中断和正文回退到历史版本。对刷新失败保留上一版和原因。浏览器收藏保留采集方式，授权上下文无法重建时支持用户重新收藏。

**验收**　冻结样本中的关键原文片段与结构均可在 Source 中找到，长文末尾的测试标记可搜到或界面明确标记截断。空壳和登录提示不能显示为成功入库。单独修改导航不产生新版本，修改正文仅产生一个可用新版本。模拟发布失败、重复提交、并发刷新及回退到历史正文，当前可读版本仍符合预期。沿用现有上传、手工粘贴与 URL 刷新回归。公开样本单独报告有效正文比例、结构保留率和耗时 P95。

**接入决策**　Ace 复用现有 HTTP 请求、Markdown 解析器和桌面浏览器。Firecrawl 只用于公开文档的对照，运行时无 Firecrawl 依赖或 API 密钥。文档站导入增加纯 Python 的 Protego，用于正确匹配 `robots.txt` 的通配符和规则优先级。见 [Protego 规则支持](https://github.com/scrapy/protego#protego)。

## P1 从文档目录选择页面并批量导入

1. 遵循 `Map → 选择 → Batch Scrape` 的交互。给定公开文档入口，先从 sitemap 和站内链接发现候选，预览标题和 URL，用户选中后逐页调用 P0 的提取与发布。首个试点限定同域和指定路径，遵守 robots.txt，设置深度、页数、并发上限。参考 [Firecrawl Map](https://docs.firecrawl.dev/features/map)、[Batch Scrape](https://docs.firecrawl.dev/features/batch-scrape)、[Crawl 的范围控制](https://docs.firecrawl.dev/features/crawl#configuration-reference)。
2. 为导入批次保存逐页结果及失败原因。展示成功、重复和失败的数量，允许取消与仅重试失败页。每页关联规范 URL 和版本，重复运行或进程中断后恢复时复用已发布结果。用户可重新检查所选页面是否更新，暂时抓取失败时沿用 P0 的旧版本处理。

**验收**　在一份包含站外链接、重复 URL、范围外页面和模拟失败的文档站样本上，只有用户选中且在范围内的页面被入库，逐页结果与实际 Source 状态一致。取消并恢复或重跑后无重复发布。失败页可独立重试。首版以手动刷新验证版本收敛。

P0 产出的来源版本、标题锚点和原文可供 [Wiki 证据检索与 Agentic RAG 计划](wiki-agentic-rag-plan.md) 建段落索引和定位引用。文件上传入口的一致性可依据独立的上传样本评估。

## 交付记录

- Agent URL 和浏览器收藏共用 HTML 正文转换。浏览器传有上限的已渲染 HTML 快照，原有对话标签页引用继续使用短文本。收藏超限会提示用户。网页持久化 Markdown、来源 URL、抓取方式和标题锚点。需要登录态或客户端渲染的页面可以打开正文后收藏。见 [正文解析](../packages/crew-wiki/src/crew/wiki/parser.py#L626)、[标签页快照](../crew/browser/tab_reading.py#L35)、[来源模型](../packages/crew-wiki/src/crew/wiki/schemas.py#L101)。
- URL 刷新按规范 URL 和正文哈希识别重复。新版发布后切换，进程中断可依据已发布的来源恢复。测试覆盖并发刷新、发布失败、正文回退到历史版本和重启恢复。见 [刷新与发布](../packages/crew-wiki/src/crew/wiki/tools.py#L2235)、[刷新回归](../tests/wiki/test_tools.py#L1412)。
- Wiki Agent 提供 `wiki_map_site` 和 `wiki_import_site`。用户在对话里选择页面，系统按原站点和目录范围抓取，执行 `robots.txt` 规则。批次逐页记录结果，支持取消、恢复和仅重试失败页。见 [文档站发现](../packages/crew-wiki/src/crew/wiki/web_site.py#L1)、[操作入口](../packages/crew-wiki/src/crew/wiki/presets/wiki.md#L31)。
- 验证通过 617 项 Wiki、Gateway 和出网相关测试，并复跑了取消重试、刷新恢复和同站越界重定向的 3 项关键回归。桌面 `typecheck`、146 项浏览器与 Wiki 测试及新增的收藏按钮端到端调用测试通过。

### 公开文档对照

用 [Python 控制流](https://docs.python.org/3/tutorial/controlflow.html)、[Vue 中文模板语法](https://cn.vuejs.org/guide/essentials/template-syntax.html)、[MDN Array.map](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map) 和 [Python datetime](https://docs.python.org/3/library/datetime.html) 测试。逐页检查两个正文标记与三项预期 Markdown 结构，结构覆盖标题、代码块、表格和绝对链接。Ace 两版使用同一份响应正文，Firecrawl Cloud 通过公开 API 单独抓取相同 URL。四页各观测一次，最近秩 P95 等于四次中最慢的一次。

| 路径 | 正文标记齐全 | 结构项通过 | P95 |
| --- | ---: | ---: | ---: |
| Ace 改动前 | 4/4 | 12/12 | 2.47 秒 |
| Ace 改动后 | 4/4 | 12/12 | 2.51 秒 |
| Firecrawl Cloud | 4/4 | 12/12 | 4.21 秒 |

新提取器在 Vue 和 MDN 样本上保留预期正文与结构，同时生成的 Markdown 分别缩短约 34% 和 45%。合成样本另行覆盖导航噪声、空壳、登录提示和已渲染长文末尾。Firecrawl Local 的临时构建已停止，表中 Firecrawl 数据来自公开接口。
