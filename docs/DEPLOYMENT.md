# Hướng dẫn Triển khai & Vận hành VPS Monitor V1

## 1. Yêu cầu Hệ thống & Kiểm tra Trước Triển khai

### Yêu cầu nền tảng:
- Hệ điều hành: **Ubuntu 24.04 LTS** (hoặc 22.04 LTS).
- Runtime: **Node.js >= 22.0.0** (hỗ trợ `node:sqlite` và `crypto.verify` chuẩn native).
- Bộ nhớ trống tối thiểu: **64MB RAM** (tiến trình thực tế tiêu thụ < 35MB).
- Dung lượng ổ đĩa: **< 100MB** (bao gồm SQLite database 30 ngày).
- Cổng mạng: **Cổng 5050 TCP** (hoặc cổng cấu hình tùy chọn trong file `.env`).
- Gói bổ sung khuyến nghị: `sqlite3` CLI (để hỗ trợ online backup `VACUUM INTO` và `PRAGMA integrity_check`).

### Kiểm tra xung đột trước khi cài đặt:
Trước khi chạy script cài đặt, kiểm tra xung đột cổng và tài nguyên trên máy chủ production:

```bash
# 1. Kiểm tra cổng 5050 đã bị tiến trình nào chiếm dụng chưa:
sudo ss -tulnp | grep ":5050"

# 2. Kiểm tra bộ nhớ RAM khả dụng:
free -m

# 3. Kiểm tra dung lượng ổ cứng:
df -h /
```

---

## 2. Các bước Cài đặt Tự động

### Trên VinaHost (11Ship):
```bash
# 1. Clone repository về thư mục cài đặt:
git clone https://github.com/trungtn87/vps-monitor.git /tmp/vps-monitor
cd /tmp/vps-monitor

# 2. Chạy script cài đặt với quyền root (bảo lưu .git repository):
sudo bash scripts/install.sh vinahost

# 3. Cấu hình các tham số bảo mật và địa chỉ IP trong /opt/vps-monitor/.env:
sudo nano /opt/vps-monitor/.env
```
Các thông số bắt buộc cần cập nhật trong `/opt/vps-monitor/.env`:
- `PEER_URL`: `https://nhanhoa.yourdomain.com:5050` (hoặc IP mạng riêng ảo WireGuard).
- `HEARTBEAT_SECRET`: Một chuỗi bí mật ngẫu nhiên **tối thiểu 32 ký tự** (giống hệt nhau trên cả 2 VPS).
- `DASHBOARD_PASS`: Mật khẩu đăng nhập Web Dashboard (hệ thống fail-closed nếu thiếu).
- `TLS_CERT_PATH` & `TLS_KEY_PATH`: Đường dẫn chứng chỉ SSL Let's Encrypt nếu kích hoạt native HTTPS.
- `DISCORD_WEBHOOK_URL`: Webhook URL của kênh Discord nhận cảnh báo.
- `DISCORD_CHANNEL_ID`: Channel ID Discord cho Bot.
- `EXPIRY_DATE`: Ngày hết hạn gói VPS VinaHost (`YYYY-MM-DD`). **Bắt buộc là ngày thật do Owner cung cấp** ở production: để trống hoặc sai định dạng thì dịch vụ từ chối khởi động (không có ngày mẫu nào được dùng).
- `PEER_EXPIRY_DATE`: Ngày hết hạn gói VPS Nhân Hòa (`YYYY-MM-DD`).
- `APP_HEALTH_URL` (VinaHost): `http://127.0.0.1:3000/v1/health/ready` — backend 11Ship chạy cổng 3000; endpoint này cũng kiểm tra cơ sở dữ liệu.
- `PUBLIC_PROBE_ENABLED=false` (VinaHost): giám sát HTTPS công khai chạy trên Nhân Hòa, không chạy trên chính VinaHost.

```bash
# 4. Khởi động dịch vụ:
sudo systemctl start vps-monitor
sudo systemctl status vps-monitor

# 5. Kiểm tra health endpoint:
curl http://127.0.0.1:5050/healthz   # hoặc https://127.0.0.1:5050/healthz
```

