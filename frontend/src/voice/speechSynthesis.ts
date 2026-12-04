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

function getSynth(): SpeechSynthesis | undefined {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
    ? window.speechSynthesis
    : undefined
}

/** Reads text aloud with the browser's built-in voices. */
export function useSpeechSynthesis() {
  const [supported] = useState(() => getSynth() !== undefined)
  const [speaking, setSpeaking] = useState(false)
  // Each speak() call gets a token; callbacks from a cancelled run are ignored.
  const runRef = useRef(0)

  const cancel = useCallback(() => {
    runRef.current++
    getSynth()?.cancel()
    setSpeaking(false)
  }, [])

  const speak = useCallback(
    (text: string, lang?: string) => {
      const synth = getSynth()
      if (!synth) return
      const chunks = splitForSpeech(toSpeakableText(text))
      if (chunks.length === 0) return
      synth.cancel()
      const run = ++runRef.current
      setSpeaking(true)
      chunks.forEach((chunk, index) => {
        const utterance = new SpeechSynthesisUtterance(chunk)
        if (lang) utterance.lang = lang
        const finish = () => {
          if (runRef.current === run) setSpeaking(false)
        }
        if (index === chunks.length - 1) utterance.onend = finish
        utterance.onerror = finish
        synth.speak(utterance)
      })
    },
    [],
  )

  // Stop talking when the component goes away.
  useEffect(() => cancel, [cancel])

  return { supported, speaking, speak, cancel }
}
