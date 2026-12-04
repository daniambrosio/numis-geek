/* Spec 68 (fix de placement) — Categorias (/categories), grupo Caixa & Cartões.
 *
 * Página REPORT-FIRST, acessível a member: relatório de despesa/entrada por
 * categoria. Spec 74 acende o relatório: matriz subcategoria × mês agrupada
 * pela raiz (/api/expenses/summary.months[].by_subcategory), com subtotal
 * por lado (grupo misto mostra despesa e renda separadas), total e média.
 * A árvore de categorias aparece read-only; gestão fica em /admin/registry.
 */
import { Fragment, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Settings2 } from 'lucide-react'
import { api, type CategoryOut, type ExpenseSummaryOut, type UserOut } from '../lib/api'
import AppLayout from '../components/AppLayout'
import { Card, GroupingToggle, PageHeader, SectionTitle } from '../components/ui'
import { groupCategories, KindBadge } from './Registry'
import { fmtChart, monthLabel } from '../lib/chart'
import { closedMonths, subcategoryMatrix, type Ccy, type MatrixRow } from '../lib/expenses'

const PERIOD_OPTS = [{ id: '6', label: '6M' }, { id: '12', label: '12M' }]
const CCY_OPTS = [{ id: 'BRL', label: 'R$' }, { id: 'USD', label: 'US$' }]

