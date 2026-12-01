/* Spec 86 — /files ("Arquivos"): caixa de entrada única.
 *
 * Tudo que o user sobe aparece aqui. Sem destino, o arquivo fica na caixa
 * de entrada; a classificação (LLM barato) sugere tipo + destino e o user
 * confirma ou escolhe outro. Confirmar um extrato/fatura dispara o import
 * da conta/cartão (spec 71); confirmar posições/proventos coloca o arquivo
 * no bloco do custodiante no fechamento (spec 58), onde "Extrair" segue
 * manual.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Download, ExternalLink, File as FileIcon, FileSpreadsheet, FileText, Image as ImageIcon,
  Inbox, Loader2, Paperclip, Sparkles, Trash2, Upload, X,
} from 'lucide-react'

import {
  api, ApiError, getToken,
  type AssetOut, type FileDependent, type FileDocType,
  type FileOut, type FileTarget, type SnapshotItemOut, type UserOut, type WorkspaceOut,
} from '../lib/api'
import AppLayout from '../components/AppLayout'
import { Card, INPUT_CLS, PageHeader } from '../components/ui'
import {
  DOC_TYPE_LABEL, DOC_TYPES, FILES_CHANGED_EVENT, monthLabel, notifyFilesChanged, suggestTarget,
  periodRange, PERIOD_LABEL, uploadToInbox, type Period, type RoutingContext, type Suggestion,
} from '../lib/filesInbox'
import { useEscapeKey } from '../lib/useEscapeKey'
import { useFileIntake } from '../lib/useFileIntake'

const ACCEPT = 'image/png,image/jpeg,image/webp,application/pdf,text/csv,.csv,.xlsx,.xls,.ofx,.qfx'

function fmtDay(iso: string | null | undefined): string {
  if (!iso) return ''
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y.slice(2)}`
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const JOB_LABEL: Record<string, string> = {
  EXTRACTED: 'aguardando revisão',
  CONFIRMED: 'aplicado',
  FAILED: 'extração falhou',
  REJECTED: 'descartado',
  RUNNING: 'extraindo',
  PENDING: 'extraindo',
}

function authedBlob(path: string): Promise<Blob> {
  const token = getToken()
  return fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : undefined })
    .then(r => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
}

/** Miniatura leve (`/thumb`, ≤160px) e só quando a linha aparece na tela. */
function useThumb(file: FileOut): [string | null, (el: HTMLElement | null) => void] {
  const [url, setUrl] = useState<string | null>(null)
  const [el, setEl] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!el || visible) return
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { setVisible(true); io.disconnect() }
    }, { rootMargin: '200px' })
    io.observe(el)
    return () => io.disconnect()
  }, [el, visible])
  useEffect(() => {
    if (file.kind !== 'image' || !visible) return
    let cancelled = false
    let objectUrl: string | null = null
    authedBlob(`/api/files/${file.id}/thumb`)
      .then(b => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(b)
        setUrl(objectUrl)
      })
      .catch(() => { /* ícone */ })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [file.id, file.kind, visible])
  return [url, setEl]
}

function KindIcon({ kind }: { kind: string }) {
  if (kind === 'image') return <ImageIcon className="w-4 h-4" />
  if (kind === 'pdf') return <FileText className="w-4 h-4" />
  if (kind === 'csv') return <FileSpreadsheet className="w-4 h-4" />
  return <FileIcon className="w-4 h-4" />
}

type Tab = 'inbox' | 'all'

const PAGE = 50


