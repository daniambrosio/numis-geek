/* Spec 86 — escolher arquivos já subidos (página Arquivos) pra um destino.
 *
 * Usado no bloco do custodiante do fechamento: em vez de subir de novo,
 * o usuário marca um ou mais arquivos da caixa de entrada (ou de "Todos")
 * e eles ganham o vínculo com este destino. Os mais prováveis vêm primeiro
 * (mesmo tipo de documento / mesma instituição pela classificação). */
import { useEffect, useMemo, useState } from 'react'
import { Check, FileText, Image as ImageIcon, Loader2, X } from 'lucide-react'

import { api, type FileDocType, type FileOut } from '../lib/api'
import { DOC_TYPE_LABEL } from '../lib/filesInbox'
import { useThumb } from '../lib/fileThumb'
import { useEscapeKey } from '../lib/useEscapeKey'

interface Props {
  title: string
  /** Tipo de documento esperado neste destino — ordena os prováveis primeiro. */
  preferDocType?: FileDocType | null
  preferInstitutionId?: string | null
  /** Arquivos que já estão neste destino (não aparecem na lista). */
  excludeIds?: Set<string>
  busy?: boolean
  onCancel: () => void
  onConfirm: (files: FileOut[]) => void
}

export function rankFiles(
  files: FileOut[], preferDocType?: FileDocType | null, preferInstitutionId?: string | null,
): FileOut[] {
  const score = (f: FileOut) => {
    const doc = f.doc_type ?? f.classification?.doc_type ?? null
    let s = 0
    if (preferDocType && doc === preferDocType) s += 2
    if (preferInstitutionId && f.classification?.institution_id === preferInstitutionId) s += 1
    return s
  }
  return [...files].sort((a, b) => score(b) - score(a) || b.uploaded_at.localeCompare(a.uploaded_at))
}

export default function FilePickerModal({
  title, preferDocType, preferInstitutionId, excludeIds, busy, onCancel, onConfirm,
}: Props) {
  const [scope, setScope] = useState<'inbox' | 'all'>('inbox')
  const [q, setQ] = useState('')
  const [files, setFiles] = useState<FileOut[] | null>(null)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())

  useEscapeKey(() => { if (!busy) onCancel() })

  useEffect(() => {
    let cancelled = false
    api.listFiles({ inbox: scope === 'inbox', q: q.trim() || undefined, limit: 200 })
      .then(fs => { if (!cancelled) { setFiles(fs); setError('') } })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : 'Erro ao carregar arquivos') })
    return () => { cancelled = true }
  }, [scope, q])

  const list = useMemo(
    () => rankFiles((files ?? []).filter(f => !excludeIds?.has(f.id)), preferDocType, preferInstitutionId),
    [files, excludeIds, preferDocType, preferInstitutionId],
  )

  function toggle(id: string) {
    setPicked(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const chosen = list.filter(f => picked.has(f.id))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => { if (!busy) onCancel() }}>
      <div
        role="dialog" aria-label={title}
        className="w-full max-w-lg max-h-[80vh] flex flex-col rounded-xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 dark:border-gray-800">
          <h3 className="text-[14px] font-semibold text-gray-900 dark:text-white">{title}</h3>
          <button type="button" onClick={onCancel} aria-label="Fechar" className="text-gray-400 hover:text-gray-600">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-4 pt-3 flex items-center gap-2">
          <div className="inline-flex rounded-md bg-gray-100 dark:bg-gray-800 p-0.5 text-[11px]" role="tablist">
            {(['inbox', 'all'] as const).map(s => (
              <button key={s} type="button" role="tab" aria-selected={scope === s} onClick={() => setScope(s)}
                className={`px-2.5 h-6 rounded ${scope === s ? 'bg-white dark:bg-gray-900 text-gray-900 dark:text-white shadow-sm' : 'text-gray-500'}`}>
                {s === 'inbox' ? 'Caixa de entrada' : 'Todos'}
              </button>
            ))}
          </div>
          <input
            value={q} onChange={e => setQ(e.target.value)} placeholder="Buscar pelo nome…"
            className="flex-1 h-7 px-2 rounded-md text-[12px] bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700"
          />
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-2" data-testid="file-picker-list">
          {error && <p className="text-[12px] text-red-500">{error}</p>}
          {files === null && !error && <p className="text-[12px] text-gray-500">Carregando…</p>}
          {files !== null && list.length === 0 && (
            <p className="text-[12px] text-gray-500 py-6 text-center" data-testid="file-picker-empty">
              {scope === 'inbox' ? 'Nada na caixa de entrada. Veja em "Todos".' : 'Nenhum arquivo encontrado.'}
            </p>
          )}
          <ul className="space-y-1">
            {list.map(f => (
              <PickRow key={f.id} file={f} picked={picked.has(f.id)} onToggle={() => toggle(f.id)} />
            ))}
          </ul>
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-100 dark:border-gray-800">
          <button type="button" onClick={onCancel} disabled={busy}
            className="h-8 px-3 rounded-md text-[12px] text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800">
            Cancelar
          </button>
          <button type="button" disabled={busy || chosen.length === 0} onClick={() => onConfirm(chosen)}
            className="h-8 px-3 rounded-md text-[12px] bg-indigo-500 hover:bg-indigo-400 text-white disabled:opacity-50 inline-flex items-center gap-1.5">
            {busy && <Loader2 className="w-3 h-3 animate-spin" />}
            Usar {chosen.length > 0 ? `${chosen.length} arquivo${chosen.length > 1 ? 's' : ''}` : 'arquivos'}
          </button>
        </div>
      </div>
    </div>
  )
}

function PickRow({ file, picked, onToggle }: { file: FileOut; picked: boolean; onToggle: () => void }) {
  const thumb = useThumb(file)
  const doc = file.doc_type ?? file.classification?.doc_type ?? null
  return (
    <li>
      <label
        className={`flex items-center gap-2.5 px-2 py-1.5 rounded-md border cursor-pointer ${
          picked ? 'border-indigo-500 bg-indigo-500/[0.06]' : 'border-gray-200 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/50'
        }`}
        data-testid="file-picker-row"
      >
        <input type="checkbox" checked={picked} onChange={onToggle} className="sr-only" aria-label={file.filename} />
        <span className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${picked ? 'bg-indigo-500 border-indigo-500 text-white' : 'border-gray-300 dark:border-gray-600'}`}>
          {picked && <Check className="w-3 h-3" />}
        </span>
        <span className="w-10 h-10 rounded overflow-hidden shrink-0 bg-gray-100 dark:bg-gray-800 flex items-center justify-center text-gray-500">
          {thumb ? <img src={thumb} alt="" className="w-full h-full object-cover" />
            : file.kind === 'image' ? <ImageIcon className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-[12px] font-medium text-gray-900 dark:text-gray-100 truncate">{file.filename}</span>
          <span className="block text-[10px] text-gray-500 truncate">
            {doc ? DOC_TYPE_LABEL[doc] : 'Sem tipo'}
            {file.classification?.summary ? ` · ${file.classification.summary}` : ''}
            {!file.in_inbox && file.links.length > 0 ? ` · já em ${file.links.map(l => l.label).join(', ')}` : ''}
          </span>
        </span>
      </label>
    </li>
  )
}
