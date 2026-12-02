import { describe, expect, it } from 'vitest';
import type { Card, Deck } from '../db';
import { emptyCard } from '../db';
import { assistantPrompt, mentionedCards, parseReply, systemPrompt } from './ai';
import type { JyutpingDict } from './jyutping';

describe('parseReply', () => {
  it('keeps complete new cards and only the changed fields of updates', () => {
    const reply = parseReply(
      JSON.stringify({
        message: ' Voici 1 carte. ',
        new_cards: [
          { word: '埋單', pronunciation: 'maai4 daan1', translation: 'L’addition', secondary: 'the bill', example: '', example_translation: '' },
          { word: '', pronunciation: '', translation: 'vide', secondary: '', example: '', example_translation: '' },
        ],
        updates: [
          { card_id: 3, word: null, pronunciation: null, translation: 'Merci (service)', secondary: null, example: null, example_translation: null },
          { card_id: 4, word: null, pronunciation: null, translation: null, secondary: null, example: null, example_translation: null },
        ],
      }),
    );
    expect(reply.message).toBe('Voici 1 carte.');
    expect(reply.newCards).toHaveLength(1);
    expect(reply.newCards[0].word).toBe('埋單');
    expect(reply.updates).toEqual([{ card_id: 3, changes: { translation: 'Merci (service)' } }]);
  });

  it('rejects text that is not JSON', () => {
    expect(() => parseReply('pas du json')).toThrow();
  });
});

const deck = {
  id: 1,
  name: 'Cantonais',
  description: '',
  targetLang: 'yue',
  nativeLang: 'fr',
  secondaryLang: '',
  transcription: 'jyutping',
  direction: 'both',
  voiceURI: '',
  newPerDay: 10,
} as unknown as Deck;

const card = (id: number, word: string, pronunciation: string): Card => ({
  ...emptyCard(1),
  id,
  word,
  pronunciation,
  translation: 'x',
});

const dict: JyutpingDict = {
  getJyutpingCandidates: (s) => [[s, { 唞: ['tau2'], 氣: ['hei3'], 食: ['sik6'] }[s] ?? []]],
  getJyutpingText: (s) => s,
};

describe('systemPrompt', () => {
  it('leaves the last word to the user and forbids citing unread sources', () => {
    const prompt = systemPrompt(deck);
    expect(prompt).toContain('mets toujours cette modification dans updates');
    expect(prompt).toContain('Ne refuse jamais');
    expect(prompt).toContain('« oui », « change »');
    expect(prompt).toContain('tu ne peux pas ouvrir de lien');
    expect(prompt).toContain('Ne prétends jamais qu’une source');
  });
});

describe('mentionedCards', () => {
  const cards = [card(1, '唞', 'teoi5'), card(2, '唞氣', 'tau2 hei3'), card(3, '食', 'sik6')];

  it('finds cards by word or #id, longest words first', () => {
    expect(mentionedCards(cards, 'corrige le jyutping de 唞氣').map((c) => c.id)).toEqual([2, 1]);
    expect(mentionedCards(cards, 'regarde #3').map((c) => c.id)).toEqual([3]);
    expect(mentionedCards(cards, 'bonjour')).toEqual([]);
  });
});

describe('assistantPrompt', () => {
  it('adds dictionary readings and flags cards that disagree with it', () => {
    const cards = [card(7, '唞', 'teoi5'), card(8, '食', 'sik6')];
    const prompt = assistantPrompt(cards, [], 'corrige le jyutping de 唞 en tau2', dict);
    expect(prompt).toContain('#7 | 唞 | teoi5 (⚠ dictionnaire : 唞 tau2)');
    expect(prompt).toContain('#8 | 食 | sik6 |');
    expect(prompt).toContain('Lectures de référence');
    expect(prompt).toContain('唞 : tau2');
    expect(prompt).toMatch(/Demande : corrige le jyutping de 唞 en tau2$/);
  });

  it('keeps the earlier request in view when the user only confirms', () => {
    const cards = [card(7, '唞', 'teoi5')];
    const turns = [
      { role: 'user' as const, text: 'corrige 唞 en tau2' },
      { role: 'assistant' as const, text: 'Je ne suis pas sûr.' },
    ];
    const prompt = assistantPrompt(cards, turns, 'oui, change', dict);
    expect(prompt).toContain('唞 : tau2');
    expect(prompt).toContain('Utilisateur : corrige 唞 en tau2');
  });

  it('works without a dictionary', () => {
    const prompt = assistantPrompt([card(7, '唞', 'teoi5')], [], 'corrige', null);
    expect(prompt).not.toContain('Lectures de référence');
    expect(prompt).toContain('#7 | 唞 | teoi5 |');
  });
});
