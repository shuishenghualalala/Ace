/**
 * Chat 流式处理 + 渲染入口（从 ui/index.ts 抽出，X2）。
 *
 * 这里集中了「会话消息流」相关的全部逻辑：流式分片 dispatch、回合结算、
 * 消息发送/撤回/编辑，以及与之强耦合的 DOM 渲染（renderChat /
 * patchStreamingTurn）。
 *
 * 与 index.ts 的解耦：本模块不 import index.ts（避免循环）。需要回调
 * openSession / renderWorkspaceHistory 的位置，通过模块级 registry（setCallbacks）
 * 由 index.ts 在 init 时注入——等价于 index.ts 内部函数互相调用的旧行为。
 *
 * 本文件所有函数均为「原样搬迁」，行为与抽离前的 index.ts 完全一致。
 */

import { getGatewayCursors, getLastGatewaySequences, isDuplicateGatewayChunk, noteGatewaySequence, peekGatewaySequence, touchStreamActivity } from './gateway-sequence';
import { noteDelta, noteDeltaBoundary, resetSession } from '../stream-reassembly';
import {
  type ChatMessage,
  type PendingMessage,
  type MessageRole,
  type SessionStatus,
  renderEmptyState,
  renderTodoProgressPanelHtml,
  renderWorkEmptyState,
  resolveTeamTurnFoldLabel,
  resolveTurnDurationMs,
  resolveTurnHeaderLabel,
  shouldShowTodoPanel,
} from '../chat-render';
import { patchTranscriptMarkdown } from '../components/transcript';
import { recordMessageChange } from '../conversation-message-changes';
import { recordTurn } from './usage-tracker';
import { onAfterFinal } from './cron-page';
import {
  getConversationScrollAnchor,
  invalidateConversationFold,
  renderConversation,
} from './conversation-renderer';
import { getLiveConversationTurn, getLiveTeamLabel, type LiveConversationTurn } from './conversation-dom-index';
import { attachCopyButtons } from './copy-button';
import { renderMermaidBlocks } from './mermaid-render';
import { queryPrimaryComposer } from './composer-scope';
import {
  commitDraftSession,
  composerWorkspaceId,
  createSessionInWorkspace,
  getSessionAgentDisplay,
  isDraftSession,
  refreshAllSessions,
  renderWorkspaceHistory,
  workspaceForSessionDispatch,
  type OpenSessionFn,
} from './workspaces';
import { syncComposerWorkspaceLabel } from './composer-toolbar';
import {
  primeTeamCollaborationIdentity,
  refreshKanbanBoard,
  scheduleRefreshKanbanBoard,
} from './board-hooks';
import { syncCraftLabel, syncComposerModelLabel } from './composer-toolbar';
import { syncModelUi } from './model-picker';
import { resetToAgentMode } from './session-mode';
import { isExternalTeamSession, persistDraftSessionModel, sessionDisplayModelLabel } from './session-model';
import { ensureNativeVisualCapability } from './native-visual-capability';
import { renderSystemOverview } from './system-page';
import { isInspectorOpen, getInspectorActiveTab, openBrowserWorkbench, openInspectorToTab, refreshInspector, refreshInspectorChrome, invalidateFileDiffCachePaths, setUsageSnapshot, resetPlanBoardDraft } from './inspector';
import { clearSiteAnnotationDraft, composeSiteAnnotationMessage, hasSiteAnnotationDraft } from './sites-page';
import {
  clearBlueprintAnnotationDraft,
  composeBlueprintAnnotationMessage,
  handleBlueprintSurfaceToolChunk,
  hasBlueprintAnnotationDraft,
} from './blueprint-surface';
import { shouldAutoOpenBrowserWorkbench } from './browser-auto-open';
import { syncRunningIntroSlot } from './running-intro';
import {
  applyBusyUi,
  discardEmptyOptimisticAssistant,
  newTurnRequestId,
  openTurnForRequest,
  resumeSessionGeneration,
  setBackendIdleHandler,
} from './session-busy';
import { cancelSessionStreamRecovery, getSessionStreamRecovery } from './session-stream-recovery';
import { clearScenarioChip, getArmedSubScenario } from './scenario-arm';
import { isRendererLoggedIn, requireRendererLogin } from './auth-gate';
import { interactiveOwnerKey } from './interactive-owner';
import { readTurnOutcome } from '../turn-outcome';
import {
  acceptFollowupReceipt, retireFollowupDecision, settleFollowupDecision, submitFollowupDecision, submittedFollowupAnswers,
  type ConfirmedFollowupReceipt,
} from './followup-actions';
import {
  formatFollowupAnswerMessage,
  isRuntimeStaffingFollowup,
} from '../followup';
import type { FollowupAnswer } from '../backend-client';
import { backendApi, type ChatChunk, type WikiIngestProgress } from '../backend-client';
import type { SendPayload } from '../api/transport';
import { isObservationDevLaunch } from '../../shared/observability';
import { makeSessionTitle } from './history-mapping';
import { applyFoldState, createChatRenderCoalescer, createStreamingPatchCoalescer } from '../render-utils';
import { getToolFold, setToolFold } from './fold-state';
import { renderSecurityBanner } from './security-banner';
import {
  assignSecurityMode,
  draftSecurityMode,
  finishFirstTurnSecurityMode,
  needsFirstTurnSecurityMode,
  revokeDraftFullAccess,
  type ConversationSecurityMode,
} from './security-approval';
import { loadFullAccessChoice } from './security-permission-settings';
import { renderModelFallbackBanner } from './model-fallback-banner';
import {
  applyMessageUpserts,
  chunkRequestId,
  featureEventFrameOf,
  hasGatewayDeltaSequence,
  isPlanControlStatus,
  isStreamToolBoundary,
  normalizeChunk,
  reduceChunk,
  reassembleChunkDelta,
  resolveBusyTransition,
  resolveTurnGate,
  USER_WAIT_CHUNK_KINDS,
  type UsagePayload,
} from '../reducers/chat-reducer';
import { featureEventRegistry } from './event-reducer-registry';
import {
  $,
  addSubscribedSessions,
  addSuppressedSession,
  appendSessionMessage,
  enqueuePending,
  ensureSessionBook,
  ensureSessionMessages,
  getTeamWikiReadGrant,
  getPendingQueue,
  getQueueHint,
  isBusySession,
  isDynamicKanbanSession,
  newMessageId,
  notify,
  promotePendingQueueItemAsRevision,
  removePendingQueueItem,
  removeSuppressedSession,
  replaceAttachments,
  replacePendingQueue,
  replaceSessionMessages,
  resetBook,
  patchBook,
  setEditFrom,
  setHistoryLoading as setHistoryLoadingState,
  setQueueHint,
  setSessionStatus,
  mergeSessionStatuses,
  state,
  type PendingFollowup,
  type Bookkeeping,
} from '../state';
import { renderAttachmentPreview } from './attachments';
import { messageStore, sessionStore } from '../stores/stores';
import { canSubmitDesktopChat, chatOutbox, desktopOutboxBridge, outboxQueueItem, outboxTurn, type OutboxObserver } from './chat-outbox';
import { MAX_CHAT_FRAME_BYTES } from '../../shared/chat-outbox';
import type { ComposerCheckpointRef } from '../../shared/renderer-checkpoint';
import type { TabKey } from '../state';
import { resolveChatRenderTargetId, openStudioChatPanel, isStudioView } from './studio-chrome-state';
import { isStreamDebugEnabled, logStream } from '../stream-debug';
import {
  acceptFirstText, beginFirstText, discardFirstText, endFirstText, observeFirstText, receiveFirstText,
} from '../first-text-timing';
import { reportRendererError } from '../renderer-error-report';
import { setDisabledWorkPreferenceIdsForTurn, takeDisabledWorkPreferenceIds, type UserAgentMention } from './composer-mention';
import { productModeStore } from '../stores/product-mode-store';

// ---------- registry: 由 index.ts 在 init 时注入的回调（破循环） ----------

let openSessionFn: OpenSessionFn = async () => {};
let setTabFn: (tab: TabKey) => void = () => {};
let queueEditDraft: { sessionId: string } | null = null;
let teamIdentityRefreshBound = false;


interface DispatchOptions {
  requestId?: string;
  canStart?: () => boolean;
  preparedSession?: { workspaceId: string };
  subScenario?: string;
  planActive?: boolean;
  clientIntent?: 'revision';
  optimisticUserMessageId?: string;
  wikiConfirmationId?: string;
  externalWikiReadKbId?: string;
  workDisabledPreferenceIds?: string[];
  userMentions?: UserAgentMention[];
  queuedItem?: PendingMessage;
  composerCheckpoint?: ComposerCheckpointRef;
}
/**
 * index.ts init 时调用，把 openSession / setTab 等顶层入口注入本模块。
 * 语义等价于抽离前这些函数作为 index.ts 顶层函数互相直接调用。
 */
export function setChatCallbacks(opts: { openSession: OpenSessionFn; setTab: (tab: TabKey) => void }): void {
  openSessionFn = opts.openSession;
  setTabFn = opts.setTab;
  // 后端状态同步确认会话已 idle 时的兜底：final 帧丢失（登出围栏吞帧、重连门拦丢弃）
  // 时本地待发队列会一直卡住并常显「正在排队…」，借此继续派出队首、清掉过期提示。
  setBackendIdleHandler((idleSessionId) => {
    if (getPendingQueue(idleSessionId).length > 0) {
      consumePending(idleSessionId);
    }
    if (getPendingQueue(idleSessionId).length === 0 && getQueueHint(idleSessionId)) {
      setQueueHintWithUi(idleSessionId, '');
    }
  });
  if (!teamIdentityRefreshBound && typeof window !== 'undefined') {
    teamIdentityRefreshBound = true;
    window.addEventListener('team-collaboration:updated', ((event: Event) => {
      const sessionId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (sessionId && sessionId === state.activeSessionId) renderChat();
    }) as EventListener);
  }
}

/** Open a session through the current renderer owner, then switch to chat. */
export async function openSessionInChat(sessionId: string): Promise<void> {
  if (!sessionId) return;
  await openSessionFn(sessionId);
  setTabFn('chat');
}

// ---------- Wiki ingest 进度帧转发（Phase 2） ----------
// wiki.ingest_progress 是 /api/wiki/ingest 推到某个会话的带外进度事件，不属于对话回合，
// 不进 reducer；经回调转发给订阅者（wiki-page 由 index.ts 组合根注入，chat 侧不 import wiki-page）。
let wikiIngestProgressCallback: ((progress: WikiIngestProgress) => void) | null = null;
/** 后台 Wiki 整理的终态事件可能因 completion 投递与 replay 重复，通知按 task/status 去重。 */
const notifiedWikiIngestTasks = new Set<string>();

export function setWikiIngestProgressCallback(cb: ((progress: WikiIngestProgress) => void) | null): void {
  wikiIngestProgressCallback = cb;
}

/** 供 wiki feature reducer 触发已注册的 wiki.ingest_progress 订阅者。
 *  业务处理归属 wiki feature，callback pub-sub 暂留 chat-controller。 */
export function invokeWikiIngestProgressCallback(progress: WikiIngestProgress): void {
  wikiIngestProgressCallback?.(progress);
}

// ---------- 专用 Wiki Agent 发送参数 ----------
// Wiki Agent 消息需带 wiki_kb_id。
// 会话状态由 features/wiki-agent.ts 维护，经此注册口注入 resolver；chat 侧不 import wiki-agent
// （与 setWikiIngestProgressCallback 同一解耦模式）。
export interface WikiSendExtras {
  wikiKbId: string;
}
let wikiSendExtrasResolver: ((sessionId: string) => WikiSendExtras | null) | null = null;

export function setWikiSendExtrasResolver(fn: ((sessionId: string) => WikiSendExtras | null) | null): void {
  wikiSendExtrasResolver = fn;
}

// ---------- 小读取包装（原 index.ts 顶层） ----------

export function getMessages(sessionId: string): ChatMessage[] {
  return ensureSessionMessages(sessionId);
}

export function bookFor(sessionId: string): Bookkeeping {
  return ensureSessionBook(sessionId);
}

export function isBusy(sessionId: string): boolean {
  return isBusySession(sessionId);
}

async function ensurePlanModeForSession(sessionId: string, planActive: boolean): Promise<void> {
  if (!planActive) return;
  const book = bookFor(sessionId);
  if (book.planActive) return;
  const sent = await state.socket?.planEnter(sessionId);
  if (sent) {
    patchBook(sessionId, { planActive: true, pendingPlan: null });
  }
}

// ---------- 连接状态同步（composer 模型标签等） ----------

export function updateGatewayDot(): void {
  syncModelUi();
  syncComposerModelLabel();
  renderSystemOverview();
}

export function updateComposerControls(): void {
  // ComposerView subscribes to stores and owns the execution controls.
  renderSecurityBanner();
  renderModelFallbackBanner();
}

export function scrollChatToBottom(): void {
  // 旧行为：每个 delta / 每次 renderChat 都无条件 scrollTop = scrollHeight，
  // 用户在流式输出时无法上滑浏览历史——被强制拉回底部。
  // 新行为：通过 scroll-anchor 的 stickyBottom 模型——
  //   - 用户停在底部时才追底（pinToBottomIfSticky）；
  //   - 用户上滑后 stickyBottom disarmed，不追底；
  //   - 用户提交新消息 / 切会话时显式 jumpToBottom 重置 sticky。
  // 保留函数名 scrollChatToBottom 作为外部入口的兼容签名，内部改用 anchor 软钉。
  requestAnimationFrame(() => {
    const anchor = getConversationScrollAnchor(resolveChatRenderTargetId(isStudioView()));
    anchor.pinToBottomIfSticky();
  });
}

// ---------- scroll anchor：会话内 stickyBottom 管理 ----------
// 实例按容器 id 多实例化（conversation-renderer.getConversationScrollAnchor），
// 主对话 / 工作室 / Wiki 问答面板各自独立。

/** 用户提交新消息 / 切会话 / 空→非空 时调用：强制跳到底部并重置 sticky。 */
export function jumpChatToBottom(): void {
  requestAnimationFrame(() => {
    getConversationScrollAnchor(resolveChatRenderTargetId(isStudioView())).jumpToBottom();
  });
}

/** 用户主动点了「回到底部」按钮（未来 UI 扩展用）。当前 scroll-anchor 模型下，
 *  用户只要滚回底部 stickyBottom 会自动 re-arm，所以这个入口主要用于显式场景。 */
export function forceChatScrollToBottom(): void {
  jumpChatToBottom();
}

// ---------- busy / status / queue 的 UI 联动 ----------

export function setBusyWithUi(sessionId: string, val: boolean): void {
  applyBusyUi(sessionId, val);
  syncTurnDurationTicker();
}

