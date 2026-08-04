import { useEffect, useState } from 'react'
import { getHealth } from './api'
import Viewport from './robot/Viewport'
import './App.css'

type Status = 'loading' | 'ok' | 'error'

const LABELS: Record<Status, string> = {
  loading: 'checking…',
  ok: 'connected',
  error: 'unreachable — is the Flask server running?',
}

function App() {
  const [status, setStatus] = useState<Status>('loading')

  useEffect(() => {
    getHealth()
      .then(() => setStatus('ok'))
      .catch(() => setStatus('error'))
  }, [])

  return (
    <main>
      {/* The stage is the page; a 56px banner over it was mostly margin. Kept
          for the document outline, which would otherwise start at an h2. */}
      <h1 className="sr-only">robo-studio</h1>
      <Viewport />
      <p className="status">
        Backend: <strong>{LABELS[status]}</strong>
      </p>
    </main>
  )
}

export default App
