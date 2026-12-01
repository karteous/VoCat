import type { PointerEvent } from "react";
import { ChatMultipleRegular, ChevronRightRegular, DeleteRegular, PersonRegular, SearchRegular } from "@fluentui/react-icons";
import { Button, EmptyState, ListSkeleton, type SelectOption } from "../ui";
import { cx } from "../../lib/utils";
import { timeLabel, type SmsThread } from "./smsText";
import { tl, useI18n } from "../../lib/i18n";

export interface ContactListProps {
  isMobile: boolean;
  isDesktop: boolean;
  selectedDevice: string;
  deviceOptions: SelectOption[];
  onSelectDevice: (id: string) => void;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  loading: boolean;
  contacts: SmsThread[];
  activeKey: string;
  isUnread: (t: SmsThread) => boolean;
  deletingKey: string | null;
  canHover: boolean;
  onSelect: (key: string) => void;
  onDelete: (t: SmsThread) => void;
  onRowPointerDown: (t: SmsThread, e: PointerEvent) => void;
  onRowPointerMove: (e: PointerEvent) => void;
  onRowPointerEnd: (e: PointerEvent) => void;
}

function peerAvatarText(peer: string): string {
  const trimmed = (peer || "").trim();
  if (!trimmed) return "";
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length >= 2) return digits.slice(-2);
  const first = Array.from(trimmed)[0];
  return first ? first.toUpperCase() : "";
}

export function ContactList(props: ContactListProps) {
  const { t } = useI18n();
  const {
    isMobile,
    isDesktop,
    selectedDevice,
    deviceOptions,
    onSelectDevice,
    searchQuery,
    onSearchChange,
    loading,
    contacts,
    activeKey,
    isUnread,
    deletingKey,
    canHover,
    onSelect,
    onDelete,
    onRowPointerDown,
    onRowPointerMove,
    onRowPointerEnd,
  } = props;

  return (
    <div className={cx("flex min-h-0 min-w-0 flex-col", isDesktop && "border-r border-gray-100 dark:border-white/10")}>
      {/* iOS Search Header */}
      <div className="border-b border-gray-100 px-3.5 py-3 dark:border-white/10">
        <div className="relative flex items-center">
          <SearchRegular className="pointer-events-none absolute left-3 text-base text-gray-400" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t("搜索")}
            className="h-9 w-full rounded-xl bg-gray-100/90 pl-9 pr-3 text-sm text-gray-900 outline-none transition placeholder:text-gray-400 focus:ring-2 focus:ring-[#007AFF]/30 dark:bg-white/[0.08] dark:text-white dark:placeholder:text-gray-500"
          />
        </div>
      </div>

      {loading && contacts.length === 0 ? (
        <ListSkeleton rows={10} />
      ) : contacts.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState title={t("暂无会话")} subtitle={t("等待设备收到测试短信，或点击“发送测试短信”")} icon={<ChatMultipleRegular />} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          {contacts.map((item) => {
            const unread = isUnread(item);
            const active = activeKey === item.key;
            const avatarLabel = peerAvatarText(item.peer);
            return (
              <div
                key={item.key}
                className={cx(
                  "sms-thread-item-shell relative",
                  active && "sms-thread-item-shell-active",
                )}
              >
                <div
                  className={cx(
                    "sms-thread-row group flex items-center gap-2.5 px-3 py-2.5 transition-colors",
                    active
                      ? "bg-[#007AFF]/10 dark:bg-[#007AFF]/20"
                      : "hover:bg-gray-50/80 active:bg-gray-100/80 dark:hover:bg-white/[0.04] dark:active:bg-white/[0.07]",
                  )}
                  onPointerDown={(e) => onRowPointerDown(item, e)}
                  onPointerMove={onRowPointerMove}
                  onPointerUp={onRowPointerEnd}
                  onPointerCancel={onRowPointerEnd}
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    onClick={() => onSelect(item.key)}
                  >
                    {/* iOS Unread Blue Dot */}
                    <span
                      className={cx(
                        "h-2.5 w-2.5 shrink-0 rounded-full transition-opacity",
                        unread ? "bg-[#007AFF]" : "bg-transparent",
                      )}
                    />

                    {/* iOS Contact Avatar */}
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-b from-gray-300 to-gray-400 text-sm font-semibold text-white shadow-inner dark:from-white/20 dark:to-white/10">
                      {avatarLabel || <PersonRegular className="text-lg" />}
                    </div>

                    {/* Content */}
                    <div className="min-w-0 flex-1 border-b border-gray-100 pb-2.5 pt-0.5 dark:border-white/[0.07]">
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="truncate text-[15px] font-semibold tracking-tight text-gray-900 dark:text-white">
                          {item.peer}
                        </div>
                        <div className="flex shrink-0 items-center gap-1 text-xs text-gray-400 dark:text-gray-500">
                          <span className="tabular-nums">{timeLabel(item.lastTs)}</span>
                          <ChevronRightRegular className="text-xs opacity-60" />
                        </div>
                      </div>
                      <div className="mt-0.5 flex items-end justify-between gap-2">
                        <div className="line-clamp-2 min-h-[2.25em] flex-1 text-[13px] leading-[1.35] text-gray-500 dark:text-gray-400">
                          {item.lastMessage}
                        </div>
                        {item.localPhone || item.lastDeviceName ? (
                          <span className="shrink-0 rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500 dark:bg-white/[0.06] dark:text-gray-400">
                            {item.localPhone || item.lastDeviceName}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </button>

                  {!isMobile && (
                    <Button
                      variant="text"
                      size="small"
                      loading={deletingKey === item.key}
                      aria-label={tl("删除与 ") + item.peer + tl(" 的对话")}
                      title={tl("删除对话")}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(item);
                      }}
                      className={cx(
                        "sms-danger-ghost-btn sms-delete-trigger sms-thread-delete-btn",
                        !canHover && "sms-delete-visible",
                      )}
                      icon={<DeleteRegular />}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
