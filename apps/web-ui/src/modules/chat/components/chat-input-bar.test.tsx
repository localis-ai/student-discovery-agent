import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ChatInputBar } from './chat-input-bar';

describe('ChatInputBar', () => {
  it('renders input with default placeholder and send button', () => {
    render(<ChatInputBar onSend={vi.fn()} />);

    expect(screen.getByPlaceholderText('Nhập vào')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gửi tin nhắn' })).toBeInTheDocument();
  });

  it('supports custom accessible label and placeholder', () => {
    render(
      <ChatInputBar
        onSend={vi.fn()}
        label="Nhập câu trả lời bằng chữ"
        placeholder="Hỏi trợ lý hướng nghiệp"
      />,
    );

    expect(screen.getByLabelText('Nhập câu trả lời bằng chữ')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Hỏi trợ lý hướng nghiệp')).toBeInTheDocument();
  });

  it('submits text and clears input on form submit', () => {
    const onSend = vi.fn();
    render(<ChatInputBar onSend={onSend} />);

    const input = screen.getByPlaceholderText('Nhập vào');
    fireEvent.change(input, { target: { value: 'Xin chào trợ lý' } });

    const submitBtn = screen.getByRole('button', { name: 'Gửi tin nhắn' });
    fireEvent.click(submitBtn);

    expect(onSend).toHaveBeenCalledWith('Xin chào trợ lý');
    expect(input).toHaveValue('');
  });

  it('does not submit when text is only whitespace', () => {
    const onSend = vi.fn();
    render(<ChatInputBar onSend={onSend} />);

    const input = screen.getByPlaceholderText('Nhập vào');
    fireEvent.change(input, { target: { value: '   ' } });

    fireEvent.submit(input.closest('form')!);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('while the bot replies: keeps the input typeable and focused, only sending is locked', () => {
    const onSend = vi.fn();
    const { rerender } = render(<ChatInputBar onSend={onSend} />);
    const input = screen.getByPlaceholderText('Nhập vào');
    input.focus();

    rerender(<ChatInputBar onSend={onSend} disabled={true} />);
    expect(input).toBeEnabled();
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'câu tiếp theo' } });
    expect(screen.getByRole('button', { name: 'Gửi tin nhắn' })).toBeDisabled();
    fireEvent.submit(input.closest('form')!);
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('câu tiếp theo');
  });

  it('a composer that replaces the one the student typed in takes the focus back', () => {
    const { unmount } = render(<ChatInputBar onSend={vi.fn()} />);
    const input = screen.getByPlaceholderText('Nhập vào');
    input.focus();
    fireEvent.change(input, { target: { value: 'Xin chào' } });
    fireEvent.submit(input.closest('form')!);
    unmount();

    render(<ChatInputBar onSend={vi.fn()} />);
    expect(screen.getByPlaceholderText('Nhập vào')).toHaveFocus();
  });

  it('does not take the focus back once the student moved to another control', () => {
    const { unmount } = render(
      <>
        <ChatInputBar onSend={vi.fn()} />
        <button type="button">Đáp án A</button>
      </>,
    );
    screen.getByPlaceholderText('Nhập vào').focus();
    screen.getByRole('button', { name: 'Đáp án A' }).focus();
    unmount();

    render(<ChatInputBar onSend={vi.fn()} />);
    expect(screen.getByPlaceholderText('Nhập vào')).not.toHaveFocus();
  });

  it('does not take the focus back once the student clicked away from the input', async () => {
    const first = render(<ChatInputBar onSend={vi.fn()} />);
    const input = screen.getByPlaceholderText('Nhập vào');
    input.focus();
    input.blur();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    first.unmount();

    render(<ChatInputBar onSend={vi.fn()} />);
    expect(screen.getByPlaceholderText('Nhập vào')).not.toHaveFocus();
  });
});
