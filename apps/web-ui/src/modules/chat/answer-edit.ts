/**
 * Sửa đáp án sau khi đã trả lời. Runtime chưa hỗ trợ `edit_answer` ở profile adaptive (từ chối
 * VAL_INVALID_ACTIVITY_TRANSITION), nên mặc định tắt để học sinh không gặp nút dẫn tới lỗi.
 * Bật bằng NEXT_PUBLIC_CHAT_ANSWER_EDIT=true khi runtime hỗ trợ (hoặc khi chạy chế độ mock).
 * Đọc lúc gọi, không lúc import, để test đổi được giá trị.
 */
export function answerEditEnabled(): boolean {
  return process.env.NEXT_PUBLIC_CHAT_ANSWER_EDIT === 'true';
}
