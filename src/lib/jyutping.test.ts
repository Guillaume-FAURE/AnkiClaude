import { describe, expect, it } from 'vitest';
import { charReadings, checkReading, describeIssues, dictionaryReading, loadJyutping, lookupUrl, referenceBlock, wordReading, type JyutpingDict } from './jyutping';

const fake: JyutpingDict = {
  getJyutpingCandidates: (s) => [[s, { 唞: ['tau2'], 氣: ['hei3'], 平: ['ping4', 'peng4'] }[s] ?? []]],
  getJyutpingText: (s) => s.replace('唞', 'tau2 ').replace('氣', 'hei3 '),
};

describe('checkReading', () => {
  it('flags a syllable the dictionary does not know', () => {
    const check = checkReading(fake, '唞', 'teoi5');
    expect(check).toEqual({ aligned: true, issues: [{ char: '唞', given: 'teoi5', known: ['tau2'] }] });
    expect(describeIssues(check)[0]).toContain('tau2');
  });

  it('accepts any known reading, including the colloquial one', () => {
    expect(checkReading(fake, '唞氣', 'tau2 hei3').issues).toEqual([]);
    expect(checkReading(fake, '平', 'peng4').issues).toEqual([]);
  });

  it('reports a syllable count mismatch and ignores unknown characters', () => {
    expect(checkReading(fake, '唞氣', 'tau2').aligned).toBe(false);
    expect(checkReading(fake, '嘢', 'je5').issues).toEqual([]);
    expect(checkReading(fake, 'abc', 'x').issues).toEqual([]);
  });
});

describe('referenceBlock', () => {
  it('lists each character once with its readings', () => {
    const block = referenceBlock(fake, ['唞氣', '唞 平']);
    expect(block).toContain('唞 : tau2');
    expect(block).toContain('平 : ping4 / peng4');
    expect(block.match(/唞 :/g)).toHaveLength(1);
  });

  it('is empty without Chinese characters', () => {
    expect(referenceBlock(fake, ['hello'])).toBe('');
  });
});

describe('the bundled dictionary', () => {
  it('knows 唞 as tau2 and rejects the invented teoi5', async () => {
    const dict = await loadJyutping();
    expect(charReadings(dict, '唞').get('唞')).toContain('tau2');
    expect(wordReading(dict, '唞氣')).toBe('tau2 hei3');
    expect(checkReading(dict, '唞', 'teoi5').issues).toHaveLength(1);
    expect(checkReading(dict, '唞吓', 'tau2 haa5').issues).toEqual([]);
    expect(checkReading(dict, '平', 'peng4').issues).toEqual([]);
  });
});

describe('dictionaryReading', () => {
  it('replaces only the syllables the dictionary does not know', () => {
    expect(dictionaryReading(fake, '唞氣', 'teoi5 hei3')).toBe('tau2 hei3');
    expect(dictionaryReading(fake, '平', 'peng4')).toBeNull();
  });

  it('falls back to the whole-word reading when syllables do not line up', () => {
    expect(dictionaryReading(fake, '唞氣', 'tau2')).toBe('tau2 hei3');
  });

  it('gives nothing for characters the dictionary does not know', () => {
    expect(dictionaryReading(fake, '嘢', 'je5')).toBeNull();
  });
});

describe('lookupUrl', () => {
  it('links to the entry of the word', () => {
    expect(lookupUrl('唞')).toBe('https://en.wiktionary.org/wiki/%E5%94%9E');
  });
});
