/**
 * ChatInput - Text input for sending messages to the agent
 */

import React, { useCallback, useRef, useEffect } from 'react'
import { useTranslation } from '../../hooks/useTranslation.js'

/**
 * Props that `renderInputAction` receives. A host uses them to put its own
 * control, such as a dictation button, in the chat composer bar.
 *
 * ChatInput calls `renderInputAction` as a plain function during its render, so the function must not call hooks.
 * Return an element, and keep hooks in that element's component. Wrap the function in `useCallback` to keep the chat panel memoized.
 */
export interface ChatInputActionProps {
  /**
   * Current text in the composer textarea, at the time of this render.
   * A callback that runs later, such as a dictation result, can see old text. Do not build the new text from it there.
   */
  value: string
  /** Replaces the composer text. The textarea resizes to fit it. */
  onChange: (value: string) => void
  /**
   * Sends the composer text as a chat message, like the Send button.
   * Text set with `onChange` in the same tick is sent. It does nothing while the agent streams or when the text is empty,
   * so a second call in the same tick sends nothing.
   */
  onSend: () => void
  /** True when the composer is disabled. */
  disabled: boolean
  /** True while the agent streams a response. */
  isStreaming: boolean
  /** Moves keyboard focus back to the composer textarea. */
  focusInput: () => void
}

interface ChatInputProps {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  onStop?: () => void
  onContinue?: () => void
  isStreaming?: boolean
  showContinue?: boolean
  disabled?: boolean
  placeholder?: string
  /** Optional host control, rendered between the textarea and the Send or Stop button. */
  renderInputAction?: (props: ChatInputActionProps) => React.ReactNode
}

const ChatInput = React.memo(function ChatInput({
  value,
  onChange,
  onSend,
  onStop,
  onContinue,
  isStreaming = false,
  showContinue = false,
  disabled = false,
  placeholder,
  renderInputAction,
}: ChatInputProps) {
  const { t } = useTranslation()
  const resolvedPlaceholder = placeholder ?? t('notebook.chatInput.placeholder')
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Auto-resize textarea
  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea) {
      textarea.style.height = 'auto'
      textarea.style.height = `${Math.min(textarea.scrollHeight, 150)}px`
    }
  }, [value])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        if (!disabled && value.trim()) {
          onSend()
        }
      }
    },
    [disabled, value, onSend]
  )

  const focusInput = useCallback(() => {
    textareaRef.current?.focus()
  }, [])

  return (
    <div className="dc:flex dc:gap-2 dc:items-end dc:p-3 border-dc-border dc:border-t">
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={resolvedPlaceholder}
        disabled={disabled}
        rows={1}
        className="dc:flex-1 dc:resize-none dc:rounded-lg dc:px-3 dc:py-2 dc:text-sm bg-dc-surface-secondary text-dc-text border-dc-border dc:border dc:outline-none dc:focus:ring-1 focus:ring-dc-accent dc:disabled:opacity-50"
      />
      {renderInputAction?.({
        value,
        onChange,
        onSend,
        disabled,
        isStreaming,
        focusInput,
      })}
      {isStreaming ? (
        <button
          onClick={onStop}
          className="dc:px-4 dc:py-2 dc:rounded-lg dc:text-sm dc:font-medium dc:transition-colors text-dc-error border-dc-border dc:border dc:hover:opacity-80 dc:shrink-0"
        >
          {t('notebook.chatInput.stop')}
        </button>
      ) : (
        <>
          {showContinue && !value.trim() && (
            <button
              onClick={() => {
                onContinue?.()
                textareaRef.current?.focus()
              }}
              className="dc:px-4 dc:py-2 dc:rounded-lg dc:text-sm dc:font-medium dc:transition-colors border-dc-border dc:border text-dc-text-secondary dc:hover:opacity-80 dc:shrink-0"
            >
              {t('notebook.chatInput.continue')}
            </button>
          )}
          <button
            onClick={onSend}
            disabled={disabled || !value.trim()}
            className="dc:px-4 dc:py-2 dc:rounded-lg dc:text-sm dc:font-medium dc:transition-colors bg-dc-accent text-dc-accent-text dc:hover:opacity-90 dc:disabled:opacity-40 dc:disabled:cursor-not-allowed dc:shrink-0"
          >
            {t('notebook.chatInput.send')}
          </button>
        </>
      )}
    </div>
  )
})

export default ChatInput
