/**
 * Shared recovery guidance attached to Discord alerts when the primary VPS (VinaHost, runs 11Ship) stops
 * sending heartbeats or its public HTTPS API stops answering. One source of truth for the wording.
 */
export const PUBLIC_API_URL = 'https://103.9.78.67.sslip.io/v1/health/ready';

export function recoveryField(runbookUrl) {
  return {
    name: 'Việc cần làm ngay',
    value: [
      '1. Xem bảng điều khiển VinaHost: máy đang chạy, đang tắt hay bị treo?',
      '2. Thử khởi động lại máy từ bảng điều khiển VinaHost.',
      '3. Nếu quá 15 phút vẫn chưa lên: làm theo runbook khôi phục.',
      `Runbook: ${runbookUrl}`,
      '',
      `Có thể báo nhầm do đứt mạng giữa hai máy. Hãy thử mở ${PUBLIC_API_URL} trên điện thoại: nếu mở được thì VPS vẫn chạy, chỉ là hai máy không nói chuyện được với nhau.`,
    ].join('\n'),
    inline: false,
  };
}
