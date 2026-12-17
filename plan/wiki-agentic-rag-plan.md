# Ace Wiki 证据检索与 Agentic RAG 计划

2026-11-26 · 仓库基线 `c8d352bf` · 待启动

目标是让 Ace 智能体回答企业问题时，能定位支撑关键结论的原文、在缺证时补查，并在版本冲突或证据不足时明确指出缺口。首轮验证使用本地 Wiki 和一套固定语料。企业连接器试点以共享知识库需求为启动条件。

## 当前基础

- Wiki 已有 FTS5 词法召回、向量融合、可选精排、一跳邻居和检索轨迹。检索返回页面及按词命中的上下文摘录，`wiki_read` 可读整页及邻居。Wiki Agent 已按提示词区分简单查询和分析研究，支持手动指定跨库范围。见 [检索实现](../packages/crew-wiki/src/crew/wiki/query.py#L64)、[Wiki Agent 工具](../packages/crew-wiki/src/crew/wiki/tools.py#L1233)、[Wiki Agent 工作流](../packages/crew-wiki/src/crew/wiki/presets/wiki.md#L20)。
- `WikiClaim` 已关联 `source_id`、`locator`、`excerpt`，编译器已有整理用语义分段。当前向量表以 `page_id` 为主键，向量由整页文本生成；Web 对话中的 Wiki 卡片打开知识页。这给段落检索和句级引用提供了接入点。见 [主张与证据结构](../packages/crew-wiki/src/crew/wiki/schemas.py#L203)、[编译用分段](../packages/crew-wiki/src/crew/wiki/compiler.py#L194)、[向量索引](../packages/crew-wiki/src/crew/wiki/vector.py#L121)、[对话 Wiki 卡片](../web/src/components/AgentTurn.tsx#L162)。
- 仓库已有 SciFact 和 CMRC2018 冻结检索对照。混合加精排相对词法的 SciFact Recall@5 从 75.04% 到 81.04%，CMRC2018 样本从 98.50% 到 100%。这些数据衡量文档检索，后续需要测引用是否支撑答案、整理后的 Wiki 是否胜过原文，以及线上延迟。见 [Wiki 评测报告](../docs/testing/wiki-benchmark.md#L201)。
- 本地查询按账号和知识库隔离；Team 外援使用绑定知识库的只读授权。`RawSource` 已有内容哈希、替代版本链及刷新状态，文件系统检索会筛掉被替代的 Source 页。共享业务库需要把同等约束落实到文档、段落及其派生内容。见 [KnowledgeService](../packages/crew-wiki/src/crew/wiki/service.py#L91)、[外援只读入口](../crew/gateway/interaction_bridge.py#L535)、[来源元数据](../packages/crew-wiki/src/crew/wiki/schemas.py#L82)、[词法结果版本筛选](../packages/crew-wiki/src/crew/wiki/store/_filesystem.py#L1092)。

## P0 · 冻结基线，交付可点击的原文证据

1. 用脱敏的真实工作样例和合成权限数据准备首批约 100 题。覆盖简单查找、跨文档多跳、长文档深处证据、版本冲突和无答案，分开发集与留出集。标注关键结论、必要证据及位置、有效版本和适用范围，给可回答与不可回答的情况分别计分。保留现有公开数据集的检索回归，另记录当前 Wiki Agent 的真实工具调用基线。
2. 在现有页级召回旁增加原文段落索引。优先按标题、页码、段落或表格位置切分，记录 `source_id`、版本或内容哈希、定位、原文摘录和父页面。首版用可核验的精确片段建立引用。旧条目缺少可靠位置时标为页面级来源，允许进入旧页面预览。段落索引可重建，刷新、删除和中断重试后以原文当前状态为准。
3. 把回答中的关键结论绑定到本次检索已返回且可重新授权读取的证据 ID。选择一个 Wiki 对话入口试点，点击引用打开原文定位，明确标记来源更新、失效或无权访问的状态。比较原文页、已整理 Wiki、两者结合；固定答案模型、数据快照和评测设置。已有页面卡片可继续作为导航入口。

建议验收线：已输出的引用 ID 在当前轮证据里均可解析；权限及来源失效用例中，刷新、删除或权限变化后重新检索和打开引用均正确处理；留出集可回答题的关键结论有可核验引用的比例至少 90%，已引用关键结论的原文支持率至少 95%。同时报告段落证据 Recall@5/10、正确回答率和正确弃答率，按题型展示分母与样例。目标值需在采集基线后确认，并在留出集评测前冻结。组件级诊断参考 [RAGCap-Bench](https://aclanthology.org/2026.aacl-long.245/)，固定语料与分离检索和问答评测参考 [BrowseComp-Plus](https://aclanthology.org/2026.acl-long.1023/)。

## P1 · 复杂问题按证据缺口追加检索

简单查询沿用当前检索路径。对跨来源、版本比较或首轮证据不足的问题，复用 Wiki Agent 和检索工具，验证一个有上限的流程：并行执行独立子查询，对有依赖的子问题用已找到的实体或版本做后续查询；合并候选后检查各子问题是否有原文证据。优先只补缺失的证据；出现来源冲突时检查日期、适用范围和权威性，仍有冲突则并列说明。预算用完时回答已证实的部分并明确缺口。

首版试验参数建议设为最多 3 条初始子查询和 1 轮补查。检索轨迹记录检索通道、子问题覆盖、停止原因、工具次数、延迟和 token 用量。重写时保留错误码、版本号及专有名词，严格使用请求已获授权的知识库范围。对照当前 Wiki Agent、增加段落证据后的 Wiki Agent、开启补查的 Wiki Agent，在相同语料和模型上逐题比较。

建议验收线：复杂题端到端正确率比仅增加段落证据的版本提升至少 10 个百分点，正确弃答率和原文支持率达到冻结基线，简单题 P95 相对当前路径增加不超过 10%；固定语料报告复杂题 P95 与单题模型成本。试点按题型保留代表性退步案例，预算和最终阈值在基线后冻结。查询规划和调用预算参考 [Microsoft Foundry IQ](https://learn.microsoft.com/en-us/azure/search/agentic-retrieval-overview)，缺证补查参考 [Google Cross-Corpus Retrieval](https://research.google/blog/unlocking-dependable-responses-with-gemini-enterprise-agent-platforms-agentic-rag/)。

## P2 · 共享业务库与一个连接器试点

有实际共享库和数据源需求时，挑一个原生提供文档级访问权限和变更游标的源。复用来源版本链，验证增量同步、删除、撤权和断点恢复。查询身份来自服务侧，召回和模型处理前筛掉不可访问的候选，打开引用时重新鉴权。多源 Wiki 页按可见证据生成，首版也可采用更严格的整页访问规则，覆盖摘要、邻居、缓存和外援输出。同步状态展示最近成功时间、滞后情况及失败原因；权限状态无法确认时排除受影响内容。

建议验收线：用两个权限不同的账号跑搜索、读段落、打开引用和 Team 外援入口；撤权生效后，受影响内容及其派生摘要在上述入口均不可见。模拟同步中断后重试，内容更新、权限变化和删除均收敛到源端状态。试点前按源端变更交付能力约定并测量内容和权限各自的同步时限。参考 [Glean 连接器](https://docs.glean.com/connectors/about) 和 [Foundry IQ 文档级权限](https://learn.microsoft.com/en-us/azure/search/search-document-level-access-overview)。

向量索引当前逐次读取库内全部向量计算相似度，段落索引会放大候选规模。P0 用代表性语料测索引大小、冷启动、更新与查询 P95，达到资源或延迟上限时再比较本地向量索引实现。关系检索也以整理后 Wiki 的多跳题收益决定是否继续扩展。见 [SQLite 向量查询](../packages/crew-wiki/src/crew/wiki/vector.py#L276)。
