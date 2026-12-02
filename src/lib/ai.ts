import Anthropic, {
  APIConnectionError,
  AuthenticationError,
  BadRequestError,
  PermissionDeniedError,
  RateLimitError,
} from '@anthropic-ai/sdk';
import type { Card, Deck } from '../db';
import { checkReading, loadJyutping, referenceBlock, type JyutpingDict } from './jyutping';
import { languageLabel, transcriptionLabel } from './languages';
import type { AiSettings } from './settings';
import { recordUsage, responseCost } from './usage';

/** Card content as exchanged with the model ('' when absent). */
export interface CardDraft {
  word: string;
  pronunciation: string;
  translation: string;
  secondary: string;
  example: string;
  example_translation: string;
}

export interface CardUpdate {
  card_id: number;
  /** Only the fields the model wants to change. */
  changes: Partial<CardDraft>;
}

export interface AssistantReply {
  message: string;
  newCards: CardDraft[];
  updates: CardUpdate[];
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

const FIELDS = ['word', 'pronunciation', 'translation', 'secondary', 'example', 'example_translation'] as const;

const nullableString = { type: ['string', 'null'] };

const REPLY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['message', 'new_cards', 'updates'],
  properties: {
    message: { type: 'string', description: 'Réponse courte à afficher, en français.' },
    new_cards: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [...FIELDS],
        properties: Object.fromEntries(FIELDS.map((f) => [f, { type: 'string' }])),
      },
    },
    updates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['card_id', ...FIELDS],
        properties: {
          card_id: { type: 'integer' },
          ...Object.fromEntries(FIELDS.map((f) => [f, nullableString])),
        },
      },
    },
  },
};

export class AiError extends Error {}

function client(ai: AiSettings) {
  if (!ai.apiKey) throw new AiError('Ajoutez votre clé API dans la page Compte pour utiliser l’assistant.');
  // The key belongs to the user and never leaves their device except to call the API.
  return new Anthropic({ apiKey: ai.apiKey, dangerouslyAllowBrowser: true });
}

function friendlyError(err: unknown): Error {
  if (err instanceof AiError) return err;
  if (err instanceof AuthenticationError) return new AiError('Clé API refusée. Vérifiez-la dans la page Compte.');
  if (err instanceof PermissionDeniedError) return new AiError('Cette clé n’a pas accès à ce modèle.');
  if (err instanceof RateLimitError) return new AiError('Trop de requêtes pour le moment. Réessayez dans un instant.');
  if (err instanceof BadRequestError) return new AiError(`Requête refusée par l’API : ${err.message}`);
  if (err instanceof APIConnectionError) return new AiError('Impossible de joindre l’API. Êtes-vous connecté à internet ?');
  return err instanceof Error ? err : new Error(String(err));
}

/** Spoken Cantonese, not Standard Written Chinese read aloud in Cantonese. */
const CANTONESE_RULES = [
  'Cantonais parlé (important) :',
  '- word, example et leur transcription doivent être du cantonais tel qu’on le parle à Hong Kong (口語), jamais du chinois écrit standard (書面語) lu en cantonais.',
  '- Utilise le vocabulaire et les caractères oraux : 佢 / 佢哋 et non 他 / 他們, 係 et non 是, 唔 et non 不, 冇 et non 沒有, 嘅 et non 的, 喺 et non 在, 睇 et non 看, 食 et non 吃, 講 et non 說, 咗 pour l’accompli, 啲, 嘢, 乜嘢, 點解, 邊度, etc.',
  '- Dans le Jyutping, utilise la lecture orale (白讀) quand c’est celle qu’on emploie à l’oral : 平 peng4 (bon marché), 聽 teng1, 靚 leng3, 請 ceng2, 名 meng2 (個名), 頸 geng2, et non la lecture littéraire (文讀).',
  '- Le Jyutping transcrit exactement les caractères de word ou de l’exemple, syllabe par syllabe, avec les tons en chiffres (1 à 6).',
  '- Si un mot demandé n’existe qu’à l’écrit, donne son équivalent oral et signale-le dans message.',
  '- Lectures : la demande explicite de l’utilisateur passe en premier, puis les lectures de référence du dictionnaire fournies dans la demande, et seulement ensuite ta mémoire. Si tu penses que le dictionnaire se trompe, propose quand même sa lecture et explique ton doute dans message. Ne crée jamais de lecture qui n’existe pas.',
  '- Quand tu cites une lecture du dictionnaire dans message, nomme-le (« d’après to-jyutping »).',
];

