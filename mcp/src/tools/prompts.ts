/**
 * Ready-made starting points for people using the MCP from a chat client (Claude, ChatGPT-style hosts show them as
 * slash commands or a "+" menu). Each one only asks the question well: link, target, goal, limits — the four things
 * docs/mcp-prompts.md says the AI cannot guess. They never carry numbers or item advice; the tools do the measuring.
 */
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const link = z.string().describe('Link da build no simulador (recomendado)');
const target = z.string().optional().describe('Monstro alvo, ex.: Baphomet (informe nível ou id se houver mais de um)');
const goal = z.string().optional().describe('DPS sustentado, burst ou maior golpe');
const limits = z.string().optional().describe('O que não pode mudar, ex.: manter a arma, sem carta de MVP');

const or = (value: string | undefined, fallback: string) => value?.trim() || fallback;

interface Args {
  [key: string]: string | undefined;
  link?: string; target?: string; goal?: string; limits?: string; slot?: string; linkA?: string; linkB?: string;
  classe?: string; nivel?: string; skill?: string; normal?: string; boss?: string;
}

interface PromptSpec {
  name: string;
  title: string;
  description: string;
  args: z.ZodRawShape;
  text: (a: Args) => string;
}

export const PROMPTS: PromptSpec[] = [
  {
    name: 'melhorar-build',
    title: 'Melhorar minha build',
    description: 'Acha trocas de peças, cartas e encantamentos que aumentam o dano, com o ganho em % de cada uma.',
    args: { link, target, goal, limits },
    text: (a) => `Minha build: ${a.link}. Alvo: ${or(a.target, 'escolha um chefe real e me diga qual')}. Objetivo: ${or(a.goal, 'DPS sustentado')}. ` +
      `Limites: ${or(a.limits, 'nenhum')}. Use a calculadora para achar trocas que aumentem o dano e mostre o ganho em % de cada uma. ` +
      'Diga o que foi testado e o que não foi, e devolva o link da build final.',
  },
  {
    name: 'sem-trocar-equipamento',
    title: 'Só cartas e encantamentos',
    description: 'Melhora a build sem trocar peças, refino nem grau: mexe só em cartas, encantamentos e rolagens.',
    args: { link, target, goal },
    text: (a) => `Na build ${a.link}, sem trocar nenhuma peça (mantenha refino e grau): só cartas, encantamentos e rolagens. ` +
      `Alvo: ${or(a.target, 'escolha um chefe real e me diga qual')}. Objetivo: ${or(a.goal, 'DPS sustentado')}. Mostre o ganho de cada troca.`,
  },
  {
    name: 'melhor-peca-do-slot',
    title: 'Melhor opção para um slot',
    description: 'Compara as melhores opções de um único slot (arma, elmo, acessório…).',
    args: { link, slot: z.string().describe('Slot, ex.: arma, elmo, acessório esquerdo, carta da armadura'), target, goal },
    text: (a) => `Na build ${a.link}, qual a melhor opção para o slot ${a.slot} contra ${or(a.target, 'um chefe real (diga qual)')}? ` +
      `Objetivo: ${or(a.goal, 'DPS sustentado')}. Compare as 5 melhores e mostre o ganho em %.`,
  },
  {
    name: 'sem-carta-de-mvp',
    title: 'Otimizar sem carta de MVP',
    description: 'Otimiza sem recomendar cartas de MVP, sem trocar as que a build já usa se você não pedir.',
    args: { link, target, goal },
    text: (a) => `Otimize a build ${a.link} sem recomendar carta de MVP (use as alternativas). Alvo: ${or(a.target, 'escolha um chefe real e me diga qual')}. ` +
      `Objetivo: ${or(a.goal, 'DPS sustentado')}. Avise se a build já usa alguma carta de MVP.`,
  },
  {
    name: 'comparar-builds',
    title: 'Comparar duas builds',
    description: 'Compara dois links em dano por segundo e dano máximo.',
    args: { linkA: z.string().describe('Link da build A'), linkB: z.string().describe('Link da build B'), target },
    text: (a) => `Compare ${a.linkA} (A) com ${a.linkB} (B) contra ${or(a.target, 'um chefe real (diga qual)')}, em dano por segundo e dano máximo. ` +
      'Mostre a diferença em % e o que muda entre as duas.',
  },
  {
    name: 'montar-do-zero',
    title: 'Montar uma build do zero',
    description: 'Monta a melhor build para uma classe, nível e habilidade.',
    args: { classe: z.string().describe('Classe, ex.: Mago'), nivel: z.string().describe('Nível base, ex.: 200'), skill: z.string().describe('Habilidade principal e nível'), target },
    text: (a) => `${a.classe} nível ${a.nivel}, habilidade ${a.skill}, contra ${or(a.target, 'um chefe real (diga qual)')}. ` +
      'Monte a melhor build possível, mostrando os atributos que você escolheu, e devolva o link.',
  },
  {
    name: 'entender-dano',
    title: 'Entender de onde vem o dano',
    description: 'Explica passo a passo o cálculo do golpe e o que mais pesa nele.',
    args: { link, target },
    text: (a) => `Na build ${a.link}, contra ${or(a.target, 'um chefe real (diga qual)')}, explique passo a passo de onde vem o dano do golpe, ` +
      'o que mais pesa na fórmula e onde vale investir (refino, grau, atributos).',
  },
  {
    name: 'distribuir-atributos',
    title: 'Distribuir atributos',
    description: 'Redistribui os pontos de atributo para o seu alvo.',
    args: { link, target, goal },
    text: (a) => `Na build ${a.link}, redistribua meus atributos para ${or(a.target, 'um chefe real (diga qual)')}, objetivo ${or(a.goal, 'DPS sustentado')}. ` +
      'Mostre a distribuição atual contra a sugerida e o ganho.',
  },
  {
    name: 'mobs-e-chefe',
    title: 'Otimizar para mobs e chefe',
    description: 'Otimiza olhando monstro normal e chefe ao mesmo tempo, em vez de um só.',
    args: { link, normal: z.string().optional().describe('Monstro normal'), boss: z.string().optional().describe('Chefe') },
    text: (a) => `Minha build ${a.link} serve para mobs normais e para chefe. Otimize olhando os dois alvos (normal: ${or(a.normal, 'escolha um de tamanho Médio')}, ` +
      `chefe: ${or(a.boss, 'escolha um chefe real')}), não só um. Diga o que melhora em cada um.`,
  },
];

export function registerPrompts(server: McpServer): void {
  for (const spec of PROMPTS) {
    server.registerPrompt(
      spec.name,
      { title: spec.title, description: spec.description, argsSchema: spec.args },
      (args: Args) => ({
        messages: [{ role: 'user' as const, content: { type: 'text' as const, text: spec.text(args) } }],
      }),
    );
  }
}
