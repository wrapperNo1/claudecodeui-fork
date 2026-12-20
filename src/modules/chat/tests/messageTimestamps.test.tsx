import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

const renderMessage = (message: ChatMessage, prevMessage: ChatMessage | null = null) =>
  render(
    <UiPreferencesProvider>
      <MessageComponent message={message} prevMessage={prevMessage} createDiff={() => []} provider="claude" />
    </UiPreferencesProvider>,
  );

const timeLabels = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('span[title], div[title]')).filter((node) =>
    /\d{4}/.test(node.getAttribute('title') ?? ''),
  );

describe('message timestamps', () => {
  it('shows the time on a user message, with the full date and time as the tooltip', () => {
    const { container } = renderMessage({ type: 'user', content: 'Hello', timestamp: new Date().toISOString() });
    const labels = timeLabels(container);
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toMatch(/\d{1,2}[:.]\d{2}/);
  });

  it('keeps the time on an assistant message that continues the previous assistant message', () => {
    const previous: ChatMessage = { type: 'assistant', content: 'First part', timestamp: new Date().toISOString() };
    const { container } = renderMessage(
      { type: 'assistant', content: 'Second part', timestamp: new Date().toISOString() },
      previous,
    );
    expect(timeLabels(container)).toHaveLength(1);
  });

  it('adds the date once the message is from an earlier day', () => {
    const { container } = renderMessage({ type: 'user', content: 'Old', timestamp: '2020-03-04T12:00:00.000Z' });
    const [label] = timeLabels(container);
    expect(label.textContent).toContain('2020');
    expect(label.textContent).toContain(',');
  });

  it('shows no time instead of "Invalid Date" for a bad timestamp', () => {
    const { container } = renderMessage({ type: 'user', content: 'Broken', timestamp: 'not a date' });
    expect(container.textContent).not.toContain('Invalid Date');
    expect(timeLabels(container)).toHaveLength(0);
  });
});
