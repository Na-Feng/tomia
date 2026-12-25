import { useEffect, useState } from "react";
import { IconVolume } from "../icons";
import { getDesktopBridge, type DesktopPetPref } from "../desktop";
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

const EVENT_META: Record<NotificationEventKind, { label: string }> = {
  turn_complete: { label: "对话回答完成" },
  approval: { label: "需要审批" },
  question: { label: "智能体提问" },
  error: { label: "执行失败" },
  pipeline: { label: "Ensemble 与流水线完成" },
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
  const [petPref, setPetPref] = useState<DesktopPetPref | null>(null);

  useEffect(() => {
    const pet = desktop?.pet;
    if (!pet?.getPref) return;
    let alive = true;
    void pet.getPref().then((pref) => { if (alive) setPetPref(pref); }).catch(() => undefined);
    return () => { alive = false; };
  }, [desktop]);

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
        description="管理桌面通知、提示音与角标提醒。"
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
          <SettingsRow label="启用桌面通知">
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
          <SettingsRow label="什么时候通知" description="推荐「切到别处时」">
            <SegmentedControl
              value={settings.desktop.when}
              options={WHEN_OPTIONS}
              onChange={(when) => update((s) => ({ ...s, desktop: { ...s.desktop, when } }))}
            />
          </SettingsRow>
          <SettingsRow label="隐藏通知正文" description="仅提示有新动态，隐藏标题与命令">
            <Switch
              checked={settings.desktop.hideBody}
              disabled={!settings.desktop.enabled}
              onChange={(hideBody) => update((s) => ({ ...s, desktop: { ...s.desktop, hideBody } }))}
              label="隐藏通知正文"
            />
          </SettingsRow>
        </SettingsSection>

        <SettingsSection title="提示音与图标提醒">
          <SettingsRow label="启用提示音">
            <Switch
              checked={settings.sound.enabled}
              onChange={(enabled) => update((s) => ({ ...s, sound: { ...s.sound, enabled } }))}
              label="启用提示音"
            />
          </SettingsRow>
          <SettingsRow label="仅在未看 Tomia 时播放">
            <Switch
              checked={settings.sound.onlyWhenUnfocused}
              disabled={!settings.sound.enabled}
              onChange={(onlyWhenUnfocused) => update((s) => ({ ...s, sound: { ...s.sound, onlyWhenUnfocused } }))}
              label="仅在未看 Tomia 时播放"
            />
          </SettingsRow>
          <SettingsRow label="音量">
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
          {isDesktop && (
            <>
              <SettingsRow
                label={isMac ? "启用 Dock 图标跳动" : "启用任务栏闪烁"}
                description="「提醒一下」一次，「一直提醒」持续到切回窗口"
              >
                <Switch
                  checked={settings.attention.enabled}
                  onChange={(enabled) => update((s) => ({ ...s, attention: { ...s.attention, enabled } }))}
                  label="启用窗口提醒"
                />
              </SettingsRow>
              <SettingsRow label="应用图标未读角标" description="显示待审批与未读完成总数">
                <Switch
                  checked={settings.attention.badgeEnabled}
                  onChange={(badgeEnabled) => update((s) => ({ ...s, attention: { ...s.attention, badgeEnabled } }))}
                  label="应用图标未读角标"
                />
              </SettingsRow>
            </>
          )}
        </SettingsSection>

        <SettingsSection title="事件提醒矩阵">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                  <th className="px-5 py-3 font-medium">事件</th>
                  <th className="px-3 py-3 text-center font-medium">桌面通知</th>
                  <th className="px-3 py-3 font-medium">提示音</th>
                  {isDesktop && <th className="px-4 py-3 font-medium">{isMac ? "Dock 提醒" : "任务栏提醒"}</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {NOTIFICATION_EVENT_KINDS.map((kind) => {
                  const tone = settings.sound.tones[kind];
                  return (
                    <tr key={kind}>
                      <td className="px-5 py-3 text-ui font-medium text-[var(--text)] whitespace-nowrap">{EVENT_META[kind].label}</td>
                      <td className="px-3 py-3 text-center">
                        <div className="inline-flex justify-center">
                          <Switch
                            checked={settings.desktop.events[kind]}
                            disabled={!settings.desktop.enabled}
                            onChange={(checked) => update((s) => ({
                              ...s,
                              desktop: { ...s.desktop, events: { ...s.desktop.events, [kind]: checked } },
                            }))}
                            label={`桌面通知：${EVENT_META[kind].label}`}
                          />
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex items-center gap-1.5">
                          <select
                            aria-label={`${EVENT_META[kind].label}提示音`}
                            disabled={!settings.sound.enabled}
                            value={tone}
                            onChange={(e) => {
                              const nextTone = e.target.value as NotificationTone;
                              update((s) => ({ ...s, sound: { ...s.sound, tones: { ...s.sound.tones, [kind]: nextTone } } }));
                              if (nextTone !== "none") previewNotificationTone(nextTone, settings.sound.volume || 0.5);
                            }}
                            className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none disabled:opacity-45 cursor-pointer"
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
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            <IconVolume size={14} />
                          </button>
                        </div>
                      </td>
                      {isDesktop && (
                        <td className="px-4 py-3">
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
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </SettingsSection>

        {desktop?.pet && petPref && (
          <SettingsSection title="桌面小猫宠物">
            <SettingsRow label="启用桌面宠物" description="置顶显示透明小猫，点击直达待审批或运行中会话">
              <Switch
                checked={petPref.enabled}
                onChange={(enabled) => void desktop.pet?.setEnabled?.(enabled).then(setPetPref)}
                label="启用桌面宠物"
              />
            </SettingsRow>
            <SettingsRow label="静音气泡提醒" description="隐藏自动弹出的状态气泡，悬停时仍可查看">
              <Switch
                checked={petPref.quiet}
                disabled={!petPref.enabled}
                onChange={(quiet) => void desktop.pet?.setQuiet?.(quiet).then(setPetPref)}
                label="静音气泡提醒"
              />
            </SettingsRow>
            <SettingsRow label="悬浮窗位置">
              <button
                type="button"
                onClick={() => void desktop.pet?.resetPosition?.().then((next) => { setPetPref(next); pushToast("已重置宠物位置到右下角", "ok"); })}
                className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                重置到右下角
              </button>
            </SettingsRow>
          </SettingsSection>
        )}
      </div>
    </div>
  );
}
