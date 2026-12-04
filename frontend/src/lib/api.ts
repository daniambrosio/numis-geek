const BASE = '/api'

export function getToken(): string | null {
  return localStorage.getItem('token') ?? sessionStorage.getItem('token')
}

export function setToken(token: string, remember: boolean) {
  if (remember) {
    localStorage.setItem('token', token)
    sessionStorage.removeItem('token')
  } else {
    sessionStorage.setItem('token', token)
    localStorage.removeItem('token')
  }
}

export function clearToken() {
  localStorage.removeItem('token')
  sessionStorage.removeItem('token')
}

/** Decode do payload do JWT sem validar assinatura — só pra leitura de
 *  role/workspace_id. NUNCA confia disso pra autorização (backend faz);
 *  usado só pra detectar quando o token local ficou stale em relação
 *  ao DB (ex: promoção admin→sysadmin sem re-login). */
function decodeJwtPayload(token: string): { role?: string; workspace_id?: string | null } | null {
  try {
    const [, payload] = token.split('.')
    if (!payload) return null
    // base64url → base64
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(atob(padded))
  } catch {
    return null
  }
}

/** Retorna true quando o JWT em cache não bate com o me devolvido pelo
 *  backend (role ou workspace mudou desde o login). Um `true` significa
 *  que o caller deve deslogar e forçar login pra emitir JWT novo. */