export function setStatusWithUi(sessionId: string, status: SessionStatus): void {
  // 状态隔离：setSessionStatus 内部短路，仅在 status 真变化时写 store。
  // 行 UI（status class + spinner）由 workspaces.ts 的 sessionStatuses 订阅统一局部 patch，
  // 不再走整树 renderWorkspaceHistory，避免流式期间 spinner 元素被重建导致动画抽搐。
  setSessionStatus(sessionId, status);
}

export function setQueueHintWithUi(sessionId: string, hint: string): void {
  setQueueHint(sessionId, hint);
}

// ---------- fold / 文件卡事件委托 ----------
// 已随渲染主体迁入 conversation-renderer.ts（ensureFoldDelegation / ensureFileChangesDelegation），
// 主对话经 renderConversation 间接绑定；wiki-agent 直接复用 conversation-renderer 的版本。

function collapseLatestAgentProcess(sessionId: string): void {
  const messages = getMessages(sessionId);
  let end = messages.length - 1;
  while (end >= 0) {
    const msg = messages[end];
    const role = msg?.role;
    if (role === 'assistant' || (role === 'status' && !msg?.workflowProgress) || role === 'error') break;
    end -= 1;
  }
  if (end < 0) return;
  let start = end;
  while (start > 0) {
    const msg = messages[start - 1];
    const role = msg?.role;
    if (role === 'assistant' || (role === 'status' && !msg?.workflowProgress) || role === 'error') start -= 1;
    else break;
  }
  const turnId = messages[start]?.id;
  if (!turnId) return;
  // plan_review 是服务端推送的系统事件，折叠上一回合属于"自动折叠"，只写本次运行的
  // 内存态（applyFoldState），不持久化到 localStorage——否则用户从未手动折叠的回合
  // 重启后会被还原成折叠。手动折叠仍走 ensureFoldDelegation 的 toggle → setTurnFold。
  applyFoldState(turnId, false, {
    unfolded: state.userUnfoldedTurns,
    folded: state.userFoldedTurns,
  });
  invalidateConversationFold(sessionId, turnId);
}

/** 流式渲染合并：同一帧内多次 schedule 只触发一次 renderChat，
 *  把 delta 30/s 的全量 innerHTML 重绘降到每帧 ≤1 次（P2-3）。 */
const scheduleChatRender = createChatRenderCoalescer(
  () => renderChat(),
  (cb) => requestAnimationFrame(cb),
);

const streamingPatchCoalescer = createStreamingPatchCoalescer(
  ({ sid, assistantId }) => {
    if (sid === state.activeSessionId && !patchStreamingTurn(sid, assistantId)) scheduleChatRender();
  },
  (cb) => requestAnimationFrame(cb),
);

const pendingMessageSignals = new Set<string>();
const flushMessageSignals = createChatRenderCoalescer(() => {
  const pending = [...pendingMessageSignals];
  pendingMessageSignals.clear();
  for (const sid of pending) notifyMessagesChanged(sid);
}, (cb) => requestAnimationFrame(cb));

function notifyMessagesChanged(sessionId: string | null): void {
  if (sessionId) pendingMessageSignals.delete(sessionId);
  window.dispatchEvent(new CustomEvent('messages:changed', { detail: { sessionId } }));
}

/** 执行中回合：每秒刷新一次「已等待」标签（不依赖 WS 分片到达频率）。 */
let turnDurationTicker: number | null = null;

type LiveRole = 'assistant' | 'team_internal';
const latestStreaming = new WeakMap<ChatMessage[], Partial<Record<LiveRole, ChatMessage | null>>>();

function latestStreamingMessage(messages: ChatMessage[], role: LiveRole): ChatMessage | null {
  const cached = latestStreaming.get(messages) ?? {};
  if (cached[role] !== undefined) return cached[role];
  let latest: ChatMessage | null = null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === role && message.streaming) {
      latest = message;
      break;
    }
  }
  cached[role] = latest;
  latestStreaming.set(messages, cached);
  return latest;
}

function sessionNeedsLiveTurnTimer(sessionId: string): boolean {
  if (!sessionId) return false;
  if (isBusy(sessionId)) return true;
  const messages = getMessages(sessionId);
  return Boolean(latestStreamingMessage(messages, 'assistant') || latestStreamingMessage(messages, 'team_internal'));
}

function stopTurnDurationTicker(): void {
  if (turnDurationTicker != null) {
    window.clearInterval(turnDurationTicker);
    turnDurationTicker = null;
  }
}

function syncTurnDurationTicker(): void {
  const sid = state.activeSessionId;
  if (sid && sessionNeedsLiveTurnTimer(sid)) {
    if (turnDurationTicker == null) {
      turnDurationTicker = window.setInterval(() => {
        const active = state.activeSessionId;
        if (!active || !sessionNeedsLiveTurnTimer(active)) {
          stopTurnDurationTicker();
          return;
        }
        // 保留单 Agent/专家团原 patch 路径；Team 仅在原路径无活跃
        // assistant 时追加旁路适配，共用同一个 ticker，不新建定时器。
        if (!patchActiveStreamingTurnLabel(active)) patchActiveTeamTurnLabel(active);
      }, 1000);
    }
  } else {
    stopTurnDurationTicker();
  }
}

/** 单测用：重置计时器状态。 */
export function _resetTurnDurationTickerForTests(): void {
  stopTurnDurationTicker();
}

/** 单测用：重置待发队列编辑草稿，避免模块级状态跨用例残留。 */
export function _resetQueueEditDraftForTests(): void {
  queueEditDraft = null;
}

const renderedComposerTodos = new WeakMap<HTMLElement, { todos: Bookkeeping['todos']; open: boolean }>();

export function renderTodoSlot(): void {
  const slot = queryPrimaryComposer('.chat-todo-slot');
  if (!slot) return;
  const sessionId = state.activeSessionId;
  const todos = sessionId ? bookFor(sessionId).todos : [];
  if (!shouldShowTodoPanel(todos)) {
    if (slot.childNodes.length) slot.replaceChildren();
    renderedComposerTodos.delete(slot);
    return;
  }
  // 默认折叠：输入框上方只露出当前步骤 + x/x，点开再看全表。
  const open = getToolFold('todo:current') ?? false;
  const previous = renderedComposerTodos.get(slot);
  if (previous?.todos === todos && previous.open === open) return;
  renderedComposerTodos.set(slot, { todos, open });
  slot.innerHTML = renderTodoProgressPanelHtml(todos, open, 'todo:current');
  const btn = slot.querySelector<HTMLElement>('[data-todo-panel-toggle]');
  if (btn) {
    btn.onclick = () => {
      const key = btn.getAttribute('data-todo-panel-key');
      if (!key) return;
      const isOpen = btn.getAttribute('aria-expanded') === 'true';
      setToolFold(key, !isOpen);
      renderTodoSlot();
    };
  }
}

// ---------- patchStreamingTurn（流式增量） ----------

/**
 * 流式正文增量 patch（P2-3）：只更新当前 streaming 回合的正文 + 计时 label，
 * 不重建整棵消息树。修两个问题：
 *  1. 长会话下每帧全量 innerHTML 重绘 → 卡顿；
 *  2. 每帧重建会销毁用户正在交互的 <details>，导致手动展开/折叠状态丢失。
 * 找不到目标（首片未渲染 / 切换会话 / 结构变化）→ 返回 null，调用方回退全量 render。
 */
interface StreamingTurnTarget {
  dom: LiveConversationTurn;
  messages: ChatMessage[];
  index: number;
  msg: ChatMessage;
}

const streamingMessagePositions = new WeakMap<LiveConversationTurn, number>();

function resolveStreamingTurnTarget(sid: string, assistantId: string): StreamingTurnTarget | null {
  if (sid !== state.activeSessionId) return null;
  const containerId = resolveChatRenderTargetId(isStudioView());
  const root = document.getElementById(containerId);
  if (!root) return null;
  const dom = getLiveConversationTurn(root, sid, assistantId);
  if (!dom) return null;
  const messages = getMessages(sid);
  let index = streamingMessagePositions.get(dom) ?? -1;
  if (messages[index]?.id !== assistantId) {
    // Immutable content-only updates keep the verified slot. A new unit or a
    // history splice needs one backward lookup, usually close to the tail.
    for (index = messages.length - 1; index >= 0; index--) {
      if (messages[index]?.id === assistantId) break;
    }
    if (index < 0) return null;
    streamingMessagePositions.set(dom, index);
  }
  return { dom, messages, index, msg: messages[index]! };
}

function scheduleStreamingTurnPatch(sid: string, assistantId: string): boolean {
  const target = resolveStreamingTurnTarget(sid, assistantId);
  if (!target?.dom.text || !target.dom.root.contains(target.dom.text)) return false;
  streamingPatchCoalescer.schedule({ sid, assistantId });
  return true;
}

function scheduleThinkingTurnPatch(sid: string, assistantId: string): boolean {
  const target = resolveStreamingTurnTarget(sid, assistantId);
  if (!target?.msg.thinking || !target.dom.thinking) return false;
  streamingPatchCoalescer.schedule({ sid, assistantId });
  return true;
}

function patchStreamingTurnLabel({ dom, messages, index: idx }: StreamingTurnTarget): boolean {
  const labelEl = dom.label;
  if (!labelEl) return false;

  let i = idx;
  while (i > 0) {
    const prev = messages[i - 1];
    if (prev.role === 'user' || (prev.role === 'status' && prev.agentName) || (prev.role === 'status' && prev.workflowProgress)) break;
    i -= 1;
  }
  let j = idx + 1;
  while (j < messages.length) {
    const next = messages[j];
    if (next.role === 'assistant' || next.role === 'error' || (next.role === 'status' && !next.agentName && !next.workflowProgress)) j += 1;
    else break;
  }
  const batch = messages.slice(i, j);
  if (!batch.some((m) => m.streaming === true)) return false;

  const durationMs = resolveTurnDurationMs(batch, { isLive: true });
  // 顶部计时头统一「已工作 X 分 X 秒」；Liveness 由 spinner + --live 样式表达。
  const label = resolveTurnHeaderLabel(durationMs);
  if (labelEl.textContent !== label) labelEl.textContent = label;
  return true;
}

function patchActiveStreamingTurnLabel(sid: string): boolean {
  const assistant = latestStreamingMessage(getMessages(sid), 'assistant');
  const target = assistant ? resolveStreamingTurnTarget(sid, assistant.id) : null;
  return target ? patchStreamingTurnLabel(target) : false;
}

/** Team Turn 对现有计时器的薄适配；不参与普通 assistant 回合。 */
function patchActiveTeamTurnLabel(sid: string): boolean {
  if (sid !== state.activeSessionId || !isExternalTeamSession(sid)) return false;
  const message = latestStreamingMessage(getMessages(sid), 'team_internal');
  if (!message) return false;
  const containerId = resolveChatRenderTargetId(isStudioView());
  const root = document.getElementById(containerId);
  const label = root ? getLiveTeamLabel(root, sid, message.id) : undefined;
  if (!label) return false;
  const renderMessage: ChatMessage = { ...message, role: 'assistant' };
  const durationMs = resolveTurnDurationMs([renderMessage], { isLive: true });
  label.textContent = resolveTeamTurnFoldLabel(message, durationMs, true);
  return true;
}

const patchedStreamingMarkdown = new WeakMap<HTMLElement, string>();

function patchLiveMarkdown(element: HTMLElement, content: string): void {
  if (patchedStreamingMarkdown.get(element) === content) return;
  for (const root of patchTranscriptMarkdown(element, content, true)) {
    attachCopyButtons(root);
    void renderMermaidBlocks(root);
  }
  patchedStreamingMarkdown.set(element, content);
}

function foregroundChatContainer(sid: string): HTMLElement | null {
  if (sid !== state.activeSessionId || document.visibilityState === 'hidden') return null;
  const container = document.getElementById(resolveChatRenderTargetId(isStudioView()));
  return container && (!container.checkVisibility || container.checkVisibility()) ? container : null;
}

function patchStreamingTurn(sid: string, assistantId: string): boolean {
  const target = resolveStreamingTurnTarget(sid, assistantId);
  if (!target) return false;
  const { dom, msg } = target;
  const { text: textEl, thinking: thinkingEl } = dom;
  if (msg.content && (!textEl || !dom.root.contains(textEl))) return false;
  if (textEl) {
    textEl.classList.remove('typing-inline');
    patchLiveMarkdown(textEl, msg.content);
    observeFirstText(sid, 'patch', () => foregroundChatContainer(sid));
  }
  if (thinkingEl && msg.thinking != null && patchedStreamingMarkdown.get(thinkingEl) !== msg.thinking) {
    const followThinkingOutput = (
      thinkingEl.scrollHeight - thinkingEl.scrollTop - thinkingEl.clientHeight
    ) <= 24;
    patchLiveMarkdown(thinkingEl, msg.thinking);
    if (followThinkingOutput) thinkingEl.scrollTop = thinkingEl.scrollHeight;
  }
  // 实时计时：以整回合 batch 为准（工具阶段可能无正文 data-text-for，但仍需刷新 label）。
  patchStreamingTurnLabel(target);
  scrollChatToBottom();
  return true;
}

// ---------- renderChat（渲染主体已抽离到 conversation-renderer.ts） ----------
// X3b keyed 增量 diff 的 unit-plan 构建 / sig / diff apply / 事件委托全部在
// conversation-renderer.renderConversation；这里只保留主对话的可见性逻辑、
// 会话解析与 main-only 渲染后副作用（todo 槽位 / composer / inspector 角标等）。

