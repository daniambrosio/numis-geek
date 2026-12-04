/* Spec 74 — Despesas (/expenses), grupo Caixa & Cartões.
 *
 * A métrica-alvo da trilha Despesas: despesa mensal média dos últimos 12
 * meses fechados (sem transferências, pagamentos de fatura e renda).
 * Hero + barras mensais com linha da média + tabela categoria × mês +
 * top fornecedores + badge de qualidade "X% sem categoria".
 * Toda a regra mora em GET /api/expenses/summary (services/expenses.py).
 */
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AlertTriangle, Info } from 'lucide-react'
import { api, type ExpenseSummaryOut, type UserOut } from '../lib/api'
import AppLayout from '../components/AppLayout'
import KpiTile from '../components/KpiTile'
import { Card, GroupingToggle, PageHeader, SectionTitle } from '../components/ui'
import { fmtChart, monthLabel } from '../lib/chart'
import { categoryExpenseMatrix, closedMonths, pick, windowStart, type Ccy } from '../lib/expenses'

const CCY_OPTS = [{ id: 'BRL', label: 'R$' }, { id: 'USD', label: 'US$' }]
const PERIOD_OPTS = [{ id: '6', label: '6M' }, { id: '12', label: '12M' }]

export const EXCLUSIONS_HINT =
  'Média dos últimos 12 meses fechados (o mês corrente fica fora). Não contam: pagamento de fatura, ' +
  'transferência entre contas próprias, categorias do tipo Transferência e renda. Estornos abatem a despesa. ' +
  'Movimentação negativa sem categoria conta como despesa. Por isso o total de "Saídas" em Movimentações é diferente: lá é o fluxo bruto.'

export default function Expenses() {
  const navigate = useNavigate()
  const [me, setMe] = useState<UserOut | null>(null)
  const [data, setData] = useState<ExpenseSummaryOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [ccy, setCcy] = useState<Ccy>('BRL')
  const [period, setPeriod] = useState('12')

  useEffect(() => {
    api.me().then(setMe).catch(() => navigate('/login'))
  }, [navigate])

  useEffect(() => {
    if (!me) return
    api.expensesSummary()
      .then(setData)
      .catch(err => setLoadError(err instanceof Error ? err.message : 'Erro ao carregar.'))
      .finally(() => setLoading(false))
  }, [me])

  if (!me) return null

  return (
    <AppLayout user={me}>
      <div className="space-y-6">
        <PageHeader
          title="Despesas"
          action={<GroupingToggle value={ccy} onChange={v => setCcy(v as Ccy)} options={CCY_OPTS} />}
        />
        {loadError ? (
          <Card><div className="text-sm text-red-600 dark:text-red-400 text-center py-6">{loadError}</div></Card>
        ) : loading || !data ? (
          <Card><div className="text-sm text-gray-400 dark:text-gray-600 text-center py-8">Carregando…</div></Card>
        ) : data.avg_months === 0 ? (
          <Card>
            <div className="text-[12px] text-gray-400 dark:text-gray-600 text-center py-10">
              Ainda não há movimentações nos últimos 12 meses. Elas chegam pelo import de extratos e faturas
              em <Link to="/transactions" className="text-indigo-500 hover:text-indigo-400">Movimentações</Link>.
            </div>
          </Card>
        ) : (
          <ExpensesBody data={data} ccy={ccy} period={Number(period)} setPeriod={setPeriod} />
        )}
      </div>
    </AppLayout>
  )
}