export default function Files() {
  const navigate = useNavigate()
  const [me, setMe] = useState<UserOut | null>(null)
  const [tab, setTab] = useState<Tab>('inbox')
  const [q, setQ] = useState('')
  const [docType, setDocType] = useState<FileDocType | ''>('')
  const [period, setPeriod] = useState<Period>('')
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [files, setFiles] = useState<FileOut[]>([])
  const [inboxTotal, setInboxTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState<{ text: string; link?: { to: string; label: string }; error?: boolean } | null>(null)
  const [uploading, setUploading] = useState(0)
  const [ctx, setCtx] = useState<RoutingContext>({ accounts: [], cards: [], snapshots: [], institutions: [] })
  const [workspaces, setWorkspaces] = useState<WorkspaceOut[]>([])
  const [workspaceId, setWorkspaceId] = useState('')
  const [routing, setRouting] = useState<FileOut | null>(null)
  const [deleting, setDeleting] = useState<FileOut | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    api.me().then(setMe).catch(() => navigate('/login'))
  }, [navigate])

  const isSys = me?.role === 'sysadmin'

  // Só a resposta da busca mais recente vale: trocar de aba rápido fazia a
  // lista de "Todos" (mais lenta) chegar depois e sobrescrever a da caixa.
  const reqSeq = useRef(0)
  const listParams = useMemo(() => ({
    inbox: tab === 'inbox', q: q.trim() || undefined, doc_type: docType || undefined, ...periodRange(period),
  }), [tab, q, docType, period])
  const reload = useCallback(() => {
    if (!me) return
    const seq = ++reqSeq.current
    // Recarrega o que já está na tela (mantém "carregar mais" ao vincular).
    const limit = Math.max(PAGE, Math.ceil(files.length / PAGE) * PAGE)
    Promise.all([
      api.listFiles({ ...listParams, limit }),
      api.filesInboxCount(),
    ])
      .then(([list, count]) => {
        if (seq !== reqSeq.current) return
        setFiles(list); setHasMore(list.length === limit); setInboxTotal(count.count); setLoadError('')
      })
      .catch(err => { if (seq === reqSeq.current) setLoadError(err instanceof Error ? err.message : 'Erro ao carregar.') })
      .finally(() => { if (seq === reqSeq.current) setLoading(false) })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- files.length só dimensiona o refresh
  }, [me, listParams])

  useEffect(() => { reload() }, [reload])

  async function loadMore() {
    const seq = reqSeq.current
    setLoadingMore(true)
    try {
      const more = await api.listFiles({ ...listParams, limit: PAGE, offset: files.length })
      if (seq !== reqSeq.current) return
      setFiles(prev => [...prev, ...more.filter(m => !prev.some(p => p.id === m.id))])
      setHasMore(more.length === PAGE)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Erro ao carregar.')
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => {
    window.addEventListener(FILES_CHANGED_EVENT, reload)
    return () => window.removeEventListener(FILES_CHANGED_EVENT, reload)
  }, [reload])

  // Cadastros pro picker/sugestão: acessórios — falha não derruba a página.
  useEffect(() => {
    if (!me) return
    Promise.allSettled([
      api.listAccounts(), api.listCreditCards(), api.listSnapshots(), api.listFinancialInstitutions(),
    ]).then(([a, c, s, f]) => setCtx({
      accounts: a.status === 'fulfilled' ? a.value : [],
      cards: c.status === 'fulfilled' ? c.value : [],
      snapshots: s.status === 'fulfilled' ? s.value : [],
      institutions: f.status === 'fulfilled' ? f.value : [],
    }))
    if (me.role === 'sysadmin') {
      api.listWorkspaces().then(ws => {
        setWorkspaces(ws)
        setWorkspaceId(prev => prev || ws[0]?.id || '')
      }).catch(() => {})
    }
  }, [me])

  async function handleUpload(list: File[]) {
    if (isSys && !workspaceId) {
      setNotice({ text: 'Escolha o workspace antes de subir.', error: true })
      return
    }
    setUploading(n => n + list.length)
    setNotice(null)
    try {
      const { uploaded, errors } = await uploadToInbox(list, {
        workspace_id: isSys ? workspaceId : undefined,
      })
      const dup = uploaded.filter(u => u.duplicate).length
      if (errors.length) setNotice({ text: errors.join(' · '), error: true })
      else if (dup) setNotice({ text: `${dup} ${dup === 1 ? 'arquivo já existia' : 'arquivos já existiam'} — reaproveitado, sem duplicar.` })
    } finally {
      setUploading(n => n - list.length)
    }
  }

  const {
    zoneRef: intakeZoneRef, inputRef: intakeInputRef, inputAttrs: intakeInputAttrs,
    dropProps: intakeDropProps, open: intakeOpen, dragging: intakeDragging, flash: intakeFlash,
  } = useFileIntake({ onFiles: files => void handleUpload(files), accept: ACCEPT })

  async function classify(f: FileOut) {
    setBusyId(f.id)
    setNotice(null)
    try {
      const out = await api.classifyFile(f.id)
      const s = suggestTarget(out, ctx)
      setNotice(s
        ? { text: `“${out.filename}”: sugestão pronta — ${s.label}. Confira e clique em Confirmar.` }
        : { text: `“${out.filename}”: não achei um destino automático. Clique em Escolher destino e diga para onde vai.` })
      reload()
    } catch (e) {
      setNotice({ text: e instanceof Error ? e.message : 'Erro ao classificar.', error: true })
    } finally {
      setBusyId(null)
    }
  }

  async function route(f: FileOut, target: FileTarget, doc: FileDocType | null, extra?: FileTarget | null) {
    setBusyId(f.id)
    setNotice(null)
    try {
      const out = await api.routeFile(f.id, target, doc)
      // Também no ativo do fechamento (aparece no "Editar" do item).
      if (extra) await api.linkFile(f.id, extra)
      setRouting(null)
      if (out.job_status === 'EXTRACTED' && out.next_route) {
        setNotice({ text: 'Arquivo lido. A revisão está esperando na página de destino.', link: { to: out.next_route, label: 'Revisar' } })
      } else if (out.job_status === 'FAILED') {
        setNotice({ text: 'Arquivo vinculado, mas a extração falhou. Tente de novo na página de destino.', error: true, link: out.next_route ? { to: out.next_route, label: 'Abrir' } : undefined })
      } else {
        setNotice({ text: 'Arquivo vinculado.', link: out.next_route ? { to: out.next_route, label: 'Abrir destino' } : undefined })
      }
      notifyFilesChanged()
    } catch (e) {
      setNotice({ text: e instanceof Error ? e.message : 'Erro ao vincular.', error: true })
    } finally {
      setBusyId(null)
    }
  }

  async function unlink(f: FileOut, linkId: string) {
    try {
      await api.unlinkFile(f.id, linkId)
      notifyFilesChanged()
    } catch (e) {
      setNotice({ text: e instanceof Error ? e.message : 'Erro ao remover vínculo.', error: true })
    }
  }

  async function open(f: FileOut, download: boolean) {
    try {
      const blob = await authedBlob(`/api/files/${f.id}/${download ? 'download' : 'inline'}`)
      const url = URL.createObjectURL(blob)
      if (download) {
        const a = document.createElement('a')
        a.href = url
        a.download = f.filename
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      } else {
        window.open(url, '_blank')
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
    } catch (e) {
      setNotice({ text: e instanceof Error ? e.message : 'Erro ao abrir.', error: true })
    }
  }

  const empty = !loading && files.length === 0

  if (!me) return null

  return (
    <AppLayout user={me}>
      <div className="space-y-6">
        <PageHeader
          title="Arquivos"
          count={inboxTotal}
          countLabel={inboxTotal === 1 ? 'arquivo na caixa de entrada' : 'arquivos na caixa de entrada'}
        />

        <Card>
          {/* Só o sysadmin com mais de um workspace precisa dizer para onde sobe. */}
          {isSys && workspaces.length > 1 && (
            <div className="mb-3 flex items-center gap-2 text-[12px] text-gray-500">
              Workspace:
              <select value={workspaceId} onChange={e => setWorkspaceId(e.target.value)}
                className={`${INPUT_CLS} max-w-[240px]`} aria-label="Workspace">
                {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </div>
          )}
          <div
            ref={intakeZoneRef}
            {...intakeDropProps}
            onClick={intakeOpen}
            data-testid="files-dropzone"
            className={`p-8 rounded-xl border-2 border-dashed text-center cursor-pointer transition-colors ${
              intakeDragging || intakeFlash
                ? 'border-indigo-500 bg-indigo-500/10'
                : 'border-gray-300 dark:border-gray-700 hover:border-indigo-500/60'
            }`}
          >
            {uploading > 0 ? (
              <Loader2 className="w-6 h-6 mx-auto text-indigo-400 animate-spin" />
            ) : (
              <Upload className="w-6 h-6 mx-auto text-gray-500" />
            )}
            <p className="text-[13px] text-gray-700 dark:text-gray-300 mt-2">
              {uploading > 0 ? `Enviando ${uploading}…` : 'Arraste vários arquivos, clique, ou passe o mouse aqui e cole com '}
              {uploading === 0 && <kbd className="px-1.5 py-0.5 rounded bg-gray-200 dark:bg-gray-800 text-[10px] font-mono">⌘V</kbd>}
            </p>
            <p className="text-[11px] text-gray-500 mt-1">
              Extratos, faturas, notas, comprovantes, prints — o sistema sugere onde cada um vai.
              Colar em qualquer tela fora de uma área de anexo também cai aqui.
            </p>
            <input ref={intakeInputRef} {...intakeInputAttrs} data-testid="files-input" />
          </div>
          {notice && (
            <div className={`mt-3 flex items-center gap-2 text-[12px] ${notice.error ? 'text-red-600 dark:text-red-400' : 'text-gray-700 dark:text-gray-300'}`}
              data-testid="files-notice">
              <span className="flex-1">{notice.text}</span>
              {notice.link && (
                <Link to={notice.link.to} className="font-semibold text-indigo-500 hover:text-indigo-400">{notice.link.label}</Link>
              )}
              <button type="button" aria-label="Fechar aviso" onClick={() => setNotice(null)} className="text-gray-400 hover:text-gray-600">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </Card>

        <Card>
          <div className="flex flex-wrap items-center gap-3 mb-4">
            <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5" role="tablist">
              {([['inbox', 'Caixa de entrada'], ['all', 'Todos']] as [Tab, string][]).map(([k, label]) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k}
                  onClick={() => { if (k !== tab) { setTab(k); setFiles([]); setHasMore(false); setLoading(true) } }}
                  className={`px-3 h-7 rounded-md text-[12px] ${tab === k
                    ? 'bg-white dark:bg-gray-900 text-gray-900 dark:text-white shadow-sm'
                    : 'text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'}`}>
                  {label}{k === 'inbox' && inboxTotal ? ` (${inboxTotal})` : ''}
                </button>
              ))}
            </div>
            <input type="text" value={q} onChange={e => setQ(e.target.value)} placeholder="Buscar pelo nome…"
              className={`${INPUT_CLS} max-w-[220px]`} aria-label="Buscar arquivo" />
            <select value={docType} onChange={e => setDocType(e.target.value as FileDocType | '')}
              className={`${INPUT_CLS} max-w-[200px]`} aria-label="Tipo de documento">
              <option value="">Todos os tipos</option>
              {DOC_TYPES.map(d => <option key={d} value={d}>{DOC_TYPE_LABEL[d]}</option>)}
            </select>
            <select value={period} onChange={e => setPeriod(e.target.value as Period)}
              className={`${INPUT_CLS} max-w-[180px]`} aria-label="Enviados em">
              {(Object.keys(PERIOD_LABEL) as Period[]).map(p => <option key={p} value={p}>{PERIOD_LABEL[p]}</option>)}
            </select>
          </div>

          <p className="text-[11px] text-gray-500 mb-3" data-testid="files-tab-help">
            {tab === 'inbox'
              ? 'Caixa de entrada = arquivos ainda sem destino. Ao vincular, o arquivo sai daqui e continua em Todos.'
              : 'Todos os arquivos, com e sem destino. Os vínculos aparecem em cada linha.'}
          </p>
          {loadError && <p className="text-[12px] text-red-500">{loadError}</p>}
          {loading && <p className="text-[12px] text-gray-500">Carregando…</p>}
          {empty && (
            <div className="text-center py-10 text-[12px] text-gray-500" data-testid="files-empty">
              <Inbox className="w-6 h-6 mx-auto mb-2 text-gray-400" />
              {tab === 'inbox' ? 'Caixa de entrada vazia. Tudo tem destino.' : 'Nenhum arquivo encontrado.'}
            </div>
          )}

          <div className="divide-y divide-gray-100 dark:divide-gray-800" data-testid="files-list">
            {files.map(f => (
              <FileRow
                key={f.id}
                file={f}
                suggestion={suggestTarget(f, ctx)}
                busy={busyId === f.id}
                onConfirm={s => void route(f, s.target, s.docType)}
                onChoose={() => setRouting(f)}
                onClassify={() => void classify(f)}
                onOpen={() => void open(f, false)}
                onDownload={() => void open(f, true)}
                onDelete={() => setDeleting(f)}
                onUnlink={linkId => void unlink(f, linkId)}
              />
            ))}
          </div>
          {hasMore && !loading && (
            <div className="pt-3 text-center">
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore}
                className="h-8 px-3 rounded-md text-[12px] bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50 inline-flex items-center gap-1.5">
                {loadingMore && <Loader2 className="w-3 h-3 animate-spin" />} Carregar mais {PAGE}
              </button>
            </div>
          )}
        </Card>
      </div>

      {routing && (
        <DestinationModal
          file={routing}
          ctx={ctx}
          suggestion={suggestTarget(routing, ctx)}
          busy={busyId === routing.id}
          onCancel={() => setRouting(null)}
          onConfirm={(target, doc, extra) => void route(routing, target, doc, extra)}
        />
      )}
      {deleting && (
        <DeleteModal
          file={deleting}
          onCancel={() => setDeleting(null)}
          onDeleted={() => { setDeleting(null); notifyFilesChanged() }}
        />
      )}
    </AppLayout>
  )
}

function FileRow({
  file, suggestion, busy, onConfirm, onChoose, onClassify, onOpen, onDownload, onDelete, onUnlink,
}: {
  file: FileOut
  suggestion: Suggestion | null
  busy: boolean
  onConfirm: (s: Suggestion) => void
  onChoose: () => void
  onClassify: () => void
  onOpen: () => void
  onDownload: () => void
  onDelete: () => void
  onUnlink: (linkId: string) => void
}) {
  const [thumb, thumbRef] = useThumb(file)
  const c = file.classification
  const latestJob = file.jobs[0]
  return (
    <div className="py-3 flex items-start gap-3" data-testid="file-row">
      <button type="button" ref={thumbRef} onClick={onOpen} title="Abrir"
        className="w-11 h-11 rounded-md shrink-0 overflow-hidden flex items-center justify-center bg-gray-100 dark:bg-gray-800 text-gray-500">
        {thumb ? <img src={thumb} alt="" className="w-full h-full object-cover" /> : <KindIcon kind={file.kind} />}
      </button>
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[13px] font-medium text-gray-900 dark:text-white truncate">{file.filename}</span>
          {file.doc_type && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400 shrink-0">
              {DOC_TYPE_LABEL[file.doc_type]}
            </span>
          )}
        </div>
        <div className="text-[11px] text-gray-500 tnum">
          {fmtSize(file.size_bytes)} · enviado {fmtDay(file.uploaded_at)}
          {c?.period_start && ` · período ${fmtDay(c.period_start)}–${fmtDay(c.period_end)}`}
          {latestJob && ` · ${JOB_LABEL[latestJob.status] ?? latestJob.status}`}
        </div>

        {file.links.length > 0 && (
          <div className="flex flex-wrap gap-1.5" data-testid="file-links">
            {file.links.map(l => (
              <span key={l.id} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-700 dark:text-indigo-300">
                <Paperclip className="w-3 h-3" />
                {l.route ? <Link to={l.route} className="hover:underline">{l.label}</Link> : l.label}
                {l.purpose && <span className="opacity-70">· {l.purpose === 'income' ? 'proventos' : 'posições'}</span>}
                <button type="button" aria-label={`Remover vínculo com ${l.label}`} onClick={() => onUnlink(l.id)}
                  className="opacity-60 hover:opacity-100"><X className="w-3 h-3" /></button>
              </span>
            ))}
          </div>
        )}

        {file.in_inbox && file.related_note && (
          <div className="text-[11px] text-sky-600 dark:text-sky-400 inline-flex items-center gap-1" data-testid="file-related-note">
            <Paperclip className="w-3 h-3" /> {file.related_note}. Este é outro arquivo, ainda sem destino.
          </div>
        )}
        {file.in_inbox && (
          <div className="flex flex-wrap items-center gap-2 text-[12px]" data-testid="file-suggestion">
            {suggestion ? (
              <>
                <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                <span className="text-gray-700 dark:text-gray-300">{suggestion.label}</span>
                {c && <span className="text-[10px] text-gray-500 tnum">{Math.round(c.confidence * 100)}%</span>}
                <button type="button" disabled={busy} onClick={() => onConfirm(suggestion)}
                  className="h-7 px-2.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-white text-[11px] disabled:opacity-50 inline-flex items-center gap-1">
                  {busy && <Loader2 className="w-3 h-3 animate-spin" />} Confirmar
                </button>
                {c?.reason && <span className="basis-full text-[11px] text-gray-500" data-testid="file-suggestion-reason">{c.reason}</span>}
              </>
            ) : c ? (
              <span className="text-gray-600 dark:text-gray-400" data-testid="file-no-suggestion">
                <span className="font-medium text-amber-600 dark:text-amber-400">Sem destino automático</span>
                {c.summary && <> · {c.summary}</>}
                {' — escolha para onde vai.'}
              </span>
            ) : (
              <button type="button" disabled={busy} onClick={onClassify}
                className="text-indigo-500 hover:text-indigo-400 inline-flex items-center gap-1 disabled:opacity-50">
                {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />} Sugerir destino
              </button>
            )}
            <button type="button" disabled={busy} onClick={onChoose}
              className={`h-7 px-2.5 rounded-md text-[11px] disabled:opacity-50 ${c && !suggestion
                ? 'bg-indigo-500 hover:bg-indigo-400 text-white'
                : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'}`}>
              Escolher destino
            </button>
            {c && !suggestion && (
              <button type="button" disabled={busy} onClick={onClassify}
                className="text-[11px] text-gray-500 hover:text-indigo-500 inline-flex items-center gap-1 disabled:opacity-50">
                {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />} Classificar de novo
              </button>
            )}
          </div>
        )}
        {!file.in_inbox && (
          <button type="button" onClick={onChoose} className="text-[11px] text-indigo-500 hover:text-indigo-400">
            + vincular a outro lugar
          </button>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button type="button" onClick={onOpen} title="Abrir" aria-label="Abrir"
          className="w-7 h-7 inline-flex items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800">
          <ExternalLink className="w-3.5 h-3.5" />
        </button>
        <button type="button" onClick={onDownload} title="Baixar" aria-label="Baixar"
          className="w-7 h-7 inline-flex items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800">
          <Download className="w-3.5 h-3.5" />
        </button>
        <button type="button" onClick={onDelete} title="Apagar" aria-label="Apagar"
          className="w-7 h-7 inline-flex items-center justify-center rounded-md text-gray-500 hover:text-red-500 hover:bg-red-500/10">
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  )
}

type DestKind = 'account' | 'credit_card_account' | 'snapshot' | 'asset'

const DEST_LABEL: Record<DestKind, string> = {
  account: 'Conta corrente',
  credit_card_account: 'Cartão de crédito',
  snapshot: 'Fechamento (bloco do custodiante)',
  asset: 'Ativo',
}

function defaultDest(doc: FileDocType | null): DestKind {
  if (doc === 'CARD_INVOICE') return 'credit_card_account'
  if (doc === 'BROKER_POSITION' || doc === 'BROKER_INCOME') return 'snapshot'
  if (doc === 'PRICE_SCREENSHOT' || doc === 'TRADE_NOTE') return 'asset'
  return 'account'
}

function DestinationModal({ file, ctx, suggestion, busy, onCancel, onConfirm }: {
  file: FileOut
  ctx: RoutingContext
  suggestion: Suggestion | null
  busy: boolean
  onCancel: () => void
  onConfirm: (target: FileTarget, doc: FileDocType | null, extra?: FileTarget | null) => void
}) {
  useEscapeKey(() => { if (!busy) onCancel() })
  const sameWs = <T extends { workspace_id: string }>(xs: T[]) => xs.filter(x => x.workspace_id === file.workspace_id)
  const accounts = sameWs(ctx.accounts).filter(a => a.account_type === 'checking' && a.is_active)
  const cards = sameWs(ctx.cards).filter(c => c.is_active)
  const snapshots = sameWs(ctx.snapshots).sort((a, b) => b.period_end_date.localeCompare(a.period_end_date))

  const initialDoc = file.doc_type ?? file.classification?.doc_type ?? null
  const [doc, setDoc] = useState<FileDocType | ''>(initialDoc ?? '')
  const [dest, setDest] = useState<DestKind>(
    (suggestion?.target.type as DestKind | undefined)
      // Instituição reconhecida sem conta/cartão (ex.: print de saldo) → fechamento.
      ?? ((initialDoc === 'OTHER' || !initialDoc) && file.classification?.institution_id
        && !file.classification.account_id && !file.classification.credit_card_account_id
        ? 'snapshot' : defaultDest(initialDoc)),
  )
  const [accountId, setAccountId] = useState(
    suggestion?.target.type === 'account' ? suggestion.target.id : file.classification?.account_id ?? accounts[0]?.id ?? '',
  )
  const [cardId, setCardId] = useState(
    suggestion?.target.type === 'credit_card_account' ? suggestion.target.id
      : file.classification?.credit_card_account_id ?? cards[0]?.id ?? '',
  )
  const [snapshotId, setSnapshotId] = useState(
    suggestion?.target.type === 'snapshot' ? suggestion.target.id
      : snapshots.find(s => s.status !== 'CLOSED')?.id ?? snapshots[0]?.id ?? '',
  )
  const [fiId, setFiId] = useState(suggestion?.target.institution_id ?? file.classification?.institution_id ?? '')
  const [purpose, setPurpose] = useState<'positions' | 'income'>(
    (suggestion?.target.purpose ?? (initialDoc === 'BROKER_INCOME' ? 'income' : 'positions')),
  )
  const [assetQuery, setAssetQuery] = useState('')
  const [assets, setAssets] = useState<AssetOut[]>([])
  const [assetId, setAssetId] = useState('')
  // Ativo dentro do fechamento (item) — opcional, só com custodiante.
  const [itemsFor, setItemsFor] = useState<{ key: string; items: { id: string; label: string }[] }>({ key: '', items: [] })
  const [itemPick, setItemPick] = useState<{ key: string; id: string }>({ key: '', id: '' })
  const itemsKey = dest === 'snapshot' && snapshotId && fiId ? `${snapshotId}:${fiId}` : ''
  const fiItems = itemsKey && itemsFor.key === itemsKey ? itemsFor.items : []
  const itemId = itemPick.key === itemsKey
    ? itemPick.id
    : fiItems.length === 1 ? fiItems[0].id : ''
  const setItemId = (id: string) => setItemPick({ key: itemsKey, id })

  useEffect(() => {
    if (!itemsKey) return
    let cancelled = false
    Promise.all([api.listSnapshotItems(snapshotId), api.listAssets({ workspace_id: file.workspace_id, include_inactive: true })])
      .then(([items, allAssets]: [SnapshotItemOut[], AssetOut[]]) => {
        if (cancelled) return
        const byId = new Map(allAssets.map(a => [a.id, a]))
        const list = items
          .map(it => ({ it, a: byId.get(it.asset_id) }))
          .filter(({ a }) => a && a.financial_institution_id === fiId)
          .map(({ it, a }) => ({ id: it.id, label: a!.ticker && a!.ticker !== a!.name ? `${a!.name} (${a!.ticker})` : a!.name }))
          .sort((x, y) => x.label.localeCompare(y.label))
        setItemsFor({ key: itemsKey, items: list })
      })
      .catch(() => { if (!cancelled) setItemsFor({ key: itemsKey, items: [] }) })
    return () => { cancelled = true }
  }, [itemsKey, snapshotId, fiId, file.workspace_id])

  useEffect(() => {
    if (dest !== 'asset') return
    const t = setTimeout(() => {
      api.listAssets({ search: assetQuery.trim() || undefined })
        .then(list => setAssets(list.filter(a => a.workspace_id === file.workspace_id).slice(0, 50)))
        .catch(() => setAssets([]))
    }, 250)
    return () => clearTimeout(t)
  }, [dest, assetQuery, file.workspace_id])

  const target: FileTarget | null = useMemo(() => {
    if (dest === 'account') return accountId ? { type: 'account', id: accountId } : null
    if (dest === 'credit_card_account') return cardId ? { type: 'credit_card_account', id: cardId } : null
    if (dest === 'snapshot') {
      if (!snapshotId) return null
      return fiId ? { type: 'snapshot', id: snapshotId, institution_id: fiId, purpose } : { type: 'snapshot', id: snapshotId }
    }
    return assetId ? { type: 'asset', id: assetId } : null
  }, [dest, accountId, cardId, snapshotId, fiId, purpose, assetId])

  const importsNow = (dest === 'account' && (doc === 'BANK_STATEMENT' || doc === ''))
    || (dest === 'credit_card_account' && (doc === 'CARD_INVOICE' || doc === ''))

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div role="dialog" aria-label="Escolher destino"
        className="w-full max-w-md bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-xl p-6 space-y-4">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">Para onde vai este arquivo?</h2>
            <p className="text-[12px] text-gray-500 truncate max-w-[340px]">{file.filename}</p>
          </div>
          <button type="button" onClick={onCancel} disabled={busy} aria-label="Fechar"
            className="w-7 h-7 inline-flex items-center justify-center rounded-md text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        <label className="block text-[11px] text-gray-500">
          Tipo de documento
          <select value={doc} onChange={e => setDoc(e.target.value as FileDocType | '')} className={`${INPUT_CLS} mt-1`}
            aria-label="Tipo do documento">
            <option value="">Não sei</option>
            {DOC_TYPES.map(d => <option key={d} value={d}>{DOC_TYPE_LABEL[d]}</option>)}
          </select>
        </label>

        <fieldset className="space-y-1.5">
          <legend className="text-[11px] text-gray-500 mb-1">Destino</legend>
          {(Object.keys(DEST_LABEL) as DestKind[]).map(k => (
            <label key={k} className="flex items-center gap-2 text-[13px] text-gray-900 dark:text-white cursor-pointer">
              <input type="radio" name="dest" value={k} checked={dest === k} onChange={() => setDest(k)} />
              {DEST_LABEL[k]}
            </label>
          ))}
        </fieldset>

        {dest === 'account' && (
          <select value={accountId} onChange={e => setAccountId(e.target.value)} className={INPUT_CLS} aria-label="Conta">
            {accounts.length === 0 && <option value="">Nenhuma conta corrente</option>}
            {accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {a.financial_institution_name}</option>)}
          </select>
        )}
        {dest === 'credit_card_account' && (
          <select value={cardId} onChange={e => setCardId(e.target.value)} className={INPUT_CLS} aria-label="Cartão">
            {cards.length === 0 && <option value="">Nenhum cartão</option>}
            {cards.map(c => <option key={c.id} value={c.id}>{c.name} · {c.financial_institution_name}</option>)}
          </select>
        )}
        {dest === 'snapshot' && (
          <div className="space-y-2">
            <select value={snapshotId} onChange={e => setSnapshotId(e.target.value)} className={INPUT_CLS} aria-label="Fechamento">
              {snapshots.map(s => (
                <option key={s.id} value={s.id}>
                  Fechamento {monthLabel(s.period_end_date)}{s.status === 'CLOSED' ? ' (fechado)' : ''}
                </option>
              ))}
            </select>
            <select value={fiId} onChange={e => setFiId(e.target.value)} className={INPUT_CLS} aria-label="Custodiante">
              <option value="">Sem custodiante (só anexar)</option>
              {ctx.institutions.map(f => <option key={f.id} value={f.id}>{f.short_name}</option>)}
            </select>
            {fiId && (
              <select value={purpose} onChange={e => setPurpose(e.target.value as 'positions' | 'income')}
                className={INPUT_CLS} aria-label="Bloco">
                <option value="positions">Posições do mês</option>
                <option value="income">Proventos do mês</option>
              </select>
            )}
            {fiId && fiItems.length > 0 && (
              <select value={itemId} onChange={e => setItemId(e.target.value)} className={INPUT_CLS}
                aria-label="Ativo no fechamento">
                <option value="">Sem ativo específico</option>
                {fiItems.map(i => <option key={i.id} value={i.id}>{i.label}</option>)}
              </select>
            )}
          </div>
        )}
        {dest === 'asset' && (
          <div className="space-y-2">
            <input type="text" value={assetQuery} onChange={e => setAssetQuery(e.target.value)}
              placeholder="Buscar ativo…" className={INPUT_CLS} aria-label="Buscar ativo" />
            <select value={assetId} onChange={e => setAssetId(e.target.value)} className={INPUT_CLS} aria-label="Ativo" size={5}>
              {assets.map(a => <option key={a.id} value={a.id}>{a.ticker ?? a.name} · {a.financial_institution_name}</option>)}
            </select>
          </div>
        )}

        <p className="text-[11px] text-gray-500">
          {importsNow
            ? 'Confirmar lê o arquivo agora (1–3 min) e deixa a revisão esperando na página de destino.'
            : dest === 'snapshot' && fiId
              ? 'O arquivo entra no bloco do custodiante; clique Extrair lá quando quiser processar.'
              : 'O arquivo fica vinculado ao destino. Dá pra vincular a mais lugares depois.'}
        </p>

        <div className="flex justify-end gap-3">
          <button type="button" onClick={onCancel} disabled={busy}
            className="px-4 py-2 rounded-lg text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800">
            Cancelar
          </button>
          <button type="button" disabled={!target || busy}
            onClick={() => target && onConfirm(target, doc || null,
              dest === 'snapshot' && fiId && itemId ? { type: 'snapshot_item', id: itemId } : null)}
            className="px-4 py-2 rounded-lg text-sm bg-indigo-500 hover:bg-indigo-400 text-white disabled:opacity-50 inline-flex items-center gap-1.5">
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {busy && importsNow ? 'Lendo arquivo…' : 'Confirmar'}
          </button>
        </div>
      </div>
    </div>
  )
}