export function renderChat(): void {
  const welcomePanel = $('#welcome-panel');
  const chatPanel = $('#chat-panel');
  const isStudioMode = isStudioView();
  const containerId = resolveChatRenderTargetId(isStudioMode);
  const container = document.getElementById(containerId);
  if (!welcomePanel || !chatPanel || !container) return;
  const sessionId = state.activeSessionId;
  const allMessages = sessionId ? getMessages(sessionId) : [];
  const busy = sessionId ? isBusy(sessionId) : false;
  const isInspirationSession = sessionId
    ? String(getSessionAgentDisplay(sessionId)?.agentLabel?.provider || '').trim().toLowerCase() === 'sites'
    : false;
  const pendingFollowup = sessionId ? bookFor(sessionId).pendingFollowup : null;

  // 撤回修改中：隐藏 [editFromIdx..] 的内容（不删除），只渲染前面部分
  const editFrom = sessionId ? state.editFromIdx[sessionId] : undefined;
  const editing = editFrom != null;
  const messages = editing ? allMessages.slice(0, editFrom) : allMessages;

  const chatTab = chatPanel.closest('#chat-tab');
  const workOverviewActive = chatTab?.classList.contains('work-overview-active') ?? false;
  // 编辑态 / 等待用户交互 / todo 面板存在时，即使消息为空也保留对话流页面，不切欢迎页。
  const showChat = chatTab?.classList.contains('work-session-active')
    || isInspirationSession
    || messages.length > 0
    || busy
    || editing
    || Boolean(pendingFollowup);
  if (!isStudioMode) {
    welcomePanel.hidden = workOverviewActive || showChat;
    chatPanel.hidden = workOverviewActive || !showChat;
    document.body.classList.toggle(
      'welcome-active',
      state.activeTab === 'chat' && !workOverviewActive && !showChat,
    );
  } else {
    welcomePanel.hidden = true;
    chatPanel.hidden = true;
    document.body.classList.remove('welcome-active');
  }

  renderConversation(container, containerId, sessionId, {
    emptyState: () => {
      // Work 办公会话用专属空态，不复用通用助手的「开始一段对话 / Team 模式」文案。
      const isWorkSession = chatTab?.classList.contains('work-session-active') ?? false;
      return isWorkSession
        ? renderWorkEmptyState(chatTab?.classList.contains('work-item-active') ?? false)
        : renderEmptyState();
    },
    followupHandlers: {
      onSubmit: (questionId, answers) => { if (sessionId) respondToFollowup(sessionId, questionId, answers); },
      onCancel: (questionId) => { if (sessionId) respondToFollowup(sessionId, questionId); },
    },
    teamCommunicationHandlers: {
      onRetry: (message) => {
        const query = String(message.communicationRequestText || '').trim();
        const memberId = String(message.agentId || (message.isLeader ? 'leader' : '')).trim();
        if (!sessionId || !query || !memberId) return;
        void dispatchWs(sessionId, query, [], {
          userMentions: [{ kind: 'team_member', member_id: memberId }],
        });
      },
      onCancel: () => {
        if (sessionId) stopGeneration(sessionId);
      },
    },
    afterRender: (renderedSessionId) => {
      if (renderedSessionId) observeFirstText(renderedSessionId, 'render', () => foregroundChatContainer(renderedSessionId));
      renderTodoSlot();
      updateComposerControls();
      syncRunningIntroSlot();
      // 流式每帧只刷 tab 角标，不重建 inspector body（否则计划 MD / 文件 diff 滚动会被 innerHTML 冲回顶部）。
      if (isInspectorOpen()) refreshInspectorChrome();
      notifyMessagesChanged(renderedSessionId);
      syncTurnDurationTicker();
    },
  });
}

// ---------- P2-2 迟到分片排队 ----------

// P2-2: loadBackendHistory 期间到达的分片排队，history 写回后再 flush，
// 避免「全量替换 state.messages[sid]」覆盖掉迟到的流式分片。
const pendingChunks: Record<string, ChatChunk[]> = {};

// 每个会话最近一次已自动展开浏览器面板的 request id（一轮任务只自动展开一次）。
const browserAutoOpenedRequests = new Map<string, string>();

export function isHistoryLoading(sessionId: string): boolean {
  return messageStore.get().historyLoading.has(sessionId);
}

export function enqueuePendingChunk(sessionId: string, chunk: ChatChunk): void {
  (pendingChunks[sessionId] ??= []).push(chunk);
  logStream('history', 'chunk-queued-during-history-load', {
    sessionId,
    kind: chunk.kind,
    request_id: chunk.request_id,
    queueLen: pendingChunks[sessionId]?.length ?? 0,
  });
}

export function flushPendingChunks(sessionId: string): ChatChunk[] | null {
  const queued = pendingChunks[sessionId];
  delete pendingChunks[sessionId];
  if (queued && queued.length > 0) {
    logStream('history', 'flush-pending-chunks', { sessionId, count: queued.length, kinds: queued.map((c) => c.kind) });
  }
  return queued && queued.length > 0 ? queued : null;
}

export function setHistoryLoading(sessionId: string, loading: boolean): void {
  // store 化（P1-6）：渲染层（conversation-renderer）经 state.historyLoading 画骨架占位。
  setHistoryLoadingState(sessionId, loading);
  logStream('history', loading ? 'history-loading-start' : 'history-loading-end', { sessionId });
}

// ---------- append / patch / preview / finalize ----------

export function appendMessage(sessionId: string, role: MessageRole, content: string, extra?: Partial<ChatMessage>): ChatMessage {
  // 默认记下当前模型，用于消息上显示「模型 · 时间」。extra 可覆盖。
  const message: ChatMessage = { id: newMessageId(role), role, content, timestamp: Date.now(), model: sessionDisplayModelLabel(sessionId), ...extra };
  // Immutable update via the shared mutator. Previously this did
  // getMessages(sessionId).push(message), which mutated the live store array
  // WITHOUT messageStore.set — so subscribers never fired and a concurrent
  // immutable update (e.g. patchMessage) could clobber the appended message.
  // appendSessionMessage reads the current list, builds a new array, and
  // publishes via messageStore.set, mirroring patchMessage.
  appendSessionMessage(sessionId, message);
  return message;
}

export function patchMessage(sessionId: string, messageId: string, patch: Partial<ChatMessage>): void {
  const messages = getMessages(sessionId);
  const index = messages.findIndex((m) => m.id === messageId);
  if (index < 0) return;
  const updated = messages.slice();
  updated[index] = { ...updated[index]!, ...patch };
  recordMessageChange(messages, updated, index);
  messageStore.set({ messages: { ...messageStore.get().messages, [sessionId]: updated } });
}

export function patchPlanReviewMessages(
  sessionId: string,
  status: NonNullable<ChatMessage['planReview']>['status'],
  plan?: string,
  revision?: { previousVersion?: string; version?: string },
): void {
  const messages = getMessages(sessionId);
  const target = revision ? messages.findLastIndex((message) => message.planReview
    && (!revision.previousVersion || message.planReview.version === revision.previousVersion)) : -1;
  if (!messages.some((m) => m.planReview)) return;
  const updated = messages.map((m, index) =>
    m.planReview && (!revision || index === target)
      ? {
          ...m,
          planReview: {
            ...m.planReview,
            status,
            ...(revision?.version ? { version: revision.version } : {}),
            // 批准手改后同步最新正文，避免对话态残留编辑前版本。
            ...(typeof plan === 'string' ? { plan } : {}),
          },
        }
      : m,
  );
  messageStore.set({ messages: { ...messageStore.get().messages, [sessionId]: updated } });
}

export function updateSessionPreview(sessionId: string, text: string): void {
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return;
  // ponytail: 只更新预览/时间，不动 title。标题归摘要帧 applySessionTitle
  //（titleFromSummary=true）或用户 rename；预览才是每条消息更新的对象。
  session.preview = text.slice(0, 48);
  session.updatedAt = Date.now();
}

export function applySessionTitle(sessionId: string, title: string): void {
  const trimmed = title.trim();
  if (!trimmed) return;
  const session = state.sessions.find((s) => s.id === sessionId);
  if (session) {
    session.title = trimmed;
    // 标记标题来自后端摘要，syncSessionsFromBackend 据此保留前端标题，
    // 避免被后端列表里残留的截断用户原话覆盖。
    session.titleFromSummary = true;
  }
  renderWorkspaceHistory(openSessionFn);
}

export function finalizeTurn(sessionId: string, drainPending = true): void {
  const book = bookFor(sessionId);
  const finalizedAssistantId = book.assistantId;
  if (finalizedAssistantId) patchMessage(sessionId, finalizedAssistantId, { streaming: false });
  // Tool calls can split one turn into several assistant messages.
  resetSession(sessionId);
  // 不可变更新 book：finalize 后清空本轮记账，触发 sessionStore 订阅
  patchBook(sessionId, {
    toolMap: new Map(),
    assistantId: null,
    firstChunkAt: null,
    hadTeamInternal: false,
    deltaSpans: [],
    legacyDeltaText: '',
    turnSealed: true,
    acceptingNewRequest: false,
  });
  setBusyWithUi(sessionId, false);
  setQueueHintWithUi(sessionId, '');
  setStatusWithUi(sessionId, 'idle');
  void refreshSessions();
  window.setTimeout(() => {
    void refreshSessions();
  }, 2000);
  onAfterFinal();
  if (drainPending) consumePending(sessionId);
  syncTurnDurationTicker();
}

/**
 * 把当前回合的「真实」输入/输出字符数 + 用时/首字延迟 写到 usage-tracker。
 *
 * 输入字符数：本回合所有 user/tool 消息的 content 长度之和（不包含上一回合 assistant 内容）。
 * 输出字符数：本回合 assistant 消息 content + thinking + 工具调用 args/results 长度之和。
 */
function recordUsageTurn(
  sessionId: string,
  assistantId: string | null,
  durationMs: number,
  firstTokenMs: number | undefined,
  status: number,
  usage?: UsagePayload,
): void {
  try {
    const msgs = getMessages(sessionId);
    if (msgs.length === 0) return;

    const findLastAssistantIndex = (): number => {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'assistant') return i;
      }
      return -1;
    };

    // 找到本回合 assistant 消息的下标（默认取最后一条 assistant 消息）
    const assistantIdx = assistantId
      ? msgs.findIndex((m) => m.id === assistantId)
      : findLastAssistantIndex();
    if (assistantIdx < 0) return;

    // 拼接"完整上下文窗口"作为本回合 input —— 这是 LLM 真正接收的输入。
    // 包含：本回合及其之前的所有 user / assistant / tool / system 消息
    //       （system prompt、skill 注入、之前所有对话、工具结果都会在每次调用时重发）。
    // 后端 /api/usage 的 total_tokens 也是按这个口径累加的（参考
    // crew/state/session_store.py::_estimate_tokens），这样前后端的数字能对齐。
    const inputParts: string[] = [];
    for (let i = 0; i <= assistantIdx; i++) {
      const m = msgs[i];
      if (m.role === 'assistant') continue; // assistant 输出由 outputText 单独算
      const parts: string[] = [];
      if (m.content) parts.push(m.content);
      if (m.thinking) parts.push(`[thinking] ${m.thinking}`);
      for (const tc of m.toolCalls ?? []) {
        if (tc.args) parts.push(`[tool_call:${tc.name}] ${tc.args}`);
        if (tc.result) parts.push(`[tool_result] ${tc.result}`);
      }
      if (parts.length > 0) inputParts.push(parts.join('\n'));
    }
    const inputText = inputParts.join('\n\n');

    // 输出：本回合 assistant 的 content + thinking + 工具调用 args/results
    const assistant = msgs[assistantIdx];
    const outputParts: string[] = [];
    if (assistant.content) outputParts.push(assistant.content);
    if (assistant.thinking) outputParts.push(assistant.thinking);
    for (const tc of assistant.toolCalls ?? []) {
      if (tc.args) outputParts.push(tc.args);
      if (tc.result) outputParts.push(tc.result);
    }
    const outputText = outputParts.join('\n');

    recordTurn({
      sessionId,
      inputText,
      outputText,
      durationMs: Math.max(0, durationMs),
      firstTokenMs: firstTokenMs != null && firstTokenMs >= 0 ? firstTokenMs : undefined,
      status,
      source: 'session_log',
      ...(usage != null ? { usage } : {}),
    });
  } catch (err) {
    // 跟踪写入失败不应影响主流程
    console.warn('[usage] recordTurn failed:', (err as Error).message);
  }
}

// ---------- applyChunk（dispatch + apply + 副作用） ----------

// T3：把 applyChunk 改造成 dispatch + apply + 副作用 的薄适配层。
// 状态迁移全部走 chat-reducer，避免在 index.ts 重复实现 7 个 kind 的迁移逻辑。
function visibleFollowupSessionId(sessionId: string): string {
  const sidechainMarker = '::turn::';
  const markerIndex = sessionId.indexOf(sidechainMarker);
  return markerIndex > 0 ? sessionId.slice(0, markerIndex) : sessionId;
}

function refreshFollowupPresentation(sessionId: string): void {
  if (sessionId === state.activeSessionId) scheduleChatRender();
  else notifyMessagesChanged(sessionId);
}

export function respondToFollowup(sessionId: string, questionId: string, answers?: FollowupAnswer[]): void {
  const pending = bookFor(sessionId).pendingFollowup;
  if (pending?.questionId !== questionId) return;
  submitFollowupDecision(sessionId, pending, answers, refreshFollowupPresentation);
}

function confirmFollowup(
  sessionId: string,
  question: PendingFollowup,
  status: ConfirmedFollowupReceipt['status'],
  body: Record<string, unknown>,
  ordered: boolean,
): void {
  const book = bookFor(sessionId);
  const pending = book.pendingFollowup;
  const sameQuestion = pending?.questionId === question.questionId
    && pending.requestId === question.requestId && pending.sourceSessionId === question.sourceSessionId;
  if (sameQuestion && !state.suppressChunks.has(sessionId)) {
    const messages = getMessages(sessionId);
    const currentTurn = !question.requestId || !book.activeRequestId || question.requestId === book.activeRequestId;
    patchBook(sessionId, {
      pendingFollowup: status === 'applied' && isRuntimeStaffingFollowup(pending)
        ? { ...pending, status: 'applying', note: '正在邀请协作助手加入……' }
        : null,
    });
    if (status === 'applied' && currentTurn && (ordered || !question.recordHistory)) {
      if (question.recordHistory) {
        const historyId = typeof body.answer_history_id === 'string' ? body.answer_history_id : undefined;
        const answers = submittedFollowupAnswers(sessionId, question);
        const display = typeof body.answer_text === 'string' ? body.answer_text
          : answers && (ordered || historyId) ? formatFollowupAnswerMessage(question, answers) : null;
        if (display && (!historyId || !messages.some((message) => message.historyId === historyId))) {
          patchBook(sessionId, {
            assistantId: null,
            toolMap: new Map(),
            deltaSpans: [],
            legacyDeltaText: '',
          });
          appendMessage(sessionId, 'user', display, {
            ...(historyId ? { id: 'history-' + encodeURIComponent(historyId), historyId } : {}),
            ...(question.requestId ? { requestId: question.requestId } : {}),
          });
        }
      }
      resumeSessionGeneration(sessionId, book.activeRequestId);
    }
  }
  settleFollowupDecision(sessionId, question, status, refreshFollowupPresentation);
  refreshFollowupPresentation(sessionId);
}

export function retireTerminalFollowup(sessionId: string, sourceSessionId: string, requestId: string | undefined): boolean {
  const book = bookFor(sessionId);
  const question = book.pendingFollowup;
  if (!requestId || question?.requestId !== requestId
    || (book.activeRequestId && book.activeRequestId !== requestId)
    || (question.sourceSessionId ?? sessionId) !== sourceSessionId) return false;
  retireFollowupDecision(sessionId, question, refreshFollowupPresentation);
  patchBook(sessionId, { pendingFollowup: null });
  return true;
}

