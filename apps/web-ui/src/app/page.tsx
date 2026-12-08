import { redirect } from 'next/navigation';

/** Học sinh vào thẳng trò chuyện; khu quản trị có đường dẫn riêng (/admin). */
export default function Home() {
  redirect('/chat');
}
