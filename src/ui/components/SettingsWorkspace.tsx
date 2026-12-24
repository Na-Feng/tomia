import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  IconBell, IconShieldLock, IconArrowLeft, IconCheck, IconCollab, IconCopy, IconFusion, IconPlug, IconRefresh, IconWorkflow, IconSearch, IconSettings, IconShortcut, IconSpinner,
  IconMoon, IconSun, IconDesktop, IconTools, IconMention, IconTrace, iconForBrand, type Icon,
} from "../icons";
import { engineBrandSlug } from "../../brands";
import type { EngineSettingsRecord } from "../../types";
import { store, useWorkbench, type SettingsTab } from "../store";
import { getDesktopBridge, isRemoteDesktop } from "../desktop";
import { UpdateSettingsCard } from "./UpdateBanner";
import { hasOpenLayer, MOD_KEY, Tooltip } from "./Overlay";
import { ProvidersSettingsTab } from "./ProvidersSettingsTab";
import { CollabSettingsTab } from "./CollabSettingsTab";
import { FusionSettingsTab } from "./FusionSettingsTab";
import { AssistantsSettingsTab } from "./AssistantsSettingsTab";
import { NotificationSettingsTab } from "./NotificationSettingsTab";
import { LanAccessSettingsTab } from "./LanAccessSettingsTab";
import { MascotEmpty } from "./TomiaMascot";

const PipelineSettingsTab = lazy(() => import("./PipelineSettingsTab").then((m) => ({ default: m.PipelineSettingsTab })));
const PolicySettingsTab = lazy(() => import("./PolicySettingsTab").then((m) => ({ default: m.PolicySettingsTab })));
const DiagnosticsSettingsTab = lazy(() => import("./DiagnosticsSettingsTab").then((m) => ({ default: m.DiagnosticsSettingsTab })));
import {
  LeaveConfirmDialog, SegmentedControl, SettingsPageHeader, SettingsRow, SettingsSection,
  UnsavedChangesBar, type SettingsGuardHandle,
} from "./SettingsPrimitives";

type NavAction = { type: "close" } | { type: "tab"; tab: SettingsTab };

const NAV_GROUPS: Array<{ label: string; items: Array<{ id: SettingsTab; label: string; icon: Icon; keywords: string }> }> = [
  {
    label: "工作台偏好",
    items: [
      { id: "general", label: "通用", icon: IconSettings, keywords: "通用 主题 亮色 暗色 系统 发送 快捷键 默认 模式 权限 工作区 worktree 连接 守护进程 版本 更新 升级 关于 github" },
      { id: "lan", label: "局域网控制", icon: IconPlug, keywords: "局域网 远程 配对 lan tailscale tls 证书 设备 吊销 remote" },
      { id: "notifications", label: "通知与提醒", icon: IconBell, keywords: "通知 提醒 声音 提示音 音量 dock 角标 闪烁 桌面通知 静默 隐私 测试 notification sound badge" },
      { id: "diagnostics", label: "日志与诊断", icon: IconTrace, keywords: "日志 错误 诊断 反馈 导出 崩溃 体检 log error debug bug issue doctor bundle" },
      { id: "shortcuts", label: "快捷键", icon: IconShortcut, keywords: "快捷键 keyboard esc tab shift 全宽 侧栏 变更 导航 保存" },
    ],
  },
  {
    label: "模型与智能体",
    items: [
      { id: "providers", label: "供应商与模型", icon: IconPlug, keywords: "供应商 模型 api key base url anthropic openai deepseek openrouter ollama magpie 自动发现 预设" },
      { id: "fusion", label: "Tandem 配对", icon: IconFusion, keywords: "Tandem fusion lead sidekick 主控 副手 配对 省钱 日常 委派" },
      { id: "collab", label: "Ensemble 角色", icon: IconCollab, keywords: "Ensemble collab 协作 角色 需求确认者 执行者 审查者 交付者 返工 打回 编排" },
      { id: "assistants", label: "自定义助手", icon: IconMention, keywords: "助手 assistant 自定义 头像 提示词 模型 唤起 @ 多助手 只读" },
      { id: "pipeline", label: "流水线", icon: IconWorkflow, keywords: "流水线 pipeline 角色 门禁 build test 预算 回环 规划 planner coder reviewer" },
      { id: "policy", label: "审批与策略", icon: IconShieldLock, keywords: "安全 权限 审批 策略 规则 白名单 黑名单 命令 受保护路径 域名" },
      { id: "engines", label: "引擎", icon: IconTools, keywords: "引擎 claude codex pi acp 二进制 命令 环境变量 探测" },
    ],
  },
];