export function applyFollowupReceipt(chunk: ChatChunk): boolean | { repairSessionId: string } {
  if (chunk.kind !== 'interaction_receipt') return false;
  const receipt = acceptFollowupReceipt(chunk);
  if (!receipt) return true;
  const book = bookFor(receipt.sessionId);
  const samePending = book.pendingFollowup?.questionId === receipt.question.questionId
    && book.pendingFollowup.requestId === receipt.question.requestId;
  const continuingRequest = !book.pendingFollowup
    && Boolean(receipt.question.requestId) && book.activeRequestId === receipt.question.requestId;
  const hasAnswer = typeof chunk.body.answer_history_id === 'string'
    && getMessages(receipt.sessionId).some((message) => message.historyId === chunk.body.answer_history_id);
  const missingAnswer = receipt.status === 'applied' && receipt.question.recordHistory && !hasAnswer
    && (samePending || continuingRequest)
    && (!book.activeRequestId || !receipt.question.requestId || book.activeRequestId === receipt.question.requestId);
  confirmFollowup(receipt.sessionId, receipt.question, receipt.status, chunk.body, false);
  return missingAnswer ? { repairSessionId: receipt.sessionId } : true;
}

function applyFollowupResolution(sessionId: string, sourceSessionId: string, chunk: ChatChunk): boolean {
  if (chunk.kind !== 'followup_question') return false;
  const status = chunk.body.status;
  if (status !== 'resolved' && status !== 'expired' && status !== 'cancelled') return false;
  const pending = bookFor(sessionId).pendingFollowup;
  if (!pending || pending.questionId !== chunk.body.question_id
    || (pending.sourceSessionId ?? sessionId) !== sourceSessionId) return true;
  const requestId = chunk.request_id || chunk.body.interaction_request_id;
  if (requestId && pending.requestId !== requestId) return true;
  confirmFollowup(sessionId, pending, status === 'resolved' ? 'applied' : status, chunk.body, true);
  return true;
}

export function applyChunk(incomingChunk: ChatChunk): 'repair' | void {
  try {
    return applyChunkInner(incomingChunk);
  } catch (err) {
    // 单帧处理异常不得逃逸成 uncaught（ws 事件回调里炸掉会丢帧且不可见），
    // 也不得让会话停在「执行中」：终态帧处理失败时按 finalize 语义兜底收尾。
    reportRendererError('apply-chunk', err, {
      kind: incomingChunk.kind,
      session_id: incomingChunk.session_id,
    });
    logStream('apply-chunk', 'handler-error', {
      kind: incomingChunk.kind,
      sid: incomingChunk.session_id,
      error: String(err),
    });
    try {
      const sid = incomingChunk.session_id || state.activeSessionId || '';
      if (sid && (incomingChunk.kind === 'final' || incomingChunk.kind === 'error')) {
        finalizeTurn(sid);
        if (incomingChunk.kind === 'error') setStatusWithUi(sid, 'error');
        renderChat();
      }
    } catch {
      /* 兜底自身失败只能放弃；错误已上报 */
    }
  }
}

const goalHistoryHandoffs = new Map<string, { requestId: string; ownsSession: () => boolean }>();

function waitsForGoalHistory(sessionId: string): boolean {
  const handoff = goalHistoryHandoffs.get(sessionId);
  const book = sessionStore.get().books[sessionId];
  return Boolean(handoff?.ownsSession() && book?.turnSealed && book.activeRequestId === handoff.requestId);
}

function finalizeServerGoalTurn(sessionId: string, requestId: string): void {
  const owner = interactiveOwnerKey();
  const generation = state.backendReadiness?.generation;
  const socket = state.socket;
  const ownsSession = () => isRendererLoggedIn() && interactiveOwnerKey() === owner
    && state.backendReadiness?.generation === generation && state.socket === socket;
  const handoff = { requestId, ownsSession };
  goalHistoryHandoffs.set(sessionId, handoff);
  const canApply = () => goalHistoryHandoffs.get(sessionId) === handoff && waitsForGoalHistory(sessionId)
    && !state.suppressChunks.has(sessionId) && !getSessionStreamRecovery(sessionId);
  finalizeTurn(sessionId, false);
  void import('./session-controller').then(async ({ loadBackendHistory }) => {
    if (!canApply()) return;
    const applied = await loadBackendHistory(sessionId, { canApply });
    if (applied && ownsSession() && state.activeSessionId === sessionId) renderChat();
  }).catch(() => {
    logStream('history', 'goal-reconcile-failed', { sessionId, requestId });
  }).finally(() => {
    if (goalHistoryHandoffs.get(sessionId) !== handoff) return;
    goalHistoryHandoffs.delete(sessionId);
    if (ownsSession() && !isBusy(sessionId) && !state.suppressChunks.has(sessionId)) consumePending(sessionId);
  });
}

function reportObservationClientEvent(payload: Record<string, unknown>): void {
  // The renderer is a presentation observer only; the gateway verifies the
  // request/session owner before accepting this best-effort notification.
  if (!isObservationDevLaunch()) return;
  const report = backendApi.tracingClientEvent;
  if (typeof report !== 'function') return;
  try {
    void report(payload).catch(() => undefined);
  } catch {
    // Older test doubles and older backends may not expose this optional path.
  }
}

type GoalStopFence = {
  requestId: string;
  owner: string;
  socket: NonNullable<typeof state.socket>;
  generation: number | undefined;
  epoch: string | undefined;
  resumedRequestId?: string;
};
const goalStopFences = new Map<string, GoalStopFence>();

function stopFenceIsCurrent(fence: GoalStopFence): boolean {
  return interactiveOwnerKey() === fence.owner && state.socket === fence.socket
    && state.backendReadiness?.generation === fence.generation;
}

function goalStopFenceFor(sessionId: string): GoalStopFence | undefined {
  const fence = goalStopFences.get(sessionId);
  // A replaced transport and a replaced book cannot inherit the old handoff.
  // A still-suppressed or still-Goal book instead retains its fail-closed fence.
  if (fence?.resumedRequestId && state.socket && state.socket !== fence.socket
    && !state.suppressChunks.has(sessionId) && sessionStore.get().books[sessionId]?.activeRequestId !== fence.resumedRequestId) {
    goalStopFences.delete(sessionId);
    return undefined;
  }
  return fence;
}

function serverGoalRequestId(sessionId: string, chunk: ChatChunk): string | undefined {
  const requestId = chunk.request_id;
  if (chunk.session_id !== sessionId || typeof requestId !== 'string' || !/^goal_[a-f0-9]{32}$/.test(requestId)
    || !isRendererLoggedIn() || !hasGatewayDeltaSequence(chunk.gateway_sequence)
    || typeof chunk.gateway_epoch !== 'string' || !chunk.gateway_epoch) return undefined;
  if (chunk.kind === 'delta' || chunk.kind === 'thinking' || chunk.kind === 'final'
    || (chunk.kind === 'status' && chunk.body.control !== true) || (chunk.kind === 'error' && chunk.is_final)) return requestId;
  return undefined;
}

function goalMatchesStopFence(sessionId: string, chunk: ChatChunk, fence: GoalStopFence, requestId?: string): boolean {
  if (!requestId || fence.requestId === requestId || !stopFenceIsCurrent(fence)) return false;
  // A stop before the first stream frame may learn its epoch from the exact
  // stopped terminal. Never let a candidate Goal frame establish its own fence.
  const cursor = getGatewayCursors([sessionId])[sessionId];
  return Boolean(cursor && cursor.epoch === chunk.gateway_epoch && (!fence.epoch || fence.epoch === cursor.epoch));
}

/** Keep the old stop fence before the recovery interceptor can consume replay. */
export function dropNonGoalFrameDuringPostStopRepair(sessionId: string, chunk: ChatChunk): boolean {
  const fence = goalStopFenceFor(sessionId);
  if (!fence?.resumedRequestId) return false;
  const requestId = serverGoalRequestId(sessionId, chunk);
  if (requestId === fence.resumedRequestId && goalMatchesStopFence(sessionId, chunk, fence, requestId)) return false;
  applyLocalStopFrame(sessionId, chunk);
  return true;
}

