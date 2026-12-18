import { useState } from "react";
import { IconVolume } from "../icons";
import { getDesktopBridge } from "../desktop";
import {
  DEFAULT_NOTIFICATION_SETTINGS, NOTIFICATION_EVENT_KINDS, NOTIFICATION_TONES,
  getWebNotificationPermission, previewNotificationTone, requestWebNotificationPermission,
  saveNotificationSettings, sendTestNotification, useNotificationSettings,
  type NotificationEventKind, type NotificationSettings, type NotificationTone,
  type NotificationWhen, type WebNotificationPermission, type WindowAttentionLevel,
} from "../notifications";
import { store } from "../store";
import { pushToast } from "../toast";
import { SegmentedControl, SettingsPageHeader, SettingsRow, SettingsSection, Switch } from "./SettingsPrimitives";

const EVENT_META: Record<NotificationEventKind, { label: string; description: string }> = {
  turn_complete: { label: "对话回答完成", description: "普通对话或生图回合正常结束时" },
  approval: { label: "需要审批", description: "智能体请求执行命令或受保护操作权限时" },
  question: { label: "智能体提问", description: "智能体暂停并等待你补充回答或做选择时" },
  error: { label: "执行失败", description: "会话、Ensemble 或流水线任务遇到错误中断时" },
  pipeline: { label: "Ensemble 与流水线完成", description: "Ensemble 多角色交付、单任务或整条流水线结束时" },
};

const TONE_LABELS: Record<NotificationTone, string> = {
  none: "静音",
  chime: "叮咚",
  ding: "清铃",
  blip: "短音",
  pop: "轻点",
  alert: "警示",
  descend: "下行音",
};

const WHEN_OPTIONS: Array<{ id: NotificationWhen; label: string }> = [
  { id: "always", label: "总是" },
  { id: "unfocused", label: "切到别处时" },
  { id: "hidden", label: "隐藏窗口时" },
];

const ATTENTION_OPTIONS: Array<{ id: WindowAttentionLevel; label: string }> = [
  { id: "off", label: "关闭" },
  { id: "informational", label: "提醒一下" },
  { id: "critical", label: "一直提醒" },
];

