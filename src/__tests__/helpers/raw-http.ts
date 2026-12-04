import net from 'node:net'

/**
 * Sends `head` (a request line and headers, without the blank line that ends
 * them) over a fresh socket and resolves with the response status code.
 * Unlike fetch, it can send malformed Host headers and request targets.
 */
export function rawStatus(port: number, head: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let data = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => (data += chunk))
    socket.on('error', reject)
    socket.on('close', () => {
      const match = /^HTTP\/1\.1 (\d{3}) /.exec(data)
      if (match) resolve(Number(match[1]))
      else reject(new Error(`No HTTP response: ${JSON.stringify(data)}`))
    })
    socket.end(`${head}\r\nConnection: close\r\n\r\n`)
  })
}
