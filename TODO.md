# TODO — pendências entre sessões

Arquivo vivo de pendências que atravessam sessões de trabalho. Convenções:
`[user]` = ação do Daniel · `[claude]` = ação do Claude na próxima sessão pertinente ·
item concluído ou dropado sai daqui e vai pro `TODO-done.md` (com data).

## Fechamento e cost basis (pós-fix bonificação d2b14f6)

- [x] ~~**Fechamento Ago/26 — degrau de PM/invested.**~~ RESOLVIDO em 2026-09-05 por
  decisão do user: em vez de conviver com o degrau, os meses fechados foram recomputados.
  O `invested`/`average_cost_brl` congelado de 223 itens (19 ativos) foi corrigido —
  9 cotados que divergiam por causa do `d2b14f6` (BTHF11, ITSA4, BTC, EGIE3, AURE3,
  KLBN11, ITUB4, BHIA3) + 11 de modo valor com invested legado errado. Não existe mais
  degrau: dez/24→ago/26 usam o mesmo algoritmo. Backup
  `numis_geek.db.bak-before-frozen-invested-20260905-144907`.
- [ ] `[user]` **Notion legado — bonificações ITUB4 com Preço Unit. = 0.** O Notion nunca
  teve o valor de incorporação (R$ 34,00 mar/2025 · R$ 40,00 dez/2025). Corrigir lá só
  se quiser consistência do histórico legado; o numis-geek já está correto.
- [ ] `[claude]` **Spec nova: SELL parcial deve reduzir basis proporcionalmente.** Audit
  adversarial do d2b14f6 apontou: convenção "SELL não reduz basis_qty" + BONUS infla
  `total_invested` (ex.: BUY 100@30, SELL 50, BONUS 50 → invested 2.000 vs fiscal 1.500).
  Pré-existente e ficou MENOR com o fix, mas merece spec própria — impacto em IR de
  ganho de capital. Antes da spec, escrever teste-caracterização travando o
  comportamento atual (hoje não há teste documentando o invested inflado).

## Specs pausadas / em andamento

- [x] `[claude]` **Spec 86 (Arquivos) — ensaio da migration numa cópia do banco de prod (2026-11-29): OK.**
  186 anexos → 186 vínculos, 81 jobs intactos, 178 arquivos ativos presentes no disco, upgrade ~1s,
  downgrade + upgrade de novo OK. No deploy, rodar `dump` antes e `check` depois do mesmo jeito.
- [ ] `[user]` **Spec 86 — depois do deploy:** abrir `/files`, conferir que os anexos antigos aparecem
  na aba Todos com os vínculos certos, colar um print fora de qualquer área (vai pra caixa de entrada)
  e testar hover + ⌘V no botão "Importar extrato" da conta.

- [ ] `[user]` **Spec 85 (ARCA) — depois do deploy:** abrir `/admin/target-allocation?tab=ARCA`,
  carregar o ponto de partida e ajustar as metas; depois classificar os pendentes em
  `/decision-support/arca-classification?pending=1` (ETF BR, fundos, previdência) e conferir a
  subcategoria automática de ações/FIIs. Responder as perguntas em aberto da spec
  se algum default não servir (REIT US em Internacional, conta corrente no Caixa…).

- [x] ~~**Deploy: migration sem busy_timeout e sem rollback.**~~ Corrigido em 2026-10-30
  junto com a fase 1 da spec 70: `connect_args={"timeout": 30}` no `alembic/env.py` (SQLite)
  e migration que falha no `deploy.sh` cai no rollback (restaura backup do DB + imagem)
  em vez de abortar pelo `set -e`.

- [ ] `[claude]` **Spec 59 (Comparativo) — retomar da Fase 0.1.** Protótipo da 1ª tela
  plantado e funcionando; 3 perguntas de UX em aberto pro user; fila Fases 0.2→6 pendente.
  Contexto completo de retomada na memory `session_state_spec_59_fase_0_1`.