const THEMES = [
  { id: "light" as const, label: "亮色", icon: IconSun },
  { id: "dark" as const, label: "暗色", icon: IconMoon },
  { id: "system" as const, label: "跟随系统", icon: IconDesktop },
];

function wideSettingsTab(tab: SettingsTab): string {
  return tab === "collab" || tab === "fusion" || tab === "pipeline" || tab === "diagnostics" ? "max-w-3xl" : tab === "assistants" ? "max-w-5xl" : "max-w-2xl";
}

export function SettingsWorkspace() {
  const state = useWorkbench();
  const route = state.route.view === "settings" ? state.route : { view: "settings" as const, tab: "general" as const };
  const tab = route.tab;
  const [search, setSearch] = useState("");
  const [pendingNav, setPendingNav] = useState<NavAction | null>(null);
  const [leaveSaving, setLeaveSaving] = useState(false);
  const guardRef = useRef<SettingsGuardHandle | null>(null);
  const registerGuard = useCallback((handle: SettingsGuardHandle | null) => {
    guardRef.current = handle;
  }, []);

  const executeNavigate = useCallback((action: NavAction) => {
    if (action.type === "close") store.closeSettings();
    else store.setSettingsTab(action.tab);
  }, []);

  const attemptNavigate = useCallback((action: NavAction) => {
    if (action.type === "tab" && action.tab === tab) return;
    if (guardRef.current?.isDirty()) setPendingNav(action);
    else executeNavigate(action);
  }, [executeNavigate, tab]);

  useEffect(() => {
    store.registerSettingsLeaveHandler(() => attemptNavigate({ type: "close" }));
    return () => store.registerSettingsLeaveHandler(undefined);
  }, [attemptNavigate]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || hasOpenLayer()) return;
      event.preventDefault();
      attemptNavigate({ type: "close" });
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [attemptNavigate]);

  async function saveAndLeave() {
    if (!pendingNav) return;
    setLeaveSaving(true);
    const ok = await guardRef.current?.save();
    setLeaveSaving(false);
    if (ok) executeNavigate(pendingNav);
    setPendingNav(null);
  }

  function discardAndLeave() {
    if (!pendingNav) return;
    guardRef.current?.discard();
    store.setSettingsDirty(false);
    executeNavigate(pendingNav);
    setPendingNav(null);
  }

  const remoteDesktop = isRemoteDesktop();
  const query = search.trim().toLowerCase();
  const groups = NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => (!remoteDesktop || item.id !== "lan") && (!query || `${item.label} ${item.keywords}`.toLowerCase().includes(query))),
  }));
  const matchCount = groups.reduce((sum, group) => sum + group.items.length, 0);

  return (
    <div className="flex h-full w-full flex-col md:flex-row overflow-hidden bg-[var(--bg)]">
      <aside className="hidden md:flex h-full w-60 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] select-none">
        <div className={`flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] desktop-drag-region ${getDesktopBridge()?.platform === "darwin" ? "desktop-inset-macos pr-3" : "px-3"}`}>
          <Tooltip content="返回工作台" shortcut="Esc" side="bottom">
            <button type="button" onClick={() => attemptNavigate({ type: "close" })} className="flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-ui font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
              <IconArrowLeft size={16} className="shrink-0" />
              <span className="whitespace-nowrap">返回工作台</span>
            </button>
          </Tooltip>
          <BackgroundBadge />
        </div>

        <div className="px-3 pt-3 pb-1">
          <label className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-[var(--muted)] focus-within:border-[var(--border-strong)]">
            <IconSearch size={16} />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索设置项..." className="min-w-0 flex-1 bg-transparent text-ui text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none" />
          </label>
        </div>

        <div role="tablist" aria-orientation="vertical" className="min-h-0 flex-1 overflow-y-auto px-3 pb-4 pt-3">
          {groups.map((group) => group.items.length > 0 && (
            <div key={group.label} className="mb-5">
              <div className="px-2 pb-1 text-xs font-medium text-[var(--muted)]">{group.label}</div>
              <div className="space-y-1">
                {group.items.map((item) => {
                  const ItemIcon = item.icon;
                  const active = tab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => attemptNavigate({ type: "tab", tab: item.id })}
                      className={`flex h-8 w-full items-center gap-2 rounded-lg px-3 text-ui transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                    >
                      <ItemIcon size={16} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                      {active && state.settingsDirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)]" />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          {matchCount === 0 && <MascotEmpty name="scene-search" size={48} title="未找到匹配的设置项" description="换个关键词试试" className="px-2 py-6 text-xs" />}
        </div>

        <div className="flex h-12 shrink-0 items-center justify-between border-t border-[var(--border)] px-3 text-xs text-[var(--muted)]">
          <span className="flex items-center gap-2 truncate">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${state.connection === "live" ? "bg-[var(--ok)]" : "bg-[var(--warn)] animate-pulse"}`} />
            <span className="truncate">{remoteDesktop ? `${getDesktopBridge()?.connection.name ?? "远端主机"} (${getDesktopBridge()?.connection.kind.toUpperCase()})` : "本机守护进程"}</span>
          </span>
          <span className="shrink-0">Esc 返回</span>
        </div>
      </aside>

      <div className="md:hidden shrink-0 border-b border-[var(--border)] bg-[var(--sidebar)]">
        <div className={`flex h-12 items-center justify-between desktop-drag-region ${getDesktopBridge()?.platform === "darwin" ? "desktop-inset-macos pr-3" : "px-3"}`}>
          <button type="button" onClick={() => attemptNavigate({ type: "close" })} className="flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-ui font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
            <IconArrowLeft size={16} className="shrink-0" />
            <span className="whitespace-nowrap">返回工作台</span>
          </button>
          <BackgroundBadge />
        </div>
        <div className="flex gap-1 overflow-x-auto px-3 pb-2">
          {NAV_GROUPS.flatMap((group) => group.items).filter((item) => !remoteDesktop || item.id !== "lan").map((item) => {
            const active = tab === item.id;
            return (
              <button key={item.id} type="button" role="tab" aria-selected={active} onClick={() => attemptNavigate({ type: "tab", tab: item.id })} className={`flex h-8 shrink-0 items-center rounded-lg px-3 text-ui transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}>
                {item.label}
                {active && state.settingsDirty && <span className="ml-2 h-1.5 w-1.5 rounded-full bg-[var(--warn)]" />}
              </button>
            );
          })}
        </div>
      </div>

      {tab === "providers" ? (
        <main className="min-w-0 flex-1 flex flex-col overflow-hidden bg-[var(--bg)]">
          <ProvidersSettingsTab registerGuard={registerGuard} initialProviderId={route.providerId} />
        </main>
      ) : (
        <main className="min-w-0 flex-1 overflow-y-auto bg-[var(--bg)] px-8 py-10">
          <div className={`mx-auto w-full ${wideSettingsTab(tab)}`}>
            {tab === "general" && <GeneralTab />}
            {tab === "lan" && !remoteDesktop && <LanAccessSettingsTab />}
            {tab === "notifications" && <NotificationSettingsTab />}
            {tab === "diagnostics" && <Suspense fallback={<div className="text-ui text-[var(--muted)]">正在加载日志与诊断...</div>}><DiagnosticsSettingsTab /></Suspense>}
            {tab === "fusion" && <FusionSettingsTab registerGuard={registerGuard} />}
            {tab === "collab" && <CollabSettingsTab registerGuard={registerGuard} />}
            {tab === "assistants" && <AssistantsSettingsTab registerGuard={registerGuard} />}
            {tab === "pipeline" && <Suspense fallback={<div className="text-ui text-[var(--muted)]">正在加载流水线设置...</div>}><PipelineSettingsTab registerGuard={registerGuard} /></Suspense>}
            {tab === "policy" && <Suspense fallback={<div className="text-ui text-[var(--muted)]">正在加载审批策略...</div>}><PolicySettingsTab registerGuard={registerGuard} /></Suspense>}
            {tab === "engines" && <EnginesTab registerGuard={registerGuard} />}
            {tab === "shortcuts" && <ShortcutsTab />}
          </div>
        </main>
      )}

      <LeaveConfirmDialog
        open={pendingNav !== null}
        saving={leaveSaving}
        onCancel={() => setPendingNav(null)}
        onDiscard={discardAndLeave}
        onSaveAndLeave={saveAndLeave}
      />
    </div>
  );
}

function BackgroundBadge() {
  const state = useWorkbench();
  const waiting = state.threads.some((thread) => thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT");
  const running = state.threads.some((thread) => thread.status === "RUNNING");
  if (!waiting && !running) return null;
  const compact = getDesktopBridge()?.platform === "darwin";
  const label = waiting ? "有会话等待确认" : "有会话正在运行";
  return (
    <Tooltip content={label} side="bottom">
      <span className="flex h-8 shrink-0 items-center gap-2 whitespace-nowrap px-1 text-xs text-[var(--muted)]">
        {waiting
          ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)] animate-pulse" />
          : <IconSpinner size={12} className="shrink-0 animate-spin" />}
        {!compact && (waiting ? "待确认" : "运行中")}
      </span>
    </Tooltip>
  );
}

function GeneralTab() {
  const state = useWorkbench();
  const prefs = state.prefs;
  return (
    <div>
      <SettingsPageHeader title="通用" description="管理界面外观、发送快捷键与新会话默认行为。" />
      <div className="space-y-5">
        <SettingsSection title="外观与输入">
          <SettingsRow label="界面主题" description="选择亮暗配色或跟随操作系统自动切换">
            <SegmentedControl value={state.theme} options={THEMES} onChange={(theme) => store.setTheme(theme)} />
          </SettingsRow>
          <SettingsRow label="发送消息快捷键" description="换行键将自动对应为 Shift+Enter 或 Enter">
            <SegmentedControl
              value={prefs.sendKey}
              options={[{ id: "enter" as const, label: "Enter 发送" }, { id: "mod-enter" as const, label: `${MOD_KEY}Enter 发送` }]}
              onChange={(sendKey) => store.updatePreferences({ sendKey })}
            />
          </SettingsRow>
        </SettingsSection>

        <SettingsSection title="新会话默认值">
          <SettingsRow label="默认交互模式" description="新建会话时的初始读写模式">
            <SegmentedControl value={prefs.defaultInteractionMode} options={[{ id: "code" as const, label: "编码" }, { id: "plan" as const, label: "规划" }, { id: "fusion" as const, label: "Tandem" }]} onChange={(defaultInteractionMode) => store.updatePreferences({ defaultInteractionMode })} />
          </SettingsRow>
          <SettingsRow label="默认执行权限" description="是否自动放行工作区内的安全开发命令">
            <SegmentedControl value={prefs.defaultPermissionMode} options={[{ id: "ask" as const, label: "询问" }, { id: "auto" as const, label: "自动" }]} onChange={(defaultPermissionMode) => store.updatePreferences({ defaultPermissionMode })} />
          </SettingsRow>
          <SettingsRow label="默认工作区模式" description="新会话默认不绑定目录自由对话，或在 Git 仓库下原地/Worktree 修改">
            <SegmentedControl value={prefs.defaultWorkspaceMode} options={[{ id: "none" as const, label: "自由对话" }, { id: "project" as const, label: "本地" }, { id: "worktree" as const, label: "Worktree" }]} onChange={(defaultWorkspaceMode) => store.updatePreferences({ defaultWorkspaceMode })} />
          </SettingsRow>
        </SettingsSection>

        <SettingsSection title="守护进程状态">
          <SettingsRow label="连接状态">
            <span className={state.connection === "live" ? "text-ui text-[var(--text-secondary)]" : "text-ui text-[var(--warn)]"}>
              {state.connection === "live" ? "已连接" : state.connection === "reconnecting" ? "重连中…" : "连接中…"}
            </span>
          </SettingsRow>
          <SettingsRow label="回环监听地址">
            <span className="font-mono text-xs text-[var(--text-secondary)]">{location.origin}</span>
          </SettingsRow>
          <SettingsRow label="日志与问题反馈" description="查看运行日志、运行环境体检或一键导出脱敏诊断包">
            <button
              type="button"
              onClick={() => store.setSettingsTab("diagnostics")}
              className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              打开日志与诊断
            </button>
          </SettingsRow>
        </SettingsSection>

        <SettingsSection title="版本与更新">
          <UpdateSettingsCard fallbackVersion={state.appVersion ?? undefined} daemonBuildId={state.daemonBuildId ?? undefined} />
        </SettingsSection>
      </div>
    </div>
  );
}

function ShortcutsTab() {
  const state = useWorkbench();
  const send = state.prefs.sendKey === "enter" ? "Enter" : `${MOD_KEY}Enter`;
  const newline = state.prefs.sendKey === "enter" ? "Shift+Enter" : "Enter";
  const groups: Array<{ title: string; rows: Array<[string, string]> }> = [
    {
      title: "全局导航",
      rows: [
        [`${MOD_KEY}B`, "切换侧栏"],
        [`${MOD_KEY}J`, "切换变更面板"],
        [`${MOD_KEY}⇧M`, "副舞台全宽展开 / 恢复分栏"],
        [`${MOD_KEY}K`, "全局命令与搜索面板"],
        [`${MOD_KEY}/`, "快速聚焦输入框"],
        [`${MOD_KEY}⇧F`, "在当前对话中搜索"],
        ["Alt+A", "跳至下一个待处理 / 运行中会话"],
        [`${MOD_KEY},`, "打开 / 返回设置"],
        ["Esc", "返回工作台 / 退出全宽 / 停止当前回合 / 关闭浮层"],
      ],
    },
    {
      title: "会话输入",
      rows: [
        [send, "发送消息"],
        [newline, "换行"],
        ["↑ / ↓", "在空输入框浏览历史发送记录"],
        ["⇧Tab", "切换编码 / 规划 / Tandem / Ensemble 模式"],
        ["@", "引用工作区文件、Git 变更或网页"],
        ["/", "斜杠命令与项目技能"],
      ],
    },
    {
      title: "审批、问答与浏览",
      rows: [
        [`${MOD_KEY}↵`, "允许待审批操作 / 提交问答"],
        [`${MOD_KEY}⇧↵`, "允许并切换本会话自动审批"],
        [`${MOD_KEY}⌫`, "拒绝待审批操作"],
        ["1–9 / ← →", "快速选择问答选项与切题"],
        ["Alt+↑ / ↓", "跳至上一轮 / 下一轮对话"],
        [`${MOD_KEY}S`, "保存当前设置页更改"],
      ],
    },
  ];
  return (
    <div>
      <SettingsPageHeader title="快捷键" description="工作台全局导航、输入操控与阅读浏览快捷键。" />
      <div className="space-y-5">
        {groups.map((group) => (
          <SettingsSection key={group.title} title={group.title}>
            {group.rows.map(([key, label]) => (
              <SettingsRow key={key} label={label}>
                <kbd className="rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 font-mono text-xs text-[var(--text-secondary)] surface-card">{key}</kbd>
              </SettingsRow>
            ))}
          </SettingsSection>
        ))}
      </div>
    </div>
  );
}

function parseEnvText(text: string): Record<string, string> {
  return Object.fromEntries(text.split("\n").map((line) => {
    const index = line.indexOf("=");
    return index > 0 ? [line.slice(0, index).trim(), line.slice(index + 1)] : [];
  }).filter((parts) => parts.length === 2 && parts[0]));
}

function normalizeEngineSettings(settings: EngineSettingsRecord): EngineSettingsRecord {
  return {
    ...(settings.claude_binary?.trim() ? { claude_binary: settings.claude_binary.trim() } : {}),
    ...(settings.codex_binary?.trim() ? { codex_binary: settings.codex_binary.trim() } : {}),
    ...(settings.agy_binary?.trim() ? { agy_binary: settings.agy_binary.trim() } : {}),
    ...(settings.agy_args?.length ? { agy_args: settings.agy_args } : {}),
    ...(settings.acp_command?.trim() ? { acp_command: settings.acp_command.trim() } : {}),
    ...(settings.acp_args?.length ? { acp_args: settings.acp_args } : {}),
    ...(settings.acp_env && Object.keys(settings.acp_env).length ? { acp_env: settings.acp_env } : {}),
    ...(settings.magpie_url_override?.trim() ? { magpie_url_override: settings.magpie_url_override.trim() } : {}),
  };
}

function EnginesTab({ registerGuard }: { registerGuard?: (handle: SettingsGuardHandle | null) => void }) {
  const state = useWorkbench();
  const engines = state.discovery?.engines ?? [];
  const [form, setForm] = useState<EngineSettingsRecord>(state.discovery?.engine_settings ?? {});
  const [envText, setEnvText] = useState(() => Object.entries(state.discovery?.engine_settings?.acp_env ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [copiedEngine, setCopiedEngine] = useState<string | null>(null);
  const formRef = useRef(form);
  const envRef = useRef(envText);
  const savedRef = useRef(state.discovery?.engine_settings ?? {});
  const dirtyRef = useRef(false);
  formRef.current = form;
  envRef.current = envText;
  savedRef.current = state.discovery?.engine_settings ?? {};

  useEffect(() => {
    const current = state.discovery?.engine_settings ?? {};
    setForm(current);
    setEnvText(Object.entries(current.acp_env ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"));
  }, [state.discovery?.engine_settings]);

  const currentForm = normalizeEngineSettings({ ...form, acp_env: parseEnvText(envText) });
  const savedForm = normalizeEngineSettings(state.discovery?.engine_settings ?? {});
  const dirty = JSON.stringify(currentForm) !== JSON.stringify(savedForm);
  dirtyRef.current = dirty;

  useEffect(() => {
    store.setSettingsDirty(dirty);
  }, [dirty]);

  async function save(): Promise<boolean> {
    setSaving(true);
    setError(undefined);
    setMessage(undefined);
    try {
      await store.saveEngineSettings(normalizeEngineSettings({ ...formRef.current, acp_env: parseEnvText(envRef.current) }));
      setMessage("引擎设置已保存并完成重新探测");
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    const current = savedRef.current;
    setForm(current);
    setEnvText(Object.entries(current.acp_env ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"));
    setError(undefined);
    setMessage(undefined);
  }

  useEffect(() => {
    if (!registerGuard) return;
    registerGuard({ isDirty: () => dirtyRef.current, save, discard });
    return () => registerGuard(null);
  }, [registerGuard]);

  function patchForm(patch: Partial<EngineSettingsRecord>) {
    setError(undefined);
    setMessage(undefined);
    setForm((current) => ({ ...current, ...patch }));
  }

  function copyEngineCommand(engineId: string, command: string) {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopiedEngine(engineId);
      window.setTimeout(() => setCopiedEngine((current) => current === engineId ? null : current), 1500);
    }).catch(() => undefined);
  }

  return (
    <div>
      <SettingsPageHeader
        title="引擎"
        description="查看本机 Agent 引擎探测结果并配置自定义启动路径与 ACP 进程参数。"
        action={
          <button
            type="button"
            disabled={state.discoveryLoading}
            onClick={() => void store.loadDiscovery(true)}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
          >
            <IconRefresh size={12} className={state.discoveryLoading ? "animate-spin" : ""} />
            <span>{state.discoveryLoading ? "探测中…" : "重新探测"}</span>
          </button>
        }
      />
      <div className="space-y-5">
        <SettingsSection title="本机探测状态">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4">
            {engines.map((engine) => {
              const slug = engineBrandSlug(engine.engine);
              const EngineIcon = slug ? iconForBrand(slug) : undefined;
              const protocol = engine.engine === "antigravity" ? "Antigravity ACP" : engine.engine === "claude-code" ? "Anthropic Messages" : engine.engine === "codex" ? "OpenAI Responses / Chat" : engine.engine === "pi" ? "三种协议均可" : "ACP 进程协议";
              const outdated = engine.installed && engine.version_compatible === false;
              const guideCommand = outdated
                ? (engine.install_hint?.upgrade_command ?? engine.install_hint?.command)
                : (!engine.installed ? engine.install_hint?.command : undefined);
              return (
                <div key={engine.engine} className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/65 px-3 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 text-ui font-medium text-[var(--text)]">
                      {EngineIcon && <EngineIcon size={14} className="shrink-0 text-[var(--muted)]" />}
                      <span className="truncate">{engine.engine === "antigravity" ? "Antigravity" : engine.engine}</span>
                    </span>
                    <span className="font-mono text-xs text-[var(--muted)]">{engine.version ?? "—"}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                    <span className={`flex items-center gap-1 ${engine.installed && !outdated ? "text-[var(--text-secondary)]" : "text-[var(--warn)]"}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${engine.installed && !outdated ? "bg-[var(--ok)]" : "bg-[var(--warn)]"}`} />
                      {!engine.installed ? "未安装" : outdated ? `版本过旧 (需 >= ${engine.min_version})` : "已安装"}
                    </span>
                    <span className={`flex items-center gap-1 ${engine.native_authenticated ? "text-[var(--text-secondary)]" : "text-[var(--warn)]"}`}><span className={`h-1.5 w-1.5 rounded-full ${engine.native_authenticated ? "bg-[var(--ok)]" : "bg-[var(--warn)]"}`} />{engine.native_authenticated ? "原生已登录" : "原生未登录"}</span>
                    <span className="text-[var(--muted)]">{protocol}</span>
                    {engine.subscription_tier && <span className="text-[var(--text-secondary)]">{engine.subscription_tier}</span>}
                  </div>
                  {engine.resolved_path && (
                    <div title={engine.resolved_path} className="mt-1.5 truncate font-mono text-2xs text-[var(--muted)]">
                      {engine.resolved_path}
                    </div>
                  )}
                  {guideCommand && (
                    <div className="mt-2 space-y-1.5 rounded-lg border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-2xs text-[var(--text)] select-text">{guideCommand}</code>
                        <button
                          type="button"
                          onClick={() => copyEngineCommand(engine.engine, guideCommand)}
                          className="flex h-6 shrink-0 items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel)] px-2 text-2xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                        >
                          {copiedEngine === engine.engine ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
                          <span>{copiedEngine === engine.engine ? "已复制" : "复制"}</span>
                        </button>
                      </div>
                      {engine.install_hint?.docs_url && (
                        <div className="flex items-center justify-between text-2xs text-[var(--muted)]">
                          <span>{outdated ? "升级完成后点击右上角「重新探测」" : "安装完成后点击右上角「重新探测」"}</span>
                          <a href={engine.install_hint.docs_url} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-[var(--text)]">文档</a>
                        </div>
                      )}
                    </div>
                  )}
                  {engine.auth_hint && !engine.native_authenticated && <div className="mt-1 text-xs text-[var(--muted)]">{engine.auth_hint}</div>}
                </div>
              );
            })}
          </div>
        </SettingsSection>

        <SettingsSection title="引擎高级配置">
          <SettingsRow label="Claude 二进制路径" description="留空时自动探测系统 PATH 与常见安装目录">
            <input value={form.claude_binary ?? ""} onChange={(event) => patchForm({ claude_binary: event.target.value })} placeholder="claude" className="h-8 w-56 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
          </SettingsRow>
          <SettingsRow label="Codex 二进制路径" description="留空时自动探测系统 PATH 与常见安装目录">
            <input value={form.codex_binary ?? ""} onChange={(event) => patchForm({ codex_binary: event.target.value })} placeholder="codex" className="h-8 w-56 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
          </SettingsRow>
          <SettingsRow label="Antigravity 二进制路径" description="留空时自动探测 PATH 与 ~/.local/bin/agy">
            <input value={form.agy_binary ?? ""} onChange={(event) => patchForm({ agy_binary: event.target.value })} placeholder="agy" className="h-8 w-56 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
          </SettingsRow>
          <SettingsRow label="ACP 启动命令" description="自定义 Agent Client Protocol 进程命令">
            <input value={form.acp_command ?? ""} onChange={(event) => patchForm({ acp_command: event.target.value })} placeholder="agent-acp" className="h-8 w-56 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
          </SettingsRow>
          <SettingsRow label="ACP 参数" description="以空格分隔的进程启动参数">
            <input value={(form.acp_args ?? []).join(" ")} onChange={(event) => patchForm({ acp_args: event.target.value.split(/\s+/).filter(Boolean) })} placeholder="--stdio" className="h-8 w-56 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
          </SettingsRow>
          <div className="px-4 py-3">
            <div className="text-ui font-medium text-[var(--text)]">ACP 环境变量</div>
            <div className="mt-1 text-xs text-[var(--muted)]">每行一个 KEY=VALUE，保存后随 ACP 进程注入</div>
            <textarea value={envText} onChange={(event) => { setError(undefined); setMessage(undefined); setEnvText(event.target.value); }} rows={4} className="mt-3 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
          </div>
        </SettingsSection>

      </div>
      <UnsavedChangesBar dirty={dirty} saving={saving} message={message} error={error} onDiscard={discard} onSave={save} />
    </div>
  );
}
