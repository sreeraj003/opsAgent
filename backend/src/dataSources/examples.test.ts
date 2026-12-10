import { describe, expect, it } from 'vitest';
import { questionKey, similarExamples, type Example } from './examples.js';
import { templateAnswer } from './pipeline.js';

const example = (question: string, verified = false): Example => ({
  id: question,
  question,
  sql: 'SELECT 1',
  explanation: '',
  verified,
  useCount: 1,
  createdAt: '',
  lastUsedAt: '',
});

describe('questionKey', () => {
  it('ignores case, spacing and end punctuation', () => {
    expect(questionKey('  Who   sold the MOST?! ')).toBe('who sold the most');
    expect(questionKey('who sold the most')).toBe(questionKey('Who sold the most?'));
  });
});

describe('similarExamples', () => {
  it('picks questions that share words, verified first on ties', () => {
    const saved = [example('Total revenue by region'), example('Total revenue by region', true), example('List all customers')];
    const picked = similarExamples('What was revenue per region?', saved, 2);
    expect(picked.map((e) => [e.question, e.verified])).toEqual([
      ['Total revenue by region', true],
      ['Total revenue by region', false],
    ]);
    expect(similarExamples('hello', saved, 3)).toEqual([]);
  });
});

describe('templateAnswer', () => {
  it('answers no rows and single values without the model', () => {
    expect(templateAnswer({ rows: [], truncated: false }, 'Orders in 2030')).toBe('I found no matching data for that (Orders in 2030).');
    expect(templateAnswer({ rows: [{ paid: 1234.567 }], truncated: false }, 'Revenue from paid orders.')).toBe(
      'Revenue from paid orders: 1,234.57.',
    );
    expect(templateAnswer({ rows: [{ total_orders: '42' }], truncated: false }, '')).toBe('Total orders: 42.');
  });

  it('leaves anything else to the model', () => {
    expect(templateAnswer({ rows: [{ a: 1, b: 2 }], truncated: false }, '')).toBeUndefined();
    expect(templateAnswer({ rows: [{ a: 1 }, { a: 2 }], truncated: false }, '')).toBeUndefined();
    expect(templateAnswer({ rows: [{ a: { nested: true } }], truncated: false }, '')).toBeUndefined();
  });
});
