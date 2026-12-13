import WebSocket from 'ws'

type MessageHandler = (data: string) => void
type CloseHandler = (code: number, reason: string) => void
type ErrorHandler = (err: Error) => void

export class WebSocketTransport {
  private ws: WebSocket | null = null
  private connected = false
  private cancelHandshake: (() => void) | null = null

  private messageHandler: MessageHandler | null = null
  private closeHandler: CloseHandler | null = null
  private errorHandler: ErrorHandler | null = null

  connect(url: string, signal?: AbortSignal): Promise<void> {
    if (this.ws) {
      return Promise.reject(new Error('WebSocket is already connected'))
    }

    return new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted()
      const ws = new WebSocket(url)
      this.ws = ws
      const clearHandshake = () => {
        signal?.removeEventListener('abort', cancel)
        this.cancelHandshake = null
      }
      const fail = (error: Error) => {
        clearHandshake()
        this.ws = null
        reject(error)
      }
      const cancel = () => {
        // terminate() emits an asynchronous error while CONNECTING. Keep its
        // listener and fence every late event by socket identity.
        fail(signal?.reason ?? new Error('WebSocket connection cancelled'))
        ws.terminate()
      }
      this.cancelHandshake = cancel
      signal?.addEventListener('abort', cancel, { once: true })

      ws.on('open', () => {
        if (this.ws !== ws) return
        clearHandshake()
        this.connected = true
        resolve()
      })

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return
        if (!this.connected) fail(err)
        else this.errorHandler?.(err)
      })

      ws.on('message', (data: unknown) => {
        if (this.ws === ws) this.messageHandler?.(String(data))
      })

      ws.on('close', (code: number, reason: Buffer) => {
        if (this.ws !== ws) return
        if (!this.connected) {
          fail(new Error('WebSocket closed during handshake'))
          return
        }
        this.ws = null
        this.connected = false
        this.closeHandler?.(code, reason.toString())
      })
    })
  }

  disconnect(): void {
    if (this.cancelHandshake) {
      this.cancelHandshake()
      return
    }
    const ws = this.ws
    this.ws = null
    this.connected = false
    ws?.close()
  }

  isConnected(): boolean {
    return this.connected
  }

  send(data: string): void {
    if (!this.ws || !this.connected) {
      throw new Error('WebSocket is not connected')
    }
    this.ws.send(data)
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandler = handler
  }

  onClose(handler: CloseHandler): void {
    this.closeHandler = handler
  }

  onError(handler: ErrorHandler): void {
    this.errorHandler = handler
  }
}
