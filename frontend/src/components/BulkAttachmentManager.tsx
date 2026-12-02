/* Spec 49 — Persistent attachment manager for snapshot bulk extraction.
 *
 * Replaces the Spec 48 BulkUploadZone. Architecture:
 *   - Dropzone (drag/click/paste) uploads attachment only — no LLM trigger.
 *   - Below it, a list of uploaded attachments persisted in the DB
 *     (source_type=snapshot). Each row carries the matching ExtractionJob's
 *     state and exposes Preview / Extract / Re-extract / Remove actions.
 *   - Sequential queue: while one extraction runs, other Extract buttons
 *     disable and show "Aguardando". */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Eye, FileText, Image as ImageIcon, Inbox, Loader2, Search, Sparkles, Unlink,
  Upload as UploadIcon, X,
} from 'lucide-react'

import {
  api,
  type AttachmentKind,
  type AttachmentOut,
  type FileOut,
  type BulkExtractJobOut,
  type BulkExtractionJobSummary,
  type SnapshotPendencyOut,
} from '../lib/api'
import BulkExtractReviewModal from './BulkExtractReviewModal'
import BulkIncomeReviewModal from './BulkIncomeReviewModal'
import { useFileIntake } from '../lib/useFileIntake'
import { useEscapeKey } from '../lib/useEscapeKey'
import { useThumb } from '../lib/fileThumb'
import FilePreviewModal from './FilePreviewModal'
import { DOC_TYPE_LABEL, FILES_CHANGED_EVENT, notifyFilesChanged, rankInboxForSlot, useInboxFiles } from '../lib/filesInbox'