function applyChunkInner(incomingChunk: ChatChunk): 'repair' | void {
  const originalSource = incomingChunk.kind === 'followup_question' && incomingChunk.body.interaction_source_session_id;
  const sourceSid = typeof originalSource === 'string' && originalSource
    ? originalSource : incomingChunk.session_id || state.activeSessionId || 'default';
  const sid = incomingChunk.kind === 'followup_question'
    ? visibleFollowupSessionId(sourceSid)
    : sourceSid;
  // 旧后端可能把 Team sidechain 的 Followup 推到内部 session。归并到可见父
  // session 时不能沿用子 session 自己的 gateway_sequence 命名空间，否则会被
  // 父 session 的较高水位误判为 replay 重复帧。
  const chunk: ChatChunk = sid === sourceSid
    ? incomingChunk
    : { ...incomingChunk, session_id: sid, body: { ...incomingChunk.body, interaction_source_session_id: sourceSid } };
  if (sid !== sourceSid) {
    delete chunk.gateway_sequence;
    delete chunk.gateway_epoch;
  }
  logStream('apply-chunk', 'recv', {
    sid,
    source_sid: sourceSid === sid ? undefined : sourceSid,
    kind: chunk.kind,
    request_id: chunk.request_id,
    sequence: chunk.sequence,
    gateway_sequence: chunk.gateway_sequence,
    is_final: chunk.is_final,
    activeSessionId: state.activeSessionId,
  });
  // feature_event 原生管线：业务事件以 (feature, event, version) 寻址，入口解析一次，
  // 供 wiki.changed 早期分支、回合 gate、kanban 刷新白名单、team.internal_message 渲染
  // 副作用四个行为点复用，避免各分支重复解 body。
  if (chunk.kind === 'delta' && typeof chunk.body.text === 'string') {
    const requestId = chunk.request_id || (typeof chunk.body.request_id === 'string' ? chunk.body.request_id : undefined);
    receiveFirstText(sid, requestId, chunk.body.text.length);
  }
  const featureEvent = featureEventFrameOf(chunk);
  // The exact stopped turn keeps its receipts. Only a newer, authenticated Goal
  // on that same stream can replace the session-wide suppression with a Goal fence.
  if (applyLocalStopFrame(sid, chunk)) return;
  const goalRequestId = serverGoalRequestId(sid, chunk);
  const stopFence = goalStopFenceFor(sid);
  const wasSuppressed = state.suppressChunks.has(sid);
  if (wasSuppressed || stopFence?.resumedRequestId) {
    const inStopScope = stopFence && goalMatchesStopFence(sid, chunk, stopFence, goalRequestId);
    if (!inStopScope || (wasSuppressed && (!bookFor(sid).turnSealed || (chunk.gateway_sequence ?? 0) <= peekGatewaySequence(sid)))) {
      logStream('apply-chunk', 'drop-suppressed', { sid, kind: chunk.kind });
      return;
    }
  }
  if (chunk.kind === 'session_title') {
    const title = String((chunk.body as { title?: string })?.title || '').trim();
    if (title) applySessionTitle(sid, title);
    return;
  }
  if (chunk.kind === 'channel_session_updated') {
    const body = (chunk.body ?? {}) as { platform?: string; event?: string; query?: string };
    // 渠道会话开始/结束时都确保前端已订阅：开始订阅后才能收到实时 delta，
    // 结束订阅后也能通过 replay 补到可能错过的帧。
    subscribeSessions([sid]);
    if (body.event === 'agent:start') {
      // 渠道入站的用户消息不作为 WS 帧广播，先把原文补插到本地，
      // 否则实时流出的回答会直接接在上一轮尾部，看起来像「串轮」。
      // 去重：桌面本地发送的渠道会话消息已有乐观用户消息，不重复补插。
      // 注意本地发送时尾部是乐观 assistant 占位，要向前找最后一条 user 消息比较。
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (query) {
        const msgs = getMessages(sid);
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
        const alreadyLocal = !!lastUser
          && (lastUser.content === query || lastUser.content.startsWith(query));
        if (!alreadyLocal) {
          appendSessionMessage(sid, {
            id: newMessageId('user'),
            role: 'user',
            content: query,
            timestamp: Date.now(),
          });
        }
      }
    }
    void import('./channel-sessions').then(({ refreshChannelSessionsOnEvent }) =>
      refreshChannelSessionsOnEvent(body.platform, sid).then(() => renderWorkspaceHistory(openSessionFn)),
    );
    return;
  }
  if (chunk.kind === 'cron_session_created') {
    resetToAgentMode();
    syncCraftLabel();
    void refreshSessions().then(() => {
      subscribeSessions([sid]);
    });
    return;
  }
  if (chunk.kind === 'cron_session_updated') {
    void refreshSessions().then(() => {
      subscribeSessions([sid]);
      if (sid !== sessionStore.get().activeSessionId) {
        const nextUnread = new Set(sessionStore.get().unreadCompletedSessions);
        nextUnread.add(sid);
        sessionStore.set({ unreadCompletedSessions: nextUnread });
        renderWorkspaceHistory(openSessionFn);
      }
    });
    return;
  }
  if (chunk.kind === 'audit_updated') {
    void import('./security-center').then(({ refreshSecurityAudit }) => refreshSecurityAudit());
    return;
  }
  // 通知中心推送：owner 级广播帧，与具体会话无关；只负责唤醒角标与轻提示，
  // 列表数据仍以面板打开时的 REST 全量拉取为准。
  if (chunk.kind === 'notification') {
    void import('./notification-center').then(({ handleNotificationPush }) =>
      handleNotificationPush(chunk.notification),
    );
    return;
  }
  if (chunk.kind === 'work_event') {
    const body = (chunk.body ?? {}) as { entity?: string; action?: string; content?: string };
    if (body.entity === 'preference' && body.action === 'auto_enabled') {
      notify(`已自动启用工作偏好：${body.content || '新偏好'}`);
      void import('../stores/work-store').then(({ loadWorkPreferences }) => loadWorkPreferences());
    } else {
      void import('./work/notifications').then(({ handleWorkItemEvent }) => handleWorkItemEvent());
    }
    return;
  }
  if (featureEvent?.feature === 'wiki' && featureEvent.event === 'changed') {
    // owner 级广播保持在 history/sequence 之前；具体副作用由 Wiki feature handler 持有。
    featureEventRegistry.dispatch(featureEvent.feature, featureEvent.event, featureEvent.version, featureEvent.payload, {
      sessionId: sid,
      messages: getMessages(sid),
      book: bookFor(sid),
      now: Date.now(),
      sequence: typeof chunk.sequence === 'number' ? chunk.sequence : 0,
    });
    return;
  }
  // history 正在加载：排队，等 loadBackendHistory 写回后统一 flush，防止被全量替换覆盖。
  // 必须在 sequence 登记之前排队；flush 会重新走 applyChunk，若提前登记，
  // 队列里的首帧会被误判为 replay 重复帧而永久丢失。
  if (isHistoryLoading(sid)) {
    enqueuePendingChunk(sid, chunk);
    return;
  }
  if (isDuplicateGatewayChunk(sid, chunk)) {
    return;
  }
  const previousSequence = goalRequestId ? peekGatewaySequence(sid) : 0;
  if (chunk.kind !== 'delta' && chunk.kind !== 'tool') noteGatewaySequence(sid, chunk);
  touchStreamActivity(sid);
  if (applyFollowupResolution(sid, sourceSid, chunk)) return;

  const parsed = normalizeChunk(chunk);
  if (parsed?.kind === 'followup_question') {
    const original = chunk.request_id || chunk.body.interaction_request_id;
    parsed.body = {
      ...parsed.body,
      ...(typeof original === 'string' && original ? { interaction_request_id: original } : {}),
      ...(sourceSid !== sid ? { interaction_source_session_id: sourceSid } : {}),
    };
  }
  if (!parsed) {
    logStream('apply-chunk', 'drop-unrecognized', { sid, kind: chunk.kind });
    return;
  }

  let book = bookFor(sid);
  const reqId = chunkRequestId(parsed, chunk.request_id);
  // Goal IDs are reserved at server ingress. Never open a turn from a 202,
  // client-supplied body metadata, or a frame without a verified stream position.
  const goalFrame = goalRequestId !== undefined;
  const hasGoalBoundary = goalFrame && (getMessages(sid).findLast((message) => message.role === 'user' && message.requestId === reqId) !== undefined);
  if (goalFrame && reqId && (chunk.gateway_sequence ?? 0) > previousSequence
    && book.turnSealed && book.activeRequestId !== reqId && !hasGoalBoundary) {
    resetSession(sid);
    patchBook(sid, {
      activeRequestId: reqId, turnSealed: false, acceptingNewRequest: false,
      assistantId: null, firstChunkAt: null, toolMap: new Map(), deltaSpans: [], legacyDeltaText: '',
      hadTeamInternal: false, pendingStopOutcome: undefined,
    });
    if (stopFence && (wasSuppressed || stopFence.resumedRequestId)) {
      stopFence.resumedRequestId = reqId;
      stopFence.epoch ??= chunk.gateway_epoch;
      removeSuppressedSession(sid);
    }
    setBusyWithUi(sid, true);
    setStatusWithUi(sid, 'running');
    book = bookFor(sid);
  }
  const gate = resolveTurnGate(parsed, reqId, {
    turnSealed: book.turnSealed,
    activeRequestId: book.activeRequestId,
    acceptingNewRequest: book.acceptingNewRequest,
  });
  logStream('gate', gate.action === 'drop' ? 'drop' : 'accept', {
    sid,
    kind: parsed.kind,
    request_id: reqId,
    gateAction: gate.action,
    bindRequestId: 'bindRequestId' in gate ? gate.bindRequestId : undefined,
    turnSealed: book.turnSealed,
    activeRequestId: book.activeRequestId,
    acceptingNewRequest: book.acceptingNewRequest,
  });
  if (gate.action === 'drop') {
    if (parsed.kind === 'delta' || parsed.kind === 'tool') noteGatewaySequence(sid, chunk);
    return;
  }
  if (goalFrame && reqId && !hasGoalBoundary) {
    if (parsed.kind === 'final' || parsed.kind === 'error') {
      finalizeServerGoalTurn(sid, reqId);
      return;
    }
    // Project the real durable user row and already-received output together;
    // placing an orphan assistant after the previous user would mix turns.
    if (parsed.kind === 'delta' || parsed.kind === 'thinking') return 'repair';
    return;
  }
  const bindRequestId = 'bindRequestId' in gate ? gate.bindRequestId : null;
  const gatewaySequence = chunk.gateway_sequence;
  if (isStreamToolBoundary(parsed) && hasGatewayDeltaSequence(gatewaySequence)
    && !noteDeltaBoundary(sid, gatewaySequence)) return 'repair';
  if (parsed.kind === 'tool') noteGatewaySequence(sid, chunk);

  handleBlueprintSurfaceToolChunk(chunk, sid);

  const teamStatusMessage = parsed.kind === 'status' && typeof parsed.body.message === 'string'
    ? parsed.body.message
    : '';
  if (
    parsed.kind === 'status'
    && parsed.body.control !== true
    && !teamStatusMessage.includes('排队')
    && isExternalTeamSession(sid)
  ) {
    // Team 的 transport status 是 Session 级瞬时态，不进入普通 statusReducer，
    // 避免在 Leader 结论后开出空 assistant 气泡。需要被用户看到的
    // 节点过程由结构化 team_internal/process 事件进入 Agent Turn Timeline。
    if (bindRequestId) patchBook(sid, { activeRequestId: bindRequestId, acceptingNewRequest: false });
    setQueueHintWithUi(sid, teamStatusMessage);
    setBusyWithUi(sid, true);
    setStatusWithUi(sid, 'running');
    renderWorkspaceHistory(openSessionFn);
    syncTurnDurationTicker();
    return;
  }

  // Dynamic Kanban 看板：只在回合 gate 接收后刷新，避免旧 request 的迟到帧触发 UI 副作用。
  // 使用 per-session 专家团队状态判断，避免全局 state.mode 与后台会话不一致导致漏刷新。
  // kanban 的 feature_event 帧（started / board_changed / call_completed / workflow_progress）
  // 到达后立即刷新右侧阶段，不必等轮询。
  if (
    sid === state.activeSessionId
    && isDynamicKanbanSession(sid)
    && (['tool', 'status', 'final', 'error'].includes(parsed.kind) || featureEvent?.feature === 'kanban')
  ) {
    void scheduleRefreshKanbanBoard();
  }

  // Agent 本轮首个 browser_use 动作：自动展开侧边浏览器面板。每个 request 至多一次，
  // 只展开不抢焦点；用户本轮手动关闭后同一 reqId 不会重复触发（见 browser-auto-open.ts）。
  const browserToolReqId = reqId ?? book.activeRequestId ?? null;
  if (
    browserToolReqId &&
    shouldAutoOpenBrowserWorkbench({
      kind: parsed.kind,
      toolName: parsed.kind === 'tool' ? parsed.body.name : undefined,
      sessionId: sid,
      activeSessionId: state.activeSessionId ?? '',
      requestId: browserToolReqId,
      lastOpenedRequestId: browserAutoOpenedRequests.get(sid),
    })
  ) {
    browserAutoOpenedRequests.set(sid, browserToolReqId);
    openBrowserWorkbench({ createTab: false });
  }

  const messages = messageStore.get().messages[sid] ?? [];
  const snapshot = {
    sessionId: sid,
    messages,
    book,
    currentStatus: state.sessionStatuses[sid] ?? 'idle',
    now: Date.now(),
    sequence: typeof chunk.sequence === 'number' ? chunk.sequence : 0,
    ...(reqId ? { requestId: reqId } : {}),
    externallyOrderedDelta: parsed.kind === 'delta' && hasGatewayDeltaSequence(gatewaySequence),
  };
  const result = reduceChunk(parsed, snapshot);

  if (parsed.kind === 'delta') {
    if (!reassembleChunkDelta(result, parsed, gatewaySequence, (...args) => noteDelta(sid, ...args))) return 'repair';
    noteGatewaySequence(sid, chunk);
  }

  // 状态 patch：book 整体替换
  if (result.replaceBook) {
    const nextBook = bindRequestId
      ? { ...result.replaceBook, activeRequestId: bindRequestId, acceptingNewRequest: false }
      : result.replaceBook;
    sessionStore.set({ books: { ...sessionStore.get().books, [sid]: nextBook } });
  } else if (bindRequestId) {
    patchBook(sid, { activeRequestId: bindRequestId, acceptingNewRequest: false });
  }
  // 消息 upsert：append / patch / 全量替换，全部走 store 不可变更新
  const beforeMessages = messageStore.get().messages[sid] ?? [];
  const nextMessages = applyMessageUpserts(beforeMessages, result);
  const hasMessageChanges = nextMessages !== beforeMessages;
  if (hasMessageChanges) {
    replaceSessionMessages(sid, nextMessages);
    const assistantId = result.replaceBook?.assistantId;
    if (parsed.kind === 'delta' && assistantId) {
      acceptFirstText(sid, reqId, assistantId, beforeMessages, nextMessages, () => !!foregroundChatContainer(sid));
    }
    if (parsed.kind === 'delta' || parsed.kind === 'thinking') {
      pendingMessageSignals.add(sid);
      flushMessageSignals();
    } else {
      notifyMessagesChanged(sid);
    }
  }
  if (parsed.kind === 'task' && parsed.body.task_kind === 'wiki_ingest') {
    const taskId = typeof parsed.body.task_id === 'string' ? parsed.body.task_id : '';
    const taskStatus = typeof parsed.body.status === 'string' ? parsed.body.status : '';
    const terminal = ['completed', 'failed', 'cancelled', 'timed_out'].includes(taskStatus);
    const notificationKey = `${taskId}:${taskStatus}`;
    if (taskId && terminal && parsed.body.rehydrated === true) {
      notifiedWikiIngestTasks.add(notificationKey);
    }
    if (taskId && terminal && parsed.body.rehydrated !== true && !notifiedWikiIngestTasks.has(notificationKey)) {
      notifiedWikiIngestTasks.add(notificationKey);
      const progress = parsed.body.progress && typeof parsed.body.progress === 'object'
        ? parsed.body.progress
        : {};
      const label = typeof progress.label === 'string' && progress.label.trim()
        ? progress.label.trim()
        : taskStatus === 'completed' ? 'Wiki 深度整理已完成' : 'Wiki 深度整理未完成';
      notify(label);
      if (sid !== sessionStore.get().activeSessionId) {
        const nextUnread = new Set(sessionStore.get().unreadCompletedSessions);
        nextUnread.add(sid);
        sessionStore.set({ unreadCompletedSessions: nextUnread });
        renderWorkspaceHistory(openSessionFn);
      }
      const taskResult = progress.result && typeof progress.result === 'object'
        ? progress.result as Record<string, unknown>
        : {};
      const kbId = typeof progress.kb_id === 'string' ? progress.kb_id : '';
      if (taskStatus === 'completed' && taskResult.auto_applied === true && kbId) {
        window.dispatchEvent(new CustomEvent('wiki:changed', {
          detail: { sessionId: sid, changes: [{ kb_id: kbId, change_type: 'ingest_applied' }] },
        }));
      }
    }
  }

  if (isStreamDebugEnabled() && hasMessageChanges) {
    const msgs = getMessages(sid);
    const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
    logStream('apply-chunk', 'applied', {
      sid,
      kind: parsed.kind,
      upsertCount: result.messageUpserts.length,
      assistantContentLen: lastAssistant?.content?.length ?? 0,
      assistantStreaming: lastAssistant?.streaming ?? false,
      finalize: result.finalize,
      statusHint: result.statusHint,
    });
  }
  if (parsed.kind === 'status' && isPlanControlStatus(String(parsed.body.message ?? ''))) {
    setBusyWithUi(sid, false);
    setQueueHintWithUi(sid, '');
  }
  if (parsed.kind === 'plan_review') {
    collapseLatestAgentProcess(sid);
    setBusyWithUi(sid, false);
    setQueueHintWithUi(sid, '');
    const planText = typeof parsed.body.plan === 'string' ? parsed.body.plan : '';
    resetPlanBoardDraft(planText, sid, parsed.body.version);
    // A1：仅在看板未开、或已在计划页时切到 Plan，避免打断用户正在看的 Files/Context。
    if (sid === state.activeSessionId && (!isInspectorOpen() || getInspectorActiveTab() === 'plan')) {
      openInspectorToTab('plan');
    }
  }
  let isPresentationOnlyFollowupUpdate = false;
  if (parsed.kind === 'followup_question') {
    const followupStatus = typeof parsed.body.status === 'string' ? parsed.body.status : '';
    isPresentationOnlyFollowupUpdate = Boolean(followupStatus)
      && isRuntimeStaffingFollowup(bookFor(sid).pendingFollowup);
    if (['applied', 'declined', 'failed'].includes(followupStatus)) {
      const followupId = typeof parsed.body.question_id === 'string' ? parsed.body.question_id : '';
      const delay = followupStatus === 'failed' ? 3200 : 1800;
      window.setTimeout(() => {
        const pending = bookFor(sid).pendingFollowup;
        if (
          pending?.questionId === followupId
          && pending.status === followupStatus
          && isRuntimeStaffingFollowup(pending)
        ) {
          patchBook(sid, { pendingFollowup: null });
          if (sid === state.activeSessionId) renderChat();
        }
      }, delay);
    }
  }

  // 状态 hint / busy：仅由 reducer 的 statusHint 与等待用户交互的 kind 驱动，禁止「收到任意 chunk → busy」。
  if (typeof result.queueHint === 'string') setQueueHintWithUi(sid, result.queueHint);
  if (USER_WAIT_CHUNK_KINDS.has(parsed.kind) && !isPresentationOnlyFollowupUpdate) {
    finalizeStreamingTurn(sid);
    setQueueHintWithUi(sid, '');
  }
  const busyNext = resolveBusyTransition(
    parsed.kind,
    result.statusHint,
    bookFor(sid).turnSealed,
    isPresentationOnlyFollowupUpdate,
  );
  if (busyNext !== null) setBusyWithUi(sid, busyNext);
  if (typeof result.statusHint === 'string') setStatusWithUi(sid, result.statusHint);

  // team_internal 渲染副作用：team.internal_message 保持专用副作用组合，
  // renderWorkspaceHistory 是该分支独有调用，普通合并渲染路径不经过它。
  if (featureEvent?.feature === 'team' && featureEvent.event === 'internal_message') {
    renderChat();
    renderWorkspaceHistory(openSessionFn);
    syncTurnDurationTicker();
    if (sid === state.activeSessionId) scrollChatToBottom();
    return;
  }

  // final / error：触发 finalize + usage + 全量重渲染
  if (result.finalize) {
    retireTerminalFollowup(sid, sourceSid, reqId);
    logStream('apply-chunk', 'finalize-turn', { sid, kind: parsed.kind });
    endFirstText(sid, reqId);
    streamingPatchCoalescer.clear();
    if (result.turn) {
      recordUsageTurn(
        sid,
        result.turn.assistantId,
        result.turn.turnDurationMs,
        result.turn.firstTokenMs,
        result.turn.status,
        result.turn.usage,
      );
      const u = result.turn.usage;
      if (u) {
        setUsageSnapshot(sid, {
          promptTokens: u.prompt_tokens,
          completionTokens: u.completion_tokens,
          cacheRead: u.cache_read_input_tokens ?? u.cached_tokens ?? 0,
          cacheWrite: u.cache_creation_input_tokens ?? 0,
          promptBreakdown: u.prompt_breakdown,
        });
      }
    }
    if (goalFrame && reqId) finalizeServerGoalTurn(sid, reqId);
    else finalizeTurn(sid);
    if (result.statusHint === 'error') setStatusWithUi(sid, 'error');
    renderWorkspaceHistory(openSessionFn);
    renderChat();
    const presentedMessages = getMessages(sid);
    const presentedAssistant = [...presentedMessages].reverse().find((message) => message.role === 'assistant');
    reportObservationClientEvent({
      name: 'user.presented',
      session_id: sid,
      request_id: reqId || undefined,
      message_id: presentedAssistant?.id,
      presentation: {
        status: parsed.kind === 'error' ? 'error' : 'completed',
        content_chars: presentedAssistant?.content?.length || 0,
      },
      attributes: {
        renderer: 'desktop',
        status: parsed.kind === 'error' ? 'error' : 'completed',
      },
    });
    return;
  }

  // 流式路径：delta 首片建骨架 → 全量渲染；后续片走 patch 找不到回退全量。
  if (parsed.kind === 'delta') {
    const assistantId = result.replaceBook?.assistantId ?? null;
    const patched = sid === state.activeSessionId && assistantId
      ? scheduleStreamingTurnPatch(sid, assistantId)
      : false;
    logStream('render', patched ? 'delta-patch-dom' : 'delta-schedule-render', {
      sid,
      assistantId,
      activeSessionId: state.activeSessionId,
    });
    if (sid === state.activeSessionId) {
      // Bug fix: 读取最新的 messages 数组（applyMessageUpserts 已写回 store）
      const currentMessages = getMessages(sid);
      if (currentMessages.length === 0 || !assistantId || !patched) {
        scheduleChatRender();
      }
    }
    // 非活跃（后台）会话的 delta 不重绘侧栏：侧栏项（标题/预览/时间/busy 小圆圈）
    // 已在回合起点由 setStatusWithUi/setBusyWithUi 渲染好，标题更新走 applySessionTitle
    // 自己的 renderWorkspaceHistory。逐 delta 全量 innerHTML 重建会把小圆圈 <span> 反复
    // 重建、CSS 旋转动画从 0 重启，列表一长就表现为「小圆圈卡住抽搐而非转圈」。
    return;
  }

  if (parsed.kind === 'thinking') {
    const assistantId = result.replaceBook?.assistantId ?? null;
    const patched = sid === state.activeSessionId && assistantId
      ? scheduleThinkingTurnPatch(sid, assistantId)
      : false;
    if (sid === state.activeSessionId && !patched) scheduleChatRender();
    return;
  }

  // 其他 kind：合并到下一帧渲染
  if (sid === state.activeSessionId) {
    if (featureEvent?.feature === 'wiki' && featureEvent.event === 'ingest_progress') {
      // wiki.ingest_progress 只驱动回调/进度条，不写 messages，无需重绘聊天区。
      return;
    }
    scheduleChatRender();
    if (parsed.kind === 'todo_updated' || parsed.kind === 'file_changes' || parsed.kind === 'plan_review') {
      if (parsed.kind === 'todo_updated') renderTodoSlot();
      if (parsed.kind === 'file_changes') {
        const rawFiles = parsed.body.files;
        if (Array.isArray(rawFiles)) {
          invalidateFileDiffCachePaths(
            rawFiles
              .map((f) => (f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string'
                ? (f as { path: string }).path
                : ''))
              .filter(Boolean),
          );
        }
      }
      refreshInspector();
    } else if (parsed.kind === 'followup_question') {
      scheduleChatRender();
    }
  }
  // 非活跃会话的其它 chunk 同理不重绘侧栏（见上 delta 分支注释）。
}

