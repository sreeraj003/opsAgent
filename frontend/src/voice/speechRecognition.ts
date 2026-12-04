import { useCallback, useEffect, useRef, useState } from 'react'

/*
 * Minimal typings for the Web Speech API's recognition interface. TypeScript's
 * DOM lib does not ship them because the API is still prefixed in some
 * browsers (Chrome, Edge and Safari expose webkitSpeechRecognition).
 */
type RecognitionAlternative = { transcript: string }
type RecognitionResult = { isFinal: boolean; length: number; [index: number]: RecognitionAlternative }
type RecognitionResultList = { length: number; [index: number]: RecognitionResult }

export type RecognitionResultEvent = Event & {
  resultIndex: number
  results: RecognitionResultList
}

export type RecognitionErrorEvent = Event & { error: string }

export interface Recognition extends EventTarget {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: RecognitionResultEvent) => void) | null
  onerror: ((event: RecognitionErrorEvent) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

type RecognitionConstructor = new () => Recognition

export function getRecognitionConstructor(): RecognitionConstructor | undefined {
  if (typeof window === 'undefined') return undefined
  const w = window as unknown as {
    SpeechRecognition?: RecognitionConstructor
    webkitSpeechRecognition?: RecognitionConstructor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition
}

const ERROR_MESSAGES: Record<string, string> = {
  'not-allowed':
    'Microphone access is blocked. Allow the microphone for this site in your browser, or switch to text.',
  'service-not-allowed':
    'Speech recognition is not allowed in this browser. Switch to text mode to keep chatting.',
  'no-speech': 'I did not hear anything. Tap the microphone and try again.',
  'audio-capture': 'No microphone was found. Connect one, or switch to text mode.',
  network: 'Speech recognition needs a network connection. Check it, or switch to text.',
  'language-not-supported': 'Speech recognition does not support your language here.',
}

type Options = {
  /** Called once per utterance with the final transcript. */
  onFinalTranscript: (text: string) => void
  lang?: string
}

/**
 * Tap-to-talk speech recognition: `start` listens for one utterance, shows
 * interim words while the user speaks and reports the final transcript.
 */
export function useSpeechRecognition({ onFinalTranscript, lang }: Options) {
  const [supported] = useState(() => getRecognitionConstructor() !== undefined)
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState('')
  const [error, setError] = useState<string | null>(null)
  const recognitionRef = useRef<Recognition | null>(null)
  // Kept in a ref so a new callback does not restart recognition.
  const onFinalRef = useRef(onFinalTranscript)

  useEffect(() => {
    onFinalRef.current = onFinalTranscript
  }, [onFinalTranscript])

  const stop = useCallback(() => {
    recognitionRef.current?.stop()
  }, [])

  const abort = useCallback(() => {
    const recognition = recognitionRef.current
    if (!recognition) return
    recognition.onresult = null
    recognition.onerror = null
    recognition.onend = null
    recognition.abort()
    recognitionRef.current = null
    setListening(false)
    setInterim('')
  }, [])

  const start = useCallback(() => {
    const Ctor = getRecognitionConstructor()
    if (!Ctor || recognitionRef.current) return
    const recognition = new Ctor()
    recognition.lang = lang ?? (typeof navigator === 'undefined' ? 'en-US' : navigator.language)
    recognition.continuous = false
    recognition.interimResults = true
    recognition.maxAlternatives = 1

    let finalText = ''
    recognition.onresult = (event) => {
      let interimText = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]!
        const transcript = result[0]?.transcript ?? ''
        if (result.isFinal) finalText += transcript
        else interimText += transcript
      }
      setInterim((finalText + interimText).trim())
    }
    recognition.onerror = (event) => {
      if (event.error === 'aborted') return
      setError(ERROR_MESSAGES[event.error] ?? 'Speech recognition stopped unexpectedly. Try again.')
    }
    recognition.onend = () => {
      recognitionRef.current = null
      setListening(false)
      setInterim('')
      const text = finalText.trim()
      if (text) onFinalRef.current(text)
    }

    recognitionRef.current = recognition
    setError(null)
    setInterim('')
    try {
      recognition.start()
      setListening(true)
    } catch {
      recognitionRef.current = null
      setError('Could not start the microphone. Try again.')
    }
  }, [lang])

  // Release the microphone when the component goes away.
  useEffect(() => abort, [abort])

  const clearError = useCallback(() => setError(null), [])

  return { supported, listening, interim, error, start, stop, abort, clearError }
}
