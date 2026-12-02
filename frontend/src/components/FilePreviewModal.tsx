/* Pré-visualização de um arquivo na própria página, para conferir antes de
 * vincular ou depois de processar: imagem, PDF e — via `/files/{id}/table` —
 * planilha (xlsx/xls/csv) como tabela, que o browser não sabe abrir
 * (feedback 2026-12-01). Fecha no ESC e clicando fora. */
import { useEffect, useState } from 'react'
import { Download, ExternalLink, Loader2, X } from 'lucide-react'

import { api } from '../lib/api'
import { authedBlob } from '../lib/fileThumb'

type Table = { sheets: { name: string; rows: string[][] }[]; truncated: boolean; text: string | null }

export default function FilePreviewModal({ file, onClose, actions }: {
  file: { id: string; filename: string; kind: string; mime_type?: string }
  onClose: () => void
  /** Botões extras no rodapé (ex.: "Usar aqui"). */
  actions?: React.ReactNode
}) {
  // ESC fecha só a pré-visualização, não o modal por baixo (ex.: "Editar"
  // do ativo, seletor da caixa de entrada): escuta na captura e para aqui.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const isPdf = file.kind === 'pdf' || file.mime_type === 'application/pdf'
  const isImage = file.kind === 'image'
  const viewable = isPdf || isImage
  const [url, setUrl] = useState<string | null>(null)
  const [table, setTable] = useState<Table | null>(null)
  const [sheetIdx, setSheetIdx] = useState(0)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    if (viewable) {
      authedBlob(`/api/files/${file.id}/inline`)
        .then(b => {
          if (cancelled) return
          objectUrl = URL.createObjectURL(b)
          setUrl(objectUrl)
        })
        .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : 'Erro ao abrir') })
    } else {
      api.fileTable(file.id)
        .then(t => { if (!cancelled) setTable(t) })
        .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : 'Não deu para ler o arquivo') })
    }
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [file.id, viewable])

  async function download() {
    try {
      const b = await authedBlob(`/api/files/${file.id}/download`)
      const u = URL.createObjectURL(b)
      const a = document.createElement('a')
      a.href = u
      a.download = file.filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(u), 1000)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro ao baixar')
    }
  }

  const sheet = table?.sheets[sheetIdx]
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-label="Pré-visualização" onClick={e => e.stopPropagation()}
        className="w-full max-w-5xl max-h-[90vh] flex flex-col bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-xl">
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-gray-200 dark:border-gray-800">
          <span className="text-[13px] font-medium text-gray-900 dark:text-white truncate">{file.filename}</span>
          <div className="flex items-center gap-2 shrink-0">
            {url && (
              <a href={url} target="_blank" rel="noreferrer" title="Abrir em outra aba"
                className="text-gray-500 hover:text-indigo-500"><ExternalLink className="w-4 h-4" /></a>
            )}
            <button type="button" onClick={() => void download()} title="Baixar" aria-label="Baixar"
              className="text-gray-500 hover:text-indigo-500"><Download className="w-4 h-4" /></button>
            <button type="button" aria-label="Fechar" onClick={onClose} className="text-gray-500 hover:text-gray-900 dark:hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        {table && table.sheets.length > 1 && (
          <div className="flex gap-1 px-4 pt-2 overflow-x-auto" role="tablist" aria-label="Abas da planilha">
            {table.sheets.map((s, i) => (
              <button key={i} type="button" role="tab" aria-selected={i === sheetIdx} onClick={() => setSheetIdx(i)}
                className={`px-2.5 h-7 rounded-md text-[11px] whitespace-nowrap ${i === sheetIdx
                  ? 'bg-indigo-500 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300'}`}>
                {s.name}
              </button>
            ))}
          </div>
        )}
        <div className={`flex-1 min-h-[200px] overflow-auto bg-gray-50 dark:bg-gray-950 p-2 ${table ? '' : 'flex items-center justify-center'}`}>
          {error ? (
            <span className="text-[12px] text-red-500">{error}</span>
          ) : viewable ? (
            !url ? <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
              : isPdf ? <iframe src={url} title={file.filename} className="w-full h-[75vh] rounded" />
              : <img src={url} alt={file.filename} className="max-w-full max-h-[75vh] object-contain mx-auto" />
          ) : !table ? (
            <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
          ) : sheet ? (
            <table className="text-[11px] border-collapse tnum" data-testid="preview-table">
              <tbody>
                {sheet.rows.map((r, i) => (
                  <tr key={i} className={i === 0 ? 'font-semibold bg-gray-100 dark:bg-gray-900 sticky top-0' : ''}>
                    <td className="px-1.5 py-0.5 text-right text-gray-400 border border-gray-200 dark:border-gray-800 select-none">{i + 1}</td>
                    {r.map((c, j) => (
                      <td key={j} className="px-2 py-0.5 border border-gray-200 dark:border-gray-800 text-gray-800 dark:text-gray-200 whitespace-nowrap max-w-[320px] truncate" title={c}>
                        {c}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <pre className="text-[11px] whitespace-pre-wrap text-gray-800 dark:text-gray-200 w-full">{table.text || 'Arquivo vazio.'}</pre>
          )}
        </div>
        {(table?.truncated || actions) && (
          <div className="flex items-center justify-end gap-2 px-4 py-2.5 border-t border-gray-200 dark:border-gray-800">
            {table?.truncated && (
              <span className="mr-auto text-[11px] text-gray-500">Mostrando as primeiras 1000 linhas / 40 colunas — baixe para ver tudo.</span>
            )}
            {actions}
          </div>
        )}
      </div>
    </div>
  )
}
