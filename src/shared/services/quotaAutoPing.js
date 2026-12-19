// OpenCode-only build: quota auto-ping (Claude/Codex) is disabled (no-op).
export function startQuotaAutoPing() {}
export function stopQuotaAutoPing() {}
export function rescheduleQuotaAutoPing() {}
export function getQuotaAutoPingStatus() {
  return { running: false, nextRunAt: null };
}