---

### Trên Nhân Hòa (AutoTrade):
Thực hiện các bước tương tự nhưng chỉ định profile `nhanhoa`:

```bash
cd /tmp/vps-monitor
sudo bash scripts/install.sh nhanhoa
sudo nano /opt/vps-monitor/.env
```
Các thông số cần cập nhật:
- `PEER_URL`: `https://vinahost.yourdomain.com:5050`
- `HEARTBEAT_SECRET`: Chuỗi bí mật giống hệt như trên VinaHost.
- `APP_HEALTH_URL`: Endpoint health của AutoTrade bot (e.g. `http://127.0.0.1:3000/healthz`).
- `PUBLIC_PROBE_URL` (mặc định `https://103.9.78.67.sslip.io/v1/health/ready`), `PUBLIC_PROBE_ENABLED=true`: máy này gọi API công khai của 11Ship từ bên ngoài VinaHost. Ba lần lỗi liên tiếp mới báo; hai lần thành công liên tiếp mới báo phục hồi; cảnh báo khi chứng chỉ TLS còn dưới 7 ngày. Mỗi sáng (từ 08:00 giờ VN) bộ giám sát gửi một tin "còn sống".
- `RUNBOOK_URL` (tùy chọn): link runbook khôi phục đính kèm trong tin Discord khi VinaHost mất heartbeat hoặc HTTPS hỏng.
- Khởi động dịch vụ:
```bash
sudo systemctl start vps-monitor
```

---

## 3. Thiết lập Bảo mật Đường truyền (TLS / HTTPS / VPN)

Để đảm bảo an toàn tuyệt đối khi trao đổi heartbeat giữa hai VPS qua mạng Internet công cộng:

### Cách 1: Nginx Reverse Proxy TLS Termination (Khuyến nghị số 1 cho Production)
Nginx chạy dưới tiến trình master có quyền đọc file chứng chỉ Let's Encrypt (`/etc/letsencrypt/live/...`), xử lý TLS 1.2/1.3 và proxy tới `http://127.0.0.1:5050`. Điều này giúp ứng dụng Node.js chạy với user phi đặc quyền `vpsmon` an toàn mà không gặp lỗi phân quyền (`EACCES`).

1. Cài đặt Nginx và Certbot:
   ```bash
   sudo apt-get install -y nginx certbot python3-certbot-nginx
   sudo certbot --nginx -d monitor.yourdomain.com
   ```
2. Kích hoạt cấu hình mẫu từ repository:
   ```bash
   sudo cp /opt/vps-monitor/ops/nginx/vps-monitor.conf /etc/nginx/sites-available/vps-monitor
   sudo ln -sf /etc/nginx/sites-available/vps-monitor /etc/nginx/sites-enabled/
   sudo nginx -t
   sudo systemctl reload nginx
   ```
3. Trong `/opt/vps-monitor/.env`:
   - **BẮT BUỘC đặt `HOST=127.0.0.1`** (hệ thống fail-closed chặn `0.0.0.0` khi `REQUIRE_TLS=false` để tránh lộ cổng HTTP nội bộ).
   - Đặt `REQUIRE_TLS=false`, để trống `TLS_CERT_PATH` và `TLS_KEY_PATH`.
   - Cấu hình `PEER_URL=https://peer-domain.com`.
4. Thiết lập tường lửa UFW chặn tuyệt đối cổng 5050 từ ngoài:
   ```bash
   sudo ufw deny 5050/tcp
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw status
   ```
5. Đọc chi tiết quy trình nghiệm thu tại: [`docs/PREFLIGHT_ACCEPTANCE.md`](./PREFLIGHT_ACCEPTANCE.md).

---

### Cách 2: Native HTTPS trực tiếp trong Node.js (với Certbot Deploy Hook)
Vì user `vpsmon` là user dịch vụ phi đặc quyền (`--system --shell /usr/sbin/nologin`), `vpsmon` **không thể** đọc trực tiếp private key của root tại `/etc/letsencrypt/live/.../privkey.pem` (mặc định quyền `0600 root:root`). 

