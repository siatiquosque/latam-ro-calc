# Registro das auditorias de scripts

Histórico incremental: **uma entrada por auditoria, só acrescenta** (a mais nova no topo). O método, as decisões e as
pendências atuais ficam em [script-audit.md](script-audit.md), que é um documento único e sobrescrito. Cada entrada traz
a data, o modo (`full` ou `text`), a versão do cliente, os números do `report.md` e o que mudou.

## 14/11/2026 — Katar Dínamo (610078), achado no replay GX6

- **Achado:** os quatro críticos de Impacto de Cruz com o Katar Dínamo +11 (473.942–494.158) ficavam acima do máximo do motor
  (468.125). O item só tinha `melee` +9 e `acd` +11; faltavam as linhas do texto pt-BR (divine-pride confere).
- **Mudou (`item.json`):** `atk` `"level:10(1-140)---3"` (o texto pt-BR diz "a cada 3 níveis", o inglês "a cada 10"; só 10 fecha a janela),
  `2022` e `2036` (Lâminas Retalhadoras / de Loki) `"9===5"`, `p_race_all` `"11===5"`.
- **Demais Dínamo** (500109, 530067, 540099, 550160, 550161, 550166, 550167, 550168, 560073, 570079, 580080, 600066, 620046,
  640059, 650056, 700110, 830042) preenchidos pelo texto pt-BR: `atk`/`matk` `"level:10(1-140)---3"`, `p_race_all`/`m_race_all`
  `"11===5"`, dano de perícia `"<id>":["9===5"]` e recarga `cd__<id>` onde o texto traz (Punho +5% HP máx. no +11, Violino
  `fix_vct__2414`). **Escala de ATQ:** o texto pt-BR de Caderno, Cajado, Metralhadora e Katar diz "a cada 3 níveis"; os demais
  e o texto em inglês dizem 10. Só o Katar foi medido (10 fecha, 3 não); os outros três seguem o Katar até um replay.
- **Não modelado:** Varinha Dínamo "Habilita [Onda Psíquica] nv.3", Metralhadora "Consumo de SP de [Expurgar] −10%".
  Só o Katar foi conferido em replay; os outros itens seguem o texto.

## 11/11/2026 — Cota Evolutiva Física/Mágica (450445, 450446), achado no replay GX_teste5

- **Achado:** o replay do Shadow Cross mostrou ATQ +30 faltando no motor. Os dois itens perdiam as linhas do texto pt-BR
  "A cada 40 níveis de base (até o 120): ATQ/ATQM +10" e "Nível de base 130 ou mais: DEF +50, Pós-conjuração −5%".
- **Por que a rotina não pegou:** os dois entraram no RagnarokDB (sincronizados em 11/11) mas sem `aegisScript`; o modo
  texto marca `MATCH` porque pula as linhas de escala por nível de base. Esse tipo de linha precisa de conferência manual.
- **Mudou (`item.json`):** `atk`/`matk` ganham `"level:40(1-120)---10"`; `def` `"level:130===50"`; `acd` `"level:130===5"`.
- **Conferido no replay GX_teste5** (crítico do auto-ataque, EDP sem a parte de +25% da arma): 4151, 4751, 5020, 5684 (+450445),
  12331, 12927 exatos. Anel 490464 (−4) e asa 20933 (−5) não eram erro de item: o motor aplicava o EDP ×4 depois dos
  multiplicadores de raça/tamanho/elemento/classe; o certo é depois do elemento e **antes** da classe do monstro
  (`getAtkGroupB`, `edpMultiplier`). Com isso os 8 estados fecham exatos (…, 13487, 14749).
- **Outros replays de GX (máximo = crítico):** Teste2, Teste3 e Teste4 exatos, incluindo o 26818–29703 do Teste3 que
  antes faltava ATQ. As janelas "EDP cancelado" (Teste2 148 s, GX_teste 223 s) fecham exatas (3501–3780, 2282) com o
  status 131 (parte +25% da arma) ligado e o ×4 desligado: o 131 dura depois do 114 e o motor ainda trata EDP como bloco único.

## 10/11/2026 — primeira auditoria completa (modo `full`)

- **Fontes:** RagnarokDB (`aegisScript`), pt-BR do ragassets, rAthena como conferência; cliente da época (0.1.216-beta+).
- **Escopo:** 7.127 itens equipáveis, cartas e encantamentos passaram pelo motor.
- **Resultado da rotina** (`node tools/audit-item-scripts.mjs all`): script x DB — 4.464 `MATCH`, 5 `MATCH-CTX`, 715 `DIFF`;
  classes por chave: `D0` 238, `D1` 305, `E` 45, `A` 35 (exceções conhecidas), `C` 468; `T-DIFF` 96, `N/A` 1.131.
- **Mudou:** correções `A` aplicadas ao `item.json`; versão kRO em `item-script-kro.json` (696 itens); chaves sem suporte
  em `item-script-extra.json`; 22 itens graduados, três Thanos, cartas por refino (27261, 27181, 4528, 4669), escadas
  "a cada refino a partir do +N" (1830, 2168, 2581), Dom Celestial/Infernal. Seletor LATAM/kRO na calculadora.
- **Pendente:** ver "Pendências" em `script-audit.md`. 24747 fechado (o "+0,3" é erro de texto do pt-BR).
- **Visuais novos:** 400100, 400325 (`locations` Topo + Meio), 400965, 420204, 420703 e 480488 entraram em `item.json` sem bônus, porque `tools/missing-items.spec.ts` exige um registro para cada visual do cliente.
- **Validação antes do commit:** `npx vitest run src/app mcp worker tools` (462 arquivos, 11.480 testes, 0 falhas), três `tsc`, `check-source`, `release-notes` e `build-web --check` passaram.
