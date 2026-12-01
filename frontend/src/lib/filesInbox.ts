/* Spec 86 — caixa de entrada de arquivos: contador do menu, evento de
 * mudança e o envio "sem destino" (tela de Arquivos e ⌘V global).
 *
 * Mesmo padrão de `useCardCounts`: refresh no load + evento de window.
 * Erro de fetch só esconde o badge, nunca redireciona.
 */
import { useEffect, useState } from 'react'

import {
  api,
  type AccountOut, type CreditCardOut, type FileDocType, type FileOut, type FileTarget,
  type FinancialInstitutionOut, type SnapshotOut,
} from './api'

export const FILES_CHANGED_EVENT = 'files-changed'

export function notifyFilesChanged(): void {
  window.dispatchEvent(new Event(FILES_CHANGED_EVENT))
}

export function useInboxCount(): number | null {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    let cancelled = false
    function refresh() {
      api.filesInboxCount()
        .then(r => { if (!cancelled) setCount(r.count) })
        .catch(() => { if (!cancelled) setCount(null) })
    }
    refresh()
    window.addEventListener(FILES_CHANGED_EVENT, refresh)
    return () => {
      cancelled = true
      window.removeEventListener(FILES_CHANGED_EVENT, refresh)
    }
  }, [])
  return count
}

/* Lista da caixa de entrada compartilhada: o fechamento monta um seletor por
 * bloco (Posições/Proventos × custodiante) e todos leem a mesma busca. */
let inboxCache: FileOut[] | null = null
let inboxInflight: Promise<FileOut[]> | null = null
const inboxSubs = new Set<(files: FileOut[]) => void>()

function loadInbox(force = false): Promise<FileOut[]> {
  if (!force && inboxCache) return Promise.resolve(inboxCache)
  if (inboxInflight) return inboxInflight
  inboxInflight = api.listFiles({ inbox: true })
    .then(files => {
      inboxCache = files
      inboxSubs.forEach(fn => fn(files))
      return files
    })
    .catch(() => inboxCache ?? [])
    .finally(() => { inboxInflight = null })
  return inboxInflight
}

/** Só para testes: zera o cache compartilhado. */
export function resetInboxFilesCache(): void {
  inboxCache = null
  inboxInflight = null
}