export function systemPrompt(deck: Deck): string {
  const target = languageLabel(deck.targetLang);
  const native = languageLabel(deck.nativeLang);
  const secondary = deck.secondaryLang ? languageLabel(deck.secondaryLang) : '';
  const transcription = deck.transcription !== 'none' ? transcriptionLabel(deck.transcription) : '';
  return [
    'Tu es l’assistant d’une application de cartes mémoire (répétition espacée) pour apprendre les langues.',
    `Deck « ${deck.name} » : langue étudiée ${target}, traduction en ${native}.`,
    'Champs d’une carte :',
    `- word : le mot ou l’expression en ${target}, dans son écriture usuelle${deck.targetLang === 'yue' ? ' (caractères traditionnels de Hong Kong, registre oral cantonais)' : ''}.`,
    transcription
      ? `- pronunciation : la transcription ${transcription} de word.`
      : '- pronunciation : chaîne vide (pas de transcription pour ce deck).',
    `- translation : la traduction en ${native}, courte et naturelle.`,
    secondary
      ? `- secondary : la traduction en ${secondary}.`
      : '- secondary : chaîne vide (pas de traduction secondaire pour ce deck).',
    `- example : une phrase d’exemple courte et courante en ${target} utilisant word.`,
    `- example_translation : la traduction de l’exemple en ${native}${transcription ? `, précédée de sa transcription ${transcription} puis « — »` : ''}.`,
    ...(deck.targetLang === 'yue' ? CANTONESE_RULES : []),
    'Règles :',
    '- new_cards : les cartes à créer. N’ajoute pas de mot déjà présent dans le deck.',
    '- updates : les corrections de cartes existantes, identifiées par card_id ; mets null pour chaque champ inchangé.',
    '- De ta propre initiative, ne change rien que l’utilisateur n’a pas demandé ; si tu repères une erreur manifeste, propose sa correction et signale-la dans message.',
    'L’utilisateur a le dernier mot :',
    '- Quand il demande explicitement de modifier une carte (prononciation, traduction, mot…), mets toujours cette modification dans updates, telle qu’il l’a demandée, même si tu n’es pas d’accord. Ne refuse jamais. Si tu as un doute, exprime-le en une phrase dans message, sans retirer la modification : c’est lui qui valide.',
    '- S’il confirme après un avertissement (« oui », « change », « applique », « je suis sûr »), propose la modification dans updates sans redemander.',
    '- Il peut s’appuyer sur un dictionnaire ou un locuteur natif : tiens-en compte plutôt que de répéter ton avis.',
    'Sources :',
    '- Tu n’as accès ni à internet ni aux dictionnaires en ligne et tu ne peux pas ouvrir de lien. Ne prétends jamais qu’une source (CantoDict, words.hk, Wiktionary…) confirme quelque chose ; tu ne peux citer que les lectures de référence fournies dans la demande.',
    '- message : une réponse brève en français qui résume ce que tu proposes. L’utilisateur validera les cartes avant leur ajout.',
  ].join('\n');
}

function deckContext(cards: Card[], dict: JyutpingDict | null): string {
  if (!cards.length) return 'Le deck est vide.';
  const lines = cards.slice(0, 400).map((c) => {
    const check = dict && c.pronunciation ? checkReading(dict, c.word, c.pronunciation) : null;
    const flag = check?.issues.length
      ? ` (⚠ dictionnaire : ${check.issues.map((i) => `${i.char} ${i.known.join('/')}`).join(', ')})`
      : '';
    return `#${c.id} | ${c.word} | ${c.pronunciation}${flag} | ${c.translation} | ${c.secondary}`;
  });
  return `Cartes existantes (id | mot | prononciation | traduction | traduction secondaire) :\n${lines.join('\n')}`;
}

