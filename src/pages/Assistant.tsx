import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { CloseIcon, MicIcon, SendIcon, SparkleIcon } from '../components/Icons';
import { db, emptyCard, type Card } from '../db';
import { askAssistant, cardFieldsFromDraft, mentionedCards, type AssistantReply, type CardDraft, type ChatTurn } from '../lib/ai';
import { checkReading, describeIssues, DICT_SOURCE, dictionaryReading, loadJyutping, lookupUrl, type JyutpingDict } from '../lib/jyutping';
import { languageLabel } from '../lib/languages';
import { getSetting, isSmallModel, modelName, STRONG_MODEL, useSetting } from '../lib/settings';
import { wordClass } from './DeckPage';

interface Entry {
  role: 'user' | 'assistant';
  text: string;
  reply?: AssistantReply;
  /** Checked proposals: `n<i>` for new cards, `u<i>` for updates. */
  selected?: Set<string>;
  /** Cards targeted by the updates, as they were when the reply arrived. */
  originals?: Map<number, Card>;
  applied?: string;
  error?: boolean;
  /** Model used for this one request when it is not the default one. */
  model?: string;
  /** Existing cards the user named, offered for manual editing. */
  mentioned?: Card[];
  /** Proposals where the user kept the AI's reading over the dictionary's. */
  aiReading?: Set<string>;
}

interface ReadingInfo {
  /** The dictionary's reading when it differs from the proposal, else null. */
  fromDict: string | null;
  warnings: string[];
}

const FIELD_LABELS: Record<keyof CardDraft, string> = {
  word: 'Mot',
  pronunciation: 'Prononciation',
  translation: 'Traduction',
  secondary: 'Traduction secondaire',
  example: 'Exemple',
  example_translation: 'Traduction de l’exemple',
};

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onend: () => void;
  start: () => void;
  stop: () => void;
};

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as (new () => SpeechRecognitionLike) | null;
}

