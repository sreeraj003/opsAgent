import { describe, expect, it } from 'vitest'
import { CHAT_LIMITS, trimHistory } from '../api/ai'
import { completeSentencesEnd, splitForSpeech, toSpeakableText } from './speechSynthesis'

describe('toSpeakableText', () => {
  it('drops markdown so it is not read aloud', () => {
    expect(
      toSpeakableText('## Steps\n- **Restart** the `api`\n- See [docs](https://x.io/a)\n```sh\nls\n```'),
    ).toBe('Steps Restart the api See docs (code omitted)')
    expect(toSpeakableText('Go to https://example.com/x now')).toBe('Go to a link now')
  })
})

describe('splitForSpeech', () => {
  it('keeps chunks short and splits on sentences', () => {
    const text = 'First sentence. '.repeat(30)
    const chunks = splitForSpeech(text)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200)
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(text.trim())
  })

  it('splits one very long sentence on spaces', () => {
    const chunks = splitForSpeech('word '.repeat(100).trim())
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200)
  })
})

describe('trimHistory', () => {
  it('keeps the newest turns within the backend limits', () => {
    const turns = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `m${i}`,
    }))
    const kept = trimHistory(turns)
    expect(kept).toHaveLength(CHAT_LIMITS.maxMessages)
    expect(kept.at(-1)!.content).toBe('m29')
  })

  it('caps long messages and total size', () => {
    const long = { role: 'assistant' as const, content: 'x'.repeat(9000) }
    const kept = trimHistory([long, long, long, long, long, { role: 'user', content: 'hi' }])
    expect(kept.every((t) => t.content.length <= CHAT_LIMITS.maxMessageChars)).toBe(true)
    expect(kept.reduce((n, t) => n + t.content.length, 0)).toBeLessThanOrEqual(
      CHAT_LIMITS.maxTotalChars,
    )
    expect(kept.at(-1)).toEqual({ role: 'user', content: 'hi' })
  })
})

describe('completeSentencesEnd', () => {
  it('finds where the finished sentences end in text that is still arriving', () => {
    expect(completeSentencesEnd('Revenue was 3.5')).toBe(0)
    expect(completeSentencesEnd('Revenue was 3.5 million. Top rep')).toBe('Revenue was 3.5 million. '.length)
    expect(completeSentencesEnd('Done! Really? Yes.')).toBe('Done! Really? '.length)
    expect(completeSentencesEnd('He said "hi." Then')).toBe('He said "hi." '.length)
  })
})
