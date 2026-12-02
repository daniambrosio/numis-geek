/* Spec 35 + 47 — Pendency review panel (canonical).
 *
 * Shown on /snapshots/{ym} when status === IN_REVIEW. Pendencies are
 * grouped by financial institution (sem instituição last) — that's how
 * the user normally goes through the closing (one statement per FI).
 *
 * Spec 47 made this the single source of truth — SnapshotDetail imports
 * it instead of duplicating the render. */
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertTriangle, CheckCircle2, ChevronDown, Edit2, Loader2, Lock, RefreshCw, RotateCcw,
  Upload,
} from 'lucide-react'

import {
  api,
  type AssetOut,
  type AttachmentOut,
  type BulkExtractionJobSummary,
  type FinancialInstitutionOut,
  type SnapshotPendencyOut,
} from '../lib/api'
import { Card, ClassBadge } from './ui'
import { parseDecimal } from '../lib/parseDecimal'
import { collapsedOf } from '../lib/tokens'
import BulkAttachmentManager from './BulkAttachmentManager'
import { FILES_CHANGED_EVENT } from '../lib/filesInbox'
import ExtractionUploadModal from './ExtractionUploadModal'

const MONTH_NAMES_SHORT = [
  'Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun',
  'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez',
]

function ymLabelShort(ym: string): string {
  // "2026-04" → "Abr/26"
  const [y, m] = ym.split('-')
  return `${MONTH_NAMES_SHORT[parseInt(m, 10) - 1]}/${y.slice(2)}`
}

function fmtMoney(n: number, currency: 'BRL' | 'USD' | string | null | undefined): string {
  // Avenue/Coinbase/etc. armazenam preço em USD nativo. Bug 2026-07-04:
  // fmtBRL era hardcoded aqui, exibindo "R$" pra ativos em USD.
  const c = currency === 'USD' ? 'USD' : 'BRL'
  return n.toLocaleString('pt-BR', { style: 'currency', currency: c })
}

