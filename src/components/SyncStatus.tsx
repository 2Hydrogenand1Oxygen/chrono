/**
 * SyncStatus — small indicator shown in the topbar.
 * Shows: loading, saving, synced, offline (with pending change count), error states.
 */

import { AlertCircle, Check, Cloud, CloudOff, Loader2 } from 'lucide-react'
import type { SyncStatus as Status } from '../hooks/useSync'

type Props = {
  status: Status
  errorMessage: string | null
  lastSynced: Date | null
  pendingCount?: number
}

export function SyncStatus({ status, errorMessage, lastSynced, pendingCount = 0 }: Props) {
  if (status === 'idle') return null

  const offlineText = pendingCount > 0 ? `Offline · ${pendingCount} pending` : 'Offline'
  const offlineTitle = pendingCount > 0
    ? `Offline — ${pendingCount} pending change${pendingCount === 1 ? '' : 's'} saved locally and will sync automatically when reconnected`
    : 'Offline — changes saved locally and will sync automatically when reconnected'

  const content = {
    loading: { icon: <Loader2 size={13} className="sync-spin" />, text: 'Loading…', cls: 'sync-loading', title: undefined },
    saving: {
      icon: <Loader2 size={13} className="sync-spin" />,
      text: pendingCount > 0 ? 'Syncing…' : 'Saving…',
      cls: 'sync-saving',
      title: undefined,
    },
    synced: {
      icon: <Check size={13} />,
      text: lastSynced ? `Synced ${timeAgo(lastSynced)}` : 'Synced',
      cls: 'sync-ok',
      title: lastSynced ? `Last synced ${lastSynced.toLocaleTimeString()}` : 'Synced with cloud',
    },
    offline: {
      icon: <CloudOff size={13} />,
      text: offlineText,
      cls: 'sync-offline',
      title: offlineTitle,
    },
    error: {
      icon: <AlertCircle size={13} />,
      text: errorMessage ?? 'Sync error',
      cls: 'sync-error',
      title: errorMessage ?? 'Sync error',
    },
  }[status]

  return (
    <div className={`sync-badge ${content.cls}`} title={content.title}>
      {content.icon}
      <span>{content.text}</span>
    </div>
  )
}

// Minimal relative time formatter
function timeAgo(d: Date): string {
  const s = Math.round((Date.now() - d.getTime()) / 1000)
  if (s < 10) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  return `${Math.round(m / 60)}h ago`
}

/** Cloud indicator with tooltip wrapping — used in topbar next to theme toggle */
export function CloudIndicator({ status, pendingCount = 0 }: { status: Status; pendingCount?: number }) {
  if (status === 'offline') {
    const title = pendingCount > 0
      ? `Offline — ${pendingCount} pending change${pendingCount === 1 ? '' : 's'} will sync automatically when reconnected`
      : 'Offline — changes saved locally'
    return (
      <span title={title} className="cloud-icon-wrapper">
        <CloudOff size={15} className="cloud-icon offline" />
      </span>
    )
  }
  if (status === 'error') {
    return (
      <span title="Sync error" className="cloud-icon-wrapper">
        <AlertCircle size={15} className="cloud-icon error" />
      </span>
    )
  }
  return (
    <span title="Cloud sync active" className="cloud-icon-wrapper">
      <Cloud size={15} className="cloud-icon ok" />
    </span>
  )
}