// ---------- queue / dispatch / send ----------

const pendingDispatches = new Set<string>();

function dispatchPendingItem(sessionId: string, head: PendingMessage): void {
  const book = bookFor(sessionId);
  if (head.requiresReview || pendingDispatches.has(sessionId) || getSessionStreamRecovery(sessionId)
    || waitsForGoalHistory(sessionId) || book.pendingFollowup || book.pendingPlan?.status === 'pending') return;
  pendingDispatches.add(sessionId);
  const dispatchOptions: DispatchOptions = {
    subScenario: head.subScenario ?? '',
    canStart: () => getPendingQueue(sessionId).includes(head),
    queuedItem: head,
  };
  if (head.planActive !== undefined) dispatchOptions.planActive = head.planActive;
  if (head.clientIntent) dispatchOptions.clientIntent = head.clientIntent;
  if (head.optimisticUserMessageId) dispatchOptions.optimisticUserMessageId = head.optimisticUserMessageId;
  if (head.workDisabledPreferenceIds) dispatchOptions.workDisabledPreferenceIds = head.workDisabledPreferenceIds;
  if (head.userMentions) dispatchOptions.userMentions = head.userMentions;
  if (head.externalWikiReadKbId) dispatchOptions.externalWikiReadKbId = head.externalWikiReadKbId;
  void dispatchWs(sessionId, head.query, head.attachments ?? [], dispatchOptions).then((sent) => {
    pendingDispatches.delete(sessionId);
    if (!sent) return;
    const index = getPendingQueue(sessionId).indexOf(head);
    if (index >= 0 && removePendingQueueItem(sessionId, index).length === 0) {
      setQueueHintWithUi(sessionId, '');
    }
    if (!isBusy(sessionId)) consumePending(sessionId);
  }).catch((error) => {
    pendingDispatches.delete(sessionId);
    reportRendererError('ws-send', error, { sessionId });
  });
}

export function consumePending(sessionId: string): void {
  const head = getPendingQueue(sessionId).find((item) => !item.requiresReview);
  if (head) dispatchPendingItem(sessionId, head);
}

export function sendQueueItemNow(sessionId: string, id: string): void {
  const item = getPendingQueue(sessionId).find((queued) => queued.id === id);
  if (item && !isBusy(sessionId)) dispatchPendingItem(sessionId, item);
}

export async function queueChatMessage(
  sessionId: string,
  item: PendingMessage,
  composerCheckpoint?: ComposerCheckpointRef,
): Promise<boolean> {
  if (!canSubmitDesktopChat()) return false;
  let pending = item;
  if (desktopOutboxBridge()) {
    const requestId = newTurnRequestId();
    const wikiExtras = wikiSendExtrasResolver?.(sessionId);
    const durableItem = {
      ...item,
      requestId,
      workspaceId: workspaceForSessionDispatch(sessionId),
      ...(wikiExtras ? { wikiKbId: wikiExtras.wikiKbId } : {}),
    };
    try {
      if (!await chatOutbox.queue(sessionId, durableItem, composerCheckpoint)) return false;
    } catch {
      notify('无法保存待发消息，草稿已保留');
      return false;
    }
    pending = durableItem;
  }
  if (pending.clientIntent === 'revision') replacePendingQueue(sessionId, [pending, ...getPendingQueue(sessionId)]);
  else enqueuePending(sessionId, pending);
  if (pending.requestId && !pending.clientIntent && !isBusy(sessionId)) {
    const owner = state.userInfo?.staffCode;
    setTimeout(() => {
      if (state.userInfo?.staffCode === owner && !isBusy(sessionId)) consumePending(sessionId);
    }, 0);
  }
  return true;
}

export const chatOutboxObserver: OutboxObserver = {
  onRestored(entry) {
    if (entry.phase === 'queued') {
      const item = outboxQueueItem(entry);
      if (!item) return;
      const queue = getPendingQueue(entry.sessionId);
      const previous = queue.findIndex((candidate) => candidate.requestId === entry.requestId);
      if (previous < 0) enqueuePending(entry.sessionId, item);
      else replacePendingQueue(entry.sessionId, queue.map((candidate, index) => index === previous ? item : candidate));
      if (item.requiresReview) {
        setQueueHintWithUi(entry.sessionId, item.reviewReason === 'uncertain' ? '有消息执行结果待确认' : '有待编辑的未发送消息');
      } else {
        if (item.optimisticUserMessageId && !getMessages(entry.sessionId).some(({ id }) => id === item.optimisticUserMessageId)) {
          appendMessage(entry.sessionId, 'user', item.query, {
            id: item.optimisticUserMessageId, requestId: entry.requestId, attachments: item.attachments ?? [],
          });
        }
        subscribeSessions([entry.sessionId]);
      }
      return;
    }
    const turn = outboxTurn(entry);
    if (!turn || entry.phase === 'withdrawing') return;
    if (!getMessages(entry.sessionId).some((message) => message.role === 'user' && message.requestId === entry.requestId)) {
      appendMessage(entry.sessionId, 'user', turn.payload.query, {
        requestId: entry.requestId,
        attachments: turn.payload.attachments ?? [],
        ...(turn.userMessageId ? { id: turn.userMessageId } : {}),
      });
    }
    const book = bookFor(entry.sessionId);
    if ((!book.activeRequestId || book.turnSealed) && !getSessionStreamRecovery(entry.sessionId)) {
      openTurnForRequest(entry.sessionId, entry.requestId);
      setBusyWithUi(entry.sessionId, true);
    }
    subscribeSessions([entry.sessionId]);
  },
  onReceipt(entry, status, code) {
    if (status === 'uncertain') {
      const detail = code === 'receipt_store_changed'
        ? '网关消息记录已更换，无法确认这条消息是否执行。请核对会话记录。'
        : '这条消息的执行结果待确认。请核对会话记录。';
      appendMessage(entry.sessionId, 'error', detail);
      if (bookFor(entry.sessionId).activeRequestId === entry.requestId) {
        finalizeStreamingTurn(entry.sessionId);
        discardEmptyOptimisticAssistant(entry.sessionId);
        resetSession(entry.sessionId);
        patchBook(entry.sessionId, { activeRequestId: null, turnSealed: true, acceptingNewRequest: false });
        setBusyWithUi(entry.sessionId, false);
        setStatusWithUi(entry.sessionId, 'idle');
      }
      notify(detail);
      renderChat();
    } else if (status === 'rejected') {
      notify(code === 'queue_full' ? 'Gateway 的待发队列已满，消息已保留' : 'Gateway 未受理消息，内容已保留');
    }
  },
};

export function editQueueItem(
  sessionId: string,
  index: number,
  restoreDraft = restorePrimaryQueueDraft,
): void {
  const item = getPendingQueue(sessionId)[index];
  if (!item) return;
  if (item.requestId) {
    withOutboxWithdrawal(sessionId, () => {
      const current = getPendingQueue(sessionId).findIndex((message) => message.id === item.id);
      if (current >= 0) editQueueItemNow(sessionId, current, item, restoreDraft);
    }, item.requestId);
    return;
  }
  editQueueItemNow(sessionId, index, item, restoreDraft);
}

function editQueueItemNow(
  sessionId: string,
  index: number,
  item: PendingMessage,
  restoreDraft: (sessionId: string, item: PendingMessage) => void,
): void {
  // 回填输入框供用户修改：从队列移除，下一次发送按新的提交时间追加到队尾。
  removePendingQueueItem(sessionId, index);
  if (getPendingQueue(sessionId).length === 0) setQueueHintWithUi(sessionId, '');
  restoreDraft(sessionId, item);
}