function DeleteModal({ file, onCancel, onDeleted }: {
  file: FileOut
  onCancel: () => void
  onDeleted: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dependents, setDependents] = useState<FileDependent[]>([])
  useEscapeKey(() => { if (!busy) onCancel() })

  async function confirm() {
    setBusy(true)
    setError(null)
    try {
      await api.deleteFile(file.id)
      onDeleted()
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const d = e.detail as { message?: string; dependents?: FileDependent[] } | null
        setError(d?.message ?? e.message)
        setDependents(d?.dependents ?? [])
      } else {
        setError(e instanceof Error ? e.message : 'Erro ao apagar.')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div role="dialog" aria-label="Apagar arquivo"
        className="w-full max-w-sm bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-xl p-6 space-y-3">
        <h2 className="text-base font-semibold text-gray-900 dark:text-white">Apagar arquivo?</h2>
        <p className="text-[13px] text-gray-600 dark:text-gray-400 break-all">{file.filename}</p>
        {file.links.length > 0 && !error && (
          <p className="text-[12px] text-gray-500">
            Ele some de {file.links.length === 1 ? '1 lugar' : `${file.links.length} lugares`}: {file.links.map(l => l.label).join(', ')}.
          </p>
        )}
        {error && (
          <div className="text-[12px] text-red-600 dark:text-red-400 space-y-1" data-testid="delete-error">
            <p>{error}</p>
            {dependents.length > 0 && (
              <ul className="list-disc pl-4" data-testid="delete-dependents">
                {dependents.map(d => <li key={d.id}>{d.label}</li>)}
              </ul>
            )}
          </div>
        )}
        <div className="flex justify-end gap-3 pt-1">
          <button type="button" onClick={onCancel} disabled={busy}
            className="px-4 py-2 rounded-lg text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800">
            {error ? 'Fechar' : 'Cancelar'}
          </button>
          {!error && (
            <button type="button" onClick={() => void confirm()} disabled={busy}
              className="px-4 py-2 rounded-lg text-sm bg-red-600 hover:bg-red-500 text-white disabled:opacity-50">
              Apagar
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
