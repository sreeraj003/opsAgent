import { useCallback, useEffect, useRef, useState } from 'react'

// Chrome stops long utterances after about 15 seconds, so replies are read
// as a queue of sentence-sized chunks.
const MAX_CHUNK_CHARS = 200

/** Turns model output into text that sounds natural when read aloud. */
export function toSpeakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~#>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function splitForSpeech(text: string): string[] {
  const sentences = text.match(/[^.!?]+[.!?]*\s*/g) ?? [text]
  const chunks: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if ((current + sentence).length > MAX_CHUNK_CHARS && current) {
      chunks.push(current.trim())
      current = ''
    }
    // A single sentence longer than the limit is split on word boundaries.
    let rest = sentence
    while (rest.length > MAX_CHUNK_CHARS) {
      const cut = rest.lastIndexOf(' ', MAX_CHUNK_CHARS)
      const at = cut > 0 ? cut : MAX_CHUNK_CHARS
      chunks.push(rest.slice(0, at).trim())
      rest = rest.slice(at)
    }
    current += rest
  }
  if (current.trim()) chunks.push(current.trim())
  return chunks.filter(Boolean)
}

/**
 * Where the last complete sentence in `text` ends (after its trailing
 * space), or 0 when there is none yet. A sentence counts as complete once
 * the space after its end mark has arrived, so "3.5" is not split.
 */
export function completeSentencesEnd(text: string): number {
  let end = 0
  for (const match of text.matchAll(/[.!?]+["')\]]*\s+/g)) end = match.index + match[0].length
  return end
}

/** Feeds an answer that is still arriving to the speech queue. */
export type SpeechStream = {
  push(text: string): void
  /** Drops what was queued; the answer is being written again. */
  reset(): void
  /** No more text is coming; speaks the rest, or `fallback` if nothing was said. */
  finish(fallback?: string | null): void
  /** Stops at once, e.g. after a failure. */
  stop(): void
}

function getSynth(): SpeechSynthesis | undefined {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
    ? window.speechSynthesis
    : undefined
}

/** Reads text aloud with the browser's built-in voices. */
export function useSpeechSynthesis() {
  const [supported] = useState(() => getSynth() !== undefined)
  const [speaking, setSpeaking] = useState(false)
  // Each spoken answer gets a token; callbacks from a cancelled run are ignored.
  const runRef = useRef(0)

  const cancel = useCallback(() => {
    runRef.current++
    getSynth()?.cancel()
    setSpeaking(false)
  }, [])

  /**
   * Reads an answer aloud while it is still arriving, a sentence at a time,
   * so speech starts before the whole answer is written.
   */
  const speakStream = useCallback((lang?: string): SpeechStream => {
    const synth = getSynth()
    synth?.cancel()
    const run = ++runRef.current
    let buffer = ''
    let queued = 0
    let generation = 0
    let finished = false
    let spokeAny = false
    const active = () => runRef.current === run
    const settle = () => {
      if (active() && finished && queued === 0) setSpeaking(false)
    }
    const say = (text: string) => {
      if (!synth || !active()) return
      const gen = generation
      for (const chunk of splitForSpeech(toSpeakableText(text))) {
        const utterance = new SpeechSynthesisUtterance(chunk)
        if (lang) utterance.lang = lang
        const done = () => {
          if (gen !== generation) return
          queued--
          settle()
        }
        utterance.onend = done
        utterance.onerror = done
        queued++
        spokeAny = true
        setSpeaking(true)
        synth.speak(utterance)
      }
    }
    return {
      push(text) {
        if (!active()) return
        buffer += text
        const end = completeSentencesEnd(buffer)
        if (end > 0) {
          say(buffer.slice(0, end))
          buffer = buffer.slice(end)
        } else if (buffer.length > MAX_CHUNK_CHARS) {
          // A very long sentence: speak up to the last word boundary.
          const space = buffer.lastIndexOf(' ', MAX_CHUNK_CHARS)
          const at = space > 0 ? space : MAX_CHUNK_CHARS
          say(buffer.slice(0, at))
          buffer = buffer.slice(at)
        }
      },
      reset() {
        if (!active()) return
        generation++
        synth?.cancel()
        buffer = ''
        queued = 0
        spokeAny = false
        setSpeaking(false)
      },
      finish(fallback) {
        if (!active()) return
        if (buffer.trim()) say(buffer)
        else if (!spokeAny && fallback) say(fallback)
        buffer = ''
        finished = true
        settle()
      },
      stop() {
        if (!active()) return
        runRef.current++
        synth?.cancel()
        setSpeaking(false)
      },
    }
  }, [])

  // Stop talking when the component goes away.
  useEffect(() => cancel, [cancel])

  return { supported, speaking, speakStream, cancel }
}