function ExpensesBody({
  data, ccy, period, setPeriod,
}: { data: ExpenseSummaryOut; ccy: Ccy; period: number; setPeriod: (v: string) => void }) {
  const avgExp = pick(data.avg_monthly_expense_12m, ccy)
  const avgInc = pick(data.avg_monthly_income_12m, ccy)
  const avgNet = pick(data.avg_monthly_net_12m, ccy)
  const fmt = (v: number) => fmtChart(v, ccy)

  // Qualidade: % sem categoria nos meses da média.
  const quality = useMemo(() => {
    const ms = data.months.filter(m => m.in_average)
    const exp = ms.reduce((s, m) => s + m.expense.brl, 0)
    const unc = ms.reduce((s, m) => s + m.uncategorized.brl, 0)
    const count = ms.reduce((s, m) => s + m.uncategorized_count, 0)
    return { pct: exp > 0 ? (unc / exp) * 100 : 0, count }
  }, [data])

  const months = useMemo(() => closedMonths(data, period), [data, period])
  const matrix = useMemo(() => categoryExpenseMatrix(months, ccy), [months, ccy])
  const partial = data.months[data.months.length - 1]

  return (
    <>
      <div className="grid grid-cols-12 gap-4">
        <Card className="col-span-12 lg:col-span-9">
          <SectionTitle action={
            <span className="inline-flex items-center gap-1 text-[11px] text-gray-400 cursor-help" title={EXCLUSIONS_HINT} data-testid="hero-hint">
              <Info className="w-3.5 h-3.5" /> o que entra
            </span>
          }>
            Média mensal · {data.avg_months === 12 ? '12 meses fechados' : `${data.avg_months} ${data.avg_months === 1 ? 'mês fechado' : 'meses fechados'}`}
          </SectionTitle>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <KpiTile label="Despesa mensal média" value={fmt(avgExp)} intent="negative"
              sub={data.avg_months < 12 ? `desde o 1º mês com movimento` : 'últimos 12 meses fechados'} />
            <KpiTile label="Receita mensal média" value={fmt(avgInc)} intent="positive" />
            <KpiTile label="Resultado médio" value={fmt(avgNet)} intent={avgNet >= 0 ? 'positive' : 'negative'}
              sub={avgInc > 0 ? `${Math.round((avgNet / avgInc) * 100)}% da receita` : undefined} />
          </div>
        </Card>
        <Card className="col-span-12 lg:col-span-3">
          <SectionTitle>Qualidade</SectionTitle>
          {quality.count > 0 ? (
            <Link
              to={`/transactions?uncategorized=1&from=${windowStart(data)}`}
              data-testid="uncategorized-badge"
              className="flex items-start gap-2 rounded-lg px-3 py-2 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 text-[12px]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                <b className="tnum">{quality.pct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%</b> da despesa
                sem categoria ({quality.count} {quality.count === 1 ? 'movimentação' : 'movimentações'}). Categorizar →
              </span>
            </Link>
          ) : (
            <div className="text-[12px] text-emerald-600 dark:text-emerald-400">Tudo categorizado.</div>
          )}
          <div className="text-[11px] text-gray-500 mt-3">
            Mês em andamento ({monthLabel(partial.ym, true)}): <span className="tnum">{fmt(pick(partial.expense, ccy))}</span> até agora
          </div>
        </Card>
      </div>

      <Card>
        <SectionTitle>Despesa por mês</SectionTitle>
        <MonthlyBars data={data} ccy={ccy} avg={avgExp} />
      </Card>

      <div className="grid grid-cols-12 gap-4">
        <Card className="col-span-12 lg:col-span-9">
          <SectionTitle action={<GroupingToggle value={String(period)} onChange={setPeriod} options={PERIOD_OPTS} />}>
            Categoria × mês
          </SectionTitle>
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]" data-testid="category-matrix">
              <thead>
                <tr className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  <th className="text-left font-medium py-1.5 pr-3">Categoria</th>
                  {months.map(m => <th key={m.ym} className="text-right font-medium py-1.5 px-2">{monthLabel(m.ym, m.ym.endsWith('-01') || m === months[0])}</th>)}
                  <th className="text-right font-medium py-1.5 pl-3">Média</th>
                </tr>
              </thead>
              <tbody>
                {matrix.map(r => (
                  <tr key={r.key} className="border-t border-gray-100 dark:border-gray-800">
                    <td className="py-1.5 pr-3 whitespace-nowrap">
                      <span className="inline-block w-2 h-2 rounded-full mr-2 align-middle" style={{ background: r.color ?? '#9ca3af' }} />
                      <span className="text-gray-800 dark:text-gray-200">{r.name}</span>
                    </td>
                    {r.values.map((v, i) => (
                      <td key={i} className="text-right tnum money px-2 text-gray-700 dark:text-gray-300">{v ? fmtChart(v, ccy, true) : '—'}</td>
                    ))}
                    <td className="text-right tnum money pl-3 font-medium text-gray-900 dark:text-white">{fmtChart(r.avg, ccy, true)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card className="col-span-12 lg:col-span-3">
          <SectionTitle>Top fornecedores · 12m</SectionTitle>
          {data.top_parties_12m.length === 0 ? (
            <div className="text-[12px] text-gray-400 dark:text-gray-600 py-4">Nenhuma despesa com fornecedor.</div>
          ) : (
            <ul className="space-y-2" data-testid="top-parties">
              {data.top_parties_12m.slice(0, 8).map(p => (
                <li key={p.party_id} className="flex items-baseline justify-between gap-2 text-[12px]">
                  <span className="truncate text-gray-800 dark:text-gray-200" title={`${p.count} movimentações`}>{p.name ?? '—'}</span>
                  <span className="tnum money text-gray-900 dark:text-white shrink-0">{fmtChart(pick(p.total, ccy), ccy, true)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  )
}

function MonthlyBars({ data, ccy, avg }: { data: ExpenseSummaryOut; ccy: Ccy; avg: number }) {
  const [hover, setHover] = useState<number | null>(null)
  const values = data.months.map(m => pick(m.expense, ccy))
  const max = Math.max(avg, ...values, 1)
  const height = 180
  const avgPct = (avg / max) * 100
  const h = hover != null ? data.months[hover] : null

  return (
    <div className="relative">
      <div className="relative flex items-end gap-1 w-full" style={{ height }} role="img" aria-label="Despesa por mês">
        {avg > 0 && (
          <div
            className="absolute left-0 right-0 border-t border-dashed border-indigo-500/70 pointer-events-none"
            style={{ bottom: `${avgPct}%` }}
            data-testid="avg-line"
          >
            <span className="absolute right-0 -top-4 text-[10px] text-indigo-500">média {fmtChart(avg, ccy, true)}</span>
          </div>
        )}
        {data.months.map((m, i) => {
          const v = values[i]
          return (
            <div key={m.ym} className="flex-1 h-full flex flex-col justify-end cursor-pointer"
              onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} data-testid={`bar-${m.ym}`}>
              <div
                className={`w-full rounded-sm transition-opacity ${m.is_partial ? 'bg-red-400/40 border border-dashed border-red-400' : 'bg-red-500/80'} ${hover === i ? 'opacity-100' : 'opacity-85'}`}
                style={{ height: `${(v / max) * 100}%`, minHeight: v > 0 ? 2 : 0 }}
              />
            </div>
          )
        })}
      </div>
      <div className="flex gap-1 w-full mt-1">
        {data.months.map(m => (
          <div key={m.ym} className="flex-1 text-center text-[10px] text-gray-500 dark:text-gray-400">
            {monthLabel(m.ym, m.ym.endsWith('-01') || m === data.months[0])}{m.is_partial ? '*' : ''}
          </div>
        ))}
      </div>
      <div className="text-[10px] text-gray-400 mt-1">* mês em andamento, fora da média</div>
      {h && (
        <div className="absolute top-0 left-0 max-w-[260px] rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 shadow-lg p-2 pointer-events-none">
          <div className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
            {monthLabel(h.ym, true)}{h.is_partial ? ' · parcial' : ''}
          </div>
          <div className="text-[12px] font-semibold tnum">{fmtChart(pick(h.expense, ccy), ccy)}</div>
          <div className="text-[10px] text-gray-500">receita {fmtChart(pick(h.income, ccy), ccy)}</div>
          <div className="space-y-0.5 mt-1">
            {h.by_category.filter(c => pick(c.expense, ccy) > 0).slice(0, 5).map(c => (
              <div key={c.category_id ?? 'none'} className="flex items-center gap-1.5 text-[10px]">
                <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: c.color ?? '#9ca3af' }} />
                <span className="flex-1 truncate text-gray-700 dark:text-gray-300">{c.name ?? 'Sem categoria'}</span>
                <span className="tnum font-medium">{fmtChart(pick(c.expense, ccy), ccy, true)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