Để chạy native HTTPS an toàn:
1. Thư mục `/etc/vps-monitor/certs` đã được tạo tự động bởi `scripts/install.sh` với quyền sở hữu `vpsmon:vpsmon` (`chmod 700`).
2. Thiết lập Certbot Deploy Hook để tự động sao chép và phân quyền mỗi khi gia hạn chứng chỉ:
   ```bash
   # Chạy hook cấp chứng chỉ ban đầu:
   sudo RENEWED_LINEAGE="/etc/letsencrypt/live/vinahost.yourdomain.com" bash /opt/vps-monitor/ops/scripts/deploy-cert-hook.sh
   ```
3. Cấu hình trong `/opt/vps-monitor/.env`:
   ```ini
   TLS_CERT_PATH=/etc/vps-monitor/certs/fullchain.pem
   TLS_KEY_PATH=/etc/vps-monitor/certs/privkey.pem
   REQUIRE_TLS=true
   ```

---

### Cách 3: Kênh Mạng Riêng Ảo WireGuard (Point-to-Point VPN)
- Thiết lập tunnel WireGuard giữa VinaHost (`10.8.0.1`) và Nhân Hòa (`10.8.0.2`).
- Cấu hình `HOST=10.8.0.1` và `PEER_URL=http://10.8.0.2:5050`. Toàn bộ lưu lượng được mã hóa ở tầng mạng mà không cần chứng chỉ công cộng.

---

## 4. Quản lý Dịch vụ qua systemd

```bash
# Xem trạng thái dịch vụ:
sudo systemctl status vps-monitor

# Khởi động / Dừng / Khởi động lại:
sudo systemctl start vps-monitor
sudo systemctl stop vps-monitor
sudo systemctl restart vps-monitor

# Xem log thời gian thực:
sudo journalctl -u vps-monitor -f

# Xem 50 dòng log gần nhất:
sudo journalctl -u vps-monitor -n 50
```

---

## 5. Quy trình Cập nhật (Update) An toàn

Script cập nhật tự động tạo một bản snapshot lưu trữ toàn bộ code và database SQLite trước khi tải code mới:

```bash
sudo bash /opt/vps-monitor/scripts/update.sh
```

Quy trình tự động thực hiện:
1. Tạo snapshot tại `/opt/vps-monitor/backups/pre_update_<timestamp>`.
2. Tạo bản sao lưu SQLite nhất quán thông qua `VACUUM INTO` (Finding 6).
3. Kiểm tra sự tồn tại của thư mục `.git` và thực hiện `git fetch && git pull --ff-only` (Finding 5).
4. Phân quyền lại thư mục cho user `vpsmon`.
5. Khởi động lại systemd service `vps-monitor.service`.
6. Tự động kiểm tra HTTP/HTTPS endpoint `/healthz`. Nếu không phản hồi 200, sẽ báo lỗi để rollback.

---

## 6. Quy trình Hoàn tác (Rollback) Khẩn cấp

Nếu bản cập nhật mới gặp lỗi hoặc không qua được healthcheck:

```bash
# Rollback về bản snapshot gần nhất:
sudo bash /opt/vps-monitor/scripts/rollback.sh

# Hoặc rollback về một thư mục snapshot chỉ định:
sudo bash /opt/vps-monitor/scripts/rollback.sh /opt/vps-monitor/backups/pre_update_20261031_120000
```

---

## 7. Sao lưu & Phục hồi Cơ sở dữ liệu SQLite

```bash
# Tạo bản sao lưu database nhất quán giao dịch (Atomic Online Backup):
sudo bash /opt/vps-monitor/scripts/backup.sh

# Phục hồi database và kiểm tra toàn vẹn PRAGMA integrity_check:
sudo bash /opt/vps-monitor/scripts/restore.sh /opt/vps-monitor/backups/monitor_backup_20261031_120000.db
```