export function useInboxFiles(): FileOut[] | null {
  const [files, setFiles] = useState<FileOut[] | null>(inboxCache)
  useEffect(() => {
    inboxSubs.add(setFiles)
    void loadInbox().then(setFiles)
    const refresh = () => { void loadInbox(true) }
    window.addEventListener(FILES_CHANGED_EVENT, refresh)
    window.addEventListener('focus', refresh)
    return () => {
      inboxSubs.delete(setFiles)
      window.removeEventListener(FILES_CHANGED_EVENT, refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  return files
}

/** Ordena a caixa de entrada para um bloco do fechamento: primeiro os
 * classificados para este custodiante, depois o tipo certo, depois os mais
 * recentes. `suggested` = custodiante bate. */
export function rankInboxForSlot(
  files: FileOut[], institutionId: string | null | undefined, purpose: 'positions' | 'income',
): { file: FileOut; suggested: boolean }[] {
  const wantDoc: FileDocType = purpose === 'income' ? 'BROKER_INCOME' : 'BROKER_POSITION'
  const score = (f: FileOut) => {
    const c = f.classification
    const doc = f.doc_type ?? c?.doc_type ?? null
    const fiHit = !!institutionId && c?.institution_id === institutionId
    return (fiHit ? 4 : 0) + (doc === wantDoc ? 2 : 0) + (doc === null || doc === 'OTHER' ? 1 : 0)
  }
  // Sugerido = custodiante bate e o tipo é deste bloco (ou ainda sem tipo).
  // Extrato bancário/fatura/nota têm destino próprio — nunca sugeridos aqui
  // (feedback 2026-12-01: extrato da conta Itaú aparecia em Posições Itaú).
  const docOf = (f: FileOut) => f.doc_type ?? f.classification?.doc_type ?? null
  const fitsBlock = (f: FileOut) => {
    const d = docOf(f)
    return d === null || d === 'OTHER' || d === wantDoc
  }
  return files
    .map(f => ({ f, s: score(f) }))
    .sort((a, b) => b.s - a.s || b.f.uploaded_at.localeCompare(a.f.uploaded_at))
    .map(({ f, s }) => ({ file: f, suggested: s >= 4 && fitsBlock(f) }))
}

/** Print colado vem como "image.png" — dá um nome que se acha depois. */
export function nameForPasted(f: File): File {
  if (f.name && f.name !== 'image.png') return f
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
  return new File([f], `print-${stamp}.png`, { type: f.type || 'image/png' })
}

export interface InboxUploadResult {
  uploaded: FileOut[]
  errors: string[]
}

/** Sobe pra caixa de entrada, em série (SQLite: um writer por vez), e
 *  dispara a classificação de cada arquivo novo em segundo plano. */
export async function uploadToInbox(
  files: File[],
  opts: { workspace_id?: string; onClassified?: (f: FileOut) => void } = {},
): Promise<InboxUploadResult> {
  const uploaded: FileOut[] = []
  const errors: string[] = []
  for (const raw of files) {
    const f = nameForPasted(raw)
    try {
      uploaded.push(await api.uploadFile(f, { workspace_id: opts.workspace_id }))
    } catch (e) {
      errors.push(`${f.name}: ${e instanceof Error ? e.message : 'falhou'}`)
    }
  }
  notifyFilesChanged()
  void classifyInBackground(uploaded.filter(u => !u.duplicate && !u.classification), opts.onClassified)
  return { uploaded, errors }
}

async function classifyInBackground(files: FileOut[], onClassified?: (f: FileOut) => void) {
  for (const f of files) {
    try {
      const out = await api.classifyFile(f.id)
      onClassified?.(out)
    } catch {
      // Classificação é sugestão: sem LLM configurado o user escolhe o destino.
    }
  }
  if (files.length) notifyFilesChanged()
}

export const DOC_TYPE_LABEL: Record<FileDocType, string> = {
  BROKER_POSITION: 'Extrato de posições',
  BROKER_INCOME: 'Extrato de proventos',
  TRADE_NOTE: 'Nota de corretagem',
  BANK_STATEMENT: 'Extrato bancário',
  CARD_INVOICE: 'Fatura de cartão',
  RECEIPT: 'Comprovante',
  PAYSLIP: 'Holerite',
  PRICE_SCREENSHOT: 'Print de cotação',
  OTHER: 'Outro',
}

export const DOC_TYPES = Object.keys(DOC_TYPE_LABEL) as FileDocType[]

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']

export function monthLabel(iso: string | null | undefined): string {
  if (!iso) return '?'
  const [y, m] = iso.split('-')
  return `${MONTHS[Number(m) - 1]}/${y.slice(2)}`
}

/** Dados de cadastro pro picker e pra traduzir a sugestão em destino. */
export interface RoutingContext {
  accounts: AccountOut[]
  cards: CreditCardOut[]
  snapshots: SnapshotOut[]
  institutions: FinancialInstitutionOut[]
}

export interface Suggestion {
  target: FileTarget
  docType: FileDocType
  label: string
}

/** Traduz a classificação num destino concreto (ou null quando não dá). */
export function suggestTarget(file: FileOut, ctx: RoutingContext): Suggestion | null {
  const c = file.classification
  if (!c) return null
  const doc = file.doc_type ?? c.doc_type
  const label = DOC_TYPE_LABEL[doc]
  if (doc === 'BANK_STATEMENT' && c.account_id) {
    const acc = ctx.accounts.find(a => a.id === c.account_id)
    if (acc) return { target: { type: 'account', id: acc.id }, docType: doc, label: `${label} → ${acc.name}` }
  }
  if (doc === 'CARD_INVOICE' && c.credit_card_account_id) {
    const card = ctx.cards.find(k => k.id === c.credit_card_account_id)
    if (card) return { target: { type: 'credit_card_account', id: card.id }, docType: doc, label: `${label} → ${card.name}` }
  }
  if ((doc === 'BROKER_POSITION' || doc === 'BROKER_INCOME') && c.institution_id) {
    const snaps = ctx.snapshots.filter(s => s.workspace_id === file.workspace_id)
    const month = (c.period_end ?? c.period_start ?? '').slice(0, 7)
    const snap = (month && snaps.find(s => s.period_end_date.slice(0, 7) === month))
      || [...snaps].filter(s => s.status !== 'CLOSED')
        .sort((a, b) => b.period_end_date.localeCompare(a.period_end_date))[0]
    const fi = ctx.institutions.find(f => f.id === c.institution_id)
    if (snap && fi) {
      const purpose = doc === 'BROKER_INCOME' ? 'income' : 'positions'
      return {
        target: { type: 'snapshot', id: snap.id, institution_id: fi.id, purpose },
        docType: doc,
        label: `${label} → Fechamento ${monthLabel(snap.period_end_date)} · ${fi.short_name}`,
      }
    }
  }
  return null
}


// Filtro "Enviados em" da lista de arquivos.
export type Period = '' | 'today' | '7d' | '30d' | 'month' | 'prev_month'
export const PERIOD_LABEL: Record<Period, string> = {
  '': 'Qualquer data', today: 'Hoje', '7d': 'Últimos 7 dias', '30d': 'Últimos 30 dias',
  month: 'Este mês', prev_month: 'Mês passado',
}

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Intervalo de envio (datas locais, `to` inclusivo). */
export function periodRange(p: Period, now = new Date()): { uploaded_from?: string; uploaded_to?: string } {
  const day = (y: number, m: number, d: number) => isoDay(new Date(y, m, d))
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate()
  switch (p) {
    case 'today': return { uploaded_from: day(y, m, d) }
    case '7d': return { uploaded_from: day(y, m, d - 6) }
    case '30d': return { uploaded_from: day(y, m, d - 29) }
    case 'month': return { uploaded_from: day(y, m, 1) }
    case 'prev_month': return { uploaded_from: day(y, m - 1, 1), uploaded_to: day(y, m, 0) }
    default: return {}
  }
}