export function jwtMatchesMe(me: { role: string; workspace_id: string | null }): boolean {
  const token = getToken()
  if (!token) return true  // sem token → nada pra comparar
  const payload = decodeJwtPayload(token)
  if (!payload || !payload.role) return true  // formato desconhecido → ignora
  if (payload.role !== me.role) return false
  // workspace_id: sysadmin costuma ter None; tratar null == undefined.
  const jwtWs = payload.workspace_id ?? null
  const meWs = me.workspace_id ?? null
  if (jwtWs !== meWs) return false
  return true
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const token = getToken()
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      // Defesa contra cache zumbi: se algum response anterior foi
      // cacheado errado pelo browser (ex.: SPA catchall devolvendo
      // index.html pra /api/users/me quando o proxy estava quebrado),
      // 'no-store' obriga o browser a ignorar o cache E não cachear
      // o novo response. Self-healing automático sem precisar usuário
      // limpar cache manualmente.
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...options,
    })
  } catch {
    throw new Error('Não foi possível conectar ao servidor. Verifique se o backend está rodando.')
  }
  if (!res.ok) {
    // Token zumbi de sessão anterior (SECRET_KEY antiga, expirado, etc.)
    // — limpa pra próxima tentativa de login não voltar a usar o velho.
    // Skippa pra /auth/login porque login não envia Bearer mesmo.
    if (res.status === 401 && token && !path.startsWith('/auth/login')) {
      clearToken()
    }
    let detail: unknown = null
    let bodyText = ''
    try {
      bodyText = await res.text()
      detail = bodyText ? JSON.parse(bodyText)?.detail : null
    } catch {
      // body wasn't JSON; bodyText still set above
    }
    let message: string
    if (typeof detail === 'string') {
      message = detail
    } else if (detail && typeof detail === 'object' && typeof (detail as { message?: unknown }).message === 'string') {
      // Spec 86 — 409 estruturado {message, dependents}.
      message = (detail as { message: string }).message
    } else if (Array.isArray(detail) && detail.length > 0) {
      // FastAPI 422: array of {loc, msg, type, ...}
      message = detail
        .map((e) => {
          if (e && typeof e === 'object' && 'msg' in e) {
            const loc = Array.isArray((e as { loc?: unknown[] }).loc)
              ? (e as { loc: unknown[] }).loc.slice(1).join('.')
              : ''
            const msg = (e as { msg: string }).msg
            return loc ? `${loc}: ${msg}` : msg
          }
          return String(e)
        })
        .join('; ')
    } else {
      const status = `HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}`
      const snippet = bodyText && bodyText.length < 200 ? ` — ${bodyText}` : ''
      message = `${status}${snippet}`
    }
    // Spec 55 — anexa request_id pra rastrear no audit_log + logs.
    const rid = res.headers.get('X-Request-ID')
    if (rid) message = `${message} [req:${rid}]`
    throw new ApiError(message, res.status, detail)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

/** Erro de API com status e `detail` cru (ex.: 409 com lista de dependentes). */
export class ApiError extends Error {
  status: number
  detail: unknown
  constructor(message: string, status: number, detail: unknown) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

/** Spec 86 — upload multipart pro /files (com ou sem destino). */
async function uploadFileRequest(file: File, opts: UploadFileOptions = {}): Promise<FileOut> {
  const token = getToken()
  const form = new FormData()
  if (opts.target) {
    form.append('target_type', opts.target.type)
    form.append('target_id', opts.target.id)
    if (opts.target.institution_id) form.append('institution_id', opts.target.institution_id)
    if (opts.target.purpose) form.append('purpose', opts.target.purpose)
  }
  if (opts.doc_type) form.append('doc_type', opts.doc_type)
  if (opts.workspace_id) form.append('workspace_id', opts.workspace_id)
  form.append('file', file, file.name || 'colado.png')
  let res: Response
  try {
    res = await fetch(`${BASE}/files`, {
      method: 'POST',
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
  } catch {
    throw new Error('Não foi possível conectar ao servidor. Verifique se o backend está rodando.')
  }
  if (!res.ok) {
    let detail: unknown = null
    try { detail = (await res.json() as { detail?: unknown })?.detail ?? null } catch { /* not JSON */ }
    const message = typeof detail === 'string' ? detail : `HTTP ${res.status} ${res.statusText}`
    throw new ApiError(message, res.status, detail)
  }
  return res.json() as Promise<FileOut>
}

export interface UserOut {
  id: string
  email: string
  name: string | null
  role: string
  is_active: boolean
  created_at: string
  workspace_id: string | null
  workspace_name: string | null
}

export interface FinancialInstitutionOut {
  id: string
  long_name: string
  short_name: string
  logo_slug: string | null
  brand_color: string | null  // #RRGGBB
  has_logo: boolean
  country: string  // ISO-2
  is_active: boolean
  created_at: string
  updated_at: string
}

/** Logo + cor de marca por instituição — o `data_url` vem embutido porque a
 *  API é autenticada por Bearer e `<img src>` não manda header. */
export interface FinancialInstitutionLogoOut {
  id: string
  logo_slug: string | null
  short_name: string
  brand_color: string | null
  data_url: string | null
}

export interface AccountOut {
  id: string
  workspace_id: string
  financial_institution_id: string
  financial_institution_name: string
  name: string
  account_type: 'checking' | 'investment'
  currency: 'BRL' | 'USD'
  opening_balance: number | null
  opening_balance_date?: string | null
  /** Spec 70 fase 3 — fechamento puxa o saldo derivado do ledger. */
  balance_from_ledger?: boolean
  account_info: string | null
  is_active: boolean
  created_at: string
}

// Spec 70 fase 3 — detalhe da conta corrente (saldo derivado do ledger)
export interface AccountDetailOut extends AccountOut {
  opening_balance_date: string | null
  fi_long_name: string | null
  fi_logo_slug: string | null
  balance: number | null
  /** Conta em USD: saldo × PTAX de hoje. */
  balance_brl: number | null
  balance_series: { date: string; balance: number }[]
  month: { inflows: number; outflows: number; net: number } | null
  linked_asset: { id: string; name: string } | null
}

export interface BalanceCheckRow {
  snapshot_id: string
  period_end_date: string
  status: 'OPEN' | 'IN_REVIEW' | 'CLOSED'
  typed: number | null
  derived: number
  difference: number | null
}

// Spec 68 — registry types
export interface CategoryOut {
  id: string
  workspace_id: string
  name: string
  parent_id: string | null
  kind: 'EXPENSE' | 'INCOME' | 'TRANSFER' | null  // null = raiz (agrupador)
  color: string | null
  is_active: boolean
  created_at: string
}

export interface PartyOut {
  id: string
  workspace_id: string
  name: string
  kind: 'SUPPLIER' | 'CLIENT' | 'BOTH'
  notes: string | null
  is_active: boolean
  alias_count: number
  created_at: string
}

export interface TagOut {
  id: string
  workspace_id: string
  name: string
  created_at: string
}

// Spec 69 — credit cards & invoices
export interface CreditCardOut {
  id: string
  workspace_id: string
  financial_institution_id: string
  financial_institution_name: string
  fi_logo_slug: string | null
  name: string
  brand: string | null
  last4: string | null
  currency: 'BRL' | 'USD'
  credit_limit: number | null
  close_day: number
  due_day: number
  is_active: boolean
  open_invoice_total: number
  limit_used_pct: number | null
  created_at: string
}

export interface CreditCardPayload {
  name: string
  financial_institution_id: string
  currency: string
  brand?: string | null
  last4?: string | null
  credit_limit?: number | null
  close_day: number
  due_day: number
}

// ── Spec 70 — transactions ─────────────────────────────────────────────────

export interface TransactionOut {
  id: string
  workspace_id: string
  source_type: 'CHECKING' | 'CREDIT_CARD' | 'ASSET'
  checking_account_id: string | null
  account_name: string | null
  credit_card_account_id: string | null
  card_name: string | null
  financial_institution_name: string | null
  fi_logo_slug: string | null
  invoice_id: string | null
  event_date: string
  description: string
  amount: number
  currency: 'BRL' | 'USD'
  fx_rate: number
  fx_source: 'STATEMENT' | 'PTAX'
  amount_brl: number
  amount_usd: number
  category_id: string | null
  category_name: string | null
  category_parent_name: string | null
  category_color: string | null
  category_kind: 'EXPENSE' | 'INCOME' | 'TRANSFER' | null
  party_id: string | null
  party_name: string | null
  tags: { id: string; name: string }[]
  installment_number: number | null
  installment_total: number | null
  parent_transaction_id: string | null
  paid_invoice_id: string | null
  transfer_group_id: string | null
  // Spec 83 — pago/recebido com ativo (source_type ASSET)
  asset_movement_id?: string | null
  asset_id?: string | null
  asset_name?: string | null
  asset_ticker?: string | null
  asset_quantity?: number | null
  is_reconciled: boolean
  // Spec 71 — import (job) que criou/conciliou + arquivo de origem.
  extraction_job_id?: string | null
  source_attachment_id?: string | null
  source_attachment_filename?: string | null
  // Spec 71 — valor/moeda originais (linha convertida pela PTAX) e parcela prevista
  original_amount?: number | null
  original_currency?: 'BRL' | 'USD' | null
  is_projected?: boolean
  notes: string | null
  created_at: string
  updated_at: string
}

export interface TransactionListOut {
  items: TransactionOut[]
  total: number
  page: number
  page_size: number
}

export interface MoneyPair { brl: number; usd: number }

export interface TransactionSummaryOut {
  inflows: MoneyPair
  outflows: MoneyPair
  net: MoneyPair
  unreconciled_count: number
  count: number
}

export interface TransactionFilters {
  from?: string
  to?: string
  account_id?: string[]
  card_id?: string[]
  /** Spec 83 — inclui as tx pagas/recebidas com ativo (chip "Ativos"). */
  asset_source?: boolean
  category_id?: string[]
  party_id?: string
  invoice_id?: string
  extraction_job_id?: string
  search?: string
  /** Spec 74 — sem subcategoria, fora pagamento de fatura e transferência. */
  uncategorized?: boolean
  page?: number
  page_size?: number
}

// ── Spec 74 — despesas ─────────────────────────────────────────────────────

export interface ExpenseCategoryRow {
  /** null = "Sem categoria" */
  category_id: string | null
  name: string | null
  color: string | null
  expense: MoneyPair
  income: MoneyPair
  count: number
  /** só em by_subcategory */
  parent_id?: string | null
  kind?: 'EXPENSE' | 'INCOME' | null
  /** só em top_categories_12m */
  avg_monthly?: MoneyPair
}

export interface ExpenseMonth {
  ym: string
  is_partial: boolean
  in_average: boolean
  expense: MoneyPair
  income: MoneyPair
  net: MoneyPair
  uncategorized: MoneyPair
  uncategorized_count: number
  uncategorized_pct: number
  by_category: ExpenseCategoryRow[]
  by_subcategory: ExpenseCategoryRow[]
}

export interface ExpensePartyRow {
  party_id: string
  name: string | null
  count: number
  total: MoneyPair
  avg_monthly: MoneyPair
}

export interface ExpenseSummaryOut {
  as_of: string
  /** meses fechados que entram na média (≤ 12; desde o 1º mês com movimento) */
  avg_months: number
  avg_monthly_expense_12m: MoneyPair
  avg_monthly_income_12m: MoneyPair
  avg_monthly_net_12m: MoneyPair
  /** 13 entradas: 12 fechados + mês corrente (parcial) */
  months: ExpenseMonth[]
  top_categories_12m: ExpenseCategoryRow[]
  top_parties_12m: ExpensePartyRow[]
}

export interface TransactionCreatePayload {
  source_type: 'CHECKING' | 'CREDIT_CARD'
  checking_account_id?: string | null
  credit_card_account_id?: string | null
  invoice_id?: string | null
  event_date: string
  description: string
  amount: number
  fx_rate?: number | null
  category_id?: string | null
  party_id?: string | null
  notes?: string | null
  installments?: number
}

export interface TransactionUpdatePayload {
  event_date?: string
  description?: string
  amount?: number
  fx_rate?: number | null
  category_id?: string | null
  party_id?: string | null
  notes?: string | null
  is_reconciled?: boolean
  /** Spec 83 — só em tx ASSET. */
  asset_quantity?: number | null
}

/** Spec 83 — despesa paga com ativo (EXPENSE → venda) ou receita recebida
 * em ativo (INCOME → compra). `amount` positivo, na moeda do ativo. */
export interface AssetPaymentPayload {
  direction: 'EXPENSE' | 'INCOME'
  asset_id: string
  event_date: string
  quantity?: number | null
  amount: number
  description: string
  category_id?: string | null
  party_id?: string | null
  notes?: string | null
}

export interface TransferPayload {
  from_account_id: string
  to_account_id: string
  event_date: string
  amount_out: number
  amount_in?: number | null
  description?: string
  category_id?: string | null
  notes?: string | null
}

export interface InvoicePayPayload {
  checking_account_id: string
  paid_on: string
  amount?: number | null
  fx_rate?: number | null
  category_id?: string | null
}

function txQuery(f: TransactionFilters): string {
  const qs = new URLSearchParams()
  if (f.from) qs.set('from', f.from)
  if (f.to) qs.set('to', f.to)
  f.account_id?.forEach(id => qs.append('account_id', id))
  f.card_id?.forEach(id => qs.append('card_id', id))
  if (f.asset_source) qs.set('asset_source', 'true')
  f.category_id?.forEach(id => qs.append('category_id', id))
  if (f.party_id) qs.set('party_id', f.party_id)
  if (f.invoice_id) qs.set('invoice_id', f.invoice_id)
  if (f.extraction_job_id) qs.set('extraction_job_id', f.extraction_job_id)
  if (f.search) qs.set('search', f.search)
  if (f.uncategorized) qs.set('uncategorized', 'true')
  if (f.page && f.page > 1) qs.set('page', String(f.page))
  if (f.page_size) qs.set('page_size', String(f.page_size))
  const s = qs.toString()
  return s ? `?${s}` : ''
}

// ── Spec 72 — contas a pagar/receber ───────────────────────────────────────

export type ScheduledDirection = 'PAYABLE' | 'RECEIVABLE'
export type RecurrenceFrequency = 'MONTHLY' | 'YEARLY' | 'INSTALLMENT'
export type ScheduledStatus = 'PENDING' | 'PAID' | 'CANCELED'

export interface ScheduledTransactionOut {
  id: string
  workspace_id: string
  direction: ScheduledDirection
  recurrence_rule_id: string | null
  frequency: RecurrenceFrequency | null
  description: string
  party_id: string | null
  party_name: string | null
  category_id: string | null
  category_name: string | null
  category_color: string | null
  /** Sempre positivo — `direction` dá o sinal (`signed_amount`). */
  amount: number
  signed_amount: number
  currency: 'BRL' | 'USD'
  due_date: string
  /** Slot original gerado pela recorrência (= due_date salvo se adiada). */
  slot_date: string
  installment_number: number | null
  installment_total: number | null
  expected_account_id: string | null
  expected_account_name: string | null
  status: ScheduledStatus
  /** PENDING com vencimento passado vira OVERDUE (derivado, não gravado). */
  display_status: ScheduledStatus | 'OVERDUE'
  is_overdue: boolean
  paid_at: string | null
  paid_by_transaction_id: string | null
  notes: string | null
  created_at: string
  updated_at: string
}

export interface RecurrenceRuleOut {
  id: string
  workspace_id: string
  direction: ScheduledDirection
  description: string
  party_id: string | null
  party_name: string | null
  category_id: string | null
  category_name: string | null
  category_color: string | null
  amount: number
  currency: 'BRL' | 'USD'
  frequency: RecurrenceFrequency
  day_of_month: number
  month: number | null
  installment_total: number | null
  installment_paid: number | null
  expected_account_id: string | null
  expected_account_name: string | null
  start_date: string
  end_date: string | null
  is_active: boolean
  notes: string | null
  next_due_date: string | null
  pending_count: number
  /** O que uma edição da regra MANTÉM (pagas, canceladas, em atraso) —
   * a prévia do composer usa pra mostrar exatamente o que o backend cria. */
  held_slot_dates: string[]
  held_installment_numbers: number[]
  created_at: string
  updated_at: string
}

export interface RecurrenceRulePayload {
  direction?: ScheduledDirection
  description?: string
  amount?: number
  currency?: 'BRL' | 'USD' | null
  frequency?: RecurrenceFrequency
  day_of_month?: number
  month?: number | null
  installment_total?: number | null
  installment_paid?: number | null
  start_date?: string
  end_date?: string | null
  party_id?: string | null
  category_id?: string | null
  expected_account_id?: string | null
  is_active?: boolean
  notes?: string | null
}

export interface RuleWriteOut {
  rule: RecurrenceRuleOut
  created_count: number
  dropped_count: number
}

export interface ScheduledCreatePayload {
  direction: ScheduledDirection
  description: string
  amount: number
  currency?: 'BRL' | 'USD' | null
  due_date: string
  party_id?: string | null
  category_id?: string | null
  expected_account_id?: string | null
  notes?: string | null
}

export interface ScheduledUpdatePayload {
  description?: string
  amount?: number
  currency?: 'BRL' | 'USD' | null
  party_id?: string | null
  category_id?: string | null
  expected_account_id?: string | null
  notes?: string | null
}

export interface ScheduledFilters {
  from?: string
  to?: string
  status?: ScheduledStatus[]
  direction?: ScheduledDirection
  recurrence_rule_id?: string
  overdue?: boolean
}

export interface ForecastAccountOut {
  account_id: string
  account_name: string
  currency: 'BRL' | 'USD'
  payable: number
  receivable: number
  net: number
}

export interface ForecastMonthOut {
  month: string
  count: number
  payable: MoneyPair
  receivable: MoneyPair
  net: MoneyPair
  by_account: ForecastAccountOut[]
}

export interface ForecastInvoiceOut {
  invoice_id: string
  card_id: string
  card_name: string
  due_date: string
  close_date: string
  status: string
  amount: number
  currency: 'BRL' | 'USD'
  label: string
}

export interface ForecastOut {
  months: ForecastMonthOut[]
  overdue: { count: number; payable: MoneyPair; receivable: MoneyPair }
  fx_rate: number | null
  // faturas de cartão não pagas na janela (spec 72, 2026-11-02) — já somadas em "a pagar"
  card_invoices?: ForecastInvoiceOut[]
}

function scheduledQuery(f: ScheduledFilters): string {
  const qs = new URLSearchParams()
  if (f.from) qs.set('from', f.from)
  if (f.to) qs.set('to', f.to)
  f.status?.forEach(s => qs.append('status', s))
  if (f.direction) qs.set('direction', f.direction)
  if (f.recurrence_rule_id) qs.set('recurrence_rule_id', f.recurrence_rule_id)
  if (f.overdue !== undefined) qs.set('overdue', String(f.overdue))
  const s = qs.toString()
  return s ? `?${s}` : ''
}

export interface InvoiceOut {
  id: string
  workspace_id: string
  credit_card_account_id: string
  credit_card_name: string
  close_date: string
  due_date: string
  total_amount: number | null
  iof_total: number | null
  currency: 'BRL' | 'USD'
  status: 'OPEN' | 'CLOSED' | 'PAID'
  paid_at: string | null
  notes: string | null
  /** Soma (positiva) das tx da fatura; null sem tx. CLOSED com valor
   * diferente de total_amount = lançamento entrou depois do fechamento. */
  tx_total?: number | null
}

export type AssetClass =
  | 'STOCK'
  | 'REIT'
  | 'ETF'
  | 'FIXED_INCOME'
  | 'FUND'
  | 'CRYPTO'
  | 'REAL_ESTATE'
  | 'VEHICLE'
  | 'CASH'
  | 'FGTS'
  | 'PRIVATE_PENSION'
  | 'OPTION'

export type OptionType = 'CALL' | 'PUT'

export type FixedIncomeIndexer = 'CDI' | 'IPCA' | 'SELIC' | 'PREFIXED' | 'USD'

export interface FixedIncomeDetails {
  issuer: string
  issue_date: string | null
  maturity_date: string
  indexer: FixedIncomeIndexer
  rate: number
  face_value: number | null
}

export interface PhysicalDetails {
  address: string | null
  city: string | null
  state: string | null
  country: string | null
  area_m2: number | null
  registration_number: string | null
  make: string | null
  model: string | null
  year: number | null
  license_plate: string | null
  chassis: string | null
}

export type ExternalSource = 'NOTION' | 'B3' | 'BROKER_NOTE' | 'MANUAL_CSV'

export type PriceSource =
  | 'BRAPI'
  | 'FINNHUB'
  | 'COINBASE'
  | 'TESOURO'
  | 'MANUAL'

export type PriceTier = 'FRESH' | 'STALE' | 'OLD' | 'UNKNOWN'

export interface AssetOut {
  id: string
  workspace_id: string
  workspace_name: string | null
  account_id: string
  account_name: string
  financial_institution_id: string
  financial_institution_name: string
  asset_class: AssetClass
  country: string
  name: string
  ticker: string | null
  cnpj: string | null
  currency: 'BRL' | 'USD'
  current_price: number | null
  price_updated_at: string | null
  price_source: PriceSource | null
  price_tier: PriceTier
  notes: string | null
  external_id: string | null
  external_source: ExternalSource | null
  is_active: boolean
  /** Option-specific fields (Spec 17). Null for non-OPTION assets. */
  underlying_id?: string | null
  option_type?: OptionType | null
  strike_price?: number | null
  expiration_date?: string | null
  contract_size?: number | null
  created_at: string
  updated_at: string
  details: FixedIncomeDetails | PhysicalDetails | null
  /** Spec 80 — ativo CASH espelho de conta corrente. */
  linked_account_id?: string | null
}

/** Spec 81 — PATCH parcial: só os campos presentes mudam; null explícito limpa. */
export interface AssetPatchRequest {
  asset_class?: AssetClass
  account_id?: string
  country?: string
  name?: string
  currency?: 'BRL' | 'USD'
  ticker?: string | null
  cnpj?: string | null
  notes?: string | null
  details?: Record<string, unknown> | null
  linked_account_id?: string | null
}

export interface AssetRequest {
  asset_class: AssetClass
  account_id: string
  country: string
  name: string
  currency: 'BRL' | 'USD'
  ticker?: string | null
  cnpj?: string | null
  current_price?: number | null
  notes?: string | null
  external_id?: string | null
  external_source?: ExternalSource | null
  workspace_id?: string | null
  details?: Record<string, unknown> | null
}

export interface WorkspaceOut {
  id: string
  name: string
}

export interface AuditLogOut {
  id: string
  user_email: string
  action: string
  resource_type: string | null
  resource_id: string | null
  details: string | null
  created_at: string
}

export interface AuditPage {
  items: AuditLogOut[]
  total: number
  page: number
  pages: number
}

export type AssetMovementType =
  | 'BUY'
  | 'SELL'
  | 'COME_COTAS'
  | 'BONUS'
  | 'SUBSCRIPTION'
  | 'FULL_REDEMPTION'
  | 'SELL_OPEN'
  | 'BUY_TO_OPEN'
  | 'BUY_TO_CLOSE'
  | 'SELL_TO_CLOSE'
  | 'EXERCISED'
  | 'EXPIRED'

export const ASSET_MOVEMENT_TYPE_LABELS: Record<AssetMovementType, string> = {
  BUY: 'Compra',
  SELL: 'Venda',
  COME_COTAS: 'Come-cotas',
  BONUS: 'Bonificação',
  SUBSCRIPTION: 'Subscrição',
  FULL_REDEMPTION: 'Resgate Total',
  SELL_OPEN: 'Venda pra abrir',
  BUY_TO_OPEN: 'Compra pra abrir',
  BUY_TO_CLOSE: 'Compra pra fechar',
  SELL_TO_CLOSE: 'Venda pra fechar',
  EXERCISED: 'Exercida',
  EXPIRED: 'Vencida (pó)',
}

export interface AssetMovementOut {
  id: string
  workspace_id: string
  asset_id: string
  asset_name: string
  asset_ticker: string | null
  type: AssetMovementType
  type_label: string
  event_date: string
  settlement_date: string | null
  quantity: number | null
  unit_price: number | null
  gross_amount: number | null
  fee: number | null
  tax: number | null
  net_amount: number
  currency: 'BRL' | 'USD'
  fx_rate: number
  notes: string | null
  external_id: string | null
  external_source: ExternalSource | null
  nota_negociacao_number: string | null
  is_active: boolean
  created_at: string
  updated_at: string
  // Spec 83 — despesa/receita paga/recebida com este lançamento
  linked_transaction_id?: string | null
  linked_transaction_description?: string | null
  linked_transaction_category_name?: string | null
  linked_transaction_amount?: number | null
}

export interface AssetMovementListPage {
  items: AssetMovementOut[]
  total: number
  page: number
  page_size: number
}

export interface AssetMovementRequest {
  asset_id: string
  type: AssetMovementType
  event_date: string
  settlement_date?: string | null
  quantity?: number | null
  unit_price?: number | null
  gross_amount?: number | null
  fee?: number | null
  tax?: number | null
  net_amount?: number | null
  currency?: 'BRL' | 'USD' | null
  fx_rate?: number | null
  notes?: string | null
  external_id?: string | null
  external_source?: ExternalSource | null
  nota_negociacao_number?: string | null
  workspace_id?: string | null
  /** Spec 83 — "Foi uma despesa / receita" (SELL/BUY). */
  linked_transaction?: { description: string; category_id?: string | null; party_id?: string | null } | null
}

export type DistributionType = 'DIVIDEND' | 'INTEREST' | 'JCP' | 'SECURITIES_LENDING'

export const DISTRIBUTION_TYPE_LABELS: Record<DistributionType, string> = {
  DIVIDEND: 'Dividendo',
  INTEREST: 'Juros / Cupom',
  JCP: 'JCP',
  SECURITIES_LENDING: 'Aluguel',
}

export interface DistributionOut {
  id: string
  workspace_id: string
  financial_institution_id: string
  financial_institution_name: string
  asset_id: string | null
  asset_name: string | null
  asset_ticker: string | null
  type: DistributionType
  type_label: string
  event_date: string
  gross_amount: number
  tax: number | null
  net_amount: number
  currency: 'BRL' | 'USD'
  fx_rate: number
  notes: string | null
  external_id: string | null
  external_source: ExternalSource | null
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface SyntheticPremiumOut {
  id: string                    // 'synthetic:<movement_id>'
  movement_id: string
  workspace_id: string
  financial_institution_id: string | null
  financial_institution_name: string | null
  asset_id: string | null       // underlying do option (não o option em si)
  underlying_ticker: string | null
  option_asset_id: string
  option_ticker: string | null
  type: 'OPTION_PREMIUM'
  type_label: string            // 'Prêmio sintético'
  side: 'SELL_OPEN' | 'BUY_TO_CLOSE'
  event_date: string
  gross_amount: number
  net_amount: number
  currency: 'BRL' | 'USD'
  fx_rate: number
}

export interface DistributionListPage {
  items: DistributionOut[]
  synthetic_premiums?: SyntheticPremiumOut[]
  total: number
  page: number
  page_size: number
}

// ── Spec 30 — proventos chart ────────────────────────────────────────────────

export type ChartPeriod = '12m' | '24m' | 'ytd'
export type ChartBreakdown = 'klass' | 'country' | 'fi' | 'type' | 'total'
export type ChartCurrency = 'BRL' | 'USD'

export interface ChartSegmentOut {
  key: string
  label: string
  color: string
  value: number | null
}

export interface ChartRowOut {
  ym: string
  total: number
  segments: ChartSegmentOut[]
}

export interface ChartTotalsOut {
  sum: number
  monthly_avg: number
  max: number
}

export interface ChartDataOut {
  rows: ChartRowOut[]
  legend: ChartSegmentOut[]
  totals: ChartTotalsOut
  currency: ChartCurrency
}

export interface DistributionRequest {
  financial_institution_id: string
  asset_id?: string | null
  type: DistributionType
  event_date: string
  gross_amount: number
  tax?: number | null
  net_amount?: number | null
  currency?: 'BRL' | 'USD' | null
  fx_rate?: number | null
  notes?: string | null
  external_id?: string | null
  external_source?: ExternalSource | null
  workspace_id?: string | null
}

// Spec 46 — Asset price history (V1 derived from snapshots).
export type AssetPriceHistoryPeriod = '6m' | '12m' | '24m' | 'all'

export interface AssetPriceHistoryAdjustment {
  event_date: string
  event_type: 'SPLIT' | 'GROUPING'
  ratio: string
}

export interface AssetPriceHistoryPoint {
  date: string         // YYYY-MM-DD
  unit_price: string   // Decimal as string — ajustado por eventos posteriores
  /** Preço bruto do fechamento (o que estava no extrato). */
  unit_price_raw?: string
}

export interface AssetPriceHistoryOut {
  asset_id: string
  currency: 'BRL' | 'USD'
  period: AssetPriceHistoryPeriod
  points: AssetPriceHistoryPoint[]
  /** Desdobramentos/agrupamentos aplicados à série (vazio = bruta). */
  adjustments?: AssetPriceHistoryAdjustment[]
}

// Spec 50 — Asset snapshot history (closings table + chart).
export interface AssetSnapshotHistoryItem {
  period_end_date: string         // YYYY-MM-DD
  quantity: string
  unit_price: string | null
  market_value_native: string | null
  market_value_brl: string | null
  market_value_usd: string | null
  total_invested_brl: string | null
  fx_rate_usd_brl: string | null
}

// ── Spec 81 — rentabilidade mês a mês por ativo ─────────────────────────────
export type AssetReturnNullReason = 'FIRST_CLOSING' | 'GAP' | 'ZERO_START' | 'MISSING_MV' | 'OPTION'

export interface AssetPerformanceRow {
  period_end_date: string
  quantity: string
  unit_price: string | null
  market_value_native: string | null
  market_value_brl: string | null
  market_value_usd: string | null
  total_invested_brl: string | null
  fx_rate_usd_brl: string | null
  pnl_brl: string | null
  pnl_pct: number | null
  contributions_native: string
  withdrawals_native: string
  contributions_brl: string
  withdrawals_brl: string
  income_native: string
  income_brl: string
  return_pct: number | null
  return_brl_pct: number | null
  return_null_reason: AssetReturnNullReason | null
}

export interface AssetPerformanceSummary {
  as_of: string | null
  return_12m_pct: number | null
  return_12m_brl_pct: number | null
  return_ytd_pct: number | null
  return_ytd_brl_pct: number | null
  since_inception_pct: number | null
  since_inception_brl_pct: number | null
  months_in_12m: number
  months_in_ytd: number
  income_12m_native: string
  income_12m_brl: string
}

export interface AssetPerformanceOut {
  asset_id: string
  currency: string
  is_value_mode: boolean
  items: AssetPerformanceRow[]   // cronológica desc
  summary: AssetPerformanceSummary
}

export interface AssetSnapshotHistoryOut {
  asset_id: string
  currency: 'BRL' | 'USD'
  items: AssetSnapshotHistoryItem[]   // cronológica desc
}

// Spec 51 Bloco 3 — entrada do painel "Divergências aceitas".
export interface DriftEntryOut {
  asset_id: string
  asset_name: string | null
  asset_ticker: string | null
  trigger_event_type: string
  trigger_event_id: string
  reason: string
  user_email: string
  created_at: string
}

// Spec 51 — Retroactive Event Reconciliation
export interface AffectedSnapshotOut {
  snapshot_id: string
  period_end_date: string         // YYYY-MM-DD
  ym: string                      // YYYY-MM
  status: 'IN_REVIEW' | 'CLOSED'
  has_item: boolean
  old_quantity: string
  new_quantity: string
  old_market_value_brl: string | null
  new_market_value_brl: string | null
  old_total_invested_brl: string | null
  new_total_invested_brl: string | null
  snapshot_total_value_brl: string
}

export interface PositionOut {
  asset_id: string
  // Spec 78 — em modo valor quantity_held e average_cost não têm semântica
  // (a posição é o valor). Renderizar "—", nunca o número.
  is_value_mode: boolean
  quantity_held: number
  average_cost: number
  average_cost_brl: number
  total_invested_brl: number
  total_received_brl: number
  ttm_dividends_native: number
  currency: string
  current_price: number | null
  current_value: number | null
  current_value_brl: number | null
  variation: number | null
  rentabilidade: number | null
  dividend_yield: number | null
  yield_on_cost: number | null
}

export interface CustodianGroupOut {
  financial_institution: {
    id: string
    short_name: string
    long_name: string
    logo_slug: string | null
  }
  accounts: AccountOut[]
  assets: {
    id: string
    workspace_id: string
    name: string
    ticker: string | null
    asset_class: AssetClass
    currency: 'BRL' | 'USD'
  }[]
}

// ── Integration Credentials (sysadmin) ──────────────────────────────────────
export type IntegrationProvider = 'BCB' | 'BRAPI' | 'FINNHUB' | 'YFINANCE'
export type CredentialTestResult = 'UNTESTED' | 'SUCCESS' | 'FAILED'

export interface IntegrationCredentialOut {
  id: string
  provider: IntegrationProvider
  provider_label: string
  key_name: string
  label: string | null
  secret_preview: string
  is_active: boolean
  last_tested_at: string | null
  last_test_result: CredentialTestResult
  last_test_message: string | null
  created_at: string
  updated_at: string
}

export interface IntegrationCredentialRequest {
  provider: IntegrationProvider
  key_name: string
  label?: string | null
  secret_value: string
}

export interface IntegrationCredentialPatch {
  label?: string | null
  secret_value?: string | null
  is_active?: boolean | null
}

export interface ProviderCatalogEntry {
  provider: IntegrationProvider
  label: string
  requires_credentials: boolean
}

export interface TestResultOut {
  result: CredentialTestResult
  message: string
  tested_at: string
}

// ── PTAX ────────────────────────────────────────────────────────────────────
export interface PTAXRateOut {
  id: string
  date: string
  rate: string
  source: string
  fetched_at: string
}

export interface PTAXListOut {
  items: PTAXRateOut[]
  total: number
  page: number
  page_size: number
}

export interface PTAXStatusOut {
  total_rows: number
  last_date: string | null
  oldest_date: string | null
  last_fetched_at: string | null
}

export type PTAXSyncMode = 'incremental' | 'full'

export interface PTAXSyncResultOut {
  mode: PTAXSyncMode
  fetched_count: number
  inserted_count: number
  updated_count: number
  range_start: string
  range_end: string
  duration_ms: number
}

/** Spec 71 — upload multipart do extrato/fatura (dispara o job de extração). */
async function uploadImport(path: string, file: File): Promise<StatementImportOut> {
  const token = getToken()
  const form = new FormData()
  form.append('file', file, file.name)
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
  } catch {
    throw new Error('Não foi possível conectar ao servidor. Verifique se o backend está rodando.')
  }
  if (!res.ok) {
    let detail: string | null = null
    try {
      const body = await res.json() as { detail?: unknown }
      detail = typeof body?.detail === 'string' ? body.detail : null
    } catch { /* not JSON */ }
    throw new Error(detail ?? `HTTP ${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<StatementImportOut>
}

export const api = {
  login: (email: string, password: string, remember_me = false) =>
    request<{ access_token: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, remember_me }),
    }),

  me: () => request<UserOut>('/users/me'),

  updateMe: (name: string) =>
    request<UserOut>('/users/me', { method: 'PUT', body: JSON.stringify({ name }) }),

  changePassword: (current_password: string, new_password: string) =>
    request<void>('/users/me/password', {
      method: 'PUT',
      body: JSON.stringify({ current_password, new_password }),
    }),

  listUsers: () => request<UserOut[]>('/users'),

  inviteUser: (data: { email: string; name?: string; password: string; role: string }) =>
    request<UserOut>('/users/invite', { method: 'POST', body: JSON.stringify(data) }),

  changeRole: (userId: string, role: string) =>
    request<UserOut>(`/users/${userId}/role`, { method: 'PUT', body: JSON.stringify({ role }) }),

  deactivateUser: (userId: string) =>
    request<UserOut>(`/users/${userId}/deactivate`, { method: 'PUT' }),

  updateUserName: (userId: string, name: string) =>
    request<UserOut>(`/users/${userId}/name`, { method: 'PUT', body: JSON.stringify({ name }) }),

  listAudit: (page = 1, action?: string) => {
    const params = new URLSearchParams({ page: String(page), limit: '50' })
    if (action) params.set('action', action)
    return request<AuditPage>(`/audit?${params}`)
  },

  listFinancialInstitutions: () =>
    request<FinancialInstitutionOut[]>('/financial-institutions'),

  listFinancialInstitutionLogos: () =>
    request<FinancialInstitutionLogoOut[]>('/financial-institutions/logos'),

  createFinancialInstitution: (data: { long_name: string; short_name: string; logo_slug?: string | null; brand_color?: string | null }) =>
    request<FinancialInstitutionOut>('/financial-institutions', { method: 'POST', body: JSON.stringify(data) }),

  updateFinancialInstitution: (id: string, data: { long_name: string; short_name: string; logo_slug?: string | null; brand_color?: string | null }) =>
    request<FinancialInstitutionOut>(`/financial-institutions/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  uploadFinancialInstitutionLogo: async (id: string, file: File): Promise<FinancialInstitutionOut> => {
    const token = getToken()
    const form = new FormData()
    form.append('file', file, file.name)
    const res = await fetch(`${BASE}/financial-institutions/${id}/logo`, {
      method: 'POST',
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
    if (!res.ok) {
      let detail: string | null = null
      try {
        const body = await res.json() as { detail?: string }
        detail = body?.detail ?? null
      } catch { /* not JSON */ }
      throw new Error(detail ?? `HTTP ${res.status} ${res.statusText}`)
    }
    return res.json() as Promise<FinancialInstitutionOut>
  },

  deleteFinancialInstitutionLogo: (id: string) =>
    request<FinancialInstitutionOut>(`/financial-institutions/${id}/logo`, { method: 'DELETE' }),

  deactivateFinancialInstitution: (id: string) =>
    request<FinancialInstitutionOut>(`/financial-institutions/${id}/deactivate`, { method: 'PUT' }),

  listAccounts: (workspace_id?: string) =>
    request<AccountOut[]>(`/accounts${workspace_id ? `?workspace_id=${encodeURIComponent(workspace_id)}` : ''}`),
  getAccount: (id: string) => request<AccountDetailOut>(`/accounts/${id}`),
  accountBalanceCheck: (id: string) => request<BalanceCheckRow[]>(`/accounts/${id}/balance-check`),
  updateBalanceSource: (id: string, balance_from_ledger: boolean) =>
    request<AccountDetailOut>(`/accounts/${id}/balance-source`, { method: 'PATCH', body: JSON.stringify({ balance_from_ledger }) }),
  updateOpeningBalance: (id: string, data: { opening_balance: number | null; opening_balance_date: string | null }) =>
    request<AccountDetailOut>(`/accounts/${id}/opening-balance`, { method: 'PATCH', body: JSON.stringify(data) }),
  setLinkedAsset: (id: string, asset_id: string | null) =>
    request<AccountDetailOut>(`/accounts/${id}/linked-asset`, { method: 'PUT', body: JSON.stringify({ asset_id }) }),

  createAccount: (data: {
    name: string
    account_type: string
    financial_institution_id: string
    currency: string
    opening_balance?: number | null
    account_info?: string | null
  }) => request<AccountOut>('/accounts', { method: 'POST', body: JSON.stringify(data) }),

  updateAccount: (id: string, data: {
    name: string
    account_type: string
    financial_institution_id: string
    currency: string
    opening_balance?: number | null
    account_info?: string | null
  }) => request<AccountOut>(`/accounts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  deactivateAccount: (id: string) =>
    request<AccountOut>(`/accounts/${id}/deactivate`, { method: 'PUT' }),

  // ── Spec 68 — registry (categories / parties / tags) ──────────────────────

  listCategories: (params?: { include_inactive?: boolean }) => {
    const qs = params?.include_inactive ? '?include_inactive=true' : ''
    return request<CategoryOut[]>(`/categories${qs}`)
  },
  createCategory: (data: { name: string; parent_id?: string | null; kind?: string | null; color?: string | null }) =>
    request<CategoryOut>('/categories', { method: 'POST', body: JSON.stringify(data) }),
  updateCategory: (id: string, data: { name?: string; color?: string | null; kind?: string | null }) =>
    request<CategoryOut>(`/categories/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deactivateCategory: (id: string) =>
    request<CategoryOut>(`/categories/${id}/deactivate`, { method: 'PUT' }),

  listParties: (params?: { search?: string; include_inactive?: boolean }) => {
    const qs = new URLSearchParams()
    if (params?.search) qs.set('search', params.search)
    if (params?.include_inactive) qs.set('include_inactive', 'true')
    const s = qs.toString()
    return request<PartyOut[]>(`/parties${s ? `?${s}` : ''}`)
  },
  createParty: (data: { name: string; kind?: string; notes?: string | null }) =>
    request<PartyOut>('/parties', { method: 'POST', body: JSON.stringify(data) }),
  updateParty: (id: string, data: { name: string; kind: string; notes?: string | null }) =>
    request<PartyOut>(`/parties/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deactivateParty: (id: string) =>
    request<PartyOut>(`/parties/${id}/deactivate`, { method: 'PUT' }),
  mergeParty: (survivorId: string, sourcePartyId: string) =>
    request<PartyOut>(`/parties/${survivorId}/merge`, { method: 'POST', body: JSON.stringify({ source_party_id: sourcePartyId }) }),

  // ── Spec 69 — credit cards & invoices ─────────────────────────────────────

  listCreditCards: (params?: { include_inactive?: boolean }) => {
    const qs = params?.include_inactive ? '?include_inactive=true' : ''
    return request<CreditCardOut[]>(`/credit-cards${qs}`)
  },
  createCreditCard: (data: CreditCardPayload) =>
    request<CreditCardOut>('/credit-cards', { method: 'POST', body: JSON.stringify(data) }),
  updateCreditCard: (id: string, data: CreditCardPayload) =>
    request<CreditCardOut>(`/credit-cards/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deactivateCreditCard: (id: string) =>
    request<CreditCardOut>(`/credit-cards/${id}/deactivate`, { method: 'PUT' }),
  listCardInvoices: (cardId: string) => request<InvoiceOut[]>(`/credit-cards/${cardId}/invoices`),
  createInvoice: (cardId: string, data: { close_date: string; due_date: string; total_amount?: number | null }) =>
    request<InvoiceOut>(`/credit-cards/${cardId}/invoices`, { method: 'POST', body: JSON.stringify(data) }),
  listInvoices: (params?: { status?: string; card_id?: string }) => {
    const qs = new URLSearchParams()
    if (params?.status) qs.set('status', params.status)
    if (params?.card_id) qs.set('card_id', params.card_id)
    const s = qs.toString()
    return request<InvoiceOut[]>(`/invoices${s ? `?${s}` : ''}`)
  },
  closeInvoice: (id: string, total_amount?: number | null) =>
    request<InvoiceOut>(`/invoices/${id}/close`, { method: 'POST', body: JSON.stringify({ total_amount }) }),

  payInvoice: (id: string, data: InvoicePayPayload) =>
    request<InvoiceOut>(`/invoices/${id}/pay`, { method: 'POST', body: JSON.stringify(data) }),

  // ── Spec 70 — transactions ─────────────────────────────────────────────────
  listTransactions: (f: TransactionFilters = {}) =>
    request<TransactionListOut>(`/transactions${txQuery({ page_size: 500, ...f })}`),
  transactionSummary: (f: TransactionFilters = {}) =>
    request<TransactionSummaryOut>(`/transactions/summary${txQuery(f)}`),

  // ── Spec 74 — despesas ─────────────────────────────────────────────────────
  expensesSummary: () => request<ExpenseSummaryOut>('/expenses/summary'),
  createTransaction: (data: TransactionCreatePayload) =>
    request<TransactionOut[]>('/transactions', { method: 'POST', body: JSON.stringify(data) }),
  updateTransaction: (id: string, data: TransactionUpdatePayload) =>
    request<TransactionOut[]>(`/transactions/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteTransaction: (id: string, cascade = false) =>
    request<void>(`/transactions/${id}${cascade ? '?cascade=true' : ''}`, { method: 'DELETE' }),
  createTransfer: (data: TransferPayload) =>
    request<TransactionOut[]>('/transactions/transfer', { method: 'POST', body: JSON.stringify(data) }),
  createAssetPayment: (data: AssetPaymentPayload) =>
    request<TransactionOut>('/transactions/asset-payment', { method: 'POST', body: JSON.stringify(data) }),

  // ── Spec 72 — contas a pagar/receber ───────────────────────────────────────
  listScheduled: (f: ScheduledFilters = {}) =>
    request<ScheduledTransactionOut[]>(`/scheduled-transactions${scheduledQuery(f)}`),
  scheduledForecast: (months = 3) =>
    request<ForecastOut>(`/scheduled-transactions/forecast?months=${months}`),
  createScheduled: (data: ScheduledCreatePayload) =>
    request<ScheduledTransactionOut>('/scheduled-transactions', { method: 'POST', body: JSON.stringify(data) }),
  updateScheduled: (id: string, data: ScheduledUpdatePayload) =>
    request<ScheduledTransactionOut>(`/scheduled-transactions/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteScheduled: (id: string) =>
    request<void>(`/scheduled-transactions/${id}`, { method: 'DELETE' }),
  payScheduled: (id: string, data: { paid_at: string; transaction_id?: string | null }) =>
    request<ScheduledTransactionOut>(`/scheduled-transactions/${id}/pay`, { method: 'POST', body: JSON.stringify(data) }),
  postponeScheduled: (id: string, due_date: string) =>
    request<ScheduledTransactionOut>(`/scheduled-transactions/${id}/postpone`, { method: 'POST', body: JSON.stringify({ due_date }) }),
  cancelScheduled: (id: string) =>
    request<ScheduledTransactionOut>(`/scheduled-transactions/${id}/cancel`, { method: 'POST' }),
  unpayScheduled: (id: string) =>
    request<ScheduledTransactionOut>(`/scheduled-transactions/${id}/unpay`, { method: 'POST' }),
  scheduledCandidates: (id: string) =>
    request<TransactionOut[]>(`/scheduled-transactions/${id}/candidate-transactions`),
  listRecurrenceRules: () => request<RecurrenceRuleOut[]>('/recurrence-rules'),
  createRecurrenceRule: (data: RecurrenceRulePayload) =>
    request<RuleWriteOut>('/recurrence-rules', { method: 'POST', body: JSON.stringify(data) }),
  updateRecurrenceRule: (id: string, data: RecurrenceRulePayload) =>
    request<RuleWriteOut>(`/recurrence-rules/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteRecurrenceRule: (id: string) =>
    request<void>(`/recurrence-rules/${id}`, { method: 'DELETE' }),

  listTags: () => request<TagOut[]>('/tags'),
  createTag: (name: string) => request<TagOut>('/tags', { method: 'POST', body: JSON.stringify({ name }) }),
  renameTag: (id: string, name: string) => request<TagOut>(`/tags/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  deleteTag: (id: string) => request<void>(`/tags/${id}`, { method: 'DELETE' }),

  listWorkspaces: () => request<WorkspaceOut[]>('/workspaces'),

  listAssets: (params?: { workspace_id?: string; asset_class?: AssetClass; include_inactive?: boolean; search?: string }) => {
    const qs = new URLSearchParams()
    if (params?.workspace_id) qs.set('workspace_id', params.workspace_id)
    if (params?.asset_class) qs.set('asset_class', params.asset_class)
    if (params?.include_inactive) qs.set('include_inactive', 'true')
    if (params?.search) qs.set('search', params.search)
    const suffix = qs.toString()
    return request<AssetOut[]>(`/assets${suffix ? `?${suffix}` : ''}`)
  },

  getAsset: (id: string) => request<AssetOut>(`/assets/${id}`),

  createAsset: (data: AssetRequest) =>
    request<AssetOut>('/assets', { method: 'POST', body: JSON.stringify(data) }),

  patchAsset: (id: string, data: AssetPatchRequest) =>
    request<AssetOut>(`/assets/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  updateAsset: (id: string, data: AssetRequest) =>
    request<AssetOut>(`/assets/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  deactivateAsset: (id: string) =>
    request<AssetOut>(`/assets/${id}/deactivate`, { method: 'PUT' }),

  getAssetPosition: (id: string) =>
    request<PositionOut>(`/assets/${id}/position`),

  // Spec 46 — historical unit prices derived from snapshots.
  getAssetPriceHistory: (id: string, period: AssetPriceHistoryPeriod = '24m') =>
    request<AssetPriceHistoryOut>(`/assets/${id}/price-history?period=${period}`),
  getAssetPerformance: (id: string) =>
    request<AssetPerformanceOut>(`/assets/${id}/performance`),
  getAssetSnapshotHistory: (id: string) =>
    request<AssetSnapshotHistoryOut>(`/assets/${id}/snapshot-history`),

  listAssetMovementsForAsset: (id: string, params?: { page?: number; page_size?: number; include_inactive?: boolean }) => {
    const qs = new URLSearchParams()
    if (params?.page) qs.set('page', String(params.page))
    if (params?.page_size) qs.set('page_size', String(params.page_size))
    if (params?.include_inactive) qs.set('include_inactive', 'true')
    const suffix = qs.toString()
    return request<AssetMovementListPage>(`/assets/${id}/asset-movements${suffix ? `?${suffix}` : ''}`)
  },

  listAssetMovements: (params?: {
    asset_id?: string
    type?: AssetMovementType
    from?: string
    to?: string
    include_inactive?: boolean
    page?: number
    page_size?: number
    workspace_id?: string
  }) => {
    const qs = new URLSearchParams()
    if (params?.asset_id) qs.set('asset_id', params.asset_id)
    if (params?.type) qs.set('type', params.type)
    if (params?.from) qs.set('from', params.from)
    if (params?.to) qs.set('to', params.to)
    if (params?.include_inactive) qs.set('include_inactive', 'true')
    if (params?.page) qs.set('page', String(params.page))
    if (params?.page_size) qs.set('page_size', String(params.page_size))
    if (params?.workspace_id) qs.set('workspace_id', params.workspace_id)
    const suffix = qs.toString()
    return request<AssetMovementListPage>(`/asset-movements${suffix ? `?${suffix}` : ''}`)
  },

  getAssetMovement: (id: string) =>
    request<AssetMovementOut>(`/asset-movements/${id}`),

  createAssetMovement: (data: AssetMovementRequest) =>
    request<AssetMovementOut>('/asset-movements', { method: 'POST', body: JSON.stringify(data) }),

  updateAssetMovement: (id: string, data: AssetMovementRequest) =>
    request<AssetMovementOut>(`/asset-movements/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  deactivateAssetMovement: (id: string) =>
    request<AssetMovementOut>(`/asset-movements/${id}/deactivate`, { method: 'PUT' }),

  listDistributionsForAsset: (asset_id: string, params?: { page?: number; page_size?: number; include_inactive?: boolean; include_synthetic?: boolean }) => {
    const qs = new URLSearchParams({ asset_id })
    if (params?.page) qs.set('page', String(params.page))
    if (params?.page_size) qs.set('page_size', String(params.page_size))
    if (params?.include_inactive) qs.set('include_inactive', 'true')
    if (params?.include_synthetic) qs.set('include_synthetic', 'true')
    return request<DistributionListPage>(`/distributions?${qs}`)
  },

  listDistributions: (params?: {
    asset_id?: string
    financial_institution_id?: string
    type?: DistributionType
    from?: string
    to?: string
    include_inactive?: boolean
    include_synthetic?: boolean
    page?: number
    page_size?: number
    workspace_id?: string
  }) => {
    const qs = new URLSearchParams()
    if (params?.asset_id) qs.set('asset_id', params.asset_id)
    if (params?.financial_institution_id) qs.set('financial_institution_id', params.financial_institution_id)
    if (params?.type) qs.set('type', params.type)
    if (params?.from) qs.set('from', params.from)
    if (params?.to) qs.set('to', params.to)
    if (params?.include_inactive) qs.set('include_inactive', 'true')
    if (params?.include_synthetic) qs.set('include_synthetic', 'true')
    if (params?.page) qs.set('page', String(params.page))
    if (params?.page_size) qs.set('page_size', String(params.page_size))
    if (params?.workspace_id) qs.set('workspace_id', params.workspace_id)
    const suffix = qs.toString()
    return request<DistributionListPage>(`/distributions${suffix ? `?${suffix}` : ''}`)
  },

  createDistribution: (data: DistributionRequest) =>
    request<DistributionOut>('/distributions', { method: 'POST', body: JSON.stringify(data) }),

  updateDistribution: (id: string, data: DistributionRequest) =>
    request<DistributionOut>(`/distributions/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  deactivateDistribution: (id: string) =>
    request<DistributionOut>(`/distributions/${id}/deactivate`, { method: 'PUT' }),

  // ── Spec 30 — proventos chart ────────────────────────────────────────────
  getDistributionsChart: (params?: {
    period?: ChartPeriod
    breakdown?: ChartBreakdown
    currency?: ChartCurrency
    include_synthetic?: boolean
    workspace_id?: string
  }) => {
    const qs = new URLSearchParams()
    if (params?.period) qs.set('period', params.period)
    if (params?.breakdown) qs.set('breakdown', params.breakdown)
    if (params?.currency) qs.set('currency', params.currency)
    if (params?.include_synthetic !== undefined) qs.set('include_synthetic', String(params.include_synthetic))
    if (params?.workspace_id) qs.set('workspace_id', params.workspace_id)
    const suffix = qs.toString()
    return request<ChartDataOut>(`/distributions/chart${suffix ? `?${suffix}` : ''}`)
  },

  listAccountsByCustodian: (workspace_id?: string) => {
    const qs = workspace_id ? `?workspace_id=${workspace_id}` : ''
    return request<CustodianGroupOut[]>(`/accounts/by-custodian${qs}`)
  },

  // ── Integrations ──────────────────────────────────────────────────────────
  listIntegrationProviders: () =>
    request<ProviderCatalogEntry[]>('/sysadmin/integrations/providers'),

  listIntegrations: () =>
    request<IntegrationCredentialOut[]>('/sysadmin/integrations'),

  createIntegration: (data: IntegrationCredentialRequest) =>
    request<IntegrationCredentialOut>('/sysadmin/integrations', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateIntegration: (id: string, data: IntegrationCredentialPatch) =>
    request<IntegrationCredentialOut>(`/sysadmin/integrations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteIntegration: (id: string) =>
    request<void>(`/sysadmin/integrations/${id}`, { method: 'DELETE' }),

  testIntegration: (id: string) =>
    request<TestResultOut>(`/sysadmin/integrations/${id}/test`, { method: 'POST' }),

  // ── PTAX ──────────────────────────────────────────────────────────────────
  ptaxStatus: () => request<PTAXStatusOut>('/sysadmin/ptax/status'),

  listPtax: (page = 1, page_size = 50) =>
    request<PTAXListOut>(`/sysadmin/ptax?page=${page}&page_size=${page_size}`),

  syncPtax: (mode: PTAXSyncMode) =>
    request<PTAXSyncResultOut>('/sysadmin/ptax/sync', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  // ── PTAX (Spec 44 — workspace-accessible) ────────────────────────────────
  ptaxStatusWorkspace: () => request<PTAXStatusOut>('/ptax/status'),

  syncPtaxWorkspace: (mode: PTAXSyncMode) =>
    request<PTAXSyncResultOut>('/ptax/sync', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  // ── Price refresh (spec 12 + 23) ─────────────────────────────────────────
  refreshAssetPrice: (id: string) =>
    request<PriceRefreshOut>(`/assets/${id}/refresh-price`, { method: 'POST' }),

  // ── Manual price edit (spec 28) ──────────────────────────────────────────
  updateAssetPrice: (id: string, price: string, note?: string) =>
    request<ManualPriceOut>(`/assets/${id}/price`, {
      method: 'PATCH',
      body: JSON.stringify({ price, note: note ?? null }),
    }),

  refreshPrices: (body?: { source?: PriceSource; asset_ids?: string[] }) =>
    request<RefreshSummaryOut>('/prices/refresh', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),

  /** @deprecated use refreshPrices(). Sunset 2026-12-31. */
  refreshPricesBulk: (only_country?: 'BR' | 'US') => {
    const qs = only_country ? `?only_country=${only_country}` : ''
    return request<BulkRefreshSummaryOut>(`/assets/refresh-prices/bulk${qs}`, { method: 'POST' })
  },

  // ── Snapshots (spec 14 + 35) ─────────────────────────────────────────────
  listSnapshots: () => request<SnapshotOut[]>('/snapshots'),
  createSnapshot: (
    body:
      | { period_end_date: string; auto?: boolean }
      | { target_ym: string; auto?: boolean },
  ) =>
    request<SnapshotOut>('/snapshots', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listSnapshotItems: (snapshot_id: string) =>
    request<SnapshotItemOut[]>(`/snapshots/${snapshot_id}/items`),
  patchSnapshotItem: (
    snapshot_id: string,
    asset_id: string,
    body: {
      price: string
      value_mode?: 'unit' | 'total' | null
      quantity?: string | null
      note?: string | null
    },
  ) =>
    request<SnapshotItemOut>(`/snapshots/${snapshot_id}/items/${asset_id}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }),
  deleteSnapshotItem: (snapshot_id: string, asset_id: string) =>
    request<void>(`/snapshots/${snapshot_id}/items/${asset_id}`, { method: 'DELETE' }),
  syncSnapshotItems: (snapshot_id: string) =>
    request<{ items_added: number; pendencies_added: number }>(
      `/snapshots/${snapshot_id}/sync-items`, { method: 'POST' },
    ),
  previewAffectedSnapshots: (asset_id: string, event_date: string) =>
    request<AffectedSnapshotOut[]>(`/snapshots/affected-snapshots`, {
      method: 'POST', body: JSON.stringify({ asset_id, event_date }),
    }),
  recomputeSnapshotItem: (
    snapshot_id: string, asset_id: string,
    body: { trigger_event_type: string; trigger_event_id: string },
  ) =>
    request<SnapshotItemOut>(
      `/snapshots/${snapshot_id}/items/${asset_id}/recompute`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  skipRecomputeSnapshotItem: (
    snapshot_id: string, asset_id: string,
    body: { trigger_event_type: string; trigger_event_id: string; reason: string },
  ) =>
    request<void>(
      `/snapshots/${snapshot_id}/items/${asset_id}/skip-recompute`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  listSnapshotDrift: (snapshot_id: string) =>
    request<DriftEntryOut[]>(`/snapshots/${snapshot_id}/drift`),
  addSnapshotItem: (snapshot_id: string, asset_id: string) =>
    request<SnapshotItemOut>(`/snapshots/${snapshot_id}/items`, {
      method: 'POST', body: JSON.stringify({ asset_id }),
    }),
  listSnapshotPendencies: (snapshot_id: string) =>
    request<SnapshotPendencyOut[]>(`/snapshots/${snapshot_id}/pendencies`),
  confirmSnapshot: (snapshot_id: string) =>
    request<SnapshotOut>(`/snapshots/${snapshot_id}/confirm`, { method: 'POST' }),
  reopenSnapshot: (snapshot_id: string, reason: string) =>
    request<SnapshotOut>(`/snapshots/${snapshot_id}/reopen`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  resolveSnapshotPendency: (
    pendency_id: string,
    body: { new_price?: string; file_id?: string; note?: string },
  ) =>
    request<SnapshotPendencyOut>(`/snapshots/pendencies/${pendency_id}/resolve`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  retrySnapshotPendencyApi: (pendency_id: string) =>
    request<SnapshotPendencyOut>(`/snapshots/pendencies/${pendency_id}/retry-api`, {
      method: 'POST',
    }),

  // Spec 62 (removido pela spec 65): MoM anomaly detection frontend
  // methods deletados. Delta MoM agora renderizado inline via campo
  // `previous_mv_native` em SnapshotItemOut.

  // ── Options (spec 17) ────────────────────────────────────────────────────
  parseOption: (ticker: string, underlying_price?: number) => {
    const qs = new URLSearchParams({ ticker })
    if (underlying_price != null) qs.set('underlying_price', String(underlying_price))
    return request<ParsedOptionTicker>(`/options/parse?${qs}`)
  },
  createOption: (body: OptionCreateRequest) =>
    request<OptionOut>('/options', { method: 'POST', body: JSON.stringify(body) }),
  getOption: (id: string) => request<OptionOut>(`/options/${id}`),
  listOpenOptionsForUnderlying: (underlying_id: string) =>
    request<OpenOptionOut[]>(`/options/by-underlying/${underlying_id}`),
  exerciseOption: (id: string, exercise_date: string) =>
    request<OptionOut>(`/options/${id}/exercise`, {
      method: 'POST', body: JSON.stringify({ exercise_date }),
    }),
  expireOption: (id: string, expiration_date?: string) =>
    request<OptionOut>(`/options/${id}/expire`, {
      method: 'POST', body: JSON.stringify({ expiration_date: expiration_date ?? null }),
    }),
  closeOption: (id: string, body: {
    close_date: string; quantity: number; price_per_share: number;
    movement_type?: 'BUY_TO_CLOSE' | 'SELL_TO_CLOSE'; fee?: number; notes?: string;
  }) =>
    request<OptionOut>(`/options/${id}/close`, {
      method: 'POST', body: JSON.stringify(body),
    }),

  getPortfolio: (workspace_id?: string) => {
    const qs = workspace_id ? `?workspace_id=${encodeURIComponent(workspace_id)}` : ''
    return request<PortfolioOut>(`/portfolio${qs}`)
  },

  // ── Attachments (Spec 19) ────────────────────────────────────────────────
  listAttachments: (source_type: AttachmentSourceType, source_id: string) => {
    const qs = new URLSearchParams({ source_type, source_id })
    return request<AttachmentOut[]>(`/attachments?${qs}`)
  },
  uploadAttachment: async (
    source_type: AttachmentSourceType, source_id: string, file: File,
    slot?: { institution_id: string; purpose: 'positions' | 'income' },
  ): Promise<AttachmentOut> => {
    const token = getToken()
    const form = new FormData()
    form.append('source_type', source_type)
    form.append('source_id', source_id)
    if (slot) {
      form.append('institution_id', slot.institution_id)
      form.append('purpose', slot.purpose)
    }
    form.append('file', file, file.name)
    const res = await fetch(`${BASE}/attachments`, {
      method: 'POST',
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
    if (!res.ok) {
      let detail: string | null = null
      try {
        const body = await res.json() as { detail?: string }
        detail = body?.detail ?? null
      } catch { /* not JSON */ }
      throw new Error(detail ?? `HTTP ${res.status} ${res.statusText}`)
    }
    return res.json() as Promise<AttachmentOut>
  },
  /** Sem `source`, apaga o arquivo. Com `source` (spec 86), se o arquivo
   *  também está ligado a outro lugar, só remove o vínculo com este dono. */
  deleteAttachment: (id: string, source?: { source_type: AttachmentSourceType; source_id: string }) =>
    request<void>(
      `/attachments/${id}${source ? `?${new URLSearchParams(source)}` : ''}`,
      { method: 'DELETE' },
    ),

  // ── Files (Spec 86) ──────────────────────────────────────────────────────
  uploadFile: (file: File, opts?: UploadFileOptions) => uploadFileRequest(file, opts),
  listFiles: (params: ListFilesParams = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '' && v !== false) qs.set(k, String(v))
    }
    const q = qs.toString()
    return request<FileOut[]>(`/files${q ? `?${q}` : ''}`)
  },
  filesInboxCount: () => request<{ count: number }>('/files/inbox-count'),
  getFile: (id: string) => request<FileOut>(`/files/${id}`),
  patchFile: (id: string, body: { doc_type?: FileDocType | null; filename?: string }) =>
    request<FileOut>(`/files/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  classifyFile: (id: string) => request<FileOut>(`/files/${id}/classify`, { method: 'POST' }),
  fileTable: (id: string) =>
    request<{ sheets: { name: string; rows: string[][] }[]; truncated: boolean; text: string | null }>(`/files/${id}/table`),
  linkFile: (id: string, target: FileTarget) =>
    request<FileOut>(`/files/${id}/links`, {
      method: 'POST',
      body: JSON.stringify({
        target_type: target.type, target_id: target.id,
        institution_id: target.institution_id ?? null, purpose: target.purpose ?? null,
      }),
    }),
  unlinkFile: (id: string, linkId: string) =>
    request<FileOut>(`/files/${id}/links/${linkId}`, { method: 'DELETE' }),
  routeFile: (id: string, target: FileTarget, doc_type?: FileDocType | null) =>
    request<RouteFileOut>(`/files/${id}/route`, {
      method: 'POST',
      body: JSON.stringify({
        target_type: target.type, target_id: target.id,
        institution_id: target.institution_id ?? null, purpose: target.purpose ?? null,
        doc_type: doc_type ?? null,
      }),
    }),
  deleteFile: (id: string) => request<void>(`/files/${id}`, { method: 'DELETE' }),
  fileDependents: (id: string) => request<FileDependent[]>(`/files/${id}/dependents`),

  // ── Extractions (Spec 38) ─────────────────────────────────────────────
  createExtraction: (body: CreateExtractionBody) =>
    request<ExtractionJobOut>('/extractions', {
      method: 'POST', body: JSON.stringify(body),
    }),
  getExtraction: (id: string) =>
    request<ExtractionJobOut>(`/extractions/${id}`),
  confirmExtraction: (
    id: string,
    opts: {
      edited_payload?: Record<string, unknown> | null
      institution_short_name?: string | null
      manual_mappings?: Record<string, string> | null
      manual_prices?: Record<string, number> | null
      bank_decisions?: Record<string, BankImportDecision> | null
      // Soma das linhas ≠ totais por seção do extrato — user conferiu.
      acknowledge_integrity?: boolean
    } = {},
  ) =>
    request<ExtractionApplyResultOut>(`/extractions/${id}/confirm`, {
      method: 'POST',
      body: JSON.stringify({
        edited_payload: opts.edited_payload ?? null,
        institution_short_name: opts.institution_short_name ?? null,
        manual_mappings: opts.manual_mappings ?? null,
        manual_prices: opts.manual_prices ?? null,
        bank_decisions: opts.bank_decisions ?? null,
        acknowledge_integrity: opts.acknowledge_integrity ?? false,
      }),
    }),
  rejectExtraction: (id: string, reason?: string) =>
    request<ExtractionJobOut>(`/extractions/${id}/reject`, {
      method: 'POST', body: JSON.stringify({ reason: reason ?? null }),
    }),
  // Spec 57 follow-up — read-only classification preview for bulk jobs.
  previewExtraction: (
    id: string,
    opts: {
      institution_short_name?: string | null
      manual_mappings?: Record<string, string> | null
      manual_prices?: Record<string, number> | null
    } = {},
  ) =>
    request<ExtractionApplyResultOut>(`/extractions/${id}/preview`, {
      method: 'POST',
      body: JSON.stringify({
        institution_short_name: opts.institution_short_name ?? null,
        manual_mappings: opts.manual_mappings ?? null,
        manual_prices: opts.manual_prices ?? null,
      }),
    }),
  // Spec 71 — import de extrato (conta corrente) / fatura (cartão).
  importStatement: (account_id: string, file: File) =>
    uploadImport(`/accounts/${account_id}/statement-imports`, file),
  importInvoice: (card_id: string, file: File) =>
    uploadImport(`/credit-cards/${card_id}/invoice-imports`, file),
  listStatementImports: (account_id: string) =>
    request<StatementImportOut[]>(`/accounts/${account_id}/statement-imports`),
  listInvoiceImports: (card_id: string) =>
    request<StatementImportOut[]>(`/credit-cards/${card_id}/invoice-imports`),
  // Spec 48 — bulk extract for a snapshot.
  createBulkExtract: (snapshot_id: string, attachment_id: string) =>
    request<BulkExtractJobOut>(`/snapshots/${snapshot_id}/bulk-extract`, {
      method: 'POST', body: JSON.stringify({ attachment_id }),
    }),
  // Spec 58 — bulk extract scoped to a single FI.
  createBulkExtractForFI: (
    snapshot_id: string, fi_id: string, attachment_id: string,
  ) =>
    request<BulkExtractJobOut>(
      `/snapshots/${snapshot_id}/institutions/${fi_id}/bulk-extract`,
      { method: 'POST', body: JSON.stringify({ attachment_id }) },
    ),
  // Spec 58 Stage 4 — bulk income (proventos) scoped to a single FI.
  createBulkIncomeForFI: (
    snapshot_id: string, fi_id: string, attachment_id: string,
  ) =>
    request<BulkExtractJobOut>(
      `/snapshots/${snapshot_id}/institutions/${fi_id}/bulk-income`,
      { method: 'POST', body: JSON.stringify({ attachment_id }) },
    ),
  // Spec 49 — persistent attachments + per-attachment extraction status.
  listSnapshotAttachments: (snapshot_id: string) => {
    const qs = new URLSearchParams({
      source_type: 'snapshot',
      source_id: snapshot_id,
    })
    return request<AttachmentOut[]>(`/attachments?${qs}`)
  },
  listSnapshotExtractions: (snapshot_id: string) =>
    request<BulkExtractionJobSummary[]>(`/snapshots/${snapshot_id}/extractions`),
  // Etapa 2 do fechamento — custodiante "sem proventos este mês".
  listIncomeChecks: (snapshot_id: string) =>
    request<{ institution_id: string; status: string; created_at: string }[]>(`/snapshots/${snapshot_id}/income-checks`),
  setIncomeCheck: (snapshot_id: string, institution_id: string) =>
    request<{ institution_id: string; status: string; created_at: string }>(
      `/snapshots/${snapshot_id}/income-checks/${institution_id}`, { method: 'PUT' }),
  clearIncomeCheck: (snapshot_id: string, institution_id: string) =>
    request<void>(`/snapshots/${snapshot_id}/income-checks/${institution_id}`, { method: 'DELETE' }),

  // Spec 54 — público, sem auth. Banner usa pra detectar deploy novo.
  version: () => request<VersionInfo>('/version'),

  // Spec 61a — Target Allocation (Decision Support)
  getTargetAllocation: (workspaceId: string) =>
    request<TargetAllocationOut>(`/workspaces/${workspaceId}/target-allocation`),

  putTargetAllocation: (
    workspaceId: string,
    dimension: TargetDimension,
    entries: TargetEntryIn[],
  ) =>
    request<TargetAllocationOut>(`/workspaces/${workspaceId}/target-allocation`, {
      method: 'PUT',
      body: JSON.stringify({ dimension, entries }),
    }),

  // Spec 85 — ARCA
  getArcaSummary: (workspaceId: string) =>
    request<ArcaSummaryOut>(`/workspaces/${workspaceId}/arca/summary`),

  arcaContributionPlan: (workspaceId: string, amountBrl: string) =>
    request<ArcaPlanOut>(`/workspaces/${workspaceId}/arca/contribution-plan`, {
      method: 'POST',
      body: JSON.stringify({ amount_brl: amountBrl }),
    }),

  putArcaClassification: (workspaceId: string, items: ArcaClassificationItem[]) =>
    request<ArcaSummaryOut>(`/workspaces/${workspaceId}/arca/classification`, {
      method: 'PUT',
      body: JSON.stringify({ items }),
    }),

  // Spec 61b — Valuation Engine
  getValuation: (assetId: string) =>
    request<ValuationOut>(`/assets/${assetId}/valuation`),

  getFundamentals: (assetId: string) =>
    request<FundamentalsOut | null>(`/assets/${assetId}/fundamentals`),

  refreshFundamentals: (assetId: string) =>
    request<FundamentalsOut | null>(`/assets/${assetId}/fundamentals/refresh`, {
      method: 'POST',
    }),

  // Spec 61c — Markowitz portfolio optimizer
  optimizePortfolio: (body: OptimizeRequest) =>
    request<OptimizeOut>('/portfolio/optimize', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
}

// ── Spec 61c — Markowitz ───────────────────────────────────────────────
export interface OptimizeRequest {
  workspace_id?: string | null
  class_targets?: Record<string, string> | null
  asset_cap?: string
  country_caps?: Record<string, string>
  min_months?: number
  ledoit_wolf_alpha?: number
}

export interface FrontierPointOut {
  ret: number
  vol: number
}

export type TradeAction = 'BUY' | 'SELL' | 'HOLD'

export interface OptimalAllocationOut {
  asset_id: string
  ticker: string | null
  name: string
  asset_class: string
  country: string
  weight: number
  current_weight: number
  delta: number
  target_value_brl: number
  current_value_brl: number
  trade_action: TradeAction
  trade_value_brl: number
}

export interface ExcludedAssetOut {
  asset_id: string
  ticker: string | null
  name: string
  asset_class: string
  reason: string
  current_value_brl: number
}

export interface OptimizeOut {
  as_of: string | null
  n_assets: number
  n_excluded: number
  total_value_brl: number
  expected_return: number
  volatility: number
  frontier: FrontierPointOut[]
  optimal: OptimalAllocationOut[]
  excluded: ExcludedAssetOut[]
  binding_constraints: string[]
  warnings: string[]
}

export type TargetDimension = 'CLASS' | 'COUNTRY' | 'ARCA' | 'ARCA_SUB'

export interface TargetEntryIn {
  key: string
  target_pct: string // decimal serialized as string for precision
  min_pct?: string | null // spec 85 — só ARCA
  max_pct?: string | null
}

export interface TargetEntryOut {
  key: string
  target_pct: string
  min_pct?: string | null
  max_pct?: string | null
}

export interface TargetDimensionOut {
  dimension: TargetDimension
  entries: TargetEntryOut[]
  total: string
  is_valid: boolean
}

export interface TargetAllocationOut {
  workspace_id: string
  CLASS: TargetDimensionOut
  COUNTRY: TargetDimensionOut
  ARCA: TargetDimensionOut
  ARCA_SUB: TargetDimensionOut
}

// ── Spec 85 — ARCA ─────────────────────────────────────────────────────
export type ArcaLetter = 'EQUITY_BR' | 'REAL_ESTATE' | 'CASH' | 'GLOBAL'
export type ArcaCategory = ArcaLetter | 'OUT_OF_SCOPE'
export type ArcaSource = 'manual' | 'derived' | 'unmapped'
export type ArcaStatus = 'IN_BAND' | 'BELOW_BAND' | 'ABOVE_BAND' | 'NO_TARGET'

export interface ArcaAssetOut {
  asset_id: string
  ticker: string | null
  name: string
  asset_class: string
  country: string
  category: ArcaCategory | null
  subcategory: string | null
  derived_category: ArcaCategory | null
  derived_subcategory: string | null
  source: ArcaSource
  value_brl: string
  income_12m_brl: string
  derived_note?: string // por que a regra automática escolheu (spec 85)
  yield_12m?: number | null // renda recebida 12m ÷ valor atual
  dividend_yield?: number | null // DY dos fundamentos
}

export interface ArcaSubOut {
  key: string
  role: 'ATTACK' | 'DEFENSE'
  value_brl: string
  pct_of_letter: number
  pct_of_total: number
  target_pct_of_letter: string | null
  target_pct_of_total: string | null
  gap_brl: string | null
  income_12m_brl: string
  yield_12m: number | null
}

export interface ArcaLetterOut {
  key: ArcaLetter
  value_brl: string
  current_pct: number
  target_pct: string | null
  min_pct: string
  max_pct: string
  gap_brl: string | null
  status: ArcaStatus
  income_12m_brl: string
  yield_12m: number | null
  income_share: number
  income_forward_brl: string
  unclassified_sub_value_brl: string
  subcategories: ArcaSubOut[]
}

export interface ArcaSummaryOut {
  as_of: string | null
  total_brl: string
  out_of_scope_brl: string
  unmapped_brl: string
  unmapped_count: number
  income_12m_total_brl: string
  attack_pct: number
  defense_pct: number
  unknown_role_pct: number
  targets_configured: boolean
  letters: ArcaLetterOut[]
  assets: ArcaAssetOut[]
}

export interface ArcaPlanLetterOut {
  key: ArcaLetter
  current_brl: string
  amount_brl: string
  after_brl: string
  after_pct: number
  target_pct: string
  sell_suggestion_brl: string
  subcategories: { key: string; amount_brl: string }[]
}

export interface ArcaPlanOut {
  amount_brl: string
  total_after_brl: string
  letters: ArcaPlanLetterOut[]
}

export interface ArcaClassificationItem {
  asset_id: string
  category: ArcaCategory | null
  subcategory: string | null
}

// ── Spec 61b — Valuation ───────────────────────────────────────────────
export type Verdict = 'BUY' | 'HOLD' | 'SELL' | 'NA'

export interface ValuationMetricOut {
  name: string
  value: string | null
  unit: 'price' | 'ratio' | 'pct' | 'currency'
  interpretation: 'cheap' | 'fair' | 'expensive' | 'na'
}

export interface ValuationOut {
  asset_id: string
  asset_class: string
  currency: string
  verdict: Verdict
  verdict_reason: string
  metrics: ValuationMetricOut[]
  disqualifying: string[]
  fundamentals_as_of: string | null
  fundamentals_source: string | null
  is_stale: boolean
}

export interface FundamentalsOut {
  asset_id: string
  snapshot_date: string
  source: string
  pe: string | null
  pb: string | null
  eps: string | null
  bvps: string | null
  roe: string | null
  dividend_yield_12m: string | null
  dps_12m: string | null
  p_vp: string | null
  p_ffo: string | null
  payout_ratio: string | null
  earnings_growth_5y: string | null
  debt_ebitda: string | null
  net_margin: string | null
  ebitda_margin: string | null
  vacancy: string | null
  distribution_coverage: string | null
  expense_ratio: string | null
  aum: string | null
  ytm: string | null
  duration: string | null
}

export interface VersionInfo {
  version: string
  sha: string
  date: string
}

// ── Extractions (Spec 38) ────────────────────────────────────────────────────
export type ExtractionSourceHint =
  | 'BROKER_POSITION'
  | 'BROKER_INCOME'
  | 'B3_TRADE_NOTE'
  | 'FGTS_BALANCE'
  | 'SCREENSHOT_PRICE'
  | 'GENERIC'
  | 'BANK_STATEMENT'
  | 'CARD_INVOICE'

export type ExtractionStatus =
  | 'PENDING' | 'RUNNING' | 'EXTRACTED' | 'CONFIRMED' | 'REJECTED' | 'FAILED'

export interface CreateExtractionBody {
  attachment_id: string
  source_hint?: ExtractionSourceHint
  pendency_id?: string | null
  snapshot_id?: string | null
  asset_id?: string | null
}

export interface ExtractionJobOut {
  id: string
  workspace_id: string
  status: ExtractionStatus
  source_hint: ExtractionSourceHint
  attachment_id: string
  pendency_id: string | null
  snapshot_id: string | null
  snapshot_period_end_date?: string | null
  asset_id: string | null
  extracted_json: Record<string, unknown> | null
  confidence: number | null
  detected_hint: ExtractionSourceHint | null
  model: string | null
  prompt_version: string | null
  input_tokens: number | null
  output_tokens: number | null
  cost_usd: string | null
  error_message: string | null
  created_at: string
  started_at: string | null
  completed_at: string | null
  confirmed_at: string | null
}

export interface BulkApplyDetailOut {
  applied: Array<{
    pendency_id: string
    asset_id: string
    ticker: string | null
    asset_name: string
    currency: string | null
    institution_short_name: string | null
    new_price: string
    previous_price: string | null
  }>
  matched_no_pendency: Array<{
    asset_id: string
    ticker: string | null
    asset_name: string
    currency: string | null
    institution_short_name: string | null
    unit_price: string | null
    market_value?: string | null
  }>
  orphan: Array<{
    ticker: string
    unit_price: string | null
    // Total da linha (modo valor / renda fixa sem qty×preço no extrato).
    market_value?: string | null
    currency: string | null
  }>
  pendency_not_in_extract: Array<{
    pendency_id: string
    asset_id: string
    ticker: string | null
    asset_name: string
    currency: string | null
    institution_short_name: string | null
  }>
  // Spec 57 follow-up — asset matched but price_source is automated
  // (BRAPI/FINNHUB/...); UI shows in a collapsed informational bucket.
  auto_skipped: Array<{
    asset_id: string
    ticker: string | null
    asset_name: string
    currency: string | null
    institution_short_name: string | null
    price_source: string
    unit_price: string | null
  }>
  // Bug Avenue 2026-11-02 — soma das linhas por seção ≠ total mostrado no
  // extrato (linha faltando/inventada). Apply exige acknowledge_integrity.
  integrity_issues?: string[]
}

export interface ExtractionApplyResultOut {
  applied_count: number
  skipped_count: number
  errors: string[]
  bulk_detail: BulkApplyDetailOut | null
  // Spec 71 — preview (BankImportPreview) ou resultado do apply (BankImportResult).
  bank_import?: BankImportPreview | BankImportResult | null
}

// ── Spec 71 — import de extrato / fatura ────────────────────────────────────

export interface StatementImportOut {
  id: string
  status: ExtractionStatus
  source_hint: ExtractionSourceHint
  attachment_id: string
  filename: string | null
  checking_account_id: string | null
  credit_card_account_id: string | null
  statement_period_start: string | null
  statement_period_end: string | null
  line_count: number
  transaction_count: number
  error_message: string | null
  cost_usd: string | null
  created_at: string
  confirmed_at: string | null
  resumed: boolean
}

export type BankImportBucket = 'new' | 'duplicate' | 'invoice_payment' | 'scheduled' | 'blocked' | 'internal'
export type BankImportAction = 'import' | 'skip' | 'reconcile' | 'import_anyway' | 'pay' | 'settle' | 'link'

export interface BankImportTxRef {
  transaction_id: string | null
  event_date?: string
  description?: string
  amount?: string
  is_reconciled?: boolean
  extraction_job_id?: string | null
  reason?: 'fingerprint' | 'installment' | 'invoice_payment_tx' | 'in_file' | 'possible_duplicate'
}

export interface BankImportOccurrence {
  occurrence_id: string
  description: string
  due_date: string
  amount: string
  currency: string
  direction: string
  category_id: string | null
  party_id: string | null
  party_name?: string | null
  // regra MONTHLY/YEARLY: quitar com outro valor atualiza o previsto
  learns_amount?: boolean
  // matcher pontuado (2026-11-02)
  score?: number
  signals?: string[]
}

export interface BankImportRow {
  row_id: string
  index: number
  event_date: string
  original_date: string
  description: string
  amount: string
  currency: string
  installment_number: number | null
  installment_total: number | null
  is_invoice_payment: boolean
  counterparty?: string | null
  line_kind?: string | null
  // parcelas futuras que o apply gera (import de "3/12" → 4..12)
  future_installments?: { from: number; to: number; existing: number } | null
  // linha em outra moeda convertida (PTAX do dia ou cotação do documento)
  original?: {
    amount: string; currency: string; rate: string; rate_date: string
    // PTAX | PTAX_STALE | STATEMENT | BCB | CROSS | NONE (spec 84)
    rate_source: string
    merchant?: { amount: string; currency: string } | null
    cross?: Record<string, string> | null
  } | null
  // spec 84 — nota de linha não convertida ("660.000 CLP (destino)") e tipo da Wise
  note?: string | null
  wise_kind?: string | null
  bucket: BankImportBucket
  // chave de memória/grupo: contraparte ou descrição sem datas
  group_key?: string
  // categoria pré-selecionada (System 1 confiante ou a da conta a pagar)
  category_id?: string | null
  category_source?: 'system1' | 'occurrence' | null
  category_suggestion?: { category_id: string; path: string; confidence: number; reason: string; applied: boolean }
  actions: BankImportAction[]
  default_action: BankImportAction
  warning: string | null
  party: {
    mode: 'existing' | 'new' | 'none'
    party_id?: string
    party_name?: string
    new_party_name?: string
    alias?: string
    // spec 71 audit: fornecedor herdado da conta a pagar/receber no quitar
    from_occurrence?: boolean
    inactive_party_name?: string
    // de onde veio a sugestão: alias | iof | bank_fee | counterparty | pix_unknown
    source?: string
  }
  duplicate?: BankImportTxRef
  invoice_payment?: {
    kind: 'statement_debit' | 'card_payment_line'
    invoice_id: string | null
    card_name?: string | null
    close_date?: string
    due_date?: string
    total_amount?: string | null
    status?: string
    payment_account_id?: string | null
    payment_transaction?: BankImportTxRef
    // débito já lançado (extrato chegou antes da fatura) → ação "link"
    existing_debit?: BankImportTxRef
  }
  scheduled?: { occurrence_id: string; candidates: BankImportOccurrence[] }
}

export interface BankImportPreview {
  rows: BankImportRow[]
  invoice: {
    close_date: string
    due_date: string
    total_amount: string | null
    iof_total: string | null
    existing_invoice_id: string | null
    existing_status: string | null
    blocked: boolean
    /** Débito do pagamento desta fatura já no extrato — o apply vincula. */
    existing_payment?: { transaction_id: string; event_date: string; account_name: string | null; description: string } | null
  } | null
  overlaps: Array<{ job_id: string; start: string; end: string; duplicate_count: number }>
  warnings: string[]
  period: { start: string | null; end: string | null }
  counts: Partial<Record<BankImportBucket, number>>
}

export interface BankImportResult {
  created: number
  reconciled: number
  skipped: number
  paid_invoices: number
  settled: number
  amounts_learned?: number
  new_parties: number
  invoice_id: string | null
}

export interface BankImportDecision {
  action: BankImportAction
  category_id?: string | null
  party_id?: string | null
  new_party_name?: string | null
  no_party?: boolean
  occurrence_id?: string | null
  payment_account_id?: string | null
}

export interface BulkExtractJobOut {
  id: string
  status: ExtractionStatus
  extracted_json: Record<string, unknown> | null
  error_message: string | null
  // Spec 58 — present when job was scoped at creation.
  institution_id?: string | null
  institution_short_name?: string | null
  // 2026-07-04 — usado pra filtrar preview de BROKER_INCOME por período
  // (CSVs de proventos vêm com múltiplos meses).
  snapshot_period_end_date?: string | null
}

export interface BulkExtractionJobSummary {
  id: string
  attachment_id: string
  status: ExtractionStatus
  positions_count: number  // items count — positions[] or events[] depending on hint
  error_message: string | null
  created_at: string
  completed_at: string | null
  confirmed_at: string | null
  model: string | null
  input_tokens: number | null
  output_tokens: number | null
  cost_usd: string | null
  // Spec 58 — when set, job was scoped to this FI.
  institution_id: string | null
  institution_short_name: string | null
  // Spec 58 Stage 4 — 'BROKER_POSITION' or 'BROKER_INCOME' (et al).
  source_hint: ExtractionSourceHint
}

// ── Attachments (Spec 19) ────────────────────────────────────────────────────
export type AttachmentSourceType =
  | 'asset' | 'movement' | 'distribution' | 'snapshot' | 'snapshot_item' | 'transaction'
  | 'account' | 'credit_card_account'
export type AttachmentKind = 'image' | 'pdf' | 'csv' | 'other'

export interface AttachmentOut {
  id: string
  workspace_id: string
  source_type: AttachmentSourceType
  source_id: string
  kind: AttachmentKind
  filename: string
  mime_type: string
  size_bytes: number
  uploaded_at: string
  uploaded_by: string | null
  is_active: boolean
  // 2026-09-05 — slot de origem de anexos de SNAPSHOT (bloco por FI).
  institution_id?: string | null
  purpose?: 'positions' | 'income' | null
  // Spec 86 — vínculo (attachment_link) que trouxe o arquivo pra esta lista.
  link_id?: string | null
}

// ── Files (Spec 86) ──────────────────────────────────────────────────────────

export type FileDocType =
  | 'BROKER_POSITION' | 'BROKER_INCOME' | 'TRADE_NOTE' | 'BANK_STATEMENT'
  | 'CARD_INVOICE' | 'RECEIPT' | 'PAYSLIP' | 'PRICE_SCREENSHOT' | 'OTHER'

export interface FileTarget {
  type: AttachmentSourceType
  id: string
  institution_id?: string | null
  purpose?: 'positions' | 'income' | null
}

export interface UploadFileOptions {
  target?: FileTarget
  doc_type?: FileDocType
  workspace_id?: string
}

export interface ListFilesParams {
  inbox?: boolean
  doc_type?: FileDocType | ''
  institution_id?: string
  q?: string
  target_type?: AttachmentSourceType
  target_id?: string
  uploaded_from?: string  // YYYY-MM-DD
  uploaded_to?: string    // YYYY-MM-DD (inclusive)
  limit?: number
  offset?: number
}

export interface FileLinkOut {
  id: string
  target_type: AttachmentSourceType
  target_id: string
  institution_id: string | null
  purpose: 'positions' | 'income' | null
  label: string
  route: string | null
  created_at: string
}

export interface FileClassification {
  doc_type: FileDocType
  institution_id: string | null
  account_id: string | null
  credit_card_account_id: string | null
  period_start: string | null
  period_end: string | null
  confidence: number
  summary: string
  // por que esse tipo (ex.: histórico de arquivos da mesma instituição)
  reason?: string | null
}

export interface FileJobOut {
  id: string
  status: ExtractionStatus
  source_hint: string
  created_at: string | null
  snapshot_id: string | null
  checking_account_id: string | null
  credit_card_account_id: string | null
}

export interface FileOut {
  id: string
  workspace_id: string
  filename: string
  kind: AttachmentKind
  mime_type: string
  size_bytes: number
  uploaded_at: string
  uploaded_by: string | null
  doc_type: FileDocType | null
  classification: FileClassification | null
  classified_at: string | null
  in_inbox: boolean
  links: FileLinkOut[]
  jobs: FileJobOut[]
  duplicate?: boolean
  related_note?: string | null
}

export interface RouteFileOut {
  file: FileOut
  job_id: string | null
  job_status: ExtractionStatus | null
  next_route: string | null
}

export interface FileDependent {
  kind: string
  id: string
  label: string
  status: string | null
  snapshot_id?: string
  transactions?: number
  account_id?: string | null
  credit_card_account_id?: string | null
}

// ── Portfolio (Spec 20) ──────────────────────────────────────────────────────

export interface PortfolioClassBreakdown {
  asset_class: string
  value_brl: number
  pct: number
}

export interface PortfolioCountryBreakdown {
  country: string
  value_brl: number
  pct: number
}

export interface PortfolioCustodianBreakdown {
  fi_id: string
  fi_short: string
  fi_logo_slug: string | null
  value_brl: number
  pct: number
  asset_count: number
}

export interface PortfolioHolding {
  asset_id: string
  ticker: string | null
  name: string
  asset_class: string
  country: string
  fi_short: string
  fi_logo_slug: string | null
  value_brl: number
  pct: number
}

export interface PortfolioHistoryPoint {
  period_end: string
  total_brl: number
  by_class: Record<string, number>
}

export interface PortfolioOut {
  as_of: string | null
  source: 'snapshot' | 'live' | 'empty'
  ptax_rate: number | null
  total_value_brl: number
  total_value_usd: number
  total_invested_brl: number
  total_received_brl: number
  received_by_type: Record<string, number>  // DIVIDEND | INTEREST | JCP | SECURITIES_LENDING
  by_class: PortfolioClassBreakdown[]
  by_country: PortfolioCountryBreakdown[]
  by_custodian: PortfolioCustodianBreakdown[]
  top_holdings: PortfolioHolding[]
  history: PortfolioHistoryPoint[]
}

export type SnapshotStatus = 'SCHEDULED' | 'IN_REVIEW' | 'CLOSED'

export type PendencyReason =
  | 'API_FAILED'
  | 'MANUAL_SOURCE'
  | 'UPLOAD_REQUIRED'
  | 'STALE_PRICE'
  | 'HISTORICAL_PRICE_REQUIRED'

export type PendencyAction =
  | 'RETRY_API'
  | 'EDIT_PRICE'
  | 'UPLOAD_FILE'

// Spec 62 MoMDelta types removidos pela spec 65 — delta agora vem via
// SnapshotItemOut.previous_mv_native (renderizado inline na tabela).

export interface SnapshotOut {
  id: string
  workspace_id: string
  period_end_date: string
  fx_rate_usd_brl: string | null
  total_value_brl: string
  total_value_usd: string
  total_invested_brl: string
  total_received_brl: string
  source: string
  items_count: number
  // Spec 35
  status: SnapshotStatus
  closed_at: string | null
  closed_by: string | null
  scheduled_at: string | null
  auto_run_at: string | null
  pendencies_total: number
  pendencies_open: number
}

export interface SnapshotPendencyOut {
  id: string
  snapshot_id: string
  asset_id: string
  asset_ticker: string | null
  asset_name: string
  asset_currency: string | null
  asset_institution_short_name: string | null
  // Modo valor: preço informado é o TOTAL da posição (FUND/RF/Prev/CASH/FGTS).
  asset_value_mode?: boolean
  reason: PendencyReason
  action_type: PendencyAction
  detail: string | null
  resolved_at: string | null
  resolved_by: string | null
  resolution_note: string | null
  created_at: string
  previous_unit_price: string | null
  previous_period_end: string | null
}

export interface SnapshotItemOut {
  id: string
  asset_id: string
  quantity: string
  unit_price: string | null
  market_value_native: string | null
  market_value_brl: string | null
  market_value_usd: string | null
  average_cost_brl: string | null
  total_invested_brl: string | null
  updated_at: string
  // Spec 65 — mv_native do mesmo asset no snapshot do mês calendário
  // anterior (usado pra renderizar Δ % inline na tabela).
  previous_mv_native?: string | null
}

export interface PriceRefreshOut {
  asset_id: string
  ticker: string | null
  country: string | null
  status: 'ok' | 'skipped' | 'failed'
  provider: string | null
  price_source: PriceSource | null
  old_price: number | null
  new_price: number | null
  error: string | null
}

export interface BulkRefreshSummaryOut {
  total: number
  ok: number
  skipped: number
  failed: number
  results: PriceRefreshOut[]
}

export interface ManualPriceOut {
  price: number
  price_updated_at: string
  price_source: 'MANUAL'
}

export interface RefreshError {
  asset_id: string
  ticker: string | null
  reason: string | null
}

export interface RefreshSummaryOut {
  ok: number
  failed: number
  skipped: number
  errors: RefreshError[]
  ran_at: string
}

// ── Options (spec 17) ────────────────────────────────────────────────────────

export interface OptionOut {
  id: string
  ticker: string
  name: string
  underlying_id: string
  underlying_ticker: string | null
  option_type: OptionType
  strike_price: number
  expiration_date: string
  contract_size: number
  currency: 'BRL' | 'USD'
  is_active: boolean
  account_id: string
  workspace_id: string
}

export interface OpenOptionOut {
  option_id: string
  ticker: string
  name: string
  option_type: OptionType
  strike: number
  expiration_date: string
  days_to_expiration: number
  contract_size: number
  qty: number
  is_short: boolean
  premium_received: number
  premium_per_share: number
  current_price: number | null
  mark_to_market: number | null
  close_now_pnl: number | null
  effective_price: number | null
  verdict: 'likely_exercise' | 'likely_worthless' | 'unknown'
}

export interface ParsedOptionTicker {
  prefix: string
  month: number
  option_type: OptionType
  strike_digits: string
  strike_suggested: number
  adjustment_suffix: string | null
}

export interface OptionCreateRequest {
  ticker: string
  name?: string
  underlying_id: string
  account_id: string
  option_type: OptionType
  strike_price: number
  expiration_date: string
  contract_size?: number
  movement_type?: 'SELL_OPEN' | 'BUY_TO_OPEN'
  movement_date: string
  quantity: number
  price_per_share: number
  fee?: number
  tax?: number
  notes?: string
}
