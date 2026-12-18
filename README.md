# HipIDE

IDE "vibe coding" chạy trên máy bạn, với **nhiều AI agent làm việc như một team**: chat với 1 agent, hoặc tạo cuộc chat team để agent Lead lập kế hoạch, chia việc cho Coder / Reviewer / Tester / Researcher / Designer chạy song song. Các agent nhắn tin cho nhau và cho bạn ngay trong đoạn chat.

## Tính năng
- **Chat đa agent**: chế độ solo / team, @mention agent, task board (kanban), sơ đồ team trực tiếp, duyệt (approve) từng thao tác nguy hiểm.
- **Kết nối AI theo 2 cách**
  1. **API key**: Anthropic, OpenAI, bất kỳ API tương thích OpenAI mua ngoài (OpenRouter, DeepSeek, Groq, xAI, proxy tự chọn base URL…), Gemini.
  2. **Tài khoản của bạn (subscription)**: Claude Pro/Max (qua Claude Code), ChatGPT (qua Codex CLI), Google (qua Gemini CLI). Thêm được nhiều tài khoản cùng loại, mỗi tài khoản có thư mục cấu hình riêng.
- **Connector** (giống connector của claude.ai): nhiều tài khoản Google (đọc link Drive / Docs / Sheets / Slides bằng bất kỳ tài khoản nào có quyền), GitHub, trang web, mọi MCP server (stdio / HTTP).
- **IDE**: Monaco editor, cây thư mục, xem diff, tìm trong file, terminal (PTY), Git panel, command palette.
- Chạy dưới dạng: web app (trình duyệt), **app desktop Electron**, **extension VS Code**.

## Chạy thử
Cần Node 24+ và pnpm 10.

```bash
pnpm install
pnpm dev            # server :4317 + web :5173  → mở http://localhost:5173
# hoặc bản build
pnpm build && pnpm start   # → http://127.0.0.1:4317
pnpm desktop        # app Electron
```

Dữ liệu (SQLite, secret mã hoá, file đính kèm) nằm trong `~/.hipide` (đổi bằng `HIPIDE_DATA_DIR`).

## Thêm tài khoản AI
Settings → Accounts → Add account.
- **Claude subscription**: cần cài `claude` (Claude Code) trên máy. Chọn "Dùng login có sẵn" hoặc đăng nhập tài khoản mới (mỗi tài khoản một thư mục `CLAUDE_CONFIG_DIR`).
- **ChatGPT subscription**: cần cài `codex` CLI. Tương tự, mỗi tài khoản một thư mục `CODEX_HOME`.
- **Gemini**: dùng Gemini CLI (tự tải qua `npx` nếu chưa cài) hoặc API key.
- **API mua ngoài**: chọn "OpenAI-compatible", dán base URL + key của nhà cung cấp.

## Kết nối Google Drive
HipIDE dùng OAuth client Google **của riêng bạn** (connector Google của claude.ai không chia sẻ cho app khác được):
1. Google Cloud Console → tạo project → *APIs & Services* → bật **Drive API** (bắt buộc); Sheets API là tùy chọn.
2. *OAuth consent screen* → External → thêm email của bạn vào Test users.
3. *Credentials* → Create OAuth client ID → Web application → Authorized redirect URI: `http://127.0.0.1:4317/api/oauth/google/callback` (hoặc chọn loại *Desktop app* thì không cần khai redirect URI).
4. Settings → Connectors → Google: dán Client ID / Secret → "Connect Google account". Lặp lại cho từng Gmail.

Lưu ý: khi app Google còn ở chế độ *Testing*, đăng nhập hết hạn sau 7 ngày và phải kết nối lại; chỉ các email trong Test users mới đăng nhập được.

Khi bạn dán link Drive vào chat, HipIDE thử lần lượt các tài khoản đã kết nối cho tới khi có một tài khoản đọc được.

## Cấu trúc
```
packages/shared     # types + giao thức RPC/WebSocket dùng chung
apps/server         # Fastify + WS, SQLite (node:sqlite), providers, orchestrator, tools, connectors, workspace
apps/web            # React 19 + Vite + Tailwind v4
apps/desktop        # Electron
apps/vscode         # Extension VS Code
```
Xem `docs/AGENT_BRIEF.md` để biết các quy ước giữa các module.

## App Windows
- Đóng gói: `pnpm desktop:dist` → `apps/desktop/release/HipIDE Setup <version>.exe`. App cài xong chạy độc lập, không cần repo hay Node.js.
- Dữ liệu (chat, tài khoản, cài đặt) nằm ở `~/.hipide`, gỡ app không mất.
- App chưa có chữ ký số, nên khi chép bộ cài sang máy khác Windows SmartScreen có thể cảnh báo.