- [ ] `[user]` **Spec 66 — validar com o print de out/26 da Coinbase.** Subir no
  "Proventos do mês" da Coinbase; conferir no modal os pares (↳ recebido em BTC) e, depois
  de registrar, a qtd do BTC no fechamento. Se o LLM errar quantidade ou não emitir
  `payment_in_kind`, voltar com o job id pra ajustar o prompt v3.

- [x] ~~**Spec 79 — resgate reduz o custo proporcionalmente.**~~ FEITA em 2026-09-05
  (`832d45b`). Modo valor: custo cai pela fração que saiu da posição, com o valor de
  referência vindo do último fechamento CLOSED anterior + os fluxos desde então; piso em 0.
  Modo cotado: SELL reduz `basis_qty`/`basis_cost_*` proporcionalmente — conserta o PM que
  carregava para sempre as ações vendidas no denominador (compra após venda) e o BONUS
  pós-venda-parcial (Klabin). 125 itens congelados em 12 ativos recomputados.
  Validação externa: LFT mar/2028 dá 4.349,30 contra 4.354,68 do Notion legado.
  Backup `numis_geek.db.bak-before-spec79-20260905-154759`.

- [ ] `[user]` **`Tesouro Selic 2031` — o ativo não fecha, independente da spec 79.**
  Σ aportes − Σ resgates = R$ 592.194,64 contra valor de mercado de R$ 277.319,70 em ago/26
  — prejuízo impossível num Selic. **Segurado fora do recompute da spec 79** (daria
  411.408,40) até entender o dado. Dois indícios:
  - o fechamento de jan/26 traz R$ 426.941,23 e não inclui o aporte de R$ 599.840,00 de
    30/01/2026 (o de fev/26 já inclui) — valor do fechamento provavelmente digitado antes
    do aporte;
  - 25/03/2026 tem um par espelhado: BUY gross 407.963,77 / net 408.728,10 e SELL gross
    408.728,10 / net 407.963,77. Parece uma rolagem lançada como duas pernas. Se for,
    provavelmente deveria ser um lançamento só (ou nenhum).

- [ ] `[user]` **`FGTS - Carrefour` — saque com data descompassada do extrato.**
  O saque de R$ 30.660,98 está lançado em 02/06/2025, mas o fechamento de 31/05/2025 já
  mostrava R$ 3.747,92: o saldo caiu antes da data do lançamento. Pela regra da spec 79 a
  fração dá > 100% e zera o custo, então **segurei fora do recompute** (ficou em
  −R$ 1.390,46, o único invested negativo que sobrou). Decidir: corrigir a data do saque
  para maio/2025, ou corrigir o valor do fechamento de maio.

- [x] ~~**Saldo de abertura de FGTS e Wise.**~~ FEITO em 2026-09-05 por decisão do user:
  BUY de abertura no 1º dia do primeiro mês acompanhado, com o valor do fechamento desse
  mês (investido == valor no primeiro fechamento, rentabilidade começa do zero).
  FGTS - Carrefour R$ 35.172,00 (01/12/2024) · FGTS - Meli R$ 504.635,36 (01/12/2024) ·
  Saldo em Conta (Wise) R$ 6.050,00 (01/12/2025). A decisão está anotada no campo `notes`
  de cada ativo. Meli (R$ 523.205,02) e Wise (R$ 1.450,00) ficaram positivos; Carrefour
  ainda −R$ 1.390,46, que só o resgate proporcional resolve.
  Backup `numis_geek.db.bak-before-opening-balances-20260905-152132`.

- [ ] `[user]` **"Saldo em Conta não tem aporte por design" — revisar.** O Wise mostrou que
  conta com câmbio tem sim aportes. A regra atual (CASH sempre presente no fechamento,
  saldo digitado, invested 0) foi mantida, mas com saldo de abertura por cima. Rever quando
  a trilha de câmbio for tratada.
- [x] ~~**Nubank — conta reativada.**~~ Cadastrado em 2026-09-05 (spec 80): conta
  investimento + conta corrente, `Tesouro IPCA+ 2032 (Nubank)`, `Caixinha Nubank` e
  `Saldo em Conta (Nubank)`, com os lançamentos de 05–07/08 e os itens no fechamento
  de ago/26.