export function NotificationSettingsTab() {
  const settings = useNotificationSettings();
  const desktop = getDesktopBridge();
  const isDesktop = Boolean(desktop?.notify);
  const isMac = desktop?.platform === "darwin";
  const [webPerm, setWebPerm] = useState<WebNotificationPermission>(() => getWebNotificationPermission());
  const [testing, setTesting] = useState(false);

  function update(updater: (current: NotificationSettings) => NotificationSettings) {
    saveNotificationSettings(updater(settings));
  }

  async function handleRequestPermission() {
    const next = await requestWebNotificationPermission();
    setWebPerm(next);
    if (next === "granted") pushToast("已开启浏览器桌面通知权限", "ok");
    else if (next === "denied") pushToast("通知权限被拒绝，请在浏览器网站设置中重新允许", "warn");
  }

  async function handleSendTest() {
    setTesting(true);
    try {
      const res = await sendTestNotification((target) => store.focusNotificationTarget(target));
      if (res.ok) pushToast("已发送测试通知", "ok");
      else pushToast(res.error ?? "测试通知发送失败", "warn");
    } finally {
      setTesting(false);
    }
  }

  async function handleOpenSystemSettings() {
    const ok = await desktop?.openNotificationSettings?.().catch(() => false);
    if (!ok) pushToast("无法自动打开系统通知设置，请手动在系统设置中开启 Tomia 通知", "warn");
  }

  function handleResetDefaults() {
    saveNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS);
    pushToast("已恢复默认提醒设置", "ok");
  }

  const permLabel = isDesktop
    ? "由系统管理"
    : webPerm === "granted"
      ? "已允许"
      : webPerm === "denied"
        ? "已拒绝"
        : webPerm === "default"
          ? "尚未请求"
          : "当前环境不支持";

  const permHint = isDesktop
    ? "发送一条测试通知验证是否弹出；若收不到，请在系统通知设置中允许 Tomia。"
    : webPerm === "granted"
      ? "已获得浏览器通知权限，可正常接收提醒。"
      : webPerm === "denied"
        ? "浏览器已拦截通知，请在地址栏左侧网站设置中改为允许。"
        : webPerm === "default"
          ? "点击「允许通知」授权后，后台切换标签页也能收到桌面提醒。"
          : "当前浏览器上下文不支持 Notification API。";

  return (
    <div>
      <SettingsPageHeader
        title="通知与提醒"
        description="配置桌面通知、合成提示音以及窗口未读提醒，避免漏掉已完成的回复或审批。"
        action={
          <button
            type="button"
            onClick={handleResetDefaults}
            className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            恢复默认
          </button>
        }
      />

      <div className="space-y-6">
        <SettingsSection title="桌面通知">
          <SettingsRow label="启用桌面通知" description="智能体完成回复、需要审批或任务异常时在系统角落弹出提醒">
            <Switch
              checked={settings.desktop.enabled}
              onChange={(enabled) => update((s) => ({ ...s, desktop: { ...s.desktop, enabled } }))}
              label="启用桌面通知"
            />
          </SettingsRow>
          <SettingsRow label={`通知权限 · ${permLabel}`} description={permHint}>
            <div className="flex flex-wrap items-center gap-2">
              {!isDesktop && webPerm === "default" && (
                <button
                  type="button"
                  onClick={() => void handleRequestPermission()}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-95 cursor-pointer"
                >
                  允许通知
                </button>
              )}
              {isDesktop && desktop?.openNotificationSettings && (
                <button
                  type="button"
                  onClick={() => void handleOpenSystemSettings()}
                  className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  打开系统设置
                </button>
              )}
              <button
                type="button"
                disabled={testing || (!isDesktop && webPerm !== "granted")}
                onClick={() => void handleSendTest()}
                className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                {testing ? "发送中…" : "发送测试通知"}
              </button>
            </div>
          </SettingsRow>
          <SettingsRow label="什么时候通知" description="双屏或分屏工作时，推荐选「切到别处时」以避免漏掉提醒">
            <SegmentedControl
              value={settings.desktop.when}
              options={WHEN_OPTIONS}
              onChange={(when) => update((s) => ({ ...s, desktop: { ...s.desktop, when } }))}
            />
          </SettingsRow>
          <SettingsRow label="隐藏通知正文" description="保护屏幕隐私：通知里只提示有新动态，不显示会话标题或具体命令">
            <Switch
              checked={settings.desktop.hideBody}
              disabled={!settings.desktop.enabled}
              onChange={(hideBody) => update((s) => ({ ...s, desktop: { ...s.desktop, hideBody } }))}
              label="隐藏通知正文"
            />
          </SettingsRow>
          {NOTIFICATION_EVENT_KINDS.map((kind) => (
            <SettingsRow key={kind} label={EVENT_META[kind].label} description={EVENT_META[kind].description}>
              <Switch
                checked={settings.desktop.events[kind]}
                disabled={!settings.desktop.enabled}
                onChange={(checked) => update((s) => ({
                  ...s,
                  desktop: { ...s.desktop, events: { ...s.desktop.events, [kind]: checked } },
                }))}
                label={`桌面通知：${EVENT_META[kind].label}`}
              />
            </SettingsRow>
          ))}
        </SettingsSection>

        <SettingsSection title="提示音" description="内置 Web Audio 合成短音，无需额外音频文件，自动防连续刷屏。">
          <SettingsRow label="启用提示音" description="发生重要事件时播放柔和的短提示音">
            <Switch
              checked={settings.sound.enabled}
              onChange={(enabled) => update((s) => ({ ...s, sound: { ...s.sound, enabled } }))}
              label="启用提示音"
            />
          </SettingsRow>
          <SettingsRow label="仅在未看 Tomia 时播放" description="当前窗口聚焦可见时保持安静，切到其他窗口才响">
            <Switch
              checked={settings.sound.onlyWhenUnfocused}
              disabled={!settings.sound.enabled}
              onChange={(onlyWhenUnfocused) => update((s) => ({ ...s, sound: { ...s.sound, onlyWhenUnfocused } }))}
              label="仅在未看 Tomia 时播放"
            />
          </SettingsRow>
          <SettingsRow label="音量" description="调节所有事件提示音的播放音量">
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                disabled={!settings.sound.enabled}
                value={Math.round(settings.sound.volume * 100)}
                aria-label="提示音音量"
                onChange={(e) => {
                  const volume = Math.min(1, Math.max(0, Number(e.target.value) / 100));
                  update((s) => ({ ...s, sound: { ...s.sound, volume } }));
                }}
                className="w-32 accent-[var(--accent)] cursor-pointer disabled:opacity-45"
              />
              <span className="w-10 text-right font-mono text-xs tabular-nums text-[var(--text-secondary)]">
                {Math.round(settings.sound.volume * 100)}%
              </span>
            </div>
          </SettingsRow>
          {NOTIFICATION_EVENT_KINDS.map((kind) => {
            const tone = settings.sound.tones[kind];
            return (
              <SettingsRow key={kind} label={EVENT_META[kind].label} description={EVENT_META[kind].description}>
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`${EVENT_META[kind].label}提示音`}
                    disabled={!settings.sound.enabled}
                    value={tone}
                    onChange={(e) => {
                      const nextTone = e.target.value as NotificationTone;
                      update((s) => ({ ...s, sound: { ...s.sound, tones: { ...s.sound.tones, [kind]: nextTone } } }));
                      if (nextTone !== "none") previewNotificationTone(nextTone, settings.sound.volume || 0.5);
                    }}
                    className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 text-xs text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none disabled:opacity-45 cursor-pointer"
                  >
                    {NOTIFICATION_TONES.map((option) => (
                      <option key={option} value={option}>{TONE_LABELS[option]}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!settings.sound.enabled || tone === "none" || settings.sound.volume <= 0}
                    aria-label={`试听${EVENT_META[kind].label}提示音`}
                    onClick={() => previewNotificationTone(tone, settings.sound.volume)}
                    className="flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <IconVolume size={14} />
                    <span>试听</span>
                  </button>
                </div>
              </SettingsRow>
            );
          })}
        </SettingsSection>

        {isDesktop && (
          <SettingsSection
            title={isMac ? "Dock 提醒与角标" : "任务栏提醒与角标"}
            description={isMac
              ? "切换至其他应用时，通过 Dock 图标跳动和数字角标提醒你回到 Tomia。"
              : "切换至其他窗口时，通过任务栏闪烁和角标提醒你回到 Tomia。"}
          >
            <SettingsRow
              label={isMac ? "启用 Dock 图标跳动" : "启用任务栏闪烁"}
              description="「提醒一下」轻跳/短闪一次；「一直提醒」持续提示直到你切回窗口"
            >
              <Switch
                checked={settings.attention.enabled}
                onChange={(enabled) => update((s) => ({ ...s, attention: { ...s.attention, enabled } }))}
                label="启用窗口提醒"
              />
            </SettingsRow>
            <SettingsRow label="应用图标未读角标" description="在应用图标上显示待处理审批与未读完成会话的总数">
              <Switch
                checked={settings.attention.badgeEnabled}
                onChange={(badgeEnabled) => update((s) => ({ ...s, attention: { ...s.attention, badgeEnabled } }))}
                label="应用图标未读角标"
              />
            </SettingsRow>
            {NOTIFICATION_EVENT_KINDS.map((kind) => (
              <SettingsRow key={kind} label={EVENT_META[kind].label} description={EVENT_META[kind].description}>
                <div className={settings.attention.enabled ? "" : "pointer-events-none opacity-45"}>
                  <SegmentedControl
                    value={settings.attention.levels[kind]}
                    options={ATTENTION_OPTIONS}
                    onChange={(level) => update((s) => ({
                      ...s,
                      attention: { ...s.attention, levels: { ...s.attention.levels, [kind]: level } },
                    }))}
                  />
                </div>
              </SettingsRow>
            ))}
          </SettingsSection>
        )}
      </div>
    </div>
  );
}
