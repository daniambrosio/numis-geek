/* Spec 86 — ⌘V em qualquer lugar do app.
 *
 * Áreas de upload (hover + ⌘V via useFileIntake/usePasteFiles) escutam no
 * `document` e chamam preventDefault quando consomem o paste. Este listener
 * fica no `window`, que recebe o evento DEPOIS do document: só age quando
 * nenhuma área pegou, o foco não está num campo de texto e o clipboard tem
 * arquivo. Nesse caso o arquivo vai pra caixa de entrada com um aviso.
 */
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Inbox, Loader2, X } from 'lucide-react'

import type { UserOut } from '../lib/api'
import { uploadToInbox } from '../lib/filesInbox'
import { filesFromClipboard } from '../lib/usePasteFiles'

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
}

type Toast = { kind: 'busy' | 'ok' | 'error'; text: string }

export default function GlobalPasteToInbox({ user }: { user: UserOut }) {
  const [toast, setToast] = useState<Toast | null>(null)

  useEffect(() => {
    function onPaste(e: ClipboardEvent) {
      if (e.defaultPrevented || isEditable(e.target)) return
      const files = filesFromClipboard(e.clipboardData)
      if (files.length === 0) return
      e.preventDefault()
      if (!user.workspace_id) {
        setToast({ kind: 'error', text: 'Sysadmin: suba pela tela de Arquivos escolhendo o workspace.' })
        return
      }
      setToast({ kind: 'busy', text: `Enviando ${files.length} ${files.length === 1 ? 'arquivo' : 'arquivos'}…` })
      void uploadToInbox(files).then(({ uploaded, errors }) => {
        if (errors.length) {
          setToast({ kind: 'error', text: errors.join(' · ') })
        } else {
          const n = uploaded.length
          setToast({ kind: 'ok', text: `${n} ${n === 1 ? 'arquivo' : 'arquivos'} na caixa de entrada` })
        }
      })
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [user.workspace_id])

  useEffect(() => {
    if (!toast || toast.kind === 'busy') return
    const t = setTimeout(() => setToast(null), toast.kind === 'error' ? 8000 : 5000)
    return () => clearTimeout(t)
  }, [toast])

  if (!toast) return null
  return (
    <div
      role="status"
      data-testid="global-paste-toast"
      className={`fixed bottom-4 right-4 z-[80] max-w-sm flex items-center gap-2 px-3 py-2 rounded-lg shadow-lg text-[12px] ${
        toast.kind === 'error'
          ? 'bg-red-600 text-white'
          : 'bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900'
      }`}
    >
      {toast.kind === 'busy' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Inbox className="w-3.5 h-3.5" />}
      <span className="flex-1">{toast.text}</span>
      {toast.kind === 'ok' && (
        <Link to="/files" onClick={() => setToast(null)} className="font-semibold underline-offset-2 hover:underline">
          Ver
        </Link>
      )}
      {toast.kind !== 'busy' && (
        <button type="button" aria-label="Fechar aviso" onClick={() => setToast(null)} className="opacity-70 hover:opacity-100">
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  )
}