export default function Assistant() {
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const decks = useLiveQuery(() => db.decks.toArray());
  const ai = useSetting('ai');
  const [deckId, setDeckId] = useState<number | null>(null);
  const cards = useLiveQuery(() => (deckId === null ? [] : db.cards.where('deckId').equals(deckId).toArray()), [deckId]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const recognition = useRef<SpeechRecognitionLike | null>(null);
  const logEnd = useRef<HTMLDivElement>(null);
  const focusCardId = Number(search.get('card')) || null;
  const [dict, setDict] = useState<JyutpingDict | null>(null);

  useEffect(() => {
    if (!decks || deckId !== null) return;
    const requested = Number(search.get('deck'));
    const initial = decks.find((d) => d.id === requested) ?? decks[decks.length - 1];
    if (initial) setDeckId(initial.id);
  }, [decks, deckId, search]);

  useEffect(() => {
    logEnd.current?.scrollIntoView({ behavior: 'smooth' });
  }, [entries, busy]);

  const deck = decks?.find((d) => d.id === deckId);
  const focusCard = cards?.find((c) => c.id === focusCardId);
  const usesJyutping = deck?.targetLang === 'yue' && deck.transcription === 'jyutping';

  useEffect(() => {
    if (usesJyutping) loadJyutping().then(setDict, () => setDict(null));
  }, [usesJyutping]);

  /** How a proposed word / pronunciation pair compares with the dictionary (null: nothing to check). */
  function readingInfo(word: string, pronunciation: string): ReadingInfo | null {
    if (!dict || !usesJyutping || !pronunciation || !/\p{Script=Han}/u.test(word)) return null;
    return {
      fromDict: dictionaryReading(dict, word, pronunciation),
      warnings: describeIssues(checkReading(dict, word, pronunciation)),
    };
  }

  /** The reading to save: the dictionary's by default when it disagrees with the AI. */
  function chosenReading(entry: Entry, key: string, word: string, pronunciation: string): string {
    const fromDict = readingInfo(word, pronunciation)?.fromDict;
    return fromDict && !entry.aiReading?.has(key) ? fromDict : pronunciation;
  }

  function chooseReading(index: number, key: string, useAi: boolean) {
    setEntries((list) =>
      list.map((e, i) => {
        if (i !== index) return e;
        const aiReading = new Set(e.aiReading);
        if (useAi) aiReading.add(key);
        else aiReading.delete(key);
        return { ...e, aiReading };
      }),
    );
  }

  /** Source of a proposed reading, with a choice when the dictionary disagrees. */
  function readingSource(entry: Entry, index: number, key: string, word: string, pronunciation: string) {
    const info = readingInfo(word, pronunciation);
    if (!info) return null;
    const source = (
      <>
        <a href={DICT_SOURCE.url} target="_blank" rel="noreferrer">
          {DICT_SOURCE.name}
        </a>{' '}
        ·{' '}
        <a href={lookupUrl(word)} target="_blank" rel="noreferrer">
          vérifier « {word} »
        </a>
      </>
    );
    if (!info.fromDict) {
      return (
        <div className="reading-source small">
          {info.warnings.length ? (
            info.warnings.map((w) => (
              <span key={w} className="warn" style={{ display: 'block' }}>
                ⚠ {w}
              </span>
            ))
          ) : (
            <span className="muted">
              ✓ {pronunciation} — d’après {source}
            </span>
          )}
        </div>
      );
    }
    const useAi = !!entry.aiReading?.has(key);
    return (
      <div className="reading-source small" role="radiogroup" aria-label={`Prononciation de ${word}`}>
        {info.warnings.map((w) => (
          <span key={w} className="warn" style={{ display: 'block' }}>
            ⚠ {w}
          </span>
        ))}
        <label className="reading-option">
          <input type="radio" name={`r${index}-${key}`} checked={!useAi} disabled={!!entry.applied} onChange={() => chooseReading(index, key, false)} />
          <span>
            <strong>{info.fromDict}</strong> — d’après {source}
          </span>
        </label>
        <label className="reading-option">
          <input type="radio" name={`r${index}-${key}`} checked={useAi} disabled={!!entry.applied} onChange={() => chooseReading(index, key, true)} />
          <span>
            <strong>{pronunciation}</strong> — proposé par l’IA
          </span>
        </label>
      </div>
    );
  }

  function turnsOf(list: Entry[]): ChatTurn[] {
    return list.filter((e) => !e.error).map((e) => ({ role: e.role, text: e.text }));
  }

  async function send(text: string, opts: { model?: string; turns?: ChatTurn[] } = {}) {
    const prompt = text.trim();
    if (!prompt || !deck || !cards || busy) return;
    const turns = opts.turns ?? turnsOf(entries);
    setEntries((list) => [...list, { role: 'user', text: prompt, model: opts.model }]);
    setInput('');
    setBusy(true);
    const mentioned = mentionedCards(cards, prompt, 3);
    try {
      const settings = await getSetting('ai');
      const reply = await askAssistant(opts.model ? { ...settings, model: opts.model } : settings, deck, cards, turns, prompt);
      const selected = new Set([...reply.newCards.map((_, i) => `n${i}`), ...reply.updates.map((_, i) => `u${i}`)]);
      const originals = new Map(cards.filter((c) => reply.updates.some((u) => u.card_id === c.id)).map((c) => [c.id, c]));
      setEntries((list) => [
        ...list,
        { role: 'assistant', text: reply.message || 'Voici mes propositions.', reply, selected, originals, model: opts.model, mentioned },
      ]);
    } catch (err) {
      setEntries((list) => [...list, { role: 'assistant', text: (err as Error).message, error: true, model: opts.model, mentioned }]);
    } finally {
      setBusy(false);
    }
  }

  /** Asks the same question again with a stronger model, for this request only. */
  function retryWithStrongModel(index: number) {
    const question = entries[index - 1];
    if (question?.role !== 'user') return;
    void send(question.text, { model: STRONG_MODEL, turns: turnsOf(entries.slice(0, index - 1)) });
  }

  function toggle(index: number, key: string) {
    setEntries((list) =>
      list.map((e, i) => {
        if (i !== index || !e.selected) return e;
        const selected = new Set(e.selected);
        if (selected.has(key)) selected.delete(key);
        else selected.add(key);
        return { ...e, selected };
      }),
    );
  }

  async function apply(index: number) {
    const entry = entries[index];
    if (!entry.reply || !entry.selected || !deck) return;
    const toAdd = entry.reply.newCards.flatMap((c, i) =>
      entry.selected!.has(`n${i}`) ? [{ ...c, pronunciation: chosenReading(entry, `n${i}`, c.word, c.pronunciation) }] : [],
    );
    const toUpdate = entry.reply.updates.flatMap((u, i) => {
      const original = entry.originals?.get(u.card_id);
      if (!entry.selected!.has(`u${i}`) || !original) return [];
      if (u.changes.pronunciation === undefined) return [u];
      const word = u.changes.word ?? original.word;
      return [{ ...u, changes: { ...u.changes, pronunciation: chosenReading(entry, `u${i}`, word, u.changes.pronunciation) } }];
    });
    await db.transaction('rw', db.cards, async () => {
      await db.cards.bulkAdd(toAdd.map((d) => ({ ...emptyCard(deck.id), ...cardFieldsFromDraft(d) })));
      for (const u of toUpdate) await db.cards.update(u.card_id, cardFieldsFromDraft(u.changes));
    });
    const parts = [
      toAdd.length && `${toAdd.length} carte${toAdd.length > 1 ? 's' : ''} ajoutée${toAdd.length > 1 ? 's' : ''}`,
      toUpdate.length && `${toUpdate.length} carte${toUpdate.length > 1 ? 's' : ''} modifiée${toUpdate.length > 1 ? 's' : ''}`,
    ].filter(Boolean);
    setEntries((list) => list.map((e, i) => (i === index ? { ...e, applied: parts.join(' · ') || 'Rien n’a été appliqué' } : e)));
  }

  function toggleDictation() {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = 'fr-FR';
    rec.interimResults = false;
    rec.onresult = (e) => {
      const text = Array.from(e.results).map((r) => r[0].transcript).join(' ');
      setInput((v) => (v ? `${v} ${text}` : text));
    };
    rec.onend = () => setListening(false);
    recognition.current = rec;
    setListening(true);
    rec.start();
  }

  const suggestions = deck
    ? [
        focusCard ? `Vérifie et corrige la carte « ${focusCard.word} »` : null,
        'Ajoute 10 mots courants du quotidien',
        'Vérifie et corrige les traductions',
        'Ajoute un exemple aux cartes qui n’en ont pas',
        deck.secondaryLang ? `Ajoute la traduction en ${languageLabel(deck.secondaryLang).toLowerCase()} quand elle manque` : null,
      ].filter((s): s is string => !!s)
    : [];

  return (
    <div className="chat">
      <header className="chat-head">
        <div className="spread">
          <div className="row" style={{ gap: 10 }}>
            <span
              style={{
                width: 36,
                height: 36,
                borderRadius: 18,
                background: 'var(--text)',
                color: 'var(--base)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <SparkleIcon size={18} />
            </span>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>Assistant IA</h1>
          </div>
          <button type="button" className="icon-btn edge-right" aria-label="Fermer l’assistant" onClick={() => navigate(-1)}>
            <CloseIcon />
          </button>
        </div>
        {decks && decks.length > 0 && (
          <div>
            <label htmlFor="ai-deck" className="visually-hidden">
              Deck
            </label>
            <select
              id="ai-deck"
              className="input"
              style={{ minHeight: 40, fontSize: 14, width: 'auto', maxWidth: '100%' }}
              value={deckId ?? ''}
              onChange={(e) => {
                setDeckId(Number(e.target.value));
                setEntries([]);
              }}
            >
              {decks.map((d) => (
                <option key={d.id} value={d.id}>
                  Deck : {d.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </header>

      <div className="chat-log">
        {decks && decks.length === 0 && (
          <div className="notice">
            Créez d’abord un deck : l’assistant y ajoutera ses cartes. <Link to="/deck/new" style={{ fontWeight: 600, textDecoration: 'underline' }}>Créer un deck</Link>
          </div>
        )}
        {!ai.apiKey && (
          <div className="notice">
            Pour utiliser l’assistant, ajoutez votre clé API Anthropic dans <Link to="/account" style={{ fontWeight: 600, textDecoration: 'underline' }}>Mon compte</Link>.
          </div>
        )}
        {entries.length === 0 && deck && ai.apiKey && (
          <p className="muted" style={{ fontSize: 15, lineHeight: 1.5, margin: 0 }}>
            Demandez-moi d’ajouter des mots à « {deck.name} », de corriger des traductions ou d’ajouter des exemples. Je vous montre mes propositions avant de modifier quoi que ce soit.
          </p>
        )}
        {entries.map((e, i) =>
          e.role === 'user' ? (
            <div key={i} className="bubble-user">
              {e.model && <span className="bubble-note">Redemandé à {modelName(e.model)}</span>}
              {e.text}
            </div>
          ) : (
            <div key={i} className="bubble-ai">
              <span style={e.error ? { color: 'var(--again)' } : undefined}>{e.text}</span>
              {e.reply && (e.reply.newCards.length > 0 || e.reply.updates.length > 0) && deck && (
                <>
                  <div className="card">
                    {e.reply.newCards.map((c, j) => (
                      <div key={`n${j}`} className="proposal-item">
                        <label className="proposal">
                          <input type="checkbox" checked={e.selected?.has(`n${j}`)} disabled={!!e.applied} onChange={() => toggle(i, `n${j}`)} />
                          <span className="stack grow" style={{ gap: 2 }}>
                            <span className="row" style={{ gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                              <span className={wordClass(deck.targetLang)} style={{ fontSize: 18, fontWeight: 500 }}>
                                {c.word}
                              </span>
                              {c.pronunciation && <span className="muted small">{c.pronunciation}</span>}
                            </span>
                            <span style={{ fontSize: 14 }}>
                              {c.translation}
                              {c.secondary && <span className="muted"> · {c.secondary}</span>}
                            </span>
                            {c.example && (
                              <span className="muted small">
                                <span className={wordClass(deck.targetLang)}>{c.example}</span>
                                {c.example_translation && ` — ${c.example_translation}`}
                              </span>
                            )}
                          </span>
                        </label>
                        {readingSource(e, i, `n${j}`, c.word, c.pronunciation)}
                      </div>
                    ))}
                    {e.reply.updates.map((u, j) => {
                      const original = e.originals?.get(u.card_id);
                      return (
                        <div key={`u${j}`} className="proposal-item">
                          <label className="proposal">
                            <input
                              type="checkbox"
                              checked={e.selected?.has(`u${j}`)}
                              disabled={!!e.applied || !original}
                              onChange={() => toggle(i, `u${j}`)}
                            />
                            <span className="stack grow" style={{ gap: 4 }}>
                              <span className={wordClass(deck.targetLang)} style={{ fontSize: 16, fontWeight: 600 }}>
                                Modifier « {original?.word ?? `#${u.card_id}`} »
                              </span>
                              {(Object.keys(u.changes) as (keyof CardDraft)[]).map((f) => (
                                <span key={f} className="small">
                                  <span className="muted">{FIELD_LABELS[f]} : </span>
                                  {original && <span className="old">{fieldOf(original, f) || '—'}</span>} → {u.changes[f] || '—'}
                                </span>
                              ))}
                            </span>
                          </label>
                          {u.changes.pronunciation !== undefined &&
                            readingSource(e, i, `u${j}`, u.changes.word ?? original?.word ?? '', u.changes.pronunciation)}
                        </div>
                      );
                    })}
                  </div>
                  {e.applied ? (
                    <span className="small" style={{ color: 'var(--accent)', fontWeight: 600 }}>
                      ✓ {e.applied}
                    </span>
                  ) : (
                    <button type="button" className="btn primary" disabled={!e.selected?.size} onClick={() => apply(i)}>
                      Appliquer ({e.selected?.size ?? 0})
                    </button>
                  )}
                </>
              )}
              <ReplyActions
                entry={e}
                onRetry={!e.model && isSmallModel(ai.model) ? () => retryWithStrongModel(i) : undefined}
                busy={busy}
              />
            </div>
          ),
        )}
        {busy && <span className="typing">L’assistant réfléchit…</span>}
        <div ref={logEnd} />
      </div>

      {deck && ai.apiKey && entries.length === 0 && (
        <div className="chips">
          {suggestions.map((s) => (
            <button key={s} type="button" className="chip" onClick={() => send(s)}>
              {s}
            </button>
          ))}
        </div>
      )}

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
      >
        <label htmlFor="ai-prompt" className="visually-hidden">
          Message à l’assistant
        </label>
        <textarea
          id="ai-prompt"
          rows={1}
          placeholder="Demandez à l’IA…"
          value={input}
          disabled={!deck || !ai.apiKey}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
        />
        {recognitionCtor() && (
          <button type="button" className="mic" aria-label="Dicter" aria-pressed={listening} onClick={toggleDictation}>
            <MicIcon size={20} />
          </button>
        )}
        <button type="submit" className="send" aria-label="Envoyer" disabled={!input.trim() || busy || !deck || !ai.apiKey}>
          <SendIcon size={20} />
        </button>
      </form>
    </div>
  );
}

/**
 * Ways out when the AI does not do what was asked: edit the named cards by hand,
 * or ask a stronger model this one time (the default model is left unchanged).
 */
function ReplyActions({ entry, onRetry, busy }: { entry: Entry; onRetry?: () => void; busy: boolean }) {
  const updated = new Set(entry.reply?.updates.map((u) => u.card_id) ?? []);
  const editable = (entry.mentioned ?? []).filter((c) => !updated.has(c.id));
  if (!editable.length && !onRetry) return null;
  return (
    <div className="reply-actions">
      {editable.map((c) => (
        <Link key={c.id} to={`/card/${c.id}`} className="text-btn small">
          Modifier « {c.word} » moi-même
        </Link>
      ))}
      {onRetry && (
        <button type="button" className="text-btn small" disabled={busy} onClick={onRetry}>
          Redemander à {modelName(STRONG_MODEL)} (cette fois seulement)
        </button>
      )}
    </div>
  );
}

function fieldOf(card: Card, field: keyof CardDraft): string {
  return field === 'example_translation' ? card.exampleTranslation : card[field];
}
