import { ProfilePage } from '@/modules/profile';

// Hồ sơ của học sinh ẩn danh (cookie sda_owner): không đi qua middleware đăng nhập như /chat.
export default function StudentProfileRoute() {
  return <ProfilePage />;
}