/** Cards the user names in a message, by word or by #id (longest words first). */
export function mentionedCards(cards: Card[], text: string, limit = 5): Card[] {
  const ids = new Set(Array.from(text.matchAll(/#(\d+)/g), (m) => Number(m[1])));
  return cards
    .filter((c) => ids.has(c.id) || (c.word.trim() !== '' && text.includes(c.word.trim())))
    .sort((a, b) => b.word.length - a.word.length)
    .slice(0, limit);
}

/** Dictionary for Cantonese decks; null for other languages or if it fails to load. */
async function dictFor(deck: Deck): Promise<JyutpingDict | null> {
  if (deck.targetLang !== 'yue' || deck.transcription !== 'jyutping') return null;
  return loadJyutping().catch(() => null);
}

function references(dict: JyutpingDict | null, texts: string[]): string {
  const block = dict ? referenceBlock(dict, texts) : '';
  return block ? `${block}\n\n` : '';
}

function history(turns: ChatTurn[]): string {
  const recent = turns.slice(-8);
  if (!recent.length) return '';
  return (
    'Échanges précédents de cette conversation :\n' +
    recent.map((t) => `${t.role === 'user' ? 'Utilisateur' : 'Assistant'} : ${t.text}`).join('\n') +
    '\n\n'
  );
}

function usesServerFallback(model: string) {
  return model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5';
}

async function request(ai: AiSettings, deck: Deck, userText: string): Promise<AssistantReply> {
  const anthropic = client(ai);
  try {
    const response = await anthropic.beta.messages.create({
      model: ai.model,
      max_tokens: 16000,
      system: systemPrompt(deck),
      messages: [{ role: 'user', content: userText }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: REPLY_SCHEMA } },
      ...(usesServerFallback(ai.model)
        ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
        : {}),
    });
    // Every answered request is billed, even a refusal: count it before checking.
    await recordUsage(responseCost(ai.model, response), response.usage).catch(() => {});
    if (response.stop_reason === 'refusal') throw new AiError('L’IA a refusé cette demande.');
    if (response.stop_reason === 'max_tokens') throw new AiError('Réponse trop longue : demandez moins de cartes à la fois.');
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    return parseReply(text);
  } catch (err) {
    throw friendlyError(err);
  }
}

export function parseReply(text: string): AssistantReply {
  let raw: {
    message?: string;
    new_cards?: Partial<CardDraft>[];
    updates?: ({ card_id: number } & Partial<Record<keyof CardDraft, string | null>>)[];
  };
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AiError('Réponse de l’IA illisible. Réessayez.');
  }
  const clean = (s: unknown) => (typeof s === 'string' ? s.trim() : '');
  return {
    message: clean(raw.message),
    newCards: (raw.new_cards ?? [])
      .map((c) => Object.fromEntries(FIELDS.map((f) => [f, clean(c[f])])) as unknown as CardDraft)
      .filter((c) => c.word && c.translation),
    updates: (raw.updates ?? [])
      .map((u) => ({
        card_id: u.card_id,
        changes: Object.fromEntries(
          FIELDS.flatMap((f) => (typeof u[f] === 'string' ? [[f, (u[f] as string).trim()]] : [])),
        ) as Partial<CardDraft>,
      }))
      .filter((u) => Number.isInteger(u.card_id) && Object.keys(u.changes).length > 0),
  };
}

/** Builds the user message for the assistant; exported for tests. */
export function assistantPrompt(cards: Card[], turns: ChatTurn[], text: string, dict: JyutpingDict | null) {
  const recentUser = turns.filter((t) => t.role === 'user').slice(-3).map((t) => t.text);
  const named = [text, ...recentUser].flatMap((t) => mentionedCards(cards, t));
  const refs = references(dict, [text, ...recentUser, ...named.flatMap((c) => [c.word, c.example])]);
  return `${deckContext(cards, dict)}\n\n${refs}${history(turns)}Demande : ${text}`;
}

export async function askAssistant(ai: AiSettings, deck: Deck, cards: Card[], turns: ChatTurn[], text: string) {
  return request(ai, deck, assistantPrompt(cards, turns, text, await dictFor(deck)));
}

/** Fills the empty fields of a card being written by hand. */
export async function completeCard(ai: AiSettings, deck: Deck, draft: CardDraft): Promise<CardDraft> {
  const known = FIELDS.filter((f) => draft[f]).map((f) => `${f} : ${draft[f]}`).join('\n');
  const refs = references(await dictFor(deck), [draft.word, draft.example]);
  const reply = await request(
    ai,
    deck,
    `${refs}Complète cette carte en gardant les champs déjà remplis tels quels. Renvoie exactement une carte dans new_cards et aucune mise à jour.\n${known}`,
  );
  const card = reply.newCards[0];
  if (!card) throw new AiError(reply.message || 'L’IA n’a pas pu compléter la carte.');
  return Object.fromEntries(FIELDS.map((f) => [f, draft[f] || card[f]])) as unknown as CardDraft;
}

/** Checks the key without spending tokens. */
export async function testConnection(ai: AiSettings): Promise<string> {
  try {
    const info = await client(ai).models.retrieve(ai.model);
    return info.display_name;
  } catch (err) {
    throw friendlyError(err);
  }
}

export function draftFromCard(card: Card): CardDraft {
  return {
    word: card.word,
    pronunciation: card.pronunciation,
    translation: card.translation,
    secondary: card.secondary,
    example: card.example,
    example_translation: card.exampleTranslation,
  };
}

export function cardFieldsFromDraft(d: Partial<CardDraft>): Partial<Card> {
  const out: Partial<Card> = {};
  if (d.word !== undefined) out.word = d.word;
  if (d.pronunciation !== undefined) out.pronunciation = d.pronunciation;
  if (d.translation !== undefined) out.translation = d.translation;
  if (d.secondary !== undefined) out.secondary = d.secondary;
  if (d.example !== undefined) out.example = d.example;
  if (d.example_translation !== undefined) out.exampleTranslation = d.example_translation;
  return out;
}