function restorePrimaryQueueDraft(sessionId: string, item: PendingMessage): void {
  if (state.activeSessionId !== sessionId) return;
  queueEditDraft = { sessionId };
  setDisabledWorkPreferenceIdsForTurn(item.workDisabledPreferenceIds ?? []);
  if (item.attachments?.length) {
    const knownAttachments = new Set(state.attachments.map(({ id }) => id));
    replaceAttachments([...state.attachments, ...item.attachments.filter(({ id }) => !knownAttachments.has(id))]);
    renderAttachmentPreview();
  }
  const input = queryPrimaryComposer<HTMLTextAreaElement>('[data-composer-input]');
  if (input) {
    input.value = item.query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
}

const nativeVisualCapabilitySessions = new Set<string>();
const pendingFirstDispatches = new Set<string>();

interface DraftDispatch {
  workspaceId: string;
  mode: ConversationSecurityMode;
  isCurrent(): boolean;
  settingFullAccess: boolean;
}

export async function dispatchWs(
  sessionId: string,
  query: string,
  attachments: NonNullable<ChatMessage['attachments']> = [],
  subScenarioOrOptions: string | DispatchOptions = '',
  planActiveOverride?: boolean,
): Promise<boolean> {
  const dispatchOptions: DispatchOptions = typeof subScenarioOrOptions === 'string'
    ? {
        subScenario: subScenarioOrOptions,
        ...(planActiveOverride !== undefined ? { planActive: planActiveOverride } : {}),
      }
    : subScenarioOrOptions;
  if (!requireRendererLogin() || !canSubmitDesktopChat() || getSessionStreamRecovery(sessionId)) return false;
  if (pendingFirstDispatches.has(sessionId)) return false;

  const workspaceId = dispatchOptions.preparedSession?.workspaceId ?? workspaceForSessionDispatch(sessionId);
  if (!needsFirstTurnSecurityMode(sessionId, workspaceId)) {
    return dispatchQuery(sessionId, query, attachments, dispatchOptions);
  }
  const owner = state.userInfo;
  const socket = state.socket;
  const generation = state.backendReadiness?.generation;
  const isCurrentDraft = () => isRendererLoggedIn() && state.userInfo === owner
    && state.socket === socket && state.backendReadiness?.generation === generation && canSubmitDesktopChat()
    && state.activeSessionId === sessionId
    && needsFirstTurnSecurityMode(sessionId, workspaceId)
    && workspaceForSessionDispatch(sessionId) === workspaceId;
  if (!isCurrentDraft()) return false;
  pendingFirstDispatches.add(sessionId);
  let sent = false;
  let draft: DraftDispatch | undefined;
  try {
    try {
      await loadFullAccessChoice();
    } catch {
      notify('未能读取权限设置，消息未发送。请重试。');
      return false;
    }
    if (!isCurrentDraft()) return false;
    const mode = draftSecurityMode(sessionId, workspaceId);
    draft = {
      workspaceId,
      mode,
      isCurrent: () => isCurrentDraft() && draftSecurityMode(sessionId, workspaceId) === mode,
      settingFullAccess: false,
    };
    await persistDraftSessionModel(sessionId);
    sent = await dispatchQuery(sessionId, query, attachments, dispatchOptions, draft);
    if (sent) finishFirstTurnSecurityMode(sessionId);
    return sent;
  } finally {
    if (!sent && draft?.settingFullAccess && state.userInfo === owner && isRendererLoggedIn()) {
      await revokeDraftFullAccess(sessionId, workspaceId);
    }
    pendingFirstDispatches.delete(sessionId);
  }
}

async function dispatchQuery(
  sessionId: string,
  query: string,
  attachments: NonNullable<ChatMessage['attachments']>,
  dispatchOptions: DispatchOptions,
  draft?: DraftDispatch,
): Promise<boolean> {
  const workspaceId = draft?.workspaceId ?? dispatchOptions.preparedSession?.workspaceId ?? workspaceForSessionDispatch(sessionId);
  const subScenario = dispatchOptions.subScenario ?? '';
  const durable = Boolean(desktopOutboxBridge());
  const socket = state.socket;
  const generation = state.backendReadiness?.generation;
  const canDispatch = () => canSubmitDesktopChat() && state.socket === socket
    && state.backendReadiness?.generation === generation && (!draft || draft.isCurrent());
  const capabilityKey = JSON.stringify([state.userInfo, sessionId]);
  if (!dispatchOptions.preparedSession && !nativeVisualCapabilitySessions.has(capabilityKey) && state.backendConnected) {
    try {
      await ensureNativeVisualCapability(sessionId, workspaceId,
        state.sessions.find((item) => item.id === sessionId)?.title || '新会话');
      nativeVisualCapabilitySessions.add(capabilityKey);
    } catch {
      // Older Gateways can still handle ordinary chat; retry capability setup next turn.
      notify('交互组件能力暂未就绪，本次仍可正常对话');
    }
  }
  if (!socket || !canDispatch()) {
    appendMessage(sessionId, 'error', '服务未连接，请稍后重试。');
    setBusyWithUi(sessionId, false);
    renderChat();
    notify('服务未连接');
    return false;
  }
  if (draft) {
    if (!draft.isCurrent()) return false;
    draft.settingFullAccess = draft.mode === 'full_access' && state.config?.security?.enabled !== false;
    if (!await assignSecurityMode(sessionId, workspaceId, draft.mode) || !draft.isCurrent()) return false;
  }
  const planActiveForSend = dispatchOptions.planActive ?? state.composerMode === 'plan';
  const workDisabledPreferenceIds = dispatchOptions.workDisabledPreferenceIds
    ?? (productModeStore.get().productMode === 'work' ? takeDisabledWorkPreferenceIds() : []);
  // The native Gateway enters Plan as part of the accepted turn.
  if (!durable) await ensurePlanModeForSession(sessionId, planActiveForSend);
  // 外源 Team 路由已写入 session_agent_config；WS payload 再带上 id，便于网关直连场景。
  const externalTeamId = state.activeExternalTeamIdBySession[sessionId] || '';
  const mode = externalTeamId || isExternalTeamSession(sessionId) ? 'team' : 'agent';
  if (state.activeSessionId === sessionId) state.mode = mode;
  if (externalTeamId) {
    await primeTeamCollaborationIdentity(sessionId);
    renderChat();
  }
  if (!canDispatch() || getSessionStreamRecovery(sessionId) || dispatchOptions.canStart?.() === false) {
    return false;
  }
  const requestId = dispatchOptions.queuedItem?.requestId ?? dispatchOptions.requestId ?? newTurnRequestId();
  const wikiKbId = dispatchOptions.queuedItem?.wikiKbId ?? wikiSendExtrasResolver?.(sessionId)?.wikiKbId;
  const payload: SendPayload & { request_id: string } = {
    query,
    session_id: sessionId,
    request_id: requestId,
    mode,
    workspace_id: dispatchOptions.queuedItem?.workspaceId ?? workspaceId,
    attachments,
    ...(planActiveForSend ? { plan_active: true } : {}),
    ...(dispatchOptions.clientIntent ? { client_intent: dispatchOptions.clientIntent } : {}),
    ...(externalTeamId ? { external_team_id: externalTeamId } : {}),
    ...(subScenario ? { sub_scenario: subScenario } : {}),
    ...(wikiKbId ? { wiki_kb_id: wikiKbId } : {}),
    ...(mode === 'team' && dispatchOptions.externalWikiReadKbId
      ? { external_wiki_read_kb_id: dispatchOptions.externalWikiReadKbId }
      : {}),
    ...(dispatchOptions.wikiConfirmationId ? { wiki_confirmation_id: dispatchOptions.wikiConfirmationId } : {}),
    ...(workDisabledPreferenceIds.length > 0 ? { work_disabled_preference_ids: workDisabledPreferenceIds } : {}),
    ...(dispatchOptions.userMentions?.length ? { user_mentions: dispatchOptions.userMentions } : {}),
  };
  const receipted = { ...payload, send_receipt: true } as const;
  if (durable && new TextEncoder().encode(JSON.stringify(receipted)).byteLength > MAX_CHAT_FRAME_BYTES) {
    notify('消息超过发送大小限制，草稿已保留');
    return false;
  }
  goalStopFences.delete(sessionId);
  removeSuppressedSession(sessionId);
  // 修订式引导可能已经插入气泡。只记住本次发送创建的气泡，供发送失败时撤销。
  const optimisticUserMessageId = dispatchOptions.optimisticUserMessageId;
  const existingUserMessage = optimisticUserMessageId
    && getMessages(sessionId).some((message) => message.id === optimisticUserMessageId);
  const optimisticUserMessage = existingUserMessage ? null : appendMessage(sessionId, 'user', query, {
    attachments,
    requestId,
    ...(optimisticUserMessageId ? { id: optimisticUserMessageId } : {}),
  });
  if (existingUserMessage && optimisticUserMessageId) patchMessage(sessionId, optimisticUserMessageId, { requestId });
  openTurnForRequest(sessionId, requestId);
  // 乐观置 running + 立刻渲染「正在思考」：覆盖后续 await socket.send 与长 TTFT 空白。
  window.dispatchEvent(new CustomEvent('context:usage-cleared', {
    detail: { sessionId },
  }));
  setBusyWithUi(sessionId, true);
  setStatusWithUi(sessionId, 'running');
  renderChat();
  syncTurnDurationTicker();
  if (state.activeSessionId === sessionId) jumpChatToBottom();
  const clientTs = Date.now();
  beginFirstText(sessionId, requestId);
  logStream('dispatch', 'send-ws', {
    sessionId,
    requestId,
    mode,
    queryLen: query.length,
    backendConnected: state.backendConnected,
    clientTs,
  });
  let ok = false;
  let failure = '服务未连接，请稍后重试。';
  try {
    if (durable) {
      subscribeSessions([sessionId]);
      const delivery = await chatOutbox.submit({
        payload: receipted,
        ...(optimisticUserMessage?.id || optimisticUserMessageId
          ? { userMessageId: optimisticUserMessage?.id ?? optimisticUserMessageId! }
          : {}),
        ...(dispatchOptions.queuedItem ? { queuedItem: dispatchOptions.queuedItem } : {}),
        ...(dispatchOptions.composerCheckpoint ? { composerCheckpoint: dispatchOptions.composerCheckpoint } : {}),
      });
      ok = delivery === 'accepted';
      failure = delivery === 'rejected' ? 'Gateway 未受理消息，内容已保留。' : '发送已取消，内容已保留。';
    } else {
      ok = await socket.send(payload);
    }
  } catch (error) {
    reportRendererError('ws-send', error, { sessionId, requestId });
    failure = '发送状态未确认，请先核对会话记录。';
  }
  if (!ok) {
    logStream('dispatch', 'send-ws-failed', { sessionId, requestId });
    discardFirstText(sessionId, requestId);
    const book = bookFor(sessionId);
    if (book.activeRequestId === requestId && book.firstChunkAt == null) {
      if (optimisticUserMessage) {
        replaceSessionMessages(sessionId, getMessages(sessionId).filter(({ id }) => id !== optimisticUserMessage.id));
      }
      discardEmptyOptimisticAssistant(sessionId);
      patchBook(sessionId, { activeRequestId: null, turnSealed: true, acceptingNewRequest: false });
      appendMessage(sessionId, 'error', failure);
      setBusyWithUi(sessionId, false);
      setStatusWithUi(sessionId, 'idle');
    }
    renderChat();
    syncTurnDurationTicker();
    return false;
  }
  if (!durable) subscribeSessions([sessionId]);
  logStream('dispatch', 'local-state-ready', { sessionId, requestId, busy: true });
  renderChat();
  syncTurnDurationTicker();
  return true;
}

/** Component actions never consume composer drafts, attachments or annotation drafts. */
export async function sendNativeVisualMessage(sessionId: string, text: string): Promise<boolean> {
  if (!requireRendererLogin() || !canSubmitDesktopChat() || state.activeSessionId !== sessionId) return false;
  if (isBusy(sessionId)) {
    if (!await queueChatMessage(sessionId, {
      id: newMessageId('q'), query: text, attachments: [], subScenario: '',
      planActive: state.composerMode === 'plan', workDisabledPreferenceIds: [],
    })) return false;
    setQueueHintWithUi(sessionId, '正在排队…');
    renderChat();
    return true;
  }
  return dispatchWs(sessionId, text, [], { subScenario: '', workDisabledPreferenceIds: [] });
}

export function hasContextualChatDraft(): boolean {
  const sessionId = state.activeSessionId;
  return Boolean(state.attachments.length || getArmedSubScenario() || (sessionId && (
    state.editFromIdx[sessionId] != null || queueEditDraft?.sessionId === sessionId
    || hasSiteAnnotationDraft(sessionId) || hasBlueprintAnnotationDraft(sessionId)
  )));
}

export async function sendMessage(
  text: string,
  userMentions: UserAgentMention[] = [],
  composerCheckpoint?: ComposerCheckpointRef,
): Promise<boolean> {
  if (!requireRendererLogin() || !canSubmitDesktopChat()) return false;
  const plainContent = text.trim();
  const attachments = [...state.attachments];
  const activeHasAnnotations = state.activeSessionId
    && (hasSiteAnnotationDraft(state.activeSessionId) || hasBlueprintAnnotationDraft(state.activeSessionId));
  if (!plainContent && attachments.length === 0 && !activeHasAnnotations) return false;

  // 无活跃会话（欢迎页）时新建草稿：用 composerWorkspaceId()（即右下角选择器所显示的空间），
  // 而不是裸读 state.currentWorkspaceId——避免二者不一致时消息落到选择器之外的空间。
  const sessionId = state.activeSessionId ?? createSessionInWorkspace(composerWorkspaceId(), openSessionFn);
  if (!sessionId) return false;
  const activeTeamId = state.activeExternalTeamIdBySession[sessionId] || '';
  const wikiGrant = activeTeamId ? getTeamWikiReadGrant(sessionId, activeTeamId) : null;
  const externalWikiReadKbId = wikiGrant?.kbId || '';
  const hasAnnotationDraft = hasSiteAnnotationDraft(sessionId) || hasBlueprintAnnotationDraft(sessionId);
  const siteDraft = composeSiteAnnotationMessage(sessionId, '');
  const blueprintDraft = composeBlueprintAnnotationMessage(sessionId, '');
  const content = composeBlueprintAnnotationMessage(
    sessionId,
    composeSiteAnnotationMessage(sessionId, plainContent),
  );
  const previewText = plainContent || (hasAnnotationDraft ? '页面注释' : '附件消息');
  const subScenario = getArmedSubScenario();
  const settleDraft = (): void => {
    const submittedAttachments = new Set(attachments);
    if (submittedAttachments.size) {
      replaceAttachments(state.attachments.filter((attachment) => !submittedAttachments.has(attachment)));
      renderAttachmentPreview();
    }
    if (siteDraft && composeSiteAnnotationMessage(sessionId, '') === siteDraft) clearSiteAnnotationDraft(sessionId);
    if (blueprintDraft && composeBlueprintAnnotationMessage(sessionId, '') === blueprintDraft) {
      clearBlueprintAnnotationDraft(sessionId);
    }
    if (getArmedSubScenario() === subScenario) clearScenarioChip();
    if (queueEditDraft?.sessionId === sessionId) queueEditDraft = null;
  };

  // A completed Goal can still be loading its durable boundary. Keep FIFO
  // when an older draft is waiting, without holding a new standalone turn.
  if (isBusy(sessionId) || (waitsForGoalHistory(sessionId) && getPendingQueue(sessionId).length > 0)) {
    const pendingItem = {
      id: newMessageId('q'),
      query: content || '(附件)',
      attachments,
      subScenario,
      planActive: state.composerMode === 'plan',
      workDisabledPreferenceIds: productModeStore.get().productMode === 'work'
        ? takeDisabledWorkPreferenceIds()
        : [],
      ...(externalWikiReadKbId ? { externalWikiReadKbId } : {}),
      ...(userMentions.length > 0 ? { userMentions } : {}),
    };
    if (!await queueChatMessage(sessionId, pendingItem, composerCheckpoint)) return false;
    settleDraft();
    setQueueHintWithUi(sessionId, '正在排队…');
    setStatusWithUi(sessionId, 'queued');
    // 入队不改写会话标题/预览：会话主题由首条消息确定（已在下方非-busy 分支经 dispatchWs +
    // commitDraftSession/updateSessionPreview 落定；草稿的首轮回合在飞行中也会走那条路径提交）。
    // 这里若再 updateSessionPreview/commitDraftSession，会把侧栏标题改成这条「待发/引导」消息——
    // 即用户观察到的「出现引导对话后，当前会话标题变成 steer 的内容」。只更新 updatedAt 维持
    // 「最近活动」排序，标题/预览保持首条消息。
    const enqueuedSession = state.sessions.find((s) => s.id === sessionId);
    if (enqueuedSession) enqueuedSession.updatedAt = Date.now();
    if (isStudioView()) openStudioChatPanel();
    renderChat();
    setTabFn('chat');
    return true;
  }

  const sent = await dispatchWs(sessionId, content, attachments, {
    subScenario,
    ...(composerCheckpoint ? { composerCheckpoint } : {}),
    ...(externalWikiReadKbId ? { externalWikiReadKbId } : {}),
    ...(userMentions.length > 0 ? { userMentions } : {}),
  });
  if (!sent) return false;
  settleDraft();
  if (isDraftSession(sessionId)) {
    commitDraftSession(sessionId, makeSessionTitle(previewText), previewText.slice(0, 48), openSessionFn);
  } else {
    updateSessionPreview(sessionId, previewText);
  }
  renderWorkspaceHistory(openSessionFn);
  syncComposerWorkspaceLabel();
  if (isStudioView()) openStudioChatPanel();
  setTabFn('chat');
  renderChat();
  return true;
}

/** 把指定会话当前正在 streaming 的 assistant 消息冻结并结算回合耗时。
 *  用于中断/断连/撤回等"非正常 final"路径——这些路径不会有 final/error 帧来触发正常结算，
 *  若不处理，streaming 会一直为 true，耗时会随每次渲染无限累加（停不下来）。
 *  只结算耗时与冻结 streaming，不动 book/busy/queue（那些由各自路径的既有逻辑负责）。 */
export function finalizeStreamingTurn(sessionId: string): void {
  const list = state.messages[sessionId];
  if (!list) return;
  for (const m of list) {
    if (m.role === 'assistant' && m.streaming) {
      const startedAt = m.turnStartedAt;
      patchMessage(sessionId, m.id, {
        streaming: false,
        interrupted: true,
        turnDurationMs: startedAt != null ? Date.now() - startedAt : 0,
        timestamp: Date.now(),
      });
    }
  }
  // Team 仅追加自己的结算分支；上面单 Agent/专家团的原循环不改。
  for (const message of list) {
    if (message.role !== 'team_internal' || !message.streaming) continue;
    const startedAt = message.turnStartedAt;
    patchMessage(sessionId, message.id, {
      streaming: false,
      interrupted: true,
      turnDurationMs: startedAt != null ? Date.now() - startedAt : 0,
      timestamp: Date.now(),
    });
  }
  for (const message of list) {
    if (message.role !== 'team_internal' || message.communicationKind !== 'user_mention_answer') continue;
    if (!['published', 'waiting_reply', 'queued', 'delivered'].includes(message.communicationStatus || '')) continue;
    patchMessage(sessionId, message.id, { communicationStatus: 'cancelled' });
  }
}

type StoppedTurn = { requestId: string; assistantId: string | null; owner: string; exitUnconfirmed?: boolean; terminal?: boolean };
const stoppedTurns = new Map<string, StoppedTurn>();
const stoppedTurnKey = (owner: string, sid: string, rid: string) => JSON.stringify([owner, sid, rid]);

function applyLocalStopFrame(sid: string, chunk: ChatChunk): boolean {
  const ack = chunk.kind === 'status' ? chunk.body.stop as { request_id?: string; state?: string } | undefined : undefined;
  const requestId = ack?.request_id || chunk.request_id;
  if (!requestId) return false;
  const key = stoppedTurnKey(interactiveOwnerKey(), sid, requestId);
  const target = stoppedTurns.get(key);
  if (!target) return Boolean(ack);
  const assistant = getMessages(sid).find((message) => message.id === target.assistantId && message.role === 'assistant');
  if (!assistant || (assistant.requestId && assistant.requestId !== requestId)) {
    stoppedTurns.delete(key);
    return Boolean(ack);
  }
  const metadata = chunk.body.result_metadata as { code?: string; details?: { exit_confirmed?: boolean } } | undefined;
  const unknownExit = chunk.kind === 'tool' && (metadata?.code === 'tool_exit_unconfirmed' || metadata?.details?.exit_confirmed === false);
  const final = chunk.is_final === true && (chunk.kind === 'final' || chunk.kind === 'error');
  if (!ack && !unknownExit && !final) return true;
  let notice = assistant.stopNotice;
  const outcome = final ? readTurnOutcome(chunk.body.outcome, chunk.body.message) : undefined;
  if (unknownExit) {
    target.exitUnconfirmed = true;
    notice = '已请求停止，工具实际退出尚未确认。';
  } else if (final && !target.terminal && outcome?.status === 'stopped') {
    target.terminal = true;
    if (!target.exitUnconfirmed) notice = undefined;
  } else if (ack && !target.terminal && !target.exitUnconfirmed) {
    if (ack.state === 'requested') notice = '网关已收到停止请求，正在等待回合结束。';
    if (ack.state === 'not_active') notice = '该回合已不在运行。';
  } else {
    return true;
  }
  if (!ack) noteGatewaySequence(sid, chunk);
  patchMessage(sid, assistant.id, { requestId, stopNotice: notice, ...(outcome?.status === 'stopped' ? { turnOutcome: outcome } : {}) });
  if (target.terminal || ack?.state === 'not_active') {
    if (bookFor(sid).pendingStopOutcome?.requestId === requestId) {
      patchBook(sid, { pendingStopOutcome: undefined });
      if (!isBusy(sid)) consumePending(sid);
    }
  }
  notifyMessagesChanged(sid);
  if (state.activeSessionId === sid) renderChat();
  return true;
}

function withCurrentStopTarget(sid: string, callback: (requestId: string | null) => void): void {
  const clicked = bookFor(sid);
  const requestId = clicked.turnSealed ? null : clicked.activeRequestId;
  const owner = interactiveOwnerKey();
  const socket = state.socket;
  const store = socket?.requestStopStore?.();
  const apply = () => {
    const live = bookFor(sid);
    if (owner === interactiveOwnerKey() && state.socket === socket && socket?.requestStopStore?.() === store && live.activeRequestId === clicked.activeRequestId
      && live.turnSealed === clicked.turnSealed && (requestId || live.assistantId === clicked.assistantId)) callback(requestId);
  };
  if (requestId) withOutboxWithdrawal(sid, apply, requestId);
  else apply();
}

export function stopGeneration(sessionIdOverride?: string | Event): void {
  const sessionId = typeof sessionIdOverride === 'string' ? sessionIdOverride : state.activeSessionId;
  if (sessionId) withCurrentStopTarget(sessionId, (requestId) => stopGenerationNow(sessionId, requestId, true));
}

function withOutboxWithdrawal(sessionId: string, apply: () => void, requestId?: string): void {
  if (!desktopOutboxBridge()) {
    apply();
    return;
  }
  const owner = state.userInfo?.staffCode;
  void chatOutbox.withdraw(sessionId, requestId).then(() => {
    if (state.isLoggedIn && state.userInfo?.staffCode === owner) apply();
  }).catch((error: unknown) => {
    reportRendererError('ws-send', error, { sessionId });
    notify('无法保存取消状态，请重试');
  });
}

function stopGenerationNow(sessionId: string, requestId: string | null, trackOutcome = false): void {
  const book = bookFor(sessionId);
  const owner = interactiveOwnerKey();
  const stopNotice = '已请求停止，正在等待网关确认。';
  let assistantId = book.assistantId;
  if (trackOutcome && !assistantId) assistantId = appendMessage(sessionId, 'assistant', '', { requestId: requestId ?? undefined }).id;
  if (trackOutcome && assistantId) patchMessage(sessionId, assistantId, { stopNotice });
  const pendingStop: StoppedTurn | undefined = trackOutcome && requestId
    ? { requestId, assistantId, owner } : undefined;
  goalStopFences.delete(sessionId);
  if (pendingStop) {
    stoppedTurns.set(stoppedTurnKey(owner, sessionId, pendingStop.requestId), pendingStop);
    if (stoppedTurns.size > 200) stoppedTurns.delete(stoppedTurns.keys().next().value!);
    const socket = state.socket;
    if (owner && socket) {
      goalStopFences.set(sessionId, {
        requestId: pendingStop.requestId, owner, socket, generation: state.backendReadiness?.generation,
        epoch: getGatewayCursors([sessionId])[sessionId]?.epoch,
      });
      if (goalStopFences.size > 200) {
        const oldest = goalStopFences.keys().next().value!;
        const evicted = goalStopFences.get(oldest);
        goalStopFences.delete(oldest);
        // Capacity pressure may revoke a handoff, but never open its old replay.
        if (evicted?.resumedRequestId && stopFenceIsCurrent(evicted)) addSuppressedSession(oldest);
      }
    }
  }
  cancelSessionStreamRecovery(sessionId);
  // 修法3：用户主动停止是终态（每会话仅一个活跃回合）→ 清该会话 delta 重组缓冲，防泄漏。
  // withdrawMessage 走 stopGeneration，故撤回编辑也由此覆盖。
  resetSession(sessionId);
  if (!getPendingQueue(sessionId).length) setQueueHintWithUi(sessionId, '');
  // 用户主动停止：立即以停止时刻结算当前 streaming 回合的耗时显示。
  // 同时屏蔽迟到分片，直到下一次 dispatchWs 解除，避免取消竞态重建旧回复。
  finalizeStreamingTurn(sessionId);
  resetBook(sessionId);
  if (pendingStop) patchBook(sessionId, { pendingStopOutcome: pendingStop });
  addSuppressedSession(sessionId);
  setBusyWithUi(sessionId, false);
  setStatusWithUi(sessionId, 'idle');
  const stopSent = requestId ? state.socket?.stop(sessionId, requestId, chatOutbox.transportIdentity()) : undefined;
  void Promise.resolve(stopSent).catch(() => false).then((ok) => {
    if (!ok && trackOutcome && owner === interactiveOwnerKey() && assistantId
      && (!pendingStop || (!pendingStop.terminal && !pendingStop.exitUnconfirmed))) {
      patchMessage(sessionId, assistantId, { stopNotice: '尚未确认停止。当前连接无法停止指定回合。' });
      notifyMessagesChanged(sessionId);
      if (sessionId === state.activeSessionId) renderChat();
    }
  });
  renderChat();
  // 用户停止后立刻拉取后端最新看板状态，避免右侧阶段仍显示“进行中”。
  void refreshKanbanBoard();
}

export interface ConversationEditTarget {
  sessionId: string;
  input: HTMLTextAreaElement | null;
  isCurrent(): boolean;
}

/** 撤回修改一条用户消息：中断当前工作流，隐藏该回合并把文本回填到对应输入框。 */
export function withdrawMessage(msgId: string, target?: ConversationEditTarget): void {
  const sessionId = target?.sessionId ?? state.activeSessionId;
  if (!sessionId) return;
  withCurrentStopTarget(sessionId, (requestId) => withdrawMessageNow(sessionId, msgId, requestId, target));
}

function withdrawMessageNow(
  sessionId: string,
  msgId: string,
  requestId: string | null,
  target?: ConversationEditTarget,
): void {
  if (target ? !target.isCurrent() : state.activeSessionId !== sessionId) return;
  const list = state.messages[sessionId];
  const idx = list.findIndex((m) => m.id === msgId);
  if (idx < 0 || list[idx].role !== 'user') return;
  const content = list[idx].content;

  // 1. 中断当前工作流 + 立即解除 busy（让发送按钮可点）
  stopGenerationNow(sessionId, requestId);
  setBusyWithUi(sessionId, false);

  // 2. 冻结「该消息起」的所有内容（把还在流式的助手消息标记为非流式，
  //    这样取消编辑还原时，它就停在被打断那一刻，不再带 … 光标）。
  //    注意：不删除！只是用 editFromIdx 标记隐藏范围，取消编辑可整段还原。
  //    不可变更新：原实现就地改 list[k].streaming 不触发 messageStore 订阅，
  //    改用 store 不可变写回，避免与并发 patchMessage 互相覆盖。
  const frozen = list.map((m, k) => (k >= idx && m.streaming ? { ...m, streaming: false } : m));
  messageStore.set({ messages: { ...messageStore.get().messages, [sessionId]: frozen } });
  // 3. 复位记账：assistantId 指向正在生成的消息，必须清掉，否则下一轮的回复会 patch 到它上面
  resetBook(sessionId);
  // 4. 屏蔽中断后可能迟到的流式分片，直到重新发送（dispatchWs 会清掉）
  addSuppressedSession(sessionId);
  // 5. 标记编辑起点：渲染时隐藏 [idx..] 的内容，但不删除
  setEditFrom(sessionId, idx);

  // 6. 回填输入框
  const input = target ? target.input : queryPrimaryComposer<HTMLTextAreaElement>('[data-composer-input]');
  if (input) {
    input.value = content;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }

  // 主对话在这里重绘；内嵌面板订阅同一组 stores，自行重绘消息和编辑提示条。
  if (!target) {
    updateComposerControls();
    renderChat();
  }
}

/** 取消编辑：还原被隐藏的内容（editFromIdx 清掉即可，因为从没真正删除过）。 */
export function cancelEdit(target?: ConversationEditTarget): void {
  const sessionId = target?.sessionId ?? state.activeSessionId;
  if (!sessionId || (target && !target.isCurrent())) return;
  setEditFrom(sessionId, null);
  const input = target ? target.input : queryPrimaryComposer<HTMLTextAreaElement>('[data-composer-input]');
  if (input) {
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (!target) {
    updateComposerControls();
    renderChat();
  }
}

function requestRevisionAfterCurrentTurn(sessionId: string): void {
  setQueueHintWithUi(sessionId, '已引导，当前回复将尽快结束…');
  if (!isBusy(sessionId)) {
    consumePending(sessionId);
    return;
  }
  const sent = state.socket?.interrupt(sessionId);
  if (!sent) {
    notify('服务未连接，已保留为下一条待发消息');
    return;
  }
  void sent.then((ok) => {
    if (!ok && !isBusy(sessionId)) {
      consumePending(sessionId);
      return;
    }
    if (!ok) notify('当前回复暂时无法中断，已保留为下一条待发消息');
  });
}

/** 待发卡片「引导」按钮：立刻显示为用户气泡，再把该队列项提升为修订式下一轮。 */
export function steerQueuedItem(sessionId: string, index: number): void {
  const item = getPendingQueue(sessionId)[index];
  if (!item || item.requiresReview) return;
  const optimisticUserMessageId = newMessageId('user');
  if (item.requestId) {
    void chatOutbox.updateQueued(sessionId, {
      ...item, requestId: item.requestId, clientIntent: 'revision', optimisticUserMessageId,
    }).then((updated) => {
      if (!updated) return;
      const current = getPendingQueue(sessionId).findIndex(({ id }) => id === item.id);
      if (current >= 0) applyQueuedSteer(sessionId, current, optimisticUserMessageId);
    }).catch(() => notify('无法保存引导消息，请重试'));
    return;
  }
  applyQueuedSteer(sessionId, index, optimisticUserMessageId);
}

function applyQueuedSteer(sessionId: string, index: number, optimisticUserMessageId: string): void {
  const item = promotePendingQueueItemAsRevision(sessionId, index, { optimisticUserMessageId });
  if (!item) return;
  appendMessage(sessionId, 'user', item.query, {
    id: optimisticUserMessageId,
    attachments: item.attachments ?? [],
    ...(item.requestId ? { requestId: item.requestId } : {}),
  });
  requestRevisionAfterCurrentTurn(sessionId);
  renderChat();
  jumpChatToBottom();
}

export function steerGeneration(text: string): void {
  if (!requireRendererLogin()) return;
  const sessionId = state.activeSessionId;
  const t = text.trim();
  if (!sessionId || !t) return;
  const optimisticUserMessageId = newMessageId('user');
  void queueChatMessage(sessionId, {
    id: newMessageId('q'),
    query: t,
    attachments: [],
    clientIntent: 'revision',
    optimisticUserMessageId,
  }).then((queued) => {
    if (!queued) return;
    appendMessage(sessionId, 'user', t, { id: optimisticUserMessageId });
    requestRevisionAfterCurrentTurn(sessionId);
    renderChat();
    jumpChatToBottom();
  });
}

export function subscribeSessions(sessionIds: string[]): void {
  const sessions = addSubscribedSessions(sessionIds);
  void state.socket?.subscribe(sessions, getLastGatewaySequences(sessions));
}

export async function refreshSessions(): Promise<void> {
  if (!requireRendererLogin()) return;
  await refreshAllSessions();
  const { loadChannelSessions } = await import('./channel-sessions');
  await loadChannelSessions();
  renderWorkspaceHistory(openSessionFn);
}

export function seedStatuses(seed: Record<string, SessionStatus>): void {
  mergeSessionStatuses(seed, true);
}