- [ ] `[claude]` **PTAX catchup em fim de semana loga ERROR.** O BCB responde 400 quando a
  janela é só sábado/domingo (visto em 2026-10-31 16:42 no boot do container). Tratar como
  "sem cotação no dia" (info, não error) — não afeta dados, só polui o log.
- [ ] `[user]` **Ligar "saldo vem das movimentações"** conta por conta (página da conta),
  depois que os extratos entrarem e a conferência com os fechamentos bater. Hoje as 5 estão
  desligadas — fechamento segue digitado.
- [ ] `[user]` **Extratos antigos das contas correntes.** Mandar os extratos mais antigos
  que tiver de cada conta — definem o saldo de abertura (spec 70) e entram pelo import
  (spec 71).

- [ ] `[user]` `[claude]` **`Terreno Paranapanema` em set/25 — item incoerente.** Único item
  pulado pela correção ampla: o terreno foi vendido em 2025-09-30 (SELL R$ 50.000, basis
  R$ 15 de um BONUS de 2004), mas o fechamento de set/25 ainda carrega o item com
  quantidade 0 e valor de mercado R$ 20.000. Recomputar daria qty 1 e invested
  −R$ 49.985,00 — ou seja, o item está errado de outro jeito e precisa de decisão: sai do
  fechamento de set/25 ou fica com que valor?
- [x] ~~**Specs 68/69 — deltas do Done.**~~ Fechados em 2026-10-30: testes das 4 páginas
  (CreditCards, CreditCardDetail com "Fechar fatura", Categories, Parties), badge de
  contagem de Cartões/Faturas no sidebar e spec 68 atualizada com o 4b014a6.

## Despesas e orçamento

- [ ] `[user]` **Spec 74 (Despesas) — depois do deploy:** abrir `/expenses` e conferir a despesa média
  contra o que você espera (hoje a média usa só os meses desde o 1º import); clicar no badge
  "sem categoria" e categorizar o que aparecer (resgates/aplicações vão em Transferências).
  Depois conferir os relatórios de `/categories` e `/parties`. Se bater, a spec vira Done.
- [ ] `[claude]` **Spec de Orçamento (`/budget`, feature 13)** — não existe ainda. Entrevistar o user
  (metas por categoria-raiz ou sub? valor fixo ou % da receita? meta anual com quebra mensal?)
  e escrever a spec; reaproveita `services/expenses.py`. Vem antes da 75.

## Backlog (sem pressa)

- [ ] `[claude]` **Anexar boleto em Contas a Pagar/Receber** (e "conta a pagar" como destino na caixa
  de entrada). User 2026-12-04: "não faz falta, podemos ter, mas não precisa ser agora".

## Import / extração

- [x] ~~**Parcelas faltantes no import + faturas futuras na previsão**~~ FEITO em 6c9febe
  (2026-11-02, em prod): import gera as parcelas futuras como "prevista" (confere antes se
  já existem; a fatura real concilia); forecast inclui faturas não pagas no vencimento.
  Também: `transaction.original_amount/original_currency` (migration spec71d) — a 83
  rebaseia em cima.
- [ ] `[user]` **Wise: NÃO importar o PDF ainda** — o user tem jars (USD permanente +
  moedas de viagem); a conversão PTAX do 8a6f8eb misturaria o jar USD na Wise BRL.
  Aguardando aprovação do roteamento da **spec 84** (Contas multimoeda — Wise e Nomad).

- [ ] `[user]` **Re-testar o import da Avenue (Out/26 ou Nov/26) com o PDF do app.** Fix de
  2026-11-02: PDF-imagem alto é fatiado (`vision_tiles`), prompt `avenue-v3` lê "Valor
  atual" e o código do subtítulo, trava de integridade por seção. Validado offline com o
  PDF de Out/26: 57 linhas, 5 seções batendo com o cabeçalho, 15/15 renda fixa casando.
  Se ainda vier algo errado, mandar o job id.
- [ ] `[claude]` (LOW, audit 2026-11-02) linha casada com ativo COTADO sem preço e sem
  qty some de todos os buckets do modal (só aparece em `errors`, que a prévia não exibe).