export default function Categories() {
  const navigate = useNavigate()
  const [me, setMe] = useState<UserOut | null>(null)
  const [categories, setCategories] = useState<CategoryOut[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [report, setReport] = useState<ExpenseSummaryOut | null>(null)
  const [reportError, setReportError] = useState('')
  const [period, setPeriod] = useState('12')
  const [ccy, setCcy] = useState<Ccy>('BRL')

  useEffect(() => {
    api.me().then(setMe).catch(() => navigate('/login'))
  }, [navigate])

  useEffect(() => {
    if (!me) return
    setLoading(true)
    setLoadError('')
    api.listCategories()
      .then(setCategories)
      .catch(err => setLoadError(err instanceof Error ? err.message : 'Erro ao carregar.'))
      .finally(() => setLoading(false))
  }, [me])

  // Relatório (spec 74) separado da árvore: falha aqui não derruba a página.
  useEffect(() => {
    if (!me) return
    api.expensesSummary()
      .then(setReport)
      .catch(err => setReportError(err instanceof Error ? err.message : 'Erro ao carregar o relatório.'))
  }, [me])

  const rootNames = useMemo(
    () => new Map(categories.filter(c => !c.parent_id).map(c => [c.id, { name: c.name, color: c.color }])),
    [categories],
  )
  const reportMonths = useMemo(() => (report ? closedMonths(report, Number(period)) : []), [report, period])
  const reportGroups = useMemo(
    () => subcategoryMatrix(reportMonths, ccy, rootNames), [reportMonths, ccy, rootNames],
  )

  const grouped = useMemo(() => groupCategories(categories), [categories])
  const isAdmin = me?.role === 'admin' || me?.role === 'sysadmin'

  if (!me) return null

  return (
    <AppLayout user={me}>
      <div className="space-y-6">
        <PageHeader
          title="Categorias"
          count={categories.length}
          countLabel="categorias de despesa/renda"
          action={isAdmin ? (
            <Link to="/admin/registry" className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg text-[12px] bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors">
              <Settings2 className="w-3.5 h-3.5" /> Gerenciar
            </Link>
          ) : undefined}
        />

        {/* Relatório — spec 74 */}
        <Card>
          <SectionTitle action={
            <div className="flex items-center gap-2">
              <GroupingToggle value={period} onChange={setPeriod} options={PERIOD_OPTS} />
              <GroupingToggle value={ccy} onChange={v => setCcy(v as Ccy)} options={CCY_OPTS} />
            </div>
          }>Despesa / entrada por categoria</SectionTitle>
          {reportError ? (
            <div className="text-sm text-red-600 dark:text-red-400 text-center py-6">{reportError}</div>
          ) : !report ? (
            <div className="text-sm text-gray-400 dark:text-gray-600 text-center py-8">Carregando…</div>
          ) : reportGroups.length === 0 ? (
            <div className="text-[12px] text-gray-400 dark:text-gray-600 text-center py-10" data-testid="report-empty">
              Nenhuma despesa ou renda categorizada nos meses fechados do período.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12px]" data-testid="category-report">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    <th className="text-left font-medium py-1.5 pr-3">Categoria</th>
                    {reportMonths.map((m, i) => (
                      <th key={m.ym} className="text-right font-medium py-1.5 px-2">{monthLabel(m.ym, i === 0 || m.ym.endsWith('-01'))}</th>
                    ))}
                    <th className="text-right font-medium py-1.5 px-2">Total</th>
                    <th className="text-right font-medium py-1.5 pl-2">Média</th>
                  </tr>
                </thead>
                <tbody>
                  {reportGroups.map(g => (
                    <Fragment key={g.rootId ?? 'none'}>
                      <tr className="border-t border-gray-200 dark:border-gray-700">
                        <td colSpan={reportMonths.length + 3} className="pt-3 pb-1 font-medium text-gray-900 dark:text-white">
                          <span className="inline-block w-2.5 h-2.5 rounded-full mr-2 align-middle" style={{ background: g.color ?? '#9ca3af' }} />
                          {g.name}
                        </td>
                      </tr>
                      {g.subs.map(r => <ReportRow key={r.key} row={r} ccy={ccy} indent income={r.kind === 'INCOME'} />)}
                      {g.expense && <ReportRow row={g.expense} ccy={ccy} bold />}
                      {g.income && <ReportRow row={g.income} ccy={ccy} bold income />}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <SectionTitle>Árvore de categorias</SectionTitle>
          {loadError ? (
            <div className="text-sm text-red-600 dark:text-red-400 text-center py-6">{loadError}</div>
          ) : loading ? (
            <div className="text-sm text-gray-400 dark:text-gray-600 text-center py-8">Carregando…</div>
          ) : grouped.length === 0 ? (
            <div className="text-[12px] text-gray-400 dark:text-gray-600 text-center py-8">
              Nenhuma categoria ainda — elas chegam pelo import do Notion (spec 73)
              {isAdmin && <> ou podem ser criadas em <Link to="/admin/registry" className="text-indigo-500 hover:text-indigo-400">Cadastros</Link></>}.
            </div>
          ) : (
            <div className="space-y-1">
              {grouped.map(({ root, children }) => (
                <div key={root.id}>
                  <div className="flex items-center gap-2 px-2 py-1.5 rounded-lg">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: root.color ?? '#6b7280' }} />
                    <span className="text-[13px] font-medium text-gray-900 dark:text-white flex-1">{root.name}</span>
                  </div>
                  {children.map(c => (
                    <div key={c.id} className="flex items-center gap-2 pl-8 pr-2 py-1 rounded-lg">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: c.color ?? '#6b7280' }} />
                      <span className="text-[12px] text-gray-700 dark:text-gray-300 flex-1">{c.name}</span>
                      {c.kind && <KindBadge kind={c.kind} />}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </AppLayout>
  )
}

function ReportRow({ row, ccy, indent, bold, income }: {
  row: MatrixRow; ccy: Ccy; indent?: boolean; bold?: boolean; income?: boolean
}) {
  const tone = income ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-700 dark:text-gray-300'
  return (
    <tr className={bold ? 'border-t border-gray-100 dark:border-gray-800' : ''}>
      <td className={`py-1 pr-3 whitespace-nowrap ${indent ? 'pl-5' : ''} ${bold ? 'text-[11px] uppercase tracking-wider text-gray-500 dark:text-gray-400' : 'text-gray-700 dark:text-gray-300'}`}>
        {row.name}
      </td>
      {row.values.map((v, i) => (
        <td key={i} className={`text-right tnum money px-2 ${tone} ${bold ? 'font-medium' : ''}`}>{v ? fmtChart(v, ccy, true) : '—'}</td>
      ))}
      <td className={`text-right tnum money px-2 ${tone} font-medium`}>{fmtChart(row.total, ccy, true)}</td>
      <td className={`text-right tnum money pl-2 ${tone} font-medium`}>{fmtChart(row.avg, ccy, true)}</td>
    </tr>
  )
}
