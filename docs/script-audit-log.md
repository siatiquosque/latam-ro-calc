# Registro das auditorias de scripts

Histórico incremental: **uma entrada por auditoria, só acrescenta** (a mais nova no topo). O método, as decisões e as
pendências atuais ficam em [script-audit.md](script-audit.md), que é um documento único e sobrescrito. Cada entrada traz
a data, o modo (`full` ou `text`), a versão do cliente, os números do `report.md` e o que mudou.

## 14/11/2026 — Auditor de texto lia só até o cabeçalho de nível de base

- **Bug:** `tools/audit/text-vs-db.mjs` tratava qualquer cabeçalho terminado em `:` que não fosse de refino/grau como "seção a pular", e a seção só
  acabava no próximo traço. "A cada N níveis de base (até o M):" e "Nv. base N ou mais:" engoliam o resto da descrição, que saía
  como `MATCH` sem ter sido comparada (Cota Evolutiva em 11/11, todos os Dínamo agora).
- **Corrigido:** o auditor reconhece `A cada N níveis de base (do F) (até o M)`, `A cada nível de base`, `Nv./Nível (de) base N ou mais|maior`
  e `Nv. (de) base N ou menos|até N`, avaliados no nível 200 do dump. O deslocamento que absorve ATQ/ATQM do item no refino 0 deixa
  de valer para a chave que tem escala de nível (42 contra 138 parecia constante e dava `MATCH`).
- **Mudou (`item.json`), só o que o texto pt-BR diz sem ambiguidade:** Bota Evolutiva 470346/470347, Capa Evolutiva 480567/480568,
  Armadura de Brynhildr 2383, Armadura Camaleão 2386, Uniforme Escolar 15088, Nadadeiras Verdes 18773, [Aluguel] Caranguejo 18107 /
  Enguia 18108 / Arenque 1198 / Agulhão 1489 / Manjuba 13068 / Atum 16016, Chapéu do Torneio: Honra 5859, Vestimenta Atraente 15163,
  Diadema do Sobrevivente 19266, Cartas GC109/DR815 (27018/27019), Carta Míssil Ave 300734; Dínamo: Violino (`fct__2414`),
  Metralhadora (`range`), Balista 700111 (perícias). Ids de skill: só o do simulador (NPC_/MA_ ficam de fora, o auditor soma o grupo).
- **Decidido: seguir o texto pt-BR**, com duas exceções abaixo. Dínamo Caderno 540099, Cajado 640059 e Metralhadora 830042 passam a `level:3(1-140)---3` (=138 no nível 200;
  antes 10 = 42). **Katar 610078 fica em 10 (=42) apesar do texto "a cada 3":** o replay GX6 (t=101725) só fecha com 42; com 138 os críticos ficam abaixo do `critMin`
  (494158 < 505848). Continua DIFF no auditor de propósito; os outros três não foram medidos. **Paradise Hunter Crossbow 700039:** [Assalto do Falcão] (381) não existe
  no simulador, então só [Ataque Aéreo] (129) está no DB; continua DIFF. Revólver 13125 e Arco Metálico 18116: `level:10(20-120)---3` e `---5`. Paradise: faltavam 413/417, 415/419, 2327 (o DB tinha 2329 Ruína no lugar de
  Soco Furacão), 381, 515, 512; `criDmg` 5+5 (DB somava 15), `melee` −10 (DB tinha +10), 2288/2304 25+15 (DB somava 50). Os 15 itens ficam `MATCH`.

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

## 19/12/2026 — re-auditoria completa (modo `full`)

- **Fontes:** RagnarokDB do NAS (`aegisScript`, 14.456 itens exportados), `skills.json` e textos pt-BR do ragassets (feed ainda de 01/11/2026, sem patch novo).
- **Escopo:** 10.501 itens passaram pelo motor.
- **Resultado** (`node tools/audit-item-scripts.mjs all`): script x DB — 4.604 `MATCH`, 4 `MATCH-CTX`, 733 `DIFF`; classes: `D0` 240, `D1` 353, `E` 53, `A` 43, `C` 463, `T` 125; `T-DIFF` 76, `N/A` 1.109.
- **Mudou (`item.json`):** Carta Cave Flower (300372) ganhou a resistência Neutro +15% própria (só tinha os +5% do conjunto); Carta Ladrão de Elite (27175) ganhou o +10% físico e mágico contra Pequeno próprio (só tinha o do conjunto). Os dois conferem com o texto pt-BR e o script; `card-set-baseline.json` atualizado.
- **Sem mudança (já decididos ou pendentes):** Gloriosas/Rubi (`E`/`D1`), Boosters 24740–24743 (aguardam teste no servidor), skills sem modelo (229, 250, 502, 515, 2485), sombras em +11, Guarda Imperial 2153.
- **Validação:** `src/app/core`, `src/app/items`, `tools` e `mcp` passaram (exceto o baseline acima, corrigido). Suíte completa não rodada após a edição.