- [user] Spec 71 — primeiro import real (extrato out/26 de uma conta corrente ou fatura de um cartão), comigo junto; fecha a spec depois do audit. Cartões e contas fixas já estão em prod desde 2026-11-02 (spec 73).
- [claude] Reconciliação (processo separado do import de extrato — decisão do user 2026-11-01): spec futura. Rever o nome da ação "Reconciliar" do revisor de import quando ela for desenhada.
- [user] IPVA 2027 — cadastrar como conta a pagar com o boleto (ficou fora do import do Notion: 5 parcelas jan–mai).

- [ ] `[claude]` **Proventos sub-capturados (ITSA4/TAEE11/PETR4/BOVA11/IVV/AAPL).**
  Distribuições não vieram no bulk extract dos custodiantes — ITSA4 R$ 121k de posição
  rendeu R$ 350/ano (~95% faltando); TAEE11 idem. Plano: re-import CSV/PDF de proventos
  dos últimos 12m via BROKER_INCOME, validar extrator Avenue de proventos, e feature
  "Expected vs Actual dividends" por YOC histórico pra detectar sub-captura automática.
- [ ] `[claude]` **Matcher bulk-extract — 3 gaps** (detalhe na memory
  `matcher_bulk_extract_improvements`; código em `services/extraction.py:814`
  `_resolve_asset_by_ticker_or_name`): (1) cash accounts sem match — agregar linhas
  cash/saldo/banking no asset CASH único da FI; (2) tie-breaker quando dois bonds vencem
  na mesma data — keyword do issuer; (3) validação name×ticker na criação/edição de
  asset quando as datas divergem.
- [ ] `[claude]` **Spec 38 — prompts placeholder roteáveis em produção.**
  `services/extraction_templates/__init__.py:167` e `:304` têm prompts marcados
  "TODO Spec 38 — produção exige prompt validado", mas o serviço roteia pra eles.
  Validar os prompts ou bloquear o roteamento; spec está Done escondendo o gap.

## Segurança / produção

- [user] **VPS vps1 — disco chegou a 100% em 2026-11-02** (deploy falhou no `npm ci`). Liberado só o build cache (9,5G) → 84%. Sobram ~41G de imagens Docker sem container (todos os projetos do servidor) + 8,4G em /opt/infra/backups. Decidir a limpeza (ex.: agente vps-devops: `docker image prune -a` com filtro de idade, rotação dos backups) e um alerta de disco.

- [ ] `[claude]` **Encriptar `IntegrationCredential.secret_value` at rest.** TODO no
  código (`models/integration_credential.py:65`) com gate "before VPS deploy" — gate
  já vencido: prod roda no VPS desde 2026-06. Escrever a spec de segurança (memory
  `pending_security_spec`: encryption + rotation + rate limit) e implementar. Achado
  de maior impacto do audit 2026-08-18.

## Integridade de dados (prod)

- [ ] `[claude]` **3 `extraction_job` órfãos apontam pra `portfolio_snapshot`
  inexistente.** `PRAGMA foreign_key_check` no DB de produção acusa
  `extraction_job|1|portfolio_snapshot|2`, `|2|` e `|3|`. Pré-existente (já
  aparece no backup `.bak-before-cd-ticker-fix-20260905-122703`), não veio da
  faxina de 2026-09-05. Provável snapshot deletado sem limpar os jobs. Decidir
  entre `snapshot_id = NULL` ou apagar os jobs, e cobrir o caminho de deleção
  de snapshot pra não recriar órfãos.

## Higiene barata (lote único)

- [ ] `[claude]` Hints ComingSoon do `App.tsx` com numeração legada de spec (:57
  "Spec 23"→70, :61 "Specs 19+23", :66 "Spec 22"→76) · spec 67 sem `## ` no Status ·
  corpo da spec 73 defasado (97 subs e não 92, fluxo MCP+snapshot abandonado, nome do
  script diverge do deliverable) e Status omite o deliverable de testes ausente ·
  `snapshot.py:1465` referencia "spec 62.1" que não existe (fica moot se a spec 65
  deletar o legado).
