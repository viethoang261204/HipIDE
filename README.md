<p align="center">
  <img src="apps/web/public/logo-mark.png" alt="HipIDE" width="220">
</p>

<h1 align="center">HipIDE</h1>

<p align="center">
  IDE chạy trên máy bạn, nơi nhiều AI agent làm việc cùng nhau như một team.
</p>

Bạn có thể chat với một agent, hoặc mở chat nhóm để cả team cùng trả lời, tự nhận việc, chia việc và làm song song. Mỗi tài khoản AI bạn thêm vào là một thành viên của nhóm.

HipIDE chạy được dưới dạng web app, app desktop (Electron) và extension VS Code.

## Mục lục
- [Bắt đầu nhanh](#bắt-đầu-nhanh)
- [Tính năng](#tính-năng)
- [Các mode](#các-mode)
- [Thêm tài khoản AI](#thêm-tài-khoản-ai)
- [Kết nối Google Drive](#kết-nối-google-drive)
- [App Windows](#app-windows)
- [Dữ liệu và bảo mật](#dữ-liệu-và-bảo-mật)
- [Phát triển](#phát-triển)

## Bắt đầu nhanh
Cần **Node.js 24+** và **pnpm 10**.

```bash
git clone https://github.com/viethoang261204/HipIDE.git
cd HipIDE
pnpm install
pnpm dev
```

Mở http://localhost:5173, vào **Settings → Accounts → Add account** để thêm tài khoản AI đầu tiên, rồi mở một thư mục project và bắt đầu chat.

| Lệnh | Tác dụng |
|---|---|
| `pnpm dev` | Chạy server (cổng 4317) và web (cổng 5173) để phát triển |
| `pnpm build` rồi `pnpm start` | Build web và chạy tại http://127.0.0.1:4317 |
| `pnpm desktop` | Mở app Electron (tự build web nếu chưa có bản build) |
| `pnpm desktop:dist` | Đóng gói bộ cài Windows |

## Tính năng

### Agent
- **Chat solo hoặc team**: gọi agent bằng `@tên`, theo dõi việc trên task board và sơ đồ team trực tiếp.
- **Duyệt thao tác**: chọn mức tự động cho từng chat, xem [Các mode](#các-mode).
- **Model và effort**: chọn ngay trong ô nhập.
- **Sessions**: lọc, tìm, gom chat thành nhóm, xem chat của một hoặc mọi project.
- **Usage**: token và giá quy đổi theo ngày, model, tài khoản, agent và chat; hạn mức gói của Claude và ChatGPT.
- **Thông báo Windows** khi agent làm xong, gặp lỗi hoặc cần duyệt lúc HipIDE chạy nền.

### Kết nối
- **API key**: Anthropic, OpenAI, Gemini và mọi API tương thích OpenAI (OpenRouter, DeepSeek, Groq, xAI, proxy với base URL riêng…).
- **Gói thuê bao của bạn**: Claude Pro/Max qua Claude Code, ChatGPT qua Codex CLI, Google qua Gemini CLI. Thêm được nhiều tài khoản cùng loại.
- **Connector**: Google Drive / Docs / Sheets / Slides (nhiều tài khoản), GitHub, trang web và MCP server (stdio hoặc HTTP).

### IDE
- **Editor**: bố cục như VS Code, có Explorer, chia đôi editor, breadcrumbs, minimap, tìm trong project, Git panel và command palette.
- **Outline và Timeline**: cấu trúc của file đang mở; lịch sử commit và các lần lưu, kể cả khi agent sửa, xem diff và khôi phục được.
- **Terminal**: PowerShell, Git Bash, Command Prompt; nhiều tab, chia đôi, tìm kiếm, bấm được link `file:dòng`. Có thêm Problems và Ports.
- **Extensions** (Ctrl+Shift+X): có sẵn Live Server, Prettier, Emmet, Error Lens, Git Blame, Markdown Preview, Auto Save; cài thêm theme màu và snippet từ Open VSX.

### Giới hạn hiện tại
- Chưa có debugger.
- Không dùng được extension cần chạy code trong VS Code.

## Các mode
Bấm **Shift+Tab** để đổi mode của chat đang mở.

| Mode | Sửa file trong project | Chạy lệnh |
|---|---|---|
| Manual | Hỏi trước | Hỏi trước |
| Accept edits | Tự làm | Hỏi trước |
| Plan | Không | Không, chỉ đọc |
| Auto | Tự làm | Tự chạy lệnh ít rủi ro, còn lại hỏi |

> [!WARNING]
> Auto đoán rủi ro từ nội dung lệnh, không phải sandbox. Đừng dùng nó với code bạn không tin.

## Thêm tài khoản AI
Vào **Settings → Accounts → Add account**.

| Loại | Cần có |
|---|---|
| Claude (gói thuê bao) | Cài Claude Code (`claude`), rồi dùng login có sẵn hoặc đăng nhập tài khoản mới |
| ChatGPT (gói thuê bao) | Cài Codex CLI (`codex`), rồi làm tương tự |
| Gemini | Gemini CLI (tự tải qua `npx` nếu chưa cài) hoặc API key |
| API tương thích OpenAI | Chọn "OpenAI-compatible", dán base URL và key của nhà cung cấp |

Mỗi tài khoản thuê bao đăng nhập mới có thư mục cấu hình riêng, nên nhiều tài khoản cùng loại không đè lên nhau.

## Kết nối Google Drive
HipIDE dùng OAuth client Google của riêng bạn:

1. Trong Google Cloud Console, tạo project rồi vào *APIs & Services* bật **Drive API**. Sheets API là tùy chọn.
2. Ở *OAuth consent screen*, chọn External và thêm email của bạn vào Test users.
3. Ở *Credentials*, tạo OAuth client ID theo một trong hai loại:
   - *Desktop app*: không cần khai redirect URI.
   - *Web application*: thêm redirect URI `http://127.0.0.1:4317/api/oauth/google/callback`.
4. Trong HipIDE, vào **Settings → Connectors → Google**, dán Client ID và Secret, rồi bấm "Connect Google account". Lặp lại cho từng Gmail.

Khi bạn dán link Drive vào chat, HipIDE thử lần lượt các tài khoản đã kết nối cho tới khi có một tài khoản đọc được.

Khi app Google còn ở chế độ *Testing*, chỉ email trong Test users đăng nhập được, và phải kết nối lại sau mỗi 7 ngày.

## App Windows
Chạy `pnpm desktop:dist`, bộ cài nằm ở `apps/desktop/release/HipIDE Setup <version>.exe`. App cài xong chạy độc lập, không cần repo hay Node.js.

App chưa có chữ ký số nên Windows SmartScreen có thể cảnh báo khi cài trên máy khác.

## Dữ liệu và bảo mật
- Chat, tài khoản, cài đặt, file đính kèm và secret (đã mã hoá) nằm trong `~/.hipide`. Đổi chỗ bằng biến môi trường `HIPIDE_DATA_DIR`. Gỡ app không xoá thư mục này.
- Timeline giữ tối đa 50 bản mỗi file, bỏ qua `.env*`, file khoá và file trên 1 MB.
- Nội dung chat và phần code agent đọc được gửi tới nhà cung cấp AI bạn chọn.

## Phát triển
Monorepo pnpm, viết bằng TypeScript.

```
packages/shared     Types và giao thức RPC/WebSocket dùng chung
apps/server         Fastify, WebSocket, SQLite, provider, điều phối agent, connector
apps/web            React 19, Vite, Tailwind v4
apps/desktop        App Electron
apps/vscode         Extension VS Code
```

Quy ước giữa các module nằm trong [docs/AGENT_BRIEF.md](docs/AGENT_BRIEF.md). Cách dùng extension VS Code nằm trong [apps/vscode/README.md](apps/vscode/README.md).
