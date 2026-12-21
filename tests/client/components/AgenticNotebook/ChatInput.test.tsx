/**
 * ChatInput renders an optional host control (`renderInputAction`) in the
 * composer bar and gives it the composer state and actions.
 */

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import ChatInput from '../../../../src/client/components/AgenticNotebook/ChatInput'
import type { ChatInputActionProps } from '../../../../src/client/components/AgenticNotebook/ChatInput'

function renderChatInput(props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  return render(<ChatInput value="" onChange={vi.fn()} onSend={vi.fn()} {...props} />)
}

describe('ChatInput renderInputAction', () => {
  it('renders only the textarea and the Send button without renderInputAction', () => {
    const { container } = renderChatInput()

    const bar = container.firstElementChild as HTMLElement
    expect(Array.from(bar.children).map((el) => el.tagName)).toEqual(['TEXTAREA', 'BUTTON'])
    expect(screen.getByRole('button')).toHaveTextContent('Send')
  })

  it('renders the host control between the textarea and the Send button', () => {
    const { container } = renderChatInput({
      renderInputAction: () => <button type="button">Dictate</button>,
    })

    const bar = container.firstElementChild as HTMLElement
    expect(Array.from(bar.children).map((el) => el.textContent || el.tagName)).toEqual([
      'TEXTAREA',
      'Dictate',
      'Send',
    ])
  })

  it('gives the host control the composer value and actions', () => {
    const onChange = vi.fn()
    const onSend = vi.fn()
    const renderInputAction = vi.fn<(props: ChatInputActionProps) => React.ReactNode>(() => null)

    renderChatInput({ value: 'Show expiring COIs', onChange, onSend, renderInputAction })

    expect(renderInputAction).toHaveBeenLastCalledWith({
      value: 'Show expiring COIs',
      onChange,
      onSend,
      disabled: false,
      isStreaming: false,
      focusInput: expect.any(Function),
    })
  })

  it('updates isStreaming and disabled for the host control', () => {
    const renderInputAction = vi.fn<(props: ChatInputActionProps) => React.ReactNode>(
      ({ isStreaming, disabled }) => (
        <button type="button" disabled={isStreaming || disabled}>
          Dictate
        </button>
      )
    )
    const { rerender } = renderChatInput({ renderInputAction })
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeEnabled()

    rerender(
      <ChatInput value="" onChange={vi.fn()} onSend={vi.fn()} isStreaming renderInputAction={renderInputAction} />
    )
    expect(renderInputAction.mock.lastCall?.[0]).toMatchObject({ isStreaming: true, disabled: false })
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()

    rerender(
      <ChatInput value="" onChange={vi.fn()} onSend={vi.fn()} disabled renderInputAction={renderInputAction} />
    )
    expect(renderInputAction.mock.lastCall?.[0]).toMatchObject({ isStreaming: false, disabled: true })
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeDisabled()
  })

  it('moves focus to the textarea when the host control calls focusInput', async () => {
    const user = userEvent.setup()
    renderChatInput({
      renderInputAction: ({ focusInput }) => (
        <button type="button" onClick={focusInput}>
          Dictate
        </button>
      ),
    })

    await user.click(screen.getByRole('button', { name: 'Dictate' }))

    expect(document.activeElement).toBe(screen.getByRole('textbox'))
  })
})