interface Props {
  snapshotId: string
  pendencies: SnapshotPendencyOut[]
  onResolved: () => void
  /**
   * Spec 58 — when set, the manager scopes uploads + listings to this FI.
   * Uploads auto-trigger extraction with institution_id, and only jobs
   * tagged with this FI are listed. When null/undefined, falls back to
   * the legacy per-snapshot behavior.
   */
  institutionId?: string | null
  /**
   * Spec 58 Stage 4 — what the upload is for:
   *  - 'positions' (default): updates Asset prices, resolves pendencies.
   *  - 'income': creates Distribution rows (dividendos, juros, aluguel).
   * Scoped per-FI via `institutionId`. Required to be 'positions' when
   * `institutionId` is null (legacy bucket).
   */
  purpose?: 'positions' | 'income'
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function KindIcon({ kind }: { kind: AttachmentKind }) {
  if (kind === 'image') return <ImageIcon className="w-3.5 h-3.5" />
  return <FileText className="w-3.5 h-3.5" />
}

export default function BulkAttachmentManager({
  snapshotId, pendencies, onResolved, institutionId, purpose = 'positions',
}: Props) {
  const isIncome = purpose === 'income'
  // Proventos por FI extraem ao vincular/subir; Posições seguem em 2 passos.
  const autoExtract = isIncome && !!institutionId
  const [attachments, setAttachments] = useState<AttachmentOut[]>([])
  const [jobs, setJobs] = useState<BulkExtractionJobSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [extractingId, setExtractingId] = useState<string | null>(null)
  const [reviewJob, setReviewJob] = useState<BulkExtractJobOut | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set())
  // Track local: anexos subidos NESTE slot durante a sessão atual. Sem
  // isso, o filtro de visibleAttachments (que exige um job) esconde
  // anexos que ainda não foram extraídos.
  const [uploadedHere, setUploadedHere] = useState<Set<string>>(new Set())
  // Feedback 2026-12-01 — o caminho principal é escolher um arquivo que já
  // está na caixa de entrada (subido em /files); subir daqui continua valendo.
  const inbox = useInboxFiles()
  const ranked = useMemo(
    () => rankInboxForSlot(inbox ?? [], institutionId, purpose), [inbox, institutionId, purpose],
  )
  const suggestedInbox = ranked.filter(r => r.suggested).slice(0, 3)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [previewAtt, setPreviewAtt] = useState<AttachmentOut | null>(null)
  const [linkingId, setLinkingId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [as_, js] = await Promise.all([
        api.listSnapshotAttachments(snapshotId),
        api.listSnapshotExtractions(snapshotId),
      ])
      setAttachments(as_)
      setJobs(js)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro carregando anexos')
    } finally {
      setLoading(false)
    }
  }, [snapshotId])

  useEffect(() => { void refresh() }, [refresh])
  // Vínculo feito em /files (mesma aba ou outra) aparece sem recarregar.
  useEffect(() => {
    const onChange = () => { void refresh() }
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
    window.addEventListener(FILES_CHANGED_EVENT, onChange)
    window.addEventListener('focus', onChange)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener(FILES_CHANGED_EVENT, onChange)
      window.removeEventListener('focus', onChange)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  // Pick the latest job per attachment (newest by created_at). When
  // scoped to a FI, only consider jobs at that FI — otherwise an
  // attachment extracted twice (once per FI) would show the wrong job.
  // Spec 58 Stage 4: also filter by source_hint so the Income manager
  // doesn't list Positions jobs (and vice-versa).
  const expectedHint = isIncome ? 'BROKER_INCOME' : 'BROKER_POSITION'
  const jobByAttachmentId = useMemo(() => {
    const m = new Map<string, BulkExtractionJobSummary>()
    for (const j of jobs) {
      if (institutionId && j.institution_id !== institutionId) continue
      if (institutionId && j.source_hint !== expectedHint) continue
      const prev = m.get(j.attachment_id)
      if (!prev || j.created_at > prev.created_at) m.set(j.attachment_id, j)
    }
    return m
  }, [jobs, institutionId, expectedHint])

  // Spec 58 — quando scoped, mostra os anexos deste slot (FI + purpose).
  // 2026-09-05: o slot agora é persistido no anexo no upload — antes o
  // filtro exigia um extraction job, e um arquivo subido sem clicar em
  // "Extrair" sumia de todos os blocos após refresh (ficava "perdido" no
  // servidor). Fallback pelo job cobre anexos antigos sem slot gravado;
  // `uploadedHere` cobre a janela entre upload e refresh.
  // Legacy unscoped mode (institutionId=null) shows everything.
  const visibleAttachments = useMemo(() => {
    if (!institutionId) return attachments
    return attachments.filter(att => {
      if (att.institution_id) {
        return att.institution_id === institutionId && (att.purpose ?? 'positions') === purpose
      }
      return jobByAttachmentId.has(att.id) || uploadedHere.has(att.id)
    })
  }, [attachments, jobByAttachmentId, institutionId, purpose, uploadedHere])

  async function handleUseInbox(file: FileOut) {
    setError(null)
    setLinkingId(file.id)
    try {
      await api.routeFile(
        file.id,
        institutionId
          ? { type: 'snapshot', id: snapshotId, institution_id: institutionId, purpose }
          : { type: 'snapshot', id: snapshotId },
        institutionId ? expectedHint : null,
      )
      setUploadedHere(prev => new Set(prev).add(file.id))
      setPickerOpen(false)
      await refresh()
      notifyFilesChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro ao usar o arquivo')
      return
    } finally {
      setLinkingId(null)
    }
    // Proventos em 1 clique (decisão 2026-12-01): vincular já extrai e abre a revisão.
    if (autoExtract) await handleExtract(file.id)
  }

  const handleFile = useCallback(async (file: File) => {
    setError(null)
    setUploading(true)
    let uploadedId: string | null = null
    try {
      const att = await api.uploadAttachment(
        'snapshot', snapshotId, file,
        institutionId ? { institution_id: institutionId, purpose } : undefined,
      )
      // 2026-06-09: NÃO dispara extração automática mais. Antes o
      // upload com institutionId implicava "extrair via LLM" na hora,
      // o que gastava tokens à toa pra anexos puramente informacionais
      // (print de extrato pra documentação). User clica "Extrair" no
      // anexo quando quiser processar.
      setUploadedHere(prev => {
        const next = new Set(prev)
        next.add(att.id)
        return next
      })
      await refresh()
      uploadedId = att.id
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro no upload')
    } finally {
      setUploading(false)
    }
    // Exceção (decisão 2026-12-01): no bloco de Proventos todo arquivo é pra
    // processar, então subir/colar já extrai e abre a revisão.
    if (uploadedId && autoExtract) await extractRef.current(uploadedId)
  }, [snapshotId, refresh, institutionId, purpose, autoExtract])

  // Spec 86 — entrada única (arrastar / clicar / hover + ⌘V). CMD-V só
  // responde com o cursor sobre o dropzone DESTE manager — sem isso, todos
  // os BulkAttachmentManagers montados (Posições + Proventos × FI)
  // disparavam o mesmo paste em paralelo.
  const {
    zoneRef: intakeZoneRef, inputRef: intakeInputRef, inputAttrs: intakeInputAttrs,
    dropProps: intakeDropProps, open: intakeOpen, dragging: intakeDragging, flash: intakeFlash,
  } = useFileIntake({
    onFiles: files => {
      const f = files[0]
      if (!f) return
      const named = f.name && f.name !== 'image.png'
        ? f
        : new File([f], `extrato-${Date.now()}.png`, { type: f.type || 'image/png' })
      void handleFile(named)
    },
    accept: 'image/*,application/pdf,.csv,.xlsx',
    multiple: false,
    enabled: !uploading && !extractingId,
  })

  async function handleExtract(attachmentId: string) {
    setError(null)
    setExtractingId(attachmentId)
    try {
      const job = institutionId
        ? (isIncome
            ? await api.createBulkIncomeForFI(snapshotId, institutionId, attachmentId)
            : await api.createBulkExtractForFI(snapshotId, institutionId, attachmentId))
        : await api.createBulkExtract(snapshotId, attachmentId)
      await refresh()
      if (job.status === 'EXTRACTED') {
        setReviewJob(job)
      } else if (job.status === 'FAILED') {
        setError(job.error_message ?? 'Extração falhou.')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro')
    } finally {
      setExtractingId(null)
    }
  }

  const extractRef = useRef(handleExtract)
  extractRef.current = handleExtract

  async function handleRevisar(jobId: string) {
    // Re-fetch the full extracted_json (the list endpoint only carries summary).
    setError(null)
    try {
      const full = await api.getExtraction(jobId)
      // Spec 58 — pick FI from the job summary we already loaded.
      const summary = jobs.find(j => j.id === jobId)
      setReviewJob({
        id: full.id,
        status: full.status,
        extracted_json: full.extracted_json,
        error_message: full.error_message,
        institution_id: summary?.institution_id ?? null,
        institution_short_name: summary?.institution_short_name ?? null,
        // 2026-07-04 — passa o period_end pro modal filtrar events fora
        // do mês (CSVs de proventos vêm com múltiplos meses; sem isso o
        // filtro do BulkIncomeReviewModal ficava vazio e mostrava tudo).
        snapshot_period_end_date: full.snapshot_period_end_date ?? null,
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro')
    }
  }

  async function handleRemove(attachmentId: string) {
    if (deletingIds.has(attachmentId)) return
    setError(null)
    setDeletingIds(prev => {
      const next = new Set(prev); next.add(attachmentId); return next
    })
    try {
      // Tirar daqui só desfaz o vínculo deste bloco — o arquivo não é apagado;
      // sem outro vínculo, volta pra caixa de entrada (feedback 2026-12-01).
      const att = attachments.find(a => a.id === attachmentId)
      if (att?.link_id) await api.unlinkFile(attachmentId, att.link_id)
      else await api.deleteAttachment(attachmentId, { source_type: 'snapshot', source_id: snapshotId })
      await refresh()
      notifyFilesChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro ao tirar o arquivo daqui')
    } finally {
      setDeletingIds(prev => {
        const next = new Set(prev); next.delete(attachmentId); return next
      })
    }
  }

  function handlePreview(att: AttachmentOut) {
    setPreviewAtt(att)
  }


  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.02] p-3 space-y-2.5" data-testid="bulk-manager">
      <div className="flex items-center gap-2">
        <UploadIcon className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
        <h4 className="text-[12px] font-semibold text-gray-900 dark:text-gray-100">
          {isIncome ? 'Proventos do mês' : 'Posições do mês'}
        </h4>
        <span className="text-[10px] text-indigo-600 dark:text-indigo-400 inline-flex items-center gap-1 ml-1">
          <Sparkles className="w-3 h-3" />
          {isIncome ? 'cria Distribution rows' : 'atualiza preços'}
        </span>
      </div>

      <div
        ref={intakeZoneRef}
        {...intakeDropProps}
        className={`rounded-md border-2 border-dashed px-3 py-2.5 transition-colors ${
          intakeDragging || intakeFlash
            ? 'border-indigo-500 bg-indigo-500/[0.06]'
            : 'border-amber-500/40 bg-white/40 dark:bg-gray-900/30 hover:border-amber-500/60'
        }`}
        data-testid="bulk-upload-dropzone"
      >
        <div className="flex items-center gap-3">
          <div className="flex-1 text-[11px] text-gray-500">
            Escolha um arquivo da caixa de entrada, ou arraste / cole (⌘V) um novo aqui.
            {autoExtract
              ? <> A extração começa sozinha e a revisão abre quando terminar.</>
              : <> Clique <strong>Extrair</strong> quando quiser processar.</>}
          </div>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            disabled={!!linkingId}
            className="shrink-0 h-7 px-2.5 inline-flex items-center gap-1.5 rounded-md text-[11px] bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white"
            data-testid="bulk-inbox-pick"
          >
            <Inbox className="w-3 h-3" />
            Caixa de entrada{inbox ? ` (${inbox.length})` : ''}
          </button>
          <button
            type="button"
            onClick={intakeOpen}
            disabled={uploading}
            className="shrink-0 h-7 px-2.5 inline-flex items-center gap-1.5 rounded-md text-[11px] bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
            data-testid="bulk-upload-pick"
          >
            {uploading ? <Loader2 className="w-3 h-3 animate-spin" /> : <UploadIcon className="w-3 h-3" />}
            {uploading ? 'Carregando…' : 'Subir novo'}
          </button>
          <input ref={intakeInputRef} {...intakeInputAttrs} data-testid="bulk-upload-input" />
        </div>
      </div>

      {suggestedInbox.length > 0 && (
        <div className="space-y-1" data-testid="bulk-inbox-suggested">
          <div className="text-[10px] uppercase tracking-wide text-indigo-600 dark:text-indigo-400 inline-flex items-center gap-1">
            <Sparkles className="w-3 h-3" /> Na caixa de entrada, parece ser daqui
          </div>
          {suggestedInbox.map(({ file }) => (
            <InboxFileRow key={file.id} file={file} busy={linkingId === file.id}
              disabled={!!linkingId} onUse={() => void handleUseInbox(file)} />
          ))}
        </div>
      )}

      {previewAtt && <FilePreviewModal file={previewAtt} onClose={() => setPreviewAtt(null)} />}

      {pickerOpen && (
        <InboxPicker
          ranked={ranked}
          title={isIncome ? 'Proventos do mês' : 'Posições do mês'}
          linkingId={linkingId}
          onUse={f => void handleUseInbox(f)}
          onClose={() => { if (!linkingId) setPickerOpen(false) }}
        />
      )}

      {error && (
        <div className="flex items-start gap-2 text-[11px] text-red-600 dark:text-red-400" data-testid="bulk-manager-error">
          <X className="w-3 h-3 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Attachment list */}
      {!loading && visibleAttachments.length === 0 ? (
        <div className="text-[11px] text-gray-500 italic py-1">
          Nenhum anexo subido ainda.
        </div>
      ) : (
        <ul className="space-y-1.5">
          {visibleAttachments.map(att => {
            const job = jobByAttachmentId.get(att.id) ?? null
            return (
              <AttachmentRow
                key={att.id}
                att={att}
                job={job}
                otherRunning={extractingId !== null && extractingId !== att.id}
                meRunning={extractingId === att.id}
                deleting={deletingIds.has(att.id)}
                onPreview={() => handlePreview(att)}
                onExtract={() => handleExtract(att.id)}
                onReview={(jobId) => handleRevisar(jobId)}
                onRemove={() => handleRemove(att.id)}
              />
            )
          })}
        </ul>
      )}

      {reviewJob && (isIncome ? (
        <BulkIncomeReviewModal
          job={reviewJob}
          onApplied={() => {
            setReviewJob(null)
            void refresh()
            onResolved()
          }}
          onClose={() => setReviewJob(null)}
        />
      ) : (
        <BulkExtractReviewModal
          job={reviewJob}
          pendencies={pendencies}
          onApplied={(_count, hasErrors) => {
            // Fase 3 audit: só fecha modal se aplicou sem erros. Com
            // erros, mantém aberto pra user endereçar (refresh a lista
            // subjacente pra refletir o que aplicou).
            if (!hasErrors) setReviewJob(null)
            void refresh()
            onResolved()
          }}
          onClose={() => setReviewJob(null)}
        />
      ))}
    </div>
  )
}

function statusBadge(
  job: BulkExtractionJobSummary | null,
  meRunning: boolean,
): { label: string; color: string } | null {
  if (meRunning || (job && (job.status === 'PENDING' || job.status === 'RUNNING'))) {
    return { label: 'Extraindo…', color: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300' }
  }
  if (!job) return null
  if (job.status === 'EXTRACTED') {
    return {
      label: `✨ ${job.positions_count} posiç${job.positions_count === 1 ? 'ão' : 'ões'}`,
      color: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    }
  }
  if (job.status === 'CONFIRMED') {
    return { label: '✓ Aplicado', color: 'bg-emerald-600 text-white' }
  }
  if (job.status === 'FAILED') {
    return { label: '⚠ Falhou', color: 'bg-red-500/15 text-red-600 dark:text-red-400' }
  }
  if (job.status === 'REJECTED') {
    return { label: '⊘ Descartado', color: 'bg-gray-500/15 text-gray-500' }
  }
  return null
}

function AttachmentRow({
  att, job, otherRunning, meRunning, deleting,
  onPreview, onExtract, onReview, onRemove,
}: {
  att: AttachmentOut
  job: BulkExtractionJobSummary | null
  otherRunning: boolean
  meRunning: boolean
  deleting?: boolean
  onPreview: () => void
  onExtract: () => void
  onReview: (jobId: string) => void
  onRemove: () => void
}) {
  const badge = statusBadge(job, meRunning)
  const isExtracting = meRunning || (job?.status === 'RUNNING' || job?.status === 'PENDING')
  const canRemove = !isExtracting && job?.status !== 'CONFIRMED' && !deleting

  return (
    <li
      className={`flex items-center gap-2.5 px-2 py-1.5 rounded-md border bg-white dark:bg-gray-900 transition-colors ${
        deleting
          ? 'border-red-500/40 bg-red-500/[0.04] opacity-60 pointer-events-none'
          : 'border-gray-200 dark:border-gray-800'
      }`}
      data-testid={`attachment-row-${att.id}`}
    >
      <div className="w-7 h-7 rounded-md flex items-center justify-center shrink-0 bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
        <KindIcon kind={att.kind} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[12px] font-medium truncate text-gray-900 dark:text-gray-100">{att.filename}</div>
        <div className="text-[10px] text-gray-500 tnum flex items-center gap-1.5">
          {deleting ? (
            <>
              <Loader2 className="w-3 h-3 animate-spin text-red-400" />
              <span className="text-red-400">removendo…</span>
            </>
          ) : (
            <>
          {fmtSize(att.size_bytes)}
          {badge && (
            <span className={`ml-2 px-1.5 py-0.5 rounded text-[9px] font-semibold uppercase tracking-wider ${badge.color}`}>
              {badge.label}
            </span>
          )}
          {job && job.cost_usd && parseFloat(job.cost_usd) > 0 && (
            <span
              className="ml-2 text-[10px] text-gray-500 tnum"
              title={`Modelo: ${job.model ?? '—'} · ${job.input_tokens ?? 0} in · ${job.output_tokens ?? 0} out`}
            >
              ${parseFloat(job.cost_usd).toFixed(4)}
              {(job.input_tokens != null || job.output_tokens != null) && (
                <> · {(job.input_tokens ?? 0) + (job.output_tokens ?? 0)} toks</>
              )}
            </span>
          )}
          {job?.error_message && (
            <span className="ml-2 text-[10px] text-red-500" title={job.error_message}>
              {job.error_message.slice(0, 60)}…
            </span>
          )}
            </>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button
          onClick={onPreview}
          className="h-7 px-2 inline-flex items-center gap-1 rounded-md text-[11px] bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300"
          title="Abrir em nova aba"
        >
          <Eye className="w-3 h-3" />
        </button>
        {job?.status === 'EXTRACTED' ? (
          <button
            onClick={() => onReview(job.id)}
            disabled={otherRunning}
            className="h-7 px-2.5 inline-flex items-center gap-1 rounded-md text-[11px] bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-white"
            data-testid={`attachment-review-${att.id}`}
          >
            Revisar
          </button>
        ) : null}
        {(!job || job.status === 'FAILED' || job.status === 'REJECTED' || job.status === 'EXTRACTED' || job.status === 'CONFIRMED') && (() => {
          const isReExtract = job?.status === 'EXTRACTED' || job?.status === 'CONFIRMED'
          const baseLabel = isReExtract ? 'Re-extrair' : 'Extrair'
          const label = meRunning ? 'Extraindo…' : baseLabel
          return (
            <button
              onClick={onExtract}
              disabled={otherRunning || meRunning}
              title={
                otherRunning && !meRunning
                  ? 'Outra extração em andamento — aguarde'
                  : (isReExtract ? 'Re-extrair (sobrescreve a extração anterior)' : 'Extrair')
              }
              className={`h-7 px-2.5 inline-flex items-center gap-1 rounded-md text-[11px] ${
                isReExtract
                  ? 'border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800'
                  : 'bg-indigo-500 hover:bg-indigo-400 text-white'
              } disabled:opacity-50 disabled:cursor-not-allowed`}
              data-testid={`attachment-extract-${att.id}`}
            >
              {meRunning && <Loader2 className="w-3 h-3 animate-spin" />}
              {label}
            </button>
          )
        })()}
        <button
          onClick={onRemove}
          disabled={!canRemove}
          title={canRemove ? 'Tirar deste fechamento (o arquivo volta para a caixa de entrada)' : 'Não dá pra tirar (extração aplicada ou em curso)'}
          className="h-7 w-7 inline-flex items-center justify-center rounded-md text-gray-400 hover:text-red-400 hover:bg-red-500/10 disabled:opacity-30 disabled:cursor-not-allowed"
          data-testid={`attachment-remove-${att.id}`}
        >
          <Unlink className="w-3 h-3" />
        </button>
      </div>
    </li>
  )
}

function InboxFileRow({ file, busy, disabled, onUse }: {
  file: FileOut
  busy: boolean
  disabled: boolean
  onUse: () => void
}) {
  const summary = file.classification?.summary
  const docType = file.doc_type ?? file.classification?.doc_type ?? null
  const [thumb, thumbRef] = useThumb(file)
  const [previewing, setPreviewing] = useState(false)
  const useBtn = (
    <button type="button" onClick={() => { setPreviewing(false); onUse() }} disabled={disabled}
      className="shrink-0 h-7 px-2.5 inline-flex items-center gap-1.5 rounded-md text-[11px] bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white">
      {busy && <Loader2 className="w-3 h-3 animate-spin" />} Usar aqui
    </button>
  )
  return (
    <div className="flex items-center gap-2.5 px-2 py-1.5 rounded-md border border-indigo-500/30 bg-indigo-500/[0.04]"
      data-testid={`inbox-file-${file.id}`}>
      <button type="button" ref={thumbRef} onClick={() => setPreviewing(true)} title="Ver arquivo"
        aria-label={`Ver ${file.filename}`}
        className="w-10 h-10 rounded-md shrink-0 overflow-hidden flex items-center justify-center bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 hover:ring-2 hover:ring-indigo-400">
        {thumb ? <img src={thumb} alt="" className="w-full h-full object-cover" /> : <KindIcon kind={file.kind} />}
      </button>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <button type="button" onClick={() => setPreviewing(true)}
            className="block min-w-0 text-left text-[12px] text-gray-900 dark:text-gray-100 truncate hover:text-indigo-500">
            {file.filename}
          </button>
          {docType && (
            <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400"
              data-testid={`inbox-file-type-${file.id}`}>
              {DOC_TYPE_LABEL[docType]}
            </span>
          )}
        </div>
        <div className="text-[10px] text-gray-500 line-clamp-2" title={summary ?? undefined}>
          {fmtSize(file.size_bytes)} · {file.uploaded_at.slice(8, 10)}/{file.uploaded_at.slice(5, 7)}
          {summary ? ` · ${summary}` : ''}
        </div>
      </div>
      {useBtn}
      {previewing && (
        <FilePreviewModal file={file} onClose={() => setPreviewing(false)} actions={useBtn} />
      )}
    </div>
  )
}

function InboxPicker({ ranked, title, linkingId, onUse, onClose }: {
  ranked: { file: FileOut; suggested: boolean }[]
  title: string
  linkingId: string | null
  onUse: (f: FileOut) => void
  onClose: () => void
}) {
  useEscapeKey(onClose)
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const shown = needle
    ? ranked.filter(({ file }) => `${file.filename} ${file.classification?.summary ?? ''}`.toLowerCase().includes(needle))
    : ranked
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div role="dialog" aria-label="Escolher da caixa de entrada" onClick={e => e.stopPropagation()}
        className="w-full max-w-lg max-h-[80vh] flex flex-col bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-xl p-5 space-y-3">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">Escolher da caixa de entrada</h2>
            <p className="text-[12px] text-gray-500">{title} · {ranked.length} arquivo{ranked.length === 1 ? '' : 's'} sem destino</p>
          </div>
          <button type="button" aria-label="Fechar" onClick={onClose} className="text-gray-500 hover:text-gray-900 dark:hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
        <label className="relative block">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
          <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Buscar pelo nome ou resumo…"
            aria-label="Buscar na caixa de entrada"
            className="w-full h-8 pl-8 pr-2 rounded-md border border-gray-200 dark:border-gray-700 bg-transparent text-[12px] text-gray-900 dark:text-gray-100" />
        </label>
        <div className="overflow-y-auto space-y-1.5 -mx-1 px-1">
          {shown.length === 0 ? (
            <div className="text-[12px] text-gray-500 italic py-4 text-center">
              {ranked.length === 0 ? 'A caixa de entrada está vazia.' : 'Nada com esse nome.'}
            </div>
          ) : shown.map(({ file, suggested }) => (
            <div key={file.id} className="relative">
              {suggested && (
                <span className="absolute -top-1.5 right-24 text-[9px] px-1.5 rounded bg-indigo-500 text-white">sugerido</span>
              )}
              <InboxFileRow file={file} busy={linkingId === file.id} disabled={!!linkingId} onUse={() => onUse(file)} />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
