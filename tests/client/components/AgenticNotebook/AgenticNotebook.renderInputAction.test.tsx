/**
 * AgenticNotebook passes `renderInputAction` through AgentChatPanel to the
 * chat composer, and the host control can fill and send the composer.
 */

import { http, HttpResponse } from 'msw'
import { describe, it, expect, beforeEach } from 'vitest'
import { renderWithProviders, screen, userEvent, waitFor, server } from '../../../client-setup/test-utils'
import { AgenticNotebook } from '../../../../src/client/index'
import type { ChatInputActionProps } from '../../../../src/client/index'

let sentMessages: string[] = []

beforeEach(() => {
  sentMessages = []
  server.use(
    http.post('*/agent/chat', async ({ request }) => {
      const body = (await request.json()) as { message: string }
      sentMessages.push(body.message)
      return new HttpResponse('', { headers: { 'Content-Type': 'text/event-stream' } })
    })
  )
})

function FillButton({ onChange }: ChatInputActionProps) {
  return (
    <button type="button" onClick={() => onChange('Show expiring COIs')}>
      Fill
    </button>
  )
}

function FillAndSendButton({ onChange, onSend }: ChatInputActionProps) {
  return (
    <button
      type="button"
      onClick={() => {
        onChange('Show expiring COIs')
        onSend()
      }}
    >
      Fill and send
    </button>
  )
}

function FillAndSendTwiceButton({ onChange, onSend }: ChatInputActionProps) {
  return (
    <button
      type="button"
      onClick={() => {
        onChange('Show expiring COIs')
        onSend()
        onSend()
      }}
    >
      Fill and send twice
    </button>
  )
}

describe('AgenticNotebook renderInputAction', () => {
  it('fills the composer through onChange and sends it with the Send button', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AgenticNotebook renderInputAction={(props) => <FillButton {...props} />} />)

    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Fill' }))

    expect(screen.getByRole('textbox')).toHaveValue('Show expiring COIs')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(sentMessages).toEqual(['Show expiring COIs']))
  })

  it('sends the text that the host control sets with onChange in the same tick', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AgenticNotebook renderInputAction={(props) => <FillAndSendButton {...props} />} />)

    await user.click(screen.getByRole('button', { name: 'Fill and send' }))

    await waitFor(() => expect(sentMessages).toEqual(['Show expiring COIs']))
  })

  it('sends one message when the host control calls onSend twice in the same tick', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AgenticNotebook renderInputAction={(props) => <FillAndSendTwiceButton {...props} />} />)

    await user.click(screen.getByRole('button', { name: 'Fill and send twice' }))

    await waitFor(() => expect(sentMessages).toEqual(['Show expiring COIs']))
    expect(screen.getAllByText('Show expiring COIs')).toHaveLength(1)
  })
})
