# BetterFacebook 1.0.0 (Initial Stable Release)

A clean, lightweight, multi-account **Facebook & Messenger** desktop client for Windows built with Tauri v2 and WebView2.

## Highlights

- **iPad-Inspired Native Sidebar & Adaptive Theme**: Permanent `204px` navigation rail (`Home`, `Messenger`, `Notifications`, `Friends`, `Video`, `Groups`, `Marketplace`, `Post`, and profile `Menu`) with live unread counters and automatic Meta Dark / Light theme synchronization.
- **1 / 2 / 3 Column Gap-Filling Masonry Feed**: Instant multi-column Home Feed layout with scroll-virtualization height-locking (zero jumping or rearranging while scrolling), synchronous scroll anchoring, and aligned Stories tray.
- **Unblocked End-to-End Encrypted Messenger**: Full support for encrypted personal chats and Facebook's 6-digit Secure Storage PIN restore flow, native WebView2 Client Hints parity, single-origin `web.facebook.com` / `www.facebook.com` persistence, and one-click cookie-preserving **Repair Encrypted Chats** recovery in Settings, System Tray, and stuck-chat helper banner.
- **4-Layer Ad & Clutter Filtering**: Blocks Sponsored posts, Right Rail promos, Reels trays, People You May Know, and unfollowed Suggested Pages/Groups (`Follow` / `Join`) while keeping friend-shared posts intact.
- **Isolated Multi-Account Switching**: Separate `WEBVIEW2_USER_DATA_FOLDER` session per account slot with seamless restart handoff, external link unwrapping (`l.facebook.com` + tracking param stripping), scoped video autoplay blocking, Story/Photo `Esc` & mouse-back navigation, and Windows single-instance window activation.

## Installers

- **Windows x64 NSIS Setup**: `BetterFacebook_1.0.0_x64-setup.exe` (recommended)
- **Windows x64 MSI**: `BetterFacebook_1.0.0_x64_en-US.msi`