function fmtDateBR(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y}`
}

const UNGROUPED_FI_LABEL = 'Sem instituição'

interface FIGroup {
  name: string
  openItems: SnapshotPendencyOut[]
  resolvedCount: number
}

export function groupPendenciesByFI(
  pendencies: SnapshotPendencyOut[],
  snapshotFiNames: string[] = [],
): FIGroup[] {
  const map = new Map<string, SnapshotPendencyOut[]>()
  for (const p of pendencies) {
    const k = p.asset_institution_short_name ?? UNGROUPED_FI_LABEL
    if (!map.has(k)) map.set(k, [])
    map.get(k)!.push(p)
  }
  // Instituição com ativos no fechamento mas SEM pendência (ex.: Coinbase,
  // preço 100% via API) também precisa de grupo — é nele que fica o upload
  // de proventos/extrato. Antes ela sumia do painel (bug 2026-11-02).
  for (const name of snapshotFiNames) {
    if (!map.has(name)) map.set(name, [])
  }
  // Sort: groups with open pendencies first; UNGROUPED last; alpha within.
  const groups = Array.from(map.entries())
    .map(([name, items]) => {
      const openItems = items
        .filter(p => !p.resolved_at)
        .sort((a, b) =>
          (a.asset_ticker ?? a.asset_name).localeCompare(
            b.asset_ticker ?? b.asset_name,
          ),
        )
      return {
        name,
        openItems,
        resolvedCount: items.length - openItems.length,
      }
    })
    .sort((a, b) => {
      if (a.name === UNGROUPED_FI_LABEL && b.name !== UNGROUPED_FI_LABEL) return 1
      if (b.name === UNGROUPED_FI_LABEL && a.name !== UNGROUPED_FI_LABEL) return -1
      const aHasOpen = a.openItems.length > 0
      const bHasOpen = b.openItems.length > 0
      if (aHasOpen !== bHasOpen) return aHasOpen ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  return groups
}

interface Props {
  snapshotId: string
  pendencies: SnapshotPendencyOut[]
  assetById: Map<string, AssetOut>
  pendingTotal: number
  totalAssetsCount: number
  resolvedAssets: number
  periodEndDate: string
  onResolved: () => void
  onConfirm?: () => void
  confirming?: boolean
  /** Caller abre o SnapshotItemEditModal pra essa pendência (mesmo modal
   *  do clique na Posições Congeladas). Default: prompt nativo (legacy). */
  onEditPendency?: (pendency: SnapshotPendencyOut) => void
  /** short_name das instituições com ativos no fechamento — garante um
   *  grupo (e área de upload) mesmo sem nenhuma pendência. */
  snapshotFiNames?: string[]
}

export default function PendencyPanel({
  snapshotId,
  pendencies, assetById,
  pendingTotal, totalAssetsCount, resolvedAssets,
  periodEndDate,
  onResolved, onConfirm, confirming, onEditPendency,
  snapshotFiNames,
}: Props) {
  const groups = useMemo(
    () => groupPendenciesByFI(pendencies, snapshotFiNames),
    [pendencies, snapshotFiNames],
  )
  const pct = totalAssetsCount > 0
    ? Math.round((resolvedAssets / totalAssetsCount) * 100)
    : 0

  // Spec 58 — load FIs to map group name → id so each per-FI group can
  // pass institutionId to its own BulkAttachmentManager.
  const [fis, setFis] = useState<FinancialInstitutionOut[]>([])
  useEffect(() => {
    api.listFinancialInstitutions().then(setFis).catch(() => { /* silent */ })
  }, [])
  const fiIdByShortName = useMemo(() => {
    const m = new Map<string, string>()
    for (const f of fis) m.set(f.short_name, f.id)
    return m
  }, [fis])

  // Feedback 2026-12-01 — o fechamento é feito em duas etapas: primeiro os
  // valores dos ativos, depois os proventos. Cada etapa mostra só o bloco
  // dela por instituição, e o status de cada instituição fica no cabeçalho.
  const [step, setStep] = useState<'positions' | 'income'>(pendingTotal > 0 ? 'positions' : 'income')

  // Per-group expand state, por etapa. Default: instituição com algo a
  // fazer na etapa fica aberta; a que já está ok fica fechada (clique no
  // cabeçalho abre — o upload continua lá, fix 2026-08-01).
  const [userToggled, setUserToggled] = useState<Map<string, boolean>>(new Map())
  function isExpanded(key: string, done: boolean): boolean {
    const u = userToggled.get(`${step}:${key}`)
    if (u !== undefined) return u
    return !done
  }
  function toggleGroup(key: string, next: boolean) {
    const m = new Map(userToggled)
    m.set(`${step}:${key}`, next)
    setUserToggled(m)
  }

  // Status de proventos por instituição: anexos do bloco + jobs aplicados.
  const [slotFiles, setSlotFiles] = useState<AttachmentOut[]>([])
  const [jobs, setJobs] = useState<BulkExtractionJobSummary[]>([])
  const [noIncome, setNoIncome] = useState<Set<string>>(new Set())
  const [statusTick, setStatusTick] = useState(0)
  const [checkBusy, setCheckBusy] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    const load = () => {
      Promise.all([api.listSnapshotAttachments(snapshotId), api.listSnapshotExtractions(snapshotId)])
        .then(([as_, js]) => { if (!cancelled) { setSlotFiles(as_); setJobs(js) } })
        .catch(() => { /* status é acessório */ })
      api.listIncomeChecks(snapshotId)
        .then(rows => { if (!cancelled) setNoIncome(new Set(rows.filter(r => r.status === 'none').map(r => r.institution_id))) })
        .catch(() => { /* idem */ })
    }
    load()
    window.addEventListener(FILES_CHANGED_EVENT, load)
    window.addEventListener('focus', load)
    return () => {
      cancelled = true
      window.removeEventListener(FILES_CHANGED_EVENT, load)
      window.removeEventListener('focus', load)
    }
  }, [snapshotId, pendencies, statusTick])
  function incomeStatus(fiId: string): 'done' | 'skipped' | 'file' | 'none' {
    if (jobs.some(j => j.institution_id === fiId && j.source_hint === 'BROKER_INCOME' && j.status === 'CONFIRMED')) {
      return 'done'
    }
    if (noIncome.has(fiId)) return 'skipped'
    return slotFiles.some(a => a.institution_id === fiId && a.purpose === 'income') ? 'file' : 'none'
  }
  async function toggleNoIncome(fiId: string, mark: boolean) {
    setCheckBusy(fiId)
    try {
      if (mark) await api.setIncomeCheck(snapshotId, fiId)
      else await api.clearIncomeCheck(snapshotId, fiId)
      setNoIncome(prev => {
        const next = new Set(prev)
        if (mark) next.add(fiId); else next.delete(fiId)
        return next
      })
    } catch { /* o status volta no próximo load */ } finally {
      setCheckBusy(null)
    }
  }
  // Depois de aplicar/extrair, a instituição que estava aberta continua
  // aberta mesmo virando "ok" — senão o bloco (e o arquivo recém-processado,
  // com o preview) sumia na cara do user (feedback 2026-12-01).
  const handleResolved = () => {
    setUserToggled(prev => {
      const m = new Map(prev)
      for (const g of groups) {
        const k = `${step}:${g.name}`
        if (m.has(k)) continue
        const fiId = fiIdByShortName.get(g.name)
        const st = fiId ? incomeStatus(fiId) : 'none'
        const done = step === 'positions' ? g.openItems.length === 0 : (st === 'done' || st === 'skipped')
        if (!done) m.set(k, true)
      }
      return m
    })
    setStatusTick(t => t + 1)
    onResolved()
  }


  return (
    <Card padding="p-5" className="border-amber-500/30 bg-amber-500/[0.04]">
      <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-500 dark:text-amber-400" />
            <h3 className="text-sm font-semibold">
              Resolver pendências antes de fechar
            </h3>
          </div>
          <div className="text-[11px] text-gray-500 mt-0.5">
            {pendingTotal} de {totalAssetsCount} ativos sem preço atualizado para{' '}
            {fmtDateBR(periodEndDate)}. Resolva todos e clique em{' '}
            <strong className="text-amber-700 dark:text-amber-300">
              Confirmar fechamento
            </strong>.
          </div>
        </div>
        {onConfirm && (
          <button
            onClick={onConfirm}
            disabled={pendingTotal > 0 || !!confirming}
            title={
              confirming
                ? 'Fechando…'
                : pendingTotal > 0
                  ? `Faltam ${pendingTotal} ativos`
                  : 'Tudo pronto'
            }
            className={`h-9 px-4 inline-flex items-center gap-1.5 rounded-lg text-[13px] font-medium transition-colors ${
              pendingTotal > 0
                ? 'bg-gray-100 dark:bg-gray-800 text-gray-400 cursor-not-allowed'
                : confirming
                  ? 'bg-emerald-500/70 text-white cursor-wait'
                  : 'bg-emerald-500 text-white hover:bg-emerald-400'
            }`}
          >
            {confirming
              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
              : <Lock className="w-3.5 h-3.5" />}
            {confirming ? 'Fechando…' : 'Confirmar fechamento'}
          </button>
        )}
      </div>

      {/* Progress */}
      <div className="mb-4">
        <div className="flex items-center justify-between text-[11px] mb-1.5">
          <span className="text-gray-500">
            {resolvedAssets} de {totalAssetsCount} resolvidos
          </span>
          <span className="text-gray-500 tnum">{pct}%</span>
        </div>
        <div className="h-2 w-full rounded-full bg-gray-200 dark:bg-gray-800 overflow-hidden">
          <div
            className="h-full bg-emerald-500 transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      {/* Etapas do fechamento (feedback 2026-12-01): 1) valores, 2) proventos. */}
      {(() => {
        const fiGroups = groups.filter(g => fiIdByShortName.get(g.name))
        const incomeDone = fiGroups.filter(g => ['done', 'skipped'].includes(incomeStatus(fiIdByShortName.get(g.name)!))).length
        const tabs: { k: 'positions' | 'income'; n: string; title: string; sub: string; ok: boolean }[] = [
          { k: 'positions', n: '1', title: 'Valores dos ativos',
            sub: pendingTotal > 0 ? `${pendingTotal} pendente${pendingTotal === 1 ? '' : 's'}` : 'tudo atualizado',
            ok: pendingTotal === 0 },
          { k: 'income', n: '2', title: 'Proventos',
            sub: `${incomeDone} de ${fiGroups.length} instituições lançadas`, ok: fiGroups.length > 0 && incomeDone === fiGroups.length },
        ]
        return (
          <div className="grid grid-cols-2 gap-2 mb-4" role="tablist" aria-label="Etapa do fechamento">
            {tabs.map(t => (
              <button key={t.k} type="button" role="tab" aria-selected={step === t.k}
                onClick={() => setStep(t.k)} data-testid={`closing-step-${t.k}`}
                className={`text-left rounded-lg border px-3 py-2 transition-colors ${step === t.k
                  ? 'border-indigo-500 bg-indigo-500/[0.06]'
                  : 'border-gray-200 dark:border-gray-800 hover:border-gray-300 dark:hover:border-gray-700'}`}>
                <div className="flex items-center gap-2 text-[12px] font-semibold text-gray-900 dark:text-gray-100">
                  <span className={`w-5 h-5 rounded-full inline-flex items-center justify-center text-[11px] ${t.ok
                    ? 'bg-emerald-500 text-white' : step === t.k ? 'bg-indigo-500 text-white' : 'bg-gray-200 dark:bg-gray-800 text-gray-600 dark:text-gray-400'}`}>
                    {t.ok ? '✓' : t.n}
                  </span>
                  {t.title}
                </div>
                <div className={`text-[11px] mt-0.5 ${t.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-500'}`}>{t.sub}</div>
              </button>
            ))}
          </div>
        )
      })()}

      <div className="space-y-3">
        {(step === 'positions' ? groups : groups
          .filter(g => fiIdByShortName.get(g.name))
          .map(g => ({ g, st: incomeStatus(fiIdByShortName.get(g.name)!) }))
          .sort((a, b) => Number(a.st === 'done' || a.st === 'skipped') - Number(b.st === 'done' || b.st === 'skipped') || a.g.name.localeCompare(b.g.name))
          .map(x => x.g)
        ).map(g => {
          const fiId = fiIdByShortName.get(g.name) ?? null
          const hasOpen = g.openItems.length > 0
          const inc = fiId ? incomeStatus(fiId) : 'none'
          const done = step === 'positions' ? !hasOpen : (inc === 'done' || inc === 'skipped')
          const expanded = isExpanded(g.name, done)
          const status = step === 'positions'
            ? (hasOpen
                ? { text: `${g.openItems.length} sem valor`, cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' }
                : { text: 'valores ok', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' })
            : inc === 'done'
              ? { text: 'proventos lançados', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' }
              : inc === 'skipped'
                ? { text: 'sem proventos no mês', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' }
                : inc === 'file'
                ? { text: 'arquivo anexado · falta extrair/aplicar', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' }
                : { text: 'sem arquivo de proventos', cls: 'bg-gray-500/10 text-gray-500' }
          return (
            <div key={g.name} data-testid={`pendency-group-${g.name}`}
              className={`rounded-lg border ${done
                ? 'border-emerald-500/20 bg-emerald-500/[0.03]'
                : 'border-amber-500/30 bg-white/40 dark:bg-gray-900/30'}`}>
              <button
                type="button"
                onClick={() => toggleGroup(g.name, !expanded)}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:opacity-80 transition-opacity"
                data-testid={`pendency-group-toggle-${g.name}`}
                aria-expanded={expanded}
              >
                <div className="flex items-center gap-1.5">
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-gray-500 transition-transform ${
                      expanded ? '' : '-rotate-90'
                    }`}
                  />
                  {done && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />}
                  <div className={`text-[11px] font-semibold uppercase tracking-wider ${done
                    ? 'text-gray-500' : 'text-gray-800 dark:text-gray-200'}`}>
                    {g.name}
                  </div>
                </div>
                <span className={`text-[10px] px-2 py-0.5 rounded-full tnum ${status.cls}`} data-testid={`group-status-${g.name}`}>
                  {status.text}
                </span>
              </button>
              {expanded && (
                <div className="px-3 pb-3 space-y-2">
                  <BulkAttachmentManager
                    snapshotId={snapshotId}
                    pendencies={pendencies}
                    onResolved={handleResolved}
                    institutionId={fiId}
                    purpose={step === 'income' && fiId ? 'income' : 'positions'}
                  />
                  {step === 'income' && fiId && inc !== 'done' && (
                    <div className="flex items-center justify-end gap-2 text-[11px]">
                      {inc === 'skipped' ? (
                        <>
                          <span className="text-emerald-700 dark:text-emerald-300">Marcado: sem proventos este mês.</span>
                          <button type="button" disabled={checkBusy === fiId} onClick={() => void toggleNoIncome(fiId, false)}
                            className="text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 underline disabled:opacity-50">
                            Desfazer
                          </button>
                        </>
                      ) : (
                        <button type="button" disabled={checkBusy === fiId} onClick={() => void toggleNoIncome(fiId, true)}
                          data-testid={`no-income-${g.name}`}
                          className="h-7 px-2.5 rounded-md bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50">
                          Sem proventos este mês
                        </button>
                      )}
                    </div>
                  )}
                  {step === 'positions' && hasOpen && (
                    <div className="space-y-2">
                      {g.openItems.map(p => (
                        <PendencyRow
                          key={p.id}
                          pendency={p}
                          asset={assetById.get(p.asset_id)}
                          onResolved={onResolved}
                          onEditPendency={onEditPendency}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="mt-4 pt-3 border-t border-amber-500/20 text-[11px] text-gray-500">
        <strong className="text-gray-700 dark:text-gray-300">
          Como o sistema processa:
        </strong>{' '}
        upload de PDF/screenshot/CSV/XLSX dispara LLM agent (spec 38)
        pra extrair cotação, posição ou rendimento.
      </div>
    </Card>
  )
}

function PendencyRow({
  pendency, asset, onResolved, onEditPendency,
}: {
  pendency: SnapshotPendencyOut
  asset: AssetOut | undefined
  onResolved: () => void
  onEditPendency?: (pendency: SnapshotPendencyOut) => void
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const isManual =
    pendency.reason === 'MANUAL_SOURCE'
    || pendency.reason === 'UPLOAD_REQUIRED'
    || pendency.reason === 'HISTORICAL_PRICE_REQUIRED'
  const prevPriceNum =
    pendency.previous_unit_price != null
      ? Number(pendency.previous_unit_price)
      : null
  const hasPrevious =
    prevPriceNum != null
    && Number.isFinite(prevPriceNum)
    && pendency.previous_period_end != null

  async function handleRetry() {
    setBusy(true); setErr(null)
    try { await api.retrySnapshotPendencyApi(pendency.id); onResolved() }
    catch (e) { setErr(e instanceof Error ? e.message : 'Erro') }
    finally { setBusy(false) }
  }
  async function handleRepeatPrevious() {
    if (!hasPrevious) return
    setBusy(true); setErr(null)
    try {
      await api.resolveSnapshotPendency(pendency.id, {
        new_price: pendency.previous_unit_price!,
        note: `copied from ${pendency.previous_period_end}`,
      })
      onResolved()
    } catch (e) { setErr(e instanceof Error ? e.message : 'Erro') }
    finally { setBusy(false) }
  }
  function handleEdit() {
    // Preferido: SnapshotItemEditModal (mesmo modal das Posições Congeladas),
    // que suporta toggle preço unitário ↔ valor total, preview, notas e
    // remoção. patchSnapshotItem no backend marca a pendência como
    // resolved automaticamente. Fallback pra window.prompt mantido só pra
    // testes/legacy que não passam o callback.
    if (onEditPendency) { onEditPendency(pendency); return }
    const raw = window.prompt(
      `Novo preço para ${pendency.asset_ticker ?? pendency.asset_name}:`,
      hasPrevious ? prevPriceNum!.toFixed(2).replace('.', ',') : '',
    )
    if (!raw) return
    const n = parseDecimal(raw)
    if (n == null || n < 0) { setErr('Informe um número >= 0'); return }
    setBusy(true); setErr(null)
    api.resolveSnapshotPendency(pendency.id, { new_price: n.toFixed(2) })
      .then(() => onResolved())
      .catch(e => setErr(e instanceof Error ? e.message : 'Erro'))
      .finally(() => setBusy(false))
  }

  return (
    <div
      className="flex items-center gap-3 p-2.5 rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800"
      data-testid={`pendency-row-${pendency.id}`}
    >
      <span className={`w-1 h-8 rounded-full ${isManual ? 'bg-amber-500' : 'bg-red-500'}`} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <Link
            to={`/assets/${pendency.asset_id}`}
            className="font-mono font-medium text-[13px] text-gray-900 dark:text-gray-100 hover:text-indigo-500"
          >
            {pendency.asset_ticker ?? pendency.asset_name}
          </Link>
          {asset && (
            <ClassBadge klass={collapsedOf(asset.asset_class)} size="xs" withDot={false} />
          )}
        </div>
        <div className="text-[11px] text-gray-500 truncate">
          {pendency.detail ?? pendency.asset_name}
          {hasPrevious && (
            <span className="ml-2 text-gray-600 dark:text-gray-300 tnum">
              · {ymLabelShort(pendency.previous_period_end!.slice(0, 7))}:{' '}
              {fmtMoney(prevPriceNum!, asset?.currency)}
            </span>
          )}
        </div>
        {err && <div className="text-[10px] text-red-500 mt-0.5">{err}</div>}
      </div>
      <div className="flex items-center gap-1.5">
        {pendency.action_type === 'RETRY_API' && (
          <button
            onClick={handleRetry}
            disabled={busy}
            className="h-7 px-2.5 inline-flex items-center gap-1 rounded-md text-[11px] bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-500/25 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} /> Retry
          </button>
        )}
        {/* 2026-09-05 — antes esse botão só aparecia em action_type
            UPLOAD_FILE, que vinha da heurística `_is_avenue_generic`
            (aposentada: marcava 3 CDs da Avenue por falso-positivo e mais
            nada). Virou ícone secundário em TODA pendência manual: nenhum
            ativo fica "marcado", e o modal de extração de 1 ativo
            (screenshot de cotação, saldo FGTS, nota B3) segue acessível —
            o bulk do topo só cobre extrato de posição. */}
        {isManual && (
          <button
            onClick={() => setUploadOpen(true)}
            disabled={busy}
            title="Extrair de screenshot / extrato / nota"
            aria-label="Extrair de screenshot, extrato ou nota"
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-[11px] text-gray-500 hover:text-amber-700 dark:hover:text-amber-300 hover:bg-amber-500/15 disabled:opacity-50"
            data-testid={`pendency-upload-${pendency.id}`}
          >
            <Upload className="w-3 h-3" />
          </button>
        )}
        {hasPrevious && (
          <button
            onClick={handleRepeatPrevious}
            disabled={busy}
            title={`Usar preço de ${ymLabelShort(pendency.previous_period_end!.slice(0, 7))}: ${fmtMoney(prevPriceNum!, asset?.currency)}`}
            className="h-7 px-2.5 inline-flex items-center gap-1 rounded-md text-[11px] bg-indigo-500 text-white hover:bg-indigo-400 disabled:opacity-50"
            data-testid={`pendency-repeat-${pendency.id}`}
          >
            <RotateCcw className="w-3 h-3" /> Repetir
          </button>
        )}
        <button
          onClick={handleEdit}
          disabled={busy}
          className="h-7 px-2.5 inline-flex items-center gap-1 rounded-md text-[11px] bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          <Edit2 className="w-3 h-3" /> Editar
        </button>
      </div>

      {uploadOpen && (
        <ExtractionUploadModal
          pendency={pendency}
          onResolved={onResolved}
          onClose={() => setUploadOpen(false)}
        />
      )}
    </div>
  )
}
